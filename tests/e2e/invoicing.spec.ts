import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, loginAsAdmin, test } from "../helpers/admin";
import { ARCA_TEST_CUIT, CRON_TEST_SECRET } from "../helpers/admin-server";
import {
  MOCK_MERCADOPAGO_URL,
  SERVICE_CASES,
  changePayment,
  choosePayment,
  emailsOf,
  ensureSharedRate,
  returnedOrder,
  tickAndPay,
} from "../helpers/checkout-e2e";
import { newStudentBrowser, signIn, uniqueProviderStudent } from "../helpers/portal-e2e";

// La facturación automática de punta a punta: un alumno paga en la web, Mercado Pago (el servidor falso) avisa y
// el sitio le pide la Factura C al ARCA de mentira de ese mismo servidor (`/arca`, con el emisor falso de
// `ARCA_ENVIRONMENT=local`); el reembolso trae su Nota de Crédito C, y la tarea diaria reintenta lo que quedó
// pendiente. Ningún test habla con ARCA de verdad.
//
// El servidor, la base y el ARCA de mentira son compartidos con los demás archivos, que corren en paralelo y
// también pagan: cada test encuentra sus comprobantes por el número que quedó en su venta y por la factura que
// anula su nota de crédito, nunca por totales. Los de este archivo van de a uno, en orden: uno deja a ARCA sin
// responder un rato, y los demás no podrían facturar mientras tanto.
//
// Con varios cobros a la vez, la emisión de uno puede encontrar el turno tomado por la de otro: ese queda
// pendiente sin error hasta el próximo reintento (lo emite el pago siguiente o la tarea diaria). Para no
// depender de que alguien más pague, mientras se espera la factura se pide también la tarea diaria, como lo
// haría el cron: la tarea solo reintenta comprobantes que ya existen, así que no puede inventar la factura.

test.describe.configure({ mode: "default", timeout: 120_000 });

const [VOD] = SERVICE_CASES;
/** Lo que cobra el pedido del VOD review a 1500 pesos por dólar, en centavos de peso. */
const VOD_ARS_MINOR = Number(VOD.unitPrice) * 100;
/** "00005-00000046": el punto de venta y el número de la factura, como lo muestra la venta. */
const INVOICE_NUMBER = /\b(\d{5})-(\d{8})\b/;
/** ARCA sin responder: las emisiones fallan hasta que se lo vuelve a la normalidad. */
const ARCA_DOWN = 100_000;
/** Lo que ningún email al alumno puede decir: que hay una factura, o un CUIT. */
const INVOICE_WORDS = /factura|fatura|invoice|comprobante|\bCAE\b|CUIT/i;

interface ArcaVoucher {
  kind: "invoice" | "credit_note";
  number: number;
  date: string;
  amountArsMinor: number;
  associated?: { kind: "invoice"; number: number; date: string };
  cae: string;
  caeDueOn: string;
}

test.beforeEach(async ({ browser }) => {
  await ensureSharedRate(browser);
});

/** Lo que autorizó el ARCA de mentira, de todos los tests. */
async function arcaVouchers(request: APIRequestContext): Promise<ArcaVoucher[]> {
  const response = await request.get(`${MOCK_MERCADOPAGO_URL}/test/arca/vouchers`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as ArcaVoucher[];
}

/** Las facturas con ese número: tiene que haber una sola. */
async function invoicesNumbered(request: APIRequestContext, number: number): Promise<ArcaVoucher[]> {
  return (await arcaVouchers(request)).filter((voucher) => voucher.kind === "invoice" && voucher.number === number);
}

/** Las notas de crédito que anulan la factura con ese número. */
async function creditNotesOf(request: APIRequestContext, invoiceNumber: number): Promise<ArcaVoucher[]> {
  return (await arcaVouchers(request)).filter(
    (voucher) => voucher.kind === "credit_note" && voucher.associated?.number === invoiceNumber,
  );
}

async function setArcaFailures(request: APIRequestContext, times: number): Promise<void> {
  const response = await request.post(`${MOCK_MERCADOPAGO_URL}/test/arca/fail`, { data: { times } });
  expect(response.ok()).toBe(true);
}

/** Corre `run` con ARCA sin responder, y lo vuelve a la normalidad pase lo que pase: los demás tests facturan. */
async function whileArcaIsDown<T>(request: APIRequestContext, run: () => Promise<T>): Promise<T> {
  await setArcaFailures(request, ARCA_DOWN);
  try {
    return await run();
  } finally {
    await setArcaFailures(request, 0);
  }
}

async function arcaFailed(request: APIRequestContext): Promise<number> {
  const response = await request.get(`${MOCK_MERCADOPAGO_URL}/test/arca/fail`);
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { failed: number }).failed;
}

/** Pide la tarea diaria como el cron de Vercel: con `Authorization: Bearer <CRON_SECRET>`. */
async function runDailyTask(request: APIRequestContext): Promise<void> {
  const response = await request.get("/api/cron/diario", { headers: { authorization: `Bearer ${CRON_TEST_SECRET}` } });
  expect(response.status()).toBe(200);
}

/** Paga un VOD review con un alumno nuevo y vuelve al portal. Devuelve el alumno, la venta y el pago. */
async function buyVodReview(page: Page): Promise<{ student: string; saleId: string; paymentId: string }> {
  const student = uniqueProviderStudent();
  await signIn(page, { student });
  await page.goto(`/es/comprar/${VOD.slug}`);
  await tickAndPay(page);
  await expect(page.getByTestId("amount")).toHaveText(`${VOD.unitPrice} ARS`);
  await choosePayment(page, "Aprobar");
  await expect(page).toHaveURL(/\/es\/portal\?compra=[0-9a-f-]{36}/);
  const article = page.getByRole("main").getByRole("article");
  await expect(article).toHaveCount(1);
  const saleId = ((await article.getAttribute("aria-labelledby")) ?? "").replace("purchase-", "");
  expect(saleId).toMatch(/^[0-9a-f-]{36}$/);
  return { student, saleId, paymentId: returnedOrder(page).paymentId };
}

/** El panel en otro navegador, ya con la sesión de Tallami. */
async function openPanel(browser: Browser) {
  const { context, page } = await newStudentBrowser(browser);
  await loginAsAdmin(page);
  return { context, page };
}

/** Lo que dice de su factura la ficha de la venta en el panel. */
async function invoicePanelOf(panel: Page, saleId: string): Promise<string> {
  await panel.goto(`/admin/ventas/${saleId}`);
  const box = panel.getByTestId("invoice-panel");
  await expect(box).toBeVisible();
  return box.innerText();
}

/** Espera a que la venta quede facturada (pidiendo la tarea diaria mientras tanto) y devuelve el número de la factura. */
async function invoiceNumberOf(panel: Page, request: APIRequestContext, saleId: string): Promise<number> {
  await expect
    .poll(
      async () => {
        const text = await invoicePanelOf(panel, saleId);
        if (!text.includes("Facturada")) await runDailyTask(request);
        return text;
      },
      { timeout: 60_000 },
    )
    .toMatch(INVOICE_NUMBER);
  const text = await invoicePanelOf(panel, saleId);
  expect(text).toContain("Facturada");
  expect(text).toContain("Factura C");
  const [, pointOfSale, number] = INVOICE_NUMBER.exec(text) ?? [];
  expect(pointOfSale).toBe("00005");
  return Number(number);
}

/** Ningún email que recibió este alumno menciona la factura ni trae un CUIT. */
async function expectNoInvoiceInEmails(request: APIRequestContext, student: string): Promise<void> {
  const emails = await emailsOf(request, student);
  expect(emails.length).toBeGreaterThan(0);
  for (const { subject, text } of emails) {
    expect(`${subject}\n${text}`).not.toMatch(INVOICE_WORDS);
    expect(`${subject}\n${text}`).not.toContain(ARCA_TEST_CUIT);
  }
}

test("a paid VOD review gets one Factura C for the pesos of the order; the same notice again keeps one; the refund brings its credit note", async ({
  page,
  browser,
}) => {
  const { student, saleId, paymentId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  try {
    // La venta del panel queda facturada, tipo C, y ARCA tiene esa factura por los pesos del pedido.
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    const [invoice, ...others] = await invoicesNumbered(page.request, number);
    expect(others).toEqual([]);
    expect(invoice.amountArsMinor).toBe(VOD_ARS_MINOR);

    // Mercado Pago manda de nuevo el mismo aviso: sigue habiendo una sola factura, la misma.
    expect(await changePayment(page.request, paymentId, "approved")).toBe(200);
    await runDailyTask(page.request);
    expect(await invoicePanelOf(panel.page, saleId)).toContain(`00005-${String(number).padStart(8, "0")}`);
    expect(await invoicesNumbered(page.request, number)).toHaveLength(1);
    expect(await creditNotesOf(page.request, number)).toEqual([]);

    // El reembolso total trae una nota de crédito, asociada a esa factura y por el mismo importe.
    expect(await changePayment(page.request, paymentId, "refunded")).toBe(200);
    await expect.poll(async () => (await creditNotesOf(page.request, number)).length, { timeout: 60_000 }).toBe(1);
    const [note] = await creditNotesOf(page.request, number);
    expect(note.amountArsMinor).toBe(VOD_ARS_MINOR);
    expect(note.associated).toEqual({ kind: "invoice", number, date: invoice.date });
    await panel.page.goto(`/admin/ventas/${saleId}`);
    await expect(panel.page.getByRole("main").getByLabel("Estado", { exact: true })).toHaveValue("refunded");
    await runDailyTask(page.request);
    expect(await creditNotesOf(page.request, number)).toHaveLength(1);

    await expectNoInvoiceInEmails(page.request, student);
  } finally {
    await panel.context.close();
  }
});

test("with ARCA not answering, the payment, the sale and the email happen; the invoice waits, and the daily task issues it, once", async ({
  page,
  browser,
}) => {
  const panel = await openPanel(browser);
  try {
    const failedBefore = await arcaFailed(page.request);
    const { student, saleId } = await whileArcaIsDown(page.request, async () => {
      const bought = await buyVodReview(page);

      // El email de compra llegó y la venta existe, sin facturar: ARCA no contestó.
      await expect.poll(() => emailsOf(page.request, bought.student)).toHaveLength(1);
      await expect.poll(() => arcaFailed(page.request), { timeout: 30_000 }).toBeGreaterThan(failedBefore);
      const pending = await invoicePanelOf(panel.page, bought.saleId);
      expect(pending).toContain("Sin facturar");
      expect(pending).not.toMatch(INVOICE_NUMBER);
      return bought;
    });

    // Con ARCA de vuelta, la tarea diaria (como el cron, con el secreto) emite la factura: una sola.
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    const invoices = await invoicesNumbered(page.request, number);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].amountArsMinor).toBe(VOD_ARS_MINOR);
    await runDailyTask(page.request);
    expect(await invoicePanelOf(panel.page, saleId)).toContain(`00005-${String(number).padStart(8, "0")}`);
    expect(await invoicesNumbered(page.request, number)).toHaveLength(1);

    await expectNoInvoiceInEmails(page.request, student);
  } finally {
    await panel.context.close();
  }
});

test("the daily task is closed without its secret: whoever asks for it without the secret gets a 401", async ({ request }) => {
  const attempts: Record<string, string>[] = [{}, { authorization: "Bearer otro-secreto" }, { authorization: CRON_TEST_SECRET }];
  for (const headers of attempts) {
    const response = await request.get("/api/cron/diario", { headers });
    expect(response.status()).toBe(401);
    expect(await response.text()).not.toContain(CRON_TEST_SECRET);
  }
});
