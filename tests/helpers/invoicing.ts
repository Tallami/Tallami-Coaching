// Lo que comparten los tests de la facturación electrónica: configuraciones de prueba, un certificado y
// una clave falsos (con el encabezado armado en tiempo de ejecución, para que ningún buscador de secretos
// los tome por claves de verdad), una venta cobrada por Mercado Pago, el reloj de los tests, lectores de
// filas, un corte simulado y un emisor en memoria que numera y valida como ARCA, puede fallar o frenarse a
// pedido y recuerda lo que autorizó.

import { eq, sql } from "drizzle-orm";
import { vi } from "vitest";
import { todayInArgentina } from "@/admin/dates";
import { addDays } from "@/admin/metrics/period";
import type { Db } from "@/db/client";
import { electronicVouchers, sales } from "@/db/schema";
import type { InvoicingConfig } from "@/invoicing/config";
import {
  IssuerRejectedError,
  IssuerUnavailableError,
  type AuthorizedVoucher,
  type FoundVoucher,
  type VoucherIssuer,
  type VoucherKind,
  type VoucherRequest,
} from "@/invoicing/issuer";
import { furthestDbClock, noteDbClock } from "./db";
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

/** La configuración de los tests del emisor de ARCA: homologación, punto de venta 5. */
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

/** La de los tests de dominio: producción, la que marca las ventas (el emisor es el de memoria). */
export const TEST_PRODUCTION_CONFIG: InvoicingConfig = { ...TEST_INVOICING_CONFIG, environment: "produccion" };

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

/**
 * Lo más que puede volver atrás el reloj de los tests con una base abierta. PGlite (Postgres en WebAssembly) lee la
 * hora con `Date.now()`, que el reloj fingido cambia, y arma sus alarmas internas con `setTimeout`: una alarma pedida
 * con un reloj y recalculada con otro, semanas más atrás, dura esas semanas; Node no acepta más de 24,8 días, la deja
 * en 1 ms y avisa (`TimeoutOverflowWarning`), una y otra vez mientras siga abierta esa base. Adelantar no molesta.
 */
const MAX_CLOCK_BACK_MS = 20 * 24 * 60 * 60 * 1000;

/**
 * Mueve el reloj a `instant` y lo devuelve, para usarlo también como el "ahora" del negocio: el turno y los
 * intentos van con el reloj de verdad, las fechas con el `now` que se pasa, y en producción son el mismo.
 * Pide `vi.useFakeTimers({ toFake: ["Date"] })` en el test (PGlite sigue andando: solo se finge `Date`), y la primera
 * vez va antes de `createTestDb()`. No deja que el reloj vuelva atrás semanas (ver `MAX_CLOCK_BACK_MS`): ni al real al
 * terminar el test, por haberse adelantado, ni a un día lejano con una base ya abierta. Para un "hoy" del futuro, el
 * test pasa el `now` del negocio sin mover el reloj.
 */
export function at(instant: Date): Date {
  // El reloj real, aunque `Date` esté fingido: `performance` no se finge.
  const real = performance.timeOrigin + performance.now();
  if (instant.getTime() - real > MAX_CLOCK_BACK_MS) {
    throw new Error(
      "El reloj de los tests no puede ir semanas adelante del real: PGlite arma sus alarmas con esa hora y, al " +
        "volver al reloj de verdad, Node avisa TimeoutOverflowWarning. Usá un día que ya pasó, o pasá el `now` " +
        "del negocio sin mover el reloj.",
    );
  }
  const furthest = furthestDbClock();
  if (furthest !== null) {
    if (furthest - instant.getTime() > MAX_CLOCK_BACK_MS) {
      throw new Error(
        "El reloj de los tests no puede volver semanas atrás con una base abierta (una abierta con el reloj de verdad " +
          "queda cada día más lejos): PGlite recalcula sus alarmas con esa hora y Node avisa TimeoutOverflowWarning. " +
          "Fingí `Date` y llamá a `at` antes de `createTestDb()`, y quedate a pocos días de ahí.",
      );
    }
    noteDbClock(instant.getTime());
  }
  vi.setSystemTime(instant);
  return instant;
}

/** `ms` milisegundos después de `instant`. */
export function after(instant: Date, ms: number): Date {
  return new Date(instant.getTime() + ms);
}

export function vouchersOf(db: Db, saleId: string) {
  return db.select().from(electronicVouchers).where(eq(electronicVouchers.saleId, saleId));
}

export async function creditNotesOf(db: Db, saleId: string) {
  return (await vouchersOf(db, saleId)).filter((row) => row.kind === "credit_note");
}

export async function saleRow(db: Db, id: string) {
  const [row] = await db.select().from(sales).where(eq(sales.id, id));
  return row;
}

/** Desde acá, toda escritura de un comprobante falla: como un proceso que se corta en ese momento. */
export async function cutVoucherWrites(db: Db): Promise<void> {
  await db.execute(sql`
    create or replace function corte_simulado() returns trigger language plpgsql
    as $$ begin raise exception 'corte simulado'; end $$`);
  await db.execute(sql`
    create trigger corte_simulado before update on electronic_vouchers
    for each row execute function corte_simulado()`);
}

export async function restoreVoucherWrites(db: Db): Promise<void> {
  await db.execute(sql`drop trigger corte_simulado on electronic_vouchers`);
}

/** Una promesa que el test resuelve cuando quiere: para frenar a un proceso en un punto exacto. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function voucherKey(kind: VoucherKind, number: number): string {
  return `${kind}:${number}`;
}

/** Lo que ARCA rechaza de un pedido, con las reglas que importan acá (códigos de ejemplo). */
function arcaRuleBroken(request: VoucherRequest, lastDate: string | null, hasInvoice: (n: number) => boolean) {
  // ARCA mira su "hoy": el del reloj (el de los tests, que lo mueven con `vi.setSystemTime`).
  const today = todayInArgentina(new Date());
  if (request.date < addDays(today, -10) || request.date > addDays(today, 10)) {
    return new IssuerRejectedError(["10016"], "La fecha está a más de 10 días de hoy.");
  }
  if (lastDate !== null && request.date < lastDate) {
    return new IssuerRejectedError(["10016"], "La fecha es anterior a la del último comprobante autorizado.");
  }
  if (request.paymentDue < request.date) {
    return new IssuerRejectedError(["10036"], "El vencimiento del pago es anterior a la fecha del comprobante.");
  }
  if (request.kind === "credit_note" && !(request.associated && hasInvoice(request.associated.number))) {
    return new IssuerRejectedError(["10151"], "La factura asociada no existe.");
  }
  return null;
}

/**
 * Un emisor en memoria que se porta como ARCA: numera (el último + 1), exige sus reglas de fechas y de
 * factura asociada, recuerda lo que autorizó (para `find`) y puede fallar o frenarse a pedido. Cuenta cada
 * pedido de autorización.
 */
export class MemoryIssuer implements VoucherIssuer {
  /** El último número autorizado de cada tipo. */
  readonly last: Record<VoucherKind, number> = { invoice: 45, credit_note: 0 };
  /** La fecha del último autorizado de cada tipo: ARCA no acepta uno con fecha anterior. */
  readonly lastDate: Record<VoucherKind, string | null> = { invoice: null, credit_note: null };
  /** Cada pedido de autorización que llegó, aunque haya fallado. */
  readonly authorizeCalls: VoucherRequest[] = [];
  readonly findCalls: Array<{ kind: VoucherKind; number: number }> = [];
  readonly authorized = new Map<string, FoundVoucher>();
  /** Pedidos que ARCA recibió y todavía no muestra (con `commitLater`): los autoriza `commitPending`. */
  private readonly received: VoucherRequest[] = [];
  /** El error del próximo `authorize`, una sola vez; antes de autorizar nada. */
  nextAuthorizeError: Error | null = null;
  /** El error del próximo `find`, una sola vez: ARCA no pudo buscar (lo demás anda). */
  nextFindError: Error | null = null;
  /** Con `true`, todo pedido falla como si ARCA no respondiera. */
  unavailable = false;
  /**
   * Con `true`, `authorize` recibe el pedido y contesta que no respondió, pero ARCA lo autoriza igual
   * después, cuando el test llama a `commitPending` (como un pedido que ARCA procesó tarde).
   */
  commitLater = false;
  /** Corre al pedir el último número, antes de leerlo: para frenar a quien emite ahí. */
  beforeLastNumber: (() => Promise<void>) | null = null;
  /** Corre antes de autorizar: para frenar o demorar a quien emite. */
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
    await this.beforeLastNumber?.();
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
    if (this.commitLater) {
      this.received.push(request);
      throw new IssuerUnavailableError("ARCA no respondió a tiempo.");
    }
    const voucher = this.commit(request);
    await this.afterAuthorize?.();
    return { number: voucher.number, cae: voucher.cae, caeDueOn: voucher.caeDueOn };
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

  /** ARCA termina de procesar los pedidos que recibió con `commitLater`, en orden. */
  commitPending(): void {
    for (const request of this.received.splice(0)) this.commit(request);
  }

  /** Cambia lo que ARCA tiene guardado con ese número (para simular un comprobante que no coincide). */
  replace(kind: VoucherKind, number: number, changes: Partial<FoundVoucher>): void {
    const current = this.authorized.get(voucherKey(kind, number));
    if (!current) throw new Error(`El emisor en memoria no tiene el comprobante ${kind} ${number}.`);
    this.authorized.set(voucherKey(kind, number), { ...current, ...changes });
  }

  /** Autoriza el pedido con el número que le toca ahora, si cumple las reglas de ARCA. */
  private commit(request: VoucherRequest): FoundVoucher {
    const hasInvoice = (number: number) => this.authorized.has(voucherKey("invoice", number));
    const broken = arcaRuleBroken(request, this.lastDate[request.kind], hasInvoice);
    if (broken) throw broken;
    const number = this.last[request.kind] + 1 + this.skipNumbers;
    const voucher: FoundVoucher = {
      number,
      date: request.date,
      amountArsMinor: request.amountArsMinor,
      cae: `7515799${String(number).padStart(7, "0")}`,
      caeDueOn: addDays(request.date, 10),
    };
    this.last[request.kind] = number;
    this.lastDate[request.kind] = request.date;
    this.authorized.set(voucherKey(request.kind, number), voucher);
    return voucher;
  }
}
