import { useEffect, useMemo, useRef } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TASK_VIEW_GROUPS, taskView, type TaskViewKey } from "@/lib/task-views";
import { cn } from "@/lib/utils";

export const TASK_VIEW_PREFETCH_HOVER_DWELL_MS = 120;

export function createTaskViewHoverPrefetcher(
  onPrefetchView?: (next: TaskViewKey) => void,
  dwellMs = TASK_VIEW_PREFETCH_HOVER_DWELL_MS,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    enter(key: TaskViewKey) {
      clear();
      if (!onPrefetchView) return;
      timer = setTimeout(() => {
        timer = null;
        onPrefetchView(key);
      }, dwellMs);
    },
    leave: clear,
    clear,
  };
}

/**
 * The single control for Inbox views and task status presets (PAP-670).
 * One menu, grouped by scope, so the
 * nav does not have to grow a row every time a view is added.
 */
export function TaskViewsMenu({
  value,
  onChange,
  onPrefetchView,
  badgeCount,
  coordinator = false,
}: {
  value: TaskViewKey;
  onChange: (next: TaskViewKey) => void;
  /** Optional intent handler to warm a view (such as Mine) before selection. */
  onPrefetchView?: (next: TaskViewKey) => void;
  /** Unread count surfaced next to the My-work group, mirroring the nav badge. */
  badgeCount?: number;
  coordinator?: boolean;
}) {
  const active = taskView(value);
  const onPrefetchViewRef = useRef(onPrefetchView);
  onPrefetchViewRef.current = onPrefetchView;
  const hoverPrefetcher = useMemo(
    () =>
      createTaskViewHoverPrefetcher((next) => {
        onPrefetchViewRef.current?.(next);
      }),
    [],
  );
  useEffect(() => () => hoverPrefetcher.clear(), [hoverPrefetcher]);

  return (
    <DropdownMenu onOpenChange={() => hoverPrefetcher.clear()}>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5"
          aria-label={`Change view — currently ${active.label}`}
        >
          <span className="max-w-(--sz-160px) truncate font-medium">{active.label}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent collisionPadding={8} align="start" className="w-(--sz-260px)">
        {TASK_VIEW_GROUPS.map((group, groupIndex) => (
          <div key={group.label}>
            {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel className="flex items-center justify-between gap-2">
              <span>{group.label}</span>
              {groupIndex === 0 && badgeCount != null && badgeCount > 0 ? (
                <span className="count-badge count-unread rounded-full bg-primary px-1.5 text-(length:--text-nano) leading-tight text-primary-foreground">
                  {badgeCount > 99 ? "99+" : badgeCount}
                </span>
              ) : null}
            </DropdownMenuLabel>
            {group.views.filter(view => coordinator || !view.coordinatorOnly).map((view) => {
              const selected = view.key === value;
              return (
                <DropdownMenuItem
                  key={view.key}
                  onSelect={() => {
                    hoverPrefetcher.clear();
                    onChange(view.key);
                  }}
                  onMouseEnter={() => hoverPrefetcher.enter(view.key)}
                  onMouseLeave={() => hoverPrefetcher.leave()}
                  className="items-start gap-2"
                  aria-current={selected ? "true" : undefined}
                >
                  <Check
                    aria-hidden="true"
                    className={cn("mt-0.5 size-3.5 shrink-0", selected ? "opacity-100" : "opacity-0")}
                  />
                  <span className="min-w-0">
                    <span className={cn("block truncate", selected && "font-medium")}>{view.label}</span>
                    <span className="block text-(length:--text-nano) text-muted-foreground">{view.hint}</span>
                  </span>
                </DropdownMenuItem>
              );
            })}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
