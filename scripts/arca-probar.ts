// Prueba en homologación (el ARCA de mentira) que el certificado, el punto de venta y la autorización de
// wsfe están bien: inicia sesión y emite UNA Factura C de prueba por $1. Imprime solo el CAE, el número y la fecha.
//
//   $env:ARCA_ENVIRONMENT="homologacion"; $env:ARCA_CUIT="..."; $env:ARCA_POINT_OF_SALE="..."; npm run arca:probar
//
// Lee del entorno de la terminal (nunca de `.env.local`). El certificado y la clave salen de ARCA_CERT y
// ARCA_KEY o, si no están, de `.arca/certificado.crt` y `.arca/clave-privada.key`. Se niega a correr si
// ARCA_ENVIRONMENT no es `homologacion`. Nunca muestra el certificado, la clave, el token ni la firma.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WsaaService, WsfeService, type LoginTicket, type TaxIdType, type TokenStorage } from "arca-sdk";
import { todayInArgentina } from "../src/admin/dates";
import { cleanErrorText } from "../src/invoicing/errors";
import {
  ARCA_SERVICE,
  FINAL_CONSUMER_DOC_NUMBER,
  FINAL_CONSUMER_DOC_TYPE,
  FINAL_CONSUMER_VAT_CONDITION,
  SERVICES_CONCEPT,
} from "../src/invoicing/policy";

const FOLDER = ".arca";
const CERT_FILE = join(FOLDER, "certificado.crt");
const KEY_FILE = join(FOLDER, "clave-privada.key");
const TICKET_FILE = join(FOLDER, "ticket-homologacion.json");
const TEST_AMOUNT_PESOS = 1;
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

async function issueTestInvoice(setup: Extract<ProbeSetup, { ok: true }>): Promise<void> {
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
  const today = todayInArgentina().replaceAll("-", "");
  try {
    const response = await wsfe.issueInvoiceC({
      total: TEST_AMOUNT_PESOS,
      buyer: {
        docType: FINAL_CONSUMER_DOC_TYPE as TaxIdType,
        docNumber: FINAL_CONSUMER_DOC_NUMBER,
        vatCondition: FINAL_CONSUMER_VAT_CONDITION,
      },
      concept: SERVICES_CONCEPT,
      date: today,
      serviceDates: { startDate: today, endDate: today, dueDate: today },
    });
    process.stdout.write(
      [
        "",
        "Listo: ARCA de prueba autorizó una Factura C de $1.",
        `  CAE:    ${response.cae}`,
        `  Número: ${response.invoiceNumber}`,
        `  Fecha:  ${todayInArgentina()}`,
        "",
        "Si ves esto, el certificado, el punto de venta y la autorización de wsfe están bien.",
        "",
      ].join("\n"),
    );
  } catch (error) {
    // Nunca el error crudo: puede traer el token, la firma o el certificado.
    const secrets = [certPem, keyPem, ticket.token, ticket.sign];
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? cleanErrorText(error.message, secrets) : "";
    throw new SafeError(`ARCA no autorizó la factura de prueba (${name})${message ? `: ${message}` : "."}`);
  }
}

async function main(): Promise<void> {
  const setup = readProbeSetup(process.env, {
    cert: readIfExists(CERT_FILE),
    key: readIfExists(KEY_FILE),
  });
  if (!setup.ok) throw new SafeError(setup.message);
  await issueTestInvoice(setup);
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
