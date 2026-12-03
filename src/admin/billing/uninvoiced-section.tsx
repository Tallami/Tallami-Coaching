import { CircleCheckIcon } from "lucide-react";
import type { BillingData } from "@/admin/billing/billing-data";
import type { InvoicingAction } from "@/admin/billing/form-state";
import { IssueAllButton } from "@/admin/billing/review-actions";
import { ReviewGroup } from "@/admin/billing/review-group";
import { UninvoicedList } from "@/admin/billing/uninvoiced-list";
import { toGroupViews } from "@/admin/billing/uninvoiced-views";
import { MANUAL_ISSUE_BATCH } from "@/admin/billing/voucher-actions";
import { SectionCard } from "@/admin/overview/section-card";
import { Notice } from "@/admin/ui/notice";
import { formatMoney } from "@/lib/money";

/** Con la facturación automática encendida: lo que el panel puede emitir desde esta lista. */
export interface IssuingInfo {
  /** Cuántas ventas puede facturar "Emitir todas" (de a tandas). */
  issuableCount: number;
  /** Los comprobantes pendientes en ARCA: sus ventas no están en esta lista, están arriba. */
  pendingCount: number;
}

interface UninvoicedSectionProps {
  data: BillingData;
  action: InvoicingAction;
  /** Lo que avisa el último marcado que salió bien, si lo hubo (viene de la dirección). */
  savedNotice?: string;
  /**
   * La facturación automática está encendida: la lista lleva "Emitir factura C" y "Emitir todas". Va dentro de un
   * `FeedbackProvider` (el de "Para revisar").
   */
  issuing?: IssuingInfo;
  /** Va dentro de "Para revisar" como uno de sus grupos, en vez de ser una sección aparte. */
  embedded?: boolean;
}

const MARKING_DESCRIPTION =
  "Ventas cobradas o entregadas que todavía no marcaste como facturadas, por fecha de cobro. El panel no emite facturas: acá anotás las que ya hiciste en ARCA. «No requiere factura» saca las ventas de la lista sin anotar ninguna.";

const ISSUING_DESCRIPTION =
  "Ventas cobradas que no tienen factura: las cargadas a mano y las de la web que todavía no salieron con la suya (la emiten solos el aviso de pago y la tarea diaria, pero acá también la podés emitir). A las de alumnos de Argentina o sin país les emitís la Factura C desde acá; las del exterior llevan Factura E, que hacés en ARCA y anotás con el formulario (como las facturas hechas a mano). «No requiere factura» saca las ventas de la lista sin anotar ninguna.";

/**
 * Lo cobrado que falta facturar, por mes de cobro, con los totales en pesos y
 * en dólares y el formulario para marcarlo. Una venta con fecha de cobro futura
 * todavía no se cobró y no figura (igual que en el resumen). Con la facturación
 * automática encendida, las ventas de alumnos de Argentina o sin país se pueden
 * emitir desde acá, de a una o todas juntas.
 */
export function UninvoicedSection({ data, action, savedNotice, issuing, embedded = false }: UninvoicedSectionProps) {
  const { uninvoiced } = data;
  const groups = toGroupViews(uninvoiced.groups, issuing !== undefined);
  // Cuando se marcan ventas la lista cambia: con otra clave arranca sin nada elegido ni escrito.
  const listKey = groups.flatMap((group) => group.rows.map((row) => row.id)).join(",");
  const description = issuing ? ISSUING_DESCRIPTION : MARKING_DESCRIPTION;

  const hasPendingElsewhere = issuing !== undefined && issuing.pendingCount > 0;
  const body =
    uninvoiced.count === 0 ? (
      <>
        {/* Sin lista no hay formulario que lo muestre: el aviso va acá. */}
        {savedNotice ? (
          <Notice tone="ok" className="mb-4">
            {savedNotice}
          </Notice>
        ) : null}
        {hasPendingElsewhere ? (
          <p className="max-w-prose text-[1.0625rem] font-bold">
            No hay ventas sin comprobante. Las facturas que ARCA todavía no autorizó están arriba, en «Comprobantes
            pendientes en ARCA».
          </p>
        ) : (
          <>
            <p className="flex items-center gap-2 text-[1.0625rem] font-bold">
              <CircleCheckIcon className="size-5 shrink-0 text-ok-ink" aria-hidden="true" />
              Todo lo cobrado está facturado.
            </p>
            <p className="mt-1 max-w-prose text-ink-2">
              Cuando cobres una venta nueva aparece acá hasta que la marques como facturada o como «No requiere
              factura».
            </p>
          </>
        )}
      </>
    ) : (
      <>
        <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <span data-testid="uninvoiced-count" className="text-[2rem] leading-none font-extrabold [font-stretch:75%]">
            {`${uninvoiced.count} ${uninvoiced.count === 1 ? "venta sin facturar" : "ventas sin facturar"}`}
          </span>
          <span className="text-[1.0625rem]">
            Suman <strong className="tabular-nums">{formatMoney(uninvoiced.arsMinor, "ARS")}</strong>
            <span className="text-ink-2"> ({formatMoney(uninvoiced.usdMinor, "USD")})</span>
          </span>
        </p>
        {uninvoiced.reachesBeyondTwelveMonths ? (
          <p data-testid="uninvoiced-scope" className="mt-3 max-w-prose text-[0.9375rem] text-ink-2">
            Esta lista trae todo lo cobrado sin facturar, de cualquier fecha. El resumen de 12 meses de más abajo
            cuenta solo los cobros de los últimos 12 meses, así que su «Sin facturar» puede ser menor.
          </p>
        ) : null}
        {uninvoiced.truncated ? (
          <Notice tone="info" className="mt-4">
            Hay más ventas sin facturar de las que se muestran: acá están las más nuevas. Marcalas y vas a ver las
            que quedan.
          </Notice>
        ) : null}
        {issuing && issuing.issuableCount > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2" data-testid="issue-all">
            <IssueAllButton count={issuing.issuableCount} batch={MANUAL_ISSUE_BATCH} />
            <p className="text-[0.9375rem] text-ink-2">
              {issuing.issuableCount === 1
                ? "1 venta de un alumno de Argentina o sin país se puede facturar de una vez."
                : `${issuing.issuableCount} ventas de alumnos de Argentina o sin país se pueden facturar de una vez.`}
            </p>
          </div>
        ) : null}
        <UninvoicedList
          key={listKey}
          groups={groups}
          today={data.today}
          action={action}
          savedNotice={savedNotice}
          issuing={issuing !== undefined}
        />
      </>
    );

  if (embedded) {
    return (
      <ReviewGroup id="por-facturar" testId="uninvoiced" title="Por facturar" description={description}>
        {body}
      </ReviewGroup>
    );
  }
  return (
    <SectionCard
      id="por-facturar"
      testId="uninvoiced"
      title="Por facturar"
      accent="gold"
      description={description}
      className="mb-6"
    >
      {body}
    </SectionCard>
  );
}
