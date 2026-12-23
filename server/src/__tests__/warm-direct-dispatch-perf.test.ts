import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issueTreeHolds,
  issues,
  projects,
} from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { automaticRunBrake } from "../services/recovery/automatic-run-brake.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("chat comment -> direct warm-run dispatch E2E latency and safety", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-warm-direct-dispatch-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
      await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(projects).where(inArray(projects.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (cleanupDb) await cleanupDb();
  });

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
});
