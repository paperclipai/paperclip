import { useCallback, useEffect, useRef, useState } from "react";

/**
 * How long a freshly confirmed/answered interaction remains eligible to play
 * its celebratory receipt entrance after the user clicks Confirm/Submit.
 */
export const INTERACTION_CELEBRATION_TTL_MS = 4000;

/**
 * Duration of the celebratory micro-animation window before returning to rest.
 */
export const INTERACTION_CELEBRATION_DURATION_MS = 760;

// Presentation-only session memory so page reloads never replay celebrations
// for historical receipts, while fresh confirmations/answers carry their
// celebration smoothly from the action button into the resolved receipt.
const celebratedInteractions = new Map<string, number>();
const celebrationListeners = new Map<string, Set<() => void>>();

function subscribeToCelebration(id: string, listener: () => void): () => void {
  let listeners = celebrationListeners.get(id);
  if (!listeners) {
    listeners = new Set();
    celebrationListeners.set(id, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = celebrationListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) celebrationListeners.delete(id);
  };
}

function pruneExpired(now: number) {
  for (const [key, timestamp] of celebratedInteractions) {
    if (now - timestamp > INTERACTION_CELEBRATION_TTL_MS) {
      celebratedInteractions.delete(key);
    }
  }
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function markInteractionCelebrated(id: string | null | undefined): void {
  if (!id || prefersReducedMotion()) return;
  const now = Date.now();
  pruneExpired(now);
  celebratedInteractions.set(id, now);
  const listeners = celebrationListeners.get(id);
  if (listeners) {
    for (const listener of [...listeners]) {
      listener();
    }
  }
}

export function isInteractionRecentlyCelebrated(id: string | null | undefined): boolean {
  if (!id) return false;
  const timestamp = celebratedInteractions.get(id);
  if (timestamp === undefined) return false;
  if (Date.now() - timestamp > INTERACTION_CELEBRATION_TTL_MS) {
    celebratedInteractions.delete(id);
    return false;
  }
  return true;
}

export function clearInteractionCelebration(id?: string): void {
  if (id === undefined) {
    celebratedInteractions.clear();
    return;
  }
  celebratedInteractions.delete(id);
}

/**
 * Tracks whether a resolved interaction card or receipt should play its
 * one-shot celebratory micro-animation. Respects `prefers-reduced-motion`.
 */
export function useInteractionCelebration(
  id: string | null | undefined,
  resolved: boolean,
): boolean {
  const [celebrating, setCelebrating] = useState<boolean>(() => {
    if (!resolved || prefersReducedMotion()) return false;
    return isInteractionRecentlyCelebrated(id);
  });

  useEffect(() => {
    if (!resolved || !id || prefersReducedMotion()) {
      setCelebrating(false);
      return;
    }
    let timer: number | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const startCelebration = () => {
      if (prefersReducedMotion()) return;
      clearTimer();
      setCelebrating(true);
      timer = window.setTimeout(() => {
        timer = null;
        setCelebrating(false);
      }, INTERACTION_CELEBRATION_DURATION_MS);
    };

    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      if (media?.matches) {
        clearTimer();
        setCelebrating(false);
      }
    };
    media?.addEventListener?.("change", onMotionChange);

    if (isInteractionRecentlyCelebrated(id)) {
      startCelebration();
    }

    const unsubscribe = subscribeToCelebration(id, startCelebration);
    return () => {
      unsubscribe();
      clearTimer();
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
