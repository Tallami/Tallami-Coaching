import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { customers, deliveries, orders, portalAccounts, sales } from "@/db/schema";
import type { EmailMessage } from "@/email/send";
import { InvoiceNotAllowedError, markInvoicePending } from "@/admin/billing/invoicing";
import { issueAllManualInvoices, issueManualInvoice } from "@/admin/billing/voucher-actions";
import { invoicingAfterPayment, invoicingAfterSaleChange } from "@/invoicing/after-payment";
import type { InvoicingSetup } from "@/invoicing/config";
import { runDailyJobs } from "@/invoicing/daily";
import {
  UNUSED_LIST_LIMIT,
  UNUSED_POLICY_FROM,
  UNUSED_REFUND_DAYS,
  UNUSED_REMINDER_DAYS,
  listUnusedPurchases,
} from "@/invoicing/unused";
import { invoiceSale, retryPendingVouchers } from "@/invoicing/vouchers";
import { SITE_URL } from "@/lib/site-url";
import { applyProviderPayment, type ApplyOutcome } from "@/payments/apply";
import * as policy from "@/payments/policy";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_INVOICING_CONFIG,
  TEST_PRODUCTION_CONFIG,
  at,
  creditNotesOf,
  insertCollectedSale,
  saleRow,
  vouchersOf,
} from "../helpers/invoicing";
import { insertTestOrder, testPayment } from "../helpers/orders";
import { insertTestAccount, insertTestCustomer, insertTestSale } from "../helpers/portal";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import pt from "../../messages/pt.json";

// La tarea diaria: reintenta los comprobantes pendientes, anota la factura que les falta a las ventas de la web
// de los últimos 10 días y avisa a los 120 días de una compra que sigue sin usar. Las compras sin usar son las
// de la web por Mercado Pago, de los cuatro servicios, desde los términos nuevos.
//
// Dos "hoy": para las compras sin usar, el 1 de junio de 2027 (hay compras de más de 150 días desde
// `UNUSED_POLICY_FROM`), que se pasa como el "ahora" del negocio sin tocar el reloj; para lo que se emite, el 20
// de noviembre de 2026, porque el ARCA en memoria mira las fechas contra el reloj. El reloj está ahí en todos los
// tests, desde antes de abrir la base: ver `at` en `tests/helpers/invoicing.ts`.

const TODAY = "2027-06-01";
const NOW = new Date(`${TODAY}T09:00:00.000-03:00`);
/** El día siguiente, a la misma hora: la próxima corrida. */
const TOMORROW = new Date(`${addDays(TODAY, 1)}T09:00:00.000-03:00`);
/** El "hoy" de lo que se emite, un día que ya pasó: el del reloj de estos tests. */
const ISSUE_TODAY = "2026-11-20";
const ISSUE_NOW = new Date(`${ISSUE_TODAY}T10:00:00.000-03:00`);
const SETUP: InvoicingSetup = { on: true, config: TEST_PRODUCTION_CONFIG };
const OFF: InvoicingSetup = { on: false, missing: ["ARCA_CUIT"] };
const TALLAMI_EMAIL = "tallami-privado@example.com";
const STUDENT_EMAIL = "ana@example.com";
const SERVICE_ITEMS = ["vodRecorded", "tournamentReview", "vodLive", "gamePlan"] as const;

type Sent = EmailMessage & { from: string };

let db: Db;
let issuer: MemoryIssuer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(ISSUE_NOW);
  db = await createTestDb();
  issuer = new MemoryIssuer();
  vi.stubEnv("RESEND_API_KEY", "re_clave_de_prueba");
  vi.stubEnv("ADMIN_ALERT_EMAIL", TALLAMI_EMAIL);
  vi.stubEnv("ADMIN_ALERT_FROM", "Panel <onboarding@resend.dev>");
  vi.stubEnv("PUBLIC_EMAIL_FROM", "Tallami <hola@tallami.example>");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function recorder(): { sent: Sent[]; transport: (message: Sent) => Promise<void> } {
  const sent: Sent[] = [];
  return { sent, transport: async (message) => void sent.push(message) };
}

interface PurchaseOptions {
  /** Hace cuántos días (de Argentina) se cobró. */
  daysAgo?: number;
  item?: (typeof SERVICE_ITEMS)[number] | "proSeason" | "lesson";
  /** Lo que cambia de la venta. */
  sale?: Partial<typeof sales.$inferInsert>;
  /** `false`: una venta cargada a mano, sin pedido de la web. */
  fromWeb?: boolean;
  /** La cuenta del portal vinculada al alumno; sin ella, el alumno no tiene cuenta. */
  account?: Partial<typeof portalAccounts.$inferInsert>;
}

/**
 * Una compra de la web por Mercado Pago (la venta y su pedido aprobado), de $45.000,00, cobrada hace `daysAgo`
 * días y sin usar, salvo lo que cambie cada test. Devuelve la venta y el alumno.
 */
async function webPurchase({
  daysAgo = UNUSED_REMINDER_DAYS,
  item = "vodRecorded",
  sale = {},
  fromWeb = true,
  account,
}: PurchaseOptions = {}): Promise<{ saleId: string; customerId: string }> {
  const customerId = await insertTestCustomer(db, "Ana Pérez");
  const saleId = await insertTestSale(db, customerId, {
    item,
    currency: "ARS",
    amountMinor: 4_500_000,
    arsPerUnit: "1.0000",
    amountArsMinor: 4_500_000,
    amountUsdMinor: 3000,
    paymentMethod: "mercadopago",
    source: fromWeb ? "mercadopago" : "manual",
    status: "paid",
    paidOn: addDays(TODAY, -daysAgo),
    ...sale,
  });
  if (fromWeb) await insertTestOrder(db, { item, saleId, status: "approved" });
  if (account) await insertTestAccount(db, { customerId, displayName: "Ana", email: STUDENT_EMAIL, ...account });
  return { saleId, customerId };
}

/**
 * `count` compras de la web sin usar, más viejas que las de 120 días, en tres inserts: la mitad ya avisadas (de
 * 121 a 145 días) y la otra mitad de 150 días o más (de 150 a 174), que ya no esperan el aviso.
 */
async function insertOlderPurchases(count: number): Promise<void> {
  const people = await db
    .insert(customers)
    .values(Array.from({ length: count }, (_, index) => ({ name: `Compra vieja ${index}` })))
    .returning({ id: customers.id });
  const rows = await db
    .insert(sales)
    .values(
      people.map(({ id }, index) => {
        const reminded = index % 2 === 0;
        const daysAgo = (reminded ? UNUSED_REMINDER_DAYS + 1 : UNUSED_REFUND_DAYS) + (index % 25);
        return {
          customerId: id,
          item: "vodRecorded",
          currency: "ARS",
          amountMinor: 4_500_000,
          arsPerUnit: "1.0000",
          arsPerUsd: "1500.0000",
          rateSource: "manual",
          amountArsMinor: 4_500_000,
          amountUsdMinor: 3000,
          paymentMethod: "mercadopago",
          source: "mercadopago",
          status: "paid",
          paidOn: addDays(TODAY, -daysAgo),
          unusedReminderSentAt: reminded ? new Date("2027-05-01T09:00:00.000-03:00") : null,
        };
      }),
    )
    .returning({ id: sales.id });
  await db.insert(orders).values(
    rows.map(({ id }) => ({
      provider: "mercadopago",
      buyerName: "Compra vieja",
      item: "vodRecorded",
      amountUsdMinor: 3000,
      arsPerUsd: "1500.0000",
      amountArsMinor: 4_500_000,
      status: "approved",
      locale: "es",
      saleId: id,
      expiresAt: new Date("2026-12-02T09:00:00.000-03:00"),
    })),
  );
}

async function listedIds(minDays: number = UNUSED_REMINDER_DAYS): Promise<string[]> {
  return (await listUnusedPurchases(db, NOW, minDays)).map((purchase) => purchase.saleId);
}

describe("the rules of the unused purchases", () => {
  test("start with the new terms of 27/11/2026: a reminder at 120 days and the refund at 150, the same 150 as before", () => {
    expect(UNUSED_POLICY_FROM).toBe("2026-11-27");
    expect(UNUSED_REMINDER_DAYS).toBe(120);
    expect(UNUSED_REFUND_DAYS).toBe(150);
    // Viven con los demás plazos de los pagos (los textos legales los leen de ahí) y valen lo mismo.
    expect(policy.UNUSED_POLICY_FROM).toBe(UNUSED_POLICY_FROM);
    expect(policy.UNUSED_REMINDER_DAYS).toBe(UNUSED_REMINDER_DAYS);
    expect(policy.UNUSED_REFUND_DAYS).toBe(policy.PURCHASE_EXPIRY_DAYS);
  });
});

describe("listUnusedPurchases", () => {
  test("lists the web purchases by Mercado Pago of the four services that are unused and old enough, oldest first", async () => {
    const created = [];
    for (const [index, item] of SERVICE_ITEMS.entries()) {
      created.push({ item, ...(await webPurchase({ item, daysAgo: UNUSED_REMINDER_DAYS + 3 - index })) });
    }

    const purchases = await listUnusedPurchases(db, NOW, UNUSED_REMINDER_DAYS);

    expect(purchases).toEqual(
      created.map(({ item, saleId, customerId }, index) => ({
        saleId,
        customerId,
        customerName: "Ana Pérez",
        item,
        paidOn: addDays(TODAY, -(UNUSED_REMINDER_DAYS + 3 - index)),
        amountArsMinor: 4_500_000,
        reminderSentAt: null,
      })),
    );
  });

  test("counts whole days of Argentina: 120 days ago is in, 119 is not", async () => {
    const exactly = await webPurchase({ daysAgo: 120 });
    await webPurchase({ daysAgo: 119 });

    expect(await listedIds(120)).toEqual([exactly.saleId]);
  });

  test("from the day the new terms apply: a purchase paid that day is in, one paid the day before is not", async () => {
    const onTheDay = await webPurchase({ sale: { paidOn: UNUSED_POLICY_FROM } });
    await webPurchase({ sale: { paidOn: addDays(UNUSED_POLICY_FROM, -1) } });

    expect(await listedIds()).toEqual([onTheDay.saleId]);
  });

  test("leaves out the Temporada Pro, the sales loaded by hand and services that are no longer sold", async () => {
    await webPurchase({ item: "proSeason" });
    await webPurchase({ fromWeb: false });
    await webPurchase({ item: "lesson" });

    expect(await listedIds()).toEqual([]);
  });

  test.each([
    ["delivered", { status: "delivered", deliveredAt: new Date("2027-01-10T12:00:00.000-03:00") }],
    ["with its replay codes sent", { replayCodes: "ABC-123", replayCodesSentAt: new Date("2027-01-10T12:00:00.000-03:00") }],
    ["with a session date", { dueAt: new Date("2027-02-10T18:00:00.000-03:00") }],
    ["refunded", { status: "refunded" }],
    ["cancelled", { status: "cancelled" }],
  ] as const)("leaves out a purchase %s", async (_name, sale) => {
    await webPurchase({ sale });

    expect(await listedIds()).toEqual([]);
  });

  test("leaves out a purchase with any delivery loaded", async () => {
    const { saleId } = await webPurchase();
    await db.insert(deliveries).values({ saleId, kind: "link", title: "Tu análisis", url: "https://example.com/analisis" });

    expect(await listedIds()).toEqual([]);
  });

  test("with 150 days it lists only those of 150 days or more", async () => {
    const old = await webPurchase({ daysAgo: UNUSED_REFUND_DAYS });
    await webPurchase({ daysAgo: UNUSED_REFUND_DAYS - 1 });

    expect(await listedIds(UNUSED_REFUND_DAYS)).toEqual([old.saleId]);
  });

  test("says when the student was reminded", async () => {
    const sentAt = new Date("2027-05-30T09:00:00.000-03:00");
    await webPurchase({ sale: { unusedReminderSentAt: sentAt } });

    expect(await listUnusedPurchases(db, NOW, UNUSED_REMINDER_DAYS)).toMatchObject([{ reminderSentAt: sentAt }]);
  });
});

/** Una venta cobrada (sin pedido de la web) el día antes de `ISSUE_TODAY`, con su factura pendiente: ARCA no respondió. */
async function pendingInvoice(): Promise<string> {
  const saleId = await insertCollectedSale(db, { paidOn: addDays(ISSUE_TODAY, -1) });
  issuer.unavailable = true;
  await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleId, ISSUE_NOW);
  issuer.unavailable = false;
  return saleId;
}

function saleIdOf(outcome: ApplyOutcome): string {
  if (outcome.kind !== "sale-created" && outcome.kind !== "sale-updated") throw new Error(`Sin venta: ${outcome.kind}.`);
  return outcome.saleId;
}

describe("runDailyJobs: the pending vouchers", () => {
  test("retries the pending vouchers and counts what got authorized", async () => {
    const saleId = await pendingInvoice();

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 1, reminders: 0 });

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", issuedOn: addDays(ISSUE_TODAY, -1) }]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("with invoicing off it retries nothing and does not throw, and the reminders still go out", async () => {
    const saleId = await pendingInvoice();
    await webPurchase({ account: {} });
    const { sent, transport } = recorder();

    expect(await runDailyJobs(db, NOW, { setup: OFF, issuer, email: { transport } })).toEqual({
      retried: 0,
      reminders: 1,
    });

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "pending" }]);
    expect(sent).toHaveLength(1);
  });

  test("a homologación setup retries only its own vouchers", async () => {
    await pendingInvoice();

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: { on: true, config: TEST_INVOICING_CONFIG }, issuer })).toEqual({
      retried: 0,
      reminders: 0,
    });
  });

  test("a chargeback gets no credit note on its own, not even from the daily task; a sale Tallami marked refunded does", async () => {
    const [chargedBack, refunded] = [await insertTestOrder(db), await insertTestOrder(db)];
    const paid: ApplyOutcome[] = [];
    for (const [index, order] of [chargedBack, refunded].entries()) {
      const payment = testPayment(order.id, { providerPaymentId: `100${index}`, approvedAt: ISSUE_NOW });
      paid.push(await applyProviderPayment(db, "mercadopago", payment, ISSUE_NOW));
    }
    for (const outcome of paid) await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleIdOf(outcome), ISSUE_NOW);
    const chargeback = testPayment(chargedBack.id, { providerPaymentId: "1000", status: "charged_back", approvedAt: ISSUE_NOW });
    await applyProviderPayment(db, "mercadopago", chargeback, ISSUE_NOW);
    await db.update(sales).set({ status: "refunded" }).where(eq(sales.id, saleIdOf(paid[1])));
    expect((await saleRow(db, saleIdOf(paid[0]))).status).toBe("refunded");

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 1, reminders: 0 });
    await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer });

    expect(await creditNotesOf(db, saleIdOf(paid[0]))).toEqual([]);
    expect(await creditNotesOf(db, saleIdOf(paid[1]))).toMatchObject([{ status: "authorized", amountArsMinor: 4_500_000 }]);
  });
});

describe("runDailyJobs: web sales left without an invoice", () => {
  test("invoices the Mercado Pago sales paid in the last 10 days that have no invoice yet, the oldest first", async () => {
    const tenDaysAgo = await webPurchase({ sale: { paidOn: addDays(ISSUE_TODAY, -10) } });
    const today = await webPurchase({ sale: { paidOn: ISSUE_TODAY, amountMinor: 9_000_000, amountArsMinor: 9_000_000 } });

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 2, reminders: 0 });

    expect(await vouchersOf(db, tenDaysAgo.saleId)).toMatchObject([
      { kind: "invoice", status: "authorized", issuedOn: addDays(ISSUE_TODAY, -10), late: false, amountArsMinor: 4_500_000 },
    ]);
    expect(await vouchersOf(db, today.saleId)).toMatchObject([
      { kind: "invoice", status: "authorized", issuedOn: ISSUE_TODAY, amountArsMinor: 9_000_000 },
    ]);
    expect(issuer.authorizeCalls.map((call) => call.date)).toEqual([addDays(ISSUE_TODAY, -10), ISSUE_TODAY]);
  });

  test("leaves alone a sale paid 11 days ago or after today, one loaded by hand and one already invoiced by hand", async () => {
    const left = [
      await webPurchase({ sale: { paidOn: addDays(ISSUE_TODAY, -11) } }),
      await webPurchase({ sale: { paidOn: addDays(ISSUE_TODAY, 1) } }),
      await webPurchase({ fromWeb: false, sale: { paidOn: ISSUE_TODAY } }),
      await webPurchase({
        sale: {
          paidOn: ISSUE_TODAY,
          invoiceStatus: "issued",
          invoiceType: "C",
          invoiceNumber: "00003-00000012",
          invoicedOn: ISSUE_TODAY,
        },
      }),
    ];

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 0, reminders: 0 });

    for (const { saleId } of left) expect(await vouchersOf(db, saleId)).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("works in its own environment: an invoice of homologación is left as it was, and the sale still gets its own", async () => {
    const { saleId } = await webPurchase({ sale: { paidOn: addDays(ISSUE_TODAY, -1) } });
    issuer.unavailable = true;
    await invoiceSale(db, issuer, TEST_INVOICING_CONFIG, saleId, ISSUE_NOW);
    issuer.unavailable = false;
    const [trial] = await vouchersOf(db, saleId);

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 1, reminders: 0 });

    const rows = await vouchersOf(db, saleId);
    expect(rows.find((row) => row.environment === "homologacion")).toEqual(trial);
    expect(rows.find((row) => row.environment === "produccion")).toMatchObject({ kind: "invoice", status: "authorized" });
  });

  test("a sale that already has its invoice in this environment is left to the retry, and gets no second one", async () => {
    const { saleId } = await webPurchase({ sale: { paidOn: addDays(ISSUE_TODAY, -1) } });
    await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleId, ISSUE_NOW);

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer })).toEqual({ retried: 0, reminders: 0 });

    expect(await vouchersOf(db, saleId)).toHaveLength(1);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("with invoicing off it writes nothing down", async () => {
    const { saleId } = await webPurchase({ sale: { paidOn: ISSUE_TODAY } });

    expect(await runDailyJobs(db, ISSUE_NOW, { setup: OFF, issuer })).toEqual({ retried: 0, reminders: 0 });

    expect(await vouchersOf(db, saleId)).toEqual([]);
  });
});

describe("a test payment (live_mode false) never gets a voucher, whatever the configuration does later", () => {
  const HOMOLOGATION: InvoicingSetup = { on: true, config: TEST_INVOICING_CONFIG };

  /** Una venta de la web que nace de un pago de prueba, cobrada hoy, y otra real al lado para contrastar. */
  async function testAndRealSales() {
    const [testOrder, realOrder] = [await insertTestOrder(db), await insertTestOrder(db)];
    const testOutcome = await applyProviderPayment(
      db,
      "mercadopago",
      testPayment(testOrder.id, { providerPaymentId: "2000", approvedAt: ISSUE_NOW, liveMode: false }),
      ISSUE_NOW,
    );
    const realOutcome = await applyProviderPayment(
      db,
      "mercadopago",
      testPayment(realOrder.id, { providerPaymentId: "2001", approvedAt: ISSUE_NOW }),
      ISSUE_NOW,
    );
    return { testId: saleIdOf(testOutcome), realId: saleIdOf(realOutcome), testOutcome };
  }

  test("not after the payment, not in the daily task, not in the retry, in homologación or later in production", async () => {
    const { testId, realId, testOutcome } = await testAndRealSales();
    expect(await saleRow(db, testId)).toMatchObject({ invoiceStatus: "not_required" });
    const config = TEST_PRODUCTION_CONFIG;

    await invoicingAfterPayment(db, testOutcome, { setup: HOMOLOGATION, issuer });
    await runDailyJobs(db, ISSUE_NOW, { setup: HOMOLOGATION, issuer });
    // Pasa a producción dentro de los 10 días: la recuperación diaria y el reintento ya miran este ambiente.
    await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer });
    await retryPendingVouchers(db, issuer, config, ISSUE_NOW);

    expect(await vouchersOf(db, testId)).toEqual([]);
    expect(await saleRow(db, testId)).toMatchObject({ invoiceStatus: "not_required" });
    // La real sí se factura, una vez por ambiente; la de prueba, nunca.
    expect((await vouchersOf(db, realId)).map((row) => row.environment).sort()).toEqual(["homologacion", "produccion"]);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("not by hand: «Emitir factura C», «Emitir todas» and the library function leave it alone", async () => {
    const order = await insertTestOrder(db);
    const testId = saleIdOf(
      await applyProviderPayment(
        db,
        "mercadopago",
        testPayment(order.id, { approvedAt: ISSUE_NOW, liveMode: false }),
        ISSUE_NOW,
      ),
    );
    const emitter = { config: TEST_PRODUCTION_CONFIG, issuer };

    const one = await issueManualInvoice(db, emitter, testId, ISSUE_NOW);
    const all = await issueAllManualInvoices(db, emitter, ISSUE_NOW);
    const direct = await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, testId, ISSUE_NOW);

    expect(one.tone).toBe("error");
    expect(all).toMatchObject({ tone: "ok", message: "No hay ventas para facturar con Factura C." });
    expect(direct).toBeNull();
    expect(await vouchersOf(db, testId)).toEqual([]);
    expect(issuer.authorizeCalls).toEqual([]);
  });

  test("it cannot be sent back to pending by hand, and a production daily run afterwards issues nothing for it", async () => {
    const { testId, realId } = await testAndRealSales();

    await expect(markInvoicePending(db, testId)).rejects.toThrow(InvoiceNotAllowedError);
    await expect(markInvoicePending(db, testId)).rejects.toThrow(/pago de prueba de Mercado Pago: no se factura/);
    await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer });

    expect(await saleRow(db, testId)).toMatchObject({ invoiceStatus: "not_required" });
    expect(await vouchersOf(db, testId)).toEqual([]);
    expect(await vouchersOf(db, realId)).toHaveLength(1);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("moving it to «Cancelada» or «Reembolsada» emits no credit note, not even from the daily task", async () => {
    const { testId } = await testAndRealSales();

    await db.update(sales).set({ status: "cancelled" }).where(eq(sales.id, testId));
    await invoicingAfterSaleChange(db, testId, "paid", "cancelled", { setup: SETUP, issuer });
    await runDailyJobs(db, ISSUE_NOW, { setup: SETUP, issuer });
    await retryPendingVouchers(db, issuer, TEST_PRODUCTION_CONFIG, ISSUE_NOW);

    expect(await vouchersOf(db, testId)).toEqual([]);
    expect(await creditNotesOf(db, testId)).toEqual([]);
  });
});

describe("runDailyJobs: the reminder at 120 days", () => {
  test("goes once per sale to the email of the linked account, in its language, with the link to the chat and nothing of Tallami", async () => {
    const { saleId } = await webPurchase({ item: "gamePlan", account: { locale: "pt" } });
    const { sent, transport } = recorder();

    expect(await runDailyJobs(db, NOW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });

    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email.to).toBe(STUDENT_EMAIL);
    expect(email.replyTo).toBeUndefined();
    expect(email.subject).toContain(pt.Portal.items.gamePlan);
    expect(email.text).toContain("Ana");
    expect(email.text).toContain(`${SITE_URL}/pt/portal/mensajes`);
    expect(email.text).toContain(String(UNUSED_REFUND_DAYS));
    const everything = `${email.subject}\n${email.text}`;
    expect(everything).not.toContain("@");
    expect(everything).not.toMatch(/CUIT|\d{2}-?\d{8}-?\d/);
    expect(everything).not.toMatch(/factura|fatura|invoice|nota fiscal|comprobante/i);
    for (const issuerData of [TEST_INVOICING_CONFIG.issuer.cuit, TEST_INVOICING_CONFIG.issuer.address, TALLAMI_EMAIL]) {
      expect(JSON.stringify(email)).not.toContain(issuerData);
    }
    expect((await saleRow(db, saleId)).unusedReminderSentAt).toEqual(NOW);

    expect(await runDailyJobs(db, TOMORROW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 0 });
    expect(sent).toHaveLength(1);
  });

  test("in Spanish it speaks with voseo, and in English it is in English; the date of the purchase is in the language", async () => {
    await webPurchase({ account: { locale: "es", email: "es@example.com" } });
    await webPurchase({ item: "vodLive", account: { locale: "en", email: "en@example.com" } });
    const { sent, transport } = recorder();

    await runDailyJobs(db, NOW, { setup: OFF, email: { transport } });

    const spanish = sent.find((email) => email.to === "es@example.com");
    const english = sent.find((email) => email.to === "en@example.com");
    expect(spanish?.subject).toContain(es.Portal.items.vodRecorded);
    expect(spanish?.text).toContain(`${SITE_URL}/es/portal/mensajes`);
    expect(spanish?.text).toMatch(/Escribime/);
    expect(english?.subject).toContain(en.Portal.items.vodLive);
    expect(english?.text).toContain(`${SITE_URL}/en/portal/mensajes`);
    expect(english?.text).toMatch(/Write to me/);
    expect(english?.text).toContain(`Your ${en.Portal.items.vodLive} purchase from Feb 1, 2027 hasn't been used yet.`);
  });

  test("without an email in the account it sends nothing, does not throw and does not mark the sale: it goes out once there is one", async () => {
    const { saleId, customerId } = await webPurchase({ account: { email: null } });
    const { sent, transport } = recorder();

    expect(await runDailyJobs(db, NOW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 0 });
    expect(sent).toEqual([]);
    expect((await saleRow(db, saleId)).unusedReminderSentAt).toBeNull();

    await db.update(portalAccounts).set({ email: STUDENT_EMAIL }).where(eq(portalAccounts.customerId, customerId));
    expect(await runDailyJobs(db, TOMORROW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });
  });

  test("a student without an account gets nothing", async () => {
    const { saleId } = await webPurchase();
    const { sent, transport } = recorder();

    await runDailyJobs(db, NOW, { setup: OFF, email: { transport } });

    expect(sent).toEqual([]);
    expect((await saleRow(db, saleId)).unusedReminderSentAt).toBeNull();
  });

  test("a purchase of 150 days or more gets no reminder: it is Tallami's to refund now", async () => {
    await webPurchase({ daysAgo: UNUSED_REFUND_DAYS, account: {} });
    const younger = await webPurchase({ daysAgo: UNUSED_REFUND_DAYS - 1, account: { email: "joven@example.com" } });
    const { sent, transport } = recorder();

    expect(await runDailyJobs(db, NOW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });

    expect(sent.map((email) => email.to)).toEqual(["joven@example.com"]);
    expect((await saleRow(db, younger.saleId)).unusedReminderSentAt).toEqual(NOW);
  });

  test("an email that does not go out does not mark the sale: the next day it is tried again", async () => {
    const { saleId } = await webPurchase({ account: {} });
    const failing = vi.fn(async () => {
      throw new Error(`Resend no contestó para ${STUDENT_EMAIL}`);
    });

    await expect(runDailyJobs(db, NOW, { setup: OFF, email: { transport: failing } })).resolves.toEqual({
      retried: 0,
      reminders: 0,
    });
    expect((await saleRow(db, saleId)).unusedReminderSentAt).toBeNull();
    expect(vi.mocked(console.error).mock.calls.flat().map(String).join("\n")).not.toContain(STUDENT_EMAIL);

    const { sent, transport } = recorder();
    expect(await runDailyJobs(db, TOMORROW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });
    expect(sent).toHaveLength(1);
  });

  test("something that breaks after the reminder is written down releases it: the next day it is tried again", async () => {
    const { saleId } = await webPurchase({ account: {} });
    vi.resetModules();
    vi.doMock("@/email/send", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/email/send")>()),
      sendPublicEmail: vi.fn(async () => {
        throw new Error(`se cortó mandando a ${STUDENT_EMAIL}`);
      }),
    }));
    try {
      const fresh = await import("@/invoicing/daily");
      await expect(fresh.runDailyJobs(db, NOW, { setup: OFF })).resolves.toEqual({ retried: 0, reminders: 0 });
    } finally {
      vi.doUnmock("@/email/send");
      vi.resetModules();
    }
    expect((await saleRow(db, saleId)).unusedReminderSentAt).toBeNull();
    expect(vi.mocked(console.error).mock.calls.flat().map(String).join("\n")).not.toContain(STUDENT_EMAIL);

    const { sent, transport } = recorder();
    expect(await runDailyJobs(db, TOMORROW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });
    expect(sent).toHaveLength(1);
  });

  test("the oldest purchases, already reminded or of 150 days, never hide one that is waiting for its reminder", async () => {
    await insertOlderPurchases(UNUSED_LIST_LIMIT);
    const waiting = await webPurchase({ account: {} });
    const { sent, transport } = recorder();

    expect(await runDailyJobs(db, NOW, { setup: OFF, email: { transport } })).toEqual({ retried: 0, reminders: 1 });

    expect(sent.map((email) => email.to)).toEqual([STUDENT_EMAIL]);
    expect((await saleRow(db, waiting.saleId)).unusedReminderSentAt).toEqual(NOW);
  });

  test("two runs at once send a single email", async () => {
    await webPurchase({ account: {} });
    const { sent, transport } = recorder();

    const results = await Promise.all([
      runDailyJobs(db, NOW, { setup: OFF, email: { transport } }),
      runDailyJobs(db, NOW, { setup: OFF, email: { transport } }),
    ]);

    expect(results.reduce((total, result) => total + result.reminders, 0)).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test("a database that fails does not make it throw, and nothing about the students reaches the log", async () => {
    await webPurchase({ account: {} });
    const broken = new Proxy(db, {
      get(target, property, receiver) {
        if (["select", "update", "transaction", "execute", "insert"].includes(String(property))) {
          return () => {
            throw new Error("postgres://usuario:clave@host/base no responde");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(runDailyJobs(broken, NOW, { setup: SETUP, issuer })).resolves.toEqual({ retried: 0, reminders: 0 });

    const lines = vi.mocked(console.error).mock.calls.flat().map(String).join("\n");
    expect(lines).not.toContain("clave@host");
    expect(lines).not.toContain("Ana Pérez");
  });
});

describe("the texts of the reminder", () => {
  test.each([
    ["es", es],
    ["pt", pt],
    ["en", en],
  ] as const)("in %s: no email, no tax id and no mention of an invoice", (_locale, messages) => {
    const texts = Object.values(messages.Emails.unused).join("\n");

    expect(Object.keys(messages.Emails.unused).sort()).toEqual(["chat", "greeting", "pending", "refund", "signature", "subject"]);
    expect(texts).not.toContain("@");
    expect(texts).not.toMatch(/CUIT|factura|fatura|invoice|nota fiscal/i);
    expect(messages.Emails.unused.chat).toContain("{url}");
    expect(messages.Emails.unused.refund).toContain("{days}");
  });
});

describe("the cron of Vercel", () => {
  test("asks for /api/cron/diario once a day at 12:00 UTC, 9:00 in Argentina, and the route exists", () => {
    const config = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as {
      crons?: Array<{ path: string; schedule: string }>;
    };

    expect(config.crons).toEqual([{ path: "/api/cron/diario", schedule: "0 12 * * *" }]);
    expect(existsSync(new URL("../../src/app/api/cron/diario/route.ts", import.meta.url))).toBe(true);
  });
});
