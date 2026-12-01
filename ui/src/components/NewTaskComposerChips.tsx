import { AlertTriangle, ArrowDown, ArrowUp, Minus, X, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatusIcon } from "./StatusIcon";

/** Sentence case: "in_progress" reads "In progress". */
function statusLabel(status: string) {
  const words = status.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The quiet property chip of the new-task composer: a small bordered pill that
 * opens a menu. Grey until it holds a value; colour stays reserved for meaning.
 */
export const newTaskChipClassName =
  "inline-flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-input bg-transparent px-2 text-xs text-muted-foreground shadow-none transition-colors hover:bg-(--rf-hover) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-(--rf-hover) aria-expanded:text-foreground disabled:pointer-events-none disabled:opacity-50";

/** Statuses a new task can start in. */
const NEW_TASK_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done"] as const;

export function NewTaskStatusChip({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (status: string) => void;
  disabled?: boolean;
}) {
  const label = statusLabel(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-label={`Status: ${label}`}
          data-slot="new-issue-compact-control"
          data-testid="new-task-status"
          className={cn(newTaskChipClassName, "text-foreground")}
        >
          <StatusIcon status={value} />
          <span className="truncate">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-40">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {NEW_TASK_STATUSES.map((status) => (
            <DropdownMenuRadioItem key={status} value={status} className="gap-2 text-sm">
              <StatusIcon status={status} className={status === "in_progress" ? "motion-safe:animate-none" : undefined} />
              {statusLabel(status)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PRIORITIES: Array<{ value: string; label: string; icon: LucideIcon }> = [
  { value: "critical", label: "Critical", icon: AlertTriangle },
  { value: "high", label: "High", icon: ArrowUp },
  { value: "medium", label: "Medium", icon: Minus },
  { value: "low", label: "Low", icon: ArrowDown },
];

/** Empty means unset: the task is created at medium priority. */
export function NewTaskPriorityChip({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (priority: string) => void;
  disabled?: boolean;
}) {
  const current = PRIORITIES.find((priority) => priority.value === value);
  const Icon = current?.icon;
  return (
    <div className="inline-flex shrink-0 items-center">
      <DropdownMenu>
        <DropdownMenuTrigger asChild disabled={disabled}>
          <button
            type="button"
            aria-label={current ? `Priority: ${current.label}` : "Priority: not set"}
            data-slot="new-issue-compact-control"
            data-testid="new-task-priority"
            className={cn(newTaskChipClassName, current && "rounded-r-none border-r-0 text-foreground")}
          >
            {Icon ? <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : null}
            {current ? current.label : "Priority"}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-36">
          <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
            {PRIORITIES.map(({ value: priority, label, icon: PriorityGlyph }) => (
              <DropdownMenuRadioItem key={priority} value={priority} className="gap-2 text-sm">
                <PriorityGlyph className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {current ? (
        <button
          type="button"
          aria-label="Clear priority"
          data-slot="new-issue-compact-control"
          disabled={disabled}
          onClick={() => onChange("")}
          className="inline-flex h-7 items-center rounded-r-md border border-l-0 border-input pl-0.5 pr-1.5 text-(--rf-ink-3) transition-colors hover:bg-(--rf-hover) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
