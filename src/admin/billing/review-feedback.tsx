"use client";

import { useRouter } from "next/navigation";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PanelOutcome } from "@/admin/billing/voucher-actions";
import { Notice } from "@/admin/ui/notice";
import { useHydrated } from "@/admin/ui/use-hydrated";
import { Button } from "@/components/ui/button";

// El aviso de lo que hizo una acción del panel sobre los comprobantes (emitir, reintentar, compartir). Cada sección
// con botones de acción lleva su `FeedbackProvider`: corre la acción, muestra el aviso que devuelve y vuelve a
// pedirle a la página sus datos (`router.refresh`) para que la fila que ya se resolvió salga de la lista. Mientras
// una acción corre (o la página todavía no está lista) los botones están apagados: un doble clic no manda dos pedidos
// (y el servidor tampoco emitiría dos: ver `voucher-actions.ts`).

const UNEXPECTED: PanelOutcome = {
  tone: "error",
  message: "No pudimos completarlo. Probá de nuevo en unos minutos.",
};

interface FeedbackContextValue {
  /** Corre la acción y muestra su aviso; devuelve lo que contestó (para los errores de un campo). */
  run: (action: () => Promise<PanelOutcome>) => Promise<PanelOutcome>;
  /** No se puede tocar nada: la página no está lista o hay una acción en curso. */
  isBusy: boolean;
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null);

export function useFeedback(): FeedbackContextValue {
  const value = use(FeedbackContext);
  if (value === null) throw new Error("useFeedback va dentro de un FeedbackProvider.");
  return value;
}

/**
 * Envuelve una sección con botones de acción: el aviso va arriba, pegado a la pantalla mientras se recorre la lista.
 * La región del aviso está en la página desde el principio (una región que aparece con el texto ya hecho no se
 * anuncia). Cuando una acción termina, el foco pasa al aviso: la fila que se resolvió desaparece y el foco no
 * puede quedar en el aire; si el problema es el campo de un formulario, el formulario se lo queda.
 */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [outcome, setOutcome] = useState<PanelOutcome | null>(null);
  const [running, setRunning] = useState(false);
  const noticeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (outcome !== null && outcome.fieldErrors === undefined) noticeRef.current?.focus();
  }, [outcome]);

  const run = useCallback(
    async (action: () => Promise<PanelOutcome>): Promise<PanelOutcome> => {
      setRunning(true);
      let result: PanelOutcome;
      try {
        result = await action();
      } catch {
        result = UNEXPECTED;
      }
      setOutcome(result);
      setRunning(false);
      router.refresh();
      return result;
    },
    [router],
  );
  const value = useMemo(() => ({ run, isBusy: !hydrated || running }), [run, hydrated, running]);

  return (
    <FeedbackContext value={value}>
      <div aria-live="polite" aria-atomic="true" className="sticky top-3 z-20">
        {outcome ? (
          <div ref={noticeRef} tabIndex={-1} className="mb-4">
            <Notice tone={outcome.tone} className="flex flex-wrap items-center justify-between gap-3 border-2">
              <span data-testid="review-feedback">{outcome.message}</span>
              <Button type="button" variant="ink-outline" size="sm" onClick={() => setOutcome(null)}>
                Cerrar aviso
              </Button>
            </Notice>
          </div>
        ) : null}
      </div>
      {children}
    </FeedbackContext>
  );
}
