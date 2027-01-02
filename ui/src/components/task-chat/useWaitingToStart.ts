import { useEffect, useReducer } from "react";

/**
 * How long a queued turn keeps the startup feedback ("Working" / "Thinking")
 * before it says it is waiting. DESIGN.md keeps that feedback from message
 * submission through admission so a normal start does not flicker. Admission
 * normally claims a run within a few seconds; a run still queued after 30 s
 * with no named hold is not starting, and saying "Working" would be untrue.
 */
export const QUEUED_START_GRACE_MS = 30_000;
export const DOT_PICKUP_HINT_GRACE_MS = 90_000;
export const WORKING_HINT_GRACE_MS = 60_000;

export function pickupHintGraceMs(provider: string | null | undefined) {
  return provider === "openai_dot" ? DOT_PICKUP_HINT_GRACE_MS : QUEUED_START_GRACE_MS;
}

export const WAITING_TO_START_LABEL = "Waiting to start";

/**
 * True once an eligible turn has waited past the grace period since
 * `sinceMs`. One timer at the threshold; no per-second ticking.
 */
export function useWaitingToStart(eligible: boolean, sinceMs: number | null, graceMs = QUEUED_START_GRACE_MS): boolean {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const remainingMs = eligible && sinceMs != null ? graceMs - (Date.now() - sinceMs) : null;
  const pending = remainingMs != null && remainingMs > 0;
  useEffect(() => {
    if (!eligible || sinceMs == null) return;
    const delay = graceMs - (Date.now() - sinceMs);
    if (delay <= 0) return;
    const timer = setTimeout(rerender, delay + 50);
    return () => clearTimeout(timer);
  }, [eligible, sinceMs, pending, graceMs]);
  return remainingMs != null && remainingMs <= 0;
}
