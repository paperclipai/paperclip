import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountingDb,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  approvals,
  authUsers,
  budgetEvaluationWork,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  budgetRunAttempts,
  companies,
  companyMemberships,
  completionContracts,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueThreadInteractions,
  issueTreeHolds,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  DATABASE_WORK_CHANNEL,
  databaseWorkPending,
  enableDatabaseWorkNotifications,
  reconcileDatabaseWork,
  signalDatabaseWork,
  subscribeDatabaseWork,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { withQueuedCommentIdsInWakePayload } from "../lib/queued-comment-context.js";
import { errorHandler } from "../middleware/index.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { budgetService, recheckAdmittedRunBudgetReadOnly } from "../services/budgets.js";
import {
  recheckRunBudgetReservationInTransaction,
  reserveRunBudget,
} from "../services/budget-reservations.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { captureClientQueries, captureTransactionQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Round 16 queue and dispatch admission optimizations", () => {
  let db: ReturnType<typeof createDb>;
  let databaseUrl: string;
  let primaryMeter: ReturnType<typeof meterDatabaseStatements>;
  let accountingMeter: ReturnType<typeof meterDatabaseStatements>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  function readCombinedMeter() {
    const p = primaryMeter.read();
    const a = accountingMeter.read();
    return {
      statements: p.statements + a.statements,
      waits: p.waits + a.waits,
      transactions: p.transactions + a.transactions,
    };
  }

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      databaseUrl = externalDatabaseUrl;
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-queue-admit-r2-");
      cleanupDb = started.cleanup;
      databaseUrl = started.connectionString;
      db = createDb(started.connectionString);
    }
    primaryMeter = meterDatabaseStatements(db, databaseUrl);
    accountingMeter = meterDatabaseStatements(accountingDb(db), databaseUrl);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      if (createdCompanyIds.length > 0 && db) {
        await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(budgetEvaluationWork).where(inArray(budgetEvaluationWork.companyId, createdCompanyIds));
        await db.delete(budgetRunAttempts).where(inArray(budgetRunAttempts.companyId, createdCompanyIds));
        await db.delete(costEvents).where(inArray(costEvents.companyId, createdCompanyIds));
        await db.delete(budgetReservations).where(inArray(budgetReservations.companyId, createdCompanyIds));
        await db.delete(budgetIncidents).where(inArray(budgetIncidents.companyId, createdCompanyIds));
        await db.delete(issueApprovals).where(
          inArray(
            issueApprovals.approvalId,
            db.select({ id: approvals.id }).from(approvals).where(inArray(approvals.companyId, createdCompanyIds)),
          ),
        );
        await db.delete(approvals).where(inArray(approvals.companyId, createdCompanyIds));
        await db.delete(budgetPolicies).where(inArray(budgetPolicies.companyId, createdCompanyIds));
        await db.delete(issueThreadInteractions).where(inArray(issueThreadInteractions.companyId, createdCompanyIds));
        await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
        await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
        await db.delete(nativeRunFinalizations).where(inArray(nativeRunFinalizations.companyId, createdCompanyIds));
        await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
        await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
        await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
        await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
        await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
        await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
        await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
        await db.delete(projects).where(inArray(projects.companyId, createdCompanyIds));
        await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
        await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
        await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
      }
      if (createdUserIds.length > 0 && db) {
        await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
      }
    } finally {
      accountingMeter?.uninstall();
      primaryMeter?.uninstall();
      if (cleanupDb) await cleanupDb();
    }
  });

  async function seedFixture(
    opts: {
      paused?: boolean;
      runStatus?: "queued" | "running";
      agentStatus?: "idle" | "paused";
      adapterType?: string;
      runtimeMode?: "native" | "legacy";
      withNativeCoordinator?: boolean;
    } = {},
  ) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);
    const runtimeMode = opts.runtimeMode ?? "native";
    const adapterType = opts.adapterType ?? "paperclip_runner";
    const withNativeCoordinator = opts.withNativeCoordinator ?? runtimeMode === "native";

    await db.insert(authUsers).values({
      id: userId,
      name: "Queue Admit User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Queue Admit Co",
      issuePrefix: `QAR${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Queue Admit Agent",
      role: "engineer",
      status: opts.agentStatus ?? "idle",
      lifecycleState: "ready",
      adapterType,
      adapterConfig: adapterType === "paperclip_runner" ? { provider: "codex" } : {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queue admit task",
      status: "todo",
      assigneeAgentId: agentId,
      visibility: "private",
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
      clientRequestId: `req-${commentId}`,
      body: "follow up",
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      payload: withQueuedCommentIdsInWakePayload({ issueId, commentId }, [commentId]),
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: runtimeMode === "native" ? issueId : null,
      wakeupRequestId,
      status: opts.runStatus ?? "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: userId,
      runtimeMode,
      contextSnapshot: {
        issueId,
        wakeCommentId: commentId,
        wakeCommentIds: [commentId],
        wakeReason: "issue_commented",
      },
    });
    if (withNativeCoordinator) {
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: "observed",
      });
    }
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    if (opts.paused) {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: issueId,
        mode: "pause",
        status: "active",
        reason: "Paused for test",
      });
    }
    return { companyId, agentId, issueId, runId, wakeupRequestId, commentId, userId };
  }

  it("skips duplicate budget_reservations query in recheckAdmittedRunBudgetReadOnly when reservationAmountCents is provided", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      {},
      undefined,
      fixture.agentId,
    );

    const { result: withAmount, queries: queriesWithAmount } = await captureClientQueries(db, () =>
      recheckAdmittedRunBudgetReadOnly(db, {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        runId: fixture.runId,
        projectId: null,
        reservationId: reservation.id,
        reservationAmountCents: reservation.amountCents,
      }),
    );
    expect(withAmount).toBeNull();
    const reservationSelects = queriesWithAmount.filter((entry) =>
      /from\s+"budget_reservations"/i.test(entry.query),
    );
    expect(reservationSelects).toHaveLength(0);

    const missingResult = await recheckAdmittedRunBudgetReadOnly(db, {
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      runId: fixture.runId,
      projectId: null,
      reservationId: randomUUID(),
    });
    expect(missingResult).toBe("Provider dispatch no longer owns a held budget reservation");
  });

  it("completes dispatchResolvedInteractionIfCurrent without duplicate standalone budget_reservations lookup in Phase 2", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      {},
      undefined,
      fixture.agentId,
    );
    const adapter = createPostgresRunDispatchAdapter(db);
    let dispatchedCount = 0;

    const { result: outcome, queries } = await captureClientQueries(db, () =>
      adapter.dispatchResolvedInteractionIfCurrent({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: false,
        now: new Date(),
        dispatch: async () => {
          dispatchedCount += 1;
          return "ok";
        },
      }),
    );

    expect(outcome.dispatched).toBe(true);
    if (outcome.dispatched) {
      expect(await outcome.resultPromise).toBe("ok");
    }
    expect(dispatchedCount).toBe(1);
    const standaloneAmountSelects = queries.filter((entry) =>
      /select\s+"amount_cents"\s+from\s+"budget_reservations"/i.test(entry.query),
    );
    expect(standaloneAmountSelects).toHaveLength(0);
    // Phase 2 skips the unused pre-transaction heartbeat_runs LEFT JOIN budget_reservations
    // hint query when enforceContinuationOwnership is false (runs once in Phase 1 only).
    const preTxHintSelects = queries.filter((entry) =>
      /from\s+"heartbeat_runs"\s+left\s+join\s+"budget_reservations"/i.test(entry.query),
    );
    expect(preTxHintSelects).toHaveLength(1);
  });

  it("preserves fail-closed error precedence in pipelined reserveRunBudget when company or project is missing", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    await expect(
      reserveRunBudget(db, randomUUID(), fixture.runId, randomUUID(), {}, undefined, fixture.agentId),
    ).rejects.toThrow("Company not found");
    await expect(
      reserveRunBudget(db, fixture.companyId, fixture.runId, randomUUID(), {}, undefined, fixture.agentId),
    ).rejects.toThrow("Budget project not found");
  });

  it("preserves strict SQL lock dispatch order (companies -> projects -> agents -> issues -> heartbeat_runs) in pipelined reserveRunBudget and dispatchResolvedInteractionIfCurrent", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const projectId = randomUUID();
    const now = new Date();
    await db.insert(projects).values({
      id: projectId,
      companyId: fixture.companyId,
      name: "Lock Order Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db.update(issues).set({ projectId, executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));

    const { result: reservation, queries: reserveQueries } = await captureTransactionQueries(db, (wrappedDb) =>
      reserveRunBudget(wrappedDb, fixture.companyId, fixture.runId, projectId, {}, undefined, fixture.agentId),
    );
    const findLockIndex = (queries: Array<{ query: string }>, pattern: RegExp) =>
      queries.findIndex((entry) => pattern.test(entry.query));

    const reserveCompanyIdx = findLockIndex(reserveQueries, /from\s+"companies".*for\s+share/i);
    const reserveProjectIdx = findLockIndex(reserveQueries, /from\s+"projects".*for\s+share/i);
    const reserveAgentIdx = findLockIndex(reserveQueries, /from\s+"agents".*for\s+share/i);
    const reserveRunIdx = findLockIndex(reserveQueries, /from\s+"heartbeat_runs".*for\s+update/i);
    expect(reserveCompanyIdx).toBeGreaterThanOrEqual(0);
    expect(reserveProjectIdx).toBeGreaterThan(reserveCompanyIdx);
    expect(reserveAgentIdx).toBeGreaterThan(reserveProjectIdx);
    expect(reserveRunIdx).toBeGreaterThan(reserveAgentIdx);

    const { result: outcome, queries: dispatchQueries } = await captureTransactionQueries(db, (wrappedDb) =>
      createPostgresRunDispatchAdapter(wrappedDb).dispatchResolvedInteractionIfCurrent({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: true,
        now: new Date(),
        dispatch: async () => "ok",
      }),
    );
    expect(outcome.dispatched).toBe(true);
    const dispatchCompanyIdx = findLockIndex(dispatchQueries, /from\s+"companies".*for\s+share/i);
    const dispatchProjectIdx = findLockIndex(dispatchQueries, /from\s+"projects".*for\s+share/i);
    const dispatchAgentIdx = findLockIndex(dispatchQueries, /from\s+"agents".*for\s+share/i);
    const dispatchIssueIdx = findLockIndex(dispatchQueries, /from\s+"issues".*for\s+update/i);
    const dispatchRunIdx = findLockIndex(dispatchQueries, /from\s+"heartbeat_runs".*for\s+update/i);
    expect(dispatchCompanyIdx).toBeGreaterThanOrEqual(0);
    expect(dispatchProjectIdx).toBeGreaterThan(dispatchCompanyIdx);
    expect(dispatchAgentIdx).toBeGreaterThan(dispatchProjectIdx);
    expect(dispatchIssueIdx).toBeGreaterThan(dispatchAgentIdx);
    expect(dispatchRunIdx).toBeGreaterThan(dispatchIssueIdx);
  });

  it("fails closed in recheckRunBudgetReservationInTransaction when agent is paused", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      {},
      undefined,
      fixture.agentId,
    );
    await db
      .update(agents)
      .set({ status: "paused" })
      .where(eq(agents.id, fixture.agentId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    expect(run).toBeTruthy();

    const blockReason = await db.transaction(async (tx) =>
      recheckRunBudgetReservationInTransaction(tx as unknown as typeof db, [], run!, reservation.id),
    );
    expect(blockReason).toBe("Agent is paused or its lifecycle is not ready for new work");
  });

  it("claims a queued comment run cleanly and marks pre-lease failed when blocked by an active subtree pause hold", async () => {
    const activeFixture = await seedFixture({ runStatus: "queued" });
    const pausedFixture = await seedFixture({ runStatus: "queued", paused: true });

    const deps = createHeartbeatQueueTestDependencies(db);
    const recordRunAttempt = vi.fn(async () => ({ allowed: true as const, block: null }));
    const markRunAttemptPreLeaseFailed = vi.fn(async () => {});
    deps.budgets.recordRunAttempt = recordRunAttempt;
    deps.budgets.markRunAttemptPreLeaseFailed = markRunAttemptPreLeaseFailed;
    deps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    const queue = createHeartbeatQueue(db, deps);

    const [activeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, activeFixture.runId));
    const claimed = await queue.claimQueuedRun(activeRun!);
    expect(claimed?.id).toBe(activeFixture.runId);
    expect(claimed?.status).toBe("running");
    expect(recordRunAttempt).toHaveBeenCalledTimes(1);

    const [updatedWake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, activeFixture.wakeupRequestId));
    expect(updatedWake?.status).toBe("claimed");

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, activeFixture.issueId));
    expect(updatedIssue?.executionRunId).toBe(activeFixture.runId);

    const [pausedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, pausedFixture.runId));
    const realTreeControl = issueTreeControlService(db);
    deps.treeControlSvc.getActivePauseHoldGate.mockImplementation((companyId, issueId) =>
      realTreeControl.getActivePauseHoldGate(companyId, issueId),
    );
    const pausedClaim = await queue.claimQueuedRun(pausedRun!);
    expect(pausedClaim).toBeNull();
    expect(markRunAttemptPreLeaseFailed).toHaveBeenCalledTimes(1);
  });

  it("reuses locked company/project/agent scope rows in dispatchResolvedInteractionIfCurrent Phase 1 and still blocks paused projects", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const projectId = randomUUID();
    const now = new Date();
    await db.insert(projects).values({
      id: projectId,
      companyId: fixture.companyId,
      name: "Retained Scope Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db.update(issues).set({ projectId, executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));

    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      projectId,
      {},
      undefined,
      fixture.agentId,
    );

    const { result: outcome, queries } = await captureTransactionQueries(db, (wrappedDb) =>
      createPostgresRunDispatchAdapter(wrappedDb).dispatchResolvedInteractionIfCurrent({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: false,
        now: new Date(),
        dispatch: async () => "ok",
      }),
    );
    expect(outcome.dispatched).toBe(true);

    // Phase 1 locks companies/projects/agents FOR SHARE once and must NOT
    // re-select them individually inside evaluateAdmission or recheckRunBudgetReservationInTransaction.
    const standaloneCompanyReads = queries.filter(
      (entry) => /^\s*select\b/i.test(entry.query) && /from\s+"companies"\s+where/i.test(entry.query) && !/for\s+share/i.test(entry.query) && !/join/i.test(entry.query),
    );
    const standaloneAgentReads = queries.filter(
      (entry) => /^\s*select\b/i.test(entry.query) && /from\s+"agents"\s+where/i.test(entry.query) && !/for\s+share/i.test(entry.query) && !/join/i.test(entry.query),
    );
    const standaloneProjectReads = queries.filter(
      (entry) => /^\s*select\b/i.test(entry.query) && /from\s+"projects"\s+where/i.test(entry.query) && !/for\s+share/i.test(entry.query) && !/join/i.test(entry.query),
    );
    expect(standaloneCompanyReads).toHaveLength(0);
    expect(standaloneAgentReads).toHaveLength(0);
    expect(standaloneProjectReads).toHaveLength(0);

    // Pausing the project must still block admission fail-closed via the retained project row.
    const pausedFixture = await seedFixture({ runStatus: "running" });
    const pausedProjectId = randomUUID();
    await db.insert(projects).values({
      id: pausedProjectId,
      companyId: pausedFixture.companyId,
      name: "Paused Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    const pausedReservation = await reserveRunBudget(
      db,
      pausedFixture.companyId,
      pausedFixture.runId,
      pausedProjectId,
      {},
      undefined,
      pausedFixture.agentId,
    );
    await db.update(projects).set({ pausedAt: now, pauseReason: "manual" }).where(eq(projects.id, pausedProjectId));
    const blocked = await createPostgresRunDispatchAdapter(db).dispatchResolvedInteractionIfCurrent({
      companyId: pausedFixture.companyId,
      runId: pausedFixture.runId,
      expectedStatus: "running",
      reservationId: pausedReservation.id,
      enforceContinuationOwnership: false,
      now: new Date(),
      dispatch: async () => "should-not-run",
    });
    expect(blocked).toMatchObject({
      dispatched: false,
      admissionBlockReason: expect.stringContaining("Project is paused"),
    });
  });

  it("executes getInvocationBlock, reserveRunBudget, and dispatchResolvedInteractionIfCurrent in 1 DB wait each (0 BEGIN/COMMIT transactions) when zero budget policies exist", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    await db
      .update(issues)
      .set({ executionRunId: fixture.runId })
      .where(eq(issues.id, fixture.issueId));

    const budgets = budgetService(db);
    const invBefore = readCombinedMeter();
    const invBlock = await budgets.getInvocationBlock(fixture.companyId, fixture.agentId, {
      issueId: fixture.issueId,
      projectId: null,
    });
    const invAfter = readCombinedMeter();
    expect(invBlock).toBeNull();
    expect(invAfter.statements - invBefore.statements).toBe(1);
    expect(invAfter.waits - invBefore.waits).toBe(1);
    expect(invAfter.transactions - invBefore.transactions).toBe(0);

    const resBefore = readCombinedMeter();
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      { issueId: fixture.issueId },
      undefined,
      fixture.agentId,
    );
    const resAfter = readCombinedMeter();
    expect(reservation.state).toBe("held");
    expect(reservation.reused).toBe(false);
    expect(resAfter.statements - resBefore.statements).toBe(1);
    expect(resAfter.waits - resBefore.waits).toBe(1);
    expect(resAfter.transactions - resBefore.transactions).toBe(0);

    const adapter = createPostgresRunDispatchAdapter(db);
    let dispatchedCalls = 0;
    const gateBefore = readCombinedMeter();
    const outcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId: fixture.companyId,
      runId: fixture.runId,
      expectedStatus: "running",
      reservationId: reservation.id,
      enforceContinuationOwnership: false,
      now: new Date(),
      dispatch: async () => {
        dispatchedCalls += 1;
        return "fast-dispatched";
      },
    });
    const gateAfter = readCombinedMeter();

    expect(outcome.dispatched).toBe(true);
    if (outcome.dispatched) {
      expect(await outcome.resultPromise).toBe("fast-dispatched");
    }
    expect(dispatchedCalls).toBe(1);
    expect(gateAfter.statements - gateBefore.statements).toBe(1);
    expect(gateAfter.waits - gateBefore.waits).toBe(1);
    expect(gateAfter.transactions - gateBefore.transactions).toBe(0);
    // Combined reserveRunBudget + dispatchResolvedInteractionIfCurrent = 2 statements / 2 waits total
    expect(gateAfter.waits - resBefore.waits).toBe(2);

    const [updatedRun] = await db
      .select({
        costAccountingPending: heartbeatRuns.costAccountingPending,
        usageJson: heartbeatRuns.usageJson,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(updatedRun?.costAccountingPending).toBe(true);
    const budgetDispatch = (updatedRun?.usageJson as Record<string, unknown> | null)?.budgetDispatch as
      | Record<string, unknown>
      | undefined;
    expect(budgetDispatch?.reservationId).toBe(reservation.id);
    expect(typeof budgetDispatch?.admittedAt).toBe("string");
    expect(typeof budgetDispatch?.handedOffAt).toBe("string");
  });

  it("still blocks dispatch when attempted_runs hard-stop, billed_cents hard-stop, scope pauses, or stale execution locks apply", async () => {
    const budgets = budgetService(db);
    const adapter = createPostgresRunDispatchAdapter(db);

    // 1. attempted_runs hard-stop policy reaching cap after reservation must block dispatch
    {
      const fixture = await seedFixture({ runStatus: "running" });
      await db.update(issues).set({ executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));
      const reservation = await reserveRunBudget(
        db,
        fixture.companyId,
        fixture.runId,
        null,
        { issueId: fixture.issueId },
        undefined,
        fixture.agentId,
      );
      await budgets.upsertPolicy(
        fixture.companyId,
        {
          scopeType: "company",
          scopeId: fixture.companyId,
          metric: "attempted_runs",
          windowKind: "rolling_24h",
          amount: 1,
          warnPercent: 80,
          hardStopEnabled: true,
        },
        fixture.userId,
      );
      await budgets.recordRunAttempt(fixture.companyId, {
        agentId: fixture.agentId,
        triggerKind: "manual",
      });
      const invocationBlock = await budgets.getInvocationBlock(fixture.companyId, fixture.agentId, {
        issueId: fixture.issueId,
        projectId: null,
      });
      expect(invocationBlock?.cause).toBe("budget_exhausted");

      let dispatched = false;
      const blocked = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: true,
        now: new Date(),
        dispatch: async () => {
          dispatched = true;
          return "should-not-dispatch";
        },
      });
      expect(dispatched).toBe(false);
      expect(blocked.dispatched).toBe(false);
      expect("admissionBlockReason" in blocked && blocked.admissionBlockReason).toBeTruthy();
    }

    // 2. billed_cents hard-stop policy exceeded after reservation must block dispatch
    {
      const fixture = await seedFixture({ runStatus: "running" });
      await db.update(issues).set({ executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));
      const reservation = await reserveRunBudget(
        db,
        fixture.companyId,
        fixture.runId,
        null,
        { issueId: fixture.issueId },
        undefined,
        fixture.agentId,
      );
      await budgets.upsertPolicy(
        fixture.companyId,
        {
          scopeType: "agent",
          scopeId: fixture.agentId,
          metric: "billed_cents",
          windowKind: "calendar_month_utc",
          amount: 100,
          warnPercent: 80,
          hardStopEnabled: true,
        },
        fixture.userId,
      );
      await db.insert(costEvents).values({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        usageKind: "agent",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "authoritative",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 100,
        costCents: 150,
        occurredAt: new Date(),
      });

      let dispatched = false;
      const blocked = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: true,
        now: new Date(),
        dispatch: async () => {
          dispatched = true;
          return "should-not-dispatch";
        },
      });
      expect(dispatched).toBe(false);
      expect(blocked.dispatched).toBe(false);
      expect("admissionBlockReason" in blocked && blocked.admissionBlockReason).toBeTruthy();
    }

    // 3. Company pause and agent pause must block dispatch
    {
      const companyPaused = await seedFixture({ runStatus: "running" });
      const res1 = await reserveRunBudget(
        db,
        companyPaused.companyId,
        companyPaused.runId,
        null,
        {},
        undefined,
        companyPaused.agentId,
      );
      await db
        .update(companies)
        .set({ pausedAt: new Date(), status: "paused" })
        .where(eq(companies.id, companyPaused.companyId));
      let dispatched1 = false;
      const blocked1 = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: companyPaused.companyId,
        runId: companyPaused.runId,
        expectedStatus: "running",
        reservationId: res1.id,
        enforceContinuationOwnership: false,
        now: new Date(),
        dispatch: async () => {
          dispatched1 = true;
          return "nope";
        },
      });
      expect(dispatched1).toBe(false);
      expect(blocked1).toMatchObject({ dispatched: false });

      const agentPaused = await seedFixture({ runStatus: "running" });
      const res2 = await reserveRunBudget(
        db,
        agentPaused.companyId,
        agentPaused.runId,
        null,
        {},
        undefined,
        agentPaused.agentId,
      );
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentPaused.agentId));
      let dispatched2 = false;
      const blocked2 = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: agentPaused.companyId,
        runId: agentPaused.runId,
        expectedStatus: "running",
        reservationId: res2.id,
        enforceContinuationOwnership: false,
        now: new Date(),
        dispatch: async () => {
          dispatched2 = true;
          return "nope";
        },
      });
      expect(dispatched2).toBe(false);
      expect(blocked2).toMatchObject({
        dispatched: false,
        admissionBlockReason: expect.stringContaining("Agent is paused"),
      });
    }

    // 4. Stale execution lock under enforceContinuationOwnership cancels the run and releases reservation
    {
      const stale = await seedFixture({ runStatus: "running" });
      // Leave issues.executionRunId = null (lock lost / stale continuation!)
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, stale.issueId));
      const reservation = await reserveRunBudget(
        db,
        stale.companyId,
        stale.runId,
        null,
        { issueId: stale.issueId },
        undefined,
        stale.agentId,
      );
      let dispatched = false;
      const cancelled = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: stale.companyId,
        runId: stale.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: true,
        now: new Date(),
        dispatch: async () => {
          dispatched = true;
          return "should-not-dispatch";
        },
      });
      expect(dispatched).toBe(false);
      expect(cancelled.dispatched).toBe(false);
      if (!cancelled.dispatched && "cancellation" in cancelled) {
        expect(cancelled.cancellation.outcome).toBe("cancelled");
      }
      const [cancelledRun] = await db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, stale.runId));
      expect(cancelledRun?.status).toBe("cancelled");
      expect(cancelledRun?.errorCode).toBe("issue_execution_lock_changed");
      const [skippedWake] = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, stale.wakeupRequestId));
      expect(skippedWake?.status).toBe("skipped");
    }

    // 5. Terminal/stale issue under enforceContinuationOwnership cancels even when executionRunId still matches
    {
      const terminalCont = await seedFixture({ runStatus: "running" });
      await db
        .update(heartbeatRuns)
        .set({ contextSnapshot: { issueId: terminalCont.issueId, wakeReason: "issue_assigned" } })
        .where(eq(heartbeatRuns.id, terminalCont.runId));
      await db
        .update(issues)
        .set({ executionRunId: terminalCont.runId, status: "cancelled" })
        .where(eq(issues.id, terminalCont.issueId));
      const reservation = await reserveRunBudget(
        db,
        terminalCont.companyId,
        terminalCont.runId,
        null,
        { issueId: terminalCont.issueId },
        undefined,
        terminalCont.agentId,
      );
      let dispatched = false;
      const cancelled = await adapter.dispatchResolvedInteractionIfCurrent({
        companyId: terminalCont.companyId,
        runId: terminalCont.runId,
        expectedStatus: "running",
        reservationId: reservation.id,
        enforceContinuationOwnership: true,
        now: new Date(),
        dispatch: async () => {
          dispatched = true;
          return "should-not-dispatch";
        },
      });
      expect(dispatched).toBe(false);
      expect(cancelled.dispatched).toBe(false);
      const [cancelledRun] = await db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, terminalCont.runId));
      expect(cancelledRun?.status).toBe("cancelled");
      expect(cancelledRun?.errorCode).toBe("issue_terminal_status");
    }
  });

  it("completes warm board-chat follow-up POST /api/issues/:id/comments -> direct-claim in <= 2 DB waits (0 BEGIN/COMMIT transactions) while preserving activity logging, idempotency, and pause holds", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const chatIssueId = randomUUID();
    const userId = `chat-user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Warm Chat Meter User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Warm Chat Meter Co",
      issuePrefix: `WCM${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm Chat Meter Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "antigravity" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: chatIssueId,
      companyId,
      identifier: "WCM-1",
      title: "Warm chat follow-up",
      status: "todo",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: "active",
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
    });

    let attemptSnapshot: {
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    } | null = null;
    let resolveAttempt!: (snap: {
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    }) => void;
    let attemptPromise = new Promise<{
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    }>((resolve) => {
      resolveAttempt = resolve;
    });

    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async ({ runId }) => {
        const snap = { runId, meterAtAttempt: readCombinedMeter() };
        attemptSnapshot = snap;
        resolveAttempt(snap);
        return "stop_before_prepare" as const;
      },
    };
    const hb = heartbeatService(db, hbOpts);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never, { heartbeatOptions: hbOpts }));
    app.use(errorHandler);

    try {
      // Turn 1: First owner turn (falls back to transactional path so chat.started is recorded)
      await instanceSettingsService(db).getGeneral();
      await instanceSettingsService(db).getExperimental();
      const turn1Res = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "First owner turn", clientRequestId: randomUUID() })
        .expect(201);
      expect(turn1Res.body.body).toBe("First owner turn");
      const turn1Attempt = await attemptPromise;
      await hb.drainActiveRunExecutions();
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, turn1Attempt.runId));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, chatIssueId));

      // Turn 2: Warm follow-up turn — must complete in <= 2 DB waits and 0 BEGIN/COMMIT transactions
      attemptSnapshot = null;
      attemptPromise = new Promise((resolve) => {
        resolveAttempt = resolve;
      });
      const warmClientRequestId = randomUUID();
      const beforeWarm = readCombinedMeter();
      const warmRes = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm follow-up message", clientRequestId: warmClientRequestId })
        .expect(201);
      const warmAttempt = await attemptPromise;
      await hb.drainActiveRunExecutions();

      expect(attemptSnapshot).toBeTruthy();
      const waitsToAttempt = warmAttempt.meterAtAttempt.waits - beforeWarm.waits;
      const txToAttempt = warmAttempt.meterAtAttempt.transactions - beforeWarm.transactions;
      expect(waitsToAttempt).toBeLessThanOrEqual(2);
      expect(txToAttempt).toBe(0);

      // Verify durable activity_log entry (`issue.comment_added`) and issue execution lock
      const [commentActivity] = await db
        .select({ action: activityLog.action, details: activityLog.details })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.entityId, chatIssueId),
            eq(activityLog.action, "issue.comment_added"),
          ),
        )
        .then((rows) =>
          rows.filter(
            (r) => (r.details as Record<string, unknown> | null)?.commentId === warmRes.body.id,
          ),
        );
      expect(commentActivity?.action).toBe("issue.comment_added");

      const [lockedIssue] = await db
        .select({ executionRunId: issues.executionRunId, conversationState: issues.conversationState })
        .from(issues)
        .where(eq(issues.id, chatIssueId));
      expect(lockedIssue?.executionRunId).toBe(warmAttempt.runId);
      expect(lockedIssue?.conversationState).toBe("active");

      // Idempotency retry with same clientRequestId returns existing comment without new run
      const runsBeforeRetry = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      const retryRes = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm follow-up message", clientRequestId: warmClientRequestId })
        .expect(201);
      expect(retryRes.body.id).toBe(warmRes.body.id);
      await hb.drainActiveRunExecutions();
      const runsAfterRetry = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(runsAfterRetry).toHaveLength(runsBeforeRetry.length);

      // Complete Turn 2, then prove active pause hold blocks Turn 3 with 409
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, warmAttempt.runId));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, chatIssueId));
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: chatIssueId,
        mode: "pause",
        status: "active",
        reason: "Paused for verification",
      });
      await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Blocked while paused", clientRequestId: randomUUID() })
        .expect(409);
    } finally {
      await hb.drainActiveRunExecutions();
    }
  });

  it("enforces maxConcurrentRuns across two independent DB connections when two warm chat comments race on different issues for the same agent", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const chatIssue1 = randomUUID();
    const chatIssue2 = randomUUID();
    const userId1 = `chat-race-1-${randomUUID()}`;
    const userId2 = `chat-race-2-${randomUUID()}`;
    createdUserIds.push(userId1, userId2);

    await db.insert(authUsers).values([
      {
        id: userId1,
        name: "Two Conn Race User 1",
        email: `${userId1}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: userId2,
        name: "Two Conn Race User 2",
        email: `${userId2}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(companies).values({
      id: companyId,
      name: "Two Conn Race Co",
      issuePrefix: `TCR${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: userId1,
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId,
        principalType: "user",
        principalId: userId2,
        status: "active",
        membershipRole: "owner",
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Single Slot Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "antigravity" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values([
      {
        id: chatIssue1,
        companyId,
        identifier: "TCR-1",
        title: "Warm chat 1",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId1,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: userId1,
        responsibleUserId: userId1,
      },
      {
        id: chatIssue2,
        companyId,
        identifier: "TCR-2",
        title: "Warm chat 2",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId2,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: userId2,
        responsibleUserId: userId2,
      },
    ]);
    // Seed prior owner comment + delivered wakeup on both chats so both are eligible warm follow-up turns
    for (const [issueId, ownerUserId] of [
      [chatIssue1, userId1],
      [chatIssue2, userId2],
    ] as const) {
      const seedCommentId = randomUUID();
      await db.insert(issueComments).values({
        id: seedCommentId,
        companyId,
        issueId,
        authorUserId: ownerUserId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `seed-${seedCommentId}`,
        body: "prior turn",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${seedCommentId}`,
        requestedByActorType: "user",
        requestedByActorId: ownerUserId,
        payload: { issueId, commentId: seedCommentId },
      });
    }

    const db1 = createDb(databaseUrl, { maxConnections: 2 });
    const db2 = createDb(databaseUrl, { maxConnections: 2 });
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async () => "stop_before_prepare" as const,
    };
    const makeApp = (conn: ReturnType<typeof createDb>, actorUserId: string) => {
      const a = express();
      a.use(express.json());
      a.use((req, _res, next) => {
        req.actor = {
          type: "board",
          source: "session",
          userId: actorUserId,
          companyIds: [companyId],
          isInstanceAdmin: false,
        };
        next();
      });
      a.use("/api", issueRoutes(conn, {} as never, { heartbeatOptions: hbOpts }));
      a.use(errorHandler);
      return a;
    };
    const app1 = makeApp(db1, userId1);
    const app2 = makeApp(db2, userId2);
    try {
      await Promise.all([
        instanceSettingsService(db1).getGeneral(),
        instanceSettingsService(db1).getExperimental(),
        instanceSettingsService(db2).getGeneral(),
        instanceSettingsService(db2).getExperimental(),
      ]);

      const [res1, res2] = await Promise.all([
        request(app1)
          .post(`/api/issues/${chatIssue1}/comments`)
          .send({ body: "Concurrent warm turn A", clientRequestId: randomUUID() }),
        request(app2)
          .post(`/api/issues/${chatIssue2}/comments`)
          .send({ body: "Concurrent warm turn B", clientRequestId: randomUUID() }),
      ]);
      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);

      const agentRuns = await db
        .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(agentRuns).toHaveLength(2);
      const runningRuns = agentRuns.filter((r) => r.status === "running");
      const queuedRuns = agentRuns.filter((r) => r.status === "queued");
      expect(runningRuns).toHaveLength(1);
      expect(queuedRuns).toHaveLength(1);
    } finally {
      await heartbeatService(db1, hbOpts).drainActiveRunExecutions();
      await heartbeatService(db2, hbOpts).drainActiveRunExecutions();
      await db1.$client.end({ timeout: 1 });
      await db2.$client.end({ timeout: 1 });
    }
  });

  it("reserves nonzero reservationCents when policy publication overlaps reserveRunBudget", async () => {
    const fixture = await seedFixture({ runStatus: "running" });
    const writerDb = createDb(databaseUrl, { maxConnections: 2 });
    let releasePolicyTx!: () => void;
    const policyTxGate = new Promise<void>((resolve) => {
      releasePolicyTx = resolve;
    });
    let resolveLocksHeld!: () => void;
    const locksHeldPromise = new Promise<void>((resolve) => {
      resolveLocksHeld = resolve;
    });

    try {
      // Simulate an in-flight budget policy publication holding scope locks (like fenceBudgetPolicies)
      // while inserting an active policy below its spending limit with reservationCents = 400.
      const policyPublishPromise = writerDb.transaction(async (tx) => {
        await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, fixture.companyId))
          .for("no key update");
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, fixture.companyId), eq(agents.id, fixture.agentId)))
          .for("no key update");
        await tx.insert(budgetPolicies).values({
          companyId: fixture.companyId,
          scopeType: "agent",
          scopeId: fixture.agentId,
          metric: "billed_cents",
          windowKind: "calendar_month_utc",
          amount: 1000,
          reservationCents: "400",
          warnPercent: 80,
          hardStopEnabled: true,
          notifyEnabled: true,
          isActive: true,
        });
        await tx
          .update(companies)
          .set({ updatedAt: sql`clock_timestamp()` })
          .where(eq(companies.id, fixture.companyId));
        resolveLocksHeld();
        await policyTxGate;
      });

      await locksHeldPromise;
      const acctConn = accountingDb(db);
      const prevAcctTx = acctConn.transaction;
      let fallbackTxEntered = 0;
      acctConn.transaction = (async function (this: unknown, ...args: Parameters<typeof prevAcctTx>) {
        fallbackTxEntered += 1;
        releasePolicyTx();
        return prevAcctTx.apply(this, args);
      }) as typeof prevAcctTx;

      try {
        const reservePromise = reserveRunBudget(
          db,
          fixture.companyId,
          fixture.runId,
          null,
          {},
          undefined,
          fixture.agentId,
        );
        const [, reservation] = await Promise.all([policyPublishPromise, reservePromise]);
        expect(fallbackTxEntered).toBe(1);
        expect(Number(reservation.amountCents)).toBe(400);
      } finally {
        acctConn.transaction = prevAcctTx;
      }
    } finally {
      releasePolicyTx();
      await writerDb.$client.end({ timeout: 1 });
    }
  });

  it("registers real pre-write work-signal intent and retains uncertain single-statement writes until the statement fence lock releases", async () => {
    const events: string[] = [];
    const topic = DELIVERY_QUEUES.budgetEnforcement;
    const unsub = subscribeDatabaseWork(accountingDb(db), topic, (event) => {
      events.push(event);
    });
    const holderDb = createDb(databaseUrl, { maxConnections: 1 });
    let releaseBackendLock!: () => void;
    const backendLockGate = new Promise<void>((resolve) => {
      releaseBackendLock = resolve;
    });
    let resolveBackendHeld!: () => void;
    const backendHeldPromise = new Promise<void>((resolve) => {
      resolveBackendHeld = resolve;
    });

    try {
      let capturedToken = "";
      let backendHolderPromise: Promise<void> | null = null;
      await expect(
        withSingleStatementDatabaseWork(
          accountingDb(db),
          async (workConn, { statementFenceToken }) => {
            capturedToken = statementFenceToken;
            await signalDatabaseWork(workConn, topic, "company-hint");
            // Simulate the PostgreSQL backend still holding the statement's transaction-scoped
            // advisory lock when the client socket drops with a transport error.
            backendHolderPromise = holderDb.transaction(async (tx) => {
              await tx.execute(
                sql`select pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0))`,
              );
              resolveBackendHeld();
              await backendLockGate;
            });
            await backendHeldPromise;
            throw new Error("simulated connection reset during CTE execution");
          },
        ),
      ).rejects.toThrow("simulated connection reset during CTE execution");

      expect(capturedToken).toBeTruthy();
      // Intent was published before the write, and premature "settled" was NOT published on uncertain error!
      expect(events).toEqual(["intent"]);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(true);

      // While PostgreSQL still holds the statement fence advisory lock, reconcileDatabaseWork keeps it pending
      await reconcileDatabaseWork(accountingDb(db), topic);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(true);
      expect(events).toEqual(["intent"]);

      // Once the orphaned PostgreSQL transaction finishes (commits or aborts), reconcileDatabaseWork settles it
      releaseBackendLock();
      await backendHolderPromise;
      await reconcileDatabaseWork(accountingDb(db), topic);
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(false);
      expect(events).toEqual(["intent", "settled"]);

      // A DrizzleQueryError wrapping a confirmed PostgresError settles immediately without remaining uncertain
      events.length = 0;
      await expect(
        withSingleStatementDatabaseWork(accountingDb(db), async (workConn) => {
          await signalDatabaseWork(workConn, topic, "aborted-hint");
          await accountingDb(db).execute(sql`select 1 from "nonexistent_table_for_work_signal_abort_test"`);
        }),
      ).rejects.toThrow();
      expect(databaseWorkPending(accountingDb(db), topic)).toBe(false);
      expect(events).toEqual(["intent", "settled"]);
    } finally {
      releaseBackendLock();
      unsub();
      await holderDb.$client.end({ timeout: 1 });
    }
  });

  it("falls back cleanly across Drizzle error.cause 55P03 on actual held-row NOWAIT conflicts in dispatchResolvedInteractionIfCurrent and warm board-chat intake", async () => {
    // 1. dispatchResolvedInteractionIfCurrent hitting FOR SHARE NOWAIT conflict on companies/agents
    const fixture = await seedFixture({ runStatus: "running" });
    await db.update(issues).set({ executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId));
    const reservation = await reserveRunBudget(
      db,
      fixture.companyId,
      fixture.runId,
      null,
      { issueId: fixture.issueId },
      undefined,
      fixture.agentId,
    );

    const holderDb = createDb(databaseUrl, { maxConnections: 1 });
    const adapter = createPostgresRunDispatchAdapter(db);
    try {
      let releaseDispatchHold!: () => void;
      const dispatchHoldGate = new Promise<void>((resolve) => {
        releaseDispatchHold = resolve;
      });
      let resolveDispatchHeld!: () => void;
      const dispatchHeldPromise = new Promise<void>((resolve) => {
        resolveDispatchHeld = resolve;
      });

      const holdTxPromise = holderDb.transaction(async (tx) => {
        await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, fixture.companyId))
          .for("update");
        resolveDispatchHeld();
        await dispatchHoldGate;
      });
      await dispatchHeldPromise;

      const acctConn = accountingDb(db);
      const prevAcctTx = acctConn.transaction;
      let dispatchFallbackEntered = 0;
      acctConn.transaction = (async function (this: unknown, ...args: Parameters<typeof prevAcctTx>) {
        dispatchFallbackEntered += 1;
        releaseDispatchHold();
        return prevAcctTx.apply(this, args);
      }) as typeof prevAcctTx;

      try {
        const [, outcome] = await Promise.all([
          holdTxPromise,
          adapter.dispatchResolvedInteractionIfCurrent({
            companyId: fixture.companyId,
            runId: fixture.runId,
            expectedStatus: "running",
            reservationId: reservation.id,
            enforceContinuationOwnership: false,
            now: new Date(),
            dispatch: async () => "dispatched-after-55p03-fallback",
          }),
        ]);
        expect(dispatchFallbackEntered).toBeGreaterThanOrEqual(1);
        expect(outcome.dispatched).toBe(true);
        if (outcome.dispatched) {
          expect(await outcome.resultPromise).toBe("dispatched-after-55p03-fallback");
        }
      } finally {
        releaseDispatchHold();
        acctConn.transaction = prevAcctTx;
      }

      // 2. Warm board-chat POST /api/issues/:id/comments hitting FOR NO KEY UPDATE NOWAIT conflict on agents
      const chatCompanyId = randomUUID();
      createdCompanyIds.push(chatCompanyId);
      const chatAgentId = randomUUID();
      const chatIssueId = randomUUID();
      const chatUserId = `lock-conflict-user-${randomUUID()}`;
      createdUserIds.push(chatUserId);

      await db.insert(authUsers).values({
        id: chatUserId,
        name: "Lock Conflict User",
        email: `${chatUserId}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(companies).values({
        id: chatCompanyId,
        name: "Lock Conflict Co",
        issuePrefix: `LCC${chatCompanyId.slice(0, 4).toUpperCase()}`,
      });
      await db.insert(companyMemberships).values({
        companyId: chatCompanyId,
        principalType: "user",
        principalId: chatUserId,
        status: "active",
        membershipRole: "owner",
      });
      await db.insert(agents).values({
        id: chatAgentId,
        companyId: chatCompanyId,
        name: "Lock Conflict Agent",
        role: "engineer",
        status: "idle",
        lifecycleState: "ready",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "antigravity" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      });
      await db.insert(issues).values({
        id: chatIssueId,
        companyId: chatCompanyId,
        identifier: "LCC-1",
        title: "Lock conflict warm chat",
        status: "in_review",
        assigneeAgentId: chatAgentId,
        conversationAgentId: chatAgentId,
        conversationUserId: chatUserId,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: chatUserId,
        responsibleUserId: chatUserId,
      });
      const seedCommentId = randomUUID();
      await db.insert(issueComments).values({
        id: seedCommentId,
        companyId: chatCompanyId,
        issueId: chatIssueId,
        authorUserId: chatUserId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `seed-${seedCommentId}`,
        body: "prior turn",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId: chatCompanyId,
        agentId: chatAgentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${seedCommentId}`,
        requestedByActorType: "user",
        requestedByActorId: chatUserId,
        payload: { issueId: chatIssueId, commentId: seedCommentId },
      });

      const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async () => "stop_before_prepare" as const,
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          source: "session",
          userId: chatUserId,
          companyIds: [chatCompanyId],
          isInstanceAdmin: false,
        };
        next();
      });
      app.use("/api", issueRoutes(db, {} as never, { heartbeatOptions: hbOpts }));
      app.use(errorHandler);

      let releaseAgentHold!: () => void;
      const agentHoldGate = new Promise<void>((resolve) => {
        releaseAgentHold = resolve;
      });
      let resolveAgentHeld!: () => void;
      const agentHeldPromise = new Promise<void>((resolve) => {
        resolveAgentHeld = resolve;
      });

      const agentHoldPromise = holderDb.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, chatCompanyId), eq(agents.id, chatAgentId)))
          .for("no key update");
        resolveAgentHeld();
        await agentHoldGate;
      });
      await agentHeldPromise;

      const prevChatTx = db.transaction;
      let chatFallbackEntered = 0;
      db.transaction = (async function (this: unknown, ...args: Parameters<typeof prevChatTx>) {
        chatFallbackEntered += 1;
        releaseAgentHold();
        return prevChatTx.apply(this, args);
      }) as typeof prevChatTx;

      try {
        const [, chatRes] = await Promise.all([
          agentHoldPromise,
          request(app)
            .post(`/api/issues/${chatIssueId}/comments`)
            .send({ body: "Warm turn during held agent row", clientRequestId: randomUUID() }),
        ]);
        expect(chatRes.status).toBe(201);
        expect(chatFallbackEntered).toBeGreaterThanOrEqual(1);
      } finally {
        releaseAgentHold();
        db.transaction = prevChatTx;
        await heartbeatService(db, hbOpts).drainActiveRunExecutions();
      }
    } finally {
      await holderDb.$client.end({ timeout: 1 });
    }
  });

  it("refreshes stale runStartHandover before warm board-chat admission and handles malformed rejected interaction commentId values safely", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const chatIssueId = randomUUID();
    const userId = `handover-user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Handover Refresh User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Handover Refresh Co",
      issuePrefix: `HRC${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Handover Refresh Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "antigravity" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: chatIssueId,
      companyId,
      identifier: "HRC-1",
      title: "Handover refresh warm chat",
      status: "in_review",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: "waiting",
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    const seedCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: seedCommentId,
      companyId,
      issueId: chatIssueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `seed-${seedCommentId}`,
      body: "prior turn",
    });
    await db.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      status: "completed",
      idempotencyKey: `conversation-comment:${seedCommentId}`,
      requestedByActorType: "user",
      requestedByActorId: userId,
      payload: { issueId: chatIssueId, commentId: seedCommentId },
    });
    // Seed a rejected ask_user_questions row with a malformed non-UUID commentId
    // to verify textAsUuid(skipped.result->>'commentId') = prior_c.id never errors.
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: chatIssueId,
      kind: "ask_user_questions",
      status: "rejected",
      payload: {
        version: 1,
        questions: [
          {
            id: "q1",
            prompt: "Test?",
            selectionMode: "single",
            required: true,
            options: [{ id: "a", label: "A" }],
          },
        ],
      },
      result: { commentId: "not-a-valid-uuid" } as never,
    });

    let yielding = false;
    let refreshOnNextCheck = true;
    let refreshCalls = 0;
    let startedAttempts = 0;
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      runStartHandover: {
        isYielding: () => yielding,
        refreshIfStale: () => {
          if (!refreshOnNextCheck) return null;
          refreshOnNextCheck = false;
          refreshCalls += 1;
          yielding = true;
          return Promise.resolve();
        },
      },
      onExecuteRunAttemptStart: async () => {
        startedAttempts += 1;
        return "stop_before_prepare" as const;
      },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never, { heartbeatOptions: hbOpts }));
    app.use(errorHandler);

    try {
      // 1. Stale handover refreshes to yielding=true, preventing this departing server
      // from claiming a running run while leaving the run queued for the replacement server.
      const res1 = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Turn during handover yield", clientRequestId: randomUUID() })
        .expect(201);
      expect(res1.body.body).toBe("Turn during handover yield");
      expect(refreshCalls).toBeGreaterThanOrEqual(1);
      expect(startedAttempts).toBe(0);

      const runsAfterYield = await db
        .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(runsAfterYield).toHaveLength(1);
      expect(runsAfterYield[0]?.status).toBe("queued");

      // Clean up the queued run so we can verify malformed rejected commentId on the warm CTE path too
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runsAfterYield[0]!.id));
      await db
        .update(agentWakeupRequests)
        .set({ status: "completed", finishedAt: new Date() })
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.runId, runsAfterYield[0]!.id),
          ),
        );

      // 2. With handover open (yielding=false, refreshIfStale()===null), the warm CTE fastpath
      // succeeds in <= 2 DB waits even with the malformed rejected commentId row present.
      yielding = false;
      const beforeWarm = readCombinedMeter();
      await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm turn with malformed rejected interaction", clientRequestId: randomUUID() })
        .expect(201);
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
      const afterWarm = readCombinedMeter();
      expect(startedAttempts).toBe(1);
      expect(afterWarm.transactions - beforeWarm.transactions).toBe(0);
    } finally {
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
    }
  });

  it("keeps legacy adapters (such as http) on the held-lock transactional dispatch handoff so Stop cannot complete before callback entry", async () => {
    const httpFixture = await seedFixture({
      runStatus: "running",
      adapterType: "http",
      runtimeMode: "legacy",
    });
    await db
      .update(issues)
      .set({ executionRunId: httpFixture.runId })
      .where(eq(issues.id, httpFixture.issueId));

    const reservation = await reserveRunBudget(
      db,
      httpFixture.companyId,
      httpFixture.runId,
      null,
      { issueId: httpFixture.issueId },
      undefined,
      httpFixture.agentId,
    );

    const adapter = createPostgresRunDispatchAdapter(db);
    let loggedBeforeDispatchEntry: string[] = [];
    primaryMeter.startLog();
    const beforeGate = readCombinedMeter();
    const outcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId: httpFixture.companyId,
      runId: httpFixture.runId,
      expectedStatus: "running",
      reservationId: reservation.id,
      enforceContinuationOwnership: false,
      now: new Date(),
      dispatch: async () => {
        // Snapshot statements sent on primary db up to synchronous callback entry:
        // `withRunOwnershipLocks` must still be inside its open transaction holding
        // `heartbeat_runs FOR UPDATE` (BEGIN + FOR UPDATE + UPDATE, before COMMIT).
        loggedBeforeDispatchEntry = primaryMeter.stopLog().map((entry) => entry.sql.trim());
        return "http-dispatched-under-lock";
      },
    });
    const afterGate = readCombinedMeter();

    expect(outcome.dispatched).toBe(true);
    if (outcome.dispatched) {
      expect(await outcome.resultPromise).toBe("http-dispatched-under-lock");
    }
    // Legacy `http` run fell back to the 2-phase transactional handoff (not the 0-tx CTE)
    expect(afterGate.transactions - beforeGate.transactions).toBeGreaterThanOrEqual(2);
    expect(
      loggedBeforeDispatchEntry.some((stmt) => /for\s+update/i.test(stmt) && /"heartbeat_runs"/i.test(stmt)),
    ).toBe(true);
    // The final statement observed synchronously at `input.dispatch` entry is the
    // handedOffAt UPDATE, NOT COMMIT — proving the row lock is still held at callback entry.
    expect(loggedBeforeDispatchEntry.at(-1) ?? "").toMatch(/^update\s+"heartbeat_runs"/i);
  });

  it("returns 1 CTE row when DB work notifications are enabled and safely handles non-UUID wakeup idempotency keys without casting uc.id", async () => {
    const notifyDb = createDb(databaseUrl);
    const notifyAccDb = accountingDb(notifyDb);
    const listener = createDb(databaseUrl, { maxConnections: 1 });
    enableDatabaseWorkNotifications(notifyDb);

    const receivedPayloads: Array<{ topic: string; hints?: string[] }> = [];
    const listenSub = await listener.$client.listen(DATABASE_WORK_CHANNEL, (payload) => {
      receivedPayloads.push(JSON.parse(payload) as { topic: string; hints?: string[] });
    });

    try {
      const companyId = randomUUID();
      createdCompanyIds.push(companyId);
      const agentId = randomUUID();
      const chatIssueId = randomUUID();
      const userId = `notify-user-${randomUUID()}`;
      createdUserIds.push(userId);

      await notifyDb.insert(authUsers).values({
        id: userId,
        name: "Notify Test User",
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await notifyDb.insert(companies).values({
        id: companyId,
        name: "Notify Single Row Co",
        issuePrefix: `NSR${companyId.slice(0, 4).toUpperCase()}`,
      });
      await notifyDb.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "owner",
      });
      await notifyDb.insert(agents).values({
        id: agentId,
        companyId,
        name: "Notify Single Row Agent",
        role: "engineer",
        status: "idle",
        lifecycleState: "ready",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "antigravity" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      });
      await notifyDb.insert(issues).values({
        id: chatIssueId,
        companyId,
        identifier: "NSR-1",
        title: "Single-row notified CTE chat",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
      });
      const seedCommentId = randomUUID();
      await notifyDb.insert(issueComments).values({
        id: seedCommentId,
        companyId,
        issueId: chatIssueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `seed-${seedCommentId}`,
        body: "seed delivered comment",
      });
      // Seed malformed non-UUID wakeup keys alongside the valid seed receipt to verify
      // the undelivered-comment check never casts non-UUID text unsafely or throws 22P02.
      await notifyDb.insert(agentWakeupRequests).values([
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: "task-retry:not-a-uuid",
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: "conversation-comment:not-a-valid-uuid",
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: `conversation-comment:${seedCommentId}:extra`,
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: `conversation-comment:${seedCommentId}`,
          requestedByActorType: "user",
          requestedByActorId: userId,
          payload: { issueId: chatIssueId, commentId: seedCommentId },
        },
      ]);

      const observedChatCteRowCounts: number[] = [];
      const origPrimaryExecute = notifyDb.execute.bind(notifyDb);
      const primarySpy = vi
        .spyOn(notifyDb, "execute")
        .mockImplementation((async (...args: Parameters<typeof origPrimaryExecute>) => {
          const res = await origPrimaryExecute(...args);
          const rows = Array.isArray(res)
            ? res
            : ((res as { rows?: unknown[] } | null | undefined)?.rows ?? []);
          if (
            rows.length > 0 &&
            typeof rows[0] === "object" &&
            rows[0] !== null &&
            "activity__id" in (rows[0] as Record<string, unknown>)
          ) {
            observedChatCteRowCounts.push(rows.length);
          }
          return res;
        }) as typeof notifyDb.execute);

      let claimedRunId: string | null = null;
      const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ runId }) => {
          claimedRunId = runId;
          return "stop_before_prepare" as const;
        },
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          source: "session",
          userId,
          companyIds: [companyId],
          isInstanceAdmin: false,
        };
        next();
      });
      app.use("/api", issueRoutes(notifyDb, {} as never, { heartbeatOptions: hbOpts }));
      app.use(errorHandler);

      try {
        await request(app)
          .post(`/api/issues/${chatIssueId}/comments`)
          .send({ body: "Warm turn with DB notifications enabled", clientRequestId: randomUUID() })
          .expect(201);
        await heartbeatService(notifyDb, hbOpts).drainActiveRunExecutions();
        await vi.waitFor(
          () =>
            expect(
              receivedPayloads
                .filter((p) => JSON.stringify(p.hints ?? []).includes(chatIssueId))
                .map((p) => p.topic),
            ).toEqual(
              expect.arrayContaining([
                DELIVERY_QUEUES.mcpEvents,
                DELIVERY_QUEUES.chatRunMilestones,
              ]),
            ),
          { timeout: 5_000 },
        );
      } finally {
        primarySpy.mockRestore();
      }

      expect(claimedRunId).toBeTruthy();
      // Warm chat registers >10 commit notifications, yet the CTE must return exactly 1 row
      expect(observedChatCteRowCounts).toEqual([1]);
      expect(
        receivedPayloads.filter((p) => {
          const serializedHints = JSON.stringify(p.hints ?? []);
          return serializedHints.includes(companyId) || serializedHints.includes(chatIssueId);
        }).length,
      ).toBeGreaterThan(5);

      // Verify reserveRunBudget CTE also returns exactly 1 row when DB notifications are enabled
      const observedReserveCteRowCounts: number[] = [];
      const origAccExecute = notifyAccDb.execute.bind(notifyAccDb);
      const accSpy = vi
        .spyOn(notifyAccDb, "execute")
        .mockImplementation((async (...args: Parameters<typeof origAccExecute>) => {
          const res = await origAccExecute(...args);
          const rows = Array.isArray(res)
            ? res
            : ((res as { rows?: unknown[] } | null | undefined)?.rows ?? []);
          if (
            rows.length > 0 &&
            typeof rows[0] === "object" &&
            rows[0] !== null &&
            "amount_cents" in (rows[0] as Record<string, unknown>) &&
            "provider_started_at" in (rows[0] as Record<string, unknown>)
          ) {
            observedReserveCteRowCounts.push(rows.length);
          }
          return res;
        }) as typeof notifyAccDb.execute);

      try {
        const reservation = await reserveRunBudget(
          notifyDb,
          companyId,
          claimedRunId!,
          null,
          { issueId: chatIssueId },
          undefined,
          agentId,
        );
        expect(reservation.reused).toBe(false);
        await vi.waitFor(
          () =>
            expect(
              receivedPayloads.some(
                (p) =>
                  p.topic === DELIVERY_QUEUES.budgetEnforcement &&
                  (p.hints ?? []).includes(companyId),
              ),
            ).toBe(true),
          { timeout: 5_000 },
        );
      } finally {
        accSpy.mockRestore();
      }
      expect(observedReserveCteRowCounts).toEqual([1]);

      // Finally, release the claimed run and seed an undelivered user comment whose only
      // wake key has a `:extra` suffix so we prove non-exact keys do NOT falsely match `uc.id`.
      await notifyDb
        .update(issues)
        .set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
        .where(eq(issues.id, chatIssueId));
      await notifyDb
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, claimedRunId!));

      const undeliveredCommentId = randomUUID();
      await notifyDb.insert(issueComments).values({
        id: undeliveredCommentId,
        companyId,
        issueId: chatIssueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `undeliv-${undeliveredCommentId}`,
        body: "undelivered user comment with suffixed wake key",
      });
      await notifyDb.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${undeliveredCommentId}:extra`,
        requestedByActorType: "user",
        requestedByActorId: userId,
      });

      let fallbackTransactions = 0;
      const prevTx = notifyDb.transaction;
      notifyDb.transaction = (async function (this: unknown, ...args: Parameters<typeof prevTx>) {
        fallbackTransactions += 1;
        return prevTx.apply(this, args);
      }) as typeof prevTx;
      try {
        await request(app)
          .post(`/api/issues/${chatIssueId}/comments`)
          .send({ body: "Follow-up blocked by undelivered comment", clientRequestId: randomUUID() })
          .expect(201);
        await heartbeatService(notifyDb, hbOpts).drainActiveRunExecutions();
      } finally {
        notifyDb.transaction = prevTx;
      }
      expect(fallbackTransactions).toBeGreaterThanOrEqual(1);
    } finally {
      await listenSub.unlisten();
      await notifyDb.$client.end({ timeout: 1 });
      await listener.$client.end({ timeout: 1 });
    }
  });
});
