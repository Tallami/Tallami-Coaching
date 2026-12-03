// Tablas del panel de admin (Drizzle). Columnas en snake_case en la base.
// Las reglas de negocio que la base puede garantizar viven acá como
// restricciones `check`, así valen igual para el formulario, para los pagos
// online de más adelante y para cualquier script.
//
// Dinero: enteros en unidades menores (centavos) en `bigint`, leídos como
// `number` (los montos de este negocio entran de sobra en los 2^53 que
// representa un `number`). Los tipos de cambio son `numeric(14,4)` y se leen
// como texto decimal: la cuenta se hace con `BigInt`, nunca con decimales.
//
// Seguridad (RLS): Supabase publica las tablas de `public` en su Data API
// (PostgREST) para los roles `anon` y `authenticated`. Toda tabla nueva termina
// en `.enableRLS()`: con la RLS activada y sin políticas esos roles no leen ni
// escriben nada, y la app no se entera, porque se conecta por `DATABASE_URL`
// con el dueño de las tablas (`postgres`), que se salta la RLS. No se agrega
// ninguna política: este panel no usa la Data API. Un test
// (`tests/unit/db-rls.test.ts`) falla si una tabla del schema se olvida de la
// RLS o si `npm run db:generate` no dejó su migración.

import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { PASSKEY_NAME_MAX_LENGTH } from "@/admin/auth/policy";
import {
  CURRENCIES,
  INTEREST_ITEMS,
  INTEREST_LOCALES,
  INVOICE_STATUSES,
  INVOICE_TYPES,
  PAYMENT_METHODS,
  RATE_SOURCES,
  SALE_ITEMS,
  SALE_STATUSES,
} from "@/admin/catalog";
import { MESSAGE_MAX_LENGTH, MESSAGE_SENDERS } from "@/chat/policy";
import {
  ARCA_ENVIRONMENTS,
  VOUCHER_KINDS,
  VOUCHER_STATUSES,
  VOUCHER_TYPE_CODES,
  type ArcaEnvironment,
  type VoucherKind,
  type VoucherStatus,
} from "@/invoicing/policy";
import {
  ORDER_STATUSES,
  PAYMENT_PROVIDERS,
  PRO_APPLICATION_STATUSES,
  SITE_REQUEST_KINDS,
  SITE_REQUEST_STATUSES,
} from "@/payments/policy";
import { DELIVERY_KINDS, DELIVERY_TITLE_MAX_LENGTH, PORTAL_PROVIDERS } from "@/portal/policy";
import { bytea } from "./bytea";

/**
 * `columna in ('a', 'b')` con los valores de una lista cerrada del catálogo.
 * Los valores son constantes del código (nunca texto del usuario), por eso
 * van como literales en el SQL de la restricción.
 */
function oneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  const literals = values.map((value) => `'${value}'`).join(", ");
  return sql`${column} in (${sql.raw(literals)})`;
}

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  discord: text("discord"),
  email: text("email"),
  /** ISO 3166-1 alfa-2 en mayúsculas ("AR", "BR", "MX"). */
  country: char("country", { length: 2 }),
  notes: text("notes"),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
}).enableRLS();

export const sales = pgTable(
  "sales",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Un alumno con ventas no se borra: las ventas se cancelan o reembolsan.
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "restrict" }),
    item: text("item").notNull(),
    description: text("description"),
    currency: text("currency").notNull(),
    /** Monto en la moneda cobrada, en unidades menores (centavos). */
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    /** Pesos por unidad de la moneda cobrada, al día de cobro. */
    arsPerUnit: numeric("ars_per_unit", { precision: 14, scale: 4 }).notNull(),
    arsPerUsd: numeric("ars_per_usd", { precision: 14, scale: 4 }).notNull(),
    rateSource: text("rate_source").notNull(),
    /** Fecha de la cotización usada (puede ser anterior a `paid_on`). */
    rateQuotedOn: date("rate_quoted_on"),
    amountArsMinor: bigint("amount_ars_minor", { mode: "number" }).notNull(),
    amountUsdMinor: bigint("amount_usd_minor", { mode: "number" }).notNull(),
    paymentMethod: text("payment_method").notNull(),
    status: text("status").notNull(),
    /** Fecha de cobro (día de Argentina): con ella se cuenta el ingreso. */
    paidOn: date("paid_on"),
    /** Entrega comprometida o fecha y hora de la sesión. */
    dueAt: timestamptz("due_at"),
    deliveredAt: timestamptz("delivered_at"),
    invoiceStatus: text("invoice_status").notNull().default("pending"),
    invoiceType: text("invoice_type"),
    invoiceNumber: text("invoice_number"),
    invoicedOn: date("invoiced_on"),
    /** "manual" o el proveedor de pagos que creó la venta. */
    source: text("source").notNull().default("manual"),
    notes: text("notes"),
    /** Los códigos de replay que mandó el alumno al comprar un VOD review (`REPLAY_CODES_MAX_LENGTH`). */
    replayCodes: text("replay_codes"),
    /** Cuándo llegaron los códigos: desde ahí corren las 72 o 96 horas de entrega. */
    replayCodesSentAt: timestamptz("replay_codes_sent_at"),
    /** Cuándo se le avisó al alumno que la compra sigue sin usar; `null` si todavía no. */
    unusedReminderSentAt: timestamptz("unused_reminder_sent_at"),
    /**
     * Cuándo Tallami dijo que este reembolso parcial o contracargo no necesita nota de crédito (por ejemplo, ganó la
     * disputa): sale de "Notas de crédito por emitir" y no vuelve por el mismo hecho. `null` si no lo descartó.
     */
    creditNoteDismissedAt: timestamptz("credit_note_dismissed_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("sales_item_valid", oneOf(t.item, SALE_ITEMS)),
    check("sales_currency_valid", oneOf(t.currency, CURRENCIES)),
    check("sales_rate_source_valid", oneOf(t.rateSource, RATE_SOURCES)),
    check("sales_payment_method_valid", oneOf(t.paymentMethod, PAYMENT_METHODS)),
    check("sales_status_valid", oneOf(t.status, SALE_STATUSES)),
    check("sales_invoice_status_valid", oneOf(t.invoiceStatus, INVOICE_STATUSES)),
    check(
      "sales_invoice_type_valid",
      sql`${t.invoiceType} is null or ${oneOf(t.invoiceType, INVOICE_TYPES)}`,
    ),
    check("sales_amount_positive", sql`${t.amountMinor} > 0`),
    check(
      "sales_other_needs_description",
      sql`${t.item} <> 'other' or nullif(btrim(${t.description}), '') is not null`,
    ),
    check(
      "sales_paid_needs_paid_on",
      sql`${t.status} not in ('paid', 'delivered', 'refunded') or ${t.paidOn} is not null`,
    ),
    check(
      "sales_issued_invoice_needs_data",
      sql`${t.invoiceStatus} <> 'issued' or (
        ${t.invoiceType} is not null
        and nullif(btrim(${t.invoiceNumber}), '') is not null
        and ${t.invoicedOn} is not null
      )`,
    ),
    index("sales_paid_on_idx").on(t.paidOn),
    index("sales_customer_id_idx").on(t.customerId),
    index("sales_status_idx").on(t.status),
    index("sales_invoice_status_idx").on(t.invoiceStatus),
  ],
).enableRLS();

/** Configuración clave-valor (categoría y tope del monotributo, etc.). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamptz("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
}).enableRLS();

/** Cotizaciones consultadas, para no repetir pedidos al BCRA. */
export const exchangeRates = pgTable(
  "exchange_rates",
  {
    currency: text("currency").notNull(),
    quotedOn: date("quoted_on").notNull(),
    arsPerUnit: numeric("ars_per_unit", { precision: 14, scale: 4 }).notNull(),
    source: text("source").notNull(),
    fetchedAt: timestamptz("fetched_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.currency, t.quotedOn] })],
).enableRLS();

/** Intentos de ingreso al panel; la IP se guarda solo como hash. */
export const loginAttempts = pgTable(
  "login_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    ipHash: text("ip_hash").notNull(),
    succeeded: boolean("succeeded").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [index("login_attempts_ip_hash_created_at_idx").on(t.ipHash, t.createdAt)],
).enableRLS();

/**
 * Un clic anónimo en un botón de reserva del sitio público (`/api/interest`):
 * qué servicio, en qué idioma, de qué país (encabezado de Vercel, si existe) y
 * cuándo. Sin cookies ni datos personales: de la IP se guarda solo un HMAC de su
 * /64 (o IPv4) con la fecha de Argentina, para limitar ráfagas, así que no se
 * puede vincular entre días (ver `src/admin/interest/ip-key.ts`). Se borran a
 * los 400 días (`src/admin/interest/retention.ts`).
 */
export const interestEvents = pgTable(
  "interest_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    item: text("item").notNull(),
    locale: text("locale").notNull(),
    /** ISO 3166-1 alfa-2 en mayúsculas, o `null` si el pedido no trajo uno válido. */
    country: char("country", { length: 2 }),
    ipHash: text("ip_hash").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("interest_events_item_valid", oneOf(t.item, INTEREST_ITEMS)),
    check("interest_events_locale_valid", oneOf(t.locale, INTEREST_LOCALES)),
    check("interest_events_country_valid", sql`${t.country} is null or ${t.country} ~ '^[A-Z]{2}$'`),
    index("interest_events_created_at_idx").on(t.createdAt),
    index("interest_events_ip_hash_created_at_idx").on(t.ipHash, t.createdAt),
  ],
).enableRLS();

/**
 * Clics que el registro descartó en silencio por pasarse del tope de todo el
 * sitio (por minuto o por hora, ver `src/admin/interest/record.ts`), contados por
 * día de Argentina. Es un solo número por día, sin datos de nadie: la página
 * Servicios lo muestra como "N clics descartados por exceso". Se borra a los 400
 * días junto con los clics.
 */
export const interestDrops = pgTable(
  "interest_drops",
  {
    /** Día de Argentina, "AAAA-MM-DD". */
    day: date("day").primaryKey(),
    dropped: integer("dropped").notNull(),
  },
  (t) => [check("interest_drops_dropped_positive", sql`${t.dropped} > 0`)],
).enableRLS();

// Seguridad del ingreso al panel (`src/admin/auth/`): llaves de acceso (WebAuthn),
// sesiones, ingresos a medio camino y códigos para sumar otro dispositivo. Los
// tiempos que los gobiernan viven en `src/admin/auth/policy.ts`.

/**
 * Una llave de acceso registrada (passkey). `credentialId` y `publicKey` son lo
 * que entrega el navegador al registrarla (la clave pública en COSE, base64url);
 * `counter` es el contador de firmas, que solo puede subir.
 */
export const adminPasskeys = pgTable(
  "admin_passkeys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    credentialId: text("credential_id").notNull().unique(),
    publicKey: text("public_key").notNull(),
    counter: bigint("counter", { mode: "number" }).notNull().default(0),
    transports: text("transports")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    name: text("name").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastUsedAt: timestamptz("last_used_at"),
  },
  (t) => [
    check(
      "admin_passkeys_name_length",
      sql`char_length(${t.name}) between 1 and ${sql.raw(String(PASSKEY_NAME_MAX_LENGTH))}`,
    ),
  ],
).enableRLS();

/**
 * Una sesión del panel. La cookie lleva solo su `id` (32 bytes al azar, base64url):
 * que la sesión valga, o no, lo decide esta fila (no cerrada, no vencida, con uso
 * reciente). El desafío (`challenge…`) es el de una confirmación con la llave o
 * del registro de otra, de un solo uso y de vida corta.
 */
export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: text("id").primaryKey(),
    /** La llave con la que se ingresó, o `null` si esa llave se borró después (`on delete set null`): con una llave registrada, una sesión sin llave se cierra. */
    passkeyId: uuid("passkey_id").references(() => adminPasskeys.id, { onDelete: "set null" }),
    /** Descripción corta del navegador y el sistema ("Chrome en Windows"). */
    device: text("device").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    /** Última confirmación con la llave, para las acciones delicadas. */
    reauthAt: timestamptz("reauth_at"),
    revokedAt: timestamptz("revoked_at"),
    challenge: text("challenge"),
    challengePurpose: text("challenge_purpose"),
    challengeExpiresAt: timestamptz("challenge_expires_at"),
  },
  (t) => [
    check(
      "admin_sessions_challenge_purpose_valid",
      sql`${t.challengePurpose} is null or ${oneOf(t.challengePurpose, ["reauth", "register"])}`,
    ),
    // Borrar una llave (`on delete set null`) busca las sesiones que se abrieron con ella.
    index("admin_sessions_passkey_id_idx").on(t.passkeyId),
  ],
).enableRLS();

/**
 * Un ingreso a medio camino: la contraseña ya estaba bien y falta el segundo
 * paso. `mode` dice cómo termina: con una llave (`passkey`), registrando la
 * primera (`first-key`) o con un código para otro dispositivo (`code`). La IP
 * se guarda solo como hash, igual que en los intentos de ingreso.
 */
export const adminPendingLogins = pgTable(
  "admin_pending_logins",
  {
    id: text("id").primaryKey(),
    mode: text("mode").notNull(),
    /** A dónde ir al terminar (una ruta del panel, ya validada). */
    nextPath: text("next_path").notNull(),
    ipHash: text("ip_hash").notNull(),
    device: text("device").notNull(),
    challenge: text("challenge"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    consumedAt: timestamptz("consumed_at"),
  },
  (t) => [
    check("admin_pending_logins_mode_valid", oneOf(t.mode, ["passkey", "first-key", "code"])),
  ],
).enableRLS();

/**
 * Un código de un solo uso para registrar una llave en otro dispositivo. Se
 * guarda solo su hash; nace en una sesión abierta y se borra con ella.
 */
export const adminEnrollmentCodes = pgTable(
  "admin_enrollment_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull().unique(),
    createdBySession: text("created_by_session")
      .notNull()
      .references(() => adminSessions.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    usedAt: timestamptz("used_at"),
  },
  // Cerrar o borrar una sesión (`on delete cascade`) busca los códigos que generó.
  (t) => [index("admin_enrollment_codes_created_by_session_idx").on(t.createdBySession)],
).enableRLS();

// Portal del alumno (`src/portal/`): cuentas con Discord o Google, sus sesiones,
// las invitaciones que las vinculan a un alumno del panel y lo que Tallami le
// entrega a cada compra. Los tiempos y los límites viven en `src/portal/policy.ts`.

/**
 * La cuenta de un alumno en el portal: una identidad (proveedor + id del usuario en
 * ese proveedor) y nada más que el nombre para mostrar y el email si el proveedor
 * lo da verificado. `customerId` la vincula a un alumno del panel (como mucho uno
 * por cuenta y una cuenta por alumno); si el alumno se borra, la cuenta sigue, sin
 * vínculo. Es `null` hasta que el alumno usa su invitación.
 */
export const portalAccounts = pgTable(
  "portal_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    displayName: text("display_name").notNull(),
    email: text("email"),
    /** El usuario público en el proveedor (el `username` de Discord), para que Tallami encuentre al alumno; `null` en Google. */
    providerHandle: text("provider_handle"),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    /** El idioma de la última vez que entró: el de los avisos por email. */
    locale: text("locale").notNull().default("es"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastLoginAt: timestamptz("last_login_at").notNull().defaultNow(),
  },
  (t) => [
    check("portal_accounts_provider_valid", oneOf(t.provider, PORTAL_PROVIDERS)),
    check("portal_accounts_locale_valid", oneOf(t.locale, INTEREST_LOCALES)),
    unique("portal_accounts_identity_unique").on(t.provider, t.providerUserId),
    // Un índice único (y no el `unique` de la columna): vale como restricción de una cuenta
    // por alumno y es además el índice de la clave foránea, que se busca al borrar un
    // alumno (`on delete set null`).
    uniqueIndex("portal_accounts_customer_id_unique").on(t.customerId),
  ],
).enableRLS();

/**
 * Una sesión del alumno. El `id` es el SHA-256 (hexadecimal) del token que lleva la
 * cookie: el token en claro no está en ningún lado de la base, así que quien lea
 * esta tabla no puede entrar como nadie. La sesión vale mientras no esté cerrada
 * (`revokedAt`) ni vencida (`expiresAt`).
 */
export const portalSessions = pgTable(
  "portal_sessions",
  {
    id: text("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => portalAccounts.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    revokedAt: timestamptz("revoked_at"),
  },
  // Borrar una cuenta (`on delete cascade`) busca sus sesiones.
  (t) => [index("portal_sessions_account_id_idx").on(t.accountId)],
).enableRLS();

/**
 * Una invitación al portal para un alumno del panel, de un solo uso. Se guarda solo
 * el hash del link (`tokenHash`); `usedByAccountId` dice qué cuenta la usó, y queda
 * en `null` si esa cuenta se borra.
 */
export const portalInvites = pgTable(
  "portal_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull().unique(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    usedAt: timestamptz("used_at"),
    usedByAccountId: uuid("used_by_account_id").references(() => portalAccounts.id, { onDelete: "set null" }),
  },
  (t) => [
    // Borrar un alumno o una cuenta (`on delete cascade` / `set null`) busca sus invitaciones.
    index("portal_invites_customer_id_idx").on(t.customerId),
    index("portal_invites_used_by_account_id_idx").on(t.usedByAccountId),
  ],
).enableRLS();

/**
 * Los bytes de un PDF entregado, en una tabla aparte para que listar las entregas
 * nunca los lea. Detrás de una interfaz de almacenamiento (`src/portal/`), para
 * poder pasarlos a un almacenamiento de archivos más adelante.
 */
export const deliveryFiles = pgTable("delivery_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  bytes: bytea("bytes").notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
}).enableRLS();

/**
 * Algo que Tallami le entrega a un alumno por una venta: un video de YouTube (se
 * guarda el id del video), un PDF (`fileId`) o un link `https://`. Cada entrega
 * lleva exactamente el campo de su tipo y ninguno de los otros.
 */
export const deliveries = pgTable(
  "deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    saleId: uuid("sale_id")
      .notNull()
      .references(() => sales.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    youtubeVideoId: text("youtube_video_id"),
    url: text("url"),
    fileId: uuid("file_id").references(() => deliveryFiles.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("deliveries_kind_valid", oneOf(t.kind, DELIVERY_KINDS)),
    check(
      "deliveries_title_length",
      sql`char_length(${t.title}) between 1 and ${sql.raw(String(DELIVERY_TITLE_MAX_LENGTH))}`,
    ),
    // Postgres revisa las restricciones por orden alfabético de nombre: la de la lista de
    // tipos (`..._kind_valid`) va antes que esta, así un tipo desconocido se informa como tal.
    check(
      "deliveries_one_field_per_kind",
      sql`(
        (${t.kind} = 'youtube' and ${t.youtubeVideoId} is not null and ${t.url} is null and ${t.fileId} is null)
        or (${t.kind} = 'link' and ${t.url} is not null and ${t.youtubeVideoId} is null and ${t.fileId} is null)
        or (${t.kind} = 'pdf' and ${t.fileId} is not null and ${t.youtubeVideoId} is null and ${t.url} is null)
      )`,
    ),
    // El link va a un `href`: un `javascript:` o un `http:` no puede llegar hasta ahí.
    check("deliveries_url_is_https", sql`${t.url} is null or ${t.url} like 'https://%'`),
    index("deliveries_sale_id_idx").on(t.saleId),
    index("deliveries_file_id_idx").on(t.fileId),
  ],
).enableRLS();

// Pagos en la web (`src/payments/`): pedidos, aplicaciones a la Temporada Pro, links de
// pago de esa temporada y pedidos del sitio (desistimiento, baja, contacto). Las
// listas y los plazos viven en `src/payments/policy.ts`.

/**
 * Una aplicación a la Temporada Pro. Tallami la lee, habla con el equipo y, si la
 * acepta, le genera un link de pago. Se borra a los 24 meses.
 */
export const proApplications = pgTable(
  "pro_applications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    discord: text("discord").notNull(),
    teamMembers: text("team_members").notNull(),
    results: text("results").notNull(),
    message: text("message"),
    status: text("status").notNull().default("new"),
    locale: text("locale").notNull(),
    /** HMAC de la IP, como en el resto del sitio: nunca la IP. */
    ipHash: text("ip_hash"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("pro_applications_status_valid", oneOf(t.status, PRO_APPLICATION_STATUSES)),
    check("pro_applications_locale_valid", oneOf(t.locale, INTEREST_LOCALES)),
  ],
).enableRLS();

/**
 * El link de pago de una aplicación aceptada: de un solo uso, vence a los 14 días y se
 * guarda solo su hash. `paidAt` lo marca como usado.
 */
export const proPaymentLinks = pgTable(
  "pro_payment_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => proApplications.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    amountUsdMinor: bigint("amount_usd_minor", { mode: "number" }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    paidAt: timestamptz("paid_at"),
  },
  (t) => [
    check("pro_payment_links_amount_positive", sql`${t.amountUsdMinor} > 0`),
    index("pro_payment_links_application_id_idx").on(t.applicationId),
  ],
).enableRLS();

/**
 * Un pedido: lo que alguien quiso comprar en la web y cómo va su pago. El monto en
 * pesos y el valor del dólar quedan fijados al armarlo. El proveedor avisa y se
 * consulta su API: el estado nunca sale del navegador. Un pedido pagado crea la venta
 * (`saleId`). Los que nunca se pagaron se borran a los 90 días.
 */
export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    /** La cuenta del portal con la que se compró; `null` si la cuenta se borró. */
    accountId: uuid("account_id").references(() => portalAccounts.id, { onDelete: "set null" }),
    buyerName: text("buyer_name").notNull(),
    buyerEmail: text("buyer_email"),
    buyerHandle: text("buyer_handle"),
    item: text("item").notNull(),
    amountUsdMinor: bigint("amount_usd_minor", { mode: "number" }).notNull(),
    arsPerUsd: numeric("ars_per_usd", { precision: 14, scale: 4 }).notNull(),
    amountArsMinor: bigint("amount_ars_minor", { mode: "number" }).notNull(),
    status: text("status").notNull().default("created"),
    providerPaymentId: text("provider_payment_id"),
    /** Cuándo se tildó "soy mayor de edad o pago un adulto responsable"; `null` en los pedidos sin esa casilla. */
    adultConfirmedAt: timestamptz("adult_confirmed_at"),
    locale: text("locale").notNull(),
    saleId: uuid("sale_id").references(() => sales.id, { onDelete: "set null" }),
    proPaymentLinkId: uuid("pro_payment_link_id").references(() => proPaymentLinks.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    expiresAt: timestamptz("expires_at").notNull(),
  },
  (t) => [
    check("orders_provider_valid", oneOf(t.provider, PAYMENT_PROVIDERS)),
    check("orders_item_valid", oneOf(t.item, SALE_ITEMS)),
    check("orders_status_valid", oneOf(t.status, ORDER_STATUSES)),
    check("orders_locale_valid", oneOf(t.locale, INTEREST_LOCALES)),
    check("orders_amounts_positive", sql`${t.amountUsdMinor} > 0 and ${t.amountArsMinor} > 0`),
    unique("orders_provider_payment_unique").on(t.provider, t.providerPaymentId),
    index("orders_account_id_idx").on(t.accountId),
    index("orders_sale_id_idx").on(t.saleId),
    index("orders_pro_payment_link_id_idx").on(t.proPaymentLinkId),
    index("orders_status_created_at_idx").on(t.status, t.createdAt),
  ],
).enableRLS();

/**
 * Lo que alguien pide desde el sitio sin entrar: arrepentimiento, baja o contacto.
 * `code` es el número de seguimiento que ve quien escribe. Se borra a los 24 meses.
 */
export const siteRequests = pgTable(
  "site_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    orderReference: text("order_reference"),
    message: text("message"),
    locale: text("locale").notNull(),
    status: text("status").notNull().default("new"),
    /** Cuándo salió el email de constancia, si salió. */
    emailSentAt: timestamptz("email_sent_at"),
    ipHash: text("ip_hash"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    handledAt: timestamptz("handled_at"),
  },
  (t) => [
    check("site_requests_kind_valid", oneOf(t.kind, SITE_REQUEST_KINDS)),
    check("site_requests_status_valid", oneOf(t.status, SITE_REQUEST_STATUSES)),
    check("site_requests_locale_valid", oneOf(t.locale, INTEREST_LOCALES)),
  ],
).enableRLS();

// Mensajes entre el alumno y Tallami (`src/chat/`). Los límites viven en `src/chat/policy.ts`.

/**
 * La conversación de un alumno con Tallami: una por alumno, creada con el primer mensaje de
 * cualquiera de los dos. Guarda cuándo leyó cada lado por última vez (los mensajes sin leer son
 * los del otro posteriores a esa marca) y la hora del último mensaje. Se borra con el alumno, a
 * pedido, o a los 24 meses sin mensajes nuevos.
 */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    studentReadAt: timestamptz("student_read_at"),
    coachReadAt: timestamptz("coach_read_at"),
    lastMessageAt: timestamptz("last_message_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Un índice único (y no el `unique` de la columna): vale como "una conversación por alumno" y es
    // además el índice de la clave foránea, como en `portal_accounts`.
    uniqueIndex("conversations_customer_id_unique").on(t.customerId),
    index("conversations_last_message_at_idx").on(t.lastMessageAt),
  ],
).enableRLS();

/** Un mensaje de una conversación: texto plano de 1 a 2.000 caracteres. */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    sender: text("sender").notNull(),
    body: text("body").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("messages_sender_valid", oneOf(t.sender, MESSAGE_SENDERS)),
    check("messages_body_length", sql`char_length(${t.body}) between 1 and ${sql.raw(String(MESSAGE_MAX_LENGTH))}`),
    index("messages_conversation_id_created_at_idx").on(t.conversationId, t.createdAt),
  ],
).enableRLS();

// Facturación electrónica (`src/invoicing/`): los comprobantes que ARCA autoriza para cada venta, el
// ticket de acceso de ARCA y el turno que ordena las emisiones. Los códigos y los plazos viven en
// `src/invoicing/policy.ts`.

/**
 * Una Factura C o una Nota de Crédito C de una venta. Nace `pending` y pasa a `authorized` cuando ARCA
 * le da el CAE. Mientras está pendiente, `number` es el número esperado y `attemptStartedAt` la hora del
 * último pedido a ARCA: si el proceso se corta después de que ARCA autorizó, el próximo intento busca ese
 * número y lo adopta en vez de pedir otro. Cada ambiente (homologación, producción, local) tiene lo suyo: en
 * cada uno, una venta tiene una sola factura y como mucho una nota de crédito pendiente (índices únicos
 * parciales), y un número autorizado no se repite. Son registros fiscales: no se borran (ni con su venta).
 */
export const electronicVouchers = pgTable(
  "electronic_vouchers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    saleId: uuid("sale_id")
      .notNull()
      .references(() => sales.id, { onDelete: "restrict" }),
    kind: text("kind").$type<VoucherKind>().notNull(),
    /** El código de ARCA del comprobante (`CbteTipo`): 11 o 13, según `kind`. */
    voucherType: integer("voucher_type").notNull(),
    environment: text("environment").$type<ArcaEnvironment>().notNull(),
    pointOfSale: integer("point_of_sale").notNull(),
    /** El número autorizado, o el esperado mientras está pendiente (`null` antes del primer intento). */
    number: integer("number"),
    /** Fecha del comprobante (día de Argentina). */
    issuedOn: date("issued_on").notNull(),
    /** El importe en pesos, bruto, en centavos. */
    amountArsMinor: bigint("amount_ars_minor", { mode: "number" }).notNull(),
    serviceFrom: date("service_from").notNull(),
    serviceTo: date("service_to").notNull(),
    /** Vencimiento del pago (`FchVtoPago`): nunca antes de la fecha del comprobante. */
    paymentDue: date("payment_due").notNull(),
    cae: text("cae"),
    caeDueOn: date("cae_due_on"),
    /** La factura que anula una nota de crédito; `null` en una factura. */
    associatedVoucherId: uuid("associated_voucher_id").references((): AnyPgColumn => electronicVouchers.id, {
      onDelete: "restrict",
    }),
    status: text("status").$type<VoucherStatus>().notNull().default("pending"),
    /** Emitida más de 10 días después del cobro, con la fecha del día de emisión. */
    late: boolean("late").notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    /** Por qué quedó pendiente: el motivo de ARCA o el tipo de falla. Nunca secretos ni datos del alumno. */
    lastError: text("last_error"),
    attemptStartedAt: timestamptz("attempt_started_at"),
    /** Desde cuándo el alumno lo ve y lo puede bajar en su portal; `null` si no se le compartió. */
    sharedAt: timestamptz("shared_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("electronic_vouchers_kind_valid", oneOf(t.kind, VOUCHER_KINDS)),
    check("electronic_vouchers_status_valid", oneOf(t.status, VOUCHER_STATUSES)),
    check("electronic_vouchers_environment_valid", oneOf(t.environment, ARCA_ENVIRONMENTS)),
    check(
      "electronic_vouchers_type_matches_kind",
      sql`(${t.kind} = 'invoice' and ${t.voucherType} = ${sql.raw(String(VOUCHER_TYPE_CODES.invoice))})
        or (${t.kind} = 'credit_note' and ${t.voucherType} = ${sql.raw(String(VOUCHER_TYPE_CODES.credit_note))})`,
    ),
    check("electronic_vouchers_amount_positive", sql`${t.amountArsMinor} > 0`),
    check("electronic_vouchers_point_of_sale_positive", sql`${t.pointOfSale} > 0`),
    check("electronic_vouchers_number_positive", sql`${t.number} is null or ${t.number} > 0`),
    check("electronic_vouchers_attempts_not_negative", sql`${t.attempts} >= 0`),
    check("electronic_vouchers_service_period_valid", sql`${t.serviceFrom} <= ${t.serviceTo}`),
    check(
      "electronic_vouchers_authorized_needs_data",
      sql`${t.status} <> 'authorized' or (${t.number} is not null and ${t.cae} is not null and ${t.caeDueOn} is not null)`,
    ),
    check(
      "electronic_vouchers_credit_note_needs_invoice",
      sql`(${t.kind} = 'credit_note') = (${t.associatedVoucherId} is not null)`,
    ),
    // Una venta, una factura (en cada ambiente): ni un aviso repetido, ni un reintento, ni dos procesos a la
    // vez hacen otra. Y una sola nota de crédito pendiente: un doble clic no arma dos.
    uniqueIndex("electronic_vouchers_sale_invoice_unique")
      .on(t.saleId, t.environment)
      .where(sql`${t.kind} = 'invoice'`),
    uniqueIndex("electronic_vouchers_sale_pending_credit_note_unique")
      .on(t.saleId, t.environment)
      .where(sql`${t.kind} = 'credit_note' and ${t.status} = 'pending'`),
    uniqueIndex("electronic_vouchers_authorized_number_unique")
      .on(t.environment, t.pointOfSale, t.voucherType, t.number)
      .where(sql`${t.status} = 'authorized'`),
    index("electronic_vouchers_status_idx").on(t.status),
    index("electronic_vouchers_sale_id_idx").on(t.saleId),
    index("electronic_vouchers_associated_voucher_id_idx").on(t.associatedVoucherId),
  ],
).enableRLS();

/**
 * El ticket de acceso de ARCA (WSAA) de cada ambiente y CUIT, para que todas las instancias del sitio usen
 * el mismo: dura 12 horas y ARCA no da otro enseguida. El token y la firma son secretos: solo viven acá.
 */
export const arcaTickets = pgTable("arca_tickets", {
  key: text("key").primaryKey(),
  token: text("token").notNull(),
  sign: text("sign").notNull(),
  expiresAt: timestamptz("expires_at").notNull(),
}).enableRLS();

/**
 * El turno de emisión: una sola fila. Quien emite lo toma (`holder`) hasta `expiresAt` y lo suelta al
 * terminar; si se corta, vence solo. Así las emisiones van de a una sin una transacción larga.
 */
export const invoicingTurn = pgTable("invoicing_turn", {
  id: text("id").primaryKey(),
  holder: text("holder"),
  expiresAt: timestamptz("expires_at"),
}).enableRLS();

export type Customer = typeof customers.$inferSelect;
export type NewCustomer = typeof customers.$inferInsert;
export type Sale = typeof sales.$inferSelect;
export type NewSale = typeof sales.$inferInsert;
export type InterestEvent = typeof interestEvents.$inferSelect;
export type NewInterestEvent = typeof interestEvents.$inferInsert;
