import { createContext, useContext, type MouseEvent } from "react";

export type OpenTaskRecordInPanel = (recordId: string, title?: string) => void;

export const TaskRecordPanelContext = createContext<OpenTaskRecordInPanel | null>(null);

export function useTaskRecordPanelOpener(): OpenTaskRecordInPanel | null {
  return useContext(TaskRecordPanelContext);
}

/**
 * Intercepts unmodified primary clicks on inline record links so they open in the
 * task side panel while preserving Cmd/Ctrl/Shift/middle-click new-tab navigation
 * and fallback navigation outside task detail views.
 */
export function takeTaskRecordPanelClick(
  event: MouseEvent,
  openRecord: OpenTaskRecordInPanel | null,
  recordId: string,
  title?: string,
): boolean {
  if (!openRecord || !recordId) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
    return false;
  }
  event.preventDefault();
  openRecord(recordId, title);
  return true;
}
