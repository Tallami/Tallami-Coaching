// El ARCA de mentira de los e2e (`/arca` del servidor falso de Mercado Pago,
// `tests/helpers/mock-mercadopago-server.mjs`) se arranca de verdad, en un puerto libre, y se le habla con el
// emisor falso de verdad (`src/invoicing/fake-issuer.ts`): así el contrato escrito arriba de ese archivo se
// cumple de los dos lados. Es un solo servidor para todo el archivo, como en los e2e: cada test mira lo suyo
// (los números, relativos al último que había), y ninguno autoriza una fecha futura (ARCA no deja ir para atrás).

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import { sales } from "@/db/schema";
import type { InvoicingConfig } from "@/invoicing/config";
import { FakeIssuer } from "@/invoicing/fake-issuer";
import { IssuerRejectedError, IssuerUnavailableError, issuerFor, type VoucherRequest } from "@/invoicing/issuer";
import { creditSale, invoiceSale } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import { TEST_INVOICING_CONFIG, insertCollectedSale, saleRow } from "../helpers/invoicing";

let child: ChildProcess;
let base: string;
let arcaBase: string;
let today: string;

/** Un puerto que nadie usa ahora: se abre uno en el 0 y se suelta. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitUntilUp(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // Todavía no escucha.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("El servidor falso no arrancó.");
}

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  arcaBase = `${base}/arca`;
  child = spawn(process.execPath, ["tests/helpers/mock-mercadopago-server.mjs"], {
    env: { ...process.env, MOCK_MERCADOPAGO_PORT: String(port) },
    stdio: "ignore",
  });
  await waitUntilUp();
  today = todayInArgentina();
}, 30_000);

afterAll(() => {
  child.kill();
});

/** Una Factura C de hoy por $45.000,00; `overrides` cambia lo que cada test prueba. */
function invoiceRequest(overrides: Partial<VoucherRequest> = {}): VoucherRequest {
  return {
    kind: "invoice",
    number: 1,
    date: today,
    amountArsMinor: 4_500_000,
    serviceFrom: today,
    serviceTo: today,
    paymentDue: today,
    ...overrides,
  };
}

/** Una Nota de Crédito C de hoy; `associated` dice qué factura anula. */
function creditRequest(associated: VoucherRequest["associated"], overrides: Partial<VoucherRequest> = {}): VoucherRequest {
  return { ...invoiceRequest(), kind: "credit_note", associated, ...overrides };
}

async function setFailures(times: unknown, amountArsMinor?: unknown): Promise<Response> {
  return fetch(`${base}/test/arca/fail`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(amountArsMinor === undefined ? { times } : { times, amountArsMinor }),
  });
}

interface Failures {
  remaining: number;
  failed: number;
  refused: Array<{ kind: string; amountArsMinor: number; date: string }>;
}

async function failures(): Promise<Failures> {
  return (await fetch(`${base}/test/arca/fail`)).json();
}

async function listed(): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${base}/test/arca/vouchers`);
  expect(response.status).toBe(200);
  return response.json();
}

describe("the fake ARCA, through the real fake issuer", () => {
  test("numbers each kind on its own, one after the other, and finds what it authorized", async () => {
    const issuer = new FakeIssuer(arcaBase);
    const lastInvoice = await issuer.lastNumber("invoice");
    const lastNote = await issuer.lastNumber("credit_note");

    const first = await issuer.authorize(invoiceRequest({ number: lastInvoice + 1 }));
    const second = await issuer.authorize(invoiceRequest({ number: lastInvoice + 2, amountArsMinor: 9_000_000 }));

    expect(first.number).toBe(lastInvoice + 1);
    expect(second.number).toBe(lastInvoice + 2);
    expect(first.cae).toMatch(/^\d{14}$/);
    expect(first.cae).not.toBe(second.cae);
    expect(first.caeDueOn).toBe(addDays(today, 10));
    expect(await issuer.lastNumber("invoice")).toBe(second.number);
    expect(await issuer.lastNumber("credit_note")).toBe(lastNote);
    expect(await issuer.find("invoice", second.number)).toEqual({
      number: second.number,
      date: today,
      amountArsMinor: 9_000_000,
      cae: second.cae,
      caeDueOn: second.caeDueOn,
    });
    expect(await issuer.find("invoice", second.number + 1000)).toBeNull();
    expect(await issuer.find("credit_note", 999_999)).toBeNull();
  });

  test("rejects like ARCA, with a 422 the issuer reads as a rejection with its code, and authorizes nothing", async () => {
    const issuer = new FakeIssuer(arcaBase);
    const invoice = await issuer.authorize(invoiceRequest());
    const lastInvoice = await issuer.lastNumber("invoice");
    const lastNote = await issuer.lastNumber("credit_note");
    const cases: Array<[string, VoucherRequest, string[]]> = [
      ["dated 11 days ago", invoiceRequest({ date: addDays(today, -11), serviceFrom: addDays(today, -11), serviceTo: addDays(today, -11), paymentDue: addDays(today, -11) }), ["10016"]],
      ["dated 11 days ahead", invoiceRequest({ date: addDays(today, 11), paymentDue: addDays(today, 11) }), ["10016"]],
      ["dated before the last one of its kind", invoiceRequest({ date: addDays(today, -1), paymentDue: addDays(today, -1) }), ["10016"]],
      ["with the payment due before its date", invoiceRequest({ paymentDue: addDays(today, -1) }), ["10036"]],
      ["a credit note for an invoice that does not exist", creditRequest({ kind: "invoice", number: invoice.number + 1000, date: today }), ["10151"]],
      ["a credit note without its invoice", creditRequest(undefined), ["10151"]],
      ["without the shape of the contract", invoiceRequest({ amountArsMinor: -5 }), []],
    ];

    for (const [name, request, codes] of cases) {
      const error = await issuer.authorize(request).catch((caught: unknown) => caught);
      expect(error, name).toBeInstanceOf(IssuerRejectedError);
      expect((error as IssuerRejectedError).codes, name).toEqual(codes);
    }
    expect(await issuer.lastNumber("invoice")).toBe(lastInvoice);
    expect(await issuer.lastNumber("credit_note")).toBe(lastNote);
  });

  test("a credit note goes with its invoice, and the list of the tests shows both", async () => {
    const issuer = new FakeIssuer(arcaBase);
    const invoice = await issuer.authorize(invoiceRequest({ amountArsMinor: 1_234_500 }));
    const associated = { kind: "invoice" as const, number: invoice.number, date: today };

    const note = await issuer.authorize(creditRequest(associated, { amountArsMinor: 1_234_500 }));

    expect(await listed()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "invoice", number: invoice.number, date: today, amountArsMinor: 1_234_500, cae: invoice.cae }),
        expect.objectContaining({ kind: "credit_note", number: note.number, amountArsMinor: 1_234_500, associated }),
      ]),
    );
  });

  test("POST /test/arca/fail makes the next N issuances fail at their start, as ARCA not answering; 0 brings it back", async () => {
    const issuer = new FakeIssuer(arcaBase);
    const before = await failures();

    const armed = await setFailures(2);
    expect(armed.status).toBe(200);
    expect(await armed.json()).toEqual({ remaining: 2 });
    await expect(issuer.lastNumber("invoice")).rejects.toBeInstanceOf(IssuerUnavailableError);
    await expect(issuer.lastNumber("credit_note")).rejects.toBeInstanceOf(IssuerUnavailableError);
    await expect(issuer.lastNumber("invoice")).resolves.toEqual(expect.any(Number));
    expect(await failures()).toMatchObject({ remaining: 0, failed: before.failed + 2 });

    await setFailures(1000);
    await setFailures(0);
    await expect(issuer.lastNumber("invoice")).resolves.toEqual(expect.any(Number));
    expect((await failures()).remaining).toBe(0);
  });

  test("with an amount, only the authorizations of that amount are refused (a 422, so nothing is left half done), and the tests see them", async () => {
    const issuer = new FakeIssuer(arcaBase);
    const before = await failures();

    const armed = await setFailures(1000, 777_700);
    expect(armed.status).toBe(200);
    expect(await armed.json()).toEqual({ remaining: 1000 });
    const refused = await issuer.authorize(invoiceRequest({ amountArsMinor: 777_700 })).catch((caught: unknown) => caught);
    const other = await issuer.authorize(invoiceRequest({ amountArsMinor: 888_800 }));

    expect(refused).toBeInstanceOf(IssuerRejectedError);
    expect(other.number).toBeGreaterThan(0);
    await expect(issuer.lastNumber("invoice")).resolves.toBe(other.number);
    expect(await failures()).toEqual({
      remaining: before.remaining,
      failed: before.failed,
      refused: [...before.refused, { kind: "invoice", amountArsMinor: 777_700, date: today }],
    });
    expect((await listed()).filter((voucher) => voucher.amountArsMinor === 777_700)).toEqual([]);

    await setFailures(0, 777_700);
    await expect(issuer.authorize(invoiceRequest({ amountArsMinor: 777_700 }))).resolves.toMatchObject({
      number: other.number + 1,
    });
  });

  test.each([-1, 1.5, "2", null, 100_001])("a count of failures that is not a whole number from 0 to 100000 (%j) is refused", async (times) => {
    const response = await setFailures(times);

    expect(response.status).toBe(400);
    expect((await failures()).remaining).toBe(0);
  });

  test.each([0, -5, 1.5, "777700"])("an amount that is not a whole number of cents above 0 (%j) is refused", async (amount) => {
    expect((await setFailures(1, amount)).status).toBe(400);
  });

  test("the real vouchers with the fake issuer: a sale paid today gets its invoice, marked in the sale, and then its credit note", async () => {
    const db = await createTestDb();
    const config: InvoicingConfig = { ...TEST_INVOICING_CONFIG, environment: "local", fakeUrl: arcaBase };
    const issuer = issuerFor({ on: true, config }, db);
    if (!issuer) throw new Error("Con `local` y una dirección de esta máquina hay emisor falso.");
    const saleId = await insertCollectedSale(db, { paidOn: today });

    const invoice = await invoiceSale(db, issuer, config, saleId);
    await db.update(sales).set({ status: "refunded" }).where(eq(sales.id, saleId));
    const note = await creditSale(db, issuer, config, saleId);

    expect(invoice).toMatchObject({ status: "authorized", environment: "local", issuedOn: today, amountArsMinor: 6_750_000 });
    expect(note).toMatchObject({ status: "authorized", associatedVoucherId: invoice?.id, amountArsMinor: 6_750_000 });
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "issued", invoiceType: "C" });
    expect(await listed()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "credit_note",
          number: note?.number,
          associated: { kind: "invoice", number: invoice?.number, date: today },
        }),
      ]),
    );
  });
});
