// La tarea diaria: un cron de Vercel la pide una vez por día (`vercel.json`: a las 12 UTC, las 9 de Argentina)
// en `GET /api/cron/diario`. Anota la factura que les falta a las ventas de la web de los últimos 10 días (la
// tarea de su pago no llegó a correr), reintenta los comprobantes pendientes (`retryPendingVouchers`) y manda el
// aviso de las compras que siguen sin usar a los 120 días (`unused-reminder.ts`). Si no está configurada nada se
// rompe: los pendientes se reintentan igual con cada pago. La ruta (`src/app/api/cron/diario/route.ts`) solo
// llama a `handleDailyRequest`; vive acá para probarla con un `Request` de verdad.
//
// Contrato de la ruta:
//   200  corrió: `{ retried, reminders }`, cuántos comprobantes quedaron autorizados y cuántos avisos salieron
//   401  sin el secreto o con otro. No se abre la base
//   500  la base no se pudo abrir: se vuelve a intentar al día siguiente
//   503  falta `CRON_SECRET`: sin él la ruta no corre para nadie
//
// Vercel manda `Authorization: Bearer <CRON_SECRET>`. Se compara en tiempo constante, sin cortar antes por el
// largo: los dos textos pasan por SHA-256 y se comparan los dos resúmenes, que miden siempre 32 bytes. Ninguna
// respuesta trae el secreto, y los logs llevan solo el tipo de error.

import { createHash, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { electronicVouchers, orders, sales } from "@/db/schema";
import type { EmailDeps } from "@/email/send";
import { errorName } from "@/lib/error-name";
import { activeInvoicing, invoicingConfig, type InvoicingDeps } from "./after-payment";
import type { InvoicingConfig } from "./config";
import { SERVICE_DATE_MARGIN_DAYS } from "./policy";
import { remindUnusedPurchases } from "./unused-reminder";
import { prepareInvoice, retryPendingVouchers } from "./vouchers";

export interface DailyResult {
  /** Cuántos comprobantes quedaron autorizados (pendientes de antes y facturas que faltaban). */
  retried: number;
  /** Cuántos avisos de compras sin usar salieron. */
  reminders: number;
}

/** Lo que cambia un test: la facturación (como en `after-payment.ts`) y el envío de los emails. */
export interface DailyDeps extends Pick<InvoicingDeps, "setup" | "issuer"> {
  email?: EmailDeps;
}

export interface DailyRequestDeps {
  getDb: () => Promise<Db>;
  now?: () => Date;
  /** Por defecto, `runDailyJobs`. */
  run?: (db: Db, now: Date) => Promise<DailyResult>;
}

const HEADERS = { "Cache-Control": "no-store" } as const;
/** Cuántas ventas sin factura anota una corrida, como mucho: una corrida tiene que terminar. */
const CATCH_UP_BATCH = 50;
/** Las ventas de la web: las de un pedido de Mercado Pago. */
const WEB_PROVIDER = "mercadopago";

/**
 * Las ventas de la web cobradas en los últimos 10 días (los que ARCA acepta para la fecha del cobro), con la
 * factura pendiente en el panel y sin factura en este ambiente: la tarea de su pago no llegó a pedirla (se cortó,
 * o la facturación estaba apagada). Las más viejas primero. Las de antes quedan para el panel, que
 * las lista en «Por facturar» con su botón de emitir (igual que a toda venta cobrada sin comprobante).
 */
async function salesWithoutInvoice(db: Db, config: InvoicingConfig, now: Date): Promise<string[]> {
  const today = todayInArgentina(now);
  const rows = await db
    .select({ id: sales.id })
    .from(sales)
    .where(
      and(
        gte(sales.paidOn, addDays(today, -SERVICE_DATE_MARGIN_DAYS)),
        lte(sales.paidOn, today),
        eq(sales.invoiceStatus, "pending"),
        sql`exists (select 1 from ${orders} where ${orders.saleId} = ${sales.id} and ${orders.provider} = ${WEB_PROVIDER})`,
        sql`not exists (select 1 from ${electronicVouchers} where ${electronicVouchers.saleId} = ${sales.id}
          and ${electronicVouchers.environment} = ${config.environment} and ${electronicVouchers.kind} = 'invoice')`,
      ),
    )
    .orderBy(asc(sales.paidOn), asc(sales.createdAt), asc(sales.id))
    .limit(CATCH_UP_BATCH);
  return rows.map((row) => row.id);
}

/** Anota, pendiente, la factura que les falta a esas ventas: la emite el reintento. Nunca tira. */
async function writeDownMissingInvoices(db: Db, config: InvoicingConfig, now: Date): Promise<void> {
  try {
    for (const saleId of await salesWithoutInvoice(db, config, now)) await prepareInvoice(db, config, saleId, now);
  } catch (error) {
    console.error(`[tarea diaria] no se pudieron buscar las ventas sin factura (${errorName(error)}).`);
  }
}

/**
 * Las facturas que faltaban, anotadas, y después todos los pendientes de la configuración de ahora, en orden de
 * fecha: así una factura nueva no sale antes que una vieja. Si la facturación está apagada, nada. Nunca tira.
 */
async function issueVouchers(db: Db, now: Date, deps: DailyDeps): Promise<number> {
  const config = invoicingConfig(deps);
  if (!config) return 0;
  await writeDownMissingInvoices(db, config, now);
  try {
    const active = await activeInvoicing(db, deps);
    return active ? await retryPendingVouchers(db, active.issuer, active.config, now) : 0;
  } catch (error) {
    console.error(`[tarea diaria] no se pudieron reintentar los comprobantes (${errorName(error)}).`);
    return 0;
  }
}

/** Corre las tareas del día, una después de la otra. Nunca tira: lo que falla queda para el día siguiente. */
export async function runDailyJobs(db: Db, now: Date, deps: DailyDeps = {}): Promise<DailyResult> {
  const retried = await issueVouchers(db, now, deps);
  const reminders = await remindUnusedPurchases(db, now, deps.email);
  return { retried, reminders };
}

function failure(status: number, code: string): Response {
  return Response.json({ error: code }, { status, headers: HEADERS });
}

function digest(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

/** ¿Trae el pedido el secreto del cron? En tiempo constante: los resúmenes miden lo mismo, llegue lo que llegue. */
function isFromTheCron(authorization: string | null, secret: string): boolean {
  return timingSafeEqual(digest(authorization ?? ""), digest(`Bearer ${secret}`));
}

/** El secreto del cron, sin los espacios de los costados, o `undefined` si falta. No sale de este módulo. */
function cronSecret(env: NodeJS.ProcessEnv): string | undefined {
  return env.CRON_SECRET?.trim() || undefined;
}

/**
 * ¿Tiene la tarea diaria su `CRON_SECRET`? Sin él la ruta no corre para nadie: el panel lo avisa. Solo dice sí o no,
 * nunca el secreto.
 */
export function isDailyTaskConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return cronSecret(env) !== undefined;
}

/** Atiende el pedido del cron. */
export async function handleDailyRequest(request: Request, deps: DailyRequestDeps): Promise<Response> {
  const secret = cronSecret(process.env);
  if (!secret) return failure(503, "not_configured");
  if (!isFromTheCron(request.headers.get("authorization"), secret)) return failure(401, "unauthorized");

  let db: Db;
  try {
    db = await deps.getDb();
  } catch (error) {
    console.error(`[tarea diaria] no se pudo abrir la base (${errorName(error)}).`);
    return failure(500, "unavailable");
  }
  try {
    const result = await (deps.run ?? runDailyJobs)(db, deps.now?.() ?? new Date());
    return Response.json(result, { headers: HEADERS });
  } catch (error) {
    console.error(`[tarea diaria] no se pudo correr (${errorName(error)}).`);
    return failure(500, "unavailable");
  }
}
