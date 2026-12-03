import Link from "next/link";
import type { BillingData } from "@/admin/billing/billing-data";
import type { InvoicingAction } from "@/admin/billing/form-state";
import type { CreditDueView, InvoicingViewData, PendingVoucherView, UnusedPurchaseView } from "@/admin/billing/invoicing-view";
import {
  DismissCreditButton,
  IssueTotalCreditButton,
  PartialCreditForm,
  RetryVoucherButton,
} from "@/admin/billing/review-actions";
import { FeedbackProvider } from "@/admin/billing/review-feedback";
import { ReviewGroup } from "@/admin/billing/review-group";
import { UninvoicedSection } from "@/admin/billing/uninvoiced-section";
import { ADMIN_ROUTES, saleHref } from "@/admin/routes";
import { SectionCard } from "@/admin/overview/section-card";
import { Badge } from "@/components/ui/badge";

interface ReviewSectionProps {
  data: BillingData;
  invoicing: InvoicingViewData;
  invoiceAction: InvoicingAction;
  savedNotice?: string;
}

const itemClasses = "min-w-0 border-2 border-ink bg-white p-4 narrow:p-3";
const listClasses = "grid gap-3";

function SaleLink({ saleId, children }: { saleId: string; children: string }) {
  return (
    <Link
      href={saleHref(saleId)}
      prefetch={false}
      className="rounded-[2px] font-bold underline decoration-ink-2/50 underline-offset-4 hover:decoration-ink"
    >
      {children}
    </Link>
  );
}

/** Los comprobantes que ARCA todavía no autorizó, con su motivo y cuánto llevan esperando. */
function PendingGroup({ pending }: { pending: readonly PendingVoucherView[] }) {
  return (
    <ReviewGroup
      id="pendientes"
      testId="pending-vouchers"
      title="Comprobantes pendientes en ARCA"
      count={pending.length}
      description="ARCA todavía no los autorizó. Se reintentan solos con cada pago y una vez por día; también los podés reintentar acá, y antes de emitir una factura nueva el panel reintenta estos."
    >
      <ul className={listClasses}>
        {pending.map((voucher) => {
          const subject = `${voucher.kindLabel} de ${voucher.student}, ${voucher.item}`;
          return (
            <li key={voucher.id} data-testid="pending-voucher" className={itemClasses}>
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                <div className="min-w-0">
                  <p className="font-bold">
                    {voucher.kindLabel} · {voucher.student}
                  </p>
                  <p className="text-[0.9375rem] text-ink-2">
                    {voucher.item} · <span className="tabular-nums">{voucher.amount}</span> · {voucher.since}
                  </p>
                  <p className="mt-1 text-[0.9375rem]">
                    <span className="font-bold">Motivo: </span>
                    {voucher.reason ?? "esperando su turno de emisión, sin error de ARCA."}
                  </p>
                  {voucher.otherPointOfSale !== null ? (
                    <p className="mt-1 text-[0.9375rem]" data-testid="other-point-of-sale">
                      <span className="font-bold">Punto de venta {voucher.otherPointOfSale}:</span> no es el de la
                      configuración de ahora.{" "}
                      {voucher.isCreditNote
                        ? "Una nota de crédito sale con el punto de venta de su factura: solo se emite con ese punto de venta en la configuración."
                        : voucher.attempted
                          ? "Ya se le pidió un número a ARCA con ese punto de venta, así que no se mueve solo: para emitirla volvé a ponerlo en la configuración."
                          : "Como todavía no se le pidió nada a ARCA, al reintentar pasa al punto de venta de ahora."}
                    </p>
                  ) : null}
                  {voucher.late ? (
                    <Badge variant="warn" className="mt-1">
                      Fuera de término
                    </Badge>
                  ) : null}
                </div>
                <RetryVoucherButton voucherId={voucher.id} subject={subject} />
              </div>
            </li>
          );
        })}
      </ul>
    </ReviewGroup>
  );
}

/** Las notas de crédito que Tallami decide: un reembolso parcial (con su monto) o un contracargo (por el total). */
function CreditsGroup({ credits }: { credits: readonly CreditDueView[] }) {
  return (
    <ReviewGroup
      id="notas-de-credito"
      testId="credits-due"
      title="Notas de crédito por emitir"
      count={credits.length}
      description="Un reembolso parcial y un contracargo no emiten la nota de crédito solos: ARCA no deja deshacerla, así que la decidís vos. En un reembolso parcial escribí cuánto se devolvió (Mercado Pago no nos dice el monto); en un contracargo se anula todo lo que falta. Si no hace falta ninguna (ganaste la disputa), «No requiere nota de crédito» la saca de la lista."
    >
      <ul className={listClasses}>
        {credits.map((credit) => {
          const subject = `${credit.student}, ${credit.item}`;
          return (
            <li key={credit.saleId} data-testid="credit-due" className={itemClasses}>
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                <div className="min-w-0">
                  <p className="font-bold">
                    <SaleLink saleId={credit.saleId}>{credit.student}</SaleLink> ·{" "}
                    {credit.cause === "partial" ? "Reembolso parcial" : "Contracargo"}
                  </p>
                  <p className="text-[0.9375rem] text-ink-2">
                    {credit.item} · {credit.invoice} por <span className="tabular-nums">{credit.invoiceAmount}</span>
                  </p>
                </div>
                {credit.cause === "charged_back" ? (
                  <div className="flex flex-col items-start gap-1">
                    <IssueTotalCreditButton
                      saleId={credit.saleId}
                      student={credit.student}
                      subject={subject}
                      remaining={credit.remaining}
                      creditedMinor={credit.creditedMinor}
                    />
                    <p className="text-[0.875rem] text-ink-2">
                      {credit.creditedMinor > 0 ? `Ya anulado: ${credit.credited}. ` : ""}Queda por anular:{" "}
                      <span className="tabular-nums">{credit.remaining}</span>.
                    </p>
                  </div>
                ) : (
                  <PartialCreditForm
                    saleId={credit.saleId}
                    subject={subject}
                    remaining={credit.remaining}
                    creditedMinor={credit.creditedMinor}
                  />
                )}
              </div>
              <div className="mt-3 border-t-2 border-ink pt-3">
                <DismissCreditButton saleId={credit.saleId} student={credit.student} subject={subject} />
              </div>
            </li>
          );
        })}
      </ul>
    </ReviewGroup>
  );
}

/** Las compras que llevan 150 días sin usar: hay que devolverlas, y se hace en Mercado Pago (acá no hay nada que apretar). */
function UnusedGroup({ unused }: { unused: readonly UnusedPurchaseView[] }) {
  return (
    <ReviewGroup
      id="sin-usar"
      testId="unused-purchases"
      title="Compras de 150 días sin usar"
      count={unused.length}
      description="Devolvé este pago en Mercado Pago; cuando llegue el aviso, la venta pasa a reembolsada y sale la nota de crédito."
    >
      <ul className={listClasses}>
        {unused.map((purchase) => (
          <li key={purchase.saleId} data-testid="unused-purchase" className={itemClasses}>
            <p className="font-bold">
              <SaleLink saleId={purchase.saleId}>{purchase.student}</SaleLink> · {purchase.item}
            </p>
            <p className="text-[0.9375rem] text-ink-2">
              <span className="tabular-nums">{purchase.amount}</span> · pagada el {purchase.paidOn} ·{" "}
              <strong className="text-ink">hace {purchase.days} días</strong>
            </p>
          </li>
        ))}
      </ul>
    </ReviewGroup>
  );
}

/**
 * "Para revisar": lo que necesita una mirada de Tallami, en grupos que solo aparecen si tienen algo: los
 * comprobantes que ARCA no autorizó, las notas de crédito por emitir, las ventas por facturar (que siempre está:
 * es la lista de siempre, con "Emitir factura C" cuando la facturación está encendida) y las compras de 150 días
 * sin usar.
 */
export function ReviewSection({ data, invoicing, invoiceAction, savedNotice }: ReviewSectionProps) {
  const issuing = invoicing.status.on
    ? { issuableCount: invoicing.issuableCount, pendingCount: invoicing.pending.length }
    : undefined;
  return (
    <SectionCard
      id="para-revisar"
      testId="review"
      title="Para revisar"
      accent="gold"
      description={
        <>
          Lo que necesita una mirada tuya. Los comprobantes ya emitidos están más abajo, en{" "}
          <Link href={`${ADMIN_ROUTES.billing}#comprobantes`} className="font-semibold underline underline-offset-2">
            Comprobantes emitidos
          </Link>
          .
        </>
      }
      className="mb-6"
    >
      <FeedbackProvider>
        {invoicing.pending.length > 0 ? <PendingGroup pending={invoicing.pending} /> : null}
        {invoicing.creditsDue.length > 0 ? <CreditsGroup credits={invoicing.creditsDue} /> : null}
        <UninvoicedSection
          data={data}
          action={invoiceAction}
          savedNotice={savedNotice}
          issuing={issuing}
          embedded
        />
        {invoicing.unused.length > 0 ? <UnusedGroup unused={invoicing.unused} /> : null}
      </FeedbackProvider>
    </SectionCard>
  );
}
