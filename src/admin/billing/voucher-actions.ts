// Lo que el panel hace con los comprobantes electrónicos, sin la sesión ni el formulario: emitir a mano la Factura C
// de una venta (o de todas las que se pueden), emitir una nota de crédito por un reembolso parcial o un contracargo
// (o decir que no hace falta) o, desde la ficha de la venta, por el monto que escribe Tallami; reintentar los
// pendientes y compartir un comprobante con el alumno. Las acciones del servidor
// (`src/app/admin/facturacion/comprobantes-actions.ts`) piden la sesión y llaman a estas funciones; vivir acá
// permite probarlas con una base de prueba y un emisor en memoria.
//
// Una venta, una factura: toda emisión pasa por las funciones de `src/invoicing/vouchers.ts` (con el turno y los
// índices únicos de la base), así que un doble clic, dos administradores o un reintento no hacen dos facturas.
// Con las notas de crédito por un monto el formulario manda además lo que anulaban las notas de esa factura cuando
// se dibujó, y se compara adentro de la transacción que arma la nota (`creditSale`): si cambió, no se emite nada.
//
// El orden importa por las fechas: ARCA no acepta un comprobante con fecha anterior a la del último de su tipo, y
// uno fuera de término sale con la de hoy. Por eso antes de emitir algo se reintentan los pendientes (los más
// viejos primero, como hace el aviso de pago) y un lote emite primero las ventas en término, de la más vieja a la
// más nueva, y al final las demás. "Emitir factura C" de una fila emite solo esa venta: si hay ventas en término
// más viejas sin factura, no emite nada (ni reintenta) y dice cuáles van antes; las emite Tallami, de a una o con
// "Emitir todas".
//
// Lo que se devuelve es un `PanelOutcome`: el aviso que muestra la pantalla (`ok`, `warn` si quedó pendiente en
// ARCA o `error` si no se hizo) y, en la nota de crédito, el error del campo del monto. Ningún motivo lleva el CUIT.

import { and, eq } from "drizzle-orm";
import { INCOME_STATUSES } from "@/admin/catalog";
import { formatDay, todayInArgentina } from "@/admin/dates";
import type { Db } from "@/db/client";
import { customers, electronicVouchers, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import type { InvoicingConfig } from "@/invoicing/config";
import { cleanErrorText, cuitForms } from "@/invoicing/errors";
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
import {
  BINDING_ENVIRONMENTS,
  ELECTRONIC_INVOICE_MESSAGES,
  listIssuableSaleIds,
  listOlderInTermSales,
} from "./invoicing";
import { isLocalCustomer } from "./local-customer";
import {
  VOUCHER_KIND_LABELS,
  electronicInvoiceState,
  formatVoucherNumber,
  listCreditsDue,
  listPendingVouchers,
  listSaleVouchers,
  saleCreditState,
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

const NOT_FOUND = "No encontramos esa venta. Recargá la página y volvé a intentar.";
const STALE_FORM =
  "Ya hay otra nota de crédito para esta venta (o cambió desde que abriste la página): recargá la página para ver lo que quedó y volvé a intentar.";

const ok = (message: string): PanelOutcome => ({ tone: "ok", message });
const warn = (message: string): PanelOutcome => ({ tone: "warn", message });
const refused = (message: string, fieldErrors?: Record<string, string>): PanelOutcome =>
  fieldErrors ? { tone: "error", message, fieldErrors } : { tone: "error", message };

/** El aviso de la facturación apagada: los nombres (nunca los valores) de lo que falta. */
export function invoicingOffMessage(setup: { missing: readonly string[] }): string {
  const missing = setup.missing.length > 0 ? `: faltan ${setup.missing.join(", ")}` : "";
  return `La facturación automática está apagada${missing}.`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function numberOf(row: VoucherRow): string {
  return formatVoucherNumber(row.pointOfSale, row.number ?? 0);
}

/** Un motivo de ARCA sin el CUIT del emisor (con o sin guiones): ese dato va solo en el PDF. */
export function maskedReason(reason: string, config: Pick<InvoicingConfig, "cuit">): string {
  return cleanErrorText(reason, cuitForms(config.cuit));
}

/** Por qué un comprobante quedó pendiente, para el aviso: sin punto final, porque el aviso sigue con el suyo. */
function reasonOf(row: VoucherRow, config: InvoicingConfig): string {
  const reason = row.lastError ? maskedReason(row.lastError, config).replace(/[.\s]+$/, "") : "";
  return reason === "" ? "está esperando su turno de emisión" : reason;
}

/** Cómo quedó un comprobante recién pedido, como aviso. */
function describeVoucher(row: VoucherRow | null, failure: string, config: InvoicingConfig): PanelOutcome {
  if (row === null) return refused(failure);
  if (row.status === "authorized") return ok(`${VOUCHER_KIND_LABELS[row.kind]} ${numberOf(row)} emitida en ARCA.`);
  return warn(
    `${VOUCHER_KIND_LABELS[row.kind]} pendiente en ARCA (${reasonOf(row, config)}). Queda en «Para revisar» para reintentarla.`,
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
  if (!isLocalCustomer(sale.country)) {
    return "Es una venta de un alumno del exterior. Factura E: hacela en ARCA y anotala en la lista de «Por facturar».";
  }
  return null;
}

/** Los ambientes cuyo comprobante de factura impide emitir otro: el de ahora (por el índice único) y los de verdad. */
function invoiceEnvironments(config: InvoicingConfig) {
  return [...new Set([config.environment, ...BINDING_ENVIRONMENTS])];
}

/**
 * Emite la Factura C de una venta cobrada, sin factura, de un alumno de Argentina o sin país. Con un comprobante
 * ya anotado (autorizado o pendiente) no emite otro: lo dice. Si hay ventas en término cobradas antes que ella y
 * sin factura, no emite nada y las nombra: emitida primero, esta dejaría a las más viejas con una fecha posterior
 * (y fuera de término); el botón de una venta no emite otras por su cuenta. Si no hay, antes de emitirla reintenta
 * los pendientes, para que ninguna factura más vieja salga con una fecha posterior por haberla emitido después.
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
  const state = await electronicInvoiceState(db, id, invoiceEnvironments(emitter.config));
  if (state !== null) return refused(ELECTRONIC_INVOICE_MESSAGES[state]);
  const problem = manualInvoiceProblem(sale, todayInArgentina(now));
  if (problem !== null) return refused(problem);
  // `manualInvoiceProblem` ya rechazó una venta sin fecha de cobro.
  const older = sale.paidOn === null ? [] : await listOlderInTermSales(db, now, emitter.config.environment, sale.paidOn);
  if (older.length > 0) return refused(olderFirstMessage(older));
  await retryPendingVouchers(db, emitter.issuer, emitter.config, now);
  const row = await invoiceSale(db, emitter.issuer, emitter.config, id, now);
  return describeVoucher(row, "No pudimos emitir la factura. Probá de nuevo en unos minutos.", emitter.config);
}

/** Cuántas ventas más viejas nombra el rechazo de "Emitir factura C"; las demás solo se cuentan. */
const MAX_NAMED_OLDER = 5;

/** "2026-11-10" → "10/11": el día y el mes, para nombrar una venta en un aviso corto. */
function dayAndMonth(isoDay: string): string {
  const [, month, day] = isoDay.split("-");
  return `${day}/${month}`;
}

/** "a", "a y b", "a, b y c". */
function listInSpanish(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} y ${items.at(-1)}`;
}

/** Qué dice el rechazo de "Emitir factura C" con ventas en término más viejas sin factura, de la más vieja a la más nueva. */
function olderFirstMessage(older: ReadonlyArray<{ student: string; paidOn: string }>): string {
  const named = older.slice(0, MAX_NAMED_OLDER).map((sale) => `${sale.student} (${dayAndMonth(sale.paidOn)})`);
  const rest = older.length - named.length;
  const list = rest > 0 ? `${named.join(", ")} y ${rest} más` : listInSpanish(named);
  return `Primero emití ${older.length === 1 ? "la" : "las"} de ${list}, o usá «Emitir todas».`;
}

/** El nombre del alumno de una venta, para decir de cuál se trata. */
async function studentOf(db: Db, saleId: string): Promise<string> {
  const [row] = await db
    .select({ name: customers.name })
    .from(sales)
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(eq(sales.id, saleId));
  return row?.name ?? "una venta";
}

/**
 * Emite la Factura C de las ventas que se pueden (las de la lista de «Por facturar» de alumnos de Argentina o sin
 * país), de a una y hasta `limit` por clic, primero las que están en término de la más vieja a la más nueva y al
 * final las demás (así ninguna sale con fecha de hoy por una más vieja emitida antes). Antes reintenta los
 * pendientes. Frena en la primera que no queda autorizada (no tiene sentido golpearle la puerta a ARCA con cada
 * venta) y dice cuál fue y por qué. Dice cuántas quedan para el próximo clic.
 */
export async function issueAllManualInvoices(
  db: Db,
  emitter: Emitter,
  now: Date = new Date(),
  limit: number = MANUAL_ISSUE_BATCH,
): Promise<PanelOutcome> {
  const { ids, total } = await listIssuableSaleIds(db, now, emitter.config.environment, limit);
  if (total === 0) return ok("No hay ventas para facturar con Factura C.");
  await retryPendingVouchers(db, emitter.issuer, emitter.config, now);
  let issued = 0;
  let stopped: string | null = null;
  let pending = 0;
  for (const id of ids) {
    const row = await invoiceSale(db, emitter.issuer, emitter.config, id, now);
    if (row?.status === "authorized") {
      issued += 1;
      continue;
    }
    const student = await studentOf(db, id);
    if (row === null) {
      stopped = `No pudimos emitir la factura de ${student}.`;
    } else {
      pending = 1;
      stopped = `La factura de ${student} quedó pendiente: ${reasonOf(row, emitter.config)}. Está en «Para revisar» para reintentarla.`;
    }
    break;
  }
  const remaining = total - issued - pending;
  const parts = [`Se emitieron ${plural(issued, "factura C", "facturas C")}.`];
  if (stopped !== null) parts.push(`${stopped} Se frenó acá.`);
  if (remaining > 0) parts.push(`Quedan ${remaining} por emitir: tocá de nuevo para seguir.`);
  return { tone: stopped !== null ? "warn" : "ok", message: parts.join(" ") };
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
  if (notes.length > 0) return STALE_FORM;
  return "Esta venta no tiene un reembolso parcial ni un contracargo para anular con una nota de crédito (o ya dijiste que no hace falta). Un reembolso total sale solo.";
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
 * `expectedCredited` es lo que anulaban las notas de esa factura cuando el formulario se dibujó: sin él, o si ya no
 * es lo que anulan (otra pestaña, otro administrador, un clic repetido), no se emite nada.
 */
export async function issueCreditNote(
  db: Db,
  emitter: Emitter,
  saleId: string,
  amountText: string,
  expectedCredited: number | undefined,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if (!isUuid(saleId)) return refused(NOT_FOUND);
  if (!isCreditedTotal(expectedCredited)) return refused(STALE_FORM);
  const id = saleId.toLowerCase();
  const [due] = await listCreditsDue(db, emitter.config, id);
  if (!due) return refused(await whyNoCreditDue(db, emitter.config, id));
  if (due.creditedArsMinor !== expectedCredited) return refused(STALE_FORM);
  const amount = creditAmount(amountText, due);
  if ("error" in amount) return refused("Revisá el monto.", { amount: amount.error });
  const row = await creditSale(
    db,
    emitter.issuer,
    emitter.config,
    id,
    { amountArsMinor: amount.amountArsMinor, expectedCreditedArsMinor: expectedCredited },
    now,
  );
  return creditNoteOutcome(row, emitter.config);
}

/** ¿Es lo anulado que manda un formulario (centavos, entero, no negativo)? Sin eso no se emite nada. */
function isCreditedTotal(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** Cómo quedó una nota de crédito pedida desde el panel; `null` es que el pedido ya no valía (otra nota mientras tanto). */
function creditNoteOutcome(row: VoucherRow | null, config: InvoicingConfig): PanelOutcome {
  if (row === null) return refused(STALE_FORM);
  if (row.status === "authorized") {
    return ok(`Nota de crédito C ${numberOf(row)} emitida por ${formatMoney(row.amountArsMinor, "ARS")}.`);
  }
  return describeVoucher(row, "No pudimos emitir la nota de crédito.", config);
}

/** Por qué la ficha de una venta no deja emitir una nota de crédito de su factura. */
const SALE_CREDIT_REFUSALS = {
  no_invoice: "Esta venta no tiene una factura electrónica autorizada en el ambiente de ahora: no hay nada para anular.",
  pending_note: "Ya hay una nota de crédito pendiente para esta venta: reintentala desde «Para revisar».",
  credited: "La factura ya está anulada por completo.",
} as const;

/**
 * "Emitir nota de crédito" de la ficha de una venta: una Nota de Crédito C de su factura autorizada en el ambiente de
 * ahora, por el monto escrito (en pesos, obligatorio), hasta lo que queda por anular. Sirve para lo que «Notas de
 * crédito por emitir» ya no muestra, como un segundo reembolso parcial del mismo pago. `expectedCredited` es lo que
 * anulaban las notas de esa factura cuando se dibujó el formulario, y `expectedInvoiceId` la factura que mostraba: sin
 * alguno de los dos, o si ya no son los de ahora, no se emite nada; y se vuelven a comparar adentro de la transacción
 * que arma la nota (`creditSale`), con la factura bloqueada.
 */
export async function issueSaleCreditNote(
  db: Db,
  emitter: Emitter,
  saleId: string,
  amountText: string,
  expectedCredited: number | undefined,
  expectedInvoiceId: string | undefined,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if (!isUuid(saleId)) return refused(NOT_FOUND);
  if (!isCreditedTotal(expectedCredited)) return refused(STALE_FORM);
  if (expectedInvoiceId === undefined || !isUuid(expectedInvoiceId)) return refused(STALE_FORM);
  const id = saleId.toLowerCase();
  const credit = saleCreditState(await listSaleVouchers(db, id), emitter.config.environment);
  if (credit.state !== "open") return refused(SALE_CREDIT_REFUSALS[credit.state]);
  if (credit.creditedArsMinor !== expectedCredited || credit.invoiceId !== expectedInvoiceId.toLowerCase()) {
    return refused(STALE_FORM);
  }
  const amount = creditAmount(amountText, { cause: "partial", remainingArsMinor: credit.remainingArsMinor });
  if ("error" in amount) return refused("Revisá el monto.", { amount: amount.error });
  const row = await creditSale(
    db,
    emitter.issuer,
    emitter.config,
    id,
    {
      amountArsMinor: amount.amountArsMinor,
      expectedCreditedArsMinor: expectedCredited,
      expectedInvoiceId: credit.invoiceId,
    },
    now,
  );
  return creditNoteOutcome(row, emitter.config);
}

/**
 * Dice que una venta con un reembolso parcial o un contracargo no necesita nota de crédito (por ejemplo, ganó la
 * disputa): sale de «Notas de crédito por emitir» y no vuelve a aparecer para esa venta (la marca es una por venta).
 */
export async function dismissCreditNote(
  db: Db,
  emitter: Pick<Emitter, "config">,
  saleId: string,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if (!isUuid(saleId)) return refused(NOT_FOUND);
  const id = saleId.toLowerCase();
  const [due] = await listCreditsDue(db, emitter.config, id);
  if (!due) return refused("Esta venta no tiene una nota de crédito por emitir: recargá la página.");
  await db.update(sales).set({ creditNoteDismissedAt: now }).where(eq(sales.id, id));
  return ok(`Listo: ${due.studentName} sale de «Notas de crédito por emitir» y no vuelve a aparecer para esta venta.`);
}

/** El comprobante `voucherId`, si existe. */
async function storedVoucher(db: Db, voucherId: string) {
  if (!isUuid(voucherId)) return undefined;
  const [row] = await db.select().from(electronicVouchers).where(eq(electronicVouchers.id, voucherId.toLowerCase()));
  return row;
}

/** Vuelve a intentar un comprobante pendiente (después de los más viejos, que salen primero). */
export async function retryOneVoucher(
  db: Db,
  emitter: Emitter,
  voucherId: string,
  now: Date = new Date(),
): Promise<PanelOutcome> {
  if ((await storedVoucher(db, voucherId))?.status !== "pending") {
    return refused("Ese comprobante ya no está pendiente. Recargá la página.");
  }
  await retryPendingVouchers(db, emitter.issuer, emitter.config, now);
  const row = await retryVoucher(db, emitter.issuer, emitter.config, voucherId, now);
  if (row !== null) return describeVoucher(row, "No pudimos reintentar el comprobante.", emitter.config);
  // Salió con el reintento de los más viejos, o ya no existe.
  const stored = await storedVoucher(db, voucherId);
  if (stored?.status === "authorized") {
    return ok(`${VOUCHER_KIND_LABELS[stored.kind]} ${formatVoucherNumber(stored.pointOfSale, stored.number ?? 0)} emitida en ARCA.`);
  }
  return refused("No pudimos reintentar el comprobante. Probá de nuevo en unos minutos.");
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
