import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, hasDirectDedicatedConnection, signalDatabaseWork, subscribeDatabaseWork } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  isDedicatedLockConnectionPooled,
  isTransactionPooledDb,
  withSingleAdvisoryLock,
} from "./session-advisory-lock.js";
import {
  IsolatedRepositorySourceBusy,
  withIndependentWorkspaceSourceLocks,
  withWorkspaceSourceLocks,
} from "./workspace-source-lock.js";
import {
  tryAcquireExecutionWorkspaceLifecycleLock,
  withExecutionWorkspaceLifecycleLock,
} from "./execution-workspace-lifecycle-lock.js";
import { tryLockNativeWorkspaceFinalization } from "./native-runtime/native-workspace-finalization-ownership.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Session advisory lock tests require Postgres: ${support.reason}`);

describe("isTransactionPooledDb", () => {
  it("detects Neon pooler and PgBouncer hostnames", () => {
    expect(isTransactionPooledDb({ $client: { options: { host: ["ep-autumn-dew-123456-pooler.us-east-2.aws.neon.tech"] } } })).toBe(true);
    expect(isTransactionPooledDb({ $client: { options: { host: ["pgbouncer.internal"] } } })).toBe(true);
    expect(isTransactionPooledDb({ $client: { options: { host: "pooler.example.internal" } } })).toBe(true);
  });

  it("treats direct Postgres hosts and sockets as session-capable", () => {
    expect(isTransactionPooledDb({ $client: { options: { host: ["ep-autumn-dew-123456.us-east-2.aws.neon.tech"] } } })).toBe(false);
    expect(isTransactionPooledDb({ $client: { options: { host: ["127.0.0.1"] } } })).toBe(false);
    expect(isTransactionPooledDb({ $client: { options: { host: ["/tmp/pg-socket"] } } })).toBe(false);
    expect(isTransactionPooledDb({})).toBe(false);
  });
});

describePostgres("session advisory locks on direct Postgres", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let observer: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("session-advisory-lock-");
    db = createDb(database.connectionString, { maxConnections: 2 });
    observer = createDb(database.connectionString, { maxConnections: 2 });
  }, 90_000);

  afterAll(async () => {
    try {
      await observer?.$client.end({ timeout: 1 });
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
    }
  });

  async function inspectAdvisoryLockHolder(key: string) {
    const rows = await observer.execute<{
      pid: number;
      state: string | null;
      backend_xid: string | null;
      backend_xmin: string | null;
    }>(sql`
      select a.pid, a.state, a.backend_xid::text, a.backend_xmin::text
      from pg_locks l
      join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'advisory'
        and l.granted
        and l.objsubid = 1
        and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${key}, 0)
    `);
    return rows as unknown as Array<{
      pid: number;
      state: string | null;
      backend_xid: string | null;
      backend_xmin: string | null;
    }>;
  }

  it("holds session advisory lock outside any transaction (state='idle', no xid/xmin pin)", async () => {
    const key = `session-lock-state:${randomUUID()}`;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });

    const work = withSingleAdvisoryLock(db, key, {}, async ({ assertHeld }) => {
      entered();
      await pending;
      expect(await assertHeld()).toBe(true);
      return "ok";
    });

    await started;
    try {
      const holders = await inspectAdvisoryLockHolder(key);
      expect(holders).toHaveLength(1);
      expect(holders[0]!.state).toBe("idle");
      expect(holders[0]!.backend_xid).toBeNull();
      expect(holders[0]!.backend_xmin).toBeNull();
    } finally {
      release();
    }
    expect(await work).toBe("ok");
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
  });

  it("enforces mutual exclusion across concurrent callers and releases immediately on error", async () => {
    const key = `session-lock-mutex:${randomUUID()}`;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });

    const events: string[] = [];
    const first = withSingleAdvisoryLock(db, key, {}, async () => {
      events.push("first:enter");
      entered();
      await pending;
      events.push("first:exit");
      return "first";
    });

    await started;

    // Non-blocking tryOnly immediately reports busy while first holds the lock
    const busy = await withSingleAdvisoryLock(
      db,
      key,
      { tryOnly: true, onBusy: () => "busy" as const },
      async () => "unexpected" as const,
    );
    expect(busy).toBe("busy");

    // Blocking caller waits until first finishes
    const second = withSingleAdvisoryLock(db, key, {}, async () => {
      events.push("second:enter");
      return "second";
    });

    await delay(50);
    expect(events).toEqual(["first:enter"]);

    release();
    expect(await first).toBe("first");
    expect(await second).toBe("second");
    expect(events).toEqual(["first:enter", "first:exit", "second:enter"]);
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);

    // Thrown error releases lock immediately and preserves the error
    const boom = new Error("work_failed");
    await expect(
      withSingleAdvisoryLock(db, key, {}, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);

    const afterError = await withSingleAdvisoryLock(
      db,
      key,
      { tryOnly: true, onBusy: () => "busy" as const },
      async () => "acquired" as const,
    );
    expect(afterError).toBe("acquired");
  });

  it("detects a terminated lock backend in assertHeld instead of silently reconnecting", async () => {
    const key = `session-lock-lost:${randomUUID()}`;
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { resume = resolve; });

    const work = withSingleAdvisoryLock(db, key, {}, async ({ assertHeld }) => {
      entered();
      await pending;
      return assertHeld();
    });

    await started;
    const holders = await inspectAdvisoryLockHolder(key);
    expect(holders).toHaveLength(1);
    await observer.execute(sql`select pg_terminate_backend(${holders[0]!.pid})`);
    await delay(50);
    resume();

    // assertHeld must either return false (reconnected to a new pid without the lock) or reject
    const outcome = await work.then(
      (held) => ({ held }),
      () => ({ held: false }),
    );
    expect(outcome.held).toBe(false);
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
  });

  it("holds withWorkspaceSourceLocks outside any transaction and rolls back partial multi-key acquisition", async () => {
    const companyId = randomUUID();
    const issueA = `00000000-0000-0000-0000-${randomUUID().slice(-12)}`;
    const issueB = `ffffffff-ffff-ffff-ffff-${randomUUID().slice(-12)}`;
    const keyA = `isolated_repository_source:${companyId}:${issueA}`;
    const keyB = `isolated_repository_source:${companyId}:${issueB}`;

    let enteredB!: () => void;
    let releaseB!: () => void;
    const startedB = new Promise<void>((resolve) => { enteredB = resolve; });
    const pendingB = new Promise<void>((resolve) => { releaseB = resolve; });

    // Hold issueB in one scope
    const holderB = withWorkspaceSourceLocks(db, { companyId, issueIds: [issueB] }, async () => {
      enteredB();
      await pendingB;
      return "heldB";
    });

    await startedB;
    try {
      const holders = await inspectAdvisoryLockHolder(keyB);
      expect(holders).toHaveLength(1);
      expect(holders[0]!.state).toBe("idle");
      expect(holders[0]!.backend_xid).toBeNull();
      expect(holders[0]!.backend_xmin).toBeNull();

      // Try to acquire [issueA, issueB] with tryOnly: issueA succeeds, issueB fails -> issueA must be unlocked!
      await expect(
        withWorkspaceSourceLocks(db, { companyId, issueIds: [issueA, issueB] }, async () => "unexpected", true),
      ).rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);

      expect(await inspectAdvisoryLockHolder(keyA)).toHaveLength(0);
      expect(await inspectAdvisoryLockHolder(keyB)).toHaveLength(1);

      // Queued wait that times out on issueB must also unlock issueA cleanly
      await expect(
        withIndependentWorkspaceSourceLocks(
          db,
          { companyId, issueIds: [issueA, issueB] },
          async () => "unexpected",
          false,
          { waitMs: 120 },
        ),
      ).rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);

      expect(await inspectAdvisoryLockHolder(keyA)).toHaveLength(0);
      expect(await inspectAdvisoryLockHolder(keyB)).toHaveLength(1);
    } finally {
      releaseB();
    }
    expect(await holderB).toBe("heldB");
    expect(await inspectAdvisoryLockHolder(keyB)).toHaveLength(0);
  });

  it("tracks and unlocks lifecycle and finalization locks acquired on a session-lock handle", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const runId = randomUUID();
    const lifecycleKey = `execution_workspace_lifecycle:${workspaceId}`;
    const finalizationKey = `native-workspace-finalization:${companyId}:${runId}`;

    await withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async (lock) => {
      expect(await tryAcquireExecutionWorkspaceLifecycleLock(lock, workspaceId)).toBe(true);
      expect(await tryLockNativeWorkspaceFinalization(lock as unknown as ReturnType<typeof createDb>, { companyId, runId })).toBe(true);

      const lifecycleHolders = await inspectAdvisoryLockHolder(lifecycleKey);
      expect(lifecycleHolders).toHaveLength(1);
      expect(lifecycleHolders[0]!.state).toBe("idle");
      expect(lifecycleHolders[0]!.backend_xmin).toBeNull();

      const finalizationHolders = await inspectAdvisoryLockHolder(finalizationKey);
      expect(finalizationHolders).toHaveLength(1);
      expect(finalizationHolders[0]!.state).toBe("idle");
    });

    expect(await inspectAdvisoryLockHolder(lifecycleKey)).toHaveLength(0);
    expect(await inspectAdvisoryLockHolder(finalizationKey)).toHaveLength(0);
  });

  it("holds withExecutionWorkspaceLifecycleLock outside any transaction", async () => {
    const workspaceId = randomUUID();
    const key = `execution_workspace_lifecycle:${workspaceId}`;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });

    const work = withExecutionWorkspaceLifecycleLock(db, workspaceId, async () => {
      entered();
      await pending;
      return "done";
    });

    await started;
    try {
      const holders = await inspectAdvisoryLockHolder(key);
      expect(holders).toHaveLength(1);
      expect(holders[0]!.state).toBe("idle");
      expect(holders[0]!.backend_xid).toBeNull();
      expect(holders[0]!.backend_xmin).toBeNull();
    } finally {
      release();
    }
    expect(await work).toBe("done");
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
  });

  it("pins the physical connection across driver idle_timeout and max_lifetime while holding a session lock", async () => {
    const shortIdleDb = createDb(database.connectionString, {
      maxConnections: 2,
      idleTimeoutSeconds: 1,
      maxLifetimeSeconds: 1,
    });
    const key = `session-lock-pinned:${randomUUID()}`;
    try {
      const result = await withSingleAdvisoryLock(shortIdleDb, key, {}, async ({ assertHeld }) => {
        const before = await inspectAdvisoryLockHolder(key);
        expect(before).toHaveLength(1);
        await delay(1400); // test-budget:allow-sleep: Exercise real driver idle_timeout and max_lifetime beyond their one-second limits.
        const after = await inspectAdvisoryLockHolder(key);
        expect(after).toHaveLength(1);
        expect(after[0]!.pid).toBe(before[0]!.pid);
        expect(after[0]!.state).toBe("idle");
        expect(await assertHeld()).toBe(true);
        return "survived";
      });
      expect(result).toBe("survived");
      expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
    } finally {
      await shortIdleDb.$client.end({ timeout: 1 });
    }
  });

  it("runs inner lock transactions on the reserved backend (no main-pool deadlock with maxConnections=1) and preserves work signals", async () => {
    const singlePoolDb = createDb(database.connectionString, { maxConnections: 1 });
    const workspaceId = randomUUID();
    const key = `execution_workspace_lifecycle:${workspaceId}`;
    const topic = `session-lock-signal:${workspaceId}`;
    const events: Array<{ event: string; hints?: string[] }> = [];
    const unsubscribe = subscribeDatabaseWork(singlePoolDb, topic, (event, hints) => {
      events.push({ event, hints: hints ? [...hints] : undefined });
    });

    let mainEntered!: () => void;
    let releaseMain!: () => void;
    const mainStarted = new Promise<void>((resolve) => { mainEntered = resolve; });
    const mainPending = new Promise<void>((resolve) => { releaseMain = resolve; });

    try {
      // Acquire the lifecycle lock first, then occupy the only main-pool connection.
      await withExecutionWorkspaceLifecycleLock(singlePoolDb, workspaceId, async (lock) => {
        const lockHolders = await inspectAdvisoryLockHolder(key);
        expect(lockHolders).toHaveLength(1);
        const lockPid = lockHolders[0]!.pid;

        const mainHolder = singlePoolDb.transaction(async (mainTx) => {
          await mainTx.execute(sql`select 1`);
          mainEntered();
          await mainPending;
        });
        await mainStarted;
        try {
          // Inner lock.transaction() must run on the reserved lock backend, not block on the saturated main pool.
          const txPid = await lock.transaction(async (tx) => {
            await signalDatabaseWork(tx, topic, `workspace:${workspaceId}`);
            const rows = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
            return Number((rows[0] as { pid?: unknown } | undefined)?.pid);
          });
          expect(txPid).toBe(lockPid);
        } finally {
          releaseMain();
          await mainHolder;
        }
      });

      expect(events).toEqual([
        { event: "intent", hints: [`workspace:${workspaceId}`] },
        { event: "settled", hints: [`workspace:${workspaceId}`] },
      ]);
    } finally {
      unsubscribe();
      await singlePoolDb.$client.end({ timeout: 1 });
    }
  });

  it("fails an inner lock transaction if the reserved lock backend is terminated mid-transaction", async () => {
    const workspaceId = randomUUID();
    const key = `execution_workspace_lifecycle:${workspaceId}`;
    let txEntered!: () => void;
    let resumeTx!: () => void;
    const txStarted = new Promise<void>((resolve) => { txEntered = resolve; });
    const txPending = new Promise<void>((resolve) => { resumeTx = resolve; });

    const work = withExecutionWorkspaceLifecycleLock(db, workspaceId, (lock) =>
      lock.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        txEntered();
        await txPending;
        await tx.execute(sql`select 1`);
        return "committed";
      }),
    );

    await txStarted;
    const holders = await inspectAdvisoryLockHolder(key);
    expect(holders).toHaveLength(1);
    await observer.execute(sql`select pg_terminate_backend(${holders[0]!.pid})`);
    await delay(50);
    resumeTx();

    await expect(work).rejects.toThrow();
    expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
  });

  it("falls back to transaction-scoped pg_advisory_xact_lock when the Db host is transaction-pooled", async () => {
    const pooledDb = createDb(database.connectionString, { maxConnections: 2 });
    const originalHost = pooledDb.$client.options.host;
    // Simulate a Neon -pooler host so isTransactionPooledDb(pooledDb) returns true
    (pooledDb.$client.options as { host: string[] }).host = ["ep-test-pooler.us-east-2.aws.neon.tech"];
    const key = `pooler-fallback:${randomUUID()}`;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });

    try {
      expect(isTransactionPooledDb(pooledDb)).toBe(true);
      const work = withSingleAdvisoryLock(pooledDb, key, {}, async ({ assertHeld }) => {
        entered();
        await pending;
        expect(await assertHeld()).toBe(true);
        return "pooled-ok";
      });

      await started;
      try {
        const holders = await inspectAdvisoryLockHolder(key);
        expect(holders).toHaveLength(1);
        expect(holders[0]!.state).toBe("idle in transaction");

        const busy = await withSingleAdvisoryLock(
          pooledDb,
          key,
          { tryOnly: true, onBusy: () => "busy" as const },
          async () => "unexpected" as const,
        );
        expect(busy).toBe("busy");
      } finally {
        release();
      }
      expect(await work).toBe("pooled-ok");
      expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
    } finally {
      (pooledDb.$client.options as { host: typeof originalHost }).host = originalHost;
      await pooledDb.$client.end({ timeout: 1 });
    }
  });

  it("uses session-level pg_advisory_lock outside any transaction when directConnectionUrl is configured alongside a -pooler primary URL", async () => {
    const pooledWithDirectDb = createDb(database.connectionString, {
      maxConnections: 2,
      directConnectionUrl: database.connectionString,
    });
    const originalHost = pooledWithDirectDb.$client.options.host;
    // Simulate a Neon -pooler primary host while directConnectionUrl is non-pooled.
    (pooledWithDirectDb.$client.options as { host: string[] }).host = [
      "ep-test-pooler.us-east-2.aws.neon.tech",
    ];
    const key = `direct-url-over-pooler:${randomUUID()}`;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });

    try {
      expect(isTransactionPooledDb(pooledWithDirectDb)).toBe(true);
      expect(hasDirectDedicatedConnection(pooledWithDirectDb)).toBe(true);
      expect(isDedicatedLockConnectionPooled(pooledWithDirectDb)).toBe(false);

      const work = withSingleAdvisoryLock(pooledWithDirectDb, key, {}, async ({ assertHeld }) => {
        entered();
        await pending;
        expect(await assertHeld()).toBe(true);
        return "direct-over-pooler-ok";
      });

      await started;
      try {
        const holders = await inspectAdvisoryLockHolder(key);
        expect(holders).toHaveLength(1);
        expect(holders[0]!.state).toBe("idle");
        expect(holders[0]!.backend_xid).toBeNull();
        expect(holders[0]!.backend_xmin).toBeNull();

        const busy = await withSingleAdvisoryLock(
          pooledWithDirectDb,
          key,
          { tryOnly: true, onBusy: () => "busy" as const },
          async () => "unexpected" as const,
        );
        expect(busy).toBe("busy");
      } finally {
        release();
      }
      expect(await work).toBe("direct-over-pooler-ok");
      expect(await inspectAdvisoryLockHolder(key)).toHaveLength(0);
    } finally {
      (pooledWithDirectDb.$client.options as { host: typeof originalHost }).host = originalHost;
      await pooledWithDirectDb.$client.end({ timeout: 1 });
    }
  });

  it("ignores a pooled directConnectionUrl and keeps the transaction-scoped fallback", async () => {
    const pooledUrl = "postgresql://runtime:fixture@ep-test-pooler.us-east-2.aws.neon.tech/tenant";
    const dbWithPooledDirect = createDb(database.connectionString, {
      maxConnections: 1,
      directConnectionUrl: pooledUrl,
    });
    const originalHost = dbWithPooledDirect.$client.options.host;
    (dbWithPooledDirect.$client.options as { host: string[] }).host = [
      "ep-test-pooler.us-east-2.aws.neon.tech",
    ];
    try {
      expect(hasDirectDedicatedConnection(dbWithPooledDirect)).toBe(false);
      expect(isDedicatedLockConnectionPooled(dbWithPooledDirect)).toBe(true);
    } finally {
      (dbWithPooledDirect.$client.options as { host: typeof originalHost }).host = originalHost;
      await dbWithPooledDirect.$client.end({ timeout: 1 });
    }
  });
});
