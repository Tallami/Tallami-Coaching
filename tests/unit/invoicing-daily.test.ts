import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { deliveries, portalAccounts, sales } from "@/db/schema";
import type { EmailMessage } from "@/email/send";
import type { InvoicingSetup } from "@/invoicing/config";
import { runDailyJobs } from "@/invoicing/daily";
import {
  UNUSED_POLICY_FROM,
  UNUSED_REFUND_DAYS,
  UNUSED_REMINDER_DAYS,
  listUnusedPurchases,
} from "@/invoicing/unused";
import { invoiceSale } from "@/invoicing/vouchers";
import { SITE_URL } from "@/lib/site-url";
import * as policy from "@/payments/policy";
import { createTestDb } from "../helpers/db";
import { MemoryIssuer, TEST_INVOICING_CONFIG, TEST_PRODUCTION_CONFIG, at, insertCollectedSale, saleRow, vouchersOf } from "../helpers/invoicing";
import { insertTestOrder } from "../helpers/orders";
import { insertTestAccount, insertTestCustomer, insertTestSale } from "../helpers/portal";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import pt from "../../messages/pt.json";

// La tarea diaria: reintenta los comprobantes pendientes y avisa a los 120 días de una compra que sigue sin
// usar. Las compras sin usar son las de la web por Mercado Pago, de los cuatro servicios, desde los términos
// nuevos. "Hoy" es el 1 de junio de 2027: hay compras de más de 150 días desde `UNUSED_POLICY_FROM`.

const TODAY = "2027-06-01";
const NOW = new Date(`${TODAY}T09:00:00.000-03:00`);
/** El día siguiente, a la misma hora: la próxima corrida. */
const TOMORROW = new Date(`${addDays(TODAY, 1)}T09:00:00.000-03:00`);
const SETUP: InvoicingSetup = { on: true, config: TEST_PRODUCTION_CONFIG };
const OFF: InvoicingSetup = { on: false, missing: ["ARCA_CUIT"] };
const TALLAMI_EMAIL = "tallami-privado@example.com";
const STUDENT_EMAIL = "ana@example.com";
const SERVICE_ITEMS = ["vodRecorded", "tournamentReview", "vodLive", "gamePlan"] as const;

type Sent = EmailMessage & { from: string };

let db: Db;
let issuer: MemoryIssuer;

beforeEach(async () => {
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

describe("runDailyJobs: the pending vouchers", () => {
  // El ARCA en memoria mira las fechas contra su "hoy", el del reloj: acá el reloj es el de `NOW`.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(NOW);
  });

  test("retries the pending vouchers and counts what got authorized", async () => {
    const saleId = await insertCollectedSale(db, { paidOn: addDays(TODAY, -1) });
    issuer.unavailable = true;
    await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleId, NOW);
    issuer.unavailable = false;

    expect(await runDailyJobs(db, NOW, { setup: SETUP, issuer })).toEqual({ retried: 1, reminders: 0 });

    expect(await vouchersOf(db, saleId)).toMatchObject([{ status: "authorized", issuedOn: addDays(TODAY, -1) }]);
    expect(issuer.authorizeCalls).toHaveLength(1);
  });

  test("with invoicing off it retries nothing and does not throw, and the reminders still go out", async () => {
    const saleId = await insertCollectedSale(db, { paidOn: addDays(TODAY, -1) });
    issuer.unavailable = true;
    await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleId, NOW);
    issuer.unavailable = false;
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
    const saleId = await insertCollectedSale(db, { paidOn: addDays(TODAY, -1) });
    issuer.unavailable = true;
    await invoiceSale(db, issuer, TEST_PRODUCTION_CONFIG, saleId, NOW);
    issuer.unavailable = false;

    expect(await runDailyJobs(db, NOW, { setup: { on: true, config: TEST_INVOICING_CONFIG }, issuer })).toEqual({
      retried: 0,
      reminders: 0,
    });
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
    expect(english?.text).toMatch(/[A-Z][a-z]{2} \d{1,2}, 2027/);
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
