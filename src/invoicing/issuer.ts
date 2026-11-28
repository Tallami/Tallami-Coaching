// El emisor de comprobantes: lo que el dominio (`vouchers.ts`) le pide a ARCA, detrás de una interfaz con
// dos implementaciones: la de verdad (`arca-issuer.ts`, con arca-sdk) y una falsa para los e2e y el
// desarrollo (`fake-issuer.ts`, que le habla al servidor falso de esta máquina). `issuerFor` elige: la
// falsa solo con `ARCA_ENVIRONMENT=local` y una dirección de esta máquina; con homologación o producción,
// siempre la de verdad.
//
// Los errores que salen de un emisor son estos dos y ya vienen limpios: nunca traen el certificado, la
// clave, el token ni la firma (ver `cleanErrorText`), ni datos de alumnos (a ARCA no va ninguno).
//
// Este módulo y las dos implementaciones se importan entre sí (ellas usan los errores, él las arma): no
// hay ciclo en la práctica porque ninguno usa lo del otro al cargarse, solo dentro de sus funciones.

import type { Db } from "@/db/client";
import { ArcaIssuer } from "./arca-issuer";
import { isLoopbackUrl, type InvoicingSetup } from "./config";
import { FakeIssuer } from "./fake-issuer";
import type { VoucherKind } from "./policy";

export type { VoucherKind } from "./policy";

/** Lo que se le pide a ARCA. Días "AAAA-MM-DD" de Argentina; el importe, en centavos de peso. */
export interface VoucherRequest {
  kind: VoucherKind;
  /** El número esperado: el último autorizado + 1. */
  number: number;
  date: string;
  amountArsMinor: number;
  serviceFrom: string;
  serviceTo: string;
  paymentDue: string;
  /** La factura que anula una nota de crédito. */
  associated?: { kind: "invoice"; number: number; date: string };
}

/** Lo que ARCA autorizó: el número (el que ARCA asignó), el CAE y su vencimiento ("AAAA-MM-DD"). */
export interface AuthorizedVoucher {
  number: number;
  cae: string;
  caeDueOn: string;
}

/** Un comprobante que ARCA ya tiene autorizado. */
export interface FoundVoucher {
  number: number;
  date: string;
  amountArsMinor: number;
  cae: string;
  caeDueOn: string;
}

export interface VoucherIssuer {
  /** El último número autorizado de ese tipo en el punto de venta (0 si no hay ninguno). */
  lastNumber(kind: VoucherKind): Promise<number>;
  authorize(request: VoucherRequest): Promise<AuthorizedVoucher>;
  /** El comprobante autorizado con ese número, o `null` si ARCA no tiene ninguno. */
  find(kind: VoucherKind, number: number): Promise<FoundVoucher | null>;
}

/**
 * ARCA contestó que no: el comprobante no se autorizó (y no existe), o los datos ni siquiera salieron. Trae
 * los códigos de ARCA, si los hay, y su motivo.
 */
export class IssuerRejectedError extends Error {
  constructor(
    readonly codes: string[],
    message: string,
  ) {
    super(message);
    this.name = "IssuerRejectedError";
  }
}

/**
 * No se sabe qué pasó: ARCA no respondió, no dio acceso o contestó algo que no se pudo leer. Un pedido de
 * autorización con este error pudo haberse autorizado igual: el próximo intento lo busca antes de pedir otro.
 */
export class IssuerUnavailableError extends Error {
  constructor(message: string = "ARCA no respondió.") {
    super(message);
    this.name = "IssuerUnavailableError";
  }
}

/** Lo que se pone en lugar de un secreto. */
const HIDDEN = "[oculto]";
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
/** Una tira larga de base64 sin espacios (un token, una firma, un pedazo de certificado): ARCA no escribe así. */
const LONG_BASE64 = /[A-Za-z0-9+/=_-]{40,}/g;
/** Un secreto más corto que esto no se busca (un `""`, o un pedazo que taparía palabras sueltas). */
const MIN_SECRET_LENGTH = 8;
/** Cada línea de un secreto de este largo o más se tapa también suelta: así un pedazo de un PEM no pasa. */
const MIN_SECRET_LINE = 16;
const MAX_ERROR_TEXT = 500;

function secretPieces(secret: string): string[] {
  const lines = secret
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= MIN_SECRET_LINE);
  return secret.length >= MIN_SECRET_LENGTH ? [secret, ...lines] : lines;
}

/**
 * Un texto de error listo para guardar o mostrar: sin bloques PEM, sin ninguno de `secrets` (ni sus
 * líneas sueltas), sin tiras largas de base64, en una línea y de 500 caracteres como mucho.
 */
export function cleanErrorText(text: string, secrets: readonly string[] = []): string {
  let clean = text.replace(PEM_BLOCK, HIDDEN);
  for (const piece of secrets.flatMap(secretPieces)) clean = clean.replaceAll(piece, HIDDEN);
  return clean.replace(LONG_BASE64, HIDDEN).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
}

/** El emisor para esta configuración, o `null` si la facturación está apagada. */
export function issuerFor(setup: InvoicingSetup, db: Db): VoucherIssuer | null {
  if (!setup.on) return null;
  const { config } = setup;
  if (config.environment !== "local") return new ArcaIssuer(config, db);
  // `readInvoicingSetup` ya lo exige; se vuelve a mirar por si la configuración se armó a mano.
  if (config.fakeUrl === null || !isLoopbackUrl(config.fakeUrl)) return null;
  return new FakeIssuer(config.fakeUrl);
}
