// Los dos errores de un emisor de comprobantes y el limpiador de textos de error. Es una hoja: no importa
// nada de la facturación, así los emisores (`arca-issuer.ts`, `fake-issuer.ts`) lo usan sin importar
// `issuer.ts`, que los arma a ellos. `issuer.ts` lo vuelve a exportar: el resto del código lo toma de ahí.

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

function secretPieces(secret: unknown): string[] {
  if (typeof secret !== "string") return [];
  const lines = secret
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= MIN_SECRET_LINE);
  return secret.length >= MIN_SECRET_LENGTH ? [secret, ...lines] : lines;
}

/**
 * Un texto de error listo para guardar o mostrar: sin bloques PEM, sin ninguno de `secrets` (ni sus líneas
 * sueltas), sin tiras largas de base64, en una línea y de 500 caracteres como mucho. Lo que no es un texto
 * (un secreto que falta, un mensaje que no llegó) se saltea.
 */
export function cleanErrorText(text: string, secrets: readonly string[] = []): string {
  let clean = (typeof text === "string" ? text : "").replace(PEM_BLOCK, HIDDEN);
  for (const piece of secrets.flatMap(secretPieces)) clean = clean.replaceAll(piece, HIDDEN);
  return clean.replace(LONG_BASE64, HIDDEN).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
}

/**
 * El CUIT del emisor tal como puede aparecer en un texto de ARCA: solo dígitos y con guiones (20-11111111-2). Se
 * tapa con `cleanErrorText` en todo motivo que se guarda o se muestra: el CUIT va solo en el PDF.
 */
export function cuitForms(cuit: string): string[] {
  const digits = cuit.replace(/\D/g, "");
  return digits.length === 11 ? [digits, `${digits.slice(0, 2)}-${digits.slice(2, 10)}-${digits.slice(10)}`] : [];
}
