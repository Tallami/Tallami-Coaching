// La configuración de la facturación automática, leída de las variables de entorno del servidor en cada
// pedido. Si falta algo, la facturación queda apagada (las ventas se cobran igual) y `missing` dice qué
// revisar: solo nombres de variables, con el motivo cuando están pero no sirven. Nunca sus valores.
//
// - `ARCA_ENVIRONMENT`: `homologacion` (ARCA de prueba), `produccion` o `local`, el servidor falso de los
//   tests y del desarrollo: solo fuera de Vercel y con `ARCA_FAKE_URL` en esta máquina (127.0.0.1, ::1 o
//   localhost). Con otro ambiente, `ARCA_FAKE_URL` se ignora: nunca hay emisor falso fuera de `local`.
// - `ARCA_CUIT` (11 dígitos) y `ARCA_POINT_OF_SALE`: el punto de venta de Web Services, de 1 a 9999 (lo que
//   acepta arca-sdk).
// - `ARCA_CERT` y `ARCA_KEY`: el certificado y la clave privada en PEM, solo con ARCA de verdad (en `local`
//   no se usan). Un `\n` escrito se lee como salto de línea. En el objeto de la configuración no se
//   enumeran: ni un `JSON.stringify`, ni un `console.log`, ni una página que la reciba los muestra. Se leen
//   con `config.certPem` y `config.keyPem`; una copia con `{ ...config }` no los lleva.
// - `ARCA_ISSUER_*`: los datos del emisor que lleva el PDF de la factura (nombre, domicilio comercial,
//   ingresos brutos e inicio de actividades en AAAA-MM-DD). No se muestran en ninguna otra parte.
//
// Con `ARCA_ENVIRONMENT=produccion` y las credenciales de prueba de Mercado Pago (`MERCADOPAGO_ACCESS_TOKEN` que
// empieza con `TEST-`), la facturación queda apagada aunque esté todo, con el motivo en `reason`: un pago de
// prueba nunca saca una factura de verdad. Homologación y `local` no cambian: sus comprobantes no valen ante ARCA.
// Las credenciales de prueba de las aplicaciones nuevas de Mercado Pago empiezan con `APP_USR`, como las de
// producción: esas no se pueden distinguir por el token (la guía pide probar Mercado Pago con ARCA en homologación).

import { isPlausibleDay } from "@/admin/dates";
import { ARCA_ENVIRONMENTS, type ArcaEnvironment } from "./policy";

export type { ArcaEnvironment } from "./policy";

export interface IssuerData {
  name: string;
  cuit: string;
  address: string;
  grossIncomeId: string;
  /** Inicio de actividades, "AAAA-MM-DD". */
  activityStart: string;
}

export interface InvoicingConfig {
  environment: ArcaEnvironment;
  cuit: string;
  pointOfSale: number;
  certPem: string;
  keyPem: string;
  /** La dirección del servidor falso, sin barra final; `null` fuera de `local`. */
  fakeUrl: string | null;
  issuer: IssuerData;
}

/**
 * La facturación encendida con su configuración, o apagada: `missing` dice qué variables faltan o no sirven (solo sus
 * nombres) y `reason`, si está, por qué está apagada aunque no falte nada.
 */
export type InvoicingSetup =
  | { on: true; config: InvoicingConfig }
  | { on: false; missing: string[]; reason?: string };

/** Por qué la facturación está apagada con las credenciales de prueba de Mercado Pago y ARCA en producción. */
export const MERCADOPAGO_TEST_CREDENTIALS_REASON =
  "Mercado Pago está con credenciales de prueba: no se emiten facturas reales";

/** Así empieza el token de las credenciales de prueba de Mercado Pago (las de las aplicaciones de antes). */
const MERCADOPAGO_TEST_TOKEN_PREFIX = "TEST-";

const CUIT = /^\d{11}$/;
const POINT_OF_SALE = /^\d{1,4}$/;
const CERTIFICATE_PEM = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/;
const PRIVATE_KEY_PEM = /-----BEGIN (RSA )?PRIVATE KEY-----[\s\S]+-----END (RSA )?PRIVATE KEY-----/;
/** Lo que `URL` deja en `hostname` para las direcciones de esta máquina (IPv6 va entre corchetes). */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

const REASONS = {
  environment: `${ARCA_ENVIRONMENTS.slice(0, -1).join(", ")} o ${ARCA_ENVIRONMENTS.at(-1)}`,
  localInVercel: "local no vale en Vercel: el servidor falso es de esta máquina",
  cuit: "11 dígitos, sin guiones",
  pointOfSale: "un número entero de 1 a 9999",
  cert: "un certificado PEM",
  key: "una clave privada PEM",
  fakeUrl: "una dirección http de esta máquina: 127.0.0.1, ::1 o localhost",
  activityStart: "una fecha AAAA-MM-DD",
} as const;

/** ¿Es una dirección http(s) de esta máquina? Es lo único con lo que puede hablar el emisor falso. */
export function isLoopbackUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname);
}

/** Lee las variables y anota en `problems` lo que falta o no sirve. */
class EnvReader {
  readonly problems: string[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  /** El valor sin los espacios de los costados, o `undefined` (y la variable anotada) si falta. */
  required(name: string): string | undefined {
    const value = this.env[name]?.trim();
    if (!value) this.problems.push(name);
    return value || undefined;
  }

  /** El valor si cumple `isValid`; si no, la variable anotada con su motivo. */
  checked(name: string, reason: string, isValid: (value: string) => boolean): string | undefined {
    const value = this.required(name);
    if (value === undefined) return undefined;
    if (isValid(value)) return value;
    this.problems.push(`${name} (${reason})`);
    return undefined;
  }
}

function isArcaEnvironment(value: string): value is ArcaEnvironment {
  return (ARCA_ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * El ambiente escrito (`written`, para saber qué más pedir) y el que vale (`environment`): `local` en
 * Vercel no vale, porque el servidor falso es de esta máquina.
 */
function readEnvironment(reader: EnvReader, env: NodeJS.ProcessEnv) {
  const written = reader.checked("ARCA_ENVIRONMENT", REASONS.environment, isArcaEnvironment) as
    | ArcaEnvironment
    | undefined;
  if (written === "local" && env.VERCEL) {
    reader.problems.push(`ARCA_ENVIRONMENT (${REASONS.localInVercel})`);
    return { written, environment: undefined };
  }
  return { written, environment: written };
}

/** Un PEM pegado con `\n` escritos (en una sola línea) se lee con saltos de línea de verdad. */
function readPem(reader: EnvReader, name: string, reason: string, shape: RegExp): string | undefined {
  return reader.checked(name, reason, (value) => shape.test(value.replaceAll("\\n", "\n")))?.replaceAll("\\n", "\n");
}

/** ¿Se leyeron todos los valores? Sin problemas anotados, ninguno quedó en `undefined`. */
function isComplete<T extends Record<string, unknown>>(
  values: T,
): values is { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.values(values).every((value) => value !== undefined);
}

function withHiddenSecrets(
  visible: Omit<InvoicingConfig, "certPem" | "keyPem">,
  certPem: string,
  keyPem: string,
): InvoicingConfig {
  return Object.defineProperties(visible, {
    certPem: { value: certPem, enumerable: false },
    keyPem: { value: keyPem, enumerable: false },
  }) as InvoicingConfig;
}

/** La configuración de la facturación automática, o por qué está apagada. */
export function readInvoicingSetup(env: NodeJS.ProcessEnv = process.env): InvoicingSetup {
  const reader = new EnvReader(env);
  const { written, environment } = readEnvironment(reader, env);
  // Sin un ambiente escrito se piden el certificado y la clave: es lo que necesita ARCA de verdad.
  const isLocal = written === "local";
  const values = {
    environment,
    cuit: reader.checked("ARCA_CUIT", REASONS.cuit, (value) => CUIT.test(value)),
    pointOfSale: reader.checked(
      "ARCA_POINT_OF_SALE",
      REASONS.pointOfSale,
      (value) => POINT_OF_SALE.test(value) && Number(value) >= 1,
    ),
    certPem: isLocal ? "" : readPem(reader, "ARCA_CERT", REASONS.cert, CERTIFICATE_PEM),
    keyPem: isLocal ? "" : readPem(reader, "ARCA_KEY", REASONS.key, PRIVATE_KEY_PEM),
    fakeUrl: isLocal ? reader.checked("ARCA_FAKE_URL", REASONS.fakeUrl, isLoopbackUrl) : null,
    name: reader.required("ARCA_ISSUER_NAME"),
    address: reader.required("ARCA_ISSUER_ADDRESS"),
    grossIncomeId: reader.required("ARCA_ISSUER_GROSS_INCOME"),
    activityStart: reader.checked("ARCA_ISSUER_ACTIVITY_START", REASONS.activityStart, isPlausibleDay),
  };
  // Un pago de prueba de Mercado Pago nunca saca una factura de verdad (el token nunca sale de acá).
  const testPayments =
    environment === "produccion" && Boolean(env.MERCADOPAGO_ACCESS_TOKEN?.trim().startsWith(MERCADOPAGO_TEST_TOKEN_PREFIX));
  if (testPayments) return { on: false, missing: reader.problems, reason: MERCADOPAGO_TEST_CREDENTIALS_REASON };
  if (reader.problems.length > 0 || !isComplete(values)) return { on: false, missing: reader.problems };

  const { cuit, name, address, grossIncomeId, activityStart } = values;
  return {
    on: true,
    config: withHiddenSecrets(
      {
        environment: values.environment,
        cuit,
        pointOfSale: Number(values.pointOfSale),
        fakeUrl: values.fakeUrl === null ? null : values.fakeUrl.replace(/\/+$/, ""),
        issuer: { name, cuit, address, grossIncomeId, activityStart },
      },
      values.certPem,
      values.keyPem,
    ),
  };
}
