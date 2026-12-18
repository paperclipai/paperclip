import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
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
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { workTimelineService } from "../services/work-timeline.js";
import { loadScopedActivityFacts } from "../services/work-timeline-sql.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("work timeline loadContext OR-split, single-pass activity_log, and scalar usage projection", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-work-timeline-ctx-");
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
    await db.delete(projects);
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

  it("splits approvals/interactions OR predicates, merges in-window activity_log into one scan, and projects scalar usage without refetching prefetched run columns", async () => {
    const companyId = randomUUID();
    const userId = "user-context-owner";
    const agentId = randomUUID();
    const issueId = randomUUID();
    const contextRunId = randomUUID();
    const bothWindowApprovalId = randomUUID();
    const decidedOnlyApprovalId = randomUUID();
    const twinApprovalAId = randomUUID();
    const twinApprovalBId = randomUUID();
    const bothWindowInteractionId = randomUUID();
    const resolvedOnlyInteractionId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Context Plan Co",
      issuePrefix: uniqueIssuePrefix("CTX"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Context Owner",
      email: "context-owner@example.com",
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
      id: agentId,
      companyId,
      name: "Context Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Context issue",
      status: "in_progress",
      priority: "medium",
      createdByUserId: userId,
      assigneeAgentId: agentId,
      createdAt: new Date("2026-02-01T00:00:00Z"),
      updatedAt: new Date("2026-03-04T09:00:00Z"),
    });
    await db.insert(heartbeatRuns).values({
      id: contextRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      invocationSource: "issue_assigned",
      startedAt: new Date("2026-03-04T10:00:00Z"),
      finishedAt: new Date("2026-03-04T10:15:00Z"),
      createdAt: new Date("2026-03-04T10:00:00Z"),
      updatedAt: new Date("2026-03-04T10:15:00Z"),
      usageJson: {
        inputTokens: 400,
        cachedInputTokens: 50,
        outputTokens: 100,
        modelUsage: { payload: "x".repeat(2048) },
      },
      contextSnapshot: {},
    });
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: contextRunId,
        details: { changes: { assigneeAgentId: { from: null, to: agentId } } },
        createdAt: new Date("2026-03-04T10:05:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.read_marked",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: contextRunId,
        details: {},
        createdAt: new Date("2026-03-04T10:06:00Z"),
      },
    ]);
    await db.insert(approvals).values([
      {
        id: bothWindowApprovalId,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-03-04T11:00:00Z"),
        decidedAt: new Date("2026-03-04T11:10:00Z"),
        updatedAt: new Date("2026-03-04T11:10:00Z"),
      },
      {
        id: decidedOnlyApprovalId,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-02-01T11:00:00Z"),
        decidedAt: new Date("2026-03-04T11:20:00Z"),
        updatedAt: new Date("2026-03-04T11:20:00Z"),
      },
      {
        id: twinApprovalAId,
        companyId,
        type: "hire_agent",
        status: "pending",
        requestedByAgentId: agentId,
        payload: {},
        createdAt: new Date("2026-03-04T11:30:00Z"),
        decidedAt: null,
        updatedAt: new Date("2026-03-04T11:30:00Z"),
      },
      {
        id: twinApprovalBId,
        companyId,
        type: "hire_agent",
        status: "pending",
        requestedByAgentId: agentId,
        payload: {},
        createdAt: new Date("2026-03-04T11:30:00Z"),
        decidedAt: null,
        updatedAt: new Date("2026-03-04T11:30:00Z"),
      },
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId, approvalId: bothWindowApprovalId, createdAt: new Date("2026-03-04T11:00:00Z") },
      { companyId, issueId, approvalId: decidedOnlyApprovalId, createdAt: new Date("2026-02-01T11:00:00Z") },
      { companyId, issueId, approvalId: twinApprovalAId, createdAt: new Date("2026-03-04T11:30:00Z") },
      { companyId, issueId, approvalId: twinApprovalBId, createdAt: new Date("2026-03-04T11:30:00Z") },
    ]);
    await db.insert(issueThreadInteractions).values([
      {
        id: bothWindowInteractionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "Both?" } as any,
        createdAt: new Date("2026-03-04T12:00:00Z"),
        resolvedAt: new Date("2026-03-04T12:10:00Z"),
        updatedAt: new Date("2026-03-04T12:10:00Z"),
      },
      {
        id: resolvedOnlyInteractionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "Resolved only?" } as any,
        createdAt: new Date("2026-02-01T12:00:00Z"),
        resolvedAt: new Date("2026-03-04T12:20:00Z"),
        updatedAt: new Date("2026-03-04T12:20:00Z"),
      },
    ]);

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        from: new Date("2026-03-04T00:00:00Z"),
        to: new Date("2026-03-05T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(result.spans.map((span) => ({ runId: span.runId, usage: span.usage }))).toEqual([
      {
        runId: contextRunId,
        usage: { inputTokens: 400, cachedInputTokens: 50, outputTokens: 100, totalTokens: 550 },
      },
    ]);
    const approvedAts = result.events.filter((event) => event.kind === "approved").map((event) => event.at);
    expect(approvedAts).toEqual([
      "2026-03-04T11:10:00.000Z",
      "2026-03-04T11:20:00.000Z",
      "2026-03-04T11:30:00.000Z",
      "2026-03-04T11:30:00.000Z",
      "2026-03-04T12:10:00.000Z",
      "2026-03-04T12:20:00.000Z",
    ]);
    expect(result.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "assigned", issueId })]),
    );

    for (const entry of queries) {
      expect(entry.query).not.toMatch(/"approvals"\."created_at"[\s\S]*\bor\b[\s\S]*"approvals"\."decided_at"/i);
      expect(entry.query).not.toMatch(
        /"issue_thread_interactions"\."created_at"[\s\S]*\bor\b[\s\S]*"issue_thread_interactions"\."resolved_at"/i,
      );
    }

    const scopedApprovalsQuery = queries.find(
      (entry) =>
        entry.query.includes('"issue_approvals"')
        && !/\blimit\s+5000\b/i.test(entry.query),
    );
    expect(scopedApprovalsQuery).toBeDefined();
    expect(scopedApprovalsQuery!.query).toMatch(/\bunion\b/i);

    const scopedInteractionsQuery = queries.find(
      (entry) =>
        entry.query.includes('"issue_thread_interactions"')
        && !/\blimit\s+5000\b/i.test(entry.query),
    );
    expect(scopedInteractionsQuery).toBeDefined();
    expect(scopedInteractionsQuery!.query).toMatch(/\bunion\b/i);

    const scopedActivityQueries = queries.filter(
      (entry) =>
        entry.query.includes('"activity_log"')
        && !/\blimit\s+5000\b/i.test(entry.query)
        && !/"activity_log"\."run_id"\s*=\s*any\(/i.test(entry.query),
    );
    expect(scopedActivityQueries).toHaveLength(1);
    expect(scopedActivityQueries[0]!.query).toMatch(/with\s+"scoped_activity"\s+as\s+materialized\s*\(/i);

    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
    const explainActivity = await db.$client.unsafe(
      `explain (analyze, format json) ${scopedActivityQueries[0]!.query}`,
      scopedActivityQueries[0]!.parameters as any[],
    );
    const activityPlanNodes = collectNodes(explainActivity[0]!["QUERY PLAN"][0].Plan);
    const activityScanNodes = activityPlanNodes.filter(
      (node) => node["Relation Name"] === "activity_log",
    );
    expect(activityScanNodes).toHaveLength(1);
    const scopedActivityCteScans = activityPlanNodes.filter(
      (node) => node["Node Type"] === "CTE Scan" && node["CTE Name"] === "scoped_activity",
    );
    expect(scopedActivityCteScans).toHaveLength(2);

    const candidateQuery = queries.find(
      (entry) =>
        entry.query.includes('"interaction_candidates"')
        && entry.query.includes('"approval_candidates"')
        && /\blimit\s+5000\b/i.test(entry.query),
    );
    expect(candidateQuery).toBeDefined();
    expect(
      candidateQuery!.query.match(/group by\s+"issue_thread_interactions"\."issue_id"\s+order by\s+max\("issue_thread_interactions"\."created_at"\)\s+desc\s+limit\s+5000\b/gi) ?? [],
    ).toHaveLength(2);
    expect(
      candidateQuery!.query.match(/group by\s+"issue_approvals"\."issue_id"\s+order by\s+max\("approvals"\."created_at"\)\s+desc\s+limit\s+5000\b/gi) ?? [],
    ).toHaveLength(2);

    for (const unionQuery of [scopedApprovalsQuery!, scopedInteractionsQuery!]) {
      const explained = await db.$client.unsafe(
        `explain (analyze, format json) ${unionQuery.query}`,
        unionQuery.parameters as any[],
      );
      const nodes = collectNodes(explained[0]!["QUERY PLAN"][0].Plan);
      for (const node of nodes) {
        const filter = String(node["Filter"] ?? "");
        expect(filter).not.toMatch(/created_at[\s\S]*\bor\b[\s\S]*(decided_at|resolved_at)/i);
      }
    }

    const pkUsageQueries = queries.filter(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && /"heartbeat_runs"\."id"\s*=\s*any\(/i.test(entry.query),
    );
    expect(pkUsageQueries).toHaveLength(1);
    expect(pkUsageQueries[0]!.query).not.toContain('"retry_of_run_id"');
    expect(pkUsageQueries[0]!.query).not.toMatch(/select[\s\S]*,\s*"usage_json"\s*(,|from)/i);
  });

  it("preserves createdAt ranking under maxSourceRows cap when interactions and approvals are resolved or decided in reverse order", async () => {
    const companyId = randomUUID();
    const userId = "user-cap-owner";
    const agentId = randomUUID();
    const interA = randomUUID();
    const interB = randomUUID();
    const interC = randomUUID();
    const apprD = randomUUID();
    const apprE = randomUUID();
    const apprF = randomUUID();
    const approvalIdD = randomUUID();
    const approvalIdE = randomUUID();
    const approvalIdF = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Cap Parity Co",
      issuePrefix: uniqueIssuePrefix("CAP"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Cap Owner",
      email: "cap-owner@example.com",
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
      id: agentId,
      companyId,
      name: "Cap Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const issueIds = [interA, interB, interC, apprD, apprE, apprF];
    await db.insert(issues).values(
      issueIds.map((id, idx) => ({
        id,
        companyId,
        title: `Issue ${idx}`,
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date(`2026-02-01T0${idx}:00:00Z`),
        updatedAt: new Date(`2026-02-01T0${idx}:00:00Z`),
      })),
    );

    await db.insert(issueThreadInteractions).values([
      {
        companyId,
        issueId: interA,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "A" } as any,
        createdAt: new Date("2026-02-01T01:00:00Z"),
        resolvedAt: new Date("2026-03-04T13:00:00Z"),
        updatedAt: new Date("2026-03-04T13:00:00Z"),
      },
      {
        companyId,
        issueId: interB,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "B" } as any,
        createdAt: new Date("2026-02-01T02:00:00Z"),
        resolvedAt: new Date("2026-03-04T12:00:00Z"),
        updatedAt: new Date("2026-03-04T12:00:00Z"),
      },
      {
        companyId,
        issueId: interC,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "C" } as any,
        createdAt: new Date("2026-02-01T03:00:00Z"),
        resolvedAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:00:00Z"),
      },
    ]);

    await db.insert(approvals).values([
      {
        id: approvalIdD,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-02-01T04:00:00Z"),
        decidedAt: new Date("2026-03-04T16:00:00Z"),
        updatedAt: new Date("2026-03-04T16:00:00Z"),
      },
      {
        id: approvalIdE,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-02-01T05:00:00Z"),
        decidedAt: new Date("2026-03-04T15:00:00Z"),
        updatedAt: new Date("2026-03-04T15:00:00Z"),
      },
      {
        id: approvalIdF,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-02-01T06:00:00Z"),
        decidedAt: new Date("2026-03-04T14:00:00Z"),
        updatedAt: new Date("2026-03-04T14:00:00Z"),
      },
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId: apprD, approvalId: approvalIdD, createdAt: new Date("2026-02-01T04:00:00Z") },
      { companyId, issueId: apprE, approvalId: approvalIdE, createdAt: new Date("2026-02-01T05:00:00Z") },
      { companyId, issueId: apprF, approvalId: approvalIdF, createdAt: new Date("2026-02-01T06:00:00Z") },
    ]);

    const result = await workTimelineService(db, { maxSourceRows: 2 }).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    });

    const returnedIssueIds = new Set(result.events.map((event) => event.issueId));
    expect(returnedIssueIds).toEqual(new Set([interB, interC, apprE, apprF]));
  });

  it("matches JS Number parsing and fallback priority for trailing dots, ASCII whitespace, empty strings, and non-finite overflow in usage_json", async () => {
    const companyId = randomUUID();
    const userId = "user-usage-owner";
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runTrailingDotId = randomUUID();
    const runOverflowFallbackId = randomUUID();
    const runEmptyOnlyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Usage Parity Co",
      issuePrefix: uniqueIssuePrefix("USG"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Usage Owner",
      email: "usage-owner@example.com",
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
      id: agentId,
      companyId,
      name: "Usage Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Usage parity issue",
      status: "in_progress",
      priority: "medium",
      createdByUserId: userId,
      assigneeAgentId: agentId,
      createdAt: new Date("2026-03-04T09:00:00Z"),
      updatedAt: new Date("2026-03-04T09:00:00Z"),
    });
    await db.insert(heartbeatRuns).values([
      {
        id: runTrailingDotId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:00:00Z"),
        finishedAt: new Date("2026-03-04T10:05:00Z"),
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:05:00Z"),
        usageJson: {
          inputTokens: "120.",
          cachedInputTokens: "\t30\n",
          outputTokens: "   ",
          rawOutputTokens: "15",
        },
        contextSnapshot: {},
      },
      {
        id: runOverflowFallbackId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:10:00Z"),
        finishedAt: new Date("2026-03-04T10:15:00Z"),
        createdAt: new Date("2026-03-04T10:10:00Z"),
        updatedAt: new Date("2026-03-04T10:15:00Z"),
        usageJson: {
          inputTokens: "1e400",
          rawInputTokens: 120,
          cachedInputTokens: "",
          cacheReadInputTokens: "\r\n40\f",
          outputTokens: "1e999999",
          rawOutputTokens: "10.",
        },
        contextSnapshot: {},
      },
      {
        id: runEmptyOnlyId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:20:00Z"),
        finishedAt: new Date("2026-03-04T10:25:00Z"),
        createdAt: new Date("2026-03-04T10:20:00Z"),
        updatedAt: new Date("2026-03-04T10:25:00Z"),
        usageJson: {
          inputTokens: "",
          cachedInputTokens: "  \t\n ",
          outputTokens: "1e400",
        },
        contextSnapshot: {},
      },
    ]);

    const result = await workTimelineService(db).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    });

    const usageByRun = new Map(result.spans.map((span) => [span.runId, span.usage]));
    expect(usageByRun.get(runTrailingDotId)).toEqual({
      inputTokens: 120,
      cachedInputTokens: 30,
      outputTokens: 15,
      totalTokens: 165,
    });
    expect(usageByRun.get(runOverflowFallbackId)).toEqual({
      inputTokens: 120,
      cachedInputTokens: 40,
      outputTokens: 10,
      totalTokens: 170,
    });
    expect(usageByRun.get(runEmptyOnlyId)).toBeNull();
  });

  it("caps grouped candidate arms per distinct issue without busy-issue starvation and avoids TOAST reads on non-ownership activity_log rows", async () => {
    const companyId = randomUUID();
    const userId = "user-busy-owner";
    const agentId = randomUUID();
    const busyIssueId = randomUUID();
    const preWindowIssueId = randomUUID();
    const fillerIssueIds = [randomUUID(), randomUUID(), randomUUID()];
    const allIssueIds = [busyIssueId, preWindowIssueId, ...fillerIssueIds];
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Busy Cap & Toast Co",
      issuePrefix: uniqueIssuePrefix("BCT"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Busy Owner",
      email: "busy-owner@example.com",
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
      id: agentId,
      companyId,
      name: "Busy Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values(
      allIssueIds.map((id, idx) => ({
        id,
        companyId,
        title: `Busy issue ${idx}`,
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date(`2026-02-01T0${idx}:00:00Z`),
        updatedAt: new Date(`2026-02-01T0${idx}:00:00Z`),
      })),
    );

    const interactionRows: Array<typeof issueThreadInteractions.$inferInsert> = [];
    const approvalRows: Array<typeof approvals.$inferInsert> = [];
    const issueApprovalRows: Array<typeof issueApprovals.$inferInsert> = [];

    for (let i = 0; i < 4; i += 1) {
      const approvalId = randomUUID();
      const ts = new Date(`2026-03-04T15:0${i}:00Z`);
      interactionRows.push({
        companyId,
        issueId: busyIssueId,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: `busy-${i}` } as any,
        createdAt: ts,
        resolvedAt: ts,
        updatedAt: ts,
      });
      approvalRows.push({
        id: approvalId,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: ts,
        decidedAt: ts,
        updatedAt: ts,
      });
      issueApprovalRows.push({ companyId, issueId: busyIssueId, approvalId, createdAt: ts });
    }

    const preWindowApprovalId = randomUUID();
    interactionRows.push({
      companyId,
      issueId: preWindowIssueId,
      kind: "request_confirmation",
      status: "resolved",
      createdByAgentId: agentId,
      resolvedByUserId: userId,
      payload: { prompt: "pre-window" } as any,
      createdAt: new Date("2026-02-20T10:00:00Z"),
      resolvedAt: new Date("2026-03-04T12:00:00Z"),
      updatedAt: new Date("2026-03-04T12:00:00Z"),
    });
    approvalRows.push({
      id: preWindowApprovalId,
      companyId,
      type: "hire_agent",
      status: "approved",
      requestedByAgentId: agentId,
      decidedByUserId: userId,
      payload: {},
      createdAt: new Date("2026-02-20T10:00:00Z"),
      decidedAt: new Date("2026-03-04T12:00:00Z"),
      updatedAt: new Date("2026-03-04T12:00:00Z"),
    });
    issueApprovalRows.push({
      companyId,
      issueId: preWindowIssueId,
      approvalId: preWindowApprovalId,
      createdAt: new Date("2026-02-20T10:00:00Z"),
    });

    for (let f = 0; f < fillerIssueIds.length; f += 1) {
      const issueId = fillerIssueIds[f]!;
      for (let i = 0; i < 4; i += 1) {
        const approvalId = randomUUID();
        const createdAt = new Date(`2026-02-10T0${f}:0${i}:00Z`);
        const resolvedAt = new Date(`2026-03-04T11:0${f}:0${i}Z`);
        interactionRows.push({
          companyId,
          issueId,
          kind: "request_confirmation",
          status: "resolved",
          createdByAgentId: agentId,
          resolvedByUserId: userId,
          payload: { prompt: `filler-${f}-${i}` } as any,
          createdAt,
          resolvedAt,
          updatedAt: resolvedAt,
        });
        approvalRows.push({
          id: approvalId,
          companyId,
          type: "hire_agent",
          status: "approved",
          requestedByAgentId: agentId,
          decidedByUserId: userId,
          payload: {},
          createdAt,
          decidedAt: resolvedAt,
          updatedAt: resolvedAt,
        });
        issueApprovalRows.push({ companyId, issueId, approvalId, createdAt });
      }
    }

    await db.insert(issueThreadInteractions).values(interactionRows);
    await db.insert(approvals).values(approvalRows);
    await db.insert(issueApprovals).values(issueApprovalRows);

    const maxSourceRows = 2;
    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db, { maxSourceRows }).getTimeline({
        companyId,
        from: new Date("2026-03-04T00:00:00Z"),
        to: new Date("2026-03-05T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    const returnedIssueIds = new Set(result.events.map((event) => event.issueId));
    expect(returnedIssueIds).toEqual(new Set([busyIssueId, preWindowIssueId]));

    const candidateQuery = queries.find(
      (entry) =>
        entry.query.includes('"interaction_candidates"')
        && entry.query.includes('"approval_candidates"'),
    );
    expect(candidateQuery).toBeDefined();
    const explainCandidates = await db.$client.unsafe(
      `explain (analyze, format json) ${candidateQuery!.query}`,
      candidateQuery!.parameters as any[],
    );
    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
    const candidateNodes = collectNodes(explainCandidates[0]!["QUERY PLAN"][0].Plan);
    const appendFeeding = (tableName: string) => {
      const hasTable = (node: any): boolean =>
        node["Parent Relationship"] !== "SubPlan"
        && node["Parent Relationship"] !== "InitPlan"
        && (node["Relation Name"] === tableName || (node.Plans ?? []).some(hasTable));
      return candidateNodes.find(
        (node) =>
          node["Node Type"] === "Append"
          && (node.Plans ?? []).length === 2
          && (node.Plans ?? []).every(hasTable),
      );
    };
    const interactionAppend = appendFeeding("issue_thread_interactions");
    const approvalAppend = appendFeeding("approvals");
    expect(interactionAppend).toBeDefined();
    expect(approvalAppend).toBeDefined();
    expect(Number(interactionAppend!["Actual Rows"])).toBeLessThanOrEqual(2 * maxSourceRows);
    expect(Number(approvalAppend!["Actual Rows"])).toBeLessThanOrEqual(2 * maxSourceRows);

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: busyIssueId,
      status: "succeeded",
      invocationSource: "issue_assigned",
      startedAt: new Date("2026-03-04T10:00:00Z"),
      finishedAt: new Date("2026-03-04T10:05:00Z"),
      createdAt: new Date("2026-03-04T10:00:00Z"),
      updatedAt: new Date("2026-03-04T10:05:00Z"),
      usageJson: {},
      contextSnapshot: {},
    });
    const largeDetails = { blob: randomBytes(16384).toString("hex") };
    await db.transaction(async (tx) => {
      await tx.insert(activityLog).values([
        {
          companyId,
          actorType: "agent",
          actorId: agentId,
          action: "issue.read_marked",
          entityType: "issue",
          entityId: busyIssueId,
          agentId,
          runId,
          details: largeDetails,
          createdAt: new Date("2026-03-04T10:02:00Z"),
        },
        {
          companyId,
          actorType: "agent",
          actorId: agentId,
          action: "issue.read_marked",
          entityType: "issue",
          entityId: busyIssueId,
          agentId,
          runId,
          details: largeDetails,
          createdAt: new Date("2026-03-04T10:03:00Z"),
        },
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const toastSizeRows = await db.$client.unsafe(
      `select pg_relation_size(reltoastrelid)::bigint as toast_bytes from pg_class where oid = 'activity_log'::regclass`,
    );
    expect(Number(toastSizeRows[0]?.toast_bytes ?? 0)).toBeGreaterThan(0);

    const readActivityToastBlocks = async () => {
      await db.execute(sql`select pg_stat_clear_snapshot()`);
      const statRows = await db.$client.unsafe(
        `select coalesce(toast_blks_read, 0)::bigint + coalesce(toast_blks_hit, 0)::bigint as toast_blks from pg_statio_user_tables where relname = 'activity_log'`,
      );
      return Number(statRows[0]?.toast_blks ?? 0);
    };

    const beforeToastBlks = await readActivityToastBlocks();
    const activityQueries: Array<{ query: string; parameters: unknown[] }> = [];
    let facts!: Awaited<ReturnType<typeof loadScopedActivityFacts>>;
    await db.transaction(async (tx) => {
      db.$client.options.debug = (_connection, query, parameters) => activityQueries.push({ query, parameters });
      try {
        facts = await loadScopedActivityFacts(
          tx as unknown as typeof db,
          companyId,
          [busyIssueId],
          new Date("2026-03-04T00:00:00Z"),
          new Date("2026-03-05T00:00:00Z"),
        );
      } finally {
        db.$client.options.debug = previousDebug;
      }
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const afterGuardedToastBlks = await readActivityToastBlocks();

    expect(afterGuardedToastBlks - beforeToastBlks).toBe(0);
    expect(facts.inWindowPairs).toEqual([{ runId, issueId: busyIssueId }]);
    expect(facts.ownershipLogs).toEqual([]);
    const scopedActivityFactQueries = activityQueries.filter((entry) => entry.query.includes('"scoped_activity"'));
    expect(scopedActivityFactQueries).toHaveLength(1);
    const explainFacts = await db.$client.unsafe(
      `explain (analyze, format json) ${scopedActivityFactQueries[0]!.query}`,
      scopedActivityFactQueries[0]!.parameters as any[],
    );
    const factNodes = collectNodes(explainFacts[0]!["QUERY PLAN"][0].Plan);
    expect(factNodes.filter((node) => node["Relation Name"] === "activity_log")).toHaveLength(1);
    expect(
      factNodes.filter((node) => node["Node Type"] === "CTE Scan" && node["CTE Name"] === "scoped_activity"),
    ).toHaveLength(2);

    const beforeUnguardedToastBlks = await readActivityToastBlocks();
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select count(*) from activity_log where company_id = ${companyId}::uuid and run_id is not null and details ->> 'blob' is not null`,
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const afterUnguardedToastBlks = await readActivityToastBlocks();
    expect(afterUnguardedToastBlks - beforeUnguardedToastBlks).toBeGreaterThan(0);
  });
});
