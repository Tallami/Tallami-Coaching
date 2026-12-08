import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { requireAdmin } from "@/admin/auth/require-admin";
import {
  dismissCreditNoteAction,
  issueAllManualInvoicesAction,
  issueCreditNoteAction,
  issueManualInvoiceAction,
  issueSaleCreditNoteAction,
  retryAllVouchersAction,
  retryVoucherAction,
  shareVoucherAction,
} from "@/app/admin/facturacion/comprobantes-actions";
import { getDb, type Db } from "@/db/client";
import { createTestDb } from "../helpers/db";
import { insertCollectedSale, saleRow } from "../helpers/invoicing";

// Las acciones del panel sobre los comprobantes: cada una pide la sesión antes de tocar nada, y con la facturación
// apagada dicen qué falta (nombres de variables, nunca valores) en vez de tirar un error. Lo que hacen con ARCA
// se prueba en `invoicing-panel-actions.test.ts`, contra un emisor en memoria.

vi.mock("@/admin/auth/require-admin", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: vi.fn(),
}));

const NO_SESSION = "NEXT_REDIRECT /admin/login";
const SALE_ID = "8f4f3f64-7c5c-4a43-9d4c-3f6a3a2f1b10";
const ARCA_VARIABLES = [
  "ARCA_ENVIRONMENT",
  "ARCA_CUIT",
  "ARCA_POINT_OF_SALE",
  "ARCA_CERT",
  "ARCA_KEY",
  "ARCA_FAKE_URL",
  "ARCA_ISSUER_NAME",
  "ARCA_ISSUER_ADDRESS",
  "ARCA_ISSUER_GROSS_INCOME",
  "ARCA_ISSUER_ACTIVITY_START",
];

const ACTIONS: Array<[string, () => Promise<unknown>]> = [
  ["retryVoucherAction", () => retryVoucherAction(SALE_ID)],
  ["retryAllVouchersAction", () => retryAllVouchersAction()],
  ["issueManualInvoiceAction", () => issueManualInvoiceAction(SALE_ID)],
  ["issueAllManualInvoicesAction", () => issueAllManualInvoicesAction()],
  ["issueCreditNoteAction", () => issueCreditNoteAction(SALE_ID, new FormData())],
  ["issueSaleCreditNoteAction", () => issueSaleCreditNoteAction(SALE_ID, new FormData())],
  ["dismissCreditNoteAction", () => dismissCreditNoteAction(SALE_ID)],
  ["shareVoucherAction", () => shareVoucherAction(SALE_ID, true)],
];

let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  vi.mocked(requireAdmin).mockReset();
  vi.mocked(requireAdmin).mockResolvedValue(undefined);
  vi.mocked(getDb).mockReset();
  vi.mocked(getDb).mockResolvedValue(db);
  for (const name of ARCA_VARIABLES) vi.stubEnv(name, "");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("without a session", () => {
  test.each(ACTIONS)("%s fails before it opens the database", async (_name, run) => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error(NO_SESSION));

    await expect(run()).rejects.toThrow(NO_SESSION);

    expect(getDb).not.toHaveBeenCalled();
  });
});

describe("with the automatic invoicing off", () => {
  test.each(ACTIONS.filter(([name]) => name !== "shareVoucherAction"))(
    "%s says what is missing, by name, and does not touch a sale",
    async (_name, run) => {
      vi.stubEnv("ARCA_CUIT", "20111111112");
      vi.stubEnv("ARCA_ISSUER_NAME", "Un nombre que no se tiene que repetir");

      const outcome = (await run()) as { tone: string; message: string };

      expect(outcome.tone).toBe("error");
      expect(outcome.message).toContain("La facturación automática está apagada: faltan ");
      expect(outcome.message).toContain("ARCA_ENVIRONMENT");
      expect(outcome.message).not.toContain("20111111112");
      expect(outcome.message).not.toContain("Un nombre que no se tiene que repetir");
    },
  );

  test("issuing one invoice by hand leaves the sale as it was", async () => {
    const saleId = await insertCollectedSale(db);

    await issueManualInvoiceAction(saleId);

    expect((await saleRow(db, saleId)).invoiceStatus).toBe("pending");
  });

  test("sharing a voucher does not need ARCA: a voucher that does not exist is a plain refusal", async () => {
    const outcome = await shareVoucherAction("00000000-0000-4000-8000-000000000000", true);

    expect(outcome).toMatchObject({ tone: "error" });
    expect((outcome as { message: string }).message).not.toContain("apagada");
  });
});

describe("a failure of the database", () => {
  test("is answered with a plain message, not thrown, and without its text", async () => {
    vi.mocked(getDb).mockRejectedValue(new Error("postgres://usuario:clave@host/base no responde"));
    vi.stubEnv("ARCA_ENVIRONMENT", "local");
    vi.stubEnv("ARCA_CUIT", "20111111112");
    vi.stubEnv("ARCA_POINT_OF_SALE", "5");
    vi.stubEnv("ARCA_FAKE_URL", "http://127.0.0.1:9");
    vi.stubEnv("ARCA_ISSUER_NAME", "Emisor");
    vi.stubEnv("ARCA_ISSUER_ADDRESS", "Calle 1");
    vi.stubEnv("ARCA_ISSUER_GROSS_INCOME", "901");
    vi.stubEnv("ARCA_ISSUER_ACTIVITY_START", "2024-03-01");

    const outcome = (await retryAllVouchersAction()) as { tone: string; message: string };

    expect(outcome.tone).toBe("error");
    expect(outcome.message).not.toContain("clave");
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toContain("clave@host");
  });
});
