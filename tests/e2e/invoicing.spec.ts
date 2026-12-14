import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, loginAsAdmin, test } from "../helpers/admin";
import { PHONE, createSale, createSaleForExisting, uniqueName } from "../helpers/admin-ui";
import { ARCA_TEST_CUIT, CRON_TEST_SECRET } from "../helpers/admin-server";
import {
  MOCK_MERCADOPAGO_URL,
  SERVICE_CASES,
  type PaymentChoice,
  changePayment,
  choosePayment,
  emailsOf,
  ensureSharedRate,
  returnedOrder,
  studentName,
  tickAndPay,
} from "../helpers/checkout-e2e";
import { newStudentBrowser, signIn, uniqueProviderStudent } from "../helpers/portal-e2e";
import { addDays, todayInArgentina } from "../../src/admin/metrics/period";
import { formatMoney } from "../../src/lib/money";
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
/** Hace cuántos días se cobra la venta más vieja que todavía está en término (los 10 días de ARCA). */
const OLDEST_IN_TERM_DAYS_AGO = 10;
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

/** Espera a que ARCA tenga `count` notas de crédito de esa factura, pidiendo la tarea diaria mientras tanto (el turno puede estar tomado). */
async function waitForCreditNotes(request: APIRequestContext, invoiceNumber: number, count: number): Promise<void> {
  await expect
    .poll(
      async () => {
        const notes = await creditNotesOf(request, invoiceNumber);
        if (notes.length < count) await runDailyTask(request);
        return notes.length;
      },
      { timeout: 60_000 },
    )
    .toBe(count);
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
async function payProLink(
  browser: Browser,
  path: string,
  choice: PaymentChoice = "Aprobar",
): Promise<{ student: string; saleId: string }> {
  const { context, page } = await newStudentBrowser(browser);
  try {
    const student = uniqueProviderStudent();
    await signIn(page, { student });
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: "Temporada Pro" })).toBeVisible();
    await tickAndPay(page);
    await choosePayment(page, choice);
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

test("a test payment (live_mode false) is saved as «No requiere factura»: ARCA gets nothing for it, not even from the daily task", async ({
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

    const { saleId } = await payProLink(browser, path, "Aprobar (prueba)");

    // La venta existe, cobrada, y el panel dice que no requiere factura.
    const text = await invoicePanelOf(panel.page, saleId);
    expect(text).toContain("No requiere");
    expect(text).not.toContain("Facturada");
    expect(text).not.toContain("Sin facturar");
    // Y no se puede volver a pendiente: diría que se factura.
    expect(text).toContain("Esta venta es de un pago de prueba de Mercado Pago: no se factura.");
    expect(text).not.toContain("Volver a pendiente");

    // La tarea diaria (con su recuperación de los últimos 10 días) tampoco la factura: ARCA no recibió nada por ese importe.
    await runDailyTask(page.request);
    await runDailyTask(page.request);
    expect(await vouchersOfAmount(page.request, amount)).toEqual([]);
    expect(await refusalsOf(page.request, amount)).toBe(0);
    expect(await invoicePanelOf(panel.page, saleId)).toContain("No requiere");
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

// ---------------------------------------------------------------------------------------------------------------
// La pantalla de Facturación del panel con la facturación automática encendida (ARCA de mentira, ambiente `local`).
// Las ventas, los comprobantes y los alumnos son de cada test; ninguno mira totales ni usa "Emitir todas" más que
// para abrir y cancelar su confirmación: emitiría las ventas de los demás tests, que corren a la vez.
// ---------------------------------------------------------------------------------------------------------------

const BILLING = "/admin/facturacion";
const BILLING_HEADING = "Facturación";
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/** Abre Facturación en el panel y espera a que cargue. */
async function openBilling(panel: Page): Promise<void> {
  await panel.goto(BILLING);
  await expect(panel.getByRole("heading", { name: BILLING_HEADING, level: 1 })).toBeVisible();
}

/** El aviso que dejó la última acción, si dice `text`. */
function feedback(panel: Page, text: string | RegExp) {
  return panel.getByTestId("review-feedback").filter({ hasText: text });
}

/** Espera a que la fila aparezca (el aviso de Mercado Pago y la tarea de la factura corren después de responder). */
async function waitForRow(
  panel: Page,
  row: () => ReturnType<Page["locator"]>,
  request?: APIRequestContext,
): Promise<void> {
  await expect(async () => {
    // Con otro pago a la vez el turno de emisión puede estar tomado: lo que quedó anotado lo emite la tarea diaria.
    if (request) await runDailyTask(request);
    await openBilling(panel);
    await expect(row()).toHaveCount(1, { timeout: 2_000 });
  }).toPass({ timeout: 45_000 });
}

/** Un alumno de ese país, dado de alta por el formulario. Devuelve su nombre. */
async function createStudentFrom(panel: Page, country: string): Promise<string> {
  const name = uniqueName(`Alumno ${country}`);
  await panel.goto("/admin/alumnos/nuevo");
  const form = panel.getByRole("form", { name: "Datos del alumno" });
  await expect(form).toHaveAttribute("data-hydrated", "true");
  await form.getByLabel("Nombre", { exact: true }).fill(name);
  await form.getByLabel("País").fill(country);
  await panel.getByRole("button", { name: "Guardar alumno" }).click();
  await expect(panel).toHaveURL(/\/admin\/alumnos\/[0-9a-f-]{36}\?guardado=creado$/);
  return name;
}

/** El PDF de un comprobante como lo baja `request` (con las cookies de quien la use). */
async function fetchPdf(request: APIRequestContext, href: string) {
  const response = await request.get(href);
  return { response, bytes: response.status() === 200 ? await response.body() : null };
}

test("the top of Facturación says the automatic invoicing is on, where and with which point of sale, and shows no data of the issuer", async ({
  browser,
}) => {
  const panel = await openPanel(browser);
  try {
    await createSale(panel.page, { student: uniqueName("Ines estado"), paymentMethod: "transfer" });
    await openBilling(panel.page);

    const status = panel.page.getByTestId("invoicing-status");
    await expect(
      status.getByRole("heading", { name: "Facturación automática: encendida (prueba local, punto de venta 5)" }),
    ).toBeVisible();
    await expect(status.getByText("Prueba", { exact: true })).toBeVisible();
    await expect(status.getByRole("button", { name: "Reintentar pendientes" })).toBeEnabled();
    // Este servidor tiene CRON_SECRET: no hay aviso de la tarea diaria, y el secreto no aparece nunca.
    await expect(status).not.toContainText("CRON_SECRET");
    await expect(panel.page.locator("main")).not.toContainText(CRON_TEST_SECRET);
    const page = await panel.page.locator("main").innerText();
    for (const secret of [ARCA_TEST_CUIT, "Emisor de Prueba de los e2e", "Calle de Prueba 123"]) {
      expect(page).not.toContain(secret);
    }

    // "Reintentar pendientes" contesta con cuántos salieron y cuántos siguen pendientes.
    await status.getByRole("button", { name: "Reintentar pendientes" }).click();
    await expect(feedback(panel.page, /comprobante|No había/)).toBeVisible();
  } finally {
    await panel.context.close();
  }
});

test("a voucher ARCA does not authorize is in Para revisar with its reason; Reintentar keeps it while ARCA refuses and issues it when ARCA answers", async ({
  page,
  browser,
}) => {
  // Un link de Temporada Pro por un monto al azar: su importe en pesos es solo de este test.
  const dollars = 3000 + Math.floor(Math.random() * 3000);
  const amount = dollars * PESOS_PER_DOLLAR * CENTS_PER_PESO;
  const amountText = formatMoney(amount, "ARS");
  const team = `Equipo ${randomUUID().slice(0, 8)}`;
  const panel = await openPanel(browser);
  const pending = () => panel.page.getByTestId("pending-voucher").filter({ hasText: amountText });
  try {
    await applyAsTeam(page, team);
    const path = await proLinkPath(panel.page, team, String(dollars));

    const { saleId } = await whileArcaRefuses(page.request, amount, async () => {
      const bought = await payProLink(browser, path);
      await expect.poll(() => refusalsOf(page.request, amount), { timeout: 30_000 }).toBeGreaterThan(0);

      await waitForRow(panel.page, pending);
      await expect(pending()).toContainText("Factura C");
      await expect(pending()).toContainText("Motivo:");
      await expect(panel.page.getByTestId("invoicing-status")).toContainText(/comprobantes? pendientes?/);
      // El grupo de pendientes también pasa la revisión de accesibilidad.
      await expectAccessible(panel.page, "pendientes");

      // Con ARCA rechazando, reintentar la deja pendiente y lo dice.
      await pending().getByRole("button", { name: /^Reintentar/ }).click();
      await expect(feedback(panel.page, "pendiente en ARCA")).toBeVisible();
      await expect(pending()).toHaveCount(1);
      return bought;
    });

    // ARCA vuelve. Otro cobro a la vez puede haber emitido ya este pendiente (los pagos reintentan los pendientes):
    // si sigue ahí, se reintenta desde el panel; si no, ya está emitido y se mira igual.
    await openBilling(panel.page);
    if ((await pending().count()) > 0) {
      await pending().getByRole("button", { name: /^Reintentar/ }).click();
      await expect(feedback(panel.page, /emitida en ARCA|ya no está pendiente|pendiente en ARCA/)).toBeVisible();
    }
    // Si el turno estaba tomado por otro pago, la tarea diaria (como el cron) emite lo que quedó anotado.
    await expect
      .poll(async () => {
        await runDailyTask(page.request);
        return (await vouchersOfAmount(page.request, amount)).length;
      }, { timeout: 45_000 })
      .toBe(1);
    await expect.poll(async () => (await vouchersOfAmount(page.request, amount)).length, { timeout: 30_000 }).toBe(1);
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    expect(await vouchersOfAmount(page.request, amount)).toMatchObject([{ kind: "invoice", number }]);
    await openBilling(panel.page);
    await expect(pending()).toHaveCount(0);
  } finally {
    await panel.context.close();
  }
});

test("a collected sale of a student from Argentina gets its Factura C from the list, once; one from Brazil keeps the form to write down its Factura E", async ({
  browser,
}) => {
  const argentine = uniqueName("Ale Argentina");
  const brazilian = await (async () => {
    const panel = await openPanel(browser);
    try {
      return { panel, name: await createStudentFrom(panel.page, "BR") };
    } catch (error) {
      await panel.context.close();
      throw error;
    }
  })();
  const { panel } = brazilian;
  try {
    // Cobrada hace 10 días, el último día en término: ninguna otra venta en término sin factura (del servidor
    // compartido, de ayer o de una corrida que cruzó la medianoche) puede ser más vieja, así que el botón de esta
    // fila no se frena nombrando otra.
    await createSale(panel.page, { student: argentine, paidOn: addDays(todayInArgentina(), -OLDEST_IN_TERM_DAYS_AGO) });
    await createSaleForExisting(panel.page, { student: brazilian.name });
    await openBilling(panel.page);
    const list = panel.page.getByTestId("uninvoiced");
    const argentineRow = list.getByRole("row").filter({ hasText: argentine });
    const brazilianRow = list.getByRole("row").filter({ hasText: brazilian.name });

    // La del exterior no tiene botón: dice que la Factura E se hace en ARCA, y se anota con el formulario de siempre.
    await expect(brazilianRow).toHaveCount(1);
    await expect(brazilianRow.getByRole("button", { name: /Emitir factura C/ })).toHaveCount(0);
    await expect(brazilianRow).toContainText("Factura E: hacela en ARCA y anotala");
    await expect(brazilianRow.getByRole("checkbox", { name: new RegExp(`Elegir la venta de ${brazilian.name}`) })).toBeVisible();

    // "Emitir todas" pide confirmar, y cancelar no emite nada.
    await list.getByRole("button", { name: /^Emitir todas \(\d+\)$/ }).click();
    const dialog = panel.page.getByRole("dialog", { name: /¿Emitir \d+ facturas? C\?/ });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancelar" }).click();
    await expect(dialog).toBeHidden();
    await expect(argentineRow).toHaveCount(1);

    // La de Argentina se emite con un botón, y no se puede emitir dos veces.
    await argentineRow.getByRole("button", { name: /^Emitir factura C/ }).click();
    // Con otro pago a la vez el turno de emisión puede estar tomado: queda pendiente y la tarea diaria la emite.
    await expect(feedback(panel.page, /emitida en ARCA|pendiente en ARCA/)).toBeVisible();
    await panel.page.goto("/admin/ventas?q=" + encodeURIComponent(argentine));
    await panel.page.getByRole("row").filter({ hasText: argentine }).getByRole("link", { name: argentine }).click();
    await expect(panel.page).toHaveURL(/\/admin\/ventas\/[0-9a-f-]{36}$/);
    const saleId = new URL(panel.page.url()).pathname.split("/").pop() ?? "";
    const number = await invoiceNumberOf(panel.page, panel.page.request, saleId);
    expect(await invoicesNumbered(panel.page.request, number)).toMatchObject([{ amountArsMinor: 6_000_000 }]);
    const invoice = panel.page.getByTestId("invoice-panel");
    await expect(invoice).toContainText("Facturada");
    await expect(invoice).toContainText("Factura C");
    // Una factura electrónica no se deshace desde la ficha.
    await expect(invoice.getByRole("button", { name: "Volver a pendiente" })).toHaveCount(0);
    expect(await invoicesNumbered(panel.page.request, number)).toHaveLength(1);
    await openBilling(panel.page);
    await expect(argentineRow).toHaveCount(0);

    // La Factura E de la brasileña se anota a mano, como siempre.
    await openBilling(panel.page);
    await brazilianRow.getByRole("checkbox", { name: new RegExp(`Elegir la venta de ${brazilian.name}`) }).check();
    await panel.page.getByLabel("Tipo de factura").selectOption("E");
    await panel.page.getByLabel("Número de factura").fill(`00003-${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`);
    await panel.page.getByRole("button", { name: "Marcar como facturadas" }).click();
    await expect(panel.page).toHaveURL(/guardada=facturadas&cantidad=1$/);
    await expect(brazilianRow).toHaveCount(0);
  } finally {
    await panel.context.close();
  }
});

test("Emitir factura C of a sale issues nothing while an older sale of the last 10 days has no invoice, and names it", async ({
  browser,
}) => {
  // Las dos ventas se cobran hace 9 y 8 días: más viejas que las ventas que cargan los demás tests del servidor
  // compartido (de hoy o, en una corrida que cruza la medianoche, de ayer), y lejos del borde de los 10 días aunque
  // la corrida cruce la medianoche.
  // Al final se marcan como «No requiere factura» para no frenar el botón de otras.
  const older = uniqueName("Olivia anterior");
  const newer = uniqueName("Nico posterior");
  const olderDay = addDays(todayInArgentina(), -9);
  const panel = await openPanel(browser);
  try {
    await createSale(panel.page, { student: older, paidOn: olderDay });
    await createSale(panel.page, { student: newer, paidOn: addDays(todayInArgentina(), -8) });
    await openBilling(panel.page);
    const list = panel.page.getByTestId("uninvoiced");
    const rowOf = (student: string) => list.getByRole("row").filter({ hasText: student });

    await rowOf(newer).getByRole("button", { name: /^Emitir factura C/ }).click();

    // No emite la de hoy ni la de ayer: dice cuál va primero, con su día, y ofrece "Emitir todas".
    const refusal = feedback(panel.page, /^Primero emití/);
    await expect(refusal).toContainText(`${older} (${olderDay.slice(8, 10)}/${olderDay.slice(5, 7)})`);
    await expect(refusal).toContainText("o usá «Emitir todas».");
    await expect(rowOf(newer)).toHaveCount(1);
    await expect(rowOf(older)).toHaveCount(1);
    await expect(rowOf(newer).getByRole("button", { name: /^Emitir factura C/ })).toBeVisible();

    await panel.page.goto(BILLING);
    await expect(panel.page.locator("form[data-hydrated='true']")).toBeVisible();
    for (const student of [older, newer]) {
      await panel.page.getByRole("checkbox", { name: new RegExp(`Elegir la venta de ${student}`) }).check();
    }
    await panel.page.getByRole("button", { name: "No requiere factura", exact: true }).click();
    await expect(panel.page).toHaveURL(/guardada=sin-factura&cantidad=2$/);
    await expect(rowOf(older)).toHaveCount(0);
    await expect(rowOf(newer)).toHaveCount(0);
  } finally {
    await panel.context.close();
  }
});

test("a partial refund shows its credit note to issue: the amount is asked, wrong ones are field errors, and a valid one issues the note for exactly that", async ({
  page,
  browser,
}) => {
  const { student, saleId, paymentId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  const credit = () => panel.page.getByTestId("credit-due").filter({ hasText: studentName(student) });
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    // Mercado Pago avisa el reembolso parcial: el pago sigue aprobado y la venta solo lo anota.
    expect(await changePayment(page.request, paymentId, "approved", "partially_refunded")).toBe(200);

    await waitForRow(panel.page, credit, page.request);
    await expect(credit()).toContainText("Reembolso parcial");
    await expect(credit()).toContainText(`Factura C ${formatted(number)}`);
    const amountField = credit().getByLabel("Monto a anular, en pesos");
    const issue = credit().getByRole("button", { name: /^Emitir nota de crédito/ });
    const remaining = formatMoney(VOD_ARS_MINOR, "ARS");
    await expect(credit()).toContainText(`Se puede anular hasta ${remaining}.`);
    // No se emitió nada por ahora: un reembolso parcial no emite solo.
    expect(await creditNotesOf(page.request, number)).toEqual([]);

    await issue.click();
    await expect(credit().getByText("Escribí cuánto se devolvió, en pesos.")).toBeVisible();
    await expect(amountField).toHaveAttribute("aria-invalid", "true");
    await amountField.fill("mucho");
    await issue.click();
    await expect(credit().getByText(/El monto no es válido/)).toBeVisible();
    await amountField.fill("0");
    await issue.click();
    await expect(credit().getByText("El monto tiene que ser mayor a cero.")).toBeVisible();
    await amountField.fill(String(Number(VOD.unitPrice) + 1));
    await issue.click();
    await expect(credit().getByText(`No puede pasar de lo que queda por anular: ${remaining}.`)).toBeVisible();
    expect(await creditNotesOf(page.request, number)).toEqual([]);

    // Esto es lo que mira el lector de pantalla y lo que se ve en el celular, con los errores a la vista.
    await expectAccessible(panel.page, "con los errores del monto");
    await expectNoSidewaysScroll(panel.page, PHONE);

    // Con un monto válido sale la nota, por ese monto y asociada a la factura.
    await amountField.fill("1.000,50");
    await issue.click();
    await expect(
      feedback(panel.page, /Nota de crédito C \d{5}-\d{8} emitida por \$ 1\.000,50\.|Nota de crédito C pendiente en ARCA/),
    ).toBeVisible();
    // Si otro cobro tenía el turno, la nota quedó pendiente: la tarea diaria (como el cron) la emite.
    await waitForCreditNotes(page.request, number, 1);
    const [note, ...others] = await creditNotesOf(page.request, number);
    expect(others).toEqual([]);
    expect(note).toMatchObject({ amountArsMinor: 100_050, associated: { kind: "invoice", number } });
    // La fila sale de la lista: ya hay una nota de crédito por este reembolso, y un envío repetido no emite otra.
    await expect(credit()).toHaveCount(0);
    expect(await creditNotesOf(page.request, number)).toHaveLength(1);

    // La ficha de la venta sigue sin deshacer una factura electrónica y dice que es de ARCA.
    await panel.page.goto(`/admin/ventas/${saleId}`);
    const invoice = panel.page.getByTestId("invoice-panel");
    await expect(invoice).toContainText("factura electrónica");
    await expect(invoice.getByRole("button")).toHaveCount(0);
  } finally {
    await panel.context.close();
  }
});

test("a chargeback shows its credit note to issue for the total, with a confirmation, and it is issued once", async ({
  page,
  browser,
}) => {
  const { student, saleId, paymentId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  const credit = () => panel.page.getByTestId("credit-due").filter({ hasText: studentName(student) });
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    expect(await changePayment(page.request, paymentId, "charged_back")).toBe(200);

    await waitForRow(panel.page, credit, page.request);
    await expect(credit()).toContainText("Contracargo");
    // Un contracargo no emite la nota solo: Mercado Pago todavía puede devolverle la plata a Tallami.
    expect(await creditNotesOf(page.request, number)).toEqual([]);
    await runDailyTask(page.request);
    expect(await creditNotesOf(page.request, number)).toEqual([]);

    await expectAccessible(panel.page, "contracargo");
    await credit().getByRole("button", { name: /^Emitir por el total/ }).click();
    const dialog = panel.page.getByRole("dialog", {
      name: `¿Emitir la nota de crédito por ${formatMoney(VOD_ARS_MINOR, "ARS")} de ${studentName(student)}?`,
    });
    await expect(dialog).toBeVisible();
    // Con la fila y con el diálogo abierto, la página sigue pasando la revisión de accesibilidad.
    await expectAccessible(panel.page, "contracargo con el diálogo abierto");
    await dialog.getByRole("button", { name: "Sí, emitir la nota de crédito" }).click();

    await expect(feedback(panel.page, /Nota de crédito C \d{5}-\d{8} emitida|Nota de crédito C pendiente en ARCA/)).toBeVisible();
    await waitForCreditNotes(page.request, number, 1);
    const notes = await creditNotesOf(page.request, number);
    expect(notes).toHaveLength(1);
    expect(notes[0].amountArsMinor).toBe(VOD_ARS_MINOR);
    await expect(credit()).toHaveCount(0);
    // Otra pasada de la tarea diaria tampoco agrega otra.
    await runDailyTask(page.request);
    expect(await creditNotesOf(page.request, number)).toHaveLength(1);
  } finally {
    await panel.context.close();
  }
});

test("a voucher is shared from the list: the student sees Factura and downloads a PDF; stopping the share hides it; another student gets a 404", async ({
  page,
  browser,
}) => {
  const { saleId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  const other = await newStudentBrowser(browser);
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    const row = () => panel.page.getByTestId("issued-voucher").filter({ hasText: formatted(number) });
    await waitForRow(panel.page, row, page.request);

    // Por defecto el alumno no ve nada, y Tallami baja el PDF desde el panel.
    await page.goto("/es/portal");
    await expect(page.getByRole("main").getByRole("article")).toHaveCount(1);
    await expect(page.getByRole("main").getByRole("link", { name: /^Factura/ })).toHaveCount(0);
    const adminPdf = await panel.page.request.get(await row().getByRole("link", { name: /^PDF de/ }).getAttribute("href") ?? "");
    expect(adminPdf.status()).toBe(200);
    expect(adminPdf.headers()["content-type"]).toContain("application/pdf");
    await expect(row().getByTestId("shared-badge")).toHaveCount(0);

    // "Compartir" explica qué pasa antes de hacerlo.
    await row().getByRole("button", { name: /^Compartir en su portal/ }).click();
    const dialog = panel.page.getByRole("dialog", { name: /^¿Compartir Factura C \d{5}-\d{8} de .* con el alumno\?$/ });
    await expect(dialog).toContainText("El alumno podrá ver y bajar este comprobante, que lleva tus datos.");
    await dialog.getByRole("button", { name: "Compartir", exact: true }).click();
    await expect(feedback(panel.page, "lo ve y lo puede bajar")).toBeVisible();
    await expect(row().getByTestId("shared-badge")).toBeVisible();
    await expectAccessible(panel.page, "con un comprobante compartido");

    // El alumno ve "Factura" en su compra y baja un PDF de verdad.
    await page.goto("/es/portal");
    const link = page.getByRole("main").getByRole("link", { name: /^Factura/ });
    await expect(link).toHaveCount(1);
    const href = (await link.getAttribute("href")) ?? "";
    expect(href).toMatch(/^\/api\/portal\/comprobantes\/[0-9a-f-]{36}$/);
    const mine = await fetchPdf(page.request, href);
    expect(mine.response.headers()["content-type"]).toContain("application/pdf");
    expect(mine.bytes?.subarray(0, 4).toString("latin1")).toBe("%PDF");

    // Otro alumno, con ese mismo id, recibe 404 sin cuerpo.
    await signIn(other.page);
    const stranger = await other.page.request.get(href);
    expect(stranger.status()).toBe(404);
    expect(await stranger.text()).toBe("");

    // "Dejar de compartir" lo esconde otra vez: el enlace se va y la dirección directa da 404.
    await row().getByRole("button", { name: /^Dejar de compartir/ }).click();
    await expect(feedback(panel.page, "ya no lo ve")).toBeVisible();
    await expect(row().getByTestId("shared-badge")).toHaveCount(0);
    await page.goto("/es/portal");
    await expect(page.getByRole("main").getByRole("article")).toHaveCount(1);
    await expect(page.getByRole("main").getByRole("link", { name: /^Factura/ })).toHaveCount(0);
    expect((await page.request.get(href)).status()).toBe(404);
  } finally {
    await other.context.close();
    await panel.context.close();
  }
});

test("a sale's page lists its vouchers: the PDF downloads and the share works from there, and a credit note goes out for the amount written", async ({
  page,
  browser,
}) => {
  const { student, saleId } = await buyVodReview(page);
  const name = studentName(student);
  const panel = await openPanel(browser);
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);

    // La venta se abre desde la lista de Ventas: su ficha tiene todos sus comprobantes, sin el tope de Facturación.
    await panel.page.goto(`/admin/ventas?q=${encodeURIComponent(name)}`);
    await panel.page.getByRole("row").filter({ hasText: name }).getByRole("link", { name }).click();
    await expect(panel.page).toHaveURL(new RegExp(`/admin/ventas/${saleId}$`));
    const block = panel.page.getByTestId("sale-vouchers");
    const invoice = block.getByTestId("sale-voucher").filter({ hasText: formatted(number) });
    await expect(invoice).toContainText("Factura C");
    await expect(invoice).toContainText(/CAE \d+/);
    await expect(invoice).toContainText(formatMoney(VOD_ARS_MINOR, "ARS"));
    // El ARCA de los e2e es el de prueba (`local`): el comprobante lo dice.
    await expect(invoice.getByText("Prueba", { exact: true })).toBeVisible();
    await expect(block).not.toContainText(ARCA_TEST_CUIT);

    // El PDF baja desde la ficha.
    const pdfHref = (await invoice.getByRole("link", { name: /^PDF de Factura C/ }).getAttribute("href")) ?? "";
    const adminPdf = await fetchPdf(panel.page.request, pdfHref);
    expect(adminPdf.response.headers()["content-type"]).toContain("application/pdf");
    expect(adminPdf.bytes?.subarray(0, 4).toString("latin1")).toBe("%PDF");

    // Compartir desde la ficha, con el mismo diálogo (y el aviso de prueba): el alumno ve "Factura" en su compra.
    await invoice.getByRole("button", { name: /^Compartir en su portal/ }).click();
    const dialog = panel.page.getByRole("dialog", { name: /^¿Compartir Factura C \d{5}-\d{8} de .* con el alumno\?$/ });
    await expect(dialog).toContainText("comprobante de prueba");
    await dialog.getByRole("button", { name: "Compartir", exact: true }).click();
    await expect(feedback(panel.page, "lo ve y lo puede bajar")).toBeVisible();
    await expect(invoice.getByTestId("shared-badge")).toBeVisible();
    await page.goto("/es/portal");
    await expect(page.getByRole("main").getByRole("link", { name: /^Factura/ })).toHaveCount(1);

    await invoice.getByRole("button", { name: /^Dejar de compartir/ }).click();
    await expect(feedback(panel.page, "ya no lo ve")).toBeVisible();
    await expect(invoice.getByTestId("shared-badge")).toHaveCount(0);

    // La nota de crédito de la ficha pide el monto y sale por exactamente eso, asociada a la factura.
    const amountField = block.getByLabel("Monto a anular, en pesos");
    const issue = block.getByRole("button", { name: /^Emitir nota de crédito/ });
    await expect(block).toContainText(`Se puede anular hasta ${formatMoney(VOD_ARS_MINOR, "ARS")}.`);
    await issue.click();
    await expect(block.getByText("Escribí cuánto se devolvió, en pesos.")).toBeVisible();
    expect(await creditNotesOf(page.request, number)).toEqual([]);
    await amountField.fill("2.000,25");
    await issue.click();
    await expect(
      feedback(panel.page, /Nota de crédito C \d{5}-\d{8} emitida por \$ 2\.000,25\.|Nota de crédito C pendiente en ARCA/),
    ).toBeVisible();
    // Si otro cobro tenía el turno, la nota quedó pendiente: la tarea diaria (como el cron) la emite.
    await waitForCreditNotes(page.request, number, 1);
    expect(await creditNotesOf(page.request, number)).toMatchObject([
      { amountArsMinor: 200_025, associated: { kind: "invoice", number } },
    ]);

    // La ficha muestra la nota, y el formulario sigue con lo que queda por anular.
    const remaining = `Se puede anular hasta ${formatMoney(VOD_ARS_MINOR - 200_025, "ARS")}.`;
    await expect(async () => {
      await panel.page.reload();
      await expect(block.getByTestId("sale-voucher").filter({ hasText: "Nota de crédito C" })).toHaveCount(1, { timeout: 2_000 });
      await expect(block).toContainText(remaining, { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await expectAccessible(panel.page, "la ficha de la venta con sus comprobantes");
  } finally {
    await panel.context.close();
  }
});

test("a chargeback Tallami does not need a credit note for leaves the list with a confirmation, issues nothing and does not come back", async ({
  page,
  browser,
}) => {
  const { student, saleId, paymentId } = await buyVodReview(page);
  const panel = await openPanel(browser);
  const credit = () => panel.page.getByTestId("credit-due").filter({ hasText: studentName(student) });
  try {
    const number = await invoiceNumberOf(panel.page, page.request, saleId);
    expect(await changePayment(page.request, paymentId, "charged_back")).toBe(200);
    await waitForRow(panel.page, credit, page.request);

    await credit().getByRole("button", { name: /^No requiere nota de crédito/ }).click();
    const dialog = panel.page.getByRole("dialog", { name: `¿${studentName(student)} no necesita nota de crédito?` });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Sí, no hace falta" }).click();

    await expect(feedback(panel.page, "no vuelve a aparecer para esta venta")).toBeVisible();
    await expect(credit()).toHaveCount(0);
    await openBilling(panel.page);
    await expect(credit()).toHaveCount(0);
    expect(await creditNotesOf(page.request, number)).toEqual([]);
  } finally {
    await panel.context.close();
  }
});

test("Facturación passes the accessibility checks and fits a phone, with its sections open", async ({ browser }) => {
  const panel = await openPanel(browser);
  try {
    await createSale(panel.page, { student: uniqueName("Ofelia accesible"), paymentMethod: "transfer" });
    await openBilling(panel.page);
    await expect(panel.page.getByTestId("review")).toBeVisible();
    await expect(panel.page.getByTestId("issued-vouchers")).toBeVisible();

    await expectAccessible(panel.page, "wide");
    await panel.page.setViewportSize(PHONE);
    await openBilling(panel.page);
    await expectNoSidewaysScroll(panel.page, PHONE);
    await expectAccessible(panel.page, "phone");
  } finally {
    await panel.context.close();
  }
});

/** La página no tiene violaciones de accesibilidad de WCAG 2.2 AA. */
async function expectAccessible(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(results.violations.map(({ id, nodes }) => ({ label, id, targets: nodes.map((node) => node.target) }))).toEqual([]);
}

/** A ese tamaño de pantalla la página no se desplaza hacia los costados (lo ancho se desplaza adentro de su tabla). */
async function expectNoSidewaysScroll(page: Page, size: { width: number; height: number }): Promise<void> {
  const original = page.viewportSize();
  await page.setViewportSize(size);
  try {
    await expect(page.getByRole("heading", { name: BILLING_HEADING, level: 1 })).toBeVisible();
    const sizes = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    expect(sizes.scroll).toBeLessThanOrEqual(sizes.inner);
  } finally {
    if (original) await page.setViewportSize(original);
  }
}
