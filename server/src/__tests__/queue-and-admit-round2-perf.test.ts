import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  costEvents,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { budgetService, recheckAdmittedRunBudgetReadOnly } from "../services/budgets.js";
import {
  recheckRunBudgetReservationInTransaction,
  reserveRunBudget,
} from "../services/budget-reservations.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { captureClientQueries, captureTransactionQueries } from "./helpers/query-plan.js";
import {
  createRound2IntakeAdmitHarness,
  getRound2IntakeAdmitDatabaseSupport,
  type Round2IntakeAdmitHarness,
} from "./helpers/round2-intake-admit-fixture.js";

const { externalDatabaseUrl, supported } = await getRound2IntakeAdmitDatabaseSupport();

describe.skipIf(!supported)("Round 16 and Round 2 queue, budget reservation, and dispatch admission", () => {
  let harness: Round2IntakeAdmitHarness;

  beforeAll(async () => {
    harness = await createRound2IntakeAdmitHarness(
      externalDatabaseUrl,
      "paperclip-queue-admit-r2-",
    );
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.teardown();
  });

  it("skips duplicate budget_reservations query in recheckAdmittedRunBudgetReadOnly when reservationAmountCents is provided", async () => {
    const { db, seedFixture } = harness;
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
    const { db, seedFixture } = harness;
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
    const preTxHintSelects = queries.filter((entry) =>
      /from\s+"heartbeat_runs"\s+left\s+join\s+"budget_reservations"/i.test(entry.query),
    );
    expect(preTxHintSelects).toHaveLength(1);
  });

  it("preserves fail-closed error precedence in pipelined reserveRunBudget when company or project is missing", async () => {
    const { db, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "running" });
    await expect(
      reserveRunBudget(db, randomUUID(), fixture.runId, randomUUID(), {}, undefined, fixture.agentId),
    ).rejects.toThrow("Company not found");
    await expect(
      reserveRunBudget(db, fixture.companyId, fixture.runId, randomUUID(), {}, undefined, fixture.agentId),
    ).rejects.toThrow("Budget project not found");
  });

  it("preserves strict SQL lock dispatch order (companies -> projects -> agents -> issues -> heartbeat_runs) in pipelined reserveRunBudget and dispatchResolvedInteractionIfCurrent", async () => {
    const { db, seedFixture } = harness;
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
    const { db, seedFixture } = harness;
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
    const { db, seedFixture } = harness;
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
    const { db, seedFixture } = harness;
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
    const { db, readCombinedMeter, seedFixture } = harness;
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
    const { db, seedFixture } = harness;
    const budgets = budgetService(db);
    const adapter = createPostgresRunDispatchAdapter(db);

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

    {
      const stale = await seedFixture({ runStatus: "running" });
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

  it("fast-paths recordRunAttempt and markRunAttemptPreLeaseFailed in 1 lock-free read without blocking behind companies FOR SHARE when no active attempted_runs policy exists", async () => {
    const { db, readCombinedMeter, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "queued" });
    const budgets = budgetService(db);

    let releaseCompanyShareLock!: () => void;
    const companyShareLockHeld = new Promise<void>((resolve) => {
      releaseCompanyShareLock = resolve;
    });
    let markLockAcquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      markLockAcquired = resolve;
    });

    const lockHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, fixture.companyId))
        .for("share");
      markLockAcquired();
      await companyShareLockHeld;
    });

    const pendingOps: Promise<unknown>[] = [];
    const raceBounded = async <T>(label: string, op: Promise<T>): Promise<T> => {
      pendingOps.push(op);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          op,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} blocked behind companies FOR SHARE`)), 5_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    await lockAcquired;
    try {
      const attemptBefore = readCombinedMeter();
      const attemptResult = await raceBounded(
        "recordRunAttempt",
        budgets.recordRunAttempt(fixture.companyId, {
          agentId: fixture.agentId,
          heartbeatRunId: fixture.runId,
          triggerKind: "manual",
        }),
      );
      const attemptAfter = readCombinedMeter();
      expect(attemptResult).toEqual({ allowed: true, block: null });
      expect(attemptAfter.statements - attemptBefore.statements).toBe(1);
      expect(attemptAfter.waits - attemptBefore.waits).toBe(1);
      expect(attemptAfter.transactions - attemptBefore.transactions).toBe(0);

      const preLeaseBefore = readCombinedMeter();
      await raceBounded(
        "markRunAttemptPreLeaseFailed",
        budgets.markRunAttemptPreLeaseFailed(fixture.companyId, {
          agentId: fixture.agentId,
          heartbeatRunId: fixture.runId,
          triggerKind: "manual",
        }),
      );
      const preLeaseAfter = readCombinedMeter();
      expect(preLeaseAfter.statements - preLeaseBefore.statements).toBe(1);
      expect(preLeaseAfter.waits - preLeaseBefore.waits).toBe(1);
      expect(preLeaseAfter.transactions - preLeaseBefore.transactions).toBe(0);
    } finally {
      releaseCompanyShareLock();
      await Promise.allSettled([lockHolder, ...pendingOps]);
    }

    await expect(
      budgets.recordRunAttempt(randomUUID(), {
        agentId: fixture.agentId,
        triggerKind: "manual",
      }),
    ).rejects.toThrow("Company not found");
    await expect(
      budgets.markRunAttemptPreLeaseFailed(randomUUID(), {
        agentId: fixture.agentId,
        triggerKind: "manual",
      }),
    ).rejects.toThrow("Company not found");
  });

  it("keeps reserveRunBudget and dispatchResolvedInteractionIfCurrent on the 1-wait CTE fast path when only an unrelated agent has an active budget policy", async () => {
    const { db, readCombinedMeter, seedFixture } = harness;
    const fixture = await seedFixture({ runStatus: "running" });
    await db
      .update(issues)
      .set({ executionRunId: fixture.runId })
      .where(eq(issues.id, fixture.issueId));

    const unrelatedAgentId = randomUUID();
    const now = new Date();
    await db.insert(agents).values({
      id: unrelatedAgentId,
      companyId: fixture.companyId,
      name: "Unrelated Canary Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    });

    const budgets = budgetService(db);
    await budgets.upsertPolicy(
      fixture.companyId,
      {
        scopeType: "agent",
        scopeId: unrelatedAgentId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 1000,
        warnPercent: 80,
        hardStopEnabled: true,
      },
      fixture.userId,
    );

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
    const gateBefore = readCombinedMeter();
    const outcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId: fixture.companyId,
      runId: fixture.runId,
      expectedStatus: "running",
      reservationId: reservation.id,
      enforceContinuationOwnership: false,
      now: new Date(),
      dispatch: async () => "fast-dispatched",
    });
    const gateAfter = readCombinedMeter();
    expect(outcome.dispatched).toBe(true);
    if (outcome.dispatched) {
      expect(await outcome.resultPromise).toBe("fast-dispatched");
    }
    expect(gateAfter.statements - gateBefore.statements).toBe(1);
    expect(gateAfter.waits - gateBefore.waits).toBe(1);
    expect(gateAfter.transactions - gateBefore.transactions).toBe(0);
  });
});
