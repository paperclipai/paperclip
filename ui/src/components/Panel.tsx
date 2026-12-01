import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One flat section: a 1px border, radius 12, a plain header row, and its rows
 * split by hairlines. Rational Functionalism has one container, not cards in
 * cards. Rows go in children; give each row `border-t border-border`, or wrap
 * them in a `divide-y` list that starts with a top border.
 */
export function Panel({
  title,
  right,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn("flex min-w-0 flex-col overflow-clip rounded-xl border border-border", className)}>
      {(title || right) && (
        <header className="flex min-h-11 items-center justify-between gap-3 px-4 py-3">
          {title ? <h3 className="text-sm font-semibold text-foreground">{title}</h3> : <span />}
          {right}
        </header>
      )}
      <div className={cn("min-w-0", bodyClassName)}>{children}</div>
    </section>
  );
}

/** A column-header row for a table inside a Panel: 11px caps in ink-3 on the raised surface. */
export const panelColumnHeaderClassName =
  "border-y border-border bg-(--rf-raised) px-4 py-2 text-(length:--text-micro) font-medium uppercase tracking-wider text-(--rf-ink-3)";
