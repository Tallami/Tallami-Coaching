import type { ReactNode } from "react";
import { TAX_FREE_LABEL } from "@/content/legal/labels";
import { formatArs, formatUsd } from "@/lib/format";
import type { Locale } from "@/i18n/routing";
import { pesosForUsd } from "@/payments/pricing";

interface PricePairProps {
  priceUsd: number;
  /** Pesos por dólar ("1500.0000"); sin valor se muestran solo los dólares. */
  rate: string | null;
  locale: Locale;
  /** Clase de cada precio: el de pesos y el de dólares miden igual. */
  className?: string;
  /** Aclaración junto al precio en dólares: "por equipo, toda la temporada". */
  unit?: ReactNode;
}

/**
 * El precio en dólares y, debajo, el mismo en pesos con el mismo tamaño. Debajo de los pesos, en
 * letra más chica, el aviso legal con el mismo monto (una Factura C no suma IVA): solo donde hay pesos.
 */
export function PricePair({ priceUsd, rate, locale, className, unit }: PricePairProps) {
  return (
    <span className="ml-auto flex flex-col items-end gap-1">
      <span className={className} data-testid="price">
        {formatUsd(priceUsd, locale)}
        {unit ? (
          <>
            {" "}
            <small>{unit}</small>
          </>
        ) : null}
      </span>
      {rate ? <PesosWithNote className={className} amount={formatArs(pesosForUsd(priceUsd * 100, rate), locale)} /> : null}
    </span>
  );
}

function PesosWithNote({ className, amount }: { className?: string; amount: string }) {
  return (
    <>
      <span className={className} data-testid="price-ars">
        {amount}
      </span>
      <span
        data-testid="price-no-taxes"
        className="max-w-[26ch] text-right text-[.68rem] leading-tight font-semibold tracking-[.02em] tabular-nums"
      >
        {TAX_FREE_LABEL} {amount}
      </span>
    </>
  );
}
