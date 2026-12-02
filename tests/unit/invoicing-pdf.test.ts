import QRCode from "qrcode";
import { describe, expect, test } from "vitest";
import type { VoucherRow } from "@/invoicing/vouchers";
import { renderVoucherPdf, voucherFileName, voucherQrUrl } from "@/invoicing/pdf";
import { TEST_INVOICING_CONFIG, TEST_PRODUCTION_CONFIG } from "../helpers/invoicing";
import { readPdf } from "../helpers/pdf-text";

const INVOICE: VoucherRow = {
  id: "11111111-1111-4111-8111-111111111111",
  saleId: "22222222-2222-4222-8222-222222222222",
  kind: "invoice",
  number: 46,
  issuedOn: "2026-11-13",
  amountArsMinor: 6_750_000,
  status: "authorized",
  late: false,
  cae: "76123456789012",
  caeDueOn: "2026-11-23",
  lastError: null,
  sharedAt: null,
  associatedVoucherId: null,
  environment: "produccion",
  pointOfSale: 5,
  serviceFrom: "2026-11-13",
  serviceTo: "2026-11-13",
  paymentDue: "2026-11-13",
};

const CREDIT_NOTE: VoucherRow = {
  ...INVOICE,
  id: "33333333-3333-4333-8333-333333333333",
  kind: "credit_note",
  number: 3,
  issuedOn: "2026-11-20",
  caeDueOn: "2026-11-30",
  associatedVoucherId: INVOICE.id,
};

const SALE = { item: "vodRecorded", description: null } as const;
async function textsOf(voucher: VoucherRow, associated?: Parameters<typeof renderVoucherPdf>[3]) {
  return readPdf(await renderVoucherPdf(voucher, SALE, TEST_PRODUCTION_CONFIG, associated));
}

describe("renderVoucherPdf: a Factura C", () => {
  test("is a one-page PDF with everything ARCA asks of a Factura C", async () => {
    const pdf = await textsOf(INVOICE);

    expect(pdf.raw.startsWith("%PDF-")).toBe(true);
    expect(pdf.pages).toBe(1);
    expect(pdf.texts).toEqual(
      expect.arrayContaining([
        "FACTURA",
        "C",
        "COD. 11",
        "ORIGINAL",
        "00005-00000046",
        "13/11/2026",
        "Emisor de Prueba",
        "20111111112",
        "Calle Falsa 123, CABA",
        "901-111111-2",
        "01/03/2024",
        "Responsable Monotributo",
        "A CONSUMIDOR FINAL",
        "VOD review de 3 partidas",
        "$ 67.500,00",
        "76123456789012",
        "23/11/2026",
        "Comprobante emitido por ARCA",
      ]),
    );
  });

  test("shows the billed period and the payment due date", async () => {
    const pdf = await textsOf({ ...INVOICE, serviceFrom: "2026-11-10", serviceTo: "2026-11-12", paymentDue: "2026-11-14" });

    expect(pdf.texts).toEqual(expect.arrayContaining(["10/11/2026", "12/11/2026", "14/11/2026"]));
  });

  test("draws the QR as rectangles: at least one per dark module", async () => {
    const pdf = await textsOf(INVOICE);
    const qr = QRCode.create(voucherQrUrl(INVOICE, TEST_PRODUCTION_CONFIG.issuer.cuit), { errorCorrectionLevel: "M" });
    const dark = qr.modules.data.reduce((count: number, bit: number) => count + (bit ? 1 : 0), 0);

    expect(pdf.rectangles).toBeGreaterThanOrEqual(dark);
  });

  test("names the service of a sale of another kind with its own description", async () => {
    const bytes = await renderVoucherPdf(
      INVOICE,
      { item: "other", description: "Sesión especial de scrims" },
      TEST_PRODUCTION_CONFIG,
    );

    expect((await readPdf(bytes)).texts).toContain("Sesión especial de scrims");
  });

  test("is a real invoice in production and says nothing about being a test", async () => {
    const pdf = await textsOf(INVOICE);

    expect(pdf.texts.join("\n")).not.toMatch(/PRUEBA|SIN VALIDEZ/);
  });

  test.each(["homologacion", "local"] as const)("is marked as a test, without fiscal validity, in %s", async (environment) => {
    const bytes = await renderVoucherPdf({ ...INVOICE, environment }, SALE, TEST_INVOICING_CONFIG);

    expect((await readPdf(bytes)).texts).toContain("COMPROBANTE DE PRUEBA — SIN VALIDEZ FISCAL");
  });

  test("refuses to draw a voucher that ARCA has not authorized", async () => {
    await expect(renderVoucherPdf({ ...INVOICE, status: "pending", cae: null, caeDueOn: null }, SALE, TEST_PRODUCTION_CONFIG)).rejects.toThrow();
    await expect(renderVoucherPdf({ ...INVOICE, number: null }, SALE, TEST_PRODUCTION_CONFIG)).rejects.toThrow();
  });
});

describe("renderVoucherPdf: a Nota de Crédito C", () => {
  test("says NOTA DE CRÉDITO, code 13 and names the invoice it cancels", async () => {
    const pdf = await textsOf(CREDIT_NOTE, { number: 46, pointOfSale: 5, issuedOn: "2026-11-13" });

    expect(pdf.texts).toEqual(
      expect.arrayContaining(["NOTA DE CRÉDITO", "C", "COD. 13", "00005-00000003", "20/11/2026"]),
    );
    expect(pdf.texts.join("\n")).toContain("Factura C 00005-00000046 del 13/11/2026");
    expect(pdf.texts).not.toContain("FACTURA");
  });
});

describe("voucherQrUrl", () => {
  test("is the official ARCA URL, with the data of the voucher and raw base64", () => {
    const url = voucherQrUrl(INVOICE, "20-11111111-2");

    expect(url.startsWith("https://www.arca.gob.ar/fe/qr/?p=")).toBe(true);
    const encoded = url.slice("https://www.arca.gob.ar/fe/qr/?p=".length);
    expect(JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))).toEqual({
      ver: 1,
      fecha: "2026-11-13",
      cuit: 20111111112,
      ptoVta: 5,
      tipoCmp: 11,
      nroCmp: 46,
      importe: 67500,
      moneda: "PES",
      ctz: 1,
      tipoCodAut: "E",
      codAut: 76123456789012,
    });
  });

  test("a credit note carries type 13", () => {
    const url = voucherQrUrl(CREDIT_NOTE, "20111111112");
    const encoded = url.slice(url.indexOf("p=") + 2);

    expect(JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))).toMatchObject({ tipoCmp: 13, nroCmp: 3 });
  });
});

describe("voucherFileName", () => {
  test("is the type and the number, in lowercase", () => {
    expect(voucherFileName(INVOICE)).toBe("factura-c-00005-00000046.pdf");
    expect(voucherFileName(CREDIT_NOTE)).toBe("nota-de-credito-c-00005-00000003.pdf");
  });
});
