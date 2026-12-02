import { describe, expect, test } from "vitest";
import { hasPartialRefundNote, partialRefundMarkFor } from "@/payments/apply";

// La marca de un reembolso parcial en las notas de la venta es lo único que dice que hubo uno (el monto no se
// guarda): el panel de Facturación la usa para ofrecer la nota de crédito por emitir.

const ORDER = { provider: "mercadopago", providerPaymentId: "9876543210" } as const;

describe("hasPartialRefundNote", () => {
  test("finds the mark that applying a partial refund writes, built with the same builder", () => {
    const line = `${partialRefundMarkFor(ORDER.provider, ORDER.providerPaymentId)}, avisado el 02/12/2026.`;

    expect(hasPartialRefundNote(line, ORDER)).toBe(true);
    expect(hasPartialRefundNote(`Nota de Tallami.\n${line}`, ORDER)).toBe(true);
  });

  test("is false without notes, with other notes, or with the mark of another payment", () => {
    const other = `${partialRefundMarkFor(ORDER.provider, "1111111111")}, avisado el 02/12/2026.`;

    expect(hasPartialRefundNote(null, ORDER)).toBe(false);
    expect(hasPartialRefundNote("", ORDER)).toBe(false);
    expect(hasPartialRefundNote("Pagó por transferencia.", ORDER)).toBe(false);
    expect(hasPartialRefundNote(other, ORDER)).toBe(false);
  });

  test("is false for an order without a payment id or with a provider the panel does not know", () => {
    const line = partialRefundMarkFor(ORDER.provider, ORDER.providerPaymentId);

    expect(hasPartialRefundNote(line, { provider: "mercadopago", providerPaymentId: null })).toBe(false);
    expect(hasPartialRefundNote(line, { provider: "otro", providerPaymentId: ORDER.providerPaymentId })).toBe(false);
  });

  test("a payment id that only starts like another one is not a match", () => {
    const line = partialRefundMarkFor(ORDER.provider, "98765432101");

    expect(hasPartialRefundNote(line, ORDER)).toBe(false);
  });
});
