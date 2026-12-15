import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  controllerInstances,
  createDb,
  pluginJobRuns,
  pluginJobs,
  plugins,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  SINGLETON_LEADER_SCOPES,
  createSingletonLeaderElector,
  resolveSingletonLeaderBootId,
  selectSingletonLeaderBootId,
  singletonLeaderAdvisoryLockKey,
} from "./singleton-leader-lease.js";
import { createPluginJobCoordinator } from "./plugin-job-coordinator.js";
import { createPluginJobScheduler } from "./plugin-job-scheduler.js";
import { pluginJobStore } from "./plugin-job-store.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("singleton-leader-lease pure selection and validation", () => {
  it("normalizes scope keys and rejects blank scopes", () => {
    expect(singletonLeaderAdvisoryLockKey("  routines_and_sweeps  ")).toBe(
      "singleton_leader:routines_and_sweeps",
    );
    expect(() => singletonLeaderAdvisoryLockKey("")).toThrow(/scope/i);
    expect(() => singletonLeaderAdvisoryLockKey("   ")).toThrow(/scope/i);
  });

  it("selects a deterministic leader independent of input order and fails over cleanly", () => {
    const candidates = [
      { bootId: "boot-b", epoch: 2 },
      { bootId: "boot-a", epoch: 1 },
      { bootId: "boot-c", epoch: 3 },
    ];
    const reversed = [...candidates].reverse();

    const rendezvous1 = selectSingletonLeaderBootId(
      candidates,
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      "rendezvous",
    );
    const rendezvous2 = selectSingletonLeaderBootId(
      reversed,
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      "rendezvous",
    );
    expect(rendezvous1).toBeTruthy();
    expect(rendezvous1).toBe(rendezvous2);

    const remaining = candidates.filter((c) => c.bootId !== rendezvous1);
    const failover = selectSingletonLeaderBootId(
      remaining,
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      "rendezvous",
    );
    expect(failover).toBeTruthy();
    expect(failover).not.toBe(rendezvous1);
    expect(remaining.map((c) => c.bootId)).toContain(failover);

    expect(
      selectSingletonLeaderBootId(
        candidates,
        SINGLETON_LEADER_SCOPES.inboundChatGateways,
        "lowest_epoch",
      ),
    ).toBe("boot-a");
    expect(selectSingletonLeaderBootId([], "routines_and_sweeps")).toBeNull();
  });

  it("emits zero SQL statements and registers zero timers while idle, disarmed, or processRole=web", async () => {
    vi.useFakeTimers();
    try {
      const sqlCalls: string[] = [];
      const mockDb = {
        select: vi.fn(() => {
          sqlCalls.push("select");
          throw new Error("idle elector must not issue select");
        }),
        execute: vi.fn(() => {
          sqlCalls.push("execute");
          throw new Error("idle elector must not issue execute");
        }),
        transaction: vi.fn(() => {
          sqlCalls.push("transaction");
          throw new Error("idle elector must not open transaction");
        }),
      } as unknown as Db;

      const elector = createSingletonLeaderElector(mockDb, {
        bootId: "boot-idle-check",
      });

      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(sqlCalls).toHaveLength(0);

      elector.disarm();
      expect(elector.isArmed()).toBe(false);
      expect(await elector.resolveLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBeNull();
      expect(await elector.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(false);
      expect(
        await elector.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
      ).toMatchObject({
        isLeader: false,
        leaderBootId: null,
        reason: "disarmed",
        liveCandidateCount: 0,
      });

      const work = vi.fn(async () => "should-not-run");
      const res = await elector.withSingletonLeadership(
        SINGLETON_LEADER_SCOPES.routinesAndSweeps,
        work,
      );
      expect(res).toEqual({
        acquired: false,
        reason: "disarmed",
        leaderBootId: null,
      });

      // processRole="web" short-circuits with zero SQL as role_ineligible.
      const webElector = createSingletonLeaderElector(mockDb, {
        bootId: "boot-web-check",
        processRole: "web",
      });
      expect(await webElector.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(false);
      expect(
        await webElector.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
      ).toMatchObject({
        isLeader: false,
        leaderBootId: null,
        reason: "role_ineligible",
      });
      expect(
        await webElector.withSingletonLeadership(
          SINGLETON_LEADER_SCOPES.routinesAndSweeps,
          work,
        ),
      ).toEqual({
        acquired: false,
        reason: "role_ineligible",
        leaderBootId: null,
      });

      expect(work).not.toHaveBeenCalled();
      expect(sqlCalls).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("singleton-leader-lease with embedded Postgres", () => {
  let db!: ReturnType<typeof createDb>;
  let workerDbA!: ReturnType<typeof createDb>;
  let workerDbB!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-singleton-leader-");
    db = createDb(temporary.connectionString, {
      applicationName: "singleton-lease-observer",
    });
    workerDbA = createDb(temporary.connectionString, {
      maxConnections: 2,
      applicationName: "singleton-lease-worker-a",
    });
    workerDbB = createDb(temporary.connectionString, {
      maxConnections: 2,
      applicationName: "singleton-lease-worker-b",
    });
  }, 30_000);

  afterEach(async () => {
    await db.delete(pluginJobRuns);
    await db.delete(pluginJobs);
    await db.delete(plugins);
    await db.delete(controllerInstances);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  }, 60_000);

  async function insertControllerInstance(input: {
    bootId?: string;
    liveForMs?: number;
    expiredMsAgo?: number;
    stopped?: boolean;
    fenced?: boolean;
    dispatching?: boolean;
    epoch?: number;
  } = {}): Promise<string> {
    const bootId = input.bootId ?? `boot-${randomUUID()}`;
    const leaseExpiresAt =
      input.liveForMs !== undefined
        ? sql`now() + ${`${input.liveForMs} milliseconds`}::interval`
        : sql`now() - ${`${input.expiredMsAgo ?? 60_000} milliseconds`}::interval`;
    await db.insert(controllerInstances).values({
      bootId,
      processSpace: "test-space",
      pid: process.pid,
      leaseExpiresAt,
      stoppedAt: input.stopped ? sql`now()` : null,
      fencedAt: input.fenced ? sql`now()` : null,
      dispatchingAt: input.dispatching ? sql`now()` : null,
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    });
    return bootId;
  }

  async function countHeldAdvisoryLocks(): Promise<number> {
    const rows = (await db.execute(sql`
      select count(*)::int as count
      from pg_locks
      where locktype = 'advisory'
        and database = (select oid from pg_database where datname = current_database())
        and pid <> pg_backend_pid()
        and granted = true
    `)) as unknown as Array<{ count: number }>;
    return Number(rows[0]?.count ?? 0);
  }

  async function countOpenTransactionsForWorkers(): Promise<number> {
    const rows = (await db.execute(sql`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and application_name in (
          'singleton-lease-worker-a',
          'singleton-lease-worker-b',
          'singleton-lease-single-conn',
          'paperclip-workspace-finalization-lock'
        )
        and state in ('active', 'idle in transaction', 'idle in transaction (aborted)')
    `)) as unknown as Array<{ count: number }>;
    return Number(rows[0]?.count ?? 0);
  }

  it("opens zero Postgres connections when idle or disarmed against a real database client", async () => {
    const appName = `singleton-lease-idle-${randomUUID().slice(0, 8)}`;
    const idleDb = createDb(temporary!.connectionString, {
      maxConnections: 1,
      applicationName: appName,
    });
    try {
      const elector = createSingletonLeaderElector(idleDb, {
        bootId: `idle-${randomUUID()}`,
      });
      elector.disarm();

      expect(await elector.resolveLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBeNull();
      expect(await elector.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(false);
      expect(
        await elector.withSingletonLeadership(
          SINGLETON_LEADER_SCOPES.routinesAndSweeps,
          async () => "never",
        ),
      ).toEqual({
        acquired: false,
        reason: "disarmed",
        leaderBootId: null,
      });

      const rows = (await db.execute(sql`
        select count(*)::int as count
        from pg_stat_activity
        where datname = current_database()
          and application_name = ${appName}
      `)) as unknown as Array<{ count: number }>;
      expect(Number(rows[0]?.count ?? 0)).toBe(0);
    } finally {
      await idleDb.$client.end({ timeout: 1 }).catch(() => {});
    }
  });

  it("works automatically at N=1 with zero controller_instances rows and leaves zero locks or open transactions", async () => {
    const bootId = `standalone-${randomUUID()}`;
    const elector = createSingletonLeaderElector(workerDbA, { bootId });

    expect(await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBeNull();

    const evalResult = await elector.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps);
    expect(evalResult).toEqual({
      scope: SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      bootId,
      leaderBootId: bootId,
      isLeader: true,
      reason: "standalone_no_live_peers",
      liveCandidateCount: 0,
    });

    const outcome = await elector.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      async (ctx) => {
        expect(ctx.scope).toBe(SINGLETON_LEADER_SCOPES.routinesAndSweeps);
        expect(ctx.bootId).toBe(bootId);
        expect(await countHeldAdvisoryLocks()).toBe(1);
        return "swept-standalone";
      },
    );

    expect(outcome).toEqual({
      acquired: true,
      reason: "acquired",
      value: "swept-standalone",
      leaderBootId: bootId,
    });
    expect(await countHeldAdvisoryLocks()).toBe(0);
    expect(await countOpenTransactionsForWorkers()).toBe(0);
  });

  it("does not deadlock on maxConnections=1 when the callback queries the main db or real pluginJobStore", async () => {
    const singleConnDb = createDb(temporary!.connectionString, {
      maxConnections: 1,
      applicationName: "singleton-lease-single-conn",
    });
    try {
      const bootId = await insertControllerInstance({ liveForMs: 90_000 });
      const elector = createSingletonLeaderElector(singleConnDb, { bootId });

      // Direct main-pool query inside withSingletonLeadership completes cleanly.
      const directResult = await elector.withSingletonLeadership(
        SINGLETON_LEADER_SCOPES.routinesAndSweeps,
        async () => {
          const rows = await singleConnDb
            .select({ bootId: controllerInstances.bootId })
            .from(controllerInstances)
            .where(eq(controllerInstances.bootId, bootId));
          return rows[0]?.bootId ?? null;
        },
        { requireElectedLeader: true },
      );
      expect(directResult).toEqual({
        acquired: true,
        reason: "acquired",
        value: bootId,
        leaderBootId: bootId,
      });

      // Real pluginJobStore.syncJobDeclarations() inside PluginJobCoordinator on maxConnections=1.
      const pluginId = randomUUID();
      const manifestJson = {
        id: "acme.single-conn-cron",
        apiVersion: 1 as const,
        version: "1.0.0",
        displayName: "Single Conn Cron",
        description: "Tests maxConnections=1 job sync",
        author: "Acme",
        categories: ["automation" as const],
        capabilities: ["jobs.schedule" as const],
        entrypoints: { worker: "./dist/worker.js" },
        jobs: [{ jobKey: "hourly", displayName: "Hourly", schedule: "0 * * * *" }],
      };
      await db.insert(plugins).values({
        id: pluginId,
        pluginKey: manifestJson.id,
        packageName: "acme-single-conn-cron",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["automation"],
        manifestJson,
        status: "ready",
      });

      const listeners = new Map<string, Set<(payload: any) => void>>();
      const lifecycle = {
        on(event: string, fn: (payload: any) => void) {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        },
        off(event: string, fn: (payload: any) => void) {
          listeners.get(event)?.delete(fn);
        },
      };
      const registerPlugin = vi.fn(async () => {});
      const store = pluginJobStore(singleConnDb);
      const coordinator = createPluginJobCoordinator({
        db: singleConnDb,
        lifecycle: lifecycle as unknown as PluginLifecycleManager,
        scheduler: {
          registerPlugin,
          unregisterPlugin: vi.fn(async () => {}),
        } as unknown as ReturnType<typeof createPluginJobScheduler>,
        jobStore: store,
        leaderGuard: elector,
        processRole: "worker",
      });
      coordinator.start();
      for (const fn of listeners.get("plugin.loaded") ?? []) {
        fn({ pluginId, pluginKey: manifestJson.id });
      }
      await coordinator.flush();
      coordinator.stop();

      expect(registerPlugin).toHaveBeenCalledWith(pluginId);
      const syncedJobs = await db
        .select()
        .from(pluginJobs)
        .where(eq(pluginJobs.pluginId, pluginId));
      expect(syncedJobs).toHaveLength(1);
      expect(syncedJobs[0]?.jobKey).toBe("hourly");
      expect(await countHeldAdvisoryLocks()).toBe(0);
      expect(await countOpenTransactionsForWorkers()).toBe(0);
    } finally {
      await singleConnDb.$client.end({ timeout: 1 }).catch(() => {});
    }
  });

  it("excludes web processes from winning leadership in both election queries", async () => {
    // 0. Pre-migration schema (no process_role column): a non-dispatching web row
    // (dispatching_at is null) with lower epoch MUST NOT win over a dispatching worker!
    const webBoot = await insertControllerInstance({
      liveForMs: 90_000,
      epoch: 1,
      dispatching: false,
    });
    const workerBoot = await insertControllerInstance({
      liveForMs: 90_000,
      epoch: 2,
      dispatching: true,
    });

    expect(
      await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
        strategy: "lowest_epoch",
      }),
    ).toBe(workerBoot);
    const workerPreMigration = createSingletonLeaderElector(workerDbB, {
      bootId: workerBoot,
      strategy: "lowest_epoch",
    });
    expect(
      await workerPreMigration.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
    ).toMatchObject({
      isLeader: true,
      leaderBootId: workerBoot,
      reason: "elected_live_leader",
      liveCandidateCount: 1,
    });

    // 0b. Explicit excludeBootIds / eligibleBootIds are applied BEFORE dispatching_at
    // narrowing: excluding the sole dispatching controller must NOT strip valid
    // non-dispatching workers down to an empty candidate set (no split-brain fallback).
    const otherWorkerBoot = await insertControllerInstance({
      liveForMs: 90_000,
      epoch: 3,
      dispatching: false,
    });
    expect(
      await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
        strategy: "lowest_epoch",
        excludeBootIds: [workerBoot],
      }),
    ).toBe(webBoot);
    expect(
      await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
        strategy: "lowest_epoch",
        eligibleBootIds: [webBoot, otherWorkerBoot],
      }),
    ).toBe(webBoot);

    // 0c. Eligibility filtering must NEVER grant duplicate standalone leadership
    // when live non-web peers exist in controller_instances (fail closed with
    // `no_live_candidates`), and default `processRole: "worker"` still elects
    // strictly one leader among two valid non-dispatching workers.
    await db.delete(controllerInstances).where(eq(controllerInstances.bootId, otherWorkerBoot));
    await db
      .update(controllerInstances)
      .set({ dispatchingAt: null })
      .where(eq(controllerInstances.bootId, workerBoot));

    expect(
      await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
        strategy: "lowest_epoch",
        requireExplicitWorkerEligibility: true,
      }),
    ).toBeNull();
    const filteredElectorA = createSingletonLeaderElector(workerDbA, {
      bootId: webBoot,
      processRole: "worker",
      requireExplicitWorkerEligibility: true,
      strategy: "lowest_epoch",
    });
    const filteredElectorB = createSingletonLeaderElector(workerDbB, {
      bootId: workerBoot,
      processRole: "worker",
      requireExplicitWorkerEligibility: true,
      strategy: "lowest_epoch",
    });
    expect(
      await filteredElectorA.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
    ).toMatchObject({
      isLeader: false,
      leaderBootId: null,
      reason: "no_live_candidates",
      liveCandidateCount: 0,
    });
    expect(
      await filteredElectorB.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
    ).toMatchObject({
      isLeader: false,
      leaderBootId: null,
      reason: "no_live_candidates",
      liveCandidateCount: 0,
    });

    const defaultWorkerA = createSingletonLeaderElector(workerDbA, {
      bootId: webBoot,
      processRole: "worker",
      strategy: "lowest_epoch",
    });
    const defaultWorkerB = createSingletonLeaderElector(workerDbB, {
      bootId: workerBoot,
      processRole: "worker",
      strategy: "lowest_epoch",
    });
    expect(await defaultWorkerA.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(true);
    expect(await defaultWorkerB.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(false);

    // 1. Explicit excludeBootIds works even without dispatching_at or process_role.
    expect(
      await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
        strategy: "lowest_epoch",
        excludeBootIds: [webBoot],
      }),
    ).toBe(workerBoot);

    const workerWithExclude = createSingletonLeaderElector(workerDbB, {
      bootId: workerBoot,
      strategy: "lowest_epoch",
      excludeBootIds: [webBoot],
    });
    expect(await workerWithExclude.isLeader(SINGLETON_LEADER_SCOPES.routinesAndSweeps)).toBe(true);

    // 2. When controller_instances.process_role exists, SQL filters process_role='web'
    // automatically in both resolveSingletonLeaderBootId and evaluateLeadership / withSingletonLeadership.
    await db.execute(sql`alter table controller_instances add column if not exists process_role text`);
    try {
      await db.execute(sql`
        update controller_instances set process_role = 'web' where boot_id = ${webBoot}
      `);
      await db.execute(sql`
        update controller_instances set process_role = 'worker' where boot_id = ${workerBoot}
      `);

      // Even though webBoot has the lower epoch (1 < 2), it MUST NOT win lowest_epoch or rendezvous.
      expect(
        await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.routinesAndSweeps, {
          strategy: "lowest_epoch",
        }),
      ).toBe(workerBoot);
      expect(
        await resolveSingletonLeaderBootId(db, SINGLETON_LEADER_SCOPES.inboundChatGateways, {
          strategy: "rendezvous",
        }),
      ).toBe(workerBoot);

      const workerElector = createSingletonLeaderElector(workerDbB, {
        bootId: workerBoot,
        strategy: "lowest_epoch",
      });
      expect(
        await workerElector.evaluateLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps),
      ).toMatchObject({
        isLeader: true,
        leaderBootId: workerBoot,
        reason: "elected_live_leader",
        liveCandidateCount: 1,
      });

      const workerRun = await workerElector.withSingletonLeadership(
        SINGLETON_LEADER_SCOPES.routinesAndSweeps,
        async () => "worker-ran",
        { requireElectedLeader: true },
      );
      expect(workerRun).toEqual({
        acquired: true,
        reason: "acquired",
        value: "worker-ran",
        leaderBootId: workerBoot,
      });

      // Even if a web boot forgets to pass processRole:"web", its DB row process_role='web' still fences it out.
      const misconfiguredWebElector = createSingletonLeaderElector(workerDbA, {
        bootId: webBoot,
        strategy: "lowest_epoch",
      });
      expect(
        await misconfiguredWebElector.withSingletonLeadership(
          SINGLETON_LEADER_SCOPES.routinesAndSweeps,
          async () => "web-must-not-run",
        ),
      ).toEqual({
        acquired: false,
        reason: "role_ineligible",
        leaderBootId: null,
      });
    } finally {
      await db.execute(sql`alter table controller_instances drop column if exists process_role`);
    }
  });

  it("elects strictly one executor when two concurrent workers race on the same scope, while allowing independent scopes concurrently", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000 });

    const electorA = createSingletonLeaderElector(workerDbA, { bootId: bootA });
    const electorB = createSingletonLeaderElector(workerDbB, { bootId: bootB });

    const entered = deferred<void>();
    const release = deferred<void>();
    const executedBy: string[] = [];

    const runA = electorA.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      async () => {
        executedBy.push(bootA);
        entered.resolve();
        await release.promise;
        return "from-a";
      },
    );

    await entered.promise;

    const runB = await electorB.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      async () => {
        executedBy.push(bootB);
        return "from-b";
      },
    );
    expect(runB).toEqual({
      acquired: false,
      reason: "lock_contended",
      leaderBootId: null,
    });

    const runBOtherScope = await electorB.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
      async () => "other-scope-ok",
    );
    expect(runBOtherScope).toEqual({
      acquired: true,
      reason: "acquired",
      value: "other-scope-ok",
      leaderBootId: bootB,
    });

    release.resolve();
    const resA = await runA;
    expect(resA).toEqual({
      acquired: true,
      reason: "acquired",
      value: "from-a",
      leaderBootId: bootA,
    });
    expect(executedBy).toEqual([bootA]);

    expect(await countHeldAdvisoryLocks()).toBe(0);
    const resBNext = await electorB.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      async () => "from-b-next",
    );
    expect(resBNext).toEqual({
      acquired: true,
      reason: "acquired",
      value: "from-b-next",
      leaderBootId: bootB,
    });
    expect(await countHeldAdvisoryLocks()).toBe(0);
    expect(await countOpenTransactionsForWorkers()).toBe(0);
  });

  it("releases the transaction-scoped advisory lock immediately when the sweep throws", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000 });

    const electorA = createSingletonLeaderElector(workerDbA, { bootId: bootA });
    const electorB = createSingletonLeaderElector(workerDbB, { bootId: bootB });

    await expect(
      electorA.withSingletonLeadership(SINGLETON_LEADER_SCOPES.routinesAndSweeps, async () => {
        throw new Error("simulated sweep failure");
      }),
    ).rejects.toThrow("simulated sweep failure");

    expect(await countHeldAdvisoryLocks()).toBe(0);

    const recovery = await electorB.withSingletonLeadership(
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      async () => "recovered-by-b",
    );
    expect(recovery).toEqual({
      acquired: true,
      reason: "acquired",
      value: "recovered-by-b",
      leaderBootId: bootB,
    });
  });

  it("fails over leadership automatically when the previous leader stops, is fenced, or its lease expires, and blocks stopped/fenced boots", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000, epoch: 10 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000, epoch: 20 });

    const scope = SINGLETON_LEADER_SCOPES.inboundChatGateways;
    const initialLeader = await resolveSingletonLeaderBootId(db, scope);
    expect([bootA, bootB]).toContain(initialLeader);

    const leaderBoot = initialLeader!;
    const followerBoot = leaderBoot === bootA ? bootB : bootA;
    const leaderElector = createSingletonLeaderElector(workerDbA, { bootId: leaderBoot });
    const followerElector = createSingletonLeaderElector(workerDbB, { bootId: followerBoot });

    expect(await leaderElector.isLeader(scope)).toBe(true);
    expect(await followerElector.isLeader(scope)).toBe(false);

    const followerAttempt = await followerElector.withSingletonLeadership(
      scope,
      async () => "should-not-run",
      { requireElectedLeader: true },
    );
    expect(followerAttempt).toEqual({
      acquired: false,
      reason: "peer_is_leader",
      leaderBootId: leaderBoot,
    });

    await db
      .update(controllerInstances)
      .set({ stoppedAt: sql`now()` })
      .where(eq(controllerInstances.bootId, leaderBoot));

    expect(await resolveSingletonLeaderBootId(db, scope)).toBe(followerBoot);
    expect(await followerElector.isLeader(scope)).toBe(true);
    expect(await leaderElector.isLeader(scope)).toBe(false);

    const stoppedRun = await leaderElector.withSingletonLeadership(scope, async () => "bad");
    expect(stoppedRun).toEqual({
      acquired: false,
      reason: "boot_stopped",
      leaderBootId: null,
    });

    const takeover = await followerElector.withSingletonLeadership(
      scope,
      async () => "follower-took-over",
      { requireElectedLeader: true },
    );
    expect(takeover).toEqual({
      acquired: true,
      reason: "acquired",
      value: "follower-took-over",
      leaderBootId: followerBoot,
    });

    const bootC = await insertControllerInstance({ liveForMs: 90_000, epoch: 30 });
    await db
      .update(controllerInstances)
      .set({ fencedAt: sql`now()` })
      .where(eq(controllerInstances.bootId, followerBoot));

    expect(await resolveSingletonLeaderBootId(db, scope)).toBe(bootC);
    const fencedRun = await followerElector.withSingletonLeadership(scope, async () => "bad");
    expect(fencedRun).toEqual({
      acquired: false,
      reason: "boot_fenced",
      leaderBootId: null,
    });

    await db
      .update(controllerInstances)
      .set({ leaseExpiresAt: sql`now() - interval '5 seconds'` })
      .where(eq(controllerInstances.bootId, bootC));
    expect(await resolveSingletonLeaderBootId(db, scope)).toBeNull();
  });

  it("gates real createPluginJobScheduler dispatch across web, follower, and leader processes and fails over cleanly", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000, epoch: 100 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000, epoch: 200 });
    const scope = SINGLETON_LEADER_SCOPES.pluginScheduledJobs;

    const leaderBoot = (await resolveSingletonLeaderBootId(db, scope))!;
    const followerBoot = leaderBoot === bootA ? bootB : bootA;

    const leaderElector = createSingletonLeaderElector(workerDbA, { bootId: leaderBoot });
    const followerElector = createSingletonLeaderElector(workerDbB, { bootId: followerBoot });

    // Seed a real plugin and an active, immediately due scheduled job in Postgres.
    const pluginId = randomUUID();
    const manifestJson = {
      id: "acme.real-scheduler-cron",
      apiVersion: 1 as const,
      version: "1.0.0",
      displayName: "Real Scheduler Cron",
      description: "Proves real PluginJobScheduler dispatch gating",
      author: "Acme",
      categories: ["automation" as const],
      capabilities: ["jobs.schedule" as const],
      entrypoints: { worker: "./dist/worker.js" },
      jobs: [{ jobKey: "due-job", displayName: "Due Job", schedule: "0 * * * *" }],
    };
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: manifestJson.id,
      packageName: "acme-real-scheduler-cron",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson,
      status: "ready",
    });

    const jobStoreA = pluginJobStore(workerDbA);
    const jobStoreB = pluginJobStore(workerDbB);
    await jobStoreA.syncJobDeclarations(pluginId, manifestJson.jobs);
    await db
      .update(pluginJobs)
      .set({ nextRunAt: sql`now() - interval '1 minute'` })
      .where(eq(pluginJobs.pluginId, pluginId));

    const makeWorkerManager = () => {
      const call = vi.fn(async () => ({ ok: true }));
      const manager = {
        isRunning: vi.fn(() => true),
        getWorker: vi.fn(() => null),
        call,
      } as unknown as PluginWorkerManager;
      return { manager, call };
    };

    const webWorker = makeWorkerManager();
    const followerWorker = makeWorkerManager();
    const leaderWorker = makeWorkerManager();

    const makeStubDeliveryCoordinator = () =>
      ({
        register: () => ({ ready: Promise.resolve(), wake: vi.fn(), stop: async () => {} }),
      }) as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    // Real PluginJobScheduler instances configured directly via PluginJobCoordinator
    // (proving excluded processes do not run jobs even without an outer wrapper).
    const makeStubLifecycle = () =>
      ({
        on: vi.fn(),
        off: vi.fn(),
      }) as unknown as PluginLifecycleManager;

    const webScheduler = createPluginJobScheduler({
      db: workerDbA,
      jobStore: jobStoreA,
      workerManager: webWorker.manager,
    });
    const followerScheduler = createPluginJobScheduler({
      db: workerDbB,
      jobStore: jobStoreB,
      workerManager: followerWorker.manager,
    });
    const leaderScheduler = createPluginJobScheduler({
      db: workerDbA,
      jobStore: jobStoreA,
      workerManager: leaderWorker.manager,
    });

    createPluginJobCoordinator({
      db: workerDbA,
      lifecycle: makeStubLifecycle(),
      scheduler: webScheduler,
      jobStore: jobStoreA,
      processRole: "web",
    });
    createPluginJobCoordinator({
      db: workerDbB,
      lifecycle: makeStubLifecycle(),
      scheduler: followerScheduler,
      jobStore: jobStoreB,
      processRole: "worker",
      leaderGuard: followerElector,
    });
    createPluginJobCoordinator({
      db: workerDbA,
      lifecycle: makeStubLifecycle(),
      scheduler: leaderScheduler,
      jobStore: jobStoreA,
      processRole: "worker",
      leaderGuard: leaderElector,
    });

    let leaderRegisteredSpec: any = null;
    const captureLeaderCoordinator = {
      register: (_queue: string, spec: any) => {
        leaderRegisteredSpec = spec;
        return { ready: Promise.resolve(), wake: vi.fn(), stop: async () => {} };
      },
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    let followerRegisteredSpec: any = null;
    const captureFollowerCoordinator = {
      register: (_queue: string, spec: any) => {
        followerRegisteredSpec = spec;
        return { ready: Promise.resolve(), wake: vi.fn(), stop: async () => {} };
      },
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    await webScheduler.start(makeStubDeliveryCoordinator());
    await followerScheduler.start(captureFollowerCoordinator);
    await leaderScheduler.start(captureLeaderCoordinator);

    try {
      // 1. Even with running local workers and empty `unregistered` sets, web and follower
      // dispatch ZERO jobs and follower stays quiet (nextRunAt === null).
      await webScheduler.tick();
      await followerRegisteredSpec.run(new AbortController().signal);
      expect(webWorker.call).not.toHaveBeenCalled();
      expect(followerWorker.call).not.toHaveBeenCalled();
      expect(followerRegisteredSpec.nextRunAt()).toBeNull();
      expect(await db.select().from(pluginJobRuns)).toHaveLength(0);

      // 2. Temporary lock_contended on the elected leader MUST retain a retry deadline
      // rather than stopping future job ticks forever.
      const lockHeld = deferred<void>();
      const releaseContender = deferred<void>();
      const contender = leaderElector.withSingletonLeadership(
        scope,
        async () => {
          lockHeld.resolve();
          await releaseContender.promise;
        },
        { requireElectedLeader: false },
      );
      await lockHeld.promise;

      await leaderRegisteredSpec.run(new AbortController().signal);
      expect(leaderWorker.call).not.toHaveBeenCalled();
      expect(leaderRegisteredSpec.nextRunAt()).not.toBeNull();

      releaseContender.resolve();
      await contender;

      // 3. Once contention clears, leader tick dispatches exactly one job and succeeds.
      await leaderScheduler.tick();
      await leaderScheduler.stop();
      expect(leaderWorker.call).toHaveBeenCalledTimes(1);
      const runsAfterLeader = await db.select().from(pluginJobRuns);
      expect(runsAfterLeader).toHaveLength(1);
      expect(runsAfterLeader[0]?.status).toBe("succeeded");

      // 4. Leader stops -> make job due again -> follower takes over and dispatches cleanly!
      await db
        .update(controllerInstances)
        .set({ stoppedAt: sql`now()` })
        .where(eq(controllerInstances.bootId, leaderBoot));
      await db
        .update(pluginJobs)
        .set({ nextRunAt: sql`now() - interval '1 minute'` })
        .where(eq(pluginJobs.pluginId, pluginId));

      await followerScheduler.tick();
      await followerScheduler.stop();
      expect(followerWorker.call).toHaveBeenCalledTimes(1);
      const runsAfterFailover = await db.select().from(pluginJobRuns);
      expect(runsAfterFailover).toHaveLength(2);
      expect(runsAfterFailover.every((r) => r.status === "succeeded")).toBe(true);
    } finally {
      await webScheduler.stop().catch(() => {});
      await followerScheduler.stop().catch(() => {});
      await leaderScheduler.stop().catch(() => {});
    }

    expect(await countHeldAdvisoryLocks()).toBe(0);
    expect(await countOpenTransactionsForWorkers()).toBe(0);
  });

  it("lets a demoted worker finish retrying its own pendingSettlements without dispatching new jobs", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000, epoch: 10 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000, epoch: 20 });
    const scope = SINGLETON_LEADER_SCOPES.pluginScheduledJobs;

    const leaderElector = createSingletonLeaderElector(workerDbA, {
      bootId: bootA,
      strategy: "lowest_epoch",
    });

    const pluginId = randomUUID();
    const manifestJson = {
      id: "acme.pending-settlement-cron",
      apiVersion: 1 as const,
      version: "1.0.0",
      displayName: "Pending Settlement Cron",
      description: "Verifies settlement retries survive leadership loss",
      author: "Acme",
      categories: ["automation" as const],
      capabilities: ["jobs.schedule" as const],
      entrypoints: { worker: "./dist/worker.js" },
      jobs: [{ jobKey: "settle-me", displayName: "Settle Me", schedule: "0 * * * *" }],
    };
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: manifestJson.id,
      packageName: "acme-pending-settlement-cron",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson,
      status: "ready",
    });

    const storeA = pluginJobStore(workerDbA);
    await storeA.syncJobDeclarations(pluginId, manifestJson.jobs);
    await db
      .update(pluginJobs)
      .set({ nextRunAt: sql`now() - interval '1 minute'` })
      .where(eq(pluginJobs.pluginId, pluginId));

    const jobStarted = deferred<void>();
    const finishJob = deferred<void>();
    const workerCall = vi.fn(async () => {
      jobStarted.resolve();
      await finishJob.promise;
      return { ok: true };
    });
    const workerManager = {
      isRunning: vi.fn(() => true),
      getWorker: vi.fn(() => null),
      call: workerCall,
    } as unknown as PluginWorkerManager;

    // Intercept the scheduler's DB client to fail ONLY the first settlement
    // transaction (leaving the finished run in `pendingSettlements`).
    let failedSettlementOnce = false;
    let interceptSettlement = false;
    const flakeyDb = new Proxy(workerDbA, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            if (interceptSettlement && !failedSettlementOnce) {
              failedSettlementOnce = true;
              throw new Error("transient settlement persistence error");
            }
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const settlementWake = vi.fn();
    const scheduler = createPluginJobScheduler({
      db: flakeyDb,
      jobStore: storeA,
      workerManager,
      leaderGuard: leaderElector,
      leaderScope: scope,
      processRole: "worker",
    });

    await scheduler.start({
      register: () => ({ ready: Promise.resolve(), wake: settlementWake, stop: async () => {} }),
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>);

    try {
      // 1. bootA is leader and dispatches the due job.
      await scheduler.tick();
      await jobStarted.promise;
      expect(workerCall).toHaveBeenCalledTimes(1);

      // 2. Leadership moves away from bootA (bootA is stopped -> bootB is now leader)
      // while the job is running, AND the first settlement attempt fails transiently.
      await db
        .update(controllerInstances)
        .set({ stoppedAt: sql`now()` })
        .where(eq(controllerInstances.bootId, bootA));
      expect(await resolveSingletonLeaderBootId(db, scope, { strategy: "lowest_epoch" })).toBe(bootB);

      interceptSettlement = true;
      finishJob.resolve();
      // Wait deterministically for the failed settlement wake to fire.
      await vi.waitFor(() => {
        expect(failedSettlementOnce).toBe(true);
        expect(settlementWake).toHaveBeenCalled();
      });

      const runsBeforeRetry = await db.select().from(pluginJobRuns);
      expect(runsBeforeRetry).toHaveLength(1);
      expect(runsBeforeRetry[0]?.status).toBe("running");

      // 3. Make the job due again and tick the demoted scheduler: it MUST settle
      // its in-memory finished run to 'succeeded' WITHOUT dispatching a new run!
      await db
        .update(pluginJobs)
        .set({ nextRunAt: sql`now() - interval '1 minute'` })
        .where(eq(pluginJobs.pluginId, pluginId));

      await scheduler.tick();

      const runsAfterRetry = await db.select().from(pluginJobRuns);
      expect(runsAfterRetry).toHaveLength(1);
      expect(runsAfterRetry[0]?.status).toBe("succeeded");
      expect(workerCall).toHaveBeenCalledTimes(1);
    } finally {
      await scheduler.stop().catch(() => {});
    }
  });
});
