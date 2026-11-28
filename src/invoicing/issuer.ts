// El emisor de comprobantes: lo que el dominio (`vouchers.ts`, `issuance.ts`) le pide a ARCA, detrás de una
// interfaz con dos implementaciones: la de verdad (`arca-issuer.ts`, con arca-sdk) y una falsa para los e2e y
// el desarrollo (`fake-issuer.ts`, que le habla al servidor falso de esta máquina). `issuerFor` elige: la
// falsa solo con `ARCA_ENVIRONMENT=local` y una dirección de esta máquina; con homologación o producción,
// siempre la de verdad.
//
// Los errores que salen de un emisor son los dos de `errors.ts` (exportados también desde acá) y ya vienen
// limpios: nunca traen el certificado, la clave, el token ni la firma, ni datos de alumnos (a ARCA no va
// ninguno). Las implementaciones toman los errores de `errors.ts`, no de acá: así no hay ciclo de imports.

import type { Db } from "@/db/client";
import { ArcaIssuer } from "./arca-issuer";
import { isLoopbackUrl, type InvoicingSetup } from "./config";
import { FakeIssuer } from "./fake-issuer";
import type { VoucherKind } from "./policy";

export { IssuerRejectedError, IssuerUnavailableError, cleanErrorText } from "./errors";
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
  /**
   * El comprobante autorizado con ese número, o `null` si ARCA dice que no tiene ninguno. Una respuesta
   * que no es clara (no autorizado, otro número) no es `null`: es `IssuerUnavailableError`.
   */
  find(kind: VoucherKind, number: number): Promise<FoundVoucher | null>;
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
