import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  documentRevisions,
  documents,
  goals,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { emitInteractionCreatedTelemetry, issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { scopedTelemetryCompanyId, scopedTelemetryPerson, scopedTelemetryTaskId } from "../telemetry-company-scope.js";

const telemetryMocks = vi.hoisted(() => ({
  track: vi.fn(),
  getTelemetryClient: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: telemetryMocks.getTelemetryClient,
}));

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INTERACTION_TELEMETRY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issueThreadInteractionService telemetry", () => {
  let db!: ReturnType<typeof createDb>;
  let interactionsSvc!: ReturnType<typeof issueThreadInteractionService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-interaction-telemetry-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    interactionsSvc = issueThreadInteractionService(db);
  }, 20_000);

  function useCloudDirectClient() {
    telemetryMocks.getTelemetryClient.mockReturnValue({
      track: telemetryMocks.track,
      privateRefsHashed: false,
      hashPrivateRef: vi.fn((value: string) => `hashed:${value}`),
    });
  }

  beforeEach(() => {
    telemetryMocks.track.mockClear();
    telemetryMocks.track.mockImplementation(() => scopedTelemetryCompanyId());
    telemetryMocks.getTelemetryClient.mockReturnValue({
      track: telemetryMocks.track,
      hashPrivateRef: vi.fn((value: string) => `hashed:${value}`),
    });
  });

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(goals);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedIssue(title = "Interaction telemetry") {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title,
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title,
      status: "in_progress",
      priority: "medium",
    });

    return { companyId, goalId, issueId };
  }

  async function seedAgent(companyId: string, role: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: role,
      role,
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return agentId;
  }

  function expectNoRawInteractionIds(dimensions: Record<string, unknown>) {
    expect(dimensions).not.toHaveProperty("interaction_id");
    expect(dimensions).not.toHaveProperty("created_by_agent_id");
    expect(dimensions).not.toHaveProperty("source_run_id");
  }

  function lastInteractionResolvedDimensions() {
    expect(telemetryMocks.track).toHaveBeenCalledWith("interaction.resolved", expect.any(Object));
    const calls = telemetryMocks.track.mock.calls.filter((call) => call[0] === "interaction.resolved");
    return calls.at(-1)?.[1] as Record<string, unknown>;
  }

  function lastInteractionCreatedDimensions() {
    expect(telemetryMocks.track).toHaveBeenCalledWith("interaction.created", expect.any(Object));
    const calls = telemetryMocks.track.mock.calls.filter((call) => call[0] === "interaction.created");
    return calls.at(-1)?.[1] as Record<string, unknown>;
  }

  function scopesOf(name: string) {
    return telemetryMocks.track.mock.calls.flatMap(([eventName], index) =>
      eventName === name ? [telemetryMocks.track.mock.results[index]?.value] : []);
  }

  it("emits deprecated resolver alias use at creation without interaction content", async () => {
    const { companyId, issueId } = await seedIssue("Deprecated alias telemetry issue title");

    await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      resolverPolicy: "board_only",
      title: "Private confirmation title",
      summary: "Private confirmation summary",
      payload: {
        version: 1,
        prompt: "Private confirmation prompt",
        detailsMarkdown: "Private confirmation details",
        acceptLabel: "Private accept label",
        rejectLabel: "Private reject label",
      },
    }, {
      userId: "local-board",
    });

    expect(lastInteractionCreatedDimensions()).toEqual({
      interaction_kind: "request_confirmation",
      used_deprecated_resolver_policy_alias: true,
    });
    expect(scopesOf("interaction.created")).toEqual([companyId]);
  });

  it("on Cloud direct delivery, attributes interaction.created to the task's person and scopes the raw task id", async () => {
    useCloudDirectClient();
    telemetryMocks.track.mockImplementation(() => ({
      companyId: scopedTelemetryCompanyId(),
      person: scopedTelemetryPerson() ?? null,
      taskId: scopedTelemetryTaskId() ?? null,
    }));
    const createQuestion = (issue: { companyId: string; issueId: string }) =>
      interactionsSvc.create({ id: issue.issueId, companyId: issue.companyId }, {
        kind: "request_confirmation",
        payload: { version: 1, prompt: "Proceed?" },
      }, { userId: "local-board" });

    const fromCreator = await seedIssue("Creator-owned task");
    await db.update(issues).set({ createdByUserId: "creator-1", responsibleUserId: "owner-1" }).where(eq(issues.id, fromCreator.issueId));
    const fromOwner = await seedIssue("Owner-only task");
    await db.update(issues).set({ responsibleUserId: "owner-1" }).where(eq(issues.id, fromOwner.issueId));
    const unowned = await seedIssue("Unowned task");

    for (const issue of [fromCreator, fromOwner, unowned]) await createQuestion(issue);

    const created = telemetryMocks.track.mock.calls.flatMap(([eventName, dimensions], index) =>
      eventName === "interaction.created"
        ? [{ dimensions, scope: telemetryMocks.track.mock.results[index]?.value }]
        : []);
    expect(created).toEqual([
      {
        dimensions: { interaction_kind: "request_confirmation", used_deprecated_resolver_policy_alias: false },
        scope: { companyId: fromCreator.companyId, person: { userId: "creator-1", attributedVia: "task_creator" }, taskId: fromCreator.issueId },
      },
      {
        dimensions: { interaction_kind: "request_confirmation", used_deprecated_resolver_policy_alias: false },
        scope: { companyId: fromOwner.companyId, person: { userId: "owner-1", attributedVia: "task_assigner" }, taskId: fromOwner.issueId },
      },
      {
        dimensions: { interaction_kind: "request_confirmation", used_deprecated_resolver_policy_alias: false },
        scope: { companyId: unowned.companyId, person: null, taskId: unowned.issueId },
      },
    ]);
  });

  it("on self-hosted delivery, emits interaction.created unchanged: no owner read, person or task id", async () => {
    telemetryMocks.track.mockImplementation(() => ({
      companyId: scopedTelemetryCompanyId(),
      person: scopedTelemetryPerson() ?? null,
    }));
    const owned = await seedIssue("Self-hosted owned task");
    await db.update(issues).set({ createdByUserId: "creator-1", responsibleUserId: "owner-1" }).where(eq(issues.id, owned.issueId));
    await interactionsSvc.create({ id: owned.issueId, companyId: owned.companyId }, {
      kind: "request_confirmation",
      payload: { version: 1, prompt: "Proceed?" },
    }, { userId: "local-board" });

    const created = telemetryMocks.track.mock.calls.flatMap(([eventName, dimensions], index) =>
      eventName === "interaction.created"
        ? [{ dimensions, scope: telemetryMocks.track.mock.results[index]?.value }]
        : []);
    expect(created).toEqual([{
      dimensions: { interaction_kind: "request_confirmation", used_deprecated_resolver_policy_alias: false },
      scope: { companyId: owned.companyId, person: null },
    }]);

    const transaction = vi.fn();
    await emitInteractionCreatedTelemetry({ transaction } as never, {
      issue: { id: owned.issueId, companyId: owned.companyId },
      interactionKind: "request_confirmation",
      usedDeprecatedResolverPolicyAlias: false,
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("keeps the caller's transaction usable when the task owner read fails", async () => {
    useCloudDirectClient();
    const { issueId } = await seedIssue("Owner read failure task");
    await db.transaction(async (tx) => {
      await tx.update(issues).set({ title: "Renamed in transaction" }).where(eq(issues.id, issueId));
      // An invalid uuid makes Postgres reject the owner read inside the open transaction.
      await emitInteractionCreatedTelemetry(tx, {
        issue: { id: issueId, companyId: "not-a-uuid" },
        interactionKind: "request_confirmation",
        usedDeprecatedResolverPolicyAlias: false,
      });
      await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issueId));
    });
    const [row] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
    expect(row?.title).toBe("Renamed in transaction");
  });

  it("emits skipped resolution telemetry for composer Skip", async () => {
    const { companyId, issueId } = await seedIssue("Skipped interaction telemetry");
    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      continuationPolicy: "none",
      payload: {
        version: 1,
        prompt: "Continue with the proposed change?",
      },
    }, {
      userId: "local-board",
    });

    await interactionsSvc.skipInteraction({
      id: issueId,
      companyId,
    }, created.id, {}, {
      userId: "local-board",
    });

    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "request_confirmation",
      status: "cancelled",
      resolved_by_kind: "user",
      resolution_reason: "skipped",
      created_by_kind: "user",
      continuation_policy: "none",
      target_type: "none",
    });
    expectNoRawInteractionIds(dimensions);
    expect(scopesOf("interaction.resolved")).toEqual([companyId]);
  });

  it("emits accepted suggested-task telemetry with created and skipped task counts", async () => {
    const { companyId, goalId, issueId } = await seedIssue("Accept suggested tasks telemetry");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "suggest_tasks",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        tasks: [
          {
            clientKey: "root",
            title: "Create the root follow-up",
          },
          {
            clientKey: "child",
            parentClientKey: "root",
            title: "Create the nested follow-up",
          },
          {
            clientKey: "sibling",
            title: "Create the sibling follow-up",
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedClientKeys: ["root"],
    }, {
      userId: "local-board",
    });

    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "suggest_tasks",
      status: "accepted",
      resolved_by_kind: "user",
      resolution_reason: "accepted",
      created_by_kind: "user",
      continuation_policy: "wake_assignee",
      target_type: "none",
      created_task_count: 1,
      skipped_task_count: 2,
    });
    expectNoRawInteractionIds(dimensions);
  });

  it("emits accepted checkbox telemetry with raw role, target, and counts", async () => {
    const { companyId, goalId, issueId } = await seedIssue("Accept checkbox telemetry");
    const creatorAgentId = await seedAgent(companyId, "Backend Engineer");
    await db.update(issues).set({ assigneeAgentId: creatorAgentId }).where(eq(issues.id, issueId));

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_checkbox_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Which files should be deleted?",
        options: [
          { id: "file-a", label: "a.txt" },
          { id: "file-b", label: "b.txt" },
        ],
        target: {
          type: "custom",
          key: "cleanup-plan",
        },
      },
    }, {
      agentId: creatorAgentId,
    });

    await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedOptionIds: ["file-b"],
    }, {
      userId: "local-board",
    });

    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "request_checkbox_confirmation",
      status: "accepted",
      resolved_by_kind: "user",
      resolution_reason: "accepted",
      created_by_kind: "agent",
      creator_agent_role: "Backend Engineer",
      continuation_policy: "wake_assignee",
      target_type: "custom",
      option_count: 2,
      selected_option_count: 1,
    });
    expectNoRawInteractionIds(dimensions);
  });

  it("emits rejected confirmation telemetry and omits creator_agent_role for user-created interactions", async () => {
    const { companyId, issueId } = await seedIssue("Reject confirmation telemetry");
    const resolverAgentId = await seedAgent(companyId, "SecurityEngineer");
    const resolverRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: resolverRunId,
      companyId,
      agentId: resolverAgentId,
      status: "running",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      resolverPolicy: "board_or_agents",
      payload: {
        version: 1,
        prompt: "Approve this?",
      },
    }, {
      userId: "local-board",
    });

    await interactionsSvc.rejectInteraction({
      id: issueId,
      companyId,
    }, created.id, {
      reason: "Needs edits before approval.",
    }, {
      agentId: resolverAgentId,
      runId: resolverRunId,
    });

    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "request_confirmation",
      status: "rejected",
      resolved_by_kind: "agent",
      resolution_reason: "rejected",
      created_by_kind: "user",
      continuation_policy: "none",
      target_type: "none",
    });
    expect(dimensions).not.toHaveProperty("creator_agent_role");
    expect(dimensions).not.toHaveProperty("reason");
    expectNoRawInteractionIds(dimensions);
  });

  it("emits answered question telemetry with system resolver and legacy restriction signal", async () => {
    const { companyId, issueId } = await seedIssue("Answer question telemetry");
    const creatorAgentId = await seedAgent(companyId, "Wizard");
    await db.update(issues).set({ assigneeAgentId: creatorAgentId }).where(eq(issues.id, issueId));

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        questions: [
          {
            id: "scope",
            prompt: "Choose the scope",
            selectionMode: "single",
            required: true,
            options: [{ id: "phase-1", label: "Phase 1" }],
          },
          {
            id: "extras",
            prompt: "Optional extras",
            selectionMode: "multi",
            options: [{ id: "docs", label: "Docs" }],
          },
        ],
      },
    }, {
      agentId: creatorAgentId,
    });
    await db
      .update(issueThreadInteractions)
      .set({
        continuationPolicy: "",
        resolverPolicyProvenance: "legacy_inherited_restriction",
      })
      .where(eq(issueThreadInteractions.id, created.id));

    await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "scope", optionIds: ["phase-1"] }],
      summaryMarkdown: "Do not emit this free text.",
    }, {
      systemId: "system:pr-merged",
    });

    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "ask_user_questions",
      status: "answered",
      resolved_by_kind: "system",
      created_by_kind: "agent",
      creator_agent_role: "Wizard",
      target_type: "none",
      question_count: 2,
      answered_question_count: 1,
      legacy_inherited_restriction: true,
    });
    expect(dimensions).not.toHaveProperty("continuation_policy");
    expect(dimensions).not.toHaveProperty("summaryMarkdown");
    expect(dimensions).not.toHaveProperty("answers");
    expect(JSON.stringify(dimensions)).not.toContain("Choose the scope");
    expect(JSON.stringify(dimensions)).not.toContain("Phase 1");
    expect(JSON.stringify(dimensions)).not.toContain("Do not emit this free text.");
    expectNoRawInteractionIds(dimensions);
  });

  it("emits expired question telemetry with zero answered question count", async () => {
    const { companyId, issueId } = await seedIssue("Expired question telemetry");
    const commentId = randomUUID();

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        supersedeOnUserComment: true,
        questions: [
          {
            id: "scope",
            prompt: "Choose the scope",
            selectionMode: "single",
            required: true,
            options: [{ id: "phase-1", label: "Phase 1" }],
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: commentId,
      createdAt: new Date(new Date(created.createdAt).getTime() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(1);
    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "ask_user_questions",
      status: "expired",
      resolved_by_kind: "user",
      resolution_reason: "superseded_by_comment",
      created_by_kind: "user",
      continuation_policy: "wake_assignee",
      target_type: "none",
      question_count: 1,
      answered_question_count: 0,
    });
    expectNoRawInteractionIds(dimensions);
  });

  it("emits expired stale-target telemetry without stale target identifiers", async () => {
    const { companyId, issueId } = await seedIssue("Stale target telemetry");
    const documentId = randomUUID();
    const revisionId = randomUUID();

    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "v1",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId,
      documentId,
      key: "plan",
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "v1",
    });

    await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Approve the plan?",
        target: {
          type: "issue_document",
          issueId,
          documentId,
          key: "plan",
          revisionId,
          revisionNumber: 1,
        },
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireStaleRequestConfirmationsForIssueDocument({
      id: issueId,
      companyId,
    }, null, {});

    expect(expired).toHaveLength(1);
    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "request_confirmation",
      status: "expired",
      resolved_by_kind: "system",
      resolution_reason: "stale_target",
      created_by_kind: "user",
      continuation_policy: "none",
      target_type: "issue_document",
    });
    expect(dimensions).not.toHaveProperty("staleTarget");
    expect(dimensions).not.toHaveProperty("revisionId");
    expectNoRawInteractionIds(dimensions);
  });

  it("emits superseded expiration telemetry without comment identifiers", async () => {
    const { companyId, issueId } = await seedIssue("Superseded telemetry");
    const commentId = randomUUID();

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Approve this plan?",
        supersedeOnUserComment: true,
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: commentId,
      createdAt: new Date(new Date(created.createdAt).getTime() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(1);
    const dimensions = lastInteractionResolvedDimensions();
    expect(dimensions).toMatchObject({
      interaction_kind: "request_confirmation",
      status: "expired",
      resolved_by_kind: "user",
      resolution_reason: "superseded_by_comment",
      created_by_kind: "user",
      target_type: "none",
    });
    expect(dimensions).not.toHaveProperty("commentId");
    expectNoRawInteractionIds(dimensions);
  });
});
