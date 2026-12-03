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

// Lo que el panel de Facturación le agrega al marcado a mano: una venta con factura electrónica de producción o
// local (autorizada o pendiente) no se vuelve a pendiente, ni se marca como facturada a mano, ni como "no requiere
// factura", sea cual sea la configuración de ahora; los comprobantes de homologación (de prueba) no cuentan para
// nada. Y la lista de lo que falta facturar deja afuera lo que ya tiene su comprobante, pero nunca una venta
// cobrada sin comprobante.

const PRODUCTION = TEST_PRODUCTION_CONFIG;
const HOMOLOGATION = TEST_INVOICING_CONFIG;
const LOCAL = { ...TEST_PRODUCTION_CONFIG, environment: "local" } as const;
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

describe("a sale with a production or local electronic invoice", () => {
  test("cannot go back to pending: the invoice is already in ARCA", async () => {
    const saleId = await authorizedSale();

    const refused = markInvoicePending(db, saleId);

    await expect(refused).rejects.toBeInstanceOf(ElectronicInvoiceError);
    await expect(refused).rejects.toBeInstanceOf(InvoiceNotAllowedError);
    await expect(refused).rejects.toThrow(IN_ARCA);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("issued");
  });

  test("cannot go back to pending while its voucher is pending either", async () => {
    const saleId = await pendingSale();

    await expect(markInvoicePending(db, saleId)).rejects.toThrow(PENDING_IN_ARCA);
  });

  test.each([
    ["production", PRODUCTION],
    ["local", LOCAL],
  ])("cannot be marked by hand, nor as not requiring an invoice: %s", async (_label, config) => {
    // El comprobante pendiente no marca la venta: sigue pendiente en el panel y se podría marcar.
    const pending = await pendingSale(config);

    await expect(markInvoiced(db, [pending], HAND_MADE, NOW)).rejects.toThrow(PENDING_IN_ARCA);
    await expect(markInvoiceNotRequired(db, [pending], NOW)).rejects.toThrow(PENDING_IN_ARCA);
    expect((await saleRow(db, pending)).invoiceStatus).toBe("pending");
  });

  test("a batch with one of them changes nothing, not even the sales without a voucher", async () => {
    const withVoucher = await pendingSale();
    const plain = await insertCollectedSale(db);

    await expect(markInvoiced(db, [plain, withVoucher], HAND_MADE, NOW)).rejects.toBeInstanceOf(ElectronicInvoiceError);

    expect((await saleRow(db, plain)).invoiceStatus).toBe("pending");
  });

  test("the refusal says which sale it is: the student and the collection date", async () => {
    const withVoucher = await pendingSale();
    const plain = await insertCollectedSale(db);

    const refusal = markInvoiced(db, [plain, withVoucher], HAND_MADE, NOW);

    await expect(refusal).rejects.toThrow(PENDING_IN_ARCA);
    await expect(refusal).rejects.toThrow("Lucía Alumna Reservada");
    await expect(refusal).rejects.toThrow("cobrada el 13/11/2026");
    // Solo nombra la que tiene el comprobante, no las que se podían marcar.
    const message = await refusal.then(
      () => "",
      (error: Error) => error.message,
    );
    expect(message.match(/Lucía Alumna Reservada/g)).toHaveLength(1);
  });

  test("a sale without vouchers is marked and undone as always", async () => {
    const saleId = await insertCollectedSale(db);

    await markInvoiced(db, [saleId], HAND_MADE, NOW);
    await expect(markInvoicePending(db, saleId)).resolves.toEqual({ updated: 1 });
  });
});

describe("homologation vouchers are only a test: they never block, never hide, never count", () => {
  test("with homologation configured, the production invoice of a sale still blocks it", async () => {
    // La configuración de ahora es la de prueba; la factura de verdad (producción) tiene que seguir mandando.
    const saleId = await authorizedSale(PRODUCTION);

    await expect(markInvoicePending(db, saleId)).rejects.toThrow(IN_ARCA);
    await expect(markInvoiced(db, [saleId], HAND_MADE, NOW)).rejects.toBeInstanceOf(InvoiceNotAllowedError);
    const listed = await listUninvoicedSales(db, NOW, undefined, true);
    expect(listed.rows.map((row) => row.id)).not.toContain(saleId);
    expect(HOMOLOGATION.environment).toBe("homologacion");
  });

  test("a homologation voucher does not block marking by hand once the site is in production", async () => {
    const authorized = await authorizedSale(HOMOLOGATION);
    const pending = await pendingSale(HOMOLOGATION);

    await expect(markInvoiced(db, [authorized, pending], HAND_MADE, NOW)).resolves.toEqual({ updated: 2 });
    await expect(markInvoicePending(db, authorized)).resolves.toEqual({ updated: 1 });
  });

  test("a sale with only a homologation voucher stays on the list of what is left to invoice", async () => {
    const saleId = await authorizedSale(HOMOLOGATION);

    const listed = await listUninvoicedSales(db, NOW, undefined, true);

    expect(listed.rows.map((row) => row.id)).toEqual([saleId]);
    expect(await countUninvoicedSales(db, NOW, true)).toMatchObject({ count: 1 });
  });
});

describe("what is left to invoice, with the automation on", () => {
  async function webOrder(saleId: string, status = "approved"): Promise<void> {
    await db.insert(orders).values({
      provider: "mercadopago",
      buyerName: "Alumno web",
      item: "vodRecorded",
      amountUsdMinor: 4500,
      arsPerUsd: "1500.0000",
      amountArsMinor: 6_750_000,
      status,
      locale: "es",
      saleId,
      expiresAt: new Date("2026-12-01T00:00:00.000Z"),
    });
  }

  test("leaves out the sales that already have their voucher (the pending ones show up in Para revisar), and keeps the rest", async () => {
    const withVoucher = await pendingSale();
    const plain = await insertCollectedSale(db);

    const scoped = await listUninvoicedSales(db, NOW, undefined, true);
    const everything = await listUninvoicedSales(db, NOW);

    expect(scoped.rows.map((row) => row.id)).toEqual([plain]);
    expect(everything.rows.map((row) => row.id).sort()).toEqual([plain, withVoucher].sort());
    expect(await countUninvoicedSales(db, NOW, true)).toMatchObject({ count: 1 });
    expect(await countUninvoicedSales(db, NOW)).toMatchObject({ count: 2 });
  });

  test("a web sale collected yesterday without a voucher is listed, like any other collected sale", async () => {
    const recent = await insertCollectedSale(db, { source: "mercadopago", paidOn: "2026-11-12" });
    const old = await insertCollectedSale(db, { source: "mercadopago", paidOn: "2026-10-20" });
    const manual = await insertCollectedSale(db, { paymentMethod: "transfer", source: "manual", paidOn: "2026-11-12" });
    for (const id of [recent, old]) await webOrder(id);

    const scoped = await listUninvoicedSales(db, NOW, undefined, true);

    expect(scoped.rows.map((row) => row.id).sort()).toEqual([recent, old, manual].sort());
    expect(await countUninvoicedSales(db, NOW, true)).toMatchObject({ count: 3 });
  });
});
