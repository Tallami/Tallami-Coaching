import type { NextRequest } from "next/server";
import { requireAdmin } from "@/admin/auth/require-admin";
import { getDb } from "@/db/client";
import { voucherPdfForAdmin, voucherPdfResponse } from "@/invoicing/downloads";
import { fileNotFoundResponse } from "@/portal/files";

/**
 * El PDF de una factura o nota de crédito autorizada, para Tallami. Como toda ruta del panel, verifica la sesión
 * antes de todo. Un comprobante pendiente, uno que no existe o la facturación apagada: 404 sin cuerpo.
 */
export async function GET(
  _request: NextRequest,
  context: RouteContext<"/admin/facturacion/comprobantes/[id]">,
): Promise<Response> {
  await requireAdmin();
  const { id } = await context.params;
  const pdf = await voucherPdfForAdmin(await getDb(), id);
  return pdf ? voucherPdfResponse(pdf) : fileNotFoundResponse();
}
