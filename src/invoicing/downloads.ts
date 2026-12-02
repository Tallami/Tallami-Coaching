// Quién baja el PDF de un comprobante, y cuándo. Tallami lo baja desde el panel, de todo comprobante autorizado.
// El alumno lo baja desde su portal solo si es de una venta suya, está autorizado y Tallami se lo compartió
// (`sharedAt`). Todo lo demás es `null`, sin distinguir por qué: quien cambia el id en la dirección no aprende si
// el comprobante existe. También es `null` si la facturación está apagada (sin los datos del emisor no hay PDF).

import { and, eq, isNotNull } from "drizzle-orm";
import type { SaleItem } from "@/admin/catalog";
import type { Db } from "@/db/client";
import { electronicVouchers, sales } from "@/db/schema";
import { isUuid } from "@/db/uuid";
import { pdfResponse, type StoredFile } from "@/portal/files";
import { readInvoicingSetup, type InvoicingSetup } from "./config";
import { renderVoucherPdf, voucherFileName, type AssociatedInvoice } from "./pdf";
import type { Voucher } from "./issuance";
import { toVoucherRow, type VoucherRow } from "./vouchers";

export interface VoucherPdf {
  bytes: Uint8Array;
  /** Cómo se llama el archivo al bajarlo: `factura-c-00005-00000046.pdf`. */
  fileName: string;
}

type Found = { voucher: Voucher; item: string; description: string | null };

/** La factura que anula una nota de crédito, si el comprobante es una. */
async function associatedInvoiceOf(db: Db, voucher: VoucherRow): Promise<AssociatedInvoice | undefined> {
  if (!voucher.associatedVoucherId) return undefined;
  const [invoice] = await db
    .select({
      number: electronicVouchers.number,
      pointOfSale: electronicVouchers.pointOfSale,
      issuedOn: electronicVouchers.issuedOn,
    })
    .from(electronicVouchers)
    .where(eq(electronicVouchers.id, voucher.associatedVoucherId));
  return invoice && invoice.number !== null ? { ...invoice, number: invoice.number } : undefined;
}

async function render(db: Db, found: Found | undefined, setup: InvoicingSetup): Promise<VoucherPdf | null> {
  if (!found || !setup.on) return null;
  const voucher = toVoucherRow(found.voucher);
  if (voucher.status !== "authorized" || voucher.number === null) return null;
  const associated = await associatedInvoiceOf(db, voucher);
  const sale = { item: found.item as SaleItem, description: found.description };
  return { bytes: await renderVoucherPdf(voucher, sale, setup.config, associated), fileName: voucherFileName(voucher) };
}

const COLUMNS = { voucher: electronicVouchers, item: sales.item, description: sales.description };

/**
 * El PDF del comprobante `voucherId` para el alumno `customerId`, o `null` si no es de una venta suya, no está
 * autorizado, Tallami no se lo compartió, el id no es un id o la facturación está apagada.
 */
export async function voucherPdfForStudent(
  db: Db,
  customerId: string,
  voucherId: string,
  setup: InvoicingSetup = readInvoicingSetup(),
): Promise<VoucherPdf | null> {
  if (!isUuid(customerId) || !isUuid(voucherId)) return null;
  const [found] = await db
    .select(COLUMNS)
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .where(
      and(
        eq(electronicVouchers.id, voucherId.toLowerCase()),
        eq(sales.customerId, customerId),
        eq(electronicVouchers.status, "authorized"),
        isNotNull(electronicVouchers.sharedAt),
      ),
    );
  return render(db, found, setup);
}

/** El PDF del comprobante autorizado `voucherId`, compartido o no; `null` si no existe, no está autorizado o la facturación está apagada. */
export async function voucherPdfForAdmin(
  db: Db,
  voucherId: string,
  setup: InvoicingSetup = readInvoicingSetup(),
): Promise<VoucherPdf | null> {
  if (!isUuid(voucherId)) return null;
  const [found] = await db
    .select(COLUMNS)
    .from(electronicVouchers)
    .innerJoin(sales, eq(sales.id, electronicVouchers.saleId))
    .where(and(eq(electronicVouchers.id, voucherId.toLowerCase()), eq(electronicVouchers.status, "authorized")));
  return render(db, found, setup);
}

/** La respuesta que baja un comprobante: los encabezados de todo PDF privado, con el nombre del archivo. */
export function voucherPdfResponse(pdf: VoucherPdf): Response {
  const file: StoredFile = { bytes: pdf.bytes, contentType: "application/pdf", size: pdf.bytes.byteLength };
  return pdfResponse(file, pdf.fileName);
}
