import { randomUUID } from "node:crypto";
import { activityLog, agents, companies, companyMemberships, heartbeatRuns, issueComments, issues, createDb, applyPendingMigrations, closeRegisteredClients, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createAgentLifecycleEffects } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { requestAgentLifecycleRecheckInTransaction, startAgentLifecycle } from "../index.js";
import { createLifecycleStore } from "../adapters/postgres.js";
import { createLifecycleWorker } from "../application/worker.js";
import type { LifecycleAgent } from "../application/ports.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";

import { aiConnectionService } from "../../../services/ai-connections.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_LIFECYCLE_VERIFICATION_RETRY_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("failed lifecycle verification retries", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  const workers: Array<{ stop(): Promise<void> }> = [];
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 4 }); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-verification-retry-"); db = createDb(database.connectionString, { maxConnections: 4 }); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });
  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Verification retry", issuePrefix: `V${companyId.slice(0, 7)}` });
  });
  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.stop();
    // Retire only this test's synthetic records so later coordinator reads stay isolated.
    await db.update(agents).set({ lifecycleState: "terminated", status: "terminated" }).where(eq(agents.companyId, companyId));
  });
  const current = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  async function failed(code = "harness_test_failed") {
    const runHost = vi.fn(async (agent: LifecycleAgent) => {
      if (agent.lifecycleState === "verifying") throw Object.assign(new Error("private provider detail"), { code });
      return "complete" as const;
    });
    const driver = { requiredPluginIds: async () => [], runHost, runPlugin: async () => "complete" as const };
    const work = configureAgentLifecycle(db, driver); workers.push(work);
    const agent = await createAgentLifecycle(db).requestHire(companyId, { name: "Retry fixture", adapterType: "process", adapterConfig: { command: "missing-command" } });
    await work.process(agent.id);
    if (code === "harness_test_failed") {
      for (let retry = 0; retry < 2; retry++) {
        expect((await current(agent.id)).lifecycleOperation?.retryRequired).toBeUndefined();
        await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
        await work.process(agent.id);
      }
    }
    return { agent: await current(agent.id), work, driver, runHost };
  }

  it("parks a real missing-default selection across restart and permits repair through the normal ready handoff", async () => {
    const userId = randomUUID();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active" });
    let repaired = false;
    const runHost = vi.fn(async (agent: LifecycleAgent) => {
      if (agent.lifecycleState === "verifying" && !repaired) await aiConnectionService(db).select({
        companyId, userId, agentId: agent.id, adapterType: "paperclip_runner", runnerProvider: "opencode",
        model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
        binding: { mode: "responsible_user", provider: "openrouter", method: "api_key" },
      });
      return "complete" as const;
    });
    const onReady = vi.fn();
    const driver = { requiredPluginIds: async () => [], runHost, runPlugin: async () => "complete" as const, onReady };
    const work = configureAgentLifecycle(db, driver); workers.push(work);
    const hired = await createAgentLifecycle(db).requestHire(companyId, { name: "Missing default", adapterType: "process" });
    await work.process(hired.id);
    const held = await current(hired.id);
    expect(held).toMatchObject({ lifecycleState: "verifying", status: "paused", lifecycleOperation: { retryRequired: true } });
    expect(held.lifecycleError).toContain("personal default");
    expect(held.lifecycleError).not.toContain("retry automatically");
    expect(held.lifecycleOperation).not.toHaveProperty("retryAt");
    expect(onReady).not.toHaveBeenCalled();
    await work.stop();
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(), driver, () => true); workers.push(restarted);
    const calls = runHost.mock.calls.length;
    expect(await restarted.hasPending()).toBe(false);
    expect(restarted.nextRunAt()).toBeNull();
    await restarted.sweep();
    expect(runHost).toHaveBeenCalledTimes(calls);
    // Repair and Retry must still pass verification before the normal ready handoff.
    repaired = true;
    await createAgentLifecycle(db).retry(hired.id);
    await restarted.sweep();
    expect(await current(hired.id)).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleError: null });
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("parks owned account failures after pause/resume and accepts a durable connection repair recheck", async () => {
    const userId = randomUUID();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active" });
    let repaired = false;
    const runHost = vi.fn(async (agent: LifecycleAgent) => {
      if (agent.lifecycleState === "resuming" && !repaired) await aiConnectionService(db).select({ companyId, userId,
        agentId: agent.id, adapterType: "paperclip_runner", runnerProvider: "opencode",
        model: "openrouter/deepseek/deepseek-v4.1-flash-1017", binding: { mode: "responsible_user", provider: "openrouter", method: "api_key" } });
      return "complete" as const;
    });
    const onReady = vi.fn();
    const driver = { requiredPluginIds: async () => [], runHost, runPlugin: async () => "complete" as const, onReady };
    const lifecycle = createAgentLifecycle(db), work = configureAgentLifecycle(db, driver); workers.push(work);
    const hired = await lifecycle.requestHire(companyId, { name: "Resume account repair", adapterType: "process" });
    await work.process(hired.id);
    await lifecycle.pauseAgent(hired.id); await work.process(hired.id);
    expect((await current(hired.id)).lifecycleState).toBe("paused");
    onReady.mockClear();
    await lifecycle.resumeAgent(hired.id); await work.process(hired.id);
    const held = await current(hired.id);
    expect(held).toMatchObject({ lifecycleState: "resuming", lifecycleOperation: { retryRequired: true } });
    expect(held.lifecycleOperation).not.toHaveProperty("retryAt");
    await work.stop();
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(), driver, () => true); workers.push(restarted);
    const calls = runHost.mock.calls.length;
    expect(await restarted.hasPending()).toBe(false);
    expect(restarted.nextRunAt()).toBeNull();
    await restarted.sweep(); expect(runHost).toHaveBeenCalledTimes(calls);
    repaired = true;
    expect(await db.transaction(tx => requestAgentLifecycleRecheckInTransaction(tx, { companyId, agentId: hired.id,
      configurationRepaired: true }, () => notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle)))).toBe(true);
    await restarted.sweep();
    expect((await current(hired.id)).lifecycleState).toBe("ready");
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("persists a failed test across worker restarts without scanning, claiming, or probing it again", async () => {
    const { agent, work, driver, runHost } = await failed();
    expect(agent).toMatchObject({ lifecycleState: "verifying", status: "paused", lifecycleOperation: { retryRequired: true } });
    expect(agent.lifecycleOperation).not.toHaveProperty("retryAt");
    expect(agent.lifecycleOperation).not.toHaveProperty("leaseOwner");
    expect(agent.lifecycleError).toContain("Automatic verification is paused");
    expect(agent.lifecycleError).not.toContain("private provider detail");
    await work.stop();
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(), driver, () => true); workers.push(restarted);
    const calls = runHost.mock.calls.length;
    expect(await restarted.hasPending()).toBe(false);
    expect(restarted.nextRunAt()).toBeNull();
    await restarted.sweep();
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect(await store.pending(100, tomorrow)).not.toContain(agent.id);
    expect(await store.claim(agent.id, "new-owner", tomorrow)).toBeNull();
    await work.process(agent.id);
    expect(runHost).toHaveBeenCalledTimes(calls);
    expect((await current(agent.id)).lifecycleOperation).toEqual(agent.lifecycleOperation);
  });

  it("does not let an in-flight failed verifier overwrite a completed connection repair", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Repair while checking", status: "paused",
      lifecycleState: "verifying", lifecycleHolds: [], lifecycleRequiredPluginIds: [],
      lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0, verificationFailures: 2 } }).returning();
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    const owner = "old-account-check";
    const claimed = await store.claim(agent!.id, owner, new Date());
    expect(claimed).not.toBeNull();
    await db.transaction(async tx => {
      expect(await requestAgentLifecycleRecheckInTransaction(tx, { companyId, agentId: agent!.id,
        expectedVersion: agent!.lifecycleVersion, configurationRepaired: true },
      () => notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle))).toBe(true);
    });
    await store.defer(claimed!, owner, "Old missing account", new Date(), { retryRequired: true });
    const repaired = await current(agent!.id);
    expect(repaired.lifecycleError).toBeNull();
    expect(repaired.lifecycleOperation).not.toHaveProperty("retryRequired");
    expect(repaired.lifecycleOperation).not.toHaveProperty("retryAt");
    expect(repaired.lifecycleOperation).not.toHaveProperty("verificationFailures");
    expect(await store.claim(agent!.id, "new-check", new Date())).not.toBeNull();
  });

  it.each([false, true].flatMap(leased => [undefined, "saved-owner"].map(responsibleUserId => ({ leased, responsibleUserId }))))(
    "repairs missing retry identity and fences older attempts: %j", async ({ leased, responsibleUserId }) => {
      const operation: NonNullable<LifecycleAgent["lifecycleOperation"]> = { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0, responsibleUserId,
        ...(leased ? { leaseOwner: "active-verifier", leaseUntil: new Date(Date.now() + 60_000).toISOString() } : { retryRequired: true }) };
      const [agent] = await db.insert(agents).values({ companyId, name: "Retry identity", status: "paused",
        lifecycleState: "verifying", lifecycleRequiredPluginIds: [], lifecycleOperation: operation }).returning();
      const store = createLifecycleStore(db, createAgentLifecycleEffects());
      await createAgentLifecycle(db).retry(agent.id, "requesting-user");
      const retried = await current(agent.id);
      if (!responsibleUserId) {
        expect(retried.lifecycleOperation).toMatchObject({ responsibleUserId: "requesting-user", hostComplete: false, completedPluginIds: [] });
        expect(retried.lifecycleOperation).not.toHaveProperty("leaseOwner");
        expect(retried.lifecycleOperation!.id).not.toBe(operation.id);
        expect(retried.lifecycleVersion).toBe(agent.lifecycleVersion + 1);
        expect(await store.completeHost(agent, "active-verifier")).toBe(false);
        return;
      }
      expect(retried.lifecycleOperation).toMatchObject({ id: operation.id,
        responsibleUserId: responsibleUserId ?? "requesting-user",
        ...(leased ? { leaseOwner: operation.leaseOwner, leaseUntil: operation.leaseUntil, recheckRequested: true } : {}) });
      expect(retried.lifecycleVersion).toBe(agent.lifecycleVersion);
    },
  );

  it("completes verification under the repaired identity before readiness", async () => {
    const { agent, work, runHost } = await failed();
    let release!: () => void;
    const verification = new Promise<void>(resolve => { release = resolve; });
    runHost.mockImplementation(async agent => {
      expect(agent.lifecycleOperation?.responsibleUserId).toBe("requesting-user");
      await verification; return "complete";
    });
    let processing: Promise<void> | undefined;
    try {
      await createAgentLifecycle(db).retry(agent.id, "requesting-user");
      processing = work.process(agent.id);
      const retried = await current(agent.id);
      expect(retried).toMatchObject({ lifecycleState: "verifying", status: "paused" });
      expect(retried.lifecycleOperation).not.toHaveProperty("retryRequired");
      expect(retried.lifecycleOperation).not.toHaveProperty("verificationFailures");
      expect(retried.lifecycleOperation!.id).not.toBe(agent.lifecycleOperation!.id);
    } finally {
      release();
      await processing;
    }
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleError: null });
  });

  it("does not spend verification retries on claims deferred before the host test", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Deferred verification", status: "paused",
      lifecycleState: "verifying", lifecycleRequiredPluginIds: [],
      lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0 } }).returning();
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    let allowed = true;
    let deferBeforeHost = true;
    const runHost = vi.fn(async () => { throw Object.assign(new Error("test failed"), { code: "harness_test_failed" }); });
    const work = createLifecycleWorker({ ...store, async claim(...args) {
      const claimed = await store.claim(...args);
      if (claimed && deferBeforeHost) allowed = false;
      return claimed;
    } }, { requiredPluginIds: async () => [], runPlugin: async () => "complete", runHost }, () => {}, () => allowed);
    workers.push(work);
    const due = async () => {
      allowed = true;
      await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
      await work.process(agent.id);
    };
    await due(); await due();
    expect(runHost).not.toHaveBeenCalled();
    expect((await current(agent.id)).lifecycleOperation).toMatchObject({ attempts: 2 });
    expect((await current(agent.id)).lifecycleOperation).not.toHaveProperty("verificationFailures");
    deferBeforeHost = false;
    await due();
    expect((await current(agent.id)).lifecycleOperation).toMatchObject({ attempts: 3, verificationFailures: 1 });
    expect((await current(agent.id)).lifecycleOperation?.retryRequired).toBeUndefined();
    // Another deferred claim preserves the already recorded failed test.
    deferBeforeHost = true; await due();
    expect((await current(agent.id)).lifecycleOperation?.verificationFailures).toBe(1);
    deferBeforeHost = false;
    await due();
    expect((await current(agent.id)).lifecycleOperation?.retryRequired).toBeUndefined();
    await due();
    expect(runHost).toHaveBeenCalledTimes(3);
    expect((await current(agent.id)).lifecycleOperation).toMatchObject({ verificationFailures: 3, retryRequired: true });
  });

  it("says that setup is not getting anywhere while it keeps trying with growing pauses", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Interrupted test", status: "paused",
      lifecycleState: "verifying", lifecycleRequiredPluginIds: [],
      lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0 } }).returning();
    let host: "complete" | { pending: string; problem?: string } = { pending: "runner_hello_probe_interrupted" };
    const work = createLifecycleWorker(createLifecycleStore(db, createAgentLifecycleEffects()),
      { requiredPluginIds: async () => [], runPlugin: async () => "complete", runHost: async () => host }, () => {});
    workers.push(work);
    const pause = async () => {
      await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
      const startedAt = Date.now();
      await work.process(agent.id);
      return Date.parse((await current(agent.id)).lifecycleOperation!.retryAt!) - startedAt;
    };
    await pause();
    const second = await pause();
    expect((await current(agent.id)).lifecycleError).toBeNull();
    host = { ...host, problem: "harness_test_interrupted" };
    const third = await pause();
    const shown = await current(agent.id);
    expect(shown.lifecycleError).toContain("keeps stopping before it finishes");
    expect(shown.lifecycleError).not.toContain("administrator");
    expect(shown.lifecycleOperation?.retryRequired).toBeUndefined();
    expect(third).toBeGreaterThan(second * 1.5);
    host = "complete";
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", lifecycleError: null });
  });

  it("keeps checking an outdated remote Runner past the failure budget and becomes ready once it matches", async () => {
    const { agent, work, runHost } = await failed("runner_revision_mismatch");
    for (let check = 0; check < 5; check++) {
      const waiting = await current(agent.id);
      expect(waiting).toMatchObject({ lifecycleState: "verifying", status: "paused" });
      expect(waiting.lifecycleOperation?.retryRequired).toBeUndefined();
      expect(waiting.lifecycleOperation?.verificationFailures).toBeUndefined();
      expect(waiting.lifecycleOperation?.retryAt).toEqual(expect.any(String));
      expect(waiting.lifecycleError).toContain("Runner is being updated");
      expect(waiting.lifecycleError).not.toContain("Automatic verification is paused");
      await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
      await work.process(agent.id);
    }
    runHost.mockImplementation(async () => "complete");
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle", lifecycleError: null });
  });

  it("recovers from a generic failed test before the automatic retry budget is exhausted", async () => {
    const { agent, work, runHost } = await failed("harness_probe_timed_out");
    runHost.mockRejectedValueOnce(Object.assign(new Error("temporary test failure"), { code: "harness_test_failed" }));
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
    await work.process(agent.id);
    expect((await current(agent.id)).lifecycleOperation?.retryRequired).toBeUndefined();
    runHost.mockResolvedValue("complete");
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
    await work.process(agent.id);
    expect((await current(agent.id)).lifecycleState).toBe("ready");
  });

  it("rechecks changed execution configuration but leaves a name edit waiting", async () => {
    const { agent, work, runHost } = await failed();
    const lifecycle = createAgentLifecycle(db);
    await lifecycle.updateConfiguration(agent.id, { name: "Renamed fixture" });
    expect((await current(agent.id)).lifecycleOperation!.retryRequired).toBe(true);
    runHost.mockResolvedValue("complete");
    await lifecycle.updateConfiguration(agent.id, { adapterConfig: { command: process.execPath } });
    const changed = await current(agent.id);
    expect(changed.lifecycleOperation).not.toHaveProperty("retryRequired");
    expect(changed.lifecycleOperation).not.toHaveProperty("verificationFailures");
    expect(changed.lifecycleOperation!.id).not.toBe(agent.lifecycleOperation!.id);
    await work.process(agent.id);
    expect((await current(agent.id)).lifecycleState).toBe("ready");
  });

  it("does not let a stale verification failure park newly saved configuration", async () => {
    const { agent, work } = await failed("harness_auth_failed");
    await work.stop();
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    await store.change(agent.id, "retry");
    const claimed = await store.claim(agent.id, "old-verification", new Date());
    expect(claimed).not.toBeNull();
    await createAgentLifecycle(db).updateConfiguration(agent.id, { adapterConfig: { command: process.execPath } });
    expect(await store.defer(claimed!, "old-verification", "Old failure", new Date(), { retryRequired: true })).toBe(false);
    expect((await current(agent.id)).lifecycleOperation?.retryRequired).toBeUndefined();
  });

  it.each(["harness_probe_timed_out", "test_environment_unavailable", "ECONNRESET", "unclassified"])("keeps automatic recovery for %s", async code => {
    const { agent } = await failed(code);
    expect(agent.lifecycleOperation).not.toHaveProperty("retryRequired");
    expect(Date.parse(agent.lifecycleOperation!.retryAt!)).toBeGreaterThan(Date.now());
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    expect(await store.pending(100, new Date(Date.now() + 120_000))).toContain(agent.id);
    expect(await store.claim(agent.id, "automatic-retry", new Date(Date.now() + 120_000))).not.toBeNull();
  });

  it("still completes termination and cleanup when verification needs repair", async () => {
    const { agent, work, runHost } = await failed();
    runHost.mockResolvedValue("complete");
    await createAgentLifecycle(db).terminateAgent(agent.id);
    await work.process(agent.id);
    expect((await current(agent.id)).lifecycleState).toBe("terminated");
    expect(runHost.mock.calls.map(([a]) => a.lifecycleState)).toContain("cleaning_up");
  });

  async function eventWaitFixture() {
    let complete = false;
    const runHost = vi.fn(async (agent: LifecycleAgent) => agent.lifecycleState !== "verifying" || complete
      ? "complete" as const : "waiting" as const);
    const driver = { requiredPluginIds: async () => [], runPlugin: async () => "complete" as const, runHost };
    const work = configureAgentLifecycle(db, driver); workers.push(work);
    const agent = await createAgentLifecycle(db).requestHire(companyId, { name: "External reply wait", adapterType: "process" });
    await work.process(agent.id);
    return { agent: await current(agent.id), work, driver, runHost, complete: () => { complete = true; } };
  }
  function recheck(tx: Pick<Db, "select" | "update">, id: string, scopeCompanyId = companyId, version?: number) {
    return requestAgentLifecycleRecheckInTransaction(tx,
      { companyId: scopeCompanyId, agentId: id, expectedVersion: version },
      () => notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle));
  }

  it("parks healthy external verification without a retry deadline, claim or readiness bypass", async () => {
    const { agent, work, runHost } = await eventWaitFixture();
    expect(agent).toMatchObject({ lifecycleState: "verifying", status: "paused", lifecycleError: null,
      lifecycleOperation: { waitingForSignal: true, hostComplete: false } });
    expect(agent.lifecycleOperation).not.toHaveProperty("retryAt");
    expect(agent.lifecycleOperation).not.toHaveProperty("retryRequired");
    expect(agent.lifecycleOperation).not.toHaveProperty("leaseOwner");
    const store = createLifecycleStore(db, createAgentLifecycleEffects()), calls = runHost.mock.calls.length;
    const later = new Date(Date.now() + 86_400_000);
    expect(await store.pending(100, later)).not.toContain(agent.id);
    expect(await store.claim(agent.id, "unnotified", later)).toBeNull();
    await work.process(agent.id);
    expect(runHost).toHaveBeenCalledTimes(calls);
    expect((await current(agent.id)).lifecycleState).toBe("verifying");
  });

  it.each(["during", "after"] as const)("retains a committed recheck %s the active attempt parks", async ordering => {
    let entered!: () => void, release!: () => void, ready = false;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const runHost = vi.fn(async (agent: LifecycleAgent) => {
      if (agent.lifecycleState !== "verifying" || ready) return "complete" as const;
      entered(); await hold; return "waiting" as const;
    });
    const work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete", runHost });
    workers.push(work);
    const agent = await createAgentLifecycle(db).requestHire(companyId, { name: "Commit race", adapterType: "process" });
    const processing = work.process(agent.id);
    await inside;
    try {
      if (ordering === "after") { release(); await processing; }
      await db.transaction(async tx => {
        expect(await recheck(tx, agent.id)).toBe(true);
      });
      ready = true;
    } finally { release(); await processing; }
    const signalled = await current(agent.id);
    expect(signalled.lifecycleOperation?.waitingForSignal).not.toBe(true);
    expect(signalled.lifecycleOperation).not.toHaveProperty("retryAt");
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle" });
    expect(runHost.mock.calls.filter(([a]) => a.lifecycleState === "verifying")).toHaveLength(2);
  });

  it("retains a committed recheck when an expired attempt returns its earlier wait", async () => {
    const { agent, work, complete, runHost } = await eventWaitFixture();
    await db.transaction(async tx => { expect(await recheck(tx, agent.id)).toBe(true); });
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    const owner = "expired-verification-owner";
    // Use the store's normal clock input: the real claim is already expired when
    // confirmation commits, without changing timers or waiting two minutes.
    const claimed = await store.claim(agent.id, owner, new Date(Date.now() - 121_000));
    if (!claimed) throw new Error("Expected a real verification claim");
    expect(Date.parse(claimed.lifecycleOperation!.leaseUntil!)).toBeLessThan(Date.now());
    await db.transaction(async tx => { expect(await recheck(tx, agent.id)).toBe(true); });
    const afterConfirmation = await current(agent.id);
    complete();
    expect(await store.defer(claimed, owner, null, new Date(), { waitForSignal: true })).toBe(true);
    const signalled = await current(agent.id);
    expect(signalled.lifecycleOperation).not.toHaveProperty("waitingForSignal");
    expect(afterConfirmation.lifecycleOperation).toMatchObject({ leaseOwner: owner, recheckRequested: true });
    expect(signalled.lifecycleOperation).not.toHaveProperty("leaseOwner");
    expect(signalled.lifecycleOperation).not.toHaveProperty("retryAt");
    expect(await store.pending(100, new Date())).toContain(agent.id);
    await work.process(agent.id);
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle" });
    expect(runHost.mock.calls.filter(([a]) => a.lifecycleState === "verifying")).toHaveLength(2);
  });

  it("rolls back the recheck with its producer and coalesces redundant committed signals", async () => {
    const { agent, work, complete, runHost } = await eventWaitFixture();
    await expect(db.transaction(async tx => {
      expect(await recheck(tx, agent.id)).toBe(true);
      throw new Error("Rollback this producer");
    })).rejects.toThrow("Rollback this producer");
    expect((await current(agent.id)).lifecycleOperation?.waitingForSignal).toBe(true);
    await db.transaction(async tx => {
      expect(await recheck(tx, agent.id)).toBe(true);
      expect(await recheck(tx, agent.id)).toBe(true);
    });
    complete(); await work.process(agent.id);
    const calls = runHost.mock.calls.length;
    await work.process(agent.id);
    expect(runHost).toHaveBeenCalledTimes(calls);
    expect((await current(agent.id)).lifecycleState).toBe("ready");
  });

  it("finishes a committed recheck on a new owner without a post-commit scheduling call", async () => {
    const { agent, work, driver, complete } = await eventWaitFixture();
    await work.stop();
    await db.transaction(async tx => { expect(await recheck(tx, agent.id)).toBe(true); });
    complete();
    // No process/Retry/wake callback follows the committed producer here.
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(), driver, () => true); workers.push(restarted);
    await restarted.sweep();
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "ready", status: "idle" });
    expect(await restarted.hasPending()).toBe(false);
  });

  it("rechecks a saved wait once at startup and remains parked without recurring startup scans", async () => {
    const { agent, work, driver, runHost } = await eventWaitFixture();
    await work.stop();
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(), driver, () => true); workers.push(restarted);
    const calls = runHost.mock.calls.length;
    expect(await restarted.hasPending()).toBe(true);
    await restarted.sweep();
    expect(runHost).toHaveBeenCalledTimes(calls + 1);
    expect((await current(agent.id)).lifecycleOperation?.waitingForSignal).toBe(true);
    expect(await restarted.hasPending()).toBe(false);
    expect(restarted.nextRunAt()).toBeNull();
    await restarted.sweep();
    expect(runHost).toHaveBeenCalledTimes(calls + 1);
  });

  it("does not rearm a parked wait after a company or version mismatch, pause or required manual repair", async () => {
    const { agent, work } = await eventWaitFixture();
    await db.transaction(async tx => {
      expect(await recheck(tx, agent.id, randomUUID())).toBe(false);
      expect(await recheck(tx, agent.id, companyId, agent.lifecycleVersion - 1)).toBe(false);
    });
    expect((await current(agent.id)).lifecycleOperation).toEqual(agent.lifecycleOperation);
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await work.process(agent.id);
    await db.transaction(async tx => { expect(await recheck(tx, agent.id)).toBe(false); });
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "paused", status: "paused" });
    const manual = await failed();
    await db.transaction(async tx => { expect(await recheck(tx, manual.agent.id)).toBe(false); });
    expect((await current(manual.agent.id)).lifecycleOperation?.retryRequired).toBe(true);
  });

  it("posts a deduplicated system comment on waiting issues when verification pauses permanently, without firing on transient retries", async () => {
    let failureCode: string | null = "harness_probe_timed_out";
    const baseDriver = createLifecycleDriver(db, {} as never);
    const driver = {
      requiredPluginIds: async () => [],
      runPlugin: async () => "complete" as const,
      runHost: vi.fn(async (agent: LifecycleAgent) => {
        if (agent.lifecycleState === "verifying" && failureCode) {
          throw Object.assign(new Error("sk-secret-provider-token-123"), { code: failureCode });
        }
        return "complete" as const;
      }),
      onVerificationPaused: baseDriver.onVerificationPaused,
    };
    const work = configureAgentLifecycle(db, driver); workers.push(work);
    const hired = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Wario Builder",
      adapterType: "process",
      adapterConfig: { command: "missing-command" },
    });

    const [waitingIssue] = await db.insert(issues).values({
      companyId,
      title: "Queued task waiting on Wario Builder",
      status: "todo",
      assigneeAgentId: hired.id,
    }).returning();
    const [doneIssue] = await db.insert(issues).values({
      companyId,
      title: "Already completed issue",
      status: "done",
      assigneeAgentId: hired.id,
    }).returning();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Other company", issuePrefix: `O${otherCompanyId.slice(0, 7)}` });
    const [otherIssue] = await db.insert(issues).values({
      companyId: otherCompanyId,
      title: "Other company issue",
      status: "todo",
    }).returning();

    const [queuedRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: hired.id,
      scopeKind: "issue",
      issueId: waitingIssue!.id,
      status: "queued",
      contextSnapshot: { issueId: waitingIssue!.id },
    }).returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: hired.id,
      scopeKind: "issue",
      issueId: doneIssue!.id,
      status: "queued",
      contextSnapshot: { issueId: doneIssue!.id },
    });
    await db.insert(heartbeatRuns).values({
      companyId: otherCompanyId,
      agentId: hired.id,
      scopeKind: "issue",
      issueId: otherIssue!.id,
      status: "queued",
      contextSnapshot: { issueId: otherIssue!.id },
    });

    // 1. Transient timeout retry must NOT post a comment.
    await work.process(hired.id);
    expect((await current(hired.id)).lifecycleOperation?.retryRequired).toBeUndefined();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id))).toHaveLength(0);

    // 2. Permanent failure (retryRequired: true) posts one safe system comment on the waiting issue.
    failureCode = "harness_auth_failed";
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, hired.id));
    await work.process(hired.id);
    const pausedAgent = await current(hired.id);
    expect(pausedAgent.lifecycleOperation?.retryRequired).toBe(true);

    const commentsAfterPause = await db.select().from(issueComments).where(and(
      eq(issueComments.companyId, companyId),
      eq(issueComments.issueId, waitingIssue!.id),
    ));
    expect(commentsAfterPause).toHaveLength(1);
    expect(commentsAfterPause[0]).toMatchObject({
      authorType: "system",
      authorAgentId: null,
      authorUserId: null,
      presentation: {
        kind: "system_notice",
        tone: "warning",
      },
    });
    expect(commentsAfterPause[0]!.body).toContain("Wario Builder");
    expect(commentsAfterPause[0]!.body).toContain(pausedAgent.lifecycleError!);
    expect(commentsAfterPause[0]!.body).not.toContain("sk-secret-provider-token-123");

    // Records issue.comment_added activity for live UI refresh and auditability.
    const noticeActivities = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, waitingIssue!.id),
      eq(activityLog.action, "issue.comment_added"),
    ));
    expect(noticeActivities).toHaveLength(1);
    expect(noticeActivities[0]).toMatchObject({
      actorType: "system",
      entityType: "issue",
      entityId: waitingIssue!.id,
      details: expect.objectContaining({ commentId: commentsAfterPause[0]!.id, agentId: hired.id }),
    });

    // Queued run and waiting issue stay queued/open so Retry Now can resume them.
    const [runAfterPause] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRun!.id));
    expect(runAfterPause?.status).toBe("queued");
    const [issueAfterPause] = await db.select().from(issues).where(eq(issues.id, waitingIssue!.id));
    expect(issueAfterPause?.status).toBe("todo");

    // Done issue and other-company issue received no comments.
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, doneIssue!.id))).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, otherIssue!.id))).toHaveLength(0);

    // 3. Repeated sweeps and direct replays at the same lifecycleVersion + error do NOT duplicate.
    expect(pausedAgent.lifecycleOperation).not.toHaveProperty("verificationPauseNoticePending");
    expect(pausedAgent.lifecycleOperation).not.toHaveProperty("retryAt");
    await work.sweep();
    await baseDriver.onVerificationPaused?.(pausedAgent);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id))).toHaveLength(1);

    // 4. Retrying and failing with a DIFFERENT error posts the updated guidance once.
    failureCode = "harness_model_unavailable";
    await createAgentLifecycle(db).retry(hired.id);
    await work.process(hired.id);
    const commentsAfterNewError = await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id));
    expect(commentsAfterNewError).toHaveLength(2);
    expect(commentsAfterNewError[1]!.body).toContain("selected model is unavailable");

    // 5. If the agent is repaired before a stale onVerificationPaused call runs, no stale warning is posted.
    const staleSnapshot = await current(hired.id);
    await createAgentLifecycle(db).retry(hired.id);
    await baseDriver.onVerificationPaused?.(staleSnapshot);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id))).toHaveLength(2);
  });

  it("retries failed paused-verification notice delivery without rerunning verification", async () => {
    const baseDriver = createLifecycleDriver(db, {} as never);
    let failNoticeOnce = true;
    const runHost = vi.fn(async (agent: LifecycleAgent) => {
      if (agent.lifecycleState === "verifying") {
        throw Object.assign(new Error("auth failed"), { code: "harness_auth_failed" });
      }
      return "complete" as const;
    });
    const driver = {
      requiredPluginIds: async () => [],
      runPlugin: async () => "complete" as const,
      runHost,
      onVerificationPaused: vi.fn(async (agent: LifecycleAgent) => {
        if (failNoticeOnce) {
          failNoticeOnce = false;
          throw new Error("transient comment write error");
        }
        await baseDriver.onVerificationPaused?.(agent);
      }),
    };
    const work = configureAgentLifecycle(db, driver); workers.push(work);
    const hired = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Retry Notice Agent",
      adapterType: "process",
    });
    const [waitingIssue] = await db.insert(issues).values({
      companyId,
      title: "Waiting on Retry Notice Agent",
      status: "todo",
      assigneeAgentId: hired.id,
    }).returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: hired.id,
      scopeKind: "issue",
      issueId: waitingIssue!.id,
      status: "queued",
    });

    await work.process(hired.id);
    const afterFailedNotice = await current(hired.id);
    expect(afterFailedNotice.lifecycleOperation).toMatchObject({
      retryRequired: true,
      verificationPauseNoticePending: true,
    });
    expect(afterFailedNotice.lifecycleOperation?.retryAt).toBeTruthy();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id))).toHaveLength(0);

    // Expire backoff and sweep: retries only the notice without rerunning runHost.
    const hostCallsBeforeRetry = runHost.mock.calls.length;
    await db.update(agents).set({
      lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'`,
    }).where(eq(agents.id, hired.id));
    await work.sweep();

    expect(runHost).toHaveBeenCalledTimes(hostCallsBeforeRetry);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, waitingIssue!.id))).toHaveLength(1);
    const settled = await current(hired.id);
    expect(settled.lifecycleOperation).toMatchObject({ retryRequired: true });
    expect(settled.lifecycleOperation).not.toHaveProperty("verificationPauseNoticePending");
    expect(settled.lifecycleOperation).not.toHaveProperty("retryAt");
  });

  it("honors recheckRequested when clearing a leased paused-verification notice", async () => {
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Retry during notice",
      status: "paused",
      lifecycleState: "verifying",
      lifecycleHolds: [],
      lifecycleRequiredPluginIds: [],
      lifecycleError: "Old paused verification error",
      lifecycleOperation: {
        id: randomUUID(),
        hostComplete: false,
        completedPluginIds: [],
        attempts: 1,
        retryRequired: true,
        verificationPauseNoticePending: true,
      },
    }).returning();
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    const owner = "notice-retry-owner";
    const claimed = await store.claim(agent!.id, owner, new Date());
    expect(claimed).not.toBeNull();

    // Retry Now arrives while the worker holds the lease to retry the notice.
    await createAgentLifecycle(db).retry(agent!.id);
    expect((await current(agent!.id)).lifecycleOperation?.recheckRequested).toBe(true);

    // Clearing the notice honors recheckRequested and unparks the agent for immediate re-verification.
    expect(await store.clearVerificationPauseNotice!(claimed!, owner)).toBe(true);
    const unparked = await current(agent!.id);
    expect(unparked.lifecycleError).toBeNull();
    expect(unparked.lifecycleOperation).not.toHaveProperty("retryRequired");
    expect(unparked.lifecycleOperation).not.toHaveProperty("verificationPauseNoticePending");
    expect(unparked.lifecycleOperation).not.toHaveProperty("recheckRequested");
    expect(unparked.lifecycleOperation).not.toHaveProperty("leaseOwner");
    expect(await store.claim(agent!.id, "next-owner", new Date())).not.toBeNull();
  });
});
