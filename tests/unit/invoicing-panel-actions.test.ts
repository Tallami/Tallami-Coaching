import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  MANUAL_ISSUE_BATCH,
  issueAllManualInvoices,
  issueCreditNote,
  issueManualInvoice,
  retryAllVouchers,
  retryOneVoucher,
  shareVoucher,
} from "@/admin/billing/voucher-actions";
import { listCreditsDue, listIssuedVouchers, listPendingVouchers } from "@/admin/billing/review-data";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, orders } from "@/db/schema";
import { partialRefundMarkFor } from "@/payments/apply";
import { invoiceSale } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_PRODUCTION_CONFIG,
  at,
  creditNotesOf,
  insertCollectedSale,
  saleRow,
  vouchersOf,
} from "../helpers/invoicing";

// Lo que hace el panel de Facturación con los comprobantes: emitir a mano la Factura C de una venta (o de todas las
// que se pueden), emitir una nota de crédito por un reembolso parcial o un contracargo, reintentar los pendientes y
// compartir un comprobante con el alumno. Todo contra una base PGlite de verdad y un emisor en memoria.

const CONFIG = TEST_PRODUCTION_CONFIG;
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
const INVOICE_TOTAL = 6_750_000;

let db: Db;
let issuer: MemoryIssuer;
let paymentCounter = 0;

const emitter = () => ({ config: CONFIG, issuer });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW);
  db = await createTestDb();
  issuer = new MemoryIssuer();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Una venta cobrada a mano (sin pedido de Mercado Pago) de un alumno de ese país (`null`: sin país). */
async function manualSale(country: string | null, overrides: Parameters<typeof insertCollectedSale>[1] = {}) {
  const saleId = await insertCollectedSale(db, { paymentMethod: "transfer", source: "manual", ...overrides });
  const sale = await saleRow(db, saleId);
  await db.update(customers).set({ country }).where(eq(customers.id, sale.customerId));
  return saleId;
}

/** Una venta de la web con su factura autorizada y su pedido de Mercado Pago en ese estado. */
async function webSale(orderStatus: string, partialRefund = false): Promise<string> {
  paymentCounter += 1;
  const paymentId = `55${paymentCounter}`;
  const notes = partialRefund ? `${partialRefundMarkFor("mercadopago", paymentId)}, avisado el 13/11/2026.` : null;
  const saleId = await insertCollectedSale(db, { notes });
  await db.insert(orders).values({
    provider: "mercadopago",
    buyerName: "Alumno web",
    item: "vodRecorded",
    amountUsdMinor: 4500,
    arsPerUsd: "1500.0000",
    amountArsMinor: INVOICE_TOTAL,
    status: orderStatus,
    providerPaymentId: paymentId,
    locale: "es",
    saleId,
    expiresAt: new Date("2026-12-01T00:00:00.000Z"),
  });
  await invoiceSale(db, issuer, CONFIG, saleId, NOW);
  return saleId;
}

describe("issueManualInvoice", () => {
  test.each([
    ["Argentina", "AR"],
    ["no country", null],
  ])("a collected sale of a student from %s gets its Factura C, and the sale is marked", async (_label, country) => {
    const saleId = await manualSale(country);

    const outcome = await issueManualInvoice(db, emitter(), saleId, NOW);

    expect(outcome.tone).toBe("ok");
    expect(outcome.message).toContain("00005-00000046");
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "issued", invoiceType: "C" });
    expect(await vouchersOf(db, saleId)).toMatchObject([{ kind: "invoice", status: "authorized", number: 46 }]);
  });

  test("a sale of a student from abroad is refused: its Factura E is made in ARCA and written down", async () => {
    const saleId = await manualSale("BR");

    const outcome = await issueManualInvoice(db, emitter(), saleId, NOW);

    expect(outcome.tone).toBe("error");
    expect(outcome.message).toContain("Factura E: hacela en ARCA y anotala");
    expect(await vouchersOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test.each([
    ["one that was not collected", { status: "pending", paidOn: null }, /no está cobrada/],
    ["one collected tomorrow", { paidOn: "2026-11-14" }, /fecha de cobro/],
    ["one already marked as invoiced", { invoiceStatus: "issued", invoiceType: "C", invoiceNumber: "00003-00000001", invoicedOn: "2026-11-13" }, /ya está marcada/],
    ["one marked as not requiring an invoice", { invoiceStatus: "not_required" }, /ya está marcada/],
  ])("%s is refused and nothing is requested from ARCA", async (_label, overrides, reason) => {
    const saleId = await manualSale("AR", overrides);

    const outcome = await issueManualInvoice(db, emitter(), saleId, NOW);

    expect(outcome.tone).toBe("error");
    expect(outcome.message).toMatch(reason);
    expect(issuer.authorizeCalls).toEqual([]);
    expect(await vouchersOf(db, saleId)).toEqual([]);
  });

  test("something that is not a sale is refused without touching the database", async () => {
    for (const id of ["no-es-un-id", "00000000-0000-4000-8000-000000000000"]) {
      expect((await issueManualInvoice(db, emitter(), id, NOW)).tone).toBe("error");
    }
  });

  test("a second click on a sale that already has its invoice does not issue another, and says it is in ARCA", async () => {
    const saleId = await manualSale("AR");
    await issueManualInvoice(db, emitter(), saleId, NOW);

    const again = await issueManualInvoice(db, emitter(), saleId, NOW);

    expect(again).toMatchObject({ tone: "error", message: expect.stringContaining("ya está en ARCA") });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await vouchersOf(db, saleId)).toHaveLength(1);
  });

  test("with ARCA down it leaves the invoice pending, says so, and a second click does not add another", async () => {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;

    const first = await issueManualInvoice(db, emitter(), saleId, NOW);
    const second = await issueManualInvoice(db, emitter(), saleId, NOW);

    expect(first).toMatchObject({ tone: "warn", message: expect.stringContaining("pendiente") });
    expect(second).toMatchObject({ tone: "error", message: expect.stringContaining("pendiente en ARCA") });
    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "pending" }]);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("pending");
  });
});

describe("issueAllManualInvoices", () => {
  test("issues the Factura C of every sale that can have one, one by one, and leaves the others alone", async () => {
    const argentine = await manualSale("AR");
    const withoutCountry = await manualSale(null);
    const abroad = await manualSale("MX");
    const alreadyHasOne = await manualSale("AR");
    await invoiceSale(db, issuer, CONFIG, alreadyHasOne, NOW);
    issuer.authorizeCalls.length = 0;

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("ok");
    expect(outcome.message).toContain("2 facturas");
    expect(issuer.authorizeCalls).toHaveLength(2);
    for (const id of [argentine, withoutCountry]) expect((await saleRow(db, id)).invoiceStatus).toBe("issued");
    expect(await vouchersOf(db, abroad)).toEqual([]);
  });

  test("issues at most MANUAL_ISSUE_BATCH per click and says how many remain", async () => {
    expect(MANUAL_ISSUE_BATCH).toBe(20);
    for (let index = 0; index < 5; index += 1) await manualSale("AR");

    const outcome = await issueAllManualInvoices(db, emitter(), NOW, 3);

    expect(outcome.message).toContain("3 facturas");
    expect(outcome.message).toContain("Quedan 2");
    expect(issuer.authorizeCalls).toHaveLength(3);

    const rest = await issueAllManualInvoices(db, emitter(), NOW, 3);
    expect(rest.message).toContain("2 facturas");
    expect(rest.message).not.toContain("Quedan");
  });

  test("with nothing to issue it says so", async () => {
    await manualSale("BR");

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.message).toContain("No hay ventas");
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("stops at the first invoice ARCA does not authorize, instead of knocking on every sale", async () => {
    await manualSale("AR");
    await manualSale("AR");
    await manualSale("AR");
    issuer.unavailable = true;

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("warn");
    expect(outcome.message).toContain("pendiente");
    expect(outcome.message).toContain("Quedan 2");
    expect(await db.select().from(electronicVouchers)).toHaveLength(1);
  });
});

describe("the credit notes to issue by hand", () => {
  test("a partial refund (its note in the sale) and a chargeback (its order) are due, with what is left to credit", async () => {
    const partial = await webSale("approved", true);
    const chargeback = await webSale("charged_back");
    await webSale("approved");
    await webSale("refunded");

    const due = await listCreditsDue(db, CONFIG);

    expect(due.map((row) => [row.saleId, row.cause]).sort()).toEqual(
      [
        [partial, "partial"],
        [chargeback, "charged_back"],
      ].sort(),
    );
    expect(due.every((row) => row.remainingArsMinor === INVOICE_TOTAL && row.creditedArsMinor === 0)).toBe(true);
  });

  test("what a note already credited is subtracted, and a fully credited invoice is not due any more", async () => {
    const saleId = await webSale("approved", true);
    await issueCreditNote(db, emitter(), saleId, "1000", NOW);

    expect(await listCreditsDue(db, CONFIG)).toMatchObject([{ saleId, creditedArsMinor: 100_000, remainingArsMinor: INVOICE_TOTAL - 100_000 }]);

    await issueCreditNote(db, emitter(), saleId, "66500", NOW);
    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
  });

  test("a pending note hides the sale from the list; other environments and sales without a voucher are not listed", async () => {
    const saleId = await webSale("charged_back");
    issuer.unavailable = true;
    await issueCreditNote(db, emitter(), saleId, "", NOW);

    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
    expect(await listCreditsDue(db, { ...CONFIG, environment: "homologacion" })).toEqual([]);
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "pending" }]);
  });
});

describe("issueCreditNote", () => {
  test.each([
    ["empty", "", "Escribí cuánto"],
    ["zero", "0", "mayor a cero"],
    ["negative", "-500", "no es válido"],
    ["not a number", "mucho", "no es válido"],
    ["more than what is left", "67.501,00", "No puede pasar de"],
  ])("a partial refund with an amount that is %s is a field error and issues nothing", async (_label, text, reason) => {
    const saleId = await webSale("approved", true);

    const outcome = await issueCreditNote(db, emitter(), saleId, text, NOW);

    expect(outcome.tone).toBe("error");
    expect(outcome.fieldErrors?.amount).toContain(reason);
    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a partial refund with an amount issues a Nota de Crédito C for exactly that, associated to the invoice", async () => {
    const saleId = await webSale("approved", true);

    const outcome = await issueCreditNote(db, emitter(), saleId, "1.500,50", NOW);

    expect(outcome.tone).toBe("ok");
    const [invoice] = await vouchersOf(db, saleId);
    expect(await creditNotesOf(db, saleId)).toMatchObject([
      { status: "authorized", amountArsMinor: 150_050, associatedVoucherId: invoice.id },
    ]);
  });

  test("a chargeback with no amount credits everything that is left", async () => {
    const saleId = await webSale("charged_back");

    const outcome = await issueCreditNote(db, emitter(), saleId, "", NOW);

    expect(outcome.tone).toBe("ok");
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "authorized", amountArsMinor: INVOICE_TOTAL }]);
  });

  test("a second click does not make a second note: what is left is zero", async () => {
    const saleId = await webSale("charged_back");
    await issueCreditNote(db, emitter(), saleId, "", NOW);

    const again = await issueCreditNote(db, emitter(), saleId, "", NOW);

    expect(again.tone).toBe("error");
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("a sale with a pending note does not get another", async () => {
    const saleId = await webSale("charged_back");
    issuer.unavailable = true;
    await issueCreditNote(db, emitter(), saleId, "", NOW);
    issuer.unavailable = false;

    const again = await issueCreditNote(db, emitter(), saleId, "", NOW);

    expect(again).toMatchObject({ tone: "error", message: expect.stringContaining("pendiente") });
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("a sale with neither a partial refund nor a chargeback is refused", async () => {
    const saleId = await webSale("approved");

    const outcome = await issueCreditNote(db, emitter(), saleId, "100", NOW);

    expect(outcome).toMatchObject({ tone: "error", message: expect.stringContaining("reembolso parcial") });
    expect(await creditNotesOf(db, saleId)).toEqual([]);
  });

  test("not a sale, or a sale without an electronic invoice, is refused", async () => {
    const manual = await manualSale("AR");

    expect((await issueCreditNote(db, emitter(), "nada", "100", NOW)).tone).toBe("error");
    expect((await issueCreditNote(db, emitter(), manual, "100", NOW)).tone).toBe("error");
  });
});

describe("retrying and listing the pending vouchers", () => {
  async function pendingInvoice(): Promise<string> {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), saleId, NOW);
    issuer.unavailable = false;
    return saleId;
  }

  test("lists them with their reason and student, oldest first", async () => {
    const saleId = await pendingInvoice();

    const pending = await listPendingVouchers(db, CONFIG);

    expect(pending).toMatchObject([{ saleId, kind: "invoice", studentName: "Lucía Alumna Reservada" }]);
    expect(await listPendingVouchers(db, { ...CONFIG, environment: "homologacion" })).toEqual([]);
  });

  test("retryOneVoucher issues that voucher; a voucher that is not pending says so", async () => {
    const saleId = await pendingInvoice();
    const [voucher] = await vouchersOf(db, saleId);

    const outcome = await retryOneVoucher(db, emitter(), voucher.id, NOW);
    const again = await retryOneVoucher(db, emitter(), voucher.id, NOW);

    expect(outcome.tone).toBe("ok");
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("issued");
    expect(again.tone).toBe("error");
    expect(await vouchersOf(db, saleId)).toHaveLength(1);
  });

  test("retryOneVoucher with ARCA still down keeps it pending and says why", async () => {
    const saleId = await pendingInvoice();
    const [voucher] = await vouchersOf(db, saleId);
    issuer.unavailable = true;

    const outcome = await retryOneVoucher(db, emitter(), voucher.id, NOW);

    expect(outcome.tone).toBe("warn");
    expect((await vouchersOf(db, saleId))[0].status).toBe("pending");
  });

  test("retryAllVouchers says how many were issued and how many stay pending", async () => {
    await pendingInvoice();
    await pendingInvoice();
    issuer.unavailable = true;

    const down = await retryAllVouchers(db, emitter(), NOW);
    issuer.unavailable = false;
    const up = await retryAllVouchers(db, emitter(), NOW);

    expect(down).toMatchObject({ tone: "warn", message: expect.stringContaining("2 siguen pendientes") });
    expect(up).toMatchObject({ tone: "ok", message: expect.stringContaining("2 comprobantes") });
    expect(await listPendingVouchers(db, CONFIG)).toEqual([]);
  });
});

describe("sharing a voucher with the student", () => {
  test("shares and stops sharing an authorized voucher; one that does not exist is refused", async () => {
    const saleId = await manualSale("AR");
    await issueManualInvoice(db, emitter(), saleId, NOW);
    const [voucher] = await vouchersOf(db, saleId);

    expect((await shareVoucher(db, voucher.id, true, NOW)).tone).toBe("ok");
    expect((await vouchersOf(db, saleId))[0].sharedAt).not.toBeNull();
    expect((await listIssuedVouchers(db))[0]).toMatchObject({ id: voucher.id, sharedAt: expect.any(Date) });

    expect((await shareVoucher(db, voucher.id, false, NOW)).tone).toBe("ok");
    expect((await vouchersOf(db, saleId))[0].sharedAt).toBeNull();
    expect((await shareVoucher(db, "00000000-0000-4000-8000-000000000000", true, NOW)).tone).toBe("error");
  });

  test("a voucher that is still pending cannot be shared", async () => {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), saleId, NOW);
    const [voucher] = await vouchersOf(db, saleId);

    expect((await shareVoucher(db, voucher.id, true, NOW)).tone).toBe("error");
  });
});

describe("the list of issued vouchers", () => {
  test("is the latest authorized ones, newest first, capped, with the environment of each", async () => {
    const first = await manualSale("AR", { paidOn: "2026-11-12" });
    const second = await manualSale("AR", { paidOn: "2026-11-13" });
    await issueManualInvoice(db, emitter(), first, NOW);
    await issueManualInvoice(db, emitter(), second, NOW);

    const issued = await listIssuedVouchers(db);
    const capped = await listIssuedVouchers(db, 1);

    expect(issued.map((row) => row.saleId)).toEqual([second, first]);
    expect(issued[0]).toMatchObject({ kind: "invoice", environment: "produccion", amountArsMinor: INVOICE_TOTAL });
    expect(capped).toHaveLength(1);
  });
});
