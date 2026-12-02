import type { IssuedVoucherView } from "@/admin/billing/invoicing-view";
import { ShareButton } from "@/admin/billing/review-actions";
import { FeedbackProvider } from "@/admin/billing/review-feedback";
import { SectionCard } from "@/admin/overview/section-card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

interface VouchersListProps {
  vouchers: readonly IssuedVoucherView[];
  /** Cuántos trae como mucho la lista (los últimos): para decirlo. */
  limit: number;
  /** Los PDF necesitan los datos del emisor: con la facturación apagada no hay cómo armarlos. */
  canDownload: boolean;
}

const numberCell = "text-right whitespace-nowrap tabular-nums";

/**
 * Los últimos comprobantes autorizados (facturas y notas de crédito), los más nuevos primero, con su PDF y el botón
 * para compartirlos con el alumno en su portal. Por defecto ninguno se comparte: el alumno ve solo los que Tallami
 * le comparte. Los de un ambiente de prueba llevan la marca "Prueba".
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
          <div className="border-2 border-ink bg-white">
            <Table
              className="min-w-[64rem]"
              containerProps={{ role: "region", "aria-label": "Comprobantes emitidos", tabIndex: 0 }}
            >
              <TableHeader>
                <TableRow className="border-b-0 hover:bg-transparent focus-within:bg-transparent">
                  <TableHead>Fecha</TableHead>
                  <TableHead>Comprobante</TableHead>
                  <TableHead>Alumno</TableHead>
                  <TableHead>Servicio</TableHead>
                  <TableHead className="text-right">Importe</TableHead>
                  <TableHead>CAE</TableHead>
                  <TableHead>PDF</TableHead>
                  <TableHead>Portal del alumno</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {vouchers.map((voucher) => {
                  const subject = `${voucher.kindLabel} ${voucher.number} de ${voucher.student}`;
                  return (
                    <TableRow key={voucher.id} data-testid="issued-voucher" data-voucher-id={voucher.id}>
                      <TableCell className="whitespace-nowrap">
                        {voucher.date}
                        {voucher.late ? (
                          <Badge variant="warn" className="ml-2">
                            Fuera de término
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <span className="font-bold">{voucher.kindLabel}</span>{" "}
                        <span className="tabular-nums">{voucher.number}</span>
                        {voucher.isTrial ? (
                          <Badge variant="warn" className="ml-2">
                            Prueba
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-[14rem] [overflow-wrap:anywhere]">{voucher.student}</TableCell>
                      <TableCell>{voucher.item}</TableCell>
                      <TableCell className={cn(numberCell, "font-bold")}>{voucher.amount}</TableCell>
                      <TableCell className="whitespace-nowrap tabular-nums">{voucher.cae}</TableCell>
                      <TableCell>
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
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col items-start gap-1">
                          {voucher.shared ? (
                            <Badge variant="ok" data-testid="shared-badge">
                              Compartido
                            </Badge>
                          ) : null}
                          <ShareButton voucherId={voucher.id} shared={voucher.shared} subject={subject} />
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </FeedbackProvider>
      )}
    </SectionCard>
  );
}
