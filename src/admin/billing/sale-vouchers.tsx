import type { SaleCreditView, SaleVoucherView, SaleVouchersView } from "@/admin/billing/invoicing-view";
import { SaleCreditForm, ShareButton } from "@/admin/billing/review-actions";
import { FeedbackProvider } from "@/admin/billing/review-feedback";
import { Badge } from "@/components/ui/badge";

interface SaleVouchersProps {
  saleId: string;
  /** El alumno de la venta: nombra cada comprobante en los botones y en el diálogo de compartir. */
  student: string;
  view: SaleVouchersView;
}

/** El PDF y "Compartir en su portal" (o "Dejar de compartir") de un comprobante autorizado. */
function VoucherActions({ voucher, student, canDownload }: { voucher: SaleVoucherView; student: string; canDownload: boolean }) {
  // Qué comprobante es, con el alumno: "Factura C 00005-00000046 de Ana", para los botones y el diálogo.
  const subject = `${voucher.kindLabel} ${voucher.number} de ${student}`;
  return (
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
      <ShareButton voucherId={voucher.id} shared={voucher.shared} subject={subject} isTrial={voucher.isTrial} />
    </div>
  );
}

/** Un comprobante de la venta: su tipo, número, fecha, importe y CAE; uno pendiente solo dice que espera a ARCA. */
function VoucherItem({ voucher, student, canDownload }: { voucher: SaleVoucherView; student: string; canDownload: boolean }) {
  return (
    <li
      data-testid="sale-voucher"
      data-voucher-id={voucher.id}
      className="flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3 border-2 border-ink bg-white p-4 narrow:p-3"
    >
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-bold">{voucher.kindLabel}</span>
          {voucher.number ? <span className="tabular-nums">{voucher.number}</span> : null}
          {voucher.isPending ? <Badge variant="warn">Pendiente en ARCA</Badge> : null}
          {voucher.isTrial ? <Badge variant="warn">Prueba</Badge> : null}
          {voucher.late ? <Badge variant="warn">Fuera de término</Badge> : null}
        </p>
        {voucher.isPending ? (
          <p className="mt-1 text-[0.9375rem] text-ink-2">
            <span className="tabular-nums font-bold text-ink">{voucher.amount}</span> · ARCA todavía no lo autorizó: se
            reintenta solo, y también desde Facturación.
          </p>
        ) : (
          <>
            <p className="mt-1 text-[0.9375rem] text-ink-2">
              {voucher.date} · <span className="tabular-nums font-bold text-ink">{voucher.amount}</span>
            </p>
            <p className="text-[0.875rem] text-ink-2">
              CAE <span className="tabular-nums">{voucher.cae}</span>
            </p>
          </>
        )}
      </div>
      {voucher.isPending ? null : <VoucherActions voucher={voucher} student={student} canDownload={canDownload} />}
    </li>
  );
}

/** "Emitir nota de crédito" por el monto que escribe Tallami, hasta lo que queda por anular de la factura. */
function CreditBlock({ saleId, student, credit }: { saleId: string; student: string; credit: SaleCreditView }) {
  return (
    <div className="mt-5 border-t-2 border-ink pt-4" data-testid="sale-credit">
      <h3 className="text-[1.125rem] leading-tight font-extrabold [font-stretch:75%]">Emitir nota de crédito</h3>
      <p className="mt-1 max-w-prose text-[0.9375rem] text-ink-2">
        Anula una parte, o todo lo que queda, de la {credit.invoice}: por ejemplo, otro reembolso parcial del mismo pago.
        {credit.creditedMinor > 0 ? ` Ya anulado: ${credit.credited}.` : ""} ARCA no deja deshacer una nota de crédito:
        emitila cuando ya devolviste esa plata en Mercado Pago.
      </p>
      <div className="mt-3">
        <SaleCreditForm
          saleId={saleId}
          subject={`${credit.invoice} de ${student}`}
          remaining={credit.remaining}
          creditedMinor={credit.creditedMinor}
          invoiceId={credit.invoiceId}
        />
      </div>
    </div>
  );
}

/**
 * Los comprobantes electrónicos de la venta, en su ficha: todas sus facturas y notas de crédito, de todos los
 * ambientes y sin el tope de la lista de Facturación (así uno viejo sigue al alcance), cada uno con su PDF y
 * "Compartir en su portal" / "Dejar de compartir", como en esa lista; los de prueba, marcados. Si la factura del
 * ambiente de ahora deja anular algo, el formulario de la nota de crédito. Sin comprobantes no se dibuja nada. No
 * muestra el CUIT ni los datos del emisor: van solo en el PDF.
 */
export function SaleVouchers({ saleId, student, view }: SaleVouchersProps) {
  if (view.vouchers.length === 0) return null;
  return (
    <section
      aria-labelledby="sale-vouchers-title"
      data-testid="sale-vouchers"
      className="mb-6 border-2 border-ink border-l-[6px] border-l-gold bg-white px-5 py-4"
    >
      <h2 id="sale-vouchers-title" className="text-[1.25rem] leading-tight font-extrabold [font-stretch:75%]">
        Comprobantes electrónicos
      </h2>
      <p className="mt-1 max-w-prose text-[0.9375rem] text-ink-2">
        Las facturas y notas de crédito que el sitio pidió a ARCA para esta venta. El alumno solo ve las que compartís en
        su portal.
      </p>
      <div className="mt-4">
        <FeedbackProvider>
          <ul className="grid gap-3">
            {view.vouchers.map((voucher) => (
              <VoucherItem key={voucher.id} voucher={voucher} student={student} canDownload={view.canDownload} />
            ))}
          </ul>
          {view.credit ? <CreditBlock saleId={saleId} student={student} credit={view.credit} /> : null}
        </FeedbackProvider>
      </div>
    </section>
  );
}
