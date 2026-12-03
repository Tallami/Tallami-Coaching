import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import type { Db } from "@/db/client";
import { electronicVouchers, invoicingTurn, sales } from "@/db/schema";
import { IssuerRejectedError, IssuerUnavailableError } from "@/invoicing/issuer";
import { ATTEMPT_GRACE_MS, ISSUANCE_TURN_MS } from "@/invoicing/policy";
import { invoiceSale, retryPendingVouchers, setVoucherShared } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_CERT_PEM,
  TEST_INVOICING_CONFIG,
  TEST_KEY_PEM,
  TEST_PRODUCTION_CONFIG,
  TEST_STUDENT_NAME,
  after,
  at,
  cutVoucherWrites,
  deferred,
  insertCollectedSale,
  pemBodyLines,
  restoreVoucherWrites,
  saleRow,
  vouchersOf,
} from "../helpers/invoicing";
import { insertTestCustomer, insertTestSale } from "../helpers/portal";
import { seedSale } from "../helpers/sales-db";

const CONFIG = TEST_PRODUCTION_CONFIG;
const HOMOLOGATION = TEST_INVOICING_CONFIG;
const MINUTE_MS = 60_000;
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
/** Una hora después: cuando corre un reintento, ya fuera de la espera de un intento sin respuesta. */
const LATER = after(NOW, 60 * MINUTE_MS);
/** 23:30 del 30 de noviembre en Argentina: en UTC ya son las 02:30 del 1 de diciembre. */
const NEAR_MIDNIGHT = new Date("2026-12-01T02:30:00.000Z");

let db: Db;
let issuer: MemoryIssuer;
/** Los logs de la facturación (fallas por tipo e id interno): callados en la salida, revisados donde importa. */
let logged: MockInstance<typeof console.error>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW);
  db = await createTestDb();
  issuer = new MemoryIssuer();
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Lo que no puede aparecer nunca en un error guardado: el certificado, la clave y cada línea de ellos. */
const SECRETS = [TEST_CERT_PEM, TEST_KEY_PEM, ...pemBodyLines(TEST_CERT_PEM), ...pemBodyLines(TEST_KEY_PEM)];

/** Una venta de $30.000,00: otra que la de las ventas de prueba, para distinguir sus comprobantes. */
function otherSale(overrides: Parameters<typeof insertCollectedSale>[1] = {}) {
  return insertCollectedSale(db, { amountMinor: 3_000_000, amountArsMinor: 3_000_000, ...overrides });
}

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
      environment: "produccion",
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
    const [stored] = await vouchersOf(db, saleId);
    expect(stored).toMatchObject({
      voucherType: 11,
      serviceFrom: "2026-11-13",
      serviceTo: "2026-11-13",
      paymentDue: "2026-11-13",
      attempts: 1,
    });
    expect(await saleRow(db, saleId)).toMatchObject({
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00005-00000046",
      invoicedOn: "2026-11-13",
    });
  });

  test("calling it twice leaves one invoice, and the issuer authorized once", async () => {
    const saleId = await insertCollectedSale(db);

    const first = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    const second = await invoiceSale(db, issuer, CONFIG, saleId, at(LATER));

    expect(second).toEqual(first);
    expect(await vouchersOf(db, saleId)).toHaveLength(1);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("two calls at once (two notices of the same payment) leave one invoice, and the issuer authorized once", async () => {
    const saleId = await insertCollectedSale(db);
    // ARCA tarda: el segundo llega mientras el primero espera la respuesta.
    issuer.beforeAuthorize = () => new Promise((resolve) => setTimeout(resolve, 20));

    await Promise.all([invoiceSale(db, issuer, CONFIG, saleId, NOW), invoiceSale(db, issuer, CONFIG, saleId, NOW)]);

    const rows = await vouchersOf(db, saleId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("authorized");
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await invoiceSale(db, issuer, CONFIG, saleId, at(LATER))).toMatchObject({ status: "authorized", number: 46 });
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a crash right after ARCA authorized is adopted by the next retry: one invoice, authorized once", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = () => cutVoucherWrites(db);

    await expect(invoiceSale(db, issuer, CONFIG, saleId, NOW)).resolves.toBeNull();

    // El intento quedó anotado antes de pedirlo: el número esperado y la hora.
    const [crashed] = await vouchersOf(db, saleId);
    expect(crashed).toMatchObject({ status: "pending", number: 46, attemptStartedAt: NOW });
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("pending");

    issuer.afterAuthorize = null;
    await restoreVoucherWrites(db);
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);

    const [adopted] = await vouchersOf(db, saleId);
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
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "issued", invoiceNumber: "00005-00000046" });
  });

  test("after a crash, a retry that cannot search ARCA keeps the attempt and issues nothing; the next one adopts it", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = () => cutVoucherWrites(db);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.afterAuthorize = null;
    await restoreVoucherWrites(db);
    // ARCA no puede buscar, pero sí numerar y autorizar: no buscarlo no es "no existe".
    issuer.nextFindError = new IssuerUnavailableError("ARCA no respondió a la búsqueda.");

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(0);

    const [waiting] = await vouchersOf(db, saleId);
    expect(waiting).toMatchObject({ status: "pending", number: 46, attemptStartedAt: NOW });
    expect(waiting.lastError).toContain("ARCA no respondió a la búsqueda");
    expect(issuer.authorizeCalls).toHaveLength(1);

    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(1);
    expect(await vouchersOf(db, saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("inside the grace window, an unanswered attempt ARCA does not show yet blocks its type: nothing new is asked", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    // El pedido de la primera quedó sin respuesta: no se sabe si ARCA lo va a autorizar.
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, first, NOW);

    const waiting = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, 5 * MINUTE_MS)));

    expect(waiting).toMatchObject({ status: "pending", number: null });
    expect(waiting?.lastError).toMatch(/46/);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect((await vouchersOf(db, first))[0]).toMatchObject({ status: "pending", number: 46, attemptStartedAt: NOW });
  });

  test("after the grace window, a number ARCA never authorized is free: the next sale takes it and the retry the next", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, first, NOW);

    const next = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, ATTEMPT_GRACE_MS + MINUTE_MS)));

    expect(next).toMatchObject({ status: "authorized", number: 46, amountArsMinor: 3_000_000 });
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    expect(await vouchersOf(db, first)).toEqual([
      expect.objectContaining({ status: "authorized", number: 47, amountArsMinor: 6_750_000, lastError: null }),
    ]);
    expect(issuer.authorized.size).toBe(2);
  });

  test("a request ARCA commits after its answer was lost is never asked again: exactly one voucher", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.commitLater = true;

    const lost = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(lost).toMatchObject({ status: "pending", number: 46 });
    issuer.commitLater = false;
    // Al rato ARCA todavía no lo muestra: dentro de la espera no se pide otro.
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, MINUTE_MS)))).resolves.toBe(0);
    expect(issuer.authorizeCalls).toHaveLength(1);

    issuer.commitPending();
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, 2 * MINUTE_MS)))).resolves.toBe(1);

    expect(await vouchersOf(db, saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorized.size).toBe(1);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("after the grace window, an attempt ARCA still does not have is asked once more: exactly one voucher", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.commitLater = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    // ARCA nunca lo procesó.
    issuer.commitLater = false;

    await expect(
      retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, ATTEMPT_GRACE_MS + MINUTE_MS))),
    ).resolves.toBe(1);

    expect(await vouchersOf(db, saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorized.size).toBe(1);
  });

  test("an attempt whose answer was lost is adopted before the next sale asks for a number", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    issuer.afterAuthorize = async () => {
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    };
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.afterAuthorize = null;

    const next = await invoiceSale(db, issuer, CONFIG, second, NOW);

    expect(next).toMatchObject({ status: "authorized", number: 47 });
    expect(await vouchersOf(db, first)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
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
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    expect(await vouchersOf(db, saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(issuer.authorized.size).toBe(1);
  });

  test("a voucher in ARCA with the expected number but another amount is not adopted, and nothing else is issued", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = () => cutVoucherWrites(db);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.afterAuthorize = null;
    await restoreVoucherWrites(db);
    issuer.replace("invoice", 46, { amountArsMinor: 1_000_000 });

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(0);
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);

    const [row] = await vouchersOf(db, saleId);
    expect(row).toMatchObject({ status: "pending", number: 46 });
    expect(row.lastError).toMatch(/46/);
    expect(row.lastError).toMatch(/importe/i);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("pending");
  });

  test("nor is one with the expected number and amount but another date", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.afterAuthorize = () => cutVoucherWrites(db);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.afterAuthorize = null;
    await restoreVoucherWrites(db);
    issuer.replace("invoice", 46, { date: "2026-11-12" });

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(0);

    const [row] = await vouchersOf(db, saleId);
    expect(row).toMatchObject({ status: "pending", number: 46 });
    expect(row.lastError).toMatch(/fecha/i);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("ARCA unavailable: pending, one attempt, an error without the student's data; a later retry issues it", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "pending", lastError: expect.stringContaining("ARCA no respondió") });
    expect(row?.lastError).not.toContain(TEST_STUDENT_NAME);
    expect((await vouchersOf(db, saleId))[0].attempts).toBe(1);
    expect((await saleRow(db, saleId)).invoiceStatus).toBe("pending");
    // El log lleva el tipo de falla y el id interno del comprobante, nada del alumno.
    const output = JSON.stringify(logged.mock.calls);
    expect(output).toContain("IssuerUnavailableError");
    expect(output).toContain(row?.id);
    expect(output).not.toContain(TEST_STUDENT_NAME);

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);

    expect(await vouchersOf(db, saleId)).toEqual([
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
    expect((await vouchersOf(db, saleId))[0]).toMatchObject({ number: null, attemptStartedAt: null, attempts: 1 });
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

    const onTime = await invoiceSale(db, issuer, CONFIG, tenDays, at(NEAR_MIDNIGHT));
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
    expect((await saleRow(db, elevenDays)).invoicedOn).toBe("2026-11-30");
  });

  test("a sale collected before the date of the last authorized invoice goes with that date, late, never earlier", async () => {
    const recent = await insertCollectedSale(db);
    const older = await otherSale({ paidOn: "2026-11-10" });
    await invoiceSale(db, issuer, CONFIG, recent, NOW);

    const row = await invoiceSale(db, issuer, CONFIG, older, NOW);

    expect(row).toMatchObject({ status: "authorized", number: 47, issuedOn: "2026-11-13", late: true });
    expect(issuer.authorizeCalls[1]).toMatchObject({
      date: "2026-11-13",
      serviceFrom: "2026-11-10",
      serviceTo: "2026-11-10",
      paymentDue: "2026-11-13",
    });
    expect((await saleRow(db, older)).invoicedOn).toBe("2026-11-13");
  });

  test("a payment at 23:30 of 30/11 in Argentina (02:30 UTC of 1/12) is invoiced on 30/11", async () => {
    // `paidOn` es el día de Argentina en que se aprobó el pago, como lo guarda `applyProviderPayment`.
    const saleId = await insertCollectedSale(db, { paidOn: "2026-11-30" });

    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, at(NEAR_MIDNIGHT));

    expect(invoice).toMatchObject({ status: "authorized", issuedOn: "2026-11-30", late: false });
    expect(issuer.authorizeCalls.map((request) => request.date)).toEqual(["2026-11-30"]);
  });

  test("a dollar sale entered by hand is invoiced in pesos", async () => {
    // USD 40 a 1500 pesos por dólar: $60.000,00.
    const saleId = await seedSale(db, { paidOn: "2026-11-13" });

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "authorized", amountArsMinor: 6_000_000 });
    expect(issuer.authorizeCalls[0].amountArsMinor).toBe(6_000_000);
  });

  test("if ARCA authorizes another number than the expected one, the invoice keeps it and it is logged", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const saleId = await insertCollectedSale(db);
    issuer.skipNumbers = 1;

    const row = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(row).toMatchObject({ status: "authorized", number: 47 });
    expect((await saleRow(db, saleId)).invoiceNumber).toBe("00005-00000047");
    expect(warned).toHaveBeenCalledOnce();
    expect(String(warned.mock.calls[0][0])).toMatch(/47.*46/);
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

  test("an authorized invoice whose sale lost its marking marks it again, without asking ARCA", async () => {
    const saleId = await insertCollectedSale(db);
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    await db
      .update(sales)
      .set({ invoiceStatus: "pending", invoiceType: null, invoiceNumber: null, invoicedOn: null })
      .where(eq(sales.id, saleId));

    const again = await invoiceSale(db, issuer, CONFIG, saleId, at(LATER));

    expect(again).toMatchObject({ status: "authorized", number: 46 });
    expect(await saleRow(db, saleId)).toMatchObject({
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00005-00000046",
      invoicedOn: "2026-11-13",
    });
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a last number from ARCA below the highest one already authorized is ARCA unavailable: nothing is asked", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    // ARCA contesta un último número viejo (una réplica atrasada): con eso se pisaría el 46.
    issuer.last.invoice = 40;

    const row = await invoiceSale(db, issuer, CONFIG, second, NOW);

    expect(row).toMatchObject({ status: "pending", number: null });
    expect(row?.lastError).toMatch(/40/);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });
});

describe("the issuance turn", () => {
  test("it runs on the real clock: while someone else holds it nothing is issued; once expired it is taken and released", async () => {
    const first = await insertCollectedSale(db);
    const second = await insertCollectedSale(db);
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    const othersExpiry = after(NOW, ISSUANCE_TURN_MS);
    await db.update(invoicingTurn).set({ holder: "otro proceso", expiresAt: othersExpiry });

    // El "ahora" del negocio no cuenta para el turno: un día más tarde en las fechas sigue tomado.
    const blocked = await invoiceSale(db, issuer, CONFIG, second, after(NOW, 24 * 60 * MINUTE_MS));

    expect(blocked).toMatchObject({ status: "pending", number: null, lastError: null });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await db.select().from(invoicingTurn)).toEqual([expect.objectContaining({ holder: "otro proceso" })]);

    const taken = await invoiceSale(db, issuer, CONFIG, second, at(othersExpiry));

    expect(taken).toMatchObject({ status: "authorized", number: 47 });
    expect(await db.select().from(invoicingTurn)).toEqual([expect.objectContaining({ holder: null, expiresAt: null })]);
  });

  test("a turn that expires under a live holder never leads to a second authorize", async () => {
    const saleId = await insertCollectedSale(db);
    // El primero toma el turno y se queda esperando el último número.
    const slowReached = deferred();
    const slowGate = deferred();
    issuer.beforeLastNumber = async () => {
      issuer.beforeLastNumber = null;
      slowReached.resolve();
      await slowGate.promise;
    };
    const slow = invoiceSale(db, issuer, CONFIG, saleId, NOW);
    await slowReached.promise;

    // Su turno vence: otro proceso lo toma, anota el intento y espera la autorización de ARCA.
    const fastReached = deferred();
    const fastGate = deferred();
    issuer.beforeAuthorize = async () => {
      issuer.beforeAuthorize = null;
      fastReached.resolve();
      await fastGate.promise;
    };
    at(after(NOW, ISSUANCE_TURN_MS + MINUTE_MS));
    const fast = invoiceSale(db, issuer, CONFIG, saleId, NOW);
    await Promise.race([fastReached.promise, fast]);

    // El primero sigue mientras el otro espera a ARCA: el turno ya no es suyo y no pide nada.
    slowGate.resolve();
    await Promise.race([slow, fast]);
    fastGate.resolve();
    const [, issued] = await Promise.all([slow, fast]);

    expect(issued).toMatchObject({ status: "authorized", number: 46 });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(issuer.authorized.size).toBe(1);
  });

  test("a slow answer that the next turn holder already adopted is not reported as an orphan", async () => {
    const saleId = await insertCollectedSale(db);
    // ARCA autoriza enseguida, pero la respuesta tarda: mientras tanto vence el turno de quien pidió.
    const reached = deferred();
    const gate = deferred();
    issuer.afterAuthorize = async () => {
      issuer.afterAuthorize = null;
      reached.resolve();
      await gate.promise;
    };
    const slow = invoiceSale(db, issuer, CONFIG, saleId, NOW);
    await reached.promise;

    // El siguiente toma el turno vencido, encuentra el 46 en ARCA y lo adopta.
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, ISSUANCE_TURN_MS + MINUTE_MS)))).resolves.toBe(1);

    gate.resolve();
    await expect(slow).resolves.toMatchObject({ status: "authorized", number: 46 });
    expect(issuer.authorized.size).toBe(1);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("huérfano");
  });
});

describe("retryPendingVouchers", () => {
  test("stops at the first time ARCA does not answer instead of trying every pending voucher", async () => {
    const first = await insertCollectedSale(db, { paidOn: "2026-11-12" });
    const second = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    await invoiceSale(db, issuer, CONFIG, second, NOW);

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(0);

    expect((await vouchersOf(db, first))[0].attempts).toBe(2);
    expect((await vouchersOf(db, second))[0].attempts).toBe(1);

    issuer.unavailable = false;
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(2);
    // El más viejo primero: los números siguen el orden de las fechas.
    expect((await vouchersOf(db, first))[0].number).toBe(46);
    expect((await vouchersOf(db, second))[0].number).toBe(47);
  });

  test("leaves alone the pending vouchers of another environment", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;

    await expect(retryPendingVouchers(db, issuer, HOMOLOGATION, at(LATER))).resolves.toBe(0);

    expect((await vouchersOf(db, saleId))[0].status).toBe("pending");
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("a pending invoice never asked to ARCA, noted with another point of sale, moves to the configured one and is issued", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;

    await expect(retryPendingVouchers(db, issuer, { ...CONFIG, pointOfSale: 6 }, LATER)).resolves.toBe(1);

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", pointOfSale: 6 }]);
  });

  test("one already asked to ARCA keeps its point of sale: nothing is requested under another", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.authorizeCalls.length = 0;

    await expect(retryPendingVouchers(db, issuer, { ...CONFIG, pointOfSale: 6 }, LATER)).resolves.toBe(0);

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "pending", pointOfSale: CONFIG.pointOfSale }]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("the move to the configured point of sale waits for the turn: with the turn taken by another, nothing moves", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;
    await db
      .update(invoicingTurn)
      .set({ holder: "otro-proceso", expiresAt: after(NOW, MINUTE_MS) })
      .where(eq(invoicingTurn.id, "emision"));

    await expect(retryPendingVouchers(db, issuer, { ...CONFIG, pointOfSale: 6 }, NOW)).resolves.toBe(0);

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "pending", pointOfSale: CONFIG.pointOfSale }]);
  });

  test("a voucher moved to another point of sale while this instance holds the turn is not recorded under the wrong one", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;
    // Otro proceso (con el turno vencido) la pasa al punto de venta 7 mientras esta instancia pide el último número.
    issuer.beforeLastNumber = async () => {
      issuer.beforeLastNumber = null;
      await db.update(electronicVouchers).set({ pointOfSale: 7 }).where(eq(electronicVouchers.saleId, saleId));
    };

    await expect(retryPendingVouchers(db, issuer, CONFIG, NOW)).resolves.toBe(0);

    expect(issuer.authorizeCalls).toEqual([]);
    expect(await vouchersOf(db, saleId)).toMatchObject([
      { status: "pending", pointOfSale: 7, number: null, attemptStartedAt: null },
    ]);
  });

  test("in-term pending vouchers go first, by collection date, even if an out-of-term one was noted earlier", async () => {
    const earlier = new Date("2026-11-01T15:00:00.000-03:00");
    const outOfTerm = await insertCollectedSale(db, { paidOn: "2026-10-20" });
    const inTerm = await insertCollectedSale(db, { paidOn: "2026-11-10" });
    issuer.unavailable = true;
    // La vieja se anotó el 1/11 (su fecha provisional es 1/11); la reciente, el 10/11 (su fecha, 10/11).
    await invoiceSale(db, issuer, CONFIG, outOfTerm, earlier);
    await invoiceSale(db, issuer, CONFIG, inTerm, new Date("2026-11-10T15:00:00.000-03:00"));
    issuer.unavailable = false;

    await expect(retryPendingVouchers(db, issuer, CONFIG, NOW)).resolves.toBe(2);

    const issued = async (saleId: string) => {
      const [voucher] = await vouchersOf(db, saleId);
      return { issuedOn: voucher.issuedOn, late: voucher.late };
    };
    expect(await issued(inTerm)).toEqual({ issuedOn: "2026-11-10", late: false });
    expect(await issued(outOfTerm)).toEqual({ issuedOn: "2026-11-13", late: true });
  });

  test("past the grace window, a failed search of another unanswered voucher is noted on it and does not block", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.nextFindError = new IssuerUnavailableError("ARCA no respondió a la búsqueda.");

    const next = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, ATTEMPT_GRACE_MS + MINUTE_MS)));

    expect(next).toMatchObject({ status: "authorized", number: 46 });
    // ARCA le dio el 46 a la segunda: el intento de la primera con ese número no era suyo y se libera.
    const [firstRow] = await vouchersOf(db, first);
    expect(firstRow).toMatchObject({ status: "pending", number: null, attemptStartedAt: null });
    expect(firstRow.lastError).toContain("ARCA no respondió a la búsqueda");

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    expect(await vouchersOf(db, first)).toEqual([expect.objectContaining({ status: "authorized", number: 47 })]);
    expect(issuer.authorized.size).toBe(2);
  });

  test("inside the grace window, a failed search of another voucher's attempt waits like a not-found: one voucher per sale", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    // ARCA recibió el pedido de la primera y todavía no lo procesó.
    issuer.commitLater = true;
    await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.commitLater = false;
    // Un minuto después ARCA no puede buscarlo. Si igual se pidiera la segunda, el pedido viejo se confirmaría
    // justo antes de que la librería numere (la segunda quedaría con otro número que el anotado) y la
    // respuesta de la segunda se perdería.
    issuer.nextFindError = new IssuerUnavailableError("ARCA no respondió a la búsqueda.");
    issuer.beforeAuthorize = async () => {
      issuer.beforeAuthorize = null;
      issuer.commitPending();
    };
    issuer.afterAuthorize = async () => {
      issuer.afterAuthorize = null;
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    };

    const waiting = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, MINUTE_MS)));

    expect(waiting).toMatchObject({ status: "pending", number: null });
    expect(issuer.authorizeCalls).toHaveLength(1);

    issuer.beforeAuthorize = null;
    issuer.afterAuthorize = null;
    issuer.commitPending();
    await expect(
      retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, ATTEMPT_GRACE_MS + MINUTE_MS))),
    ).resolves.toBe(2);

    expect(await vouchersOf(db, first)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(await vouchersOf(db, second)).toEqual([expect.objectContaining({ status: "authorized", number: 47 })]);
    expect(issuer.authorized.size).toBe(2);
  });

  test("inside the grace window, a failure before ARCA showed another voucher's attempt waits too", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    issuer.commitLater = true;
    const unanswered = await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.commitLater = false;
    // ARCA no puede buscarlo, y encima la base no deja anotar esa falla en él.
    issuer.nextFindError = new IssuerUnavailableError("ARCA no respondió a la búsqueda.");
    await db.execute(sql`
      create function no_se_anota() returns trigger language plpgsql
      as $$ begin if old.id = ${sql.raw(`'${unanswered?.id}'`)} then raise exception 'falla de la base'; end if; return new; end $$`);
    await db.execute(sql`
      create trigger no_se_anota before update on electronic_vouchers
      for each row execute function no_se_anota()`);

    const waiting = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, MINUTE_MS)));

    expect(waiting).toMatchObject({ status: "pending", number: null });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(JSON.stringify(logged.mock.calls)).toContain(`no se pudo confirmar el comprobante ${unanswered?.id}`);

    await db.execute(sql`drop trigger no_se_anota on electronic_vouchers`);
    issuer.commitPending();
    await expect(
      retryPendingVouchers(db, issuer, CONFIG, at(after(NOW, ATTEMPT_GRACE_MS + MINUTE_MS))),
    ).resolves.toBe(2);
    expect(issuer.authorized.size).toBe(2);
  });
});

describe("retryPendingVouchers: an unexpected failure with another voucher", () => {
  test("is logged, does not block the next sale, and the other one is adopted later", async () => {
    const first = await insertCollectedSale(db);
    const second = await otherSale();
    // ARCA autorizó el 46 de la primera, pero la respuesta se perdió.
    issuer.afterAuthorize = async () => {
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    };
    const lost = await invoiceSale(db, issuer, CONFIG, first, NOW);
    issuer.afterAuthorize = null;
    // Y ahora la base no deja escribir en ese comprobante: adoptarlo falla con un error que no es del emisor.
    await db.execute(sql`
      create function solo_ese_falla() returns trigger language plpgsql
      as $$ begin if old.id = ${sql.raw(`'${lost?.id}'`)} then raise exception 'falla de la base'; end if; return new; end $$`);
    await db.execute(sql`
      create trigger solo_ese_falla before update on electronic_vouchers
      for each row execute function solo_ese_falla()`);

    const next = await invoiceSale(db, issuer, CONFIG, second, at(after(NOW, MINUTE_MS)));

    expect(next).toMatchObject({ status: "authorized", number: 47 });
    expect(JSON.stringify(logged.mock.calls)).toContain(`no se pudo confirmar el comprobante ${lost?.id}`);

    await db.execute(sql`drop trigger solo_ese_falla on electronic_vouchers`);
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    expect(await vouchersOf(db, first)).toEqual([expect.objectContaining({ status: "authorized", number: 46 })]);
    expect(issuer.authorized.size).toBe(2);
  });
});

describe("environments", () => {
  test("a homologación voucher leaves the sale pending, and switching to producción then issues its real invoice", async () => {
    const saleId = await insertCollectedSale(db);
    const homologationArca = new MemoryIssuer();

    const trial = await invoiceSale(db, homologationArca, HOMOLOGATION, saleId, NOW);

    expect(trial).toMatchObject({ status: "authorized", environment: "homologacion", number: 46 });
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "pending", invoiceNumber: null });

    const real = await invoiceSale(db, issuer, CONFIG, saleId, at(LATER));

    expect(real).toMatchObject({ status: "authorized", environment: "produccion", number: 46 });
    expect(real?.id).not.toBe(trial?.id);
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "issued", invoiceNumber: "00005-00000046" });
    expect(await vouchersOf(db, saleId)).toHaveLength(2);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });
});

describe("setVoucherShared", () => {
  test("sets and clears sharedAt; an unknown id gives false", async () => {
    const saleId = await insertCollectedSale(db);
    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    if (!invoice) throw new Error("La venta de prueba no se facturó.");

    await expect(setVoucherShared(db, invoice.id, true, LATER)).resolves.toBe(true);
    expect((await vouchersOf(db, saleId))[0].sharedAt).toEqual(LATER);

    await expect(setVoucherShared(db, invoice.id, true, after(LATER, 1000))).resolves.toBe(true);
    expect((await vouchersOf(db, saleId))[0].sharedAt).toEqual(LATER);

    await expect(setVoucherShared(db, invoice.id, false, LATER)).resolves.toBe(true);
    expect((await vouchersOf(db, saleId))[0].sharedAt).toBeNull();

    await expect(setVoucherShared(db, "00000000-0000-4000-8000-000000000000", true, LATER)).resolves.toBe(false);
    await expect(setVoucherShared(db, "no-es-un-id", true, LATER)).resolves.toBe(false);
  });

  test("a voucher still pending cannot be shared: it has no CAE yet", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    const pending = await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    if (!pending) throw new Error("La venta de prueba no dejó su factura pendiente.");

    await expect(setVoucherShared(db, pending.id, true, LATER)).resolves.toBe(false);
    expect((await vouchersOf(db, saleId))[0].sharedAt).toBeNull();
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

  const authorized = { status: "authorized" as const, number: 46, cae: "75157992335329", caeDueOn: "2026-11-23" };

  test("one sale has one invoice per environment at most", async () => {
    const saleId = await insertCollectedSale(db);
    await db.insert(electronicVouchers).values(voucher(saleId));

    await expect(violatedConstraint(db.insert(electronicVouchers).values(voucher(saleId)))).resolves.toBe(
      "electronic_vouchers_sale_invoice_unique",
    );
    await db.insert(electronicVouchers).values(voucher(saleId, { environment: "produccion" }));
  });

  test("a sale has one pending credit note per environment at most", async () => {
    const saleId = await insertCollectedSale(db);
    const [invoice] = await db.insert(electronicVouchers).values(voucher(saleId, authorized)).returning();
    const note = voucher(saleId, { kind: "credit_note", voucherType: 13, associatedVoucherId: invoice.id });
    await db.insert(electronicVouchers).values(note);

    await expect(violatedConstraint(db.insert(electronicVouchers).values(note))).resolves.toBe(
      "electronic_vouchers_sale_pending_credit_note_unique",
    );
    // Las autorizadas no cuentan.
    await db.insert(electronicVouchers).values({ ...note, ...authorized, number: 1 });
  });

  test("two authorized vouchers cannot share environment, point of sale, type and number", async () => {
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
