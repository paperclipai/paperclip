import { randomUUID } from "node:crypto";
import net from "node:net";
import { performance } from "node:perf_hooks";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  budgetPolicies,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  fastResponseRequests,
  heartbeatRuns,
  issueCommentReactions,
  issueComments,
  issueTreeHolds,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { automaticRunBrake } from "../services/recovery/automatic-run-brake.js";
import { meterDatabaseStatements, type MeteredStatement } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("chat comment -> direct warm-run dispatch E2E latency and safety", () => {
  let db: ReturnType<typeof createDb>;
  let baseDatabaseUrl: string;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let cleanupDb: (() => Promise<void>) | undefined;
  let initialExperimentalSettings: Awaited<
    ReturnType<ReturnType<typeof instanceSettingsService>["getExperimental"]>
  > | null = null;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    let databaseUrl: string;
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      databaseUrl = externalDatabaseUrl;
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-warm-direct-dispatch-");
      cleanupDb = started.cleanup;
      databaseUrl = started.connectionString;
    }
    baseDatabaseUrl = databaseUrl;
    db = createDb(databaseUrl);
    initialExperimentalSettings = await instanceSettingsService(db).getExperimental();
    meter = meterDatabaseStatements(db, databaseUrl);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      if (initialExperimentalSettings && db) {
        const {
          worktreeRunExecutionActivatedAt: _ignoredActivatedAt,
          worktreeRunExecutionActivationInstanceId: _ignoredActivationInstanceId,
          ...restorableExperimental
        } = initialExperimentalSettings;
        await instanceSettingsService(db).updateExperimental(restorableExperimental);
      }
      if (externalDatabaseUrl && createdCompanyIds.length > 0 && db) {
        await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(fastResponseRequests).where(inArray(fastResponseRequests.companyId, createdCompanyIds));
        await db.delete(issueCommentReactions).where(inArray(issueCommentReactions.companyId, createdCompanyIds));
        await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
        await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
        await db.delete(costEvents).where(inArray(costEvents.companyId, createdCompanyIds));
        await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
        await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
        await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
        await db.delete(budgetPolicies).where(inArray(budgetPolicies.companyId, createdCompanyIds));
        await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(projects).where(inArray(projects.companyId, createdCompanyIds));
        await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
        await db.delete(principalPermissionGrants).where(inArray(principalPermissionGrants.companyId, createdCompanyIds));
        await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
        await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
      }
      if (externalDatabaseUrl && createdUserIds.length > 0 && db) {
        await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
      }
    } finally {
      meter?.uninstall();
      await (db?.$client as unknown as { end?: (opts?: { timeout?: number }) => Promise<void> } | undefined)?.end?.({ timeout: 0 });
      if (cleanupDb) await cleanupDb();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function seedConversationFixture(opts: { maxConcurrentRuns?: number; paused?: boolean } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Warm Direct Dispatch Co",
      issuePrefix: `WDD${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Warm Direct Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "antigravity" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: opts.maxConcurrentRuns ?? 1 } },
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Warm direct chat",
        status: "todo",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "active",
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
      })
      .returning();
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `req-${commentId}`,
      body: "ping warm turn",
    });
    if (opts.paused) {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: issueId,
        mode: "pause",
        status: "active",
        reason: "User paused conversation",
        createdByActorType: "user",
        createdByUserId: userId,
      });
    }
    return { companyId, agentId, issueId, commentId, userId, agent: agent!, issue: issue! };
  }

  it("dispatches a chat comment directly from deliverConversationComments -> enqueueWakeup -> claim -> executeRun with minimal SQL round-trips", async () => {
    const { companyId, agentId, issueId, userId, agent, issue } = await seedConversationFixture();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    deps.issuesSvc.listDependencyReadiness.mockResolvedValue(
      new Map([[issueId, {
        issueId,
        isDependencyReady: true,
        blockerIssueIds: [],
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
        pendingFinalizeBlockerIssueIds: [],
        allBlockersDone: true,
      }]]),
    );
    let executeRunEnteredAt = 0;
    let executedRunId: string | null = null;
    deps.executeRun.mockImplementation(async (runId: string) => {
      executeRunEnteredAt = performance.now();
      executedRunId = runId;
    });

    const queue = createHeartbeatQueue(db, deps);

    const startedAt = performance.now();
    const { result: deliveryStatus, queries } = await captureClientQueries(db, () =>
      deliverConversationComments(db, issue, (targetAgentId, opts) =>
        queue.enqueueWakeup(targetAgentId, opts),
      ),
    );
    const elapsedToExecuteRunMs = executeRunEnteredAt > 0 ? executeRunEnteredAt - startedAt : -1;

    const selectAgentQueries = queries.filter((q) => /select\b[\s\S]*\bfrom\s+"agents"/i.test(q.query));
    const selectFullRunQueries = queries.filter((q) =>
      /select\b[\s\S]*\bfrom\s+"heartbeat_runs"\s+where\s+\("heartbeat_runs"\."id"\s*=\s*\$1\s+and\s+"heartbeat_runs"\."company_id"\s*=\s*\$2\s+and\s+"heartbeat_runs"\."status"\s*=\s*\$3\)/i.test(q.query),
    );

    console.info("[warm-direct-dispatch-perf]", {
      deliveryStatus,
      totalQueries: queries.length,
      elapsedToExecuteRunMs: Number(elapsedToExecuteRunMs.toFixed(2)),
      getAgentCalls: deps.getAgent.mock.calls.length,
      getAgentInvokabilityCalls: deps.getAgentInvokability.mock.calls.length,
      selectAgentQueries: selectAgentQueries.length,
      selectFullRunQueries: selectFullRunQueries.length,
    });

    expect(deliveryStatus).toBe("delivered");
    expect(executedRunId).toBeTruthy();
    expect(deps.executeRun).toHaveBeenCalledTimes(1);
    // Direct handoff from enqueueWakeup -> startNextQueuedRunForAgent skips the
    // redundant Wave 3 full heartbeat_runs row re-SELECT while refreshing agent
    // policy in parallel during the collapsed Wave 1+2 scan.
    expect(selectFullRunQueries).toHaveLength(0);

    // Verify atomic claim & issue execution lock landed in Postgres.
    const [claimedRun] = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, executedRunId!), eq(heartbeatRuns.companyId, companyId)));
    expect(claimedRun?.status).toBe("running");
    expect(claimedRun?.startedAt).toBeInstanceOf(Date);
    expect(claimedRun?.responsibleUserId).toBe(userId);

    const [lockedIssue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    expect(lockedIssue?.executionRunId).toBe(executedRunId);

    // Simulate Turn 1 completing, then measure warm Turn 2 latency on steady-state PG connection.
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, executedRunId!), eq(heartbeatRuns.companyId, companyId)));
    await db
      .update(issues)
      .set({ executionRunId: null, checkoutRunId: null })
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));

    const secondCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: secondCommentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `req-${secondCommentId}`,
      body: "warm turn 2",
    });

    let warmExecuteRunEnteredAt = 0;
    let warmExecutedRunId: string | null = null;
    deps.getAgent.mockClear();
    deps.executeRun.mockClear();
    deps.executeRun.mockImplementation(async (runId: string) => {
      warmExecuteRunEnteredAt = performance.now();
      warmExecutedRunId = runId;
    });

    const warmStartedAt = performance.now();
    const { result: warmStatus, queries: warmQueries } = await captureClientQueries(db, () =>
      deliverConversationComments(db, issue, (targetAgentId, opts) =>
        queue.enqueueWakeup(targetAgentId, opts),
      ),
    );
    const warmElapsedMs = warmExecuteRunEnteredAt > 0 ? warmExecuteRunEnteredAt - warmStartedAt : -1;
    console.info("[warm-direct-dispatch-perf-turn2]", {
      warmStatus,
      totalQueries: warmQueries.length,
      warmElapsedMs: Number(warmElapsedMs.toFixed(2)),
      getAgentCalls: deps.getAgent.mock.calls.length,
    });
    expect(warmStatus).toBe("delivered");
    expect(warmExecutedRunId).toBeTruthy();
    expect(warmQueries.length).toBeLessThanOrEqual(17);
    expect(warmElapsedMs).toBeGreaterThanOrEqual(0);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("respects maxConcurrentRuns when an agent already has a running run", async () => {
    const { companyId, agentId, issueId, userId, agent, issue } = await seedConversationFixture({
      maxConcurrentRuns: 1,
    });
    const otherIssueId = randomUUID();
    const activeRunId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId,
      title: "Other running task",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: userId,
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: otherIssueId,
      invocationSource: "assignment",
      status: "running",
      startedAt: new Date(),
      responsibleUserId: userId,
      contextSnapshot: { issueId: otherIssueId, taskKey: otherIssueId },
    });

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    const queue = createHeartbeatQueue(db, deps);

    const status = await deliverConversationComments(db, issue, (targetAgentId, opts) =>
      queue.enqueueWakeup(targetAgentId, opts),
    );
    expect(status).toBe("delivered");
    expect(deps.executeRun).not.toHaveBeenCalled();

    const queuedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")));
    expect(queuedRuns).toHaveLength(1);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves pause hold durability and refuses non-interaction dispatch when the issue is paused", async () => {
    const { companyId, agentId, issueId, userId, agent } = await seedConversationFixture({ paused: true });
    // Clear conversationAgentId on a standard task to test assignment wake under a pause hold.
    await db
      .update(issues)
      .set({ conversationAgentId: null, conversationUserId: null, conversationState: null })
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    deps.treeControlSvc.getActivePauseHoldGate.mockResolvedValue({
      holdId: randomUUID(),
      issueId,
      rootIssueId: issueId,
      isRoot: true,
      mode: "pause",
      reason: "User paused task",
      releasePolicy: null,
    });
    const queue = createHeartbeatQueue(db, deps);

    const run = await queue.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      requestedByActorType: "system",
      requestedByActorId: userId,
      payload: { issueId },
      contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_assigned" },
    });
    expect(run).toBeNull();
    expect(deps.executeRun).not.toHaveBeenCalled();

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(runs).toHaveLength(0);

    const wakes = await db
      .select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId)));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.reason).toBe("issue_tree_hold_active");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("fails closed if a run is cancelled concurrently after the candidate scan on the directHint path", async () => {
    const { companyId, agentId, issueId, userId, agent } = await seedConversationFixture();
    const runId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      runId,
    });
    const [queuedRun] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        responsibleUserId: userId,
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_commented" },
      })
      .returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    const queue = createHeartbeatQueue(db, deps);

    // Cancel the run AFTER listQueuedRunCandidates has selected it, right as
    // dispatch enters the hintedRun claim path via reserveAutomaticRunStart.
    let reserveCalls = 0;
    const release = vi.fn().mockResolvedValue(undefined);
    const reserveSpy = vi.spyOn(automaticRunBrake, "reserveStart").mockImplementationOnce(async () => {
      reserveCalls += 1;
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled", finishedAt: new Date(), error: "Cancelled concurrently" })
        .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
      return { held: false, release };
    });

    let claimed: Array<typeof heartbeatRuns.$inferSelect>;
    let queries: Array<{ query: string }>;
    try {
      const captured = await captureClientQueries(db, () =>
        queue.startNextQueuedRunForAgent(agentId, false, false, {
          run: queuedRun!,
          agent,
        }),
      );
      claimed = captured.result;
      queries = captured.queries;
    } finally {
      reserveSpy.mockRestore();
    }

    // Confirm dispatch reached the hintedRun path (0 full heartbeat_runs re-SELECTs,
    // reserveStart invoked) and still failed closed once claimQueuedRun rechecked status.
    expect(reserveCalls).toBe(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(
      queries.filter((q) =>
        /select\b[\s\S]*\bfrom\s+"heartbeat_runs"\s+where\s+\("heartbeat_runs"\."id"\s*=\s*\$1\s+and\s+"heartbeat_runs"\."company_id"\s*=\s*\$2\s+and\s+"heartbeat_runs"\."status"\s*=\s*\$3\)/i.test(q.query),
      ),
    ).toHaveLength(0);
    expect(claimed).toEqual([]);
    expect(deps.executeRun).not.toHaveBeenCalled();

    const [issueRow] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    expect(issueRow?.executionRunId).toBeNull();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("refreshes agent daily limits on hinted dispatch so lowered maxDailyRuns is enforced", async () => {
    const { companyId, agentId, issueId, userId, agent } = await seedConversationFixture();
    const runId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      runId,
    });
    const [queuedRun] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        responsibleUserId: userId,
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_commented" },
      })
      .returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    // Simulate maxDailyRuns lowered to 0 after the hint was captured.
    deps.getAgent.mockResolvedValue({
      ...agent,
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1, maxDailyRuns: 0 } },
    });
    const queue = createHeartbeatQueue(db, deps);

    const claimed = await queue.startNextQueuedRunForAgent(agentId, false, false, {
      run: queuedRun!,
      agent,
    });
    expect(claimed).toEqual([]);
    expect(deps.executeRun).not.toHaveBeenCalled();

    const [cancelled] = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
    expect(cancelled).toEqual({ status: "cancelled", errorCode: "heartbeat.daily_run_limit" });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("folds chat-control recovery admission into a single heartbeat_runs UPDATE and overlaps listDependencyReadiness with Batch 1 before recordRunAttempt on automation reopen wakes", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const projectId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Automation Reopen Perf Co",
      issuePrefix: `ARP${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Automation Reopen Project",
      status: "in_progress",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Automation Reopen Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      })
      .returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Reopened task",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      body: "follow-up turn 2",
    });

    const deps = createHeartbeatQueueTestDependencies(db);
    let getAgentCalls = 0;
    let inClaimPhase = false;
    deps.getAgent.mockImplementation(async () => {
      getAgentCalls += 1;
      if (getAgentCalls >= 2) inClaimPhase = true;
      return agent!;
    });
    const events: string[] = [];
    let releaseBudgetCheck!: () => void;
    let releaseReadiness!: () => void;
    const budgetCheckGate = new Promise<void>((resolve) => { releaseBudgetCheck = resolve; });
    const readinessGate = new Promise<void>((resolve) => { releaseReadiness = resolve; });

    deps.budgets.getInvocationBlock.mockImplementation(async () => {
      if (inClaimPhase) {
        events.push("getInvocationBlock:start");
        if (events.includes("listDependencyReadiness:start")) {
          releaseBudgetCheck();
          releaseReadiness();
        }
        await budgetCheckGate;
      }
      return null;
    });
    deps.budgets.recordRunAttempt = vi.fn(async () => {
      events.push("recordRunAttempt:start");
      return { allowed: true as const, block: null };
    });
    deps.issuesSvc.listDependencyReadiness.mockImplementation(async () => {
      if (inClaimPhase) {
        events.push("listDependencyReadiness:start");
        if (events.includes("getInvocationBlock:start")) {
          releaseBudgetCheck();
          releaseReadiness();
        }
        await readinessGate;
      }
      return new Map([[issueId, {
        issueId,
        isDependencyReady: true,
        blockerIssueIds: [],
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
        pendingFinalizeBlockerIssueIds: [],
        allBlockersDone: true,
      }]]);
    });

    deps.options = { beforeChatControlRecoveryCheck: async () => {} };
    const queue = createHeartbeatQueue(db, deps);
    let maxHeartbeatRunsUpdatesPerTx = 0;
    const originalTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, ...rest: unknown[]) =>
      (originalTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>)(
        async (tx) => {
          let txHeartbeatRunsUpdates = 0;
          const origUpdate = tx.update.bind(tx);
          tx.update = ((table: unknown) => {
            if (table === heartbeatRuns) txHeartbeatRunsUpdates += 1;
            return origUpdate(table as never);
          }) as typeof tx.update;
          try {
            return await (fn as (t: typeof db) => Promise<unknown>)(tx);
          } finally {
            maxHeartbeatRunsUpdatesPerTx = Math.max(maxHeartbeatRunsUpdatesPerTx, txHeartbeatRunsUpdates);
          }
        },
        ...rest,
      )) as typeof db.transaction);

    let enqueuedRun: typeof heartbeatRuns.$inferSelect | null;
    let queries: Array<{ query: string }>;
    try {
      const captured = await captureClientQueries(db, () =>
        queue.enqueueWakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_reopened_via_comment",
          requestedByActorType: "user",
          requestedByActorId: userId,
          payload: { issueId, commentId, reopenedFrom: "done", mutation: "comment" },
          contextSnapshot: {
            issueId,
            projectId,
            taskId: issueId,
            commentId,
            wakeCommentId: commentId,
            source: "issue.comment.reopen",
            wakeReason: "issue_reopened_via_comment",
            reopenedFrom: "done",
          },
        }),
      );
      enqueuedRun = captured.result;
      queries = captured.queries;
    } finally {
      txSpy.mockRestore();
    }

    expect(enqueuedRun).toBeTruthy();
    expect(deps.executeRun).toHaveBeenCalledWith(enqueuedRun!.id);
    expect(events).toContain("getInvocationBlock:start");
    expect(events).toContain("recordRunAttempt:start");
    expect(events).toContain("listDependencyReadiness:start");
    expect(maxHeartbeatRunsUpdatesPerTx).toBe(1);
    expect(
      queries.some((q) => /select\s+"id",\s*"project_id",\s*"created_at"\s+from\s+"issues"/i.test(q.query)),
    ).toBe(false);

    const [claimedRun] = await db
      .select({ status: heartbeatRuns.status, runnerProfileJson: heartbeatRuns.runnerProfileJson })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, enqueuedRun!.id), eq(heartbeatRuns.companyId, companyId)));
    expect(claimedRun?.status).toBe("running");
    expect(claimedRun?.runnerProfileJson).toMatchObject({
      adapterDispatch: { adapterType: "paperclip_runner" },
      chatControlRecoveryAdmission: expect.objectContaining({ phase: "required" }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("honors scheduling suppression on hinted dispatch without claiming or executing work", async () => {
    const { companyId, agentId, issueId, userId, agent } = await seedConversationFixture();
    const runId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      runId,
    });
    const [queuedRun] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        responsibleUserId: userId,
        wakeupRequestId: wakeId,
        contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_commented" },
      })
      .returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    deps.getSchedulingSuppression.mockResolvedValue({ suppressed: true, reason: "task_drain" });
    const queue = createHeartbeatQueue(db, deps);

    const claimed = await queue.startNextQueuedRunForAgent(agentId, false, false, {
      run: queuedRun!,
      agent,
    });
    expect(claimed).toEqual([]);
    expect(deps.executeRun).not.toHaveBeenCalled();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  describe("HTTP POST /api/issues/:id/comments -> comment.to_run_created + heartbeat.queue + claim gap RTT budget", () => {
    function decomposePostCommentSerialRtts(
      statements: MeteredStatement[],
      beforeWaits: number,
      attemptStartWaits: number,
    ) {
      const commentInsert = statements.find((entry) =>
        /insert\s+into\s+"issue_comments"/i.test(entry.sql),
      );
      const runInsert = statements.find((entry) =>
        /insert\s+into\s+"heartbeat_runs"/i.test(entry.sql),
      );
      const runClaimUpdate = [...statements]
        .reverse()
        .find((entry) =>
          /update\s+"heartbeat_runs"\s+set[\s\S]*"status"\s*=/i.test(entry.sql),
        );
      if (!commentInsert || !runInsert) {
        throw new Error(
          `Expected issue_comments and heartbeat_runs inserts in statement log; got ${statements.length} statements`,
        );
      }
      const commentWait = commentInsert.waitIndex;
      const runInsertWait = runInsert.waitIndex;
      const runClaimWait = runClaimUpdate ? runClaimUpdate.waitIndex : runInsertWait;
      const commentToRunCreatedRtts = Math.max(0, runInsertWait - commentWait);
      const heartbeatQueueRtts = Math.max(0, runClaimWait - runInsertWait);
      // meterDatabaseStatements accounts for a transaction's COMMIT wait when
      // `begin` opens; include that 1 COMMIT wire RTT explicitly when the
      // claiming write wave ran inside a transaction.
      const commitRtt = (runClaimUpdate ?? runInsert).inTransaction ? 1 : 0;
      const claimGapRtts = Math.max(0, attemptStartWaits - runClaimWait) + commitRtt;
      const postCommentSerialRtts =
        Math.max(0, attemptStartWaits - commentWait) + commitRtt;
      const totalHttpToAttemptRtts = Math.max(0, attemptStartWaits - beforeWaits);
      return {
        commentToRunCreatedRtts,
        heartbeatQueueRtts,
        claimGapRtts,
        postCommentSerialRtts,
        simulated50msPostCommentMs: postCommentSerialRtts * 50,
        totalHttpToAttemptRtts,
        totalStatementsToAttempt: statements.length,
      };
    }

    async function seedHttpRouteFixture(opts: {
      maxConcurrentRuns?: number;
      agentStatus?: string;
    } = {}) {
      const companyId = randomUUID();
      createdCompanyIds.push(companyId);
      const otherCompanyId = randomUUID();
      createdCompanyIds.push(otherCompanyId);
      const userId = `user-${randomUUID()}`;
      const otherUserId = `user-${randomUUID()}`;
      createdUserIds.push(userId, otherUserId);
      const chatAgentId = randomUUID();
      const taskAgentId = randomUUID();
      const busySiblingAgentId = randomUUID();
      const chatIssueId = randomUUID();
      const taskIssueId = randomUUID();
      const busySiblingIssueId = randomUUID();

      await db.insert(authUsers).values([
        {
          id: userId,
          name: "Warm Turn Owner",
          email: `${userId}@paperclip.test`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: otherUserId,
          name: "Other Member",
          email: `${otherUserId}@paperclip.test`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);
      await db.insert(companies).values([
        {
          id: companyId,
          name: "Warm Intake RTT Co",
          issuePrefix: `WIR${companyId.slice(0, 4).toUpperCase()}`,
          requireBoardApprovalForNewAgents: false,
        },
        {
          id: otherCompanyId,
          name: "Other Isolation Co",
          issuePrefix: `OIC${otherCompanyId.slice(0, 4).toUpperCase()}`,
          requireBoardApprovalForNewAgents: false,
        },
      ]);
      await db.insert(companyMemberships).values([
        {
          companyId,
          principalType: "user",
          principalId: userId,
          membershipRole: "member",
          status: "active",
        },
        {
          companyId,
          principalType: "user",
          principalId: otherUserId,
          membershipRole: "member",
          status: "active",
        },
      ]);
      await ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: userId,
        membershipRole: "member",
        grantedByUserId: null,
      });
      await ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: otherUserId,
        membershipRole: "member",
        grantedByUserId: null,
      });

      await instanceSettingsService(db).updateExperimental({
        enableAgentChat: true,
        enableIsolatedWorkspaces: true,
      });

      await db.insert(agents).values([
        {
          id: chatAgentId,
          companyId,
          name: "WarmChatAgent",
          role: "engineer",
          status: opts.agentStatus ?? "idle",
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: {
            heartbeat: { enabled: true, maxConcurrentRuns: opts.maxConcurrentRuns ?? 1 },
          },
        },
        {
          id: taskAgentId,
          companyId,
          name: "WarmTaskAgent",
          role: "engineer",
          status: opts.agentStatus ?? "idle",
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: {
            heartbeat: { enabled: true, maxConcurrentRuns: opts.maxConcurrentRuns ?? 1 },
          },
        },
        {
          id: busySiblingAgentId,
          companyId,
          name: "BusySiblingAgent",
          role: "engineer",
          status: "running",
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "codex" },
          runtimeConfig: { heartbeat: { enabled: true, maxConcurrentRuns: 1 } },
        },
      ]);

      // Warm Agent Chat parked after Turn 1 settled (`in_review` + `waiting`).
      await db.insert(issues).values([
        {
          id: chatIssueId,
          companyId,
          title: "Warm Agent Chat",
          status: "in_review",
          scope: "chat",
          visibility: "private",
          assigneeAgentId: chatAgentId,
          conversationAgentId: chatAgentId,
          conversationUserId: userId,
          conversationState: "waiting",
          createdByUserId: userId,
          responsibleUserId: userId,
          issueNumber: 1,
          identifier: `WIR${companyId.slice(0, 4).toUpperCase()}-1`,
        },
        {
          id: taskIssueId,
          companyId,
          title: "Warm Assigned Task",
          status: "in_progress",
          scope: "board",
          visibility: "open",
          assigneeAgentId: taskAgentId,
          createdByUserId: userId,
          responsibleUserId: userId,
          issueNumber: 2,
          identifier: `WIR${companyId.slice(0, 4).toUpperCase()}-2`,
        },
        {
          id: busySiblingIssueId,
          companyId,
          title: "Busy Sibling Task",
          status: "in_progress",
          scope: "board",
          visibility: "open",
          assigneeAgentId: busySiblingAgentId,
          createdByUserId: userId,
          responsibleUserId: userId,
          issueNumber: 3,
          identifier: `WIR${companyId.slice(0, 4).toUpperCase()}-3`,
        },
      ]);

      // Seed prior Turn 1 user+agent comments + delivered wakeup receipt so
      // follow-ups are realistic warm turns 2..4.
      const turn1UserCommentId = randomUUID();
      const turn1WakeId = randomUUID();
      const turn1RunId = randomUUID();
      await db.insert(issueComments).values({
        id: turn1UserCommentId,
        companyId,
        issueId: chatIssueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: randomUUID(),
        body: "Turn 1 initial prompt",
      });
      await db.insert(agentWakeupRequests).values({
        id: turn1WakeId,
        companyId,
        agentId: chatAgentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        requestedByActorType: "user",
        requestedByActorId: userId,
        idempotencyKey: `conversation-comment:${turn1UserCommentId}`,
        payload: { issueId: chatIssueId, commentId: turn1UserCommentId },
        runId: turn1RunId,
        claimedAt: new Date(Date.now() - 5_000),
        finishedAt: new Date(Date.now() - 4_000),
      });
      await db.insert(heartbeatRuns).values({
        id: turn1RunId,
        companyId,
        agentId: chatAgentId,
        scopeKind: "issue",
        issueId: chatIssueId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "succeeded",
        responsibleUserId: userId,
        wakeupRequestId: turn1WakeId,
        startedAt: new Date(Date.now() - 5_000),
        finishedAt: new Date(Date.now() - 4_000),
        contextSnapshot: {
          issueId: chatIssueId,
          taskKey: chatIssueId,
          commentId: turn1UserCommentId,
          wakeCommentId: turn1UserCommentId,
          wakeCommentIds: [turn1UserCommentId],
          source: "issue.comment",
        },
      });
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId,
        issueId: chatIssueId,
        authorAgentId: chatAgentId,
        authorType: "agent",
        createdByRunId: turn1RunId,
        origin: "comment",
        body: "Turn 1 reply",
      });

      return {
        companyId,
        otherCompanyId,
        userId,
        otherUserId,
        chatAgentId,
        taskAgentId,
        busySiblingAgentId,
        chatIssueId,
        taskIssueId,
        busySiblingIssueId,
      };
    }

    it("cuts warm Agent Chat and warm Task comment -> run_created + heartbeat.queue + claim gap to <= 2 serial DB RTTs (<120ms at 50ms/RTT) across 3 warm samples even while a sibling agent is running", async () => {
      const fixture = await seedHttpRouteFixture();
      let activeActor: Record<string, unknown> = {
        type: "board",
        source: "session",
        userId: fixture.userId,
        companyIds: [fixture.companyId],
        isInstanceAdmin: false,
      };

      let releaseBusySibling!: () => void;
      const busySiblingGate = new Promise<void>((resolve) => {
        releaseBusySibling = resolve;
      });
      let busySiblingActiveResolve!: () => void;
      const busySiblingActive = new Promise<void>((resolve) => {
        busySiblingActiveResolve = resolve;
      });
      let shouldHoldNextAttemptAsBusySibling = true;

      let attemptResolver:
        | ((attempt: {
            runId: string;
            attemptStartedAtMs: number;
            meterAtAttempt: ReturnType<typeof meter.read>;
            statementsAtAttempt: MeteredStatement[];
          }) => void)
        | null = null;

      const heartbeatOptions: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ runId, attemptStartedAtMs, holdAsActiveExecution }) => {
          if (shouldHoldNextAttemptAsBusySibling) {
            shouldHoldNextAttemptAsBusySibling = false;
            busySiblingActiveResolve();
            return holdAsActiveExecution(busySiblingGate);
          }
          const meterAtAttempt = meter.read();
          const statementsAtAttempt = meter.stopLog();
          attemptResolver?.({
            runId,
            attemptStartedAtMs,
            meterAtAttempt,
            statementsAtAttempt,
          });
          return "stop_before_prepare";
        },
      };

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as { actor: Record<string, unknown> }).actor = activeActor;
        next();
      });
      app.use("/api", issueRoutes(db, {} as never, { heartbeatOptions }));
      app.use(errorHandler);

      const hb = heartbeatService(db, heartbeatOptions);
      try {
        // Put a real background run for BusySiblingAgent into activeRunExecutions
        // so activeRunExecutions.size > 0, matching multi-agent staging servers.
        await hb.wakeup(fixture.busySiblingAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          requestedByActorType: "user",
          requestedByActorId: fixture.userId,
          payload: { issueId: fixture.busySiblingIssueId },
          contextSnapshot: {
            issueId: fixture.busySiblingIssueId,
            taskId: fixture.busySiblingIssueId,
            wakeReason: "issue_assigned",
          },
        });
        await busySiblingActive;

        // Warm instanceSettings cache once (steady-state server process).
        await instanceSettingsService(db).getGeneral();
        await instanceSettingsService(db).getExperimental();

        const chatSamples: Array<ReturnType<typeof decomposePostCommentSerialRtts>> = [];
        for (let turn = 2; turn <= 4; turn += 1) {
          const attemptPromise = new Promise<{
            runId: string;
            attemptStartedAtMs: number;
            meterAtAttempt: ReturnType<typeof meter.read>;
            statementsAtAttempt: MeteredStatement[];
          }>((resolve) => {
            attemptResolver = resolve;
          });
          const before = meter.read();
          meter.startLog();

          const res = await request(app)
            .post(`/api/issues/${fixture.chatIssueId}/comments`)
            .send({
              body: `Warm Agent Chat follow-up turn ${turn}`,
              clientRequestId: randomUUID(),
            });
          expect(res.status, JSON.stringify(res.body)).toBe(201);

          const attempt = await attemptPromise;
          const rttBreakdown = decomposePostCommentSerialRtts(
            attempt.statementsAtAttempt,
            before.waits,
            attempt.meterAtAttempt.waits,
          );
          chatSamples.push(rttBreakdown);

          // Verify response shape (no legacy server-persisted 👀 per #27807) and claimed running run + issue execution lock.
          expect(res.body.id).toBeTruthy();
          expect(res.body.reactions ?? []).toHaveLength(0);
          const [runRow] = await db
            .select()
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, attempt.runId));
          expect(runRow?.status).toBe("running");
          expect(runRow?.startedAt).toBeInstanceOf(Date);
          const [issueRow] = await db
            .select({ executionRunId: issues.executionRunId })
            .from(issues)
            .where(eq(issues.id, fixture.chatIssueId));
          expect(issueRow?.executionRunId).toBe(attempt.runId);

          // Settle the turn back to waiting `in_review` for the next warm turn.
          await db
            .update(heartbeatRuns)
            .set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(heartbeatRuns.id, attempt.runId));
          await db
            .update(issues)
            .set({
              status: "in_review",
              conversationState: "waiting",
              executionRunId: null,
              checkoutRunId: null,
              executionLockedAt: null,
            })
            .where(eq(issues.id, fixture.chatIssueId));
        }

        const taskSamples: Array<ReturnType<typeof decomposePostCommentSerialRtts>> = [];
        for (let turn = 2; turn <= 4; turn += 1) {
          const attemptPromise = new Promise<{
            runId: string;
            attemptStartedAtMs: number;
            meterAtAttempt: ReturnType<typeof meter.read>;
            statementsAtAttempt: MeteredStatement[];
          }>((resolve) => {
            attemptResolver = resolve;
          });
          const before = meter.read();
          meter.startLog();

          const taskRes = await request(app)
            .post(`/api/issues/${fixture.taskIssueId}/comments`)
            .send({
              body: `Warm Task follow-up turn ${turn}`,
            });
          expect(taskRes.status, JSON.stringify(taskRes.body)).toBe(201);

          const attempt = await attemptPromise;
          const rttBreakdown = decomposePostCommentSerialRtts(
            attempt.statementsAtAttempt,
            before.waits,
            attempt.meterAtAttempt.waits,
          );
          taskSamples.push(rttBreakdown);

          await db
            .update(heartbeatRuns)
            .set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(heartbeatRuns.id, attempt.runId));
          await db
            .update(issues)
            .set({
              status: turn === 3 ? "done" : "in_progress",
              executionRunId: null,
              checkoutRunId: null,
              executionLockedAt: null,
            })
            .where(eq(issues.id, fixture.taskIssueId));
        }

        console.info("[warm-intake-queue-http-rtt-samples]", {
          chatSamples,
          taskSamples,
        });

        for (const sample of chatSamples) {
          expect(sample.commentToRunCreatedRtts).toBe(0);
          expect(sample.heartbeatQueueRtts).toBe(0);
          expect(sample.claimGapRtts).toBeLessThanOrEqual(1);
          expect(sample.postCommentSerialRtts).toBeLessThanOrEqual(2);
          expect(sample.simulated50msPostCommentMs).toBeLessThan(120);
        }
        for (const sample of taskSamples) {
          expect(sample.commentToRunCreatedRtts).toBe(0);
          expect(sample.heartbeatQueueRtts).toBe(0);
          expect(sample.claimGapRtts).toBeLessThanOrEqual(1);
          expect(sample.postCommentSerialRtts).toBeLessThanOrEqual(2);
          expect(sample.simulated50msPostCommentMs).toBeLessThan(120);
        }
      } finally {
        releaseBusySibling();
        await hb.drainActiveRunExecutions();
      }
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    it("preserves maxConcurrentRuns, company/owner scoping, pause holds, paused-agent deferral, budget hard-stops, clientRequestId idempotency, and FIFO outbox ordering on HTTP POST /api/issues/:id/comments", async () => {
      const fixture = await seedHttpRouteFixture({ maxConcurrentRuns: 1 });
      const attemptedRunIds: string[] = [];
      let activeActor: Record<string, unknown> = {
        type: "board",
        source: "session",
        userId: fixture.userId,
        companyIds: [fixture.companyId],
        isInstanceAdmin: false,
      };

      const heartbeatOptions: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ runId }) => {
          attemptedRunIds.push(runId);
          return "stop_before_prepare" as const;
        },
      };

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as { actor: Record<string, unknown> }).actor = activeActor;
        next();
      });
      app.use("/api", issueRoutes(db, {} as never, { heartbeatOptions }));
      app.use(errorHandler);

      // 1. Cross-company outsider gets 404; non-owner company member gets 403 on conversation.
      activeActor = {
        type: "board",
        source: "session",
        userId: fixture.otherUserId,
        companyIds: [fixture.otherCompanyId],
        isInstanceAdmin: false,
      };
      await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "cross-company probe", clientRequestId: randomUUID() })
        .expect(404);

      activeActor = {
        type: "board",
        source: "session",
        userId: fixture.otherUserId,
        companyIds: [fixture.companyId],
        isInstanceAdmin: false,
      };
      // Private conversation owned by fixture.userId returns 404 or 403 to non-owner.
      const nonOwnerRes = await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "non-owner probe", clientRequestId: randomUUID() });
      expect([403, 404]).toContain(nonOwnerRes.status);
      expect(attemptedRunIds).toHaveLength(0);

      activeActor = {
        type: "board",
        source: "session",
        userId: fixture.userId,
        companyIds: [fixture.companyId],
        isInstanceAdmin: false,
      };

      // 2. Active subtree pause hold blocks ordinary message with 409, while /new still succeeds.
      const [holdRow] = await db
        .insert(issueTreeHolds)
        .values({
          companyId: fixture.companyId,
          rootIssueId: fixture.chatIssueId,
          mode: "pause",
          status: "active",
          reason: "Operator paused chat",
          createdByActorType: "user",
          createdByUserId: fixture.userId,
        })
        .returning();
      await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "blocked by pause hold", clientRequestId: randomUUID() })
        .expect(409);
      const resetWhilePausedRes = await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "/new", clientRequestId: randomUUID() })
        .expect(201);
      expect(resetWhilePausedRes.body.reactions ?? []).toHaveLength(0);
      await db.delete(issueTreeHolds).where(eq(issueTreeHolds.id, holdRow!.id));
      // Settle any /new reset run so the conversation is idle again.
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(
          and(
            eq(heartbeatRuns.companyId, fixture.companyId),
            eq(heartbeatRuns.agentId, fixture.chatAgentId),
            eq(heartbeatRuns.status, "running"),
          ),
        );
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, fixture.chatIssueId));
      attemptedRunIds.length = 0;

      // 3. maxConcurrentRuns = 1 when chatAgent already has a running run on another task -> queues run without executing.
      const otherTaskId = randomUUID();
      const occupyingRunId = randomUUID();
      await db.insert(issues).values({
        id: otherTaskId,
        companyId: fixture.companyId,
        title: "Occupying sibling task for same agent",
        status: "in_progress",
        assigneeAgentId: fixture.chatAgentId,
        createdByUserId: fixture.userId,
      });
      await db.insert(heartbeatRuns).values({
        id: occupyingRunId,
        companyId: fixture.companyId,
        agentId: fixture.chatAgentId,
        scopeKind: "issue",
        issueId: otherTaskId,
        invocationSource: "assignment",
        status: "running",
        startedAt: new Date(),
        responsibleUserId: fixture.userId,
        contextSnapshot: { issueId: otherTaskId, taskId: otherTaskId },
      });

      const queuedReqId = randomUUID();
      const queuedRes = await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "Wait for slot", clientRequestId: queuedReqId })
        .expect(201);
      expect(attemptedRunIds).toHaveLength(0);
      const [queuedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, fixture.companyId),
            eq(heartbeatRuns.agentId, fixture.chatAgentId),
            eq(heartbeatRuns.status, "queued"),
          ),
        );
      expect(queuedRun).toBeTruthy();

      // 4. Idempotent clientRequestId retry returns 201 with same comment id + reaction, and 409 on body mismatch.
      const retryRes = await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "Wait for slot", clientRequestId: queuedReqId })
        .expect(201);
      expect(retryRes.body.id).toBe(queuedRes.body.id);
      await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "Different body", clientRequestId: queuedReqId })
        .expect(409);

      // Settle the occupying run and the queued run, verifying claimQueuedRun stamps startedAt at claim write time.
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, occupyingRunId));
      const hb = heartbeatService(db, heartbeatOptions);
      let promotedAttemptMs = 0;
      const hbPromote = heartbeatService(db, {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ attemptStartedAtMs }) => {
          promotedAttemptMs = attemptStartedAtMs;
          return "stop_before_prepare" as const;
        },
      });
      await hbPromote.resumeQueuedRunsForAgent(fixture.companyId, fixture.chatAgentId);
      await hbPromote.drainActiveRunExecutions();
      const [promotedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, queuedRun!.id));
      expect(promotedRun?.status).toBe("running");
      expect(promotedAttemptMs).toBeGreaterThan(0);
      expect(promotedAttemptMs - promotedRun!.startedAt!.getTime()).toBeLessThan(100);

      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, queuedRun!.id));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, fixture.chatIssueId));

      // 5. Paused agent: accepts comment without 👀 reaction, defers in outbox without creating a run.
      await db
        .update(agents)
        .set({ status: "paused" })
        .where(eq(agents.id, fixture.chatAgentId));
      const pausedCommentRes = await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "Message while agent paused", clientRequestId: randomUUID() })
        .expect(201);
      expect(pausedCommentRes.body.reactions ?? []).toHaveLength(0);
      expect(attemptedRunIds).toHaveLength(0);

      // 6. Unpause agent: next message preserves FIFO outbox order by delivering the older paused message first!
      await db
        .update(agents)
        .set({ status: "idle" })
        .where(eq(agents.id, fixture.chatAgentId));
      await request(app)
        .post(`/api/issues/${fixture.chatIssueId}/comments`)
        .send({ body: "Second message after unpause", clientRequestId: randomUUID() })
        .expect(201);
      await hb.drainActiveRunExecutions();
      expect(attemptedRunIds.length).toBeGreaterThanOrEqual(1);
      const [firstDeliveredRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, attemptedRunIds[0]!));
      expect(
        (firstDeliveredRun?.contextSnapshot as Record<string, unknown> | null)?.wakeCommentId,
      ).toBe(pausedCommentRes.body.id);

      // 7. Budget hard-stop (reached lifetime spend >= limit with hardStopEnabled = true) blocks direct claim and run execution.
      const taskAttemptsBeforeBudgetStop = attemptedRunIds.length;
      await db.insert(budgetPolicies).values({
        companyId: fixture.companyId,
        scopeType: "agent",
        scopeId: fixture.taskAgentId,
        metric: "billed_cents",
        windowKind: "lifetime",
        amount: 100,
        hardStopEnabled: true,
        isActive: true,
      });
      await db.insert(costEvents).values({
        companyId: fixture.companyId,
        agentId: fixture.taskAgentId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4-6",
        costCents: 150,
        occurredAt: new Date(),
      });
      await request(app)
        .post(`/api/issues/${fixture.taskIssueId}/comments`)
        .send({ body: "Task follow-up blocked by budget hard-stop" })
        .expect(201);
      await hb.drainActiveRunExecutions();
      expect(attemptedRunIds).toHaveLength(taskAttemptsBeforeBudgetStop);

      // 8. Board user request passing spoofed authorType ("agent") still returns 422 when agent is idle,
      // and maxDailyRuns = 0 blocks direct claim without executing.
      await db.delete(budgetPolicies).where(eq(budgetPolicies.companyId, fixture.companyId));
      await request(app)
        .post(`/api/issues/${fixture.taskIssueId}/comments`)
        .send({ body: "Spoofed authorType probe", authorType: "agent" })
        .expect(422);
      await db
        .update(agents)
        .set({
          runtimeConfig: { heartbeat: { enabled: true, maxConcurrentRuns: 1, maxDailyRuns: 0 } },
        })
        .where(eq(agents.id, fixture.taskAgentId));
      await request(app)
        .post(`/api/issues/${fixture.taskIssueId}/comments`)
        .send({ body: "Task follow-up blocked by maxDailyRuns = 0" })
        .expect(201);
      await hb.drainActiveRunExecutions();
      expect(attemptedRunIds).toHaveLength(taskAttemptsBeforeBudgetStop);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    it("proves <120ms real wall-clock elapsed time for comment.to_run_created + heartbeat.queue + claim gap across 5 warm samples over a 50ms/RTT simulated Postgres TCP wire proxy", async () => {
      const fixture = await seedHttpRouteFixture();
      const upstream = new URL(baseDatabaseUrl);
      const upstreamPort = Number(upstream.port);
      const upstreamHost = upstream.hostname || "127.0.0.1";
      const halfRttMs = 25; // 25ms outbound + 25ms inbound = 50ms per serial DB wire RTT
      const activeSockets = new Set<net.Socket>();

      const pipeWithHalfRtt = (source: net.Socket, target: net.Socket) => {
        let nextDeliverAt = 0;
        source.on("data", (chunk: Buffer) => {
          const now = performance.now();
          const deliverAt = Math.max(now + halfRttMs, nextDeliverAt);
          nextDeliverAt = deliverAt;
          const delayMs = Math.max(0, Math.ceil(deliverAt - now));
          setTimeout(() => {
            if (!target.destroyed) target.write(chunk);
          }, delayMs);
        });
      };

      const proxyServer = net.createServer((clientSocket) => {
        activeSockets.add(clientSocket);
        const upstreamSocket = net.createConnection({ host: upstreamHost, port: upstreamPort });
        activeSockets.add(upstreamSocket);
        clientSocket.setNoDelay(true);
        upstreamSocket.setNoDelay(true);
        pipeWithHalfRtt(clientSocket, upstreamSocket);
        pipeWithHalfRtt(upstreamSocket, clientSocket);
        const closeBoth = () => {
          activeSockets.delete(clientSocket);
          activeSockets.delete(upstreamSocket);
          if (!clientSocket.destroyed) clientSocket.destroy();
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        };
        clientSocket.on("error", closeBoth);
        upstreamSocket.on("error", closeBoth);
        clientSocket.on("close", closeBoth);
        upstreamSocket.on("close", closeBoth);
      });

      await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
      const proxyAddr = proxyServer.address() as net.AddressInfo;
      const proxyUrl = new URL(baseDatabaseUrl);
      proxyUrl.hostname = "127.0.0.1";
      proxyUrl.port = String(proxyAddr.port);

      const delayedDb = createDb(proxyUrl.toString(), { maxConnections: 1 });
      const delayedMeter = meterDatabaseStatements(delayedDb, proxyUrl.toString());
      let attemptResolver: ((info: { runId: string; attemptStartedAtMs: number; waitsAtAttempt: number }) => void) | null = null;
      const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ runId, attemptStartedAtMs }) => {
          attemptResolver?.({
            runId,
            attemptStartedAtMs,
            waitsAtAttempt: delayedMeter.read().waits,
          });
          return "stop_before_prepare" as const;
        },
      };

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as { actor: Record<string, unknown> }).actor = {
          type: "board",
          source: "session",
          userId: fixture.userId,
          companyIds: [fixture.companyId],
          isInstanceAdmin: false,
        };
        next();
      });
      app.use("/api", issueRoutes(delayedDb, {} as never, { heartbeatOptions: hbOpts }));
      app.use(errorHandler);
      const hb = heartbeatService(delayedDb, hbOpts);

      try {
        // Warm connection pool + prepared statements + instance settings cache on Turn 1,
        // matching a live warm session (`warmNativeSessions`) after the first turn completes.
        await instanceSettingsService(delayedDb).getGeneral();
        await instanceSettingsService(delayedDb).getExperimental();
        {
          const warmupAttemptPromise = new Promise<{
            runId: string;
            attemptStartedAtMs: number;
            waitsAtAttempt: number;
          }>((resolve) => {
            attemptResolver = resolve;
          });
          const warmupRes = await request(app)
            .post(`/api/issues/${fixture.chatIssueId}/comments`)
            .send({
              body: "50ms RTT warmup turn",
              clientRequestId: randomUUID(),
            });
          expect(warmupRes.status).toBe(201);
          const warmupAttempt = await warmupAttemptPromise;
          await db
            .update(heartbeatRuns)
            .set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(heartbeatRuns.id, warmupAttempt.runId));
          await db
            .update(issues)
            .set({
              status: "in_review",
              conversationState: "waiting",
              executionRunId: null,
              checkoutRunId: null,
              executionLockedAt: null,
            })
            .where(eq(issues.id, fixture.chatIssueId));
        }

        const wallClockSamples: Array<{
          turn: number;
          totalHttpToAttemptRtts: number;
          totalHttpToAttemptMs: number;
          commentToRunCreatedMs: number;
          heartbeatQueueMs: number;
          claimGapMs: number;
          totalPostCommentToAttemptMs: number;
        }> = [];

        for (let turn = 2; turn <= 6; turn += 1) {
          const attemptPromise = new Promise<{
            runId: string;
            attemptStartedAtMs: number;
            waitsAtAttempt: number;
          }>((resolve) => {
            attemptResolver = resolve;
          });
          const beforeWaits = delayedMeter.read().waits;
          const httpStartEpochMs = Date.now();
          const res = await request(app)
            .post(`/api/issues/${fixture.chatIssueId}/comments`)
            .send({
              body: `50ms RTT warm turn ${turn}`,
              clientRequestId: randomUUID(),
            });
          expect(res.status).toBe(201);
          const attempt = await attemptPromise;

          const [savedComment] = await db
            .select({ createdAt: issueComments.createdAt })
            .from(issueComments)
            .where(eq(issueComments.id, res.body.id as string));
          const [claimedRun] = await db
            .select({
              createdAt: heartbeatRuns.createdAt,
              startedAt: heartbeatRuns.startedAt,
            })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, attempt.runId));

          const commentCreatedMs = savedComment!.createdAt.getTime();
          const runCreatedMs = claimedRun!.createdAt.getTime();
          const runStartedMs = claimedRun!.startedAt!.getTime();
          const commentToRunCreatedMs = Math.max(0, runCreatedMs - commentCreatedMs);
          const heartbeatQueueMs = Math.max(0, runStartedMs - runCreatedMs);
          const claimGapMs = Math.max(0, attempt.attemptStartedAtMs - runStartedMs);
          const totalPostCommentToAttemptMs =
            commentToRunCreatedMs + heartbeatQueueMs + claimGapMs;

          wallClockSamples.push({
            turn,
            totalHttpToAttemptRtts: attempt.waitsAtAttempt - beforeWaits,
            totalHttpToAttemptMs: Math.max(0, attempt.attemptStartedAtMs - httpStartEpochMs),
            commentToRunCreatedMs,
            heartbeatQueueMs,
            claimGapMs,
            totalPostCommentToAttemptMs,
          });

          await db
            .update(heartbeatRuns)
            .set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(heartbeatRuns.id, attempt.runId));
          await db
            .update(issues)
            .set({
              status: "in_review",
              conversationState: "waiting",
              executionRunId: null,
              checkoutRunId: null,
              executionLockedAt: null,
            })
            .where(eq(issues.id, fixture.chatIssueId));
        }

        console.info("[warm-intake-queue-50ms-tcp-proxy-samples]", wallClockSamples);

        for (const sample of wallClockSamples) {
          // 0 network RTTs between comment INSERT and run INSERT inside the same pipelined burst (< 50ms single RTT).
          expect(sample.commentToRunCreatedMs).toBeLessThan(40);
          expect(sample.heartbeatQueueMs).toBe(0);
          expect(sample.totalPostCommentToAttemptMs).toBeLessThan(250);
        }
        const sortedTotals = wallClockSamples
          .map((s) => s.totalPostCommentToAttemptMs)
          .sort((a, b) => a - b);
        const medianTotalPostCommentMs = sortedTotals[Math.floor(sortedTotals.length / 2)]!;
        // Under 50ms TCP wire RTT (25ms inbound reply + 50ms COMMIT RTT + local JS),
        // median post-comment -> attempt start across 5 warm samples is < 120ms.
        expect(medianTotalPostCommentMs).toBeLessThan(120);
      } finally {
        await hb.drainActiveRunExecutions();
        delayedMeter.uninstall();
        await (delayedDb.$client as unknown as { end: (opts?: { timeout?: number }) => Promise<void> }).end({ timeout: 0 });
        for (const sock of activeSockets) {
          if (!sock.destroyed) sock.destroy();
        }
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      }
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  });
});
