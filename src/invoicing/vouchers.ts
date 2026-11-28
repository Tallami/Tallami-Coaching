// Los comprobantes electrónicos de las ventas: la Factura C de cada venta cobrada y las Notas de Crédito C
// que la anulan, pedidas a ARCA por un emisor (`issuer.ts`).
//
// Una venta, una factura. La base no deja dos facturas para una venta ni dos comprobantes autorizados con
// el mismo número. Las emisiones van de a una con un turno en la base (`invoicing_turn`, que vence a los 2
// minutos) y no con una transacción larga: pedirle un comprobante a ARCA es un pedido lento por la red.
// Antes de pedirlo se anotan el número esperado y la hora del intento; si el proceso se corta después de
// que ARCA autorizó, el próximo intento busca ese número en ARCA y, si coincide (importe y fecha), lo
// adopta en vez de pedir otro. Si no coincide, queda pendiente con el aviso y no se pide otro.
//
// Una falla nunca sale de acá: el comprobante queda `pending` con el motivo (`lastError`, sin secretos ni
// datos del alumno) y lo vuelve a intentar `retryPendingVouchers`. Si el turno está tomado, el comprobante
// queda pendiente sin error y lo emite el próximo reintento.
//
// Fechas: días de Argentina. La factura lleva la fecha del cobro (y del servicio y del vencimiento del pago);
// si ya pasaron más de 10 días, ARCA no la acepta con esa fecha y va la de hoy, "fuera de término" (`late`),
// con el servicio en el día del cobro. La nota de crédito va con la fecha de hoy y el período de su factura.
// Importes: el total cobrado en pesos, bruto (`sales.amountArsMinor`), nunca dólares ni el neto de comisiones.

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { InvoiceType } from "@/admin/catalog";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { electronicVouchers, invoicingTurn, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import type { ArcaEnvironment, InvoicingConfig } from "./config";
import {
  IssuerRejectedError,
  IssuerUnavailableError,
  cleanErrorText,
  type AuthorizedVoucher,
  type FoundVoucher,
  type VoucherIssuer,
  type VoucherKind,
  type VoucherRequest,
} from "./issuer";
import { ISSUANCE_TURN_MS, SERVICE_DATE_MARGIN_DAYS, VOUCHER_TYPE_CODES } from "./policy";

export type VoucherRow = {
  id: string;
  saleId: string;
  kind: VoucherKind;
  number: number | null;
  issuedOn: string;
  amountArsMinor: number;
  status: "pending" | "authorized";
  late: boolean;
  cae: string | null;
  caeDueOn: string | null;
  lastError: string | null;
  sharedAt: string | null;
  associatedVoucherId: string | null;
  environment: ArcaEnvironment;
  pointOfSale: number;
};

type Voucher = typeof electronicVouchers.$inferSelect;
type Sale = typeof sales.$inferSelect;

/** El id de la única fila del turno de emisión. */
const TURN_ID = "emision";
/** Cuántos pendientes intenta `retryPendingVouchers` por vez: una corrida tiene que terminar. */
const RETRY_BATCH = 50;
/** Las ventas que cobraron plata: una reembolsada también lleva su factura (y su nota de crédito). */
const INVOICEABLE_STATUSES: readonly string[] = ["paid", "delivered", "refunded"];
/** Lo que queda anotado en la venta: Factura C. */
const SALE_INVOICE_TYPE: InvoiceType = "C";

/**
 * Cómo terminó un intento: autorizado, pendiente por algo de este comprobante (un rechazo, un número que
 * no coincide), con el turno tomado por otro, o con ARCA sin responder. Con los dos últimos no tiene
 * sentido seguir con otros pendientes.
 */
type Outcome = "authorized" | "pending" | "busy" | "unavailable";

interface Attempt {
  row: Voucher;
  outcome: Outcome;
}

/** Las fechas y el importe de un pedido a ARCA, o por qué no se puede pedir. */
type Plan =
  | {
      issuedOn: string;
      late: boolean;
      serviceFrom: string;
      serviceTo: string;
      paymentDue: string;
      amountArsMinor: number;
      associated?: VoucherRequest["associated"];
    }
  | { problem: string };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function toVoucherRow(row: Voucher): VoucherRow {
  return {
    id: row.id,
    saleId: row.saleId,
    kind: row.kind,
    number: row.number,
    issuedOn: row.issuedOn,
    amountArsMinor: row.amountArsMinor,
    status: row.status,
    late: row.late,
    cae: row.cae,
    caeDueOn: row.caeDueOn,
    lastError: row.lastError,
    sharedAt: row.sharedAt?.toISOString() ?? null,
    associatedVoucherId: row.associatedVoucherId,
    environment: row.environment,
    pointOfSale: row.pointOfSale,
  };
}

/** "00005-00000046": el punto de venta y el número con ceros, como figuran en ARCA. */
function formattedNumber(pointOfSale: number, number: number): string {
  return `${String(pointOfSale).padStart(5, "0")}-${String(number).padStart(8, "0")}`;
}

/** ¿Cobró la venta (hasta hoy) y le falta la factura? */
function isInvoiceable(sale: Sale, today: string): sale is Sale & { paidOn: string } {
  return (
    INVOICEABLE_STATUSES.includes(sale.status) &&
    sale.paidOn !== null &&
    sale.paidOn <= today &&
    sale.invoiceStatus === "pending"
  );
}

/** Las fechas de la factura de un cobro del día `paidOn`, emitida `today`. */
function invoiceDates(paidOn: string, today: string) {
  const late = addDays(paidOn, SERVICE_DATE_MARGIN_DAYS) < today;
  const issuedOn = late ? today : paidOn;
  return { issuedOn, late, serviceFrom: paidOn, serviceTo: paidOn, paymentDue: issuedOn };
}

/** Las fechas de una nota de crédito emitida `today`: el período es el de su factura. */
function creditNoteDates(invoice: Voucher, today: string) {
  const { serviceFrom, serviceTo } = invoice;
  return { issuedOn: today, late: false, serviceFrom, serviceTo, paymentDue: today };
}

async function voucherById(db: Db, id: string): Promise<Voucher | undefined> {
  const [row] = await db.select().from(electronicVouchers).where(eq(electronicVouchers.id, id));
  return row;
}

async function invoiceOfSale(db: Db, saleId: string): Promise<Voucher | undefined> {
  const [row] = await db
    .select()
    .from(electronicVouchers)
    .where(and(eq(electronicVouchers.saleId, saleId), eq(electronicVouchers.kind, "invoice")));
  return row;
}

// --- El turno ---------------------------------------------------------------------------------------------

/** Toma el turno si está libre o vencido. De dos pedidos a la vez, uno solo lo toma (como `claimAlertSlot`). */
async function takeTurn(db: Db, holder: string, now: Date): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + ISSUANCE_TURN_MS);
  const taken = await db
    .insert(invoicingTurn)
    .values({ id: TURN_ID, holder, expiresAt })
    .onConflictDoUpdate({
      target: invoicingTurn.id,
      set: { holder, expiresAt },
      setWhere: or(isNull(invoicingTurn.holder), isNull(invoicingTurn.expiresAt), lte(invoicingTurn.expiresAt, now)),
    })
    .returning({ id: invoicingTurn.id });
  return taken.length > 0;
}

/** Suelta el turno, solo si sigue siendo de `holder` (si venció y lo tomó otro, es del otro). */
async function releaseTurn(db: Db, holder: string): Promise<void> {
  try {
    await db
      .update(invoicingTurn)
      .set({ holder: null, expiresAt: null })
      .where(and(eq(invoicingTurn.id, TURN_ID), eq(invoicingTurn.holder, holder)));
  } catch (error) {
    console.error(`[facturación] no se pudo soltar el turno de emisión (${errorName(error)}): vence solo.`);
  }
}

// --- Lo que queda anotado ---------------------------------------------------------------------------------

/** El motivo para `lastError`: el de ARCA o el tipo de falla, sin secretos. */
function failureText(error: unknown, config: InvoicingConfig): string {
  const secrets = [config.certPem, config.keyPem];
  if (error instanceof IssuerRejectedError) {
    const codes = error.codes.length > 0 ? ` (${error.codes.join(", ")})` : "";
    return cleanErrorText(`ARCA lo rechazó${codes}: ${error.message}`, secrets);
  }
  if (error instanceof IssuerUnavailableError) return cleanErrorText(error.message, secrets);
  return `Falla inesperada al pedirlo a ARCA (${errorName(error)}).`;
}

async function saveProblem(db: Db, row: Voucher, lastError: string, outcome: Outcome): Promise<Attempt> {
  const [saved] = await db
    .update(electronicVouchers)
    .set({ lastError })
    .where(eq(electronicVouchers.id, row.id))
    .returning();
  return { row: saved, outcome };
}

/**
 * Anota una falla del emisor. Un rechazo de la autorización (`clearsAttempt`) deja el comprobante sin
 * intento: ARCA dijo que no y no hay nada que adoptar. Cualquier otra falla deja el intento anotado: el
 * próximo busca ese número antes de pedir otro.
 */
async function saveFailure(
  db: Db,
  config: InvoicingConfig,
  row: Voucher,
  error: unknown,
  clearsAttempt: boolean,
): Promise<Attempt> {
  const cleared = error instanceof IssuerRejectedError && clearsAttempt;
  const [saved] = await db
    .update(electronicVouchers)
    .set({ lastError: failureText(error, config), ...(cleared ? { number: null, attemptStartedAt: null } : {}) })
    .where(eq(electronicVouchers.id, row.id))
    .returning();
  const codes = error instanceof IssuerRejectedError && error.codes.length > 0 ? `: ${error.codes.join(", ")}` : "";
  const reason = `${errorName(error)}${cleanErrorText(codes)}`;
  console.error(`[facturación] el comprobante ${row.id} quedó pendiente (${reason}).`);
  return { row: saved, outcome: cleared ? "pending" : "unavailable" };
}

/** Anota el número esperado y la hora antes de pedirlo, con las fechas y el importe que van a ARCA. */
async function saveAttempt(db: Db, row: Voucher, request: VoucherRequest, late: boolean, now: Date): Promise<Voucher> {
  const { number, date, serviceFrom, serviceTo, paymentDue, amountArsMinor } = request;
  const [saved] = await db
    .update(electronicVouchers)
    .set({
      number,
      attemptStartedAt: now,
      issuedOn: date,
      late,
      serviceFrom,
      serviceTo,
      paymentDue,
      amountArsMinor,
      // El intento empieza sin el error del anterior: si este se corta, no queda un motivo viejo.
      lastError: null,
    })
    .where(eq(electronicVouchers.id, row.id))
    .returning();
  return saved;
}

/** Deja el comprobante autorizado y, si es una factura, la venta facturada: las dos cosas o ninguna. */
async function saveAuthorized(db: Db, row: Voucher, authorized: AuthorizedVoucher): Promise<Attempt> {
  const { number, cae, caeDueOn } = authorized;
  if (number !== row.number) {
    console.warn(`[facturación] ARCA autorizó el comprobante ${row.id} con el ${number}, no el ${row.number}.`);
  }
  const saved = await db.transaction(async (tx) => {
    const [voucher] = await tx
      .update(electronicVouchers)
      .set({ status: "authorized", number, cae, caeDueOn, lastError: null })
      .where(eq(electronicVouchers.id, row.id))
      .returning();
    if (voucher.kind !== "invoice") return voucher;
    const marked = await tx
      .update(sales)
      .set({
        invoiceStatus: "issued",
        invoiceType: SALE_INVOICE_TYPE,
        invoiceNumber: formattedNumber(voucher.pointOfSale, number),
        invoicedOn: voucher.issuedOn,
      })
      .where(and(eq(sales.id, voucher.saleId), eq(sales.invoiceStatus, "pending")))
      .returning({ id: sales.id });
    if (marked.length === 0) {
      console.warn(`[facturación] la venta ${voucher.saleId} ya tenía la factura anotada: quedó igual.`);
    }
    return voucher;
  });
  return { row: saved, outcome: "authorized" };
}

// --- La emisión -------------------------------------------------------------------------------------------

/** Qué se le pide a ARCA por este comprobante hoy. */
async function planFor(db: Db, row: Voucher, today: string): Promise<Plan> {
  if (row.kind === "invoice") {
    const [sale] = await db.select().from(sales).where(eq(sales.id, row.saleId));
    if (!sale || !isInvoiceable(sale, today)) {
      return { problem: "La venta ya no se factura: no está cobrada o ya tiene la factura anotada." };
    }
    return { amountArsMinor: sale.amountArsMinor, ...invoiceDates(sale.paidOn, today) };
  }
  const invoice = row.associatedVoucherId === null ? undefined : await voucherById(db, row.associatedVoucherId);
  if (!invoice || invoice.status !== "authorized" || invoice.number === null) {
    return { problem: "La factura de esta nota de crédito no está autorizada." };
  }
  return {
    amountArsMinor: row.amountArsMinor,
    ...creditNoteDates(invoice, today),
    associated: { kind: "invoice", number: invoice.number, date: invoice.issuedOn },
  };
}

/** Un comprobante con un intento sin respuesta: el número anotado y la hora del pedido. */
type Unanswered = Voucher & { number: number };

/**
 * Resuelve un intento sin respuesta buscándolo en ARCA. Si ARCA lo tiene y coincide, se adopta; si lo tiene
 * con otro importe o fecha, queda pendiente con el aviso y el intento anotado, así nadie lo vuelve a pedir.
 * Si ARCA no lo tiene, el intento se libera y devuelve `null`: se pide de nuevo con el número que toque.
 */
async function settleAttempt(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  row: Unanswered,
): Promise<Attempt | null> {
  let found: FoundVoucher | null;
  try {
    found = await issuer.find(row.kind, row.number);
  } catch (error) {
    return saveFailure(db, config, row, error, false);
  }
  if (found === null) {
    await db
      .update(electronicVouchers)
      .set({ number: null, attemptStartedAt: null })
      .where(eq(electronicVouchers.id, row.id));
    return null;
  }
  if (found.number !== row.number || found.amountArsMinor !== row.amountArsMinor || found.date !== row.issuedOn) {
    const problem = `ARCA ya tiene el ${row.number} con otro importe o fecha: revisalo allá. No se pidió otro.`;
    if (row.lastError === problem) return { row, outcome: "pending" };
    console.error(`[facturación] el comprobante ${row.id} no coincide con el ${row.number} de ARCA: no se adopta.`);
    return saveProblem(db, row, problem, "pending");
  }
  return saveAuthorized(db, row, found);
}

/** Los otros comprobantes del mismo tipo y punto de venta con un intento sin respuesta. */
async function otherUnanswered(db: Db, row: Voucher): Promise<Unanswered[]> {
  const others = await db
    .select()
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.status, "pending"),
        eq(electronicVouchers.kind, row.kind),
        eq(electronicVouchers.environment, row.environment),
        eq(electronicVouchers.pointOfSale, row.pointOfSale),
        isNotNull(electronicVouchers.number),
        isNotNull(electronicVouchers.attemptStartedAt),
        ne(electronicVouchers.id, row.id),
      ),
    )
    .orderBy(asc(electronicVouchers.number));
  return others.flatMap((other) => (other.number === null ? [] : [{ ...other, number: other.number }]));
}

/** Pide el comprobante a ARCA: el último número + 1, anotado antes de pedirlo. */
async function requestAuthorization(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  row: Voucher,
  now: Date,
): Promise<Attempt> {
  const plan = await planFor(db, row, todayInArgentina(now));
  if ("problem" in plan) return saveProblem(db, row, plan.problem, "pending");
  // Antes de pedir un número se resuelven los otros intentos sin respuesta: si ARCA no autorizó alguno, su
  // número queda libre y este se lo lleva; si lo autorizó, se adopta y este va con el siguiente. Sin eso, el
  // intento viejo encontraría después en ARCA el comprobante de otra venta con su número.
  for (const other of await otherUnanswered(db, row)) {
    const settled = await settleAttempt(db, issuer, config, other);
    if (settled?.outcome === "unavailable") {
      const waiting = new IssuerUnavailableError("ARCA no pudo confirmar otro comprobante que quedó sin respuesta.");
      return saveFailure(db, config, row, waiting, false);
    }
  }
  let last: number;
  try {
    last = await issuer.lastNumber(row.kind);
    if (!Number.isSafeInteger(last) || last < 0) {
      throw new IssuerUnavailableError("ARCA devolvió un último número que no se pudo leer.");
    }
  } catch (error) {
    return saveFailure(db, config, row, error, false);
  }
  const { late, issuedOn, associated, ...period } = plan;
  const request: VoucherRequest = {
    kind: row.kind,
    number: last + 1,
    date: issuedOn,
    ...period,
    ...(associated ? { associated } : {}),
  };
  const attempted = await saveAttempt(db, row, request, late, now);
  let authorized: AuthorizedVoucher;
  try {
    authorized = await issuer.authorize(request);
  } catch (error) {
    return saveFailure(db, config, attempted, error, true);
  }
  // Si guardar falla acá, el intento ya quedó anotado: el próximo lo encuentra en ARCA y lo adopta.
  return saveAuthorized(db, attempted, authorized);
}

/** Un intento con el turno tomado. Lo cuenta y relee el comprobante: otro pudo haberlo terminado. */
async function issueUnderTurn(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  id: string,
  now: Date,
): Promise<Attempt> {
  const [row] = await db
    .update(electronicVouchers)
    .set({ attempts: sql`${electronicVouchers.attempts} + 1` })
    .where(and(eq(electronicVouchers.id, id), eq(electronicVouchers.status, "pending")))
    .returning();
  if (!row) {
    const current = await voucherById(db, id);
    if (!current) throw new Error(`El comprobante ${id} no existe.`);
    return { row: current, outcome: "authorized" };
  }
  if (row.number !== null && row.attemptStartedAt !== null) {
    const settled = await settleAttempt(db, issuer, config, { ...row, number: row.number });
    if (settled) return settled;
  }
  return requestAuthorization(db, issuer, config, row, now);
}

/** Emite el comprobante `id` si está pendiente, es de esta configuración y el turno está libre. */
async function issueWithTurn(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  id: string,
  now: Date,
): Promise<Attempt> {
  const row = await voucherById(db, id);
  if (!row) throw new Error(`El comprobante ${id} no existe.`);
  if (row.status === "authorized") return { row, outcome: "authorized" };
  // Un comprobante de otro ambiente o punto de venta no se pide con esta configuración.
  const isOurs = row.environment === config.environment && row.pointOfSale === config.pointOfSale;
  if (!isOurs) return { row, outcome: "pending" };
  const holder = randomUUID();
  if (!(await takeTurn(db, holder, now))) return { row, outcome: "busy" };
  try {
    return await issueUnderTurn(db, issuer, config, id, now);
  } finally {
    await releaseTurn(db, holder);
  }
}

/** La factura de la venta, la que ya tiene o una nueva pendiente; `null` si la venta no se factura. */
async function invoiceVoucherFor(db: Db, config: InvoicingConfig, saleId: string, now: Date): Promise<Voucher | null> {
  const existing = await invoiceOfSale(db, saleId);
  if (existing) return existing;
  const today = todayInArgentina(now);
  const [sale] = await db.select().from(sales).where(eq(sales.id, saleId));
  if (!sale || !isInvoiceable(sale, today)) return null;
  await db
    .insert(electronicVouchers)
    .values({
      saleId,
      kind: "invoice",
      voucherType: VOUCHER_TYPE_CODES.invoice,
      environment: config.environment,
      pointOfSale: config.pointOfSale,
      amountArsMinor: sale.amountArsMinor,
      ...invoiceDates(sale.paidOn, today),
    })
    // Dos avisos a la vez: el índice único de la factura deja una sola.
    .onConflictDoNothing({ target: electronicVouchers.saleId, where: sql`kind = 'invoice'` });
  return (await invoiceOfSale(db, saleId)) ?? null;
}

/**
 * La nota de crédito a emitir, en una transacción que bloquea la factura (dos pedidos a la vez se turnan).
 * Sin `requested` es por lo que falta anular; si ya no falta nada, la última nota. `null` si la venta no
 * tiene factura autorizada o si `requested` se pasa de lo que falta.
 */
async function creditNoteFor(
  db: Db,
  saleId: string,
  requested: number | undefined,
  now: Date,
): Promise<Voucher | null> {
  return db.transaction(async (tx) => {
    const ofSale = (kind: VoucherKind) => and(eq(electronicVouchers.saleId, saleId), eq(electronicVouchers.kind, kind));
    const [invoice] = await tx
      .select()
      .from(electronicVouchers)
      .where(and(ofSale("invoice"), eq(electronicVouchers.status, "authorized")))
      .for("no key update");
    if (!invoice) return null;
    const notes = await tx
      .select()
      .from(electronicVouchers)
      .where(ofSale("credit_note"))
      .orderBy(desc(electronicVouchers.createdAt), desc(electronicVouchers.id));
    const remaining = invoice.amountArsMinor - notes.reduce((sum, note) => sum + note.amountArsMinor, 0);
    if (requested === undefined && remaining <= 0) return notes[0] ?? null;
    const amountArsMinor = requested ?? remaining;
    if (amountArsMinor > remaining) return null;
    const [note] = await tx
      .insert(electronicVouchers)
      .values({
        saleId,
        kind: "credit_note",
        voucherType: VOUCHER_TYPE_CODES.credit_note,
        environment: invoice.environment,
        pointOfSale: invoice.pointOfSale,
        amountArsMinor,
        associatedVoucherId: invoice.id,
        ...creditNoteDates(invoice, todayInArgentina(now)),
      })
      .returning();
    return note;
  });
}

// --- Lo que usan los avisos de pago, la tarea diaria y el panel ---------------------------------------------

/**
 * Emite la Factura C de la venta cobrada `saleId`: la deja autorizada (y la venta marcada como facturada) o
 * pendiente con el motivo. Si ya la tiene, la devuelve sin pedir otra. `null` si la venta no se factura (no
 * existe, no cobró, cobra en el futuro o ya tiene la factura anotada a mano) o si la base falló. Nunca tira.
 */
export async function invoiceSale(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  saleId: string,
  now: Date = new Date(),
): Promise<VoucherRow | null> {
  if (!isUuid(saleId)) return null;
  try {
    const voucher = await invoiceVoucherFor(db, config, saleId.toLowerCase(), now);
    if (!voucher) return null;
    if (voucher.status === "authorized") return toVoucherRow(voucher);
    return toVoucherRow((await issueWithTurn(db, issuer, config, voucher.id, now)).row);
  } catch (error) {
    console.error(`[facturación] no se pudo facturar la venta ${saleId} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Emite una Nota de Crédito C de la venta, asociada a su factura autorizada: por el total (o por lo que falta
 * anular, si ya hubo notas parciales) o por `options.amountArsMinor`. Repetirla por el total no crea otra:
 * devuelve la que ya hay. `null` si la venta no tiene factura autorizada, si el monto no es válido o pasaría
 * el total de la factura, o si la base falló. Nunca tira.
 */
export async function creditSale(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  saleId: string,
  options: { amountArsMinor?: number } = {},
  now: Date = new Date(),
): Promise<VoucherRow | null> {
  const requested = options.amountArsMinor;
  const isValidAmount = requested === undefined || (Number.isSafeInteger(requested) && requested > 0);
  if (!isUuid(saleId) || !isValidAmount) return null;
  try {
    const note = await creditNoteFor(db, saleId.toLowerCase(), requested, now);
    if (!note) return null;
    if (note.status === "authorized") return toVoucherRow(note);
    return toVoucherRow((await issueWithTurn(db, issuer, config, note.id, now)).row);
  } catch (error) {
    console.error(`[facturación] no se pudo emitir la nota de crédito de la venta ${saleId} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Vuelve a intentar los comprobantes pendientes de esta configuración, los más viejos primero, y devuelve
 * cuántos quedaron autorizados. Para en cuanto ARCA no responde o el turno está tomado. Nunca tira.
 */
export async function retryPendingVouchers(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  now: Date = new Date(),
): Promise<number> {
  let authorized = 0;
  try {
    const pending = await db
      .select({ id: electronicVouchers.id })
      .from(electronicVouchers)
      .where(
        and(
          eq(electronicVouchers.status, "pending"),
          eq(electronicVouchers.environment, config.environment),
          eq(electronicVouchers.pointOfSale, config.pointOfSale),
        ),
      )
      .orderBy(asc(electronicVouchers.issuedOn), asc(electronicVouchers.createdAt), asc(electronicVouchers.id))
      .limit(RETRY_BATCH);
    for (const { id } of pending) {
      const { outcome } = await issueWithTurn(db, issuer, config, id, now);
      if (outcome === "authorized") authorized += 1;
      if (outcome === "busy" || outcome === "unavailable") break;
    }
  } catch (error) {
    console.error(`[facturación] no se pudieron reintentar los comprobantes pendientes (${errorName(error)}).`);
  }
  return authorized;
}

/**
 * Comparte el comprobante con el alumno en su portal (`shared`), o deja de compartirlo. Solo se comparte uno
 * autorizado, y compartirlo de nuevo conserva desde cuándo. `false` si no existe (o, al compartir, si todavía
 * no está autorizado).
 */
export async function setVoucherShared(
  db: Db,
  voucherId: string,
  shared: boolean,
  now: Date = new Date(),
): Promise<boolean> {
  if (!isUuid(voucherId)) return false;
  const id = eq(electronicVouchers.id, voucherId.toLowerCase());
  const sharedAt = shared ? sql`coalesce(${electronicVouchers.sharedAt}, ${now.toISOString()}::timestamptz)` : null;
  const updated = await db
    .update(electronicVouchers)
    .set({ sharedAt })
    .where(shared ? and(id, eq(electronicVouchers.status, "authorized")) : id)
    .returning({ id: electronicVouchers.id });
  return updated.length > 0;
}
