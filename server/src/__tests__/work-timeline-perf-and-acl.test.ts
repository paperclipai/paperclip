import { randomUUID } from "node:crypto";
import express from "express";
import { sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documents,
  documentRevisions,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issuePlanDecompositions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { explainGenericPlanTree } from "./helpers/query-plan.js";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { workTimelineService } from "../services/work-timeline.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("work timeline SQL ACL and query plan optimization", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-work-timeline-perf-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(heartbeatRuns);
    await db.delete(issuePlanDecompositions);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedBase() {
    const companyId = randomUUID();
    const userId = "user-owner";
    const agentAId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Timeline Perf Co",
      issuePrefix: uniqueIssuePrefix("TP"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Owner User",
      email: "owner@example.com",
      emailVerified: true,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(agents).values({
      id: agentAId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, userId, agentAId };
  }

  function createApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api/companies", companyRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  it("pushes board issue ACL filtering into SQL on GET /timeline without per-issue authorization queries", async () => {
    const { companyId, userId, agentAId } = await seedBase();
    const readerUserId = "user-reader";
    await db.insert(authUsers).values({
      id: readerUserId,
      name: "Reader User",
      email: "reader@example.com",
      emailVerified: true,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: readerUserId,
      status: "active",
      membershipRole: "operator",
    });

    const visibleIds = Array.from({ length: 25 }, () => randomUUID());
    const privateIssueId = randomUUID();
    await db.insert(issues).values([
      ...visibleIds.map((id, index) => ({
        id,
        companyId,
        title: `Public ${index}`,
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date(Date.parse("2026-03-04T10:00:00Z") + index * 1000),
        updatedAt: new Date(Date.parse("2026-03-04T10:00:00Z") + index * 1000),
      })),
      {
        id: privateIssueId,
        companyId,
        title: "Private to other user",
        status: "todo",
        priority: "medium",
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
        assigneeUserId: userId,
        createdAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:00:00Z"),
      },
    ]);

    const app = createApp({
      type: "board",
      userId: readerUserId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }],
      source: "session",
      isInstanceAdmin: false,
    });

    const queries: string[] = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => queries.push(query);
    let res;
    try {
      res = await request(app)
        .get(`/api/companies/${companyId}/timeline`)
        .query({ from: "2026-03-04T00:00:00Z", to: "2026-03-05T00:00:00Z", limit: 50 });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pagination.totalIssues).toBe(visibleIds.length);
    const returnedIssueIds = new Set(res.body.events.map((event: { issueId: string }) => event.issueId));
    expect(returnedIssueIds.has(privateIssueId)).toBe(false);
    expect(returnedIssueIds.size).toBe(visibleIds.length);
    const candidateDiscoveryQueries = queries.filter(
      (query) => query.includes('"issues"') && /\blimit\s+5000\b/i.test(query),
    );
    expect(candidateDiscoveryQueries).toHaveLength(1);
    expect(queries.filter((query) => query.includes('"heartbeat_runs"') && /union all/i.test(query))).toHaveLength(1);
    expect(queries.length).toBeLessThanOrEqual(18);
  });

  it("preserves per-issue low_trust_review restrictions for agent callers on GET /timeline", async () => {
    const { companyId, userId, agentAId } = await seedBase();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Other Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const standardIssueId = randomUUID();
    const restrictedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: standardIssueId,
        companyId,
        title: "Standard issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:00:00Z"),
      },
      {
        id: restrictedIssueId,
        companyId,
        title: "Low-trust restricted issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: otherAgentId,
        executionPolicy: {
          trustPreset: "low_trust_review",
          boundary: {
            allowedIssueIds: [standardIssueId],
          },
        } as any,
        createdAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:00:00Z"),
      },
    ]);

    const app = createApp({
      type: "agent",
      source: "agent_key",
      companyId,
      agentId: agentAId,
    });

    const res = await request(app)
      .get(`/api/companies/${companyId}/timeline`)
      .query({ from: "2026-03-04T00:00:00Z", to: "2026-03-05T00:00:00Z", limit: 50 });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const returnedIssueIds = new Set(res.body.events.map((event: { issueId: string }) => event.issueId));
    expect(returnedIssueIds.has(standardIssueId)).toBe(true);
    expect(returnedIssueIds.has(restrictedIssueId)).toBe(false);
    expect(res.body.pagination.totalIssues).toBe(1);
  });

  it("supports readCondition directly on workTimelineService.getTimeline", async () => {
    const { companyId, userId, agentAId } = await seedBase();
    const readerUserId = "user-direct-reader";
    await db.insert(authUsers).values({
      id: readerUserId,
      name: "Direct Reader",
      email: "direct-reader@example.com",
      emailVerified: true,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: readerUserId,
      status: "active",
      membershipRole: "operator",
    });

    const visibleId = randomUUID();
    const privateId = randomUUID();
    await db.insert(issues).values([
      {
        id: visibleId,
        companyId,
        title: "Visible",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:00:00Z"),
      },
      {
        id: privateId,
        companyId,
        title: "Private",
        status: "todo",
        priority: "medium",
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
        createdAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:00:00Z"),
      },
    ]);

    const readCondition = await issueReadSqlCondition(db, {
      type: "board",
      userId: readerUserId,
      source: "session",
      isInstanceAdmin: false,
    });
    const result = await workTimelineService(db).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
      readCondition,
    });

    expect(result.pagination.totalIssues).toBe(1);
    expect(result.events.map((event) => event.issueId)).toEqual([visibleId]);
  });

  it("avoids scanning historical finished heartbeat_runs while preserving long-running and active runs", async () => {
    const { companyId, agentAId } = await seedBase();
    const longRunIssueId = randomUUID();
    const activeRunIssueId = randomUUID();
    const historicalIssueId = randomUUID();
    const longRunId = randomUUID();
    const activeRunId = randomUUID();

    await db.insert(issues).values([
      {
        id: longRunIssueId,
        companyId,
        title: "Long running issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-15T10:00:00Z"),
        updatedAt: new Date("2026-02-15T10:00:00Z"),
      },
      {
        id: activeRunIssueId,
        companyId,
        title: "Active run issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-15T11:00:00Z"),
        updatedAt: new Date("2026-02-15T11:00:00Z"),
      },
      {
        id: historicalIssueId,
        companyId,
        title: "Historical issue",
        status: "done",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-01-01T10:00:00Z"),
        updatedAt: new Date("2026-01-01T10:00:00Z"),
      },
    ]);

    const historicalRuns = Array.from({ length: 1500 }, (_, index) => {
      const ts = new Date(Date.parse("2026-01-01T00:00:00Z") + index * 60_000);
      return {
        companyId,
        agentId: agentAId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: ts,
        finishedAt: new Date(ts.getTime() + 30_000),
        createdAt: ts,
        updatedAt: ts,
        contextSnapshot: { issueId: historicalIssueId },
      };
    });
    await db.insert(heartbeatRuns).values([
      ...historicalRuns,
      {
        id: longRunId,
        companyId,
        agentId: agentAId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-02-20T00:00:00Z"),
        finishedAt: new Date("2026-03-01T01:00:00Z"),
        createdAt: new Date("2026-02-20T00:00:00Z"),
        updatedAt: new Date("2026-03-01T01:00:00Z"),
        contextSnapshot: { issueId: longRunIssueId },
      },
      {
        id: activeRunId,
        companyId,
        agentId: agentAId,
        status: "running",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T12:00:00Z"),
        finishedAt: null,
        contextSnapshot: { issueId: activeRunIssueId },
      },
    ]);
    await db.execute(sql`analyze heartbeat_runs`);

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        from: new Date("2026-03-01T00:00:00Z"),
        to: new Date("2026-03-02T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(result.spans.map((span) => span.runId)).toEqual(expect.arrayContaining([longRunId, activeRunId]));
    expect(result.spans.map((span) => span.issueId)).not.toContain(historicalIssueId);

    const candidateQueries = queries.filter((entry) => /\blimit\s+5000\b/i.test(entry.query));
    expect(candidateQueries).toHaveLength(2);
    const candidateRunQuery = candidateQueries.find(
      (entry) => entry.query.includes('"heartbeat_runs"') && /union all/i.test(entry.query),
    );
    expect(candidateRunQuery).toBeDefined();
    expect(candidateRunQuery!.query).toContain("in ('queued', 'running', 'scheduled_retry')");
    expect(candidateRunQuery!.query).not.toContain("usage_json");

    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];

    // 1) With actual window bounds, all 3 arms avoid scanning the 1,500 historical finished runs.
    const customExplain = await db.$client.unsafe(
      `explain (analyze, format json) ${candidateRunQuery!.query}`,
      candidateRunQuery!.parameters as any[],
    );
    const customRunScans = collectNodes(customExplain[0]!["QUERY PLAN"][0].Plan).filter(
      (node) => node["Relation Name"] === "heartbeat_runs",
    );
    expect(customRunScans.length).toBeGreaterThan(0);
    const totalScannedRows = customRunScans.reduce(
      (sum, node) => sum + (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0),
      0,
    );
    expect(totalScannedRows).toBeLessThan(100);

    // 2) Under a forced generic prepared plan (PREPARE + EXPLAIN EXECUTE), the live partial
    // index and created_at range index still match with zero filtered historical rows.
    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let genericPlanTree: Record<string, unknown>;
    try {
      genericPlanTree = await explainGenericPlanTree(planDb, {
        query: candidateRunQuery!.query,
        params: candidateRunQuery!.parameters,
      });
    } finally {
      await planDb.$client.end();
    }
    const genericRunScans = collectNodes(genericPlanTree).filter(
      (node) => node["Relation Name"] === "heartbeat_runs",
    );
    expect(genericRunScans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "Node Type": expect.stringMatching(/Index/),
          "Index Name": "heartbeat_runs_company_live_ctx_issue_idx",
          "Rows Removed by Filter": 0,
        }),
        expect.objectContaining({
          "Node Type": expect.stringMatching(/Index/),
          "Index Name": "heartbeat_runs_company_created_at_desc_idx",
          "Rows Removed by Filter": 0,
        }),
      ]),
    );
  });

  it("short-circuits company-wide candidate discovery queries when issueId is specified", async () => {
    const { companyId, agentAId } = await seedBase();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Single issue",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentAId,
      createdAt: new Date("2026-03-01T10:00:00Z"),
      updatedAt: new Date("2026-03-01T10:00:00Z"),
    });

    const queries: string[] = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => queries.push(query);
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        issueId,
        from: new Date("2026-03-01T00:00:00Z"),
        to: new Date("2026-03-02T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(result.pagination.totalIssues).toBe(1);
    expect(result.events).toEqual([expect.objectContaining({ kind: "created", issueId })]);
    const candidateDiscoveryQueries = queries.filter((query) => /\blimit\s+5000\b/i.test(query));
    expect(candidateDiscoveryQueries).toEqual([]);
    expect(queries.length).toBeLessThanOrEqual(10);
  });

  it("uses 3-arm indexed unionAll for contextRunRows and activity_log-driven PK join for activityRunRows without GROUP BY usage_json", async () => {
    const { companyId, agentAId } = await seedBase();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    const finishedContextRunId = randomUUID();
    const liveContextRunId = randomUUID();
    const unfinishedOtherContextRunId = randomUUID();
    const finishedActivityRunId = randomUUID();
    const queuedBeforeWindowActivityRunId = randomUUID();
    const finishedAfterWindowActivityRunId = randomUUID();
    const liveActivityRunId = randomUUID();

    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        title: "Busy issue with historical runs",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-03-01T12:00:00Z"),
      },
      {
        id: otherIssueId,
        companyId,
        title: "Unrelated busy issue in same 7-day window",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-01T00:00:00Z"),
        updatedAt: new Date("2026-03-01T12:00:00Z"),
      },
    ]);

    const historicalRunIds = Array.from({ length: 1200 }, () => randomUUID());
    const historicalRuns = historicalRunIds.map((id, index) => {
      const ts = new Date(Date.parse("2026-01-01T00:00:00Z") + index * 60_000);
      return {
        id,
        companyId,
        agentId: agentAId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: ts,
        finishedAt: new Date(ts.getTime() + 30_000),
        createdAt: ts,
        updatedAt: ts,
        contextSnapshot: { issueId },
      };
    });
    const otherWindowRunIds = Array.from({ length: 250 }, () => randomUUID());
    const otherWindowRuns = otherWindowRunIds.map((id, index) => {
      const ts = new Date(Date.parse("2026-03-01T00:00:00Z") + index * 30_000);
      return {
        id, companyId, agentId: agentAId, status: "succeeded", invocationSource: "on_demand",
        startedAt: ts, finishedAt: new Date(ts.getTime() + 15_000), createdAt: ts, updatedAt: ts, contextSnapshot: {},
      };
    });

    await db.insert(heartbeatRuns).values([
      ...historicalRuns,
      ...otherWindowRuns,
      {
        id: finishedContextRunId,
        companyId,
        agentId: agentAId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-02-28T23:00:00Z"),
        finishedAt: new Date("2026-03-01T01:00:00Z"),
        createdAt: new Date("2026-02-28T23:00:00Z"),
        updatedAt: new Date("2026-03-01T01:00:00Z"),
        contextSnapshot: { issueId },
      },
      {
        id: liveContextRunId,
        companyId,
        agentId: agentAId,
        status: "running",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T10:00:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-03-01T10:00:00Z"),
        updatedAt: new Date("2026-03-01T10:00:00Z"),
        contextSnapshot: { issueId },
      },
      {
        id: unfinishedOtherContextRunId,
        companyId,
        agentId: agentAId,
        status: "failed",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T11:00:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-03-01T11:00:00Z"),
        updatedAt: new Date("2026-03-01T11:00:00Z"),
        contextSnapshot: { issueId },
      },
      // Activity-linked runs without contextSnapshot.issueId
      {
        id: finishedActivityRunId,
        companyId,
        agentId: agentAId,
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date("2026-02-20T00:00:00Z"),
        finishedAt: new Date("2026-03-01T02:00:00Z"),
        createdAt: new Date("2026-02-20T00:00:00Z"),
        updatedAt: new Date("2026-03-01T02:00:00Z"),
        usageJson: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 50 },
        contextSnapshot: {},
      },
      {
        id: queuedBeforeWindowActivityRunId, companyId, agentId: agentAId, status: "succeeded", invocationSource: "on_demand",
        startedAt: new Date("2026-03-01T00:05:00Z"), finishedAt: new Date("2026-03-01T00:15:00Z"),
        createdAt: new Date("2026-02-28T23:50:00Z"), updatedAt: new Date("2026-03-01T00:15:00Z"), contextSnapshot: {},
      },
      {
        id: finishedAfterWindowActivityRunId, companyId, agentId: agentAId, status: "succeeded", invocationSource: "on_demand",
        startedAt: new Date("2026-03-01T23:50:00Z"), finishedAt: new Date("2026-03-02T00:15:00Z"),
        createdAt: new Date("2026-03-01T23:50:00Z"), updatedAt: new Date("2026-03-02T00:15:00Z"), contextSnapshot: {},
      },
      {
        id: liveActivityRunId,
        companyId,
        agentId: agentAId,
        status: "queued",
        invocationSource: "on_demand",
        startedAt: null,
        finishedAt: null,
        createdAt: new Date("2026-03-01T14:00:00Z"),
        updatedAt: new Date("2026-03-01T14:00:00Z"),
        contextSnapshot: {},
      },
    ]);

    await db.insert(activityLog).values([
      ...historicalRunIds.map((runId, index) => ({
        companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue",
        entityId: issueId, agentId: agentAId, runId,
        createdAt: new Date(Date.parse("2026-01-01T00:00:10Z") + index * 60_000),
      })),
      ...otherWindowRunIds.map((runId, index) => ({
        companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue",
        entityId: otherIssueId, agentId: agentAId, runId,
        createdAt: new Date(Date.parse("2026-03-01T00:00:05Z") + index * 30_000),
      })),
      // Historical activity row with null runId
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId: agentAId, runId: null, createdAt: new Date("2026-01-15T00:00:00Z") },
      // Duplicate pre-window activity rows for a long-running run finishing inside [from, to]
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId: agentAId, runId: finishedActivityRunId, createdAt: new Date("2026-02-20T00:05:00Z") },
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.comment_added", entityType: "issue", entityId: issueId, agentId: agentAId, runId: finishedActivityRunId, createdAt: new Date("2026-02-20T00:06:00Z") },
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId: agentAId, runId: queuedBeforeWindowActivityRunId, createdAt: new Date("2026-02-28T23:55:00Z") },
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId: agentAId, runId: finishedAfterWindowActivityRunId, createdAt: new Date("2026-03-02T00:10:00Z") },
      { companyId, actorType: "agent", actorId: agentAId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId: agentAId, runId: liveActivityRunId, createdAt: new Date("2026-03-01T14:01:00Z") },
    ]);
    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze activity_log`);

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        issueId,
        from: new Date("2026-03-01T00:00:00Z"),
        to: new Date("2026-03-02T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(new Set(result.spans.map((span) => span.runId))).toEqual(
      new Set([
        finishedContextRunId,
        liveContextRunId,
        unfinishedOtherContextRunId,
        finishedActivityRunId,
        queuedBeforeWindowActivityRunId,
        finishedAfterWindowActivityRunId,
        liveActivityRunId,
      ]),
    );
    expect(result.spans.find((span) => span.runId === finishedActivityRunId)?.usage).toEqual({
      inputTokens: 120,
      cachedInputTokens: 30,
      outputTokens: 50,
      totalTokens: 200,
    });

    const contextRunsQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !entry.query.includes('"activity_log"')
        && entry.query.includes("retry_of_run_id")
        && /union all/i.test(entry.query),
    );
    const activityPairsQuery = queries.find(
      (entry) =>
        entry.query.includes('"activity_log"')
        && !entry.query.includes('"heartbeat_runs"')
        && entry.query.includes('"run_id" is not null')
        && /group by/i.test(entry.query),
    );
    const straddlingActivityQuery = queries.find(
      (entry) =>
        entry.query.includes('"straddling_runs"')
        && entry.query.includes('"activity_log"')
        && entry.query.includes('"heartbeat_runs"'),
    );
    const activityRunsPkQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !entry.query.includes('"activity_log"')
        && entry.query.includes("retry_of_run_id")
        && !/union all/i.test(entry.query),
    );
    expect(contextRunsQuery).toBeDefined();
    expect(activityPairsQuery).toBeDefined();
    expect(straddlingActivityQuery).toBeDefined();
    expect(activityRunsPkQuery).toBeDefined();
    expect(contextRunsQuery!.query).toMatch(/"heartbeat_runs"\."native_issue_id"\s*=\s*any\(/i);
    // activityRunRows fetches window-bounded deduplicated (run_id, entity_id) from activity_log + straddling run links,
    // then PK-fetches heartbeat_runs by id without a second wide 3-arm scan or GROUP BY usage_json.
    expect(activityPairsQuery!.query).not.toContain("usage_json");
    expect(activityPairsQuery!.query).toMatch(/"activity_log"\."run_id" is not null/i);
    expect(activityPairsQuery!.query).toMatch(/"activity_log"\."entity_id"\s+in\s*\(/i);
    expect(activityPairsQuery!.query).toMatch(/"activity_log"\."created_at"\s*>=/i);
    expect(activityRunsPkQuery!.query).not.toMatch(/group by/i);
    expect(activityRunsPkQuery!.query).toMatch(/"heartbeat_runs"\."id"\s*=\s*any\(/i);

    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
    const measurePlan = async (captured: { query: string; parameters: unknown[] }) => {
      const explain = await db.$client.unsafe(
        `explain (analyze, format json) ${captured.query}`,
        captured.parameters as any[],
      );
      const nodes = collectNodes(explain[0]!["QUERY PLAN"][0].Plan);
      const scannedRows = nodes
        .filter((node) => node["Relation Name"] === "heartbeat_runs" || node["Relation Name"] === "activity_log")
        .reduce(
          (sum, node) =>
            sum + ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 1),
          0,
        );
      return { nodes, scannedRows };
    };
    // In-window activity_log lookup skips all 1,200 historical activity_log rows outside [from, to].
    expect((await measurePlan(activityPairsQuery!)).scannedRows).toBeLessThan(400);
    const straddlingPlan = await measurePlan(straddlingActivityQuery!);
    const straddlingActivityScannedRows = straddlingPlan.nodes
      .filter((node) => node["Relation Name"] === "activity_log")
      .reduce(
        (sum, node) =>
          sum + ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 1),
        0,
      );
    expect(straddlingActivityScannedRows).toBeLessThan(100);
    expect(straddlingPlan.scannedRows).toBeLessThan(600);
    expect(straddlingPlan.nodes).toEqual(
      expect.arrayContaining([expect.objectContaining({ "Index Name": "activity_log_run_id_idx" })]),
    );
    // activityRunsPkQuery uses heartbeat_runs_pkey, skipping all 1,200 historical runs and all 250 other-issue runs.
    const pkPlan = await measurePlan(activityRunsPkQuery!);
    expect(pkPlan.scannedRows).toBeLessThan(100);
    expect(pkPlan.nodes).toEqual(
      expect.arrayContaining([expect.objectContaining({ "Index Name": "heartbeat_runs_pkey" })]),
    );
    const contextPlanDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const contextGenericTree = await explainGenericPlanTree(
        contextPlanDb,
        { query: contextRunsQuery!.query, params: contextRunsQuery!.parameters },
        { disableSeqScan: true },
      );
      const contextIndexes = new Set(collectNodes(contextGenericTree).map((node) => node["Index Name"]).filter(Boolean));
      expect(contextIndexes.has("heartbeat_runs_company_finished_idx")).toBe(false);
      expect(contextIndexes.has("heartbeat_runs_company_issue_created_idx")).toBe(true);
    } finally {
      await contextPlanDb.$client.end();
    }
  });

  it("resolves inline native_issue_id and issue_id without unconditional context_snapshot detoasting and pre-filters ownership activity_log actions", async () => {
    const { companyId, userId, agentAId } = await seedBase();
    const nativeIssueId = randomUUID();
    const inlineIssueId = randomUUID();
    const legacyIssueId = randomUUID();
    const nativeRunId = randomUUID();
    const inlineRunId = randomUUID();
    const legacyRunId = randomUUID();

    await db.insert(issues).values([
      {
        id: nativeIssueId,
        companyId,
        title: "Native issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-01T08:00:00Z"),
        updatedAt: new Date("2026-03-01T08:00:00Z"),
      },
      {
        id: inlineIssueId,
        companyId,
        title: "Inline issueId run",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-01T08:05:00Z"),
        updatedAt: new Date("2026-03-01T08:05:00Z"),
      },
      {
        id: legacyIssueId,
        companyId,
        title: "Legacy contextSnapshot issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-01T08:10:00Z"),
        updatedAt: new Date("2026-03-01T08:10:00Z"),
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: nativeRunId,
        companyId,
        agentId: agentAId,
        scopeKind: "company",
        nativeIssueId,
        issueId: null,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T09:00:00Z"),
        finishedAt: new Date("2026-03-01T09:10:00Z"),
        createdAt: new Date("2026-03-01T09:00:00Z"),
        updatedAt: new Date("2026-03-01T09:10:00Z"),
        contextSnapshot: {},
      },
      {
        id: inlineRunId,
        companyId,
        agentId: agentAId,
        scopeKind: "issue",
        nativeIssueId: null,
        issueId: inlineIssueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T10:00:00Z"),
        finishedAt: new Date("2026-03-01T10:10:00Z"),
        createdAt: new Date("2026-03-01T10:00:00Z"),
        updatedAt: new Date("2026-03-01T10:10:00Z"),
        contextSnapshot: {},
      },
      {
        id: legacyRunId,
        companyId,
        agentId: agentAId,
        scopeKind: "company",
        nativeIssueId: null,
        issueId: null,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-01T11:00:00Z"),
        finishedAt: new Date("2026-03-01T11:10:00Z"),
        createdAt: new Date("2026-03-01T11:00:00Z"),
        updatedAt: new Date("2026-03-01T11:10:00Z"),
        contextSnapshot: { issueId: legacyIssueId },
      },
    ]);

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        entityType: "issue",
        entityId: nativeIssueId,
        details: {
          changes: {
            assigneeAgentId: { from: null, to: agentAId },
          },
        },
        createdAt: new Date("2026-03-01T08:30:00Z"),
      },
      {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "issue.read_marked",
        entityType: "issue",
        entityId: nativeIssueId,
        details: {},
        createdAt: new Date("2026-03-01T08:31:00Z"),
      },
      {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: nativeIssueId,
        details: {},
        createdAt: new Date("2026-03-01T08:32:00Z"),
      },
    ]);

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        from: new Date("2026-03-01T00:00:00Z"),
        to: new Date("2026-03-02T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(new Set(result.spans.map((span) => `${span.runId}:${span.issueId}`))).toEqual(
      new Set([
        `${nativeRunId}:${nativeIssueId}`,
        `${inlineRunId}:${inlineIssueId}`,
        `${legacyRunId}:${legacyIssueId}`,
      ]),
    );
    expect(result.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "assigned", issueId: nativeIssueId, actorId: `user:${userId}` }),
      ]),
    );

    const candidateRunQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !entry.query.includes('"activity_log"')
        && /union all/i.test(entry.query),
    );
    expect(candidateRunQuery).toBeDefined();
    expect(candidateRunQuery!.query).toContain('"native_issue_id"');
    expect(candidateRunQuery!.query).toContain('"issue_id"');
    expect(candidateRunQuery!.query).toMatch(/case when[\s\S]*"native_issue_id" is null and[\s\S]*"issue_id" is null/i);
    expect(candidateRunQuery!.query).not.toContain("usage_json");
    expect(queries.filter((entry) => entry.query.includes('"heartbeat_runs"') && /union all/i.test(entry.query))).toHaveLength(1);
    const pkRunQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && entry.query.includes("usage_json")
        && /"heartbeat_runs"\."id"\s*=\s*any\(/i.test(entry.query),
    );
    expect(pkRunQuery).toBeDefined();

    const ownershipLogQuery = queries.find(
      (entry) =>
        entry.query.includes('"activity_log"')
        && entry.query.includes("issue.child_created")
        && entry.query.includes("position('assign'"),
    );
    expect(ownershipLogQuery).toBeDefined();
    const whereClause = ownershipLogQuery!.query.slice(ownershipLogQuery!.query.toLowerCase().lastIndexOf(" where "));
    expect(whereClause).toMatch(/"(activity_log|scoped_activity)"\."action"\s+in\s*\(/i);
    expect(whereClause).toMatch(/position\('assign'\s+in\s+"(activity_log|scoped_activity)"\."action"\)\s*>\s*0/i);
  });
});
