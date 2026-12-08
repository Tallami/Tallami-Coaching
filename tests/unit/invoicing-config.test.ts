import { inspect } from "node:util";
import { beforeAll, describe, expect, test } from "vitest";
import type { Db } from "@/db/client";
import { ArcaIssuer } from "@/invoicing/arca-issuer";
import { readInvoicingSetup, type InvoicingSetup } from "@/invoicing/config";
import { FakeIssuer } from "@/invoicing/fake-issuer";
import { issuerFor } from "@/invoicing/issuer";
import { createTestDb } from "../helpers/db";
import { TEST_CERT_PEM, TEST_KEY_PEM, pemBodyLines } from "../helpers/invoicing";

/** Unas variables de entorno de prueba (el `ProcessEnv` de Next pide `NODE_ENV`, que acá no importa). */
function env(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

/** Todas las variables, bien puestas, para ARCA de prueba. */
const FULL_ENV = env({
  ARCA_ENVIRONMENT: "homologacion",
  ARCA_CUIT: "20111111112",
  ARCA_POINT_OF_SALE: "5",
  ARCA_CERT: TEST_CERT_PEM,
  ARCA_KEY: TEST_KEY_PEM,
  ARCA_ISSUER_NAME: "Emisor de Prueba",
  ARCA_ISSUER_ADDRESS: "Calle Falsa 123, CABA",
  ARCA_ISSUER_GROSS_INCOME: "901-111111-2",
  ARCA_ISSUER_ACTIVITY_START: "2024-03-01",
});

/** El servidor falso de los e2e, en esta máquina. */
const LOCAL_ENV = env({
  ...FULL_ENV,
  ARCA_ENVIRONMENT: "local",
  ARCA_FAKE_URL: "http://127.0.0.1:3111/arca",
  ARCA_CERT: undefined,
  ARCA_KEY: undefined,
});

/** Los valores de `env` que no son una palabra de la lista (los que serían un dato de Tallami o un secreto). */
function valuesOf(env: NodeJS.ProcessEnv): string[] {
  return Object.values(env)
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => [value, ...pemBodyLines(value)]);
}

function missingOf(setup: InvoicingSetup): string[] {
  if (setup.on) throw new Error("Se esperaba la facturación apagada.");
  return setup.missing;
}

describe("readInvoicingSetup", () => {
  test("with every variable set, invoicing is on with the values read", () => {
    const setup = readInvoicingSetup(FULL_ENV);

    expect(setup.on).toBe(true);
    if (!setup.on) return;
    expect(setup.config).toMatchObject({
      environment: "homologacion",
      cuit: "20111111112",
      pointOfSale: 5,
      fakeUrl: null,
      issuer: {
        name: "Emisor de Prueba",
        cuit: "20111111112",
        address: "Calle Falsa 123, CABA",
        grossIncomeId: "901-111111-2",
        activityStart: "2024-03-01",
      },
    });
    expect(setup.config.certPem).toBe(TEST_CERT_PEM);
    expect(setup.config.keyPem).toBe(TEST_KEY_PEM);
  });

  test("without the certificate it is off, and missing names ARCA_CERT and carries no value", () => {
    const env = { ...FULL_ENV, ARCA_CERT: undefined };

    const missing = missingOf(readInvoicingSetup(env));

    expect(missing).toEqual(["ARCA_CERT"]);
    const text = JSON.stringify(missing);
    for (const value of valuesOf(env)) expect(text).not.toContain(value);
  });

  test("a blank variable counts as missing", () => {
    expect(missingOf(readInvoicingSetup({ ...FULL_ENV, ARCA_KEY: "   " }))).toEqual(["ARCA_KEY"]);
  });

  test("with nothing set it is off and names every variable it needs", () => {
    expect(missingOf(readInvoicingSetup(env({})))).toEqual([
      "ARCA_ENVIRONMENT",
      "ARCA_CUIT",
      "ARCA_POINT_OF_SALE",
      "ARCA_CERT",
      "ARCA_KEY",
      "ARCA_ISSUER_NAME",
      "ARCA_ISSUER_ADDRESS",
      "ARCA_ISSUER_GROSS_INCOME",
      "ARCA_ISSUER_ACTIVITY_START",
    ]);
  });

  test("local with a fake server outside this machine is off: ARCA_FAKE_URL is in missing, with the reason", () => {
    const missing = missingOf(readInvoicingSetup({ ...LOCAL_ENV, ARCA_FAKE_URL: "https://ejemplo.com/arca" }));

    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatch(/^ARCA_FAKE_URL \(.+\)$/);
    expect(missing[0]).toContain("127.0.0.1");
    expect(missing[0]).not.toContain("ejemplo.com");
  });

  test("local needs the fake server, and only an http(s) address on this machine counts", () => {
    expect(missingOf(readInvoicingSetup({ ...LOCAL_ENV, ARCA_FAKE_URL: undefined }))).toEqual(["ARCA_FAKE_URL"]);
    for (const url of [
      "http://127.0.0.2:3111/arca",
      "http://localhost.ejemplo.com/arca",
      "http://10.0.0.5/arca",
      "ftp://127.0.0.1/arca",
      "no es una dirección",
    ]) {
      expect(missingOf(readInvoicingSetup({ ...LOCAL_ENV, ARCA_FAKE_URL: url }))[0], url).toMatch(/^ARCA_FAKE_URL \(/);
    }
  });

  test("local with the fake server on this machine is on, without a certificate or a key", () => {
    for (const url of ["http://127.0.0.1:3111/arca", "http://[::1]:3111/arca", "http://localhost:3111/arca/"]) {
      const setup = readInvoicingSetup({ ...LOCAL_ENV, ARCA_FAKE_URL: url });

      expect(setup.on, url).toBe(true);
      if (setup.on) expect(setup.config.fakeUrl, url).toBe(url.replace(/\/+$/, ""));
    }
  });

  test("local is never on in Vercel: the fake server is for this machine only", () => {
    const missing = missingOf(readInvoicingSetup({ ...LOCAL_ENV, VERCEL: "1" }));

    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatch(/^ARCA_ENVIRONMENT \(.*Vercel.*\)$/);
  });

  test("outside local the fake server address is ignored", () => {
    for (const environment of ["produccion", "homologacion"]) {
      const setup = readInvoicingSetup({ ...FULL_ENV, ARCA_ENVIRONMENT: environment, ARCA_FAKE_URL: "http://127.0.0.1:3111/arca" });

      expect(setup.on, environment).toBe(true);
      if (setup.on) expect(setup.config.fakeUrl, environment).toBeNull();
    }
  });

  test("an unknown environment turns it off and says which ones exist", () => {
    const missing = missingOf(readInvoicingSetup({ ...FULL_ENV, ARCA_ENVIRONMENT: "testing" }));

    expect(missing).toEqual([expect.stringMatching(/^ARCA_ENVIRONMENT \(.*homologacion.*produccion.*local.*\)$/)]);
    expect(missing[0]).not.toContain("testing");
  });

  test("a point of sale that is not a whole number from 1 to 9999 turns it off", () => {
    for (const value of ["5.5", "abc", "0", "-3", "10000", "5a"]) {
      const missing = missingOf(readInvoicingSetup({ ...FULL_ENV, ARCA_POINT_OF_SALE: value }));

      expect(missing, value).toHaveLength(1);
      expect(missing[0], value).toMatch(/^ARCA_POINT_OF_SALE \(/);
    }
    const setup = readInvoicingSetup({ ...FULL_ENV, ARCA_POINT_OF_SALE: " 9999 " });
    expect(setup.on && setup.config.pointOfSale).toBe(9999);
  });

  test("a CUIT that is not 11 digits turns it off, without showing it", () => {
    for (const value of ["2011111111", "201111111123", "20-11111111-2", "2O111111112"]) {
      const missing = missingOf(readInvoicingSetup({ ...FULL_ENV, ARCA_CUIT: value }));

      expect(missing, value).toEqual([expect.stringMatching(/^ARCA_CUIT \(/)]);
      expect(missing[0], value).not.toContain(value);
    }
  });

  test("a certificate or a key that is not PEM turns it off, without showing it", () => {
    const missing = missingOf(
      readInvoicingSetup({ ...FULL_ENV, ARCA_CERT: "certificado-secreto-pegado-mal", ARCA_KEY: TEST_CERT_PEM }),
    );

    expect(missing).toEqual([expect.stringMatching(/^ARCA_CERT \(/), expect.stringMatching(/^ARCA_KEY \(/)]);
    expect(JSON.stringify(missing)).not.toContain("certificado-secreto");
  });

  test("a PEM pasted with written \\n line breaks is read with real ones", () => {
    const setup = readInvoicingSetup({ ...FULL_ENV, ARCA_KEY: TEST_KEY_PEM.replaceAll("\n", "\\n") });

    expect(setup.on && setup.config.keyPem).toBe(TEST_KEY_PEM);
  });

  test("the start of activities is a day written AAAA-MM-DD", () => {
    const missing = missingOf(readInvoicingSetup({ ...FULL_ENV, ARCA_ISSUER_ACTIVITY_START: "01/03/2024" }));

    expect(missing).toEqual([expect.stringMatching(/^ARCA_ISSUER_ACTIVITY_START \(.*AAAA-MM-DD.*\)$/)]);
  });

  test("the certificate and the key can be read, but never serialized or logged with the configuration", () => {
    const setup = readInvoicingSetup(FULL_ENV);
    if (!setup.on) throw new Error("Se esperaba la facturación encendida.");

    const outputs = [JSON.stringify(setup), inspect(setup, { depth: 10 }), String(Object.keys(setup.config))];

    for (const output of outputs) {
      for (const secret of [TEST_CERT_PEM, TEST_KEY_PEM, ...pemBodyLines(TEST_CERT_PEM), ...pemBodyLines(TEST_KEY_PEM)]) {
        expect(output).not.toContain(secret);
      }
    }
    expect(setup.config.certPem).toBe(TEST_CERT_PEM);
  });
});

describe("Mercado Pago with test credentials", () => {
  const PRODUCTION = env({ ...FULL_ENV, ARCA_ENVIRONMENT: "produccion" });
  /** Un token con la forma de las credenciales de prueba viejas de Mercado Pago (`TEST-…`): no es de nadie. */
  const TEST_TOKEN = "TEST-1111111111111111-120800-0123456789abcdef0123456789abcdef-111111111";
  const REASON = "Mercado Pago está con credenciales de prueba: no se emiten facturas reales";

  test("with ARCA in produccion invoicing is off, with the reason the status card shows and never the token", () => {
    const setup = readInvoicingSetup(env({ ...PRODUCTION, MERCADOPAGO_ACCESS_TOKEN: TEST_TOKEN }));

    expect(setup).toEqual({ on: false, missing: [], reason: REASON });
    expect(JSON.stringify(setup)).not.toContain(TEST_TOKEN);
    expect(readInvoicingSetup(env({ ...PRODUCTION, MERCADOPAGO_ACCESS_TOKEN: `  ${TEST_TOKEN}  ` }))).toEqual(setup);
  });

  test("homologación and local are not touched: their vouchers are never real", () => {
    expect(readInvoicingSetup(env({ ...FULL_ENV, MERCADOPAGO_ACCESS_TOKEN: TEST_TOKEN })).on).toBe(true);
    expect(readInvoicingSetup(env({ ...LOCAL_ENV, MERCADOPAGO_ACCESS_TOKEN: TEST_TOKEN })).on).toBe(true);
  });

  test("production credentials, or none, keep it on in produccion", () => {
    for (const token of ["APP_USR-1111111111111111-120800-0123456789abcdef-111111111", "", undefined]) {
      expect(readInvoicingSetup(env({ ...PRODUCTION, MERCADOPAGO_ACCESS_TOKEN: token })).on, String(token)).toBe(true);
    }
  });

  test("with a variable missing as well, it says both", () => {
    const setup = readInvoicingSetup(env({ ...PRODUCTION, ARCA_CERT: undefined, MERCADOPAGO_ACCESS_TOKEN: TEST_TOKEN }));

    expect(setup).toEqual({ on: false, missing: ["ARCA_CERT"], reason: REASON });
  });
});

describe("issuerFor", () => {
  let db: Db;

  beforeAll(async () => {
    db = await createTestDb();
  });

  test("with invoicing off there is no issuer", () => {
    expect(issuerFor(readInvoicingSetup(env({})), db)).toBeNull();
  });

  test("local with the fake server on this machine gives the fake issuer", () => {
    const issuer = issuerFor(readInvoicingSetup(LOCAL_ENV), db);

    expect(issuer).toBeInstanceOf(FakeIssuer);
  });

  test("produccion with ARCA_FAKE_URL set gives the real issuer, never the fake one", () => {
    for (const environment of ["produccion", "homologacion"]) {
      const issuer = issuerFor(
        readInvoicingSetup({ ...FULL_ENV, ARCA_ENVIRONMENT: environment, ARCA_FAKE_URL: "http://127.0.0.1:3111/arca" }),
        db,
      );

      expect(issuer, environment).toBeInstanceOf(ArcaIssuer);
      expect(issuer, environment).not.toBeInstanceOf(FakeIssuer);
    }
  });

  test("a setup made by hand with local and an address outside this machine gets no issuer", () => {
    const setup = readInvoicingSetup(LOCAL_ENV);
    if (!setup.on) throw new Error("Se esperaba la facturación encendida.");

    const forged: InvoicingSetup = { on: true, config: { ...setup.config, fakeUrl: "https://ejemplo.com/arca" } };

    expect(issuerFor(forged, db)).toBeNull();
  });
});
