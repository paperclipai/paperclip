import {
  createContext,
  useContext,
  useLayoutEffect,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** The card text field that currently has the message box's place. */
export interface TaskChatComposerTakeoverFieldState {
  /** What the field answers; the takeover's label when absent. */
  summary?: string;
  /** On a phone this means the keyboard is open, so the card folds. */
  focused: boolean;
}

interface TaskChatComposerTakeoverActions {
  mobile: boolean;
  skipButton: ReactNode;
  /** Hides the takeover without resolving it, returning the plain composer. */
  dismiss: () => void;
  headerSlot: HTMLElement | null;
  controlsSlot: HTMLElement | null;
  setHeaderClaimed: (claimed: boolean) => void;
  /** The message box's place, for the card's open text field. */
  fieldSlot: HTMLElement | null;
  setField: (field: TaskChatComposerTakeoverFieldState | null) => void;
  /** Moves focus to the message box once the field has closed. */
  focusMessage: () => void;
}

export const TaskChatComposerTakeoverActionsContext =
  createContext<TaskChatComposerTakeoverActions | null>(null);

/** Scope runtime history to its task and share drafts with the composer form. */
export const TaskChatRequestHistoryContext = createContext<{ issueId: string; companyId?: string | null; userId?: string | null } | null>(null);

export function useTaskChatComposerTakeoverActions(): TaskChatComposerTakeoverActions | null {
  return useContext(TaskChatComposerTakeoverActionsContext);
}

/** Moves a takeover's semantic title into the composer's shared top row. */
export function TaskChatComposerTakeoverHeader({
  children,
}: {
  children: ReactNode;
}) {
  const actions = useTaskChatComposerTakeoverActions();
  useLayoutEffect(() => {
    if (!actions) return;
    actions.setHeaderClaimed(true);
    return () => actions.setHeaderClaimed(false);
  }, [actions?.setHeaderClaimed]);

  if (!actions) return children;
  return actions.headerSlot ? createPortal(children, actions.headerSlot) : null;
}

/** Moves pagination or similar compact controls beside pending count and X. */
export function TaskChatComposerTakeoverControls({
  children,
}: {
  children: ReactNode;
}) {
  const actions = useTaskChatComposerTakeoverActions();
  if (!actions) return children;
  return actions.controlsSlot
    ? createPortal(children, actions.controlsSlot)
    : null;
}
