"use server";

import { requireAdmin } from "@/admin/auth/require-admin";
import {
  invoicingOffMessage,
  issueAllManualInvoices,
  issueCreditNote,
  issueManualInvoice,
  retryAllVouchers,
  retryOneVoucher,
  shareVoucher,
  type Emitter,
  type PanelOutcome,
} from "@/admin/billing/voucher-actions";
import { getDb, type Db } from "@/db/client";
import { readInvoicingSetup } from "@/invoicing/config";
import { issuerFor } from "@/invoicing/issuer";

// Las acciones del panel sobre los comprobantes electrónicos. Cada una empieza verificando la sesión; las que
// hablan con ARCA usan la configuración de ahora (nunca la que mande el navegador). Con la facturación apagada
// devuelven el aviso de qué falta: nada tira un error sin atajar hacia la pantalla. Lo que devuelven es el aviso
// que muestra el panel (`PanelOutcome`).

const FAILED_MESSAGE = "No pudimos completarlo. Probá de nuevo en unos minutos.";

/** El tipo del error, sin su texto: puede traer datos que no van al log. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Corre `run` con la facturación encendida; si está apagada, dice qué falta. */
async function withEmitter(run: (db: Db, emitter: Emitter) => Promise<PanelOutcome>): Promise<PanelOutcome> {
  const setup = readInvoicingSetup();
  if (!setup.on) return { tone: "error", message: invoicingOffMessage(setup.missing) };
  try {
    const db = await getDb();
    const issuer = issuerFor(setup, db);
    if (issuer === null) return { tone: "error", message: FAILED_MESSAGE };
    return await run(db, { config: setup.config, issuer });
  } catch (error) {
    console.error(`[facturación] falló una acción del panel (${errorName(error)}).`);
    return { tone: "error", message: FAILED_MESSAGE };
  }
}

/** "Reintentar" de un comprobante pendiente. */
export async function retryVoucherAction(voucherId: string): Promise<PanelOutcome> {
  await requireAdmin();
  return withEmitter((db, emitter) => retryOneVoucher(db, emitter, voucherId));
}

/** "Reintentar pendientes" del estado. */
export async function retryAllVouchersAction(): Promise<PanelOutcome> {
  await requireAdmin();
  return withEmitter((db, emitter) => retryAllVouchers(db, emitter));
}

/** "Emitir factura C" de una venta cargada a mano o sin comprobante. */
export async function issueManualInvoiceAction(saleId: string): Promise<PanelOutcome> {
  await requireAdmin();
  return withEmitter((db, emitter) => issueManualInvoice(db, emitter, saleId));
}

/** "Emitir todas": las facturas C que se pueden, de a una y hasta un tope por clic. */
export async function issueAllManualInvoicesAction(): Promise<PanelOutcome> {
  await requireAdmin();
  return withEmitter((db, emitter) => issueAllManualInvoices(db, emitter));
}

/** "Emitir nota de crédito" de una venta con un reembolso parcial o un contracargo; el monto (`amount`) va en pesos. */
export async function issueCreditNoteAction(saleId: string, formData: FormData): Promise<PanelOutcome> {
  await requireAdmin();
  const amount = formData.get("amount");
  return withEmitter((db, emitter) => issueCreditNote(db, emitter, saleId, typeof amount === "string" ? amount : ""));
}

/** "Compartir en su portal" y "Dejar de compartir" de un comprobante autorizado. */
export async function shareVoucherAction(voucherId: string, shared: boolean): Promise<PanelOutcome> {
  await requireAdmin();
  try {
    return await shareVoucher(await getDb(), voucherId, shared === true);
  } catch (error) {
    console.error(`[facturación] no se pudo compartir un comprobante (${errorName(error)}).`);
    return { tone: "error", message: FAILED_MESSAGE };
  }
}
