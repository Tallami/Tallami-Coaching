// Arma la clave privada y el pedido de certificado (CSR) que ARCA pide para facturar por el servicio web.
//
//   $env:ARCA_CUIT="20123456789"; $env:ARCA_ISSUER_NAME="Tu Nombre"; npm run arca:pedido     (PowerShell)
//
// Lee todo del entorno de la terminal, nunca de `.env.local`. Escribe en `.arca/` (que git ignora):
//
//   clave-privada.key   la clave privada: no se comparte con nadie ni se sube a ningún lado.
//   pedido.csr          el pedido: es lo único que se sube a ARCA.
//
// Nunca pisa una clave que ya existe: si ya hiciste el pedido, el certificado que te dio ARCA solo sirve con
// esa clave. El nombre del sujeto es el que ARCA documenta: C=AR, O=<nombre>, CN=<alias>, serialNumber=CUIT <cuit>.

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import forge from "node-forge";

const RSA_BITS = 2048;
const DEFAULT_ALIAS = "tallami-web";
const DEFAULT_FOLDER = ".arca";
const CUIT_SHAPE = /^\d{11}$/;
const ALIAS_SHAPE = /^[A-Za-z0-9_-]{1,40}$/;
const PRIVATE_FILE_MODE = 0o600;

export interface RequestData {
  cuit: string;
  name: string;
  alias: string;
}

export interface RequestPems {
  privateKeyPem: string;
  csrPem: string;
}

export interface RequestFiles {
  keyPath: string;
  csrPath: string;
}

/** Lo que el pedido necesita, leído del entorno de la terminal; dice qué falta. */
export function parseRequestArgs(env: Record<string, string | undefined>): RequestData {
  const cuit = env.ARCA_CUIT?.trim() ?? "";
  const name = env.ARCA_ISSUER_NAME?.trim() ?? "";
  const missing = [cuit ? null : "ARCA_CUIT", name ? null : "ARCA_ISSUER_NAME"].filter(Boolean);
  if (missing.length > 0) {
    throw new Error(`Falta cargar en la terminal: ${missing.join(", ")}. Mirá el README, "Facturación automática".`);
  }
  return { cuit, name, alias: env.ARCA_ALIAS?.trim() || DEFAULT_ALIAS };
}

/** Una clave RSA de 2048 y su pedido de certificado firmado, ambos en PEM. */
export function buildCertificateRequest({ cuit, name, alias }: RequestData): RequestPems {
  if (!CUIT_SHAPE.test(cuit)) throw new Error("El CUIT tiene que tener 11 dígitos, sin guiones.");
  if (!name.trim()) throw new Error("Falta el nombre (ARCA_ISSUER_NAME).");
  if (!ALIAS_SHAPE.test(alias)) {
    throw new Error("El alias solo puede llevar letras, números, guion y guion bajo (sin espacios).");
  }
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: RSA_BITS,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey;
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  csr.setSubject([
    { name: "countryName", value: "AR" },
    { name: "organizationName", value: name.trim() },
    { name: "commonName", value: alias },
    { name: "serialNumber", value: `CUIT ${cuit}` },
  ]);
  csr.sign(key, forge.md.sha256.create());
  return { privateKeyPem: privateKey, csrPem: forge.pki.certificationRequestToPem(csr) };
}

/** Guarda la clave y el pedido en `folder`. Si alguno de los dos ya existe, no escribe nada. */
export function writeRequestFiles(folder: string, pems: RequestPems): RequestFiles {
  const keyPath = join(folder, "clave-privada.key");
  const csrPath = join(folder, "pedido.csr");
  for (const path of [keyPath, csrPath]) {
    if (existsSync(path)) {
      throw new Error(
        `Ya existe ${path}. No lo piso: el certificado de ARCA solo sirve con esa clave. ` +
          "Si de verdad querés empezar de cero, movelo a otra carpeta y corré esto de nuevo.",
      );
    }
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(keyPath, pems.privateKeyPem, { flag: "wx", mode: PRIVATE_FILE_MODE });
  writeFileSync(csrPath, pems.csrPem, { flag: "wx" });
  return { keyPath, csrPath };
}

function formatNextSteps({ csrPath, keyPath }: RequestFiles): string {
  return [
    "Listo. Se armaron dos archivos:",
    "",
    `  ${csrPath}`,
    "    El pedido de certificado. Este es el que le subís a ARCA (WSASS para homologación,",
    '    "Administración de Certificados Digitales" para producción).',
    "",
    `  ${keyPath}`,
    "    La clave privada. No se la mandes a nadie ni la subas a ningún lado: se carga después",
    "    como variable de entorno (ARCA_KEY).",
    "",
    "Lo que sigue está en el README, sección \"Facturación automática\": subir el pedido, bajar el",
    "certificado que te da ARCA y autorizar el servicio wsfe.",
    "",
  ].join("\n");
}

function main(): void {
  const data = parseRequestArgs(process.env);
  const folder = process.env.ARCA_FOLDER?.trim() || DEFAULT_FOLDER;
  const files = writeRequestFiles(folder, buildCertificateRequest(data));
  process.stdout.write(`\n${formatNextSteps(files)}`);
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  try {
    main();
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "Algo falló.");
    process.exit(1);
  }
}
