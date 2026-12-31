import { uiRefresh } from "@/lib/ui-refresh";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface ColorSwatchProps {
  color: string | null;
  label: string;
  selected: boolean;
  onSelect: () => void;
  variant: "project" | "skill" | "folder";
  title?: string;
  children?: ReactNode;
}

export function ColorSwatch({ color, label, selected, onSelect, variant, title, children }: ColorSwatchProps) {
  const compact = variant === "project";
  const ring = "ring-2 ring-ring ring-offset-2 ring-offset-background";
  if (!uiRefresh) {
    return (
      <button
        type="button"
        aria-label={label}
        title={title}
        onClick={onSelect}
        className={cn(
          compact
            ? "h-6 w-6 cursor-pointer transition-(--tp-transform-box-shadow) duration-150 hover:scale-110"
            : "h-7 w-7 rounded-md border border-border",
          compact && color && !selected && "rounded-md hover:ring-2 hover:ring-foreground/30",
          compact && selected && "rounded-md ring-2 ring-foreground ring-offset-1 ring-offset-background",
          variant === "folder" && selected && ring,
          variant === "skill" && selected && "border-foreground",
        )}
        style={{ backgroundColor: color ?? undefined }}
      >
        {children}
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      title={title}
      onClick={onSelect}
      className={cn(
        "group grid cursor-pointer place-items-center rounded-md pointer-coarse:size-11",
        compact ? "size-6" : "size-7",
      )}
    >
      <span
        className={cn(
          "grid place-items-center rounded-md transition-(--tp-transform-box-shadow) duration-150 motion-safe:group-hover:scale-110",
          compact ? "size-6" : "size-7",
          color && "border border-border",
          selected && ring,
        )}
        style={{ backgroundColor: color ?? undefined }}
      >
        {children}
      </span>
    </button>
  );
}
