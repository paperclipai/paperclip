import { createContext, useContext, type MouseEvent } from "react";

/** A task as the side panel needs it: its path id (identifier, else id) and a title for the tab. */
export interface TaskPanelPeekTarget {
  taskRef: string;
  title?: string | null;
}

/**
 * Opens another task in the side panel of the task on the page. Opening it
 * there is always the secondary action: the primary click on a task still
 * navigates to it.
 *
 * The value is null wherever no task side panel can take the task, so every
 * consumer hides its affordance by default.
 */
export interface TaskPanelPeek {
  open: (target: TaskPanelPeekTarget) => void;
  /** Whether that task already has a tab in the panel. */
  isOpen: (taskRef: string) => boolean;
  /** Path ids of the task on the page; it is never offered as a peek of itself. */
  currentTaskRefs: readonly string[];
}

export const TaskPanelPeekContext = createContext<TaskPanelPeek | null>(null);

export function useTaskPanelPeek(): TaskPanelPeek | null {
  return useContext(TaskPanelPeekContext);
}

const APPLE_PLATFORM = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** The modifier click that opens a task link in the side panel, as shown in hints. */
export const TASK_PANEL_PEEK_SHORTCUT = APPLE_PLATFORM ? "⌥ click" : "Alt click";

/**
 * Alt-click on a task link opens the task in the side panel. Returns true when
 * the click was taken, so the caller skips its own navigation side effects.
 */
export function takeTaskPanelPeekClick(
  event: MouseEvent,
  peek: TaskPanelPeek | null,
  target: TaskPanelPeekTarget,
): boolean {
  if (!peek || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;
  if (peek.currentTaskRefs.includes(target.taskRef)) return false;
  event.preventDefault();
  peek.open(target);
  return true;
}
