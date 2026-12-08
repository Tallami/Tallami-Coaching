import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import forge from "node-forge";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { creditNoteCParams, invoiceCParams } from "@/invoicing/arca-issuer";
import { buildCertificateRequest, parseRequestArgs, writeRequestFiles } from "../../scripts/arca-pedido";
import { describeProbe, issueTestVouchers, readProbeSetup, type ProbeWsfe } from "../../scripts/arca-probar";

const TSX = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url));
const PEDIDO = fileURLToPath(new URL("../../scripts/arca-pedido.ts", import.meta.url));
const PROBAR = fileURLToPath(new URL("../../scripts/arca-probar.ts", import.meta.url));

const CUIT = "20111111112";
const NAME = "Nombre de Prueba";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "arca-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Un entorno de shell sin ninguna variable ARCA_ de esta máquina. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith("ARCA_"));
  return { ...Object.fromEntries(kept), ...extra } as NodeJS.ProcessEnv;
}

describe("buildCertificateRequest", () => {
  test("makes a 2048-bit RSA key and a signed request with the subject ARCA asks for", () => {
    const { privateKeyPem, csrPem } = buildCertificateRequest({ cuit: CUIT, name: NAME, alias: "tallami-web" });

    const key = forge.pki.privateKeyFromPem(privateKeyPem) as forge.pki.rsa.PrivateKey;
    expect(key.n.bitLength()).toBe(2048);

    const csr = forge.pki.certificationRequestFromPem(csrPem);
    expect(csr.verify()).toBe(true);
    const subject = Object.fromEntries(csr.subject.attributes.map((a) => [a.shortName ?? a.name, a.value]));
    expect(subject).toEqual({ C: "AR", O: NAME, CN: "tallami-web", serialNumber: `CUIT ${CUIT}` });
    expect((csr.publicKey as forge.pki.rsa.PublicKey).n.toString(16)).toBe(key.n.toString(16));
  });

  test("rejects a CUIT that is not 11 digits and an empty name or alias", () => {
    expect(() => buildCertificateRequest({ cuit: "123", name: NAME, alias: "x" })).toThrow(/CUIT/);
    expect(() => buildCertificateRequest({ cuit: CUIT, name: " ", alias: "x" })).toThrow(/nombre/i);
    expect(() => buildCertificateRequest({ cuit: CUIT, name: NAME, alias: "con espacio" })).toThrow(/alias/i);
  });
});

describe("writeRequestFiles", () => {
  test("writes the key and the request into the folder, creating it", () => {
    const folder = join(dir, ".arca");
    const files = writeRequestFiles(folder, { privateKeyPem: "KEY", csrPem: "CSR" });

    expect(readFileSync(files.keyPath, "utf8")).toBe("KEY");
    expect(readFileSync(files.csrPath, "utf8")).toBe("CSR");
  });

  test("never overwrites a key that already exists", () => {
    const folder = join(dir, ".arca");
    mkdirSync(folder);
    const existing = join(folder, "clave-privada.key");
    writeFileSync(existing, "LA CLAVE DE SIEMPRE");

    expect(() => writeRequestFiles(folder, { privateKeyPem: "NUEVA", csrPem: "CSR" })).toThrow(/ya existe/i);
    expect(readFileSync(existing, "utf8")).toBe("LA CLAVE DE SIEMPRE");
    expect(existsSync(join(folder, "pedido.csr"))).toBe(false);
  });
});

describe("parseRequestArgs", () => {
  test("reads the CUIT, the name and the alias from the shell environment", () => {
    expect(parseRequestArgs({ ARCA_CUIT: CUIT, ARCA_ISSUER_NAME: NAME })).toEqual({
      cuit: CUIT,
      name: NAME,
      alias: "tallami-web",
    });
    expect(parseRequestArgs({ ARCA_CUIT: CUIT, ARCA_ISSUER_NAME: NAME, ARCA_ALIAS: "otro" }).alias).toBe("otro");
  });

  test("says which variables are missing", () => {
    expect(() => parseRequestArgs({})).toThrow(/ARCA_CUIT, ARCA_ISSUER_NAME/);
  });
});

describe("readProbeSetup", () => {
  const ready = { ARCA_ENVIRONMENT: "homologacion", ARCA_CUIT: CUIT, ARCA_POINT_OF_SALE: "3" };
  const files = { cert: "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----", key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----" };

  test("refuses to run in production", () => {
    const result = readProbeSetup({ ...ready, ARCA_ENVIRONMENT: "produccion" }, files);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/homologacion/) });
  });

  test("refuses when the environment is missing or is local", () => {
    expect(readProbeSetup({ ...ready, ARCA_ENVIRONMENT: undefined }, files).ok).toBe(false);
    expect(readProbeSetup({ ...ready, ARCA_ENVIRONMENT: "local" }, files).ok).toBe(false);
  });

  test("asks for the CUIT, the point of sale and the certificate files when they are missing", () => {
    const result = readProbeSetup({ ARCA_ENVIRONMENT: "homologacion" }, { cert: null, key: null });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      for (const word of ["ARCA_CUIT", "ARCA_POINT_OF_SALE", "certificado", "clave"]) expect(result.message).toContain(word);
    }
  });

  test("accepts a complete homologation setup", () => {
    const result = readProbeSetup(ready, files);
    expect(result).toMatchObject({ ok: true, cuit: CUIT, pointOfSale: 3 });
  });

  test("prefers the certificate and key from the environment over the files", () => {
    const env = { ...ready, ARCA_CERT: "-----BEGIN CERTIFICATE-----\\nx\\n-----END CERTIFICATE-----" };
    const result = readProbeSetup(env, files);
    expect(result.ok && result.certPem).toContain("\nx\n");
  });
});

describe("the test vouchers of arca:probar (no network: a fake wsfe)", () => {
  const TODAY = "2026-12-08";
  const POINT_OF_SALE = 3;
  /** Lo que nunca puede salir en un mensaje: la clave, el token y la firma. */
  const SECRETS = ["-----BEGIN PRIVATE KEY-----\nY2xhdmUtc2VjcmV0YQ==\n-----END PRIVATE KEY-----", "token-de-acceso-secreto", "firma-secreta-de-arca"];
  const INVOICE_CAE = "75157990000046";
  const NOTE_CAE = "75158000000001";

  function fakeWsfe(overrides: Partial<Record<keyof ProbeWsfe, () => Promise<unknown>>> = {}) {
    return {
      issueInvoiceC: vi.fn(overrides.issueInvoiceC ?? (async () => ({ cae: INVOICE_CAE, invoiceNumber: 46, result: "A" }))),
      issueCreditNoteC: vi.fn(overrides.issueCreditNoteC ?? (async () => ({ cae: NOTE_CAE, invoiceNumber: 1, result: "A" }))),
    };
  }

  /** Un error de la librería con secretos adentro, como los que puede traer un rechazo. */
  function leakyError(): Error {
    return new Error(`Rechazo de ARCA con ${SECRETS[1]}, ${SECRETS[2]} y ${SECRETS[0]}`);
  }

  test("after the test Factura C it issues a Nota de Crédito C associated to it, for the same $1, with the site's own request", async () => {
    const wsfe = fakeWsfe();

    const result = await issueTestVouchers(wsfe as unknown as ProbeWsfe, POINT_OF_SALE, TODAY, SECRETS);

    const invoice = { kind: "invoice" as const, date: TODAY, amountArsMinor: 100, serviceFrom: TODAY, serviceTo: TODAY, paymentDue: TODAY };
    expect(wsfe.issueInvoiceC).toHaveBeenCalledExactlyOnceWith(invoiceCParams(invoice));
    expect(wsfe.issueCreditNoteC).toHaveBeenCalledExactlyOnceWith(
      creditNoteCParams({ ...invoice, kind: "credit_note", associated: { kind: "invoice", number: 46, date: TODAY } }, POINT_OF_SALE),
    );
    // La forma que usa el sitio para sus notas de crédito: concepto Servicios con el período de la factura, el
    // vencimiento del pago y la factura asociada sin CUIT.
    expect(wsfe.issueCreditNoteC.mock.calls[0]).toEqual([
      {
        items: [{ description: expect.any(String), quantity: 1, unitPrice: 1 }],
        associatedInvoices: [{ type: 11, pointOfSale: POINT_OF_SALE, invoiceNumber: 46, date: "20261208" }],
        buyer: { docType: 99, docNumber: "0", vatCondition: 5 },
        concept: 2,
        date: "20261208",
        serviceDates: { startDate: "20261208", endDate: "20261208", dueDate: "20261208" },
      },
    ]);
    expect(wsfe.issueInvoiceC.mock.invocationCallOrder[0]).toBeLessThan(wsfe.issueCreditNoteC.mock.invocationCallOrder[0]);
    expect(result).toEqual({
      invoice: { cae: INVOICE_CAE, number: 46, date: TODAY },
      creditNote: { cae: NOTE_CAE, number: 1, date: TODAY },
    });
  });

  test("prints the CAE, the number and the date of the invoice and of the credit note", () => {
    const text = describeProbe({
      invoice: { cae: INVOICE_CAE, number: 46, date: TODAY },
      creditNote: { cae: NOTE_CAE, number: 1, date: TODAY },
    });

    for (const expected of ["Factura C", "Nota de Crédito C", INVOICE_CAE, NOTE_CAE, "46", TODAY]) expect(text).toContain(expected);
    expect(text).toMatch(/Número:\s+1\b/);
  });

  test("if the invoice is refused no credit note is asked for, and the message names the class and carries no secret", async () => {
    const wsfe = fakeWsfe({ issueInvoiceC: async () => Promise.reject(leakyError()) });

    const failure = await issueTestVouchers(wsfe as unknown as ProbeWsfe, POINT_OF_SALE, TODAY, SECRETS).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/^ARCA no autorizó la factura de prueba \(Error\)/);
    for (const secret of [...SECRETS, "Y2xhdmUtc2VjcmV0YQ=="]) expect(message).not.toContain(secret);
    expect(wsfe.issueCreditNoteC).not.toHaveBeenCalled();
  });

  test("if the credit note is refused it says the invoice did go out, with its CAE and number, and carries no secret", async () => {
    const wsfe = fakeWsfe({ issueCreditNoteC: async () => Promise.reject(leakyError()) });

    const failure = await issueTestVouchers(wsfe as unknown as ProbeWsfe, POINT_OF_SALE, TODAY, SECRETS).catch((error: unknown) => error);

    const message = (failure as Error).message;
    expect(message).toContain("Factura C");
    expect(message).toContain(INVOICE_CAE);
    expect(message).toContain("número 46");
    expect(message).toContain("Nota de Crédito C");
    for (const secret of [...SECRETS, "Y2xhdmUtc2VjcmV0YQ=="]) expect(message).not.toContain(secret);
  });
});

describe("npm run arca:probar", () => {
  test("refuses to run with ARCA_ENVIRONMENT=produccion, before any network call", () => {
    const result = spawnSync(process.execPath, [TSX, PROBAR], {
      encoding: "utf8",
      env: cleanEnv({ ARCA_ENVIRONMENT: "produccion", ARCA_CUIT: CUIT, ARCA_POINT_OF_SALE: "3" }),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/homologacion/);
    expect(result.stdout).not.toMatch(/CAE/);
  });
});

describe("npm run arca:pedido", () => {
  test("writes the key and the request into a folder and prints what to do next", () => {
    const folder = join(dir, "salida");
    const result = spawnSync(process.execPath, [TSX, PEDIDO], {
      encoding: "utf8",
      env: cleanEnv({ ARCA_CUIT: CUIT, ARCA_ISSUER_NAME: NAME, ARCA_FOLDER: folder }),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pedido.csr");
    expect(result.stdout).not.toContain("PRIVATE KEY");
    expect(readFileSync(join(folder, "pedido.csr"), "utf8")).toContain("BEGIN CERTIFICATE REQUEST");
    expect(readFileSync(join(folder, "clave-privada.key"), "utf8")).toContain("PRIVATE KEY");

    const again = spawnSync(process.execPath, [TSX, PEDIDO], {
      encoding: "utf8",
      env: cleanEnv({ ARCA_CUIT: CUIT, ARCA_ISSUER_NAME: NAME, ARCA_FOLDER: folder }),
    });
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/ya existe/i);
  });
});
