// Los comprobantes electrónicos de las ventas: la Factura C de cada venta cobrada y las Notas de Crédito C
// que la anulan. Acá se crean las filas y viven las funciones que usan los avisos de pago, la tarea diaria y
// el panel; cómo se le pide cada comprobante a ARCA (el turno, los intentos, las fechas) está en
// `issuance.ts`.
//
// Una venta, una factura, en cada ambiente: la base no deja dos facturas para una venta, ni dos notas de
// crédito pendientes, ni dos comprobantes autorizados con el mismo número. Se factura todo lo cobrado
// (`paidOn`), esté la venta como esté después; si la venta devolvió la plata (reembolsada o cancelada), en
// cuanto su factura queda autorizada sale sola la nota de crédito por el total. Salvo con un contracargo: Mercado
// Pago todavía puede devolverle la plata a Tallami si gana la disputa, y una nota de crédito en ARCA no se
// deshace; esa la emite Tallami a mano (`creditSale`), si corresponde.
//
// Una falla nunca sale de acá: el comprobante queda `pending` con el motivo (`lastError`, sin secretos ni
// datos del alumno) y lo vuelve a intentar `retryPendingVouchers`. Si el turno está tomado, el comprobante
// queda pendiente sin error y lo emite el próximo reintento.
//
// Importes: el total cobrado en pesos, bruto (`sales.amountArsMinor`), nunca dólares ni el neto de comisiones.

import { and, asc, desc, eq, inArray, not, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { electronicVouchers, orders, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import { errorName } from "@/lib/error-name";
import type { OrderStatus } from "@/payments/policy";
import type { ArcaEnvironment, InvoicingConfig } from "./config";
import type { VoucherIssuer, VoucherKind } from "./issuer";
import {
  creditNoteDates,
  invoiceDates,
  isInvoiceable,
  issueWithTurn,
  markSaleInvoiced,
  type Attempt,
  type Voucher,
} from "./issuance";
import { SERVICE_DATE_MARGIN_DAYS, VOUCHER_TYPE_CODES } from "./policy";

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
  /** El período facturado y el vencimiento del pago, días "AAAA-MM-DD". */
  serviceFrom: string;
  serviceTo: string;
  paymentDue: string;
};

/** Cuántos pendientes intenta `retryPendingVouchers` por vez: una corrida tiene que terminar. */
const RETRY_BATCH = 50;
/** Las ventas que devolvieron la plata: su factura lleva la nota de crédito por el total, sola. */
const RETURNED_STATUSES = ["refunded", "cancelled"];
/** El estado del pedido de una venta con un contracargo: su nota de crédito no sale sola. */
const CHARGED_BACK: OrderStatus = "charged_back";

/**
 * ¿Tiene la venta de la columna `saleId` un pedido con un contracargo? Solo para un `where`: en la lista de un
 * `select` de una sola tabla drizzle escribe las columnas sin su tabla, y adentro de la subconsulta `"id"` sería
 * la de `orders`.
 */
function hasChargeback(saleId: AnyColumn): SQL {
  return sql`exists (select 1 from ${orders} where ${orders.saleId} = ${saleId} and ${orders.status} = ${CHARGED_BACK})`;
}

export function toVoucherRow(row: Voucher): VoucherRow {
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
    serviceFrom: row.serviceFrom,
    serviceTo: row.serviceTo,
    paymentDue: row.paymentDue,
  };
}

function ofSale(saleId: string, environment: ArcaEnvironment, kind: VoucherKind) {
  return and(
    eq(electronicVouchers.saleId, saleId),
    eq(electronicVouchers.environment, environment),
    eq(electronicVouchers.kind, kind),
  );
}

async function invoiceOfSale(db: Db, saleId: string, environment: ArcaEnvironment): Promise<Voucher | undefined> {
  const [row] = await db.select().from(electronicVouchers).where(ofSale(saleId, environment, "invoice"));
  return row;
}

/** La factura de la venta en este ambiente, la que ya tiene o una nueva pendiente; `null` si no se factura. */
async function invoiceVoucherFor(db: Db, config: InvoicingConfig, saleId: string, now: Date): Promise<Voucher | null> {
  const existing = await invoiceOfSale(db, saleId, config.environment);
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
      // Fechas provisorias: las de verdad se calculan al pedirla.
      ...invoiceDates(sale.paidOn, today),
    })
    // Dos avisos a la vez: el índice único de la factura deja una sola.
    .onConflictDoNothing({
      target: [electronicVouchers.saleId, electronicVouchers.environment],
      where: sql`kind = 'invoice'`,
    });
  return (await invoiceOfSale(db, saleId, config.environment)) ?? null;
}

/**
 * La nota de crédito a emitir en este ambiente, en una transacción que bloquea la factura (dos pedidos a la
 * vez se turnan). Sin `requested` es por lo que falta anular; si ya no falta nada, la última nota. Mientras
 * hay una pendiente no se arma otra: un pedido por el total la devuelve si ella cubre lo que faltaba, y
 * cualquier otro pedido no hace nada. `null` si la venta no tiene factura autorizada, si `requested` se pasa
 * de lo que falta, si hay otra pendiente o si `expectedCredited` (lo que anulaban las notas de la factura cuando
 * se armó el pedido: el panel lo manda desde el formulario) ya no es lo que anulan: otra nota se emitió mientras
 * tanto y repetir el pedido haría una segunda. Lo mismo si `expectedInvoiceId` (la factura que mostraba el formulario
 * de la ficha de la venta) no es la factura autorizada de este ambiente.
 */
async function creditNoteFor(
  db: Db,
  saleId: string,
  environment: ArcaEnvironment,
  requested: number | undefined,
  now: Date,
  expectedCredited?: number,
  expectedInvoiceId?: string,
): Promise<Voucher | null> {
  return db.transaction(async (tx) => {
    const [invoice] = await tx
      .select()
      .from(electronicVouchers)
      .where(and(ofSale(saleId, environment, "invoice"), eq(electronicVouchers.status, "authorized")))
      .for("no key update");
    if (!invoice) return null;
    if (expectedInvoiceId !== undefined && expectedInvoiceId !== invoice.id) return null;
    const notes = await tx
      .select()
      .from(electronicVouchers)
      .where(ofSale(saleId, environment, "credit_note"))
      .orderBy(desc(electronicVouchers.createdAt), desc(electronicVouchers.id));
    const credited = notes.reduce((sum, note) => sum + note.amountArsMinor, 0);
    if (expectedCredited !== undefined && expectedCredited !== credited) return null;
    const remaining = invoice.amountArsMinor - credited;
    const pending = notes.find((note) => note.status === "pending");
    if (pending) return requested === undefined && remaining <= 0 ? pending : null;
    if (requested === undefined && remaining <= 0) return notes[0] ?? null;
    const amountArsMinor = requested ?? remaining;
    if (amountArsMinor > remaining) return null;
    const [note] = await tx
      .insert(electronicVouchers)
      .values({
        saleId,
        kind: "credit_note",
        voucherType: VOUCHER_TYPE_CODES.credit_note,
        environment,
        pointOfSale: invoice.pointOfSale,
        amountArsMinor,
        associatedVoucherId: invoice.id,
        ...creditNoteDates(invoice, todayInArgentina(now)),
      })
      .returning();
    return note;
  });
}

/**
 * Si `invoice` es la factura autorizada de una venta que devolvió la plata, emite su nota de crédito total. Una
 * venta con un contracargo no: esa nota la decide Tallami.
 */
async function creditIfReturned(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  invoice: Voucher,
  now: Date,
): Promise<Attempt | null> {
  if (invoice.kind !== "invoice" || invoice.status !== "authorized") return null;
  const [sale] = await db
    .select({ status: sales.status })
    .from(sales)
    .where(and(eq(sales.id, invoice.saleId), not(hasChargeback(sales.id))));
  if (!sale || !RETURNED_STATUSES.includes(sale.status)) return null;
  const note = await creditNoteFor(db, invoice.saleId, invoice.environment, undefined, now);
  if (!note || note.status === "authorized") return null;
  return issueWithTurn(db, issuer, config, note.id, now);
}

/**
 * Lo que sigue a una factura autorizada: volver a marcar la venta si perdió la marca y, si devolvió la plata,
 * su nota de crédito. Va aparte: si falla, la factura sigue autorizada y cuenta como tal, y la próxima corrida
 * de `retryPendingVouchers` arma la nota que faltó (`prepareMissingCreditNotes`).
 */
async function followUp(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  invoice: Voucher,
  now: Date,
): Promise<Attempt | null> {
  try {
    await markSaleInvoiced(db, invoice);
    return await creditIfReturned(db, issuer, config, invoice, now);
  } catch (error) {
    console.error(`[facturación] no se pudo seguir después de la factura ${invoice.id} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Las facturas autorizadas de esta configuración cuya venta devolvió la plata y a las que les falta anular
 * algo: les arma la nota de crédito pendiente por lo que falta (si no hay otra pendiente). Las de una venta con
 * un contracargo, no: esa nota la decide Tallami.
 */
async function prepareMissingCreditNotes(db: Db, config: InvoicingConfig, now: Date): Promise<void> {
  const needing = await db
    .select({ saleId: electronicVouchers.saleId })
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .where(
      and(
        eq(electronicVouchers.kind, "invoice"),
        eq(electronicVouchers.status, "authorized"),
        eq(electronicVouchers.environment, config.environment),
        inArray(sales.status, RETURNED_STATUSES),
        not(hasChargeback(sales.id)),
        sql`${electronicVouchers.amountArsMinor} > (
          select coalesce(sum(note.amount_ars_minor), 0) from electronic_vouchers note
          where note.associated_voucher_id = ${electronicVouchers.id}
        )`,
      ),
    )
    .limit(RETRY_BATCH);
  for (const { saleId } of needing) await creditNoteFor(db, saleId, config.environment, undefined, now);
}

/**
 * Deja anotada la Factura C de la venta cobrada `saleId` en el ambiente de `config`, sin pedirla a ARCA: la que
 * ya tiene o una nueva, pendiente. Es lo primero que se hace después de un pago, antes de cualquier pedido lento:
 * si lo que sigue se corta, la factura ya quedó pendiente y la emite un reintento. `null` si la venta no se factura
 * (no existe, no cobró, cobra en el futuro o ya tiene la factura anotada a mano) o si la base falló. Nunca tira.
 */
export async function prepareInvoice(
  db: Db,
  config: InvoicingConfig,
  saleId: string,
  now: Date = new Date(),
): Promise<VoucherRow | null> {
  if (!isUuid(saleId)) return null;
  try {
    const voucher = await invoiceVoucherFor(db, config, saleId.toLowerCase(), now);
    return voucher ? toVoucherRow(voucher) : null;
  } catch (error) {
    console.error(`[facturación] no se pudo anotar la factura de la venta ${saleId} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Emite la Factura C de la venta cobrada `saleId` en el ambiente de `config`: la deja autorizada (y, salvo en
 * homologación, la venta marcada como facturada) o pendiente con el motivo. Si ya la tiene, la devuelve sin
 * pedir otra y vuelve a marcar la venta si perdió la marca. Si la venta devolvió la plata, sigue con su nota
 * de crédito. `null` si la venta no se factura (no existe, no cobró, cobra en el futuro o ya tiene la factura
 * anotada a mano) o si la base falló. Nunca tira.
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
    if (voucher.status === "authorized") {
      await followUp(db, issuer, config, voucher, now);
      return toVoucherRow(voucher);
    }
    const attempt = await issueWithTurn(db, issuer, config, voucher.id, now);
    if (attempt.outcome === "authorized") await followUp(db, issuer, config, attempt.row, now);
    return toVoucherRow(attempt.row);
  } catch (error) {
    console.error(`[facturación] no se pudo facturar la venta ${saleId} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Emite una Nota de Crédito C de la venta, asociada a su factura autorizada del ambiente de `config`: por el
 * total (o por lo que falta anular, si ya hubo notas parciales) o por `options.amountArsMinor`. Repetirla por
 * el total no crea otra: devuelve la que ya hay. Mientras una está pendiente, otro pedido no hace nada. `null`
 * si la venta no tiene factura autorizada, si el monto no es válido o pasaría el total de la factura, si ya
 * hay una pendiente o si la base falló. Nunca tira.
 */
export async function creditSale(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  saleId: string,
  options: { amountArsMinor?: number; expectedCreditedArsMinor?: number; expectedInvoiceId?: string } = {},
  now: Date = new Date(),
): Promise<VoucherRow | null> {
  const requested = options.amountArsMinor;
  const isValidAmount = requested === undefined || (Number.isSafeInteger(requested) && requested > 0);
  if (!isUuid(saleId) || !isValidAmount) return null;
  try {
    const note = await creditNoteFor(
      db,
      saleId.toLowerCase(),
      config.environment,
      requested,
      now,
      options.expectedCreditedArsMinor,
      options.expectedInvoiceId,
    );
    if (!note) return null;
    if (note.status === "authorized") return toVoucherRow(note);
    return toVoucherRow((await issueWithTurn(db, issuer, config, note.id, now)).row);
  } catch (error) {
    console.error(`[facturación] no se pudo emitir la nota de crédito de la venta ${saleId} (${errorName(error)}).`);
    return null;
  }
}

/**
 * Vuelve a intentar los comprobantes pendientes de esta configuración, los más viejos primero, después de
 * armar las notas de crédito que les faltan a las ventas que devolvieron la plata. Devuelve cuántos quedaron
 * autorizados (facturas y notas de crédito). Para en cuanto ARCA no responde o el turno está tomado. Nunca tira.
 */
export async function retryPendingVouchers(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  now: Date = new Date(),
): Promise<number> {
  let authorized = 0;
  try {
    await prepareMissingCreditNotes(db, config, now);
    const pending = await db
      .select({ id: electronicVouchers.id })
      .from(electronicVouchers)
      .where(
        and(
          eq(electronicVouchers.status, "pending"),
          eq(electronicVouchers.environment, config.environment),
        ),
      )
      // Primero las que están en término (cobradas hace 10 días o menos), de la fecha de cobro más vieja a la más
      // nueva, y al final las demás: una fuera de término sale con la fecha de hoy, y ARCA no deja que las que le
      // siguen lleven una anterior. La fecha provisional (`issuedOn`) no sirve para ordenar: es la del día en que
      // se anotó.
      .orderBy(
        sql`case when ${electronicVouchers.serviceFrom} >= ${addDays(todayInArgentina(now), -SERVICE_DATE_MARGIN_DAYS)} then 0 else 1 end`,
        asc(electronicVouchers.serviceFrom),
        asc(electronicVouchers.createdAt),
        asc(electronicVouchers.id),
      )
      .limit(RETRY_BATCH);
    for (const { id } of pending) {
      const attempt = await issueWithTurn(db, issuer, config, id, now);
      const note = attempt.outcome === "authorized" ? await followUp(db, issuer, config, attempt.row, now) : null;
      authorized += [attempt, note].filter((done) => done?.outcome === "authorized").length;
      const stops = [attempt, note].some((done) => done?.outcome === "busy" || done?.outcome === "unavailable");
      if (stops) break;
    }
  } catch (error) {
    console.error(`[facturación] no se pudieron reintentar los comprobantes pendientes (${errorName(error)}).`);
  }
  return authorized;
}

/**
 * Vuelve a intentar un solo comprobante pendiente de esta configuración (el botón "Reintentar" de su fila), con
 * lo que sigue a una factura autorizada. Devuelve cómo quedó, o `null` si no existe, ya no está pendiente o es de
 * otra configuración. Nunca tira.
 */
export async function retryVoucher(
  db: Db,
  issuer: VoucherIssuer,
  config: InvoicingConfig,
  voucherId: string,
  now: Date = new Date(),
): Promise<VoucherRow | null> {
  if (!isUuid(voucherId)) return null;
  try {
    const [pending] = await db
      .select({ id: electronicVouchers.id })
      .from(electronicVouchers)
      .where(
        and(
          eq(electronicVouchers.id, voucherId.toLowerCase()),
          eq(electronicVouchers.status, "pending"),
          eq(electronicVouchers.environment, config.environment),
        ),
      );
    if (!pending) return null;
    const attempt = await issueWithTurn(db, issuer, config, pending.id, now);
    if (attempt.outcome === "authorized") await followUp(db, issuer, config, attempt.row, now);
    return toVoucherRow(attempt.row);
  } catch (error) {
    console.error(`[facturación] no se pudo reintentar el comprobante ${voucherId} (${errorName(error)}).`);
    return null;
  }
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
