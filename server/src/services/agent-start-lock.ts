import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { dedicatedDbConnectionStats, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

export const AGENT_DISPATCH_PASS_DEADLINE_MS = 60_000;
export const AGENT_DISPATCH_LOCK_NAMESPACE = "agent_dispatch";
const ABORT_RELEASE_FALLBACK_MS = 1_500;

export type AgentDispatchPass<R, T> = {
  request: R;
  idle: T;
  merge(current: R, next: R): R;
  run(request: R, signal: AbortSignal): Promise<{ value: T; settle?: () => Promise<void> }>;
  track?(pass: Promise<unknown>): void;
  /** Optional DB override for cross-process locking (`null` disables DB lock even if registered). */
  db?: Db | null;
};

export type AgentDispatchDbLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false; reason: "contended" | "aborted" };

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void };
type FollowUp = { request: unknown; spec: AgentDispatchPass<unknown, unknown>; done: Deferred<unknown> };
type AgentDispatchState = { followUp: FollowUp | null; startedAtMs: number; expire(): void };

const dispatchStates = new Map<string, AgentDispatchState>();
const dispatchingAgent = new AsyncLocalStorage<string>();
let registeredDispatchDb: Db | null = null;

class AgentDispatchLockAbortSentinel extends Error {
  constructor() {
    super("agent dispatch db lock aborted");
  }
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/**
 * Registers the process-wide `Db` handle used by `dispatchForAgent` to guard
 * per-agent dispatch passes across worker processes with a non-blocking
 * transaction-scoped PostgreSQL advisory lock. Pass `null` (default) for
 * single-process zero-SQL operation.
 */
export function registerAgentDispatchDb(db: Db | null): void {
  registeredDispatchDb = db;
}

export function getRegisteredAgentDispatchDb(): Db | null {
  return registeredDispatchDb;
}

export function agentDispatchLockKey(agentId: string): string {
  return `${AGENT_DISPATCH_LOCK_NAMESPACE}:${agentId}`;
}

async function raceWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    throw new AgentDispatchLockAbortSentinel();
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      work.catch(() => undefined);
      reject(new AgentDispatchLockAbortSentinel());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Runs `fn` while holding a non-blocking, transaction-scoped PostgreSQL advisory
 * lock (`pg_try_advisory_xact_lock(hashtextextended('agent_dispatch:' || agentId, 0))`).
 *
 * Uses a dedicated connection when `db` was created by `createDb` so holding the
 * advisory-lock transaction never starves the main pool that `fn` queries.
 * When `signal` aborts, the transaction rolls back (and closes the dedicated
 * connection) so the advisory lock is released immediately even if `fn` hung.
 */
export async function tryAcquireAgentDispatchDbLock<T>(
  db: Db,
  agentId: string,
  fn: (tx: Db) => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<AgentDispatchDbLockResult<T>> {
  const { signal } = options;
  if (signal?.aborted) {
    return { acquired: false, reason: "aborted" };
  }
  const lockKey = agentDispatchLockKey(agentId);
  const runInTransaction = (lockDb: Db): Promise<AgentDispatchDbLockResult<T>> => {
    if (signal?.aborted) throw new AgentDispatchLockAbortSentinel();
    return lockDb.transaction(async (tx) => {
      if (signal?.aborted) throw new AgentDispatchLockAbortSentinel();
      const rows = await tx.execute<{ acquired: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) as acquired`,
      ) as unknown as Array<{ acquired?: boolean }>;
      if (!rows[0]?.acquired) {
        return { acquired: false as const, reason: "contended" as const };
      }
      if (signal?.aborted) throw new AgentDispatchLockAbortSentinel();
      const value = await raceWithAbort(fn(tx as unknown as Db), signal);
      return { acquired: true as const, value };
    });
  };
  try {
    if (dedicatedDbConnectionStats(db) !== null) {
      return await withDedicatedDbConnection(db, runInTransaction);
    }
    return await runInTransaction(db);
  } catch (err) {
    if (err instanceof AgentDispatchLockAbortSentinel) {
      return { acquired: false, reason: "aborted" };
    }
    throw err;
  }
}

export function isAgentDispatchActive(agentId: string) {
  return dispatchStates.has(agentId);
}

export function outsideAgentDispatch<T>(fn: () => T): T {
  return dispatchingAgent.exit(fn);
}

export function dispatchForAgent<R, T>(agentId: string, spec: AgentDispatchPass<R, T>): Promise<T> {
  let state = dispatchStates.get(agentId);
  if (state && performance.now() - state.startedAtMs >= AGENT_DISPATCH_PASS_DEADLINE_MS) {
    state.expire();
    state = dispatchStates.get(agentId);
  }
  if (!state) return startPass(agentId, spec, spec.request);
  if (state.followUp) {
    state.followUp.request = spec.merge(state.followUp.request as R, spec.request);
    state.followUp.spec = spec as AgentDispatchPass<unknown, unknown>;
  } else {
    state.followUp = { request: spec.request, spec: spec as AgentDispatchPass<unknown, unknown>, done: deferred() };
  }
  if (dispatchingAgent.getStore() === agentId) return Promise.resolve(spec.idle);
  return state.followUp.done.promise as Promise<T>;
}

function startPass<R, T>(agentId: string, spec: AgentDispatchPass<R, T>, request: R): Promise<T> {
  const db = spec.db !== undefined ? spec.db : registeredDispatchDb;
  const controller = new AbortController();
  const expired = deferred<void>();
  const state: AgentDispatchState = { followUp: null, startedAtMs: performance.now(), expire: () => expire() };
  dispatchStates.set(agentId, state);
  let released = false;
  let expiredOnce = false;
  let abortReleaseFallback: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(abortReleaseFallback);
    if (dispatchStates.get(agentId) === state) dispatchStates.delete(agentId);
    const next = state.followUp;
    state.followUp = null;
    if (next) startPass(agentId, next.spec, next.request).then(next.done.resolve, next.done.reject);
  };
  const expire = () => {
    if (released || expiredOnce) return;
    expiredOnce = true;
    clearTimeout(deadline);
    logger.warn({ agentId, deadlineMs: AGENT_DISPATCH_PASS_DEADLINE_MS },
      "queued-run dispatch pass passed its deadline; it stops claiming and the next pass may start");
    controller.abort();
    if (!db) {
      release();
    } else {
      // Wait for the aborted DB transaction rollback to release the advisory lock before starting
      // a follow-up pass, with a bounded fallback in case the DB socket itself is unresponsive.
      abortReleaseFallback = setTimeout(release, ABORT_RELEASE_FALLBACK_MS);
      abortReleaseFallback.unref?.();
    }
    expired.resolve();
  };
  const deadline = setTimeout(expire, AGENT_DISPATCH_PASS_DEADLINE_MS);
  deadline.unref?.();
  const pass = db
    ? tryAcquireAgentDispatchDbLock(
        db,
        agentId,
        () => dispatchingAgent.run(agentId, () => spec.run(request, controller.signal)),
        { signal: controller.signal },
      ).then(
        async (lockResult) => {
          clearTimeout(deadline);
          release();
          if (!lockResult.acquired) return spec.idle;
          if (lockResult.value.settle) await outsideAgentDispatch(lockResult.value.settle);
          return lockResult.value.value;
        },
        (err: unknown) => {
          clearTimeout(deadline);
          release();
          throw err;
        },
      )
    : dispatchingAgent.run(agentId, () => spec.run(request, controller.signal)).then(
        async ({ value, settle }) => {
          clearTimeout(deadline);
          release();
          if (settle) await outsideAgentDispatch(settle);
          return value;
        },
        (err: unknown) => {
          clearTimeout(deadline);
          release();
          throw err;
        },
      );
  spec.track?.(Promise.race([pass.then(() => undefined, () => undefined), expired.promise]));
  return pass;
}
