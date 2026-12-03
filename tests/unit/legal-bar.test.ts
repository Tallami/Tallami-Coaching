import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { LegalBar } from "@/components/home/legal-bar";
import { routing } from "@/i18n/routing";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import pt from "../../messages/pt.json";

// La barra fina de arriba de cada página pública: los dos botones que exige la norma, con su nombre
// exacto en los tres idiomas. Que se vea sin bajar, en celular y en pantalla ancha, lo mira el e2e.

const CATALOGS = { es, pt, en } as const;

vi.mock("next-intl/server", async () => {
  const { createTranslator } = await import("next-intl");
  const catalogs = {
    es: (await import("../../messages/es.json")).default,
    pt: (await import("../../messages/pt.json")).default,
    en: (await import("../../messages/en.json")).default,
  };
  return {
    getTranslations: async ({ locale, namespace }: { locale: "es" | "pt" | "en"; namespace: "Footer" }) =>
      createTranslator({ locale, messages: catalogs[locale], namespace }),
  };
});

describe("the bar at the top of every public page", () => {
  test.each(routing.locales)("in %s it has the two buttons with their exact Argentine name, going to their pages", async (locale) => {
    const html = renderToStaticMarkup(await LegalBar({ locale }));

    expect(html).toContain(`<a href="/${locale}/arrepentimiento"`);
    expect(html).toContain(`<a href="/${locale}/baja"`);
    expect(html).toContain(">BOTÓN DE ARREPENTIMIENTO</a>");
    expect(html).toContain(">BOTÓN DE BAJA DE SERVICIO</a>");
    expect(CATALOGS[locale].Footer.withdrawal).toBe("BOTÓN DE ARREPENTIMIENTO");
  });

  test("is a navigation with its own name, so it is not mistaken for the main menu", async () => {
    const html = renderToStaticMarkup(await LegalBar({ locale: "es" }));

    expect(html).toContain(`<nav aria-label="${es.Footer.consumerLinks}"`);
    expect(html.indexOf("arrepentimiento")).toBeLessThan(html.indexOf("baja"));
  });
});
