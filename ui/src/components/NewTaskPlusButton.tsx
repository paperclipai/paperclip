import { Plus } from "lucide-react";
import { useDialog } from "../context/DialogContext";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Kbd } from "./Kbd";

type NewTaskDefaults = Parameters<ReturnType<typeof useDialog>["openNewIssue"]>[0];

/**
 * The plus that opens the new-task composer. A ghost square with a small
 * filled disc inside (the sidebar rail's "New task"), or a bare plus for page
 * headers. Its tooltip names the action and the N shortcut. Pass defaults to
 * prefill the composer (a project, a parent task, a status column).
 */
export function NewTaskPlusButton({
  defaults,
  label = "New task",
  variant = "disc",
  side = "right",
  className,
}: {
  defaults?: NewTaskDefaults;
  label?: string;
  variant?: "disc" | "bare";
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
}) {
  const { openNewIssue } = useDialog();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-keyshortcuts="N"
          data-slot="icon-button"
          data-testid="new-task-plus"
          onClick={() => openNewIssue(defaults ?? {})}
          className={cn(
            "group/plus inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-(--rf-hover) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-97",
            className,
          )}
        >
          {variant === "disc" ? (
            <span className="flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity group-hover/plus:opacity-90">
              <Plus className="size-3.5" aria-hidden />
            </span>
          ) : (
            <Plus className="size-4" aria-hidden />
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side={side} className="flex items-center gap-2">
        {label}
        <Kbd keys={["N"]} />
      </TooltipContent>
    </Tooltip>
  );
}
