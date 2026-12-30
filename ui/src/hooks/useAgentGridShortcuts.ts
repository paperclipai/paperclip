import { useEffect, useRef } from "react";
import {
  hasOpenModal,
  isMacPlatform,
  resolveAgentGridShortcutIndex,
} from "../lib/keyboardShortcuts";
import { useCommandKeyHeld } from "./useKeyboardShortcuts";

/** Long enough that a quick Cmd+C or Cmd+V never flashes the number hints. */
export const AGENT_GRID_HINT_DELAY_MS = 300;

const isAgentNumberChord = (event: KeyboardEvent) => resolveAgentGridShortcutIndex(event) !== null;

/**
 * Cmd+1 … Cmd+9 for the sidebar agent grid. `onOpen` runs at once and returns
 * false when that position has no agent, which leaves the key to the browser.
 * Returns whether the number hints should show.
 */
export function useAgentGridShortcuts({
  enabled,
  onOpen,
}: {
  enabled: boolean;
  onOpen: (index: number, options: { repeat: boolean }) => boolean;
}): { available: boolean; hintsVisible: boolean } {
  const available = enabled && isMacPlatform();
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });

  useEffect(() => {
    if (!available) return;
    // Capture phase, so the shortcut also works from the chat composer and
    // other editors that handle or stop key events themselves.
    const handleKeyDown = (event: KeyboardEvent) => {
      const index = resolveAgentGridShortcutIndex(event);
      if (index === null || event.defaultPrevented || hasOpenModal()) return;
      if (onOpenRef.current(index, { repeat: event.repeat })) event.preventDefault();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [available]);

  const hintsVisible = useCommandKeyHeld(available, {
    delayMs: AGENT_GRID_HINT_DELAY_MS,
    keepsHold: isAgentNumberChord,
    isBlocked: hasOpenModal,
  });
  return { available, hintsVisible };
}
