"use server";

import { requireAdmin } from "@/admin/auth/require-admin";
import {
  dismissCreditNote,
  invoicingOffMessage,
  issueAllManualInvoices,
  issueCreditNote,
  issueManualInvoice,
  issueSaleCreditNote,
  retryAllVouchers,
  retryOneVoucher,
  shareVoucher,
  type Emitter,
  type PanelOutcome,
} from "@/admin/billing/voucher-actions";
import { getDb, type Db } from "@/db/client";
import { activeInvoicing } from "@/invoicing/after-payment";
import { readInvoicingSetup } from "@/invoicing/config";
import { errorName } from "@/lib/error-name";

// Las acciones del panel sobre los comprobantes electrónicos. Cada una empieza verificando la sesión; las que
// hablan con ARCA usan la configuración de ahora (nunca la que mande el navegador). Con la facturación apagada
// devuelven el aviso de qué falta: nada tira un error sin atajar hacia la pantalla. Lo que devuelven es el aviso
// que muestra el panel (`PanelOutcome`). El emisor de ARCA se carga recién cuando una acción lo necesita
// (`activeInvoicing`), como en el aviso de pago.

const FAILED_MESSAGE = "No pudimos completarlo. Probá de nuevo en unos minutos.";

/** Corre `run` con la facturación encendida; si está apagada, dice qué falta. */
async function withEmitter(run: (db: Db, emitter: Emitter) => Promise<PanelOutcome>): Promise<PanelOutcome> {
  const setup = readInvoicingSetup();
  if (!setup.on) return { tone: "error", message: invoicingOffMessage(setup) };
  try {
    const db = await getDb();
    const emitter = await activeInvoicing(db, { setup });
    if (emitter === null) return { tone: "error", message: FAILED_MESSAGE };
    return await run(db, emitter);
  } catch (error) {
    console.error(`[facturación] falló una acción del panel (${errorName(error)}).`);
    return { tone: "error", message: FAILED_MESSAGE };
  }
}

/** El número entero que el formulario mandó en `name`, o `undefined` si falta o no es un número. */
function whole(formData: FormData, name: string): number | undefined {
  const value = formData.get(name);
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) return undefined;
  return Number(value);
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

/**
 * "Emitir nota de crédito" de una venta con un reembolso parcial o un contracargo. El formulario manda el monto en
 * pesos (`amount`) y lo que anulaban las notas de esa factura cuando se dibujó (`credited`, en centavos): si ya
 * cambió, no se emite nada.
 */
export async function issueCreditNoteAction(saleId: string, formData: FormData): Promise<PanelOutcome> {
  await requireAdmin();
  const amount = formData.get("amount");
  const credited = whole(formData, "credited");
  return withEmitter((db, emitter) =>
    issueCreditNote(db, emitter, saleId, typeof amount === "string" ? amount : "", credited),
  );
}

/**
 * "Emitir nota de crédito" de la ficha de una venta: por el monto en pesos que escribió Tallami (`amount`, obligatorio),
 * hasta lo que queda por anular de su factura. `credited` es lo que anulaban las notas de esa factura cuando se dibujó
 * el formulario, en centavos, e `invoiceId` la factura que mostraba: si alguno ya cambió, no se emite nada.
 */
export async function issueSaleCreditNoteAction(saleId: string, formData: FormData): Promise<PanelOutcome> {
  await requireAdmin();
  const amount = formData.get("amount");
  const invoiceId = formData.get("invoiceId");
  const credited = whole(formData, "credited");
  return withEmitter((db, emitter) =>
    issueSaleCreditNote(
      db,
      emitter,
      saleId,
      typeof amount === "string" ? amount : "",
      credited,
      typeof invoiceId === "string" ? invoiceId : undefined,
    ),
  );
}

/** "No requiere nota de crédito": saca la venta de la lista de notas de crédito por emitir. */
export async function dismissCreditNoteAction(saleId: string): Promise<PanelOutcome> {
  await requireAdmin();
  return withEmitter((db, emitter) => dismissCreditNote(db, emitter, saleId));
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
