import { AsyncLocalStorage } from "node:async_hooks";
import { originMarker as markerOf, type WorkOrigin } from "@paperclipai/shared/work-origin";

export { canJoin, originOf, resolveWorkOrigin, type WorkOrigin } from "@paperclipai/shared/work-origin";

// The origin of the code running now. Request authentication opens the scope,
// and work that loads its own saved origin opens its own. Every task, comment
// and routine saved inside it records the origin as a column default.
const scopes = new AsyncLocalStorage<{ origin: WorkOrigin }>();

export function currentOrigin(): WorkOrigin {
  return scopes.getStore()?.origin ?? "ordinary";
}

/** The marker to save on a wake or run context. */
export function originMarker(origin: WorkOrigin = currentOrigin()) {
  return markerOf(origin);
}

export function inSupportSessionScope(): boolean {
  return currentOrigin() === "support_session";
}

/**
 * Gives `work` its own scope, which never inherits the caller's origin. `work`
 * must await its own queries: a query that it only returns runs outside.
 */
export function runInOriginScope<T>(origin: WorkOrigin, work: () => T): T {
  return scopes.run({ origin }, work);
}

/** Marks the current scope once a run's saved origin is known. */
export function markSupportSessionScope(): void {
  const scope = scopes.getStore();
  if (scope) scope.origin = "support_session";
}

/**
 * The saved origin after someone directs a task or watchdog: a support session
 * marks it, and a person who rewrites its instructions or starts it takes it
 * back. Every other change, and agents and the system, leave it as it is.
 */
export function savedInstructionOrigin(actorUserId?: string | null, takesBack = true): { supportSession?: boolean } {
  if (inSupportSessionScope()) return { supportSession: true };
  return actorUserId && takesBack ? { supportSession: false } : {};
}
