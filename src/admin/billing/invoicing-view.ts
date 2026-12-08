// Lo que muestran las secciones de comprobantes de Facturación (estado, "Para revisar" y comprobantes emitidos) y
// los comprobantes de la ficha de cada venta, con los textos ya escritos: las páginas leen de la base con
// `loadInvoicingView` y `loadSaleVouchersView`, y los componentes solo dibujan.
// Todo lo que cruza hacia el navegador son textos, números y booleanos: nada de la configuración (ni el CUIT, ni
// el certificado) sale de acá. Del estado solo se ve el ambiente y el punto de venta.

import { ITEM_LABELS } from "@/admin/catalog";
import { formatDay, todayInArgentina } from "@/admin/dates";
import type { Db } from "@/db/client";
import type { InvoicingSetup } from "@/invoicing/config";
import { isDailyTaskConfigured } from "@/invoicing/daily";
import { cleanErrorText, cuitForms } from "@/invoicing/errors";
import type { ArcaEnvironment } from "@/invoicing/policy";
import { listUnusedPurchases, UNUSED_REFUND_DAYS } from "@/invoicing/unused";
import { formatMoney } from "@/lib/money";
import { listIssuableSaleIds } from "./invoicing";
import {
  VOUCHER_KIND_LABELS,
  formatVoucherNumber,
  listCreditsDue,
  listIssuedVouchers,
  listPendingVouchers,
  listSaleVouchers,
  saleCreditState,
  type CreditCause,
  type SaleVoucherRow,
} from "./review-data";

export type StatusView =
  | { on: true; environment: ArcaEnvironment; environmentLabel: string; pointOfSale: number }
  /** Apagada: los nombres de lo que falta y, si lo hay, por qué está apagada aunque no falte nada. */
  | { on: false; missing: string[]; reason?: string };

export interface PendingVoucherView {
  id: string;
  kindLabel: string;
  student: string;
  item: string;
  amount: string;
  /** "hace 2 días". */
  since: string;
  /** El motivo de ARCA, sin el CUIT del emisor, o `null` si esperó su turno sin error. */
  reason: string | null;
  late: boolean;
  /** El punto de venta con que quedó anotado, solo si no es el de la configuración de ahora; si no, `null`. */
  otherPointOfSale: number | null;
  /** Ya se le pidió un número a ARCA con ese punto de venta: no se puede mover al de ahora. */
  attempted: boolean;
  /** Una nota de crédito sale con el punto de venta de su factura: solo las facturas se mueven al de ahora. */
  isCreditNote: boolean;
}

export interface CreditDueView {
  saleId: string;
  cause: CreditCause;
  student: string;
  item: string;
  /** "Factura C 00005-00000046". */
  invoice: string;
  invoiceAmount: string;
  credited: string;
  /** Lo que anulan las notas de esa factura, en centavos: el formulario lo manda de vuelta para no emitir dos veces. */
  creditedMinor: number;
  remaining: string;
}

export interface UnusedPurchaseView {
  saleId: string;
  student: string;
  item: string;
  amount: string;
  paidOn: string;
  days: number;
}

export interface IssuedVoucherView {
  id: string;
  kindLabel: string;
  number: string;
  date: string;
  student: string;
  item: string;
  amount: string;
  cae: string;
  /** Un comprobante de prueba (homologación o local): no es de verdad. */
  isTrial: boolean;
  late: boolean;
  shared: boolean;
}

/** Un comprobante en la ficha de su venta. */
export interface SaleVoucherView {
  id: string;
  kindLabel: string;
  /** "00005-00000046"; `null` mientras ARCA no lo autoriza. */
  number: string | null;
  date: string;
  amount: string;
  cae: string | null;
  /** Un comprobante de prueba (homologación o local): no es de verdad. */
  isTrial: boolean;
  /** ARCA todavía no lo autorizó: no tiene PDF ni se comparte. */
  isPending: boolean;
  late: boolean;
  shared: boolean;
}

/** Lo que muestra el formulario de la nota de crédito de la ficha: de qué factura, cuánto se anuló y cuánto queda. */
export interface SaleCreditView {
  /** "Factura C 00005-00000046". */
  invoice: string;
  credited: string;
  /** Lo que anulan las notas de esa factura, en centavos: el formulario lo manda de vuelta para no emitir dos veces. */
  creditedMinor: number;
  remaining: string;
}

/** Los comprobantes de una venta, como los muestra su ficha. */
export interface SaleVouchersView {
  vouchers: SaleVoucherView[];
  /** Los PDF necesitan los datos del emisor: con la facturación apagada no hay cómo armarlos. */
  canDownload: boolean;
  /** El formulario de la nota de crédito, si la factura del ambiente de ahora deja anular algo; si no, `null`. */
  credit: SaleCreditView | null;
}

export interface InvoicingViewData {
  status: StatusView;
  pending: PendingVoucherView[];
  creditsDue: CreditDueView[];
  unused: UnusedPurchaseView[];
  issued: IssuedVoucherView[];
  /** Cuántas ventas puede facturar "Emitir todas" (de a tandas). */
  issuableCount: number;
  /** La tarea diaria tiene su `CRON_SECRET`: si no, la tarjeta del estado lo avisa (solo el nombre, nunca el valor). */
  dailyTask: boolean;
}

const ENVIRONMENT_LABELS: Record<ArcaEnvironment, string> = {
  produccion: "producción",
  homologacion: "prueba en homologación",
  local: "prueba local",
};

const HOUR_MS = 3_600_000;
const HOURS_PER_DAY = 24;

/** "hace 5 horas", "hace 2 días": cuánto lleva pendiente un comprobante. */
export function pendingSince(createdAt: Date, now: Date): string {
  const hours = Math.max(0, Math.floor((now.getTime() - createdAt.getTime()) / HOUR_MS));
  if (hours < 1) return "hace menos de una hora";
  if (hours < HOURS_PER_DAY) return hours === 1 ? "hace 1 hora" : `hace ${hours} horas`;
  const days = Math.floor(hours / HOURS_PER_DAY);
  return days === 1 ? "hace 1 día" : `hace ${days} días`;
}

/** Los días entre dos días "AAAA-MM-DD". */
function daysBetween(from: string, to: string): number {
  const DAY_MS = HOUR_MS * HOURS_PER_DAY;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function toStatusView(setup: InvoicingSetup): StatusView {
  if (!setup.on) {
    return setup.reason === undefined
      ? { on: false, missing: setup.missing }
      : { on: false, missing: setup.missing, reason: setup.reason };
  }
  const { environment, pointOfSale } = setup.config;
  return { on: true, environment, environmentLabel: ENVIRONMENT_LABELS[environment], pointOfSale };
}

/**
 * Lee de la base todo lo de comprobantes que muestra la pantalla de Facturación, y del entorno (`env`) si la tarea
 * diaria tiene su secreto.
 */
export async function loadInvoicingView(
  db: Db,
  setup: InvoicingSetup,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InvoicingViewData> {
  const today = todayInArgentina(now);
  const config = setup.on ? setup.config : null;
  const [pending, creditsDue, unused, issued, issuable] = await Promise.all([
    config ? listPendingVouchers(db, config) : [],
    config ? listCreditsDue(db, config) : [],
    listUnusedPurchases(db, now, UNUSED_REFUND_DAYS),
    listIssuedVouchers(db),
    config ? listIssuableSaleIds(db, now, config.environment, 1) : { ids: [], total: 0 },
  ]);
  return {
    status: toStatusView(setup),
    pending: pending.map((row) => ({
      id: row.id,
      kindLabel: VOUCHER_KIND_LABELS[row.kind],
      student: row.studentName,
      item: ITEM_LABELS[row.item],
      amount: formatMoney(row.amountArsMinor, "ARS"),
      since: pendingSince(row.createdAt, now),
      reason: row.lastError === null || !config ? row.lastError : cleanErrorText(row.lastError, cuitForms(config.cuit)),
      late: row.late,
      otherPointOfSale: config && row.pointOfSale !== config.pointOfSale ? row.pointOfSale : null,
      attempted: row.attempted,
      isCreditNote: row.kind === "credit_note",
    })),
    creditsDue: creditsDue.map((row) => ({
      saleId: row.saleId,
      cause: row.cause,
      student: row.studentName,
      item: ITEM_LABELS[row.item],
      invoice: `${VOUCHER_KIND_LABELS.invoice} ${formatVoucherNumber(row.pointOfSale, row.invoiceNumber)}`,
      invoiceAmount: formatMoney(row.invoiceAmountArsMinor, "ARS"),
      credited: formatMoney(row.creditedArsMinor, "ARS"),
      creditedMinor: row.creditedArsMinor,
      remaining: formatMoney(row.remainingArsMinor, "ARS"),
    })),
    unused: unused.map((row) => ({
      saleId: row.saleId,
      student: row.customerName,
      item: ITEM_LABELS[row.item],
      amount: formatMoney(row.amountArsMinor, "ARS"),
      paidOn: formatDay(row.paidOn),
      days: daysBetween(row.paidOn, today),
    })),
    issued: issued.map((row) => ({
      id: row.id,
      kindLabel: VOUCHER_KIND_LABELS[row.kind],
      number: formatVoucherNumber(row.pointOfSale, row.number),
      date: formatDay(row.issuedOn),
      student: row.studentName,
      item: ITEM_LABELS[row.item],
      amount: formatMoney(row.amountArsMinor, "ARS"),
      cae: row.cae,
      isTrial: row.environment !== "produccion",
      late: row.late,
      shared: row.sharedAt !== null,
    })),
    issuableCount: issuable.total,
    dailyTask: isDailyTaskConfigured(env),
  };
}

function toSaleVoucherView(row: SaleVoucherRow): SaleVoucherView {
  const isPending = row.status !== "authorized";
  return {
    id: row.id,
    kindLabel: VOUCHER_KIND_LABELS[row.kind],
    number: isPending || row.number === null ? null : formatVoucherNumber(row.pointOfSale, row.number),
    date: formatDay(row.issuedOn),
    amount: formatMoney(row.amountArsMinor, "ARS"),
    cae: isPending ? null : row.cae,
    isTrial: row.environment !== "produccion",
    isPending,
    late: row.late,
    shared: row.sharedAt !== null,
  };
}

/**
 * Los comprobantes de la venta para su ficha: todos, de todos los ambientes y sin el tope de la lista de emitidos,
 * con su PDF si la facturación está encendida, y el formulario de la nota de crédito si la factura del ambiente de
 * ahora deja anular algo. Como el resto de esta vista, nada de la configuración (ni el CUIT ni el emisor) sale de acá.
 */
export async function loadSaleVouchersView(db: Db, saleId: string, setup: InvoicingSetup): Promise<SaleVouchersView> {
  const rows = await listSaleVouchers(db, saleId);
  const credit = setup.on ? saleCreditState(rows, setup.config.environment) : null;
  return {
    vouchers: rows.map(toSaleVoucherView),
    canDownload: setup.on,
    credit:
      credit?.state === "open"
        ? {
            invoice: `${VOUCHER_KIND_LABELS.invoice} ${formatVoucherNumber(credit.pointOfSale, credit.invoiceNumber)}`,
            credited: formatMoney(credit.creditedArsMinor, "ARS"),
            creditedMinor: credit.creditedArsMinor,
            remaining: formatMoney(credit.remainingArsMinor, "ARS"),
          }
        : null,
  };
}
