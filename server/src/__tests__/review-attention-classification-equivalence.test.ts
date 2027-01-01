import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  budgetIncidents,
  budgetPolicies,
  chatConversations,
  chatEndpoints,
  companies,
  companyMemberships,
  createDb,
  decisionQueues,
  decisionRetention,
  decisionTriage,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  issueComments,
  issueRelations,
  issueThreadInteractions,
  issues,
  projects,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import type { AttentionFeed, AttentionSummary, AttentionTaskIndex, Issue } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { seedReviewAttentionFixture, type ReviewAttentionFixture } from "./helpers/review-attention-fixture.js";
import { invalidateAttentionSummaryCache } from "../services/attention.js";

// Every classification the routes run is also run by the pre-fix
// implementation on the same input. A difference fails the test.
const shadow = vi.hoisted(() => ({
  mismatches: [] as string[],
  classifications: 0,
  graphsWithRelations: 0,
  findingStates: new Set<string>(),
  pathKinds: new Set<string>(),
  reviewsClassified: 0,
}));

vi.mock("../services/recovery/issue-graph-liveness.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/recovery/issue-graph-liveness.js")>();
  const reference = await import("./helpers/issue-graph-liveness-reference.js");
  const same = (label: string, current: unknown, expected: unknown) => {
    if (JSON.stringify(current) !== JSON.stringify(expected)) shadow.mismatches.push(label);
  };
  return {
    ...actual,
    classifyIssueGraphLiveness(input: Parameters<typeof actual.classifyIssueGraphLiveness>[0]) {
      const findings = actual.classifyIssueGraphLiveness(input);
      same(`findings of ${input.issues.length} tasks`, findings, reference.referenceClassifyIssueGraphLiveness(input));
      shadow.classifications += 1;
      if (input.relations.length > 0) shadow.graphsWithRelations += 1;
      for (const finding of findings) shadow.findingStates.add(finding.state);
      return findings;
    },
    createIssueReviewPathClassifier(input: Parameters<typeof actual.createIssueReviewPathClassifier>[0]) {
      const reviewPathsOf = actual.createIssueReviewPathClassifier(input);
      return (issue: Parameters<typeof reviewPathsOf>[0]) => {
        const paths = reviewPathsOf(issue);
        same(`review paths of ${issue.identifier}`, paths, reference.referenceClassifyIssueReviewPaths(input, issue));
        shadow.reviewsClassified += 1;
        for (const path of paths) shadow.pathKinds.add(path.kind);
        return paths;
      };
    },
  };
});

const { errorHandler } = await import("../middleware/index.js");
const { attentionRoutes } = await import("../routes/attention.js");
const { issueRoutes } = await import("../routes/issues.js");
const { listAttentionExhaustedRuns } = await import("../services/attention-exhausted-runs.js");
const { ATTENTION_READ_CONCURRENCY } = await import("../services/attention-summary-enrichment.js");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres review attention equivalence tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type ListedIssue = Issue & { blockedInboxAttention?: { state: string } };

describeEmbeddedPostgres("review attention through the routes: indexed classification", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let fixture!: ReviewAttentionFixture;
  let other!: ReviewAttentionFixture;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-review-attention-equivalence-");
    db = createDb(tempDb.connectionString);
    // Two companies of the same shapes. Each request reads one of them.
    fixture = await seedReviewAttentionFixture(db, { tasks: 640, agents: 24, prefix: "RAE" });
    other = await seedReviewAttentionFixture(db, { tasks: 320, agents: 12, prefix: "OTH" });
    await db.execute(sql`ANALYZE agents, issues, heartbeat_runs, issue_relations,
      issue_thread_interactions, issue_recovery_actions, agent_wakeup_requests,
      approvals, issue_approvals, chat_endpoints, chat_endpoint_resources,
      chat_conversations, chat_github_reviews, chat_message_links, chat_deliveries,
      chat_actions, run_identity_contexts, status_decisions`);
  }, 120_000);

  beforeEach(() => {
    shadow.mismatches.length = 0;
    shadow.classifications = 0;
    shadow.graphsWithRelations = 0;
    shadow.reviewsClassified = 0;
    shadow.findingStates.clear();
    shadow.pathKinds.clear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function app(target: ReviewAttentionFixture) {
    const testApp = express();
    testApp.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "board", source: "session", userId: target.userId, companyIds: [target.companyId], isInstanceAdmin: false,
      };
      next();
    });
    testApp.use("/api", attentionRoutes(db));
    testApp.use("/api", issueRoutes(db, {} as never));
    testApp.use(errorHandler);
    return testApp;
  }

  async function read<Body>(target: ReviewAttentionFixture, route: string) {
    const response = await request(app(target)).get(`/api/companies/${target.companyId}${route}`);
    expect(response.status, `${route}: ${JSON.stringify(response.body).slice(0, 300)}`).toBe(200);
    return response.body as Body;
  }

  const stable = (summary: AttentionSummary) => ({ ...summary, generatedAt: null });

  it("gives every review the paths the fixture was built with, and the pre-fix classification of every request", async () => {
    const reviews = await read<ListedIssue[]>(fixture, "/issues?status=in_review&limit=1000");
    expect(reviews).toHaveLength(fixture.expectedReviews.length);
    const byId = new Map(reviews.map((row) => [row.id, row.reviewAttention!]));
    for (const expected of fixture.expectedReviews) {
      const attention = byId.get(expected.id)!;
      const label = `${expected.identifier} (variant ${expected.variant})`;
      expect(attention.paths.map((path) => path.kind).sort(), label).toEqual([...expected.kinds].sort());
      expect(attention.state, label).toBe(expected.kinds.length > 0 ? "covered" : "stalled");
      if (expected.stalledReason) expect(attention.reason, label).toContain(expected.stalledReason);
    }
    // The fixture reaches every kind of path, a review that recovery tasks
    // cover, and the three ways a review stalls.
    expect(new Set(fixture.expectedReviews.flatMap((review) => review.kinds))).toEqual(new Set([
      "human_reviewer", "execution_participant", "monitor", "interaction", "approval", "queued_wake", "active_run",
      "recovery", "external_response",
    ]));
    expect(fixture.expectedReviews.filter((review) => review.variant < 4 && review.kinds.includes("recovery")).length).toBeGreaterThan(0);
    expect(new Set(fixture.expectedReviews.map((review) => review.stalledReason)).size).toBe(4);

    // The dashboard task list and the blocked inbox, whose task graph has the
    // blocked chains, the cycles and the terminal blockers.
    const taskList = await read<ListedIssue[]>(fixture, "/issues");
    for (const row of taskList.filter((task) => task.status === "in_review")) {
      expect(row.reviewAttention, row.identifier ?? row.id).toEqual(byId.get(row.id));
    }
    const blockedInbox = await read<ListedIssue[]>(fixture, "/issues?attention=blocked");
    expect(blockedInbox.length).toBeGreaterThan(0);

    expect(shadow.mismatches).toEqual([]);
    expect(shadow.reviewsClassified).toBeGreaterThanOrEqual(fixture.expectedReviews.length);
    expect(shadow.graphsWithRelations).toBeGreaterThan(0);
    expect([...shadow.pathKinds].sort()).toEqual([
      "active_run", "approval", "execution_participant", "external_response", "human_reviewer", "interaction",
      "monitor", "queued_wake", "recovery",
    ]);
    expect([...shadow.findingStates].sort()).toEqual(expect.arrayContaining([
      "blocked_by_assigned_backlog_issue", "blocked_by_cancelled_issue", "blocked_by_unassigned_issue",
      "blocked_by_uninvokable_assignee", "in_review_without_action_path", "invalid_review_participant",
    ]));
  }, 60_000);

  it("counts the reviews that need a person, leaves out the ones a person dismissed, and reads one company", async () => {
    const summary = await read<AttentionSummary>(fixture, "/attention/summary");
    const feed = await read<AttentionFeed>(fixture, "/attention?all=true");
    // A review needs a person when it is stalled, assigned to a user, waiting
    // for a user participant, or waiting for a pending approval.
    const needsPerson = fixture.expectedReviews.filter((review) =>
      review.kinds.length === 0 || [4, 7, 10].includes(review.variant));
    const stalled = fixture.expectedReviews.filter((review) => review.kinds.length === 0);
    expect(summary.countsBySourceKind.review).toBe(needsPerson.length);
    expect(summary.totalCount).toBe(feed.items.length);
    expect(feed.countsBySourceKind).toEqual(summary.countsBySourceKind);
    const reviewCards = feed.items.filter((item) => item.sourceKind === "review");
    const label = (id: string) => {
      const expected = fixture.expectedReviews.find((review) => review.id === id);
      return expected ? `${expected.identifier} (variant ${expected.variant})` : `task ${fixture.taskIds.indexOf(id) + 1}`;
    };
    expect(reviewCards.map((item) => label(item.subject.id)).sort()).toEqual(needsPerson.map((review) => label(review.id)).sort());
    expect(reviewCards.filter((item) => item.inlineResolvable).map((item) => label(item.subject.id)).sort())
      .toEqual(stalled.map((review) => label(review.id)).sort());

    // The other company has its own counts, and its requests read none of
    // this company's tasks.
    const otherSummary = await read<AttentionSummary>(other, "/attention/summary");
    const otherFeed = await read<AttentionFeed>(other, "/attention?all=true");
    expect(otherSummary.countsBySourceKind.review).toBe(other.expectedReviews.filter((review) =>
      review.kinds.length === 0 || [4, 7, 10].includes(review.variant)).length);
    const ownIds = new Set(fixture.taskIds);
    expect(otherFeed.items.filter((item) => ownIds.has(item.subject.id))).toEqual([]);
    expect(stable(await read<AttentionSummary>(fixture, "/attention/summary"))).toEqual(stable(summary));

    // Dismissed cards leave the count. The reviews stay stalled.
    const dismissed = reviewCards.filter((item) => item.inlineResolvable).slice(0, 3);
    expect(dismissed).toHaveLength(3);
    await db.insert(inboxDismissals).values(dismissed.map((item) => ({
      companyId: fixture.companyId, userId: fixture.userId, itemKey: item.dismissalKey, kind: "dismiss" as const,
      fingerprint: item.changeFingerprint,
    })));
    const afterDismissal = await read<AttentionSummary>(fixture, "/attention/summary");
    expect(afterDismissal.totalCount).toBe(summary.totalCount - 3);
    expect(afterDismissal.countsBySourceKind.review).toBe(needsPerson.length - 3);
    expect(afterDismissal.viewCounts.archived).toBe(summary.viewCounts.archived + 3);
    const reviews = await read<ListedIssue[]>(fixture, "/issues?status=in_review&limit=1000");
    for (const item of dismissed) {
      expect(reviews.find((row) => row.id === item.subject.id)?.reviewAttention?.state).toBe("stalled");
    }

    expect(shadow.mismatches).toEqual([]);
    expect(shadow.reviewsClassified).toBeGreaterThan(0);
  }, 60_000);

  it("keeps /attention/summary and /attention/tasks strictly read-only, bounded, and equivalent under historical noise", async () => {
    const companyId = randomUUID();
    const viewerId = "summary-ro-viewer";
    const inactiveOwnerId = "summary-ro-inactive";
    const now = Date.now();
    const windowStart = new Date(now - 2 * 86_400_000);
    const windowEnd = new Date(now + 28 * 86_400_000);

    await db.insert(companies).values({
      id: companyId,
      name: "Summary Read Only Co",
      issuePrefix: "SRO",
      requireBoardApprovalForNewAgents: false,
      defaultDecisionOwnerUserId: inactiveOwnerId,
      budgetOwnerUserId: viewerId,
    });
    for (const id of [viewerId, inactiveOwnerId]) {
      await db.insert(authUsers).values({
        id,
        name: id,
        email: `${id}@example.test`,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      }).onConflictDoNothing();
    }
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: viewerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: inactiveOwnerId, status: "suspended", membershipRole: "member" },
    ]);

    const workerId = randomUUID();
    await db.insert(agents).values({
      id: workerId,
      companyId,
      name: "SRO Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });

    const activeProjectId = randomUUID();
    const inactiveProjectId = randomUUID();
    await db.insert(projects).values([
      { id: activeProjectId, companyId, name: "Active Owner Project", status: "in_progress", decisionOwnerUserId: viewerId },
      { id: inactiveProjectId, companyId, name: "Inactive Owner Project", status: "in_progress", decisionOwnerUserId: inactiveOwnerId },
    ]);

    // Deep 4-level agent-created chain under a human-created root to exercise
    // both the initial depth 0+1+2 join and the depth >= 3 fallback loop.
    const chainIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(issues).values(chainIds.map((id, idx) => ({
      id,
      companyId,
      issueNumber: idx + 1,
      identifier: `SRO-${idx + 1}`,
      title: `Chain ${idx}`,
      status: idx === 4 ? "in_progress" : "todo",
      priority: "medium",
      parentId: idx === 0 ? null : chainIds[idx - 1]!,
      originKind: idx === 0 ? "manual" : "agent",
      createdByUserId: idx === 0 ? viewerId : null,
      createdByAgentId: idx === 0 ? null : workerId,
      assigneeAgentId: workerId,
      projectId: inactiveProjectId,
    })));

    // Project-owner escalated review + archived review + future-snoozed review + expired-snoozed review + idle Slack review.
    const projectReviewId = randomUUID();
    const archivedReviewId = randomUUID();
    const snoozedReviewId = randomUUID();
    const expiredSnoozeReviewId = randomUUID();
    const idleSlackReviewId = randomUUID();
    const openRunIssueId = randomUUID();
    const doneRunIssues = Array.from({ length: 50 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      issueNumber: 20 + idx,
      identifier: `SRO-${20 + idx}`,
      title: `Closed ${idx}`,
      status: idx % 2 === 0 ? "done" : "cancelled",
      priority: "medium",
      assigneeAgentId: workerId,
    }));
    await db.insert(issues).values([
      {
        id: projectReviewId,
        companyId,
        issueNumber: 10,
        identifier: "SRO-10",
        title: "Stalled review on project with active owner",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: workerId,
        projectId: activeProjectId,
      },
      {
        id: archivedReviewId,
        companyId,
        issueNumber: 11,
        identifier: "SRO-11",
        title: "Archived retention review",
        status: "in_review",
        priority: "medium",
        assigneeUserId: viewerId,
      },
      {
        id: snoozedReviewId,
        companyId,
        issueNumber: 12,
        identifier: "SRO-12",
        title: "Future snoozed review",
        status: "in_review",
        priority: "medium",
        assigneeUserId: viewerId,
      },
      {
        id: expiredSnoozeReviewId,
        companyId,
        issueNumber: 13,
        identifier: "SRO-13",
        title: "Expired snoozed review",
        status: "in_review",
        priority: "medium",
        assigneeUserId: viewerId,
      },
      {
        id: openRunIssueId,
        companyId,
        issueNumber: 14,
        identifier: "SRO-14",
        title: "Open issue with exhausted run",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: workerId,
      },
      {
        id: idleSlackReviewId,
        companyId,
        issueNumber: 15,
        identifier: "SRO-15",
        title: "Idle waiting Slack review",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: workerId,
      },
      ...doneRunIssues,
    ]);

    // Idle waiting Slack conversation bound to `workerId` must be excluded from
    // both /attention/summary and /attention via `loadIdleExternalChatIssueIds`.
    const slackAppId = randomUUID();
    const slackConnId = randomUUID();
    const slackEpId = randomUUID();
    await db.insert(toolApplications).values({
      id: slackAppId, companyId, name: "Slack", type: "chat",
    });
    await db.insert(toolConnections).values({
      id: slackConnId, companyId, applicationId: slackAppId, name: "Slack",
      uid: slackConnId, transport: "chat_sdk", connectionPurpose: "channel", enabled: true, status: "active",
    });
    await db.insert(chatEndpoints).values({
      id: slackEpId, companyId, connectionId: slackConnId, provider: "slack",
      publicId: slackEpId, assignedAgentId: workerId, status: "active", providerAccountId: "slack-sro",
    });
    await db.insert(chatConversations).values({
      companyId, endpointId: slackEpId, issueId: idleSlackReviewId,
      externalConversationId: "C-SRO", externalThreadId: "T-SRO", externalLabel: "SRO Slack", state: "waiting",
    });

    // Active question on depth-4 leaf + historical answered question (must be filtered in SQL).
    const activeQuestionId = randomUUID();
    const historicalQuestionId = randomUUID();
    await db.insert(issueThreadInteractions).values([
      {
        id: activeQuestionId,
        companyId,
        issueId: chainIds[4]!,
        kind: "ask_user_questions",
        status: "pending",
        createdByAgentId: workerId,
        continuationPolicy: "wake_assignee",
        payload: { version: 1, questions: [{ id: "q1", prompt: "Proceed?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }] } as never,
        createdAt: new Date(now - 10_000),
        updatedAt: new Date(now - 10_000),
      },
      {
        id: historicalQuestionId,
        companyId,
        issueId: chainIds[4]!,
        kind: "ask_user_questions",
        status: "pending",
        createdByAgentId: workerId,
        continuationPolicy: "wake_assignee",
        payload: { version: 1, questions: [{ id: "q0", prompt: "Old?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }] } as never,
        createdAt: new Date(now - 300_000),
        updatedAt: new Date(now - 300_000),
      },
    ]);
    await db.insert(issueComments).values({
      companyId,
      issueId: chainIds[4]!,
      authorUserId: viewerId,
      body: "Answered earlier.",
      createdAt: new Date(now - 120_000),
      updatedAt: new Date(now - 120_000),
    });

    // 50 historical exhausted runs on closed issues + 1 active open-issue run + 1 unkeyed run.
    const openRunId = randomUUID();
    const unkeyedRunId = randomUUID();
    const closedRuns = doneRunIssues.map((issue, idx) => ({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      status: "failed" as const,
      issueId: issue.id,
      contextSnapshot: { issueId: issue.id },
      error: `Historical failure ${idx}`,
      createdAt: new Date(now - (100 + idx) * 60_000),
      updatedAt: new Date(now - (100 + idx) * 60_000),
      finishedAt: new Date(now - (100 + idx) * 60_000),
    }));
    const allRuns = [
      ...closedRuns,
      {
        id: openRunId,
        companyId,
        agentId: workerId,
        status: "failed" as const,
        issueId: openRunIssueId,
        contextSnapshot: { issueId: openRunIssueId },
        error: "Active exhausted error",
        createdAt: new Date(now - 50_000),
        updatedAt: new Date(now - 50_000),
        finishedAt: new Date(now - 50_000),
      },
      {
        id: unkeyedRunId,
        companyId,
        agentId: workerId,
        status: "failed" as const,
        issueId: null,
        contextSnapshot: {},
        error: "Unkeyed exhausted error",
        createdAt: new Date(now - 40_000),
        updatedAt: new Date(now - 40_000),
        finishedAt: new Date(now - 40_000),
      },
    ];
    await db.insert(heartbeatRuns).values(allRuns);
    await db.insert(heartbeatRunEvents).values(allRuns.map((run) => ({
      companyId,
      runId: run.id,
      agentId: workerId,
      seq: 1,
      eventType: "lifecycle",
      message: "Bounded retry exhausted after 3 attempts",
      createdAt: run.createdAt,
    })));

    // Open budget incidents: hard stop (paired with override approval), soft >= 85%, soft < 85%.
    const policyHardId = randomUUID();
    const policySoftHighId = randomUUID();
    const policySoftLowId = randomUUID();
    const overrideApprovalId = randomUUID();
    await db.insert(budgetPolicies).values([
      { id: policyHardId, companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 1000 },
      { id: policySoftHighId, companyId, scopeType: "agent", scopeId: workerId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 1000 },
      { id: policySoftLowId, companyId, scopeType: "project", scopeId: activeProjectId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 1000 },
    ]);
    await db.insert(approvals).values({
      id: overrideApprovalId,
      companyId,
      type: "budget_override_required",
      status: "pending",
      payload: { title: "Budget override" },
    });
    await db.insert(budgetIncidents).values([
      {
        companyId,
        policyId: policyHardId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart,
        windowEnd,
        thresholdType: "hard",
        amountLimit: 1000,
        amountObserved: 1050,
        status: "open",
        approvalId: overrideApprovalId,
      },
      {
        companyId,
        policyId: policySoftHighId,
        scopeType: "agent",
        scopeId: workerId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart,
        windowEnd,
        thresholdType: "soft",
        amountLimit: 1000,
        amountObserved: 900,
        status: "open",
      },
      {
        companyId,
        policyId: policySoftLowId,
        scopeType: "project",
        scopeId: activeProjectId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart,
        windowEnd,
        thresholdType: "soft",
        amountLimit: 1000,
        amountObserved: 800,
        status: "open",
      },
    ]);

    // Seed archived retention + future/expired triage snooze without materializing any queues.
    await db.insert(decisionRetention).values({
      companyId,
      sourceKind: "review",
      sourceId: archivedReviewId,
      sourceActivityAt: new Date(now - 60_000),
      archivedAt: new Date(now - 30_000),
      archivedReason: "operator_archive",
      archivedByType: "user",
      archivedByUserId: viewerId,
    });
    await db.insert(decisionTriage).values([
      {
        companyId,
        sourceKind: "review",
        sourceId: snoozedReviewId,
        setByType: "user",
        setByUserId: viewerId,
        snoozedUntil: new Date(now + 86_400_000),
      },
      {
        companyId,
        sourceKind: "review",
        sourceId: expiredSnoozeReviewId,
        setByType: "user",
        setByUserId: viewerId,
        snoozedUntil: new Date(now - 86_400_000),
      },
    ]);

    // Verify SQL pre-filter drops all 50 closed-issue runs while preserving open + unkeyed.
    const filteredRuns = await listAttentionExhaustedRuns(db, companyId, { excludeClosedIssues: true, compact: true });
    expect(filteredRuns.map((row) => row.id).sort()).toEqual([openRunId, unkeyedRunId].sort());
    expect(filteredRuns.every((row) => row.error === null && row.exhaustionMessage === null)).toBe(true);

    // Measure cold /attention/summary and /attention/tasks through a freshly metered client.
    const meteredDb = createDb(tempDb!.connectionString);
    const meter = meterDatabaseStatements(meteredDb, tempDb!.connectionString);
    let activeStatements = 0;
    let peakStatements = 0;
    const rawClient = meteredDb.$client as unknown as {
      unsafe: (...args: unknown[]) => PromiseLike<unknown>;
    };
    const meteredUnsafe = rawClient.unsafe;
    rawClient.unsafe = function trackConcurrency(this: unknown, ...args: unknown[]) {
      activeStatements += 1;
      peakStatements = Math.max(peakStatements, activeStatements);
      const pending = Reflect.apply(meteredUnsafe, this, args) as PromiseLike<unknown>;
      pending.then(
        () => { activeStatements -= 1; },
        () => { activeStatements -= 1; },
      );
      return pending;
    };
    const resetPeak = () => {
      peakStatements = 0;
    };
    try {
      const meteredApp = express();
      meteredApp.use((req, _res, next) => {
        const isFixtureCompany = req.path.includes(fixture.companyId);
        (req as unknown as { actor: unknown }).actor = {
          type: "board",
          source: "session",
          userId: isFixtureCompany ? fixture.userId : viewerId,
          companyIds: [companyId, fixture.companyId],
          isInstanceAdmin: false,
        };
        next();
      });
      meteredApp.use("/api", attentionRoutes(meteredDb));
      meteredApp.use(errorHandler);

      // First verify true per-statement DB concurrency ceiling on the 640-task
      // fixture company, whose suspect reviews (8-select listReviewAttention
      // fanout) and blocked graphs (listBlockerAttention) overlap concurrently.
      resetPeak();
      const beforeFixtureSummary = meter.read();
      await request(meteredApp).get(`/api/companies/${fixture.companyId}/attention/summary`).expect(200);
      const afterFixtureSummary = meter.read();
      expect(afterFixtureSummary.transactions - beforeFixtureSummary.transactions).toBe(0);
      expect(peakStatements, "fixture summary peak concurrent DB statements").toBeLessThanOrEqual(ATTENTION_READ_CONCURRENCY);
      expect(peakStatements, "fixture summary exercises concurrent read lanes").toBeGreaterThanOrEqual(2);
      expect(activeStatements).toBe(0);

      resetPeak();
      meter.startLog();
      const beforeSummary = meter.read();
      const summaryRes = await request(meteredApp).get(`/api/companies/${companyId}/attention/summary`).expect(200);
      const afterSummary = meter.read();
      const summaryLog = meter.stopLog();
      expect(peakStatements, "summary peak concurrent DB statements").toBeLessThanOrEqual(ATTENTION_READ_CONCURRENCY);
      expect(activeStatements).toBe(0);

      resetPeak();
      meter.startLog();
      const beforeWarmTasks = meter.read();
      const warmTasksRes = await request(meteredApp).get(`/api/companies/${companyId}/attention/tasks`).expect(200);
      const afterWarmTasks = meter.read();
      const warmTasksLog = meter.stopLog();
      expect(afterWarmTasks.statements - beforeWarmTasks.statements, "warm taskIndex hits shared SWR cache").toBe(0);
      expect(warmTasksLog, "warm taskIndex executes zero SQL statements").toEqual([]);

      invalidateAttentionSummaryCache(meteredDb, companyId);
      resetPeak();
      meter.startLog();
      const beforeTasks = meter.read();
      const tasksRes = await request(meteredApp).get(`/api/companies/${companyId}/attention/tasks`).expect(200);
      const afterTasks = meter.read();
      const tasksLog = meter.stopLog();
      expect(peakStatements, "taskIndex peak concurrent DB statements").toBeLessThanOrEqual(ATTENTION_READ_CONCURRENCY);
      expect(activeStatements).toBe(0);
      expect({ ...warmTasksRes.body, generatedAt: tasksRes.body.generatedAt }).toEqual(tasksRes.body);

      const assertReadOnly = (label: string, deltaTx: number, deltaWaits: number, log: typeof summaryLog) => {
        expect(deltaTx, `${label} transactions`).toBe(0);
        expect(deltaWaits, `${label} waits`).toBeLessThanOrEqual(20);
        const writes = log.filter((entry) =>
          /^\s*(insert|update|delete|begin|commit)\b/i.test(entry.sql) || /\bfor\s+update\b/i.test(entry.sql),
        );
        expect(writes, `${label} write/lock statements`).toEqual([]);
      };

      assertReadOnly("summary", afterSummary.transactions - beforeSummary.transactions, afterSummary.waits - beforeSummary.waits, summaryLog);
      assertReadOnly("taskIndex", afterTasks.transactions - beforeTasks.transactions, afterTasks.waits - beforeTasks.waits, tasksLog);

      const assertServerTiming = (label: string, headerValue: unknown, expectedPhases: string[]) => {
        const header = String(headerValue ?? "");
        expect(header, `${label} Server-Timing header`).toContain("paperclip_attention;dur=");
        for (const phase of expectedPhases) {
          expect(header, `${label} Server-Timing phase ${phase}`).toContain(`attention_${phase};dur=`);
        }
        expect(header, `${label} Server-Timing omits companyId`).not.toContain(companyId);
        expect(header, `${label} Server-Timing omits viewerId`).not.toContain(viewerId);
      };
      assertServerTiming("summary", summaryRes.headers["server-timing"], [
        "bootstrap", "sources", "lane_idle_chat", "lane_reviews", "audience", "enrichment",
      ]);
      assertServerTiming("warmTaskIndex", warmTasksRes.headers["server-timing"], []);
      assertServerTiming("taskIndex", tasksRes.headers["server-timing"], [
        "bootstrap", "sources", "audience", "enrichment",
      ]);

      // Neither /attention/summary nor /attention/tasks should materialize queues or retention rows.
      const queuesAfterSummary = await db.select().from(decisionQueues).where(eq(decisionQueues.companyId, companyId));
      expect(queuesAfterSummary).toEqual([]);
      const retentionAfterSummary = await db.select().from(decisionRetention).where(eq(decisionRetention.companyId, companyId));
      expect(retentionAfterSummary).toHaveLength(1);

      // Now read the canonical full feed and assert 100% semantic equivalence.
      const feedRes = await request(meteredApp).get(`/api/companies/${companyId}/attention?all=true`).expect(200);
      const summary = summaryRes.body as AttentionSummary;
      const taskIndex = tasksRes.body as AttentionTaskIndex;
      const feed = feedRes.body as AttentionFeed;

      // Once initial queues/retention exist, a steady-state mine feed read must
      // perform zero write or FOR UPDATE lock statements (only budgetService's
      // read-only accounting snapshot when open budget incidents exist), while
      // preserving deferred presentation fields (project context) and emitting
      // Server-Timing.
      const firstMineRes = await request(meteredApp).get(`/api/companies/${companyId}/attention?all=true&view=mine`).expect(200);
      resetPeak();
      meter.startLog();
      const beforeSteadyFeed = meter.read();
      const steadyFeedRes = await request(meteredApp).get(`/api/companies/${companyId}/attention?all=true&view=mine`).expect(200);
      const afterSteadyFeed = meter.read();
      const steadyFeedLog = meter.stopLog();
      const steadyWrites = steadyFeedLog.filter((entry) =>
        /^\s*(insert|update|delete)\b/i.test(entry.sql) || /\bfor\s+update\b/i.test(entry.sql),
      );
      expect(steadyWrites, "steady feed_mine write/lock statements").toEqual([]);
      expect(afterSteadyFeed.transactions - beforeSteadyFeed.transactions, "steady feed_mine read-only accounting snapshot").toBeLessThanOrEqual(1);
      assertServerTiming("steady feed_mine", steadyFeedRes.headers["server-timing"], [
        "bootstrap", "sources", "audience", "enrichment", "presentation", "receipts",
      ]);
      expect({ ...(steadyFeedRes.body as AttentionFeed), generatedAt: null }).toEqual({
        ...(firstMineRes.body as AttentionFeed),
        generatedAt: null,
      });
      expect((steadyFeedRes.body as AttentionFeed).items.find((item) => item.subject.id === projectReviewId)?.project?.name)
        .toBe("Active Owner Project");

      // On the 640-task fixture company (zero open budget incidents), steady-state
      // feed_mine executes zero transactions and zero write/lock statements.
      await request(meteredApp).get(`/api/companies/${fixture.companyId}/attention?all=true&view=mine`).expect(200);
      meter.startLog();
      const beforeFixtureSteadyFeed = meter.read();
      await request(meteredApp).get(`/api/companies/${fixture.companyId}/attention?all=true&view=mine`).expect(200);
      const afterFixtureSteadyFeed = meter.read();
      const fixtureSteadyFeedLog = meter.stopLog();
      assertReadOnly(
        "fixture steady feed_mine",
        afterFixtureSteadyFeed.transactions - beforeFixtureSteadyFeed.transactions,
        afterFixtureSteadyFeed.waits - beforeFixtureSteadyFeed.waits,
        fixtureSteadyFeedLog,
      );

      expect(summary.totalCount).toBe(feed.totalCount);
      expect(summary.deskBadgeCount).toBe(feed.deskBadgeCount);
      expect(summary.viewCounts).toEqual(feed.viewCounts);
      expect(summary.countsBySourceKind).toEqual(feed.countsBySourceKind);
      expect(summary.waitingCount).toBe(feed.waitingCount);
      expect(summary.nextSnoozeAt).toBe(feed.nextSnoozeAt);

      expect(taskIndex.totalCount).toBe(feed.totalCount);
      expect(taskIndex.viewCounts).toEqual(feed.viewCounts);
      expect(taskIndex.countsBySourceKind).toEqual(feed.countsBySourceKind);
      const expectedTaskIds = [...new Set(feed.items.flatMap((item) =>
        item.relatedIssue ? [item.relatedIssue.id] : item.subject.kind === "issue" ? [item.subject.id] : [],
      ))].sort();
      expect([...taskIndex.taskIds].sort()).toEqual(expectedTaskIds);

      // Verify specific edge-case items made it into (or were excluded from) both views.
      const feedSubjectIds = new Set(feed.items.map((item) => item.subject.id));
      expect(feedSubjectIds.has(activeQuestionId)).toBe(true);
      expect(feedSubjectIds.has(historicalQuestionId)).toBe(false);
      expect(feedSubjectIds.has(archivedReviewId)).toBe(false);
      expect(feedSubjectIds.has(snoozedReviewId)).toBe(false);
      expect(feedSubjectIds.has(idleSlackReviewId)).toBe(false);
      expect(feedSubjectIds.has(expiredSnoozeReviewId)).toBe(true);
      expect(feedSubjectIds.has(projectReviewId)).toBe(true);
      expect(feedSubjectIds.has(openRunId)).toBe(true);
      expect(feedSubjectIds.has(unkeyedRunId)).toBe(true);
      expect(summary.countsBySourceKind.budget_alert).toBe(2);
      // Deep depth-4 question resolves instigator to viewerId (mine), project review resolves to active project owner (mine).
      expect(feed.items.find((item) => item.subject.id === activeQuestionId)?.audience).toEqual({
        kind: "user",
        userId: viewerId,
        reason: "instigator",
      });
      expect(feed.items.find((item) => item.subject.id === projectReviewId)?.audience).toEqual({
        kind: "user",
        userId: viewerId,
        reason: "project_owner",
      });
      // Budget hard stop routes to active budgetOwnerUserId (while still appearing in company).
      expect(feed.items.find((item) => item.sourceKind === "budget_alert" && item.subject.metadata?.thresholdType === "hard")?.audience).toEqual({
        kind: "user",
        userId: viewerId,
        reason: "budget_owner",
        alsoInCompany: true,
      });

      // Equal-priority, equal-updatedAt blocked tasks sharing a terminal blocker
      // must break ties using `issueLatestLogAtExpr` rules: local inbox actions
      // and automatic read-projection recovery cleanup must NOT shift the winner,
      // while a real task activity entry MUST shift it.
      const terminalBlockerId = randomUUID();
      const [lowerBlockedId, higherBlockedId] = [randomUUID(), randomUUID()].sort();
      const tiedUpdatedAt = new Date(now - 60 * 60_000);
      await db.insert(issues).values([
        {
          id: terminalBlockerId,
          companyId,
          issueNumber: 901,
          identifier: "SRO-901",
          title: "Unassigned terminal blocker",
          status: "backlog",
          priority: "high",
          originKind: "manual",
          createdByUserId: viewerId,
          createdAt: tiedUpdatedAt,
          updatedAt: tiedUpdatedAt,
        },
        {
          id: lowerBlockedId!,
          companyId,
          issueNumber: 902,
          identifier: "SRO-902",
          title: "Tied blocked task A",
          status: "blocked",
          priority: "high",
          originKind: "manual",
          createdByUserId: viewerId,
          assigneeAgentId: workerId,
          createdAt: tiedUpdatedAt,
          updatedAt: tiedUpdatedAt,
        },
        {
          id: higherBlockedId!,
          companyId,
          issueNumber: 903,
          identifier: "SRO-903",
          title: "Tied blocked task B",
          status: "blocked",
          priority: "high",
          originKind: "manual",
          createdByUserId: viewerId,
          assigneeAgentId: workerId,
          createdAt: tiedUpdatedAt,
          updatedAt: tiedUpdatedAt,
        },
      ]);
      await db.insert(issueRelations).values([
        { companyId, issueId: terminalBlockerId, relatedIssueId: lowerBlockedId!, type: "blocks" },
        { companyId, issueId: terminalBlockerId, relatedIssueId: higherBlockedId!, type: "blocks" },
      ]);
      await db.insert(activityLog).values([
        {
          companyId,
          actorType: "user",
          actorId: viewerId,
          action: "issue.read_marked",
          entityType: "issue",
          entityId: lowerBlockedId!,
          details: {},
          createdAt: new Date(tiedUpdatedAt.getTime() + 10 * 60_000),
        },
        {
          companyId,
          actorType: "user",
          actorId: viewerId,
          action: "issue.inbox_archived",
          entityType: "issue",
          entityId: lowerBlockedId!,
          details: {},
          createdAt: new Date(tiedUpdatedAt.getTime() + 11 * 60_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "issue.recovery_action_resolved",
          entityType: "issue",
          entityId: lowerBlockedId!,
          details: { source: "source_revalidation", trigger: "read_projection" },
          createdAt: new Date(tiedUpdatedAt.getTime() + 12 * 60_000),
        },
      ]);

      const feedWithIgnoredActivity = (await request(meteredApp)
        .get(`/api/companies/${companyId}/attention?all=true`)
        .expect(200)).body as AttentionFeed;
      const blockerCardBefore = feedWithIgnoredActivity.items.find(
        (item) => item.sourceKind === "blocker_attention" && item.subject.id === terminalBlockerId,
      );
      expect(blockerCardBefore?.relatedIssue?.id).toBe(higherBlockedId);

      // A genuine task activity entry on `lowerBlockedId` overrides the id tie-break.
      await db.insert(activityLog).values({
        companyId,
        actorType: "user",
        actorId: viewerId,
        action: "issue.updated",
        entityType: "issue",
        entityId: lowerBlockedId!,
        details: { field: "description" },
        createdAt: new Date(tiedUpdatedAt.getTime() + 13 * 60_000),
      });
      const feedWithRealActivity = (await request(meteredApp)
        .get(`/api/companies/${companyId}/attention?all=true`)
        .expect(200)).body as AttentionFeed;
      const blockerCardAfter = feedWithRealActivity.items.find(
        (item) => item.sourceKind === "blocker_attention" && item.subject.id === terminalBlockerId,
      );
      expect(blockerCardAfter?.relatedIssue?.id).toBe(lowerBlockedId);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  }, 60_000);
});
