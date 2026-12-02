import Link from "next/link";
import type { BillingData } from "@/admin/billing/billing-data";
import { ExportCard } from "@/admin/billing/export-card";
import type { InvoicingAction } from "@/admin/billing/form-state";
import { InvoicingStatus } from "@/admin/billing/invoicing-status";
import type { InvoicingViewData } from "@/admin/billing/invoicing-view";
import { MonthlyBilling } from "@/admin/billing/monthly-billing";
import { ISSUED_LIST_LIMIT } from "@/admin/billing/review-data";
import { ReviewSection } from "@/admin/billing/review-section";
import { UninvoicedSection } from "@/admin/billing/uninvoiced-section";
import { VouchersList } from "@/admin/billing/vouchers-list";
import { MonotributoCard } from "@/admin/overview/monotributo-card";
import { ADMIN_ROUTES } from "@/admin/routes";
import { EmptyState } from "@/admin/ui/empty-state";
import { Button } from "@/components/ui/button";

interface BillingViewProps {
  data: BillingData;
  /** Marca las ventas elegidas como facturadas o como "no requiere factura". */
  invoiceAction: InvoicingAction;
  /**
   * El aviso del último marcado que salió bien (viene de la dirección). Lo muestra
   * el formulario de la lista y se va si el siguiente marcado falla.
   */
  savedNotice?: string;
  /**
   * Los comprobantes electrónicos: el estado de la facturación automática, "Para revisar" y los emitidos. Sin esto
   * la pantalla es la de siempre: solo la lista de lo que falta facturar.
   */
  invoicing?: InvoicingViewData;
}

/**
 * El cuerpo de Facturación (el encabezado de la página lo pone la página). Si
 * todavía no hay nada cobrado no hay nada que facturar: queda la invitación a
 * cargar la primera venta. Con ventas, de arriba abajo: el estado de la
 * facturación automática, lo que hay para revisar (con lo que falta facturar
 * adentro), los comprobantes emitidos, el resumen de 12 meses y, lado a lado, el
 * monotributo y la exportación para el contador. En pantallas angostas todo se
 * apila en ese orden.
 */
export function BillingView({ data, invoiceAction, savedNotice, invoicing }: BillingViewProps) {
  const status = invoicing ? <InvoicingStatus status={invoicing.status} pendingCount={invoicing.pending.length} /> : null;

  if (!data.hasIncome) {
    return (
      <>
        {status}
        <EmptyState
          title="Todavía no hay ventas cobradas"
          description="Cada venta cobrada aparece acá hasta que la marques como facturada, y suma al medidor del monotributo. Cargá una y empezás."
          action={
            <Button asChild>
              <Link href={ADMIN_ROUTES.newSale}>Cargá tu primera venta</Link>
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      {status}
      {invoicing ? (
        <>
          <ReviewSection data={data} invoicing={invoicing} invoiceAction={invoiceAction} savedNotice={savedNotice} />
          <VouchersList
            vouchers={invoicing.issued}
            limit={ISSUED_LIST_LIMIT}
            canDownload={invoicing.status.on}
          />
        </>
      ) : (
        <UninvoicedSection data={data} action={invoiceAction} savedNotice={savedNotice} />
      )}
      <MonthlyBilling months={data.months} total={data.total} className="mb-6" />
      <div className="grid items-start gap-6 grid-cols-2 narrow:grid-cols-1">
        <MonotributoCard data={data} />
        <ExportCard defaults={data.exportDefaults} invoiceStatus={data.exportInvoiceStatus ?? undefined} />
      </div>
    </>
  );
}
