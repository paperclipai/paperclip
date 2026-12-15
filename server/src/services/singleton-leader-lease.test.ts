import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { controllerInstances, createDb, type Db } from "@paperclipai/db";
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
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginJobScheduler } from "./plugin-job-scheduler.js";
import type { PluginJobStore } from "./plugin-job-store.js";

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

    // Removing the current leader deterministically fails over to another candidate.
    const remaining = candidates.filter((c) => c.bootId !== rendezvous1);
    const failover = selectSingletonLeaderBootId(
      remaining,
      SINGLETON_LEADER_SCOPES.routinesAndSweeps,
      "rendezvous",
    );
    expect(failover).toBeTruthy();
    expect(failover).not.toBe(rendezvous1);
    expect(remaining.map((c) => c.bootId)).toContain(failover);

    // lowest_epoch strategy picks the smallest epoch deterministically.
    expect(
      selectSingletonLeaderBootId(
        candidates,
        SINGLETON_LEADER_SCOPES.inboundChatGateways,
        "lowest_epoch",
      ),
    ).toBe("boot-a");
    expect(selectSingletonLeaderBootId([], "routines_and_sweeps")).toBeNull();
  });

  it("emits zero SQL statements and registers zero timers while idle or disarmed", async () => {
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

      // Advancing wall clock across hours produces zero timers and zero SQL.
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(sqlCalls).toHaveLength(0);

      // Disarming causes all calls to short-circuit with zero SQL.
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
    await db.delete(controllerInstances);
  });

  afterAll(async () => {
    await Promise.all([
      workerDbA?.$client.end({ timeout: 1 }).catch(() => {}),
      workerDbB?.$client.end({ timeout: 1 }).catch(() => {}),
      db?.$client.end({ timeout: 1 }).catch(() => {}),
    ]);
    await temporary?.cleanup();
  });

  async function insertControllerInstance(input: {
    bootId?: string;
    liveForMs?: number;
    expiredMsAgo?: number;
    stopped?: boolean;
    fenced?: boolean;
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
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
    });
    return bootId;
  }

  async function countHeldAdvisoryLocks(): Promise<number> {
    const rows = (await db.execute(sql`
      select count(*)::int as count
      from pg_locks
      where locktype = 'advisory'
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
        and application_name in ('singleton-lease-worker-a', 'singleton-lease-worker-b')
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
        // Advisory lock is actively held while executing.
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
    // Zero advisory locks and zero active/idle-in-tx sessions once the sweep finishes.
    expect(await countHeldAdvisoryLocks()).toBe(0);
    expect(await countOpenTransactionsForWorkers()).toBe(0);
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

    // While A holds the transaction-scoped advisory lock, B attempting the same scope
    // immediately fails non-blockingly with lock_contended.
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

    // Meanwhile B CAN execute an independent scope concurrently without blocking.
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

    // After A commits, lock is released and B can now run the next sweep cleanly.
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

    // Follower with requireElectedLeader yields to the live leader.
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

    // Leader stops gracefully -> failover immediately elects followerBoot.
    await db
      .update(controllerInstances)
      .set({ stoppedAt: sql`now()` })
      .where(eq(controllerInstances.bootId, leaderBoot));

    expect(await resolveSingletonLeaderBootId(db, scope)).toBe(followerBoot);
    expect(await followerElector.isLeader(scope)).toBe(true);
    expect(await leaderElector.isLeader(scope)).toBe(false);

    // Stopped boot MUST be refused even on advisory-lock sweep path.
    const stoppedRun = await leaderElector.withSingletonLeadership(scope, async () => "bad");
    expect(stoppedRun).toEqual({
      acquired: false,
      reason: "boot_stopped",
      leaderBootId: null,
    });

    // Follower takes over immediately.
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

    // Now fence followerBoot and bring up bootC -> failover to bootC, followerBoot blocked as boot_fenced.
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

    // Lease expiration drops bootC from live leader resolution.
    await db
      .update(controllerInstances)
      .set({ leaseExpiresAt: sql`now() - interval '5 seconds'` })
      .where(eq(controllerInstances.bootId, bootC));
    expect(await resolveSingletonLeaderBootId(db, scope)).toBeNull();
  });

  it("coordinates two workers running PluginJobCoordinator so only the singleton leader registers jobs and fails over cleanly", async () => {
    const bootA = await insertControllerInstance({ liveForMs: 90_000, epoch: 100 });
    const bootB = await insertControllerInstance({ liveForMs: 90_000, epoch: 200 });
    const scope = SINGLETON_LEADER_SCOPES.pluginScheduledJobs;

    const leaderBoot = (await resolveSingletonLeaderBootId(db, scope))!;
    const followerBoot = leaderBoot === bootA ? bootB : bootA;

    const leaderElector = createSingletonLeaderElector(workerDbA, { bootId: leaderBoot });
    const followerElector = createSingletonLeaderElector(workerDbB, { bootId: followerBoot });

    const createFakeLifecycle = () => {
      const listeners = new Map<string, Set<(payload: any) => void>>();
      return {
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
        emit(event: string, payload: any) {
          for (const fn of listeners.get(event) ?? []) fn(payload);
        },
      };
    };

    const lifecycleLeader = createFakeLifecycle();
    const lifecycleFollower = createFakeLifecycle();
    const schedulerLeader = {
      registerPlugin: vi.fn(async () => {}),
      unregisterPlugin: vi.fn(async () => {}),
    } as unknown as PluginJobScheduler;
    const schedulerFollower = {
      registerPlugin: vi.fn(async () => {}),
      unregisterPlugin: vi.fn(async () => {}),
    } as unknown as PluginJobScheduler;
    const jobStoreLeader = {
      syncJobDeclarations: vi.fn(async () => {}),
      deleteAllJobs: vi.fn(async () => {}),
    } as unknown as PluginJobStore;
    const jobStoreFollower = {
      syncJobDeclarations: vi.fn(async () => {}),
      deleteAllJobs: vi.fn(async () => {}),
    } as unknown as PluginJobStore;

    const fakeManifestLookup = async (pluginId: string) => ({
      id: pluginId,
      pluginKey: "acme.cron-sync",
      manifestJson: {
        id: "acme.cron-sync",
        apiVersion: 1 as const,
        version: "1.0.0",
        displayName: "Cron Sync",
        description: "Scheduled sync plugin",
        author: "Acme",
        categories: ["automation" as const],
        capabilities: ["jobs.schedule" as const],
        entrypoints: { worker: "./dist/worker.js" },
        jobs: [{ jobKey: "hourly", displayName: "Hourly", schedule: "0 * * * *" }],
      },
    });

    const coordLeader = createPluginJobCoordinator({
      db: workerDbA,
      lifecycle: lifecycleLeader as unknown as PluginLifecycleManager,
      scheduler: schedulerLeader,
      jobStore: jobStoreLeader,
      leaderGuard: leaderElector,
      processRole: "worker",
      getPluginById: fakeManifestLookup,
    });
    const coordFollower = createPluginJobCoordinator({
      db: workerDbB,
      lifecycle: lifecycleFollower as unknown as PluginLifecycleManager,
      scheduler: schedulerFollower,
      jobStore: jobStoreFollower,
      leaderGuard: followerElector,
      processRole: "worker",
      getPluginById: fakeManifestLookup,
    });

    coordLeader.start();
    coordFollower.start();

    lifecycleLeader.emit("plugin.loaded", { pluginId: "plug-1", pluginKey: "acme.cron-sync" });
    lifecycleFollower.emit("plugin.loaded", { pluginId: "plug-1", pluginKey: "acme.cron-sync" });

    await coordLeader.flush();
    await coordFollower.flush();

    expect(schedulerLeader.registerPlugin).toHaveBeenCalledTimes(1);
    expect(schedulerLeader.registerPlugin).toHaveBeenCalledWith("plug-1");
    expect(schedulerFollower.registerPlugin).not.toHaveBeenCalled();

    // Leader stops -> follower syncs leadership and takes over plugin job scheduling!
    await db
      .update(controllerInstances)
      .set({ stoppedAt: sql`now()` })
      .where(eq(controllerInstances.bootId, leaderBoot));

    const leaderDemotion = await coordLeader.syncLeadership();
    expect(leaderDemotion).toEqual({
      isLeader: false,
      registeredCount: 0,
      unregisteredCount: 1,
    });
    expect(schedulerLeader.unregisterPlugin).toHaveBeenCalledWith("plug-1");

    const followerTakeover = await coordFollower.syncLeadership();
    expect(followerTakeover).toEqual({
      isLeader: true,
      registeredCount: 1,
      unregisteredCount: 0,
    });
    expect(schedulerFollower.registerPlugin).toHaveBeenCalledTimes(1);
    expect(schedulerFollower.registerPlugin).toHaveBeenCalledWith("plug-1");

    coordLeader.stop();
    coordFollower.stop();
    expect(await countHeldAdvisoryLocks()).toBe(0);
    expect(await countOpenTransactionsForWorkers()).toBe(0);
  });
});
