import { activeSimulatedOutage } from "@/api/client";
import {
  EARLY_HEALTH_BOOTSTRAP_GLOBAL,
  EARLY_SESSION_BOOTSTRAP_GLOBAL,
} from "./issue-detail-preload-events";
import { localOperatorToken } from "./local-operator";

/** Maximum age for an early `<head>` shell bootstrap fetch before falling back to a fresh request. */
export const EARLY_SHELL_BOOTSTRAP_FRESH_MS = 15_000;

type EarlyShellFetchEntry = {
  startedAt?: number;
  promise: Promise<unknown>;
};

function awaitFreshEarlyPayload(promise: Promise<unknown>, startedAt: number): Promise<unknown | null> {
  const remainingMs = EARLY_SHELL_BOOTSTRAP_FRESH_MS - (Date.now() - startedAt);
  if (remainingMs <= 0) return Promise.resolve(null);
  return new Promise<unknown | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, remainingMs);
    Promise.resolve(promise).then(
      (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Date.now() - startedAt < EARLY_SHELL_BOOTSTRAP_FRESH_MS ? payload : null);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function consumeEarlyShellFetch(globalKey: string): Promise<unknown | null> | null {
  if (typeof window === "undefined") return null;
  const holder = window as unknown as Record<string, EarlyShellFetchEntry | undefined>;
  const entry = holder[globalKey];
  if (!entry) return null;
  delete holder[globalKey];
  // Local operator boards authenticate with a token header that the inline
  // `<head>` script cannot attach before `installLocalOperatorFetch()` runs.
  if (localOperatorToken()) return null;
  // Dev/QA simulated outages are enforced by `apiFetch`; never bypass them.
  if (activeSimulatedOutage()) return null;
  const startedAt = typeof entry.startedAt === "number" ? entry.startedAt : Date.now();
  if (Date.now() - startedAt >= EARLY_SHELL_BOOTSTRAP_FRESH_MS) return null;
  return awaitFreshEarlyPayload(entry.promise, startedAt);
}

/**
 * Consume the one-shot `/api/health` promise started by the inline `<head>`
 * preload script on hard loads of board routes, if still fresh.
 */
export function consumeEarlyHealthBootstrap(): Promise<unknown | null> | null {
  return consumeEarlyShellFetch(EARLY_HEALTH_BOOTSTRAP_GLOBAL);
}

/**
 * Consume the one-shot `/api/auth/get-session` promise started by the inline
 * `<head>` preload script on hard loads of board routes, if still fresh.
 */
export function consumeEarlySessionBootstrap(): Promise<unknown | null> | null {
  return consumeEarlyShellFetch(EARLY_SESSION_BOOTSTRAP_GLOBAL);
}
