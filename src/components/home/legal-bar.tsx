import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/routing";

/** Los dos botones que exige la norma, con el nombre que ella les da en los tres idiomas. */
const BUTTONS = [
  { key: "withdrawal", path: "arrepentimiento" },
  { key: "cancellation", path: "baja" },
] as const;

/**
 * La barra fina de arriba de cada página pública: los dos botones de consumo, a la vista sin bajar.
 * Es del color del escenario, con una línea dorada abajo que la separa del encabezado, y sus links
 * son texto en mayúsculas del tamaño de un aviso: se leen sin competir con la marca. Los links son
 * comunes (`<a>`): son dos páginas fijas de cada idioma y no hace falta más.
 */
export async function LegalBar({ locale }: { locale: Locale }) {
  const t = await getTranslations({ locale, namespace: "Footer" });

  return (
    <div className="stage border-b border-gold/60">
      <nav
        aria-label={t("consumerLinks")}
        className="mx-auto flex max-w-wrap items-center justify-center gap-x-6 px-gutter min-[640px]:justify-end"
      >
        <ul className="m-0 flex min-h-8 list-none flex-wrap items-center justify-center gap-x-5 p-0 min-[640px]:gap-x-8">
          {BUTTONS.map(({ key, path }) => (
            <li key={key}>
              <a
                href={`/${locale}/${path}`}
                className="inline-block py-1.5 text-[.72rem] leading-tight font-bold tracking-[.04em] text-on-stage no-underline hover:text-gold min-[640px]:text-[.78rem]"
              >
                {t(key)}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}
