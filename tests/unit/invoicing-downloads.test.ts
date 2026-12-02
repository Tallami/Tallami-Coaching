// Quién puede bajar el PDF de un comprobante: Tallami desde el panel (los autorizados) y el alumno dueño desde su
// portal, solo si Tallami se lo compartió. Todo lo demás es un 404 sin cuerpo que no dice si el comprobante existe.

import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { requireAdmin } from "@/admin/auth/require-admin";
import { getDb, type Db } from "@/db/client";
import { customers, electronicVouchers, portalAccounts, sales } from "@/db/schema";
import { voucherPdfForAdmin, voucherPdfForStudent } from "@/invoicing/downloads";
import type { InvoicingSetup } from "@/invoicing/config";
import { PORTAL_COOKIE, createPortalSession } from "@/portal/sessions";
import { createTestDb } from "../helpers/db";
import { TEST_PRODUCTION_CONFIG } from "../helpers/invoicing";
import { readPdf } from "../helpers/pdf-text";
import { insertTestAccount, insertTestCustomer, insertTestSale } from "../helpers/portal";

vi.mock("@/admin/auth/require-admin", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/db/client", () => ({ getDb: vi.fn() }));

const NO_SESSION = "NEXT_REDIRECT /admin/login";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const ON: InvoicingSetup = { on: true, config: TEST_PRODUCTION_CONFIG };
const OFF: InvoicingSetup = { on: false, missing: ["ARCA_CUIT"] };
const ISSUER_NAME = TEST_PRODUCTION_CONFIG.issuer.name;

/** Las variables que encienden la facturación con el emisor falso de esta máquina (lo que lee la ruta). */
const ARCA_ENV = {
  ARCA_ENVIRONMENT: "local",
  ARCA_CUIT: "20111111112",
  ARCA_POINT_OF_SALE: "5",
  ARCA_FAKE_URL: "http://127.0.0.1:9",
  ARCA_ISSUER_NAME: ISSUER_NAME,
  ARCA_ISSUER_ADDRESS: "Calle Falsa 123, CABA",
  ARCA_ISSUER_GROSS_INCOME: "901-111111-2",
  ARCA_ISSUER_ACTIVITY_START: "2024-03-01",
};

let db: Db;
let number = 100;

beforeAll(async () => {
  db = await createTestDb();
});

beforeEach(async () => {
  vi.mocked(requireAdmin).mockReset();
  vi.mocked(getDb).mockReset();
  vi.mocked(getDb).mockResolvedValue(db);
  vi.unstubAllEnvs();
  await db.delete(electronicVouchers);
  await db.delete(portalAccounts);
  await db.delete(sales);
  await db.delete(customers);
});

interface Student {
  customerId: string;
  saleId: string;
  cookie: string;
}

async function student(name: string): Promise<Student> {
  const customerId = await insertTestCustomer(db, name);
  const saleId = await insertTestSale(db, customerId, { item: "vodRecorded", currency: "ARS", amountArsMinor: 6_750_000 });
  const accountId = await insertTestAccount(db, { customerId, displayName: name });
  const token = await createPortalSession(db, accountId);
  return { customerId, saleId, cookie: `${PORTAL_COOKIE}=${token}` };
}

/** Un comprobante de la venta; por defecto una factura autorizada y todavía sin compartir. */
async function voucherOf(
  saleId: string,
  overrides: Partial<typeof electronicVouchers.$inferInsert> = {},
): Promise<string> {
  number += 1;
  const kind = overrides.kind ?? "invoice";
  const [row] = await db
    .insert(electronicVouchers)
    .values({
      saleId,
      kind,
      voucherType: kind === "invoice" ? 11 : 13,
      environment: "produccion",
      pointOfSale: 5,
      number,
      issuedOn: "2026-11-13",
      amountArsMinor: 6_750_000,
      serviceFrom: "2026-11-13",
      serviceTo: "2026-11-13",
      paymentDue: "2026-11-13",
      cae: "76123456789012",
      caeDueOn: "2026-11-23",
      status: "authorized",
      ...overrides,
    })
    .returning({ id: electronicVouchers.id });
  return row.id;
}

const SHARED = new Date("2026-11-14T12:00:00.000Z");

describe("voucherPdfForStudent", () => {
  test("gives the PDF of a shared, authorized voucher of the student's own sale", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });

    const pdf = await voucherPdfForStudent(db, ana.customerId, id, ON);

    expect(pdf?.fileName).toBe(`factura-c-00005-${String(number).padStart(8, "0")}.pdf`);
    expect((await readPdf(pdf!.bytes)).texts).toContain("VOD review de 3 partidas");
  });

  test("is null for the voucher of another student", async () => {
    const ana = await student("Ana");
    const beto = await student("Beto");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });

    expect(await voucherPdfForStudent(db, beto.customerId, id, ON)).toBeNull();
  });

  test("is null while the voucher is not shared", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId);

    expect(await voucherPdfForStudent(db, ana.customerId, id, ON)).toBeNull();
  });

  test("is null again when Tallami stops sharing it", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });
    await db.update(electronicVouchers).set({ sharedAt: null });

    expect(await voucherPdfForStudent(db, ana.customerId, id, ON)).toBeNull();
  });

  test("is null for a voucher that is not authorized, even with a shared date", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED, status: "pending", cae: null, caeDueOn: null, number: null });

    expect(await voucherPdfForStudent(db, ana.customerId, id, ON)).toBeNull();
  });

  test("is null for an unknown id, something that is not an id and a customer that is not an id", async () => {
    const ana = await student("Ana");
    await voucherOf(ana.saleId, { sharedAt: SHARED });

    expect(await voucherPdfForStudent(db, ana.customerId, UNKNOWN_ID, ON)).toBeNull();
    expect(await voucherPdfForStudent(db, ana.customerId, "no-es-un-id", ON)).toBeNull();
    expect(await voucherPdfForStudent(db, "no-es-un-id", UNKNOWN_ID, ON)).toBeNull();
  });

  test("is null while the invoicing is off: there is no issuer to print", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });

    expect(await voucherPdfForStudent(db, ana.customerId, id, OFF)).toBeNull();
  });

  test("a shared credit note names the invoice it cancels", async () => {
    const ana = await student("Ana");
    const invoice = await voucherOf(ana.saleId, { sharedAt: SHARED });
    const note = await voucherOf(ana.saleId, { kind: "credit_note", associatedVoucherId: invoice, sharedAt: SHARED });

    const pdf = await voucherPdfForStudent(db, ana.customerId, note, ON);

    expect(pdf?.fileName).toMatch(/^nota-de-credito-c-00005-\d{8}\.pdf$/);
    expect((await readPdf(pdf!.bytes)).texts.join("\n")).toMatch(/Factura C 00005-\d{8} del 13\/11\/2026/);
  });
});

describe("voucherPdfForAdmin", () => {
  test("gives the PDF of an authorized voucher even if it is not shared", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId);

    const pdf = await voucherPdfForAdmin(db, id, ON);

    expect(pdf).not.toBeNull();
    expect((await readPdf(pdf!.bytes)).texts).toContain(ISSUER_NAME);
  });

  test("is null for a pending voucher, an unknown id and the invoicing off", async () => {
    const ana = await student("Ana");
    const pending = await voucherOf(ana.saleId, { status: "pending", cae: null, caeDueOn: null, number: null });
    const authorized = await voucherOf(ana.saleId, { kind: "credit_note", associatedVoucherId: pending });

    expect(await voucherPdfForAdmin(db, pending, ON)).toBeNull();
    expect(await voucherPdfForAdmin(db, UNKNOWN_ID, ON)).toBeNull();
    expect(await voucherPdfForAdmin(db, "no-es-un-id", ON)).toBeNull();
    expect(await voucherPdfForAdmin(db, authorized, OFF)).toBeNull();
  });
});

/** Lo que se puede ver de una respuesta. */
async function seen(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    bytes: Buffer.from(await response.arrayBuffer()),
  };
}

describe("the portal route /api/portal/comprobantes/[id]", () => {
  async function portalGet(id: string, cookie?: string): Promise<Response> {
    for (const [name, value] of Object.entries(ARCA_ENV)) vi.stubEnv(name, value);
    const { GET } = await import("@/app/api/portal/comprobantes/[id]/route");
    const request = new NextRequest(`http://localhost/api/portal/comprobantes/${id}`, {
      headers: cookie ? { cookie } : {},
    });
    return GET(request, { params: Promise.resolve({ id }) });
  }

  async function expectNotFound(response: Response) {
    const result = await seen(response);
    expect(result.status).toBe(404);
    expect(result.bytes).toHaveLength(0);
    expect(result.headers["content-type"]).toBeUndefined();
    return result;
  }

  test("gives a shared voucher to its owner, with the headers of a private PDF and a download name", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });

    const result = await seen(await portalGet(id, ana.cookie));

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("application/pdf");
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.headers["x-content-type-options"]).toBe("nosniff");
    expect(result.headers["content-disposition"]).toMatch(/filename="factura-c-00005-\d{8}\.pdf"/);
    expect(result.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });

  test("answers 404 with no body without a session, and does not open the database", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });
    vi.mocked(getDb).mockClear();

    await expectNotFound(await portalGet(id));

    expect(getDb).not.toHaveBeenCalled();
  });

  test("answers 404 to another student, to a voucher not shared and to an unknown id: the same for all", async () => {
    const ana = await student("Ana");
    const beto = await student("Beto");
    const shared = await voucherOf(ana.saleId, { sharedAt: SHARED });
    const hidden = await voucherOf(beto.saleId);

    const other = await expectNotFound(await portalGet(shared, beto.cookie));
    const notShared = await expectNotFound(await portalGet(hidden, beto.cookie));
    const unknown = await expectNotFound(await portalGet(UNKNOWN_ID, beto.cookie));
    const garbage = await expectNotFound(await portalGet("no-es-un-id", beto.cookie));

    for (const result of [notShared, unknown, garbage]) expect(result.headers).toEqual(other.headers);
  });

  test("answers 404 while the invoicing is off", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });
    for (const name of Object.keys(ARCA_ENV)) vi.stubEnv(name, "");
    const { GET } = await import("@/app/api/portal/comprobantes/[id]/route");

    const response = await GET(
      new NextRequest(`http://localhost/api/portal/comprobantes/${id}`, { headers: { cookie: ana.cookie } }),
      { params: Promise.resolve({ id }) },
    );

    await expectNotFound(response);
  });

  test("the PDF it serves is the voucher of the student, with the issuer inside", async () => {
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });

    const result = await seen(await portalGet(id, ana.cookie));

    expect((await readPdf(new Uint8Array(result.bytes))).texts).toContain(ISSUER_NAME);
  });
});

describe("the panel route /admin/facturacion/comprobantes/[id]", () => {
  async function panelGet(id: string): Promise<Response> {
    for (const [name, value] of Object.entries(ARCA_ENV)) vi.stubEnv(name, value);
    const { GET } = await import("@/app/admin/facturacion/comprobantes/[id]/route");
    return GET(new NextRequest(`http://localhost/admin/facturacion/comprobantes/${id}`), {
      params: Promise.resolve({ id }),
    });
  }

  test("checks the session before anything else: without one it redirects and does not touch the database", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error(NO_SESSION));
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId, { sharedAt: SHARED });
    vi.mocked(getDb).mockClear();

    await expect(panelGet(id)).rejects.toThrow(NO_SESSION);

    expect(getDb).not.toHaveBeenCalled();
  });

  test("gives the PDF of an authorized voucher, shared or not, with a download name", async () => {
    vi.mocked(requireAdmin).mockResolvedValue(undefined as never);
    const ana = await student("Ana");
    const id = await voucherOf(ana.saleId);

    const result = await seen(await panelGet(id));

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("application/pdf");
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.headers["x-content-type-options"]).toBe("nosniff");
    expect(result.headers["content-disposition"]).toMatch(/filename="factura-c-00005-\d{8}\.pdf"/);
  });

  test("answers 404 with no body to a pending voucher and to an unknown id", async () => {
    vi.mocked(requireAdmin).mockResolvedValue(undefined as never);
    const ana = await student("Ana");
    const pending = await voucherOf(ana.saleId, { status: "pending", cae: null, caeDueOn: null, number: null });

    for (const id of [pending, UNKNOWN_ID, "no-es-un-id"]) {
      const result = await seen(await panelGet(id));
      expect(result.status).toBe(404);
      expect(result.bytes).toHaveLength(0);
    }
  });
});
