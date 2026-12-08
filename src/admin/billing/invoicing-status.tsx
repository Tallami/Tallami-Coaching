import { RetryAllButton } from "@/admin/billing/review-actions";
import { FeedbackProvider } from "@/admin/billing/review-feedback";
import type { StatusView } from "@/admin/billing/invoicing-view";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface InvoicingStatusProps {
  status: StatusView;
  /** Cuántos comprobantes esperan a ARCA: lo que "Reintentar pendientes" intenta. */
  pendingCount: number;
  /** La tarea diaria tiene su `CRON_SECRET`; si no, la tarjeta lo avisa. */
  dailyTask: boolean;
}

/** Sin `CRON_SECRET` la tarea diaria no corre: qué deja de pasar y qué sigue igual. Solo el nombre del secreto. */
function DailyTaskOff() {
  return (
    <p className="mt-3 max-w-prose text-[0.9375rem]" data-testid="daily-task-off">
      <strong>Tarea diaria: falta CRON_SECRET.</strong> Sin ella no salen los avisos de las compras con 120 días sin
      usar, ni el repaso de cada día (el reintento de los comprobantes pendientes y la factura de las ventas de la web que
      quedaron sin la suya). Los reintentos siguen con cada pago y desde este panel.
    </p>
  );
}

type OffStatus = Extract<StatusView, { on: false }>;

function offTitle({ missing }: OffStatus): string {
  return missing.length > 0
    ? `Facturación automática: apagada (faltan ${missing.join(", ")})`
    : "Facturación automática: apagada";
}

/** Por qué está apagada (si hay un motivo además de lo que falta), qué pasa con las ventas y qué la vuelve a encender. */
function offDescription({ missing, reason }: OffStatus): string {
  const needed = [
    ...(missing.length > 0 ? ["las variables que faltan"] : []),
    ...(reason ? ["las credenciales de producción de Mercado Pago"] : []),
  ];
  return [
    reason ? `${reason}.` : "",
    "Las ventas se cobran igual y quedan por facturar a mano.",
    needed.length > 0 ? `Cuando carguen ${needed.join(" y ")}, la facturación vuelve a encenderse sola.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Lo primero de Facturación: si la factura automática está encendida (y en qué ambiente de ARCA, con qué punto de
 * venta) o apagada, qué variables faltan (solo sus nombres, nunca sus valores) y, si lo hay, el motivo; y si a la
 * tarea diaria le falta su secreto. No muestra el CUIT ni los datos del emisor: esos van solo en el PDF.
 */
export function InvoicingStatus({ status, pendingCount, dailyTask }: InvoicingStatusProps) {
  const isOn = status.on;
  return (
    <section
      aria-labelledby="invoicing-status-title"
      data-testid="invoicing-status"
      className={cn(
        "mb-6 min-w-0 border-2 border-ink border-l-[6px] bg-white p-5 narrow:p-4",
        isOn ? "border-l-zone" : "border-l-gold",
      )}
    >
      <FeedbackProvider>
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2
                id="invoicing-status-title"
                className="text-[1.5rem] leading-tight font-extrabold [font-stretch:75%]"
              >
                {status.on
                  ? `Facturación automática: encendida (${status.environmentLabel}, punto de venta ${status.pointOfSale})`
                  : offTitle(status)}
              </h2>
              {status.on && status.environment !== "produccion" ? <Badge variant="warn">Prueba</Badge> : null}
            </div>
            <p className="mt-1 max-w-prose text-[0.9375rem] text-ink-2">
              {status.on
                ? status.environment === "produccion"
                  ? "Cada venta cobrada por Mercado Pago sale con su Factura C, y cada devolución total con su nota de crédito. Los PDF los ves abajo; el alumno solo ve el que le compartís."
                  : "Estás en un ambiente de prueba: los comprobantes de acá no valen ante ARCA y no marcan las ventas como facturadas en producción."
                : offDescription(status)}
            </p>
            {dailyTask ? null : <DailyTaskOff />}
          </div>
          {status.on ? (
            <div className="flex flex-col items-start gap-1">
              <RetryAllButton />
              <p className="text-[0.875rem] text-ink-2" data-testid="pending-count">
                {pendingCount === 0
                  ? "Ningún comprobante pendiente."
                  : pendingCount === 1
                    ? "1 comprobante pendiente."
                    : `${pendingCount} comprobantes pendientes.`}
              </p>
            </div>
          ) : null}
        </div>
      </FeedbackProvider>
    </section>
  );
}
