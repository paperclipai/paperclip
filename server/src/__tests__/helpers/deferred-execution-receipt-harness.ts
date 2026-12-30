import { randomUUID } from "node:crypto";
import { setTimeout as realTimeout, clearTimeout as clearRealTimeout } from "node:timers";
import { setImmediate as immediate } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../../services/agent-lifecycle.js";
import { budgetService, flushBudgetEvaluationWork } from "../../services/budgets.js";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { issueService } from "../../services/issues.js";
import { idleWorkSnapshot } from "../../services/task-admission.js";
import { requestTaskRetry } from "../../services/task-retry.js";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";
import { resetTables } from "./reset-tables.js";

// Vitest's waitFor advances fake time on every poll. Keep PostgreSQL leases
// and actual child processes on wall time until an explicit idle deadline step.
export function waitForReal(assertion: () => unknown | Promise<unknown>, { timeout = 1000 } = {}) {
  return new Promise<void>((resolve, reject) => {
    let settled = false, expired = false, attempting = false, lastError: unknown;
    let retry: ReturnType<typeof realTimeout> | undefined;
    const deadline = realTimeout(() => {
      expired = true;
      if (!attempting) finish(lastError ?? new Error("Expectation did not complete before its deadline"));
    }, timeout);
    function finish(error?: unknown) {
      if (settled) return;
      settled = true; clearRealTimeout(deadline); if (retry) clearRealTimeout(retry);
      if (error) reject(error); else resolve();
    }
    async function attempt() {
      attempting = true;
      try { await assertion(); attempting = false; finish(); }
      catch (error) {
        attempting = false; lastError = error;
        if (expired) finish(error); else if (!settled) retry = realTimeout(attempt, 50);
      }
    }
    void attempt();
  });
}

export function setupDeferredReceiptSuite() {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let coordinator!: ReturnType<typeof createDeliveryWorkCoordinator>;
  let drain = false;
  const errors: unknown[] = [];
  const errorTimes: number[] = [];
  const statements: string[] = [];
  const passes = new Set<Promise<unknown>>();
  const extraStops: Array<() => Promise<void>> = [];
  const lifecycleWorkers = new Set<ReturnType<typeof configureAgentLifecycle>>();

  function createCoordinator() {
    const worker = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => !drain,
      canReconcile: () => true,
      onError: (error) => { errors.push(error); errorTimes.push(Date.now()); },
    });
    const register = worker.register.bind(worker);
    worker.register = (queue, task) => register(queue, {
      ...task,
      run: (signal) => {
        const pass = Promise.resolve(task.run(signal));
        passes.add(pass);
        void pass.then(() => passes.delete(pass), () => passes.delete(pass));
        return pass;
      },
    });
    return worker;
  }

  beforeAll(async () => {
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_DEFERRED_RECEIPT_TEST_DATABASE_URL");
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("deferred-receipts-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query) => { statements.push(query); };
    await Promise.all(Array.from({ length: 6 }, () => db.execute(sql`select pg_sleep(0.01)`)));
  });

  beforeEach(async () => {
    await resetTables(db, "companies");
    drain = false;
    errors.length = 0;
    errorTimes.length = 0;
    // Install one clock before any worker arms a timer. It follows wall time
    // during actual process execution; accelerated steps only settle idle work.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    heartbeat = heartbeatService(db);
    coordinator = createCoordinator();
  });

  afterEach(async () => {
    await coordinator.stop();
    await heartbeat.drainActiveRunExecutions();
    for (const stop of extraStops.splice(0)) await stop();
    await Promise.all([...lifecycleWorkers].map((worker) => worker.stop()));
    lifecycleWorkers.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(errors).toEqual([]);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function fixture() {
    const companyId = randomUUID(), actorId = "deferred-receipt-user";
    await db.insert(authUsers).values({
      id: actorId, name: "Receipt operator", email: `${actorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companies).values({
      id: companyId, name: "Deferred dispatch", issuePrefix: `DE${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: actorId, requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId, principalId: actorId, principalType: "user", status: "active", membershipRole: "owner",
    });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Receipt process", adapterType: "process", status: "idle",
      adapterConfig: { command: process.execPath, args: ["-e", "console.log('receipt-proof')"], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId, title: "Resume saved task", status: "todo", assigneeAgentId: agent.id,
    }).returning();
    const [source] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, issueId: issue.id,
      status: "failed", finishedAt: new Date(), responsibleUserId: actorId, errorCode: "process_failed",
      contextSnapshot: { issueId: issue.id }, resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    }).returning();
    return { companyId, agent, issue, source, actorId };
  }

  async function quiet() {
    await Promise.allSettled([...passes]);
    await heartbeat.drainActiveRunExecutions();
    await waitForReal(async () => {
      if (vi.isFakeTimers()) {
        // Fake-clock cases have no live execution. Settle finite cleanup
        // deadlines explicitly instead of advancing at waitFor's wall speed.
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.allSettled([...passes]);
        await immediate();
      }
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(idleWorkSnapshot().active).toBe(0);
    }, { timeout: 40_000 });
    const reads = vi.spyOn(db, "select"), executes = vi.spyOn(db, "execute");
    const selected = reads.mock.calls.length, executed = executes.mock.calls.length;
    const count = statements.length;
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(statements).toHaveLength(count);
    expect(reads).toHaveBeenCalledTimes(selected);
    expect(executes).toHaveBeenCalledTimes(executed);
  }

  async function finish(issueId: string) {
    await issueService(db).update(issueId, { status: "done" });
    await waitForReal(async () => {
      await Promise.allSettled([...passes]);
      await heartbeat.drainActiveRunExecutions();
      expect(await db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.status} in ('queued', 'running')`)).toHaveLength(0);
    }, { timeout: 15_000 });
    const saved = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "scheduled_retry"));
    if (saved.length) {
      const due = Math.max(...saved.map((run) => run.scheduledRetryAt!.getTime()));
      while (Date.now() <= due) {
        await vi.advanceTimersByTimeAsync(Math.min(500, due - Date.now() + 1));
        await Promise.allSettled([...passes]);
        await immediate();
      }
    }
    await waitForReal(async () => {
      // A committed cancellation may be coalesced behind an already-armed
      // worker deadline. Follow that deadline rather than a guessed 500ms step.
      const next = coordinator.nextWakeAt();
      await vi.advanceTimersByTimeAsync(next === null ? 500 : Math.max(1, next - Date.now()));
      await Promise.allSettled([...passes]);
      await immediate();
      await heartbeat.drainActiveRunExecutions();
      const remaining = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "scheduled_retry"));
      expect(remaining, JSON.stringify({
        next: coordinator.nextWakeAt(),
        at: Date.now(),
        runs: remaining.map((run) => ({ id: run.id, at: run.scheduledRetryAt, error: run.errorCode })),
      })).toHaveLength(0);
    });
  }

  async function blockedRetry(gate: "budget" | "project budget" | "paused agent", conversation = false) {
    const f = await fixture(), lifecycle = createAgentLifecycle(db), budgets = budgetService(db);
    if (conversation) {
      await db.update(issues).set({
        status: "in_review", conversationAgentId: f.agent.id,
        conversationUserId: f.actorId, conversationState: "waiting",
      }).where(eq(issues.id, f.issue.id));
    }
    // Host lifecycle completion is controlled; all state, admission and the
    // eventual process adapter execution use their production implementations.
    const lifecycleWorker = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [],
      runHost: async () => "complete",
      runPlugin: async () => "complete",
    });
    lifecycleWorkers.add(lifecycleWorker);
    const projectId = gate === "project budget" ? randomUUID() : null;
    if (projectId) {
      await db.insert(projects).values({ id: projectId, companyId: f.companyId, name: "Retry budget project" });
      await db.update(issues).set({ projectId }).where(eq(issues.id, f.issue.id));
    }
    const policy = {
      scopeType: projectId ? "project" as const : "agent" as const,
      scopeId: projectId ?? f.agent.id,
      amount: 100,
      metric: "billed_cents" as const,
      windowKind: "lifetime" as const,
      hardStopEnabled: true,
      notifyEnabled: false,
    };
    if (gate !== "paused agent") {
      await db.insert(costEvents).values({
        companyId: f.companyId, agentId: f.agent.id, projectId,
        provider: "test", model: "receipt-proof", costCents: 200, occurredAt: new Date(),
      });
      await budgets.upsertPolicy(f.companyId, policy, f.actorId);
      await flushBudgetEvaluationWork(db, { companyId: f.companyId });
    } else {
      await lifecycle.pauseAgent(f.agent.id);
    }
    await lifecycleWorker.process(f.agent.id);
    await heartbeat.registerDeferredReceiptWork(coordinator, () => !drain).ready;
    await heartbeat.registerRunDispatchWork(coordinator, () => !drain).ready;
    await heartbeat.registerScheduledRetryCancellationWork(coordinator, () => !drain).ready;
    const request = await requestTaskRetry({
      db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID(),
    });
    expect(request.accepted).toBe(true);
    const read = async () => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!)))[0];
    await waitForReal(async () => expect((await read()).payload?.executionWait).toMatchObject({
      reason: gate !== "paused agent" ? "budget.blocked" : "agent.not_invokable",
    }), { timeout: 10_000 });
    const refusals: unknown[] = [];
    await heartbeat.resumeExecutionWaitComments({
      companyId: f.companyId, requestId: request.requestId!, onError: (error) => refusals.push(error),
    });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toBeInstanceOf(HttpError);
    expect(refusals[0]).toMatchObject({
      status: 409,
      details: gate !== "paused agent" ? { scopeType: policy.scopeType, scopeId: policy.scopeId } : { status: "paused", reason: "paused" },
    });
    return { f, lifecycle, budgets, policy, lifecycleWorker, request, read };
  }

  return {
    get db() { return db; },
    get heartbeat() { return heartbeat; },
    set heartbeat(value: ReturnType<typeof heartbeatService>) { heartbeat = value; },
    get coordinator() { return coordinator; },
    set coordinator(value: ReturnType<typeof createDeliveryWorkCoordinator>) { coordinator = value; },
    get drain() { return drain; },
    set drain(value: boolean) { drain = value; },
    errors,
    errorTimes,
    statements,
    passes,
    extraStops,
    lifecycleWorkers,
    createCoordinator,
    fixture,
    quiet,
    finish,
    blockedRetry,
  };
}
