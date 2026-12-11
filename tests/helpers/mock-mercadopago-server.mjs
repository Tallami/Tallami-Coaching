// Servidor falso de Mercado Pago (y de Resend y de ARCA) para los e2e de la compra: lo que el sitio
// ve con `MERCADOPAGO_API_BASE`, `RESEND_BASE_URL` y `ARCA_FAKE_URL`. Node puro, sin dependencias; lo
// arranca Playwright (`playwright.config.ts`) y nunca es parte de la web.
//
//   node tests/helpers/mock-mercadopago-server.mjs    # puerto MOCK_MERCADOPAGO_PORT (3111 por defecto)
//
// Lo que usa el sitio, con `Authorization: Bearer …`:
//
//   POST /checkout/preferences   Guarda la preferencia y devuelve `{ id, init_point }`.
//   GET  /v1/payments/:id        El pago, o 404.
//   GET  /v1/payments/search     `?external_reference=…`: los pagos del pedido, el más nuevo primero.
//   POST /emails                 Imita a Resend: guarda el email y devuelve `{ id }`.
//
// Lo que ve el comprador:
//
//   GET  /pay/:id                La pantalla de pago: botones Aprobar, Rechazar, "Aprobar sin aviso" y "Aprobar
//                                (prueba)", que crea un pago con `live_mode: false` (todos los demás, `true`).
//   POST /pay/:id/:choice        Crea el pago, manda el aviso **firmado** a
//                                `{APP_BASE}/api/payments/mercadopago?data.id=…&type=payment` (salvo
//                                "Aprobar sin aviso") y vuelve (303) a `back_urls` con `payment_id` y `status`.
//
// El ARCA de mentira, con `ARCA_FAKE_URL` = `{BASE}/arca`: el contrato del emisor falso del sitio, escrito
// arriba de `src/invoicing/fake-issuer.ts` (días "AAAA-MM-DD", importes en centavos de peso, `kind`
// `invoice` o `credit_note`). Sin token: el emisor falso no manda ninguno.
//
//   GET  /arca/last?kind=        `{ number }`: el último autorizado de ese tipo (0 si no hay).
//   POST /arca/vouchers          Autoriza el pedido con el último número + 1 de su tipo (como ARCA, sea
//                                cual sea el que trae) y contesta `{ number, cae, caeDueOn }`. Rechaza con
//                                422 `{ codes, message }` lo que ARCA rechazaría acá: una fecha a más de 10
//                                días de hoy en Argentina o anterior a la del último de su tipo (10016), un
//                                vencimiento del pago anterior a la fecha (10036), una nota de crédito sin su
//                                factura autorizada (10151), o un pedido sin la forma del contrato.
//   GET  /arca/vouchers/:kind/:n `{ number, date, amountArsMinor, cae, caeDueOn }` del autorizado, o 404.
//
// Lo que usan los tests:
//
//   POST /test/payments/:id      `{ status, status_detail? }`: cambia el estado del pago y avisa.
//   GET  /test/preferences       Las preferencias recibidas.
//   GET  /test/emails            Los emails recibidos.
//   POST /test/arca/fail         `{ times }`: las próximas `times` emisiones fallan (0 vuelve a la normalidad).
//                                Fallan al empezar, como un ARCA que no responde: el pedido del último número
//                                contesta 503, así no queda ningún intento anotado y un reintento emite enseguida.
//                                `{ times, amountArsMinor }`: en cambio, ARCA rechaza (422) las próximas `times`
//                                autorizaciones de ese importe, y las anota. Un test con un importe que es solo
//                                suyo ve así que su comprobante se pidió y quedó pendiente. Es un rechazo y no un
//                                ARCA mudo: un pedido de autorización sin respuesta deja un intento que frena ese
//                                tipo de comprobante 10 minutos, y el servidor es de todos.
//   GET  /test/arca/fail         `{ remaining, failed, refused }`: cuántas fallas al empezar quedan, cuántas
//                                emisiones fallaron así, y las autorizaciones rechazadas por importe
//                                (`{ kind, amountArsMinor, date }`), en orden.
//   GET  /test/arca/vouchers     Los comprobantes autorizados, en orden, con su factura asociada si son notas.
//   GET  /health                 200: Playwright espera esta dirección para saber que arrancó.
//
// El ARCA de mentira es uno solo para todos los tests, que corren en paralelo: cada uno busca sus
// comprobantes por número o por la factura asociada, nunca por totales.
//
// Escucha solo en esta máquina (127.0.0.1 y ::1).

import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_MERCADOPAGO_PORT ?? 3111);
const APP_BASE = process.env.APP_BASE ?? "http://localhost:3100";
const WEBHOOK_SECRET = process.env.MERCADOPAGO_WEBHOOK_SECRET ?? "";
const BASE = `http://localhost:${PORT}`;
const MAX_BODY_BYTES = 64 * 1024;

/** Cada botón de la pantalla de pago: el estado del pago, a qué `back_urls` vuelve y si avisa. */
const CHOICES = {
  approve: { status: "approved", detail: "accredited", back: "success", notifies: true },
  reject: { status: "rejected", detail: "cc_rejected_other_reason", back: "failure", notifies: true },
  "approve-silent": { status: "approved", detail: "accredited", back: "success", notifies: false },
  // Un pago de prueba: igual que el aprobado, pero la API lo devuelve con `live_mode: false`.
  "approve-test": { status: "approved", detail: "accredited", back: "success", notifies: true, liveMode: false },
};

/** Preferencias recibidas: id → cuerpo. */
const preferences = new Map();
/** Pagos creados: id → pago, en el orden en que se crearon. */
const payments = new Map();
const emails = [];
let nextPaymentId = 9_000_000_000;

const ARCA_KINDS = ["invoice", "credit_note"];
const ARCA_TIME_ZONE = "America/Argentina/Buenos_Aires";
/** Días que la fecha de un comprobante de servicios puede estar antes o después de hoy (RG 4291). */
const ARCA_MARGIN_DAYS = 10;
/** Días de vigencia del CAE de mentira, desde la fecha del comprobante. */
const CAE_DAYS = 10;
const MAX_ARCA_FAILURES = 100_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Los comprobantes autorizados, en orden. */
const arcaVouchers = [];
/** El último número y la fecha del último autorizado de cada tipo. */
const arcaLast = { invoice: 0, credit_note: 0 };
const arcaLastDate = { invoice: null, credit_note: null };
/** Cuántas emisiones más fallan (`POST /test/arca/fail`) y cuántas fallaron desde que arrancó. */
let arcaFailuresLeft = 0;
let arcaFailed = 0;
/** Importe → cuántas autorizaciones más de ese importe se rechazan; y las que ya se rechazaron, en orden. */
const arcaRefusals = new Map();
const arcaRefused = [];

function send(response, status, body, headers = {}) {
  response.writeHead(status, { "Cache-Control": "no-store", ...headers });
  response.end(body);
}

function sendJson(response, status, value) {
  send(response, status, JSON.stringify(value), { "Content-Type": "application/json" });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("cuerpo demasiado grande"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function hasToken(request) {
  const [scheme, value] = (request.headers.authorization ?? "").split(" ");
  return scheme === "Bearer" && Boolean(value);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** ¿Es una dirección de vuelta de esta máquina? El servidor falso no vuelve a ningún otro lado. */
function isLocalUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

async function createPreference(request, response) {
  const body = JSON.parse(await readBody(request));
  const urls = Object.values(body.back_urls ?? {});
  if (urls.length === 0 || !urls.every(isLocalUrl)) return sendJson(response, 400, { error: "invalid_back_urls" });
  const id = randomUUID();
  preferences.set(id, body);
  return sendJson(response, 201, { id, init_point: `${BASE}/pay/${id}` });
}

function payPage(response, id) {
  const preference = preferences.get(id);
  if (!preference) return send(response, 404, "no existe");
  const [item] = preference.items;
  const button = (choice, label) =>
    `<form method="post" action="/pay/${id}/${choice}"><button type="submit">${label}</button></form>`;
  return send(
    response,
    200,
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Mercado Pago de prueba</title></head><body>
<h1>Mercado Pago de prueba</h1>
<p data-testid="title">${escapeHtml(item.title)}</p>
<p data-testid="amount">${escapeHtml(item.unit_price)} ${escapeHtml(item.currency_id)}</p>
${button("approve", "Aprobar")}
${button("reject", "Rechazar")}
${button("approve-silent", "Aprobar sin aviso")}
${button("approve-test", "Aprobar (prueba)")}
</body></html>`,
    { "Content-Type": "text/html; charset=utf-8" },
  );
}

/** El aviso de Mercado Pago, firmado como manda su documentación: HMAC-SHA256 en hexadecimal. */
async function notify(paymentId) {
  const ts = String(Math.floor(Date.now() / 1000));
  const requestId = randomUUID();
  const manifest = `id:${paymentId};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac("sha256", WEBHOOK_SECRET).update(manifest).digest("hex");
  const url = new URL("/api/payments/mercadopago", APP_BASE);
  url.searchParams.set("data.id", paymentId);
  url.searchParams.set("type", "payment");
  try {
    const answered = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId },
      body: JSON.stringify({ action: "payment.updated", type: "payment", data: { id: paymentId } }),
    });
    return answered.status;
  } catch {
    return 0;
  }
}

async function choose(response, id, choiceName) {
  const preference = preferences.get(id);
  const choice = Object.hasOwn(CHOICES, choiceName) ? CHOICES[choiceName] : undefined;
  if (!preference || !choice) return send(response, 404, "no existe");

  const paymentId = String(nextPaymentId);
  nextPaymentId += 1;
  const [item] = preference.items;
  const now = new Date().toISOString();
  payments.set(paymentId, {
    id: Number(paymentId),
    status: choice.status,
    status_detail: choice.detail,
    external_reference: preference.external_reference,
    transaction_amount: item.unit_price,
    currency_id: item.currency_id,
    date_created: now,
    date_approved: choice.status === "approved" ? now : null,
    // Como la API de verdad: `true` en producción y `false` en pruebas.
    live_mode: choice.liveMode ?? true,
  });
  if (choice.notifies) await notify(paymentId);

  const back = new URL(preference.back_urls[choice.back]);
  back.searchParams.set("payment_id", paymentId);
  back.searchParams.set("status", choice.status);
  back.searchParams.set("external_reference", preference.external_reference);
  back.searchParams.set("preference_id", id);
  return send(response, 303, "", { Location: back.toString() });
}

function searchPayments(url, response) {
  const reference = url.searchParams.get("external_reference");
  const results = [...payments.values()].filter((payment) => payment.external_reference === reference).reverse();
  return sendJson(response, 200, { results, paging: { total: results.length, limit: 30, offset: 0 } });
}

async function changePayment(request, response, id) {
  const payment = payments.get(id);
  if (!payment) return sendJson(response, 404, { error: "not_found" });
  const { status, status_detail: detail } = JSON.parse(await readBody(request));
  payments.set(id, { ...payment, status, status_detail: detail ?? payment.status_detail });
  return sendJson(response, 200, { noticeStatus: await notify(id) });
}

async function receiveEmail(request, response) {
  emails.push(JSON.parse(await readBody(request)));
  return sendJson(response, 200, { id: randomUUID() });
}

// --- ARCA de mentira -------------------------------------------------------------------------------------

/** El día de hoy en Argentina ("2026-11-28"): con ese "hoy" mira ARCA las fechas. */
function argentinaToday() {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: ARCA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(format.formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDays(day, days) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isDay(value) {
  return typeof value === "string" && ISO_DAY.test(value) && addDays(value, 0) === value;
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Qué no tiene la forma del contrato (el campo), o `null` si está bien. */
function shapeProblem(body) {
  if (typeof body !== "object" || body === null) return "el cuerpo";
  if (!ARCA_KINDS.includes(body.kind)) return "kind";
  if (!isPositiveInteger(body.number)) return "number";
  if (!isPositiveInteger(body.amountArsMinor)) return "amountArsMinor";
  for (const field of ["date", "serviceFrom", "serviceTo", "paymentDue"]) {
    if (!isDay(body[field])) return field;
  }
  if (body.associated !== undefined) {
    const { kind, number, date } = body.associated ?? {};
    if (kind !== "invoice" || !isPositiveInteger(number) || !isDay(date)) return "associated";
  }
  return null;
}

/** Lo que ARCA le rechaza a un pedido con la forma del contrato: `[códigos, motivo]`, o `null` si lo autoriza. */
function arcaRuleBroken(body) {
  const today = argentinaToday();
  if (body.date < addDays(today, -ARCA_MARGIN_DAYS) || body.date > addDays(today, ARCA_MARGIN_DAYS)) {
    return [["10016"], "La fecha del comprobante está a más de 10 días de hoy."];
  }
  const lastDate = arcaLastDate[body.kind];
  if (lastDate !== null && body.date < lastDate) {
    return [["10016"], "La fecha es anterior a la del último comprobante autorizado de ese tipo."];
  }
  if (body.paymentDue < body.date) {
    return [["10036"], "El vencimiento del pago es anterior a la fecha del comprobante."];
  }
  if (body.kind === "credit_note") {
    const number = body.associated?.number;
    const invoice = arcaVouchers.find((voucher) => voucher.kind === "invoice" && voucher.number === number);
    if (!invoice) return [["10151"], "La factura asociada no existe."];
  }
  return null;
}

function rejectVoucher(response, codes, message) {
  return sendJson(response, 422, { codes, message });
}

/** `GET /arca/last?kind=`: el último número, salvo que la emisión tenga que fallar (`POST /test/arca/fail`). */
function lastVoucherNumber(url, response) {
  const kind = url.searchParams.get("kind");
  if (!ARCA_KINDS.includes(kind)) return sendJson(response, 400, { error: "invalid_kind" });
  if (arcaFailuresLeft > 0) {
    arcaFailuresLeft -= 1;
    arcaFailed += 1;
    return sendJson(response, 503, { error: "arca_unavailable" });
  }
  return sendJson(response, 200, { number: arcaLast[kind] });
}

/** `POST /arca/vouchers`: autoriza con el siguiente número de su tipo, o rechaza con 422. */
async function authorizeVoucher(request, response) {
  let body;
  try {
    body = JSON.parse(await readBody(request));
  } catch {
    return rejectVoucher(response, [], "El pedido no es JSON.");
  }
  const problem = shapeProblem(body);
  if (problem !== null) return rejectVoucher(response, [], `El pedido no tiene la forma del contrato (${problem}).`);
  const refusalsLeft = arcaRefusals.get(body.amountArsMinor) ?? 0;
  if (refusalsLeft > 0) {
    arcaRefusals.set(body.amountArsMinor, refusalsLeft - 1);
    arcaRefused.push({ kind: body.kind, amountArsMinor: body.amountArsMinor, date: body.date });
    return rejectVoucher(response, [], "Rechazo de prueba del servidor falso (POST /test/arca/fail).");
  }
  const broken = arcaRuleBroken(body);
  if (broken !== null) return rejectVoucher(response, ...broken);

  const number = arcaLast[body.kind] + 1;
  const caePrefix = body.kind === "invoice" ? "7515799" : "7515800";
  const voucher = {
    kind: body.kind,
    number,
    date: body.date,
    amountArsMinor: body.amountArsMinor,
    serviceFrom: body.serviceFrom,
    serviceTo: body.serviceTo,
    paymentDue: body.paymentDue,
    ...(body.associated ? { associated: { kind: "invoice", number: body.associated.number, date: body.associated.date } } : {}),
    cae: `${caePrefix}${String(number).padStart(7, "0")}`,
    caeDueOn: addDays(body.date, CAE_DAYS),
  };
  arcaLast[body.kind] = number;
  arcaLastDate[body.kind] = body.date;
  arcaVouchers.push(voucher);
  return sendJson(response, 200, { number, cae: voucher.cae, caeDueOn: voucher.caeDueOn });
}

/** `GET /arca/vouchers/:kind/:number`: el autorizado con ese número, o 404. */
function findVoucher(response, kind, number) {
  const found = arcaVouchers.find((voucher) => voucher.kind === kind && voucher.number === number);
  if (!found) return sendJson(response, 404, { error: "not_found" });
  const { date, amountArsMinor, cae, caeDueOn } = found;
  return sendJson(response, 200, { number, date, amountArsMinor, cae, caeDueOn });
}

/**
 * `POST /test/arca/fail`: cuántas emisiones fallan desde ahora (pisa lo que quedaba); con `amountArsMinor`,
 * cuántas autorizaciones de ese importe se rechazan.
 */
async function setArcaFailures(request, response) {
  const { times, amountArsMinor } = JSON.parse(await readBody(request));
  if (!Number.isSafeInteger(times) || times < 0 || times > MAX_ARCA_FAILURES) {
    return sendJson(response, 400, { error: "invalid_times" });
  }
  if (amountArsMinor === undefined) {
    arcaFailuresLeft = times;
    return sendJson(response, 200, { remaining: arcaFailuresLeft });
  }
  if (!isPositiveInteger(amountArsMinor)) return sendJson(response, 400, { error: "invalid_amount" });
  if (times === 0) arcaRefusals.delete(amountArsMinor);
  else arcaRefusals.set(amountArsMinor, times);
  return sendJson(response, 200, { remaining: times });
}

/** Lo que pide el emisor falso. `null` si no es ninguna de esas rutas. */
function arcaRoute(request, url, response) {
  if (request.method === "GET" && url.pathname === "/arca/last") return lastVoucherNumber(url, response);
  if (request.method === "POST" && url.pathname === "/arca/vouchers") return authorizeVoucher(request, response);
  const found = /^\/arca\/vouchers\/(invoice|credit_note)\/(\d{1,9})$/.exec(url.pathname);
  if (request.method === "GET" && found) return findVoucher(response, found[1], Number(found[2]));
  return null;
}

/** Lo que pide el sitio con su token. `null` si no es ninguna de esas rutas. */
function siteRoute(request, url, response) {
  const route = `${request.method} ${url.pathname}`;
  if (route === "POST /checkout/preferences") return createPreference(request, response);
  if (route === "POST /emails") return receiveEmail(request, response);
  if (route === "GET /v1/payments/search") return searchPayments(url, response);
  const payment = /^\/v1\/payments\/(\d+)$/.exec(url.pathname);
  if (request.method === "GET" && payment) {
    const found = payments.get(payment[1]);
    return found ? sendJson(response, 200, found) : sendJson(response, 404, { error: "not_found" });
  }
  return null;
}

async function handle(request, response) {
  const url = new URL(request.url ?? "/", BASE);
  const route = `${request.method} ${url.pathname}`;
  try {
    if (route === "GET /health") return send(response, 200, "ok");
    if (route === "GET /test/preferences") return sendJson(response, 200, [...preferences.values()]);
    if (route === "GET /test/emails") return sendJson(response, 200, emails);
    if (route === "GET /test/arca/vouchers") return sendJson(response, 200, arcaVouchers);
    if (route === "GET /test/arca/fail") {
      return sendJson(response, 200, { remaining: arcaFailuresLeft, failed: arcaFailed, refused: arcaRefused });
    }
    if (route === "POST /test/arca/fail") return await setArcaFailures(request, response);
    const arca = arcaRoute(request, url, response);
    if (arca !== null) return await arca;

    const pay = /^\/pay\/([\w-]+)$/.exec(url.pathname);
    if (request.method === "GET" && pay) return payPage(response, pay[1]);
    const choice = /^\/pay\/([\w-]+)\/([\w-]+)$/.exec(url.pathname);
    if (request.method === "POST" && choice) return await choose(response, choice[1], choice[2]);
    const change = /^\/test\/payments\/(\d+)$/.exec(url.pathname);
    if (request.method === "POST" && change) return await changePayment(request, response, change[1]);

    const isApi = url.pathname === "/checkout/preferences" || url.pathname === "/emails" || url.pathname.startsWith("/v1/");
    if (isApi && !hasToken(request)) return sendJson(response, 401, { error: "unauthorized" });
    const answered = await siteRoute(request, url, response);
    if (answered === null) return send(response, 404, "no existe");
    return answered;
  } catch {
    if (!response.headersSent) send(response, 400, "pedido inválido");
  }
}

// Las dos direcciones de esta máquina: `localhost` puede ser una u otra según el sistema.
for (const host of ["127.0.0.1", "::1"]) {
  const server = createServer((request, response) => void handle(request, response));
  server.on("error", (error) => {
    // Sin IPv6 en la máquina, alcanza con IPv4.
    if (host === "::1" && error.code === "EADDRNOTAVAIL") return;
    console.error(`Servidor falso de Mercado Pago: no pudo escuchar en ${host}:${PORT} (${error.code ?? error.name}).`);
    process.exit(1);
  });
  server.listen(PORT, host);
}
