import type { CSSProperties, ComponentType } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

interface CelebrationSpark {
  angle: number;
  distance: number;
  delayMs: number;
  shape: "dot" | "ray";
  tone: "success" | "interactive";
}

const CELEBRATION_SPARKS: readonly CelebrationSpark[] = [
  { angle: 15, distance: 17, delayMs: 0, shape: "ray", tone: "success" },
  { angle: 60, distance: 14, delayMs: 30, shape: "dot", tone: "interactive" },
  { angle: 105, distance: 18, delayMs: 10, shape: "ray", tone: "success" },
  { angle: 150, distance: 14, delayMs: 35, shape: "dot", tone: "success" },
  { angle: 195, distance: 17, delayMs: 15, shape: "ray", tone: "interactive" },
  { angle: 240, distance: 14, delayMs: 25, shape: "dot", tone: "success" },
  { angle: 285, distance: 18, delayMs: 5, shape: "ray", tone: "success" },
  { angle: 330, distance: 14, delayMs: 30, shape: "dot", tone: "interactive" },
] as const;

/**
 * Celebratory checkmark with spring-pop badge, expanding ring, and crisp
 * staggered radial micro-particles (no shimmer/sheen).
 * Renders a plain icon at rest or under `prefers-reduced-motion`.
 */
export function InteractionSuccessIcon({
  celebrating,
  icon: FallbackIcon = Check,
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
  if (!celebrating) {
    return <FallbackIcon aria-hidden="true" className={className} />;
  }

  const checkSvg = (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={variant === "badge" ? "2.8" : "2.4"}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(
        "interaction-celebrate-check",
        variant === "badge" ? "size-3 shrink-0 text-background" : celebratingClassName,
      )}
    >
      <path className="interaction-celebrate-check-path" d="M20 6 9 17l-5-5" />
    </svg>
  );

  return (
    <span
      className="interaction-celebrate-icon-slot relative inline-flex shrink-0 items-center justify-center"
      data-interaction-celebration-burst="true"
      data-celebration-variant={variant}
      aria-hidden="true"
    >
      <span className="interaction-celebrate-ring" />
      {CELEBRATION_SPARKS.map((spark) => (
        <span
          key={spark.angle}
          className="interaction-celebrate-spark"
          data-spark-shape={spark.shape}
          data-spark-tone={spark.tone}
          style={
            {
              "--spark-angle": `${spark.angle}deg`,
              "--spark-distance": `${spark.distance}px`,
              "--spark-delay": `${spark.delayMs}ms`,
            } as CSSProperties
          }
        />
      ))}
      {variant === "badge" ? (
        <span className="interaction-celebrate-badge inline-flex size-5 items-center justify-center rounded-full bg-success text-background">
          {checkSvg}
        </span>
      ) : (
        checkSvg
      )}
    </span>
  );
}
