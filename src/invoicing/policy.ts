// Las reglas de la facturación electrónica, una sola vez: los códigos de ARCA, los plazos y las listas
// cerradas. Los leen el esquema de la base (restricciones), la configuración, los emisores y el dominio
// (`vouchers.ts`). No importa nada: el esquema de la base (`src/db/schema.ts`) importa este módulo, así
// que un import de más acá abriría un ciclo.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Qué es un comprobante: la factura de una venta o una nota de crédito que la anula (toda o una parte). */
export const VOUCHER_KINDS = ["invoice", "credit_note"] as const;
export type VoucherKind = (typeof VOUCHER_KINDS)[number];

/** `pending`: todavía sin CAE (sin pedir, con error o cortado a mitad de camino); `authorized`: ARCA le dio el CAE. */
export const VOUCHER_STATUSES = ["pending", "authorized"] as const;
export type VoucherStatus = (typeof VOUCHER_STATUSES)[number];

/** Dónde se piden los comprobantes: ARCA de prueba, ARCA de verdad o el servidor falso de esta máquina (tests). */
export const ARCA_ENVIRONMENTS = ["homologacion", "produccion", "local"] as const;
export type ArcaEnvironment = (typeof ARCA_ENVIRONMENTS)[number];

/** El código de ARCA de cada comprobante (`CbteTipo`): Factura C = 11, Nota de Crédito C = 13. */
export const VOUCHER_TYPE_CODES = { invoice: 11, credit_note: 13 } as const satisfies Record<VoucherKind, number>;

/** Concepto "Servicios" (`Concepto` = 2): lleva las fechas del servicio y la del vencimiento del pago. */
export const SERVICES_CONCEPT = 2;

/** El receptor "Consumidor Final" sin documento: tipo 99, número 0. */
export const FINAL_CONSUMER_DOC_TYPE = 99;
export const FINAL_CONSUMER_DOC_NUMBER = "0";

/** Condición frente al IVA "Consumidor Final" (`CondicionIVAReceptorId` = 5): obligatoria desde el 1/12/2026. */
export const FINAL_CONSUMER_VAT_CONDITION = 5;

/**
 * Días corridos que la fecha de un comprobante de servicios puede estar antes del día en que se pide
 * (RG 4291, art. 9). Una factura que se emite más tarde va con la fecha del día y queda "fuera de término".
 */
export const SERVICE_DATE_MARGIN_DAYS = 10;

/** Lo que dura un ticket de acceso de ARCA (WSAA). */
export const ACCESS_TICKET_MS = 12 * HOUR_MS;

/** El turno de emisión vence a los 2 minutos si quien lo tomó no lo suelta (un proceso que se cortó). */
export const ISSUANCE_TURN_MS = 2 * MINUTE_MS;
