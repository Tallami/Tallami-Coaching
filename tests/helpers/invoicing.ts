// Lo que comparten los tests de la facturación electrónica: una configuración de prueba, un
// certificado y una clave falsos (con el encabezado armado en tiempo de ejecución, para que ningún
// buscador de secretos los tome por claves de verdad), una venta cobrada por Mercado Pago y un emisor
// en memoria que numera como ARCA, puede fallar a pedido y recuerda lo que autorizó.

import type { Db } from "@/db/client";
import type { InvoicingConfig } from "@/invoicing/config";
import {
  IssuerUnavailableError,
  type AuthorizedVoucher,
  type FoundVoucher,
  type VoucherIssuer,
  type VoucherKind,
  type VoucherRequest,
} from "@/invoicing/issuer";
import { insertTestCustomer, insertTestSale } from "./portal";

/** Un bloque PEM con su encabezado, armado acá para que el texto completo no figure en el código. */
function pem(label: string, lines: string[]): string {
  const dashes = "-----";
  return [`${dashes}BEGIN ${label}${dashes}`, ...lines, `${dashes}END ${label}${dashes}`].join("\n");
}

/** Un certificado falso con forma de PEM: sus líneas son texto de prueba en base64, no un certificado. */
export const TEST_CERT_PEM = pem("CERTIFICATE", [
  "Y2VydGlmaWNhZG8tZmFsc28tZGUtcHJ1ZWJhLXBhcmEtbG9zLXRlc3RzLWRlLWZh",
  "Y3R1cmFjaW9uLWVsZWN0cm9uaWNhLWRlLXRhbGxhbWktY29hY2hpbmctbm8tc2ly",
]);

/** Una clave privada falsa con forma de PEM, por lo mismo. */
export const TEST_KEY_PEM = pem("PRIVATE KEY", [
  "Y2xhdmUtcHJpdmFkYS1mYWxzYS1kZS1wcnVlYmEtc29sby1wYXJhLWxvcy10ZXN0",
  "cy1zaS1hcGFyZWNlLWVuLXVuLWxvZy1lbC10ZXN0LWZhbGxhLWRlLWlubWVkaWF0",
]);

/** Las líneas de un PEM sin su encabezado: ninguna puede aparecer suelta en un log ni en un error. */
export function pemBodyLines(value: string): string[] {
  return value.split("\n").filter((line) => !line.startsWith("-----"));
}

/** La configuración de los tests de dominio: homologación, punto de venta 5. */
export const TEST_INVOICING_CONFIG: InvoicingConfig = {
  environment: "homologacion",
  cuit: "20111111112",
  pointOfSale: 5,
  certPem: TEST_CERT_PEM,
  keyPem: TEST_KEY_PEM,
  fakeUrl: null,
  issuer: {
    name: "Emisor de Prueba",
    cuit: "20111111112",
    address: "Calle Falsa 123, CABA",
    grossIncomeId: "901-111111-2",
    activityStart: "2024-03-01",
  },
};

/** El nombre del alumno de las ventas de prueba: no puede aparecer en ningún error guardado. */
export const TEST_STUDENT_NAME = "Lucía Alumna Reservada";

/**
 * Una venta cobrada por Mercado Pago, en pesos: $67.500,00 el 13 de noviembre. `overrides` cambia
 * lo que cada test prueba. Devuelve el id de la venta.
 */
export async function insertCollectedSale(
  db: Db,
  overrides: Parameters<typeof insertTestSale>[2] = {},
): Promise<string> {
  const customerId = await insertTestCustomer(db, TEST_STUDENT_NAME);
  return insertTestSale(db, customerId, {
    item: "vodRecorded",
    currency: "ARS",
    amountMinor: 6_750_000,
    arsPerUnit: "1.0000",
    amountArsMinor: 6_750_000,
    amountUsdMinor: 4500,
    paymentMethod: "mercadopago",
    source: "mercadopago",
    status: "paid",
    paidOn: "2026-11-13",
    ...overrides,
  });
}

/** Una promesa que el test resuelve cuando quiere. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function voucherKey(kind: VoucherKind, number: number): string {
  return `${kind}:${number}`;
}

/** Diez días después de `day` ("AAAA-MM-DD"): el vencimiento del CAE que inventa el emisor en memoria. */
function tenDaysAfter(day: string): string {
  const instant = new Date(`${day}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + 10);
  return instant.toISOString().slice(0, 10);
}

/**
 * Un emisor en memoria que se porta como ARCA: el próximo número es el último + 1, recuerda lo que
 * autorizó (para `find`) y puede fallar a pedido. Cuenta cada pedido de autorización.
 */
export class MemoryIssuer implements VoucherIssuer {
  /** El último número autorizado de cada tipo. */
  readonly last: Record<VoucherKind, number> = { invoice: 45, credit_note: 0 };
  /** Cada pedido de autorización que llegó, aunque haya fallado. */
  readonly authorizeCalls: VoucherRequest[] = [];
  readonly findCalls: Array<{ kind: VoucherKind; number: number }> = [];
  readonly authorized = new Map<string, FoundVoucher>();
  /** El error del próximo `authorize`, una sola vez; antes de autorizar nada. */
  nextAuthorizeError: Error | null = null;
  /** El error del próximo `find`, una sola vez: ARCA no pudo buscar (lo demás anda). */
  nextFindError: Error | null = null;
  /** Con `true`, todo pedido falla como si ARCA no respondiera. */
  unavailable = false;
  /** Corre antes de autorizar (con el turno tomado): para frenar o demorar a quien emite. */
  beforeAuthorize: (() => Promise<void>) | null = null;
  /** Corre después de autorizar y antes de devolver: para simular un corte justo ahí. */
  afterAuthorize: (() => Promise<void>) | null = null;
  /** Números que ARCA se saltea, como si otro hubiera emitido en el medio. */
  skipNumbers = 0;

  private checkAvailable(): void {
    if (this.unavailable) throw new IssuerUnavailableError("ARCA no respondió.");
  }

  async lastNumber(kind: VoucherKind): Promise<number> {
    this.checkAvailable();
    return this.last[kind];
  }

  async authorize(request: VoucherRequest): Promise<AuthorizedVoucher> {
    this.authorizeCalls.push(request);
    this.checkAvailable();
    if (this.nextAuthorizeError) {
      const error = this.nextAuthorizeError;
      this.nextAuthorizeError = null;
      throw error;
    }
    await this.beforeAuthorize?.();
    const number = this.last[request.kind] + 1 + this.skipNumbers;
    this.last[request.kind] = number;
    const voucher: FoundVoucher = {
      number,
      date: request.date,
      amountArsMinor: request.amountArsMinor,
      cae: `7515799${String(number).padStart(7, "0")}`,
      caeDueOn: tenDaysAfter(request.date),
    };
    this.authorized.set(voucherKey(request.kind, number), voucher);
    await this.afterAuthorize?.();
    return { number, cae: voucher.cae, caeDueOn: voucher.caeDueOn };
  }

  async find(kind: VoucherKind, number: number): Promise<FoundVoucher | null> {
    this.findCalls.push({ kind, number });
    this.checkAvailable();
    if (this.nextFindError) {
      const error = this.nextFindError;
      this.nextFindError = null;
      throw error;
    }
    return this.authorized.get(voucherKey(kind, number)) ?? null;
  }

  /** Cambia lo que ARCA tiene guardado con ese número (para simular un comprobante que no coincide). */
  replace(kind: VoucherKind, number: number, changes: Partial<FoundVoucher>): void {
    const current = this.authorized.get(voucherKey(kind, number));
    if (!current) throw new Error(`El emisor en memoria no tiene el comprobante ${kind} ${number}.`);
    this.authorized.set(voucherKey(kind, number), { ...current, ...changes });
  }
}
