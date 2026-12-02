// Facturación de las ventas: marcar las cobradas como facturadas (con el tipo,
// el número y la fecha de la factura) o como "no requiere factura", y listar
// las que faltan. Esto es solo la anotación a mano (Factura E, o una hecha en
// ARCA): las facturas electrónicas que emite el sitio van por `src/invoicing/`, y
// una venta que ya tiene la suya (autorizada o pendiente) no se marca ni se
// deshace desde acá (`ElectronicInvoiceError`).
//
// Qué se puede marcar: una venta de ingreso (cobrada o entregada), con fecha de
// cobro que no sea futura (una venta con fecha de cobro de mañana todavía no se
// cobró, igual que en el resumen) y con la factura pendiente. Cualquier otra
// (cancelada, reembolsada, sin cobrar, ya facturada, que no existe) se rechaza.
//
// Un lote es todo o nada: si una sola venta no se puede marcar, la operación
// entera falla y no se cambia ninguna. Va en una transacción con un único
// `update … where` que ya trae las condiciones; si actualiza menos ventas que
// las pedidas, se deshace. Así tampoco hay carreras: dos pedidos a la vez sobre
// la misma venta no la marcan dos veces.

import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import {
  INVOICE_DATE_IN_FUTURE_MESSAGE,
  markInvoicedSchema,
  markNotRequiredSchema,
} from "@/admin/billing/schema";
import { INCOME_STATUSES, type InvoiceType } from "@/admin/catalog";
import { todayInArgentina } from "@/admin/dates";
import { fieldErrorsOf } from "@/admin/form-errors";
import { addDays } from "@/admin/metrics/period";
import type { UninvoicedTotals } from "@/admin/metrics/pending";
import { saleRowColumns, toSaleRow, type SaleRow } from "@/admin/sales/sale-row";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, orders, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import { SERVICE_DATE_MARGIN_DAYS, type ArcaEnvironment } from "@/invoicing/policy";

export { MAX_INVOICE_BATCH } from "@/admin/billing/schema";

/** Ventas sin facturar que muestra la lista como mucho; con más, avisa que está cortada. */
export const UNINVOICED_LIMIT = 1000;

/** Los datos de la factura que se anotan en cada venta marcada. */
export interface InvoiceInput {
  type: InvoiceType;
  /** Como figura en ARCA, por ejemplo "00003-00000045". */
  number: string;
  /** Fecha de la factura, "AAAA-MM-DD". */
  issuedOn: string;
}

/** Algún dato no es válido (las ventas elegidas o la factura); `fieldErrors` trae un mensaje por campo. */
export class InvalidInvoiceError extends Error {
  constructor(readonly fieldErrors: Record<string, string>) {
    super("Los datos de la factura no son válidos.");
    this.name = "InvalidInvoiceError";
  }
}

/** Alguna venta elegida no se puede marcar (ya tiene factura, no está cobrada o no existe). No se cambió ninguna. */
export class InvoiceNotAllowedError extends Error {
  constructor(
    readonly rejected: number,
    message: string = `${rejected === 1 ? "Una de las ventas elegidas ya no se puede marcar" : `${rejected} de las ventas elegidas ya no se pueden marcar`}: ya tiene factura, no está cobrada o no existe. No se cambió ninguna; recargá la página y elegí de nuevo.`,
  ) {
    super(message);
    this.name = "InvoiceNotAllowedError";
  }
}

/**
 * La venta tiene factura (o "No requiere") pero no está cobrada ni entregada
 * (cancelada, reembolsada o pendiente): su factura no se vuelve a pendiente desde
 * el panel. Si ya salió en ARCA, anularla es con una nota de crédito, que se hace
 * allá. Es un `InvoiceNotAllowedError`: quien ya maneja ese rechazo lo sigue manejando.
 */
export class InvoiceNotCollectedError extends InvoiceNotAllowedError {
  constructor() {
    super(
      1,
      "La venta no está cobrada ni entregada, así que su factura no se vuelve a pendiente desde acá. Si ya la emitiste en ARCA, anularla es con una nota de crédito, que se hace en ARCA.",
    );
    this.name = "InvoiceNotCollectedError";
  }
}

/** Lo que dice el panel cuando una venta con factura electrónica se quiere marcar o deshacer a mano. */
export const ELECTRONIC_INVOICE_MESSAGES = {
  authorized: "La factura ya está en ARCA: anulala con una nota de crédito.",
  pending: "Hay un comprobante pendiente en ARCA para esta venta.",
} as const;

/**
 * La venta tiene una factura electrónica (autorizada o pendiente) en el ambiente de ahora: la factura ya
 * está en ARCA, o la está esperando, y no se marca ni se deshace a mano. Es un `InvoiceNotAllowedError`: quien
 * ya maneja ese rechazo lo sigue manejando.
 */
export class ElectronicInvoiceError extends InvoiceNotAllowedError {
  constructor(readonly state: "authorized" | "pending") {
    super(1, ELECTRONIC_INVOICE_MESSAGES[state]);
    this.name = "ElectronicInvoiceError";
  }
}

/**
 * El ambiente cuyas facturas electrónicas cuentan para estas reglas: el de la configuración de ahora o, con la
 * facturación apagada, producción (lo único que de verdad está en ARCA).
 */
const DEFAULT_ENVIRONMENT: ArcaEnvironment = "produccion";

/** Tira `ElectronicInvoiceError` si alguna de las ventas tiene su factura electrónica en `environment`. */
async function assertNoElectronicInvoice(
  db: Db,
  ids: readonly string[],
  environment: ArcaEnvironment,
): Promise<void> {
  const found = await db
    .select({ status: electronicVouchers.status })
    .from(electronicVouchers)
    .where(
      and(
        inArray(electronicVouchers.saleId, [...ids]),
        eq(electronicVouchers.environment, environment),
        eq(electronicVouchers.kind, "invoice"),
      ),
    );
  if (found.some((voucher) => voucher.status === "authorized")) throw new ElectronicInvoiceError("authorized");
  if (found.length > 0) throw new ElectronicInvoiceError("pending");
}

/** Qué queda escrito en las ventas marcadas. */
type InvoiceValues =
  | { invoiceStatus: "issued"; invoiceType: InvoiceType; invoiceNumber: string; invoicedOn: string }
  | { invoiceStatus: "not_required"; invoiceType: null; invoiceNumber: null; invoicedOn: null };

/** Marca `ids` con `values` si todas se pueden marcar; si no, no toca ninguna. */
async function applyInvoice(
  db: Db,
  ids: readonly string[],
  values: InvoiceValues,
  today: string,
  environment: ArcaEnvironment,
): Promise<{ updated: number }> {
  return db.transaction(async (tx) => {
    await assertNoElectronicInvoice(tx, ids, environment);
    const updated = await tx
      .update(sales)
      .set(values)
      .where(
        and(
          inArray(sales.id, [...ids]),
          inArray(sales.status, [...INCOME_STATUSES]),
          isNotNull(sales.paidOn),
          lte(sales.paidOn, today),
          eq(sales.invoiceStatus, "pending"),
        ),
      )
      .returning({ id: sales.id });
    // Tirar acá deshace la transacción: el lote es todo o nada.
    if (updated.length !== ids.length) throw new InvoiceNotAllowedError(ids.length - updated.length);
    return { updated: updated.length };
  });
}

/**
 * Marca las ventas como facturadas con el tipo, el número y la fecha de la
 * factura (el mismo para todas: una factura puede cubrir varias ventas). Tira
 * `InvalidInvoiceError` si los datos no son válidos y `InvoiceNotAllowedError`
 * si alguna venta no se puede marcar; en ambos casos no cambia nada.
 */
export async function markInvoiced(
  db: Db,
  ids: readonly string[],
  invoice: InvoiceInput,
  now: Date = new Date(),
  environment: ArcaEnvironment = DEFAULT_ENVIRONMENT,
): Promise<{ updated: number }> {
  const parsed = markInvoicedSchema.safeParse({ ...invoice, ids });
  if (!parsed.success) throw new InvalidInvoiceError(fieldErrorsOf(parsed.error));
  const { ids: chosen, type, number, issuedOn } = parsed.data;
  const today = todayInArgentina(now);
  // Una factura no puede ser de mañana: el día que cuenta es el de Argentina, no el de UTC.
  if (issuedOn > today) throw new InvalidInvoiceError({ issuedOn: INVOICE_DATE_IN_FUTURE_MESSAGE });
  return applyInvoice(
    db,
    chosen,
    { invoiceStatus: "issued", invoiceType: type, invoiceNumber: number, invoicedOn: issuedOn },
    today,
    environment,
  );
}

/** Marca las ventas como "no requiere factura". Mismas reglas y mismos errores que `markInvoiced`. */
export async function markInvoiceNotRequired(
  db: Db,
  ids: readonly string[],
  now: Date = new Date(),
  environment: ArcaEnvironment = DEFAULT_ENVIRONMENT,
): Promise<{ updated: number }> {
  const parsed = markNotRequiredSchema.safeParse({ ids });
  if (!parsed.success) throw new InvalidInvoiceError(fieldErrorsOf(parsed.error));
  return applyInvoice(
    db,
    parsed.data.ids,
    { invoiceStatus: "not_required", invoiceType: null, invoiceNumber: null, invoicedOn: null },
    todayInArgentina(now),
    environment,
  );
}

/**
 * Devuelve una venta facturada (o marcada "no requiere factura") a pendiente y
 * borra los datos de su factura: tipo, número y fecha. Es el deshacer de
 * `markInvoiced` y de `markInvoiceNotRequired`; para corregir un número mal
 * escrito se deshace y se vuelve a marcar. No toca el cobro ni los montos.
 *
 * Solo de una venta cobrada o entregada (la misma regla que `markInvoiced`): la ficha
 * no muestra el botón en una cancelada o reembolsada, y una acción repetida a mano
 * tampoco puede deshacer su factura. Tira `InvoiceNotCollectedError` si la venta tiene
 * factura pero no está cobrada ni entregada, `InvoiceNotAllowedError` si ya está
 * pendiente o no existe, e `InvalidInvoiceError` si el id no es un uuid (nunca llega
 * a la base).
 */
export async function markInvoicePending(
  db: Db,
  id: string,
  environment: ArcaEnvironment = DEFAULT_ENVIRONMENT,
): Promise<{ updated: number }> {
  if (!isUuid(id)) {
    throw new InvalidInvoiceError({ ids: "La venta no es válida. Recargá la página y volvé a intentar." });
  }
  // Una factura electrónica (autorizada o pendiente) no se deshace desde acá: se anula con una nota de crédito.
  await assertNoElectronicInvoice(db, [id.toLowerCase()], environment);
  const updated = await db
    .update(sales)
    .set({ invoiceStatus: "pending", invoiceType: null, invoiceNumber: null, invoicedOn: null })
    .where(
      and(
        eq(sales.id, id.toLowerCase()),
        inArray(sales.invoiceStatus, ["issued", "not_required"]),
        inArray(sales.status, [...INCOME_STATUSES]),
      ),
    )
    .returning({ id: sales.id });
  if (updated.length === 0) {
    // Para decir el motivo: ¿tenía factura y fue el estado lo que la frenó?
    const [held] = await db
      .select({ id: sales.id })
      .from(sales)
      .where(and(eq(sales.id, id.toLowerCase()), inArray(sales.invoiceStatus, ["issued", "not_required"])))
      .limit(1);
    if (held) throw new InvoiceNotCollectedError();
    throw new InvoiceNotAllowedError(1, "Esa venta no tenía factura para quitar: ya estaba pendiente o no existe.");
  }
  return { updated: updated.length };
}

/**
 * Con la facturación automática encendida, la lista de lo que falta facturar a mano deja afuera lo que ya tiene
 * su camino: las ventas con su factura electrónica en este ambiente (autorizada, o pendiente y a la vista en
 * "Para revisar") y las de la web cobradas en los últimos 10 días (las anota la tarea diaria).
 */
export interface UninvoicedScope {
  environment: ArcaEnvironment;
}

/** Las ventas de la web: las de un pedido de Mercado Pago. */
const WEB_PROVIDER = "mercadopago";

/** Las ventas que se pueden facturar (las que acepta `markInvoiced`), con `today` como último día de cobro. */
function uninvoicedCondition(today: string, scope?: UninvoicedScope) {
  const base = and(
    inArray(sales.status, [...INCOME_STATUSES]),
    isNotNull(sales.paidOn),
    lte(sales.paidOn, today),
    eq(sales.invoiceStatus, "pending"),
  );
  if (!scope) return base;
  return and(
    base,
    sql`not exists (select 1 from ${electronicVouchers} where ${electronicVouchers.saleId} = ${sales.id}
      and ${electronicVouchers.environment} = ${scope.environment} and ${electronicVouchers.kind} = 'invoice')`,
    sql`not (${sales.paidOn} >= ${addDays(today, -SERVICE_DATE_MARGIN_DAYS)}
      and exists (select 1 from ${orders} where ${orders.saleId} = ${sales.id} and ${orders.provider} = ${WEB_PROVIDER}))`,
  );
}

/** Las ventas de un alumno de Argentina o sin país: las únicas a las que el panel les emite la Factura C. */
const hasLocalCustomer = or(isNull(customers.country), eq(customers.country, "AR"));

/**
 * Cuántas ventas se pueden facturar y cuánto suman en pesos y en dólares, de
 * cualquier fecha: un conteo aparte en la base, sin el tope de la lista. Es lo
 * que dice el encabezado de Facturación aunque la lista esté cortada.
 */
export async function countUninvoicedSales(
  db: Db,
  now: Date,
  scope?: UninvoicedScope,
): Promise<UninvoicedTotals> {
  const [row] = await db
    .select({
      count: count(),
      arsMinor: sql<number>`coalesce(sum(${sales.amountArsMinor}), 0)`.mapWith(Number),
      usdMinor: sql<number>`coalesce(sum(${sales.amountUsdMinor}), 0)`.mapWith(Number),
    })
    .from(sales)
    .where(uninvoicedCondition(todayInArgentina(now), scope));
  return row ?? { count: 0, arsMinor: 0, usdMinor: 0 };
}

/**
 * Las ventas que se pueden facturar (las que acepta `markInvoiced`), las más
 * nuevas primero, con los datos de su alumno. Si hay más que `limit` devuelve
 * las más nuevas y `truncated: true`.
 */
export async function listUninvoicedSales(
  db: Db,
  now: Date,
  limit: number = UNINVOICED_LIMIT,
  scope?: UninvoicedScope,
): Promise<{ rows: SaleRow[]; truncated: boolean }> {
  const rows = await db
    .select(saleRowColumns)
    .from(sales)
    .innerJoin(customers, eq(sales.customerId, customers.id))
    .where(uninvoicedCondition(todayInArgentina(now), scope))
    .orderBy(desc(sales.paidOn), desc(sales.createdAt), desc(sales.id))
    .limit(limit + 1);
  return { rows: rows.slice(0, limit).map(toSaleRow), truncated: rows.length > limit };
}

/**
 * Las ventas a las que el panel les puede emitir la Factura C de una vez (las de la lista de lo que falta facturar
 * de un alumno de Argentina o sin país), las más viejas primero: hasta `limit` ids y cuántas hay en total.
 */
export async function listIssuableSaleIds(
  db: Db,
  now: Date,
  scope: UninvoicedScope,
  limit: number,
): Promise<{ ids: string[]; total: number }> {
  const where = and(uninvoicedCondition(todayInArgentina(now), scope), hasLocalCustomer);
  const [rows, [counted]] = await Promise.all([
    db
      .select({ id: sales.id })
      .from(sales)
      .innerJoin(customers, eq(sales.customerId, customers.id))
      .where(where)
      .orderBy(asc(sales.paidOn), asc(sales.createdAt), asc(sales.id))
      .limit(limit),
    db.select({ total: count() }).from(sales).innerJoin(customers, eq(sales.customerId, customers.id)).where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: counted?.total ?? 0 };
}
