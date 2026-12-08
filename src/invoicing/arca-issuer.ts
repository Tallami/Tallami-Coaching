// El emisor de verdad: pide cada comprobante a ARCA con arca-sdk 3.0.0 (versión fijada). Lo que usa de
// la librería:
//
// - `WsaaService` con `storage` (`tickets.ts`): el ticket de acceso se guarda en `arca_tickets` y la
//   librería lo reusa hasta que vence (12 horas); después pide otro.
// - `WsfeService.issueInvoiceC({ total, … })` e `issueCreditNoteC({ items, associatedInvoices, … })`:
//   concepto Servicios con sus fechas (AAAAMMDD), receptor Consumidor Final sin documento (tipo 99, número
//   "0") con condición de IVA 5, importe en pesos. La librería no deja pasar el número: le pide a ARCA el
//   último autorizado + 1 justo antes de emitir. Como las emisiones van de a una (el turno de
//   `issuance.ts`) y nadie más emite en este punto de venta, es el número esperado; si ARCA autorizara
//   otro, se devuelve el que autorizó, que es el comprobante que existe. Lo que reciben esos dos métodos lo
//   arman `invoiceCParams` y `creditNoteCParams`, que usa también `npm run arca:probar` (la misma forma).
// - `getNextInvoiceNumber` (FECompUltimoAutorizado + 1) para `lastNumber`. Es el método con el que la
//   librería numera por dentro: en sus tipos figura como `private`, pero en JavaScript es un método común.
//   Un test sobre la librería de verdad falla si una versión nueva lo saca.
// - `getInvoice` (FECompConsultar) para `find`: el error 602 de ARCA es "no existe". Una respuesta que no es
//   un comprobante autorizado con el número pedido no es "no existe": es ARCA sin una respuesta clara.
//
// Los errores de la librería pueden traer el certificado, la clave, el token o la firma, en el mensaje o
// en `details`. De ellos se usa el nombre de la clase y, si ARCA contestó, sus códigos y sus mensajes; de
// una validación de la propia librería, su motivo (un texto fijo). Todo pasa limpio (`cleanErrorText`).
// Los errores de la infraestructura de ARCA (500, 501, 502) son "ARCA no respondió", no un rechazo.

import {
  WsaaService,
  WsfeService,
  type CAEResponse,
  type Environment,
  type InvoiceDetails,
  type LoginTicket,
  type TaxIdType,
} from "arca-sdk";
import type { Db } from "@/db/client";
import type { InvoicingConfig } from "./config";
import { IssuerRejectedError, IssuerUnavailableError, cleanErrorText } from "./errors";
import type { AuthorizedVoucher, FoundVoucher, VoucherIssuer, VoucherKind, VoucherRequest } from "./issuer";
import {
  ARCA_INFRASTRUCTURE_ERROR_CODES,
  ARCA_SERVICE,
  FINAL_CONSUMER_DOC_NUMBER,
  FINAL_CONSUMER_DOC_TYPE,
  FINAL_CONSUMER_VAT_CONDITION,
  SERVICES_CONCEPT,
  VOUCHER_TYPE_CODES,
} from "./policy";
import { arcaTicketStorage } from "./tickets";

/** Lo que contesta ARCA a la consulta de un comprobante que no tiene: "no existen datos". */
const NOT_FOUND_CODE = "602";
const CENTS_PER_PESO = 100;
const ARCA_DAY = /^(\d{4})(\d{2})(\d{2})$/;
const ARCA_CODE = /^\d{1,6}$/;
const CAE = /^\d{1,20}$/;
/** El ítem que la librería pide en una nota de crédito: a ARCA no le llega (un comprobante C no lleva ítems). */
const CREDIT_NOTE_ITEM = "Anulación de la factura asociada";

const FINAL_CONSUMER = {
  docType: FINAL_CONSUMER_DOC_TYPE as TaxIdType,
  docNumber: FINAL_CONSUMER_DOC_NUMBER,
  vatCondition: FINAL_CONSUMER_VAT_CONDITION,
};

/** El método con el que la librería numera: privado en sus tipos, común en JavaScript. */
interface NextNumberAccess {
  getNextInvoiceNumber(type: number): Promise<number>;
}

/** Lo que se lee de un error de la librería: lo trata como un dato de afuera, sin confiar en su forma. */
interface ArcaFailure {
  name: string;
  code?: unknown;
  details?: unknown;
  observations?: unknown;
  observationDetails?: unknown;
}

interface ArcaReason {
  code: string | null;
  message: string;
}

/** "2026-11-13" → "20261113". */
function toArcaDay(day: string): string {
  return day.replaceAll("-", "");
}

/** "20261113" → "2026-11-13", o `null` si no es un día AAAAMMDD. */
function fromArcaDay(value: unknown): string | null {
  const match = ARCA_DAY.exec(String(value));
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function pesos(amountArsMinor: number): number {
  return amountArsMinor / CENTS_PER_PESO;
}

function codeOf(value: unknown): string | null {
  const text = String(value);
  return ARCA_CODE.test(text) ? text : null;
}

function arcaFailure(error: unknown): ArcaFailure | null {
  return error instanceof Error && error.name.startsWith("Arca") ? (error as ArcaFailure) : null;
}

/** Un pedido como lo recibe la librería: sin el número, que ella le pide a ARCA justo antes de emitir. */
export type ArcaVoucherRequest = Omit<VoucherRequest, "number">;

/** Lo común de una Factura C y una Nota de Crédito C: Consumidor Final, concepto Servicios y sus fechas (AAAAMMDD). */
function commonParams(request: ArcaVoucherRequest) {
  return {
    buyer: FINAL_CONSUMER,
    concept: SERVICES_CONCEPT,
    date: toArcaDay(request.date),
    serviceDates: {
      startDate: toArcaDay(request.serviceFrom),
      endDate: toArcaDay(request.serviceTo),
      dueDate: toArcaDay(request.paymentDue),
    },
  };
}

/** Lo que recibe `issueInvoiceC` para una Factura C: el total en pesos. Lo usan el emisor y `npm run arca:probar`. */
export function invoiceCParams(request: ArcaVoucherRequest) {
  return { total: pesos(request.amountArsMinor), ...commonParams(request) };
}

/**
 * Lo que recibe `issueCreditNoteC` para una Nota de Crédito C: un ítem por el total (a ARCA no le llega) y su Factura
 * C asociada, del punto de venta `pointOfSale`, con su número y su fecha, sin CUIT. Lo usan el emisor y
 * `npm run arca:probar`, que así prueba en homologación la misma forma que manda el sitio.
 */
export function creditNoteCParams(request: ArcaVoucherRequest, pointOfSale: number) {
  if (!request.associated) {
    throw new IssuerRejectedError([], "Una nota de crédito necesita su factura asociada.");
  }
  return {
    items: [{ description: CREDIT_NOTE_ITEM, quantity: 1, unitPrice: pesos(request.amountArsMinor) }],
    associatedInvoices: [
      {
        type: VOUCHER_TYPE_CODES.invoice,
        pointOfSale,
        invoiceNumber: request.associated.number,
        date: toArcaDay(request.associated.date),
      },
    ],
    ...commonParams(request),
  };
}

/** Los motivos de un rechazo (`Resultado = 'R'`): las observaciones de ARCA, con su código si lo tienen. */
function rejectionReasons(failure: ArcaFailure): ArcaReason[] {
  const { observationDetails, observations } = failure;
  const source =
    Array.isArray(observationDetails) && observationDetails.length > 0
      ? observationDetails
      : Array.isArray(observations)
        ? observations.map((message: unknown) => ({ message }))
        : [];
  return source.map((entry: unknown) => {
    const { code, message } = (entry ?? {}) as { code?: unknown; message?: unknown };
    return { code: codeOf(code), message: typeof message === "string" ? message : "" };
  });
}

/** Los errores de una respuesta de ARCA (`Errors`: `{ Err: {...} }` o `{ Err: [...] }`). */
function answerErrors(failure: ArcaFailure): ArcaReason[] {
  if (failure.name !== "ArcaError" || failure.code !== "ARCA_ERROR") return [];
  const err = (failure.details as { Err?: unknown } | null | undefined)?.Err;
  const list: unknown[] = Array.isArray(err) ? err : err ? [err] : [];
  return list.map((entry) => {
    const { Code, Msg } = (entry ?? {}) as { Code?: unknown; Msg?: unknown };
    return { code: codeOf(Code), message: typeof Msg === "string" ? Msg : "" };
  });
}

function isNotFound(error: unknown): boolean {
  const failure = arcaFailure(error);
  return failure !== null && answerErrors(failure).some((reason) => reason.code === NOT_FOUND_CODE);
}

export class ArcaIssuer implements VoucherIssuer {
  private readonly environment: Environment;
  private wsaa: WsaaService | null = null;
  /** El último ticket: también se tapa si una respuesta lo trae. */
  private ticket: LoginTicket | null = null;

  constructor(
    private readonly config: InvoicingConfig,
    private readonly db: Db,
  ) {
    if (config.environment === "local") {
      throw new Error("El emisor de ARCA no se usa con el ambiente local: ese es el del emisor falso.");
    }
    this.environment = config.environment;
  }

  async lastNumber(kind: VoucherKind): Promise<number> {
    try {
      const wsfe = (await this.service()) as unknown as NextNumberAccess;
      const next = await wsfe.getNextInvoiceNumber(VOUCHER_TYPE_CODES[kind]);
      if (!Number.isSafeInteger(next) || next < 1) {
        throw new IssuerUnavailableError("ARCA devolvió un último número que no se pudo leer.");
      }
      return next - 1;
    } catch (error) {
      throw this.translate(error);
    }
  }

  async authorize(request: VoucherRequest): Promise<AuthorizedVoucher> {
    try {
      const wsfe = await this.service();
      const response =
        request.kind === "invoice"
          ? await wsfe.issueInvoiceC(invoiceCParams(request))
          : await wsfe.issueCreditNoteC(creditNoteCParams(request, this.config.pointOfSale));
      return authorizedFrom(response);
    } catch (error) {
      throw this.translate(error);
    }
  }

  async find(kind: VoucherKind, number: number): Promise<FoundVoucher | null> {
    try {
      const wsfe = await this.service();
      return foundFrom(await wsfe.getInvoice(VOUCHER_TYPE_CODES[kind], number), number);
    } catch (error) {
      if (isNotFound(error)) return null;
      const translated = this.translate(error);
      // Una búsqueda que no se pudo hacer nunca es "no existe": quien la pidió no tiene que emitir otro.
      if (translated instanceof IssuerUnavailableError) throw translated;
      const codes = translated.codes.length > 0 ? ` (${translated.codes.join(", ")})` : "";
      throw new IssuerUnavailableError(`ARCA no pudo buscar el comprobante${codes}: ${translated.message}`);
    }
  }

  /** El servicio de facturación con un ticket vigente: el guardado o uno nuevo. */
  private async service(): Promise<WsfeService> {
    const { cuit, pointOfSale } = this.config;
    this.wsaa ??= new WsaaService({
      environment: this.environment,
      cuit,
      cert: this.config.certPem,
      key: this.config.keyPem,
      service: ARCA_SERVICE,
      storage: arcaTicketStorage(this.db),
    });
    this.ticket = await this.wsaa.login();
    return new WsfeService({ environment: this.environment, cuit, ticket: this.ticket, pointOfSale });
  }

  /** Los textos que nunca pueden salir de acá. */
  private secrets(): string[] {
    return [this.config.certPem, this.config.keyPem, this.ticket?.token ?? "", this.ticket?.sign ?? ""];
  }

  private describe(reasons: ArcaReason[], fallback: string): string {
    const messages = reasons.map((reason) => cleanErrorText(reason.message, this.secrets())).filter(Boolean);
    return messages.length > 0 ? messages.join("; ") : fallback;
  }

  /** Un error de la librería como uno de los dos del emisor, con solo lo que se puede mostrar. */
  private translate(error: unknown): IssuerRejectedError | IssuerUnavailableError {
    if (error instanceof IssuerRejectedError || error instanceof IssuerUnavailableError) return error;
    const failure = arcaFailure(error);
    const name = error instanceof Error ? error.name : typeof error;
    switch (failure?.name) {
      case "ArcaRejectionError": {
        const reasons = rejectionReasons(failure);
        return new IssuerRejectedError(codesOf(reasons), this.describe(reasons, "ARCA no dijo el motivo."));
      }
      case "ArcaError": {
        const reasons = answerErrors(failure);
        if (reasons.length === 0) {
          return new IssuerUnavailableError(`ARCA contestó algo que no se pudo leer (${name}).`);
        }
        const codes = codesOf(reasons);
        const detail = this.describe(reasons, "ARCA no dijo el motivo.");
        // Un error de su infraestructura no dice nada del comprobante: se reintenta, buscándolo antes.
        if (codes.some((code) => ARCA_INFRASTRUCTURE_ERROR_CODES.includes(code))) {
          return new IssuerUnavailableError(`ARCA tuvo un problema propio (${codes.join(", ")}): ${detail}`);
        }
        return new IssuerRejectedError(codes, detail);
      }
      case "ArcaValidationError": {
        // El motivo es un texto fijo de la librería (sus validaciones antes de salir a la red), limpio igual.
        const reason = cleanErrorText((error as Error).message, this.secrets());
        return new IssuerRejectedError([], `arca-sdk no aceptó los datos y no los envió: ${reason}`);
      }
      case "ArcaAuthError":
        return new IssuerUnavailableError(
          "ARCA no dio el acceso (ArcaAuthError): revisá el certificado, la clave y la autorización de wsfe.",
        );
      case "ArcaNetworkError":
        return new IssuerUnavailableError("ARCA no respondió (ArcaNetworkError).");
      default:
        return new IssuerUnavailableError(`La respuesta de ARCA no se pudo leer (${name}).`);
    }
  }
}

function codesOf(reasons: ArcaReason[]): string[] {
  return reasons.flatMap((reason) => (reason.code === null ? [] : [reason.code]));
}

function authorizedFrom(response: CAEResponse): AuthorizedVoucher {
  const number = Number(response.invoiceNumber);
  const cae = String(response.cae);
  const caeDueOn = fromArcaDay(response.caeExpiry);
  if (!Number.isSafeInteger(number) || number < 1 || !CAE.test(cae) || caeDueOn === null) {
    // Puede haberse autorizado: el próximo intento lo busca antes de pedir otro.
    throw new IssuerUnavailableError("ARCA contestó la autorización, pero su respuesta no se pudo leer.");
  }
  return { number, cae, caeDueOn };
}

/**
 * El comprobante que contestó ARCA a la búsqueda del número `asked`. Si no es uno autorizado con ese número,
 * la respuesta no es clara: no se toma como "no existe", que dejaría pedirlo de nuevo.
 */
function foundFrom(details: InvoiceDetails, asked: number): FoundVoucher {
  const date = fromArcaDay(details.date);
  const caeDueOn = fromArcaDay(details.caeExpiry);
  const amountArsMinor = Math.round(Number(details.total) * CENTS_PER_PESO);
  const cae = String(details.cae);
  const isReadable =
    details.result === "A" &&
    Number(details.invoiceNumber) === asked &&
    date !== null &&
    caeDueOn !== null &&
    Number.isSafeInteger(amountArsMinor) &&
    CAE.test(cae);
  if (!isReadable) throw new IssuerUnavailableError("ARCA contestó la búsqueda sin una respuesta clara.");
  return { number: asked, date, amountArsMinor, cae, caeDueOn };
}
