// La emisión: cómo se le pide a ARCA un comprobante que ya está anotado como pendiente. Lo usan las funciones
// públicas de `vouchers.ts`, que son las que crean las filas.
//
// Las emisiones van de a una con un turno en la base (`invoicing_turn`), no con una transacción larga:
// pedirle algo a ARCA es lento. El turno corre con el reloj de verdad (nunca con el "ahora" del negocio que
// llega como `now`, que es solo para las fechas), vence a los 2 minutos y se confirma y se estira justo
// antes de pedir una autorización: si ya no es de quien emite (venció y lo tomó otro), no se pide nada.
//
// Antes de pedir se anotan el número esperado y la hora del intento. Un intento sin respuesta se resuelve
// buscándolo en ARCA: si lo tiene y coincide (número, importe y fecha) se adopta; si lo tiene con otros datos
// queda el aviso y no se pide otro; si no lo tiene, recién después de 10 minutos se cree (ARCA puede procesar
// un pedido cuando quien lo hizo ya dejó de esperar) y el intento se libera. Mientras tanto ese tipo de
// comprobante espera. Los demás intentos sin respuesta del mismo tipo se resuelven antes de pedir un número
// nuevo, y el número que ARCA autoriza para uno libera a cualquier otro intento que lo tuviera anotado.
//
// Cada escritura sobre un comprobante exige que siga pendiente: lo que llega tarde no pisa lo autorizado. Una
// autorización que llega para uno que ya no estaba pendiente queda en el log como comprobante huérfano.
//
// Fechas: días de Argentina. La factura va con la fecha del cobro, o la del último comprobante autorizado de
// ese tipo si es posterior (ARCA no acepta fechas para atrás), mientras siga dentro de los 10 días; después,
// la de hoy. Si la fecha queda después del cobro, es "fuera de término". El servicio es el día del cobro y el
// vencimiento del pago, la fecha del comprobante. La nota de crédito va con la de hoy y el período de su
// factura. Los comprobantes de homologación nunca tocan la factura anotada en la venta: son de prueba.

import { randomUUID } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lte, max, ne, or, sql } from "drizzle-orm";
import type { InvoiceType } from "@/admin/catalog";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { electronicVouchers, invoicingTurn, sales } from "@/db/schema";
import { errorName } from "@/lib/error-name";
import type { InvoicingConfig } from "./config";
import { IssuerRejectedError, IssuerUnavailableError, cleanErrorText, cuitForms } from "./errors";
import type { AuthorizedVoucher, FoundVoucher, VoucherIssuer, VoucherRequest } from "./issuer";
import { ATTEMPT_GRACE_MS, ISSUANCE_TURN_MS, SERVICE_DATE_MARGIN_DAYS, VOUCHER_TYPE_CODES } from "./policy";

export type Voucher = typeof electronicVouchers.$inferSelect;
type Sale = typeof sales.$inferSelect;

/**
 * Cómo terminó un intento: autorizado, pendiente por algo de este comprobante (un rechazo, un número que
 * no coincide), con el turno tomado por otro, o con ARCA sin responder (o con un intento que espera). Con
 * los dos últimos no tiene sentido seguir con otros pendientes.
 */
export type Outcome = "authorized" | "pending" | "busy" | "unavailable";

export interface Attempt {
  row: Voucher;
  outcome: Outcome;
}

/** Un comprobante con un intento sin respuesta: el número anotado y la hora del pedido. */
type Unanswered = Voucher & { number: number; attemptStartedAt: Date };

/**
 * Cómo quedó un intento sin respuesta después de buscarlo en ARCA: ARCA lo mostró (`settled`: adoptado o con el
 * aviso de que no coincide; `unsaved`: lo mostró pero no se pudo anotar), no pudo buscarlo (`unknown`), todavía
 * no lo muestra y es reciente (`waiting`), o no lo tiene y ya pasó la espera (`freed`: el intento se liberó).
 */
type Settlement =
  | { kind: "settled"; attempt: Attempt }
  | { kind: "unsaved"; error: unknown }
  | { kind: "unknown"; attempt: Attempt }
  | { kind: "waiting"; attempt: Attempt }
  | { kind: "freed" };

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

/** El id de la única fila del turno de emisión. */
const TURN_ID = "emision";
/** Lo que queda anotado en la venta: Factura C. */
const SALE_INVOICE_TYPE: InvoiceType = "C";
/** El ambiente de prueba de ARCA: sus comprobantes no se anotan en la venta. */
const TRIAL_ENVIRONMENT = "homologacion";

/** El reloj de verdad, el del turno y los intentos. Las fechas de los comprobantes salen del `now` del negocio. */
function clock(): Date {
  return new Date();
}

/** "00005-00000046": el punto de venta y el número con ceros, como figuran en ARCA. */
function formattedNumber(pointOfSale: number, number: number): string {
  return `${String(pointOfSale).padStart(5, "0")}-${String(number).padStart(8, "0")}`;
}

/** ¿Cobró la venta (hasta hoy) y le falta la factura? Se factura todo lo cobrado, esté como esté después. */
export function isInvoiceable(sale: Sale, today: string): sale is Sale & { paidOn: string } {
  return sale.paidOn !== null && sale.paidOn <= today && sale.invoiceStatus === "pending";
}

/**
 * Las fechas de la factura de un cobro del día `paidOn`, emitida `today`, cuando el último comprobante
 * autorizado de ese tipo es del día `latest`: nunca anterior a él dentro de los 10 días; después, hoy.
 */
export function invoiceDates(paidOn: string, today: string, latest: string | null = null) {
  const inTerm = addDays(paidOn, SERVICE_DATE_MARGIN_DAYS) >= today;
  const issuedOn = !inTerm ? today : latest !== null && latest > paidOn ? latest : paidOn;
  return { issuedOn, late: issuedOn > paidOn, serviceFrom: paidOn, serviceTo: paidOn, paymentDue: issuedOn };
}

/** Las fechas de una nota de crédito emitida `today`: el período es el de su factura. */
export function creditNoteDates(invoice: Voucher, today: string) {
  const { serviceFrom, serviceTo } = invoice;
  return { issuedOn: today, late: false, serviceFrom, serviceTo, paymentDue: today };
}

async function current(db: Db, id: string): Promise<Voucher> {
  const [row] = await db.select().from(electronicVouchers).where(eq(electronicVouchers.id, id));
  if (!row) throw new Error(`El comprobante ${id} no existe.`);
  return row;
}

/** El comprobante `id`, si sigue pendiente: la condición de toda escritura sobre él. */
function stillPending(id: string) {
  return and(eq(electronicVouchers.id, id), eq(electronicVouchers.status, "pending"));
}

/** El mismo tipo, ambiente y punto de venta que `row`: lo que comparte su numeración. */
function sameSeries(row: Voucher) {
  return and(
    eq(electronicVouchers.kind, row.kind),
    eq(electronicVouchers.environment, row.environment),
    eq(electronicVouchers.pointOfSale, row.pointOfSale),
  );
}

/**
 * Anota la factura en la venta, si la venta todavía no tiene ninguna. Una de homologación no se anota. Devuelve
 * `true` si la anotó.
 */
export async function markSaleInvoiced(db: Db, voucher: Voucher): Promise<boolean> {
  if (voucher.kind !== "invoice" || voucher.environment === TRIAL_ENVIRONMENT || voucher.number === null) return false;
  const marked = await db
    .update(sales)
    .set({
      invoiceStatus: "issued",
      invoiceType: SALE_INVOICE_TYPE,
      invoiceNumber: formattedNumber(voucher.pointOfSale, voucher.number),
      invoicedOn: voucher.issuedOn,
    })
    .where(and(eq(sales.id, voucher.saleId), eq(sales.invoiceStatus, "pending")))
    .returning({ id: sales.id });
  return marked.length > 0;
}

// --- El turno ---------------------------------------------------------------------------------------------

/** Toma el turno si está libre o vencido. De dos pedidos a la vez, uno solo lo toma (como `claimAlertSlot`). */
async function takeTurn(db: Db, holder: string): Promise<boolean> {
  const now = clock();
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

/** Confirma que el turno sigue siendo de `holder` y sin vencer, y lo estira: justo antes de pedir una autorización. */
async function holdTurn(db: Db, holder: string): Promise<boolean> {
  const now = clock();
  const held = await db
    .update(invoicingTurn)
    .set({ expiresAt: new Date(now.getTime() + ISSUANCE_TURN_MS) })
    .where(and(eq(invoicingTurn.id, TURN_ID), eq(invoicingTurn.holder, holder), gt(invoicingTurn.expiresAt, now)))
    .returning({ id: invoicingTurn.id });
  return held.length > 0;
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
  const secrets = [config.certPem, config.keyPem, ...cuitForms(config.cuit)];
  if (error instanceof IssuerRejectedError) {
    const codes = error.codes.length > 0 ? ` (${error.codes.join(", ")})` : "";
    return cleanErrorText(`ARCA lo rechazó${codes}: ${error.message}`, secrets);
  }
  if (error instanceof IssuerUnavailableError) return cleanErrorText(error.message, secrets);
  return `Falla inesperada al pedirlo a ARCA (${errorName(error)}).`;
}

async function saveProblem(db: Db, row: Voucher, lastError: string, outcome: Outcome): Promise<Attempt> {
  const [saved] = await db.update(electronicVouchers).set({ lastError }).where(stillPending(row.id)).returning();
  return { row: saved ?? (await current(db, row.id)), outcome };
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
    .where(stillPending(row.id))
    .returning();
  const codes = error instanceof IssuerRejectedError && error.codes.length > 0 ? `: ${error.codes.join(", ")}` : "";
  const reason = `${errorName(error)}${cleanErrorText(codes)}`;
  console.error(`[facturación] el comprobante ${row.id} quedó pendiente (${reason}).`);
  return { row: saved ?? (await current(db, row.id)), outcome: cleared ? "pending" : "unavailable" };
}

/** Anota el número esperado y la hora antes de pedirlo, con lo que va a ARCA. `undefined` si ya no está pendiente. */
async function saveAttempt(db: Db, row: Voucher, request: VoucherRequest, late: boolean): Promise<Voucher | undefined> {
  const { number, date, serviceFrom, serviceTo, paymentDue, amountArsMinor } = request;
  const [saved] = await db
    .update(electronicVouchers)
    .set({
      number,
      attemptStartedAt: clock(),
      issuedOn: date,
      late,
      serviceFrom,
      serviceTo,
      paymentDue,
      amountArsMinor,
      // El intento empieza sin el error del anterior: si este se corta, no queda un motivo viejo.
      lastError: null,
    })
    // Solo si sigue en el punto de venta con que se armó el pedido: otro pudo moverla mientras tanto.
    .where(and(stillPending(row.id), eq(electronicVouchers.pointOfSale, row.pointOfSale)))
    .returning();
  return saved;
}

/**
 * Deja el comprobante autorizado y, si es una factura, la venta facturada: las dos cosas o ninguna. El número
 * que ARCA le dio deja de ser de cualquier otro intento sin respuesta que lo tuviera anotado.
 */
async function saveAuthorized(db: Db, row: Voucher, authorized: AuthorizedVoucher): Promise<Attempt> {
  const { number, cae, caeDueOn } = authorized;
  if (number !== row.number) {
    console.warn(`[facturación] ARCA autorizó el comprobante ${row.id} con el ${number}, no el ${row.number}.`);
  }
  const saved = await db.transaction(async (tx) => {
    const [voucher] = await tx
      .update(electronicVouchers)
      .set({ status: "authorized", number, cae, caeDueOn, lastError: null })
      .where(stillPending(row.id))
      .returning();
    if (!voucher) return undefined;
    const marks = voucher.kind === "invoice" && voucher.environment !== TRIAL_ENVIRONMENT;
    if (marks && !(await markSaleInvoiced(tx, voucher))) {
      console.warn(`[facturación] la venta ${voucher.saleId} ya tenía la factura anotada: quedó igual.`);
    }
    return voucher;
  });
  if (!saved) {
    // Otro ya lo dejó autorizado. Con el mismo número es este mismo comprobante (el siguiente en tener el
    // turno lo adoptó mientras esta respuesta tardaba); con otro, ARCA tiene uno de más.
    const stored = await current(db, row.id);
    if (stored.number !== number) {
      const type = VOUCHER_TYPE_CODES[row.kind];
      console.error(
        `[facturación] comprobante huérfano en ARCA: el ${number} (tipo ${type}, punto de venta ` +
          `${row.pointOfSale}) se autorizó para ${row.id}, que ya estaba autorizado con el ${stored.number}.`,
      );
    }
    return { row: stored, outcome: "authorized" };
  }
  await db
    .update(electronicVouchers)
    .set({ number: null, attemptStartedAt: null })
    .where(
      and(
        eq(electronicVouchers.status, "pending"),
        sameSeries(saved),
        eq(electronicVouchers.number, number),
        ne(electronicVouchers.id, saved.id),
      ),
    );
  return { row: saved, outcome: "authorized" };
}

// --- La emisión -------------------------------------------------------------------------------------------

/** El número más alto y la fecha más nueva que ya tienen autorizados el tipo, ambiente y punto de venta de `row`. */
async function authorizedSoFar(db: Db, row: Voucher): Promise<{ number: number; date: string | null }> {
  const [latest] = await db
    .select({ number: max(electronicVouchers.number), date: max(electronicVouchers.issuedOn) })
    .from(electronicVouchers)
    .where(and(eq(electronicVouchers.status, "authorized"), sameSeries(row)));
  return { number: latest?.number ?? 0, date: latest?.date ?? null };
}

/** Qué se le pide a ARCA por este comprobante hoy, sin fechas anteriores a `latest`. */
async function planFor(db: Db, row: Voucher, today: string, latest: string | null): Promise<Plan> {
  if (row.kind === "invoice") {
    const [sale] = await db.select().from(sales).where(eq(sales.id, row.saleId));
    if (!sale || !isInvoiceable(sale, today)) {
      return { problem: "La venta ya no se factura: no está cobrada o ya tiene la factura anotada." };
    }
    return { amountArsMinor: sale.amountArsMinor, ...invoiceDates(sale.paidOn, today, latest) };
  }
  const invoice = row.associatedVoucherId === null ? undefined : await current(db, row.associatedVoucherId);
  if (!invoice || invoice.status !== "authorized" || invoice.number === null) {
    return { problem: "La factura de esta nota de crédito no está autorizada." };
  }
  return {
    amountArsMinor: row.amountArsMinor,
    ...creditNoteDates(invoice, today),
    associated: { kind: "invoice", number: invoice.number, date: invoice.issuedOn },
  };
}

/** ¿El pedido de este intento todavía puede aparecer en ARCA? Lo es durante los 10 minutos siguientes. */
function isYoung(row: Unanswered): boolean {
  return clock().getTime() - row.attemptStartedAt.getTime() < ATTEMPT_GRACE_MS;
}

/**
 * Resuelve un intento sin respuesta buscándolo en ARCA: si lo tiene y coincide, se adopta; si lo tiene con
 * otro importe o fecha, queda pendiente con el aviso y el intento anotado, así nadie lo vuelve a pedir. Si no
 * lo tiene y el intento es reciente, espera; si es más viejo, se libera. Una falla al anotar lo que ARCA
 * mostró vuelve como `unsaved`; cualquier otra falla sale como error (antes de saber si ARCA lo tiene).
 */
async function settleAttempt(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  row: Unanswered,
): Promise<Settlement> {
  let found: FoundVoucher | null;
  try {
    found = await issuer.find(row.kind, row.number);
  } catch (error) {
    return { kind: "unknown", attempt: await saveFailure(db, config, row, error, false) };
  }
  if (found === null) {
    if (isYoung(row)) {
      const waiting = `ARCA todavía no muestra el ${row.number}: se vuelve a buscar antes de pedir otro.`;
      return { kind: "waiting", attempt: await saveProblem(db, row, waiting, "unavailable") };
    }
    await db
      .update(electronicVouchers)
      .set({ number: null, attemptStartedAt: null })
      .where(
        and(
          stillPending(row.id),
          eq(electronicVouchers.number, row.number),
          eq(electronicVouchers.attemptStartedAt, row.attemptStartedAt),
        ),
      );
    return { kind: "freed" };
  }
  try {
    return { kind: "settled", attempt: await recordFound(db, row, found) };
  } catch (error) {
    return { kind: "unsaved", error };
  }
}

/** Lo que ARCA mostró para el intento: se adopta si coincide; si no, queda el aviso y nadie lo vuelve a pedir. */
async function recordFound(db: Db, row: Unanswered, found: FoundVoucher): Promise<Attempt> {
  if (found.number !== row.number || found.amountArsMinor !== row.amountArsMinor || found.date !== row.issuedOn) {
    const problem = `ARCA ya tiene el ${row.number} con otro importe o fecha: revisalo allá. No se pidió otro.`;
    if (row.lastError === problem) return { row, outcome: "pending" };
    console.error(`[facturación] el comprobante ${row.id} no coincide con el ${row.number} de ARCA: no se adopta.`);
    return saveProblem(db, row, problem, "pending");
  }
  return saveAuthorized(db, row, found);
}

/** Una falla que no vino del emisor al confirmar otro comprobante: queda en el log y, si se puede, en él. */
async function noteUnexpected(db: Db, row: Voucher, error: unknown): Promise<void> {
  console.error(`[facturación] no se pudo confirmar el comprobante ${row.id} (${errorName(error)}).`);
  try {
    const lastError = `Falla inesperada al confirmarlo en ARCA (${errorName(error)}).`;
    await db.update(electronicVouchers).set({ lastError }).where(stillPending(row.id));
  } catch (noteError) {
    console.error(`[facturación] tampoco se pudo anotar en el comprobante ${row.id} (${errorName(noteError)}).`);
  }
}

function unanswered(row: Voucher): Unanswered | null {
  const { number, attemptStartedAt } = row;
  return number === null || attemptStartedAt === null ? null : { ...row, number, attemptStartedAt };
}

/**
 * Resuelve los otros intentos sin respuesta del mismo tipo antes de pedir un número nuevo: si ARCA no autorizó
 * alguno, su número queda libre y este se lo lleva; si lo autorizó, se adopta y este va con el siguiente.
 *
 * Mientras el pedido de otro todavía puede aparecer en ARCA (un intento de menos de 10 minutos que ARCA no
 * mostró: no lo tiene, no pudo buscarlo o algo falló antes de saberlo), este espera y no pide nada: si ARCA
 * confirmara aquel justo antes, la librería, que numera sola, le daría a este el número siguiente al anotado.
 * Pasada la espera, o si ARCA ya lo mostró y lo que falló fue anotarlo, la falla queda anotada en aquel y este
 * sigue; el número que ARCA le dé a este se libera de aquel. Devuelve cómo quedó este si espera.
 */
async function settleOthers(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  row: Voucher,
): Promise<Attempt | null> {
  const others = await db
    .select()
    .from(electronicVouchers)
    .where(
      and(
        eq(electronicVouchers.status, "pending"),
        sameSeries(row),
        isNotNull(electronicVouchers.number),
        isNotNull(electronicVouchers.attemptStartedAt),
        ne(electronicVouchers.id, row.id),
      ),
    );
  for (const other of others.flatMap((candidate) => unanswered(candidate) ?? [])) {
    const young = isYoung(other);
    let settlement: Settlement;
    try {
      settlement = await settleAttempt(db, issuer, config, other);
    } catch (error) {
      await noteUnexpected(db, other, error);
      if (young) return waitFor(db, row, other);
      continue;
    }
    if (settlement.kind === "unsaved") await noteUnexpected(db, other, settlement.error);
    if (settlement.kind === "waiting" || (settlement.kind === "unknown" && young)) return waitFor(db, row, other);
  }
  return null;
}

/** `row` espera a que ARCA muestre el pedido de `other`: no se pide nada por ahora. */
function waitFor(db: Db, row: Voucher, other: Unanswered): Promise<Attempt> {
  const waiting = `Otro comprobante espera que ARCA muestre el ${other.number}: este se pide después.`;
  return saveProblem(db, row, waiting, "unavailable");
}

/** Pide el comprobante a ARCA: el último número + 1, anotado antes de pedirlo, con el turno confirmado. */
async function requestAuthorization(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  holder: string,
  row: Voucher,
  now: Date,
): Promise<Attempt> {
  const waiting = await settleOthers(db, issuer, config, row);
  if (waiting) return waiting;
  const latest = await authorizedSoFar(db, row);
  const plan = await planFor(db, row, todayInArgentina(now), latest.date);
  if ("problem" in plan) return saveProblem(db, row, plan.problem, "pending");
  let last: number;
  try {
    last = await issuer.lastNumber(row.kind);
    if (!Number.isSafeInteger(last) || last < 0) {
      throw new IssuerUnavailableError("ARCA devolvió un último número que no se pudo leer.");
    }
    if (last < latest.number) {
      const message = `ARCA informó como último el ${last}, pero ya está autorizado el ${latest.number}.`;
      throw new IssuerUnavailableError(message);
    }
  } catch (error) {
    return saveFailure(db, config, row, error, false);
  }
  // Si el turno venció mientras tanto y lo tomó otro, no se pide nada: el otro sigue.
  if (!(await holdTurn(db, holder))) return { row: await current(db, row.id), outcome: "busy" };
  const { late, issuedOn, associated, ...period } = plan;
  const request: VoucherRequest = {
    kind: row.kind,
    number: last + 1,
    date: issuedOn,
    ...period,
    ...(associated ? { associated } : {}),
  };
  const attempted = await saveAttempt(db, row, request, late);
  if (!attempted) {
    // Ya no está pendiente (lo terminó otro) o lo movieron de punto de venta: no se pide nada.
    const found = await current(db, row.id);
    return { row: found, outcome: found.status === "authorized" ? "authorized" : "pending" };
  }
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
  holder: string,
  id: string,
  now: Date,
): Promise<Attempt> {
  const [counted] = await db
    .update(electronicVouchers)
    .set({ attempts: sql`${electronicVouchers.attempts} + 1` })
    .where(stillPending(id))
    .returning();
  if (!counted) return { row: await current(db, id), outcome: "authorized" };
  const row = await movedToConfiguredPointOfSale(db, config, counted);
  // Si otro lo movió a un punto de venta que no es de esta configuración, no se pide nada.
  if (row.environment !== config.environment || row.pointOfSale !== config.pointOfSale) {
    return { row, outcome: "pending" };
  }
  const previous = unanswered(row);
  if (previous) {
    const settlement = await settleAttempt(db, issuer, config, previous);
    if (settlement.kind === "unsaved") throw settlement.error;
    if (settlement.kind !== "freed") return settlement.attempt;
  }
  return requestAuthorization(db, issuer, config, holder, row, now);
}

/**
 * Una factura pendiente que nunca se le pidió a ARCA (sin número ni intento) y quedó anotada con otro punto de venta
 * de este ambiente (por ejemplo, una variable mal escrita al principio) pasa al punto de venta de la configuración de
 * ahora: todavía no existe nada en ARCA con el otro. Una que ya se intentó se queda donde está: ARCA pudo haberla
 * autorizado con ese punto de venta. Devuelve la fila como quedó.
 */
function isMisplaced(row: Voucher, config: InvoicingConfig): boolean {
  return (
    row.kind === "invoice" &&
    row.environment === config.environment &&
    row.pointOfSale !== config.pointOfSale &&
    row.number === null &&
    row.attemptStartedAt === null
  );
}

/** Con el turno tomado: así dos procesos con configuraciones distintas no se la pasan de uno a otro punto de venta. */
async function movedToConfiguredPointOfSale(db: Db, config: InvoicingConfig, row: Voucher): Promise<Voucher> {
  if (!isMisplaced(row, config)) return row;
  const [moved] = await db
    .update(electronicVouchers)
    .set({ pointOfSale: config.pointOfSale })
    .where(
      and(stillPending(row.id), isNull(electronicVouchers.number), isNull(electronicVouchers.attemptStartedAt)),
    )
    .returning();
  return moved ?? (await current(db, row.id));
}

/** Emite el comprobante `id` si está pendiente, es de esta configuración y el turno está libre. */
export async function issueWithTurn(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  id: string,
  now: Date,
): Promise<Attempt> {
  const row = await current(db, id);
  if (row.status === "authorized") return { row, outcome: "authorized" };
  // Un comprobante de otro ambiente o punto de venta no se pide con esta configuración, salvo una factura que
  // nunca se pidió: esa pasa al punto de venta de ahora, pero recién con el turno tomado.
  const isOurs = row.environment === config.environment && (row.pointOfSale === config.pointOfSale || isMisplaced(row, config));
  if (!isOurs) return { row, outcome: "pending" };
  const holder = randomUUID();
  if (!(await takeTurn(db, holder))) return { row, outcome: "busy" };
  try {
    return await issueUnderTurn(db, issuer, config, holder, id, now);
  } finally {
    await releaseTurn(db, holder);
  }
}
