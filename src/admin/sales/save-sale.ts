// Guardar el formulario de venta, de punta a punta: validar, resolver el tipo
// de cambio y escribir. Lo usan las acciones de alta y de edición; vive acá y no
// en el archivo de acciones para poder probarlo con una base de prueba.
//
// Si una edición pasa la venta a reembolsada o cancelada, después de guardar sale
// la nota de crédito de su factura electrónica (`invoicingAfterSaleChange`): la
// acción la deja para después de responder, y nunca hace fallar el guardado.

import type { SaleStatus } from "@/admin/catalog";
import { rateUnavailableMessage, type SaleFormState } from "@/admin/sales/form-state";
import { readSaleForm } from "@/admin/sales/form-data";
import { resolveSaleRates } from "@/admin/sales/rates";
import {
  CustomerNotFoundError,
  SaleNotFoundError,
  createSale,
  getSale,
  updateSale,
  type SaleRow,
} from "@/admin/sales/repository";
import { saleFieldErrors, saleInputSchema } from "@/admin/sales/schema";
import type { Db } from "@/db/client";
import { invoicingAfterSaleChange, returnsMoney, type InvoicingDeps } from "@/invoicing/after-payment";

export type SaveSaleOutcome =
  | { saved: true; id: string }
  | { saved: false; state: SaleFormState };

export interface SaveSaleDeps {
  /** Corre una tarea después de responder: la acción pasa `after`. Sin él, la tarea se espera acá. */
  schedule?: (task: () => Promise<void>) => void;
  /** La facturación de la nota de crédito; por defecto, la del entorno del servidor. */
  invoicing?: InvoicingDeps;
}

const CHECK_FIELDS_MESSAGE = "Revisá los campos marcados.";
const SAVE_FAILED_MESSAGE = "No pudimos guardar la venta. Probá de nuevo en unos minutos.";

function rejected(state: Partial<SaleFormState>): SaveSaleOutcome {
  return { saved: false, state: { fieldErrors: {}, needsManualRate: false, ...state } };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Lo que sigue a una edición que devolvió la plata: la nota de crédito, programada para después de responder.
 * La venta ya quedó guardada: si ni programarla se puede, va al log y el guardado sigue valiendo (la nota sale
 * con el próximo reintento de la facturación).
 */
async function afterStatusChange(
  db: Db,
  saleId: string,
  from: SaleStatus,
  to: SaleStatus,
  deps: SaveSaleDeps,
): Promise<void> {
  if (!returnsMoney(from, to)) return;
  const task = () => invoicingAfterSaleChange(db, saleId, from, to, deps.invoicing);
  if (!deps.schedule) return task();
  try {
    deps.schedule(task);
  } catch (error) {
    console.error(`Panel: no se pudo programar la nota de crédito de la venta. ${errorName(error)}`);
  }
}

/**
 * Guarda la venta del formulario: una nueva, o la `saleId` si se está editando.
 * Si algo falla devuelve el estado que el formulario muestra (los errores por
 * campo, o la orden de pedir el tipo de cambio a mano); nunca guarda a medias.
 * Lo inesperado (la base no contesta) se registra en el log y se avisa sin detalles.
 */
export async function saveSale(
  db: Db,
  formData: FormData,
  saleId?: string,
  deps: SaveSaleDeps = {},
): Promise<SaveSaleOutcome> {
  const parsed = saleInputSchema.safeParse(readSaleForm(formData));
  if (!parsed.success) {
    return rejected({
      fieldErrors: saleFieldErrors(parsed.error),
      formError: CHECK_FIELDS_MESSAGE,
    });
  }
  const input = parsed.data;

  let previous: SaleRow | null = null;
  let id: string;
  try {
    // Solo `undefined` crea: un id vacío (`""`) es una edición de una venta que no existe.
    if (saleId !== undefined) {
      previous = await getSale(db, saleId);
      if (!previous) return rejected({ formError: new SaleNotFoundError().message });
    }

    const resolution = await resolveSaleRates(db, input, previous ? { previous } : {});
    if (!resolution.ok) {
      return rejected({
        fieldErrors: { rateMode: rateUnavailableMessage(input.currency) },
        needsManualRate: true,
      });
    }

    ({ id } =
      saleId === undefined
        ? await createSale(db, input, resolution.rates)
        : await updateSale(db, saleId, input, resolution.rates));
  } catch (error) {
    if (error instanceof CustomerNotFoundError) {
      return rejected({ fieldErrors: { customerId: error.message }, formError: CHECK_FIELDS_MESSAGE });
    }
    if (error instanceof SaleNotFoundError) {
      return rejected({ formError: error.message });
    }
    console.error("Panel: no se pudo guardar la venta.", error);
    return rejected({ formError: SAVE_FAILED_MESSAGE });
  }

  if (previous) await afterStatusChange(db, id, previous.status, input.status, deps);
  return { saved: true, id };
}
