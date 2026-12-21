import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  budgetPolicies,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  externalAgentHolds,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import {
  queuedCommentIdsFromRunContext,
  queuedCommentIdsFromWakePayload,
  withQueuedCommentIdsInWakePayload,
} from "../lib/queued-comment-context.js";
import { withExternalAdmissionGuard } from "../modules/external-agents/index.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { recheckQueuedRunInteractions } from "../services/agent-interaction-delivery.js";
import { readChatControlRecoveryStop } from "../services/chat-control-recovery-stop.js";
import {
  FRESH_CONTINUATION_LIMIT_REACHED_REASON,
  rearmLimitReachedFreshContinuationChecks,
} from "../services/fresh-continuation-eligibility.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import {
  AgentRunSlotsFull,
  assertNoExternalOverlapAndRunSlotFree,
} from "../services/heartbeat/run-slot-admission.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Round 17 T2 queue gap optimizations", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-t2-queue-gap-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
      await db.delete(issueRecoveryActions).where(inArray(issueRecoveryActions.companyId, createdCompanyIds));
      await db.delete(externalAgentHolds).where(inArray(externalAgentHolds.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
      await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
      await db.delete(budgetPolicies).where(inArray(budgetPolicies.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (createdUserIds.length > 0 && db) {
      await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
    }
    if (cleanupDb) await cleanupDb();
  });

  async function seedCommentWakeFixture(opts: {
    deletedComment?: boolean;
    runnerProfileJson?: Record<string, unknown> | null;
    extraContextOnlyCommentId?: string;
  } = {}) {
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
      name: "T2 Queue User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "T2 Queue Co",
      issuePrefix: `T2Q${companyId.slice(0, 4).toUpperCase()}`,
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
      name: "T2 Queue Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "T2 follow-up task",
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
      body: "follow up turn 2",
      deletedAt: opts.deletedComment ? new Date() : null,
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
    const contextCommentIds = opts.extraContextOnlyCommentId
      ? [commentId, opts.extraContextOnlyCommentId]
      : [commentId];
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      wakeupRequestId,
      status: "queued",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: userId,
      runtimeMode: "native",
      runnerProfileJson: opts.runnerProfileJson ?? null,
      contextSnapshot: {
        issueId,
        wakeCommentId: commentId,
        wakeCommentIds: contextCommentIds,
        wakeReason: "issue_commented",
      },
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return { companyId, agentId, issueId, runId, wakeupRequestId, commentId, userId, run: run! };
  }

  it("checks each queued comment only once in recheckQueuedRunInteractions while still checking context-only comment IDs", async () => {
    const fixture = await seedCommentWakeFixture();
    let issueCommentSelects = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, ...rest: unknown[]) =>
      (origTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>)(
        async (tx) => {
          const origSelect = tx.select.bind(tx);
          tx.select = ((...selectArgs: unknown[]) => {
            const builder = (origSelect as unknown as (...args: unknown[]) => { from: (table: unknown) => unknown })(...selectArgs);
            const origFrom = builder.from.bind(builder);
            builder.from = (table: unknown) => {
              if (table === issueComments) issueCommentSelects += 1;
              return origFrom(table);
            };
            return builder;
          }) as typeof tx.select;
          return (fn as (t: typeof db) => Promise<unknown>)(tx);
        },
        ...rest,
      )) as typeof db.transaction);

    try {
      const result = await recheckQueuedRunInteractions(db, fixture.run);
      expect(result.denied).toBe(false);
      expect(issueCommentSelects).toBe(1);

      const missingCommentId = randomUUID();
      const contextOnlyFixture = await seedCommentWakeFixture({
        extraContextOnlyCommentId: missingCommentId,
      });
      await db
        .update(agents)
        .set({ permissions: { interactions: { canReceiveCommentsFromAgents: false } } })
        .where(eq(agents.id, contextOnlyFixture.agentId));
      issueCommentSelects = 0;
      const contextOnlyResult = await recheckQueuedRunInteractions(db, contextOnlyFixture.run);
      expect(contextOnlyResult.denied).toBe(false);
      expect(issueCommentSelects).toBe(2);
      expect(contextOnlyResult.denials[missingCommentId]).toBeTruthy();
    } finally {
      txSpy.mockRestore();
    }
  });

  it("skips redundant heartbeat_runs UPDATE in cancelStaleQueuedRun when aiConnectionNonAssigneeCommentWake already matches", async () => {
    const matchingFixture = await seedCommentWakeFixture({
      runnerProfileJson: { aiConnectionNonAssigneeCommentWake: false },
    });
    const unsetFixture = await seedCommentWakeFixture({
      runnerProfileJson: null,
    });
    const adapter = createPostgresRunDispatchAdapter(db);
    let heartbeatRunUpdates = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, ...rest: unknown[]) =>
      (origTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>)(
        async (tx) => {
          const origUpdate = tx.update.bind(tx);
          tx.update = ((table: unknown) => {
            if (table === heartbeatRuns) heartbeatRunUpdates += 1;
            return origUpdate(table as never);
          }) as typeof tx.update;
          return (fn as (t: typeof db) => Promise<unknown>)(tx);
        },
        ...rest,
      )) as typeof db.transaction);

    try {
      const matchingResult = await adapter.cancelStaleQueuedRun({
        companyId: matchingFixture.companyId,
        runId: matchingFixture.runId,
        expectedStatus: "queued",
        now: new Date(),
      });
      expect(matchingResult.outcome).toBe("not_stale");
      expect(heartbeatRunUpdates).toBe(0);

      const unsetResult = await adapter.cancelStaleQueuedRun({
        companyId: unsetFixture.companyId,
        runId: unsetFixture.runId,
        expectedStatus: "queued",
        now: new Date(),
      });
      expect(unsetResult.outcome).toBe("not_stale");
      expect(heartbeatRunUpdates).toBe(1);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("claims live queued comments and cancels soft-deleted queued comments cleanly in claimQueuedRun", async () => {
    const liveFixture = await seedCommentWakeFixture();
    const deletedFixture = await seedCommentWakeFixture({ deletedComment: true });

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    const queue = createHeartbeatQueue(db, deps);

    const claimed = await queue.claimQueuedRun(liveFixture.run);
    expect(claimed?.id).toBe(liveFixture.runId);
    expect(claimed?.status).toBe("running");

    const deletedClaim = await queue.claimQueuedRun(deletedFixture.run);
    expect(deletedClaim).toBeNull();
    const [cancelledRun] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, deletedFixture.runId));
    expect(cancelledRun?.status).toBe("cancelled");
    expect(cancelledRun?.errorCode).toBe("queued_comment_discarded");
  });

  it("uses a single lightweight READ COMMITTED transaction in cancelStaleQueuedRun when issueId is hinted and marker matches", async () => {
    const fixture = await seedCommentWakeFixture({
      runnerProfileJson: { aiConnectionNonAssigneeCommentWake: false },
    });
    const adapter = createPostgresRunDispatchAdapter(db);
    const txIsolationLevels: Array<string | undefined> = [];
    let companyOrAgentSelects = 0;
    let preTxRunSelects = 0;
    const origSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      const builder = (origSelect as unknown as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
      const origFrom = builder.from.bind(builder);
      builder.from = (table: unknown) => {
        if (table === heartbeatRuns) preTxRunSelects += 1;
        return origFrom(table);
      };
      return builder;
    }) as typeof db.select);
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, opts?: { isolationLevel?: string }) => {
      txIsolationLevels.push(opts?.isolationLevel);
      return (origTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, o?: unknown) => Promise<unknown>)(
        async (tx) => {
          const origTxSelect = tx.select.bind(tx);
          tx.select = ((...selectArgs: unknown[]) => {
            const builder = (origTxSelect as unknown as (...a: unknown[]) => { from: (t: unknown) => unknown })(...selectArgs);
            const origFrom = builder.from.bind(builder);
            builder.from = (table: unknown) => {
              if (table === companies || table === agents) companyOrAgentSelects += 1;
              return origFrom(table);
            };
            return builder;
          }) as typeof tx.select;
          return (fn as (t: typeof db) => Promise<unknown>)(tx);
        },
        opts,
      );
    }) as typeof db.transaction);

    try {
      const result = await adapter.cancelStaleQueuedRun({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "queued",
        issueId: fixture.issueId,
        now: new Date(),
      });
      expect(result.outcome).toBe("not_stale");
      expect(preTxRunSelects).toBe(0);
      expect(txIsolationLevels).toEqual(["read committed"]);
      expect(companyOrAgentSelects).toBe(0);

      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, fixture.issueId));
      const fallbackResult = await adapter.cancelStaleQueuedRun({
        companyId: fixture.companyId,
        runId: fixture.runId,
        expectedStatus: "queued",
        issueId: fixture.issueId,
        now: new Date(),
      });
      expect(fallbackResult.outcome).toBe("not_stale");
      expect(txIsolationLevels).toEqual(["read committed", "read committed", "repeatable read"]);
      const [updatedRun] = await db.select({ runnerProfileJson: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
      expect((updatedRun?.runnerProfileJson as Record<string, unknown>)?.aiConnectionNonAssigneeCommentWake).toBe(true);
    } finally {
      selectSpy.mockRestore();
      txSpy.mockRestore();
    }
  });

  it("checks external overlap and agent run slots in a single SQL statement while enforcing both gates", async () => {
    const fixture = await seedCommentWakeFixture();
    let executeCalls = 0;
    await db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      tx.execute = ((...args: unknown[]) => {
        executeCalls += 1;
        return (origExecute as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as typeof tx.execute;
      await withExternalAdmissionGuard(tx, fixture.companyId, fixture.agentId, async () => {
        await assertNoExternalOverlapAndRunSlotFree(tx, fixture.run);
      });
    });
    expect(executeCalls).toBe(2);

    const competingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: competingRunId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.issueId,
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: fixture.userId,
      runtimeMode: "native",
    });
    await expect(
      db.transaction(async (tx) => {
        await withExternalAdmissionGuard(tx, fixture.companyId, fixture.agentId, async () => {
          await assertNoExternalOverlapAndRunSlotFree(tx, fixture.run);
        });
      }),
    ).rejects.toBeInstanceOf(AgentRunSlotsFull);

    await db.insert(externalAgentHolds).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      provider: "openai_dot",
      assignmentId: randomUUID(),
      bindingId: randomUUID(),
      bindingGeneration: 1,
      runId: randomUUID(),
      workerUnknown: true,
      nativeEffectsUnknown: false,
    });
    await expect(
      db.transaction(async (tx) => {
        await withExternalAdmissionGuard(tx, fixture.companyId, fixture.agentId, async () => {
          await assertNoExternalOverlapAndRunSlotFree(tx, fixture.run);
        });
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("reuses prefetched run and wake in readChatControlRecoveryStop without re-querying them", async () => {
    const fixture = await seedCommentWakeFixture();
    const [wake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    let selectCount = 0;
    const origSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      selectCount += 1;
      return (origSelect as unknown as (...a: unknown[]) => unknown)(...args);
    }) as typeof db.select);
    try {
      const proof = await readChatControlRecoveryStop(
        db,
        {
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          agentId: fixture.agentId,
          sourceRunId: fixture.runId,
        },
        false,
        { lockedInTransaction: true, run: fixture.run, wake: wake! },
      );
      expect(proof).toEqual({ kind: "clear" });
      expect(selectCount).toBeLessThanOrEqual(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("rearms fresh continuation checks and resolves capped actions in one UPDATE statement", async () => {
    const fixture = await seedCommentWakeFixture();
    const rearmId = randomUUID();
    const cappedId = randomUUID();
    const now = new Date("2026-12-20T01:00:00.000Z");
    await db.insert(issueRecoveryActions).values([
      {
        id: rearmId,
        companyId: fixture.companyId,
        sourceIssueId: fixture.issueId,
        kind: "active_run_watchdog",
        cause: "workspace_restore_failed",
        fingerprint: `rearm-${rearmId}`,
        nextAction: "Wait for recovery",
        status: "resolved",
        evidence: {
          freshContinuationCheck: {
            reason: FRESH_CONTINUATION_LIMIT_REACHED_REASON,
            nextCheckAt: null,
          },
        },
      },
      {
        id: cappedId,
        companyId: fixture.companyId,
        sourceIssueId: fixture.issueId,
        kind: "active_run_watchdog",
        cause: FRESH_CONTINUATION_LIMIT_REACHED_REASON,
        fingerprint: `capped-${cappedId}`,
        nextAction: "Wait for recovery",
        status: "active",
        evidence: {
          freshContinuationCheck: {
            reason: FRESH_CONTINUATION_LIMIT_REACHED_REASON,
            nextCheckAt: null,
          },
        },
      },
    ]);

    let executeCalls = 0;
    await db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      tx.execute = ((...args: unknown[]) => {
        executeCalls += 1;
        return (origExecute as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as typeof tx.execute;
      await rearmLimitReachedFreshContinuationChecks(
        tx as unknown as typeof db,
        { companyId: fixture.companyId, issueId: fixture.issueId },
        now,
      );
    });
    expect(executeCalls).toBe(2);

    const rows = await db
      .select()
      .from(issueRecoveryActions)
      .where(inArray(issueRecoveryActions.id, [rearmId, cappedId]));
    const rearmed = rows.find((r) => r.id === rearmId);
    const resolved = rows.find((r) => r.id === cappedId);
    expect((rearmed?.evidence as { freshContinuationCheck?: { nextCheckAt?: number } })?.freshContinuationCheck?.nextCheckAt).toBe(now.getTime());
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.outcome).toBe("restored");
    expect(resolved?.resolutionNote).toBe("resumed_after_human_input");
  });

  it("fetches newly coalesced comment IDs from wake.payload when run.contextSnapshot is stale", async () => {
    const fixture = await seedCommentWakeFixture();
    const coalescedCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: coalescedCommentId,
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      authorUserId: fixture.userId,
      body: "Follow-up coalesced comment",
    });
    const [existingWake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    await db
      .update(agentWakeupRequests)
      .set({
        payload: withQueuedCommentIdsInWakePayload(
          existingWake?.payload as Record<string, unknown>,
          [fixture.commentId, coalescedCommentId],
        ),
      })
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    const queue = createHeartbeatQueue(db, deps);

    const claimed = await queue.claimQueuedRun(fixture.run);
    expect(claimed?.id).toBe(fixture.runId);
    expect(claimed?.status).toBe("running");
    expect(queuedCommentIdsFromRunContext(claimed?.contextSnapshot)).toEqual([
      fixture.commentId,
      coalescedCommentId,
    ]);

    const [updatedWake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    expect(updatedWake?.status).toBe("claimed");
    expect(queuedCommentIdsFromWakePayload(updatedWake?.payload)).toEqual([
      fixture.commentId,
      coalescedCommentId,
    ]);

    const [boundIssue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, fixture.issueId));
    expect(boundIssue?.executionRunId).toBe(fixture.runId);
  });

  it("overlaps Batch 2 read-only issue checks with Batch 1 without duplicate calls when agent is prefetched", async () => {
    const fixture = await seedCommentWakeFixture();
    const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
    expect(agent).toBeDefined();

    const deps = createHeartbeatQueueTestDependencies(db);
    let releaseBatch1!: () => void;
    let batch1Held!: () => void;
    const batch1Gate = new Promise<null>((resolve) => {
      releaseBatch1 = () => resolve(null);
    });
    const batch1Started = new Promise<void>((resolve) => {
      batch1Held = resolve;
    });
    deps.budgets.getInvocationBlock.mockImplementation(async () => {
      batch1Held();
      return batch1Gate;
    });
    const getIssueExecutionContextSpy = vi.spyOn(deps, "getIssueExecutionContext");
    const queue = createHeartbeatQueue(db, deps);

    const claimPromise = queue.claimQueuedRun(
      fixture.run,
      undefined,
      undefined,
      undefined,
      undefined,
      { agent: agent! },
    );
    await batch1Started;
    expect(deps.issuesSvc.listDependencyReadiness).toHaveBeenCalledTimes(1);
    expect(deps.treeControlSvc.getActivePauseHoldGate).toHaveBeenCalledTimes(1);
    expect(getIssueExecutionContextSpy).toHaveBeenCalledTimes(1);

    releaseBatch1();
    const claimed = await claimPromise;
    expect(claimed?.id).toBe(fixture.runId);
    expect(claimed?.status).toBe("running");
    expect(deps.issuesSvc.listDependencyReadiness).toHaveBeenCalledTimes(1);
    expect(deps.treeControlSvc.getActivePauseHoldGate).toHaveBeenCalledTimes(1);
    expect(getIssueExecutionContextSpy).toHaveBeenCalledTimes(1);
  });

  it("claims ordinary automation runs in a single transaction without nested savepoint or post-commit setWakeupStatus", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Ordinary Claim Perf Co",
      issuePrefix: `O${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ordinary reopen perf task",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      createdByUserId: userId,
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_reopened_via_comment",
      payload: { issueId },
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      runId,
    });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        issueId,
        status: "queued",
        invocationSource: "automation",
        triggerDetail: "system",
        responsibleUserId: userId,
        wakeupRequestId,
        runtimeMode: "native",
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_reopened_via_comment",
          reopenedFrom: "done",
        },
      })
      .returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    const setWakeupStatusSpy = vi.spyOn(deps, "setWakeupStatus");
    let nestedTxCount = 0;
    let heartbeatRunUpdateCount = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, opts?: unknown) =>
      (origTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, o?: unknown) => Promise<unknown>)(
        async (tx) => {
          const origNestedTx = tx.transaction.bind(tx);
          tx.transaction = ((...nestedArgs: unknown[]) => {
            nestedTxCount += 1;
            return (origNestedTx as unknown as (...a: unknown[]) => Promise<unknown>)(...nestedArgs);
          }) as typeof tx.transaction;
          const origUpdate = tx.update.bind(tx);
          tx.update = ((table: unknown) => {
            if (table === heartbeatRuns) heartbeatRunUpdateCount += 1;
            return (origUpdate as unknown as (t: unknown) => unknown)(table);
          }) as typeof tx.update;
          return (fn as (t: typeof db) => Promise<unknown>)(tx);
        },
        opts,
      )) as typeof db.transaction);

    try {
      const queue = createHeartbeatQueue(db, deps);
      const claimed = await queue.claimQueuedRun(run!);
      expect(claimed?.id).toBe(runId);
      expect(claimed?.status).toBe("running");
      expect(nestedTxCount).toBe(0);
      expect(heartbeatRunUpdateCount).toBe(1);
      expect(setWakeupStatusSpy).not.toHaveBeenCalled();

      const profile = claimed?.runnerProfileJson as Record<string, unknown>;
      expect(profile?.chatControlRecoveryAdmission).toBeDefined();
      expect(profile?.adapterDispatch).toEqual({ adapterType: "paperclip_runner" });

      const [updatedWake] = await db
        .select({ status: agentWakeupRequests.status, claimedAt: agentWakeupRequests.claimedAt })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
      expect(updatedWake?.status).toBe("claimed");
      expect(updatedWake?.claimedAt).not.toBeNull();

      const [boundIssue] = await db
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(boundIssue?.executionRunId).toBe(runId);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("overlaps budgets.recordRunAttempt with runDispatch.cancelStaleQueuedRun when prefetched issue gates are clear", async () => {
    const fixture = await seedCommentWakeFixture();
    const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
    expect(agent).toBeDefined();

    const deps = createHeartbeatQueueTestDependencies(db);
    let releaseAttempt!: () => void;
    let attemptHeld!: () => void;
    const attemptGate = new Promise<{ allowed: true; block: null }>((resolve) => {
      releaseAttempt = () => resolve({ allowed: true, block: null });
    });
    const attemptStarted = new Promise<void>((resolve) => {
      attemptHeld = resolve;
    });
    deps.budgets.recordRunAttempt = vi.fn(async () => {
      attemptHeld();
      return attemptGate;
    });
    const cancelStaleSpy = vi.spyOn(deps.runDispatch, "cancelStaleQueuedRun");
    const queue = createHeartbeatQueue(db, deps);

    const claimPromise = queue.claimQueuedRun(
      fixture.run,
      undefined,
      undefined,
      undefined,
      undefined,
      { agent: agent! },
    );
    await attemptStarted;
    expect(cancelStaleSpy).toHaveBeenCalledTimes(1);

    releaseAttempt();
    const claimed = await claimPromise;
    expect(claimed?.id).toBe(fixture.runId);
    expect(claimed?.status).toBe("running");
    expect(deps.budgets.recordRunAttempt).toHaveBeenCalledTimes(1);
    expect(cancelStaleSpy).toHaveBeenCalledTimes(1);
  });

  it("settles committed staleness cancellation follow-up even when overlapped recordRunAttempt rejects", async () => {
    const fixture = await seedCommentWakeFixture();
    const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
    expect(agent).toBeDefined();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.budgets.recordRunAttempt = vi.fn(async () => {
      throw new Error("simulated_budget_attempt_failure");
    });
    vi.spyOn(deps.runDispatch, "cancelStaleQueuedRun").mockResolvedValue({
      outcome: "cancelled",
      reason: "Issue assignee changed",
      errorCode: "issue_assignee_changed",
      postCommitEffects: [],
    });
    const releaseSpy = vi.spyOn(deps, "releaseIssueExecutionAndPromote");
    const queue = createHeartbeatQueue(db, deps);

    await expect(
      queue.claimQueuedRun(
        fixture.run,
        undefined,
        undefined,
        undefined,
        undefined,
        { agent: agent! },
      ),
    ).rejects.toThrow("simulated_budget_attempt_failure");
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  async function seedInteractiveDirectClaimFixture(opts: {
    maxConcurrentRuns?: number;
    withActiveRunCapPolicy?: boolean;
    withRunningSibling?: boolean;
  } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Direct Claim User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Direct Claim Co",
      issuePrefix: `DC${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "DirectClaimAgent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        runtimeConfig: {
          heartbeat: {
            enabled: true,
            maxConcurrentRuns: opts.maxConcurrentRuns ?? 2,
          },
        },
      })
      .returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Interactive direct claim issue",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      createdByUserId: userId,
    });
    if (opts.withActiveRunCapPolicy) {
      await db.insert(budgetPolicies).values({
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "attempted_runs",
        windowKind: "daily_utc",
        amount: 50,
        isActive: true,
      });
    }
    if (opts.withRunningSibling) {
      const siblingIssueId = randomUUID();
      await db.insert(issues).values({
        id: siblingIssueId,
        companyId,
        title: "Running sibling issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        createdByUserId: userId,
      });
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        issueId: siblingIssueId,
        status: "running",
        invocationSource: "assignment",
        triggerDetail: "system",
        responsibleUserId: userId,
        startedAt: new Date(),
        contextSnapshot: { issueId: siblingIssueId, taskId: siblingIssueId },
      });
    }

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    return { companyId, agentId, agent: agent!, issueId, userId, deps };
  }

  it("admits and claims an interactive user assignment wake in a single transaction", async () => {
    const fixture = await seedInteractiveDirectClaimFixture();
    const cancelStaleSpy = vi.spyOn(fixture.deps.runDispatch, "cancelStaleQueuedRun");
    const recordAttemptSpy = vi.fn(async () => ({ allowed: true as const, block: null }));
    fixture.deps.budgets.recordRunAttempt = recordAttemptSpy;
    const onClaimedRunPrefetch = vi.fn();
    fixture.deps.onClaimedRunPrefetch = onClaimedRunPrefetch;

    let txCount = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((...args: unknown[]) => {
      txCount += 1;
      return (origTransaction as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof db.transaction);

    try {
      const queue = createHeartbeatQueue(db, fixture.deps);
      const run = await queue.enqueueWakeup(fixture.agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: fixture.issueId },
        requestedByActorType: "user",
        requestedByActorId: fixture.userId,
        contextSnapshot: {
          issueId: fixture.issueId,
          taskId: fixture.issueId,
          wakeReason: "issue_assigned",
        },
      });
      await Promise.all([...fixture.deps.activeRunExecutionPromises]);

      expect(run).not.toBeNull();
      expect(run?.status).toBe("running");
      expect(txCount).toBe(1);
      expect(cancelStaleSpy).not.toHaveBeenCalled();
      expect(recordAttemptSpy).not.toHaveBeenCalled();
      expect(fixture.deps.executeRun).toHaveBeenCalledWith(run!.id);
      expect(onClaimedRunPrefetch).toHaveBeenCalledTimes(1);

      const [updatedWake] = await db
        .select({ status: agentWakeupRequests.status, claimedAt: agentWakeupRequests.claimedAt })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, run!.wakeupRequestId!));
      expect(updatedWake?.status).toBe("claimed");
      expect(updatedWake?.claimedAt).not.toBeNull();

      const [boundIssue] = await db
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, fixture.issueId));
      expect(boundIssue?.executionRunId).toBe(run!.id);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("admits and claims an interactive user comment wake in a single transaction with chat-control recovery admission", async () => {
    const fixture = await seedInteractiveDirectClaimFixture();
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      authorUserId: fixture.userId,
      body: "Continue with the implementation",
    });

    const cancelStaleSpy = vi.spyOn(fixture.deps.runDispatch, "cancelStaleQueuedRun");
    let txCount = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((...args: unknown[]) => {
      txCount += 1;
      return (origTransaction as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof db.transaction);

    try {
      const queue = createHeartbeatQueue(db, fixture.deps);
      const run = await queue.enqueueWakeup(fixture.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_reopened_via_comment",
        payload: { issueId: fixture.issueId, commentId },
        requestedByActorType: "user",
        requestedByActorId: fixture.userId,
        contextSnapshot: {
          issueId: fixture.issueId,
          taskId: fixture.issueId,
          commentId,
          wakeCommentId: commentId,
          wakeReason: "issue_reopened_via_comment",
        },
      });
      await Promise.all([...fixture.deps.activeRunExecutionPromises]);

      expect(run).not.toBeNull();
      expect(run?.status).toBe("running");
      expect(txCount).toBe(1);
      expect(cancelStaleSpy).not.toHaveBeenCalled();
      expect(fixture.deps.executeRun).toHaveBeenCalledWith(run!.id);
      const profile = run?.runnerProfileJson as Record<string, unknown>;
      expect(profile?.chatControlRecoveryAdmission).toBeDefined();
      expect(profile?.adapterDispatch).toEqual({ adapterType: "paperclip_runner" });
    } finally {
      txSpy.mockRestore();
    }
  });

  it("falls back cleanly to queued without aborting admission when maxConcurrentRuns slot is full", async () => {
    const fixture = await seedInteractiveDirectClaimFixture({
      maxConcurrentRuns: 1,
      withRunningSibling: true,
    });
    const queue = createHeartbeatQueue(db, fixture.deps);
    const run = await queue.enqueueWakeup(fixture.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: fixture.issueId },
      requestedByActorType: "user",
      requestedByActorId: fixture.userId,
      contextSnapshot: {
        issueId: fixture.issueId,
        taskId: fixture.issueId,
        wakeReason: "issue_assigned",
      },
    });
    await Promise.all([...fixture.deps.activeRunExecutionPromises]);

    expect(run).not.toBeNull();
    expect(run?.status).toBe("queued");
    expect(fixture.deps.executeRun).not.toHaveBeenCalled();

    const [persistedRun] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run!.id));
    expect(persistedRun?.status).toBe("queued");

    const [unboundIssue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, fixture.issueId));
    expect(unboundIssue?.executionRunId).toBeNull();
  });

  it("falls back to the standard queued-then-claim path when an active attempted_runs budget policy exists", async () => {
    const fixture = await seedInteractiveDirectClaimFixture({
      withActiveRunCapPolicy: true,
    });
    const recordAttemptSpy = vi.fn(async () => ({ allowed: true as const, block: null }));
    fixture.deps.budgets.recordRunAttempt = recordAttemptSpy;
    const queue = createHeartbeatQueue(db, fixture.deps);
    const run = await queue.enqueueWakeup(fixture.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: fixture.issueId },
      requestedByActorType: "user",
      requestedByActorId: fixture.userId,
      contextSnapshot: {
        issueId: fixture.issueId,
        taskId: fixture.issueId,
        wakeReason: "issue_assigned",
      },
    });
    await Promise.all([...fixture.deps.activeRunExecutionPromises]);

    expect(run).not.toBeNull();
    expect(run?.status).toBe("queued");
    expect(recordAttemptSpy).toHaveBeenCalledTimes(1);
    expect(fixture.deps.executeRun).toHaveBeenCalledWith(run!.id);

    const [persistedRun] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run!.id));
    expect(persistedRun?.status).toBe("running");
  });
});
