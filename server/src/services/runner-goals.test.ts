import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentSessionGoalActions,
  agentTaskSessions,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";

import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { captureClientQueries } from "../__tests__/helpers/query-plan.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import {
  applyRunnerGoalPrpEvent,
  isRunnerGoalActionCompleted,
  blockRunnerGoalRecovery,
  failRunnerGoalAction,
  RunnerGoalConflictError,
  runnerGoalService,
} from "./runner-goals.js";

import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RUNNER_GOALS_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

/**
 * Wraps a database so that the first awaited `select` whose SQL reads
 * `heartbeat_runs` rejects with `failure` before it reaches Postgres. Drizzle
 * reported this shape in production when postgres.js wrote a query to a pooled
 * socket that the server or a proxy had already closed (`write EPIPE`).
 */
function failFirstHeartbeatRunRead(db: ReturnType<typeof createDb>, failure: () => Error) {
  const state = { failures: 0, armed: true };
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop, inner) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "then") {
        return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          const text = (inner as unknown as { toSQL(): { sql: string } }).toSQL().sql;
          if (state.armed && text.includes('from "heartbeat_runs"')) {
            state.armed = false;
            state.failures += 1;
            return Promise.reject(failure()).then(resolve, reject);
          }
          return (value as (...args: unknown[]) => unknown).call(inner, resolve, reject);
        };
      }
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(inner, args);
        return result && typeof result === "object" ? wrap(result) : result;
      };
    },
  });
  const proxied = new Proxy(db, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop, inner) as unknown;
      if (prop === "select" && typeof value === "function") {
        return (...args: unknown[]) => wrap((value as (...a: unknown[]) => object).apply(inner, args));
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(inner) : value;
    },
  });
  return { db: proxied, state };
}

function brokenPooledSocketFailure(): Error {
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
  return new Error('Failed query: select "id" from "heartbeat_runs"', { cause: epipe });
}

describeEmbeddedPostgres("runner goal service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-runner-goals-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(agentSessionGoalActions);
    await db.delete(agentTaskSessions);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Goal Test Company",
      issuePrefix: `G${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Goal Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `G-${Math.floor(Math.random() * 1_000_000)}`,
      title: "Pursue a durable goal",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    return { companyId, agentId, issueId };
  }

  it.each(["codex_local", "claude_local"])("does not convert %s into another execution path for goals", async (adapterType) => {
    const binding = await seed();
    await db.update(agents).set({ adapterType, adapterConfig: { engine: "acp", mode: "persistent" } });
    const enqueueOfflineControl = vi.fn(async () => {});
    const service = runnerGoalService(db, { enqueueOfflineControl });
    const projection = await service.projection(binding.companyId, binding.issueId);
    expect(projection?.capability).toMatchObject({
      availability: "unsupported",
      reasonCode: "direct_adapter_goal_controller_unavailable",
      actions: [],
    });
    await expect(service.act(binding.companyId, binding.issueId, {
      requestId: randomUUID(), agentId: binding.agentId, expectedRevision: 0,
      action: "create", objective: "Never start an ordinary prompt",
    })).rejects.toThrow();
    expect(enqueueOfflineControl).not.toHaveBeenCalled();
    expect(await db.select().from(agentSessionGoalActions)).toHaveLength(0);
  });

  it("revisions failed goal starts and ignores repeated failure delivery", async () => {
    const binding = await seed();
    const service = runnerGoalService(db, {
      dispatchLiveControl: () => ({ runId: "run-live", completion: Promise.resolve() }),
      queueLiveCommand: () => null,
    });
    const requestId = randomUUID();
    const accepted = await service.act(binding.companyId, binding.issueId, {
      requestId,
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Observe a failed start",
    });
    const failed = await failRunnerGoalAction(db, {
      ...binding, adapterType: "paperclip_runner",
    }, requestId, "provider_start_failed");
    expect(failed?.pendingAction).toBeNull();
    expect(failed?.revision).toBe(accepted.projection.revision + 1);
    expect(await failRunnerGoalAction(db, {
      ...binding, adapterType: "paperclip_runner",
    }, requestId, "duplicate_failure")).toBeNull();
    expect((await service.projection(binding.companyId, binding.issueId))?.revision).toBe(failed?.revision);
  });

  it("enforces revisions, correlates acknowledgements, and fences cleared goals", async () => {
    const binding = await seed();
    const service = runnerGoalService(db, {
      dispatchLiveControl: (_binding, control) => ({
        runId: "run-live",
        completion: Promise.resolve().then(() => undefined),
      }),
      queueLiveCommand: () => null,
    });
    const requestId = randomUUID();
    const accepted = await service.act(binding.companyId, binding.issueId, {
      requestId,
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Finish the goal across turns",
      tokenBudget: 2_000,
    });
    expect(accepted.status).toBe("accepted");
    expect(accepted.projection.pendingAction).toBe("starting");
    expect(await isRunnerGoalActionCompleted(db, binding, requestId)).toBe(false);

    const repeated = await service.act(binding.companyId, binding.issueId, {
      requestId,
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Finish the goal across turns",
      tokenBudget: 2_000,
    });
    expect(repeated.status).toBe("pending");

    await expect(service.act(binding.companyId, binding.issueId, {
      requestId,
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Reuse the key for different work",
      tokenBudget: 2_000,
    })).rejects.toMatchObject({
      code: "idempotency_key_conflict",
      projection: { revision: 1 },
    });

    await expect(service.act(binding.companyId, binding.issueId, {
      requestId: randomUUID(),
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "A stale change",
    })).rejects.toBeInstanceOf(RunnerGoalConflictError);

    await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.capabilities.updated",
      sourceSeq: 1,
      payload: {
        sessionGoals: {
          availability: "available",
          actions: ["set", "pause", "resume", "clear"],
          autonomousUpdates: true,
          persistentAcrossResume: true,
          maxObjectiveChars: 4_000,
          tokenBudgetControl: true,
          usageReporting: true,
        },
      },
    });
    const updated = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.updated",
      sourceSeq: 2,
      payload: {
        requestId,
        workingNow: true,
        goal: {
          objective: "Finish the goal across turns",
          status: "active",
          tokenBudget: 2_000,
          tokensUsed: 25,
          elapsedSeconds: 3,
          iterations: 1,
          createdAt: "2026-08-28T12:00:00.000Z",
          updatedAt: "2026-08-28T12:00:03.000Z",
          completedAt: null,
        },
      },
    });
    expect(updated).toMatchObject({
      goal: { status: "active", workingNow: true },
      pendingAction: null,
    });
    expect(await isRunnerGoalActionCompleted(db, binding, requestId)).toBe(true);
    expect(await isRunnerGoalActionCompleted(db, { ...binding, issueId: randomUUID() }, requestId)).toBe(false);
    expect(await isRunnerGoalActionCompleted(db, { ...binding, agentId: randomUUID() }, requestId)).toBe(false);
    expect(await isRunnerGoalActionCompleted(db, { ...binding, companyId: randomUUID() }, requestId)).toBe(false);

    const failedClear = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.cleared",
      sourceSeq: 3,
      payload: {
        requestId: randomUUID(),
        error: "provider temporarily rejected clear",
        goal: null,
        sessionGoals: {
          availability: "available",
          actions: ["set", "pause", "resume", "clear"],
          autonomousUpdates: true,
          persistentAcrossResume: true,
          maxObjectiveChars: 4_000,
          tokenBudgetControl: true,
          usageReporting: true,
        },
      },
    });
    expect(failedClear).toBeNull();
    const afterFailedClear = await service.projection(
      binding.companyId,
      binding.issueId,
      binding.agentId,
    );
    expect(afterFailedClear).toMatchObject({
      goal: { objective: "Finish the goal across turns", status: "active" },
    });

    const clearRequestId = randomUUID();
    const clearAccepted = await service.act(binding.companyId, binding.issueId, {
      requestId: clearRequestId,
      agentId: binding.agentId,
      expectedRevision: afterFailedClear!.revision,
      action: "clear",
    });
    expect(clearAccepted.projection.pendingAction).toBe("clearing");
    const cleared = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.cleared",
      sourceSeq: 4,
      payload: { requestId: clearRequestId, goal: null, workingNow: false },
    });
    expect(cleared).toMatchObject({ goal: null, pendingAction: null });

    const stale = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.updated",
      sourceSeq: 3,
      payload: {
        goal: { objective: "Stale resurrection", status: "active" },
      },
    });
    expect(stale).toBeNull();
    await expect(service.projection(binding.companyId, binding.issueId, binding.agentId))
      .resolves.toMatchObject({ goal: null });
  });

  it("accepts a reset source sequence from a successor run of the same durable runner", async () => {
    const binding = await seed();
    const runnerId = randomUUID();
    const nativeSessionId = randomUUID();
    const priorRunId = randomUUID();
    const nextRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: priorRunId, companyId: binding.companyId, agentId: binding.agentId, nativeIssueId: binding.issueId, status: "succeeded", invocationSource: "on_demand", runnerInstanceId: runnerId, nativeSessionId },
      { id: nextRunId, companyId: binding.companyId, agentId: binding.agentId, nativeIssueId: binding.issueId, status: "running", invocationSource: "on_demand", runnerInstanceId: runnerId, nativeSessionId },
    ]);
    const first = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.updated",
      sourceInstanceId: runnerId,
      sourceRunId: priorRunId,
      sourceSeq: 9,
      payload: {
        goal: {
          objective: "First heartbeat objective",
          status: "complete",
        },
      },
    });
    expect(first).toMatchObject({ goal: { status: "complete" } });
    await expect(applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.snapshot",
      sourceInstanceId: runnerId,
      sourceRunId: priorRunId,
      sourceSeq: 10,
      payload: { goal: null },
    })).resolves.toBeNull();
    await expect(runnerGoalService(db).projection(
      binding.companyId,
      binding.issueId,
      binding.agentId,
    )).resolves.toMatchObject({ revision: 1, goal: { status: "complete" } });

    const successorEvent = {
      eventType: "session.goal.updated",
      sourceInstanceId: runnerId,
      sourceRunId: nextRunId,
      sourceSeq: 1,
      payload: {
        goal: {
          objective: "Successor heartbeat objective",
          status: "active",
        },
      },
    };
    const eventBinding = { ...binding, adapterType: "paperclip_runner" };
    // Merely changing the source namespace is not proof of succession.
    for (const invalidOwner of [
      { nativeSessionId: randomUUID() },
      { nativeIssueId: randomUUID() },
      { runnerInstanceId: randomUUID() },
      { status: "succeeded" },
    ]) {
      // Corrupt a historical binding to verify the reader's independent guard.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.update(heartbeatRuns).set(invalidOwner).where(eq(heartbeatRuns.id, nextRunId));
      });
      await expect(applyRunnerGoalPrpEvent(db, eventBinding, successorEvent)).resolves.toBeNull();
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.update(heartbeatRuns).set({ nativeSessionId, nativeIssueId: binding.issueId, runnerInstanceId: runnerId, status: "running" })
          .where(eq(heartbeatRuns.id, nextRunId));
      });
    }
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, priorRunId));
    await expect(applyRunnerGoalPrpEvent(db, eventBinding, successorEvent)).resolves.toBeNull();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, priorRunId));
    const successor = await applyRunnerGoalPrpEvent(db, eventBinding, successorEvent);
    expect(successor).toMatchObject({
      goal: { objective: "Successor heartbeat objective", status: "active" },
    });

    const duplicate = await applyRunnerGoalPrpEvent(db, {
      ...binding,
      adapterType: "paperclip_runner",
    }, {
      eventType: "session.goal.cleared",
      sourceInstanceId: runnerId,
      sourceRunId: nextRunId,
      sourceSeq: 1,
      payload: { goal: null },
    });
    expect(duplicate).toBeNull();
    const delayed = (eventType: string, sourceSeq: number) => ({
      eventType, sourceInstanceId: runnerId, sourceRunId: priorRunId, sourceSeq,
      payload: { goal: { objective: "Stale predecessor", status: "active" } },
    });
    // The predecessor cannot erase the successor's active goal.
    await expect(applyRunnerGoalPrpEvent(db, eventBinding, delayed("session.goal.cleared", 100))).resolves.toBeNull();
    await expect(runnerGoalService(db).projection(binding.companyId, binding.issueId)).resolves.toMatchObject({
      revision: 2, goal: { objective: "Successor heartbeat objective" },
    });
    await applyRunnerGoalPrpEvent(db, eventBinding, {
      eventType: "session.goal.cleared", sourceInstanceId: runnerId, sourceRunId: nextRunId, sourceSeq: 2, payload: { goal: null },
    });
    // Nor can it resurrect the cleared goal, even once the successor settles.
    await db.update(heartbeatRuns).set({ status: "succeeded" });
    await expect(applyRunnerGoalPrpEvent(db, eventBinding, delayed("session.goal.updated", 101))).resolves.toBeNull();
    await expect(applyRunnerGoalPrpEvent(db, eventBinding, {
      eventType: "session.goal.updated", sourceSeq: 102, payload: delayed("", 0).payload,
    })).resolves.toBeNull();
    await expect(runnerGoalService(db).projection(binding.companyId, binding.issueId)).resolves.toMatchObject({ revision: 3, goal: null });
    const [session] = await db.select().from(agentTaskSessions);
    expect(session).toMatchObject({ goalSourceId: `${runnerId}:${nextRunId}`, goalSourceCursor: 2 });
  });

  it.each(["current", "current_complete", "not_current", "reassigned", "blocked", "prior_running", "next_finished", "foreign_runner", "missing_session", "unfinished_goal", "unreadable_goal", "conversation_reset"] as const)("fences a fresh goal source by current execution authority (%s)", async kind => {
    const binding = await seed(), priorRunId = randomUUID(), nextRunId = randomUUID();
    const priorRunnerId = randomUUID(), nextRunnerId = randomUUID();
    const priorSessionId = randomUUID(), nextSessionId = randomUUID();
    const eventBinding = { ...binding, adapterType: "paperclip_runner" };
    await db.insert(heartbeatRuns).values([
      { id: priorRunId, ...binding, nativeIssueId: binding.issueId, runtimeMode: "native", status: "failed",
        runnerInstanceId: priorRunnerId, nativeSessionId: priorSessionId },
      { id: nextRunId, ...binding, nativeIssueId: binding.issueId, runtimeMode: "native", status: "running",
        runnerInstanceId: nextRunnerId, nativeSessionId: nextSessionId },
    ]);
    await db.update(issues).set({ executionRunId: nextRunId }).where(eq(issues.id, binding.issueId));
    const priorEvent = { eventType: "session.goal.updated", sourceInstanceId: priorRunnerId,
      sourceRunId: priorRunId, sourceSeq: 20,
      payload: { goal: { objective: "Retained goal", status: kind === "current_complete" ? "complete" : "active" } } };
    await applyRunnerGoalPrpEvent(db, eventBinding, priorEvent);
    if (kind !== "unfinished_goal" && kind !== "current_complete") await applyRunnerGoalPrpEvent(db, eventBinding, {
      ...priorEvent, eventType: "session.goal.cleared", sourceSeq: 21, payload: { goal: null },
    });
    if (kind === "not_current") await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, binding.issueId));
    if (kind === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, binding.issueId));
    if (kind === "blocked") await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, binding.issueId));
    if (kind === "prior_running") await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, priorRunId));
    if (kind === "next_finished") await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, nextRunId));
    if (kind === "foreign_runner") await db.update(heartbeatRuns).set({ runnerInstanceId: randomUUID() }).where(eq(heartbeatRuns.id, nextRunId));
    if (kind === "missing_session") await db.update(heartbeatRuns).set({ nativeSessionId: null }).where(eq(heartbeatRuns.id, nextRunId));
    if (kind === "unreadable_goal") await db.update(agentTaskSessions).set({ goalJson: { legacy: "unknown" } }).where(eq(agentTaskSessions.taskKey, binding.issueId));
    if (kind === "conversation_reset") await db.update(issues).set({ conversationAgentId: binding.agentId,
      conversationUserId: "goal-reset-user", conversationState: "active", conversationSessionGeneration: 2,
    }).where(eq(issues.id, binding.issueId));
    const nextEvent = { eventType: "session.goal.updated", sourceInstanceId: nextRunnerId,
      sourceRunId: nextRunId, sourceSeq: 1,
      payload: { goal: { objective: "Current fresh session", status: "active" } } };
    const changed = await applyRunnerGoalPrpEvent(db, eventBinding, nextEvent);
    const [session] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.taskKey, binding.issueId));
    if (kind !== "current" && kind !== "current_complete") {
      expect(changed).toBeNull();
      expect(session.goalSourceId).toBe(`${priorRunnerId}:${priorRunId}`);
      expect(session.goalSourceCursor).toBe(kind === "unfinished_goal" ? 20 : 21);
      return;
    }
    expect(changed?.goal).toMatchObject({ objective: "Current fresh session", status: "active" });
    expect(session).toMatchObject({ goalSourceId: `${nextRunnerId}:${nextRunId}`, goalSourceCursor: 1 });
    await applyRunnerGoalPrpEvent(db, eventBinding, { ...nextEvent, eventType: "session.goal.cleared",
      sourceSeq: 2, payload: { goal: null } });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, nextRunId));
    for (const stale of [{ ...priorEvent, sourceSeq: 1_000 }, nextEvent,
      { eventType: "session.goal.updated", sourceSeq: 2_000, payload: priorEvent.payload }]) {
      expect(await applyRunnerGoalPrpEvent(db, eventBinding, stale)).toBeNull();
    }
    expect(await runnerGoalService(db).projection(binding.companyId, binding.issueId)).toMatchObject({ goal: null });
    expect(await db.select().from(agentSessionGoalActions)).toHaveLength(0);
  });

  it("keeps a missing resumed goal blocked across restored empty snapshots", async () => {
    const binding = await seed();
    const eventBinding = { ...binding, adapterType: "paperclip_runner" };
    await applyRunnerGoalPrpEvent(db, eventBinding, {
      eventType: "session.goal.updated",
      sourceSeq: 1,
      payload: {
        goal: {
          objective: "Recover the durable provider goal",
          status: "active",
        },
      },
    });

    const blocked = await applyRunnerGoalPrpEvent(db, eventBinding, {
      eventType: "session.goal.snapshot",
      sourceSeq: 2,
      payload: { goal: null },
    });
    expect(blocked).toMatchObject({
      revision: 2,
      goal: {
        objective: "Recover the durable provider goal",
        status: "blocked",
        lastReason: "provider_session_goal_missing_after_resume",
      },
    });

    await expect(applyRunnerGoalPrpEvent(db, eventBinding, {
      eventType: "session.goal.snapshot",
      sourceSeq: 3,
      payload: { goal: null },
    })).resolves.toBeNull();
    const [session] = await db.select({
      revision: agentTaskSessions.goalRevision,
      sourceCursor: agentTaskSessions.goalSourceCursor,
      desiredState: agentTaskSessions.goalDesiredState,
      goal: agentTaskSessions.goalJson,
    }).from(agentTaskSessions);
    expect(session).toMatchObject({
      revision: 2,
      sourceCursor: 3,
      desiredState: "paused",
      goal: {
        objective: "Recover the durable provider goal",
        status: "blocked",
        lastReason: "provider_session_goal_missing_after_resume",
      },
    });
  });

  it("projects committed capability and goal events exactly once across duplicate delivery", async () => {
    const binding = await seed();
    const eventBinding = {
      ...binding,
      adapterType: "paperclip_runner",
    };
    const source = {
      sourceInstanceId: "native-runner",
      sourceRunId: "goal-heartbeat",
    };
    const capabilityEvent = {
      ...source,
      eventType: "session.capabilities.updated",
      sourceSeq: 1,
      payload: {
        sessionGoals: {
          availability: "available",
          actions: ["set", "pause", "resume", "clear"],
          autonomousUpdates: true,
          persistentAcrossResume: true,
          maxObjectiveChars: 4_000,
          tokenBudgetControl: true,
          usageReporting: true,
        },
      },
    };
    const goalEvent = {
      ...source,
      eventType: "session.goal.updated",
      sourceSeq: 2,
      payload: {
        workingNow: true,
        goal: {
          objective: "Project the durable provider goal",
          status: "active",
          tokenBudget: 4_000,
          tokensUsed: 50,
          elapsedSeconds: 2,
          iterations: 1,
        },
      },
    };

    const capability = await applyRunnerGoalPrpEvent(db, eventBinding, capabilityEvent);
    expect(capability).toMatchObject({
      capability: { availability: "available", verified: true },
      revision: 1,
    });
    await expect(
      applyRunnerGoalPrpEvent(db, eventBinding, capabilityEvent),
    ).resolves.toBeNull();

    const goal = await applyRunnerGoalPrpEvent(db, eventBinding, goalEvent);
    expect(goal).toMatchObject({
      goal: {
        objective: "Project the durable provider goal",
        status: "active",
        workingNow: true,
      },
      revision: 2,
    });
    await expect(
      applyRunnerGoalPrpEvent(db, eventBinding, goalEvent),
    ).resolves.toBeNull();
    await expect(
      applyRunnerGoalPrpEvent(db, eventBinding, {
        ...goalEvent,
        sourceSeq: 3,
      }),
    ).resolves.toBeNull();

    const [session] = await db.select({
      revision: agentTaskSessions.goalRevision,
      sourceCursor: agentTaskSessions.goalSourceCursor,
      capability: agentTaskSessions.goalCapabilityJson,
      goal: agentTaskSessions.goalJson,
    }).from(agentTaskSessions);
    expect(session).toMatchObject({
      revision: 2,
      sourceCursor: 3,
      capability: { availability: "available" },
      goal: {
        objective: "Project the durable provider goal",
        status: "active",
        workingNow: true,
      },
    });
  });

  it("blocks an unrecoverable active goal with a stable resumable reason", async () => {
    const binding = await seed();
    await applyRunnerGoalPrpEvent(db, { ...binding, adapterType: "paperclip_runner" }, {
      eventType: "session.goal.updated",
      sourceSeq: 1,
      payload: {
        goal: {
          objective: "Recover this goal after restart",
          status: "active",
          tokensUsed: 10,
          elapsedSeconds: 5,
          iterations: 1,
        },
      },
    });

    const blocked = await blockRunnerGoalRecovery(db, {
      ...binding,
      adapterType: "paperclip_runner",
    });
    expect(blocked).toMatchObject({
      goal: {
        status: "blocked",
        workingNow: false,
        lastReason: "provider_session_goal_recovery_failed",
      },
    });
    const [session] = await db.select({
      desired: agentTaskSessions.goalDesiredState,
    }).from(agentTaskSessions);
    expect(session?.desired).toBe("paused");
  });

  it("routes quiescent goal controls through durable recovery instead of a stale live authority", async () => {
    const binding = await seed();
    let liveDispatches = 0;
    let queuedCommands = 0;
    const offlineControls: string[] = [];
    const service = runnerGoalService(db, {
      dispatchLiveControl: () => {
        liveDispatches += 1;
        return {
          runId: "stale-run",
          completion: Promise.resolve(),
        };
      },
      queueLiveCommand: () => {
        queuedCommands += 1;
        return null;
      },
      enqueueOfflineControl: async ({ requestId }) => {
        offlineControls.push(requestId);
      },
    });
    const requestId = randomUUID();

    const accepted = await service.act(binding.companyId, binding.issueId, {
      requestId,
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Resume this goal through a durable heartbeat",
    });

    expect(accepted.status).toBe("accepted");
    expect(liveDispatches).toBe(0);
    expect(queuedCommands).toBe(0);
    expect(offlineControls).toEqual([requestId]);
    await expect(
      db
        .select({ status: agentSessionGoalActions.status })
        .from(agentSessionGoalActions),
    ).resolves.toEqual([{ status: "pending" }]);
  });

  it("projects runner goals in 2 sequential DB round-trips (3 queries) without SELECT * on agent_task_sessions", async () => {
    const binding = await seed();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: binding.companyId,
      agentId: binding.agentId,
      nativeIssueId: binding.issueId,
      status: "running",
    });
    const service = runnerGoalService(db, {
      enqueueOfflineControl: async () => {},
    });
    await service.act(binding.companyId, binding.issueId, {
      requestId: randomUUID(),
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Verify 2-round-trip projection parity",
    });

    const connStr = external ?? tempDb!.connectionString;
    const planDb = createDb(connStr, { maxConnections: 1 });
    try {
      const planService = runnerGoalService(planDb);
      const captured = await captureClientQueries(planDb, () =>
        planService.projection(binding.companyId, binding.issueId),
      );
      expect(captured.result).toMatchObject({
        issueId: binding.issueId,
        agentId: binding.agentId,
        adapterType: "paperclip_runner",
        activeRunId: runId,
        pendingAction: "starting",
        revision: 1,
      });
      expect(captured.queries).toHaveLength(3);
      expect(captured.queries[0]!.query).toContain('left join "agents"');
      const sessionQuery = captured.queries.find((q) => q.query.includes('from "agent_task_sessions"'));
      expect(sessionQuery).toBeDefined();
      expect(sessionQuery!.query).toContain('from "agent_session_goal_actions"');
      expect(sessionQuery!.query).not.toContain('"session_params_json"');

      // Verify missing issue & missing requested agent parity
      expect(await planService.projection(binding.companyId, randomUUID())).toBeNull();
      const missingAgent = await planService.projection(binding.companyId, binding.issueId, randomUUID());
      expect(missingAgent).toMatchObject({
        issueId: binding.issueId,
        agentId: null,
        capability: { availability: "unsupported", reasonCode: "no_agent_selected" },
      });
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("skips duplicate issue reads with knownIssue and serves GET /issues/:id/runner-goal without full issue or label queries", async () => {
    const binding = await seed();
    const [seededIssue] = await db.select({ identifier: issues.identifier }).from(issues).where(eq(issues.id, binding.issueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: binding.companyId,
      agentId: binding.agentId,
      nativeIssueId: binding.issueId,
      status: "running",
    });
    const service = runnerGoalService(db, { enqueueOfflineControl: async () => {} });
    await service.act(binding.companyId, binding.issueId, {
      requestId: randomUUID(),
      agentId: binding.agentId,
      expectedRevision: 0,
      action: "create",
      objective: "Verify single-round knownIssue projection",
    });

    const connStr = external ?? tempDb!.connectionString;
    const planDb = createDb(connStr, { maxConnections: 1 });
    try {
      const planService = runnerGoalService(planDb);
      const baseline = await planService.projection(binding.companyId, binding.issueId);
      const fastAssigned = await captureClientQueries(planDb, () =>
        planService.projection(binding.companyId, binding.issueId, null, {
          knownIssue: { id: binding.issueId, companyId: binding.companyId, assigneeAgentId: binding.agentId },
        }),
      );
      expect(fastAssigned.result).toEqual(baseline);
      expect(fastAssigned.queries).toHaveLength(2);
      expect(fastAssigned.queries.some((q) => q.query.includes('from "issues"'))).toBe(false);

      const fastUnassigned = await captureClientQueries(planDb, () =>
        planService.projection(binding.companyId, binding.issueId, null, {
          knownIssue: { id: binding.issueId, companyId: binding.companyId, assigneeAgentId: null },
        }),
      );
      expect(fastUnassigned.queries).toHaveLength(0);
      expect(fastUnassigned.result).toMatchObject({
        issueId: binding.issueId,
        agentId: null,
        capability: { availability: "unsupported", reasonCode: "no_agent_selected" },
      });

      await db.insert(companyMemberships).values({
        companyId: binding.companyId,
        principalType: "user",
        principalId: "goal-viewer",
        status: "active",
        membershipRole: "operator",
      });

      const mountApp = (companyId: string, userId = "goal-viewer") => {
        const testApp = express();
        testApp.use(express.json());
        testApp.use((req, _res, next) => {
          (req as any).actor = {
            type: "board",
            source: "session",
            userId,
            companyIds: [companyId],
            memberships: [{ companyId, status: "active", membershipRole: "operator" }],
            isInstanceAdmin: false,
          };
          next();
        });
        testApp.use("/api", issueRoutes(planDb, {} as any, {}));
        testApp.use(errorHandler);
        return testApp;
      };

      const client = mountApp(binding.companyId);
      const issueQueryCounts: number[] = [];
      for (const ref of [binding.issueId, seededIssue!.identifier!]) {
        const routeCaptured = await captureClientQueries(planDb, () =>
          request(client).get(`/api/issues/${ref}/runner-goal`).expect(200),
        );
        expect(routeCaptured.result.body).toEqual(baseline);
        const sqlText = routeCaptured.queries.map((q) => q.query).join("\n");
        expect(sqlText).not.toContain('"issue_labels"');
        expect(sqlText).not.toContain('"description"');
        expect(sqlText).not.toContain('left join "agents"');
        issueQueryCounts.push(routeCaptured.queries.filter((q) => q.query.includes('from "issues"')).length);
      }
      expect(issueQueryCounts[1]).toBe(issueQueryCounts[0]);
      await request(client).get(`/api/issues/${randomUUID()}/runner-goal`).expect(404);
      await request(mountApp(binding.companyId, "no-membership-user")).get(`/api/issues/${seededIssue!.identifier}/runner-goal`).expect(404);
      await request(mountApp(randomUUID())).get(`/api/issues/${seededIssue!.identifier}/runner-goal`).expect(404);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("replays the read-only goal projection after a write to a broken pooled socket", async () => {
    // Sentry PAPERCLIP-BACKEND-BY: the active-run lookup failed with `write EPIPE`.
    const binding = await seed();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: binding.companyId,
      agentId: binding.agentId,
      nativeIssueId: binding.issueId,
      status: "running",
    });
    const baseline = await runnerGoalService(db).projection(binding.companyId, binding.issueId);
    expect(baseline?.activeRunId).toBe(runId);
    const knownIssue = { id: binding.issueId, companyId: binding.companyId, assigneeAgentId: binding.agentId };

    for (const options of [undefined, { knownIssue }]) {
      const faulty = failFirstHeartbeatRunRead(db, brokenPooledSocketFailure);
      const projected = await runnerGoalService(faulty.db as typeof db)
        .projection(binding.companyId, binding.issueId, null, options);
      expect(faulty.state.failures).toBe(1);
      expect(projected).toEqual(baseline);
    }

    const denied = failFirstHeartbeatRunRead(db, () =>
      Object.assign(new Error("permission denied for table heartbeat_runs"), { code: "42501" }));
    await expect(runnerGoalService(denied.db as typeof db).projection(binding.companyId, binding.issueId))
      .rejects.toThrow("permission denied for table heartbeat_runs");
    expect(denied.state.failures).toBe(1);
  });

  it("marks goalStatusChanged true on goal status transitions and false on progress-only updates", async () => {
    const binding = await seed();
    const runnerId = randomUUID();
    const nativeSessionId = randomUUID();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: binding.companyId,
      agentId: binding.agentId,
      nativeIssueId: binding.issueId,
      status: "running",
      invocationSource: "on_demand",
      runnerInstanceId: runnerId,
      nativeSessionId,
    });

    const events: Array<{ goalStatusChanged?: unknown; status?: unknown }> = [];
    const unsubscribe = subscribeAllCompanyLiveEvents((event) => {
      if (event.companyId !== binding.companyId || event.type !== "agent.session.goal.changed") return;
      const payload = event.payload as Record<string, unknown>;
      const goal = payload.goal as Record<string, unknown> | null | undefined;
      events.push({
        goalStatusChanged: payload.goalStatusChanged,
        status: goal?.status ?? null,
      });
    });

    try {
      const eventBinding = { ...binding, adapterType: "paperclip_runner" };
      await applyRunnerGoalPrpEvent(db, eventBinding, {
        eventType: "session.goal.updated",
        sourceInstanceId: runnerId,
        sourceRunId: runId,
        sourceSeq: 1,
        payload: { goal: { objective: "Ship fix", status: "complete", tokensUsed: 100 } },
      });
      await applyRunnerGoalPrpEvent(db, eventBinding, {
        eventType: "session.goal.updated",
        sourceInstanceId: runnerId,
        sourceRunId: runId,
        sourceSeq: 2,
        payload: { goal: { objective: "Ship fix", status: "complete", tokensUsed: 250 } },
      });
      await applyRunnerGoalPrpEvent(db, eventBinding, {
        eventType: "session.goal.updated",
        sourceInstanceId: runnerId,
        sourceRunId: runId,
        sourceSeq: 3,
        payload: { goal: { objective: "Reopen goal", status: "active", tokensUsed: 300 } },
      });
      await blockRunnerGoalRecovery(db, eventBinding);
    } finally {
      unsubscribe();
    }

    expect(events).toEqual([
      { goalStatusChanged: true, status: "complete" },
      { goalStatusChanged: false, status: "complete" },
      { goalStatusChanged: true, status: "active" },
      { goalStatusChanged: true, status: "blocked" },
    ]);
  });
});
