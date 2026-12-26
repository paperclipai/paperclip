import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueTreeHolds,
  issues,
  projects,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { withQueuedCommentIdsInWakePayload } from "../lib/queued-comment-context.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { recheckAdmittedRunBudgetReadOnly } from "../services/budgets.js";
import {
  recheckRunBudgetReservationInTransaction,
  reserveRunBudget,
} from "../services/budget-reservations.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { captureClientQueries, captureTransactionQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Round 16 queue and dispatch admission optimizations", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-queue-admit-r2-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(budgetReservations).where(inArray(budgetReservations.companyId, createdCompanyIds));
      await db.delete(budgetIncidents).where(inArray(budgetIncidents.companyId, createdCompanyIds));
      await db.delete(budgetPolicies).where(inArray(budgetPolicies.companyId, createdCompanyIds));
      await db.delete(issueTreeHolds).where(inArray(issueTreeHolds.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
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
    if (cleanupDb) await cleanupDb();
  });

  async function seedFixture(opts: { paused?: boolean; runStatus?: "queued" | "running"; agentStatus?: "idle" | "paused" } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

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
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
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
      wakeupRequestId,
      status: opts.runStatus ?? "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: userId,
      runtimeMode: "native",
      contextSnapshot: {
        issueId,
        wakeCommentId: commentId,
        wakeCommentIds: [commentId],
        wakeReason: "issue_commented",
      },
    });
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
});
