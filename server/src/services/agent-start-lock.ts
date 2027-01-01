import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { dedicatedDbConnectionStats, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { withSingleAdvisoryLock } from "./session-advisory-lock.js";

export const AGENT_DISPATCH_PASS_DEADLINE_MS = 60_000;
export const AGENT_DISPATCH_LOCK_NAMESPACE = "agent_dispatch";
export const AGENT_DISPATCH_SOFT_AFFINITY_DEFER_MS = 25;
const ABORT_RELEASE_FALLBACK_MS = 1_500;

export type AgentDispatchAffinityResolver = {
  resolve(agentId: string): Promise<{
    isLocal: boolean;
    singleWorkerFastPath: boolean;
    preferredBootId?: string;
    preferredLeaseActive?: boolean;
  }>;
  /**
   * Optional liveness probe for an unleased remote peer (e.g. peer-IPC ping).
   * Winning a local lock after `softAffinityDeferMs` alone never demotes a healthy
   * idle peer that may be behind notification coalescing; `reportPeerUnresponsive`
   * is only invoked when this probe explicitly returns `false`.
   */
  verifyPeerAlive?(bootId: string): Promise<boolean>;
  /** Optional hook to lazily demote a remote peer after confirmed unresponsiveness. */
  reportPeerUnresponsive?(bootId: string): void;
};

export type AgentDispatchPass<R, T> = {
  request: R;
  idle: T;
  waitForIdleMs?: number;
  merge(current: R, next: R): R;
  run(request: R, signal: AbortSignal): Promise<{ value: T; settle?: () => Promise<void> }>;
  track?(pass: Promise<unknown>): void;
  /** Optional DB override for cross-process locking (`null` disables DB lock even if registered). */
  db?: Db | null;
  /** Optional soft-affinity resolver override (`null` disables affinity stagger even if registered). */
  affinity?: AgentDispatchAffinityResolver | null;
  /** Milliseconds a non-preferred worker yields before attempting the DB lock (default 25 ms). */
  softAffinityDeferMs?: number;
};

export type AgentDispatchDbLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false; reason: "contended" | "aborted" };

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void };
type FollowUp = { request: unknown; spec: AgentDispatchPass<unknown, unknown>; done: Deferred<unknown> };
type AgentDispatchState = { followUp: FollowUp | null; startedAtMs: number; expire(): void; waiters?: Set<() => void> };

const dispatchStates = new Map<string, AgentDispatchState>();
const dispatchingAgent = new AsyncLocalStorage<string>();
let registeredDispatchDb: Db | null = null;
let registeredDispatchAffinity: AgentDispatchAffinityResolver | null = null;
let registeredSoftAffinityDeferMs = AGENT_DISPATCH_SOFT_AFFINITY_DEFER_MS;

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

/**
 * Registers the process-wide soft-affinity resolver used when cross-process DB
 * dispatch locking is active. Non-preferred workers yield briefly so the
 * preferred worker claims warm-session locality first, while still taking over
 * automatically if the preferred worker does not claim the lock.
 */
export function registerAgentDispatchAffinity(
  affinity: AgentDispatchAffinityResolver | null,
  options: { deferMs?: number } = {},
): void {
  registeredDispatchAffinity = affinity;
  registeredSoftAffinityDeferMs = Math.max(0, options.deferMs ?? AGENT_DISPATCH_SOFT_AFFINITY_DEFER_MS);
}

export function getRegisteredAgentDispatchAffinity(): AgentDispatchAffinityResolver | null {
  return registeredDispatchAffinity;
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

async function delayWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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
      return await withSingleAdvisoryLock<AgentDispatchDbLockResult<T>>(
        db,
        lockKey,
        {
          tryOnly: true,
          onBusy: () => ({ acquired: false, reason: "contended" }),
        },
        async ({ lock }) => {
          if (signal?.aborted) throw new AgentDispatchLockAbortSentinel();
          const value = await raceWithAbort(fn(lock), signal);
          return { acquired: true as const, value };
        },
      );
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
  if (spec.waitForIdleMs !== undefined) {
    if (dispatchingAgent.getStore() === agentId || spec.waitForIdleMs <= 0) return Promise.resolve(spec.idle);
    const waiters = state.waiters ??= new Set<() => void>();
    return new Promise<boolean>(resolve => {
      const released = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        waiters.delete(released);
        resolve(false);
      }, spec.waitForIdleMs);
      waiters.add(released);
    }).then(released => released && !dispatchStates.has(agentId) ? startPass(agentId, spec, spec.request) : spec.idle);
  }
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
  const affinity = spec.affinity !== undefined ? spec.affinity : registeredDispatchAffinity;
  const deferMs = Math.max(0, spec.softAffinityDeferMs ?? registeredSoftAffinityDeferMs);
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
    state.waiters?.forEach(notify => notify());
    state.waiters?.clear();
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

  const runDbLockedPass = async (): Promise<T> => {
    const activeRun: { promise: Promise<{ value: T; settle?: () => Promise<void> }> | null } = { promise: null };
    try {
      let staggeredRemotePeer: string | null = null;
      if (affinity) {
        let decision: {
          isLocal: boolean;
          singleWorkerFastPath: boolean;
          preferredBootId?: string;
          preferredLeaseActive?: boolean;
        } | null = null;
        try {
          decision = await raceWithAbort(affinity.resolve(agentId), controller.signal);
        } catch (err) {
          if (err instanceof AgentDispatchLockAbortSentinel) {
            clearTimeout(deadline);
            release();
            return spec.idle;
          }
          logger.warn({ err, agentId }, "agent dispatch affinity check failed; proceeding to DB lock");
        }
        if (decision && !decision.singleWorkerFastPath && !decision.isLocal && deferMs > 0) {
          const completed = await delayWithAbort(deferMs, controller.signal);
          if (!completed) {
            clearTimeout(deadline);
            release();
            return spec.idle;
          }
          if (decision.preferredBootId && decision.preferredLeaseActive === false) {
            staggeredRemotePeer = decision.preferredBootId;
          }
        }
      }
      const lockResult = await tryAcquireAgentDispatchDbLock(
        db!,
        agentId,
        () => {
          if (staggeredRemotePeer && affinity?.verifyPeerAlive && affinity.reportPeerUnresponsive) {
            const peerToVerify = staggeredRemotePeer;
            const verify = affinity.verifyPeerAlive;
            const report = affinity.reportPeerUnresponsive;
            // Verify asynchronously before demoting: winning the lock after 25 ms does not prove
            // a remote peer failed (it may be behind notification coalescing).
            void Promise.resolve()
              .then(() => verify(peerToVerify))
              .then((alive) => {
                if (!alive) report(peerToVerify);
              })
              .catch(() => undefined);
          }
          activeRun.promise = dispatchingAgent.run(agentId, () => spec.run(request, controller.signal));
          return activeRun.promise;
        },
        { signal: controller.signal },
      );
      clearTimeout(deadline);
      release();
      if (!lockResult.acquired) {
        // Preserve deferred cleanup (e.g. post-commit effects and cancellations) if a slow
        // callback finishes after the deadline already aborted and released the DB lock.
        if (lockResult.reason === "aborted" && activeRun.promise) {
          void activeRun.promise.then(
            async ({ settle }) => {
              if (settle) await outsideAgentDispatch(settle);
            },
            () => undefined,
          ).catch((settleErr: unknown) => {
            logger.warn({ err: settleErr, agentId }, "deferred settle failed after aborted agent dispatch pass");
          });
        }
        return spec.idle;
      }
      if (lockResult.value.settle) await outsideAgentDispatch(lockResult.value.settle);
      return lockResult.value.value;
    } catch (err) {
      clearTimeout(deadline);
      release();
      throw err;
    }
  };

  const pass = db
    ? runDbLockedPass()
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
