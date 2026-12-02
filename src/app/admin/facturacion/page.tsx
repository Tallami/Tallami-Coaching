import type { Metadata } from "next";
import { requireAdmin } from "@/admin/auth/require-admin";
import { buildBilling } from "@/admin/billing/billing-data";
import { exportErrorNotice } from "@/admin/export/notices";
import { BillingView } from "@/admin/billing/billing-view";
import { countUninvoicedSales, listUninvoicedSales, UNINVOICED_LIMIT } from "@/admin/billing/invoicing";
import { loadInvoicingView } from "@/admin/billing/invoicing-view";
import { invoicingNotice } from "@/admin/billing/saved-notice";
import { loadMetricSales } from "@/admin/metrics/load";
import { parseSalesQuery } from "@/admin/sales/filters";
import { getMonotributoSettings } from "@/admin/settings/read";
import { Notice } from "@/admin/ui/notice";
import { PageHeader } from "@/admin/ui/page-header";
import { getDb } from "@/db/client";
import { readInvoicingSetup } from "@/invoicing/config";
import { PanelShell } from "@/app/admin/panel-shell";
import { invoicingAction } from "./actions";

export const metadata: Metadata = { title: "Facturación" };

/**
 * El estado de la facturación automática, lo que hay para revisar (comprobantes pendientes, notas de crédito por
 * emitir, ventas por facturar, compras sin usar), los comprobantes emitidos, cuánto se cobró contra cuánto se
 * facturó mes a mes, el monotributo y la exportación para el contador.
 */
export default async function BillingPage(props: PageProps<"/admin/facturacion">) {
  await requireAdmin();
  // El aviso de después de marcar viene de la dirección: lo que no se reconoce no muestra nada.
  const params = await props.searchParams;
  const notice = invoicingNotice(params);
  // Una descarga que no se pudo armar vuelve acá con el motivo en la dirección.
  const exportError = exportErrorNotice(params.exportacion);

  const db = await getDb();
  const now = new Date();
  const setup = readInvoicingSetup();
  // Con la facturación encendida, la lista de lo que falta facturar a mano deja afuera lo que ya tiene su camino.
  const scope = setup.on ? { environment: setup.config.environment } : undefined;
  const [uninvoiced, totals, sales, settings, invoicing] = await Promise.all([
    listUninvoicedSales(db, now, UNINVOICED_LIMIT, scope),
    countUninvoicedSales(db, now, scope),
    loadMetricSales(db, now),
    getMonotributoSettings(db),
    loadInvoicingView(db, setup, now),
  ]);
  // Una descarga que falló vuelve con lo que se había pedido (ya validado) para cargar el formulario con eso.
  const { from, to, invoiceStatus } = parseSalesQuery(params).filter;
  const data = buildBilling({
    uninvoiced: { ...uninvoiced, totals },
    sales,
    settings,
    now,
    exportRequest: { from, to, invoiceStatus },
  });

  return (
    <PanelShell active="billing">
      <PageHeader
        title="Facturación"
        description="El estado de la factura automática, lo que hay para revisar, los comprobantes emitidos, cuánto llevás en el año y lo que le pasás al contador."
      />
      {exportError ? (
        <Notice tone="error" className="mb-5">
          {exportError}
        </Notice>
      ) : null}
      <BillingView data={data} invoiceAction={invoicingAction} savedNotice={notice ?? undefined} invoicing={invoicing} />
    </PanelShell>
  );
}
