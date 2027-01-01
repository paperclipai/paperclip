import { createContext, useContext, type MouseEvent } from "react";

export interface TaskPanelPeekTarget {
  taskRef: string;
  title?: string | null;
  hash?: string | null;
}

export interface TaskPanelPeek {
  open: (target: TaskPanelPeekTarget) => void;
  isOpen: (taskRef: string) => boolean;
  currentTaskRefs: readonly string[];
  opensOnClick?: boolean;
}

export const TaskPanelPeekContext = createContext<TaskPanelPeek | null>(null);

export function useTaskPanelPeek(): TaskPanelPeek | null {
  return useContext(TaskPanelPeekContext);
}

const APPLE_PLATFORM = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export const TASK_PANEL_PEEK_SHORTCUT = APPLE_PLATFORM ? "⌥ click" : "Alt click";

export function takeTaskPanelPeekClick(
  event: MouseEvent,
  peek: TaskPanelPeek | null,
  target: TaskPanelPeekTarget,
): boolean {
  if (!peek || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey) return false;
  if (!event.altKey && !(peek.opensOnClick && event.button === 0)) return false;
  if (peek.currentTaskRefs.includes(target.taskRef)) return false;
  event.preventDefault();
  peek.open(target);
  return true;
}
