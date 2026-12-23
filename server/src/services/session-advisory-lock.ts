import { withDedicatedDbConnection, type Db, type DedicatedDbConnectionOptions } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";

const TRANSACTION_POOLER_HOST = /pooler|pgbouncer/i;

type HostOptionsShape = { $client?: { options?: { host?: string | readonly string[] } } };

/**
 * Returns true when `db` connects through a transaction-multiplexing pooler
 * (such as Neon `-pooler.` endpoints or PgBouncer). Session-level advisory
 * locks (`pg_advisory_lock`) are unsafe over transaction-pooled connections
 * because the backend session can be reassigned between statements; callers
 * must fall back to transaction-scoped `pg_advisory_xact_lock` in that case.
 */
export function isTransactionPooledDb(db: Pick<Db, "$client"> | HostOptionsShape): boolean {
  const rawHost = (db as HostOptionsShape).$client?.options?.host;
  const hosts = Array.isArray(rawHost) ? rawHost : typeof rawHost === "string" ? [rawHost] : [];
  return hosts.some((host) => typeof host === "string" && TRANSACTION_POOLER_HOST.test(host));
}

export interface SessionAdvisoryLockTracker {
  readonly db: Db;
  readonly pid: number;
  readonly keys: Set<string>;
  acquire(key: string, options?: { tryOnly?: boolean }): Promise<boolean>;
  unlockKeys(keys: readonly string[]): Promise<boolean>;
  unlockAll(): Promise<boolean>;
  assertHeld(key?: string): Promise<boolean>;
}

const sessionLockTrackers = new WeakMap<object, SessionAdvisoryLockTracker>();

export function getSessionAdvisoryLockTracker(handle: object): SessionAdvisoryLockTracker | undefined {
  return sessionLockTrackers.get(handle);
}

export function registerSessionAdvisoryLockTracker(handle: object, tracker: SessionAdvisoryLockTracker): void {
  sessionLockTrackers.set(handle, tracker);
}

export function unregisterSessionAdvisoryLockTracker(handle: object): void {
  sessionLockTrackers.delete(handle);
}

export async function unlockSessionAdvisoryKeys(
  dedicated: Db,
  expectedPid: number,
  keys: readonly string[],
): Promise<boolean> {
  if (keys.length === 0) return true;
  try {
    if (keys.length === 1) {
      const rows = await dedicated.execute(sql`select pg_backend_pid() as pid,
        pg_advisory_unlock(hashtextextended(${keys[0]!}, 0)) as unlocked`);
      const row = rows[0] as { pid?: unknown; unlocked?: unknown } | undefined;
      return Number(row?.pid) === expectedPid && row?.unlocked === true;
    }
    const ordered = [...keys].reverse();
    const keyArray = sql`array[${sql.join(ordered.map((key) => sql`${key}`), sql`, `)}]::text[]`;
    const rows = await dedicated.execute(sql`select pg_backend_pid() as pid,
      bool_and(pg_advisory_unlock(hashtextextended(k, 0))) as unlocked
      from unnest(${keyArray}) as k`);
    const row = rows[0] as { pid?: unknown; unlocked?: unknown } | undefined;
    return Number(row?.pid) === expectedPid && row?.unlocked === true;
  } catch {
    return false;
  }
}

export function createSessionAdvisoryLockTracker(
  dedicated: Db,
  pid: number,
  initialKeys: readonly string[] = [],
): SessionAdvisoryLockTracker {
  const keys = new Set<string>(initialKeys);
  return {
    db: dedicated,
    pid,
    keys,
    async acquire(key: string, options?: { tryOnly?: boolean }): Promise<boolean> {
      if (keys.has(key)) return true;
      if (options?.tryOnly) {
        const rows = await dedicated.execute(sql`select pg_backend_pid() as pid,
          pg_try_advisory_lock(hashtextextended(${key}, 0)) as acquired`);
        const row = rows[0] as { pid?: unknown; acquired?: unknown } | undefined;
        if (Number(row?.pid) !== pid) {
          await dedicated.$client.end({ timeout: 1 }).catch(() => undefined);
          throw new Error("advisory_lock_session_lost");
        }
        if (row?.acquired !== true) return false;
        keys.add(key);
        return true;
      }
      const rows = await dedicated.execute(sql`select pg_backend_pid() as pid,
        pg_advisory_lock(hashtextextended(${key}, 0))`);
      const row = rows[0] as { pid?: unknown } | undefined;
      if (Number(row?.pid) !== pid) {
        await dedicated.$client.end({ timeout: 1 }).catch(() => undefined);
        throw new Error("advisory_lock_session_lost");
      }
      keys.add(key);
      return true;
    },
    async unlockKeys(targetKeys: readonly string[]): Promise<boolean> {
      const held = targetKeys.filter((key) => keys.has(key));
      for (const key of held) keys.delete(key);
      return unlockSessionAdvisoryKeys(dedicated, pid, held);
    },
    async unlockAll(): Promise<boolean> {
      const held = [...keys];
      keys.clear();
      return unlockSessionAdvisoryKeys(dedicated, pid, held);
    },
    async assertHeld(key?: string): Promise<boolean> {
      const checkKeys = key !== undefined ? [key] : [...keys];
      if (checkKeys.length === 0) {
        const rows = await dedicated.execute(sql`select (pg_backend_pid() = ${pid}) as held`);
        return (rows[0] as { held?: unknown } | undefined)?.held === true;
      }
      const keyArray = sql`array[${sql.join(checkKeys.map((k) => sql`${k}`), sql`, `)}]::text[]`;
      const rows = await dedicated.execute(sql`select (
        pg_backend_pid() = ${pid}
        and (
          select bool_and(exists (
            select 1
            from pg_locks
            where pid = pg_backend_pid()
              and locktype = 'advisory'
              and granted
              and objsubid = 1
              and ((classid::bigint << 32) | objid::bigint) = hashtextextended(k, 0)
          ))
          from unnest(${keyArray}) as k
        )
      ) as held`);
      return (rows[0] as { held?: unknown } | undefined)?.held === true;
    },
  };
}

/**
 * Acquires a blocking advisory lock on `handle`. If `handle` is a dedicated
 * session-lock connection tracked by `SessionAdvisoryLockTracker`, acquires a
 * session-level `pg_advisory_lock` and registers it for cleanup on scope exit.
 * Otherwise acquires a transaction-scoped `pg_advisory_xact_lock`.
 */
export async function acquireAdvisoryLockOnHandle(
  handle: Pick<Db, "execute">,
  key: string,
): Promise<void> {
  const tracker = sessionLockTrackers.get(handle as object);
  if (tracker) {
    await tracker.acquire(key, { tryOnly: false });
    return;
  }
  await handle.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/**
 * Tries to acquire an advisory lock on `handle` without blocking. If `handle`
 * is a dedicated session-lock connection tracked by `SessionAdvisoryLockTracker`,
 * acquires a session-level `pg_try_advisory_lock` and registers it for cleanup
 * on scope exit. Otherwise acquires a transaction-scoped `pg_try_advisory_xact_lock`.
 */
export async function tryAcquireAdvisoryLockOnHandle(
  handle: Pick<Db, "execute">,
  key: string,
): Promise<boolean> {
  const tracker = sessionLockTrackers.get(handle as object);
  if (tracker) {
    return tracker.acquire(key, { tryOnly: true });
  }
  const rows = await handle.execute(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`,
  );
  return (rows[0] as { acquired?: unknown } | undefined)?.acquired === true;
}

export async function withSingleAdvisoryLock<T>(
  db: Db,
  key: string,
  options: {
    tryOnly?: boolean;
    onBusy?: () => T | Promise<T>;
    dedicatedOptions?: DedicatedDbConnectionOptions;
  },
  action: (context: { lock: Db; assertHeld: () => Promise<boolean> }) => Promise<T>,
): Promise<T> {
  if (isTransactionPooledDb(db)) {
    return withDedicatedDbConnection(
      db,
      (dedicated) =>
        dedicated.transaction(async (tx) => {
          const lockExpr = options.tryOnly
            ? sql`pg_try_advisory_xact_lock(hashtextextended(${key}, 0))`
            : sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
          const rows = await tx.execute(sql`select ${lockExpr} as acquired,
            (select setting::bigint from pg_settings where name = 'idle_in_transaction_session_timeout') as idle_timeout_ms`);
          const row = rows[0] as { acquired?: unknown; idle_timeout_ms?: unknown } | undefined;
          if (options.tryOnly && row?.acquired !== true) {
            if (options.onBusy) return options.onBusy();
            throw new Error("advisory_lock_busy");
          }
          const lockHandle = tx as unknown as Db;
          return withWorkspaceLockKeepalive(lockHandle, Number(row?.idle_timeout_ms), () =>
            action({
              lock: lockHandle,
              assertHeld: async () => {
                await tx.execute(sql`select 1`);
                return true;
              },
            }),
          );
        }),
      options.dedicatedOptions,
    );
  }

  return withDedicatedDbConnection(
    db,
    async (dedicated) => {
      const lockExpr = options.tryOnly
        ? sql`pg_try_advisory_lock(hashtextextended(${key}, 0))`
        : sql`pg_advisory_lock(hashtextextended(${key}, 0))`;
      const rows = await dedicated.execute(sql`select ${lockExpr} as acquired,
        pg_backend_pid() as pid,
        coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms`);
      const row = rows[0] as { acquired?: unknown; pid?: unknown; idle_timeout_ms?: unknown } | undefined;
      if (options.tryOnly && row?.acquired !== true) {
        if (options.onBusy) return options.onBusy();
        throw new Error("advisory_lock_busy");
      }
      const pid = Number(row?.pid);
      const idleTimeoutMs = Number(row?.idle_timeout_ms);
      const tracker = createSessionAdvisoryLockTracker(dedicated, pid, [key]);
      registerSessionAdvisoryLockTracker(dedicated, tracker);
      try {
        return await withWorkspaceLockKeepalive(dedicated, idleTimeoutMs, () =>
          action({
            lock: dedicated,
            assertHeld: () => tracker.assertHeld(),
          }),
        );
      } finally {
        unregisterSessionAdvisoryLockTracker(dedicated);
        const clean = await tracker.unlockAll();
        if (!clean) {
          await dedicated.$client.end({ timeout: 1 }).catch(() => undefined);
        }
      }
    },
    options.dedicatedOptions,
  );
}
