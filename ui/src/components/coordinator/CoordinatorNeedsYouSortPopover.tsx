import { ArrowUpDown, Check } from "lucide-react";
import { getAttentionSortOptions, type AttentionSortOrder } from "@/lib/attention";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface CoordinatorNeedsYouSortPopoverProps {
  sortOrder: AttentionSortOrder;
  onSortOrderChange: (next: AttentionSortOrder) => void;
  prioritizationActive: boolean;
  onResetPrioritization?: () => void;
  resettingPrioritization?: boolean;
}

export function CoordinatorNeedsYouSortPopover({
  sortOrder,
  onSortOrderChange,
  prioritizationActive,
  onResetPrioritization,
  resettingPrioritization = false,
}: CoordinatorNeedsYouSortPopoverProps) {
  const sortOptions = getAttentionSortOptions(prioritizationActive);
  const activeLabel = sortOptions.find(([value]) => value === sortOrder)?.[1] ?? "Newest first";
  const defaultSort: AttentionSortOrder = prioritizationActive ? "priority" : "newest";
  const isCustomSort = sortOrder !== defaultSort;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="design-toolbar-button design-toolbar-icon"
          title={`Sort: ${activeLabel}`}
          aria-label={`Sort decisions: ${activeLabel}`}
          data-active={isCustomSort || undefined}
          data-decisions-sort-trigger=""
        >
          <ArrowUpDown className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-label="Sort" className="w-52 p-2">
        <div className="space-y-0.5">
          {sortOptions.map(([value, label]) => {
            const isSelected = sortOrder === value;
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
                onClick={() => onSortOrderChange(value)}
              >
                <span>{label}</span>
                {isSelected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
        {prioritizationActive && onResetPrioritization ? (
          <div className="mt-2 border-t border-border pt-2">
            <button
              type="button"
              disabled={resettingPrioritization}
              className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              onClick={onResetPrioritization}
            >
              {resettingPrioritization ? "Resetting priorities…" : "Reset learned priorities"}
            </button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
