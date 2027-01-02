import { Check, Layers } from "lucide-react";
import type { NeedsYouGroup } from "@/lib/coordinator-attention";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const GROUP_OPTIONS: ReadonlyArray<{ value: NeedsYouGroup; label: string }> = [
  { value: "none", label: "No grouping" },
  { value: "type", label: "By type" },
  { value: "agent", label: "By agent" },
  { value: "project", label: "By project" },
];

export interface CoordinatorNeedsYouGroupPopoverProps {
  groupBy: NeedsYouGroup;
  onGroupByChange: (next: NeedsYouGroup) => void;
}

export function CoordinatorNeedsYouGroupPopover({
  groupBy,
  onGroupByChange,
}: CoordinatorNeedsYouGroupPopoverProps) {
  const activeLabel = GROUP_OPTIONS.find((option) => option.value === groupBy)?.label ?? "No grouping";
  const isGrouped = groupBy !== "none";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="design-toolbar-button design-toolbar-icon"
          title={`Group: ${activeLabel}`}
          aria-label={`Group decisions: ${activeLabel}`}
          data-active={isGrouped || undefined}
          data-decisions-group-trigger=""
        >
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-label="Group by" className="w-48 p-2">
        <div className="space-y-0.5" data-group-options="three-column">
          {GROUP_OPTIONS.map(({ value, label }) => {
            const isSelected = groupBy === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={isSelected}
                className={cn(
                  "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-sm transition-colors",
                  isSelected
                    ? "bg-selected text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                onClick={() => onGroupByChange(value)}
              >
                <span>{label}</span>
                {isSelected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
