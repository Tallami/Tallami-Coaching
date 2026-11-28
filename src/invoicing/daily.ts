// La tarea diaria: un cron de Vercel la pide una vez por día (`vercel.json`: a las 12 UTC, las 9 de Argentina)
// en `GET /api/cron/diario`. Reintenta los comprobantes pendientes (`retryPendingVouchers`) y manda el aviso de
// las compras que siguen sin usar a los 120 días (`unused-reminder.ts`). Si no está configurada nada se rompe:
// los pendientes se reintentan igual con cada pago. La ruta (`src/app/api/cron/diario/route.ts`) solo llama a
// `handleDailyRequest`; vive acá para probarla con un `Request` de verdad.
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
import type { Db } from "@/db/client";
import type { EmailDeps } from "@/email/send";
import { activeInvoicing, type InvoicingDeps } from "./after-payment";
import { remindUnusedPurchases } from "./unused-reminder";
import { retryPendingVouchers } from "./vouchers";

export interface DailyResult {
  /** Cuántos comprobantes pendientes quedaron autorizados (facturas y notas de crédito). */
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

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Los pendientes de la configuración de ahora, si la facturación está encendida. Nunca tira. */
async function retryVouchers(db: Db, now: Date, deps: DailyDeps): Promise<number> {
  try {
    const active = activeInvoicing(db, deps);
    return active ? await retryPendingVouchers(db, active.issuer, active.config, now) : 0;
  } catch (error) {
    console.error(`[tarea diaria] no se pudieron reintentar los comprobantes (${errorName(error)}).`);
    return 0;
  }
}

/** Corre las tareas del día, una después de la otra. Nunca tira: lo que falla queda para el día siguiente. */
export async function runDailyJobs(db: Db, now: Date, deps: DailyDeps = {}): Promise<DailyResult> {
  const retried = await retryVouchers(db, now, deps);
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

/** Atiende el pedido del cron. */
export async function handleDailyRequest(request: Request, deps: DailyRequestDeps): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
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
