import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { buildBilling } from "@/admin/billing/billing-data";
import { BillingView } from "@/admin/billing/billing-view";
import { INITIAL_INVOICING_FORM_STATE } from "@/admin/billing/form-state";
import { InvoicePanel } from "@/admin/billing/invoice-panel";
import {
  loadInvoicingView,
  pendingSince,
  toStatusView,
  type InvoicingViewData,
  type SaleVoucherView,
  type SaleVouchersView,
} from "@/admin/billing/invoicing-view";
import { SaleVouchers } from "@/admin/billing/sale-vouchers";
import { createTestDb } from "../helpers/db";
import { TEST_PRODUCTION_CONFIG } from "../helpers/invoicing";
import { NOW } from "../helpers/metric-sales";
import { saleRow } from "../helpers/sale-rows";
import { insertTestCustomer, insertTestSale } from "../helpers/portal";
import { customers, orders } from "@/db/schema";
import { eq } from "drizzle-orm";

// La pantalla de Facturación con la facturación automática: el estado arriba, "Para revisar" (con la lista de
// siempre adentro), los comprobantes emitidos y lo de siempre más abajo. Se dibuja sin servidor y sin navegador:
// los botones de acción necesitan el router, que acá es de mentira.

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const SETTINGS = { category: "C", annualCapArsMinor: 1_000_000_000, validFrom: "2026-08-01" } as const;
const ON = toStatusView({ on: true, config: TEST_PRODUCTION_CONFIG });
const LOCAL = toStatusView({ on: true, config: { ...TEST_PRODUCTION_CONFIG, environment: "local" } });
const OFF = toStatusView({ on: false, missing: ["ARCA_CUIT", "ARCA_CERT (un certificado PEM)"] });

function emptyView(overrides: Partial<InvoicingViewData> = {}): InvoicingViewData {
  return { status: ON, pending: [], creditsDue: [], unused: [], issued: [], issuableCount: 0, dailyTask: true, ...overrides };
}

function render(invoicing: InvoicingViewData | undefined, rows = [saleRow()]): string {
  const data = buildBilling({
    uninvoiced: { rows, truncated: false },
    sales: [],
    settings: SETTINGS,
    now: NOW,
  });
  return renderToStaticMarkup(
    createElement(BillingView, { data, invoiceAction: async () => INITIAL_INVOICING_FORM_STATE, invoicing }),
  );
}

describe("the status of the automatic invoicing", () => {
  test("on: says where it issues and the point of sale, and offers to retry the pending ones", () => {
    expect(render(emptyView({ status: LOCAL }))).toContain(
      "Facturación automática: encendida (prueba local, punto de venta 5)",
    );
    const production = render(emptyView({ status: ON }));
    expect(production).toContain("Facturación automática: encendida (producción, punto de venta 5)");
    expect(production).toContain("Reintentar pendientes");
    expect(production).not.toContain(">Prueba<");
    expect(render(emptyView({ status: LOCAL }))).toContain(">Prueba<");
  });

  test("never shows the CUIT or the data of the issuer", () => {
    const markup = render(emptyView());

    for (const secret of ["20111111112", "Emisor de Prueba", "Calle Falsa", "901-111111-2"]) {
      expect(markup).not.toContain(secret);
    }
  });

  test("off: names what is missing, offers no retry and keeps today's list of what is left to invoice", () => {
    const markup = render(emptyView({ status: OFF }));

    expect(markup).toContain("Facturación automática: apagada (faltan ARCA_CUIT, ARCA_CERT (un certificado PEM))");
    expect(markup).not.toContain("Reintentar pendientes");
    expect(markup).not.toContain("Emitir factura C");
    expect(markup).not.toContain("Emitir todas");
    expect(markup).toContain("El panel no emite facturas");
    expect(markup).toContain("Marcar como facturadas");
  });

  test("off because Mercado Pago has test credentials with ARCA in production: says why, without asking for variables", () => {
    const reason = "Mercado Pago está con credenciales de prueba: no se emiten facturas reales";
    const markup = render(emptyView({ status: toStatusView({ on: false, missing: [], reason }) }));
    const both = render(emptyView({ status: toStatusView({ on: false, missing: ["ARCA_CERT"], reason }) }));

    expect(markup).toContain(">Facturación automática: apagada<");
    expect(markup).not.toContain("faltan");
    expect(markup).toContain(`${reason}.`);
    expect(markup).toContain("credenciales de producción de Mercado Pago");
    expect(markup).not.toContain("Reintentar pendientes");
    expect(both).toContain(">Facturación automática: apagada (faltan ARCA_CERT)<");
    expect(both).toContain(`${reason}.`);
  });

  test("without CRON_SECRET it says the daily task is off, what that stops and what still runs, by its name only", () => {
    for (const status of [ON, OFF]) {
      const markup = render(emptyView({ status, dailyTask: false }));

      expect(markup).toContain("Tarea diaria: falta CRON_SECRET.");
      expect(markup).toContain("los avisos de las compras con 120 días sin usar");
      expect(markup).toContain("el repaso de cada día");
      expect(markup).toContain("Los reintentos siguen con cada pago y desde este panel.");
    }
    expect(render(emptyView({ dailyTask: true }))).not.toContain("CRON_SECRET");
  });

  test("without the invoicing data the screen is the old one: no status, no review, no list of vouchers", () => {
    const markup = render(undefined);

    expect(markup).not.toContain("Facturación automática");
    expect(markup).not.toContain("Para revisar");
    expect(markup).not.toContain("Comprobantes emitidos");
    expect(markup).toContain("Por facturar");
  });

  test("the order of the page: status, to review, issued, and then the monthly table", () => {
    const markup = render(emptyView());

    const positions = ["invoicing-status-title", "para-revisar-title", "comprobantes-title", "Cobrado y facturado, mes a mes"].map(
      (text) => markup.indexOf(text),
    );
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("to review", () => {
  test("shows only the groups that have something, and the list of what is left to invoice inside", () => {
    const markup = render(emptyView());

    expect(markup).toContain('id="por-facturar"');
    expect(markup).not.toContain("Comprobantes pendientes en ARCA");
    expect(markup).not.toContain("Notas de crédito por emitir");
    expect(markup).not.toContain("Compras de 150 días sin usar");
  });

  test("a pending voucher shows its reason, how long it waits and a Reintentar button that names it", () => {
    const markup = render(
      emptyView({
        pending: [
          {
            id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b10",
            kindLabel: "Factura C",
            student: "Ana Pérez",
            item: "VOD review de 3 partidas",
            amount: "$ 67.500,00",
            since: "hace 2 días",
            reason: "10016: La fecha es anterior a la del último comprobante.",
            late: true,
            otherPointOfSale: null,
            attempted: false,
            isCreditNote: false,
          },
        ],
      }),
    );

    expect(markup).toContain("Comprobantes pendientes en ARCA");
    expect(markup).toContain("Ana Pérez");
    expect(markup).toContain("hace 2 días");
    expect(markup).toContain("10016: La fecha es anterior a la del último comprobante.");
    expect(markup).toContain("Fuera de término");
    expect(markup).toContain('aria-label="Reintentar: Factura C de Ana Pérez, VOD review de 3 partidas"');
  });

  test("a partial refund asks for the amount, with what is credited and what is left; a chargeback offers the total", () => {
    const base = {
      student: "Beto",
      item: "Plan de juego",
      invoice: "Factura C 00005-00000046",
      invoiceAmount: "$ 67.500,00",
      credited: "$ 0,00",
      creditedMinor: 0,
      remaining: "$ 67.500,00",
    };
    const markup = render(
      emptyView({
        creditsDue: [
          { ...base, saleId: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b11", cause: "partial" },
          { ...base, saleId: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b12", cause: "charged_back", student: "Caro" },
        ],
      }),
    );

    expect(markup).toContain("Notas de crédito por emitir");
    expect(markup).toContain("Reembolso parcial");
    expect(markup).toContain("Monto a anular, en pesos");
    expect(markup).toContain("Se puede anular hasta $ 67.500,00.");
    // El formulario manda lo anulado que vio, para que un envío repetido no emita una segunda nota.
    expect(markup).toContain('<input type="hidden" name="credited" value="0"/>');
    // Cada fila deja decir que no hace falta nota de crédito.
    expect(markup.match(/>No requiere nota de crédito</g)).toHaveLength(2);
    expect(markup).toContain("Contracargo");
    expect(markup).toContain("Emitir por el total");
    // El reembolso parcial no ofrece "por el total": el monto lo pone Tallami.
    expect(markup.match(/>Emitir por el total</g)).toHaveLength(1);
  });

  test("the purchases of 150 days without use say what to do, with the student, the amount and the days", () => {
    const markup = render(
      emptyView({
        unused: [
          {
            saleId: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b13",
            student: "Dani Sin Usar",
            item: "Plan de juego personalizado",
            amount: "$ 180.000,00",
            paidOn: "05/06/2026",
            days: 152,
          },
        ],
      }),
    );

    expect(markup).toContain("Compras de 150 días sin usar");
    expect(markup).toContain("Dani Sin Usar");
    expect(markup).toContain("$ 180.000,00");
    expect(markup).toContain("hace 152 días");
    expect(markup).toContain(
      "Devolvé este pago en Mercado Pago; cuando llegue el aviso, la venta pasa a reembolsada y sale la nota de crédito.",
    );
    // No hay nada que apretar: la devolución se hace en Mercado Pago.
    const start = markup.indexOf('<section id="sin-usar"');
    const group = markup.slice(start, markup.indexOf("</section>", start));
    expect(group).toContain("Dani Sin Usar");
    expect(group).not.toMatch(/<button|<form/);
  });

  test("with it on, a sale of a student from Argentina or without country has Emitir factura C and one from abroad has its Factura E", () => {
    const argentine = saleRow({ customerName: "Ale Argentina", customerCountry: "AR" });
    const withoutCountry = saleRow({ customerName: "Beli Sin País", customerCountry: null });
    const brazilian = saleRow({ customerName: "Caio Brasil", customerCountry: "BR" });

    const markup = render(emptyView({ issuableCount: 2 }), [argentine, withoutCountry, brazilian]);

    expect(markup).toContain('aria-label="Emitir factura C: Ale Argentina, Clase 1 a 1, cobrada el 05/10/2026"');
    expect(markup).toContain('aria-label="Emitir factura C: Beli Sin País, Clase 1 a 1, cobrada el 05/10/2026"');
    expect(markup).not.toContain("Emitir factura C: Caio Brasil");
    expect(markup).toContain("Factura E: hacela en ARCA y anotala");
    expect(markup).toContain("Emitir todas (2)");
    // La lista de siempre sigue: el formulario para anotar facturas a mano.
    expect(markup).toContain("Marcar como facturadas");
    expect(markup).toContain("Número de factura");
  });

  test("Emitir todas is not offered when nothing can be issued", () => {
    expect(render(emptyView({ issuableCount: 0 }), [saleRow({ customerCountry: "BR" })])).not.toContain("Emitir todas");
  });
});

describe("the issued vouchers", () => {
  const voucher = {
    id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b20",
    kindLabel: "Factura C",
    number: "00005-00000046",
    date: "13/11/2026",
    student: "Eli Emitida",
    item: "Plan de juego personalizado",
    amount: "$ 180.000,00",
    cae: "75157990000046",
    isTrial: false,
    late: false,
    shared: false,
  };

  test("lists each with its data, a PDF link and Compartir en su portal; a shared one says so and offers to stop", () => {
    const markup = render(emptyView({ issued: [voucher, { ...voucher, id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b22", shared: true }] }));

    expect(markup).toContain("Eli Emitida");
    expect(markup).toContain("00005-00000046");
    expect(markup).toContain("75157990000046");
    expect(markup).toContain('href="/admin/facturacion/comprobantes/0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b20"');
    expect(markup).toContain("Compartir en su portal");
    expect(markup).toContain("El alumno podrá ver y bajar este comprobante, que lleva tus datos.");
    expect(markup).toContain("Dejar de compartir");
    expect(markup).toContain("Compartido");
  });

  test("marks the ones of a test environment, and only those", () => {
    const real = render(emptyView({ issued: [voucher] }));
    const trial = render(emptyView({ issued: [{ ...voucher, isTrial: true }] }));

    expect(real).not.toContain(">Prueba<");
    expect(trial).toContain(">Prueba<");
  });

  test("with none it says so, and with the invoicing off the PDF is not offered", () => {
    expect(render(emptyView())).toContain("Todavía no hay comprobantes emitidos");
    const off = render(emptyView({ status: OFF, issued: [voucher] }));
    expect(off).not.toContain("/admin/facturacion/comprobantes/");
  });
});

describe("the sale page", () => {
  const sale = saleRow({ invoiceStatus: "issued", invoiceType: "C", invoiceNumber: "00005-00000046", invoicedOn: "2026-10-13" });
  const panel = (electronic: "authorized" | "pending" | null) =>
    renderToStaticMarkup(
      createElement(InvoicePanel, { sale, undoAction: async () => {}, today: "2026-10-16", electronic }),
    );

  test("an electronic invoice has no undo button and says the credit note is the panel's", () => {
    const markup = panel("authorized");

    expect(markup).not.toContain("Volver a pendiente");
    expect(markup).toContain("factura electrónica");
    expect(markup).toContain("la nota de crédito sale sola");
    expect(markup).not.toContain("se hace en ARCA");
  });

  test("a pending electronic invoice says it is retried, and a hand-made invoice keeps its undo and its ARCA wording", () => {
    expect(panel("pending")).toContain("se reintenta sola");
    expect(panel(null)).toContain("Volver a pendiente");
    const cancelled = renderToStaticMarkup(
      createElement(InvoicePanel, { sale: { ...sale, status: "cancelled" }, undoAction: async () => {}, today: "2026-10-16" }),
    );
    expect(cancelled).toContain("esa se hace en ARCA");
  });
});

describe("the vouchers on the sale page", () => {
  const invoice: SaleVoucherView = {
    id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b51",
    kindLabel: "Factura C",
    number: "00005-00000046",
    date: "13/11/2026",
    amount: "$ 67.500,00",
    cae: "75157990000046",
    isTrial: false,
    isPending: false,
    late: false,
    shared: false,
  };
  const note: SaleVoucherView = {
    ...invoice,
    id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b52",
    kindLabel: "Nota de crédito C",
    number: "00005-00000001",
    date: "20/11/2026",
    amount: "$ 1.000,00",
    cae: "75157990000001",
    shared: true,
  };
  const credit = { invoice: "Factura C 00005-00000046", credited: "$ 1.000,00", creditedMinor: 100_000, remaining: "$ 66.500,00" };
  const block = (view: Partial<SaleVouchersView> = {}) =>
    renderToStaticMarkup(
      createElement(SaleVouchers, {
        saleId: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b50",
        student: "Ana Pérez",
        view: { vouchers: [invoice], canDownload: true, credit: null, ...view },
      }),
    );

  test("lists every voucher with its kind, number, date, amount and CAE, its PDF and the share button", () => {
    const markup = block({ vouchers: [invoice, note] });

    expect(markup).toContain("Comprobantes electrónicos");
    for (const text of ["00005-00000046", "13/11/2026", "$ 67.500,00", "75157990000046", "Nota de crédito C", "00005-00000001"]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain(`href="/admin/facturacion/comprobantes/${invoice.id}"`);
    expect(markup).toContain('aria-label="PDF de Factura C 00005-00000046 de Ana Pérez"');
    expect(markup).toContain("¿Compartir Factura C 00005-00000046 de Ana Pérez con el alumno?");
    expect(markup).toContain("El alumno podrá ver y bajar este comprobante, que lleva tus datos.");
    // La nota ya compartida lo dice y ofrece dejar de compartirla.
    expect(markup).toContain("Compartido");
    expect(markup).toContain('aria-label="Dejar de compartir: Nota de crédito C 00005-00000001 de Ana Pérez"');
    expect(markup).not.toContain(">Prueba<");
  });

  test("a voucher of a test environment is marked, and sharing it warns", () => {
    const markup = block({ vouchers: [{ ...invoice, isTrial: true }] });

    expect(markup).toContain(">Prueba<");
    expect(markup).toContain("comprobante de prueba: no vale ante ARCA");
  });

  test("a pending voucher says so, with no PDF and nothing to share", () => {
    const markup = block({ vouchers: [{ ...invoice, isPending: true, number: null, cae: null }] });

    expect(markup).toContain("Pendiente en ARCA");
    expect(markup).not.toContain("/admin/facturacion/comprobantes/");
    expect(markup).not.toContain("Compartir en su portal");
  });

  test("without the data of the issuer there is no PDF", () => {
    const markup = block({ canDownload: false });

    expect(markup).not.toContain("/admin/facturacion/comprobantes/");
    expect(markup).toContain("Sin los datos del emisor no hay PDF.");
  });

  test("the credit note form asks for the amount, up to what is left, and sends the credited total it was drawn with", () => {
    const markup = block({ credit });

    expect(markup).toContain("Factura C 00005-00000046");
    expect(markup).toContain("Ya anulado: $ 1.000,00");
    expect(markup).toContain("Monto a anular, en pesos");
    expect(markup).toContain("Se puede anular hasta $ 66.500,00.");
    expect(markup).toContain('<input type="hidden" name="credited" value="100000"/>');
    expect(markup).toContain('aria-label="Emitir nota de crédito: Factura C 00005-00000046 de Ana Pérez"');
    expect(block()).not.toContain("Monto a anular");
  });

  test("a sale without vouchers has no block", () => {
    expect(block({ vouchers: [] })).toBe("");
  });
});

describe("pendingSince", () => {
  const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000);

  test("says how long a voucher waits, in the largest whole unit", () => {
    expect(pendingSince(at(0.2), NOW)).toBe("hace menos de una hora");
    expect(pendingSince(at(1), NOW)).toBe("hace 1 hora");
    expect(pendingSince(at(5), NOW)).toBe("hace 5 horas");
    expect(pendingSince(at(24), NOW)).toBe("hace 1 día");
    expect(pendingSince(at(24 * 3 + 5), NOW)).toBe("hace 3 días");
  });
});

describe("loadInvoicingView", () => {
  test("with the invoicing off it still lists the purchases without use, and nothing of the vouchers to review", async () => {
    const db = await createTestDb();
    const customerId = await insertTestCustomer(db, "Fer Sin Usar");
    await db.update(customers).set({ country: "AR" }).where(eq(customers.id, customerId));
    const saleId = await insertTestSale(db, customerId, {
      item: "gamePlan",
      currency: "ARS",
      amountMinor: 18_000_000,
      arsPerUnit: "1.0000",
      amountArsMinor: 18_000_000,
      paymentMethod: "mercadopago",
      source: "mercadopago",
      paidOn: "2026-12-01",
    });
    await db.insert(orders).values({
      provider: "mercadopago",
      buyerName: "Fer",
      item: "gamePlan",
      amountUsdMinor: 12000,
      arsPerUsd: "1500.0000",
      amountArsMinor: 18_000_000,
      status: "approved",
      locale: "es",
      saleId,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    });

    const view = await loadInvoicingView(db, { on: false, missing: ["ARCA_CUIT"] }, new Date("2027-05-10T15:00:00.000-03:00"));

    expect(view.status).toEqual({ on: false, missing: ["ARCA_CUIT"] });
    expect(view.pending).toEqual([]);
    expect(view.creditsDue).toEqual([]);
    expect(view.issuableCount).toBe(0);
    expect(view.unused).toMatchObject([{ saleId, student: "Fer Sin Usar", amount: "$ 180.000,00", days: 160 }]);
  });

  test("says whether the daily task has its CRON_SECRET, and never carries the secret", async () => {
    const db = await createTestDb();
    const secret = "secreto-de-la-tarea-diaria-que-no-se-muestra";
    const now = new Date("2027-05-10T15:00:00.000-03:00");
    // El `ProcessEnv` de Next pide `NODE_ENV`, que acá no importa.
    const load = (env: Record<string, string>) =>
      loadInvoicingView(db, { on: true, config: TEST_PRODUCTION_CONFIG }, now, env as NodeJS.ProcessEnv);

    const configured = await load({ CRON_SECRET: secret });

    expect(configured.dailyTask).toBe(true);
    expect(JSON.stringify(configured)).not.toContain(secret);
    const unset: Array<Record<string, string>> = [{}, { CRON_SECRET: "" }, { CRON_SECRET: "   " }];
    for (const env of unset) {
      expect((await load(env)).dailyTask, JSON.stringify(env)).toBe(false);
    }
  });
});

describe("the page with no income, and the messages about what is left", () => {
  const voucher = {
    id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b30",
    kindLabel: "Factura C",
    number: "00005-00000046",
    date: "13/11/2026",
    student: "Gabi Devuelta",
    item: "Plan de juego personalizado",
    amount: "$ 180.000,00",
    cae: "75157990000046",
    isTrial: false,
    late: false,
    shared: false,
  };
  const pending = {
    id: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b31",
    kindLabel: "Nota de crédito C",
    student: "Gabi Devuelta",
    item: "Plan de juego personalizado",
    amount: "$ 180.000,00",
    since: "hace 1 hora",
    reason: null,
    late: false,
    otherPointOfSale: null,
    attempted: false,
    isCreditNote: true,
  };

  test("with the invoicing on, the review and the issued vouchers show even without income; only the summary is the invitation", () => {
    const markup = render(emptyView({ pending: [pending], issued: [voucher] }), []);

    expect(markup).toContain("Comprobantes pendientes en ARCA");
    expect(markup).toContain("Gabi Devuelta");
    expect(markup).toContain("00005-00000046");
    expect(markup).toContain("Todavía no hay ventas cobradas");
    expect(markup).not.toContain("Cobrado y facturado, mes a mes");
  });

  test("it never says everything is invoiced while a voucher waits for ARCA, and says it when nothing is left", () => {
    const waiting = render(emptyView({ pending: [pending] }), []);
    const clear = render(emptyView(), []);

    expect(waiting).not.toContain("Todo lo cobrado está facturado");
    expect(waiting).toContain("No hay ventas sin comprobante");
    expect(clear).toContain("Todo lo cobrado está facturado");
  });

  test("a voucher of another point of sale says so, and whether it can move", () => {
    const invoice = { ...pending, kindLabel: "Factura C", isCreditNote: false, otherPointOfSale: 4 };
    const moved = render(emptyView({ pending: [invoice] }));
    const stuck = render(emptyView({ pending: [{ ...invoice, attempted: true }] }));
    // Una nota de crédito nunca se mueve: sale con el punto de venta de su factura.
    const note = render(emptyView({ pending: [{ ...pending, otherPointOfSale: 4 }] }));

    expect(moved).toContain("Punto de venta 4:");
    expect(moved).toContain("pasa al punto de venta de ahora");
    expect(stuck).toContain("no se mueve solo");
    expect(note).toContain("sale con el punto de venta de su factura");
    expect(note).not.toContain("pasa al punto de venta de ahora");
  });

  test("sharing a test voucher warns in the dialog; sharing a real one does not", () => {
    const trial = render(emptyView({ issued: [{ ...voucher, isTrial: true }] }));
    const real = render(emptyView({ issued: [voucher] }));

    expect(trial).toContain("comprobante de prueba: no vale ante ARCA");
    expect(real).not.toContain("comprobante de prueba: no vale ante ARCA");
    // El diálogo dice de qué comprobante y de qué alumno se trata.
    expect(real).toContain("¿Compartir Factura C 00005-00000046 de Gabi Devuelta con el alumno?");
  });

  test("the texts say what really happens: the batch order and that a dismissal is for the sale", () => {
    const markup = render(
      emptyView({
        issuableCount: 2,
        creditsDue: [
          {
            saleId: "0b1f1f64-7c5c-4a43-9d4c-3f6a3a2f1b40",
            cause: "charged_back",
            student: "Hugo",
            item: "Plan de juego",
            invoice: "Factura C 00005-00000046",
            invoiceAmount: "$ 67.500,00",
            credited: "$ 0,00",
            creditedMinor: 0,
            remaining: "$ 67.500,00",
          },
        ],
      }),
    );

    expect(markup).toContain("primero las cobradas hace 10 días o menos, de la más vieja a la más nueva");
    expect(markup).not.toContain("las más viejas primero");
    expect(markup).toContain("no vuelve a aparecer para esta venta");
    expect(markup).not.toContain("por este reembolso o contracargo");
  });

  test("the live region of the notices is in the page from the start, not hidden", () => {
    const markup = render(emptyView());

    expect(markup).toMatch(/<div aria-live="polite" aria-atomic="true" class="sticky top-3 z-20"><\/div>/);
  });
});
