import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { controllerInstances, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import {
  getRegisteredAgentDispatchAffinity,
  getRegisteredAgentDispatchDb,
  registerAgentDispatchAffinity,
  registerAgentDispatchDb,
} from "./agent-start-lock.js";
import {
  createRunStartHandover,
  registerRunStartHandover,
  resolveRunStartHandoverCohort,
  type RunStartHandover,
} from "./run-start-handover.js";

function createTestCoordinator() {
  const registered: {
    nextRunAt?: () => number | null;
    run?: (signal: AbortSignal) => Promise<unknown>;
  } = {};
  const wake = vi.fn();
  const coordinator = {
    register: (_queue: string, task: { nextRunAt?: () => number | null; run?: (signal: AbortSignal) => Promise<unknown> }) => {
      registered.nextRunAt = task.nextRunAt;
      registered.run = task.run;
      return {
        ready: Promise.resolve(),
        wake,
        stop: async () => {},
      };
    },
  } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
  return { coordinator, wake, registered };
}

describe("resolveRunStartHandoverCohort", () => {
  it("resolves generic cohort IDs and same-host multi-worker env flags without platform-specific defaults", () => {
    expect(resolveRunStartHandoverCohort({ env: {} })).toEqual({
      cohortId: null,
      sameHostMultiWorker: false,
    });
    expect(
      resolveRunStartHandoverCohort({
        env: {
          PAPERCLIP_CONTROLLER_COHORT_ID: " cohort-explicit ",
          RAILWAY_DEPLOYMENT_ID: "railway-dep-1",
        },
      }),
    ).toEqual({
      cohortId: "cohort-explicit",
      sameHostMultiWorker: false,
    });
    // Platform-specific env vars must NOT activate cohort behavior in Core directly.
    expect(
      resolveRunStartHandoverCohort({
        env: {
          PAPERCLIP_CONTROLLER_COHORT_ID: "   ",
          RAILWAY_DEPLOYMENT_ID: "railway-dep-1",
        },
      }),
    ).toEqual({
      cohortId: null,
      sameHostMultiWorker: false,
    });
    expect(
      resolveRunStartHandoverCohort({
        env: { PAPERCLIP_MULTI_WORKER_SAME_HOST: "1" },
      }),
    ).toEqual({
      cohortId: null,
      sameHostMultiWorker: true,
    });
    expect(
      resolveRunStartHandoverCohort({
        cohortId: "override-cohort",
        sameHostMultiWorker: true,
        env: { PAPERCLIP_CONTROLLER_COHORT_ID: "ignored" },
      }),
    ).toEqual({
      cohortId: "override-cohort",
      sameHostMultiWorker: true,
    });
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("run-start-handover sibling cohort awareness", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const activeHandovers: RunStartHandover[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-run-start-handover-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    registerRunStartHandover(null);
    registerAgentDispatchDb(null);
    registerAgentDispatchAffinity(null);
    while (activeHandovers.length > 0) {
      await activeHandovers.pop()!.stop();
    }
    await db.delete(controllerInstances);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  }, 60_000);

  function makeHandover(options: {
    bootId?: string;
    processSpace?: string;
    cohortId?: string | null;
    sameHostMultiWorker?: boolean;
    canDispatch?: () => boolean;
    onResume?: () => void;
  } = {}) {
    const testCoord = createTestCoordinator();
    const handover = createRunStartHandover({
      db,
      coordinator: testCoord.coordinator,
      canDispatch: options.canDispatch ?? (() => true),
      onResume: options.onResume,
      bootId: options.bootId ?? `boot-${randomUUID()}`,
      processSpace: options.processSpace ?? "container-default",
      cohortId: options.cohortId,
      sameHostMultiWorker: options.sameHostMultiWorker,
      timing: {
        renewMs: 200,
        ttlMs: 10_000,
        recheckMs: 200,
        staleAwaitMs: 50,
      },
    });
    activeHandovers.push(handover);
    return { handover, ...testCoord };
  }

  it("preserves default single-worker handover behavior (same process_space still yields when cohort/multi-worker is inactive)", async () => {
    vi.stubEnv("PAPERCLIP_CONTROLLER_COHORT_ID", "");
    vi.stubEnv("RAILWAY_DEPLOYMENT_ID", "");
    vi.stubEnv("PAPERCLIP_MULTI_WORKER_SAME_HOST", "");

    const onResume = vi.fn();
    const oldServer = makeHandover({ bootId: "single-old", processSpace: "host-a", onResume });
    const newServer = makeHandover({ bootId: "single-new", processSpace: "host-a" });

    // Lone server writes once and stops handing over (sleep-safe)
    await oldServer.handover.begin();
    expect(oldServer.handover.isHandingOver()).toBe(false);
    expect(oldServer.registered.nextRunAt?.()).toBeNull();

    // Replacement starts -> sees old server, renews handover lease, old server yields
    await newServer.handover.begin();
    expect(newServer.handover.isHandingOver()).toBe(true);
    expect(newServer.registered.nextRunAt?.()).not.toBeNull();

    await oldServer.handover.refresh();
    expect(oldServer.handover.isYielding()).toBe(true);

    // Releasing replacement resumes old server cleanly
    await newServer.handover.release();
    await oldServer.handover.refresh();
    expect(oldServer.handover.isYielding()).toBe(false);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("allows N=3 same-cohort sibling workers to dispatch concurrently without yielding or renewing handover leases", async () => {
    const w1 = makeHandover({ bootId: "cohort-v1-w1", processSpace: "replica-1", cohortId: "deploy-v1" });
    const w2 = makeHandover({ bootId: "cohort-v1-w2", processSpace: "replica-2", cohortId: "deploy-v1" });
    const w3 = makeHandover({ bootId: "cohort-v1-w3", processSpace: "replica-3", cohortId: "deploy-v1" });

    await w1.handover.begin();
    await w2.handover.begin();
    await w3.handover.begin();

    // None of the 3 siblings should keep renewing handover leases solely for each other (sleep-safe!)
    expect(w1.handover.isHandingOver()).toBe(false);
    expect(w2.handover.isHandingOver()).toBe(false);
    expect(w3.handover.isHandingOver()).toBe(false);
    expect(w1.registered.nextRunAt?.()).toBeNull();
    expect(w2.registered.nextRunAt?.()).toBeNull();
    expect(w3.registered.nextRunAt?.()).toBeNull();

    // None of the 3 siblings yield new run starts to higher-epoch siblings
    await Promise.all([w1.handover.refresh(), w2.handover.refresh(), w3.handover.refresh()]);
    expect(w1.handover.isYielding()).toBe(false);
    expect(w2.handover.isYielding()).toBe(false);
    expect(w3.handover.isYielding()).toBe(false);
  });

  it("triggers clean rolling-deploy handover from an old 3-worker cohort to a new 3-worker cohort while keeping new siblings concurrent", async () => {
    const resumes = [vi.fn(), vi.fn(), vi.fn()];
    // Old cohort (deploy-v1) on shared host container-a
    const oldCohort = [
      makeHandover({ bootId: "v1-w1", processSpace: "container-a", cohortId: "deploy-v1", onResume: resumes[0] }),
      makeHandover({ bootId: "v1-w2", processSpace: "container-a", cohortId: "deploy-v1", onResume: resumes[1] }),
      makeHandover({ bootId: "v1-w3", processSpace: "container-a", cohortId: "deploy-v1", onResume: resumes[2] }),
    ];
    for (const w of oldCohort) await w.handover.begin();
    for (const w of oldCohort) await w.handover.refresh();
    expect(oldCohort.map((w) => w.handover.isYielding())).toEqual([false, false, false]);
    expect(oldCohort.map((w) => w.handover.isHandingOver())).toEqual([false, false, false]);

    // Rolling deploy brings up deploy-v2 (even sharing the same process_space, explicit cohortId distinguishes them!)
    const newCohort = [
      makeHandover({ bootId: "v2-w1", processSpace: "container-a", cohortId: "deploy-v2" }),
      makeHandover({ bootId: "v2-w2", processSpace: "container-a", cohortId: "deploy-v2" }),
      makeHandover({ bootId: "v2-w3", processSpace: "container-a", cohortId: "deploy-v2" }),
    ];
    for (const w of newCohort) await w.handover.begin();

    // All new-cohort workers see older deploy-v1 cohort -> handing over = true
    expect(newCohort.map((w) => w.handover.isHandingOver())).toEqual([true, true, true]);

    // All old-cohort workers yield to deploy-v2
    await Promise.all(oldCohort.map((w) => w.handover.refresh()));
    expect(oldCohort.map((w) => w.handover.isYielding())).toEqual([true, true, true]);

    // New-cohort siblings do NOT yield to each other -> all 3 dispatch concurrently!
    await Promise.all(newCohort.map((w) => w.handover.refresh()));
    expect(newCohort.map((w) => w.handover.isYielding())).toEqual([false, false, false]);

    // If all old-cohort workers stop, new-cohort workers stop renewing on next maintenance tick (sleep-safe)
    await db
      .update(controllerInstances)
      .set({ stoppedAt: sql`now()` })
      .where(sql`${controllerInstances.bootId} in ('v1-w1', 'v1-w2', 'v1-w3')`);

    // Wait past renewMs / 2 (100ms) so maintainLease writes once and observes olderMayServe = false
    await new Promise((resolve) => setTimeout(resolve, 120));
    for (const w of newCohort) {
      await w.registered.run?.(new AbortController().signal);
    }
    expect(newCohort.map((w) => w.handover.isHandingOver())).toEqual([false, false, false]);
    expect(newCohort.map((w) => w.registered.nextRunAt?.())).toEqual([null, null, null]);
  });

  it("supports same-host multi-worker sibling mode (sameHostMultiWorker) and hands over on container replacement", async () => {
    const oldA1 = makeHandover({ bootId: "samehost-a1", processSpace: "container-a", cohortId: null, sameHostMultiWorker: true });
    const oldA2 = makeHandover({ bootId: "samehost-a2", processSpace: "container-a", cohortId: null, sameHostMultiWorker: true });
    const oldA3 = makeHandover({ bootId: "samehost-a3", processSpace: "container-a", cohortId: null, sameHostMultiWorker: true });

    await oldA1.handover.begin();
    await oldA2.handover.begin();
    await oldA3.handover.begin();
    await Promise.all([oldA1.handover.refresh(), oldA2.handover.refresh(), oldA3.handover.refresh()]);

    // Siblings in container-a never yield or renew for each other
    expect([oldA1, oldA2, oldA3].map((w) => w.handover.isYielding())).toEqual([false, false, false]);
    expect([oldA1, oldA2, oldA3].map((w) => w.handover.isHandingOver())).toEqual([false, false, false]);

    // Replacement container-b starts 2 sibling workers -> container-a yields, container-b siblings stay concurrent
    const newB1 = makeHandover({ bootId: "samehost-b1", processSpace: "container-b", cohortId: null, sameHostMultiWorker: true });
    const newB2 = makeHandover({ bootId: "samehost-b2", processSpace: "container-b", cohortId: null, sameHostMultiWorker: true });
    await newB1.handover.begin();
    await newB2.handover.begin();

    await Promise.all([
      oldA1.handover.refresh(),
      oldA2.handover.refresh(),
      oldA3.handover.refresh(),
      newB1.handover.refresh(),
      newB2.handover.refresh(),
    ]);
    expect([oldA1, oldA2, oldA3].map((w) => w.handover.isYielding())).toEqual([true, true, true]);
    expect([newB1, newB2].map((w) => w.handover.isYielding())).toEqual([false, false]);
    expect([newB1, newB2].map((w) => w.handover.isHandingOver())).toEqual([true, true]);

    // Unreadable process_space ("unknown") never suppresses handover
    const unknown1 = makeHandover({ bootId: "unknown-1", processSpace: "unknown", cohortId: null, sameHostMultiWorker: true });
    const unknown2 = makeHandover({ bootId: "unknown-2", processSpace: "unknown", cohortId: null, sameHostMultiWorker: true });
    await unknown1.handover.begin();
    await unknown2.handover.begin();
    await unknown1.handover.refresh();
    expect(unknown1.handover.isYielding()).toBe(true);
  });

  it("hands over cleanly from a legacy pre-cohort row to an explicit-cohort replacement", async () => {
    await db.insert(controllerInstances).values({
      bootId: "legacy-old",
      processSpace: "legacy-container",
      pid: 42,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      dispatchingAt: new Date(),
      dispatchLeaseExpiresAt: new Date(Date.now() + 20_000),
    });

    const replacement = makeHandover({ bootId: "cohort-new", processSpace: "new-container", cohortId: "deploy-v2" });
    await replacement.handover.begin();
    expect(replacement.handover.isHandingOver()).toBe(true);
  });

  it("uses native controller_instances.cohort_id column cleanly when present without altering process_space", async () => {
    await db.execute(sql`alter table controller_instances add column if not exists cohort_id text`);
    try {
      // Legacy row with cohort_id = null (verifies SQL NULL three-valued logic)
      await db.insert(controllerInstances).values({
        bootId: "native-legacy",
        processSpace: "legacy-host",
        pid: 11,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });

      const s1 = makeHandover({ bootId: "native-c1-w1", processSpace: "host-x", cohortId: "native-v1" });
      const s2 = makeHandover({ bootId: "native-c1-w2", processSpace: "host-y", cohortId: "native-v1" });
      await s1.handover.begin();
      await s2.handover.begin();

      // Must see native-legacy (cohort_id IS NULL) as an older boot from another cohort
      expect(s1.handover.isHandingOver()).toBe(true);
      expect(s2.handover.isHandingOver()).toBe(true);

      // Process space must remain unmodified when cohort_id column exists
      const [row1] = await db.execute<{ process_space: string; cohort_id: string | null }>(
        sql`select process_space, cohort_id from controller_instances where boot_id = 'native-c1-w1'`,
      ) as unknown as Array<{ process_space: string; cohort_id: string | null }>;
      expect(row1).toEqual({ process_space: "host-x", cohort_id: "native-v1" });

      // Siblings s1 and s2 do NOT yield to each other
      await Promise.all([s1.handover.refresh(), s2.handover.refresh()]);
      expect(s1.handover.isYielding()).toBe(false);
      expect(s2.handover.isYielding()).toBe(false);

      // Stop legacy row -> siblings stop renewing (no non-sibling older boots remain)
      await db.update(controllerInstances).set({ stoppedAt: sql`now()` }).where(eq(controllerInstances.bootId, "native-legacy"));
      await new Promise((resolve) => setTimeout(resolve, 120));
      await s2.registered.run?.(new AbortController().signal);
      expect(s2.handover.isHandingOver()).toBe(false);

      // New cohort native-v2 causes native-v1 siblings to yield
      const r1 = makeHandover({ bootId: "native-c2-w1", processSpace: "host-x", cohortId: "native-v2" });
      await r1.handover.begin();
      expect(r1.handover.isHandingOver()).toBe(true);
      await Promise.all([s1.handover.refresh(), s2.handover.refresh()]);
      expect(s1.handover.isYielding()).toBe(true);
      expect(s2.handover.isYielding()).toBe(true);

      // Same-host multi-worker with cohortId=null also works cleanly when cohort_id column exists
      await db.delete(controllerInstances);
      const sh1 = makeHandover({ bootId: "native-sh-1", processSpace: "host-z", cohortId: null, sameHostMultiWorker: true });
      const sh2 = makeHandover({ bootId: "native-sh-2", processSpace: "host-z", cohortId: null, sameHostMultiWorker: true });
      await sh1.handover.begin();
      await sh2.handover.begin();
      await Promise.all([sh1.handover.refresh(), sh2.handover.refresh()]);
      expect(sh1.handover.isYielding()).toBe(false);
      expect(sh2.handover.isYielding()).toBe(false);
      expect(sh2.handover.isHandingOver()).toBe(false);
    } finally {
      await db.execute(sql`alter table controller_instances drop column if exists cohort_id`);
    }
  });

  it("automatically wires and cleans up agent dispatch DB lock and soft affinity when registering a cohort-active handover", async () => {
    vi.stubEnv("PAPERCLIP_CONTROLLER_COHORT_ID", "");
    vi.stubEnv("PAPERCLIP_MULTI_WORKER_SAME_HOST", "");

    // Single-worker default handover must NOT register DB lock or affinity (preserves N=1 zero-SQL path).
    const single = makeHandover({ bootId: "wire-single", processSpace: "host-single" });
    registerRunStartHandover(single.handover);
    expect(getRegisteredAgentDispatchDb()).toBeNull();
    expect(getRegisteredAgentDispatchAffinity()).toBeNull();

    // Cohort-active handover automatically wires BOTH DB lock and soft affinity on registration.
    const cohortWorker = makeHandover({ bootId: "wire-cohort-1", processSpace: "host-multi", cohortId: "deploy-wire-v1" });
    registerRunStartHandover(cohortWorker.handover);
    expect(getRegisteredAgentDispatchDb()).toBe(db);
    expect(getRegisteredAgentDispatchAffinity()).not.toBeNull();

    // Stopping the active handover cleanly unregisters both dispatch guards.
    await cohortWorker.handover.stop();
    expect(getRegisteredAgentDispatchDb()).toBeNull();
    expect(getRegisteredAgentDispatchAffinity()).toBeNull();
  });
});
