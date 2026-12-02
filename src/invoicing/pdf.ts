// El PDF de una factura (o nota de crédito) C autorizada por ARCA: se arma al pedirlo, con lo guardado, y lleva
// lo que ARCA exige de una Factura C (emisor, receptor, detalle, total, período, vencimiento del pago, CAE y su
// vencimiento) más el QR oficial. Los datos del emisor salen de la configuración del servidor y aparecen solo
// acá: ninguna otra parte del sitio los muestra.
//
// Fuentes estándar de PDF (Helvetica, sin archivos de fuentes) y el QR dibujado como cuadrados a partir de la
// matriz de `qrcode`: nada que dependa de imágenes ni de un canvas. Un comprobante de homologación o `local` lleva
// bien a la vista que es de prueba y no vale ante ARCA.

import { generateQRUrl, type CAEResponse } from "arca-sdk";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import { ITEM_LABELS, type SaleItem } from "@/admin/catalog";
import type { InvoicingConfig } from "./config";
import { VOUCHER_TYPE_CODES } from "./policy";
import type { VoucherRow } from "./vouchers";

/** La factura que anula una nota de crédito: lo que el PDF de la nota nombra. */
export interface AssociatedInvoice {
  number: number;
  pointOfSale: number;
  issuedOn: string;
}

/** Lo de la venta que lleva el detalle: el servicio y, si es "otro", lo que Tallami escribió. */
export interface VoucherSale {
  item: SaleItem;
  description: string | null;
}

const TEST_NOTICE = "COMPROBANTE DE PRUEBA — SIN VALIDEZ FISCAL";

const PAGE = { width: 595.28, height: 841.89, margin: 36 } as const;
const CONTENT_WIDTH = PAGE.width - PAGE.margin * 2;
const QR_SIDE = 100;
const INK = rgb(0.1, 0.1, 0.1);
const MUTED = rgb(0.38, 0.38, 0.38);
const BAND = rgb(0.92, 0.92, 0.92);
const WARNING = rgb(0.72, 0.1, 0.1);
const WHITE = rgb(1, 1, 1);

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** "00005-00000046": el punto de venta y el número, como los muestra ARCA. */
function formatNumber(pointOfSale: number, number: number): string {
  return `${pad(pointOfSale, 5)}-${pad(number, 8)}`;
}

/** "AAAA-MM-DD" → "DD/MM/AAAA". */
function formatDay(isoDay: string): string {
  const [year, month, day] = isoDay.split("-");
  return `${day}/${month}/${year}`;
}

/** Centavos de peso → "$ 67.500,00". */
function formatPesos(amountMinor: number): string {
  const pesos = Math.floor(amountMinor / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `$ ${pesos},${pad(amountMinor % 100, 2)}`;
}

const KIND_TITLES = { invoice: "FACTURA", credit_note: "NOTA DE CRÉDITO" } as const;
const KIND_FILE_PREFIXES = { invoice: "factura-c", credit_note: "nota-de-credito-c" } as const;

/** El nombre del archivo que se baja: `factura-c-00005-00000046.pdf`. */
export function voucherFileName(voucher: Pick<VoucherRow, "kind" | "pointOfSale" | "number">): string {
  return `${KIND_FILE_PREFIXES[voucher.kind]}-${formatNumber(voucher.pointOfSale, voucher.number ?? 0)}.pdf`;
}

/** La dirección del QR oficial de ARCA de un comprobante autorizado. */
export function voucherQrUrl(voucher: VoucherRow, issuerCuit: string): string {
  const response: CAEResponse = {
    invoiceType: VOUCHER_TYPE_CODES[voucher.kind],
    pointOfSale: voucher.pointOfSale,
    invoiceNumber: voucher.number ?? 0,
    date: voucher.issuedOn.replaceAll("-", ""),
    cae: voucher.cae ?? "",
    caeExpiry: (voucher.caeDueOn ?? "").replaceAll("-", ""),
    result: "A",
  };
  return generateQRUrl(response, issuerCuit, voucher.amountArsMinor / 100);
}

/** Lo que el PDF dibuja sobre una página: un texto o un rectángulo, en coordenadas desde arriba. */
class Canvas {
  constructor(
    private readonly page: PDFPage,
    private readonly regular: PDFFont,
    private readonly bold: PDFFont,
  ) {}

  /** Un texto con solo caracteres que la fuente sabe dibujar (el resto se cambia por "?"). */
  private printable(text: string, font: PDFFont): string {
    const known = new Set(font.getCharacterSet());
    return [...text.replace(/[\r\n\t]+/g, " ")].map((char) => (known.has(char.codePointAt(0) ?? 0) ? char : "?")).join("");
  }

  private y(top: number, size: number): number {
    return PAGE.height - top - size;
  }

  width(text: string, size: number, isBold = false): number {
    const font = isBold ? this.bold : this.regular;
    return font.widthOfTextAtSize(this.printable(text, font), size);
  }

  text(text: string, left: number, top: number, size: number, options: { bold?: boolean; color?: typeof INK } = {}): void {
    const font = options.bold ? this.bold : this.regular;
    this.page.drawText(this.printable(text, font), {
      x: left,
      y: this.y(top, size),
      size,
      font,
      color: options.color ?? INK,
    });
  }

  /** Un texto cuyo borde derecho queda en `right`. */
  textRight(text: string, right: number, top: number, size: number, options: { bold?: boolean } = {}): void {
    this.text(text, right - this.width(text, size, options.bold), top, size, options);
  }

  /** Un texto centrado en `center`. */
  textCentered(text: string, center: number, top: number, size: number, options: { bold?: boolean; color?: typeof INK } = {}): void {
    this.text(text, center - this.width(text, size, options.bold) / 2, top, size, options);
  }

  /** Parte `text` en líneas de hasta `maxWidth`. */
  wrap(text: string, maxWidth: number, size: number, isBold = false): string[] {
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && this.width(candidate, size, isBold) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    return line ? [...lines, line] : lines;
  }

  rect(left: number, top: number, width: number, height: number, options: { fill?: typeof INK; border?: boolean } = {}): void {
    this.page.drawRectangle({
      x: left,
      y: PAGE.height - top - height,
      width,
      height,
      color: options.fill,
      borderColor: options.border ? INK : undefined,
      borderWidth: options.border ? 0.8 : 0,
    });
  }
}

/** Una etiqueta chica seguida de su valor, en una línea; devuelve dónde termina. */
function labelled(canvas: Canvas, label: string, value: string, left: number, top: number): number {
  canvas.text(label, left, top, 8, { color: MUTED });
  const valueLeft = left + canvas.width(label, 8) + 4;
  canvas.text(value, valueLeft, top - 0.5, 9, { bold: true });
  return valueLeft + canvas.width(value, 9, true);
}

function drawTestBanner(canvas: Canvas, top: number): void {
  canvas.rect(PAGE.margin, top, CONTENT_WIDTH, 22, { fill: WARNING });
  canvas.textCentered(TEST_NOTICE, PAGE.width / 2, top + 6, 11, { bold: true, color: WHITE });
}

function drawHeader(canvas: Canvas, voucher: VoucherRow, config: InvoicingConfig, top: number): number {
  const { issuer } = config;
  const height = 130;
  const middle = PAGE.width / 2;
  canvas.rect(PAGE.margin, top, CONTENT_WIDTH, height, { border: true });
  canvas.rect(middle - 20, top, 40, 44, { fill: WHITE, border: true });
  canvas.textCentered("C", middle, top + 4, 26, { bold: true });
  canvas.textCentered(`COD. ${VOUCHER_TYPE_CODES[voucher.kind]}`, middle, top + 34, 7);

  // Izquierda: quién emite.
  const leftEdge = PAGE.margin + 10;
  const leftWidth = middle - 28 - leftEdge;
  let cursor = top + 54;
  for (const line of canvas.wrap(issuer.name, leftWidth, 13, true)) {
    canvas.text(line, leftEdge, cursor, 13, { bold: true });
    cursor += 16;
  }
  for (const line of canvas.wrap(issuer.address, leftWidth, 8.5)) {
    canvas.text(line, leftEdge, cursor, 8.5);
    cursor += 11;
  }
  cursor += 3;
  canvas.text("Condición frente al IVA:", leftEdge, cursor, 8, { color: MUTED });
  canvas.text("Responsable Monotributo", leftEdge + canvas.width("Condición frente al IVA:", 8) + 4, cursor - 0.5, 9, { bold: true });

  // Derecha: qué es y cuál es.
  const rightEdge = middle + 34;
  canvas.text(KIND_TITLES[voucher.kind], rightEdge, top + 10, 20, { bold: true });
  canvas.text("ORIGINAL", rightEdge, top + 34, 9, { bold: true });
  labelled(canvas, "Nro:", formatNumber(voucher.pointOfSale, voucher.number ?? 0), rightEdge, top + 50);
  labelled(canvas, "Fecha de emisión:", formatDay(voucher.issuedOn), rightEdge, top + 64);
  labelled(canvas, "CUIT:", issuer.cuit, rightEdge, top + 78);
  labelled(canvas, "Ingresos Brutos:", issuer.grossIncomeId, rightEdge, top + 92);
  labelled(canvas, "Inicio de actividades:", formatDay(issuer.activityStart), rightEdge, top + 106);
  return top + height;
}

function drawPeriodAndReceiver(
  canvas: Canvas,
  voucher: VoucherRow,
  associated: AssociatedInvoice | undefined,
  top: number,
): number {
  const left = PAGE.margin + 10;
  canvas.rect(PAGE.margin, top, CONTENT_WIDTH, 26, { border: true });
  const afterFrom = labelled(canvas, "Período facturado desde:", formatDay(voucher.serviceFrom), left, top + 9);
  const afterTo = labelled(canvas, "hasta:", formatDay(voucher.serviceTo), afterFrom + 18, top + 9);
  labelled(canvas, "Vto. de pago:", formatDay(voucher.paymentDue), afterTo + 18, top + 9);

  const receiverTop = top + 26;
  const lines = associated ? 3 : 2;
  canvas.rect(PAGE.margin, receiverTop, CONTENT_WIDTH, 14 * lines + 10, { border: true });
  labelled(canvas, "Receptor:", "A CONSUMIDOR FINAL", left, receiverTop + 9);
  labelled(canvas, "Condición frente al IVA:", "Consumidor Final", left, receiverTop + 23);
  if (associated) {
    const reference = `Factura C ${formatNumber(associated.pointOfSale, associated.number)} del ${formatDay(associated.issuedOn)}`;
    labelled(canvas, "Comprobante asociado:", reference, left, receiverTop + 37);
  }
  return receiverTop + 14 * lines + 10;
}

function drawDetail(canvas: Canvas, voucher: VoucherRow, sale: VoucherSale, top: number): number {
  const description =
    sale.item === "other" && sale.description?.trim() ? sale.description.trim() : ITEM_LABELS[sale.item];
  const amount = formatPesos(voucher.amountArsMinor);
  const left = PAGE.margin + 8;
  const right = PAGE.width - PAGE.margin - 8;
  const quantityRight = right - 190;
  const unitRight = right - 90;
  const descriptionWidth = quantityRight - 60 - left;

  canvas.rect(PAGE.margin, top, CONTENT_WIDTH, 18, { fill: BAND });
  canvas.text("Descripción", left, top + 5, 8, { bold: true });
  canvas.textRight("Cantidad", quantityRight, top + 5, 8, { bold: true });
  canvas.textRight("Precio unitario", unitRight, top + 5, 8, { bold: true });
  canvas.textRight("Subtotal", right, top + 5, 8, { bold: true });

  const lines = canvas.wrap(description, descriptionWidth, 9.5).slice(0, 4);
  const rowTop = top + 28;
  lines.forEach((line, index) => canvas.text(line, left, rowTop + index * 12, 9.5));
  canvas.textRight("1,00", quantityRight, rowTop, 9.5);
  canvas.textRight(amount, unitRight, rowTop, 9.5);
  canvas.textRight(amount, right, rowTop, 9.5);
  return rowTop + Math.max(lines.length, 1) * 12 + 10;
}

function drawTotal(canvas: Canvas, voucher: VoucherRow, top: number): void {
  const boxWidth = 230;
  const left = PAGE.width - PAGE.margin - boxWidth;
  canvas.rect(left, top, boxWidth, 28, { border: true });
  canvas.text("Importe total:", left + 10, top + 10, 9, { bold: true });
  canvas.textRight(formatPesos(voucher.amountArsMinor), PAGE.width - PAGE.margin - 10, top + 8, 13, { bold: true });
}

/** El QR como cuadrados, uno por módulo oscuro (con un solape mínimo para que no queden rendijas). */
function drawQr(canvas: Canvas, url: string, left: number, top: number): void {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: "M" });
  const cell = QR_SIDE / modules.size;
  for (let row = 0; row < modules.size; row += 1) {
    for (let column = 0; column < modules.size; column += 1) {
      if (modules.get(row, column)) canvas.rect(left + column * cell, top + row * cell, cell + 0.15, cell + 0.15, { fill: INK });
    }
  }
}

function drawFooter(canvas: Canvas, voucher: VoucherRow, config: InvoicingConfig, top: number): void {
  drawQr(canvas, voucherQrUrl(voucher, config.issuer.cuit), PAGE.margin, top);
  const left = PAGE.margin + QR_SIDE + 18;
  canvas.text("Comprobante emitido por ARCA", left, top + 4, 11, { bold: true });
  labelled(canvas, "CAE N°:", voucher.cae ?? "", left, top + 30);
  labelled(canvas, "Fecha de Vto. de CAE:", formatDay(voucher.caeDueOn ?? voucher.issuedOn), left, top + 46);
  canvas.text("Verificá este comprobante escaneando el código QR.", left, top + 70, 8, { color: MUTED });
}

/**
 * El PDF del comprobante `voucher`: A4, una página. `associated` es la factura que anula una nota de crédito (la
 * nota la nombra). Tira si el comprobante no está autorizado: no hay PDF de lo que ARCA no autorizó.
 */
export async function renderVoucherPdf(
  voucher: VoucherRow,
  sale: VoucherSale,
  config: InvoicingConfig,
  associated?: AssociatedInvoice,
): Promise<Uint8Array> {
  if (voucher.status !== "authorized" || voucher.number === null || voucher.cae === null || voucher.caeDueOn === null) {
    throw new Error("Solo se arma el PDF de un comprobante autorizado.");
  }
  const document = await PDFDocument.create();
  document.setTitle(`${KIND_TITLES[voucher.kind]} C ${formatNumber(voucher.pointOfSale, voucher.number)}`);
  document.setCreator("Tallami Coaching");
  document.setProducer("Tallami Coaching");
  document.setCreationDate(new Date(`${voucher.issuedOn}T12:00:00-03:00`));
  document.setModificationDate(new Date(`${voucher.issuedOn}T12:00:00-03:00`));
  const page = document.addPage([PAGE.width, PAGE.height]);
  const canvas = new Canvas(
    page,
    await document.embedFont(StandardFonts.Helvetica),
    await document.embedFont(StandardFonts.HelveticaBold),
  );
  const isTest = voucher.environment !== "produccion";

  let top: number = PAGE.margin;
  if (isTest) {
    drawTestBanner(canvas, top);
    top += 30;
  }
  top = drawHeader(canvas, voucher, config, top);
  top = drawPeriodAndReceiver(canvas, voucher, associated, top);
  top = drawDetail(canvas, voucher, sale, top + 14);
  drawTotal(canvas, voucher, top + 6);

  const footerTop = PAGE.height - PAGE.margin - QR_SIDE - (isTest ? 34 : 0);
  drawFooter(canvas, voucher, config, footerTop);
  if (isTest) drawTestBanner(canvas, PAGE.height - PAGE.margin - 22);
  return document.save();
}
