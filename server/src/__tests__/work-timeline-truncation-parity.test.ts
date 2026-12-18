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
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { explainGenericPlan } from "./helpers/query-plan.js";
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
    const backfilledStartedStraddleRunId = randomUUID();
    const nullStartedStraddleRunId = randomUUID();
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
      { id: backfilledStartedStraddleRunId, companyId, agentId, status: "succeeded", invocationSource: "on_demand", startedAt: new Date("2026-03-03T23:20:00Z"), finishedAt: new Date("2026-03-04T01:20:00Z"), createdAt: new Date("2026-03-04T00:05:00Z"), updatedAt: new Date("2026-03-04T01:20:00Z"), contextSnapshot: {} },
      { id: nullStartedStraddleRunId, companyId, agentId, status: "succeeded", invocationSource: "on_demand", startedAt: null, finishedAt: new Date("2026-03-04T01:30:00Z"), createdAt: new Date("2026-03-03T23:40:00Z"), updatedAt: new Date("2026-03-04T01:30:00Z"), contextSnapshot: {} },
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
      { companyId, actorType: "agent", actorId: agentId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId, runId: backfilledStartedStraddleRunId, createdAt: new Date("2026-03-03T23:25:00Z") },
      { companyId, actorType: "agent", actorId: agentId, action: "issue.updated", entityType: "issue", entityId: issueId, agentId, runId: nullStartedStraddleRunId, createdAt: new Date("2026-03-03T23:45:00Z") },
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

    const expectedIds = new Set([
      leftStraddleRunId,
      rightStraddleRunId,
      backfilledStartedStraddleRunId,
      nullStartedStraddleRunId,
      liveRunId,
      unfinishedNonLiveRunId,
    ]);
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

  it("matches spans identically across complete-prefetch, truncated-SQL, and single-issue paths for native, inline, legacy, and out-of-window runs", async () => {
    const { companyId, userId, agentId } = await seedBase("BND");
    const issueId = randomUUID();
    const nativeRunId = randomUUID();
    const inlineRunId = randomUUID();
    const legacyRunId = randomUUID();
    const beforeWindowActivityRunId = randomUUID();
    const afterWindowActivityRunId = randomUUID();
    const preWindowUnfinishedNonLiveRunId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Binding parity issue",
      status: "in_progress",
      priority: "medium",
      createdByUserId: userId,
      assigneeAgentId: agentId,
      createdAt: new Date("2026-02-01T00:00:00Z"),
      updatedAt: new Date("2026-03-04T10:00:00Z"),
    });

    await db.insert(heartbeatRuns).values([
      {
        id: nativeRunId,
        companyId,
        agentId,
        scopeKind: "company",
        nativeIssueId: issueId,
        issueId: null,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T09:00:00Z"),
        finishedAt: new Date("2026-03-04T09:10:00Z"),
        createdAt: new Date("2026-03-04T09:00:00Z"),
        updatedAt: new Date("2026-03-04T09:10:00Z"),
        usageJson: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 },
        contextSnapshot: {},
      },
      {
        id: inlineRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        nativeIssueId: null,
        issueId,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T10:00:00Z"),
        finishedAt: new Date("2026-03-04T10:10:00Z"),
        createdAt: new Date("2026-03-04T10:00:00Z"),
        updatedAt: new Date("2026-03-04T10:10:00Z"),
        usageJson: { inputTokens: 20, cachedInputTokens: 4, outputTokens: 6 },
        contextSnapshot: {},
      },
      {
        id: legacyRunId,
        companyId,
        agentId,
        scopeKind: "company",
        nativeIssueId: null,
        issueId: null,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T11:00:00Z"),
        finishedAt: new Date("2026-03-04T11:10:00Z"),
        createdAt: new Date("2026-03-04T11:00:00Z"),
        updatedAt: new Date("2026-03-04T11:10:00Z"),
        usageJson: { inputTokens: 30, cachedInputTokens: 6, outputTokens: 9 },
        contextSnapshot: { issueId },
      },
      {
        id: beforeWindowActivityRunId,
        companyId,
        agentId,
        scopeKind: "company",
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-03T10:00:00Z"),
        finishedAt: new Date("2026-03-03T11:00:00Z"),
        createdAt: new Date("2026-03-03T10:00:00Z"),
        updatedAt: new Date("2026-03-03T11:00:00Z"),
        contextSnapshot: {},
      },
      {
        id: afterWindowActivityRunId,
        companyId,
        agentId,
        scopeKind: "company",
        status: "succeeded",
        invocationSource: "on_demand",
        startedAt: new Date("2026-03-05T10:00:00Z"),
        finishedAt: new Date("2026-03-05T11:00:00Z"),
        createdAt: new Date("2026-03-05T10:00:00Z"),
        updatedAt: new Date("2026-03-05T11:00:00Z"),
        contextSnapshot: {},
      },
      {
        id: preWindowUnfinishedNonLiveRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        nativeIssueId: issueId,
        issueId,
        status: "failed",
        invocationSource: "issue_assigned",
        startedAt: new Date("2026-03-04T12:00:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-03-03T22:00:00Z"),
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
        runId: beforeWindowActivityRunId,
        createdAt: new Date("2026-03-03T10:30:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId: afterWindowActivityRunId,
        createdAt: new Date("2026-03-05T10:30:00Z"),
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

    expect(new Set(completePrefetch.spans.map((span) => span.runId))).toEqual(
      new Set([nativeRunId, inlineRunId, legacyRunId]),
    );
    expect(truncatedSql.spans).toEqual(completePrefetch.spans);
    expect(singleIssueSql.spans).toEqual(completePrefetch.spans);
  });

  it("uses issue-scoped index probes, zero heartbeat_runs TOAST detoasting, and bounded non-run arms when truncated", async () => {
    const { companyId, userId, agentId } = await seedBase("TPL");
    const targetIssueId = randomUUID();
    const straddlingRunId = randomUUID();
    const targetNativeRunId = randomUUID();

    const distractorIssueIds = Array.from({ length: 80 }, () => randomUUID());
    await db.insert(issues).values([
      {
        id: targetIssueId,
        companyId,
        title: "Target issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-03-04T20:00:00Z"),
        updatedAt: new Date("2026-03-04T20:00:00Z"),
      },
      ...distractorIssueIds.map((id, idx) => ({
        id,
        companyId,
        title: `Distractor issue ${idx}`,
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date(Date.parse("2026-03-04T01:00:00Z") + idx * 60_000),
        updatedAt: new Date(Date.parse("2026-03-04T01:00:00Z") + idx * 60_000),
      })),
    ]);

    const largeContext = { blob: randomBytes(16384).toString("hex") };
    const distractorRuns = Array.from({ length: 240 }, (_, idx) => {
      const distId = distractorIssueIds[idx % distractorIssueIds.length]!;
      const mode = idx % 10;
      return {
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: mode >= 7 ? ("company" as const) : ("issue" as const),
        nativeIssueId: mode < 4 ? distId : null,
        issueId: mode < 7 ? distId : null,
        status: "succeeded",
        invocationSource: "issue_assigned",
        startedAt: new Date(Date.parse("2026-03-04T02:00:00Z") + idx * 10_000),
        finishedAt: new Date(Date.parse("2026-03-04T02:30:00Z") + idx * 10_000),
        createdAt: new Date(Date.parse("2026-03-04T02:00:00Z") + idx * 10_000),
        updatedAt: new Date(Date.parse("2026-03-04T02:30:00Z") + idx * 10_000),
        contextSnapshot: mode >= 7 ? { issueId: distId } : largeContext,
      };
    });

    const distractorUnfinishedRuns = Array.from({ length: 120 }, (_, idx) => {
      const distId = distractorIssueIds[idx % distractorIssueIds.length]!;
      const isLegacy = idx % 3 === 0;
      return {
        id: randomUUID(),
        companyId,
        agentId,
        scopeKind: isLegacy ? ("company" as const) : ("issue" as const),
        nativeIssueId: isLegacy ? null : distId,
        issueId: isLegacy ? null : distId,
        status: idx % 2 === 0 ? "running" : "failed",
        invocationSource: "issue_assigned",
        startedAt: new Date(Date.parse("2026-03-04T06:00:00Z") + idx * 10_000),
        finishedAt: null,
        createdAt: new Date(Date.parse("2026-03-04T06:00:00Z") + idx * 10_000),
        updatedAt: new Date(Date.parse("2026-03-04T06:00:00Z") + idx * 10_000),
        contextSnapshot: isLegacy ? { issueId: distId } : largeContext,
      };
    });

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        ...distractorRuns,
        ...distractorUnfinishedRuns,
        {
          id: targetNativeRunId,
          companyId,
          agentId,
          scopeKind: "issue",
          nativeIssueId: targetIssueId,
          issueId: targetIssueId,
          status: "succeeded",
          invocationSource: "issue_assigned",
          startedAt: new Date("2026-03-04T10:00:00Z"),
          finishedAt: new Date("2026-03-04T10:15:00Z"),
          createdAt: new Date("2026-03-04T10:00:00Z"),
          updatedAt: new Date("2026-03-04T10:15:00Z"),
          contextSnapshot: largeContext,
        },
        {
          id: straddlingRunId,
          companyId,
          agentId,
          scopeKind: "issue",
          nativeIssueId: distractorIssueIds[0]!,
          issueId: distractorIssueIds[0]!,
          status: "succeeded",
          invocationSource: "on_demand",
          startedAt: new Date("2026-03-03T23:30:00Z"),
          finishedAt: new Date("2026-03-04T00:30:00Z"),
          createdAt: new Date("2026-03-03T23:30:00Z"),
          updatedAt: new Date("2026-03-04T00:30:00Z"),
          contextSnapshot: largeContext,
        },
      ]);
      await tx.insert(activityLog).values([
        {
          companyId,
          actorType: "agent",
          actorId: agentId,
          action: "issue.updated",
          entityType: "issue",
          entityId: targetIssueId,
          agentId,
          runId: straddlingRunId,
          createdAt: new Date("2026-03-03T23:45:00Z"),
        },
        ...distractorRuns.slice(0, 80).map((run, idx) => ({
          companyId,
          actorType: "agent",
          actorId: agentId,
          action: "issue.updated",
          entityType: "issue",
          entityId: distractorIssueIds[idx % distractorIssueIds.length]!,
          agentId,
          runId: run.id,
          createdAt: new Date(Date.parse("2026-03-03T10:00:00Z") + idx * 10_000),
        })),
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze activity_log`);
    await db.execute(sql`select pg_stat_force_next_flush()`);

    const toastSizeRows = await db.$client.unsafe(
      `select pg_relation_size(reltoastrelid)::bigint as toast_bytes from pg_class where oid = 'heartbeat_runs'::regclass`,
    );
    expect(Number(toastSizeRows[0]?.toast_bytes ?? 0)).toBeGreaterThan(0);

    const readRunToastBlocks = async () => {
      await db.execute(sql`select pg_stat_clear_snapshot()`);
      const statRows = await db.$client.unsafe(
        `select coalesce(toast_blks_read, 0)::bigint + coalesce(toast_blks_hit, 0)::bigint as toast_blks from pg_statio_user_tables where relname = 'heartbeat_runs'`,
      );
      return Number(statRows[0]?.toast_blks ?? 0);
    };

    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const previousDebug = db.$client.options.debug;
    const beforeToastBlks = await readRunToastBlocks();
    let result!: Awaited<ReturnType<ReturnType<typeof workTimelineService>["getTimeline"]>>;
    await db.transaction(async (tx) => {
      db.$client.options.debug = (_connection, query, parameters) => queries.push({ query, parameters });
      try {
        result = await workTimelineService(tx as unknown as typeof db, { maxSourceRows: 5 }).getTimeline({
          companyId,
          from: new Date("2026-03-04T00:00:00Z"),
          to: new Date("2026-03-05T00:00:00Z"),
          limit: 1,
        });
      } finally {
        db.$client.options.debug = previousDebug;
      }
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const afterToastBlks = await readRunToastBlocks();

    expect(afterToastBlks - beforeToastBlks).toBe(0);
    expect(new Set(result.spans.map((span) => span.runId))).toEqual(new Set([targetNativeRunId, straddlingRunId]));

    const scopedRunsQuery = queries.find(
      (entry) =>
        entry.query.includes('"heartbeat_runs"')
        && entry.query.includes("usage_json")
        && /union all/i.test(entry.query),
    );
    expect(scopedRunsQuery).toBeDefined();
    expect(scopedRunsQuery!.query).toMatch(/"heartbeat_runs"\."native_issue_id"\s*=\s*any\(/i);

    const straddlingJoinQuery = queries.find(
      (entry) =>
        entry.query.includes('"straddling_runs"')
        && entry.query.includes('"activity_log"')
        && entry.query.includes('"heartbeat_runs"'),
    );
    expect(straddlingJoinQuery).toBeDefined();
    expect(straddlingJoinQuery!.query).toMatch(/"heartbeat_runs"\."finished_at"\s*>/i);
    expect(straddlingJoinQuery!.query).toMatch(/"heartbeat_runs"\."created_at"\s*</i);

    const separateStraddlingRunIdQueries = queries.filter(
      (entry) =>
        entry.query.includes('"activity_log"')
        && !entry.query.includes('"heartbeat_runs"')
        && /"activity_log"\."run_id"\s*=\s*any\(/i.test(entry.query),
    );
    expect(separateStraddlingRunIdQueries).toHaveLength(0);

    const nonRunCandidateQuery = queries.find(
      (entry) => entry.query.includes('"interaction_candidates"') && entry.query.includes('"approval_candidates"'),
    );
    expect(nonRunCandidateQuery).toBeDefined();
    expect(nonRunCandidateQuery!.query.match(/\blimit\s+5\b/gi)?.length ?? 0).toBeGreaterThanOrEqual(7);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const scopedPlan = await explainGenericPlan(
        planDb,
        { query: scopedRunsQuery!.query, params: scopedRunsQuery!.parameters },
        { disableSeqScan: true },
      );
      const scopedIndexes = new Set(scopedPlan.map((node) => node.index).filter(Boolean));
      expect(
        scopedIndexes.has("heartbeat_runs_company_native_issue_created_idx")
        || scopedIndexes.has("heartbeat_runs_company_native_issue_id_uq")
        || scopedIndexes.has("heartbeat_runs_company_native_issue_contract_id_uq"),
      ).toBe(true);
      expect(scopedIndexes.has("heartbeat_runs_company_issue_created_idx")).toBe(true);
      expect(
        scopedIndexes.has("heartbeat_runs_company_ctx_issue_created_idx")
        || scopedIndexes.has("heartbeat_runs_company_issue_created_idx"),
      ).toBe(true);
      expect(scopedIndexes.has("heartbeat_runs_company_live_ctx_issue_idx")).toBe(false);
      expect(scopedPlan.some((node) => node.type === "Seq Scan")).toBe(false);
      await planDb.$client.unsafe("SET enable_seqscan = off");
      let actualScopedRemoved = 0;
      try {
        const actualExplain = await planDb.$client.unsafe(
          `explain (analyze, format json) ${scopedRunsQuery!.query}`,
          scopedRunsQuery!.parameters as any[],
        );
        const collectNodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(collectNodes)];
        actualScopedRemoved = collectNodes(actualExplain[0]!["QUERY PLAN"][0].Plan)
          .filter((node) => node["Relation Name"] === "heartbeat_runs")
          .reduce(
            (sum, node) => sum + Number(node["Rows Removed by Filter"] ?? 0) * Number(node["Actual Loops"] ?? 1),
            0,
          );
      } finally {
        await planDb.$client.unsafe("RESET enable_seqscan").catch(() => {});
      }
      expect(actualScopedRemoved).toBeLessThan(20);

      const straddlingPlan = await explainGenericPlan(
        planDb,
        { query: straddlingJoinQuery!.query, params: straddlingJoinQuery!.parameters },
        { disableSeqScan: true },
      );
      const straddlingIndexes = new Set(straddlingPlan.map((node) => node.index).filter(Boolean));
      expect(straddlingIndexes.has("activity_log_run_id_idx")).toBe(true);
      expect(straddlingPlan.some((node) => node.type === "Seq Scan")).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });

  it("retains distinct issues under maxSourceRows when one issue has many interactions and approvals", async () => {
    const { companyId, userId, agentId } = await seedBase("DIS");
    const busyIssueId = randomUUID();
    const olderInteractionIssueId = randomUUID();
    const olderApprovalIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: busyIssueId,
        companyId,
        title: "Busy issue with multiple rows",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-10T00:00:00Z"),
        updatedAt: new Date("2026-01-10T00:00:00Z"),
      },
      {
        id: olderInteractionIssueId,
        companyId,
        title: "Older interaction issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-11T00:00:00Z"),
        updatedAt: new Date("2026-01-11T00:00:00Z"),
      },
      {
        id: olderApprovalIssueId,
        companyId,
        title: "Older approval issue",
        status: "in_progress",
        priority: "medium",
        createdByUserId: userId,
        assigneeAgentId: agentId,
        createdAt: new Date("2026-01-12T00:00:00Z"),
        updatedAt: new Date("2026-01-12T00:00:00Z"),
      },
    ]);

    await db.insert(issueThreadInteractions).values([
      ...Array.from({ length: 4 }, (_, idx) => ({
        companyId,
        issueId: busyIssueId,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: `Busy ${idx}` } as any,
        createdAt: new Date(Date.parse("2026-03-04T12:00:00Z") + idx * 60_000),
        resolvedAt: new Date(Date.parse("2026-03-04T13:00:00Z") + idx * 60_000),
        updatedAt: new Date(Date.parse("2026-03-04T13:00:00Z") + idx * 60_000),
      })),
      {
        companyId,
        issueId: olderInteractionIssueId,
        kind: "request_confirmation",
        status: "resolved",
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        payload: { prompt: "Older interaction" } as any,
        createdAt: new Date("2026-03-04T08:00:00Z"),
        resolvedAt: new Date("2026-03-04T08:30:00Z"),
        updatedAt: new Date("2026-03-04T08:30:00Z"),
      },
    ]);

    const busyApprovalIds = Array.from({ length: 4 }, () => randomUUID());
    const olderApprovalId = randomUUID();
    await db.insert(approvals).values([
      ...busyApprovalIds.map((id, idx) => ({
        id,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date(Date.parse("2026-03-04T14:00:00Z") + idx * 60_000),
        decidedAt: new Date(Date.parse("2026-03-04T15:00:00Z") + idx * 60_000),
        updatedAt: new Date(Date.parse("2026-03-04T15:00:00Z") + idx * 60_000),
      })),
      {
        id: olderApprovalId,
        companyId,
        type: "hire_agent",
        status: "approved",
        requestedByAgentId: agentId,
        decidedByUserId: userId,
        payload: {},
        createdAt: new Date("2026-02-01T09:00:00Z"),
        decidedAt: new Date("2026-03-04T09:30:00Z"),
        updatedAt: new Date("2026-03-04T09:30:00Z"),
      },
    ]);
    await db.insert(issueApprovals).values([
      ...busyApprovalIds.map((approvalId) => ({
        companyId,
        issueId: busyIssueId,
        approvalId,
        createdAt: new Date("2026-03-04T14:00:00Z"),
      })),
      {
        companyId,
        issueId: olderApprovalIssueId,
        approvalId: olderApprovalId,
        createdAt: new Date("2026-03-04T09:00:00Z"),
      },
    ]);

    const result = await workTimelineService(db, { maxSourceRows: 2 }).getTimeline({
      companyId,
      from: new Date("2026-03-04T00:00:00Z"),
      to: new Date("2026-03-05T00:00:00Z"),
    });

    const returnedIssueIds = new Set(result.events.map((event) => event.issueId));
    expect(returnedIssueIds).toEqual(new Set([busyIssueId, olderInteractionIssueId, olderApprovalIssueId]));
  });
});
