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
    // Fixed O(1) query count independent of issue count instead of N per-issue ACL queries.
    expect(queries.length).toBeLessThanOrEqual(20);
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

    const candidateRunQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !entry.query.includes("join")
        && /\blimit\b/i.test(entry.query),
    );
    expect(candidateRunQuery).toBeDefined();
    // Outer union preserves global created_at DESC ordering before applying LIMIT 5000,
    // and uses literal status predicates so partial indexes match under generic prepared plans.
    expect(candidateRunQuery!.query).toMatch(/union all[\s\S]*order by\s+"created_at"\s+desc\s+limit/i);
    expect(candidateRunQuery!.query).toContain("in ('queued', 'running', 'scheduled_retry')");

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
    const candidateDiscoveryQueries = queries.filter((query) => /\blimit\s+\$/i.test(query));
    expect(candidateDiscoveryQueries).toEqual([]);
    expect(queries.length).toBeLessThanOrEqual(8);
  });

  it("uses 3-arm indexed unionAll for contextRunRows and activityRunRows with exact parity", async () => {
    const { companyId, agentAId } = await seedBase();
    const issueId = randomUUID();
    const finishedContextRunId = randomUUID();
    const liveContextRunId = randomUUID();
    const unfinishedOtherContextRunId = randomUUID();
    const finishedActivityRunId = randomUUID();
    const liveActivityRunId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Busy issue with historical runs",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentAId,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-03-01T12:00:00Z"),
    });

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

    await db.insert(heartbeatRuns).values([
      ...historicalRuns,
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
        contextSnapshot: {},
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
        companyId,
        actorType: "agent",
        actorId: agentAId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId: agentAId,
        runId,
        createdAt: new Date(Date.parse("2026-01-01T00:00:10Z") + index * 60_000),
      })),
      // Historical activity row with null runId
      {
        companyId,
        actorType: "agent",
        actorId: agentAId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId: agentAId,
        runId: null,
        createdAt: new Date("2026-01-15T00:00:00Z"),
      },
      // Activity row written before window start for a long-running run finishing inside [from, to]
      {
        companyId,
        actorType: "agent",
        actorId: agentAId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId: agentAId,
        runId: finishedActivityRunId,
        createdAt: new Date("2026-02-20T00:05:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentAId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId: agentAId,
        runId: liveActivityRunId,
        createdAt: new Date("2026-03-01T14:01:00Z"),
      },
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
        liveActivityRunId,
      ]),
    );

    const contextRunsQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !entry.query.includes('"activity_log"')
        && entry.query.includes("retry_of_run_id"),
    );
    const activityRunsQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && entry.query.includes('"activity_log"')
        && entry.query.includes("retry_of_run_id"),
    );
    expect(contextRunsQuery).toBeDefined();
    expect(activityRunsQuery).toBeDefined();
    expect(contextRunsQuery!.query).toMatch(/union all/i);
    expect(contextRunsQuery!.query).toContain("in ('queued', 'running', 'scheduled_retry')");
    expect(activityRunsQuery!.query).toMatch(/union all/i);
    expect(activityRunsQuery!.query).toContain("in ('queued', 'running', 'scheduled_retry')");
    expect(activityRunsQuery!.query).toMatch(/"activity_log"\."run_id" is not null/i);

    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
    for (const captured of [contextRunsQuery!, activityRunsQuery!]) {
      const explain = await db.$client.unsafe(
        `explain (analyze, format json) ${captured.query}`,
        captured.parameters as any[],
      );
      const runScans = collectNodes(explain[0]!["QUERY PLAN"][0].Plan).filter(
        (node) => node["Relation Name"] === "heartbeat_runs" || node["Relation Name"] === "activity_log",
      );
      const totalScannedRows = runScans.reduce(
        (sum, node) =>
          sum + ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 1),
        0,
      );
      expect(totalScannedRows).toBeLessThan(100);
    }
  });
});
