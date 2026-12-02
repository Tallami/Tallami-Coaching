import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ElectronicInvoiceError,
  InvoiceNotAllowedError,
  countUninvoicedSales,
  listUninvoicedSales,
  markInvoiceNotRequired,
  markInvoicePending,
  markInvoiced,
} from "@/admin/billing/invoicing";
import type { Db } from "@/db/client";
import { orders } from "@/db/schema";
import { invoiceSale } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_INVOICING_CONFIG,
  TEST_PRODUCTION_CONFIG,
  at,
  insertCollectedSale,
  saleRow,
} from "../helpers/invoicing";

// Lo que el panel de Facturación le agrega al marcado a mano: una venta con factura electrónica (autorizada o
// pendiente) en el ambiente de ahora no se vuelve a pendiente, ni se marca como facturada a mano, ni como "no
// requiere factura"; y la lista de lo que falta facturar deja afuera lo que ya tiene su comprobante.

const PRODUCTION = TEST_PRODUCTION_CONFIG;
const HOMOLOGATION = TEST_INVOICING_CONFIG;
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
const HAND_MADE = { type: "C", number: "00003-00000045", issuedOn: "2026-11-13" } as const;
const IN_ARCA = "La factura ya está en ARCA: anulala con una nota de crédito.";
const PENDING_IN_ARCA = "Hay un comprobante pendiente en ARCA para esta venta.";

let db: Db;
let issuer: MemoryIssuer;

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

/** Una venta cobrada con su factura autorizada en `config`. */
async function authorizedSale(config = PRODUCTION): Promise<string> {
  const saleId = await insertCollectedSale(db);
  await invoiceSale(db, issuer, config, saleId, NOW);
  return saleId;
}

/** Una venta cobrada cuya factura quedó pendiente en `config` (ARCA no responde). */
async function pendingSale(config = PRODUCTION): Promise<string> {
  const saleId = await insertCollectedSale(db);
  issuer.unavailable = true;
  await invoiceSale(db, issuer, config, saleId, NOW);
  issuer.unavailable = false;
  return saleId;
}

describe("a sale with an electronic invoice in the current environment", () => {
  test("cannot go back to pending: the invoice is already in ARCA", async () => {
    const saleId = await authorizedSale();

    const refused = markInvoicePending(db, saleId, "produccion");

    await expect(refused).rejects.toBeInstanceOf(ElectronicInvoiceError);
    await expect(refused).rejects.toBeInstanceOf(InvoiceNotAllowedError);
    await expect(refused).rejects.toThrow(IN_ARCA);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("issued");
  });

  test("cannot go back to pending while its voucher is pending either", async () => {
    const saleId = await pendingSale();

    await expect(markInvoicePending(db, saleId, "produccion")).rejects.toThrow(PENDING_IN_ARCA);
  });

  test("cannot be marked as invoiced by hand, nor as not requiring an invoice", async () => {
    // En homologación la factura autorizada no marca la venta: sigue pendiente en el panel y se podría marcar.
    const authorized = await authorizedSale(HOMOLOGATION);
    const pending = await pendingSale(HOMOLOGATION);

    await expect(markInvoiced(db, [authorized], HAND_MADE, NOW, "homologacion")).rejects.toThrow(IN_ARCA);
    await expect(markInvoiceNotRequired(db, [authorized], NOW, "homologacion")).rejects.toThrow(IN_ARCA);
    await expect(markInvoiced(db, [pending], HAND_MADE, NOW, "homologacion")).rejects.toThrow(PENDING_IN_ARCA);
    await expect(markInvoiceNotRequired(db, [pending], NOW, "homologacion")).rejects.toThrow(PENDING_IN_ARCA);
    for (const id of [authorized, pending]) expect((await saleRow(db, id)).invoiceStatus).toBe("pending");
  });

  test("a batch with one of them changes nothing, not even the sales without a voucher", async () => {
    const withVoucher = await pendingSale(HOMOLOGATION);
    const plain = await insertCollectedSale(db);

    await expect(markInvoiced(db, [plain, withVoucher], HAND_MADE, NOW, "homologacion")).rejects.toBeInstanceOf(
      ElectronicInvoiceError,
    );

    expect((await saleRow(db, plain)).invoiceStatus).toBe("pending");
  });

  test("a voucher of another environment does not count", async () => {
    const saleId = await authorizedSale(HOMOLOGATION);

    await expect(markInvoiced(db, [saleId], HAND_MADE, NOW, "produccion")).resolves.toEqual({ updated: 1 });
  });

  test("a sale without vouchers is marked and undone as always", async () => {
    const saleId = await insertCollectedSale(db);

    await markInvoiced(db, [saleId], HAND_MADE, NOW, "produccion");
    await expect(markInvoicePending(db, saleId, "produccion")).resolves.toEqual({ updated: 1 });
  });
});

describe("what is left to invoice, with the automation on", () => {
  const WEB = { source: "mercadopago" } as const;

  async function webOrder(saleId: string): Promise<void> {
    await db.insert(orders).values({
      provider: "mercadopago",
      buyerName: "Alumno web",
      item: "vodRecorded",
      amountUsdMinor: 4500,
      arsPerUsd: "1500.0000",
      amountArsMinor: 6_750_000,
      status: "approved",
      locale: "es",
      saleId,
      expiresAt: new Date("2026-12-01T00:00:00.000Z"),
    });
  }

  test("leaves out the sales that already have an invoice voucher in this environment, and keeps the rest", async () => {
    const withVoucher = await pendingSale(HOMOLOGATION);
    const plain = await insertCollectedSale(db);

    const scoped = await listUninvoicedSales(db, NOW, undefined, { environment: "homologacion" });
    const everything = await listUninvoicedSales(db, NOW);

    expect(scoped.rows.map((row) => row.id)).toEqual([plain]);
    expect(everything.rows.map((row) => row.id).sort()).toEqual([plain, withVoucher].sort());
    expect(await countUninvoicedSales(db, NOW, { environment: "homologacion" })).toMatchObject({ count: 1 });
    expect(await countUninvoicedSales(db, NOW)).toMatchObject({ count: 2 });
  });

  test("a voucher of another environment leaves the sale on the list", async () => {
    const saleId = await authorizedSale(HOMOLOGATION);

    const scoped = await listUninvoicedSales(db, NOW, undefined, { environment: "produccion" });

    expect(scoped.rows.map((row) => row.id)).toEqual([saleId]);
  });

  test("leaves out the web sales of the last 10 days (the daily task issues them) and keeps the older ones", async () => {
    const recent = await insertCollectedSale(db, { ...WEB, paidOn: "2026-11-10" });
    const old = await insertCollectedSale(db, { ...WEB, paidOn: "2026-10-20" });
    const manual = await insertCollectedSale(db, { paymentMethod: "transfer", source: "manual", paidOn: "2026-11-12" });
    for (const id of [recent, old]) await webOrder(id);

    const scoped = await listUninvoicedSales(db, NOW, undefined, { environment: "produccion" });

    expect(scoped.rows.map((row) => row.id).sort()).toEqual([old, manual].sort());
  });
});
