// La facturación que sigue a un cobro y a un cambio de estado de una venta: la Factura C de cada venta que nace
// de un pedido de Mercado Pago y la Nota de Crédito C cuando se devuelve la plata. La programan, con el mismo
// `after` que los emails, el aviso de Mercado Pago (`src/payments/webhook.ts`) y el respaldo al volver al portal
// (`src/payments/checkout.ts`); y el guardado de una venta en el panel (`src/admin/sales/save-sale.ts`). Corre
// siempre después de responder: nunca dentro de la transacción del aviso, nunca antes de que la venta exista.
//
// Qué emite cada resultado de `applyProviderPayment`:
// - todo lo que deja una venta cobrada (una venta nueva, de cualquier estado, o una venta con un reembolso, un
//   reembolso parcial, una mediación o un contracargo): su factura, que es una sola aunque llegue más de un aviso;
// - un reembolso total, además, la nota de crédito por el total (con un contracargo, no: ver `vouchers.ts`);
// - lo demás (un pago que no coincide, un aviso sin nada nuevo, un pedido sin cobrar): nada.
//
// El orden importa. Primero queda anotada la factura de la venta, pendiente: si lo que sigue se corta (se acaba el
// tiempo de la función, ARCA tarda), un reintento la emite. Después se reintentan los pendientes, los más viejos
// primero, así cada uno sale con la fecha de su cobro (ARCA no acepta fechas para atrás en un mismo tipo); y al
// final se pide la de esta venta, que no hace nada si el reintento ya la emitió. Una venta, una factura: todo
// pasa por las funciones de `vouchers.ts`, que se turnan y no emiten dos veces.
//
// El emisor de ARCA de verdad (arca-sdk) se carga recién cuando hace falta: el aviso de pago no lo importa, así que
// si no carga falla la factura (queda pendiente) y no el aviso.
//
// Nunca tira: una falla de ARCA o de la base deja el comprobante pendiente, con el motivo, y lo emite el próximo
// pago, la tarea diaria (`daily.ts`) o el panel. Los logs llevan el tipo de error y, como mucho, ids internos.

import type { SaleStatus } from "@/admin/catalog";
import type { Db } from "@/db/client";
import { errorName } from "@/lib/error-name";
import type { ApplyOutcome } from "@/payments/apply";
import { readInvoicingSetup, type InvoicingConfig, type InvoicingSetup } from "./config";
import type { VoucherIssuer } from "./issuer";
import { creditSale, invoiceSale, prepareInvoice, retryPendingVouchers } from "./vouchers";

/** Lo que cambia un test. En el sitio todo sale del entorno del servidor, leído en cada llamada. */
export interface InvoicingDeps {
  /** Por defecto, `readInvoicingSetup()`. */
  setup?: InvoicingSetup;
  /** Por defecto, el de la configuración (`issuerFor`): ARCA de verdad o el servidor falso de `local`. */
  issuer?: VoucherIssuer;
  /** El "ahora" del negocio, para las fechas de los comprobantes. Por defecto, el reloj. */
  now?: () => Date;
}

/** La facturación encendida: su configuración y su emisor. */
export interface ActiveInvoicing {
  config: InvoicingConfig;
  issuer: VoucherIssuer;
}

/** La venta de un resultado que la deja cobrada, y si además lleva la nota de crédito: un reembolso total. */
type Emission = { saleId: string; creditNote: boolean };

/** Los estados de una venta que devolvió la plata: al llegar a uno de ellos, la nota de crédito. */
const RETURNED_STATUSES: readonly SaleStatus[] = ["refunded", "cancelled"];

function clock(): Date {
  return new Date();
}

/** La configuración, si la facturación automática está encendida; si no, `null`. No carga el emisor. */
export function invoicingConfig(deps: Pick<InvoicingDeps, "setup"> = {}): InvoicingConfig | null {
  const setup = deps.setup ?? readInvoicingSetup();
  return setup.on ? setup.config : null;
}

/**
 * El emisor de `config`: el que pasó un test, o el de la configuración, que se carga recién acá (con el de verdad
 * viene arca-sdk). Tira si no carga: quien llama lo ataja, con la factura ya anotada.
 */
async function loadIssuer(db: Db, config: InvoicingConfig, deps: Pick<InvoicingDeps, "issuer">): Promise<VoucherIssuer | null> {
  if (deps.issuer) return deps.issuer;
  const { issuerFor } = await import("./issuer");
  return issuerFor({ on: true, config }, db);
}

/** La configuración y el emisor si la facturación automática está encendida; si no, `null`. */
export async function activeInvoicing(
  db: Db,
  deps: Pick<InvoicingDeps, "setup" | "issuer"> = {},
): Promise<ActiveInvoicing | null> {
  const config = invoicingConfig(deps);
  if (!config) return null;
  const issuer = await loadIssuer(db, config, deps);
  return issuer ? { config, issuer } : null;
}

/** ¿Pasar de `from` a `to` devuelve la plata? Es llegar a reembolsada o cancelada desde un estado que no lo era. */
export function returnsMoney(from: SaleStatus, to: SaleStatus): boolean {
  return !RETURNED_STATUSES.includes(from) && RETURNED_STATUSES.includes(to);
}

function emissionFor(outcome: ApplyOutcome): Emission | null {
  switch (outcome.kind) {
    case "sale-created":
      return { saleId: outcome.saleId, creditNote: outcome.status === "refunded" };
    case "sale-updated":
      return { saleId: outcome.saleId, creditNote: outcome.change === "refunded" };
    default:
      return null;
  }
}

/**
 * Lo que corresponde al resultado de aplicar un pago: anota la factura de la venta, reintenta los pendientes, la
 * pide y, con un reembolso total, pide la nota de crédito. Con la facturación apagada, o con un resultado que no
 * deja una venta cobrada, no toca la base. Nunca tira.
 */
export async function invoicingAfterPayment(db: Db, outcome: ApplyOutcome, deps: InvoicingDeps = {}): Promise<void> {
  const emission = emissionFor(outcome);
  if (!emission) return;
  try {
    const config = invoicingConfig(deps);
    if (!config) return;
    const now = deps.now ?? clock;
    await prepareInvoice(db, config, emission.saleId, now());
    const issuer = await loadIssuer(db, config, deps);
    if (!issuer) return;
    await retryPendingVouchers(db, issuer, config, now());
    await invoiceSale(db, issuer, config, emission.saleId, now());
    if (emission.creditNote) await creditSale(db, issuer, config, emission.saleId, {}, now());
  } catch (error) {
    console.error(`[facturación] no se pudo facturar después del pago (${errorName(error)}).`);
  }
}

/**
 * Después de que Tallami guarda una venta en el panel: si pasó a reembolsada o cancelada desde un estado que no lo
 * era, su nota de crédito por lo que falta anular de su factura electrónica. Una venta sin factura electrónica
 * autorizada no emite nada (si la factura está pendiente, la nota sale sola cuando se autorice). Nunca tira.
 */
export async function invoicingAfterSaleChange(
  db: Db,
  saleId: string,
  from: SaleStatus,
  to: SaleStatus,
  deps: InvoicingDeps = {},
): Promise<void> {
  if (!returnsMoney(from, to)) return;
  try {
    const active = await activeInvoicing(db, deps);
    if (!active) return;
    await creditSale(db, active.issuer, active.config, saleId, {}, (deps.now ?? clock)());
  } catch (error) {
    console.error(`[facturación] no se pudo emitir la nota de crédito de la venta ${saleId} (${errorName(error)}).`);
  }
}
