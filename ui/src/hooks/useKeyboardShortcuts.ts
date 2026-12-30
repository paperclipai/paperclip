import { useEffect, useState } from "react";
import {
  focusPageSearchShortcutTarget,
  hasBlockingShortcutDialog,
  isShortcutBlockedByDialog,
  isKeyboardShortcutTextInputTarget,
  isMacPlatform,
  isModifierOnlyKey,
  resolveIssueDetailGoKeyAction,
  type ShortcutModifier,
} from "../lib/keyboardShortcuts";

interface ShortcutHandlers {
  onNewIssue?: () => void;
  onSearch?: () => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onShowShortcuts?: () => void;
  onGoToInbox?: () => void;
}

export function useKeyboardShortcuts({
  onNewIssue,
  onSearch,
  onToggleSidebar,
  onTogglePanel,
  onShowShortcuts,
  onGoToInbox,
}: ShortcutHandlers) {
  useEffect(() => {
    // g → i chord state. IssueDetail runs its own capture-phase handler with
    // extra chords (g c, g f) and stops propagation when it handles one, so
    // this bubble-phase chord only fires outside the issue detail page.
    let goChordArmed = false;
    let goChordTimeout: number | null = null;
    const clearGoChordTimeout = () => {
      if (goChordTimeout !== null) {
        window.clearTimeout(goChordTimeout);
        goChordTimeout = null;
      }
    };
    const disarmGoChord = () => {
      goChordArmed = false;
      clearGoChordTimeout();
    };
    const armGoChord = () => {
      goChordArmed = true;
      clearGoChordTimeout();
      goChordTimeout = window.setTimeout(() => {
        goChordArmed = false;
        goChordTimeout = null;
      }, 1200);
    };

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) {
        disarmGoChord();
        return;
      }

      if (onGoToInbox) {
        const chordAction = resolveIssueDetailGoKeyAction({
          armed: goChordArmed,
          defaultPrevented: e.defaultPrevented,
          key: e.key,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          target: e.target,
          hasOpenDialog: isShortcutBlockedByDialog(e.target),
        });
        if (chordAction === "arm") {
          armGoChord();
          return;
        }
        if (chordAction === "navigate_inbox") {
          disarmGoChord();
          e.preventDefault();
          onGoToInbox();
          return;
        }
        if (chordAction === "focus_comment" || chordAction === "open_file_viewer") {
          // Armed chord keys that only mean something on the issue detail
          // page — swallow them so they don't trigger bare shortcuts (c).
          disarmGoChord();
          e.preventDefault();
          return;
        }
        if (chordAction === "disarm") disarmGoChord();
      }

      // Don't fire shortcuts when typing in inputs
      if (isKeyboardShortcutTextInputTarget(e.target)) {
        return;
      }

      // Don't fire shortcuts over a modal dialog. The dialog owns the
      // keyboard until it closes (Escape or its own controls).
      if (hasBlockingShortcutDialog()) {
        return;
      }

      // / → Page search when available, otherwise quick search
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (!focusPageSearchShortcutTarget()) {
          onSearch?.();
        }
        return;
      }

      // ? → Show keyboard shortcuts cheatsheet
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        onShowShortcuts?.();
        return;
      }

      // C → New Issue
      if (e.key === "c" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        onNewIssue?.();
      }

      // [ → Toggle Sidebar
      if (e.key === "[" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        onToggleSidebar?.();
      }

      // ] → Toggle Panel
      if (e.key === "]" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        onTogglePanel?.();
      }
    }

    const handlePointerDown = () => disarmGoChord();
    const handleFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target !== document.body) disarmGoChord();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      disarmGoChord();
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onNewIssue, onSearch, onToggleSidebar, onTogglePanel, onShowShortcuts, onGoToInbox]);
}

interface CommandKeyHeldOptions {
  /** Wait this long before reporting the hold, so quick chords stay invisible. */
  delayMs?: number;
  /** When set, any other key pressed with the modifier ends the hold until the next press. */
  keepsHold?: (event: KeyboardEvent) => boolean;
  /** Ignores the modifier while this returns true. */
  isBlocked?: () => boolean;
  /** Keys that count as the modifier. Defaults to Cmd on macOS and Ctrl elsewhere. */
  modifiers?: readonly ShortcutModifier[];
}

const MAC_MODIFIERS: readonly ShortcutModifier[] = ["Meta"];
const OTHER_MODIFIERS: readonly ShortcutModifier[] = ["Control"];

/**
 * Tracks whether the primary command modifier (Cmd on macOS, Ctrl elsewhere)
 * is currently held down so shortcut badges can be revealed on demand.
 * Pass stable callbacks and modifiers; a new one restarts the listeners.
 */
export function useCommandKeyHeld(
  enabled: boolean,
  { delayMs = 0, keepsHold, isBlocked = hasBlockingShortcutDialog, modifiers }: CommandKeyHeldOptions = {},
): boolean {
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setHeld(false);
      return;
    }

    const modKeys: readonly string[] = modifiers ?? (isMacPlatform() ? MAC_MODIFIERS : OTHER_MODIFIERS);
    let holding = false;
    let revealTimer: number | null = null;
    const clear = () => {
      if (revealTimer !== null) window.clearTimeout(revealTimer);
      revealTimer = null;
      holding = false;
      setHeld(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!modKeys.includes(event.key)) {
        if (keepsHold && !isModifierOnlyKey(event.key) && !keepsHold(event)) clear();
        return;
      }
      if (event.altKey) return;
      if (isBlocked()) return;
      if (delayMs > 0 && event.repeat) return;
      holding = true;
      if (delayMs <= 0) {
        setHeld(true);
        return;
      }
      if (revealTimer !== null) return;
      revealTimer = window.setTimeout(() => {
        revealTimer = null;
        setHeld(true);
      }, delayMs);
    };

    const isDown = (event: KeyboardEvent | PointerEvent, key: ShortcutModifier) =>
      modKeys.includes(key) && (key === "Meta" ? event.metaKey : event.ctrlKey);

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!modKeys.includes(event.key)) return;
      // Moving from one accepted modifier to the other keeps the hold.
      if (!isDown(event, event.key === "Meta" ? "Control" : "Meta")) clear();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) clear();
    };

    // The OS can swallow the release, for example when it opens its own overlay.
    // A tap on an iPad moves no pointer, so presses count too.
    const handlePointer = (event: PointerEvent) => {
      if (holding && !isDown(event, "Meta") && !isDown(event, "Control")) clear();
    };

    // Capture phase: an editor that stops propagation must not hide a release.
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", clear);
    window.addEventListener("contextmenu", clear);
    window.addEventListener("pointermove", handlePointer, { passive: true });
    window.addEventListener("pointerdown", handlePointer, { capture: true, passive: true });
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      if (revealTimer !== null) window.clearTimeout(revealTimer);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", clear);
      window.removeEventListener("contextmenu", clear);
      window.removeEventListener("pointermove", handlePointer);
      window.removeEventListener("pointerdown", handlePointer, true);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled, delayMs, keepsHold, isBlocked, modifiers]);

  return held;
}
