import { connection } from "next/server";
import { getDb } from "@/db/client";
import { handleDailyRequest } from "@/invoicing/daily";

/**
 * La tarea diaria, que pide el cron de Vercel (`vercel.json`) con `Authorization: Bearer <CRON_SECRET>`. Solo
 * `GET`, que es lo que manda el cron. El contrato completo (códigos, secreto, qué corre) está en
 * `src/invoicing/daily.ts`.
 *
 * `connection()` primero: con Cache Components el build prerenderiza un `GET` que no lee nada del pedido, y
 * dejaría guardada para siempre la respuesta de ese momento. Así cada pedido se atiende de verdad.
 */
export async function GET(request: Request): Promise<Response> {
  await connection();
  return handleDailyRequest(request, { getDb });
}
