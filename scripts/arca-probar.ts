// Prueba en homologación (el ARCA de mentira) que el certificado, el punto de venta y la autorización de wsfe
// están bien: inicia sesión, emite UNA Factura C de prueba por $1 y, asociada a ella, UNA Nota de Crédito C por el
// mismo $1, armadas igual que las del sitio (`invoiceCParams` y `creditNoteCParams` de `src/invoicing/arca-issuer.ts`).
// Imprime solo el CAE, el número y la fecha de cada una.
//
//   $env:ARCA_ENVIRONMENT="homologacion"; $env:ARCA_CUIT="..."; $env:ARCA_POINT_OF_SALE="..."; npm run arca:probar
//
// Lee del entorno de la terminal (nunca de `.env.local`). El certificado y la clave salen de ARCA_CERT y
// ARCA_KEY o, si no están, de `.arca/certificado.crt` y `.arca/clave-privada.key`. Se niega a correr si
// ARCA_ENVIRONMENT no es `homologacion`. Nunca muestra el certificado, la clave, el token ni la firma.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WsaaService, WsfeService, type CAEResponse, type LoginTicket, type TokenStorage } from "arca-sdk";
import { todayInArgentina } from "../src/admin/dates";
import { creditNoteCParams, invoiceCParams, type ArcaVoucherRequest } from "../src/invoicing/arca-issuer";
import { cleanErrorText } from "../src/invoicing/errors";
import { ARCA_SERVICE } from "../src/invoicing/policy";

const FOLDER = ".arca";
const CERT_FILE = join(FOLDER, "certificado.crt");
const KEY_FILE = join(FOLDER, "clave-privada.key");
const TICKET_FILE = join(FOLDER, "ticket-homologacion.json");
/** $1, en centavos: lo que vale la factura de prueba y lo que anula su nota de crédito. */
const TEST_AMOUNT_ARS_MINOR = 100;
const CUIT_SHAPE = /^\d{11}$/;
const CERTIFICATE_PEM = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/;
const PRIVATE_KEY_PEM = /-----BEGIN (RSA )?PRIVATE KEY-----[\s\S]+-----END (RSA )?PRIVATE KEY-----/;

/** Un error con un texto que se puede mostrar tal cual (sin secretos). */
class SafeError extends Error {}

export interface ProbeFiles {
  cert: string | null;
  key: string | null;
}

export type ProbeSetup =
  | { ok: true; cuit: string; pointOfSale: number; certPem: string; keyPem: string }
  | { ok: false; message: string };

/** Lo que la prueba usa del servicio de facturación de arca-sdk: emitir una Factura C y una Nota de Crédito C. */
export interface ProbeWsfe {
  issueInvoiceC(params: ReturnType<typeof invoiceCParams>): Promise<CAEResponse>;
  issueCreditNoteC(params: ReturnType<typeof creditNoteCParams>): Promise<CAEResponse>;
}

/** Un comprobante de prueba autorizado: lo único que la prueba muestra de él. */
export interface ProbeVoucher {
  cae: string;
  number: number;
  /** La fecha del comprobante, "AAAA-MM-DD". */
  date: string;
}

export interface ProbeResult {
  invoice: ProbeVoucher;
  creditNote: ProbeVoucher;
}

/** Lo que hace falta para probar, o por qué no se puede. Solo nombres de variables, nunca valores. */
export function readProbeSetup(env: Record<string, string | undefined>, files: ProbeFiles): ProbeSetup {
  if (env.ARCA_ENVIRONMENT?.trim() !== "homologacion") {
    return {
      ok: false,
      message: "Esta prueba solo corre en homologación: cargá ARCA_ENVIRONMENT=homologacion en la terminal.",
    };
  }
  const problems: string[] = [];
  const cuit = env.ARCA_CUIT?.trim() ?? "";
  if (!CUIT_SHAPE.test(cuit)) problems.push("ARCA_CUIT (11 dígitos, sin guiones)");
  const pointOfSale = Number(env.ARCA_POINT_OF_SALE?.trim());
  if (!Number.isInteger(pointOfSale) || pointOfSale < 1 || pointOfSale > 9999) {
    problems.push("ARCA_POINT_OF_SALE (un número de 1 a 9999)");
  }
  const certPem = (env.ARCA_CERT?.trim() || files.cert || "").replaceAll("\\n", "\n");
  const keyPem = (env.ARCA_KEY?.trim() || files.key || "").replaceAll("\\n", "\n");
  if (!CERTIFICATE_PEM.test(certPem)) problems.push(`el certificado (ARCA_CERT o el archivo ${CERT_FILE})`);
  if (!PRIVATE_KEY_PEM.test(keyPem)) problems.push(`la clave privada (ARCA_KEY o el archivo ${KEY_FILE})`);
  if (problems.length > 0) return { ok: false, message: `Falta o no sirve: ${problems.join("; ")}.` };
  return { ok: true, cuit, pointOfSale, certPem, keyPem };
}

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * El ticket de acceso en un archivo de `.arca/`: ARCA no da otro mientras el anterior vale (12 horas), así
 * se puede repetir la prueba. Un archivo ilegible se trata como si no hubiera ticket.
 */
const ticketFile: TokenStorage = {
  async get(): Promise<LoginTicket | null> {
    try {
      const raw = readIfExists(TICKET_FILE);
      if (raw === null) return null;
      const saved = JSON.parse(raw) as LoginTicket;
      const expiration = new Date(saved.expirationTime);
      if (!(expiration.getTime() > Date.now())) return null;
      return { ...saved, expirationTime: expiration, generationTime: new Date(saved.generationTime) };
    } catch {
      return null;
    }
  },
  async save(_cuit: string, _env: string, ticket: LoginTicket): Promise<void> {
    mkdirSync(FOLDER, { recursive: true });
    writeFileSync(TICKET_FILE, JSON.stringify(ticket), { mode: 0o600 });
  },
};

/** Un error de la librería como texto que se puede mostrar: su clase y su mensaje sin los secretos. */
function safeDetail(error: unknown, secrets: readonly string[]): string {
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? cleanErrorText(error.message, secrets) : "";
  return `(${name})${message ? `: ${message}` : "."}`;
}

/** Lo que autorizó ARCA, con la fecha que se le pidió. */
function authorized(response: CAEResponse, date: string): ProbeVoucher {
  return { cae: String(response.cae), number: Number(response.invoiceNumber), date };
}

/**
 * Emite en homologación la Factura C de prueba por $1 y después, asociada a ella, la Nota de Crédito C que la anula
 * entera, con los pedidos que arma el sitio: concepto Servicios con el período de la factura, el vencimiento del
 * pago y la factura asociada sin CUIT. Si la factura no sale no se pide la nota; si la nota no sale, el error dice
 * que la factura sí salió. Ningún mensaje lleva `secrets` (la clave, el certificado, el token, la firma).
 */
export async function issueTestVouchers(
  wsfe: ProbeWsfe,
  pointOfSale: number,
  today: string,
  secrets: readonly string[],
): Promise<ProbeResult> {
  const invoiceRequest: ArcaVoucherRequest = {
    kind: "invoice",
    date: today,
    amountArsMinor: TEST_AMOUNT_ARS_MINOR,
    serviceFrom: today,
    serviceTo: today,
    paymentDue: today,
  };
  let invoice: ProbeVoucher;
  try {
    invoice = authorized(await wsfe.issueInvoiceC(invoiceCParams(invoiceRequest)), today);
  } catch (error) {
    // Nunca el error crudo: puede traer el token, la firma o el certificado.
    throw new SafeError(`ARCA no autorizó la factura de prueba ${safeDetail(error, secrets)}`);
  }
  const creditRequest: ArcaVoucherRequest = {
    ...invoiceRequest,
    kind: "credit_note",
    associated: { kind: "invoice", number: invoice.number, date: invoice.date },
  };
  try {
    return { invoice, creditNote: authorized(await wsfe.issueCreditNoteC(creditNoteCParams(creditRequest, pointOfSale)), today) };
  } catch (error) {
    throw new SafeError(
      `ARCA autorizó la Factura C de prueba (CAE ${invoice.cae}, número ${invoice.number}), pero no la Nota de Crédito C que la anula ${safeDetail(error, secrets)} Las devoluciones del sitio usan esta misma nota de crédito: revisá el motivo antes de pasar a producción.`,
    );
  }
}

function voucherLines(title: string, voucher: ProbeVoucher): string[] {
  return [`  ${title}`, `    CAE:    ${voucher.cae}`, `    Número: ${voucher.number}`, `    Fecha:  ${voucher.date}`];
}

/** Lo que la prueba imprime cuando sale todo: el CAE, el número y la fecha de cada comprobante. */
export function describeProbe(result: ProbeResult): string {
  return [
    "",
    "Listo: ARCA de prueba autorizó una Factura C de $1 y la Nota de Crédito C de $1 que la anula.",
    ...voucherLines("Factura C", result.invoice),
    ...voucherLines("Nota de Crédito C (asociada a esa factura)", result.creditNote),
    "",
    "Si ves esto, el certificado, el punto de venta, la autorización de wsfe y las notas de crédito del sitio están bien.",
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const setup = readProbeSetup(process.env, {
    cert: readIfExists(CERT_FILE),
    key: readIfExists(KEY_FILE),
  });
  if (!setup.ok) throw new SafeError(setup.message);
  const { cuit, pointOfSale, certPem, keyPem } = setup;
  const wsaa = new WsaaService({
    environment: "homologacion",
    cuit,
    cert: certPem,
    key: keyPem,
    service: ARCA_SERVICE,
    storage: ticketFile,
  });
  const ticket = await wsaa.login();
  const wsfe = new WsfeService({ environment: "homologacion", cuit, ticket, pointOfSale });
  const result = await issueTestVouchers(wsfe, pointOfSale, todayInArgentina(), [certPem, keyPem, ticket.token, ticket.sign]);
  process.stdout.write(describeProbe(result));
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main().catch((error: unknown) => {
    // Un error de acceso (login) de la librería puede traer secretos: solo se muestra su clase.
    const name = error instanceof Error ? error.name : "Error";
    console.error(
      error instanceof SafeError
        ? error.message
        : `No se pudo iniciar sesión en ARCA (${name}). Revisá el certificado, la clave, el CUIT y que wsfe esté autorizado.`,
    );
    process.exit(1);
  });
}
