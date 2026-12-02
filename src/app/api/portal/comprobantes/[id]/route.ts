import type { NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { voucherPdfForStudent, voucherPdfResponse } from "@/invoicing/downloads";
import { getAccount } from "@/portal/accounts";
import { fileNotFoundResponse } from "@/portal/files";
import { PORTAL_COOKIE, readPortalSession } from "@/portal/sessions";

/**
 * El PDF de una factura o nota de crédito, para el alumno dueño y solo si Tallami se la compartió. Igual que la
 * descarga de las entregas: lee la sesión de la cookie del pedido y, si no hay sesión, el comprobante no es de una
 * venta suya, no está autorizado, no se le compartió o no existe, contesta lo mismo en todos los casos: 404 sin
 * cuerpo. Sin cookie ni siquiera se abre la base.
 */
export async function GET(request: NextRequest, context: RouteContext<"/api/portal/comprobantes/[id]">): Promise<Response> {
  const token = request.cookies.get(PORTAL_COOKIE)?.value;
  if (!token) return fileNotFoundResponse();

  const { id } = await context.params;
  const db = await getDb();
  const session = await readPortalSession(db, token);
  const account = session ? await getAccount(db, session.accountId) : null;
  if (!account?.customerId) return fileNotFoundResponse();

  const pdf = await voucherPdfForStudent(db, account.customerId, id);
  return pdf ? voucherPdfResponse(pdf) : fileNotFoundResponse();
}
