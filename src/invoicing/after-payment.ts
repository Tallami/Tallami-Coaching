// La facturación que sigue a un cobro y a un cambio de estado de una venta: la Factura C de cada venta que nace
// de un pedido de Mercado Pago y la Nota de Crédito C cuando se devuelve la plata. La programan, con el mismo
// `after` que los emails, el aviso de Mercado Pago (`src/payments/webhook.ts`) y el respaldo al volver al portal
// (`src/payments/checkout.ts`); y el guardado de una venta en el panel (`src/admin/sales/save-sale.ts`). Corre
// siempre después de responder: nunca dentro de la transacción del aviso, nunca antes de que la venta exista.
//
// Qué emite cada resultado de `applyProviderPayment`:
// - una venta nueva (`sale-created`), cobrada o ya reembolsada: su factura. Si llegó reembolsada, la nota de
//   crédito por el total sale sola apenas la factura queda autorizada (`vouchers.ts`);
// - un reembolso total (`sale-updated` con `refunded`): la nota de crédito por el total;
// - lo demás (un reembolso parcial, un contracargo, una mediación, un pago que no coincide, un aviso sin nada
//   nuevo): nada desde acá.
//
// Antes del comprobante nuevo se reintentan los pendientes, los más viejos primero: así cada uno sale con la
// fecha de su cobro (ARCA no acepta fechas para atrás en un mismo tipo). Una venta, una factura: todo pasa por
// las funciones de `vouchers.ts`, que se turnan y no emiten dos veces.
//
// Nunca tira: una falla de ARCA o de la base deja el comprobante pendiente, con el motivo, y lo emite el próximo
// pago, la tarea diaria (`daily.ts`) o el panel. Los logs llevan el tipo de error y, como mucho, ids internos.

import type { SaleStatus } from "@/admin/catalog";
import type { Db } from "@/db/client";
import type { ApplyOutcome } from "@/payments/apply";
import { readInvoicingSetup, type InvoicingConfig, type InvoicingSetup } from "./config";
import { issuerFor, type VoucherIssuer } from "./issuer";
import { creditSale, invoiceSale, retryPendingVouchers } from "./vouchers";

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

/** Lo que hay que emitir por un resultado: la factura de una venta nueva o la nota de crédito de un reembolso. */
type Emission = { kind: "invoice" | "credit-note"; saleId: string };

/** Los estados de una venta que devolvió la plata: al pasar a uno de ellos, la nota de crédito. */
const RETURNED_STATUSES: readonly SaleStatus[] = ["refunded", "cancelled"];

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function clock(): Date {
  return new Date();
}

/** La configuración y el emisor si la facturación automática está encendida; si no, `null`. */
export function activeInvoicing(db: Db, deps: Pick<InvoicingDeps, "setup" | "issuer"> = {}): ActiveInvoicing | null {
  const setup = deps.setup ?? readInvoicingSetup();
  if (!setup.on) return null;
  const issuer = deps.issuer ?? issuerFor(setup, db);
  return issuer ? { config: setup.config, issuer } : null;
}

/** ¿Pasar de `from` a `to` devuelve la plata? Es llegar a reembolsada o cancelada desde otro estado. */
export function returnsMoney(from: SaleStatus, to: SaleStatus): boolean {
  return from !== to && RETURNED_STATUSES.includes(to);
}

function emissionFor(outcome: ApplyOutcome): Emission | null {
  if (outcome.kind === "sale-created") return { kind: "invoice", saleId: outcome.saleId };
  if (outcome.kind === "sale-updated" && outcome.change === "refunded") {
    return { kind: "credit-note", saleId: outcome.saleId };
  }
  return null;
}

/**
 * Emite lo que corresponde al resultado de aplicar un pago: la factura de una venta nueva o la nota de crédito
 * de un reembolso total, después de reintentar los pendientes. Con la facturación apagada, o con un resultado
 * que no emite nada, no toca la base. Nunca tira.
 */
export async function invoicingAfterPayment(db: Db, outcome: ApplyOutcome, deps: InvoicingDeps = {}): Promise<void> {
  const emission = emissionFor(outcome);
  if (!emission) return;
  try {
    const active = activeInvoicing(db, deps);
    if (!active) return;
    const { config, issuer } = active;
    const now = deps.now ?? clock;
    await retryPendingVouchers(db, issuer, config, now());
    if (emission.kind === "invoice") await invoiceSale(db, issuer, config, emission.saleId, now());
    else await creditSale(db, issuer, config, emission.saleId, {}, now());
  } catch (error) {
    console.error(`[facturación] no se pudo facturar después del pago (${errorName(error)}).`);
  }
}

/**
 * Después de que Tallami guarda una venta en el panel: si pasó a reembolsada o cancelada, su nota de crédito por
 * lo que falta anular de su factura electrónica. Una venta sin factura electrónica autorizada no emite nada (si
 * la factura está pendiente, la nota sale sola cuando se autorice). Nunca tira.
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
    const active = activeInvoicing(db, deps);
    if (!active) return;
    await creditSale(db, active.issuer, active.config, saleId, {}, (deps.now ?? clock)());
  } catch (error) {
    console.error(`[facturación] no se pudo emitir la nota de crédito de la venta ${saleId} (${errorName(error)}).`);
  }
}
