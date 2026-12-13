import { Ban, Check } from "lucide-react";
import { ASANA_LABEL_SWATCHES, type AsanaLabelSwatchId } from "@paperclipai/shared";
import { cn } from "../../lib/utils";

export function AsanaLabelSwatchPicker({
  value,
  onChange,
  targetLabel,
  scopeHint,
}: {
  value: AsanaLabelSwatchId;
  onChange: (next: AsanaLabelSwatchId) => void;
  targetLabel?: string;
  scopeHint?: string;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="asana-swatch-picker">
      {targetLabel ? (
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-foreground">
            Color for <span className="font-mono">{targetLabel}</span>
          </span>
          {scopeHint ? (
            <span className="shrink-0 text-xs text-muted-foreground">{scopeHint}</span>
          ) : null}
        </div>
      ) : null}

      <div
        role="radiogroup"
        aria-label={targetLabel ? `Color for ${targetLabel}` : "Label color"}
        className="grid grid-cols-8 gap-1.5"
      >
        {ASANA_LABEL_SWATCHES.map((swatch) => {
          const selected = value === swatch.id;
          return (
            <button
              key={swatch.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={swatch.label}
              title={swatch.label}
              data-label-swatch={swatch.id}
              onClick={() => onChange(swatch.id)}
              className={cn(
                "unified-label-dot relative flex h-5 w-5 items-center justify-center rounded-sm transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
                selected && "ring-2 ring-foreground ring-offset-1 ring-offset-popover",
              )}
            >
              {selected ? (
                <Check
                  className="h-3 w-3 text-primary-foreground drop-shadow-xs"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => onChange("none")}
        aria-pressed={value === "none"}
        className={cn(
          "flex items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground",
          value === "none" && "bg-accent/50 font-medium text-foreground",
        )}
      >
        <Ban className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>No color (neutral)</span>
        {value === "none" ? (
          <Check className="ml-auto h-3 w-3 shrink-0" aria-hidden="true" />
        ) : null}
      </button>
    </div>
  );
}
