# Facturación automática y textos legales — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Que cada pago aprobado de Mercado Pago tenga su Factura C autorizada por ARCA sin que Tallami haga nada (y cada reembolso su Nota de Crédito C), que el panel muestre y resuelva lo que falle, y que el sitio corrija los textos y avisos legales sin sumar pasos para quien compra.

**Architecture:** Un módulo `src/invoicing/` con un **emisor** (interfaz `VoucherIssuer`) que tiene dos implementaciones: la real, con la librería `arca-sdk` 3.0.0 contra el servicio web WSFEv1 de ARCA, y una falsa que habla con el servidor falso de los e2e. Cada comprobante es una fila de `electronic_vouchers`; las emisiones van de a una con un **turno** en la base (una fila con vencimiento, sin transacciones largas) y, antes de pedir, se anota el número esperado para poder **adoptar** un comprobante que ARCA autorizó si el proceso se cortó. La emisión se programa después de contestar el aviso de pago, igual que los emails; los reintentos van de pasada, con un cron diario y con un botón del panel. El PDF se arma a pedido con `pdf-lib` y `qrcode`, y el alumno lo ve solo si Tallami lo comparte.

**Tech Stack:** Next.js 16.4.3 (App Router, `cacheComponents`, Server Actions, Route Handlers, `after`), TypeScript, Drizzle + PGlite/postgres.js, zod, next-intl, Resend, `arca-sdk` 3.0.0, `pdf-lib`, `qrcode`, Vitest, Playwright, Vercel Cron.

**Spec:** `docs/superpowers/specs/2026-11-27-facturacion-automatica-y-legales-design.md` (leerlo entero antes de cada tarea). La investigación que lo respalda está en `reports/Facturación mensual y requisitos legales.md` (fuera de git; leer solo la sección que haga falta).

## Global Constraints

- Rama `feat/facturacion-automatica`. Commits por tarea o grupo, mensajes convencionales en español, staging por ruta explícita (nunca `git add -A`), cada commit termina con `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Valores de ARCA**, una sola vez en `src/invoicing/policy.ts`: Factura C = 11, Nota de Crédito C = 13, concepto "Servicios" = 2, receptor sin documento = tipo 99 número 0, condición de IVA "Consumidor Final" = 5 (obligatoria desde el 1/12/2026), margen de fecha para servicios = 10 días corridos, ticket de acceso = 12 horas, turno de emisión = 2 minutos de vencimiento.
- Importe de la factura: **el total cobrado en pesos, bruto** (`sales.amountArsMinor`), nunca dólares ni el neto de Mercado Pago. Fechas en hora de Argentina (`todayInArgentina`, `formatDay` de `src/admin/dates.ts`).
- **Una venta, una factura.** Índice único por venta para la factura; índice único por (ambiente, punto de venta, tipo, número). Nada puede emitir dos veces por un aviso repetido, un reintento o un corte.
- El certificado, la clave privada y el token de ARCA nunca van a un log, un error visible, una respuesta HTTP ni al navegador. El certificado y la clave viven solo en variables de entorno.
- El emisor falso solo se usa con `ARCA_ENVIRONMENT=local` **y** `ARCA_FAKE_URL` apuntando a `127.0.0.1`, `::1` o `localhost`; con cualquier otra combinación no se crea.
- **Ningún dato de Tallami al comprador:** ni CUIT, ni domicilio, ni email en el sitio, en los emails ni en el portal. Los datos del emisor aparecen solo dentro del PDF. Por defecto el PDF lo ve solo Tallami; el alumno lo ve solo si Tallami lo compartió. Ningún email menciona la factura.
- Una falla de la facturación nunca hace fallar el aviso de pago, la venta, el email de compra ni una página: queda pendiente y visible en el panel.
- Panel: `requireAdmin()` primero en toda página, acción y ruta nueva (`tests/unit/admin-guards.test.ts`). El panel va solo en español; lo que ve el alumno, en es/pt/en con voseo en español.
- Las páginas públicas siguen prerenderizadas. **Una sola migración,** `drizzle/0010_facturacion_automatica.sql`, en la Tarea 1, con RLS en las tablas nuevas.
- Tests sin red: nunca ARCA real. `DATABASE_URL` vacía en todo lo que se corra. Nunca el puerto 3000; nunca leer, imprimir ni cambiar `.env.local`; nunca tocar `.data/pglite`; servidores por PID, nunca `taskkill /IM node.exe`. En esta máquina la suite unitaria completa va con `--maxWorkers=4`.
- El servidor de los e2e es compartido y paralelo: cada test usa su propio alumno, no afirma totales que otros cambian y, después de navegar con un `Link`, acota a `page.getByRole("main")`. Esperas por condición (`expect.poll`, `toPass`, respuestas), nunca fijas.
- Documentación de librerías por context7 o la documentación oficial, no de memoria. Archivos de código con Write/Edit, no con heredocs.

## Review Focus

1. **Una venta, una factura:** dos avisos del mismo pago al mismo tiempo, un aviso repetido, un reintento mientras otro emite, y un corte justo después de que ARCA autorizó: siempre un solo comprobante, y el cortado se adopta. Tests en las Tareas 1 y 2.
2. **Secretos:** el certificado y la clave no aparecen en ningún log ni error (incluidos los de la librería), y el emisor falso no se puede encender en producción. Tests en la Tarea 1.
3. **El PDF no le llega a nadie que Tallami no eligió:** sin compartir, el alumno no ve ni el link ni el archivo; compartido, lo baja solo su dueño. Tests en la Tarea 3.
4. **ARCA caída o rechazando:** el pago, la venta y el email salen igual; el comprobante queda pendiente con el motivo, y un reintento posterior lo emite una vez. Tests en las Tareas 1 y 2.
5. **Fechas e importes:** pesos brutos; fecha del cobro dentro de los 10 días, si no la del día con "fuera de término"; día de Argentina cerca de la medianoche. Tests en la Tarea 1.

---

### Task 1: Base de datos y emisor de comprobantes

**Files:**
- Create: `src/invoicing/policy.ts`, `src/invoicing/config.ts`, `src/invoicing/issuer.ts`, `src/invoicing/arca-issuer.ts`, `src/invoicing/fake-issuer.ts`, `src/invoicing/tickets.ts`, `src/invoicing/vouchers.ts`, `drizzle/0010_facturacion_automatica.sql` (generada)
- Modify: `src/db/schema.ts`, `package.json` (`arca-sdk` 3.0.0 exacto)
- Test: `tests/unit/invoicing-config.test.ts`, `tests/unit/invoicing-vouchers.test.ts`, `tests/unit/invoicing-arca-issuer.test.ts`, `tests/unit/db-rls.test.ts`

**Interfaces:**
- Produces (schema, migración 0010):
  - `electronic_vouchers`: `id uuid pk`, `sale_id uuid not null → sales`, `kind text` (`invoice` | `credit_note`), `voucher_type integer` (11 | 13), `environment text` (`homologacion` | `produccion` | `local`), `point_of_sale integer not null`, `number integer null` (el esperado mientras está pendiente), `issued_on date not null`, `amount_ars_minor bigint > 0`, `service_from date`, `service_to date`, `payment_due date`, `cae text null`, `cae_due_on date null`, `associated_voucher_id uuid null → electronic_vouchers`, `status text` (`pending` | `authorized`), `late boolean not null default false`, `attempts integer not null default 0`, `last_error text null`, `attempt_started_at timestamptz null`, `shared_at timestamptz null`, `created_at`, `updated_at`. Índice único parcial `(sale_id) where kind = 'invoice'`; único parcial `(environment, point_of_sale, voucher_type, number) where status = 'authorized'`; índices por `status` y por `sale_id`.
  - `arca_tickets`: `key text pk`, `token text`, `sign text`, `expires_at timestamptz`.
  - `invoicing_turn`: una fila (`id text pk`, `holder text null`, `expires_at timestamptz null`) para el turno de emisión.
  - `orders.adult_confirmed_at` pasa a aceptar `null` (lo usa la Tarea 5).
  - `sales.unused_reminder_sent_at timestamptz null` (lo usa la Tarea 2).
- Produces (`config.ts`):
  ```ts
  export type ArcaEnvironment = "homologacion" | "produccion" | "local";
  export interface IssuerData { name: string; cuit: string; address: string; grossIncomeId: string; activityStart: string }
  export interface InvoicingConfig { environment: ArcaEnvironment; cuit: string; pointOfSale: number; certPem: string; keyPem: string; fakeUrl: string | null; issuer: IssuerData }
  export type InvoicingSetup = { on: true; config: InvoicingConfig } | { on: false; missing: string[] };
  export function readInvoicingSetup(env?: NodeJS.ProcessEnv): InvoicingSetup;
  ```
  Variables: `ARCA_ENVIRONMENT`, `ARCA_CUIT`, `ARCA_POINT_OF_SALE`, `ARCA_CERT`, `ARCA_KEY`, `ARCA_FAKE_URL`, `ARCA_ISSUER_NAME`, `ARCA_ISSUER_ADDRESS`, `ARCA_ISSUER_GROSS_INCOME`, `ARCA_ISSUER_ACTIVITY_START`. `missing` lista nombres de variables, nunca valores.
- Produces (`issuer.ts`):
  ```ts
  export type VoucherKind = "invoice" | "credit_note";
  export interface VoucherRequest { kind: VoucherKind; number: number; date: string; amountArsMinor: number; serviceFrom: string; serviceTo: string; paymentDue: string; associated?: { kind: "invoice"; number: number; date: string } }
  export interface AuthorizedVoucher { number: number; cae: string; caeDueOn: string }
  export interface FoundVoucher { number: number; date: string; amountArsMinor: number; cae: string; caeDueOn: string }
  export interface VoucherIssuer { lastNumber(kind: VoucherKind): Promise<number>; authorize(request: VoucherRequest): Promise<AuthorizedVoucher>; find(kind: VoucherKind, number: number): Promise<FoundVoucher | null> }
  export class IssuerRejectedError extends Error { constructor(readonly codes: string[], message: string) }
  export class IssuerUnavailableError extends Error {}
  export function issuerFor(setup: InvoicingSetup, db: Db): VoucherIssuer | null;
  ```
- Produces (`vouchers.ts`):
  ```ts
  export type VoucherRow = { id: string; saleId: string; kind: VoucherKind; number: number | null; issuedOn: string; amountArsMinor: number; status: "pending" | "authorized"; late: boolean; cae: string | null; caeDueOn: string | null; lastError: string | null; sharedAt: string | null; associatedVoucherId: string | null; environment: ArcaEnvironment; pointOfSale: number };
  export function invoiceSale(db: Db, issuer: VoucherIssuer, config: InvoicingConfig, saleId: string, now?: Date): Promise<VoucherRow | null>;
  export function creditSale(db: Db, issuer: VoucherIssuer, config: InvoicingConfig, saleId: string, options?: { amountArsMinor?: number }, now?: Date): Promise<VoucherRow | null>;
  export function retryPendingVouchers(db: Db, issuer: VoucherIssuer, config: InvoicingConfig, now?: Date): Promise<number>;
  export function setVoucherShared(db: Db, voucherId: string, shared: boolean, now?: Date): Promise<boolean>;
  ```

- [ ] **Step 1: Tests que fallan de la configuración.** Con todo, `on: true`. Sin certificado, `missing` contiene `ARCA_CERT` y no contiene ningún valor. `ARCA_ENVIRONMENT=local` con `ARCA_FAKE_URL=https://ejemplo.com/arca` → apagada (`ARCA_FAKE_URL` en `missing`, con el motivo). `ARCA_ENVIRONMENT=produccion` con `ARCA_FAKE_URL` puesta → el emisor real, nunca el falso. Punto de venta no entero o CUIT que no son 11 dígitos → apagada.
- [ ] **Step 2: Tests que fallan del dominio** (`createTestDb()`, ventas de `tests/helpers/portal.ts` o `tests/helpers/sales-db.ts`, y un emisor en memoria del test que numera, puede fallar a pedido y recuerda lo autorizado):
  - Venta cobrada de $67.500,00 el 13/11 → una factura `authorized`, número = último + 1, importe 6750000, fechas del cobro, `late` en falso; la venta queda `invoiceStatus = issued`, `invoiceType = "C"`, `invoiceNumber = "00005-00000046"` (punto de venta y número con ceros), `invoicedOn` = fecha del comprobante.
  - **Llamar `invoiceSale` dos veces, o dos a la vez (`Promise.all`), deja una sola factura** y el emisor autorizó una vez.
  - **El emisor autoriza y el proceso "se corta"** (el test hace fallar el guardado después de autorizar): el siguiente `retryPendingVouchers` encuentra el número esperado con `find`, coincide importe y fecha, y lo adopta; el emisor autorizó una sola vez.
  - Si `find` devuelve un comprobante con otro importe, no se adopta: queda pendiente con un error que lo dice y no se emite otro.
  - `IssuerUnavailableError` → `pending`, `attempts` 1, `lastError` sin datos del alumno; un reintento posterior lo emite.
  - `IssuerRejectedError` → `pending` con los códigos en `lastError`.
  - Cobro de hace 11 días → fecha del comprobante = hoy y `late` en verdadero; de hace 10 → la del cobro.
  - Cobro a las 23:30 del 30/11 en Argentina (02:30 UTC del 1/12) → fecha 30/11.
  - `creditSale` de una venta con factura → Nota de Crédito C por el total, asociada; otra llamada no crea otra completa. Con `amountArsMinor` (parcial) → por ese monto; si la suma de notas pasaría el total, no se crea. Sin factura autorizada, `null`.
  - Venta en dólares cargada a mano y cobrada → importe en pesos (`amountArsMinor`).
  - Turno: mientras otro tiene el turno vigente, no se emite; vencido, se toma.
  - `setVoucherShared` pone y saca `sharedAt`; con un id que no existe, `false`.
- [ ] **Step 3: Tests que fallan del emisor real** (`vi.mock("arca-sdk")`): la factura va con receptor tipo 99, número "0" y condición 5, concepto servicios, fechas en `AAAAMMDD`, importe en pesos con dos decimales (6750000 → 67500), número explícito o, si la librería no lo deja pasar, el que ARCA devuelve igual al esperado; la nota de crédito lleva la factura asociada. Un error de la librería que trae el certificado o la clave en el mensaje no los deja pasar al `lastError` ni a `console.error`. El ticket se guarda y se lee de `arca_tickets`.
- [ ] **Step 4:** correrlos (`npx vitest run tests/unit/invoicing-*.test.ts tests/unit/db-rls.test.ts`) → FALLAN.
- [ ] **Step 5: Implementar.**
  - `npm install arca-sdk@3.0.0 --save-exact`. Leer sus tipos para la factura C, la nota de crédito C con comprobante asociado, el número explícito, la condición de IVA, las fechas del servicio, la consulta de un comprobante y el `storage` del ticket. **Si algo de eso no está expuesto, parar y reportar NEEDS_CONTEXT** en vez de escribir SOAP propio.
  - El emisor falso hace `POST {ARCA_FAKE_URL}/vouchers`, `GET {ARCA_FAKE_URL}/last?kind=` y `GET {ARCA_FAKE_URL}/vouchers/{kind}/{number}` (los agrega la Tarea 2 al servidor falso).
  - Orden de `invoiceSale`: tomar el turno; leer la fila o crearla `pending`; si ya está `authorized`, devolverla; si tiene `attempt_started_at` y número, consultar `find` y adoptar o dejar el error; si no, `lastNumber` + 1, anotar número y `attempt_started_at`, `authorize`, guardar y marcar la venta; soltar el turno siempre.
  - `npm run db:generate -- --name facturacion_automatica`.
- [ ] **Step 6:** los mismos tests, `DATABASE_URL= npx vitest run --maxWorkers=4`, `npx tsc --noEmit` y `npx eslint .` → PASAN.
- [ ] **Step 7: Commit** `feat: comprobantes electrónicos y emisor de ARCA`.

### Task 2: Facturar al cobrar y al reembolsar

**Files:**
- Create: `src/invoicing/after-payment.ts`, `src/invoicing/daily.ts`, `src/invoicing/unused.ts`, `src/app/api/cron/diario/route.ts`, `vercel.json`
- Modify: `src/payments/webhook.ts`, `src/payments/checkout.ts` (respaldo al volver al portal), `src/admin/sales/save-sale.ts`, `src/payments/policy.ts`, `src/payments/emails.ts` o un archivo nuevo de emails para el aviso de los 120 días, `messages/{es,pt,en}.json` (`Emails.unused`), `tests/helpers/mock-mercadopago-server.mjs`, `tests/helpers/admin-server.ts`
- Test: `tests/unit/invoicing-after-payment.test.ts`, `tests/unit/invoicing-daily.test.ts`, `tests/unit/admin-guards.test.ts` (la ruta del cron no es del panel: probar su secreto), `tests/e2e/invoicing.spec.ts`

**Interfaces:**
- Consumes: Tarea 1.
- Produces:
  ```ts
  // after-payment.ts
  export function invoicingAfterPayment(db: Db, outcome: ApplyOutcome, deps?: { setup?: InvoicingSetup; now?: () => Date }): Promise<void>; // nunca tira
  export function invoicingAfterSaleChange(db: Db, saleId: string, from: SaleStatus, to: SaleStatus, deps?: …): Promise<void>; // nunca tira
  // unused.ts
  export const UNUSED_POLICY_FROM = "2026-11-27"; export const UNUSED_REMINDER_DAYS = 120; export const UNUSED_REFUND_DAYS = 150;
  export function listUnusedPurchases(db: Db, now: Date, minDays: number): Promise<UnusedPurchase[]>;
  // daily.ts
  export function runDailyJobs(db: Db, now: Date, deps?: …): Promise<{ retried: number; reminders: number }>;
  ```

- [ ] **Step 1: Tests unitarios que fallan.**
  - `sale-created` con estado `paid` → factura; con estado `refunded` → factura y nota de crédito; `sale-updated` `refunded` → nota de crédito; `partial-refund`, `charged-back`, `mediation`, `no-change`, `mismatch` → nada. Facturación apagada → nada y no tira. El emisor tira → no tira.
  - Tallami pasa una venta con factura a "Reembolsada" o "Cancelada" → nota de crédito; una venta sin factura electrónica → nada.
  - Compras sin usar: solo pedidos de Mercado Pago de los cuatro servicios, pagados desde `UNUSED_POLICY_FROM`, no entregados, sin códigos, sin fecha (`dueAt`) y sin entregas; la Temporada Pro y las ventas a mano no entran.
  - `runDailyJobs` reintenta las pendientes y manda el aviso de 120 días una sola vez por venta (`unused_reminder_sent_at`), al email de la cuenta vinculada en su idioma, sin CUIT, domicilio ni email de Tallami, con el link al chat; sin email en la cuenta, no manda y no tira.
  - La ruta del cron: sin `CRON_SECRET` configurado → 503; con otro secreto → 401; con el correcto → 200 y corre las tareas. La comparación es de tiempo constante.
- [ ] **Step 2: e2e que falla** (`tests/e2e/invoicing.spec.ts`, servidor principal con el emisor falso):
  - Pagar un VOD review con los ayudantes de `tests/helpers/checkout-e2e.ts` → en el servidor falso aparece **una** factura con el importe en pesos del pedido, y la venta del panel queda "Facturada" con tipo C.
  - Mandar de nuevo el mismo aviso (`POST /test/payments/:id` con el mismo estado) → sigue habiendo una.
  - Con el servidor falso respondiendo error (`POST /test/arca/fail`), pagar → la venta existe, el email de compra llegó, la factura está pendiente; al reintentar (llamando a la ruta del cron con el secreto de prueba) → una factura.
  - Reembolsar el pago (`POST /test/payments/:id` con `refunded`) → una nota de crédito asociada.
  - Ningún email del servidor falso para este alumno menciona la factura ni trae un CUIT.
- [ ] **Step 3:** correrlos → FALLAN.
- [ ] **Step 4: Implementar.**
  - Programar `invoicingAfterPayment` con el mismo `schedule`/`after` que los emails en `webhook.ts` y en el respaldo de `checkout.ts`; `invoicingAfterSaleChange` después de guardar en `saveSale` cuando el estado pasa a `refunded` o `cancelled`.
  - Servidor falso: `/arca/vouchers`, `/arca/last`, `/arca/vouchers/:kind/:number`, `POST /test/arca/fail` (las próximas N emisiones fallan), `GET /test/arca/vouchers`. Entorno del servidor principal: `ARCA_ENVIRONMENT=local`, `ARCA_FAKE_URL`, un CUIT de prueba (`20000000001`), punto de venta 5, datos de emisor de prueba y `CRON_SECRET`; los servidores de datos de ejemplo y de seguridad, con la facturación apagada.
  - `vercel.json`: un cron diario a `/api/cron/diario` (`0 12 * * *`, 9 de Argentina). Vercel manda `Authorization: Bearer ${CRON_SECRET}`.
- [ ] **Step 5:** `DATABASE_URL= npx vitest run --maxWorkers=4` y `DATABASE_URL= npx playwright test tests/e2e/invoicing.spec.ts tests/e2e/checkout.spec.ts tests/e2e/checkout-replay.spec.ts` → PASAN.
- [ ] **Step 6: Commit** `feat: factura y nota de crédito automáticas al cobrar y al reembolsar`.

### Task 3: La factura en PDF y cuándo la ve el alumno

**Files:**
- Create: `src/invoicing/pdf.ts`, `src/app/admin/facturacion/comprobantes/[id]/route.ts`, `src/app/api/portal/comprobantes/[id]/route.ts`
- Modify: `package.json` (`pdf-lib` y `qrcode` con versión exacta, `@types/qrcode`), `src/components/portal/purchase-card.tsx` (o el componente de cada compra), carga de datos del portal, `messages/{es,pt,en}.json` (`Portal`: el link de la factura)
- Test: `tests/unit/invoicing-pdf.test.ts`, `tests/unit/invoicing-downloads.test.ts`, `tests/unit/admin-guards.test.ts`, `tests/e2e/invoicing.spec.ts`

**Interfaces:**
- Consumes: Tareas 1 y 2.
- Produces: `renderVoucherPdf(voucher: VoucherRow, sale: { item: SaleItem; description: string | null }, config: InvoicingConfig): Promise<Uint8Array>`; `voucherPdfForStudent(db, customerId, voucherId)` (null si no es suyo, no está autorizado o no está compartido); `voucherPdfForAdmin(db, voucherId)`.

- [ ] **Step 1: Tests que fallan.**
  - El PDF (leído con `pdf-lib` o buscando el texto) trae: "FACTURA" o "NOTA DE CRÉDITO", letra C y código 11 o 13, punto de venta y número, fecha, los datos del emisor de la configuración, "Responsable Monotributo", "A CONSUMIDOR FINAL", el detalle con el nombre del servicio en español, el total en pesos, el período facturado, el vencimiento del pago, el CAE y su vencimiento, y la nota de crédito nombra la factura asociada. El QR codifica la URL de ARCA (`generateQRUrl` de `arca-sdk`).
  - Descarga del alumno: comprobante de otro alumno → 404; suyo sin compartir → 404; compartido → 200 `application/pdf` con `Cache-Control: private, no-store`; sin sesión → 404 (o lo que haga el portal sin sesión), nunca el archivo.
  - Descarga del panel: `requireAdmin()` primero; pendiente → 404.
- [ ] **Step 2: e2e que falla.** Un alumno paga y su factura sale; en su portal la compra **no** muestra ningún link de factura ni la palabra "Factura". (Compartir y bajar de punta a punta va en la Tarea 4, que agrega el botón del panel; los 404 de esta tarea los cubren los unitarios.)
- [ ] **Step 3:** correrlos → FALLAN.
- [ ] **Step 4: Implementar** con `pdf-lib` (fuentes estándar, A4) y la matriz de `qrcode` dibujada como cuadrados. En el portal, la compra con un comprobante compartido muestra "Factura" (y "Nota de crédito" si hay) con su descarga.
- [ ] **Step 5:** `DATABASE_URL= npx vitest run --maxWorkers=4`, `npx tsc --noEmit`, `npx eslint .` → PASAN.
- [ ] **Step 6: Commit** `feat: la factura en PDF, para el panel y para el alumno si se comparte`.

### Task 4: El panel de Facturación

**Files:**
- Create: `src/admin/billing/invoicing-status.tsx`, `src/admin/billing/review-section.tsx`, `src/admin/billing/vouchers-list.tsx`, `src/app/admin/facturacion/comprobantes-actions.ts` (o sumar a `actions.ts`)
- Modify: `src/app/admin/facturacion/page.tsx`, `src/admin/billing/billing-data.ts`, `src/admin/billing/uninvoiced-section.tsx` / `uninvoiced-list.tsx`, `src/admin/billing/invoicing.ts` (bloquear "Volver a pendiente" con factura electrónica), `tests/e2e/admin-billing.spec.ts`, `tests/e2e/admin-billing-demo.spec.ts`
- Test: `tests/unit/invoicing-admin-actions.test.ts`, `tests/unit/admin-guards.test.ts`, `tests/e2e/invoicing.spec.ts`, `tests/e2e/admin-billing.spec.ts`

**Interfaces:**
- Consumes: Tareas 1 a 3.
- Produces (todas empiezan con `requireAdmin()`): `retryVoucherAction(voucherId)`, `issueManualInvoiceAction(saleId)`, `issueAllManualInvoicesAction()`, `issueCreditNoteAction(saleId, formData)` (monto opcional, en pesos), `shareVoucherAction(voucherId, shared: boolean)`.

- [ ] **Step 1: Tests que fallan.**
  - Acciones: cada una exige sesión; "Emitir factura C" solo para ventas cobradas, sin factura, de un alumno de Argentina o sin país; del exterior → rechazo que dice "Factura E: hacela en ARCA y anotala"; con la facturación apagada → rechazo que lo dice. "Emitir todas" emite las elegibles de a una. Nota de crédito parcial con monto vacío, cero, negativo o mayor que lo que queda → error de campo.
  - "Volver a pendiente" de una venta con factura electrónica → rechazo: "La factura ya está en ARCA: anulala con una nota de crédito".
- [ ] **Step 2: e2e que falla** (servidor principal):
  - Arriba, "Facturación automática: encendida (prueba local, punto de venta 5)".
  - Con el falso fallando, pagar: en "Para revisar" aparece la factura con el motivo y "Reintentar"; al tocarlo, queda emitida.
  - Una venta cargada a mano de un alumno de Argentina, cobrada: "Emitir factura C" la emite; una de un alumno de Brasil muestra el formulario de hoy para anotar la Factura E.
  - Reembolso parcial (`partially_refunded`): aparece "Nota de crédito por emitir"; con un monto, se emite.
  - **Compartir:** la factura de un alumno se comparte desde la lista; en el portal de ese alumno aparece "Factura" y la descarga es un PDF; "Dejar de compartir" la saca; otro alumno con el id recibe 404.
  - Compras de 150 días sin usar: no se puede esperar 150 días; cubrirlo con el unitario de `listUnusedPurchases` y con un render de la sección.
  - `axe` sin violaciones serias en la página, en celular y en pantalla ancha. Los e2e de facturación que ya existen siguen pasando (ajustar solo lo que cambia de lugar).
- [ ] **Step 3:** correrlos → FALLAN.
- [ ] **Step 4: Implementar** el orden del spec: estado; "Para revisar" (con error, notas de crédito por emitir, ventas a mano por facturar con C o E, "Devolver"); comprobantes emitidos del mes con PDF y compartir; lo que ya existe. Con la facturación apagada, el estado dice qué variables faltan (nombres, nunca valores) y las ventas siguen en "Por facturar" como hoy.
- [ ] **Step 5:** `DATABASE_URL= npx vitest run --maxWorkers=4`, `DATABASE_URL= npx playwright test tests/e2e/invoicing.spec.ts tests/e2e/admin-billing.spec.ts` y `DATABASE_URL= npx playwright test -c playwright.demo.config.ts` → PASAN.
- [ ] **Step 6: Commit** `feat: el panel de Facturación con la factura automática`.

### Task 5: Textos, avisos y checkout

**Files:**
- Create: `src/components/home/legal-bar.tsx`
- Modify: `src/app/[locale]/layout.tsx`, `src/components/home/site-footer.tsx`, `src/components/home/price-pair.tsx`, la portada (link de contratos de adhesión), `src/components/checkout/checkout-form.tsx`, `src/payments/checkout.ts`, `src/app/[locale]/comprar/[service]/actions.ts`, `src/payments/emails.ts`, `src/content/legal/{terms,refunds,privacy}.ts`, `messages/{es,pt,en}.json`, la página de contacto
- Test: `tests/unit/legal-content.test.ts`, `tests/unit/messages.test.ts`, `tests/unit/payments-checkout.test.ts` (o el que cubra `startCheckout`), `tests/unit/payments-emails.test.ts`, `tests/e2e/legal-pages.spec.ts`, `tests/e2e/checkout.spec.ts`, `tests/e2e/home-paper.spec.ts`

- [ ] **Step 1: Tests que fallan.**
  - Cada página pública (portada, servicios, comprar, portal, legales, contacto, en los tres idiomas) tiene, visibles sin bajar a 375 px y a 1440 px, los links "BOTÓN DE ARREPENTIMIENTO" y "BOTÓN DE BAJA DE SERVICIO" (texto exacto, también en pt y en), y siguen en el pie.
  - La portada tiene el link "Contratos de adhesión - Ley N° 24.240 de Defensa del Consumidor" a la vista, que lleva a los términos; también en el pie.
  - Debajo de cada precio en pesos: "PRECIO SIN IMPUESTOS NACIONALES" con el mismo monto; sin valor de pesos por dólar, no aparece.
  - Checkout sin casilla: se paga sin tildar nada; el pedido se crea con `adultConfirmedAt` nulo; el error "adult" ya no existe. Arriba del botón, en negrita, la línea de arrepentimiento del spec; la misma línea en el email de compra (es/pt/en).
  - Textos de pago desde afuera (portada, preguntas frecuentes, checkout) dicen PayPal.
  - Términos: sin "tiene los límites que permite la ley" ni otro límite de responsabilidad; con los 30 días para corregir, el reclamo en el domicilio del alumno, los resultados como no-promesa, nunca entrar a la cuenta de Epic y el permiso de los padres para menores. Reembolsos y preguntas frecuentes: sin "vence"; con el aviso de 120 días, la devolución a los 150, la baja con reembolso si no empezó, y las ausencias del spec. El aviso de Epic completo en el pie y en los términos. Privacidad: la leyenda de la AAIP textual, ARCA como destinataria de las facturas y la guarda de 10 años. Ningún texto nuevo trae CUIT, domicilio ni email (`legal-content.test.ts` ya lo controla). Mismas secciones y párrafos en los tres idiomas; `updatedOn` = `UNUSED_POLICY_FROM`.
  - Contacto: "Atención al cliente de Tallami Coaching" junto al horario.
  - `axe` sin violaciones en la portada y el checkout con la barra nueva.
- [ ] **Step 2:** correrlos → FALLAN.
- [ ] **Step 3: Implementar.** La barra de arriba es fina, legible y dentro de la marca (skill `frontend-design`); no tapa el encabezado ni rompe el diseño en celular.
- [ ] **Step 4:** `DATABASE_URL= npx vitest run --maxWorkers=4` y `DATABASE_URL= npx playwright test tests/e2e/legal-pages.spec.ts tests/e2e/checkout.spec.ts tests/e2e/home-paper.spec.ts tests/e2e/home-stage.spec.ts tests/e2e/portal-page.spec.ts` → PASAN.
- [ ] **Step 5: Commit** `feat: avisos legales arriba, precio sin impuestos y checkout sin casilla`.

### Task 6: Guía, pedido de certificado y corrida completa

**Files:**
- Create: `scripts/arca-pedido.ts`, `scripts/arca-probar.ts`
- Modify: `package.json` (`arca:pedido`, `arca:probar`), `.gitignore` (`.arca/`), `README.md`, `CLAUDE.md`
- Test: `tests/unit/arca-scripts.test.ts`

- [ ] **Step 1: Tests que fallan.** `arca:pedido` arma una clave RSA de 2048 y un pedido de certificado (CSR) con el CUIT y un alias, en `.arca/` (que git ignora), sin pisar una clave que ya existe; `arca:probar` se niega a correr con `ARCA_ENVIRONMENT=produccion`.
- [ ] **Step 2: README, sección nueva "Facturación automática"**, para Tallami (no programador), en este orden: qué hace y qué no (no factura las ventas del exterior; el PDF no le llega al alumno salvo que lo compartas); los tres trámites en ARCA con clave fiscal nivel 3 (punto de venta "Factura electrónica – Monotributo – Web Services", certificado con el pedido de `npm run arca:pedido`, autorizar "wsfe" en el Administrador de Relaciones), probar en homologación con `npm run arca:probar`, cargar las variables en Vercel (incluido `CRON_SECRET`) y pasar a producción; qué hacer si una factura falla; notas de crédito; que no use ese punto de venta para facturar a mano. Actualizar "Marcar facturas" y "Pagos", y en CLAUDE.md la línea de pagos ("un pedido pagado crea la venta, su factura en ARCA y…").
- [ ] **Step 3:** `DATABASE_URL= npx vitest run --maxWorkers=4`, `npx tsc --noEmit`, `npx eslint .` y `DATABASE_URL= npm run test:e2e` (los tres servidores) → PASAN. Anotar los totales.
- [ ] **Step 4: Commit** `docs: guía de la facturación automática`.
