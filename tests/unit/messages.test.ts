import { createTranslator } from "next-intl";
import { describe, expect, test } from "vitest";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import pt from "../../messages/pt.json";

type Messages = { [key: string]: string | Messages };

function flattenMessages(messages: Messages, prefix = ""): [string, unknown][] {
  return Object.entries(messages).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "object" && value !== null
      ? flattenMessages(value, path)
      : [[path, value] as [string, unknown]];
  });
}

function flattenKeys(messages: Messages): string[] {
  return flattenMessages(messages)
    .map(([path]) => path)
    .sort();
}

/**
 * Nombres de los argumentos ICU de un mensaje: `{count}` y también
 * `{count, plural, ...}`. Ignora el texto de las ramas (`one {# item}`).
 */
function placeholderNames(message: string): string[] {
  const names = new Set<string>();
  for (const match of message.matchAll(/\{\s*([A-Za-z_]\w*)\s*(?=[,}])/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

function placeholdersByKey(messages: Messages): Map<string, string[]> {
  return new Map(
    flattenMessages(messages).map(([path, value]) => [
      path,
      placeholderNames(String(value)),
    ]),
  );
}

const catalogs: [string, Messages][] = [
  ["es", es],
  ["pt", pt],
  ["en", en],
];

describe("messages", () => {
  test("pt and en define exactly the same message keys as es", () => {
    expect(flattenKeys(pt)).toEqual(flattenKeys(es));
    expect(flattenKeys(en)).toEqual(flattenKeys(es));
  });

  test("pt and en use the same ICU placeholders as es for every key", () => {
    const spanish = placeholdersByKey(es);

    for (const [locale, messages] of [
      ["pt", pt],
      ["en", en],
    ] as const) {
      const translated = placeholdersByKey(messages);
      for (const [path, names] of spanish) {
        expect(translated.get(path), `${locale}: ${path}`).toEqual(names);
      }
    }
  });

  test("home messages declare the ICU arguments the page passes", () => {
    const spanish = placeholdersByKey(es);

    expect(spanish.get("Metadata.description")).toEqual(["count"]);
    expect(spanish.get("Hero.title")).toEqual(["count"]);
    expect(spanish.get("Services.pro.unit")).toEqual([]);
    // La respuesta de Temporada Pro ya no lleva el precio: se entra por aplicación y el monto se acuerda.
    expect(spanish.get("Faq.items.pro.answer")).toEqual([]);
    expect(spanish.get("Footer.legal")).toEqual(["year"]);
    expect(spanish.get("Reviews.cardLabel")).toEqual(["name"]);
  });

  test("Reviews title and nav link are the same word in every language", () => {
    for (const [, messages] of catalogs) {
      expect(messages).toMatchObject({
        Reviews: { title: "Reviews" },
        Header: { reviews: "Reviews" },
      });
    }
  });

  test.each(catalogs)("no message says freelance in %s", (_locale, messages) => {
    for (const [path, value] of flattenMessages(messages)) {
      expect(String(value), path).not.toMatch(/freelanc/i);
    }
  });

  test.each(catalogs)(
    "no message keeps the hero counters, Academia or monthly unit in %s",
    (_locale, messages) => {
      const paths = flattenMessages(messages).map(([path]) => path);

      expect(paths).not.toContain("Hero.summaryLabel");
      expect(paths).not.toContain("Hero.titlesLabel");
      expect(paths).not.toContain("Hero.firstPlacesLabel");
      expect(paths).not.toContain("Services.items.academy.name");
      expect(paths).not.toContain("Services.units.perMonth");
    },
  );

  test.each(catalogs)("no price is written in %s messages", (_locale, messages) => {
    for (const [path, value] of flattenMessages(messages)) {
      expect(String(value), path).not.toMatch(/USD\s*\d|\$\s*\d/);
    }
  });

  /**
   * Lo que la web prometía antes de cobrar con Mercado Pago y ya no hace: Pix y cripto
   * llegan más adelante, y no hay rol en Discord ni link para agendar (se coordina por mensaje).
   */
  const RETIRED_PROMISES = {
    es: /\bPix\b|\bcripto\b|rol en Discord|link que te llega|link para elegir/i,
    pt: /\bPix\b|\bcripto\b|cargo no Discord|link que chega|link para escolher/i,
    en: /\bPix\b|\bcrypto\b|role on Discord|link you receive|link to pick/i,
  } as const;

  test.each(catalogs)("no message in %s promises Pix, crypto, a Discord role or a booking link", (locale, messages) => {
    for (const [path, value] of flattenMessages(messages)) {
      expect(String(value), path).not.toMatch(RETIRED_PROMISES[locale as keyof typeof RETIRED_PROMISES]);
    }
  });

  test("the FAQ has the thirteen questions of the design, in every language", () => {
    for (const [locale, messages] of catalogs) {
      expect(Object.keys((messages.Faq as Messages).items as Messages), locale).toHaveLength(13);
    }
  });

  test("the footer names the three legal pages in every language", () => {
    for (const [locale, messages] of catalogs) {
      const footer = messages.Footer as Messages;
      for (const key of ["terms", "refunds", "privacy"]) {
        expect(typeof footer[key], `${locale}: Footer.${key}`).toBe("string");
      }
    }
  });

  test.each(catalogs)("the card of the messages in %s counts the unread ones with a plural that has its own text for none", (locale, messages) => {
    const unread = ((messages.Chat as Messages).card as Messages).unread as string;
    const t = createTranslator({ locale: locale as "es" | "pt" | "en", messages: { unread } });

    expect(unread).toMatch(/\{count, plural,/);
    expect(t("unread", { count: 0 })).not.toMatch(/\d/);
    expect(t("unread", { count: 1 })).toMatch(/^1 /);
    expect(t("unread", { count: 3 })).toMatch(/^3 /);
    expect(t("unread", { count: 3 })).not.toBe(t("unread", { count: 1 }).replace("1", "3"));
  });

  test("the card of the messages says it the way the design asks, in Spanish", () => {
    const t = createTranslator({ locale: "es", messages: es, namespace: "Chat.card" });

    expect(t("title")).toBe("Mensajes con Tallami");
    expect(t("unread", { count: 0 })).toBe("Sin mensajes nuevos");
    expect(t("unread", { count: 1 })).toBe("1 mensaje sin leer");
    expect(t("unread", { count: 4 })).toBe("4 mensajes sin leer");
  });

  test("the messages page keeps the same ICU arguments the page passes", () => {
    const spanish = placeholdersByKey(es);

    expect(spanish.get("Chat.compose.errors.invalid")).toEqual(["max"]);
    expect(spanish.get("Chat.card.unread")).toEqual(["count"]);
  });

  test.each(catalogs)("no message of the chat in %s carries an email address or a tax id", (_locale, messages) => {
    for (const [path, value] of flattenMessages(messages.Chat as Messages)) {
      expect(String(value), path).not.toMatch(/@|CUIT|\d{2}-\d{8}-\d/);
    }
  });

  test.each(catalogs)("no message is empty in %s", (_locale, messages) => {
    const leaves = flattenMessages(messages);

    expect(leaves.length).toBeGreaterThan(0);
    for (const [path, value] of leaves) {
      expect(typeof value, path).toBe("string");
      expect((value as string).trim().length, path).toBeGreaterThan(0);
    }
  });
});

describe("the portal chat in the site texts", () => {
  test.each(catalogs)("the purchase email in %s links the messages with the url", (_locale, messages) => {
    const chat = flattenMessages(messages).find(([path]) => path === "Emails.purchase.chat")?.[1];
    expect(String(chat)).toContain("{url}");
  });
});

describe("the notices of the site (consumer law, no extra steps for the buyer)", () => {
  const WITHDRAWAL_LINE = {
    es: "Tenés 10 días para arrepentirte y te devuelvo todo, salvo que ya hayas usado el servicio: el análisis o el plan ya está en tu portal, o la sesión en vivo ya empezó.",
    pt: "Você tem 10 dias para se arrepender e eu devolvo tudo, exceto se você já tiver usado o serviço: a análise ou o plano já está no seu portal, ou a sessão ao vivo já começou.",
    en: "You have 10 days to change your mind and I refund everything, unless you have already used the service: the analysis or the plan is already in your portal, or the live session has already started.",
  } as const;
  const EPIC_NOTICE_ES =
    "Tallami Coaching es un servicio independiente de coaching. No está afiliado, patrocinado, respaldado ni aprobado por Epic Games, Inc. Fortnite es una marca de Epic Games, Inc. y se menciona solo para indicar el juego sobre el que trata el coaching. Las imágenes y contenidos del juego pertenecen a Epic Games, Inc.";

  function at(messages: Messages, path: string): string {
    return String(flattenMessages(messages).find(([key]) => key === path)?.[1]);
  }

  test.each(catalogs)("the pay line and the purchase email in %s say the ten days to change your mind", (locale, messages) => {
    const line = WITHDRAWAL_LINE[locale as keyof typeof WITHDRAWAL_LINE];

    expect(at(messages, "Checkout.form.withdrawal")).toBe(line);
    expect(at(messages, "Emails.purchase.refund")).toBe(line);
  });

  test.each(catalogs)("no message in %s has the adult checkbox or its error, and none says an adult has to pay", (_locale, messages) => {
    const paths = flattenMessages(messages).map(([path]) => path);

    expect(paths).not.toContain("Checkout.form.adult");
    expect(paths).not.toContain("Checkout.errors.adult");
    expect(at(messages, "Services.minors")).not.toMatch(/adulto|adult/i);
    expect(at(messages, "Faq.items.minors.answer")).not.toMatch(/adulto|adult/i);
  });

  test("minors can train with the permission of their parents, in every language", () => {
    expect(at(es, "Services.minors")).toMatch(/permiso de tus padres/);
    expect(at(pt, "Services.minors")).toMatch(/permissão dos seus pais/);
    expect(at(en, "Services.minors")).toMatch(/parents' permission/);
  });

  test.each(catalogs)("paying from another country is by PayPal in %s: home, FAQ and checkout, with no address or link", (_locale, messages) => {
    for (const path of ["Services.payments", "Faq.items.payment.answer", "Checkout.legal.outsideArgentina"]) {
      expect(at(messages, path), path).toMatch(/PayPal/);
      expect(at(messages, path), path).not.toMatch(/paypal\.|https?:|@/i);
    }
  });

  test("the footer carries the full Epic notice in Spanish, and a translation in pt and en", () => {
    expect(at(es, "Footer.epic")).toBe(EPIC_NOTICE_ES);
    for (const messages of [pt, en]) {
      expect(at(messages, "Footer.epic")).toContain("Epic Games, Inc.");
      expect(at(messages, "Footer.epic")).not.toBe(EPIC_NOTICE_ES);
    }
    expect(at(es, "Footer.legal")).not.toMatch(/Epic/);
  });

  test("the unused purchases and the absences are told in the FAQ without a purchase that expires", () => {
    const withdrawal = at(es, "Faq.items.withdrawal.answer");
    const missed = at(es, "Faq.items.missedSession.answer");

    expect(withdrawal).toMatch(/120 días/);
    expect(withdrawal).toMatch(/150 días/);
    expect(withdrawal).toContain("BOTÓN DE BAJA DE SERVICIO");
    expect(missed).toMatch(/dentro de los 10 días/);
    expect(missed).toMatch(/una vez por compra/);
    for (const messages of [es, pt, en]) {
      expect(at(messages, "Faq.items.withdrawal.answer")).not.toMatch(/vence|expire|venc/i);
    }
  });

  test.each(catalogs)("the contact page names the area in charge in %s", (locale, messages) => {
    expect(at(messages, "SiteRequests.contact.area")).toBe(
      { es: "Atención al cliente de Tallami Coaching", pt: "Atendimento ao cliente da Tallami Coaching", en: "Tallami Coaching customer service" }[locale as "es" | "pt" | "en"],
    );
  });
});
