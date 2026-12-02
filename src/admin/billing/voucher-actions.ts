// Lo que el panel de Facturación hace con los comprobantes electrónicos, sin la sesión ni el formulario: emitir a
// mano la Factura C de una venta (o de todas las que se pueden), emitir una nota de crédito por un reembolso
// parcial o un contracargo, reintentar los pendientes y compartir un comprobante con el alumno. Las acciones del
// servidor (`src/app/admin/facturacion/comprobantes-actions.ts`) piden la sesión y llaman a estas funciones; vivir
// acá permite probarlas con una base de prueba y un emisor en memoria.
//
// Una venta, una factura: toda emisión pasa por las funciones de `src/invoicing/vouchers.ts` (con el turno y los
// índices únicos de la base), así que un doble clic, dos administradores o un reintento no hacen dos facturas ni
// dos notas de crédito. Acá además se revisa, del lado del servidor, que lo pedido tenga sentido y se dice por qué
// no si no lo tiene.
//
// Lo que se devuelve es un `PanelOutcome`: el aviso que muestra la pantalla (`ok`, `warn` si quedó pendiente en
// ARCA o `error` si no se hizo) y, en la nota de crédito, el error del campo del monto.

import { and, eq } from "drizzle-orm";
import { INCOME_STATUSES } from "@/admin/catalog";
import { formatDay, todayInArgentina } from "@/admin/dates";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import type { InvoicingConfig } from "@/invoicing/config";
import type { VoucherIssuer } from "@/invoicing/issuer";
import {
  creditSale,
  invoiceSale,
  retryPendingVouchers,
  retryVoucher,
  setVoucherShared,
  type VoucherRow,
} from "@/invoicing/vouchers";
import { InvalidAmountError, formatMoney, parseAmountToMinor } from "@/lib/money";
import { listIssuableSaleIds, ELECTRONIC_INVOICE_MESSAGES } from "./invoicing";
import {
  electronicInvoiceState,
  formatVoucherNumber,
  listCreditsDue,
  listPendingVouchers,
} from "./review-data";

/** La facturación encendida: su configuración y su emisor. */
export interface Emitter {
  config: InvoicingConfig;
  issuer: VoucherIssuer;
}

/** Lo que le pasó a lo pedido, para el aviso de la pantalla. */
export interface PanelOutcome {
  tone: "ok" | "warn" | "error";
  message: string;
  /** Los errores de los campos del formulario (hoy, solo `amount`). */
  fieldErrors?: Record<string, string>;
}

/** Cuántas facturas emite "Emitir todas" por clic: una corrida tiene que terminar. */
export const MANUAL_ISSUE_BATCH = 20;

const KIND_LABELS = { invoice: "Factura C", credit_note: "Nota de crédito C" } as const;
const NOT_FOUND = "No encontramos esa venta. Recargá la página y volvé a intentar.";

const ok = (message: string): PanelOutcome => ({ tone: "ok", message });
const warn = (message: string): PanelOutcome => ({ tone: "warn", message });
const refused = (message: string, fieldErrors?: Record<string, string>): PanelOutcome =>
  fieldErrors ? { tone: "error", message, fieldErrors } : { tone: "error", message };

/** El aviso de la facturación apagada, con los nombres (nunca los valores) de lo que falta. */
export function invoicingOffMessage(missing: readonly string[]): string {
  return `La facturación automática está apagada: faltan ${missing.join(", ")}.`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function numberOf(row: VoucherRow): string {
  return formatVoucherNumber(row.pointOfSale, row.number ?? 0);
}

/** Por qué un comprobante quedó pendiente, para el aviso. */
function reasonOf(row: VoucherRow): string {
  return row.lastError ?? "está esperando su turno de emisión";
}

/** Cómo quedó un comprobante recién pedido, como aviso. */
function describeVoucher(row: VoucherRow | null, failure: string): PanelOutcome {
  if (row === null) return refused(failure);
  if (row.status === "authorized") return ok(`${KIND_LABELS[row.kind]} ${numberOf(row)} emitida en ARCA.`);
  return warn(
    `${KIND_LABELS[row.kind]} pendiente en ARCA (${reasonOf(row)}). Queda en «Para revisar» para reintentarla.`,
  );
}

/** Lo que impide emitir a mano la Factura C de una venta, o `null` si se puede. */
function manualInvoiceProblem(
  sale: { status: string; paidOn: string | null; invoiceStatus: string; country: string | null },
  today: string,
): string | null {
  const collected = (INCOME_STATUSES as readonly string[]).includes(sale.status) && sale.paidOn !== null;
  if (!collected) return "La venta no está cobrada: solo se factura lo que ya se cobró.";
  if (sale.paidOn !== null && sale.paidOn > today) {
    return `La venta tiene fecha de cobro del ${formatDay(sale.paidOn)}: se puede facturar desde ese día.`;
  }
  if (sale.invoiceStatus !== "pending") return "La venta ya está marcada como facturada o como «No requiere factura».";
  if (sale.country !== null && sale.country !== "AR") {
    return "Es una venta de un alumno del exterior. Factura E: hacela en ARCA y anotala en la lista de «Por facturar».";
  }
  return null;
}

/**
 * Emite la Factura C de una venta cobrada, sin factura, de un alumno de Argentina o sin país. Con un comprobante
 * ya anotado (autorizado o pendiente) no emite otro: lo dice.
 */
export async function issueManualInvoice(
  db: Db,
  emitter: Emitter,
  saleId: string,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if (!isUuid(saleId)) return refused(NOT_FOUND);
  const id = saleId.toLowerCase();
  const [sale] = await db
    .select({
      status: sales.status,
      paidOn: sales.paidOn,
      invoiceStatus: sales.invoiceStatus,
      country: customers.country,
    })
    .from(sales)
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(eq(sales.id, id));
  if (!sale) return refused(NOT_FOUND);
  const state = await electronicInvoiceState(db, id, emitter.config.environment);
  if (state !== null) return refused(ELECTRONIC_INVOICE_MESSAGES[state]);
  const problem = manualInvoiceProblem(sale, todayInArgentina(now));
  if (problem !== null) return refused(problem);
  const row = await invoiceSale(db, emitter.issuer, emitter.config, id, now);
  return describeVoucher(row, "No pudimos emitir la factura. Probá de nuevo en unos minutos.");
}

/**
 * Emite la Factura C de las ventas que se pueden (las de la lista de «Por facturar» de alumnos de Argentina o sin
 * país), las más viejas primero y de a una, hasta `limit` por clic. Si ARCA no autoriza una, frena ahí: no tiene
 * sentido golpearle la puerta con cada venta. Dice cuántas quedan para el próximo clic.
 */
export async function issueAllManualInvoices(
  db: Db,
  emitter: Emitter,
  now: Date = new Date(),
  limit: number = MANUAL_ISSUE_BATCH,
): Promise<PanelOutcome> {
  const { ids, total } = await listIssuableSaleIds(db, now, { environment: emitter.config.environment }, limit);
  if (total === 0) return ok("No hay ventas para facturar con Factura C.");
  let issued = 0;
  let pending = 0;
  for (const id of ids) {
    const row = await invoiceSale(db, emitter.issuer, emitter.config, id, now);
    if (row?.status === "authorized") {
      issued += 1;
      continue;
    }
    pending += 1;
    break;
  }
  const remaining = total - issued - pending;
  const parts = [`Se emitieron ${plural(issued, "factura C", "facturas C")}.`];
  if (pending > 0) parts.push("ARCA no autorizó la siguiente: quedó pendiente en «Para revisar» y se frenó acá.");
  if (remaining > 0) parts.push(`Quedan ${remaining} por emitir: tocá de nuevo para seguir.`);
  return { tone: pending > 0 ? "warn" : "ok", message: parts.join(" ") };
}

/** Por qué una venta no tiene una nota de crédito por emitir a mano. */
async function whyNoCreditDue(db: Db, config: InvoicingConfig, saleId: string): Promise<string> {
  const vouchers = await db
    .select({
      kind: electronicVouchers.kind,
      status: electronicVouchers.status,
      amountArsMinor: electronicVouchers.amountArsMinor,
    })
    .from(electronicVouchers)
    .where(and(eq(electronicVouchers.saleId, saleId), eq(electronicVouchers.environment, config.environment)));
  const invoice = vouchers.find((voucher) => voucher.kind === "invoice" && voucher.status === "authorized");
  if (!invoice) return "Esta venta no tiene una factura electrónica autorizada.";
  const notes = vouchers.filter((voucher) => voucher.kind === "credit_note");
  if (notes.some((note) => note.status === "pending")) {
    return "Ya hay una nota de crédito pendiente para esta venta: reintentala desde «Para revisar».";
  }
  const credited = notes.reduce((sum, note) => sum + note.amountArsMinor, 0);
  if (credited >= invoice.amountArsMinor) return "La factura ya está anulada por completo.";
  return "Esta venta no tiene un reembolso parcial ni un contracargo para anular con una nota de crédito. Un reembolso total sale solo.";
}

/** El monto escrito como centavos, o el error del campo. Vacío: el total si es un contracargo; si no, se pide. */
function creditAmount(
  text: string,
  due: { cause: "partial" | "charged_back"; remainingArsMinor: number },
): { amountArsMinor: number | undefined } | { error: string } {
  const typed = text.trim();
  if (typed === "") {
    return due.cause === "charged_back" ? { amountArsMinor: undefined } : { error: "Escribí cuánto se devolvió, en pesos." };
  }
  try {
    const minor = parseAmountToMinor(typed);
    if (minor > due.remainingArsMinor) {
      return { error: `No puede pasar de lo que queda por anular: ${formatMoney(due.remainingArsMinor, "ARS")}.` };
    }
    return { amountArsMinor: minor };
  } catch (error) {
    if (error instanceof InvalidAmountError) return { error: error.message };
    throw error;
  }
}

/**
 * Emite una Nota de Crédito C de una venta con un reembolso parcial o un contracargo: por el monto escrito (en
 * pesos) o, en un contracargo sin monto, por todo lo que falta anular. El monto no puede pasar de lo que queda.
 */
export async function issueCreditNote(
  db: Db,
  emitter: Emitter,
  saleId: string,
  amountText: string,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if (!isUuid(saleId)) return refused(NOT_FOUND);
  const id = saleId.toLowerCase();
  const [due] = await listCreditsDue(db, emitter.config, id);
  if (!due) return refused(await whyNoCreditDue(db, emitter.config, id));
  const amount = creditAmount(amountText, due);
  if ("error" in amount) return refused("Revisá el monto.", { amount: amount.error });
  const row = await creditSale(db, emitter.issuer, emitter.config, id, { amountArsMinor: amount.amountArsMinor }, now);
  if (row === null) {
    return refused("No pudimos emitir la nota de crédito: puede que ya haya otra pendiente. Recargá la página.");
  }
  if (row.status === "authorized") {
    return ok(`Nota de crédito C ${numberOf(row)} emitida por ${formatMoney(row.amountArsMinor, "ARS")}.`);
  }
  return describeVoucher(row, "No pudimos emitir la nota de crédito.");
}

/** Vuelve a intentar un comprobante pendiente. */
export async function retryOneVoucher(
  db: Db,
  emitter: Emitter,
  voucherId: string,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  const row = await retryVoucher(db, emitter.issuer, emitter.config, voucherId, now);
  if (row === null) return refused("Ese comprobante ya no está pendiente. Recargá la página.");
  return describeVoucher(row, "No pudimos reintentar el comprobante.");
}

/** Vuelve a intentar todos los pendientes: dice cuántos se emitieron y cuántos siguen pendientes. */
export async function retryAllVouchers(db: Db, emitter: Emitter, now: Date = new Date()): Promise<PanelOutcome> {
  const authorized = await retryPendingVouchers(db, emitter.issuer, emitter.config, now);
  const stillPending = (await listPendingVouchers(db, emitter.config)).length;
  if (authorized === 0 && stillPending === 0) return ok("No había comprobantes pendientes para emitir.");
  const parts: string[] = [];
  if (authorized > 0) parts.push(`Se emitieron ${plural(authorized, "comprobante", "comprobantes")}.`);
  if (stillPending > 0) parts.push(`${plural(stillPending, "sigue pendiente", "siguen pendientes")}.`);
  return { tone: stillPending > 0 ? "warn" : "ok", message: parts.join(" ") };
}

/** Comparte el comprobante con el alumno en su portal, o deja de compartirlo. */
export async function shareVoucher(
  db: Db,
  voucherId: string,
  shared: boolean,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  const done = await setVoucherShared(db, voucherId, shared, now);
  if (!done) return refused("No pudimos cambiarlo: el comprobante no existe o todavía no está autorizado.");
  return ok(shared ? "Ahora el alumno lo ve y lo puede bajar en su portal." : "El alumno ya no lo ve en su portal.");
}
