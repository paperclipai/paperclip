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

function consumeEarlyShellFetch(globalKey: string): Promise<unknown | null> | null {
  if (typeof window === "undefined") return null;
  const holder = window as unknown as Record<string, EarlyShellFetchEntry | undefined>;
  const entry = holder[globalKey];
  if (!entry) return null;
  delete holder[globalKey];
  // Local operator boards authenticate with a token header that the inline
  // `<head>` script cannot attach before `installLocalOperatorFetch()` runs.
  if (localOperatorToken()) return null;
  const startedAt = typeof entry.startedAt === "number" ? entry.startedAt : Date.now();
  if (Date.now() - startedAt >= EARLY_SHELL_BOOTSTRAP_FRESH_MS) return null;
  return Promise.resolve(entry.promise).catch(() => null);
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
