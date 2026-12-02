import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { getSale } from "@/admin/sales/repository";
import { saveSale, type SaveSaleDeps } from "@/admin/sales/save-sale";
import type { Db } from "@/db/client";
import { sales } from "@/db/schema";
import type { EmailMessage } from "@/email/send";
import { invoicingAfterPayment, invoicingAfterSaleChange, type InvoicingDeps } from "@/invoicing/after-payment";
import type { InvoicingSetup } from "@/invoicing/config";
import { runDailyJobs } from "@/invoicing/daily";
import type { VoucherIssuer } from "@/invoicing/issuer";
import { invoiceSale } from "@/invoicing/vouchers";
import { applyProviderPayment, type ApplyOutcome } from "@/payments/apply";
import { notifyPaymentOutcome } from "@/payments/emails";
import type { PaymentStatus } from "@/payments/provider";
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
  creditNotesOf,
  deferred,
  insertCollectedSale,
  pemBodyLines,
  saleRow,
  vouchersOf,
} from "../helpers/invoicing";
import { ORDER_ARS_MINOR, insertTestOrder, testPayment } from "../helpers/orders";

// Lo que sigue a un cobro y a un cambio de estado de una venta: la Factura C de cada venta nueva de Mercado
// Pago y la Nota de Crédito C de cada reembolso, con el emisor en memoria que se porta como ARCA. Los
// resultados salen de `applyProviderPayment` de verdad, con los pedidos de prueba (cobrados el 2 de noviembre).

const CONFIG = TEST_PRODUCTION_CONFIG;
const SETUP: InvoicingSetup = { on: true, config: CONFIG };
/** El ambiente del servidor falso, con una dirección de esta máquina donde no escucha nadie. */
const LOCAL_SETUP: InvoicingSetup = {
  on: true,
  config: { ...TEST_INVOICING_CONFIG, environment: "local", fakeUrl: "http://127.0.0.1:9/arca" },
};
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Las 10 del 3 de noviembre en Argentina: el día siguiente al cobro de los pedidos de prueba. */
const NOW = new Date("2026-11-03T10:00:00.000-03:00");
/** Una hora después: cuando corre un reintento. */
const LATER = after(NOW, HOUR_MS);
/** Las variables de la facturación automática: vacías, la facturación queda apagada. */
const INVOICING_VARIABLES = [
  "ARCA_ENVIRONMENT",
  "ARCA_CUIT",
  "ARCA_POINT_OF_SALE",
  "ARCA_CERT",
  "ARCA_KEY",
  "ARCA_FAKE_URL",
  "ARCA_ISSUER_NAME",
  "ARCA_ISSUER_ADDRESS",
  "ARCA_ISSUER_GROSS_INCOME",
  "ARCA_ISSUER_ACTIVITY_START",
];
/** Lo que no puede aparecer nunca en un error guardado: el certificado, la clave y cada línea de ellos. */
const SECRETS = [TEST_CERT_PEM, TEST_KEY_PEM, ...pemBodyLines(TEST_CERT_PEM), ...pemBodyLines(TEST_KEY_PEM)];

type Sent = EmailMessage & { from: string };

let db: Db;
let issuer: MemoryIssuer;
let logged: MockInstance<typeof console.error>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW);
  db = await createTestDb();
  issuer = new MemoryIssuer();
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** La facturación encendida, con el emisor en memoria y el reloj de los tests como "ahora" del negocio. */
function deps(overrides: InvoicingDeps = {}): InvoicingDeps {
  return { setup: SETUP, issuer, now: () => new Date(), ...overrides };
}

/** Aplica el pago de prueba del pedido, aprobado o con lo que cambie `overrides`. */
function apply(orderId: string, overrides: Parameters<typeof testPayment>[1] = {}): Promise<ApplyOutcome> {
  return applyProviderPayment(db, "mercadopago", testPayment(orderId, overrides), NOW);
}

function saleIdOf(outcome: ApplyOutcome): string {
  if (outcome.kind !== "sale-created" && outcome.kind !== "sale-updated") throw new Error(`Sin venta: ${outcome.kind}.`);
  return outcome.saleId;
}

/** Un pedido aprobado, con su factura ya autorizada. Devuelve el pedido y la venta. */
async function invoicedOrder(): Promise<{ orderId: string; saleId: string }> {
  const order = await insertTestOrder(db);
  const outcome = await apply(order.id);
  await invoicingAfterPayment(db, outcome, deps());
  return { orderId: order.id, saleId: saleIdOf(outcome) };
}

/**
 * Otra venta, cobrada el 1/11 (antes que los pedidos de prueba), cuya factura quedó pendiente porque ARCA no
 * respondió: un reintento la emitiría, antes que las del 2/11.
 */
async function pendingInvoiceOfAnotherSale(): Promise<string> {
  const saleId = await insertCollectedSale(db, { paidOn: "2026-11-01", amountMinor: 3_000_000, amountArsMinor: 3_000_000 });
  issuer.unavailable = true;
  await invoiceSale(db, issuer, CONFIG, saleId, NOW);
  issuer.unavailable = false;
  const [row] = await vouchersOf(db, saleId);
  expect(row.status).toBe("pending");
  return saleId;
}

async function statusesOf(saleId: string): Promise<string[]> {
  return (await vouchersOf(db, saleId)).map((row) => `${row.kind}:${row.status}`).sort();
}

/** Los emails salen por un transporte que los guarda (Resend nunca se llama). */
function stubEmail(): { sent: Sent[]; transport: (message: Sent) => Promise<void> } {
  vi.stubEnv("RESEND_API_KEY", "re_clave_de_prueba");
  vi.stubEnv("ADMIN_ALERT_EMAIL", "tallami-privado@example.com");
  vi.stubEnv("ADMIN_ALERT_FROM", "Panel <onboarding@resend.dev>");
  vi.stubEnv("PUBLIC_EMAIL_FROM", "Tallami <hola@tallami.example>");
  const sent: Sent[] = [];
  return { sent, transport: async (message) => void sent.push(message) };
}

describe("invoicingAfterPayment: what each notice emits", () => {
  test("a new collected sale gets one authorized Factura C for the pesos charged, and the sale is marked invoiced", async () => {
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);
    expect(outcome).toMatchObject({ kind: "sale-created", status: "paid" });

    await invoicingAfterPayment(db, outcome, deps());

    const rows = await vouchersOf(db, saleIdOf(outcome));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "invoice",
      status: "authorized",
      number: 46,
      amountArsMinor: ORDER_ARS_MINOR,
      issuedOn: "2026-11-02",
      late: false,
      environment: "produccion",
    });
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await saleRow(db, saleIdOf(outcome))).toMatchObject({
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00005-00000046",
      invoicedOn: "2026-11-02",
    });
  });

  test("a sale that arrives already refunded gets its invoice and the credit note for the total, associated to it", async () => {
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id, { status: "refunded" });
    expect(outcome).toMatchObject({ kind: "sale-created", status: "refunded" });

    await invoicingAfterPayment(db, outcome, deps());

    const rows = await vouchersOf(db, saleIdOf(outcome));
    const invoice = rows.find((row) => row.kind === "invoice");
    expect(invoice).toMatchObject({ status: "authorized", amountArsMinor: ORDER_ARS_MINOR });
    expect(rows.filter((row) => row.kind === "credit_note")).toMatchObject([
      { status: "authorized", amountArsMinor: ORDER_ARS_MINOR, associatedVoucherId: invoice?.id },
    ]);
  });

  test("a full refund of an invoiced sale gets the credit note for the total, associated to its invoice", async () => {
    const { orderId, saleId } = await invoicedOrder();
    const [invoice] = await vouchersOf(db, saleId);
    at(LATER);

    const refunded = await apply(orderId, { status: "refunded" });
    expect(refunded).toMatchObject({ kind: "sale-updated", change: "refunded", saleId });
    await invoicingAfterPayment(db, refunded, deps());

    expect(await creditNotesOf(db, saleId)).toMatchObject([
      {
        status: "authorized",
        number: 1,
        amountArsMinor: ORDER_ARS_MINOR,
        associatedVoucherId: invoice.id,
        issuedOn: "2026-11-03",
      },
    ]);
    expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice", "credit_note"]);
  });

  test("before the new invoice it retries the older pending ones, so they keep the date of their payment", async () => {
    // ARCA no respondió cuando cobró el primer pedido (el 2); el segundo se cobra hoy (el 3), con ARCA de vuelta.
    const first = await insertTestOrder(db);
    issuer.unavailable = true;
    const firstOutcome = await apply(first.id);
    await invoicingAfterPayment(db, firstOutcome, deps());
    issuer.unavailable = false;
    const second = await insertTestOrder(db);
    const secondOutcome = await applyProviderPayment(
      db,
      "mercadopago",
      testPayment(second.id, { providerPaymentId: "987654321", approvedAt: NOW }),
      NOW,
    );

    await invoicingAfterPayment(db, secondOutcome, deps({ now: () => at(LATER) }));

    expect(await vouchersOf(db, saleIdOf(firstOutcome))).toMatchObject([
      { status: "authorized", number: 46, issuedOn: "2026-11-02", late: false },
    ]);
    expect(await vouchersOf(db, saleIdOf(secondOutcome))).toMatchObject([
      { status: "authorized", number: 47, issuedOn: "2026-11-03", late: false },
    ]);
    expect(issuer.authorizeCalls.map((call) => call.date)).toEqual(["2026-11-02", "2026-11-03"]);
  });
});

/** Lo que deja una venta cobrada sin ser un reembolso total: tiene su factura y ninguna nota de crédito sola. */
const KEEPS_COLLECTED = [
  ["a partial refund", "partially_refunded", "partial-refund"],
  ["a mediation", "in_mediation", "mediation"],
  ["a chargeback", "charged_back", "charged-back"],
] as const;

describe("invoicingAfterPayment: every collected sale gets its invoice", () => {
  test.each(KEEPS_COLLECTED)(
    "when the approval never arrived, %s creates the sale, and it still gets its invoice with no credit note",
    async (_name, status: PaymentStatus, change) => {
      const order = await insertTestOrder(db);
      const outcome = await apply(order.id, { status });
      expect(outcome).toMatchObject({ kind: "sale-updated", change });

      await invoicingAfterPayment(db, outcome, deps());

      // Con el aviso solo: la tarea diaria también factura las ventas a las que les falta la factura.
      expect(await statusesOf(saleIdOf(outcome))).toEqual(["invoice:authorized"]);
      expect(await saleRow(db, saleIdOf(outcome))).toMatchObject({ invoiceStatus: "issued", invoiceType: "C" });
      expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice"]);

      await runDailyJobs(db, at(LATER), { setup: SETUP, issuer });

      expect(await statusesOf(saleIdOf(outcome))).toEqual(["invoice:authorized"]);
      expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice"]);
    },
  );

  test.each(KEEPS_COLLECTED)(
    "%s of an invoiced sale keeps its one invoice, and no credit note comes later from the daily task",
    async (_name, status: PaymentStatus, change) => {
      const { orderId, saleId } = await invoicedOrder();
      at(LATER);

      const outcome = await apply(orderId, { status });
      expect(outcome).toMatchObject({ kind: "sale-updated", change, saleId });
      await invoicingAfterPayment(db, outcome, deps());
      await runDailyJobs(db, at(after(LATER, HOUR_MS)), { setup: SETUP, issuer });

      expect(await statusesOf(saleId)).toEqual(["invoice:authorized"]);
      expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice"]);
    },
  );

  test("a chargeback that arrives while the invoice is still pending: the invoice goes out later, without a credit note", async () => {
    const order = await insertTestOrder(db);
    issuer.unavailable = true;
    const paid = await apply(order.id);
    await invoicingAfterPayment(db, paid, deps());
    const chargedBack = await apply(order.id, { status: "charged_back" });
    await invoicingAfterPayment(db, chargedBack, deps());
    expect(await statusesOf(saleIdOf(paid))).toEqual(["invoice:pending"]);

    issuer.unavailable = false;
    await runDailyJobs(db, at(LATER), { setup: SETUP, issuer });
    await runDailyJobs(db, at(after(LATER, HOUR_MS)), { setup: SETUP, issuer });

    expect(await statusesOf(saleIdOf(paid))).toEqual(["invoice:authorized"]);
    expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice"]);
  });

  test("the new sale's invoice is written down before the older ones are retried: if that retry is cut, it is already pending", async () => {
    const older = await pendingInvoiceOfAnotherSale();
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);
    // El reintento de la factura vieja se queda esperando a ARCA, como si se acabara el tiempo de la función.
    const gate = deferred();
    issuer.beforeLastNumber = () => {
      issuer.beforeLastNumber = null;
      return gate.promise;
    };

    const running = invoicingAfterPayment(db, outcome, deps());

    await expect.poll(() => statusesOf(saleIdOf(outcome))).toEqual(["invoice:pending"]);
    gate.resolve();
    await running;
    expect(await statusesOf(older)).toEqual(["invoice:authorized"]);
    expect(await statusesOf(saleIdOf(outcome))).toEqual(["invoice:authorized"]);
    expect(issuer.authorizeCalls.map((call) => call.amountArsMinor)).toEqual([3_000_000, ORDER_ARS_MINOR]);
  });
});

describe("invoicingAfterPayment: what emits nothing", () => {
  test("the same notice again (no change), a payment that does not match, an unpaid one or an unknown order emit nothing", async () => {
    const { orderId, saleId } = await invoicedOrder();
    const pending = await pendingInvoiceOfAnotherSale();
    const unpaid = await insertTestOrder(db);
    const calls = issuer.authorizeCalls.length;

    const outcomes = [
      await apply(orderId),
      await apply(orderId, { providerPaymentId: "555", amountMinor: 1_000 }),
      await apply(unpaid.id, { providerPaymentId: "556", status: "rejected", approvedAt: null }),
      await apply("00000000-0000-4000-8000-000000000000", { providerPaymentId: "557" }),
    ];
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["no-change", "mismatch", "order-updated", "unknown-order"]);
    for (const outcome of outcomes) await invoicingAfterPayment(db, outcome, deps());

    expect(await statusesOf(saleId)).toEqual(["invoice:authorized"]);
    expect(await statusesOf(pending)).toEqual(["invoice:pending"]);
    expect(issuer.authorizeCalls).toHaveLength(calls);
  });

  test("with invoicing off it does nothing, does not even touch the database, and does not throw", async () => {
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);
    const touched: string[] = [];
    const watched = new Proxy(db, {
      get(target, property, receiver) {
        touched.push(String(property));
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(
      invoicingAfterPayment(watched, outcome, { setup: { on: false, missing: ["ARCA_CUIT"] }, issuer }),
    ).resolves.toBeUndefined();

    expect(touched).toEqual([]);
    expect(await vouchersOf(db, saleIdOf(outcome))).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("without a setup it reads the environment of the server: with nothing configured, nothing happens", async () => {
    for (const name of INVOICING_VARIABLES) vi.stubEnv(name, "");
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);

    await expect(invoicingAfterPayment(db, outcome, { issuer })).resolves.toBeUndefined();

    expect(await vouchersOf(db, saleIdOf(outcome))).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });
});

describe("invoicingAfterPayment: it never throws", () => {
  test("an issuer that throws something unexpected leaves the invoice pending with a clean reason", async () => {
    const broken: VoucherIssuer = {
      lastNumber: async () => {
        throw new TypeError(`se rompió con ${TEST_KEY_PEM}`);
      },
      authorize: async () => {
        throw new TypeError(`se rompió con ${TEST_CERT_PEM}`);
      },
      find: async () => {
        throw new TypeError("se rompió buscando");
      },
    };
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);

    await expect(invoicingAfterPayment(db, outcome, deps({ issuer: broken }))).resolves.toBeUndefined();

    const [invoice] = await vouchersOf(db, saleIdOf(outcome));
    expect(invoice.status).toBe("pending");
    expect(invoice.lastError).toBeTruthy();
    for (const secret of SECRETS) expect(invoice.lastError).not.toContain(secret);
    expect(invoice.lastError).not.toContain(TEST_STUDENT_NAME);
  });

  test("a database that fails never makes it throw, and only the type of the error reaches the log", async () => {
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);
    const broken = new Proxy(db, {
      get(target, property, receiver) {
        if (["select", "insert", "update", "transaction", "execute"].includes(String(property))) {
          return () => {
            throw new Error("postgres://usuario:clave@host/base no responde");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(invoicingAfterPayment(broken, outcome, deps())).resolves.toBeUndefined();

    const lines = logged.mock.calls.flat().map(String).join("\n");
    expect(lines).not.toContain("clave@host");
    expect(lines).not.toContain(TEST_STUDENT_NAME);
  });
});

describe("one sale, one invoice", () => {
  test("the same notice twice makes one invoice, authorized once", async () => {
    const order = await insertTestOrder(db);

    await invoicingAfterPayment(db, await apply(order.id), deps());
    await invoicingAfterPayment(db, await apply(order.id), deps());

    const [sale] = await db.select().from(sales);
    expect(await statusesOf(sale.id)).toEqual(["invoice:authorized"]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("two notices of the same payment at once make one sale and one invoice, authorized once", async () => {
    const order = await insertTestOrder(db);
    // ARCA tarda: el segundo llega mientras el primero espera la respuesta.
    issuer.beforeAuthorize = () => new Promise((resolve) => setTimeout(resolve, 20));

    const outcomes = await Promise.all([apply(order.id), apply(order.id)]);
    await Promise.all(outcomes.map((outcome) => invoicingAfterPayment(db, outcome, deps())));

    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(["no-change", "sale-created"]);
    const all = await db.select().from(sales);
    expect(all).toHaveLength(1);
    expect(await statusesOf(all[0].id)).toEqual(["invoice:authorized"]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("two payments at once: each sale gets one invoice, and the one that waited for its turn goes out with the next retry", async () => {
    const orders = [await insertTestOrder(db), await insertTestOrder(db)];
    issuer.beforeAuthorize = () => new Promise((resolve) => setTimeout(resolve, 20));
    const outcomes = await Promise.all(
      orders.map((order, index) => apply(order.id, { providerPaymentId: `98765432${index}` })),
    );

    await Promise.all(outcomes.map((outcome) => invoicingAfterPayment(db, outcome, deps())));
    // Cada aviso ya anotó la suya: la tarea diaria no es la que las crea.
    for (const outcome of outcomes) expect(await vouchersOf(db, saleIdOf(outcome))).toHaveLength(1);
    await runDailyJobs(db, at(LATER), { setup: SETUP, issuer });

    const numbers = [];
    for (const outcome of outcomes) {
      const rows = await vouchersOf(db, saleIdOf(outcome));
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("authorized");
      numbers.push(rows[0].number);
    }
    expect(numbers.sort()).toEqual([46, 47]);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });
});

describe("ARCA down", () => {
  test("the sale and the purchase email happen anyway; the invoice stays pending with the reason and the daily task issues it exactly once", async () => {
    const { sent, transport } = stubEmail();
    const order = await insertTestOrder(db);
    issuer.unavailable = true;

    const outcome = await apply(order.id);
    await Promise.all([notifyPaymentOutcome(db, outcome, { transport }), invoicingAfterPayment(db, outcome, deps())]);

    const saleId = saleIdOf(outcome);
    expect(await saleRow(db, saleId)).toMatchObject({ status: "paid", invoiceStatus: "pending" });
    const toBuyer = sent.filter((message) => message.to === order.buyerEmail);
    expect(toBuyer).toHaveLength(1);
    expect(`${toBuyer[0].subject}\n${toBuyer[0].text}`).not.toMatch(/factura|comprobante|CAE|CUIT/i);
    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "pending", lastError: "ARCA no respondió." }]);
    expect(issuer.authorizeCalls).toEqual([]);

    issuer.unavailable = false;
    expect(await runDailyJobs(db, at(LATER), { setup: SETUP, issuer })).toEqual({ retried: 1, reminders: 0 });
    expect(await runDailyJobs(db, at(after(LATER, HOUR_MS)), { setup: SETUP, issuer })).toEqual({ retried: 0, reminders: 0 });

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", number: 46, issuedOn: "2026-11-02" }]);
    expect(issuer.authorizeCalls).toHaveLength(1);
    expect(await saleRow(db, saleId)).toMatchObject({ invoiceStatus: "issued", invoiceNumber: "00005-00000046" });
  });

  test("a refund that arrives while the invoice is still pending: the credit note follows the invoice, once", async () => {
    const order = await insertTestOrder(db);
    issuer.unavailable = true;
    const paid = await apply(order.id);
    await invoicingAfterPayment(db, paid, deps());
    const refunded = await apply(order.id, { status: "refunded" });
    await invoicingAfterPayment(db, refunded, deps());
    expect(await statusesOf(saleIdOf(paid))).toEqual(["invoice:pending"]);

    issuer.unavailable = false;
    expect(await runDailyJobs(db, at(LATER), { setup: SETUP, issuer })).toEqual({ retried: 2, reminders: 0 });
    await runDailyJobs(db, at(after(LATER, HOUR_MS)), { setup: SETUP, issuer });

    expect(await statusesOf(saleIdOf(paid))).toEqual(["credit_note:authorized", "invoice:authorized"]);
    expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice", "credit_note"]);
  });
});

describe("the real issuer is loaded only when invoicing needs it", () => {
  test("if it does not load, the payment notice does not depend on it, and the new invoice stays pending for a retry", async () => {
    const order = await insertTestOrder(db);
    const outcome = await apply(order.id);
    vi.resetModules();
    vi.doMock("@/invoicing/issuer", () => {
      throw new Error("arca-sdk no cargó (clave-secreta-de-prueba)");
    });
    try {
      await expect(import("@/payments/webhook")).resolves.toHaveProperty("handleMercadoPagoWebhook");
      const fresh = await import("@/invoicing/after-payment");
      await expect(
        fresh.invoicingAfterPayment(db, outcome, { setup: LOCAL_SETUP, now: () => new Date() }),
      ).resolves.toBeUndefined();
    } finally {
      vi.doUnmock("@/invoicing/issuer");
      vi.resetModules();
    }

    expect(await statusesOf(saleIdOf(outcome))).toEqual(["invoice:pending"]);
    const lines = logged.mock.calls.flat().map(String).join("\n");
    expect(lines).toContain("[facturación]");
    expect(lines).not.toContain("clave-secreta-de-prueba");
  });
});

describe("invoicingAfterSaleChange", () => {
  /** Una venta cobrada el 2/11 (de $67.500,00) con su factura electrónica autorizada. */
  async function invoicedSale(): Promise<string> {
    const saleId = await insertCollectedSale(db, { paidOn: "2026-11-02" });
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    return saleId;
  }

  async function setStatus(saleId: string, status: string): Promise<void> {
    await db.update(sales).set({ status }).where(eq(sales.id, saleId));
  }

  test.each(["refunded", "cancelled"] as const)(
    "Tallami moves an invoiced sale to %s: the credit note for the total, associated to its invoice",
    async (to) => {
      const saleId = await invoicedSale();
      const [invoice] = await vouchersOf(db, saleId);
      await setStatus(saleId, to);

      await invoicingAfterSaleChange(db, saleId, "paid", to, deps({ now: () => at(LATER) }));

      expect(await creditNotesOf(db, saleId)).toMatchObject([
        { status: "authorized", amountArsMinor: 6_750_000, associatedVoucherId: invoice.id },
      ]);
    },
  );

  test("a sale without an electronic invoice emits nothing", async () => {
    const manual = await insertCollectedSale(db, {
      paidOn: "2026-11-02",
      invoiceStatus: "issued",
      invoiceType: "C",
      invoiceNumber: "00003-00000012",
      invoicedOn: "2026-11-02",
    });
    const never = await insertCollectedSale(db, { paidOn: "2026-11-02" });
    for (const saleId of [manual, never]) {
      await setStatus(saleId, "refunded");
      await invoicingAfterSaleChange(db, saleId, "paid", "refunded", deps());
      expect(await vouchersOf(db, saleId)).toEqual([]);
    }
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("a change that does not return the money emits nothing", async () => {
    const saleId = await invoicedSale();

    await invoicingAfterSaleChange(db, saleId, "paid", "delivered", deps());
    await setStatus(saleId, "refunded");
    await invoicingAfterSaleChange(db, saleId, "refunded", "refunded", deps());

    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("a sale refunded by a chargeback that Tallami moves to cancelled emits nothing: that credit note is issued by hand", async () => {
    const { orderId, saleId } = await invoicedOrder();
    await apply(orderId, { status: "charged_back" });
    expect((await saleRow(db, saleId)).status).toBe("refunded");
    await setStatus(saleId, "cancelled");

    await invoicingAfterSaleChange(db, saleId, "refunded", "cancelled", deps({ now: () => at(LATER) }));

    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls.map((call) => call.kind)).toEqual(["invoice"]);
  });

  test("going from refunded to cancelled does not emit a second credit note", async () => {
    const saleId = await invoicedSale();
    await setStatus(saleId, "refunded");
    await invoicingAfterSaleChange(db, saleId, "paid", "refunded", deps());
    await setStatus(saleId, "cancelled");

    await invoicingAfterSaleChange(db, saleId, "refunded", "cancelled", deps());

    expect(await creditNotesOf(db, saleId)).toHaveLength(1);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("with invoicing off, or a database that fails, nothing happens and it does not throw", async () => {
    const saleId = await invoicedSale();
    await setStatus(saleId, "refunded");
    const broken = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return () => {
            throw new Error("postgres://usuario:clave@host/base no responde");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(
      invoicingAfterSaleChange(db, saleId, "paid", "refunded", { setup: { on: false, missing: ["ARCA_KEY"] }, issuer }),
    ).resolves.toBeUndefined();
    await expect(invoicingAfterSaleChange(broken, saleId, "paid", "refunded", deps())).resolves.toBeUndefined();

    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(logged.mock.calls.flat().map(String).join("\n")).not.toContain("clave@host");
  });
});

describe("saveSale: Tallami moves a sale to Reembolsada or Cancelada in the panel", () => {
  beforeEach(() => {
    vi.stubEnv("EXCHANGE_RATE_SOURCE", "fixed");
  });

  /** El formulario de una venta de un VOD review de $45.000,00 cobrado el 2/11, como llega del navegador. */
  function form(overrides: Record<string, string> = {}): FormData {
    const fields: Record<string, string> = {
      customerMode: "new",
      customerName: "Ana del panel",
      item: "vodRecorded",
      currency: "ARS",
      amount: "45000",
      paymentMethod: "mercadopago",
      status: "paid",
      paidOn: "2026-11-02",
      rateMode: "manual",
      arsPerUsd: "1500",
      ...overrides,
    };
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    return data;
  }

  /** La misma venta, editada: con su alumno y lo que cambie `overrides`. */
  async function editForm(saleId: string, overrides: Record<string, string>): Promise<FormData> {
    const sale = await getSale(db, saleId);
    if (!sale) throw new Error("La venta no existe.");
    return form({ customerMode: "existing", customerId: sale.customerId, ...overrides });
  }

  /** Una venta cargada en el panel, con su factura electrónica autorizada. */
  async function invoicedSale(): Promise<string> {
    const created = await saveSale(db, form(), undefined, { invoicing: deps() });
    if (!created.saved) throw new Error("La venta debía guardarse.");
    await invoiceSale(db, issuer, CONFIG, created.id, NOW);
    return created.id;
  }

  function collecting(): { tasks: Array<() => Promise<void>>; schedule: SaveSaleDeps["schedule"] } {
    const tasks: Array<() => Promise<void>> = [];
    return { tasks, schedule: (task) => void tasks.push(task) };
  }

  test("the save schedules the credit note for after answering, and it is issued when the task runs", async () => {
    const saleId = await invoicedSale();
    const { tasks, schedule } = collecting();

    const outcome = await saveSale(db, await editForm(saleId, { status: "refunded" }), saleId, {
      schedule,
      invoicing: deps(),
    });

    expect(outcome).toEqual({ saved: true, id: saleId });
    expect(await creditNotesOf(db, saleId)).toEqual([]);
    expect(tasks).toHaveLength(1);
    await tasks[0]();
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "authorized", amountArsMinor: 4_500_000 }]);
  });

  test("Cancelada too; without a scheduler the credit note is issued before the save answers", async () => {
    const saleId = await invoicedSale();

    const outcome = await saveSale(db, await editForm(saleId, { status: "cancelled" }), saleId, { invoicing: deps() });

    expect(outcome).toEqual({ saved: true, id: saleId });
    expect(await creditNotesOf(db, saleId)).toMatchObject([{ status: "authorized" }]);
  });

  test("a sale without an electronic invoice is saved and nothing is emitted", async () => {
    const created = await saveSale(db, form({ customerName: "Sin factura" }), undefined, { invoicing: deps() });
    if (!created.saved) throw new Error("La venta debía guardarse.");

    const outcome = await saveSale(db, await editForm(created.id, { status: "refunded" }), created.id, {
      invoicing: deps(),
    });

    expect(outcome).toEqual({ saved: true, id: created.id });
    expect(await vouchersOf(db, created.id)).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("a save that keeps the status, or a new sale, schedules nothing", async () => {
    const saleId = await invoicedSale();
    const { tasks, schedule } = collecting();

    await saveSale(db, await editForm(saleId, { notes: "Pagó por la web" }), saleId, { schedule, invoicing: deps() });
    await saveSale(db, form({ customerName: "Nueva y reembolsada", status: "refunded" }), undefined, {
      schedule,
      invoicing: deps(),
    });

    expect(tasks).toEqual([]);
    expect(await creditNotesOf(db, saleId)).toEqual([]);
  });

  test("a scheduler that throws does not undo the save", async () => {
    const saleId = await invoicedSale();

    const outcome = await saveSale(db, await editForm(saleId, { status: "refunded" }), saleId, {
      schedule: () => {
        throw new Error("`after` was called outside a request scope");
      },
      invoicing: deps(),
    });

    expect(outcome).toEqual({ saved: true, id: saleId });
    expect((await saleRow(db, saleId)).status).toBe("refunded");
  });
});
