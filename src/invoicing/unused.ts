// Las compras sin usar, con los términos nuevos (`UNUSED_POLICY_FROM`): la compra no vence. A los 120 días del
// cobro sin usar, el alumno recibe un aviso (`unused-reminder.ts`, desde la tarea diaria); a los 150 se le
// devuelve todo: la lista de las de 150 días es para que Tallami las devuelva en Mercado Pago, y con el aviso
// del reembolso sale sola la nota de crédito.
//
// Entran solo las compras hechas en la web por Mercado Pago de los cuatro servicios, cobradas desde el día en que
// rigen los términos nuevos: así, al encenderse, nada viejo recibe avisos ni aparece para devolver. La Temporada
// Pro queda afuera (se rige por el acuerdo de cada equipo), y también las ventas cargadas a mano. "Sin usar" es
// cobrada y no entregada, sin códigos de replay enviados, sin fecha de sesión o de entrega (`dueAt`) y sin
// ninguna entrega cargada.

import { and, asc, eq, gt, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import { SERVICES, type ServiceId } from "@/content/services";
import type { Db } from "@/db/client";
import { customers, deliveries, orders, sales } from "@/db/schema";
import { UNUSED_POLICY_FROM, UNUSED_REFUND_DAYS, UNUSED_REMINDER_DAYS } from "@/payments/policy";

// Los plazos viven con los demás de los pagos (`src/payments/policy.ts`), que también leen los textos legales.
export { UNUSED_POLICY_FROM, UNUSED_REFUND_DAYS, UNUSED_REMINDER_DAYS } from "@/payments/policy";

/** Una compra sin usar, como la necesitan el aviso de los 120 días y la lista de las de 150. */
export interface UnusedPurchase {
  saleId: string;
  customerId: string;
  customerName: string;
  item: ServiceId;
  /** El día del cobro, en Argentina ("AAAA-MM-DD"). */
  paidOn: string;
  amountArsMinor: number;
  /** Cuándo se le avisó que sigue sin usar; `null` si todavía no. */
  reminderSentAt: Date | null;
}

/** Los cuatro servicios que se compran en la web: la Temporada Pro no entra. */
const SERVICE_ITEMS: readonly string[] = SERVICES.map((service) => service.id);
/** Las compras de la web: las de un pedido de Mercado Pago. */
const WEB_PROVIDER = "mercadopago";
/** Cuántas trae una lista como mucho: una corrida tiene que terminar (son pocas por mes). */
export const UNUSED_LIST_LIMIT = 500;

/**
 * Lo que hace que una venta cuente como compra sin usar, sin mirar cuántos días tiene. Lo usa también el aviso,
 * para marcarlo solo si la compra sigue así.
 */
export function isUnusedPurchase(): SQL {
  return and(
    eq(sales.status, "paid"),
    isNull(sales.deliveredAt),
    isNull(sales.replayCodesSentAt),
    isNull(sales.dueAt),
    inArray(sales.item, [...SERVICE_ITEMS]),
    gte(sales.paidOn, UNUSED_POLICY_FROM),
    sql`exists (select 1 from ${orders} where ${orders.saleId} = ${sales.id} and ${orders.provider} = ${WEB_PROVIDER})`,
    sql`not exists (select 1 from ${deliveries} where ${deliveries.saleId} = ${sales.id})`,
  ) as SQL;
}

/** Las compras sin usar que además cumplen `where`, las más viejas primero. */
async function selectUnused(db: Db, where: SQL | undefined): Promise<UnusedPurchase[]> {
  const rows = await db
    .select({
      saleId: sales.id,
      customerId: sales.customerId,
      customerName: customers.name,
      item: sales.item,
      paidOn: sales.paidOn,
      amountArsMinor: sales.amountArsMinor,
      reminderSentAt: sales.unusedReminderSentAt,
    })
    .from(sales)
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(and(isUnusedPurchase(), where))
    .orderBy(asc(sales.paidOn), asc(sales.createdAt), asc(sales.id))
    .limit(UNUSED_LIST_LIMIT);
  // `isUnusedPurchase` ya pide uno de los cuatro servicios y una fecha de cobro.
  return rows.map((row) => ({ ...row, item: row.item as ServiceId, paidOn: row.paidOn as string }));
}

/**
 * Las compras sin usar cobradas hace `minDays` días o más (días de Argentina, contados desde `now`), las más
 * viejas primero. Con 150, las que hay que devolver.
 */
export async function listUnusedPurchases(db: Db, now: Date, minDays: number): Promise<UnusedPurchase[]> {
  if (!Number.isSafeInteger(minDays) || minDays < 0) {
    throw new RangeError("Los días de una compra sin usar son un entero desde 0.");
  }
  return selectUnused(db, lte(sales.paidOn, addDays(todayInArgentina(now), -minDays)));
}

/**
 * Las que esperan el aviso: de 120 días o más y de menos de 150 (a esas ya les toca la devolución), todavía sin
 * aviso. Todo en la consulta: las que no lo esperan nunca ocupan el lugar de una que sí.
 */
export async function listPurchasesToRemind(db: Db, now: Date): Promise<UnusedPurchase[]> {
  const today = todayInArgentina(now);
  return selectUnused(
    db,
    and(
      lte(sales.paidOn, addDays(today, -UNUSED_REMINDER_DAYS)),
      gt(sales.paidOn, addDays(today, -UNUSED_REFUND_DAYS)),
      isNull(sales.unusedReminderSentAt),
    ),
  );
}
