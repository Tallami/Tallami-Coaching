import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  MANUAL_ISSUE_BATCH,
  dismissCreditNote,
  issueAllManualInvoices,
  issueCreditNote,
  issueManualInvoice,
  retryAllVouchers,
  retryOneVoucher,
  shareVoucher,
} from "@/admin/billing/voucher-actions";
import { loadInvoicingView } from "@/admin/billing/invoicing-view";
import { IssuerRejectedError } from "@/invoicing/issuer";
import { listCreditsDue, listIssuedVouchers, listPendingVouchers } from "@/admin/billing/review-data";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, invoicingTurn, orders, sales } from "@/db/schema";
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

/**
 * Una venta cobrada a mano (sin pedido de Mercado Pago) de un alumno de ese país (`null`: sin país), con el nombre
 * de alumno de las ventas de prueba o con `name`.
 */
async function manualSale(
  country: string | null,
  overrides: Parameters<typeof insertCollectedSale>[1] = {},
  name?: string,
) {
  const saleId = await insertCollectedSale(db, { paymentMethod: "transfer", source: "manual", ...overrides });
  const sale = await saleRow(db, saleId);
  await db
    .update(customers)
    .set(name === undefined ? { country } : { country, name })
    .where(eq(customers.id, sale.customerId));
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

  test("a partial refund leaves the list once its credit note exists, and the list says what was credited for the rest", async () => {
    const saleId = await webSale("approved", true);
    await issueCreditNote(db, emitter(), saleId, "1000", 0, NOW);

    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
  });

  test("a chargeback stays until the invoice is credited in full, with what is left", async () => {
    const saleId = await webSale("charged_back");
    await issueCreditNote(db, emitter(), saleId, "1000", 0, NOW);

    expect(await listCreditsDue(db, CONFIG)).toMatchObject([
      { saleId, creditedArsMinor: 100_000, remainingArsMinor: INVOICE_TOTAL - 100_000 },
    ]);

    await issueCreditNote(db, emitter(), saleId, "66500", 100_000, NOW);
    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
  });

  test("a row leaves when Tallami says no credit note is needed, and it does not come back", async () => {
    const chargeback = await webSale("charged_back");
    const partial = await webSale("approved", true);

    const outcome = await dismissCreditNote(db, emitter(), chargeback, NOW);
    await dismissCreditNote(db, emitter(), partial, NOW);

    expect(outcome.tone).toBe("ok");
    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
    // Otro aviso del mismo hecho (el pago de nuevo en un reembolso parcial, un pedido más) no la vuelve a traer.
    expect((await saleRow(db, chargeback)).creditNoteDismissedAt).toBeInstanceOf(Date);
    await db.update(sales).set({ notes: `${(await saleRow(db, partial)).notes}
Otra línea.` }).where(eq(sales.id, partial));
    expect(await listCreditsDue(db, CONFIG)).toEqual([]);
    expect(await creditNotesOf(db, chargeback)).toEqual([]);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("dismissing is refused for a sale that has nothing to credit, and changes nothing", async () => {
    const plain = await webSale("approved");

    const outcome = await dismissCreditNote(db, emitter(), plain, NOW);

    expect(outcome.tone).toBe("error");
    expect((await saleRow(db, plain)).creditNoteDismissedAt).toBeNull();
    expect((await dismissCreditNote(db, emitter(), "nada", NOW)).tone).toBe("error");
  });

  test("a pending note hides the sale from the list; other environments and sales without a voucher are not listed", async () => {
    const saleId = await webSale("charged_back");
    issuer.unavailable = true;
    await issueCreditNote(db, emitter(), saleId, "", 0, NOW);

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

    const outcome = await issueCreditNote(db, emitter(), saleId, text, 0, NOW);

    expect(outcome.tone).toBe("error");
    expect(outcome.fieldErrors?.amount).toContain(reason);
    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a partial refund with an amount issues a Nota de Crédito C for exactly that, associated to the invoice", async () => {
    const saleId = await webSale("approved", true);

    const outcome = await issueCreditNote(db, emitter(), saleId, "1.500,50", 0, NOW);

    expect(outcome.tone).toBe("ok");
    const [invoice] = await vouchersOf(db, saleId);
    expect(await creditNotesOf(db, saleId)).toMatchObject([
      { status: "authorized", amountArsMinor: 150_050, associatedVoucherId: invoice.id },
    ]);
  });

  test("a chargeback with no amount credits everything that is left", async () => {
    const saleId = await webSale("charged_back");

    const outcome = await issueCreditNote(db, emitter(), saleId, "", 0, NOW);

    expect(outcome.tone).toBe("ok");
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "authorized", amountArsMinor: INVOICE_TOTAL }]);
  });

  test("a second click does not make a second note: what is left is zero", async () => {
    const saleId = await webSale("charged_back");
    await issueCreditNote(db, emitter(), saleId, "", 0, NOW);

    const again = await issueCreditNote(db, emitter(), saleId, "", 0, NOW);

    expect(again.tone).toBe("error");
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("the same partial submit twice, one after the other, makes one note", async () => {
    const saleId = await webSale("approved", true);

    const first = await issueCreditNote(db, emitter(), saleId, "20000", 0, NOW);
    const second = await issueCreditNote(db, emitter(), saleId, "20000", 0, NOW);

    expect(first.tone).toBe("ok");
    expect(second.tone).toBe("error");
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ amountArsMinor: 2_000_000 }]);
  });

  test("the same partial submit twice at once (two tabs) makes one note", async () => {
    const saleId = await webSale("approved", true);

    const outcomes = await Promise.all([
      issueCreditNote(db, emitter(), saleId, "20000", 0, NOW),
      issueCreditNote(db, emitter(), saleId, "20000", 0, NOW),
    ]);

    expect(outcomes.filter((outcome) => outcome.tone === "ok")).toHaveLength(1);
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
    expect(issuer.authorizeCalls.filter((call) => call.kind === "credit_note")).toHaveLength(1);
  });

  test("a form drawn before another note was issued is refused with a clear message, and nothing is issued", async () => {
    const saleId = await webSale("charged_back");
    await issueCreditNote(db, emitter(), saleId, "1000", 0, NOW);

    const stale = await issueCreditNote(db, emitter(), saleId, "", 0, NOW);
    const fresh = await issueCreditNote(db, emitter(), saleId, "", 100_000, NOW);

    expect(stale).toMatchObject({ tone: "error", message: expect.stringContaining("Ya hay otra nota de crédito para esta venta") });
    expect(stale.message).toContain("recargá la página");
    expect(fresh.tone).toBe("ok");
    expect(await creditNotesOf(db, saleId)).toHaveLength(2);
  });

  test("a submit without the credited total the form was drawn with is refused", async () => {
    const saleId = await webSale("charged_back");

    const outcome = await issueCreditNote(db, emitter(), saleId, "", undefined, NOW);

    expect(outcome.tone).toBe("error");
    expect(await creditNotesOf(db, saleId)).toEqual([]);
  });

  test("a sale with a pending note does not get another", async () => {
    const saleId = await webSale("charged_back");
    issuer.unavailable = true;
    await issueCreditNote(db, emitter(), saleId, "", 0, NOW);
    issuer.unavailable = false;

    const again = await issueCreditNote(db, emitter(), saleId, "", 0, NOW);

    expect(again).toMatchObject({ tone: "error", message: expect.stringContaining("pendiente") });
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("a sale with neither a partial refund nor a chargeback is refused", async () => {
    const saleId = await webSale("approved");

    const outcome = await issueCreditNote(db, emitter(), saleId, "100", 0, NOW);

    expect(outcome).toMatchObject({ tone: "error", message: expect.stringContaining("reembolso parcial") });
    expect(await creditNotesOf(db, saleId)).toEqual([]);
  });

  test("not a sale, or a sale without an electronic invoice, is refused", async () => {
    const manual = await manualSale("AR");

    expect((await issueCreditNote(db, emitter(), "nada", "100", 0, NOW)).tone).toBe("error");
    expect((await issueCreditNote(db, emitter(), manual, "100", 0, NOW)).tone).toBe("error");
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

describe("the order in which the panel issues", () => {
  const issuedOn = async (saleId: string) => {
    const [voucher] = await vouchersOf(db, saleId);
    return { issuedOn: voucher.issuedOn, late: voucher.late };
  };

  test("a batch issues the in-term sales first, oldest first, and the out-of-term one last: none is dated late by an older one", async () => {
    // La vieja se cargó primero: por orden de cobro sola saldría antes y dejaría fuera de término a las demás.
    const old = await manualSale("AR", { paidOn: "2026-10-20" });
    const twelfth = await manualSale("AR", { paidOn: "2026-11-12" });
    const tenth = await manualSale("AR", { paidOn: "2026-11-10" });

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("ok");
    expect(await issuedOn(tenth)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await issuedOn(twelfth)).toEqual({ issuedOn: "2026-11-12", late: false });
    expect(await issuedOn(old)).toEqual({ issuedOn: "2026-11-13", late: true });
  });

  test("issuing one sale first retries the older pending vouchers, so it does not push them out of term", async () => {
    const older = await manualSale("AR", { paidOn: "2026-11-10" });
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), older, NOW);
    issuer.unavailable = false;
    const newer = await manualSale("AR", { paidOn: "2026-11-12" });

    await issueManualInvoice(db, emitter(), newer, NOW);

    expect(await issuedOn(older)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await issuedOn(newer)).toEqual({ issuedOn: "2026-11-12", late: false });
  });

  test("clicking a newer sale while older in-term ones have no invoice issues nothing and names them, oldest first", async () => {
    // La lista va de la más nueva a la más vieja: emitir la de arriba primero dejaría fuera de término a las viejas.
    // El botón de una fila no emite otras ventas por su cuenta: dice cuáles van antes.
    const outOfTerm = await manualSale("AR", { paidOn: "2026-10-20" }, "Olga Vieja");
    const eleventh = await manualSale(null, { paidOn: "2026-11-11" }, "Beto Sin País");
    const tenth = await manualSale("AR", { paidOn: "2026-11-10" }, "Ana Argentina");
    const twelfth = await manualSale("AR", { paidOn: "2026-11-12" });
    const abroad = await manualSale("BR", { paidOn: "2026-11-09" }, "Caio Brasil");

    const outcome = await issueManualInvoice(db, emitter(), twelfth, NOW);

    expect(outcome).toEqual({
      tone: "error",
      message: "Primero emití las de Ana Argentina (10/11) y Beto Sin País (11/11), o usá «Emitir todas».",
    });
    expect(issuer.authorizeCalls).toEqual([]);
    for (const id of [outOfTerm, tenth, eleventh, twelfth, abroad]) expect(await vouchersOf(db, id)).toEqual([]);
  });

  test("clicking the oldest in-term sale issues only that one", async () => {
    const tenth = await manualSale("AR", { paidOn: "2026-11-10" });
    const twelfth = await manualSale("AR", { paidOn: "2026-11-12" });

    const outcome = await issueManualInvoice(db, emitter(), tenth, NOW);

    expect(outcome.tone).toBe("ok");
    expect(outcome.message).not.toContain("Primero emití");
    expect(await issuedOn(tenth)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await vouchersOf(db, twelfth)).toEqual([]);
  });

  test("the refusal comes before anything is asked of ARCA: not even the pending vouchers are retried", async () => {
    const waiting = await manualSale("AR", { paidOn: "2026-11-09" });
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), waiting, NOW);
    issuer.unavailable = false;
    await manualSale("AR", { paidOn: "2026-11-10" }, "Ana Argentina");
    const twelfth = await manualSale("AR", { paidOn: "2026-11-12" });

    const outcome = await issueManualInvoice(db, emitter(), twelfth, NOW);

    expect(outcome).toEqual({ tone: "error", message: "Primero emití la de Ana Argentina (10/11), o usá «Emitir todas»." });
    expect(issuer.authorizeCalls).toEqual([]);
    expect(await vouchersOf(db, waiting)).toMatchObject([{ status: "pending" }]);
    expect(await vouchersOf(db, twelfth)).toEqual([]);
  });

  test("with many older sales it names the five oldest and says how many more there are", async () => {
    const days = ["2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"];
    for (const [index, paidOn] of days.entries()) await manualSale("AR", { paidOn }, `Alumno ${index + 1}`);
    const newest = await manualSale("AR", { paidOn: "2026-11-13" });

    const outcome = await issueManualInvoice(db, emitter(), newest, NOW);

    expect(outcome.message).toBe(
      "Primero emití las de Alumno 1 (04/11), Alumno 2 (05/11), Alumno 3 (06/11), Alumno 4 (07/11), Alumno 5 (08/11) y 2 más, o usá «Emitir todas».",
    );
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("Emitir todas still issues the older in-term sales first, so the batch is the way to issue them all", async () => {
    const eleventh = await manualSale("AR", { paidOn: "2026-11-11" });
    const tenth = await manualSale("AR", { paidOn: "2026-11-10" });
    const twelfth = await manualSale("AR", { paidOn: "2026-11-12" });
    expect((await issueManualInvoice(db, emitter(), twelfth, NOW)).tone).toBe("error");

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("ok");
    expect(await issuedOn(tenth)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await issuedOn(eleventh)).toEqual({ issuedOn: "2026-11-11", late: false });
    expect(await issuedOn(twelfth)).toEqual({ issuedOn: "2026-11-12", late: false });
  });

  test("retrying one voucher first retries the older pending ones", async () => {
    const older = await manualSale("AR", { paidOn: "2026-11-10" });
    const newer = await manualSale("AR", { paidOn: "2026-11-12" });
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), older, NOW);
    await issueManualInvoice(db, emitter(), newer, NOW);
    issuer.unavailable = false;
    const [newerVoucher] = await vouchersOf(db, newer);

    await retryOneVoucher(db, emitter(), newerVoucher.id, NOW);

    expect(await issuedOn(older)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await issuedOn(newer)).toEqual({ issuedOn: "2026-11-12", late: false });
  });
});

describe("a pending voucher of another point of sale", () => {
  const MISTYPED = { ...CONFIG, pointOfSale: 4 };

  test("is listed with its point of sale, and a retry moves it to the configured one and issues it", async () => {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;
    await invoiceSale(db, issuer, MISTYPED, saleId, NOW);
    issuer.unavailable = false;

    const listed = await listPendingVouchers(db, CONFIG);
    expect(listed).toMatchObject([{ saleId, pointOfSale: 4, attempted: false }]);
    // La lista de lo que falta facturar no la trae (está en pendientes) y tampoco se puede marcar a mano.
    const outcome = await retryOneVoucher(db, emitter(), listed[0].id, NOW);

    expect(outcome.tone).toBe("ok");
    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", pointOfSale: 5 }]);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("issued");
  });

  test("retrying all moves the never-attempted ones too", async () => {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;
    await invoiceSale(db, issuer, MISTYPED, saleId, NOW);
    issuer.unavailable = false;

    const outcome = await retryAllVouchers(db, emitter(), NOW);

    expect(outcome.tone).toBe("ok");
    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", pointOfSale: 5 }]);
  });

  test("one that was already attempted stays where it is, and the list says so", async () => {
    const saleId = await manualSale("AR");
    issuer.commitLater = true;
    await invoiceSale(db, issuer, MISTYPED, saleId, NOW);
    issuer.commitLater = false;

    const listed = await listPendingVouchers(db, CONFIG);
    await retryAllVouchers(db, emitter(), NOW);

    expect(listed).toMatchObject([{ saleId, pointOfSale: 4, attempted: true }]);
    expect(await vouchersOf(db, saleId)).toMatchObject([{ pointOfSale: 4 }]);
    expect(await listPendingVouchers(db, CONFIG)).toMatchObject([{ saleId, pointOfSale: 4 }]);
  });

  test("the credit note of an invoice of another point of sale is still offered", async () => {
    const saleId = await webSale("charged_back");
    await db.update(electronicVouchers).set({ pointOfSale: 4 }).where(eq(electronicVouchers.saleId, saleId));

    expect(await listCreditsDue(db, CONFIG)).toMatchObject([{ saleId, pointOfSale: 4 }]);
  });
});

describe("the CUIT never shows", () => {
  const CUIT = CONFIG.cuit;
  const HYPHENATED = `${CUIT.slice(0, 2)}-${CUIT.slice(2, 10)}-${CUIT.slice(10)}`;

  test("ARCA's reason is stored and shown without the CUIT, plain or hyphenated", async () => {
    const saleId = await manualSale("AR");
    issuer.nextAuthorizeError = new IssuerRejectedError(
      ["10015"],
      `No apareció CUIT en lista de relaciones: ${CUIT} (${HYPHENATED})`,
    );

    const outcome = await issueManualInvoice(db, emitter(), saleId, NOW);

    const [voucher] = await vouchersOf(db, saleId);
    for (const text of [voucher.lastError ?? "", outcome.message]) {
      expect(text).not.toContain(CUIT);
      expect(text).not.toContain(HYPHENATED);
    }
    expect(voucher.lastError).toContain("No apareció CUIT");
  });

  test("a reason stored before, with the CUIT in it, is masked when the page reads it", async () => {
    const saleId = await manualSale("AR");
    issuer.unavailable = true;
    await issueManualInvoice(db, emitter(), saleId, NOW);
    await db
      .update(electronicVouchers)
      .set({ lastError: `Falla con ${CUIT} y con ${HYPHENATED}.` })
      .where(eq(electronicVouchers.saleId, saleId));

    const view = await loadInvoicingView(db, { on: true, config: CONFIG }, NOW);

    expect(JSON.stringify(view)).not.toContain(CUIT);
    expect(JSON.stringify(view)).not.toContain(HYPHENATED);
    expect(view.pending[0].reason).toContain("Falla con");
  });
});

describe("what the batch says when it stops", () => {
  const takeTheTurn = () =>
    db.insert(invoicingTurn).values({ id: "emision", holder: "otro-proceso", expiresAt: new Date(NOW.getTime() + 60_000) });

  test("ARCA rejecting a sale says it was rejected, the reason and which sale", async () => {
    await manualSale("AR");
    issuer.nextAuthorizeError = new IssuerRejectedError(["10016"], "La fecha no sirve.");

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("warn");
    expect(outcome.message).toContain("quedó pendiente");
    expect(outcome.message).toContain("La fecha no sirve.");
    expect(outcome.message).not.toContain("..");
    expect(outcome.message).toContain("Lucía Alumna Reservada");
  });

  test("a turn taken by another process says it is waiting its turn, not that ARCA failed", async () => {
    await manualSale("AR");
    await takeTheTurn();

    const outcome = await issueAllManualInvoices(db, emitter(), NOW);

    expect(outcome.tone).toBe("warn");
    expect(outcome.message).toContain("turno");
    expect(outcome.message).not.toContain("La fecha");
  });

  test("nothing to issue and nothing pending are different messages", async () => {
    const nothing = await issueAllManualInvoices(db, emitter(), NOW);
    expect(nothing.message).toContain("No hay ventas");
    expect(nothing.message).not.toContain("pendiente");
  });
});

describe("the list of issued vouchers keeps its order when one is shared", () => {
  test("sharing does not move it: the order is the date and the number", async () => {
    const first = await manualSale("AR");
    const second = await manualSale("AR");
    await issueManualInvoice(db, emitter(), first, NOW);
    await issueManualInvoice(db, emitter(), second, NOW);
    const [firstVoucher] = await vouchersOf(db, first);

    await shareVoucher(db, firstVoucher.id, true, NOW);

    expect((await listIssuedVouchers(db)).map((row) => row.saleId)).toEqual([second, first]);
  });
});
