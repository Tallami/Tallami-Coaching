// El aviso de los 120 días: un email al alumno de una compra que sigue sin usar, que lo invita a escribir por el
// chat del portal y le recuerda que a los 150 días se le devuelve todo. Lo manda la tarea diaria (`daily.ts`).
//
// Va al email de la cuenta del portal vinculada al alumno, en el idioma de esa cuenta, y una sola vez por venta:
// antes de mandarlo se anota en la venta (`unused_reminder_sent_at`), con un `update` que solo toca una compra que
// sigue sin usar y sin aviso, así dos corridas a la vez mandan uno solo. Si el email no sale, o algo se rompe
// después de anotarlo, la marca se saca y el día siguiente se vuelve a intentar. Sin cuenta o sin email no se
// manda ni se marca: si después aparece un email (antes de los 150 días), el aviso sale.
//
// Como todo email al público: sin el CUIT, el domicilio ni el email de Tallami, y sin mencionar la factura.
// Nunca tira: los errores van al log con su tipo y el id interno de la venta, nunca con datos del alumno.

import { and, eq, isNull } from "drizzle-orm";
import { createTranslator } from "next-intl";
import type { Db } from "@/db/client";
import { sales } from "@/db/schema";
import { sendPublicEmail, type EmailDeps, type EmailMessage } from "@/email/send";
import type { Locale } from "@/i18n/routing";
import { errorName } from "@/lib/error-name";
import { SITE_URL } from "@/lib/site-url";
import { accountForCustomer, type PortalAccount } from "@/portal/accounts";
import { formatPortalDay } from "@/portal/format";
import en from "../../messages/en.json" with { type: "json" };
import es from "../../messages/es.json" with { type: "json" };
import pt from "../../messages/pt.json" with { type: "json" };
import { UNUSED_REFUND_DAYS, isUnusedPurchase, listPurchasesToRemind, type UnusedPurchase } from "./unused";

const CATALOGS: Record<Locale, typeof es> = { es, pt, en };

/** El email del aviso, en el idioma de la cuenta, con el link a sus mensajes con Tallami. */
function unusedReminderEmail(account: PortalAccount, to: string, purchase: UnusedPurchase): EmailMessage {
  const { locale } = account;
  const t = createTranslator({ locale, messages: CATALOGS[locale] });
  const service = t(`Portal.items.${purchase.item}`);
  return {
    to,
    subject: t("Emails.unused.subject", { service }),
    text: [
      t("Emails.unused.greeting", { name: account.displayName }),
      "",
      t("Emails.unused.pending", { service, date: formatPortalDay(purchase.paidOn, locale) }),
      t("Emails.unused.chat", { url: `${SITE_URL}/${locale}/portal/mensajes` }),
      "",
      t("Emails.unused.refund", { days: UNUSED_REFUND_DAYS }),
      "",
      t("Emails.unused.signature"),
    ].join("\n"),
  };
}

/** Anota el aviso en la venta si sigue sin usar y sin aviso. `true` si lo anotó esta llamada. */
async function claimReminder(db: Db, saleId: string, now: Date): Promise<boolean> {
  const claimed = await db
    .update(sales)
    .set({ unusedReminderSentAt: now })
    .where(and(eq(sales.id, saleId), isNull(sales.unusedReminderSentAt), isUnusedPurchase()))
    .returning({ id: sales.id });
  return claimed.length > 0;
}

/** Saca la marca que puso esta corrida (y solo esa): el email no salió y mañana se vuelve a intentar. */
async function releaseReminder(db: Db, saleId: string, claimedAt: Date): Promise<void> {
  await db
    .update(sales)
    .set({ unusedReminderSentAt: null })
    .where(and(eq(sales.id, saleId), eq(sales.unusedReminderSentAt, claimedAt)));
}

/** Arma y manda el aviso ya anotado; si no salió, por lo que sea, saca la marca. `true` si salió. */
async function sendClaimed(
  db: Db,
  account: PortalAccount & { email: string },
  purchase: UnusedPurchase,
  now: Date,
  deps: EmailDeps,
): Promise<boolean> {
  let sent = false;
  try {
    sent = await sendPublicEmail(unusedReminderEmail(account, account.email, purchase), deps);
    return sent;
  } finally {
    if (!sent) await releaseReminder(db, purchase.saleId, now);
  }
}

/** Avisa de una compra sin usar, una sola vez. `true` si el email salió. Nunca tira. */
async function remindOnce(db: Db, purchase: UnusedPurchase, now: Date, deps: EmailDeps): Promise<boolean> {
  try {
    const account = await accountForCustomer(db, purchase.customerId);
    if (!account?.email) return false;
    if (!(await claimReminder(db, purchase.saleId, now))) return false;
    return await sendClaimed(db, { ...account, email: account.email }, purchase, now, deps);
  } catch (error) {
    console.error(`[tarea diaria] no se pudo avisar de la compra sin usar ${purchase.saleId} (${errorName(error)}).`);
    return false;
  }
}

/**
 * Manda el aviso de las compras que llegaron a los 120 días sin usar y todavía no lo tienen. A las de 150 días o
 * más ya no se les avisa: le toca a Tallami devolverlas. Devuelve cuántos emails salieron. Nunca tira.
 */
export async function remindUnusedPurchases(db: Db, now: Date, deps: EmailDeps = {}): Promise<number> {
  let purchases: UnusedPurchase[];
  try {
    purchases = await listPurchasesToRemind(db, now);
  } catch (error) {
    console.error(`[tarea diaria] no se pudieron leer las compras sin usar (${errorName(error)}).`);
    return 0;
  }
  let sent = 0;
  for (const purchase of purchases) {
    if (await remindOnce(db, purchase, now, deps)) sent += 1;
  }
  return sent;
}
