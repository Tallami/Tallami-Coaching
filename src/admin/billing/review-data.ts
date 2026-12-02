// Lo que lee el panel de Facturación de los comprobantes electrónicos: los pendientes, las notas de crédito por
// emitir, los emitidos y el estado de la factura de una venta. Son lecturas de la base, sin formato: las
// arma `invoicing-view.ts` para la pantalla y las usan las acciones para revisar lo que piden.
//
// Todo va con el ambiente (y el punto de venta) de la configuración de ahora: los comprobantes de otro ambiente
// (homologación, local) no se mezclan con los de producción, salvo en la lista de emitidos, que los muestra
// todos marcando los de prueba.

import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { SaleItem } from "@/admin/catalog";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, orders, sales } from "@/db/schema";
import type { InvoicingConfig } from "@/invoicing/config";
import type { ArcaEnvironment, VoucherKind } from "@/invoicing/policy";
import { hasPartialRefundNote } from "@/payments/apply";

/** Cuántos comprobantes trae cada lista como mucho: la pantalla tiene que poder leerse. */
export const REVIEW_LIST_LIMIT = 200;
/** Los emitidos que muestra la lista. */
export const ISSUED_LIST_LIMIT = 100;
/** El estado del pedido de una venta con un contracargo. */
const CHARGED_BACK = "charged_back";
/** Lo que tiene que decir la nota de una venta con un reembolso parcial (para no leer todas las ventas). */
const PARTIAL_REFUND_WORDS = "%Reembolso parcial%";

export interface PendingVoucherRow {
  id: string;
  saleId: string;
  kind: VoucherKind;
  studentName: string;
  item: SaleItem;
  amountArsMinor: number;
  createdAt: Date;
  lastError: string | null;
  attempts: number;
  late: boolean;
}

/** De qué es la nota de crédito que falta: un reembolso parcial (el monto lo pone Tallami) o un contracargo. */
export type CreditCause = "partial" | "charged_back";

export interface CreditDueRow {
  saleId: string;
  invoiceId: string;
  cause: CreditCause;
  studentName: string;
  item: SaleItem;
  invoiceNumber: number;
  pointOfSale: number;
  invoiceAmountArsMinor: number;
  /** Lo que ya anulan las notas de crédito de esa factura (autorizadas). */
  creditedArsMinor: number;
  remainingArsMinor: number;
}

export interface IssuedVoucherRow {
  id: string;
  saleId: string;
  kind: VoucherKind;
  pointOfSale: number;
  number: number;
  issuedOn: string;
  studentName: string;
  item: SaleItem;
  amountArsMinor: number;
  cae: string;
  environment: ArcaEnvironment;
  sharedAt: Date | null;
  late: boolean;
}

/** Los comprobantes pendientes de esta configuración, los más viejos primero (así los reintenta `retryPendingVouchers`). */
export async function listPendingVouchers(db: Db, config: InvoicingConfig): Promise<PendingVoucherRow[]> {
  const rows = await db
    .select({
      id: electronicVouchers.id,
      saleId: electronicVouchers.saleId,
      kind: electronicVouchers.kind,
      studentName: customers.name,
      item: sales.item,
      amountArsMinor: electronicVouchers.amountArsMinor,
      createdAt: electronicVouchers.createdAt,
      lastError: electronicVouchers.lastError,
      attempts: electronicVouchers.attempts,
      late: electronicVouchers.late,
    })
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(
      and(
        eq(electronicVouchers.status, "pending"),
        eq(electronicVouchers.environment, config.environment),
        eq(electronicVouchers.pointOfSale, config.pointOfSale),
      ),
    )
    .orderBy(asc(electronicVouchers.issuedOn), asc(electronicVouchers.createdAt), asc(electronicVouchers.id))
    .limit(REVIEW_LIST_LIMIT);
  return rows.map((row) => ({ ...row, item: row.item as SaleItem }));
}

/** La suma de lo que anulan las notas de crédito autorizadas de cada factura. */
async function creditedByInvoice(db: Db, invoiceIds: readonly string[]): Promise<Map<string, number>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await db
    .select({
      invoiceId: electronicVouchers.associatedVoucherId,
      total: sql<number>`coalesce(sum(${electronicVouchers.amountArsMinor}), 0)`.mapWith(Number),
    })
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.kind, "credit_note"),
        eq(electronicVouchers.status, "authorized"),
        inArray(electronicVouchers.associatedVoucherId, [...invoiceIds]),
      ),
    )
    .groupBy(electronicVouchers.associatedVoucherId);
  return new Map(rows.flatMap((row) => (row.invoiceId === null ? [] : [[row.invoiceId, row.total] as const])));
}

/** Las facturas de este ambiente con una nota de crédito pendiente: esas no ofrecen otra. */
async function invoicesWithPendingNote(db: Db, environment: ArcaEnvironment): Promise<Set<string>> {
  const rows = await db
    .select({ invoiceId: electronicVouchers.associatedVoucherId })
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.kind, "credit_note"),
        eq(electronicVouchers.status, "pending"),
        eq(electronicVouchers.environment, environment),
      ),
    );
  return new Set(rows.flatMap((row) => (row.invoiceId === null ? [] : [row.invoiceId])));
}

/**
 * Las notas de crédito que Tallami tiene que emitir a mano: las ventas con su factura autorizada en este ambiente
 * cuyo pedido de Mercado Pago tuvo un contracargo (`charged_back`) o un reembolso parcial (lo dice la nota de la
 * venta), con algo por anular todavía y sin una nota de crédito pendiente. Un reembolso total sale solo: no
 * figura acá. Con `saleId`, solo esa venta.
 */
export async function listCreditsDue(db: Db, config: InvoicingConfig, saleId?: string): Promise<CreditDueRow[]> {
  const rows = await db
    .select({
      saleId: sales.id,
      invoiceId: electronicVouchers.id,
      invoiceNumber: electronicVouchers.number,
      pointOfSale: electronicVouchers.pointOfSale,
      invoiceAmountArsMinor: electronicVouchers.amountArsMinor,
      studentName: customers.name,
      item: sales.item,
      notes: sales.notes,
      orderStatus: orders.status,
      orderProvider: orders.provider,
      orderPaymentId: orders.providerPaymentId,
    })
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .innerJoin(orders, eq(orders.saleId, sales.id))
    .where(
      and(
        eq(electronicVouchers.kind, "invoice"),
        eq(electronicVouchers.status, "authorized"),
        eq(electronicVouchers.environment, config.environment),
        saleId === undefined ? undefined : eq(sales.id, saleId),
        or(eq(orders.status, CHARGED_BACK), sql`${sales.notes} like ${PARTIAL_REFUND_WORDS}`),
      ),
    )
    .orderBy(asc(electronicVouchers.issuedOn), asc(electronicVouchers.id))
    .limit(REVIEW_LIST_LIMIT);

  const invoices = [...new Set(rows.map((row) => row.invoiceId))];
  const [credited, withPending] = await Promise.all([
    creditedByInvoice(db, invoices),
    invoicesWithPendingNote(db, config.environment),
  ]);
  const seen = new Set<string>();
  const due: CreditDueRow[] = [];
  for (const row of rows) {
    const cause: CreditCause | null =
      row.orderStatus === CHARGED_BACK
        ? "charged_back"
        : hasPartialRefundNote(row.notes, { provider: row.orderProvider, providerPaymentId: row.orderPaymentId })
          ? "partial"
          : null;
    const creditedArsMinor = credited.get(row.invoiceId) ?? 0;
    const remainingArsMinor = row.invoiceAmountArsMinor - creditedArsMinor;
    if (cause === null || row.invoiceNumber === null || remainingArsMinor <= 0) continue;
    if (withPending.has(row.invoiceId) || seen.has(row.invoiceId)) continue;
    seen.add(row.invoiceId);
    due.push({
      saleId: row.saleId,
      invoiceId: row.invoiceId,
      cause,
      studentName: row.studentName,
      item: row.item as SaleItem,
      invoiceNumber: row.invoiceNumber,
      pointOfSale: row.pointOfSale,
      invoiceAmountArsMinor: row.invoiceAmountArsMinor,
      creditedArsMinor,
      remainingArsMinor,
    });
  }
  return due;
}

/** Los últimos `limit` comprobantes autorizados (de cualquier ambiente), los más nuevos primero. */
export async function listIssuedVouchers(db: Db, limit: number = ISSUED_LIST_LIMIT): Promise<IssuedVoucherRow[]> {
  const rows = await db
    .select({
      id: electronicVouchers.id,
      saleId: electronicVouchers.saleId,
      kind: electronicVouchers.kind,
      pointOfSale: electronicVouchers.pointOfSale,
      number: electronicVouchers.number,
      issuedOn: electronicVouchers.issuedOn,
      studentName: customers.name,
      item: sales.item,
      amountArsMinor: electronicVouchers.amountArsMinor,
      cae: electronicVouchers.cae,
      environment: electronicVouchers.environment,
      sharedAt: electronicVouchers.sharedAt,
      late: electronicVouchers.late,
    })
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(eq(electronicVouchers.status, "authorized"))
    .orderBy(desc(electronicVouchers.issuedOn), desc(electronicVouchers.updatedAt), desc(electronicVouchers.id))
    .limit(limit);
  // Un autorizado siempre tiene número y CAE (restricción de la base).
  return rows.map((row) => ({ ...row, item: row.item as SaleItem, number: row.number ?? 0, cae: row.cae ?? "" }));
}

/** La factura electrónica de la venta en este ambiente: autorizada, pendiente o `null` si no tiene. */
export async function electronicInvoiceState(
  db: Db,
  saleId: string,
  environment: ArcaEnvironment,
): Promise<"authorized" | "pending" | null> {
  const [row] = await db
    .select({ status: electronicVouchers.status })
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.saleId, saleId),
        eq(electronicVouchers.environment, environment),
        eq(electronicVouchers.kind, "invoice"),
      ),
    );
  return row?.status ?? null;
}

/** "00005-00000046": el punto de venta y el número con ceros, como figuran en ARCA. */
export function formatVoucherNumber(pointOfSale: number, number: number): string {
  return `${String(pointOfSale).padStart(5, "0")}-${String(number).padStart(8, "0")}`;
}
