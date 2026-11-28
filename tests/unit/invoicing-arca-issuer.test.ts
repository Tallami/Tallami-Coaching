import type { LoginTicket, WsaaConfig, WsfeConfig } from "arca-sdk";
import { ArcaAuthError, ArcaError, ArcaNetworkError, ArcaRejectionError, ArcaValidationError } from "arca-sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "@/db/client";
import { arcaTickets } from "@/db/schema";
import { ArcaIssuer } from "@/invoicing/arca-issuer";
import { IssuerRejectedError, IssuerUnavailableError, cleanErrorText, type VoucherRequest } from "@/invoicing/issuer";
import { ACCESS_TICKET_MS } from "@/invoicing/policy";
import { arcaTicketStorage } from "@/invoicing/tickets";
import { invoiceSale } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  TEST_CERT_PEM,
  TEST_INVOICING_CONFIG,
  TEST_KEY_PEM,
  insertCollectedSale,
  pemBodyLines,
} from "../helpers/invoicing";

// La librería se reemplaza entera menos sus errores y sus enums: ningún test habla con ARCA. El
// `WsaaService` falso hace lo que hace el de verdad con el `storage`: primero busca el ticket
// guardado y, si no hay, "pide" uno nuevo y lo guarda.
const sdk = vi.hoisted(() => ({
  wsaaConfigs: [] as WsaaConfig[],
  wsfeConfigs: [] as WsfeConfig[],
  ticketsRequested: 0,
  issueInvoiceC: vi.fn(),
  issueCreditNoteC: vi.fn(),
  getInvoice: vi.fn(),
  getNextInvoiceNumber: vi.fn(),
}));

/** Un token y una firma con la forma de los de ARCA (base64 largo), distintos en cada pedido. */
function fakeTicket(sequence: number): LoginTicket {
  const now = Date.now();
  return {
    token: `PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI${sequence}token`,
    sign: `aW52ZW50YWRhLWZpcm1hLWRlLXBydWViYS1wYXJhLWxvcy10ZXN0cy1kZS1hcmNh${sequence}firma`,
    generationTime: new Date(now),
    expirationTime: new Date(now + 12 * 60 * 60 * 1000),
  };
}

vi.mock("arca-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("arca-sdk")>();
  class WsaaService {
    constructor(private readonly config: WsaaConfig) {
      sdk.wsaaConfigs.push(config);
    }
    async login(): Promise<LoginTicket> {
      const stored = await this.config.storage?.get(this.config.cuit, this.config.environment);
      if (stored) return stored;
      sdk.ticketsRequested += 1;
      const ticket = fakeTicket(sdk.ticketsRequested);
      await this.config.storage?.save(this.config.cuit, this.config.environment, ticket);
      return ticket;
    }
  }
  class WsfeService {
    constructor(config: WsfeConfig) {
      sdk.wsfeConfigs.push(config);
    }
    issueInvoiceC(params: unknown) {
      return sdk.issueInvoiceC(params);
    }
    issueCreditNoteC(params: unknown) {
      return sdk.issueCreditNoteC(params);
    }
    getInvoice(type: number, number: number) {
      return sdk.getInvoice(type, number);
    }
    getNextInvoiceNumber(type: number) {
      return sdk.getNextInvoiceNumber(type);
    }
  }
  return { ...actual, WsaaService, WsfeService };
});

/** El 13 de noviembre a las 15:00 en Argentina. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
const CONFIG = TEST_INVOICING_CONFIG;

const INVOICE_REQUEST: VoucherRequest = {
  kind: "invoice",
  number: 46,
  date: "2026-11-13",
  amountArsMinor: 6_750_000,
  serviceFrom: "2026-11-13",
  serviceTo: "2026-11-13",
  paymentDue: "2026-11-13",
};

const CREDIT_REQUEST: VoucherRequest = {
  kind: "credit_note",
  number: 1,
  date: "2026-11-20",
  amountArsMinor: 6_750_000,
  serviceFrom: "2026-11-13",
  serviceTo: "2026-11-13",
  paymentDue: "2026-11-20",
  associated: { kind: "invoice", number: 46, date: "2026-11-13" },
};

const FINAL_CONSUMER = { docType: 99, docNumber: "0", vatCondition: 5 };

/** Lo que devuelve la librería cuando ARCA autoriza (`CAEResponse`). */
function caeResponse(overrides: Record<string, unknown> = {}) {
  return {
    invoiceType: 11,
    pointOfSale: 5,
    invoiceNumber: 46,
    date: "20261113",
    cae: "75157992335329",
    caeExpiry: "20261123",
    result: "A",
    ...overrides,
  };
}

/** El error de la librería cuando ARCA contesta con `Errors` (por ejemplo el 602, "no existe"). */
function arcaErrors(code: number, message: string): ArcaError {
  return new ArcaError(`Error ARCA: ${message}`, "ARCA_ERROR", { Err: { Code: code, Msg: message } });
}

/** Todo lo que no puede aparecer en un log ni en un error guardado. */
function secrets(): string[] {
  return [
    TEST_CERT_PEM,
    TEST_KEY_PEM,
    ...pemBodyLines(TEST_CERT_PEM),
    ...pemBodyLines(TEST_KEY_PEM),
    ...[1, 2, 3].flatMap((sequence) => [fakeTicket(sequence).token, fakeTicket(sequence).sign]),
  ];
}

function expectNoSecrets(text: string): void {
  for (const secret of secrets()) expect(text).not.toContain(secret);
}

let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  sdk.wsaaConfigs.length = 0;
  sdk.wsfeConfigs.length = 0;
  sdk.ticketsRequested = 0;
  sdk.getNextInvoiceNumber.mockResolvedValue(46);
});

afterEach(() => {
  vi.restoreAllMocks();
  sdk.issueInvoiceC.mockReset();
  sdk.issueCreditNoteC.mockReset();
  sdk.getInvoice.mockReset();
  sdk.getNextInvoiceNumber.mockReset();
});

describe("ArcaIssuer: what it asks ARCA for", () => {
  test("a Factura C to a final consumer without a document, with IVA condition 5, services concept, AAAAMMDD dates and pesos", async () => {
    sdk.issueInvoiceC.mockResolvedValue(caeResponse());

    const authorized = await new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST);

    expect(authorized).toEqual({ number: 46, cae: "75157992335329", caeDueOn: "2026-11-23" });
    expect(sdk.issueInvoiceC).toHaveBeenCalledExactlyOnceWith({
      total: 67500,
      buyer: FINAL_CONSUMER,
      concept: 2,
      date: "20261113",
      serviceDates: { startDate: "20261113", endDate: "20261113", dueDate: "20261113" },
    });
    expect(sdk.issueCreditNoteC).not.toHaveBeenCalled();
  });

  test("the amount goes in pesos with two decimals: 6750050 cents are 67500.5 pesos", async () => {
    sdk.issueInvoiceC.mockResolvedValue(caeResponse());

    await new ArcaIssuer(CONFIG, db).authorize({ ...INVOICE_REQUEST, amountArsMinor: 6_750_050 });

    expect(sdk.issueInvoiceC.mock.calls[0][0]).toMatchObject({ total: 67500.5 });
  });

  test("it signs in with the configured certificate and key for wsfe, and issues on the configured point of sale", async () => {
    sdk.issueInvoiceC.mockResolvedValue(caeResponse());

    await new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST);

    expect(sdk.wsaaConfigs.at(-1)).toMatchObject({
      environment: "homologacion",
      cuit: "20111111112",
      cert: TEST_CERT_PEM,
      key: TEST_KEY_PEM,
      service: "wsfe",
    });
    expect(sdk.wsfeConfigs.at(-1)).toMatchObject({ environment: "homologacion", cuit: "20111111112", pointOfSale: 5 });
  });

  test("the library picks the number itself (last + 1): the issuer gives back the one ARCA authorized", async () => {
    sdk.issueInvoiceC.mockResolvedValueOnce(caeResponse({ invoiceNumber: 46 }));
    sdk.issueInvoiceC.mockResolvedValueOnce(caeResponse({ invoiceNumber: 48 }));
    const issuer = new ArcaIssuer(CONFIG, db);

    await expect(issuer.authorize(INVOICE_REQUEST)).resolves.toMatchObject({ number: 46 });
    // Si ARCA autorizó otro número (alguien emitió en el medio), ese es el comprobante que existe.
    await expect(issuer.authorize({ ...INVOICE_REQUEST, number: 47 })).resolves.toMatchObject({ number: 48 });
  });

  test("a Nota de Crédito C carries its associated Factura C", async () => {
    sdk.issueCreditNoteC.mockResolvedValue(
      caeResponse({ invoiceType: 13, invoiceNumber: 1, date: "20261120", caeExpiry: "20261130" }),
    );

    const authorized = await new ArcaIssuer(CONFIG, db).authorize(CREDIT_REQUEST);

    expect(authorized).toEqual({ number: 1, cae: "75157992335329", caeDueOn: "2026-11-30" });
    expect(sdk.issueCreditNoteC).toHaveBeenCalledExactlyOnceWith({
      items: [{ description: expect.any(String), quantity: 1, unitPrice: 67500 }],
      associatedInvoices: [{ type: 11, pointOfSale: 5, invoiceNumber: 46, date: "20261113" }],
      buyer: FINAL_CONSUMER,
      concept: 2,
      date: "20261120",
      serviceDates: { startDate: "20261113", endDate: "20261113", dueDate: "20261120" },
    });
    expect(sdk.issueInvoiceC).not.toHaveBeenCalled();
  });

  test("lastNumber is ARCA's last authorized number of that type (FECompUltimoAutorizado)", async () => {
    sdk.getNextInvoiceNumber.mockResolvedValueOnce(46).mockResolvedValueOnce(1);
    const issuer = new ArcaIssuer(CONFIG, db);

    await expect(issuer.lastNumber("invoice")).resolves.toBe(45);
    await expect(issuer.lastNumber("credit_note")).resolves.toBe(0);

    expect(sdk.getNextInvoiceNumber.mock.calls).toEqual([[11], [13]]);
  });

  test("find reads the voucher from ARCA (FECompConsultar); error 602 means it does not exist", async () => {
    sdk.getInvoice.mockResolvedValueOnce({
      invoiceType: 11,
      pointOfSale: 5,
      invoiceNumber: 46,
      date: "20261113",
      concept: 2,
      docType: 99,
      docNumber: 0,
      total: 67500,
      net: 67500,
      vat: 0,
      cae: "75157992335329",
      caeExpiry: "20261123",
      result: "A",
    });
    sdk.getInvoice.mockRejectedValueOnce(
      arcaErrors(602, "No existen datos en nuestros registros para los parametros ingresados."),
    );
    const issuer = new ArcaIssuer(CONFIG, db);

    await expect(issuer.find("invoice", 46)).resolves.toEqual({
      number: 46,
      date: "2026-11-13",
      amountArsMinor: 6_750_000,
      cae: "75157992335329",
      caeDueOn: "2026-11-23",
    });
    await expect(issuer.find("credit_note", 2)).resolves.toBeNull();

    expect(sdk.getInvoice.mock.calls).toEqual([
      [11, 46],
      [13, 2],
    ]);
  });

  test("find that cannot get an answer is ARCA unavailable, never \"it does not exist\"", async () => {
    sdk.getInvoice.mockRejectedValueOnce(arcaErrors(600, "ValidacionDeToken: No validaron las credenciales"));
    sdk.getInvoice.mockRejectedValueOnce(new ArcaNetworkError("Tiempo de espera agotado"));
    const issuer = new ArcaIssuer(CONFIG, db);

    await expect(issuer.find("invoice", 46)).rejects.toBeInstanceOf(IssuerUnavailableError);
    await expect(issuer.find("invoice", 46)).rejects.toBeInstanceOf(IssuerUnavailableError);
  });

  test("an unclear search answer (not authorized, another number, no number) is ARCA unavailable, not \"not found\"", async () => {
    const answer = {
      invoiceType: 11,
      pointOfSale: 5,
      invoiceNumber: 46,
      date: "20261113",
      concept: 2,
      docType: 99,
      docNumber: 0,
      total: 67500,
      net: 67500,
      vat: 0,
      cae: "75157992335329",
      caeExpiry: "20261123",
      result: "A",
    };
    const issuer = new ArcaIssuer(CONFIG, db);

    for (const unclear of [{ result: "R" }, { result: undefined }, { invoiceNumber: 47 }, { invoiceNumber: Number.NaN }]) {
      sdk.getInvoice.mockResolvedValueOnce({ ...answer, ...unclear });

      await expect(issuer.find("invoice", 46), JSON.stringify(unclear)).rejects.toBeInstanceOf(IssuerUnavailableError);
    }
  });
});

describe("ArcaIssuer: errors", () => {
  test("a rejection by ARCA becomes IssuerRejectedError with ARCA's codes and messages", async () => {
    sdk.issueInvoiceC.mockRejectedValue(
      new ArcaRejectionError(
        "ARCA rechazó el comprobante: El campo Condicion Frente al IVA del receptor es obligatorio",
        ["El campo Condicion Frente al IVA del receptor es obligatorio"],
        { invoiceType: 11, pointOfSale: 5, invoiceNumber: 46, result: "R" },
        "una pista de la librería",
        [{ code: 10246, message: "El campo Condicion Frente al IVA del receptor es obligatorio" }],
      ),
    );

    const error = await new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IssuerRejectedError);
    expect((error as IssuerRejectedError).codes).toEqual(["10246"]);
    expect((error as IssuerRejectedError).message).toContain("Condicion Frente al IVA del receptor es obligatorio");
  });

  test("an error answer from ARCA (Errors) is a rejection with its codes; a library check is a rejection too", async () => {
    sdk.issueInvoiceC.mockRejectedValueOnce(arcaErrors(10016, "El numero de comprobante no es el esperado"));
    sdk.issueInvoiceC.mockRejectedValueOnce(new ArcaValidationError("Punto de venta inválido", { pointOfSale: 5 }));
    const issuer = new ArcaIssuer(CONFIG, db);

    const answered = await issuer.authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);
    const checked = await issuer.authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);

    expect(answered).toBeInstanceOf(IssuerRejectedError);
    expect((answered as IssuerRejectedError).codes).toEqual(["10016"]);
    expect(checked).toBeInstanceOf(IssuerRejectedError);
  });

  test("ARCA's own infrastructure errors (500, 501, 502) are ARCA unavailable, not a rejection", async () => {
    const issuer = new ArcaIssuer(CONFIG, db);

    for (const [code, message] of [
      [500, "Error interno de aplicación"],
      [501, "Error interno de base de datos"],
      [502, "Error interno - Transacción activa"],
    ] as const) {
      sdk.issueInvoiceC.mockRejectedValueOnce(arcaErrors(code, message));

      const error = await issuer.authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);

      expect(error, String(code)).toBeInstanceOf(IssuerUnavailableError);
      expect((error as Error).message, String(code)).toContain(String(code));
    }
  });

  test("an authorization answer that cannot be read is ARCA unavailable: it may have been authorized", async () => {
    const issuer = new ArcaIssuer(CONFIG, db);

    for (const unreadable of [{ cae: "" }, { cae: "sin-cae" }, { caeExpiry: "mañana" }, { invoiceNumber: Number.NaN }]) {
      sdk.issueInvoiceC.mockResolvedValueOnce(caeResponse(unreadable));

      await expect(issuer.authorize(INVOICE_REQUEST), JSON.stringify(unreadable)).rejects.toBeInstanceOf(
        IssuerUnavailableError,
      );
    }
  });

  test("a check of the library that refuses the data keeps its fixed reason", async () => {
    sdk.issueInvoiceC.mockRejectedValueOnce(
      new ArcaValidationError(
        "Para importes mayores o iguales a $10.000.000 es obligatorio identificar al comprador (RG 5866/2026).",
        { total: 10_000_000 },
      ),
    );

    const error = await new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IssuerRejectedError);
    expect((error as Error).message).toContain("$10.000.000 es obligatorio identificar al comprador");
  });

  test("no access, no network or an unreadable answer is ARCA unavailable", async () => {
    for (const failure of [
      new ArcaAuthError("Error AFIP WSAA: El CEE ya posee un TA valido"),
      new ArcaNetworkError("Error de red al comunicarse con ARCA"),
      new ArcaError("Respuesta WSFE inválida", "PARSE_ERROR", { xml: "<roto/>" }),
      new TypeError("Cannot read properties of undefined"),
    ]) {
      sdk.issueInvoiceC.mockRejectedValueOnce(failure);

      await expect(new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST), failure.name).rejects.toBeInstanceOf(
        IssuerUnavailableError,
      );
    }
  });

  test("a library error that carries the certificate, the key or the ticket reaches neither lastError nor the logs", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const leaks = [
      new ArcaAuthError(`Error al firmar TRA con ${TEST_KEY_PEM}`, { originalError: new Error(TEST_CERT_PEM) }),
      new Error(`falló con ${pemBodyLines(TEST_CERT_PEM)[0]} y ${fakeTicket(1).token}`),
      new ArcaRejectionError(
        "ARCA rechazó el comprobante",
        [`Motivo con la clave ${TEST_KEY_PEM}`],
        { xml: TEST_CERT_PEM },
        undefined,
        [{ code: 10016, message: `Motivo con la clave ${pemBodyLines(TEST_KEY_PEM)[1]} y la firma ${fakeTicket(1).sign}` }],
      ),
    ];

    for (const leak of leaks) {
      // El error del emisor ya sale limpio, sin contar con que el dominio lo vuelva a limpiar.
      sdk.issueInvoiceC.mockRejectedValueOnce(leak);
      const thrown = await new ArcaIssuer(CONFIG, db).authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);
      expect(thrown, leak.name).toBeInstanceOf(Error);
      expectNoSecrets(JSON.stringify({ message: (thrown as Error).message, codes: (thrown as { codes?: unknown }).codes }));

      // Una base nueva por caso: sin intentos sin respuesta de los anteriores que frenen el pedido.
      const fresh = await createTestDb();
      sdk.issueInvoiceC.mockRejectedValueOnce(leak);
      const saleId = await insertCollectedSale(fresh);

      const row = await invoiceSale(fresh, new ArcaIssuer(CONFIG, fresh), CONFIG, saleId, NOW);

      expect(row?.status, leak.name).toBe("pending");
      expect(row?.lastError, leak.name).toBeTruthy();
      expectNoSecrets(String(row?.lastError));
    }
    const output = JSON.stringify([...logged.mock.calls, ...warned.mock.calls]);
    expectNoSecrets(output);
  });
});

describe("ArcaIssuer: the access ticket", () => {
  test("is saved to arca_tickets and read back from there by the next issuer, without asking ARCA again", async () => {
    await new ArcaIssuer(CONFIG, db).lastNumber("invoice");

    const rows = await db.select().from(arcaTickets);
    expect(rows).toHaveLength(1);
    expect(rows[0].token).toBe(fakeTicket(1).token);
    expect(rows[0].sign).toBe(fakeTicket(1).sign);
    expect(rows[0].key).toContain("homologacion");
    expect(sdk.ticketsRequested).toBe(1);

    await new ArcaIssuer(CONFIG, db).lastNumber("invoice");

    expect(sdk.ticketsRequested).toBe(1);
    expect(sdk.wsfeConfigs.at(-1)?.ticket.token).toBe(fakeTicket(1).token);
  });

  test("a stored ticket is read with its 12 hours, and an expired one is not handed out", async () => {
    const storage = arcaTicketStorage(db);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await storage.save("20111111112", "homologacion", { ...fakeTicket(1), expirationTime: expiresAt });
    const stored = await storage.get("20111111112", "homologacion");

    expect(stored).toEqual({
      token: fakeTicket(1).token,
      sign: fakeTicket(1).sign,
      expirationTime: expiresAt,
      generationTime: new Date(expiresAt.getTime() - ACCESS_TICKET_MS),
    });
    await expect(storage.get("20111111112", "produccion")).resolves.toBeNull();

    await storage.save("20111111112", "homologacion", { ...fakeTicket(2), expirationTime: new Date(Date.now() - 1000) });
    await expect(storage.get("20111111112", "homologacion")).resolves.toBeNull();
    expect(await db.select().from(arcaTickets)).toHaveLength(1);
  });

  test("a failing database never hands its error (with the token in the query) to the library: logged by name only", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      select: () => {
        throw new Error(`Failed query: select ... params: ${fakeTicket(1).token}`);
      },
      insert: () => {
        throw new Error(`Failed query: insert ... params: ${fakeTicket(1).token},${fakeTicket(1).sign}`);
      },
    } as unknown as Db;
    const storage = arcaTicketStorage(broken);

    await expect(storage.save("20111111112", "homologacion", fakeTicket(1))).resolves.toBeUndefined();
    await expect(storage.get("20111111112", "homologacion")).resolves.toBeNull();

    expect(logged).toHaveBeenCalledTimes(2);
    expectNoSecrets(JSON.stringify(logged.mock.calls));
  });
});

describe("cleanErrorText", () => {
  test("skips what is not a text instead of failing, and still hides the secrets that are", () => {
    const secretsWithGaps = [undefined, null, 42, TEST_KEY_PEM] as unknown as string[];

    const clean = cleanErrorText(`falló con ${TEST_KEY_PEM}`, secretsWithGaps);

    expect(clean).toContain("falló con");
    expectNoSecrets(clean);
    expect(cleanErrorText(undefined as unknown as string)).toBe("");
  });
});

describe("arca-sdk 3.0.0 itself", () => {
  test("still has the methods the issuer uses, including the last number it keeps out of its types", async () => {
    const actual = await vi.importActual<typeof import("arca-sdk")>("arca-sdk");
    const wsfe = actual.WsfeService.prototype as unknown as Record<string, unknown>;

    for (const method of ["issueInvoiceC", "issueCreditNoteC", "getInvoice", "getNextInvoiceNumber"]) {
      expect(typeof wsfe[method], method).toBe("function");
    }
    expect(typeof actual.WsaaService.prototype.login).toBe("function");
  });
});
