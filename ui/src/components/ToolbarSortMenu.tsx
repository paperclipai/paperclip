import { ArrowUpDown, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

export type ToolbarSortDirection = "asc" | "desc";

export interface ToolbarSortOption<TField extends string> {
  field: TField;
  label: string;
  /** Default direction when switching to this field from another field. Defaults to "asc". */
  defaultDirection?: ToolbarSortDirection;
}

export interface ToolbarSortMenuProps<TField extends string> {
  options: ReadonlyArray<ToolbarSortOption<TField>>;
  field: TField;
  direction: ToolbarSortDirection;
  onChange: (field: TField, direction: ToolbarSortDirection) => void;
  /** Accessible label for the sort trigger button (e.g. "Sort projects"). */
  label?: string;
  /** Popover alignment relative to the trigger. Defaults to "start". */
  align?: "start" | "center" | "end";
  /** Trigger presentation: "icon" renders a borderless icon button with no background; "outline" shows a bordered button with the active sort label. */
  variant?: "icon" | "outline";
  className?: string;
}

/** Shared collection sort popover control. Defaults to a borderless icon trigger. */
export function ToolbarSortMenu<TField extends string>({
  options,
  field,
  direction,
  onChange,
  label = "Sort",
  align = "start",
  variant = "icon",
  className,
}: ToolbarSortMenuProps<TField>) {
  const activeOption = options.find((option) => option.field === field);
  const activeLabel = activeOption?.label ?? options[0]?.label ?? "";
  const directionText = direction === "asc" ? "ascending" : "descending";
  const accessibleLabel = activeLabel ? `${label}: ${activeLabel} (${directionText})` : label;
  const tooltip = activeLabel ? `${label}: ${activeLabel}` : label;

  return (
    <Popover>
      <PopoverTrigger asChild>
        {variant === "icon" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-toolbar-icon-bare
            data-toolbar-sort-trigger
            aria-label={accessibleLabel}
            title={tooltip}
            className={className}
          >
            <ArrowUpDown aria-hidden />
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-toolbar-sort-trigger
            aria-label={accessibleLabel}
            title={tooltip}
            className={className}
          >
            <ArrowUpDown className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" aria-hidden />
            <span>Sort: {activeLabel}</span>
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-44 p-0">
        <div className="p-2 space-y-0.5" role="group" aria-label={label}>
          {options.map((option) => {
            const active = field === option.field;
            const nextDirection: ToolbarSortDirection = active
              ? (direction === "asc" ? "desc" : "asc")
              : (option.defaultDirection ?? "asc");
            return (
              <button
                key={option.field}
                type="button"
                aria-pressed={active}
                className={cn(
                  "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-sm",
                  active
                    ? "bg-accent/50 text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={() => onChange(option.field, nextDirection)}
              >
                <span>{option.label}</span>
                {active ? (
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Check className="h-3 w-3" aria-hidden />
                    {direction === "asc" ? "Asc" : "Desc"}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
