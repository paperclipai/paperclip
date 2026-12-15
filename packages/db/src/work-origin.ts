import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who started a piece of work: a Paperclip support session, or anyone else.
 * This module holds every rule about it. Saved rows, wakes and runs carry the
 * `supportSession` marker. A missing marker is ordinary work, so rows saved
 * before the marker existed keep working.
 */
export type WorkOrigin = "support_session" | "ordinary";

type Marked = { supportSession?: unknown } | null | undefined;

/** The origin that a saved row, wake context, run context or actor carries. */
export function originOf(saved: unknown): WorkOrigin {
  return saved && typeof saved === "object" && (saved as Marked)?.supportSession === true ? "support_session" : "ordinary";
}

/** The marker to save on a wake or run context. */
export function originMarker(origin: WorkOrigin = currentOrigin()): { supportSession?: true } {
  return origin === "support_session" ? { supportSession: true } : {};
}

/**
 * Whether incoming work may join work that is queued or running. Support work
 * and a person's work never share a run, in either order. A wake from the
 * system or an agent carries no person's instruction, so it may join a support
 * run, which keeps its origin.
 */
export function canJoin(existing: WorkOrigin, incoming: WorkOrigin, incomingFromPerson = true): boolean {
  return existing === incoming || (incoming === "ordinary" && !incomingFromPerson);
}

/**
 * The origin of a run that starts now. Its own wake and the input it was given
 * decide first. A run with neither continues earlier work and takes its origin.
 */
export function resolveWorkOrigin(input: {
  /** The run's saved context. */
  run: unknown;
  comments: readonly (NonNullable<Marked> & { authorUserId: string | null })[];
  interaction?: NonNullable<Marked> & { resolvedByUserId: string | null };
  operatorStarted: boolean;
  isRetry: boolean;
  /** The retried run's context, for a run that failed before it saved an identity. */
  retriedRun?: unknown;
  /** The identity the run continues from. */
  continues?: NonNullable<Marked> & { id: string };
  task: (NonNullable<Marked> & { continuationIdentityContextId: string | null }) | null;
}): WorkOrigin {
  if ([input.run, input.interaction, ...input.comments].some((source) => originOf(source) === "support_session")) return "support_session";
  if (input.isRetry) return originOf(input.continues ?? input.retriedRun);
  if (input.operatorStarted || input.interaction?.resolvedByUserId || input.comments.some((comment) => comment.authorUserId)) return "ordinary";
  // The task records a person taking it back after its latest run; its stored
  // continuation identity does not.
  if (originOf(input.task) === "support_session") return "support_session";
  return input.continues?.id === input.task?.continuationIdentityContextId ? "ordinary" : originOf(input.continues);
}

// The origin of the code running now. Request authentication opens the scope,
// and work that loads its own saved origin opens its own. Every task, comment
// and routine saved inside it records the origin as a column default.
const scopes = new AsyncLocalStorage<{ origin: WorkOrigin }>();

export function currentOrigin(): WorkOrigin {
  return scopes.getStore()?.origin ?? "ordinary";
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
