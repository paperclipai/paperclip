import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { createLifecycleStore } from "../adapters/postgres.js";
import type { LifecycleEffects } from "../adapters/effects.js";
import { createLifecycleWorker } from "../application/worker.js";
import type { LifecycleDriver } from "../application/ports.js";
import { lifecyclePendingMessage } from "../application/failure.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("pending pause recovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-pause-recovery-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  async function fixture(holds: string[] = []) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pause recovery", issuePrefix: `P${companyId.slice(0, 7)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Timed out agent", adapterType: "hermes_local",
      status: "paused", lifecycleState: "pausing", lifecycleHolds: holds, lifecycleVersion: 3,
      lifecycleRequiredPluginIds: [], lifecycleOperation: { id: randomUUID(), attempts: 812, hostComplete: false,
        completedPluginIds: [], retryAt: new Date(Date.now() + 60_000).toISOString() },
    }).returning();
    const notifyWork = vi.fn(async () => {});
    const effects = {
      transaction: async (database: Db, _companyId: string, work: (tx: Db, publications: unknown[]) => Promise<unknown>) =>
        database.transaction(tx => work(tx as unknown as Db, [])),
      notifyWork, beforeStatusChange: vi.fn(), recordStatus: vi.fn(), setupRequiresPreparation: async () => false,
    } as unknown as LifecycleEffects;
    const store = createLifecycleStore(db, effects);
    const current = async () => (await db.select().from(agents).where(eq(agents.id, agent.id)))[0]!;
    return { agent, effects, notifyWork, store, current };
  }

  it("rechecks an already requested resume and becomes ready only after Stop completes", async () => {
    const f = await fixture();
    let stopped = false;
    const onReady = vi.fn();
    const driver: LifecycleDriver = { requiredPluginIds: async () => [], runPlugin: async () => "complete", onReady,
      runHost: async agent => agent.lifecycleState === "pausing" && !stopped ? { pending: "run_executing_here" } : "complete" };
    const worker = createLifecycleWorker(f.store, driver, vi.fn());
    try {
      await f.store.change(f.agent.id, "resume", { reason: "user" });
      expect(await f.store.pending(100, new Date())).toContain(f.agent.id);
      expect(f.notifyWork).toHaveBeenCalled();
      await worker.process(f.agent.id);
      expect(await f.current()).toMatchObject({ lifecycleState: "pausing", lifecycleHolds: [],
        lifecycleError: expect.stringContaining("local executor") });
      expect(onReady).not.toHaveBeenCalled();
      stopped = true;
      await f.store.change(f.agent.id, "resume", { reason: "user" });
      expect(await f.store.pending(100, new Date())).toContain(f.agent.id);
      await worker.process(f.agent.id);
      expect(await f.current()).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleError: null });
      expect(onReady).toHaveBeenCalledOnce();
    } finally { await worker.stop(); }
  });

  it("preserves an active lifecycle worker and retains the resume recheck across its defer", async () => {
    const f = await fixture(["manual"]);
    await db.update(agents).set({ lifecycleOperation: { ...f.agent.lifecycleOperation!,
      leaseOwner: "active-worker", leaseUntil: new Date(Date.now() + 120_000).toISOString() } }).where(eq(agents.id, f.agent.id));
    const claimed = await f.current();
    await f.store.change(f.agent.id, "resume", { reason: "user" });
    expect(await f.current()).toMatchObject({ lifecycleVersion: claimed.lifecycleVersion, lifecycleHolds: [],
      lifecycleOperation: { leaseOwner: "active-worker", recheckRequested: true } });
    expect(await f.store.defer(claimed, "active-worker", null, new Date(), { pendingReason: "run_executing_here" })).toBe(true);
    expect(await f.store.pending(100, new Date())).toContain(f.agent.id);
    expect((await f.current()).lifecycleOperation?.leaseOwner).toBeUndefined();
  });

  it.each(["budget", "company_paused", "company_archived"])("does not release the %s policy hold", async hold => {
    const f = await fixture(["manual", hold]);
    const before = f.agent.lifecycleOperation!.retryAt;
    await f.store.change(f.agent.id, "resume", { reason: "user" });
    expect(await f.current()).toMatchObject({ lifecycleState: "pausing", lifecycleHolds: [hold],
      lifecycleOperation: { retryAt: before, hostComplete: false } });
    expect(f.notifyWork).not.toHaveBeenCalled();
  });

  it("keeps repeated blocker diagnostics visible without turning retries into minute-long failures", async () => {
    const f = await fixture(["manual"]);
    await db.update(agents).set({ lifecycleOperation: { ...f.agent.lifecycleOperation!, retryAt: undefined } }).where(eq(agents.id, f.agent.id));
    const driver: LifecycleDriver = { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: async () => ({ pending: "legacy_stop_unproven" }) };
    const worker = createLifecycleWorker(f.store, driver, vi.fn());
    try {
      const before = Date.now();
      await worker.process(f.agent.id);
      const waiting = await f.current();
      expect(waiting).toMatchObject({ lifecycleState: "pausing", lifecycleError: expect.stringContaining("stop proof"),
        lifecycleOperation: { hostComplete: false, pendingReason: "legacy_stop_unproven", pendingPasses: 1 } });
      expect(Date.parse(waiting.lifecycleOperation!.retryAt!) - before).toBeLessThan(10_000);
    } finally { await worker.stop(); }
  });

  it("retains the blocker after worker restart and resumes when the outstanding Stop settles", async () => {
    const f = await fixture(["manual"]);
    await db.update(agents).set({ lifecycleOperation: { ...f.agent.lifecycleOperation!, retryAt: undefined } }).where(eq(agents.id, f.agent.id));
    const first = createLifecycleWorker(f.store, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: async () => ({ pending: "run_process_alive" }) }, vi.fn());
    await first.process(f.agent.id);
    await first.stop();
    const restartedStore = createLifecycleStore(db, f.effects);
    expect(await restartedStore.get(f.agent.id)).toMatchObject({ lifecycleState: "pausing",
      lifecycleError: expect.stringContaining("process group"), lifecycleOperation: { hostComplete: false } });
    await restartedStore.change(f.agent.id, "resume", { reason: "user" });
    const restarted = createLifecycleWorker(restartedStore, { requiredPluginIds: async () => [],
      runPlugin: async () => "complete", runHost: async () => "complete" }, vi.fn());
    try {
      await restarted.process(f.agent.id);
      expect(await f.current()).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleError: null });
    } finally { await restarted.stop(); }
  });
});

describe("safe pending Stop diagnostics", () => {
  it.each(["pausing", "terminating", "cleaning_up"] as const)("describes %s blockers without exposing private detail", phase => {
    expect(lifecyclePendingMessage({ stage: "host", phase }, "environment_lease_release_deferred:private-credential"))
      .toContain("deferred environment release");
    expect(lifecyclePendingMessage({ stage: "host", phase }, "environment_lease_release_deferred:private-credential"))
      .not.toContain("private-credential");
  });

  it.each(["unknown-private-value", "toString", "__proto__"])("uses safe fallback text for %s", reason => {
    const message = lifecyclePendingMessage({ stage: "host", phase: "pausing" }, reason);
    expect(message).toContain("execution cleanup to be confirmed");
    expect(message).not.toContain(reason);
  });

  it.each(["preparing", "verifying", "resuming"] as const)("does not label normal %s work as a Stop failure", phase => {
    expect(lifecyclePendingMessage({ stage: "host", phase }, "host_step_pending")).toBeNull();
  });
});
