import { randomUUID } from "node:crypto";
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
import { workTimelineService } from "../services/work-timeline.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("work timeline truncation discovery and straddling parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-work-timeline-parity-");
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

  async function seedBase(prefix: string) {
    const companyId = randomUUID();
    const userId = `user-${prefix.toLowerCase()}`;
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Parity Co ${prefix}`,
      issuePrefix: uniqueIssuePrefix(prefix),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Owner",
      email: `${prefix.toLowerCase()}@example.com`,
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
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, userId, agentId };
  }

  it("discovers an older run-only issue when newer same-issue and no-issue runs truncate discovery arms", async () => {
    const { companyId, userId, agentId } = await seedBase("RDT");
    const olderRunOnlyIssueId = randomUUID();
    const busyIssueId = randomUUID();
    const olderRunId = randomUUID();

    await db.insert(issues).values([
      {
        id: olderRunOnlyIssueId,
        companyId,
        title: "Older run-only issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-10T00:00:00Z"),
        updatedAt: new Date("2026-01-10T00:00:00Z"),
      },
      {
        id: busyIssueId,
        companyId,
        title: "Busy issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-11T00:00:00Z"),
        updatedAt: new Date("2026-01-11T00:00:00Z"),
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: olderRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: olderRunOnlyIssueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T08:00:00Z"),
        finishedAt: new Date("2026-03-04T08:10:00Z"),
        createdAt: new Date("2026-03-04T08:00:00Z"),
        updatedAt: new Date("2026-03-04T08:10:00Z"),
        contextSnapshot: {},
      },
      ...Array.from({ length: 3 }, (_, idx) => ({
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: "issue" as const,
        issueId: busyIssueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date(Date.parse("2026-03-04T10:00:00Z") + idx * 60_000),
        finishedAt: new Date(Date.parse("2026-03-04T10:20:00Z") + idx * 60_000),
        createdAt: new Date(Date.parse("2026-03-04T10:00:00Z") + idx * 60_000),
        updatedAt: new Date(Date.parse("2026-03-04T10:20:00Z") + idx * 60_000),
        contextSnapshot: {},
      })),
      ...Array.from({ length: 2 }, (_, idx) => ({
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: "company" as const,
        issueId: null,
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date(Date.parse("2026-03-04T11:00:00Z") + idx * 60_000),
        finishedAt: new Date(Date.parse("2026-03-04T11:20:00Z") + idx * 60_000),
        createdAt: new Date(Date.parse("2026-03-04T11:00:00Z") + idx * 60_000),
        updatedAt: new Date(Date.parse("2026-03-04T11:20:00Z") + idx * 60_000),
        contextSnapshot: {},
      })),
    ]);

    const result = await workTimelineService(db, { maxSourceRows: 2 }).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    });

    expect(result.spans.map((span) => span.runId)).toContain(olderRunId);
    expect(result.events.map((event) => event.issueId)).toContain(olderRunOnlyIssueId);
  });

  it("matches straddling spans identically across complete-prefetch, truncated-SQL, and single-issue paths", async () => {
    const { companyId, userId, agentId } = await seedBase("STP");
    const issueId = randomUUID();
    const leftStraddleRunId = randomUUID();
    const rightStraddleRunId = randomUUID();
    const liveRunId = randomUUID();
    const unfinishedNonLiveRunId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Straddling parity issue",
      status: "in_progress",
      priority: "medium",
      createdByUserId: userId,
      assigneeAgentId: agentId,
      createdAt: new Date("2026-02-01T00:00:00Z"),
      updatedAt: new Date("2026-03-04T10:00:00Z"),
    });

    await db.insert(heartbeatRuns).values([
      {
        id: leftStraddleRunId,
        companyId,
        agentId,
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-03T23:00:00Z"),
        finishedAt: new Date("2026-03-04T01:00:00Z"),
        createdAt: new Date("2026-03-03T23:00:00Z"),
        updatedAt: new Date("2026-03-04T01:00:00Z"),
        contextSnapshot: {},
      },
      {
        id: rightStraddleRunId,
        companyId,
        agentId,
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-04T23:30:00Z"),
        finishedAt: new Date("2026-03-05T00:30:00Z"),
        createdAt: new Date("2026-03-04T23:30:00Z"),
        updatedAt: new Date("2026-03-05T00:30:00Z"),
        contextSnapshot: {},
      },
      {
        id: liveRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-04T02:00:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-03-03T22:00:00Z"),
        updatedAt: new Date("2026-03-04T02:00:00Z"),
        contextSnapshot: {},
      },
      {
        id: unfinishedNonLiveRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-04T12:00:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-03-04T12:00:00Z"),
        updatedAt: new Date("2026-03-04T12:00:00Z"),
        contextSnapshot: {},
      },
    ]);

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: leftStraddleRunId,
        createdAt: new Date("2026-03-03T23:10:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: rightStraddleRunId,
        createdAt: new Date("2026-03-05T00:10:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: liveRunId,
        createdAt: new Date("2026-03-03T22:05:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: unfinishedNonLiveRunId,
        createdAt: new Date("2026-03-04T12:05:00Z"),
      },
    ]);

    const window = {
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    };

    const completePrefetch = await workTimelineService(db).getTimeline(window);
    const truncatedSql = await workTimelineService(db, { maxSourceRows: 1 }).getTimeline(window);
    const singleIssueSql = await workTimelineService(db).getTimeline({ ...window, issueId });

    const expectedIds = new Set([leftStraddleRunId, rightStraddleRunId, liveRunId, unfinishedNonLiveRunId]);
    expect(new Set(completePrefetch.spans.map((span) => span.runId))).toEqual(expectedIds);
    expect(truncatedSql.spans).toEqual(completePrefetch.spans);
    expect(singleIssueSql.spans).toEqual(completePrefetch.spans);
  });

  it("orders distinct run candidates by created_at DESC rather than finished_at DESC when truncated", async () => {
    const { companyId, userId, agentId } = await seedBase("ORD");
    const lateFinishOlderCreatedIssueId = randomUUID();
    const newerCreatedIssueBId = randomUUID();
    const newerCreatedIssueCId = randomUUID();

    await db.insert(issues).values([
      {
        id: lateFinishOlderCreatedIssueId,
        companyId,
        title: "Late finish older created",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: newerCreatedIssueBId,
        companyId,
        title: "Newer created B",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        id: newerCreatedIssueCId,
        companyId,
        title: "Newer created C",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-03T00:00:00Z"),
        updatedAt: new Date("2026-01-03T00:00:00Z"),
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: lateFinishOlderCreatedIssueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T08:00:00Z"),
        finishedAt: new Date("2026-03-04T14:00:00Z"),
        createdAt: new Date("2026-03-04T08:00:00Z"),
        updatedAt: new Date("2026-03-04T14:00:00Z"),
        contextSnapshot: {},
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: newerCreatedIssueBId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T11:00:00Z"),
        finishedAt: new Date("2026-03-04T11:10:00Z"),
        createdAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:10:00Z"),
        contextSnapshot: {},
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: newerCreatedIssueCId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:00:00Z"),
        finishedAt: new Date("2026-03-04T10:10:00Z"),
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:10:00Z"),
        contextSnapshot: {},
      },
    ]);

    const result = await workTimelineService(db, { maxSourceRows: 2 }).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    });

    const returnedIssueIds = new Set(result.events.map((event) => event.issueId));
    expect(returnedIssueIds).toEqual(new Set([newerCreatedIssueBId, newerCreatedIssueCId]));
  });
});
