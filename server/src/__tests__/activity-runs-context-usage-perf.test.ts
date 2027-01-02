import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { issueContextUsage } from "../services/issue-context-usage.js";
import { contextCompactionService } from "../services/context-compaction.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("activity, runs, and context-usage round-trip collapse", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let issueNumberSeq = 1;

  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("act-runs-ctx-perf-");
    db = createDb(temporaryDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await temporaryDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", activityRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function recordStatements<T>(work: () => Promise<T>) {
    const statements: string[] = [];
    const client = db.$client as unknown as {
      options: { debug?: ((conn: number, query: string) => void) | boolean };
    };
    const previousDebug = client.options.debug;
    client.options.debug = (_conn, query) => {
      statements.push(query);
    };
    try {
      return { result: await work(), statements };
    } finally {
      client.options.debug = previousDebug;
    }
  }

  async function seedCompanyFixture(name: string) {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name,
      issuePrefix: `P${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "  Alex Rivera  ",
      email: `${userId}@example.test`,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      updatedAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Build Bot",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
    });
    const actor: Express.Request["actor"] = {
      type: "board",
      userId,
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
    };
    return { companyId, userId, agentId, actor };
  }

  function prp(runId: string, sessionId: string, eventType: string, payload: Record<string, unknown>) {
    return {
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        runId,
        normalizedSessionId: sessionId,
        eventType,
        payload,
      },
    };
  }

  it("GET /issues/:id/activity?view=recent skips support-session queries for normal sessions and preserves actorName + redaction for support sessions", async () => {
    const f = await seedCompanyFixture("ActivityPerf");
    const issueId = randomUUID();
    const emptyIssueId = randomUUID();
    const num1 = issueNumberSeq++;
    const num2 = issueNumberSeq++;
    await db.insert(issues).values([
      {
        id: issueId,
        companyId: f.companyId,
        issueNumber: num1,
        identifier: `ACT-${num1}`,
        title: "Activity task",
        status: "in_progress",
        assigneeAgentId: f.agentId,
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
      {
        id: emptyIssueId,
        companyId: f.companyId,
        issueNumber: num2,
        identifier: `ACT-${num2}`,
        title: "Empty activity task",
        status: "todo",
        assigneeAgentId: f.agentId,
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
    ]);
    await db.insert(activityLog).values([
      {
        companyId: f.companyId,
        actorType: "user",
        actorId: f.userId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        details: { status: "in_progress" },
        createdAt: new Date("2026-11-10T10:00:00.000Z"),
      },
      {
        companyId: f.companyId,
        actorType: "agent",
        actorId: f.agentId,
        action: "tool_gateway.call_allowed",
        entityType: "issue",
        entityId: issueId,
        details: { secret: "sensitive-payload" },
        createdAt: new Date("2026-11-10T10:01:00.000Z"),
      },
    ]);

    const normalApp = createApp(f.actor);
    const normal = await recordStatements(() =>
      request(normalApp).get(`/api/issues/${issueId}/activity?view=recent`).expect(200),
    );
    expect(normal.result.body).toHaveLength(2);
    expect(normal.result.body[0]).toMatchObject({
      actorType: "agent",
      actorName: "Build Bot",
      details: { secret: "sensitive-payload" },
    });
    expect(normal.result.body[1]).toMatchObject({
      actorType: "user",
      actorName: "Alex Rivera",
      details: { status: "in_progress" },
    });
    expect(normal.statements.some((s) => /from "tool_invocations"/i.test(s))).toBe(false);
    expect(normal.statements.some((s) => /from "tool_connections"/i.test(s))).toBe(false);

    const empty = await recordStatements(() =>
      request(normalApp).get(`/api/issues/${emptyIssueId}/activity?view=recent`).expect(200),
    );
    expect(empty.result.body).toEqual([]);
    expect(empty.statements.some((s) => /from "agents"/i.test(s))).toBe(false);
    expect(empty.statements.some((s) => /from "user"/i.test(s))).toBe(false);

    const supportApp = createApp({
      ...f.actor,
      source: "cloud_tenant",
      supportSession: true,
    } as Express.Request["actor"]);
    const supportRes = await request(supportApp)
      .get(`/api/issues/${issueId}/activity?view=recent`)
      .expect(200);
    expect(supportRes.body).toHaveLength(2);
    expect(supportRes.body[0]).toMatchObject({
      actorType: "agent",
      actorName: "Build Bot",
      details: null,
    });
    expect(supportRes.body[1]).toMatchObject({
      actorType: "user",
      actorName: "Alex Rivera",
      details: { status: "in_progress" },
    });
  });

  it("GET /issues/:id/runs?view=recent skips retry-exhaustion scan for non-failed runs and resolves retriedBy user names in a single JOIN query", async () => {
    const f = await seedCompanyFixture("RunsPerf");
    const healthyIssueId = randomUUID();
    const failedIssueId = randomUUID();
    const num1 = issueNumberSeq++;
    const num2 = issueNumberSeq++;
    await db.insert(issues).values([
      {
        id: healthyIssueId,
        companyId: f.companyId,
        issueNumber: num1,
        identifier: `RUN-${num1}`,
        title: "Healthy runs task",
        status: "in_progress",
        assigneeAgentId: f.agentId,
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
      {
        id: failedIssueId,
        companyId: f.companyId,
        issueNumber: num2,
        identifier: `RUN-${num2}`,
        title: "Failed & retried runs task",
        status: "in_progress",
        assigneeAgentId: f.agentId,
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
    ]);

    const healthyRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: healthyRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: healthyIssueId,
      status: "succeeded",
      runtimeMode: "native",
      contextSnapshot: { issueId: healthyIssueId },
      createdAt: new Date("2026-11-10T11:00:00.000Z"),
      finishedAt: new Date("2026-11-10T11:01:00.000Z"),
    });

    const app = createApp(f.actor);
    const healthy = await recordStatements(() =>
      request(app).get(`/api/issues/${healthyIssueId}/runs?view=recent`).expect(200),
    );
    expect(healthy.result.body).toHaveLength(1);
    expect(healthy.result.body[0].retryExhaustedReason).toBeNull();
    // No failed/timed_out/interrupted runs => zero exhaustion queries against heartbeat_run_events!
    expect(
      healthy.statements.filter((s) => /from "heartbeat_run_events"/i.test(s) && /Bounded retry exhausted/i.test(s)),
    ).toHaveLength(0);

    // Failed + retried + cancelled runs with a user wakeup actor: should resolve user name via LEFT JOIN (no standalone user query).
    const [retryWake] = await db
      .insert(agentWakeupRequests)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "retry_failed_run",
        requestedByActorType: "user",
        requestedByActorId: f.userId,
        status: "completed",
        payload: { issueId: failedIssueId },
      })
      .returning();

    const cancelledRunId = randomUUID();
    const retriedTimedOutId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: cancelledRunId,
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: failedIssueId,
        status: "cancelled",
        runtimeMode: "native",
        contextSnapshot: { issueId: failedIssueId },
        createdAt: new Date("2026-11-10T11:05:00.000Z"),
        finishedAt: new Date("2026-11-10T11:06:00.000Z"),
      },
      {
        id: retriedTimedOutId,
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: failedIssueId,
        status: "timed_out",
        runtimeMode: "native",
        invocationSource: "on_demand",
        retryOfRunId: cancelledRunId,
        wakeupRequestId: retryWake!.id,
        contextSnapshot: { issueId: failedIssueId },
        createdAt: new Date("2026-11-10T11:10:00.000Z"),
        finishedAt: new Date("2026-11-10T11:11:00.000Z"),
      },
    ]);
    await db.insert(heartbeatRunEvents).values([
      {
        companyId: f.companyId,
        agentId: f.agentId,
        runId: cancelledRunId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 2 scheduled attempts; cancelled run exhausted",
      },
      {
        companyId: f.companyId,
        agentId: f.agentId,
        runId: retriedTimedOutId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 3 scheduled attempts; no further automatic retry will be queued",
      },
    ]);

    const failed = await recordStatements(() =>
      request(app).get(`/api/issues/${failedIssueId}/runs?view=recent`).expect(200),
    );
    expect(failed.result.body).toHaveLength(2);
    const newest = failed.result.body[0];
    const olderCancelled = failed.result.body[1];
    expect(newest.runId).toBe(retriedTimedOutId);
    expect(newest.retryExhaustedReason).toBe(
      "Bounded retry exhausted after 3 scheduled attempts; no further automatic retry will be queued",
    );
    expect(olderCancelled.runId).toBe(cancelledRunId);
    expect(olderCancelled.retryExhaustedReason).toBe(
      "Bounded retry exhausted after 2 scheduled attempts; cancelled run exhausted",
    );
    expect(newest.retriedBy).toMatchObject({
      kind: "person",
      personName: "Alex Rivera",
    });
    // Exhaustion query ran once for the failed/timed_out runs.
    expect(
      failed.statements.filter((s) => /from "heartbeat_run_events"/i.test(s) && /Bounded retry exhausted/i.test(s)),
    ).toHaveLength(1);
    // Retry wakeup user name was resolved in a single JOIN on agent_wakeup_requests (no separate FROM "user" query).
    expect(failed.statements.filter((s) => /^\s*select\b[\s\S]*\bfrom "user"/i.test(s))).toHaveLength(0);
  });

  it("GET /issues/:id/context-usage uses lightweight issue lookup and single-query issueContextUsage with exact output parity", async () => {
    const f = await seedCompanyFixture("ContextUsagePerf");
    const issueId = randomUUID();
    const num = issueNumberSeq++;
    await db.insert(issues).values({
      id: issueId,
      companyId: f.companyId,
      issueNumber: num,
      identifier: `CTX-${num}`,
      title: "Context usage perf task",
      status: "in_progress",
      assigneeAgentId: f.agentId,
      responsibleUserId: f.userId,
      createdByUserId: f.userId,
    });

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: f.companyId,
      agentId: f.agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      createdAt: new Date("2026-11-10T12:00:00.000Z"),
    });
    const base = { companyId: f.companyId, agentId: f.agentId, stream: "system" as const, level: "info" as const };
    await db.insert(heartbeatRunEvents).values([
      {
        ...base,
        runId,
        seq: 1,
        eventType: "context.compacted",
        payload: prp(runId, "sess-1", "context.compacted", { compactionId: "cmp-1" }),
        createdAt: new Date("2026-11-10T12:00:01.000Z"),
      },
      {
        ...base,
        runId,
        seq: 2,
        eventType: "item.completed",
        payload: prp(runId, "sess-1", "item.completed", {
          kind: "usage",
          usage: {
            total: { inputTokens: 1200, cacheReadTokens: 300, outputTokens: 400, providerCostUsd: 0.05 },
            context: { usedTokens: 42_000, windowTokens: 200_000 },
          },
        }),
        createdAt: new Date("2026-11-10T12:00:02.000Z"),
      },
    ]);

    // 1. Direct issueContextUsage runs in a SINGLE SQL query on the hot path.
    const directHot = await recordStatements(() =>
      issueContextUsage(db, f.companyId, { id: issueId, assigneeAgentId: f.agentId }),
    );
    expect(directHot.result).toEqual({
      runId,
      agentId: f.agentId,
      sessionId: "sess-1",
      usedTokens: 42_000,
      windowTokens: 200_000,
      observedAt: "2026-11-10T12:00:02.000Z",
      totals: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 400 },
      costUsd: 0.05,
      compactions: 1,
    });
    expect(directHot.statements).toHaveLength(1);

    // 2. Fallback path (newest usage event has no `context` key) also runs in a SINGLE SQL query.
    await db.insert(heartbeatRunEvents).values({
      ...base,
      runId,
      seq: 3,
      eventType: "item.completed",
      payload: prp(runId, "sess-1", "item.completed", { kind: "usage", usage: { total: {} } }),
      createdAt: new Date("2026-11-10T12:00:03.000Z"),
    });
    const directFallback = await recordStatements(() =>
      issueContextUsage(db, f.companyId, { id: issueId, assigneeAgentId: f.agentId }),
    );
    expect(directFallback.result).toEqual(directHot.result);
    expect(directFallback.statements).toHaveLength(1);

    // 2b. Fallback path when newest usage event omits `usage` entirely (SQL NULL).
    await db.insert(heartbeatRunEvents).values({
      ...base,
      runId,
      seq: 4,
      eventType: "item.completed",
      payload: prp(runId, "sess-1", "item.completed", { kind: "usage" }),
      createdAt: new Date("2026-11-10T12:00:04.000Z"),
    });
    const directNullUsageFallback = await recordStatements(() =>
      issueContextUsage(db, f.companyId, { id: issueId, assigneeAgentId: f.agentId }),
    );
    expect(directNullUsageFallback.result).toEqual(directHot.result);
    expect(directNullUsageFallback.statements).toHaveLength(1);

    // 3. Route uses lightweight issue read-access lookup (zero issue_labels queries) and returns usage + compaction.
    const app = createApp(f.actor);
    const routeCall = await recordStatements(() =>
      request(app).get(`/api/issues/CTX-${num}/context-usage`).expect(200),
    );
    expect(routeCall.result.body).toEqual({
      ...directHot.result,
      compaction: { status: "available", reasonCode: null, reason: null },
    });
    expect(routeCall.statements.some((s) => /from "issue_labels"/i.test(s))).toBe(false);

    // 4. Compaction availability still reports agent_busy when a running run exists.
    const runningRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runningRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      scopeKind: "issue",
      issueId,
      status: "running",
      createdAt: new Date("2026-11-10T12:05:00.000Z"),
    });
    expect(
      await contextCompactionService(db).availability(f.companyId, {
        id: issueId,
        assigneeAgentId: f.agentId,
        status: "in_progress",
      }),
    ).toMatchObject({ status: "unavailable", reasonCode: "agent_busy" });
  });
});
