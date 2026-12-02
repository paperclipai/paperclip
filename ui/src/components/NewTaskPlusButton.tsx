import { Plus } from "lucide-react";
import { useDialog } from "../context/DialogContext";
import { cn } from "@/lib/utils";
import { HotkeyTooltip } from "./HotkeyTooltip";
import { NEW_SESSION_ARIA_SHORTCUT, newSessionKeys, QUICK_ADD_KEYS } from "../lib/nav-shortcuts";
import { useNewSession } from "@/hooks/useNewSession";

type NewTaskDefaults = Parameters<ReturnType<typeof useDialog>["openNewIssue"]>[0];

/**
 * The plus that opens the new-task composer. A ghost square with a small
 * filled disc inside, or a bare plus for page headers. Its tooltip names the action and the Q shortcut. With no defaults,
 * or only a project, it opens the quick add; other defaults (a parent task, a
 * status column) need the full form, which it opens prefilled.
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
  const { openNewIssue, openQuickAdd } = useDialog();
  const quick = !defaults || Object.keys(defaults).every((key) => key === "projectId");
  return (
    <TaskPlusButton label={label} variant={variant} side={side} className={className}
      keys={quick ? QUICK_ADD_KEYS : undefined} ariaShortcut={quick ? "Q" : undefined}
      testId="new-task-plus"
      onClick={() => (quick ? openQuickAdd({ projectId: defaults?.projectId }) : openNewIssue(defaults ?? {}))} />
  );
}

export function NewSessionPlusButton() {
  const openNewSession = useNewSession();
  return (
    <TaskPlusButton label="New session" variant="disc" side="right" className="size-10"
      keys={newSessionKeys()} ariaShortcut={NEW_SESSION_ARIA_SHORTCUT}
      testId="new-session-plus" onClick={openNewSession} />
  );
}

function TaskPlusButton({ label, variant, side, className, keys, ariaShortcut, testId, onClick }: {
  label: string;
  variant: "disc" | "bare";
  side: "top" | "right" | "bottom" | "left";
  className?: string;
  keys?: readonly string[];
  ariaShortcut?: string;
  testId: string;
  onClick: () => void;
}) {
  return (
    <HotkeyTooltip label={label} keys={keys} side={side}>
      <button
        type="button"
        aria-label={label}
        aria-keyshortcuts={ariaShortcut}
        data-slot="icon-button"
        data-testid={testId}
        onClick={onClick}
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
    </HotkeyTooltip>
  );
}
