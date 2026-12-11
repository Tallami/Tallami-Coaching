// Lo que lee el panel de Facturación de los comprobantes electrónicos: los pendientes, las notas de crédito por
// emitir, los emitidos y el estado de la factura de una venta. Son lecturas de la base, sin formato: las
// arma `invoicing-view.ts` para la pantalla y las usan las acciones para revisar lo que piden.
//
// Todo va con el ambiente de la configuración de ahora (nunca con su punto de venta: un comprobante anotado con
// otro punto de venta, por una variable mal escrita al principio, tiene que verse igual, con su punto de venta a
// la vista). Los de otro ambiente no se mezclan, salvo en la lista de emitidos y en la ficha de la venta, que los
// muestran todos marcando los de prueba. Los comprobantes de homologación son una prueba y no cuentan como la
// factura de una venta.

import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { SaleItem } from "@/admin/catalog";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, orders, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import type { InvoicingConfig } from "@/invoicing/config";
import type { ArcaEnvironment, VoucherKind, VoucherStatus } from "@/invoicing/policy";
import { hasPartialRefundNote } from "@/payments/apply";

/** Cuántos comprobantes trae cada lista como mucho: la pantalla tiene que poder leerse. */
const REVIEW_LIST_LIMIT = 200;

/** Cómo se llama cada tipo de comprobante en la pantalla y en los avisos. */
export const VOUCHER_KIND_LABELS: Record<VoucherKind, string> = { invoice: "Factura C", credit_note: "Nota de crédito C" };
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
  late: boolean;
  /** El punto de venta con que quedó anotado: puede no ser el de la configuración de ahora. */
  pointOfSale: number;
  /** Ya se le pidió un número a ARCA: no se puede mover a otro punto de venta. */
  attempted: boolean;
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
  /** Lo que ya anulan las notas de crédito de esa factura (las autorizadas y las pendientes). */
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

/** Los comprobantes pendientes de este ambiente, los más viejos primero (así los reintenta `retryPendingVouchers`). */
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
      late: electronicVouchers.late,
      pointOfSale: electronicVouchers.pointOfSale,
      attemptStartedAt: electronicVouchers.attemptStartedAt,
      number: electronicVouchers.number,
    })
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(
      and(
        eq(electronicVouchers.status, "pending"),
        eq(electronicVouchers.environment, config.environment),
      ),
    )
    .orderBy(asc(electronicVouchers.issuedOn), asc(electronicVouchers.createdAt), asc(electronicVouchers.id))
    .limit(REVIEW_LIST_LIMIT);
  return rows.map(({ attemptStartedAt, number, ...row }) => ({
    ...row,
    item: row.item as SaleItem,
    attempted: attemptStartedAt !== null || number !== null,
  }));
}

/** Lo que anulan las notas de crédito de cada factura (todas, también las pendientes) y cuántas son, y si hay una pendiente. */
async function notesByInvoice(
  db: Db,
  invoiceIds: readonly string[],
): Promise<Map<string, { total: number; count: number; hasPending: boolean }>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await db
    .select({
      invoiceId: electronicVouchers.associatedVoucherId,
      total: sql<number>`coalesce(sum(${electronicVouchers.amountArsMinor}), 0)`.mapWith(Number),
      count: sql<number>`count(*)`.mapWith(Number),
      pending: sql<number>`count(*) filter (where ${electronicVouchers.status} = 'pending')`.mapWith(Number),
    })
    .from(electronicVouchers)
    .where(and(eq(electronicVouchers.kind, "credit_note"), inArray(electronicVouchers.associatedVoucherId, [...invoiceIds])))
    .groupBy(electronicVouchers.associatedVoucherId);
  return new Map(
    rows.flatMap((row) =>
      row.invoiceId === null ? [] : [[row.invoiceId, { total: row.total, count: row.count, hasPending: row.pending > 0 }] as const],
    ),
  );
}

/**
 * Las notas de crédito que Tallami tiene que emitir a mano: las ventas con su factura autorizada en este ambiente
 * (la de homologación es una prueba y no cuenta) cuyo pedido de Mercado Pago tuvo un contracargo (`charged_back`) o
 * un reembolso parcial (lo dice la nota de la venta). Una fila sale de la lista cuando:
 * - la factura ya está anulada por completo;
 * - hay una nota de crédito pendiente de esa factura (se ve en "Comprobantes pendientes");
 * - en un reembolso parcial, ya hay una nota de crédito: la que Tallami emitió por ese reembolso;
 * - Tallami dijo que no hace falta (`creditNoteDismissedAt`: por ejemplo, ganó la disputa del contracargo).
 * Un reembolso total sale solo y no figura acá. Con `saleId`, solo esa venta.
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
        ne(electronicVouchers.environment, "homologacion"),
        isNull(sales.creditNoteDismissedAt),
        saleId === undefined ? undefined : eq(sales.id, saleId),
        or(eq(orders.status, CHARGED_BACK), sql`${sales.notes} like ${PARTIAL_REFUND_WORDS}`),
      ),
    )
    .orderBy(asc(electronicVouchers.issuedOn), asc(electronicVouchers.id));

  const notes = await notesByInvoice(db, [...new Set(rows.map((row) => row.invoiceId))]);
  const seen = new Set<string>();
  const due: CreditDueRow[] = [];
  for (const row of rows) {
    const cause: CreditCause | null =
      row.orderStatus === CHARGED_BACK
        ? "charged_back"
        : hasPartialRefundNote(row.notes, { provider: row.orderProvider, providerPaymentId: row.orderPaymentId })
          ? "partial"
          : null;
    const credited = notes.get(row.invoiceId) ?? { total: 0, count: 0, hasPending: false };
    const remainingArsMinor = row.invoiceAmountArsMinor - credited.total;
    const alreadyCredited = cause === "partial" && credited.count > 0;
    if (cause === null || row.invoiceNumber === null || remainingArsMinor <= 0) continue;
    if (credited.hasPending || alreadyCredited || seen.has(row.invoiceId)) continue;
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
      creditedArsMinor: credited.total,
      remainingArsMinor,
    });
  }
  // El tope va después de sacar lo resuelto: lo que ya no hace falta no ocupa el lugar de lo que sí.
  return due.slice(0, REVIEW_LIST_LIMIT);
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
    .orderBy(
      desc(electronicVouchers.issuedOn),
      desc(electronicVouchers.number),
      desc(electronicVouchers.createdAt),
      desc(electronicVouchers.id),
    )
    .limit(limit);
  // Un autorizado siempre tiene número y CAE (restricción de la base).
  return rows.map((row) => ({ ...row, item: row.item as SaleItem, number: row.number ?? 0, cae: row.cae ?? "" }));
}

export interface SaleVoucherRow {
  id: string;
  kind: VoucherKind;
  status: VoucherStatus;
  environment: ArcaEnvironment;
  pointOfSale: number;
  /** El número autorizado, o el esperado mientras está pendiente (`null` antes del primer intento). */
  number: number | null;
  issuedOn: string;
  amountArsMinor: number;
  cae: string | null;
  sharedAt: Date | null;
  late: boolean;
}

/** En la ficha de la venta, los comprobantes de verdad primero y los de prueba al final. */
const ENVIRONMENT_ORDER = sql`case ${electronicVouchers.environment} when 'produccion' then 0 when 'local' then 1 else 2 end`;
/** Y en cada ambiente, la factura antes que sus notas de crédito. */
const KIND_ORDER = sql`case ${electronicVouchers.kind} when 'invoice' then 0 else 1 end`;

/**
 * Todos los comprobantes de la venta, de todos los ambientes y sin tope: la ficha de la venta los muestra aunque ya
 * no entren en la lista de emitidos de Facturación. Primero los de producción y al final los de prueba; en cada
 * ambiente la factura y después sus notas de crédito, de la más vieja a la más nueva. Un id que no es un id: ninguno.
 */
export async function listSaleVouchers(db: Db, saleId: string): Promise<SaleVoucherRow[]> {
  if (!isUuid(saleId)) return [];
  return db
    .select({
      id: electronicVouchers.id,
      kind: electronicVouchers.kind,
      status: electronicVouchers.status,
      environment: electronicVouchers.environment,
      pointOfSale: electronicVouchers.pointOfSale,
      number: electronicVouchers.number,
      issuedOn: electronicVouchers.issuedOn,
      amountArsMinor: electronicVouchers.amountArsMinor,
      cae: electronicVouchers.cae,
      sharedAt: electronicVouchers.sharedAt,
      late: electronicVouchers.late,
    })
    .from(electronicVouchers)
    .where(eq(electronicVouchers.saleId, saleId.toLowerCase()))
    .orderBy(
      ENVIRONMENT_ORDER,
      KIND_ORDER,
      asc(electronicVouchers.issuedOn),
      asc(electronicVouchers.number),
      asc(electronicVouchers.createdAt),
      asc(electronicVouchers.id),
    );
}

/** Si la factura de una venta en un ambiente deja emitir una nota de crédito desde su ficha, y cuánto queda por anular. */
export type SaleCreditState =
  | { state: "no_invoice" | "pending_note" | "credited" }
  | {
      state: "open";
      /** La factura que muestra el formulario: el envío la manda de vuelta y se compara al emitir. */
      invoiceId: string;
      invoiceNumber: number;
      pointOfSale: number;
      creditedArsMinor: number;
      remainingArsMinor: number;
    };

/**
 * Lo que la ficha de la venta deja anular con una nota de crédito de su factura en `environment`: hace falta una
 * factura autorizada, sin una nota pendiente y con algo por anular. Lo anulado suma todas las notas de la venta en
 * ese ambiente, como `creditNoteFor` (`src/invoicing/vouchers.ts`), que lo vuelve a mirar al emitir.
 */
export function saleCreditState(vouchers: readonly SaleVoucherRow[], environment: ArcaEnvironment): SaleCreditState {
  const inEnvironment = vouchers.filter((voucher) => voucher.environment === environment);
  const invoice = inEnvironment.find((voucher) => voucher.kind === "invoice" && voucher.status === "authorized");
  if (!invoice || invoice.number === null) return { state: "no_invoice" };
  const notes = inEnvironment.filter((voucher) => voucher.kind === "credit_note");
  if (notes.some((note) => note.status === "pending")) return { state: "pending_note" };
  const creditedArsMinor = notes.reduce((sum, note) => sum + note.amountArsMinor, 0);
  const remainingArsMinor = invoice.amountArsMinor - creditedArsMinor;
  if (remainingArsMinor <= 0) return { state: "credited" };
  return {
    state: "open",
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    pointOfSale: invoice.pointOfSale,
    creditedArsMinor,
    remainingArsMinor,
  };
}

/**
 * La factura electrónica de la venta en alguno de esos ambientes: autorizada (si hay una autorizada), pendiente o
 * `null` si no tiene. Para lo que manda sobre la venta se pasan los ambientes de verdad (no homologación).
 */
export async function electronicInvoiceState(
  db: Db,
  saleId: string,
  environments: readonly ArcaEnvironment[],
): Promise<"authorized" | "pending" | null> {
  const rows = await db
    .select({ status: electronicVouchers.status })
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.saleId, saleId),
        inArray(electronicVouchers.environment, [...environments]),
        eq(electronicVouchers.kind, "invoice"),
      ),
    );
  if (rows.some((row) => row.status === "authorized")) return "authorized";
  return rows.length > 0 ? "pending" : null;
}

/** "00005-00000046": el punto de venta y el número con ceros, como figuran en ARCA. */
export function formatVoucherNumber(pointOfSale: number, number: number): string {
  return `${String(pointOfSale).padStart(5, "0")}-${String(number).padStart(8, "0")}`;
}
