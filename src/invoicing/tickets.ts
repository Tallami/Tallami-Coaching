// El ticket de acceso de ARCA (WSAA) guardado en la base (`arca_tickets`), para que todas las instancias
// del sitio usen el mismo: ARCA lo da por 12 horas y no entrega otro enseguida. Es el `storage` que
// arca-sdk le pide a `WsaaService`: la librería lo lee antes de pedir uno nuevo y guarda el que le dan.
//
// El token y la firma son secretos y viven solo en esta tabla y en memoria. Si la base falla, el error no
// se le pasa a la librería: ella lo escribiría entero en el log (`console.warn`), y un error de Drizzle
// trae los parámetros de la consulta, o sea el token y la firma. Se anota solo su tipo y la librería sigue
// como si no hubiera ticket guardado.

import type { LoginTicket, TokenStorage } from "arca-sdk";
import { and, eq, gt } from "drizzle-orm";
import type { Db } from "@/db/client";
import { arcaTickets } from "@/db/schema";
import { ACCESS_TICKET_MS } from "./policy";

/** El servicio de ARCA del ticket: el de facturación electrónica. */
const SERVICE = "wsfe";

/** La fila de un ticket: por servicio, ambiente y CUIT, como los da ARCA. */
function ticketKey(environment: string, cuit: string): string {
  return `${SERVICE}:${environment}:${cuit}`;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** El `storage` de arca-sdk sobre `arca_tickets`. `clock` da la hora (la de verdad, salvo en los tests). */
export function arcaTicketStorage(db: Db, clock: () => Date = () => new Date()): TokenStorage {
  return {
    async get(cuit: string, environment: string): Promise<LoginTicket | null> {
      try {
        const [row] = await db
          .select({ token: arcaTickets.token, sign: arcaTickets.sign, expiresAt: arcaTickets.expiresAt })
          .from(arcaTickets)
          .where(and(eq(arcaTickets.key, ticketKey(environment, cuit)), gt(arcaTickets.expiresAt, clock())));
        if (!row) return null;
        return {
          token: row.token,
          sign: row.sign,
          expirationTime: row.expiresAt,
          // ARCA da el ticket por 12 horas: no hace falta guardar cuándo se generó.
          generationTime: new Date(row.expiresAt.getTime() - ACCESS_TICKET_MS),
        };
      } catch (error) {
        console.error(`[facturación] no se pudo leer el ticket de acceso de ARCA guardado (${errorName(error)}).`);
        return null;
      }
    },

    async save(cuit: string, environment: string, ticket: LoginTicket): Promise<void> {
      const values = { token: ticket.token, sign: ticket.sign, expiresAt: new Date(ticket.expirationTime) };
      try {
        await db
          .insert(arcaTickets)
          .values({ key: ticketKey(environment, cuit), ...values })
          .onConflictDoUpdate({ target: arcaTickets.key, set: values });
      } catch (error) {
        console.error(`[facturación] no se pudo guardar el ticket de acceso de ARCA (${errorName(error)}).`);
      }
    },
  };
}
