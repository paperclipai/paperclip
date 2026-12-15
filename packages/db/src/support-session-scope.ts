import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whether the work running now was started from a Paperclip support session.
 * Request authentication opens the scope, and a run that came from a support
 * session marks its own scope, so every task, comment and routine saved inside
 * it records that origin as a column default. Outside the scope the defaults
 * record ordinary work.
 */
type Scope = { supportSession: boolean };
const scopes = new AsyncLocalStorage<Scope>();

export function inSupportSessionScope(): boolean {
  return scopes.getStore()?.supportSession === true;
}

/** Gives `work` its own scope, which never inherits the caller's origin. */
export function runInOriginScope<T>(supportSession: boolean, work: () => T): T {
  return scopes.run({ supportSession }, work);
}

/** Marks the current scope once a run's saved origin is known. */
export function markSupportSessionScope(): void {
  const scope = scopes.getStore();
  if (scope) scope.supportSession = true;
}
