// Datos de prueba del acceso al panel que usan las configuraciones de Playwright
// para arrancar el servidor. Son valores de prueba: no valen en ningún otro
// entorno. Los tests e2e usan `tests/helpers/admin.ts`, que importa esto.
//
// Este archivo no importa `@playwright/test`: las configuraciones lo cargan en
// el proceso principal y en cada worker.

import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const ADMIN_TEST_PASSWORD = "clave-de-prueba-del-panel";
/**
 * Hash scrypt de `ADMIN_TEST_PASSWORD`, fijo. Las sesiones llevan un claim
 * derivado del hash de la contraseña (`src/admin/auth/password-claim.ts`): el
 * servidor de los e2e y los tests que firman sesiones tienen que usar el mismo
 * hash, y calcularlo en cada proceso daría uno distinto por la sal al azar.
 * `tests/unit/e2e-server-env.test.ts` comprueba que corresponde a la contraseña.
 */
export const ADMIN_TEST_PASSWORD_HASH =
  "scrypt$131072$8$1$zASgC6oh0nRcKv2kEl3tbQ==$tQGqq7QyqTr/jXICWaMh8tbjhxd18TqxqeHLEHdIxfg=";
/**
 * El hash de una contraseña anterior: mismo formato y mismos parámetros, otra
 * sal. Sirve para firmar una sesión de "antes de cambiar la contraseña": la
 * firma es válida pero su claim no coincide con el hash vigente. Lo usan los
 * tests unitarios y los e2e.
 */
export const ADMIN_TEST_OLD_PASSWORD_HASH = ADMIN_TEST_PASSWORD_HASH.replace(
  "zASgC6oh0nRcKv2kEl3tbQ==",
  "AAAAAAAAAAAAAAAAAAAAAA==",
);
/** Más de 32 caracteres, el mínimo que exige el panel. */
export const ADMIN_TEST_SESSION_SECRET =
  "secreto-de-prueba-solo-para-los-e2e-0123456789";

/** Más de 32 caracteres, el mínimo del portal del alumno, y distinto del secreto del panel. */
export const PORTAL_TEST_SESSION_SECRET = "secreto-del-portal-solo-para-los-e2e-9876543210";

/**
 * Los puertos de los tres servidores de los e2e: el principal (`playwright.config.ts`),
 * el de los datos de ejemplo (`playwright.demo.config.ts`) y el de la seguridad del
 * ingreso (`playwright.security.config.ts`); y los de los dos servidores falsos que arranca
 * la configuración principal: el OAuth, para el ingreso de los alumnos, y el de Mercado
 * Pago, para la compra. Nunca el 3000, que es el de desarrollo.
 */
export const E2E_PORTS = { main: 3100, demo: 3101, security: 3102, oauth: 3110, mercadopago: 3111 } as const;

/**
 * El servidor OAuth falso del proveedor de prueba del portal (`mock-oauth-server.mjs`):
 * Node puro, sin dependencias ni `npx`. Lo arranca solo la configuración principal.
 */
export const MOCK_OAUTH_SERVER_COMMAND = "node tests/helpers/mock-oauth-server.mjs";

/** El servidor falso de Mercado Pago, de Resend y de ARCA (`mock-mercadopago-server.mjs`), como el OAuth. */
export const MOCK_MERCADOPAGO_SERVER_COMMAND = "node tests/helpers/mock-mercadopago-server.mjs";

/** Con esta clave firma sus avisos el servidor falso, y con esta los verifica el servidor principal. */
export const MERCADOPAGO_TEST_WEBHOOK_SECRET = "secreto-de-los-avisos-solo-para-los-e2e";

/** Con este secreto pide el e2e de la facturación la tarea diaria, como el cron de Vercel (`CRON_SECRET`). */
export const CRON_TEST_SECRET = "secreto-de-la-tarea-diaria-solo-para-los-e2e";

/** El CUIT del emisor de prueba de la facturación de los e2e: once dígitos que no son de nadie. */
export const ARCA_TEST_CUIT = "20000000001";

/** La dirección de un servidor de los e2e: también es el origen de sus llaves de acceso. */
export function e2eBaseUrl(port: number): string {
  return `http://localhost:${port}`;
}

/**
 * Carga las llaves de prueba (`tests/helpers/webauthn.ts`) en la base de un servidor
 * antes de arrancarlo. Va en el `webServer.command` de las configuraciones principal y
 * de datos de ejemplo, que entran al panel con ellas; la de seguridad empieza sin
 * ninguna. Es un script de npm (`e2e:seed-passkeys` en `package.json`) y no `npx tsx`: npm usa
 * el `tsx` de `node_modules` y, si falta, falla; `npx` lo bajaría de internet.
 */
export const SEED_E2E_PASSKEYS_COMMAND = "npm run e2e:seed-passkeys";

/** Base PGlite de los e2e: una carpeta temporal que se borra al arrancar. */
const E2E_PGLITE_DIR = path.join(os.tmpdir(), "tallami-coaching-e2e-pglite");
/** Base PGlite de los e2e con datos de ejemplo (`playwright.demo.config.ts`): otra carpeta, también se borra al arrancar. */
const E2E_DEMO_PGLITE_DIR = path.join(os.tmpdir(), "tallami-coaching-e2e-demo-pglite");
/** Base PGlite de los e2e de seguridad (`playwright.security.config.ts`): otra carpeta, vacía al arrancar. */
const E2E_SECURITY_PGLITE_DIR = path.join(os.tmpdir(), "tallami-coaching-e2e-security-pglite");

/**
 * Borra la base de los e2e anteriores. Solo en el proceso principal de
 * Playwright: los workers también cargan la configuración y no pueden borrar
 * la base mientras el servidor la usa.
 */
function resetPgliteDir(dir: string): string {
  if (process.env.TEST_WORKER_INDEX === undefined) {
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.dirname(dir), { recursive: true });
    } catch (error) {
      // Un servidor viejo puede tener la carpeta abierta (Windows): se sigue
      // con lo que haya, el panel migra la base al abrirla.
      console.warn("No se pudo borrar la base de los e2e:", error);
    }
  }
  return dir;
}

/**
 * Variables de entorno de un servidor del panel de prueba en el puerto `port`, con
 * su base en `pgliteDir` (vacía al arrancar). `DATABASE_URL` va siempre vacía,
 * aunque el entorno de quien corre los tests tenga una: los e2e cargan ventas y
 * alumnos y nunca pueden escribir en una base remota.
 */
async function serverEnv(pgliteDir: string, port: number): Promise<Record<string, string>> {
  return {
    ADMIN_PASSWORD_HASH: ADMIN_TEST_PASSWORD_HASH,
    ADMIN_SESSION_SECRET: ADMIN_TEST_SESSION_SECRET,
    // Las llaves de acceso del servidor son las de su propia dirección (el navegador de los tests
    // las crea y las usa en `localhost:<puerto>`), no las del sitio público.
    ADMIN_WEBAUTHN_ORIGIN: e2eBaseUrl(port),
    PGLITE_DIR: resetPgliteDir(pgliteDir),
    EXCHANGE_RATE_SOURCE: "fixed",
    DATABASE_URL: "",
    // Sin clave de Resend ni dirección, el panel no manda avisos por email: ningún test manda uno de
    // verdad aunque el entorno de quien corre los tests tenga las variables, y Seguridad dice "sin configurar".
    RESEND_API_KEY: "",
    ADMIN_ALERT_EMAIL: "",
    ADMIN_ALERT_FROM: "",
    // Sin credenciales ni remitente, este servidor no puede cobrar: el principal los pisa con los del
    // servidor falso (`PAYMENTS_E2E_ENV`), y ninguno habla con el Mercado Pago de verdad.
    MERCADOPAGO_ACCESS_TOKEN: "",
    MERCADOPAGO_WEBHOOK_SECRET: "",
    MERCADOPAGO_API_BASE: "",
    PUBLIC_EMAIL_FROM: "",
    RESEND_BASE_URL: "",
    // Sin facturación automática ni tarea diaria: el principal las prende con el ARCA de mentira del servidor
    // falso (`INVOICING_E2E_ENV`). El certificado y la clave van siempre vacíos, aunque el entorno de quien corre
    // los tests los tenga: ningún servidor de prueba habla con ARCA de verdad.
    ARCA_ENVIRONMENT: "",
    ARCA_FAKE_URL: "",
    ARCA_CUIT: "",
    ARCA_POINT_OF_SALE: "",
    ARCA_CERT: "",
    ARCA_KEY: "",
    ARCA_ISSUER_NAME: "",
    ARCA_ISSUER_ADDRESS: "",
    ARCA_ISSUER_GROSS_INCOME: "",
    ARCA_ISSUER_ACTIVITY_START: "",
    CRON_SECRET: "",
    // Con esta marca, Next (`@next/env`) no lee los `.env*` de la carpeta: los servidores de prueba
    // usan solo este entorno, nunca el `.env.local` de quien corre los tests. Ese archivo puede
    // traer una `DATABASE_URL` real, y su hash de contraseña lleva `$` escapados que la expansión
    // de variables de Next desarma. (Lo mismo vale para el build que arma el comando del servidor.)
    __NEXT_PROCESSED_ENV: "true",
  };
}

/**
 * El portal del alumno en el servidor principal: su propio secreto y el proveedor de
 * prueba contra el servidor OAuth falso. Discord y Google van vacíos aunque el entorno
 * de quien corre los tests los tenga: los e2e nunca hablan con ellos.
 */
const PORTAL_E2E_ENV = {
  PORTAL_SESSION_SECRET: PORTAL_TEST_SESSION_SECRET,
  PORTAL_OAUTH_TEST_ISSUER: e2eBaseUrl(E2E_PORTS.oauth),
  DISCORD_CLIENT_ID: "",
  DISCORD_CLIENT_SECRET: "",
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
} as const;

/**
 * Los pagos en el servidor principal: Mercado Pago y Resend son el servidor falso. La clave de Resend
 * solo vale ahí. Sin dirección de avisos la web no cobra (`src/payments/availability.ts`): este servidor
 * tiene una de prueba, y sus avisos también terminan en el servidor falso. Los de datos de ejemplo y de
 * seguridad siguen sin ella: su panel dice "sin configurar".
 */
const PAYMENTS_E2E_ENV = {
  MERCADOPAGO_ACCESS_TOKEN: "TEST-token-solo-para-los-e2e",
  MERCADOPAGO_WEBHOOK_SECRET: MERCADOPAGO_TEST_WEBHOOK_SECRET,
  MERCADOPAGO_API_BASE: e2eBaseUrl(E2E_PORTS.mercadopago),
  PUBLIC_EMAIL_FROM: "Tallami <pagos@tallami.example>",
  RESEND_API_KEY: "re_test",
  RESEND_BASE_URL: e2eBaseUrl(E2E_PORTS.mercadopago),
  ADMIN_ALERT_EMAIL: "avisos@example.test",
} as const;

/**
 * La facturación automática en el servidor principal: el ARCA de mentira del servidor falso de Mercado Pago
 * (`/arca`, que pide el emisor falso de `ARCA_ENVIRONMENT=local`), un CUIT de prueba, el punto de venta 5 y
 * datos de emisor que no son de nadie. Sin certificado ni clave: con `local` no se usan. Y el secreto con el que
 * los tests piden la tarea diaria, como el cron de Vercel.
 */
const INVOICING_E2E_ENV = {
  ARCA_ENVIRONMENT: "local",
  ARCA_FAKE_URL: `${e2eBaseUrl(E2E_PORTS.mercadopago)}/arca`,
  ARCA_CUIT: ARCA_TEST_CUIT,
  ARCA_POINT_OF_SALE: "5",
  ARCA_ISSUER_NAME: "Emisor de Prueba de los e2e",
  ARCA_ISSUER_ADDRESS: "Calle de Prueba 123, Ciudad de Prueba",
  ARCA_ISSUER_GROSS_INCOME: "000-000000-0",
  ARCA_ISSUER_ACTIVITY_START: "2024-01-01",
  CRON_SECRET: CRON_TEST_SECRET,
} as const;

/** Variables de entorno con las que Playwright arranca el servidor del panel (y del portal del alumno y de la compra). */
export async function adminServerEnv(): Promise<Record<string, string>> {
  return {
    ...(await serverEnv(E2E_PGLITE_DIR, E2E_PORTS.main)),
    ...PORTAL_E2E_ENV,
    ...PAYMENTS_E2E_ENV,
    ...INVOICING_E2E_ENV,
  };
}

/**
 * Lo mismo para el servidor de los datos de ejemplo: su propia carpeta de base,
 * vacía al arrancar (el comando de la configuración la siembra antes de
 * levantar el servidor; la base del servidor principal no se toca).
 */
export function demoServerEnv(): Promise<Record<string, string>> {
  return serverEnv(E2E_DEMO_PGLITE_DIR, E2E_PORTS.demo);
}

/**
 * Lo mismo para el servidor de la seguridad del ingreso: su propia carpeta de
 * base, vacía al arrancar y sin llaves (su primer test registra la primera).
 */
export function securityServerEnv(): Promise<Record<string, string>> {
  return serverEnv(E2E_SECURITY_PGLITE_DIR, E2E_PORTS.security);
}
