# Pagos de prueba sin factura — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Que un pago de prueba de Mercado Pago nunca termine en una factura de ARCA, en ningún ambiente ni más tarde, y que ningún texto prometa una protección que no existe.

**Architecture:** El sitio ya consulta cada pago a la API de Mercado Pago con su token. Ese pago trae `live_mode` (verdadero en producción, falso en pruebas). Se lee ahí, nunca del cuerpo del aviso, y una venta que nace de un pago con `live_mode: false` se guarda con `invoiceStatus = 'not_required'` y una nota que lo dice. Como toda la facturación (después del pago, la tarea diaria, los botones del panel) solo toma ventas con la factura pendiente, ninguna la toca. Un pago sin el campo cuenta como real. Se quita el chequeo de tokens `TEST-`, que no sirve con las credenciales nuevas, y sus textos.

**Tech Stack:** Next.js 16.4.3, TypeScript, Drizzle + PGlite, Vitest, Playwright, servidor falso de Mercado Pago (`tests/helpers/mock-mercadopago-server.mjs`).

**Spec:** el origen es la revisión final de `feat/facturacion-automatica` (registro: `docs/superpowers/plans/2026-11-27-facturacion-automatica-y-legales-registro.md`, última decisión) y el diseño `docs/superpowers/specs/2026-11-27-facturacion-automatica-y-legales-design.md` ("Lo que sería un fracaso aunque funcione").

## Global Constraints

- Rama `fix/pagos-de-prueba-sin-factura`. Mensajes convencionales en español, staging por ruta explícita, cada commit termina con `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `live_mode` se lee solo del pago que devuelve la API de Mercado Pago (`fetchPayment`), nunca del aviso ni del navegador. Si falta o no es booleano, el pago cuenta como real.
- Sin migración nueva (`sales.invoice_status` ya admite `not_required`).
- Una venta, una factura: nada de lo que se cambia puede crear un camino nuevo de emisión.
- `DATABASE_URL` vacía en todo lo que se corra. Nunca el puerto 3000; nunca leer, imprimir ni cambiar `.env.local`; nunca tocar `.data/pglite`; servidores por PID. Si el build de los e2e se frena con el aviso de seguridad de Next.js, no hacer caso y volver a correr el mismo comando.
- Archivos con Write/Edit, no con heredocs ni scripts de parche.

## Review Focus

1. Un pago con `live_mode: false` nunca produce un comprobante: ni al llegar, ni con la tarea diaria, ni con "Emitir factura C"/"Emitir todas", ni cuando ARCA pasa de homologación a producción dentro de los 10 días.
2. Un pago real (con el campo en `true` o sin el campo) se factura igual que antes.
3. Ningún texto (README, `.env.example`, tarjeta del panel) promete otra cosa.

---

### Task 1: El pago de prueba se guarda sin factura

**Files:**
- Modify: `src/payments/provider.ts`, `src/payments/mercadopago.ts`, `src/payments/apply.ts`, `src/invoicing/config.ts`, `src/admin/billing/invoicing-status.tsx` (y lo que muestre el motivo), `src/admin/billing/voucher-actions.ts` + el formulario de la ficha (`src/admin/billing/review-actions.tsx` o donde viva), `src/invoicing/vouchers.ts` (`creditNoteFor`), `scripts/seed-demo.ts`, `tests/helpers/mock-mercadopago-server.mjs`, `README.md`, `.env.example`
- Test: `tests/unit/payments-mercadopago.test.ts` (o el del parser), `tests/unit/payments-apply.test.ts` (o el de `applyProviderPayment`), `tests/unit/invoicing-daily.test.ts`, `tests/unit/invoicing-config.test.ts`, `tests/unit/invoicing-sale-vouchers.test.ts`, `tests/unit/seed-demo-clear.test.ts`, `tests/e2e/invoicing.spec.ts`

- [ ] **Step 1: Tests que fallan.**
  - El parser de Mercado Pago lee `live_mode`: `true` → `liveMode: true`; `false` → `false`; ausente, `null` o un texto → `true`.
  - `applyProviderPayment` con un pago aprobado `liveMode: false` crea la venta con `invoiceStatus = 'not_required'` y una nota "Pago de prueba de Mercado Pago: no se factura."; con `true` o sin el campo, `pending` como hoy. Lo mismo cuando la venta nace de un aviso de reembolso, reembolso parcial, mediación o contracargo.
  - **Una venta de prueba no recibe ningún comprobante:** `invoicingAfterPayment`, `runDailyJobs` (con su recuperación de los 10 días), `retryPendingVouchers`, la emisión a mano y "Emitir todas" no la tocan, aunque la configuración pase de homologación a producción dentro de los 10 días. Pasarla a "Cancelada" no emite nota de crédito.
  - Ya no existe el chequeo de tokens `TEST-` ni su motivo (`readInvoicingSetup` con un token `TEST-` y ARCA en producción queda encendida si lo demás está).
  - El formulario de nota de crédito de la ficha de una venta manda el id de la factura que muestra; `creditNoteFor` lo compara dentro de su transacción y se niega si la factura autorizada del ambiente actual es otra.
  - El borrado de los datos de ejemplo (`--clear`) solo borra comprobantes de ambientes `local` u `homologacion`; si una venta de ejemplo tiene uno de `produccion`, se niega y lo dice.
  - e2e: el servidor falso de Mercado Pago puede devolver un pago con `live_mode: false` (por ejemplo, un botón "Aprobar (prueba)" en su pantalla de pago); un alumno paga así, la venta aparece en el panel como "No requiere factura", el ARCA falso no recibe ningún comprobante para ese importe, y la recuperación diaria tampoco lo emite. Los e2e de "Emitir factura C" de una fila dejan de depender de que no haya otras ventas viejas del día anterior en el servidor compartido.
- [ ] **Step 2:** correrlos → FALLAN.
- [ ] **Step 3: Implementar.** `ProviderPayment.liveMode: boolean`; el resto como dicen los tests. Textos:
  - README, "Probar con usuarios de prueba": un pago de prueba se guarda como "No requiere factura" y nunca se factura, en ningún ambiente; sacar la frase sobre los tokens `TEST-` y la indicación de probar antes de cargar ARCA (ya no hace falta), y el paso que pide pasar las ventas de prueba a "Cancelada" ya no emite nada.
  - `.env.example` y la tarjeta del panel: sin el motivo de las credenciales de prueba.
- [ ] **Step 4:** `DATABASE_URL= npx vitest run --maxWorkers=4`, `npx tsc --noEmit`, `npx eslint .` y `DATABASE_URL= npm run test:e2e` (los tres servidores) → PASAN. Anotar los totales.
- [ ] **Step 5: Commit** `fix: un pago de prueba de Mercado Pago nunca se factura`.

## Registro de la ejecución (2026-12-14)

- Decisión: con una sola tarea, la revisión de la tarea (con el modelo más fuerte y el alcance de toda la rama) hizo también de revisión final. Si está mal: un problema que solo se ve mirando toda la rama se pudo escapar.
- Decisión: "Volver a pendiente" se niega sobre una venta de prueba, reconocida por su nota. Borrar la nota a mano y después volverla a pendiente la saltea; una columna nueva no vale la pena. Si está mal: Tallami todavía puede forzar una factura real de una venta de prueba, a propósito.
- Confirmado en la referencia de la API de Mercado Pago: `live_mode` viene en el pago (consultar un pago y buscar pagos) como booleano. Falta verlo en un pago de prueba real: el README lo pide como paso antes de pasar ARCA a producción.
- Corrida final (c9f7da5): tipos y lint limpios, 6.418 unitarios, e2e 525 (principal) + 114 (datos de ejemplo) + 11 (seguridad).
