import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, notInArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  agentRuntimeState,
  budgetPolicies,
  companies,
  authUsers,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueRecoveryActions,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  issues,
  projects,
  projectWorkspaces,
  toolActionDeliveries,
  toolActionRequests,
  toolInvocations,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Acknowledged liveness escalation.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { closeProcessRunAdmission, resetProcessRunAdmissionForTests } from "../services/heartbeat/run-admission.ts";
import { attentionService } from "../services/attention.ts";
import { issueService } from "../services/issues.ts";
import { toolActionDeliveryService } from "../services/tool-action-delivery.ts";
import { escalateExhaustedIssueReviewPathRecovery } from "../services/recovery/review-path-recovery-escalation.ts";
import { runningProcesses } from "../adapters/index.ts";
import {
  buildIssueBlockersResolvedWakeStateKey,
  buildIssueBlockersResolvedWakeStateKeyWithoutCycle,
} from "../services/issue-dependency-wakeups.ts";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl
  ? { supported: true, reason: undefined }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue liveness escalation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat resolved dependency wake reconciliation", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!externalUrl) {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-issue-liveness-");
    }
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    // Dependency reconciliation heals missing wakes by enqueuing an
    // on-demand wake, which dispatches a heartbeat run fire-and-forget (see
    // startNextQueuedRunForAgent → executeRun in the heartbeat service). That
    // background run keeps writing rows (workspace_operations, heartbeat_run_events)
    // after the awaited call resolves. Deterministically await those in-flight
    // executions before clearing tables — otherwise an escaping heartbeat_run_events
    // insert can land between the events delete and the heartbeat_runs delete and
    // trip the run_events → runs foreign key.
    await heartbeatService(db).drainActiveRunExecutions();
    vi.clearAllMocks();
    runningProcesses.clear();
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(workspaceOperations);
    await db.delete(issueComments);
    await db.delete(issueTreeHoldMembers);
    await db.delete(issueTreeHolds);
    await db.delete(issueRelations);
    await db.delete(issueRecoveryActions);
    await db.delete(toolActionDeliveries);
    await db.delete(toolActionRequests);
    await db.delete(toolInvocations);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(budgetPolicies);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 30_000);

  async function seedBlockedChain(opts: {
    outsideLookback?: boolean;
    blockerStatus?: string;
    blockerAssigneeAgentId?: "coder" | "manager" | null;
  } = {}) {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const blockedIssueId = randomUUID();
    const blockerIssueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: false } },
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: false } },
        permissions: {},
      },
    ]);

    const issueTimestamp = opts.outsideLookback === true
      ? new Date(Date.now() - 25 * 60 * 60 * 1000)
      : new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(issues).values([
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked parent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: coderId,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
        createdAt: issueTimestamp,
        updatedAt: issueTimestamp,
      },
      {
        id: blockerIssueId,
        companyId,
        title: "Missing unblock owner",
        status: opts.blockerStatus ?? "todo",
        priority: "medium",
        assigneeAgentId: opts.blockerAssigneeAgentId === "coder"
          ? coderId
          : opts.blockerAssigneeAgentId === "manager"
            ? managerId
            : null,
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
        createdAt: issueTimestamp,
        updatedAt: issueTimestamp,
      },
    ]);

    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    return { companyId, managerId, coderId, blockedIssueId, blockerIssueId };
  }

  async function seedResolvedDependencyBackstopFixture(opts: {
    workspaceState?: "none" | "not_finalized" | "finalized";
    assignee?: "agent" | null;
  } = {}) {
    const workspaceState = opts.workspaceState ?? "none";
    const companyId = randomUUID();
    const agentId = randomUUID();
    const ownerUserId = randomUUID();
    const blockedIssueId = randomUUID();
    const blockerIssueId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    // The responsible-user intersection requires both the account and its
    // active membership; a membership pointing at a nonexistent user is denied.
    await db.insert(authUsers).values({ id: ownerUserId, name: "Fixture owner", email: `${ownerUserId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Priya",
      role: "engineer",
      status: "idle",
      adapterType: "test_adapter",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    if (workspaceState !== "none") {
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Synthetic dependency project",
        status: "in_progress",
      });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Synthetic workspace",
        sourceType: "git_worktree",
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Synthetic execution workspace",
        providerType: "git_worktree",
      });
    }

    await db.insert(issues).values([
      {
        id: blockedIssueId,
        companyId,
        projectId: workspaceState === "none" ? null : projectId,
        title: "Synthetic blocked dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: opts.assignee === null ? null : agentId,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: blockerIssueId,
        companyId,
        projectId: workspaceState === "none" ? null : projectId,
        title: "Synthetic completed blocker",
        status: "done",
        priority: "medium",
        executionWorkspaceId: workspaceState === "none" ? null : executionWorkspaceId,
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    if (workspaceState === "not_finalized") {
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        issueId: blockerIssueId,
        phase: "adapter_execute",
        status: "succeeded",
        startedAt: new Date(Date.now() - 60_000),
      });
    } else if (workspaceState === "finalized") {
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        issueId: blockerIssueId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date(),
      });
    }

    return { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId };
  }

  it.each(["pathless", "monitor"] as const)("runs exactly one bounded review-path recovery with %s disposition", async (disposition) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Review Recovery Co",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Review Agent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "External build follow-up",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    if (disposition === "monitor") {
      const execute = mockAdapterExecute.getMockImplementation()!;
      mockAdapterExecute.mockImplementationOnce(execute).mockImplementationOnce(async () => {
        await issueService(db).update(issueId, {
          monitorNextCheckAt: new Date(Date.now() + 60_000), monitorNotes: "Check external build",
        });
        return execute();
      });
    }

    const heartbeat = heartbeatService(db);
    const followUpRun = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId,
        interactionId: "superseded-confirmation",
        reviewPathLost: true,
        reviewPathConsumedRef: "superseded-confirmation",
      },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
        interactionId: "superseded-confirmation",
        reviewPathLost: true,
        reviewPathConsumedRef: "superseded-confirmation",
      },
    });
    expect(followUpRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    const recoveryWakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.reason, "issue_review_path_lost"),
      ));
    expect(recoveryWakes).toHaveLength(1);
    expect(recoveryWakes[0]).toMatchObject({
      status: "completed",
      payload: expect.objectContaining({
        issueId,
        reviewPathConsumedRef: "superseded-confirmation",
        reviewPathRecoveryAttempt: 1,
        maxReviewPathRecoveryAttempts: 1,
      }),
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const summaries = comments.filter((comment) => comment.authorType === "agent");
    expect(summaries).toHaveLength(2);
    expect(summaries).toEqual(expect.arrayContaining(
      [followUpRun!.id, recoveryWakes[0].runId].map((runId) => expect.objectContaining({
        authorAgentId: agentId,
        onBehalfOfUserId: "responsible-user",
        createdByRunId: runId,
        body: "Acknowledged liveness escalation.",
      })),
    ));
    const notices = comments.filter((comment) => comment.authorType !== "agent");
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
    if (disposition === "monitor") {
      expect(issue).toMatchObject({ status: "in_review", assigneeAgentId: agentId, monitorNextCheckAt: expect.any(Date) });
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      expect(notices).toHaveLength(0);
      const attention = await issueService(db).listReviewAttention(companyId, [issue]);
      expect(attention.get(issueId)).toMatchObject({ state: "covered", paths: expect.arrayContaining([expect.objectContaining({ kind: "monitor" })]) });
      return;
    }
    expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      ownerType: "board", ownerAgentId: null, ownerUserId: null,
      returnOwnerAgentId: agentId, cause: "issue_review_path_lost", attemptCount: 1, maxAttempts: 1,
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ authorType: "system", presentation: expect.objectContaining({ title: "No follow-up scheduled" }) });

    const recoveryRun = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, recoveryWakes[0].runId!)).then((rows) => rows[0]);
    // Replayed finalization must not duplicate the notice, action, or wake.
    expect(await escalateExhaustedIssueReviewPathRecovery(db, { run: recoveryRun, issueId })).toBeNull();
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);
    const replayComments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(replayComments.map((comment) => comment.id).sort()).toEqual(comments.map((comment) => comment.id).sort());
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, "issue_review_path_lost"))).toHaveLength(1);

    const feed = await attentionService(db).list(companyId, { userId: "responsible-user" });
    expect(feed.items.find((item) => item.subject.id === actions[0].id)).toMatchObject({
      sourceKind: "recovery_action",
      inlineResolvable: false,
      relatedIssue: expect.objectContaining({ id: issueId }),
      decisionVerbs: expect.arrayContaining([
        expect.objectContaining({ id: "open_recovery", label: "Open recovery" }),
      ]),
    });
  });

  it("keeps a card accepted while its run settles as the review path and queues no recovery run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Review Accept Co", issuePrefix, defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Review Agent", role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Create the issue once approved", status: "in_review", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user", issueNumber: 1, identifier: `${issuePrefix}-1`,
    });
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId, issueId, kind: "request_confirmation", status: "accepted", createdByAgentId: agentId,
      payload: { version: 1, prompt: "Run the tool?" }, result: { version: 1, outcome: "accepted" }, resolvedAt: new Date(),
    }).returning();
    const [invocation] = await db.insert(toolInvocations).values({
      companyId, agentId, issueId, toolName: "create_issue", approvalState: "approved", status: "pending",
    }).returning();
    const [request] = await db.insert(toolActionRequests).values({
      companyId, invocationId: invocation!.id, issueId, interactionId: interaction!.id, status: "executing",
      canonicalArgumentsHash: "hash", canonicalArgumentsSummary: { type: "object" } as never,
      requestedByAgentId: agentId, decidedByUserId: "responsible-user", decidedAt: new Date(),
    }).returning();
    await db.insert(toolActionDeliveries).values({
      actionRequestId: request!.id, companyId, issueId, interactionId: interaction!.id,
    });

    const heartbeat = heartbeatService(db);
    const sourceRun = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    });
    expect(sourceRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, sourceRun!.id)).then((rows) => rows[0]?.status))
      .toBe("succeeded");
    expect(await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.reason, "issue_review_path_lost"),
    ))).toHaveLength(0);
    expect(await db.select().from(toolActionDeliveries).where(eq(toolActionDeliveries.actionRequestId, request!.id))
      .then((rows) => rows[0]?.deliveredAt)).toBeNull();

    await db.update(toolInvocations).set({ runId: sourceRun!.id, status: "succeeded" }).where(eq(toolInvocations.id, invocation!.id));
    await db.update(toolActionRequests).set({ status: "executed", resolvedAt: new Date() }).where(eq(toolActionRequests.id, request!.id));
    expect(await toolActionDeliveryService(db, heartbeat).deliver(request!.id)).toBe(true);
    await heartbeat.drainActiveRunExecutions();
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(wakes.filter((wake) => wake.idempotencyKey === `tool-action-response:${request!.id}`)).toHaveLength(1);
    expect(wakes.filter((wake) => wake.reason === "issue_review_path_lost"
      && wake.payload?.sourceRunId === sourceRun!.id)).toHaveLength(0);
  });

  it.each(["undelivered", "delivered_with_queued_continuation", "delivered_with_listed_wake", "pending_card", "terminated_assignee", "delivered_and_consumed"] as const)(
    "reads the accepted tool review continuation as a review path only while it can still run (%s)",
    async (state) => {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Review Path Co", issuePrefix: `R${companyId.slice(0, 6)}` });
      await db.insert(agents).values({
        id: agentId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local",
        status: state === "terminated_assignee" ? "terminated" : "idle",
      });
      await db.insert(issues).values({ id: issueId, companyId, title: "Review", status: "in_review", assigneeAgentId: agentId });
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId, issueId, kind: "request_confirmation", createdByAgentId: agentId,
        payload: { version: 1, prompt: "Run the tool?" },
        ...(state === "pending_card" ? { status: "pending" } : { status: "accepted", result: { version: 1, outcome: "accepted" }, resolvedAt: new Date() }),
      }).returning();
      const [invocation] = await db.insert(toolInvocations).values({ companyId, agentId, issueId, toolName: "create_issue" }).returning();
      const [request] = await db.insert(toolActionRequests).values({
        companyId, invocationId: invocation!.id, issueId, interactionId: interaction!.id,
        status: state === "pending_card" ? "pending" : "executed",
        canonicalArgumentsHash: "hash", canonicalArgumentsSummary: { type: "object" } as never, requestedByAgentId: agentId,
      }).returning();
      const delivered = state === "delivered_with_queued_continuation" || state === "delivered_with_listed_wake"
        || state === "delivered_and_consumed";
      await db.insert(toolActionDeliveries).values({
        actionRequestId: request!.id, companyId, issueId, interactionId: interaction!.id,
        deliveredAt: delivered ? new Date() : null,
      });
      if (delivered) {
        await db.insert(agentWakeupRequests).values({
          companyId, agentId, source: "automation", reason: "issue_commented",
          status: state === "delivered_and_consumed" ? "completed" : "queued",
          idempotencyKey: `tool-action-response:${request!.id}`,
          payload: state === "delivered_with_listed_wake" ? { issueId, taskId: issueId } : {},
        });
      }

      const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
      const attention = (await issueService(db).listReviewAttention(companyId, [issue])).get(issueId)!;
      const continuation = state === "undelivered" || state === "delivered_with_queued_continuation"
        || state === "delivered_with_listed_wake";
      expect(attention.state).toBe(continuation || state === "pending_card" ? "covered" : "stalled");
      expect(attention.paths.filter((path) => path.kind === "queued_wake")).toHaveLength(continuation ? 1 : 0);
      expect(attention.paths.filter((path) => path.kind === "interaction")).toHaveLength(state === "pending_card" ? 1 : 0);
    },
  );

  it.each(["monitor", "completed", "reassigned", "newer_run", "other_company"] as const)(
    "does not escalate a stale review recovery after %s",
    async (change) => {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Review Co", issuePrefix: `R${companyId.slice(0, 6)}` });
      await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local" });
      await db.insert(issues).values({ id: issueId, companyId, title: "Async review", status: "in_review", assigneeAgentId: agentId });
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, status: "succeeded", issueId,
        createdAt: new Date(Date.now() - 60_000),
        contextSnapshot: { issueId, wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1 },
      }).returning();
      if (change === "monitor") {
        await issueService(db).update(issueId, { monitorNextCheckAt: new Date(Date.now() + 60_000), monitorNotes: "Check build" });
      } else if (change === "completed") {
        await issueService(db).update(issueId, { status: "done" });
      } else if (change === "reassigned") {
        const nextAgentId = randomUUID();
        await db.insert(agents).values({ id: nextAgentId, companyId, name: "New reviewer", role: "engineer", adapterType: "codex_local" });
        await issueService(db).update(issueId, { assigneeAgentId: nextAgentId });
      } else if (change === "newer_run") {
        await db.insert(heartbeatRuns).values({ companyId, agentId, issueId, status: "succeeded", contextSnapshot: { issueId } });
      }
      expect(await escalateExhaustedIssueReviewPathRecovery(db, {
        run: change === "other_company" ? { ...run, companyId: randomUUID() } : run,
        issueId,
      })).toBeNull();
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      expect(await db.select().from(issueComments)).toHaveLength(0);
      const current = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
      expect(current.status).toBe(change === "completed" ? "done" : "in_review");
      if (change === "monitor") expect(current.monitorNextCheckAt).not.toBeNull();
    },
  );

  it("serializes concurrent finalization of a failed review repair", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Review Co", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Failed review repair", status: "in_review", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId, status: "failed",
      contextSnapshot: { issueId, wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1 },
    }).returning();
    const results = await Promise.all([
      escalateExhaustedIssueReviewPathRecovery(db, { run, issueId }),
      escalateExhaustedIssueReviewPathRecovery(db, { run, issueId }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);
    expect(await db.select().from(issueComments)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.review_path_recovery_exhausted"))).toHaveLength(1);
  });

  it.each(["restart", "transaction_failure", "due_monitor", "claimed_monitor", "expired_monitor", "exhausted_monitor", "disabled_monitor"] as const)("reconciles a committed review repair after %s with a one-connection pool", async (gap) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const wakeId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Review Co", issuePrefix: `R${companyId.slice(0, 6)}`, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Repair finalized before restart", status: "in_review", assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    await db.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId, source: "automation", status: "completed",
      reason: "issue_review_path_lost", payload: { issueId, reviewPathRecoveryAttempt: 1 },
    });
    const [repairRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId, status: "succeeded", wakeupRequestId: wakeId, finishedAt: new Date(),
      contextSnapshot: { issueId, wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1 },
    }).returning();
    const dueAt = new Date(Date.now() - 60_000);
    if (gap.endsWith("monitor")) {
      const monitored = await issueService(db).update(issueId, {
        monitorNextCheckAt: dueAt, monitorNotes: "Check external build",
        executionPolicy: { monitor: {
          nextCheckAt: dueAt.toISOString(), notes: "Check external build", scheduledBy: "assignee",
          kind: "external_service", serviceName: "github_checks",
          ...(gap === "disabled_monitor" ? {} : { timeoutAt: new Date(Date.now() + 60_000).toISOString(), maxAttempts: 3 }),
        } },
      });
      if (gap === "disabled_monitor") {
        // A policy change after saving an unbounded check must not hide the
        // spent repair forever: dispatch cannot accept its on-demand wake.
        await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, agentId));
      } else if (gap === "claimed_monitor") {
        await db.update(issues).set({ monitorWakeRequestedAt: new Date() }).where(eq(issues.id, issueId));
      } else if (gap === "expired_monitor" || gap === "exhausted_monitor") {
        const policy = monitored!.executionPolicy as { monitor: Record<string, unknown> };
        await db.update(issues).set({
          executionPolicy: { ...policy, monitor: { ...policy.monitor, ...(gap === "expired_monitor" ? { timeoutAt: new Date(Date.now() - 1_000).toISOString() } : { maxAttempts: 1 }) } },
          ...(gap === "exhausted_monitor" ? { monitorAttemptCount: 1 } : {}),
        }).where(eq(issues.id, issueId));
      }
    }
    // Only the terminal run and completed wake were persisted before the crash.
    // A new service must restore the missing action without invoking the agent.
    const singleConnectionDb = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 1 });
    try {
      if (gap === "transaction_failure") {
        await db.execute(sql`alter table issue_comments add constraint review_repair_notice_test check (false) not valid`);
        try {
          await expect(escalateExhaustedIssueReviewPathRecovery(singleConnectionDb, { run: repairRun, issueId })).rejects.toThrow();
        } finally {
          await db.execute(sql`alter table issue_comments drop constraint review_repair_notice_test`);
        }
        expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].status).toBe("in_review");
      }
      const recovery = heartbeatService(singleConnectionDb);
      const result = await recovery.reconcileStrandedAssignedIssues();
      if (gap === "due_monitor" || gap === "claimed_monitor") {
        expect(result.escalated).toBe(0);
        expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
        expect(await db.select().from(issueComments)).toHaveLength(0);
        const current = (await db.select().from(issues).where(eq(issues.id, issueId)))[0];
        expect(current).toMatchObject({ status: "in_review", monitorNextCheckAt: dueAt });
        // A claim left by a crashed dispatcher can be reclaimed after its lease.
        if (gap === "claimed_monitor") {
          await db.update(issues).set({ monitorWakeRequestedAt: new Date(Date.now() - 6 * 60_000) }).where(eq(issues.id, issueId));
        }
        const execute = mockAdapterExecute.getMockImplementation()!;
        mockAdapterExecute.mockImplementationOnce(async () => {
          await issueService(db).update(issueId, { status: "done" });
          return execute();
        });
        const dispatcher = heartbeatService(db, { runtimeEnv: {} });
        await dispatcher.tickTimers();
        await dispatcher.drainActiveRunExecutions();
        const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, "issue_monitor_due"));
        expect(wakes).toHaveLength(1);
        expect(mockAdapterExecute).toHaveBeenCalledOnce();
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "done", monitorNextCheckAt: null });
        return;
      }
      expect(result).toMatchObject({ escalated: 1, issueIds: [issueId] });
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);
      expect(await db.select().from(issueComments)).toHaveLength(1);
      const second = await recovery.reconcileStrandedAssignedIssues();
      expect(second.escalated).toBe(0);
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    } finally {
      await singleConnectionDb.$client.end({ timeout: 1 });
    }
  });

  it("keeps resolved dependency wake reconciliation active", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(1);
    expect(result.issueIds).toEqual([blockedIssueId]);

    const wake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .orderBy(agentWakeupRequests.requestedAt)
      .then((rows) => rows[0] ?? null);

    expect(wake?.reason).toBe("issue_blockers_resolved");
    expect(wake?.idempotencyKey).toBe(
      buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    );
    expect(["queued", "claimed", "completed"]).toContain(wake?.status);

    const events = await db
      .select({ action: activityLog.action, entityId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.blockers_resolved_wake_emitted")));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entityId: blockedIssueId,
      details: expect.objectContaining({ source: "issue_graph_liveness.backstop" }),
    });
  });

  it("heals a blocked dependent whose done blocker has no workspace finalize obligation", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(1);
    expect(result.issueIds).toEqual([blockedIssueId]);

    const wake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .orderBy(agentWakeupRequests.requestedAt)
      .then((rows) => rows[0] ?? null);

    expect(wake?.reason).toBe("issue_blockers_resolved");
    expect(wake?.idempotencyKey).toBe(
      buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    );
    expect(["queued", "claimed", "completed"]).toContain(wake?.status);

    const events = await db
      .select({ action: activityLog.action, entityId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.blockers_resolved_wake_emitted")));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entityId: blockedIssueId });
  });

  it("attributes workspace.finalize blockers_resolved_wake_emitted to the woken dependent run instead of the blocker run", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockerRunId = randomUUID();
    const blockerAgentId = randomUUID();
    await db.insert(agents).values({
      id: blockerAgentId,
      companyId,
      name: "Implementer",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    });
    await db.insert(heartbeatRuns).values({
      id: blockerRunId,
      companyId,
      agentId: blockerAgentId,
      invocationSource: "assignment",
      status: "succeeded",
      contextSnapshot: { issueId: blockerIssueId },
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({
      runId: blockerRunId,
      companyId,
      blockerIssueId,
      source: "workspace.finalize",
    });

    expect(result.healed).toBe(1);
    const events = await db
      .select({
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        entityId: activityLog.entityId,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.blockers_resolved_wake_emitted")));
    expect(events).toHaveLength(1);
    const wakeupRunId = (events[0]?.details as Record<string, unknown>)?.wakeupRunId;
    expect(typeof wakeupRunId).toBe("string");
    expect(wakeupRunId).not.toBe(blockerRunId);
    expect(events[0]).toMatchObject({
      entityId: blockedIssueId,
      agentId,
      runId: wakeupRunId,
      details: expect.objectContaining({
        source: "workspace.finalize",
        wakeupRunId,
        triggerRunId: blockerRunId,
      }),
    });
  });

  it("reconciles a resolved blocked dependency after the assignee-null window closes", async () => {
    const { agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none", assignee: null });
    const heartbeat = heartbeatService(db);

    const beforeAssignment = await heartbeat.reconcileResolvedDependencyWakes();

    expect(beforeAssignment.healed).toBe(0);
    expect(beforeAssignment.checked).toBe(0);

    await db
      .update(issues)
      .set({ assigneeAgentId: agentId, updatedAt: new Date() })
      .where(eq(issues.id, blockedIssueId));

    const afterAssignment = await heartbeat.reconcileResolvedDependencyWakes();

    expect(afterAssignment.healed).toBe(1);
    expect(afterAssignment.issueIds).toEqual([blockedIssueId]);

    const wake = await db
      .select({
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .orderBy(agentWakeupRequests.requestedAt)
      .then((rows) => rows[0] ?? null);
    expect(wake).toMatchObject({
      reason: "issue_blockers_resolved",
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    });
  });

  async function seedExecutionWait(status: "active" | "resolved" = "resolved") {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId: fixture.companyId, sourceIssueId: fixture.blockedIssueId,
      kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: fixture.agentId,
      cause: "legacy_execution_requires_reconciliation", status,
      evidence: status === "resolved" ? { automaticRecovery: { replay: "blocked" } } : {},
      fingerprint: randomUUID(), nextAction: "Check the stopped execution before resuming.",
    }).returning();
    return { ...fixture, action: action! };
  }

  it.each(["active", "resolved"] as const)("keeps repeated wakes behind a %s execution hold run-free, then resumes once", async (status) => {
    const { companyId, agentId, blockedIssueId, action } = await seedExecutionWait(status);
    const heartbeat = heartbeatService(db);
    // Different producers and wake keys must not create new attempts or notices.
    await Promise.all(Array.from({ length: 6 }, (_, i) => heartbeat.wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_continuation_needed",
      requestedByActorType: "system", requestedByActorId: "wait-regression",
      idempotencyKey: `producer-${i}`, payload: { issueId: blockedIssueId },
      contextSnapshot: { issueId: blockedIssueId },
    })));
    for (let i = 0; i < 3; i++) {
      // Recreate the service to prove the wait is durable across scheduler restarts.
      expect((await heartbeatService(db).reconcileResolvedDependencyWakes()).healed).toBe(0);
    }
    const waits = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({
      status: "skipped", runId: null, reason: "execution_reconciliation_required", coalescedCount: 8,
      payload: { issueId: blockedIssueId, executionWait: { recoveryActionId: action.id } },
    });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.blockers_resolved_wake_emitted"),
    ))).toHaveLength(0);

    mockAdapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockedIssueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Finished the dependency-ready task.", provider: "test", model: "test-model" };
    });
    await db.update(issueRecoveryActions).set({ status: "resolved", evidence: {} }).where(eq(issueRecoveryActions.id, action.id));
    expect((await heartbeat.reconcileResolvedDependencyWakes()).healed).toBe(1);
    expect((await heartbeat.reconcileResolvedDependencyWakes()).healed).toBe(0);
    await heartbeat.drainActiveRunExecutions();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(1);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  it("rechecks every gate after an execution hold clears", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, action } = await seedExecutionWait();
    const wake = () => heartbeatService(db).wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_continuation_needed",
      requestedByActorType: "system", requestedByActorId: "wait-regression",
      payload: { issueId: blockedIssueId }, contextSnapshot: { issueId: blockedIssueId },
    });
    await wake();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, blockerIssueId));
    await db.update(issueRecoveryActions).set({ evidence: {} }).where(eq(issueRecoveryActions.id, action.id));
    await wake();
    await wake();
    const waits = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(waits).toHaveLength(2);
    expect(waits.find((row) => row.reason === "issue_dependencies_blocked")?.coalescedCount).toBe(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(0);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockerIssueId));
    expect((await heartbeatService(db).reconcileResolvedDependencyWakes()).healed).toBe(1);
  });

  it("preserves distinct comments through a hold and adopts them on the next eligible wake", async () => {
    const { companyId, agentId, blockedIssueId, action } = await seedExecutionWait();
    const heartbeat = heartbeatService(db);
    const commentIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [comment] = await db.insert(issueComments).values({
        companyId, issueId: blockedIssueId, authorUserId: "board-user", body: `Follow-up ${i}`,
      }).returning();
      commentIds.push(comment!.id);
      expect(await heartbeat.wakeup(agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: "board-user",
        payload: { issueId: blockedIssueId, commentId: comment!.id },
        contextSnapshot: { issueId: blockedIssueId, wakeReason: "issue_commented", wakeCommentId: comment!.id },
      })).toBeNull();
    }
    const deferred = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(deferred).toHaveLength(2);
    expect(deferred.every((row) => row.status === "deferred_issue_execution" && row.runId === null)).toBe(true);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(0);
    await db.update(issueRecoveryActions).set({ evidence: {} }).where(eq(issueRecoveryActions.id, action.id));
    const resumed = await heartbeat.wakeup(agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_resumed",
      requestedByActorType: "user", requestedByActorId: "board-user",
      payload: { issueId: blockedIssueId }, contextSnapshot: { issueId: blockedIssueId },
    });
    expect(resumed?.contextSnapshot?.wakeCommentIds).toEqual(commentIds);
    const receipts = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(receipts.filter((row) => row.status === "coalesced")).toHaveLength(2);
  });

  it("retries a resolved dependency wake when the prior wake was skipped as stale", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    // The route-time wake writes the level-triggered state key. A skip records a
    // `skipped` row with that key. `skipped` is not an in-flight status, so the
    // backstop must still re-emit for the same ready state.
    const idempotencyKey = buildIssueBlockersResolvedWakeStateKey({
      dependentIssueId: blockedIssueId,
      blockerIssueIds: [blockerIssueId],
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerIssueId,
        blockerIssueIds: [blockerIssueId],
      },
      status: "skipped",
      finishedAt: new Date(),
      error: "Cancelled because issue assignee changed before the queued run could start",
      idempotencyKey,
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(1);
    expect(result.existingWakeSkipped).toBe(0);

    const wakes = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_blockers_resolved")))
      .orderBy(agentWakeupRequests.requestedAt);

    expect(wakes).toHaveLength(2);
    expect(wakes.map((wake) => wake.status)).toContain("skipped");
    expect(wakes.every((wake) => wake.idempotencyKey === idempotencyKey)).toBe(true);
    expect(wakes.some((wake) => ["queued", "claimed", "completed"].includes(wake.status))).toBe(true);
  });

  it("waits for workspace finalize before healing a resolved blocked dependent", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "not_finalized" });
    const heartbeat = heartbeatService(db);

    const beforeFinalize = await heartbeat.reconcileResolvedDependencyWakes();

    expect(beforeFinalize.healed).toBe(0);
    expect(beforeFinalize.notReadySkipped).toBe(1);

    const wakesBeforeFinalize = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakesBeforeFinalize).toHaveLength(0);

    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: blockerIssueId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date(),
    });

    const afterFinalize = await heartbeat.reconcileResolvedDependencyWakes();

    expect(afterFinalize.healed).toBe(1);
    expect(afterFinalize.issueIds).toEqual([blockedIssueId]);

    const wake = await db
      .select({
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .orderBy(agentWakeupRequests.requestedAt)
      .then((rows) => rows[0] ?? null);
    expect(wake).toMatchObject({
      reason: "issue_blockers_resolved",
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    });
  });

  it("does not duplicate an existing dependency wake keyed to any resolved blocker", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const secondBlockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: secondBlockerIssueId,
      companyId,
      title: "Second completed blocker",
      status: "done",
      priority: "medium",
      issueNumber: 3,
      identifier: "R-MULTI-3",
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: secondBlockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    const readiness = await issueService(db).getDependencyReadiness(blockedIssueId);
    const blockerIdNotUsedByBackstop = readiness.blockerIssueIds.find((id) => id !== blockerIssueId);
    if (!blockerIdNotUsedByBackstop) {
      throw new Error("Expected a second blocker id in dependency readiness");
    }
    expect(blockerIdNotUsedByBackstop).toBe(secondBlockerIssueId);
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerIdNotUsedByBackstop,
      },
      status: "queued",
      idempotencyKey: `issue_blockers_resolved:${blockedIssueId}:${blockerIdNotUsedByBackstop}`,
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(0);
    expect(result.existingWakeSkipped).toBe(1);

    const wakes = await db
      .select({
        id: agentWakeupRequests.id,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_blockers_resolved")));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.idempotencyKey).toBe(
      `issue_blockers_resolved:${blockedIssueId}:${blockerIdNotUsedByBackstop}`,
    );
  });

  it("heals a multi-blocker dependent when only a completed wake for an earlier blocker exists", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const secondBlockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: secondBlockerIssueId,
      companyId,
      title: "Earlier completed blocker",
      status: "done",
      priority: "medium",
      issueNumber: 3,
      identifier: "R-MULTI-3",
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: secondBlockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    // An earlier partial resolution left a `completed` per-edge wake. The bug was
    // that this stale wake suppressed the wake for the current ready state. The
    // level-triggered dedup keys on the full blocker set, so this completed wake
    // no longer strands the dependent.
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: secondBlockerIssueId,
      },
      status: "completed",
      finishedAt: new Date(),
      idempotencyKey: `issue_blockers_resolved:${blockedIssueId}:${secondBlockerIssueId}`,
    });

    const readiness = await issueService(db).getDependencyReadiness(blockedIssueId);
    expect(readiness.isDependencyReady).toBe(true);

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(1);
    expect(result.issueIds).toEqual([blockedIssueId]);
    expect(result.existingWakeSkipped).toBe(0);

    const stateKey = buildIssueBlockersResolvedWakeStateKey({
      dependentIssueId: blockedIssueId,
      blockerIssueIds: readiness.blockerIssueIds,
    });
    const healedWake = await db
      .select({ status: agentWakeupRequests.status, idempotencyKey: agentWakeupRequests.idempotencyKey })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, stateKey)))
      .then((rows) => rows[0] ?? null);
    expect(healedWake).not.toBeNull();
    expect(["queued", "claimed", "completed"]).toContain(healedWake?.status);

    // A second reconciliation pass finds the state-key wake and stays bounded:
    // it heals nothing more and never enqueues a second wake for the same state.
    const secondPass = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(secondPass.healed).toBe(0);

    const stateKeyWakes = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, stateKey)));
    expect(stateKeyWakes).toHaveLength(1);
  });

  it("heals a blocked dependent after a terminal reset when a previous-cycle old-key wake exists", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const previousCycleWakeAt = new Date("2026-07-01T12:00:00.000Z");
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({ blockedTransitionAt, updatedAt: blockedTransitionAt })
      .where(eq(issues.id, blockedIssueId));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerIssueId,
        blockerIssueIds: [blockerIssueId],
      },
      status: "completed",
      finishedAt: previousCycleWakeAt,
      requestedAt: previousCycleWakeAt,
      idempotencyKey: buildIssueBlockersResolvedWakeStateKeyWithoutCycle({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(1);
    expect(result.issueIds).toEqual([blockedIssueId]);
    expect(result.existingWakeSkipped).toBe(0);

    const cycleKey = buildIssueBlockersResolvedWakeStateKey({
      dependentIssueId: blockedIssueId,
      blockerIssueIds: [blockerIssueId],
      blockedTransitionAt,
    });
    const healedWake = await db
      .select({ status: agentWakeupRequests.status, idempotencyKey: agentWakeupRequests.idempotencyKey })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, cycleKey)))
      .then((rows) => rows[0] ?? null);
    expect(healedWake).not.toBeNull();
    expect(["queued", "claimed", "completed"]).toContain(healedWake?.status);

    const secondPass = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(secondPass.healed).toBe(0);

    const cycleKeyWakes = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, cycleKey)));
    expect(cycleKeyWakes).toHaveLength(1);
  });

  it("does not re-heal when a completed old-key wake is from the current blocked cycle", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    const sameCycleWakeAt = new Date("2026-08-01T12:00:01.000Z");
    await db
      .update(issues)
      .set({ blockedTransitionAt, updatedAt: blockedTransitionAt })
      .where(eq(issues.id, blockedIssueId));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerIssueId,
        blockerIssueIds: [blockerIssueId],
      },
      status: "completed",
      finishedAt: sameCycleWakeAt,
      requestedAt: sameCycleWakeAt,
      idempotencyKey: buildIssueBlockersResolvedWakeStateKeyWithoutCycle({
        dependentIssueId: blockedIssueId,
        blockerIssueIds: [blockerIssueId],
      }),
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(0);
    expect(result.existingWakeSkipped).toBe(1);
  });

  async function seedFailedDependencyWakes(input: {
    companyId: string;
    agentId: string;
    blockedIssueId: string;
    blockerIssueId: string;
    count: number;
    lastFinishedAt: Date;
    contextOnly?: boolean;
  }) {
    // Production shape: the blocker finished long ago, then each woken run failed
    // and left the task blocked in a new cycle, so every wake carries a different
    // cycle-aware idempotency key.
    const blockerChangedAt = new Date(input.lastFinishedAt.getTime() - 60 * 60_000);
    await db.update(issues).set({ status: "done", completedAt: blockerChangedAt })
      .where(eq(issues.id, input.blockerIssueId));
    await db.update(issueRelations).set({ createdAt: blockerChangedAt })
      .where(eq(issueRelations.relatedIssueId, input.blockedIssueId));
    for (let index = input.count - 1; index >= 0; index -= 1) {
      const finishedAt = new Date(input.lastFinishedAt.getTime() - index * 20_000);
      const requestedAt = new Date(finishedAt.getTime() - 15_000);
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: input.companyId,
        agentId: input.agentId,
        // Promoted wakes bind the task only in the context snapshot.
        issueId: input.contextOnly ? null : input.blockedIssueId,
        status: "failed",
        errorCode: "native_session_interrupted",
        startedAt: requestedAt,
        finishedAt,
        contextSnapshot: { issueId: input.blockedIssueId, wakeReason: "issue_blockers_resolved" },
      }).returning();
      await db.insert(agentWakeupRequests).values({
        companyId: input.companyId,
        agentId: input.agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: {
          issueId: input.blockedIssueId,
          resolvedBlockerIssueId: input.blockerIssueId,
          blockerIssueIds: [input.blockerIssueId],
        },
        status: "completed",
        runId: run.id,
        requestedAt,
        finishedAt,
        idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
          dependentIssueId: input.blockedIssueId,
          blockerIssueIds: [input.blockerIssueId],
          blockedTransitionAt: new Date(requestedAt.getTime() - 1_000),
        }),
      });
    }
    await db.update(issues).set({ blockedTransitionAt: new Date(input.lastFinishedAt.getTime() + 1_000) })
      .where(eq(issues.id, input.blockedIssueId));
  }

  async function countDependencyWakes(companyId: string) {
    const rows = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_blockers_resolved")));
    return rows.length;
  }

  it("backs off re-waking a blocked task whose resolved-dependency runs keep failing", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 30_000) });
    const deadlines: number[] = [];

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({
      issueId: fixture.blockedIssueId, onDeferredDeadline: (at: number) => deadlines.push(at),
    });

    expect(result.healed).toBe(0);
    expect(result.failedWakeBackoffSkipped).toBe(1);
    expect(result.repeatedFailureIssueIds).toEqual([fixture.blockedIssueId]);
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toBeGreaterThan(Date.now() + 20 * 60_000);
    expect(await countDependencyWakes(fixture.companyId)).toBe(3);
  });

  it("counts failed runs bound to the task only through their context", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 2, lastFinishedAt: new Date(Date.now() - 30_000), contextOnly: true });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(0);
    expect(result.failedWakeBackoffSkipped).toBe(1);
  });

  it("wakes again once the failure backoff has passed", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 1, lastFinishedAt: new Date(Date.now() - 10 * 60_000) });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("resets the failure backoff after a later successful run on the task", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 60_000) });
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.blockedIssueId, status: "succeeded",
      startedAt: new Date(Date.now() - 30_000), finishedAt: new Date(Date.now() - 20_000),
      contextSnapshot: { issueId: fixture.blockedIssueId, wakeReason: "issue_assigned" },
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("resets the failure backoff when the blocker set is edited", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 60_000) });
    await db.insert(activityLog).values({
      companyId: fixture.companyId, actorType: "user", actorId: "board-user", action: "issue.blockers_updated",
      entityType: "issue", entityId: fixture.blockedIssueId,
      details: { blockedByIssueIds: [fixture.blockerIssueId], removedBlockedByIssueIds: [randomUUID()] },
      createdAt: new Date(Date.now() - 10_000),
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("resets the failure backoff when a blocker finalizes newer work", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "finalized" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 60_000) });
    await db.update(workspaceOperations).set({ finishedAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(workspaceOperations.issueId, fixture.blockerIssueId));
    await db.insert(workspaceOperations).values({
      companyId: fixture.companyId, executionWorkspaceId: fixture.executionWorkspaceId, issueId: fixture.blockerIssueId,
      phase: "workspace_finalize", status: "succeeded", startedAt: new Date(Date.now() - 20_000),
      finishedAt: new Date(Date.now() - 10_000),
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("resets the failure backoff when workspace recovery saves newer blocker work", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 60_000) });
    await db.insert(workspaceOperations).values({
      companyId: fixture.companyId, executionWorkspaceId: null, issueId: fixture.blockerIssueId,
      phase: "workspace_finalize", status: "succeeded", metadata: { owningService: "workspace_recovery" },
      startedAt: new Date(Date.now() - 20_000), finishedAt: new Date(Date.now() - 10_000),
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("resets the failure backoff when a blocker produces a newer result", async () => {
    const fixture = await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await seedFailedDependencyWakes({ ...fixture, count: 3, lastFinishedAt: new Date(Date.now() - 60_000) });
    await db.update(issues).set({ completedAt: new Date(Date.now() - 10_000) }).where(eq(issues.id, fixture.blockerIssueId));

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ issueId: fixture.blockedIssueId });

    expect(result.healed).toBe(1);
  });

  it("does not re-wake an assignee agent that opened the current blocked cycle itself", async () => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({ blockedTransitionAt, updatedAt: blockedTransitionAt })
      .where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: blockedIssueId,
      details: { status: "blocked", changes: { status: { from: "in_progress", to: "blocked" } } },
      createdAt: blockedTransitionAt,
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(0);
    expect(result.selfBlockedSkipped).toBe(1);
  });

  it("heals a self-blocked issue after a later board edit in the same blocked cycle", async () => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({ blockedTransitionAt, updatedAt: blockedTransitionAt })
      .where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values([
      {
        companyId, actorType: "agent", actorId: agentId, agentId, action: "issue.updated",
        entityType: "issue", entityId: blockedIssueId, details: { status: "blocked" }, createdAt: blockedTransitionAt,
      },
      {
        companyId, actorType: "user", actorId: "board-user", action: "issue.updated",
        entityType: "issue", entityId: blockedIssueId, details: { blockedByIssueIds: [] },
        createdAt: new Date("2026-08-01T12:05:00.000Z"),
      },
    ]);

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.selfBlockedSkipped).toBe(0);
    expect(result.healed).toBe(1);
  });

  it.each(["title", "monitorNotes"])("preserves an assignee block after an unrelated %s edit", async (field) => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values([
      { companyId, actorType: "agent", actorId: agentId, agentId, action: "issue.updated",
        entityType: "issue", entityId: blockedIssueId, details: { status: "blocked" }, createdAt: blockedTransitionAt },
      { companyId, actorType: "user", actorId: "board-user", action: "issue.updated",
        entityType: "issue", entityId: blockedIssueId, details: { changes: { [field]: { from: "old", to: "new" } } },
        createdAt: new Date("2026-08-01T12:05:00.000Z") },
    ]);
    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(result.healed).toBe(0);
    expect(result.selfBlockedSkipped).toBe(1);
  });

  it.each([true, false])("checks the native blocked decision run owner (assignee: %s)", async (sameOwner) => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    const otherAgentId = randomUUID();
    if (!sameOwner) await db.insert(agents).values({ id: otherAgentId, companyId, name: "Other agent", role: "engineer", status: "idle", adapterType: "process" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: sameOwner ? agentId : otherAgentId,
      issueId: blockedIssueId, status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId: blockedIssueId } }).returning();
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "native-status-committer",
      runId: run.id, action: "issue.updated", entityType: "issue", entityId: blockedIssueId,
      details: { source: "native_status_decision", fromStatus: "in_progress", toStatus: "blocked" }, createdAt: blockedTransitionAt });
    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(result.healed).toBe(sameOwner ? 0 : 1);
    expect(result.selfBlockedSkipped).toBe(sameOwner ? 1 : 0);
  });

  it.each(["completion", "finalize"] as const)("heals a self-block after later blocker %s", async (event) => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: event === "finalize" ? "not_finalized" : "none" });
    const blockedTransitionAt = new Date(Date.now() - 120_000);
    const completedAt = new Date();
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, agentId,
      action: "issue.updated", entityType: "issue", entityId: blockedIssueId, details: { status: "blocked" }, createdAt: blockedTransitionAt });
    if (event === "completion") await db.update(issues).set({ completedAt }).where(eq(issues.id, blockerIssueId));
    else await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId, issueId: blockerIssueId,
      phase: "workspace_finalize", status: "succeeded", startedAt: completedAt, finishedAt: completedAt });
    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(result.healed).toBe(1);
    expect(result.selfBlockedSkipped).toBe(0);
  });

  it("wakes once when a completion refused for unresolved dependencies later becomes valid", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date(Date.now() - 120_000);
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    await db.update(issues).set({ completedAt: new Date(blockedTransitionAt.getTime() - 60_000) }).where(eq(issues.id, blockerIssueId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: blockedIssueId, status: "succeeded",
      runtimeMode: "native", contextSnapshot: { issueId: blockedIssueId } }).returning();
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "native-status-committer",
      runId: run.id, action: "issue.updated", entityType: "issue", entityId: blockedIssueId,
      details: { source: "native_status_decision", fromStatus: "in_progress", toStatus: "blocked",
        reasonCode: "durable_dependency_blocker_bound" }, createdAt: blockedTransitionAt });

    const first = await heartbeatService(db).reconcileResolvedDependencyWakes({ companyId, issueId: blockedIssueId });
    expect(first.selfBlockedSkipped).toBe(0);
    expect(first.healed).toBe(1);
    const second = await heartbeatService(db).reconcileResolvedDependencyWakes({ companyId, issueId: blockedIssueId });
    expect(second.healed).toBe(0);
    const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.reason, "issue_blockers_resolved")));
    expect(wakes).toHaveLength(1);
  });

  it("still holds a native block the agent chose while its dependencies were ready", async () => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date(Date.now() - 120_000);
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: blockedIssueId, status: "succeeded",
      runtimeMode: "native", contextSnapshot: { issueId: blockedIssueId } }).returning();
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "native-status-committer",
      runId: run.id, action: "issue.updated", entityType: "issue", entityId: blockedIssueId,
      details: { source: "native_status_decision", fromStatus: "in_progress", toStatus: "blocked",
        reasonCode: "task_wide_blocker_bound" }, createdAt: blockedTransitionAt });
    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ companyId, issueId: blockedIssueId });
    expect(result.healed).toBe(0);
    expect(result.selfBlockedSkipped).toBe(1);
  });

  it("heals a self-block once a later recovery finalize without a workspace saves the blocker", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "finalized" });
    await db.delete(workspaceOperations).where(eq(workspaceOperations.issueId, blockerIssueId));
    const blockedTransitionAt = new Date(Date.now() - 120_000);
    await db.update(issues).set({ blockedTransitionAt }).where(eq(issues.id, blockedIssueId));
    const [blockerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: blockerIssueId,
      status: "succeeded", contextSnapshot: { issueId: blockerIssueId } }).returning();
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId, issueId: blockerIssueId,
      heartbeatRunId: blockerRun.id, phase: "workspace_finalize", status: "failed",
      startedAt: new Date(blockedTransitionAt.getTime() - 60_000), finishedAt: new Date(blockedTransitionAt.getTime() - 59_000) });
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, agentId,
      action: "issue.updated", entityType: "issue", entityId: blockedIssueId, details: { status: "blocked" }, createdAt: blockedTransitionAt });
    await expect(issueService(db).getDependencyReadiness(blockedIssueId)).resolves.toMatchObject({ isDependencyReady: false });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: null, issueId: blockerIssueId,
      heartbeatRunId: blockerRun.id, phase: "workspace_finalize", status: "succeeded", startedAt: new Date(), finishedAt: new Date(),
      metadata: { owningService: "workspace_recovery", preservationOperationIds: [] } });
    await expect(issueService(db).getDependencyReadiness(blockedIssueId)).resolves.toMatchObject({ isDependencyReady: true });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes({ companyId, issueId: blockedIssueId });
    expect(result.selfBlockedSkipped).toBe(0);
    expect(result.healed).toBe(1);
  });

  it.each(["dependent", "blocker", "unattributed"] as const)("attributes shared-workspace export to its %s issue", async (exporter) => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "finalized" });
    const blockedTransitionAt = new Date(Date.now() - 30_000);
    await db.update(issues).set({ blockedTransitionAt, executionWorkspaceId }).where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, agentId,
      action: "issue.updated", entityType: "issue", entityId: blockedIssueId, details: { status: "blocked" }, createdAt: blockedTransitionAt });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId,
      issueId: exporter === "dependent" ? blockedIssueId : exporter === "blocker" ? blockerIssueId : null, phase: "workspace_finalize",
      status: "succeeded", startedAt: new Date(), finishedAt: new Date() });
    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();
    expect(result.healed).toBe(exporter === "blocker" ? 1 : 0);
    expect(result.selfBlockedSkipped).toBe(exporter === "blocker" ? 0 : 1);
  });

  it("still heals when someone other than the assignee opened the blocked cycle", async () => {
    const { companyId, agentId, blockedIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const blockedTransitionAt = new Date("2026-08-01T12:00:00.000Z");
    await db
      .update(issues)
      .set({ blockedTransitionAt, updatedAt: blockedTransitionAt })
      .where(eq(issues.id, blockedIssueId));
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "board-user",
      action: "issue.updated",
      entityType: "issue",
      entityId: blockedIssueId,
      details: { status: "blocked" },
      createdAt: blockedTransitionAt,
    });

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.selfBlockedSkipped).toBe(0);
    expect(result.healed).toBe(1);
    void agentId;
  });

  it("counts null dependency wake returns as deferred instead of enqueue failures", async () => {
    const { companyId, agentId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    await db
      .update(agents)
      .set({
        runtimeConfig: { heartbeat: { wakeOnDemand: false, maxConcurrentRuns: 1 } },
      })
      .where(eq(agents.id, agentId));

    const result = await heartbeatService(db).reconcileResolvedDependencyWakes();

    expect(result.healed).toBe(0);
    expect(result.deferredOrFailed).toBe(1);
    expect(result.enqueueFailed).toBe(0);

    const skippedWake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
      })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId)))
      .then((rows) => rows[0] ?? null);
    expect(skippedWake).toMatchObject({
      status: "skipped",
      reason: "heartbeat.wakeOnDemand.disabled",
    });
  });

  it("wakes non-blocked dependents on the blocker-scoped re-check after finalize", async () => {
    const { companyId, agentId, blockedIssueId, blockerIssueId, executionWorkspaceId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "not_finalized" });
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const inReviewAgentId = randomUUID();
    const inProgressAgentId = randomUUID();
    const todoAgentId = randomUUID();
    await db.insert(agents).values([
      {
        id: inReviewAgentId,
        companyId,
        name: "Review owner",
        role: "engineer",
        status: "idle",
        adapterType: "test_adapter",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: inProgressAgentId,
        companyId,
        name: "Progress owner",
        role: "engineer",
        status: "idle",
        adapterType: "test_adapter",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: todoAgentId,
        companyId,
        name: "Todo owner",
        role: "engineer",
        status: "idle",
        adapterType: "test_adapter",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      },
    ]);
    const inReviewId = randomUUID();
    const inProgressId = randomUUID();
    const todoId = randomUUID();
    const backlogId = randomUUID();
    const doneId = randomUUID();
    const cancelledId = randomUUID();
    const nullAssigneeId = randomUUID();
    await db.insert(issues).values([
      {
        id: inReviewId,
        companyId,
        title: "In review dependent",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: inReviewAgentId,
        issueNumber: 3,
        identifier: `${issuePrefix}-3`,
        executionPolicy: { stages: [{ type: "review", participants: [{ type: "agent", agentId: inReviewAgentId }] }] },
      },
      {
        id: inProgressId,
        companyId,
        title: "In progress dependent",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: inProgressAgentId,
        issueNumber: 4,
        identifier: `${issuePrefix}-4`,
      },
      {
        id: todoId,
        companyId,
        title: "Todo dependent",
        status: "todo",
        priority: "medium",
        assigneeAgentId: todoAgentId,
        issueNumber: 5,
        identifier: `${issuePrefix}-5`,
      },
      {
        id: backlogId,
        companyId,
        title: "Backlog dependent",
        status: "backlog",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 6,
        identifier: `${issuePrefix}-6`,
      },
      {
        id: doneId,
        companyId,
        title: "Done dependent",
        status: "done",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 7,
        identifier: `${issuePrefix}-7`,
      },
      {
        id: cancelledId,
        companyId,
        title: "Cancelled dependent",
        status: "cancelled",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 8,
        identifier: `${issuePrefix}-8`,
      },
      {
        id: nullAssigneeId,
        companyId,
        title: "Unassigned dependent",
        status: "todo",
        priority: "medium",
        assigneeAgentId: null,
        issueNumber: 9,
        identifier: `${issuePrefix}-9`,
      },
    ]);
    await db.insert(issueRelations).values(
      [inReviewId, inProgressId, todoId, backlogId, doneId, cancelledId, nullAssigneeId].map((relatedIssueId) => ({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId,
        type: "blocks" as const,
      })),
    );

    const statusById = new Map(
      (await db.select({ id: issues.id, status: issues.status }).from(issues).where(eq(issues.companyId, companyId)))
        .map((row) => [row.id, row.status] as const),
    );
    const heartbeat = heartbeatService(db);

    const beforeFinalize = await heartbeat.reconcileResolvedDependencyWakes({
      companyId,
      blockerIssueId,
      source: "workspace.finalize",
    });
    expect(beforeFinalize.healed).toBe(0);
    expect(beforeFinalize.checked).toBe(4);
    expect(beforeFinalize.notReadySkipped).toBe(4);

    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: blockerIssueId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date(),
    });

    const globalResult = await heartbeat.reconcileResolvedDependencyWakes({ companyId });
    expect(globalResult.healed).toBe(1);
    expect(globalResult.issueIds).toEqual([blockedIssueId]);
    expect(globalResult.checked).toBe(1);

    const scopedResult = await heartbeat.reconcileResolvedDependencyWakes({
      companyId,
      blockerIssueId,
      source: "workspace.finalize",
    });
    expect(scopedResult.healed).toBe(3);
    expect([...scopedResult.issueIds].sort()).toEqual([inReviewId, inProgressId, todoId].sort());

    const secondScopedResult = await heartbeat.reconcileResolvedDependencyWakes({
      companyId,
      blockerIssueId,
      source: "workspace.finalize",
    });
    expect(secondScopedResult.healed).toBe(0);

    const afterStatuses = await db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    // A woken blocked/todo dependent may checkout to in_progress from the
    // wake's fire-and-forget executeRun (checkout in executeRunAttempt,
    // not awaited by reconcile), so its status at this point is timing
    // dependent and intentionally not asserted. in_review never auto-
    // checkouts and in_progress conflicts on checkout, and the blocker and
    // negative controls issue no wake at all, so their statuses are
    // synchronous guarantees.
    const afterStatusById = new Map(afterStatuses.map((row) => [row.id, row.status]));
    for (const id of [inReviewId, inProgressId, blockerIssueId, backlogId, doneId, cancelledId, nullAssigneeId]) {
      expect(afterStatusById.get(id)).toBe(statusById.get(id));
    }

    const wakes = await db
      .select({ payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_blockers_resolved")));
    const wokenIssueIds = wakes
      .map((row) => (row.payload as { issueId?: string } | null)?.issueId)
      .filter((value): value is string => typeof value === "string")
      .sort();
    expect(wokenIssueIds).toEqual([blockedIssueId, inReviewId, inProgressId, todoId].sort());
    const negativeIds = new Set<string>([backlogId, doneId, cancelledId, nullAssigneeId]);
    expect(wokenIssueIds.some((id) => negativeIds.has(id))).toBe(false);

    const events = await db
      .select({ entityId: activityLog.entityId })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.blockers_resolved_wake_emitted")));
    expect(events.map((row) => row.entityId).sort()).toEqual([blockedIssueId, inReviewId, inProgressId, todoId].sort());
  });

  it("wakes every eligible dependent beyond the first page on one blocker-scoped call", async () => {
    const { companyId, blockedIssueId, blockerIssueId } =
      await seedResolvedDependencyBackstopFixture({ workspaceState: "none" });
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    // The blocker-scoped paging loop pages candidates with the fixed service
    // page size (RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT = 500 in
    // server/src/services/recovery/service.ts) and has no limit override, so
    // the four-dependent case above never enters the loop and a regression
    // stranding dependents after the first page would still pass. Seed more
    // eligible dependents than one page holds, each with its own invokable
    // owner agent (one owner per dependent, wakeOnDemand enabled, the same
    // shape as the fixture agents): a shared owner would run into the
    // per-agent concurrency/coalescing guards, turning heals into deferred
    // or skipped wakes and breaking the count this test asserts.
    const bulkDependentCount = 501;
    const bulkDependents = Array.from({ length: bulkDependentCount }, (_, index) => ({
      agentId: randomUUID(),
      issueId: randomUUID(),
      n: index + 1,
    }));
    const bulkIssueIds = bulkDependents.map((dependent) => dependent.issueId);
    await db.insert(agents).values(bulkDependents.map((dependent) => ({
      id: dependent.agentId,
      companyId,
      name: `Bulk owner ${dependent.n}`,
      role: "engineer",
      status: "idle",
      adapterType: "test_adapter",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    })));
    await db.insert(issues).values(bulkDependents.map((dependent) => ({
      id: dependent.issueId,
      companyId,
      title: `Bulk dependent ${dependent.n}`,
      status: "todo",
      priority: "medium",
      assigneeAgentId: dependent.agentId,
      issueNumber: 1000 + dependent.n,
      identifier: `${issuePrefix}-${1000 + dependent.n}`,
    })));
    await db.insert(issueRelations).values(bulkDependents.map((dependent) => ({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: dependent.issueId,
      type: "blocks" as const,
    })));

    // The fixture's own dependent is eligible too, so the candidate set is
    // one larger than the bulk seed.
    const eligibleIds = [blockedIssueId, ...bulkIssueIds];
    const expectedEligible = eligibleIds.length;
    expect(expectedEligible).toBe(bulkDependentCount + 1);
    expect(expectedEligible).toBeGreaterThan(500);

    // Replicate the service's first-page query (id-ordered, page-sized via
    // the same 500 cap) so "beyond the first page" is measured in the order
    // the loop pages in, rather than in test bookkeeping order.
    const firstPageRows = await db
      .select({ id: issues.id })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
      .where(and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.issueId, blockerIssueId),
        notInArray(issues.status, ["backlog", "done", "cancelled"]),
        isNull(issues.conversationAgentId),
        sql`${issues.assigneeAgentId} is not null`,
      ))
      .orderBy(asc(issues.id))
      .limit(500);
    const firstPageIds = new Set(firstPageRows.map((row) => row.id));
    const beyondFirstPageIds = eligibleIds.filter((id) => !firstPageIds.has(id));
    expect(firstPageRows).toHaveLength(500);
    expect(beyondFirstPageIds).toHaveLength(expectedEligible - 500);

    const heartbeat = heartbeatService(db);
    // Healing 502 dependents enqueues one wake each, and every wake dispatches
    // a real heartbeat run execution fire-and-forget (enqueueWakeup →
    // startNextQueuedRunForAgent → executeRun). That fan-out, not the
    // reconcile loop or the bulk seeding (already three bulk inserts), is
    // where the 90s went in CI: 502 concurrent executions contend on the
    // embedded database, and the afterEach drain then awaits all of them.
    // Asserting paging/healing semantics is the point of this case, not run
    // execution, so close process run admission around the reconcile calls:
    // enqueueWakeup still persists the wake and the queued run, returns it,
    // and counts the heal, but startNextQueuedRunForAgent returns before
    // dispatching any execution.
    closeProcessRunAdmission();
    try {
      const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId, blockerIssueId });
      expect(result.checked).toBe(expectedEligible);
      expect(result.candidateLimitSkipped).toBe(0);
      expect(result.healed).toBe(expectedEligible);
      expect([...result.issueIds].sort()).toEqual([...eligibleIds].sort());
      const healedIds = new Set(result.issueIds);
      expect(beyondFirstPageIds.every((id) => healedIds.has(id))).toBe(true);

      const wokenIssueIds = async () =>
        (await db
          .select({ payload: agentWakeupRequests.payload })
          .from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "issue_blockers_resolved")))
        ).map((row) => (row.payload as { issueId?: string } | null)?.issueId)
         .filter((value): value is string => typeof value === "string")
         .sort();
      expect(await wokenIssueIds()).toEqual([...eligibleIds].sort());

      // A second blocker-scoped call over the same candidate set heals
      // nothing and creates no duplicate wakes.
      const secondResult = await heartbeat.reconcileResolvedDependencyWakes({ companyId, blockerIssueId });
      expect(secondResult.healed).toBe(0);
      expect(await wokenIssueIds()).toEqual([...eligibleIds].sort());
    } finally {
      resetProcessRunAdmissionForTests();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

});
