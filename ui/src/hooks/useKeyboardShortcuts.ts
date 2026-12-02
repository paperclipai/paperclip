import { useEffect } from "react";
import {
  focusPageSearchShortcutTarget,
  hasBlockingShortcutDialog,
  isKeyboardShortcutTextInputTarget,
  isModifierOnlyKey,
} from "../lib/keyboardShortcuts";
import { findNavShortcutByKey, HISTORY_SHORTCUTS, NEW_SESSION_KEY, type NavShortcutId } from "../lib/nav-shortcuts";

export interface QuickAddShortcut {
  mode: "type" | "ramble";
  /** ⌥Space / ⌥⇧R: fires even while typing in a field. */
  anywhere: boolean;
}

interface ShortcutHandlers {
  onNewIssue?: () => void;
  onNewSession?: () => void;
  /** Q, ⇧Q, ⌥Space and ⌥⇧R. N and C go to onNewIssue. */
  onQuickAdd?: (shortcut: QuickAddShortcut) => void;
  onSearch?: () => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onShowShortcuts?: () => void;
  onNavigateHistory?: (delta: -1 | 1) => void;
  onGoToInbox?: () => void;
  /**
   * G then a letter from NAV_SHORTCUTS (g h, g b, g l...). G I goes to
   * `onGoToInbox` when that is given, so callers can keep their own inbox
   * routing.
   */
  onGoTo?: (destination: NavShortcutId) => void;
}

/** Armed keys that only mean something on the issue detail page (g c focuses
 *  the comment composer there). Globally they are swallowed so they don't
 *  fall through to bare shortcuts such as C for a new task. */
const ISSUE_DETAIL_ONLY_CHORD_KEYS = new Set(["c", "f"]);

/** The quick add dialog may be open: its own shortcut toggles it, so it isn't a blocking dialog here. */
function hasBlockingDialogOtherThanQuickAdd(): boolean {
  return Array.from(document.querySelectorAll("[role='dialog'][aria-modal='true']")).some(
    (dialog) => dialog.getAttribute("data-testid") !== "quick-add-dialog",
  );
}

export function useKeyboardShortcuts({
  onNewIssue,
  onNewSession,
  onQuickAdd,
  onSearch,
  onToggleSidebar,
  onTogglePanel,
  onShowShortcuts,
  onNavigateHistory,
  onGoToInbox,
  onGoTo,
}: ShortcutHandlers) {
  useEffect(() => {
    // g → letter chord state. IssueDetail runs its own capture-phase handler
    // with extra chords (g c, g f) and stops propagation when it handles one,
    // so this bubble-phase chord only sees those outside the issue detail page.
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
    const chordEnabled = Boolean(onGoToInbox || onGoTo);

    /** Returns true when the key was consumed by the go chord. */
    function handleGoChord(e: KeyboardEvent): boolean {
      if (e.metaKey || e.ctrlKey || e.altKey || isModifierOnlyKey(e.key)) return false;
      if (hasBlockingShortcutDialog() || isKeyboardShortcutTextInputTarget(e.target)) {
        if (goChordArmed) disarmGoChord();
        return false;
      }

      const key = e.key.toLowerCase();
      if (key === "g") {
        armGoChord();
        return true;
      }
      if (!goChordArmed) return false;

      disarmGoChord();
      if (key === "i" && onGoToInbox) {
        e.preventDefault();
        onGoToInbox();
        return true;
      }
      const destination = findNavShortcutByKey(key);
      if (destination && onGoTo) {
        e.preventDefault();
        onGoTo(destination.id);
        return true;
      }
      if (ISSUE_DETAIL_ONLY_CHORD_KEYS.has(key)) {
        e.preventDefault();
        return true;
      }
      return false;
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) {
        disarmGoChord();
        return;
      }

      if (chordEnabled && handleGoChord(e)) return;

      // ⌥Space → Quick add, ⌥⇧R → Quick Ramble: from anywhere, even mid-typing.
      if (
        onQuickAdd &&
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        ((e.code === "Space" && !e.shiftKey) || (e.code === "KeyR" && e.shiftKey)) &&
        !hasBlockingDialogOtherThanQuickAdd()
      ) {
        e.preventDefault();
        onQuickAdd({ mode: e.code === "Space" ? "type" : "ramble", anywhere: true });
        return;
      }

      // ⌘\ (Ctrl+\ elsewhere) → Collapse or expand the sidebar, even while typing
      if (e.key === "\\" && (e.metaKey || e.ctrlKey) && !e.altKey && !hasBlockingShortcutDialog()) {
        e.preventDefault();
        onToggleSidebar?.();
        return;
      }

      if (
        onNewSession && e.key.toLowerCase() === NEW_SESSION_KEY &&
        e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing &&
        !hasBlockingShortcutDialog()
      ) {
        e.preventDefault();
        disarmGoChord();
        if (!e.repeat) onNewSession();
        return;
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

      if (onNavigateHistory && e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey) {
        const shortcut = HISTORY_SHORTCUTS.find(({ key }) => key === e.key);
        if (shortcut) {
          e.preventDefault();
          disarmGoChord();
          onNavigateHistory(shortcut.delta);
          return;
        }
      }

      const bare = !e.metaKey && !e.ctrlKey && !e.altKey;

      // / → Page search when available, otherwise quick search
      if (e.key === "/" && bare) {
        e.preventDefault();
        if (!focusPageSearchShortcutTarget()) {
          onSearch?.();
        }
        return;
      }

      // ? → Show keyboard shortcuts cheatsheet
      if (e.key === "?" && bare) {
        e.preventDefault();
        onShowShortcuts?.();
        return;
      }

      // Q → Quick add, ⇧Q → Quick Ramble
      if ((e.key === "q" || e.key === "Q") && bare && onQuickAdd) {
        e.preventDefault();
        onQuickAdd({ mode: e.shiftKey ? "ramble" : "type", anywhere: false });
        return;
      }

      // N or C → New task
      if ((e.key === "n" || e.key === "c") && bare) {
        e.preventDefault();
        onNewIssue?.();
        return;
      }

      // [ → Collapse or expand the sidebar
      if (e.key === "[" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        onToggleSidebar?.();
        return;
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
  }, [onNewIssue, onNewSession, onQuickAdd, onSearch, onToggleSidebar, onTogglePanel, onShowShortcuts, onNavigateHistory, onGoToInbox, onGoTo]);
}
