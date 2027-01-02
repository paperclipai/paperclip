import { AsyncLocalStorage } from "node:async_hooks";
import { withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { canonicalRepositoryRoot } from "./execution-workspace-source-roots.js";
import { readWorkspaceGitSourceRoots } from "./workspace-git-source-roots.js";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";
import {
  createSessionAdvisoryLockTracker,
  isDedicatedLockConnectionPooled,
  registerSessionAdvisoryLockTracker,
  unregisterSessionAdvisoryLockTracker,
  withReservedSessionConnection,
  type SessionAdvisoryLockTracker,
} from "./session-advisory-lock.js";
import { WORKSPACE_SOURCE_KEY_LIMIT } from "./workspace-source-key-limit.js";

type SourceTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SourceLockScope = {
  db: Db;
  companyId: string;
  keys: Set<string>;
  transaction: SourceTransaction;
  tracker?: SessionAdvisoryLockTracker;
  active: boolean;
  /** Bound carried from the `wait` that opened the scope. Nested calls cannot
   * take their own `wait`, so blocking acquisitions joined later — such as the
   * first project key added to an issue-only scope — must bound themselves
   * against this deadline instead of acquiring unboundedly. */
  wait?: { signal?: AbortSignal; deadline: number };
  /** Session settings captured when the scope's bounded wait ran, needed to
   * restore `lock_timeout` after a nested bounded acquisition. */
  lockSession?: { lock_timeout: string; pid: number; backend_start: string };
};
const sourceLocks = new AsyncLocalStorage<SourceLockScope>();
export class IsolatedRepositorySourceBusy extends Error {
  sqlstate?: string;
}
export type WorkspaceSourceLockWait = { waitMs: number; signal?: AbortSignal };

async function acquireQueuedSourceLocksInTransaction(
  db: Db,
  transaction: SourceTransaction,
  keys: string[],
  wait: WorkspaceSourceLockWait,
) {
  wait.signal?.throwIfAborted();
  const deadline = performance.now() + wait.waitMs;
  const [settings] = await transaction.execute(sql`select current_setting('lock_timeout') as lock_timeout,
    pg_backend_pid() as pid, backend_start::text from pg_stat_activity where pid=pg_backend_pid()`);
  let cancelling: Promise<unknown> | undefined;
  const cancel = () => {
    cancelling ??= withDedicatedDbConnection(db, async control => {
      const timer = setTimeout(() => { void control.$client.end({ timeout: 0 }); }, 1000);
      try {
        await control.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity
          where pid=${Number(settings.pid)} and backend_start=${String(settings.backend_start)}::timestamptz
            and datname=current_database() and usename=current_user`);
      } finally { clearTimeout(timer); }
    }).catch(() => undefined);
  };
  wait.signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (const key of keys) {
      wait.signal?.throwIfAborted();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
        busy.sqlstate = "55P03";
        throw busy;
      }
      await transaction.execute(sql`select set_config('lock_timeout', ${`${remaining}ms`}, true)`);
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    }
    wait.signal?.throwIfAborted();
    if (performance.now() >= deadline) {
      const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
      busy.sqlstate = "55P03";
      throw busy;
    }
    await transaction.execute(sql`select set_config('lock_timeout', ${String(settings.lock_timeout)}, true)`);
    wait.signal?.throwIfAborted();
  } catch (error) {
    wait.signal?.throwIfAborted();
    const sqlstate = (error as { cause?: { code?: string }; code?: string }).cause?.code
      ?? (error as { code?: string }).code;
    if (sqlstate === "55P03") {
      const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
      busy.sqlstate = sqlstate;
      throw busy;
    }
    throw error;
  } finally {
    wait.signal?.removeEventListener("abort", cancel);
    await cancelling;
  }
}

async function acquireQueuedSourceLocksOnSession(
  db: Db,
  dedicated: Db,
  tracker: SessionAdvisoryLockTracker,
  scope: SourceLockScope,
  keys: string[],
  wait: WorkspaceSourceLockWait,
  settings: { lock_timeout: string; pid: number; backend_start: string },
): Promise<{ lockTimeoutDirty: boolean }> {
  wait.signal?.throwIfAborted();
  const deadline = performance.now() + wait.waitMs;
  let cancelling: Promise<unknown> | undefined;
  const cancel = () => {
    cancelling ??= withDedicatedDbConnection(db, async control => {
      const timer = setTimeout(() => { void control.$client.end({ timeout: 0 }); }, 1000);
      try {
        await control.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity
          where pid=${settings.pid} and backend_start=${settings.backend_start}::timestamptz
            and datname=current_database() and usename=current_user`);
      } finally { clearTimeout(timer); }
    }).catch(() => undefined);
  };
  wait.signal?.addEventListener("abort", cancel, { once: true });
  let lockTimeoutModified = false;
  let lockTimeoutDirty = false;
  try {
    for (const key of keys) {
      wait.signal?.throwIfAborted();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
        busy.sqlstate = "55P03";
        throw busy;
      }
      await dedicated.execute(sql`select set_config('lock_timeout', ${`${remaining}ms`}, false)`);
      lockTimeoutModified = true;
      const rows = await dedicated.execute(sql`select pg_backend_pid() as pid,
        pg_advisory_lock(hashtextextended(${key}, 0))`);
      if (Number((rows[0] as { pid?: unknown } | undefined)?.pid) !== settings.pid) {
        lockTimeoutDirty = true;
        throw new Error("advisory_lock_session_lost");
      }
      tracker.keys.add(key);
      scope.keys.add(key);
    }
    wait.signal?.throwIfAborted();
    if (performance.now() >= deadline) {
      const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
      busy.sqlstate = "55P03";
      throw busy;
    }
    if (lockTimeoutModified) {
      await dedicated.execute(sql`select set_config('lock_timeout', ${settings.lock_timeout}, false)`);
      lockTimeoutModified = false;
    }
    wait.signal?.throwIfAborted();
    return { lockTimeoutDirty };
  } catch (error) {
    wait.signal?.throwIfAborted();
    const sqlstate = (error as { cause?: { code?: string }; code?: string }).cause?.code
      ?? (error as { code?: string }).code;
    if (sqlstate === "55P03") {
      const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
      busy.sqlstate = sqlstate;
      throw busy;
    }
    throw error;
  } finally {
    wait.signal?.removeEventListener("abort", cancel);
    await cancelling;
    if (lockTimeoutModified) {
      try {
        await dedicated.execute(sql`select set_config('lock_timeout', ${settings.lock_timeout}, false)`);
      } catch {
        lockTimeoutDirty = true;
      }
    }
  }
}

// Timers and detached promises keep the async context that created them, so
// work can see a scope whose transaction has committed and whose dedicated
// connection is closed. Only a live scope holds locks.
function heldScope(): SourceLockScope | undefined {
  const scope = sourceLocks.getStore();
  return scope?.active ? scope : undefined;
}

/**
 * Pre-acquires a single-issue independent workspace source lock so callers can
 * overlap advisory-lock acquisition (and optional locked workspace metadata
 * reads) with earlier preparation waves while guaranteeing identical lock
 * lifetime and deterministic unlock on exit.
 */
export interface PrewarmedWorkspaceSourceLock {
  companyId: string;
  issueId: string;
  lockedWorkspaceMetadata: ReadonlyMap<string, Record<string, unknown> | null>;
  runInScope: <T>(action: (transaction: SourceTransaction) => Promise<T>) => Promise<T>;
  release: () => Promise<void>;
}

export function acquirePrewarmedIndependentWorkspaceSourceLock(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    workspaceMetadataId?: string | null;
  },
): Promise<PrewarmedWorkspaceSourceLock> {
  return sourceLocks.exit(
    () =>
      new Promise<PrewarmedWorkspaceSourceLock>((resolveAcquire, rejectAcquire) => {
        let releaseGate!: () => void;
        const holdUntilReleased = new Promise<void>((resolveRelease) => {
          releaseGate = resolveRelease;
        });
        let settledAcquire = false;
        let released = false;

        const holderDone = withWorkspaceSourceLocksWithLockedMetadata(
          db,
          input,
          async (transaction, scope, lockedWorkspaceMetadata) => {
            settledAcquire = true;
            resolveAcquire({
              companyId: input.companyId,
              issueId: input.issueId,
              lockedWorkspaceMetadata,
              runInScope: <T>(action: (tx: SourceTransaction) => Promise<T>) => {
                if (!scope.active || released) {
                  return Promise.reject(new Error("prewarmed_workspace_source_lock_released"));
                }
                return sourceLocks.run(scope, () => action(transaction));
              },
              release: async () => {
                if (!released) {
                  released = true;
                  releaseGate();
                }
                await holderDone;
              },
            });
            await holdUntilReleased;
          },
        ).catch((error) => {
          if (!settledAcquire) {
            settledAcquire = true;
            rejectAcquire(error);
          }
        });
      }),
  );
}

async function withWorkspaceSourceLocksWithLockedMetadata<T>(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    workspaceMetadataId?: string | null;
  },
  action: (
    transaction: SourceTransaction,
    scope: SourceLockScope,
    lockedWorkspaceMetadata: ReadonlyMap<string, Record<string, unknown> | null>,
  ) => Promise<T>,
): Promise<T> {
  const key = `isolated_repository_source:${input.companyId}:${input.issueId}`;
  const parseLockedMetadata = (
    rows: ReadonlyArray<Record<string, unknown>>,
  ): ReadonlyMap<string, Record<string, unknown> | null> => {
    const map = new Map<string, Record<string, unknown> | null>();
    for (const row of rows) {
      if (typeof row.workspace_id === "string" && row.workspace_id.length > 0) {
        const raw = row.workspace_metadata;
        map.set(
          row.workspace_id,
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null,
        );
      }
    }
    return map;
  };

  if (isDedicatedLockConnectionPooled(db)) {
    return withDedicatedDbConnection(db, (connection) =>
      connection.transaction(async (transaction) => {
        const scope: SourceLockScope = {
          db,
          companyId: input.companyId,
          transaction,
          keys: new Set<string>(),
          active: true,
        };
        try {
          const rows = input.workspaceMetadataId
            ? await transaction.execute(sql`
                with locked as materialized (
                  select
                    pg_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired,
                    (select setting::bigint from pg_settings where name = 'idle_in_transaction_session_timeout') as idle_timeout_ms
                )
                select
                  locked.idle_timeout_ms,
                  ew.id::text as workspace_id,
                  ew.metadata as workspace_metadata
                from locked
                left join execution_workspaces ew
                  on ew.company_id = ${input.companyId}::uuid
                 and ew.id = ${input.workspaceMetadataId}::uuid
              `)
            : await transaction.execute(sql`
                select
                  pg_advisory_xact_lock(hashtextextended(${key}, 0)),
                  (select setting::bigint from pg_settings where name = 'idle_in_transaction_session_timeout') as idle_timeout_ms
              `);
          scope.keys.add(key);
          const idleTimeoutMs = Number((rows[0] as { idle_timeout_ms?: unknown } | undefined)?.idle_timeout_ms);
          const lockedWorkspaceMetadata = parseLockedMetadata(
            rows as unknown as ReadonlyArray<Record<string, unknown>>,
          );
          return await withWorkspaceLockKeepalive(transaction, idleTimeoutMs, () =>
            sourceLocks.run(scope, () => action(transaction, scope, lockedWorkspaceMetadata)),
          );
        } finally {
          scope.active = false;
        }
      }),
    );
  }

  return withReservedSessionConnection(db, async ({ dedicated, sessionDb, markDirty }) => {
    const lockHandle = sessionDb as unknown as SourceTransaction;
    let tracker: SessionAdvisoryLockTracker | undefined;
    const scope: SourceLockScope = {
      db,
      companyId: input.companyId,
      transaction: lockHandle,
      keys: new Set<string>(),
      active: true,
    };
    try {
      const rows = input.workspaceMetadataId
        ? await sessionDb.execute(sql`
            with locked as materialized (
              select
                pg_advisory_lock(hashtextextended(${key}, 0)) as acquired,
                pg_backend_pid() as pid,
                coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms
            )
            select
              locked.pid,
              locked.idle_timeout_ms,
              ew.id::text as workspace_id,
              ew.metadata as workspace_metadata
            from locked
            left join execution_workspaces ew
              on ew.company_id = ${input.companyId}::uuid
             and ew.id = ${input.workspaceMetadataId}::uuid
          `)
        : await sessionDb.execute(sql`
            select
              pg_advisory_lock(hashtextextended(${key}, 0)),
              pg_backend_pid() as pid,
              coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms
          `);
      const pid = Number((rows[0] as { pid?: unknown } | undefined)?.pid);
      const idleTimeoutMs = Number((rows[0] as { idle_timeout_ms?: unknown } | undefined)?.idle_timeout_ms);
      tracker = createSessionAdvisoryLockTracker(sessionDb, dedicated, pid, [key]);
      scope.tracker = tracker;
      scope.keys.add(key);
      registerSessionAdvisoryLockTracker(sessionDb, tracker);
      const lockedWorkspaceMetadata = parseLockedMetadata(
        rows as unknown as ReadonlyArray<Record<string, unknown>>,
      );
      return await withWorkspaceLockKeepalive(sessionDb, idleTimeoutMs, () =>
        sourceLocks.run(scope, () => action(lockHandle, scope, lockedWorkspaceMetadata)),
      );
    } finally {
      scope.active = false;
      unregisterSessionAdvisoryLockTracker(sessionDb);
      const clean = tracker ? await tracker.unlockAll() : true;
      if (!clean) markDirty();
    }
  });
}

/** Acquires source locks in a new owner scope and ignores an inherited one.
 * Use it at the root of independent work, such as a run's workspace
 * preparation, that can start inside another operation's source scope.
 * Joining that scope would tie these locks to the other transaction. */
export function withIndependentWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false, wait?: WorkspaceSourceLockWait): Promise<T> {
  return sourceLocks.exit(() => withWorkspaceSourceLocks(db, input, action, tryOnly, wait));
}

export function withIsolatedRepositorySourceLock<T>(db: Db, companyId: string, issueId: string,
  action: () => Promise<T>, tryOnly = false): Promise<T> {
  return withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, action, tryOnly);
}

export async function withWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false, wait?: WorkspaceSourceLockWait): Promise<T> {
  if (wait && (!Number.isSafeInteger(wait.waitMs) || wait.waitMs < 1 || wait.waitMs > 2_147_483_647))
    throw new Error("workspace_source_wait_invalid");
  const keys = [...new Set([
    ...(input.issueIds ?? []).map(id => `isolated_repository_source:${input.companyId}:${id}`),
    ...(input.projectIds ?? []).map(id => `managed_project_source:${input.companyId}:${id}`),
  ])].sort();
  if (keys.length > WORKSPACE_SOURCE_KEY_LIMIT) throw new Error("workspace_source_scope_limit");
  const held = heldScope();
  if (wait && held?.db === db) throw new Error("workspace_source_wait_requires_independent_scope");
  const acquire = async (scope: SourceLockScope, nonblocking: boolean) => {
    const missing = keys.filter((key) => !scope.keys.has(key));
    if (!nonblocking && missing.length > 0 && scope.wait) {
      const bounded = {
        waitMs: Math.max(Math.ceil(scope.wait.deadline - performance.now()), 0),
        signal: scope.wait.signal,
      };
      if (scope.tracker && scope.lockSession) {
        await acquireQueuedSourceLocksOnSession(
          scope.db, scope.tracker.db, scope.tracker, scope, missing, bounded, scope.lockSession);
      } else {
        await acquireQueuedSourceLocksInTransaction(scope.db, scope.transaction, missing, bounded);
        for (const key of missing) scope.keys.add(key);
      }
      return;
    }
    if (scope.tracker) {
      const newlyAcquired: string[] = [];
      try {
        for (const key of keys) {
          if (scope.keys.has(key)) continue;
          const acquired = await scope.tracker.acquire(key, { tryOnly: nonblocking });
          if (nonblocking && !acquired) throw new IsolatedRepositorySourceBusy("workspace_source_busy");
          scope.keys.add(key);
          newlyAcquired.push(key);
        }
      } catch (error) {
        if (newlyAcquired.length > 0) {
          for (const key of newlyAcquired) scope.keys.delete(key);
          const clean = await scope.tracker.unlockKeys(newlyAcquired);
          if (!clean) await scope.tracker.dedicated.$client.end({ timeout: 1 }).catch(() => undefined);
        }
        throw error;
      }
      return;
    }
    for (const key of keys) {
      if (scope.keys.has(key)) continue;
      const lock = nonblocking ? sql`pg_try_advisory_xact_lock(hashtextextended(${key}, 0))`
        : sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const rows = await scope.transaction.execute(sql`select ${lock} as acquired`);
      if (nonblocking && !rows[0]?.acquired) throw new IsolatedRepositorySourceBusy("workspace_source_busy");
      scope.keys.add(key);
    }
  };
  if (held?.db === db) {
    if (new Set([...held.keys, ...keys]).size > WORKSPACE_SOURCE_KEY_LIMIT) throw new Error("workspace_source_scope_limit");
    if (held.companyId !== input.companyId) throw new Error("workspace_source_company_mismatch");
    const onlyProjectKeys = keys.filter(key => !held.keys.has(key)).every(key => key.startsWith("managed_project_source:"));
    const alreadyHasProject = [...held.keys].some(key => key.startsWith("managed_project_source:"));
    await acquire(held, !onlyProjectKeys || alreadyHasProject);
    return action(held.transaction);
  }
  if (isDedicatedLockConnectionPooled(db)) {
    return withDedicatedDbConnection(db, connection => connection.transaction(async transaction => {
      const scope: SourceLockScope = { db, companyId: input.companyId, transaction, keys: new Set<string>(), active: true };
      try {
        let idleTimeoutMs: number;
        if (wait) {
          scope.wait = { signal: wait.signal, deadline: performance.now() + wait.waitMs };
          await acquireQueuedSourceLocksInTransaction(db, transaction, keys, wait);
          for (const key of keys) scope.keys.add(key);
          const rows = await transaction.execute(sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`);
          idleTimeoutMs = Number(rows[0]?.idle_timeout_ms);
        } else if (!tryOnly && keys.length === 1) {
          const rows = await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${keys[0]!}, 0)),
            (select setting::bigint from pg_settings where name = 'idle_in_transaction_session_timeout') as idle_timeout_ms`);
          scope.keys.add(keys[0]!);
          idleTimeoutMs = Number(rows[0]?.idle_timeout_ms);
        } else {
          await acquire(scope, tryOnly);
          const rows = await transaction.execute(sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`);
          idleTimeoutMs = Number(rows[0]?.idle_timeout_ms);
        }
        return await withWorkspaceLockKeepalive(transaction, idleTimeoutMs,
          () => sourceLocks.run(scope, () => action(transaction)));
      } finally {
        scope.active = false;
      }
    }));
  }
  return withReservedSessionConnection(db, async ({ dedicated, sessionDb, markDirty }) => {
    const lockHandle = sessionDb as unknown as SourceTransaction;
    let tracker: SessionAdvisoryLockTracker | undefined;
    const scope: SourceLockScope = { db, companyId: input.companyId, transaction: lockHandle, keys: new Set<string>(), active: true };
    try {
      let idleTimeoutMs: number;
      if (wait) {
        const [settings] = await sessionDb.execute(sql`select current_setting('lock_timeout') as lock_timeout,
          pg_backend_pid() as pid,
          backend_start::text as backend_start,
          coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms
          from pg_stat_activity where pid = pg_backend_pid()`);
        const pid = Number(settings?.pid);
        idleTimeoutMs = Number(settings?.idle_timeout_ms);
        tracker = createSessionAdvisoryLockTracker(sessionDb, dedicated, pid);
        scope.tracker = tracker;
        scope.wait = { signal: wait.signal, deadline: performance.now() + wait.waitMs };
        scope.lockSession = {
          lock_timeout: String(settings?.lock_timeout ?? "0"),
          pid,
          backend_start: String(settings?.backend_start ?? ""),
        };
        registerSessionAdvisoryLockTracker(sessionDb, tracker);
        const queued = await acquireQueuedSourceLocksOnSession(db, sessionDb, tracker, scope, keys, wait, scope.lockSession);
        if (queued.lockTimeoutDirty) markDirty();
      } else if (!tryOnly && keys.length === 1) {
        const rows = await sessionDb.execute(sql`select pg_advisory_lock(hashtextextended(${keys[0]!}, 0)),
          pg_backend_pid() as pid,
          coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms`);
        const pid = Number((rows[0] as { pid?: unknown } | undefined)?.pid);
        idleTimeoutMs = Number((rows[0] as { idle_timeout_ms?: unknown } | undefined)?.idle_timeout_ms);
        tracker = createSessionAdvisoryLockTracker(sessionDb, dedicated, pid, [keys[0]!]);
        scope.tracker = tracker;
        scope.keys.add(keys[0]!);
        registerSessionAdvisoryLockTracker(sessionDb, tracker);
      } else {
        const rows = await sessionDb.execute(sql`select pg_backend_pid() as pid,
          coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms`);
        const pid = Number((rows[0] as { pid?: unknown } | undefined)?.pid);
        idleTimeoutMs = Number((rows[0] as { idle_timeout_ms?: unknown } | undefined)?.idle_timeout_ms);
        tracker = createSessionAdvisoryLockTracker(sessionDb, dedicated, pid);
        scope.tracker = tracker;
        registerSessionAdvisoryLockTracker(sessionDb, tracker);
        await acquire(scope, tryOnly);
      }
      return await withWorkspaceLockKeepalive(sessionDb, idleTimeoutMs,
        () => sourceLocks.run(scope, () => action(lockHandle)));
    } finally {
      scope.active = false;
      unregisterSessionAdvisoryLockTracker(sessionDb);
      const clean = tracker ? await tracker.unlockAll() : true;
      if (!clean) markDirty();
    }
  });
}

export async function managedProjectSourceIdentity(companyId: string, cwd: string): Promise<string | null> {
  const root = await canonicalRepositoryRoot(path.join(resolvePaperclipInstanceRoot(), "projects"));
  const target = await canonicalRepositoryRoot(cwd);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const [owner, projectId] = relative.split(path.sep);
  if (owner !== companyId) throw new Error("workspace_source_company_mismatch");
  return projectId && /^[a-f0-9-]{36}$/.test(projectId) ? projectId : null;
}

export async function isolatedTaskSourceIdentity(companyId: string, cwd: string): Promise<string | null> {
  const root = await canonicalRepositoryRoot(resolvePaperclipInstanceRoot());
  const relative = path.relative(root, await canonicalRepositoryRoot(cwd)).split(path.sep);
  if (!["isolated-workspaces", "isolated-workspace-attempts", "isolated-repository-sources"].includes(relative[0])) return null;
  if (relative[0] === "isolated-repository-sources" && relative[3] !== "checkout") return null;
  if (relative[1] !== companyId) throw new Error("workspace_source_company_mismatch");
  return relative[2] && /^[a-f0-9-]{36}$/.test(relative[2]) ? relative[2] : null;
}

export async function retainManagedProjectSource(db: Db, companyId: string, cwd: string): Promise<void> {
  const projectId = await managedProjectSourceIdentity(companyId, cwd);
  if (!projectId) return;
  if (heldScope()?.db !== db) throw new Error("workspace_source_admission_scope_required");
  await withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => undefined, true);
}

export async function workspaceSourceIdentities(companyId: string, cwd: string) {
  cwd = await canonicalRepositoryRoot(cwd);
  const git = await readWorkspaceGitSourceRoots(cwd, { ancestors: true });
  const roots = [cwd, ...(git ? [git.root, git.gitDirectory.path, git.commonDirectory.path,
    ...git.objectDirectories.map(directory => directory.path)] : [])];
  const projectIds = new Set<string>(), issueIds = new Set<string>(), unownedPaths: string[] = [];
  for (const target of new Set(roots)) {
    const projectId = await managedProjectSourceIdentity(companyId, target);
    const issueId = await isolatedTaskSourceIdentity(companyId, target);
    if (projectId) projectIds.add(projectId);
    if (issueId) issueIds.add(issueId);
    if (!projectId && !issueId) unownedPaths.push(target);
  }
  return { projectIds: [...projectIds].sort(), issueIds: [...issueIds].sort(), unownedPaths, git };
}

export async function retainCurrentWorkspaceSource(cwd: string): Promise<void> {
  const scope = heldScope();
  if (!scope) return;
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  await withWorkspaceSourceLocks(scope.db, { companyId: scope.companyId, ...identities }, async () => undefined, true);
}

export async function assertCurrentWorkspaceSourceHeld(cwd: string): Promise<void> {
  const scope = heldScope();
  if (!scope) throw new Error("workspace_source_admission_scope_required");
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  if (identities.projectIds.some(id => !scope.keys.has(`managed_project_source:${scope.companyId}:${id}`))
    || identities.issueIds.some(id => !scope.keys.has(`isolated_repository_source:${scope.companyId}:${id}`))) {
    throw new IsolatedRepositorySourceBusy("workspace_source_busy");
  }
}
