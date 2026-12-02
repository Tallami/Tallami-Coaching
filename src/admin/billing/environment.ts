// En qué ambiente de ARCA están hoy las facturas electrónicas del panel: el de la configuración de ahora o, con
// la facturación apagada, producción (lo único que de verdad está en ARCA). Lo usan las reglas que no dejan
// marcar ni deshacer a mano una venta con su factura electrónica.

import { readInvoicingSetup, type InvoicingSetup } from "@/invoicing/config";
import type { ArcaEnvironment } from "@/invoicing/policy";

export function currentEnvironment(setup: InvoicingSetup = readInvoicingSetup()): ArcaEnvironment {
  return setup.on ? setup.config.environment : "produccion";
}
