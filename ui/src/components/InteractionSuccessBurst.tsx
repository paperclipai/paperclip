import type { CSSProperties, ComponentType } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

const CELEBRATION_SPARK_ANGLES = [0, 60, 120, 180, 240, 300] as const;

/**
 * Celebratory checkmark with expanding ring and 6 radial micro-sparks.
 * Renders a plain icon at rest or under `prefers-reduced-motion`.
 */
export function InteractionSuccessIcon({
  celebrating,
  icon: FallbackIcon = Check,
  className = "size-4 shrink-0 text-muted-foreground",
  celebratingClassName = "size-4 shrink-0 text-success",
}: {
  celebrating: boolean;
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  className?: string;
  celebratingClassName?: string;
}) {
  if (!celebrating) {
    return <FallbackIcon aria-hidden="true" className={className} />;
  }

  return (
    <span
      className="interaction-celebrate-icon-slot relative inline-flex shrink-0 items-center justify-center"
      data-interaction-celebration-burst="true"
      aria-hidden="true"
    >
      <span className="interaction-celebrate-ring" />
      {CELEBRATION_SPARK_ANGLES.map((angle, index) => (
        <span
          key={angle}
          className="interaction-celebrate-spark"
          data-spark-tone={index % 2 === 0 ? "success" : "interactive"}
          style={{ "--spark-angle": `${angle}deg` } as CSSProperties}
        />
      ))}
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("interaction-celebrate-check", celebratingClassName)}
      >
        <path className="interaction-celebrate-check-path" d="M20 6 9 17l-5-5" />
      </svg>
    </span>
  );
}

/**
 * Contained celebratory wash + diagonal sheen overlay for cards and receipts.
 * Parent must have `position: relative` and `overflow: hidden`.
 */
export function InteractionSuccessOverlay({
  celebrating,
}: {
  celebrating: boolean;
}) {
  if (!celebrating) return null;
  return (
    <span
      className="interaction-celebrate-overlay pointer-events-none absolute inset-0 overflow-hidden"
      data-interaction-celebration-overlay="true"
      aria-hidden="true"
    >
      <span className="interaction-celebrate-wash" />
      <span className="interaction-celebrate-sheen" />
    </span>
  );
}
