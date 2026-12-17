import { randomUUID } from "node:crypto";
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
import { explainGenericPlanTree } from "./helpers/query-plan.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { workTimelineService } from "../services/work-timeline.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("work timeline OR-split index scans and single heartbeat_runs wave", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-work-timeline-plan-");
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

  it("splits OR timestamp predicates with literal LIMITs, scans heartbeat_runs once, and uses index scans under force_generic_plan", async () => {
    const companyId = randomUUID();
    const userId = "user-owner";
    const readerUserId = "user-timeline-reader";
    const agentAId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Timeline Plan Co",
      issuePrefix: uniqueIssuePrefix("TLP"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values([
      {
        id: userId,
        name: "Owner User",
        email: "owner@example.com",
        emailVerified: true,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: readerUserId,
        name: "Reader",
        email: "timeline-reader@example.com",
        emailVerified: true,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "operator",
      },
      {
        companyId,
        principalType: "user",
        principalId: readerUserId,
        status: "active",
        membershipRole: "operator",
      },
    ]);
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

    const historicalIssues = Array.from({ length: 400 }, (_, index) => {
      const ts = new Date(Date.parse("2026-01-01T00:00:00Z") + index * 60_000);
      return {
        id: randomUUID(),
        companyId,
        title: `Historical ${index}`,
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: ts,
        updatedAt: ts,
      };
    });

    const createdIssueId = randomUUID();
    const updatedIssueId = randomUUID();
    const resolvedInteractionIssueId = randomUUID();
    const decidedApprovalIssueId = randomUUID();
    const straddlingIssueId = randomUUID();
    const privateIssueId = randomUUID();

    await db.insert(issues).values([
      ...historicalIssues,
      {
        id: createdIssueId,
        companyId,
        title: "Created in window",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-03-04T09:00:00Z"),
        updatedAt: new Date("2026-03-04T09:00:00Z"),
      },
      {
        id: updatedIssueId,
        companyId,
        title: "Updated in window",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-01T09:00:00Z"),
        updatedAt: new Date("2026-03-04T10:00:00Z"),
      },
      {
        id: resolvedInteractionIssueId,
        companyId,
        title: "Interaction resolved in window",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-02T09:00:00Z"),
        updatedAt: new Date("2026-02-02T09:00:00Z"),
      },
      {
        id: decidedApprovalIssueId,
        companyId,
        title: "Approval decided in window",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-03T09:00:00Z"),
        updatedAt: new Date("2026-02-03T09:00:00Z"),
      },
      {
        id: straddlingIssueId,
        companyId,
        title: "Straddling run issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentAId,
        createdAt: new Date("2026-02-04T09:00:00Z"),
        updatedAt: new Date("2026-03-04T10:30:00Z"),
      },
      {
        id: privateIssueId,
        companyId,
        title: "Private issue",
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

    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: resolvedInteractionIssueId,
      kind: "request_confirmation",
      status: "resolved",
      createdByAgentId: agentAId,
      resolvedByUserId: userId,
      payload: { prompt: "Approve?" } as any,
      createdAt: new Date("2026-02-02T10:00:00Z"),
      resolvedAt: new Date("2026-03-04T12:00:00Z"),
      updatedAt: new Date("2026-03-04T12:00:00Z"),
    });

    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "hire_agent",
      status: "approved",
      requestedByAgentId: agentAId,
      decidedByUserId: userId,
      payload: {},
      createdAt: new Date("2026-02-03T10:00:00Z"),
      decidedAt: new Date("2026-03-04T13:00:00Z"),
      updatedAt: new Date("2026-03-04T13:00:00Z"),
    });
    await db.insert(issueApprovals).values({
      companyId,
      issueId: decidedApprovalIssueId,
      approvalId,
      createdAt: new Date("2026-02-03T10:00:00Z"),
    });

    const straddlingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: straddlingRunId,
      companyId,
      agentId: agentAId,
      status: "succeeded",
      invocationSource: "on_demand",
      startedAt: new Date("2026-03-03T23:00:00Z"),
      finishedAt: new Date("2026-03-04T01:00:00Z"),
      createdAt: new Date("2026-03-03T23:00:00Z"),
      updatedAt: new Date("2026-03-04T01:00:00Z"),
      contextSnapshot: {},
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentAId,
      action: "issue.updated",
      entityType: "issue",
      entityId: straddlingIssueId,
      agentId: agentAId,
      runId: straddlingRunId,
      createdAt: new Date("2026-03-03T23:05:00Z"),
    });

    await db.execute(sql`analyze issues`);
    await db.execute(sql`analyze issue_thread_interactions`);
    await db.execute(sql`analyze approvals`);
    await db.execute(sql`analyze issue_approvals`);
    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze activity_log`);

    const readCondition = await issueReadSqlCondition(db, {
      type: "board",
      userId: readerUserId,
      source: "session",
      isInstanceAdmin: false,
    });

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        from: new Date("2026-03-04T00:00:00Z"),
        to: new Date("2026-03-05T00:00:00Z"),
        readCondition,
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    const returnedIssueIds = new Set(result.events.map((event) => event.issueId));
    expect(returnedIssueIds).toEqual(
      new Set([
        createdIssueId,
        updatedIssueId,
        resolvedInteractionIssueId,
        decidedApprovalIssueId,
        straddlingIssueId,
      ]),
    );
    expect(returnedIssueIds.has(privateIssueId)).toBe(false);
    expect(result.spans.map((span) => span.runId)).toEqual([straddlingRunId]);
    expect(result.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "approved", issueId: resolvedInteractionIssueId }),
        expect.objectContaining({ kind: "approved", issueId: decidedApprovalIssueId }),
      ]),
    );

    expect(queries.every((entry) => !/\blimit\s+\$/i.test(entry.query))).toBe(true);

    const candidateQuery = queries.find(
      (entry) => entry.query.includes('"issues"') && /\blimit\s+5000\b/i.test(entry.query),
    );
    expect(candidateQuery).toBeDefined();
    expect(candidateQuery!.query).not.toMatch(/created_at[^)]*\bor\b[^)]*(updated_at|resolved_at|decided_at)/i);

    const heartbeatRunWindowScans = queries.filter(
      (entry) => entry.query.includes('"heartbeat_runs"') && /union all/i.test(entry.query),
    );
    expect(heartbeatRunWindowScans).toHaveLength(1);
    expect(heartbeatRunWindowScans[0]!.query).not.toContain("usage_json");
    expect(heartbeatRunWindowScans[0]!.query).toMatch(/\blimit\s+5000\b/i);

    const heartbeatRunPkQueries = queries.filter(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && !/union all/i.test(entry.query)
        && /"heartbeat_runs"\."id"\s*=\s*any\(/i.test(entry.query),
    );
    expect(heartbeatRunPkQueries).toHaveLength(1);
    expect(heartbeatRunPkQueries[0]!.query).toContain("usage_json");

    const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let genericPlanTree: Record<string, unknown>;
    try {
      genericPlanTree = await explainGenericPlanTree(planDb, {
        query: candidateQuery!.query,
        params: candidateQuery!.parameters,
      });
    } finally {
      await planDb.$client.end();
    }
    const issueScans = collectNodes(genericPlanTree).filter((node) => node["Relation Name"] === "issues");
    expect(issueScans.length).toBeGreaterThanOrEqual(2);
    for (const scan of issueScans) {
      expect(scan["Node Type"]).toMatch(/Index/);
      expect(String(scan["Filter"] ?? "")).not.toMatch(/created_at.*\bor\b.*updated_at/i);
    }
    expect(issueScans.map((scan) => scan["Index Name"])).toEqual(
      expect.arrayContaining(["issues_company_created_idx"]),
    );
  });

  it("loads usage_json only for selected project runs via PK batch query", async () => {
    const companyId = randomUUID();
    const userId = "user-project-owner";
    const agentId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();
    const runAId = randomUUID();
    const runBId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Project Scope Co",
      issuePrefix: uniqueIssuePrefix("PSC"),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Project Owner",
      email: "project-owner@example.com",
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
      name: "Scoped Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values([
      { id: projectAId, companyId, name: "Project A", status: "in_progress" },
      { id: projectBId, companyId, name: "Project B", status: "in_progress" },
    ]);
    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        projectId: projectAId,
        title: "Project A task",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-03-04T09:00:00Z"),
        updatedAt: new Date("2026-03-04T09:00:00Z"),
      },
      {
        id: issueBId,
        companyId,
        projectId: projectBId,
        title: "Project B task",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-03-04T09:05:00Z"),
        updatedAt: new Date("2026-03-04T09:05:00Z"),
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: runAId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: issueAId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:00:00Z"),
        finishedAt: new Date("2026-03-04T10:10:00Z"),
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:10:00Z"),
        usageJson: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 25 },
        contextSnapshot: {},
      },
      {
        id: runBId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: issueBId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:15:00Z"),
        finishedAt: new Date("2026-03-04T10:25:00Z"),
        createdAt: new Date("2026-03-04T10:15:00Z"),
        updatedAt: new Date("2026-03-04T10:25:00Z"),
        usageJson: { inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999 },
        contextSnapshot: {},
      },
    ]);

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
    let result;
    try {
      result = await workTimelineService(db).getTimeline({
        companyId,
        projectId: projectAId,
        from: new Date("2026-03-04T00:00:00Z"),
        to: new Date("2026-03-05T00:00:00Z"),
      });
    } finally {
      db.$client.options.debug = previousDebug;
    }

    expect(result.spans.map((span) => span.runId)).toEqual([runAId]);
    expect(result.spans[0]?.usage).toEqual({
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 25,
      totalTokens: 125,
    });

    const usageQueries = queries.filter((entry) => entry.query.includes("usage_json"));
    expect(usageQueries).toHaveLength(1);
    expect(usageQueries[0]!.query).toMatch(/"heartbeat_runs"\."id"\s*=\s*any\(/i);
    const serializedParams = JSON.stringify(usageQueries[0]!.parameters);
    expect(serializedParams).toContain(runAId);
    expect(serializedParams).not.toContain(runBId);
  });
});
