import { useCallback, useEffect, useRef, useState } from "react";
import {
  hasOpenModal,
  resolveSidebarShortcutIndex,
  sidebarShortcutModifiers,
} from "../lib/keyboardShortcuts";
import { useCommandKeyHeld } from "./useKeyboardShortcuts";

/** Long enough that a quick Cmd+C or Cmd+V never flashes the number hints. */
export const SIDEBAR_SHORTCUT_HINT_DELAY_MS = 300;

/**
 * Cmd+1 … Cmd+9 for the sidebar's pinned items, and Ctrl on iPads (see
 * `sidebarShortcutModifiers`). `onOpen` runs at once and returns false when
 * that position is empty, which leaves the key to the browser. Returns whether
 * the number hints should show.
 */
export function useSidebarNumberShortcuts({
  enabled,
  onOpen,
}: {
  enabled: boolean;
  onOpen: (index: number, options: { repeat: boolean }) => boolean;
}): { available: boolean; hintsVisible: boolean } {
  const [modifiers] = useState(sidebarShortcutModifiers);
  const available = enabled && modifiers.length > 0;
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });

  useEffect(() => {
    if (!available) return;
    // Capture phase, so the shortcut also works from the chat composer and
    // other editors that handle or stop key events themselves.
    const handleKeyDown = (event: KeyboardEvent) => {
      const index = resolveSidebarShortcutIndex(event, modifiers);
      if (index === null || event.defaultPrevented || hasOpenModal()) return;
      if (onOpenRef.current(index, { repeat: event.repeat })) event.preventDefault();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [available, modifiers]);

  const isNumberChord = useCallback(
    (event: KeyboardEvent) => resolveSidebarShortcutIndex(event, modifiers) !== null,
    [modifiers],
  );

  const hintsVisible = useCommandKeyHeld(available, {
    delayMs: SIDEBAR_SHORTCUT_HINT_DELAY_MS,
    keepsHold: isNumberChord,
    isBlocked: hasOpenModal,
    modifiers,
  });
  return { available, hintsVisible };
}
