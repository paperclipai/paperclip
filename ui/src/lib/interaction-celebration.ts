import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * How long a freshly confirmed/answered interaction remains eligible to play
 * its celebratory receipt entrance after the user clicks Confirm/Submit.
 */
export const INTERACTION_CELEBRATION_TTL_MS = 4000;

/**
 * Duration of the celebratory micro-animation window before returning to rest.
 */
export const INTERACTION_CELEBRATION_DURATION_MS = 760;

interface Celebration {
  /** Infinity while the submit is in flight, so a slow save cannot outlive it. */
  expiresAt: number;
  /** When the first receipt played it; a later mount never replays it. */
  playedAt: number | null;
}

// Presentation-only session memory so page reloads never replay celebrations
// for historical receipts, while fresh confirmations/answers carry their
// celebration smoothly from the action button into the resolved receipt.
const celebrations = new Map<string, Celebration>();

function pruneExpired(now: number) {
  for (const [key, celebration] of celebrations) {
    if (now > celebration.expiresAt) celebrations.delete(key);
  }
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Call when the user submits, before the request: the live update can show the
 * receipt before the response returns, and the receipt must arrive with its
 * check. Call `clearInteractionCelebration(id)` if the submit fails.
 */
export function armInteractionCelebration(id: string | null | undefined): void {
  if (!id || prefersReducedMotion()) return;
  pruneExpired(Date.now());
  celebrations.set(id, { expiresAt: Infinity, playedAt: null });
}

/** Call when the submit succeeded. Does not restart a receipt that already shows. */
export function markInteractionCelebrated(id: string | null | undefined): void {
  if (!id || prefersReducedMotion()) return;
  const now = Date.now();
  pruneExpired(now);
  celebrations.set(id, {
    expiresAt: now + INTERACTION_CELEBRATION_TTL_MS,
    playedAt: celebrations.get(id)?.playedAt ?? null,
  });
}

export function isInteractionRecentlyCelebrated(id: string | null | undefined): boolean {
  if (!id) return false;
  pruneExpired(Date.now());
  return celebrations.has(id);
}

export function clearInteractionCelebration(id?: string): void {
  if (id === undefined) celebrations.clear();
  else celebrations.delete(id);
}

/** How much of the one-shot animation a receipt that shows now still has to play. */
function remainingCelebrationMs(id: string | null | undefined): number {
  if (!id || prefersReducedMotion() || !isInteractionRecentlyCelebrated(id)) return 0;
  const playedAt = celebrations.get(id)!.playedAt;
  return playedAt === null
    ? INTERACTION_CELEBRATION_DURATION_MS
    : Math.max(0, playedAt + INTERACTION_CELEBRATION_DURATION_MS - Date.now());
}

/**
 * Tracks whether a resolved interaction card or receipt should play its
 * one-shot celebratory micro-animation. It plays only as the receipt appears,
 * never on one that is already showing. Respects `prefers-reduced-motion`.
 */
export function useInteractionCelebration(
  id: string | null | undefined,
  resolved: boolean,
): boolean {
  const [celebrating, setCelebrating] = useState<boolean>(() => resolved && remainingCelebrationMs(id) > 0);

  // Before paint, so a card that resolves in place does not flash its resting icon first.
  useLayoutEffect(() => {
    const remainingMs = resolved ? remainingCelebrationMs(id) : 0;
    setCelebrating(remainingMs > 0);
    if (!id || remainingMs === 0) return;
    const celebration = celebrations.get(id)!;
    celebration.playedAt ??= Date.now();

    const stop = () => setCelebrating(false);
    const timer = window.setTimeout(stop, remainingMs);
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      if (media?.matches) stop();
    };
    media?.addEventListener?.("change", onMotionChange);
    return () => {
      window.clearTimeout(timer);
      media?.removeEventListener?.("change", onMotionChange);
    };
  }, [id, resolved]);

  return celebrating;
}

/**
 * Local one-shot celebration state for an action button/card that may stay
 * mounted briefly (or permanently) after confirming or submitting answers.
 */
export function useCelebrationTrigger(): {
  celebrating: boolean;
  triggerCelebration: (id?: string | null) => void;
} {
  const [celebrating, setCelebrating] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      if (media?.matches) {
        clearTimer();
        setCelebrating(false);
      }
    };
    media?.addEventListener?.("change", onMotionChange);
    return () => {
      clearTimer();
      media?.removeEventListener?.("change", onMotionChange);
    };
  }, [clearTimer]);

  const triggerCelebration = useCallback(
    (id?: string | null) => {
      if (id) markInteractionCelebrated(id);
      if (prefersReducedMotion()) return;
      clearTimer();
      setCelebrating(true);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCelebrating(false);
      }, INTERACTION_CELEBRATION_DURATION_MS);
    },
    [clearTimer],
  );

  return { celebrating, triggerCelebration };
}
