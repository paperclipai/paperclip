import {
  hasDirectDedicatedConnection,
  recordDatabaseStatement,
  withDedicatedDbConnection,
  type Db,
  type DedicatedDbConnectionOptions,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";

type ReservedSql = Awaited<ReturnType<Db["$client"]["reserve"]>>;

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

/**
 * Returns true when dedicated advisory-lock connections for `db` route through
 * a transaction-multiplexing pooler. When `createDb` was configured with a
 * validated non-pooled `directConnectionUrl`, dedicated lock connections bypass
 * the pooler even if the primary pool uses a `-pooler.` endpoint.
 */
export function isDedicatedLockConnectionPooled(db: Pick<Db, "$client"> | HostOptionsShape): boolean {
  if (hasDirectDedicatedConnection(db as Db)) return false;
  return isTransactionPooledDb(db);
}

export interface SessionAdvisoryLockTracker {
  readonly db: Db;
  readonly dedicated: Db;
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

const reservedStatementLogger = {
  logQuery(): void {
    recordDatabaseStatement();
  },
};

/**
 * Wraps a reserved postgres.js connection in a Drizzle Db handle whose
 * `.transaction()` runs through `dedicated.transaction(...)` while routing
 * `dedicated.$client.begin` and `reserved.savepoint` onto that exact reserved
 * physical connection.
 *
 * This preserves all of `createDb`'s transaction hooks (`installDatabaseWorkSignals`,
 * `markOpenTransactions` / `afterTransactionCommit`, `statementCountingLogger`)
 * WITHOUT borrowing a connection from the main pool (avoiding pool-exhaustion
 * deadlocks when `DATABASE_POOL_MAX=1`) AND keeps every write tied to the exact
 * lock-holding backend (so losing the lock session fails the transaction).
 *
 * Holding `dedicated.$client.reserve()` also pins the physical backend socket
 * in postgres.js so neither `idle_timeout` nor `max_lifetime` can close or
 * recycle the session while advisory locks are held, and a dropped socket
 * rejects immediately instead of silently reconnecting to a new backend.
 */
function createReservedSessionDb(
  dedicated: Db,
  reserved: ReservedSql,
): { sessionDb: Db; restoreBegin: () => void } {
  if (!("options" in reserved) || !(reserved as { options?: unknown }).options) {
    Object.defineProperty(reserved, "options", {
      value: dedicated.$client.options,
      configurable: true,
    });
  }

  let savepointCounter = 0;
  const runSavepoint = async <T>(fn: (sql: ReservedSql) => Promise<T>): Promise<T> => {
    savepointCounter += 1;
    const name = `paperclip_sp_${savepointCounter}`;
    await reserved.unsafe(`savepoint ${name}`);
    try {
      const result = await fn(reserved);
      await reserved.unsafe(`release savepoint ${name}`);
      return result;
    } catch (error) {
      try {
        await reserved.unsafe(`rollback to savepoint ${name}`);
      } catch {
        // Ignore rollback failure on a broken connection; original error wins.
      }
      throw error;
    }
  };
  Object.defineProperty(reserved, "savepoint", {
    value: runSavepoint,
    configurable: true,
    writable: true,
  });

  const origBegin = dedicated.$client.begin;
  const runBegin = async <T>(
    optionsOrFn: string | ((sql: ReservedSql) => Promise<T>),
    maybeFn?: (sql: ReservedSql) => Promise<T>,
  ): Promise<T> => {
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn!;
    const options = typeof optionsOrFn === "string" && optionsOrFn.trim().length > 0 ? ` ${optionsOrFn}` : "";
    await reserved.unsafe(`begin${options}`);
    try {
      const result = await fn(reserved);
      await reserved.unsafe("commit");
      return result;
    } catch (error) {
      try {
        await reserved.unsafe("rollback");
      } catch {
        // Ignore rollback failure on a broken connection; original error wins.
      }
      throw error;
    }
  };
  (dedicated.$client as unknown as { begin: typeof runBegin }).begin = runBegin;

  const fullSchema = (dedicated as unknown as { _?: { fullSchema?: Record<string, unknown> } })._?.fullSchema;
  const reservedDb = (fullSchema
    ? drizzle(reserved as unknown as typeof dedicated.$client, { schema: fullSchema, logger: reservedStatementLogger })
    : drizzle(reserved as unknown as typeof dedicated.$client, { logger: reservedStatementLogger })) as unknown as Db;

  reservedDb.transaction = dedicated.transaction.bind(dedicated);
  return {
    sessionDb: reservedDb,
    restoreBegin: () => {
      dedicated.$client.begin = origBegin;
    },
  };
}

export async function withReservedSessionConnection<T>(
  db: Db,
  action: (context: { dedicated: Db; sessionDb: Db; markDirty: () => void }) => Promise<T>,
  dedicatedOptions?: DedicatedDbConnectionOptions,
): Promise<T> {
  return withDedicatedDbConnection(
    db,
    async (dedicated) => {
      const reserved = await dedicated.$client.reserve();
      const { sessionDb, restoreBegin } = createReservedSessionDb(dedicated, reserved);
      let dirty = false;
      const markDirty = () => {
        dirty = true;
      };
      try {
        return await action({ dedicated, sessionDb, markDirty });
      } catch (error) {
        dirty = true;
        throw error;
      } finally {
        restoreBegin();
        try {
          reserved.release();
        } catch {
          dirty = true;
        }
        if (dirty) {
          await dedicated.$client.end({ timeout: 1 }).catch(() => undefined);
        }
      }
    },
    dedicatedOptions,
  );
}

export async function unlockSessionAdvisoryKeys(
  sessionDb: Db,
  expectedPid: number,
  keys: readonly string[],
): Promise<boolean> {
  if (keys.length === 0) return true;
  try {
    if (keys.length === 1) {
      const rows = await sessionDb.execute(sql`select pg_backend_pid() as pid,
        pg_advisory_unlock(hashtextextended(${keys[0]!}, 0)) as unlocked`);
      const row = rows[0] as { pid?: unknown; unlocked?: unknown } | undefined;
      return Number(row?.pid) === expectedPid && row?.unlocked === true;
    }
    const ordered = [...keys].reverse();
    const keyArray = sql`array[${sql.join(ordered.map((key) => sql`${key}`), sql`, `)}]::text[]`;
    const rows = await sessionDb.execute(sql`select pg_backend_pid() as pid,
      bool_and(pg_advisory_unlock(hashtextextended(k, 0))) as unlocked
      from unnest(${keyArray}) as k`);
    const row = rows[0] as { pid?: unknown; unlocked?: unknown } | undefined;
    return Number(row?.pid) === expectedPid && row?.unlocked === true;
  } catch {
    return false;
  }
}

export function createSessionAdvisoryLockTracker(
  sessionDb: Db,
  dedicated: Db,
  pid: number,
  initialKeys: readonly string[] = [],
): SessionAdvisoryLockTracker {
  const keys = new Set<string>(initialKeys);
  return {
    db: sessionDb,
    dedicated,
    pid,
    keys,
    async acquire(key: string, options?: { tryOnly?: boolean }): Promise<boolean> {
      if (keys.has(key)) return true;
      if (options?.tryOnly) {
        const rows = await sessionDb.execute(sql`select pg_backend_pid() as pid,
          pg_try_advisory_lock(hashtextextended(${key}, 0)) as acquired`);
        const row = rows[0] as { pid?: unknown; acquired?: unknown } | undefined;
        if (Number(row?.pid) !== pid) {
          throw new Error("advisory_lock_session_lost");
        }
        if (row?.acquired !== true) return false;
        keys.add(key);
        return true;
      }
      const rows = await sessionDb.execute(sql`select pg_backend_pid() as pid,
        pg_advisory_lock(hashtextextended(${key}, 0))`);
      const row = rows[0] as { pid?: unknown } | undefined;
      if (Number(row?.pid) !== pid) {
        throw new Error("advisory_lock_session_lost");
      }
      keys.add(key);
      return true;
    },
    async unlockKeys(targetKeys: readonly string[]): Promise<boolean> {
      const held = targetKeys.filter((key) => keys.has(key));
      for (const key of held) keys.delete(key);
      return unlockSessionAdvisoryKeys(sessionDb, pid, held);
    },
    async unlockAll(): Promise<boolean> {
      const held = [...keys];
      keys.clear();
      return unlockSessionAdvisoryKeys(sessionDb, pid, held);
    },
    async assertHeld(key?: string): Promise<boolean> {
      const checkKeys = key !== undefined ? [key] : [...keys];
      if (checkKeys.length === 0) {
        const rows = await sessionDb.execute(sql`select (pg_backend_pid() = ${pid}) as held`);
        return (rows[0] as { held?: unknown } | undefined)?.held === true;
      }
      const keyArray = sql`array[${sql.join(checkKeys.map((k) => sql`${k}`), sql`, `)}]::text[]`;
      const rows = await sessionDb.execute(sql`select (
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
  if (isDedicatedLockConnectionPooled(db)) {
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

  return withReservedSessionConnection(
    db,
    async ({ dedicated, sessionDb, markDirty }) => {
      const lockExpr = options.tryOnly
        ? sql`pg_try_advisory_lock(hashtextextended(${key}, 0))`
        : sql`pg_advisory_lock(hashtextextended(${key}, 0))`;
      const rows = await sessionDb.execute(sql`select ${lockExpr} as acquired,
        pg_backend_pid() as pid,
        coalesce((select setting::bigint from pg_settings where name = 'idle_session_timeout'), 0) as idle_timeout_ms`);
      const row = rows[0] as { acquired?: unknown; pid?: unknown; idle_timeout_ms?: unknown } | undefined;
      if (options.tryOnly && row?.acquired !== true) {
        if (options.onBusy) return options.onBusy();
        throw new Error("advisory_lock_busy");
      }
      const pid = Number(row?.pid);
      const idleTimeoutMs = Number(row?.idle_timeout_ms);
      const tracker = createSessionAdvisoryLockTracker(sessionDb, dedicated, pid, [key]);
      registerSessionAdvisoryLockTracker(sessionDb, tracker);
      try {
        return await withWorkspaceLockKeepalive(sessionDb, idleTimeoutMs, () =>
          action({
            lock: sessionDb,
            assertHeld: () => tracker.assertHeld(),
          }),
        );
      } finally {
        unregisterSessionAdvisoryLockTracker(sessionDb);
        const clean = await tracker.unlockAll();
        if (!clean) markDirty();
      }
    },
    options.dedicatedOptions,
  );
}
