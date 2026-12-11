"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useFeedback } from "@/admin/billing/review-feedback";
import type { PanelOutcome } from "@/admin/billing/voucher-actions";
import { Field } from "@/admin/ui/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  dismissCreditNoteAction,
  issueAllManualInvoicesAction,
  issueCreditNoteAction,
  issueManualInvoiceAction,
  issueSaleCreditNoteAction,
  retryAllVouchersAction,
  retryVoucherAction,
  shareVoucherAction,
} from "@/app/admin/facturacion/comprobantes-actions";

// Los botones de la pantalla de Facturación que mandan una acción de comprobantes. Todos corren por
// `useFeedback`: muestran el aviso de lo que pasó y se apagan mientras otra acción corre.

type ButtonVariant = "gold" | "ink-outline";

interface ActionButtonProps {
  label: string;
  /** El nombre accesible completo cuando el texto solo no alcanza (varias filas con el mismo botón). */
  subject?: string;
  action: () => Promise<PanelOutcome>;
  variant?: ButtonVariant;
}

/** Un botón que corre una acción de una vez. */
function ActionButton({ label, subject, action, variant = "ink-outline" }: ActionButtonProps) {
  const { run, isBusy } = useFeedback();
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={isBusy}
      aria-label={subject ? `${label}: ${subject}` : undefined}
      onClick={() => void run(action)}
    >
      {label}
    </Button>
  );
}

interface ConfirmActionProps {
  label: string;
  subject?: string;
  title: string;
  description: string;
  confirmLabel: string;
  action: () => Promise<PanelOutcome>;
  variant?: ButtonVariant;
}

/**
 * Un botón que antes de correr la acción pide confirmar en un diálogo: para lo que no se deshace (una factura
 * autorizada por ARCA no se borra). Escape y el fondo cierran; el foco arranca en "Cancelar".
 */
function ConfirmAction({
  label,
  subject,
  title,
  description,
  confirmLabel,
  action,
  variant = "ink-outline",
}: ConfirmActionProps) {
  const { run, isBusy } = useFeedback();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  function confirm() {
    dialogRef.current?.close();
    void run(action);
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={variant}
        disabled={isBusy}
        aria-label={subject ? `${label}: ${subject}` : undefined}
        onClick={() => {
          dialogRef.current?.showModal();
          cancelRef.current?.focus();
        }}
      >
        {label}
      </Button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onClick={(event) => {
          // Un clic en el fondo oscuro (fuera del recuadro) cierra, igual que Escape.
          if (event.target === dialogRef.current) dialogRef.current?.close();
        }}
        className="m-auto w-[min(32rem,calc(100vw-2rem))] border-2 border-ink bg-white p-0 text-ink backdrop:bg-stage/70"
      >
        <div className="p-5">
          <h3 id={titleId} className="text-[1.375rem] leading-tight font-extrabold [font-stretch:75%]">
            {title}
          </h3>
          <p id={descriptionId} className="mt-2 text-ink-2">
            {description}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t-2 border-ink bg-paper px-5 py-4">
          <Button ref={cancelRef} type="button" variant="ink-outline" onClick={() => dialogRef.current?.close()}>
            Cancelar
          </Button>
          <Button type="button" disabled={isBusy} onClick={confirm}>
            {confirmLabel}
          </Button>
        </div>
      </dialog>
    </>
  );
}

/** "Reintentar" de un comprobante pendiente. */
export function RetryVoucherButton({ voucherId, subject }: { voucherId: string; subject: string }) {
  return (
    <ActionButton
      label="Reintentar"
      subject={subject}
      action={() => retryVoucherAction(voucherId)}
    />
  );
}

/** "Reintentar pendientes" del estado. */
export function RetryAllButton() {
  return <ActionButton label="Reintentar pendientes" action={() => retryAllVouchersAction()} />;
}

/** "Emitir factura C" de una venta. */
export function IssueInvoiceButton({ saleId, subject }: { saleId: string; subject: string }) {
  return (
    <ActionButton
      label="Emitir factura C"
      subject={subject}
      action={() => issueManualInvoiceAction(saleId)}
    />
  );
}

/** "Emitir todas": las facturas C que se pueden, de a tandas. Pide confirmar: ARCA no deja deshacer una factura. */
export function IssueAllButton({ count, batch }: { count: number; batch: number }) {
  const issued = Math.min(count, batch);
  return (
    <ConfirmAction
      label={`Emitir todas (${count})`}
      title={`¿Emitir ${issued === 1 ? "1 factura C" : `${issued} facturas C`}?`}
      description={`Se emiten de a una: primero las cobradas hace 10 días o menos, de la más vieja a la más nueva, y después las demás${count > batch ? `, hasta ${batch} por vez: quedan ${count - batch} para el próximo clic` : ""}. Una factura autorizada por ARCA no se borra: se anula con una nota de crédito.`}
      confirmLabel={`Sí, emitir ${issued === 1 ? "la factura" : `las ${issued} facturas`}`}
      action={() => issueAllManualInvoicesAction()}
      variant="gold"
    />
  );
}

/** "Emitir por el total" de un contracargo, con confirmación. Manda lo anulado que vio el formulario. */
export function IssueTotalCreditButton({
  saleId,
  student,
  subject,
  remaining,
  creditedMinor,
}: {
  saleId: string;
  student: string;
  subject: string;
  remaining: string;
  creditedMinor: number;
}) {
  return (
    <ConfirmAction
      label="Emitir por el total"
      subject={subject}
      title={`¿Emitir la nota de crédito por ${remaining} de ${student}?`}
      description="Es por todo lo que falta anular de la factura. Mercado Pago todavía puede devolverte la plata si ganás la disputa, pero una nota de crédito autorizada por ARCA no se deshace."
      confirmLabel="Sí, emitir la nota de crédito"
      action={() => {
        const formData = new FormData();
        formData.set("credited", String(creditedMinor));
        return issueCreditNoteAction(saleId, formData);
      }}
    />
  );
}

/** "No requiere nota de crédito": la venta sale de la lista y no vuelve por este hecho. */
export function DismissCreditButton({ saleId, student, subject }: { saleId: string; student: string; subject: string }) {
  return (
    <ConfirmAction
      label="No requiere nota de crédito"
      subject={subject}
      title={`¿${student} no necesita nota de crédito?`}
      description="La venta sale de «Notas de crédito por emitir» y no vuelve a aparecer para esta venta, aunque haya otro reembolso o contracargo (por ejemplo, si ganaste la disputa). No se emite nada en ARCA."
      confirmLabel="Sí, no hace falta"
      action={() => dismissCreditNoteAction(saleId)}
    />
  );
}

interface CreditFormProps {
  saleId: string;
  /** Qué se anula, para el nombre accesible del formulario y del botón. */
  subject: string;
  remaining: string;
  creditedMinor: number;
  /** La factura que muestra el formulario, si hay que mandarla de vuelta (la ficha de una venta). */
  invoiceId?: string;
}

/** El formulario del reembolso parcial de «Notas de crédito por emitir». */
export function PartialCreditForm({ saleId, ...form }: CreditFormProps) {
  return <CreditAmountForm {...form} send={(formData) => issueCreditNoteAction(saleId, formData)} />;
}

/**
 * El formulario de la nota de crédito de la ficha de una venta: por cualquier monto hasta lo que queda por anular.
 * Manda también la factura que mostraba: si ya es otra, el servidor no emite nada.
 */
export function SaleCreditForm({ saleId, ...form }: CreditFormProps & { invoiceId: string }) {
  return <CreditAmountForm {...form} send={(formData) => issueSaleCreditNoteAction(saleId, formData)} />;
}

/**
 * El formulario del monto de una nota de crédito: en pesos, hasta lo que queda por anular. Manda también lo anulado
 * que vio al dibujarse (`credited`): si otra nota se emitió mientras tanto, el servidor no emite nada. Con un error en
 * el monto, el foco va al campo; al emitirse, el campo se vacía.
 */
function CreditAmountForm({
  subject,
  remaining,
  creditedMinor,
  invoiceId,
  send,
}: Omit<CreditFormProps, "saleId"> & { send: (formData: FormData) => Promise<PanelOutcome> }) {
  const { run, isBusy } = useFeedback();
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldId = useId();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const outcome = await run(() => send(formData));
    const fieldError = outcome.fieldErrors?.amount;
    setError(fieldError);
    if (fieldError) inputRef.current?.focus();
    else if (outcome.tone !== "error") setAmount("");
  }

  return (
    <form onSubmit={submit} noValidate aria-label={`Nota de crédito de ${subject}`} className="flex flex-col items-start gap-3">
      <input type="hidden" name="credited" value={creditedMinor} />
      {invoiceId === undefined ? null : <input type="hidden" name="invoiceId" value={invoiceId} />}
      <Field id={fieldId} label="Monto a anular, en pesos" hint={`Se puede anular hasta ${remaining}.`} error={error} className="w-64">
        {(control) => (
          <Input
            {...control}
            ref={inputRef}
            name="amount"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(event) => {
              setAmount(event.target.value);
              setError(undefined);
            }}
          />
        )}
      </Field>
      <Button
        type="submit"
        size="sm"
        variant="ink-outline"
        disabled={isBusy}
        aria-label={`Emitir nota de crédito: ${subject}`}
      >
        Emitir nota de crédito
      </Button>
    </form>
  );
}

/** "Compartir en su portal" (con la explicación, antes) o "Dejar de compartir". */
export function ShareButton({
  voucherId,
  shared,
  subject,
  isTrial,
}: {
  voucherId: string;
  shared: boolean;
  /** Qué comprobante es, con el alumno: "Factura C 00005-00000046 de Ana". */
  subject: string;
  isTrial: boolean;
}) {
  if (shared) {
    return (
      <ActionButton
        label="Dejar de compartir"
        subject={subject}
        action={() => shareVoucherAction(voucherId, false)}
      />
    );
  }
  return (
    <ConfirmAction
      label="Compartir en su portal"
      subject={subject}
      title={`¿Compartir ${subject} con el alumno?`}
      description={
        "El alumno podrá ver y bajar este comprobante, que lleva tus datos." +
        (isTrial ? " Es un comprobante de prueba: no vale ante ARCA, y no conviene que el alumno lo vea." : "")
      }
      confirmLabel="Compartir"
      action={() => shareVoucherAction(voucherId, true)}
    />
  );
}
