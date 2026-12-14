import { describe, expect, test } from "vitest";
import {
  invoiceUndoNotice,
  invoiceUndoPath,
  invoicingNotice,
  invoicingResultPath,
} from "@/admin/billing/saved-notice";

describe("invoicingNotice", () => {
  test.each([
    [{ guardada: "facturadas", cantidad: "1" }, "1 venta marcada como facturada."],
    [{ guardada: "facturadas", cantidad: "2" }, "2 ventas marcadas como facturadas."],
    [{ guardada: "sin-factura", cantidad: "1" }, "1 venta marcada como «No requiere factura»."],
    [{ guardada: "sin-factura", cantidad: "12" }, "12 ventas marcadas como «No requiere factura»."],
  ])("writes the notice for %j", (params, expected) => {
    expect(invoicingNotice(params)).toBe(expected);
  });

  test("without a usable count it still says what happened", () => {
    expect(invoicingNotice({ guardada: "facturadas" })).toBe("Ventas marcadas como facturadas.");
    expect(invoicingNotice({ guardada: "facturadas", cantidad: "0" })).toBe("Ventas marcadas como facturadas.");
    expect(invoicingNotice({ guardada: "sin-factura", cantidad: "<b>9</b>" })).toBe(
      "Ventas marcadas como «No requiere factura».",
    );
    expect(invoicingNotice({ guardada: "facturadas", cantidad: "99999" })).toBe("Ventas marcadas como facturadas.");
  });

  test.each([
    [{}],
    [{ guardada: "nada" }],
    [{ guardada: "__proto__" }],
    [{ guardada: "constructor", cantidad: "3" }],
    [{ guardada: ["x", "facturadas"] }],
    [{ guardada: undefined, cantidad: "3" }],
  ])("shows nothing for %j", (params) => {
    expect(invoicingNotice(params)).toBeNull();
  });

  test("the first value wins when a parameter repeats", () => {
    expect(invoicingNotice({ guardada: ["facturadas", "sin-factura"], cantidad: ["2", "9"] })).toBe(
      "2 ventas marcadas como facturadas.",
    );
  });
});

describe("invoicingResultPath", () => {
  test("goes back to the billing screen with what to say", () => {
    expect(invoicingResultPath("invoiced", 2)).toBe("/admin/facturacion?guardada=facturadas&cantidad=2");
    expect(invoicingResultPath("not_required", 1)).toBe("/admin/facturacion?guardada=sin-factura&cantidad=1");
  });

  test("what it writes is what the notice reads", () => {
    const query = new URLSearchParams(invoicingResultPath("invoiced", 3).split("?")[1]);

    expect(invoicingNotice(Object.fromEntries(query))).toBe("3 ventas marcadas como facturadas.");
  });
});

describe("invoiceUndoNotice", () => {
  test("says that the sale is pending again, and that it could not be done", () => {
    expect(invoiceUndoNotice({ factura: "pendiente" })).toEqual({
      tone: "ok",
      text: expect.stringContaining("volvió a pendiente"),
    });
    expect(invoiceUndoNotice({ factura: "no-se-pudo" })).toEqual({
      tone: "error",
      text: expect.stringContaining("no tenía factura"),
    });
  });

  test("says that a sale that is not collected keeps its invoice, and points to the credit note in ARCA", () => {
    const notice = invoiceUndoNotice({ factura: "no-cobrada" });

    expect(notice?.tone).toBe("error");
    expect(notice?.text).toContain("cobrada o entregada");
    expect(notice?.text).toContain("nota de crédito");
    expect(notice?.text).toContain("ARCA");
  });

  test.each([
    [{}],
    [{ factura: "otra-cosa" }],
    [{ factura: "__proto__" }],
    [{ factura: "constructor" }],
    [{ factura: "toString" }],
    [{ factura: "hasOwnProperty" }],
    [{ factura: "" }],
    [{ factura: undefined }],
  ])("shows nothing for %j", (params) => {
    expect(invoiceUndoNotice(params)).toBeNull();
  });

  test("the first value wins when the parameter repeats", () => {
    expect(invoiceUndoNotice({ factura: ["pendiente", "no-se-pudo"] })?.tone).toBe("ok");
    expect(invoiceUndoNotice({ factura: ["nada", "pendiente"] })).toBeNull();
  });
});

describe("invoiceUndoPath", () => {
  const ID = "8f4f3f64-7c5c-4a43-9d4c-3f6a3a2f1b10";

  test("goes back to the sale with what happened", () => {
    expect(invoiceUndoPath(ID, "done")).toBe(`/admin/ventas/${ID}?factura=pendiente`);
    expect(invoiceUndoPath(ID, "refused")).toBe(`/admin/ventas/${ID}?factura=no-se-pudo`);
    expect(invoiceUndoPath(ID, "not-collected")).toBe(`/admin/ventas/${ID}?factura=no-cobrada`);
    expect(invoiceUndoPath(ID, "electronic-authorized")).toBe(`/admin/ventas/${ID}?factura=en-arca`);
    expect(invoiceUndoPath(ID, "electronic-pending")).toBe(`/admin/ventas/${ID}?factura=pendiente-en-arca`);
    expect(invoiceUndoPath(ID, "test-payment")).toBe(`/admin/ventas/${ID}?factura=pago-de-prueba`);
  });

  test("a test payment is not undone: the notice says why", () => {
    expect(invoiceUndoNotice({ factura: "pago-de-prueba" })).toEqual({
      tone: "error",
      text: "Esta venta es de un pago de prueba de Mercado Pago: no se factura.",
    });
  });

  test("an electronic invoice is not undone: the notices say it is in ARCA or waiting for it", () => {
    expect(invoiceUndoNotice({ factura: "en-arca" })).toEqual({
      tone: "error",
      text: "La factura ya está en ARCA: anulala con una nota de crédito.",
    });
    expect(invoiceUndoNotice({ factura: "pendiente-en-arca" })).toEqual({
      tone: "error",
      text: "Hay un comprobante pendiente en ARCA para esta venta.",
    });
  });

  test("what it writes is what the notice reads", () => {
    for (const outcome of ["done", "refused", "not-collected", "electronic-authorized", "electronic-pending", "test-payment"] as const) {
      const query = new URLSearchParams(invoiceUndoPath(ID, outcome).split("?")[1]);

      expect(invoiceUndoNotice(Object.fromEntries(query))).not.toBeNull();
    }
  });
});
