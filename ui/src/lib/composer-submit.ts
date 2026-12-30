import { commandKeyLabel, enterKeyLabel } from "./keyboardShortcuts";
import type { ComposerSubmitKey } from "./list-selection";

export type { ComposerSubmitKey };

interface SubmitKeyEvent {
  key: string;
  keyCode?: number;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  nativeEvent?: { isComposing?: boolean };
}

/**
 * The one definition of "this key press sends" for multiline inputs. Every
 * other Enter adds a line. Cmd/Ctrl+Enter sends in both modes; an Enter that
 * confirms IME composition never does.
 */
export function isComposerSubmitEvent(event: SubmitKeyEvent, submitKey: ComposerSubmitKey): boolean {
  return event.key === "Enter"
    && !event.nativeEvent?.isComposing
    && event.keyCode !== 229
    && !event.shiftKey
    && !event.altKey
    && (submitKey === "enter" || event.metaKey || event.ctrlKey);
}

export function composerSubmitKeyLabel(submitKey: ComposerSubmitKey): string {
  return submitKey === "mod-enter" ? `${commandKeyLabel()}+${enterKeyLabel()}` : enterKeyLabel();
}
