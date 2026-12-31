import type { ComponentType } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

interface CelebrationSpark {
  index: number;
  shape: "dot" | "ray";
  tone: "success" | "interactive";
}

const CELEBRATION_SPARKS: readonly CelebrationSpark[] = [
  { index: 0, shape: "ray", tone: "success" },
  { index: 1, shape: "dot", tone: "interactive" },
  { index: 2, shape: "ray", tone: "success" },
  { index: 3, shape: "dot", tone: "success" },
  { index: 4, shape: "ray", tone: "interactive" },
  { index: 5, shape: "dot", tone: "success" },
  { index: 6, shape: "ray", tone: "success" },
  { index: 7, shape: "dot", tone: "interactive" },
] as const;

/**
 * Celebratory checkmark with spring-pop badge, expanding ring, and crisp
 * staggered radial micro-particles (no shimmer/sheen).
 *
 * The badge variant is a receipt icon. It keeps one slot size and ends on the
 * same check in the resting colour, so the text beside it does not move and the
 * check does not blink out. An `icon` other than the check (a declined request,
 * say) rests in the same slot.
 */
export function InteractionSuccessIcon({
  celebrating,
  icon: RestingIcon = Check,
  variant = "badge",
  className = "size-4 shrink-0 text-muted-foreground",
  celebratingClassName = "size-4 shrink-0 text-success",
}: {
  celebrating: boolean;
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  variant?: "badge" | "inline";
  className?: string;
  celebratingClassName?: string;
}) {
  const badge = variant === "badge";
  if (!celebrating && !badge) {
    return <RestingIcon aria-hidden="true" className={className} />;
  }

  const checkSvg = (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={!celebrating ? "2" : badge ? "2.8" : "2.4"}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(
        celebrating && "interaction-celebrate-check",
        badge && "interaction-success-check",
        !badge ? celebratingClassName : celebrating ? "size-3 shrink-0 text-background" : className,
      )}
    >
      <path className={celebrating ? "interaction-celebrate-check-path" : undefined} d="M20 6 9 17l-5-5" />
    </svg>
  );

  return (
    <span
      className={cn(
        "interaction-celebrate-icon-slot relative inline-flex shrink-0 items-center justify-center",
        badge && "size-5",
      )}
      data-interaction-celebration-burst={celebrating ? "true" : undefined}
      data-celebration-variant={variant}
      aria-hidden="true"
    >
      {celebrating ? <span className="interaction-celebrate-ring" /> : null}
      {celebrating ? CELEBRATION_SPARKS.map((spark) => (
        <span
          key={spark.index}
          className="interaction-celebrate-spark"
          data-spark-index={spark.index}
          data-spark-shape={spark.shape}
          data-spark-tone={spark.tone}
        />
      )) : null}
      {badge ? (
        <span
          key="badge"
          className={cn(
            "interaction-success-badge inline-flex size-5 items-center justify-center rounded-full",
            celebrating && "interaction-celebrate-badge bg-success",
          )}
        >
          {celebrating || RestingIcon === Check ? checkSvg : <RestingIcon aria-hidden="true" className={className} />}
        </span>
      ) : (
        checkSvg
      )}
    </span>
  );
}
