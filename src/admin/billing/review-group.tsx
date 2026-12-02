import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface ReviewGroupProps {
  /** Distingue el `id` del grupo y el de su título; único en la página. */
  id: string;
  title: string;
  /** Cuántas cosas hay para revisar en el grupo. */
  count?: number;
  /** Qué es y qué hacer con lo que hay en el grupo. */
  description?: ReactNode;
  testId?: string;
  className?: string;
  children: ReactNode;
}

/** Un grupo de "Para revisar": título con su cantidad, qué significa y la lista. Va separado de los otros por un filo de tinta. */
export function ReviewGroup({ id, title, count, description, testId, className, children }: ReviewGroupProps) {
  const titleId = `${id}-title`;
  return (
    <section
      id={id}
      aria-labelledby={titleId}
      data-testid={testId}
      className={cn("min-w-0 border-t-2 border-ink pt-5 [&:not(:first-child)]:mt-6", className)}
    >
      <h3 id={titleId} className="flex flex-wrap items-baseline gap-x-3 text-[1.25rem] leading-tight font-extrabold [font-stretch:75%]">
        {title}
        {count === undefined ? null : (
          <span className="rounded-[4px] bg-gold px-2 py-0.5 text-[0.9375rem] tabular-nums text-stage [font-stretch:100%]">
            {count}
          </span>
        )}
      </h3>
      {description ? <p className="mt-1 max-w-prose text-[0.9375rem] text-ink-2">{description}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}
