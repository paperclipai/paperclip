import { cn } from "@/lib/utils";

/**
 * FBOS lockup: a typographic wordmark with the full product name beneath it.
 * Colour comes from the FBOS token tier (navy / gold / accent) so the mark
 * follows the theme instead of carrying literals.
 */
export function FbosLogo({
  className,
  showFullName = true,
  showMark = true,
}: {
  className?: string;
  showFullName?: boolean;
  showMark?: boolean;
}) {
  return (
    <span className={cn("flex min-w-0 items-center gap-2.5", className)}>
      {showMark ? (
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-md bg-fbos-navy text-fbos-on-navy shadow-sm ring-1 ring-fbos-navy-border"
        >
          <span className="text-xs font-bold tracking-tight">FB</span>
        </span>
      ) : null}
      <span className="min-w-0 leading-tight">
        <span className="block text-sm font-semibold tracking-widest text-foreground">FBOS</span>
        {showFullName ? (
          <span className="block text-xs font-medium uppercase leading-snug tracking-wide text-muted-foreground">
            Future Business Operating System
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** Gold "executive" marker used to distinguish the executive office from staff. */
export function FbosExecutiveMark({ label = "Executive" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-sm border border-fbos-gold-border bg-fbos-gold-soft px-1.5 py-0.5 text-xs font-medium text-fbos-gold-foreground">
      {label}
    </span>
  );
}
