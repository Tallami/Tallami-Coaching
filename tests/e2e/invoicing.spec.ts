import { randomUUID } from "node:crypto";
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
import es from "../../messages/es.json" with { type: "json" };

// La facturación automática de punta a punta: un alumno paga en la web, Mercado Pago (el servidor falso) avisa y
// el sitio le pide la Factura C al ARCA de mentira de ese mismo servidor (`/arca`, con el emisor falso de
// `ARCA_ENVIRONMENT=local`); el reembolso trae su Nota de Crédito C, y la tarea diaria reintenta lo que quedó
// pendiente. Ningún test habla con ARCA de verdad.
//
// El servidor, la base y el ARCA de mentira son compartidos con los demás archivos, que corren en paralelo y
// también pagan. Cada test encuentra sus comprobantes sin mirar totales: el del VOD review, por el número que
// quedó en su venta y por la factura que anula su nota de crédito; el de la Temporada Pro, por su importe, que
// es solo suyo (un link por un monto al azar). Los de este archivo van de a uno, en orden.
//
// Con varios cobros a la vez, la emisión de uno puede encontrar el turno tomado por la de otro: ese queda
// pendiente sin error hasta el próximo reintento (lo emite el pago siguiente o la tarea diaria). Para no
// depender de que alguien más pague, mientras se espera un comprobante se pide también la tarea diaria, como lo
// haría el cron: la tarea emite lo que está anotado y no inventa una factura nueva para una venta que ya tiene
// la suya.

test.describe.configure({ mode: "default", timeout: 120_000 });

const [VOD] = SERVICE_CASES;
/** Los pesos por dólar de todos los e2e (`ensureSharedRate`). */
const PESOS_PER_DOLLAR = 1500;
const CENTS_PER_PESO = 100;
/** Lo que cobra el pedido del VOD review, en centavos de peso. */
const VOD_ARS_MINOR = Number(VOD.unitPrice) * CENTS_PER_PESO;
/** "00005-00000046": el punto de venta y el número de la factura, como lo muestra la venta. */
const INVOICE_NUMBER = /\b(\d{5})-(\d{8})\b/;
/** Que ARCA rechace hasta que se lo vuelva a la normalidad. */
const UNTIL_RESTORED = 100_000;
/** Lo que ningún email al alumno puede decir: que hay una factura, o un CUIT. */
const INVOICE_WORDS = /factura|fatura|invoice|comprobante|\bCAE\b|CUIT/i;
const PRO_FORM = es.Pro.form;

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

/** Los comprobantes de ese importe: con un importe que es solo de un test, los de ese test. */
async function vouchersOfAmount(request: APIRequestContext, amountArsMinor: number): Promise<ArcaVoucher[]> {
  return (await arcaVouchers(request)).filter((voucher) => voucher.amountArsMinor === amountArsMinor);
}

/** Desde ahora, ARCA rechaza las próximas `times` autorizaciones de ese importe (0 lo vuelve a la normalidad). */
async function refuseArcaFor(request: APIRequestContext, amountArsMinor: number, times: number): Promise<void> {
  const response = await request.post(`${MOCK_MERCADOPAGO_URL}/test/arca/fail`, { data: { times, amountArsMinor } });
  expect(response.ok()).toBe(true);
}

/** Cuántos pedidos de autorización de ese importe rechazó ARCA. */
async function refusalsOf(request: APIRequestContext, amountArsMinor: number): Promise<number> {
  const response = await request.get(`${MOCK_MERCADOPAGO_URL}/test/arca/fail`);
  expect(response.ok()).toBe(true);
  const { refused } = (await response.json()) as { refused: Array<{ amountArsMinor: number }> };
  return refused.filter((attempt) => attempt.amountArsMinor === amountArsMinor).length;
}

/** Corre `run` con ARCA rechazando ese importe, y lo vuelve a la normalidad pase lo que pase. */
async function whileArcaRefuses<T>(request: APIRequestContext, amountArsMinor: number, run: () => Promise<T>): Promise<T> {
  await refuseArcaFor(request, amountArsMinor, UNTIL_RESTORED);
  try {
    return await run();
  } finally {
    await refuseArcaFor(request, amountArsMinor, 0);
  }
}

/** Pide la tarea diaria como el cron de Vercel: con `Authorization: Bearer <CRON_SECRET>`. Termina cuando terminó la tarea. */
async function runDailyTask(request: APIRequestContext): Promise<void> {
  const response = await request.get("/api/cron/diario", { headers: { authorization: `Bearer ${CRON_TEST_SECRET}` } });
  expect(response.status()).toBe(200);
}

/** El id de la venta de la única compra del portal (la tarjeta se rotula con `purchase-<id>`). */
async function saleIdOnPortal(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/es\/portal\?compra=[0-9a-f-]{36}/);
  const article = page.getByRole("main").getByRole("article");
  await expect(article).toHaveCount(1);
  const saleId = ((await article.getAttribute("aria-labelledby")) ?? "").replace("purchase-", "");
  expect(saleId).toMatch(/^[0-9a-f-]{36}$/);
  return saleId;
}

/** Paga un VOD review con un alumno nuevo y vuelve al portal. Devuelve el alumno, la venta y el pago. */
async function buyVodReview(page: Page): Promise<{ student: string; saleId: string; paymentId: string }> {
  const student = uniqueProviderStudent();
  await signIn(page, { student });
  await page.goto(`/es/comprar/${VOD.slug}`);
  await tickAndPay(page);
  await expect(page.getByTestId("amount")).toHaveText(`${VOD.unitPrice} ARS`);
  await choosePayment(page, "Aprobar");
  const saleId = await saleIdOnPortal(page);
  return { student, saleId, paymentId: returnedOrder(page).paymentId };
}

/** Un equipo aplica a la Temporada Pro desde el sitio, sin entrar. */
async function applyAsTeam(page: Page, team: string): Promise<void> {
  await page.goto("/es/temporada-pro");
  await page.getByLabel(PRO_FORM.name, { exact: true }).fill(team);
  await page.getByLabel(PRO_FORM.discord, { exact: true }).fill("equipo#0001");
  await page.getByLabel(PRO_FORM.teamMembers, { exact: true }).fill("Ana (ana_fn)\nBeto (beto_fn)");
  await page.getByLabel(PRO_FORM.results, { exact: true }).fill("Top 20 en la FNCS");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: PRO_FORM.submit }).click();
  await expect(page.getByRole("heading", { name: es.Pro.sent.title })).toBeVisible();
}

/** En el panel, el link de pago de la aplicación de `team` por `dollars` dólares: devuelve su dirección. */
async function proLinkPath(panel: Page, team: string, dollars: string): Promise<string> {
  await panel.goto("/admin/aplicaciones");
  await panel.getByRole("link", { name: team }).click();
  await expect(panel.getByRole("heading", { level: 1, name: team })).toBeVisible();
  await panel.getByLabel("Monto en dólares").fill(dollars);
  await panel.getByRole("button", { name: /^Generar (otro )?link$/ }).click();
  const field = panel.getByLabel(new RegExp(`^Link de pago por USD ${dollars}`));
  await expect(field).toBeVisible();
  const url = new URL(await field.inputValue());
  return `${url.pathname}${url.search}`;
}

/** Un alumno nuevo paga el link de la Temporada Pro y vuelve al portal. Devuelve el alumno y la venta. */
async function payProLink(browser: Browser, path: string): Promise<{ student: string; saleId: string }> {
  const { context, page } = await newStudentBrowser(browser);
  try {
    const student = uniqueProviderStudent();
    await signIn(page, { student });
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: "Temporada Pro" })).toBeVisible();
    await tickAndPay(page);
    await choosePayment(page, "Aprobar");
    return { student, saleId: await saleIdOnPortal(page) };
  } finally {
    await context.close();
  }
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

function formatted(number: number): string {
  return `00005-${String(number).padStart(8, "0")}`;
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

    // Mercado Pago manda de nuevo el mismo aviso. Antes de mirar, termina lo que desata: el aviso ya contestó (un
    // aviso sin nada nuevo no deja tareas que hagan algo, ver los unitarios) y una pasada entera de la tarea diaria
    // emite cualquier comprobante que hubiera quedado anotado. Sigue la misma factura, sola y sin nota de crédito.
    expect(await changePayment(page.request, paymentId, "approved")).toBe(200);
    await runDailyTask(page.request);
    expect(await invoicePanelOf(panel.page, saleId)).toContain(formatted(number));
    expect(await invoicesNumbered(page.request, number)).toHaveLength(1);
    expect(await creditNotesOf(page.request, number)).toEqual([]);

    // El reembolso total trae una nota de crédito, asociada a esa factura y por el mismo importe.
    expect(await changePayment(page.request, paymentId, "refunded")).toBe(200);
    await expect
      .poll(
        async () => {
          const notes = await creditNotesOf(page.request, number);
          if (notes.length === 0) await runDailyTask(page.request);
          return notes.length;
        },
        { timeout: 60_000 },
      )
      .toBe(1);
    const [note] = await creditNotesOf(page.request, number);
    expect(note.amountArsMinor).toBe(VOD_ARS_MINOR);
    expect(note.associated).toEqual({ kind: "invoice", number, date: invoice.date });
    await panel.page.goto(`/admin/ventas/${saleId}`);
    await expect(panel.page.getByRole("main").getByLabel("Estado", { exact: true })).toHaveValue("refunded");

    // Ya emitida la nota, otra pasada entera de la tarea diaria no agrega ninguna.
    await runDailyTask(page.request);
    expect(await creditNotesOf(page.request, number)).toHaveLength(1);

    await expectNoInvoiceInEmails(page.request, student);
  } finally {
    await panel.context.close();
  }
});

test("with ARCA answering with an error, the payment, the sale and the email happen; the invoice waits, and the daily task issues it, once", async ({
  page,
  browser,
}) => {
  // Un link de Temporada Pro por un monto al azar: su importe en pesos es solo de este test.
  const dollars = 3000 + Math.floor(Math.random() * 3000);
  const amount = dollars * PESOS_PER_DOLLAR * CENTS_PER_PESO;
  const team = `Equipo ${randomUUID().slice(0, 8)}`;
  const panel = await openPanel(browser);
  try {
    await applyAsTeam(page, team);
    const path = await proLinkPath(panel.page, team, String(dollars));

    const { student, saleId } = await whileArcaRefuses(page.request, amount, async () => {
      const bought = await payProLink(browser, path);

      // El email de compra llegó y la venta existe. ARCA ya rechazó la factura de esta venta (el pedido de su
      // importe llegó y no se autorizó nada): quedó pendiente, sin facturar en el panel.
      await expect.poll(() => emailsOf(page.request, bought.student)).toHaveLength(1);
      await expect.poll(() => refusalsOf(page.request, amount), { timeout: 30_000 }).toBeGreaterThan(0);
      expect(await vouchersOfAmount(page.request, amount)).toEqual([]);
      const pending = await invoicePanelOf(panel.page, bought.saleId);
      expect(pending).toContain("Sin facturar");
      expect(pending).not.toMatch(INVOICE_NUMBER);
      return bought;
    });

    // Con ARCA de vuelta, la tarea diaria (como el cron, con el secreto) emite la factura: una sola, por su importe.
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    expect(await vouchersOfAmount(page.request, amount)).toMatchObject([{ kind: "invoice", number, amountArsMinor: amount }]);

    // Ya emitida, otra pasada entera de la tarea diaria no agrega nada de ese importe.
    await runDailyTask(page.request);
    expect(await invoicePanelOf(panel.page, saleId)).toContain(formatted(number));
    expect(await vouchersOfAmount(page.request, amount)).toHaveLength(1);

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

test("the invoice is issued but the student's portal says nothing of it: no link, no word, and the download answers 404", async ({
  page,
  browser,
}) => {
  const { saleId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    expect(await invoicesNumbered(page.request, number)).toHaveLength(1);

    await page.goto("/es/portal");
    const main = page.getByRole("main");
    await expect(main.getByRole("article")).toHaveCount(1);
    await expect(main).not.toContainText(INVOICE_WORDS);
    await expect(main.locator('a[href*="comprobantes"]')).toHaveCount(0);

    // Un id cualquiera: el alumno no aprende nada, ni siquiera si existe.
    const guess = await page.request.get("/api/portal/comprobantes/00000000-0000-4000-8000-000000000000");
    expect(guess.status()).toBe(404);
    expect(await guess.text()).toBe("");
  } finally {
    await panel.context.close();
  }
});
