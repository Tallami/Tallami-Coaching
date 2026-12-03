import type { IssuedVoucherView } from "@/admin/billing/invoicing-view";
import { ShareButton } from "@/admin/billing/review-actions";
import { FeedbackProvider } from "@/admin/billing/review-feedback";
import { SectionCard } from "@/admin/overview/section-card";
import { Badge } from "@/components/ui/badge";

interface VouchersListProps {
  vouchers: readonly IssuedVoucherView[];
  /** Cuántos trae como mucho la lista (los últimos): para decirlo. */
  limit: number;
  /** Los PDF necesitan los datos del emisor: con la facturación apagada no hay cómo armarlos. */
  canDownload: boolean;
}

/**
 * Los últimos comprobantes autorizados (facturas y notas de crédito), los más nuevos primero, con su PDF y el botón
 * para compartirlos con el alumno en su portal. Por defecto ninguno se comparte: el alumno ve solo los que Tallami
 * le comparte. Los de un ambiente de prueba llevan la marca "Prueba". Cada uno es una tarjeta (no una fila de
 * tabla): en el celular el PDF y el botón de compartir quedan a la vista, sin desplazar nada de costado.
 */
export function VouchersList({ vouchers, limit, canDownload }: VouchersListProps) {
  return (
    <SectionCard
      id="comprobantes"
      testId="issued-vouchers"
      title="Comprobantes emitidos"
      description={`Las últimas ${limit} facturas y notas de crédito que ARCA autorizó, las más nuevas primero. El alumno solo ve las que compartís en su portal.`}
      className="mb-6"
    >
      {vouchers.length === 0 ? (
        <p className="max-w-prose text-ink-2">
          Todavía no hay comprobantes emitidos. Cuando ARCA autorice el primero aparece acá, con su PDF.
        </p>
      ) : (
        <FeedbackProvider>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-3">
            {vouchers.map((voucher) => {
              const subject = `${voucher.kindLabel} ${voucher.number} de ${voucher.student}`;
              return (
                <li
                  key={voucher.id}
                  data-testid="issued-voucher"
                  data-voucher-id={voucher.id}
                  className="flex min-w-0 flex-col gap-3 border-2 border-ink bg-white p-4 narrow:p-3"
                >
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-bold">{voucher.kindLabel}</span>
                      <span className="tabular-nums">{voucher.number}</span>
                      {voucher.isTrial ? <Badge variant="warn">Prueba</Badge> : null}
                      {voucher.late ? <Badge variant="warn">Fuera de término</Badge> : null}
                    </p>
                    <p className="mt-1 [overflow-wrap:anywhere]">{voucher.student}</p>
                    <p className="text-[0.9375rem] text-ink-2">
                      {voucher.item} · <span className="tabular-nums font-bold text-ink">{voucher.amount}</span>
                    </p>
                    <p className="text-[0.875rem] text-ink-2">
                      {voucher.date} · CAE <span className="tabular-nums">{voucher.cae}</span>
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    {canDownload ? (
                      // Una descarga, no una página: un enlace común que el navegador baja.
                      <a
                        href={`/admin/facturacion/comprobantes/${voucher.id}`}
                        aria-label={`PDF de ${subject}`}
                        className="inline-flex min-h-11 items-center rounded-[2px] font-bold underline decoration-ink-2/50 underline-offset-4 hover:decoration-ink"
                      >
                        PDF
                      </a>
                    ) : (
                      <span className="text-[0.875rem] text-ink-2">Sin los datos del emisor no hay PDF.</span>
                    )}
                    {voucher.shared ? (
                      <Badge variant="ok" data-testid="shared-badge">
                        Compartido
                      </Badge>
                    ) : null}
                    <ShareButton
                      voucherId={voucher.id}
                      shared={voucher.shared}
                      subject={subject}
                      isTrial={voucher.isTrial}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </FeedbackProvider>
      )}
    </SectionCard>
  );
}
