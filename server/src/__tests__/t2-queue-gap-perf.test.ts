import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { withQueuedCommentIdsInWakePayload } from "../lib/queued-comment-context.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { recheckQueuedRunInteractions } from "../services/agent-interaction-delivery.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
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
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
      await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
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
});
