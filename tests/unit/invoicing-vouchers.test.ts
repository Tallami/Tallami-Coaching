import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import type { Db } from "@/db/client";
import { electronicVouchers, invoicingTurn, sales } from "@/db/schema";
import { IssuerRejectedError, IssuerUnavailableError } from "@/invoicing/issuer";
import { ISSUANCE_TURN_MS } from "@/invoicing/policy";
import { creditSale, invoiceSale, retryPendingVouchers, setVoucherShared } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_CERT_PEM,
  TEST_INVOICING_CONFIG,
  TEST_KEY_PEM,
  TEST_STUDENT_NAME,
  insertCollectedSale,
  pemBodyLines,
} from "../helpers/invoicing";
import { insertTestCustomer, insertTestSale } from "../helpers/portal";
import { seedSale } from "../helpers/sales-db";

const CONFIG = TEST_INVOICING_CONFIG;
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
/** Una hora después: cuando corre un reintento. */
const LATER = new Date(NOW.getTime() + 60 * 60 * 1000);
/** 23:30 del 30 de noviembre en Argentina: en UTC ya son las 02:30 del 1 de diciembre. */
const NEAR_MIDNIGHT = new Date("2026-12-01T02:30:00.000Z");

let db: Db;
let issuer: MemoryIssuer;
/** Los logs de la facturación (fallas por tipo e id interno): callados en la salida, revisados donde importa. */
let logged: MockInstance<typeof console.error>;

beforeEach(async () => {
  db = await createTestDb();
  issuer = new MemoryIssuer();
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function vouchersOf(saleId: string) {
  return db.select().from(electronicVouchers).where(eq(electronicVouchers.saleId, saleId));
}

async function saleRow(id: string) {
  const [row] = await db.select().from(sales).where(eq(sales.id, id));
  return row;
}

/** Desde acá, toda escritura de un comprobante falla: como un proceso que se corta en ese momento. */
async function cutVoucherWrites(): Promise<void> {
  await db.execute(
    sql`create or replace function corte_simulado() returns trigger language plpgsql as $$ begin raise exception 'corte simulado'; end $$`,
  );
  await db.execute(
    sql`create trigger corte_simulado before update on electronic_vouchers for each row execute function corte_simulado()`,
  );
}

async function restoreVoucherWrites(): Promise<void> {
  await db.execute(sql`drop trigger corte_simulado on electronic_vouchers`);
}

/** Lo que no puede aparecer nunca en un error guardado: el certificado, la clave y cada línea de ellos. */
const SECRETS = [TEST_CERT_PEM, TEST_KEY_PEM, ...pemBodyLines(TEST_CERT_PEM), ...pemBodyLines(TEST_KEY_PEM)];

describe("invoiceSale", () => {
  test("a sale collected for $67.500,00 on 13/11 gets one authorized Factura C, and the sale is marked invoiced", async () => {
    const saleId = await insertCollectedSale(db);

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({
      saleId,
      kind: "invoice",
      status: "authorized",
      number: 46,
      amountArsMinor: 6_750_000,
      issuedOn: "2026-11-13",
      late: false,
      cae: issuer.authorized.get("invoice:46")?.cae,
      caeDueOn: "2026-11-23",
      lastError: null,
      sharedAt: null,
      associatedVoucherId: null,
      environment: "homologacion",
      pointOfSale: 5,
    });
    expect(issuer.authorizeCalls).toEqual([
      {
        kind: "invoice",
        number: 46,
        date: "2026-11-13",
        amountArsMinor: 6_750_000,
        serviceFrom: "2026-11-13",
        serviceTo: "2026-11-13",
        paymentDue: "2026-11-13",
      },
    ]);
    const [stored] = await vouchersOf(saleId);
    expect(stored).toMatchObject({
      voucherType: 11,
      serviceFrom: "2026-11-13",
      serviceTo: "2026-11-13",
      paymentDue: "2026-11-13",
      attempts: 1,
    });
    expect(await saleRow(saleId)).toMatchObject({
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00005-00000046",
      invoicedOn: "2026-11-13",
    });
  });

  test("calling it twice leaves one invoice, and the issuer authorized once", async () => {
    const saleId = await insertCollectedSale(db);

    const first = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    const second = await invoiceSale(db, issuer, CONFIG, saleId, LATER);

    expect(second).toEqual(first);
    expect(await vouchersOf(saleId)).toHaveLength(1);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("two calls at once (two notices of the same payment) leave one invoice, and the issuer authorized once", async () => {
    const saleId = await insertCollectedSale(db);
    // ARCA tarda: el segundo llega mientras el primero espera la respuesta.
    issuer.beforeAuthorize = () => new Promise((resolve) => setTimeout(resolve, 20));

    await Promise.all([invoiceSale(db, issuer, CONFIG, saleId, NOW), invoiceSale(db, issuer, CONFIG, saleId, NOW)]);

    const rows = await vouchersOf(saleId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("authorized");
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await invoiceSale(db, issuer, CONFIG, saleId, LATER)).toMatchObject({ status: "authorized", number: 46 });
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a crash right after ARCA authorized is adopted by the next retry: one invoice, authorized once", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = cutVoucherWrites;

    await expect(invoiceSale(db, issuer, CONFIG, saleId, NOW)).resolves.toBeNull();

    // El intento quedó anotado antes de pedirlo: el número esperado y la hora.
    const [crashed] = await vouchersOf(saleId);
    expect(crashed).toMatchObject({ status: "pending", number: 46, attemptStartedAt: NOW });
    expect((await saleRow(saleId)).invoiceStatus).toBe("pending");

    issuer.afterAuthorize = null;
    await restoreVoucherWrites();
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);

    const [adopted] = await vouchersOf(saleId);
    expect(adopted).toMatchObject({
      status: "authorized",
      number: 46,
      cae: issuer.authorized.get("invoice:46")?.cae,
      caeDueOn: "2026-11-23",
      issuedOn: "2026-11-13",
      lastError: null,
    });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(issuer.findCalls).toEqual([{ kind: "invoice", number: 46 }]);
    expect(await saleRow(saleId)).toMatchObject({ invoiceStatus: "issued", invoiceNumber: "00005-00000046" });
  });

  test("after a crash, a retry that cannot search ARCA keeps the attempt and issues nothing; the next one adopts it", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = cutVoucherWrites;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.afterAuthorize = null;
    await restoreVoucherWrites();
    // ARCA no puede buscar, pero sí numerar y autorizar: no buscarlo no es "no existe".
    issuer.nextFindError = new IssuerUnavailableError("ARCA no respondió a la búsqueda.");

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);

    const [waiting] = await vouchersOf(saleId);
    expect(waiting).toMatchObject({ status: "pending", number: 46, attemptStartedAt: NOW });
    expect(waiting.lastError).toContain("ARCA no respondió a la búsqueda");
    expect(issuer.authorizeCalls).toHaveLength(1);

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);
    expect(await vouchersOf(saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("an attempt ARCA never authorized does not keep its number: the next sale takes it, and the retry gets the next", async () => {
    const first = await insertCollectedSale(db);
    const second = await insertCollectedSale(db, { amountMinor: 3_000_000, amountArsMinor: 3_000_000 });
    // El pedido de la primera no llegó a ARCA, pero eso no se sabe: el intento queda anotado con el 46.
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, first, NOW);

    const next = await invoiceSale(db, issuer, CONFIG, second, NOW);

    expect(next).toMatchObject({ status: "authorized", number: 46, amountArsMinor: 3_000_000 });
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);
    expect(await vouchersOf(first)).toEqual([
      expect.objectContaining({ status: "authorized", number: 47, amountArsMinor: 6_750_000, lastError: null }),
    ]);
    expect(issuer.authorized.size).toBe(2);
  });

  test("an attempt whose answer was lost is adopted before the next sale asks for a number", async () => {
    const first = await insertCollectedSale(db);
    const second = await insertCollectedSale(db, { amountMinor: 3_000_000, amountArsMinor: 3_000_000 });
    issuer.afterAuthorize = async () => {
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    };
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.afterAuthorize = null;

    const next = await invoiceSale(db, issuer, CONFIG, second, NOW);

    expect(next).toMatchObject({ status: "authorized", number: 47 });
    expect(await vouchersOf(first)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("an answer lost after ARCA authorized (unavailable) is adopted by the retry, not issued again", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = async () => {
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    };

    const lost = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(lost).toMatchObject({ status: "pending", number: 46 });
    issuer.afterAuthorize = null;
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);
    expect(await vouchersOf(saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(issuer.authorized.size).toBe(1);
  });

  test("a voucher in ARCA with the expected number but another amount is not adopted, and nothing else is issued", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = cutVoucherWrites;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.afterAuthorize = null;
    await restoreVoucherWrites();
    issuer.replace("invoice", 46, { amountArsMinor: 1_000_000 });

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);

    const [row] = await vouchersOf(saleId);
    expect(row).toMatchObject({ status: "pending", number: 46 });
    expect(row.lastError).toMatch(/46/);
    expect(row.lastError).toMatch(/importe/i);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect((await saleRow(saleId)).invoiceStatus).toBe("pending");
  });

  test("ARCA unavailable: pending, one attempt, an error without the student's data; a later retry issues it", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "pending", lastError: expect.stringContaining("ARCA no respondió") });
    expect(row?.lastError).not.toContain(TEST_STUDENT_NAME);
    expect((await vouchersOf(saleId))[0].attempts).toBe(1);
    expect((await saleRow(saleId)).invoiceStatus).toBe("pending");
    // El log lleva el tipo de falla y el id interno del comprobante, nada del alumno.
    const output = JSON.stringify(logged.mock.calls);
    expect(output).toContain("IssuerUnavailableError");
    expect(output).toContain(row?.id);
    expect(output).not.toContain(TEST_STUDENT_NAME);

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);

    expect(await vouchersOf(saleId)).toEqual([
      expect.objectContaining({ status: "authorized", number: 46, lastError: null, attempts: 2 }),
    ]);
    expect(issuer.authorized.size).toBe(1);
  });

  test("ARCA rejecting: pending with the codes in lastError, and nothing left to adopt", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerRejectedError(["10246", "10016"], "Falta la condición de IVA del receptor");

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row?.status).toBe("pending");
    expect(row?.lastError).toContain("10246");
    expect(row?.lastError).toContain("10016");
    expect(row?.lastError).toContain("Falta la condición de IVA del receptor");
    expect((await vouchersOf(saleId))[0]).toMatchObject({ number: null, attemptStartedAt: null, attempts: 1 });
  });

  test("an issuer error that carries the certificate or the key never reaches lastError", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError(`se coló el certificado ${TEST_CERT_PEM} y la clave ${TEST_KEY_PEM}`);

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row?.status).toBe("pending");
    for (const secret of SECRETS) expect(row?.lastError).not.toContain(secret);
  });

  test("collected 10 days ago it carries the collection date; 11 days ago, today's date and late", async () => {
    // Hoy es 30/11 en Argentina, aunque en UTC ya sea 1/12.
    const tenDays = await insertCollectedSale(db, { paidOn: "2026-11-20" });
    const elevenDays = await insertCollectedSale(db, { paidOn: "2026-11-19" });

    const onTime = await invoiceSale(db, issuer, CONFIG, tenDays, NEAR_MIDNIGHT);
    const late = await invoiceSale(db, issuer, CONFIG, elevenDays, NEAR_MIDNIGHT);

    expect(onTime).toMatchObject({ status: "authorized", issuedOn: "2026-11-20", late: false });
    expect(late).toMatchObject({ status: "authorized", issuedOn: "2026-11-30", late: true });
    expect(issuer.authorizeCalls[0]).toMatchObject({ date: "2026-11-20", paymentDue: "2026-11-20" });
    // El servicio es el del cobro; el vencimiento del pago no puede ser anterior al comprobante.
    expect(issuer.authorizeCalls[1]).toMatchObject({
      date: "2026-11-30",
      serviceFrom: "2026-11-19",
      serviceTo: "2026-11-19",
      paymentDue: "2026-11-30",
    });
    expect((await saleRow(elevenDays)).invoicedOn).toBe("2026-11-30");
  });

  test("a payment at 23:30 of 30/11 in Argentina (02:30 UTC of 1/12) is invoiced on 30/11, and so is its credit note", async () => {
    // `paidOn` es el día de Argentina en que se aprobó el pago, como lo guarda `applyProviderPayment`.
    const saleId = await insertCollectedSale(db, { paidOn: "2026-11-30" });

    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, NEAR_MIDNIGHT);
    const note = await creditSale(db, issuer, CONFIG, saleId, {}, NEAR_MIDNIGHT);

    expect(invoice).toMatchObject({ status: "authorized", issuedOn: "2026-11-30", late: false });
    expect(note).toMatchObject({ status: "authorized", issuedOn: "2026-11-30" });
    expect(issuer.authorizeCalls.map((request) => request.date)).toEqual(["2026-11-30", "2026-11-30"]);
  });

  test("a dollar sale entered by hand is invoiced in pesos", async () => {
    // USD 40 a 1500 pesos por dólar: $60.000,00.
    const saleId = await seedSale(db, { paidOn: "2026-11-13" });

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "authorized", amountArsMinor: 6_000_000 });
    expect(issuer.authorizeCalls[0].amountArsMinor).toBe(6_000_000);
  });

  test("if ARCA authorizes another number than the expected one, the invoice keeps the one ARCA authorized", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.skipNumbers = 1;

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "authorized", number: 47 });
    expect((await saleRow(saleId)).invoiceNumber).toBe("00005-00000047");
  });

  test("a sale not collected, collected tomorrow, or with its invoice noted by hand gets nothing", async () => {
    const customerId = await insertTestCustomer(db);
    const notCollected = await insertTestSale(db, customerId, { status: "pending", paidOn: null });
    const tomorrow = await insertCollectedSale(db, { paidOn: "2026-11-14" });
    const byHand = await insertCollectedSale(db, {
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00003-00000045",
      invoicedOn: "2026-11-13",
    });

    for (const saleId of [notCollected, tomorrow, byHand, "00000000-0000-4000-8000-000000000000", "no-es-un-id"]) {
      await expect(invoiceSale(db, issuer, CONFIG, saleId, NOW), saleId).resolves.toBeNull();
    }
    expect(await db.select().from(electronicVouchers)).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });
});

describe("the issuance turn", () => {
  test("while someone else holds it nothing is issued; once it expires it is taken, and it is released afterwards", async () => {
    const first = await insertCollectedSale(db);
    const second = await insertCollectedSale(db);
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    const othersExpiry = new Date(NOW.getTime() + ISSUANCE_TURN_MS);
    await db.update(invoicingTurn).set({ holder: "otro proceso", expiresAt: othersExpiry });

    const blocked = await invoiceSale(db, issuer, CONFIG, second, NOW);

    expect(blocked).toMatchObject({ status: "pending", number: null, lastError: null });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await db.select().from(invoicingTurn)).toEqual([expect.objectContaining({ holder: "otro proceso" })]);

    const taken = await invoiceSale(db, issuer, CONFIG, second, othersExpiry);

    expect(taken).toMatchObject({ status: "authorized", number: 47 });
    expect(await db.select().from(invoicingTurn)).toEqual([
      expect.objectContaining({ holder: null, expiresAt: null }),
    ]);
  });
});

describe("retryPendingVouchers", () => {
  test("stops at the first time ARCA does not answer instead of trying every pending voucher", async () => {
    const first = await insertCollectedSale(db, { paidOn: "2026-11-12" });
    const second = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    await invoiceSale(db, issuer, CONFIG, second, NOW);

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);

    expect((await vouchersOf(first))[0].attempts).toBe(2);
    expect((await vouchersOf(second))[0].attempts).toBe(1);

    issuer.unavailable = false;
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(2);
    // El más viejo primero: los números siguen el orden de las fechas.
    expect((await vouchersOf(first))[0].number).toBe(46);
    expect((await vouchersOf(second))[0].number).toBe(47);
  });

  test("leaves alone the pending vouchers of another environment or point of sale", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;

    await expect(retryPendingVouchers(db, issuer, { ...CONFIG, environment: "produccion" }, LATER)).resolves.toBe(0);
    await expect(retryPendingVouchers(db, issuer, { ...CONFIG, pointOfSale: 6 }, LATER)).resolves.toBe(0);

    expect((await vouchersOf(saleId))[0].status).toBe("pending");
    expect(issuer.authorizeCalls).toEqual([]);
  });
});

describe("creditSale", () => {
  async function invoicedSale(): Promise<string> {
    const saleId = await insertCollectedSale(db);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    return saleId;
  }

  test("a sale with its invoice gets a Nota de Crédito C for the total, associated to it; another call creates no other", async () => {
    const saleId = await invoicedSale();
    const [invoice] = await vouchersOf(saleId);
    const refundDay = new Date("2026-11-20T10:00:00.000-03:00");

    const note = await creditSale(db, issuer, CONFIG, saleId, {}, refundDay);

    expect(note).toMatchObject({
      saleId,
      kind: "credit_note",
      status: "authorized",
      number: 1,
      amountArsMinor: 6_750_000,
      issuedOn: "2026-11-20",
      late: false,
      associatedVoucherId: invoice.id,
    });
    expect(issuer.authorizeCalls.at(-1)).toEqual({
      kind: "credit_note",
      number: 1,
      date: "2026-11-20",
      amountArsMinor: 6_750_000,
      serviceFrom: "2026-11-13",
      serviceTo: "2026-11-13",
      paymentDue: "2026-11-20",
      associated: { kind: "invoice", number: 46, date: "2026-11-13" },
    });

    const again = await creditSale(db, issuer, CONFIG, saleId, {}, LATER);

    expect(again?.id).toBe(note?.id);
    const notes = (await vouchersOf(saleId)).filter((row) => row.kind === "credit_note");
    expect(notes).toHaveLength(1);
    expect(notes[0].voucherType).toBe(13);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("a partial amount credits that amount; one that would take the notes past the total is not created", async () => {
    const saleId = await invoicedSale();

    const partial = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 2_000_000 }, LATER);
    const tooMuch = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 4_750_001 }, LATER);
    const rest = await creditSale(db, issuer, CONFIG, saleId, {}, LATER);

    expect(partial).toMatchObject({ status: "authorized", amountArsMinor: 2_000_000 });
    expect(tooMuch).toBeNull();
    // Un reembolso total después de uno parcial anula lo que faltaba.
    expect(rest).toMatchObject({ status: "authorized", amountArsMinor: 4_750_000 });
    expect(await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1 }, LATER)).toBeNull();
    const notes = (await vouchersOf(saleId)).filter((row) => row.kind === "credit_note");
    expect(notes.map((row) => row.amountArsMinor).sort()).toEqual([2_000_000, 4_750_000]);
  });

  test("without an authorized invoice there is no credit note", async () => {
    const notInvoiced = await insertCollectedSale(db);
    const pendingInvoice = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, pendingInvoice, NOW);

    for (const saleId of [notInvoiced, pendingInvoice, "00000000-0000-4000-8000-000000000000", "no-es-un-id"]) {
      await expect(creditSale(db, issuer, CONFIG, saleId, {}, LATER), saleId).resolves.toBeNull();
    }
    await expect(creditSale(db, issuer, CONFIG, notInvoiced, { amountArsMinor: 0 }, LATER)).resolves.toBeNull();
    expect((await db.select().from(electronicVouchers)).filter((row) => row.kind === "credit_note")).toEqual([]);
  });

  test("a credit note ARCA could not take stays pending and the retry issues it once", async () => {
    const saleId = await invoicedSale();
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");

    const pending = await creditSale(db, issuer, CONFIG, saleId, {}, LATER);

    expect(pending).toMatchObject({ kind: "credit_note", status: "pending" });
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);
    const notes = (await vouchersOf(saleId)).filter((row) => row.kind === "credit_note");
    expect(notes).toEqual([expect.objectContaining({ status: "authorized", number: 1 })]);
    expect([...issuer.authorized.keys()].filter((key) => key.startsWith("credit_note"))).toEqual(["credit_note:1"]);
  });
});

describe("setVoucherShared", () => {
  test("sets and clears sharedAt; an unknown id gives false", async () => {
    const saleId = await insertCollectedSale(db);
    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    if (!invoice) throw new Error("La venta de prueba no se facturó.");

    await expect(setVoucherShared(db, invoice.id, true, LATER)).resolves.toBe(true);
    expect((await vouchersOf(saleId))[0].sharedAt).toEqual(LATER);

    await expect(setVoucherShared(db, invoice.id, true, new Date(LATER.getTime() + 1000))).resolves.toBe(true);
    expect((await vouchersOf(saleId))[0].sharedAt).toEqual(LATER);

    await expect(setVoucherShared(db, invoice.id, false, LATER)).resolves.toBe(true);
    expect((await vouchersOf(saleId))[0].sharedAt).toBeNull();

    await expect(setVoucherShared(db, "00000000-0000-4000-8000-000000000000", true, LATER)).resolves.toBe(false);
    await expect(setVoucherShared(db, "no-es-un-id", true, LATER)).resolves.toBe(false);
  });

  test("a voucher still pending cannot be shared: it has no CAE yet", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    const pending = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    if (!pending) throw new Error("La venta de prueba no dejó su factura pendiente.");

    await expect(setVoucherShared(db, pending.id, true, LATER)).resolves.toBe(false);
    expect((await vouchersOf(saleId))[0].sharedAt).toBeNull();
  });
});

describe("what the database guarantees", () => {
  /** Nombre de la restricción que rechazó la consulta (la lleva el error de Postgres). */
  async function violatedConstraint(query: PromiseLike<unknown>): Promise<string> {
    try {
      await query;
    } catch (error) {
      const { constraint } = ((error as { cause?: unknown }).cause ?? error) as { constraint?: string };
      if (constraint) return constraint;
      throw error;
    }
    throw new Error("La consulta no fue rechazada");
  }

  const voucher = (saleId: string, overrides: Partial<typeof electronicVouchers.$inferInsert> = {}) => ({
    saleId,
    kind: "invoice" as const,
    voucherType: 11,
    environment: "homologacion" as const,
    pointOfSale: 5,
    issuedOn: "2026-11-13",
    amountArsMinor: 6_750_000,
    serviceFrom: "2026-11-13",
    serviceTo: "2026-11-13",
    paymentDue: "2026-11-13",
    ...overrides,
  });

  test("one sale has one invoice at most", async () => {
    const saleId = await insertCollectedSale(db);
    await db.insert(electronicVouchers).values(voucher(saleId));

    await expect(violatedConstraint(db.insert(electronicVouchers).values(voucher(saleId)))).resolves.toBe(
      "electronic_vouchers_sale_invoice_unique",
    );
  });

  test("two authorized vouchers cannot share environment, point of sale, type and number", async () => {
    const authorized = { status: "authorized" as const, number: 46, cae: "75157992335329", caeDueOn: "2026-11-23" };
    await db.insert(electronicVouchers).values(voucher(await insertCollectedSale(db), authorized));

    await expect(
      violatedConstraint(db.insert(electronicVouchers).values(voucher(await insertCollectedSale(db), authorized))),
    ).resolves.toBe("electronic_vouchers_authorized_number_unique");
    // En otro punto de venta, o pendiente con el mismo número esperado, sí.
    await db.insert(electronicVouchers).values(voucher(await insertCollectedSale(db), { ...authorized, pointOfSale: 6 }));
    await db.insert(electronicVouchers).values(voucher(await insertCollectedSale(db), { number: 46 }));
  });

  test("an authorized voucher needs its number and its CAE, and its type matches its kind", async () => {
    const saleId = await insertCollectedSale(db);

    await expect(
      violatedConstraint(db.insert(electronicVouchers).values(voucher(saleId, { status: "authorized", number: 46 }))),
    ).resolves.toBe("electronic_vouchers_authorized_needs_data");
    await expect(violatedConstraint(db.insert(electronicVouchers).values(voucher(saleId, { voucherType: 13 })))).resolves.toBe(
      "electronic_vouchers_type_matches_kind",
    );
  });
});
