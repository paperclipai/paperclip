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
  externalAgentHolds,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { withQueuedCommentIdsInWakePayload } from "../lib/queued-comment-context.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Interactive single-transaction wake admission and direct claim", () => {
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    let databaseUrl: string;
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      databaseUrl = externalDatabaseUrl;
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-interactive-direct-claim-");
      cleanupDb = started.cleanup;
      databaseUrl = started.connectionString;
    }
    db = createDb(databaseUrl);
    meter = meterDatabaseStatements(db, databaseUrl);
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
    meter?.uninstall();
    if (cleanupDb) await cleanupDb();
  });

  async function seedFixture(opts: {
    maxConcurrentRuns?: number;
    maxDailyRuns?: number;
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
            ...(opts.maxDailyRuns !== undefined ? { maxDailyRuns: opts.maxDailyRuns } : {}),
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

  function diffMeter(
    before: ReturnType<typeof meter.read>,
    after: ReturnType<typeof meter.read>,
  ) {
    return {
      statements: after.statements - before.statements,
      transactions: after.transactions - before.transactions,
      waits: after.waits - before.waits,
    };
  }

  it("admits and claims an interactive user assignment wake in one transaction with fewer statements and waits than standard queued claim", async () => {
    const directFixture = await seedFixture();
    const cancelStaleSpy = vi.spyOn(directFixture.deps.runDispatch, "cancelStaleQueuedRun");
    const recordAttemptSpy = vi.fn(async () => ({ allowed: true as const, block: null }));
    directFixture.deps.budgets.recordRunAttempt = recordAttemptSpy;
    const onClaimedRunPrefetch = vi.fn();
    directFixture.deps.onClaimedRunPrefetch = onClaimedRunPrefetch;

    const directQueue = createHeartbeatQueue(db, directFixture.deps);
    const beforeDirect = meter.read();
    const directRun = await directQueue.enqueueWakeup(directFixture.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: directFixture.issueId },
      requestedByActorType: "user",
      requestedByActorId: directFixture.userId,
      contextSnapshot: {
        issueId: directFixture.issueId,
        taskId: directFixture.issueId,
        wakeReason: "issue_assigned",
      },
    });
    await Promise.all([...directFixture.deps.activeRunExecutionPromises]);
    const directMetrics = diffMeter(beforeDirect, meter.read());

    expect(directRun).not.toBeNull();
    expect(directRun?.status).toBe("running");
    expect(directMetrics.transactions).toBe(1);
    expect(cancelStaleSpy).not.toHaveBeenCalled();
    expect(recordAttemptSpy).not.toHaveBeenCalled();
    expect(directFixture.deps.executeRun).toHaveBeenCalledWith(directRun!.id);
    expect(onClaimedRunPrefetch).toHaveBeenCalledTimes(1);

    const [updatedWake] = await db
      .select({ status: agentWakeupRequests.status, claimedAt: agentWakeupRequests.claimedAt })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, directRun!.wakeupRequestId!));
    expect(updatedWake?.status).toBe("claimed");
    expect(updatedWake?.claimedAt).not.toBeNull();

    const [boundIssue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, directFixture.issueId));
    expect(boundIssue?.executionRunId).toBe(directRun!.id);

    const baselineFixture = await seedFixture();
    baselineFixture.deps.options = { beforeChatControlRecoveryCheck: async () => {} };
    const baselineQueue = createHeartbeatQueue(db, baselineFixture.deps);
    const beforeBaseline = meter.read();
    await baselineQueue.enqueueWakeup(baselineFixture.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: baselineFixture.issueId },
      requestedByActorType: "user",
      requestedByActorId: baselineFixture.userId,
      contextSnapshot: {
        issueId: baselineFixture.issueId,
        taskId: baselineFixture.issueId,
        wakeReason: "issue_assigned",
      },
    });
    await Promise.all([...baselineFixture.deps.activeRunExecutionPromises]);
    const baselineMetrics = diffMeter(beforeBaseline, meter.read());

    expect(baselineMetrics.transactions).toBeGreaterThan(directMetrics.transactions);
    expect(directMetrics.statements).toBeLessThan(baselineMetrics.statements);
    expect(directMetrics.waits).toBeLessThan(baselineMetrics.waits);
  });

  it("admits and claims an interactive user comment wake in one transaction with chat-control recovery admission and fewer statements and waits", async () => {
    const directFixture = await seedFixture();
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId: directFixture.companyId,
      issueId: directFixture.issueId,
      authorUserId: directFixture.userId,
      body: "Continue with the implementation",
    });

    const cancelStaleSpy = vi.spyOn(directFixture.deps.runDispatch, "cancelStaleQueuedRun");
    const directQueue = createHeartbeatQueue(db, directFixture.deps);
    const beforeDirect = meter.read();
    const directRun = await directQueue.enqueueWakeup(directFixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_reopened_via_comment",
      payload: { issueId: directFixture.issueId, commentId },
      requestedByActorType: "user",
      requestedByActorId: directFixture.userId,
      contextSnapshot: {
        issueId: directFixture.issueId,
        taskId: directFixture.issueId,
        commentId,
        wakeCommentId: commentId,
        wakeReason: "issue_reopened_via_comment",
      },
    });
    await Promise.all([...directFixture.deps.activeRunExecutionPromises]);
    const directMetrics = diffMeter(beforeDirect, meter.read());

    expect(directRun).not.toBeNull();
    expect(directRun?.status).toBe("running");
    expect(directMetrics.transactions).toBe(1);
    expect(cancelStaleSpy).not.toHaveBeenCalled();
    expect(directFixture.deps.executeRun).toHaveBeenCalledWith(directRun!.id);
    const profile = directRun?.runnerProfileJson as Record<string, unknown>;
    expect(profile?.chatControlRecoveryAdmission).toBeDefined();
    expect(profile?.adapterDispatch).toEqual({ adapterType: "paperclip_runner" });

    const baselineFixture = await seedFixture();
    const baselineCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: baselineCommentId,
      companyId: baselineFixture.companyId,
      issueId: baselineFixture.issueId,
      authorUserId: baselineFixture.userId,
      body: "Continue with the implementation",
    });
    baselineFixture.deps.options = { beforeChatControlRecoveryCheck: async () => {} };
    const baselineQueue = createHeartbeatQueue(db, baselineFixture.deps);
    const beforeBaseline = meter.read();
    await baselineQueue.enqueueWakeup(baselineFixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_reopened_via_comment",
      payload: { issueId: baselineFixture.issueId, commentId: baselineCommentId },
      requestedByActorType: "user",
      requestedByActorId: baselineFixture.userId,
      contextSnapshot: {
        issueId: baselineFixture.issueId,
        taskId: baselineFixture.issueId,
        commentId: baselineCommentId,
        wakeCommentId: baselineCommentId,
        wakeReason: "issue_reopened_via_comment",
      },
    });
    await Promise.all([...baselineFixture.deps.activeRunExecutionPromises]);
    const baselineMetrics = diffMeter(beforeBaseline, meter.read());

    expect(baselineMetrics.transactions).toBeGreaterThan(directMetrics.transactions);
    expect(directMetrics.statements).toBeLessThan(baselineMetrics.statements);
    expect(directMetrics.waits).toBeLessThan(baselineMetrics.waits);
  });

  it("falls back cleanly to queued without aborting admission when maxConcurrentRuns slot is full", async () => {
    const fixture = await seedFixture({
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

  it("falls back to standard queued claim when an active attempted_runs budget policy exists", async () => {
    const fixture = await seedFixture({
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

  it("falls back to standard serialized per-agent claim when maxDailyRuns is configured", async () => {
    const fixture = await seedFixture({
      maxDailyRuns: 1,
    });
    const cancelStaleSpy = vi.spyOn(fixture.deps.runDispatch, "cancelStaleQueuedRun");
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
    expect(cancelStaleSpy).toHaveBeenCalledTimes(1);
    expect(fixture.deps.executeRun).toHaveBeenCalledWith(run!.id);
  });

  it("refreshes run admission state before direct claim and leaves work queued when rolling deploy hands over ownership", async () => {
    const fixture = await seedFixture();
    let admissionClosed = false;
    const refreshRunAdmission = vi.fn(async () => {
      admissionClosed = true;
    });
    fixture.deps.refreshRunAdmission = refreshRunAdmission;
    fixture.deps.isRunAdmissionClosed = () => admissionClosed;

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

    expect(refreshRunAdmission).toHaveBeenCalled();
    expect(run).not.toBeNull();
    expect(run?.status).toBe("queued");
    expect(fixture.deps.executeRun).not.toHaveBeenCalled();
  });

  it("falls back to standard claimQueuedRun interaction filtering when fresh admission adopts a deferred agent-authored comment", async () => {
    const fixture = await seedFixture();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "PeerAgent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
    });
    const deferredAgentCommentId = randomUUID();
    const userCommentId = randomUUID();
    await db.insert(issueComments).values([
      {
        id: deferredAgentCommentId,
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        authorAgentId: otherAgentId,
        body: "Deferred peer agent note",
      },
      {
        id: userCommentId,
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        authorUserId: fixture.userId,
        body: "User follow-up message",
      },
    ]);
    await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: withQueuedCommentIdsInWakePayload(
        {
          issueId: fixture.issueId,
          commentId: deferredAgentCommentId,
        },
        [deferredAgentCommentId],
      ),
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      requestedByActorId: otherAgentId,
    });

    const cancelStaleSpy = vi.spyOn(fixture.deps.runDispatch, "cancelStaleQueuedRun");
    const queue = createHeartbeatQueue(db, fixture.deps);
    const run = await queue.enqueueWakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_reopened_via_comment",
      payload: { issueId: fixture.issueId, commentId: userCommentId },
      requestedByActorType: "user",
      requestedByActorId: fixture.userId,
      contextSnapshot: {
        issueId: fixture.issueId,
        taskId: fixture.issueId,
        commentId: userCommentId,
        wakeCommentId: userCommentId,
        wakeReason: "issue_reopened_via_comment",
      },
    });
    await Promise.all([...fixture.deps.activeRunExecutionPromises]);

    expect(run).not.toBeNull();
    expect(run?.status).toBe("queued");
    expect(cancelStaleSpy).toHaveBeenCalledTimes(1);
  });
});
