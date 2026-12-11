import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadSaleVouchersView } from "@/admin/billing/invoicing-view";
import {
  ISSUED_LIST_LIMIT,
  listCreditsDue,
  listIssuedVouchers,
  listSaleVouchers,
  saleCreditState,
} from "@/admin/billing/review-data";
import { issueCreditNote, issueSaleCreditNote } from "@/admin/billing/voucher-actions";
import type { Db } from "@/db/client";
import { isUuid } from "@/db/uuid";
import { electronicVouchers, orders } from "@/db/schema";
import type { InvoicingSetup } from "@/invoicing/config";
import { creditSale, invoiceSale } from "@/invoicing/vouchers";
import { partialRefundMarkFor } from "@/payments/apply";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_INVOICING_CONFIG,
  TEST_PRODUCTION_CONFIG,
  at,
  creditNotesOf,
  insertCollectedSale,
  vouchersOf,
} from "../helpers/invoicing";

// La ficha de una venta muestra todos sus comprobantes, de todos los ambientes y sin el tope de la lista de
// Facturación: uno viejo sigue al alcance, con su PDF y "Compartir en su portal". Y deja emitir una nota de crédito
// de su factura autorizada por el monto que escribe Tallami (por ejemplo, la de un segundo reembolso parcial), con la
// misma guarda que el formulario de "Para revisar": lo que anulaban las notas cuando se dibujó.

const CONFIG = TEST_PRODUCTION_CONFIG;
const ON: InvoicingSetup = { on: true, config: CONFIG };
const OFF: InvoicingSetup = { on: false, missing: ["ARCA_CUIT"] };
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
const INVOICE_TOTAL = 6_750_000;
const STALE = "Ya hay otra nota de crédito para esta venta";

let db: Db;
let issuer: MemoryIssuer;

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

/** Una venta cobrada con su Factura C autorizada en producción, por $ 67.500. */
async function invoicedSale(overrides: Parameters<typeof insertCollectedSale>[1] = {}): Promise<string> {
  const saleId = await insertCollectedSale(db, overrides);
  const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
  expect(row?.status).toBe("authorized");
  return saleId;
}

/** Una venta de la web con su factura y un reembolso parcial avisado por Mercado Pago. */
async function partiallyRefundedSale(): Promise<string> {
  const paymentId = "551";
  const saleId = await invoicedSale({ notes: `${partialRefundMarkFor("mercadopago", paymentId)}, avisado el 13/11/2026.` });
  await db.insert(orders).values({
    provider: "mercadopago",
    buyerName: "Alumno web",
    item: "vodRecorded",
    amountUsdMinor: 4500,
    arsPerUsd: "1500.0000",
    amountArsMinor: INVOICE_TOTAL,
    status: "approved",
    providerPaymentId: paymentId,
    locale: "es",
    saleId,
    expiresAt: new Date("2026-12-01T00:00:00.000Z"),
  });
  return saleId;
}

/** Un comprobante autorizado de producción escrito directo en la base: para llenar la lista sin pedirle nada a ARCA. */
function authorizedRow(saleId: string, kind: "invoice" | "credit_note", number: number, issuedOn: string, associatedVoucherId?: string) {
  return {
    saleId,
    kind,
    voucherType: kind === "invoice" ? 11 : 13,
    environment: "produccion" as const,
    pointOfSale: 5,
    number,
    issuedOn,
    amountArsMinor: 1000,
    serviceFrom: issuedOn,
    serviceTo: issuedOn,
    paymentDue: issuedOn,
    cae: `7515799${String(number).padStart(7, "0")}`,
    caeDueOn: "2026-12-31",
    status: "authorized" as const,
    associatedVoucherId: associatedVoucherId ?? null,
  };
}

describe("the vouchers of a sale", () => {
  test("are all of its vouchers, of every environment (the real ones first), each invoice before its notes, and none of another sale", async () => {
    const saleId = await insertCollectedSale(db);
    await invoiceSale(db, new MemoryIssuer(), TEST_INVOICING_CONFIG, saleId, NOW);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 100_000 }, NOW);
    await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 200_000 }, NOW);
    await invoicedSale();

    const rows = await listSaleVouchers(db, saleId);

    expect(rows.map(({ kind, environment, number }) => [kind, environment, number])).toEqual([
      ["invoice", "produccion", 46],
      ["credit_note", "produccion", 1],
      ["credit_note", "produccion", 2],
      ["invoice", "homologacion", 46],
    ]);
    expect(await listSaleVouchers(db, "no-es-un-id")).toEqual([]);
  });

  test("a voucher older than the latest ones of the issued list is still on its sale, with its PDF and its share button", async () => {
    // La venta de la factura vieja, y otra con más comprobantes nuevos que el tope de la lista de Facturación.
    const oldSale = await insertCollectedSale(db, { paidOn: "2026-11-01" });
    const busySale = await insertCollectedSale(db);
    const [oldInvoice] = await db.insert(electronicVouchers).values(authorizedRow(oldSale, "invoice", 40, "2026-11-01")).returning();
    const [busyInvoice] = await db.insert(electronicVouchers).values(authorizedRow(busySale, "invoice", 41, "2026-11-12")).returning();
    await db.insert(electronicVouchers).values(
      Array.from({ length: ISSUED_LIST_LIMIT }, (_, index) => authorizedRow(busySale, "credit_note", index + 1, "2026-11-12", busyInvoice.id)),
    );

    const issued = await listIssuedVouchers(db);
    const view = await loadSaleVouchersView(db, oldSale, ON);

    expect(issued).toHaveLength(ISSUED_LIST_LIMIT);
    expect(issued.map((row) => row.id)).not.toContain(oldInvoice.id);
    expect(view.canDownload).toBe(true);
    expect(view.vouchers).toEqual([
      {
        id: oldInvoice.id,
        kindLabel: "Factura C",
        number: "00005-00000040",
        date: "01/11/2026",
        amount: "$ 10,00",
        cae: "75157990000040",
        isTrial: false,
        isPending: false,
        late: false,
        shared: false,
      },
    ]);
  });

  test("a pending voucher is listed as pending, without a number or a CAE", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    const view = await loadSaleVouchersView(db, saleId, ON);

    expect(view.vouchers).toMatchObject([{ kindLabel: "Factura C", isPending: true, number: null, cae: null }]);
    expect(view.credit).toBeNull();
  });

  test("the ones of a test environment are marked, and a shared one says so", async () => {
    const saleId = await insertCollectedSale(db);
    await invoiceSale(db, new MemoryIssuer(), TEST_INVOICING_CONFIG, saleId, NOW);
    const [trial] = await vouchersOf(db, saleId);
    await db.update(electronicVouchers).set({ sharedAt: NOW });

    const view = await loadSaleVouchersView(db, saleId, ON);

    expect(view.vouchers).toMatchObject([{ id: trial.id, isTrial: true, shared: true }]);
  });

  test("never carries the CUIT or the data of the issuer", async () => {
    const saleId = await invoicedSale();

    const text = JSON.stringify(await loadSaleVouchersView(db, saleId, ON));

    for (const secret of [CONFIG.cuit, CONFIG.issuer.name, CONFIG.issuer.address, CONFIG.issuer.grossIncomeId]) {
      expect(text).not.toContain(secret);
    }
  });

  test("with the invoicing off the vouchers are listed, without the PDF and without the credit note form", async () => {
    const saleId = await invoicedSale();

    const view = await loadSaleVouchersView(db, saleId, OFF);

    expect(view.vouchers).toHaveLength(1);
    expect(view.canDownload).toBe(false);
    expect(view.credit).toBeNull();
  });
});

describe("the credit note form of the sale page", () => {
  test("is offered for an authorized invoice of this environment, with what is credited and what is left", async () => {
    const saleId = await invoicedSale();
    await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 100_000 }, NOW);

    const view = await loadSaleVouchersView(db, saleId, ON);

    const invoiceId = await invoiceIdOf(saleId);
    expect(invoiceId).toBeDefined();
    expect(saleCreditState(await listSaleVouchers(db, saleId), "produccion")).toEqual({
      state: "open",
      creditedArsMinor: 100_000,
      remainingArsMinor: INVOICE_TOTAL - 100_000,
      invoiceNumber: 46,
      invoiceId,
      pointOfSale: 5,
    });
    expect(view.credit).toEqual({
      invoiceId,
      invoice: "Factura C 00005-00000046",
      credited: "$ 1.000,00",
      creditedMinor: 100_000,
      remaining: "$ 66.500,00",
    });
  });

  test("is not offered without an authorized invoice of this environment, with a pending note or with nothing left", async () => {
    const trialOnly = await insertCollectedSale(db);
    await invoiceSale(db, new MemoryIssuer(), TEST_INVOICING_CONFIG, trialOnly, NOW);
    const withPendingNote = await invoicedSale();
    issuer.unavailable = true;
    await creditSale(db, issuer, CONFIG, withPendingNote, { amountArsMinor: 100_000 }, NOW);
    issuer.unavailable = false;
    const credited = await invoicedSale();
    await creditSale(db, issuer, CONFIG, credited, {}, NOW);

    const states = await Promise.all(
      [trialOnly, withPendingNote, credited].map(async (id) => saleCreditState(await listSaleVouchers(db, id), "produccion")),
    );

    expect(states).toEqual([{ state: "no_invoice" }, { state: "pending_note" }, { state: "credited" }]);
    for (const id of [trialOnly, withPendingNote, credited]) expect((await loadSaleVouchersView(db, id, ON)).credit).toBeNull();
  });
});

/** El id de la Factura C de producción de la venta: lo que el formulario de la ficha manda junto con el monto. */
async function invoiceIdOf(saleId: string): Promise<string | undefined> {
  if (!isUuid(saleId)) return undefined;
  return (await vouchersOf(db, saleId)).find((row) => row.kind === "invoice" && row.environment === "produccion")?.id;
}

/** El envío del formulario de la ficha, tal como lo dibujó la página: con el total anulado y la factura que mostraba. */
async function submitFromSalePage(saleId: string, amountText: string, credited: number | undefined) {
  return issueSaleCreditNote(db, emitter(), saleId, amountText, credited, await invoiceIdOf(saleId), NOW);
}

describe("issueSaleCreditNote", () => {
  test("issues a Nota de Crédito C for exactly the amount written, associated to the invoice", async () => {
    const saleId = await invoicedSale();

    const outcome = await submitFromSalePage(saleId, "1.500,50", 0);

    expect(outcome).toEqual({ tone: "ok", message: "Nota de crédito C 00005-00000001 emitida por $ 1.500,50." });
    const [invoice] = await vouchersOf(db, saleId);
    expect(await creditNotesOf(db, saleId)).toMatchObject([
      { status: "authorized", amountArsMinor: 150_050, associatedVoucherId: invoice.id },
    ]);
  });

  test.each([
    ["empty", "", "Escribí cuánto"],
    ["zero", "0", "mayor a cero"],
    ["negative", "-500", "no es válido"],
    ["not a number", "mucho", "no es válido"],
    ["more than what is left", "67.501,00", "No puede pasar de lo que queda por anular: $ 67.500,00."],
  ])("an amount that is %s is a field error and issues nothing", async (_label, text, reason) => {
    const saleId = await invoicedSale();

    const outcome = await submitFromSalePage(saleId, text, 0);

    expect(outcome.tone).toBe("error");
    expect(outcome.fieldErrors?.amount).toContain(reason);
    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls.filter((call) => call.kind === "credit_note")).toEqual([]);
  });

  test("a second partial refund gets its note from the sale page once the review list dropped the sale", async () => {
    const saleId = await partiallyRefundedSale();
    expect((await issueCreditNote(db, emitter(), saleId, "1000", 0, NOW)).tone).toBe("ok");
    expect(await listCreditsDue(db, CONFIG)).toEqual([]);

    const second = await submitFromSalePage(saleId, "2000", 100_000);

    expect(second.tone).toBe("ok");
    expect((await creditNotesOf(db, saleId)).map((note) => note.amountArsMinor).sort()).toEqual([100_000, 200_000]);
    expect(saleCreditState(await listSaleVouchers(db, saleId), "produccion")).toMatchObject({
      state: "open",
      creditedArsMinor: 300_000,
      remainingArsMinor: INVOICE_TOTAL - 300_000,
    });
  });

  test("a form drawn before another note was issued is refused, and nothing is issued", async () => {
    const saleId = await invoicedSale();
    await submitFromSalePage(saleId, "1000", 0);

    const stale = await submitFromSalePage(saleId, "1000", 0);

    expect(stale).toMatchObject({ tone: "error", message: expect.stringContaining(STALE) });
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("a submit without the credited total the form was drawn with is refused", async () => {
    const saleId = await invoicedSale();

    for (const credited of [undefined, -1, 1.5]) {
      expect((await submitFromSalePage(saleId, "1000", credited)).message).toContain(STALE);
    }
    expect(await creditNotesOf(db, saleId)).toEqual([]);
  });

  test("a submit without the invoice the form was drawn with, or with another one, is refused, and nothing is issued", async () => {
    const saleId = await invoicedSale();
    const other = await invoicedSale();
    const otherInvoice = await invoiceIdOf(other);

    for (const invoiceId of [undefined, "", "no-es-un-id", otherInvoice, "00000000-0000-4000-8000-000000000000"]) {
      const outcome = await issueSaleCreditNote(db, emitter(), saleId, "1000", 0, invoiceId, NOW);
      expect(outcome.tone, String(invoiceId)).toBe("error");
    }
    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(await creditNotesOf(db, other)).toEqual([]);
    expect(issuer.authorizeCalls.filter((call) => call.kind === "credit_note")).toEqual([]);
  });

  test("creditSale compares the invoice inside its locked transaction: the invoice of the environment is another one", async () => {
    const saleId = await invoicedSale();
    const invoiceId = await invoiceIdOf(saleId);
    const unknown = "00000000-0000-4000-8000-000000000000";

    const stale = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1000, expectedInvoiceId: unknown }, NOW);
    const same = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1000, expectedInvoiceId: invoiceId }, NOW);

    expect(stale).toBeNull();
    expect(same).toMatchObject({ status: "authorized", amountArsMinor: 1000 });
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("the same submit twice at once (two tabs) makes one note: the guard runs again inside the locked transaction", async () => {
    const saleId = await invoicedSale();

    const outcomes = await Promise.all([
      submitFromSalePage(saleId, "20000", 0),
      submitFromSalePage(saleId, "20000", 0),
    ]);

    expect(outcomes.map((outcome) => outcome.tone).sort()).toEqual(["error", "ok"]);
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ amountArsMinor: 2_000_000 }]);
    expect(issuer.authorizeCalls.filter((call) => call.kind === "credit_note")).toHaveLength(1);
  });

  test("with ARCA down the note stays pending and says so; while it waits no other note is issued", async () => {
    const saleId = await invoicedSale();
    issuer.unavailable = true;

    const first = await submitFromSalePage(saleId, "1000", 0);
    issuer.unavailable = false;
    const second = await submitFromSalePage(saleId, "1000", 100_000);

    expect(first).toMatchObject({ tone: "warn", message: expect.stringContaining("pendiente en ARCA") });
    expect(second).toMatchObject({ tone: "error", message: expect.stringContaining("pendiente") });
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "pending" }]);
  });

  test("an invoice credited in full is refused", async () => {
    const saleId = await invoicedSale();
    await creditSale(db, issuer, CONFIG, saleId, {}, NOW);

    const outcome = await submitFromSalePage(saleId, "1000", INVOICE_TOTAL);

    expect(outcome).toMatchObject({ tone: "error", message: expect.stringContaining("anulada por completo") });
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
  });

  test("without an authorized invoice of this environment, or without a sale, it is refused", async () => {
    const trialOnly = await insertCollectedSale(db);
    await invoiceSale(db, new MemoryIssuer(), TEST_INVOICING_CONFIG, trialOnly, NOW);
    const withoutVoucher = await insertCollectedSale(db);

    for (const id of [trialOnly, withoutVoucher, "no-es-un-id", "00000000-0000-4000-8000-000000000000"]) {
      expect((await submitFromSalePage(id, "1000", 0)).tone, id).toBe("error");
    }
    expect(issuer.authorizeCalls).toEqual([]);
  });
});
