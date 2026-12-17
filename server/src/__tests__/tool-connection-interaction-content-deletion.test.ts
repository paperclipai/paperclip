import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueDocuments,
  issues,
  issueThreadInteractions,
  nativeRunResults,
  statusDecisions,
  toolApplications,
  toolConnectionContentDeletions,
  toolConnections,
  toolInvocations,
  workAssessments,
} from "@paperclipai/db";
import {
  requestDecisionViewPayloadSchema,
  requestDecisionViewResultSchema,
  type RequiredQualityReview,
} from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  createConnectionContentDeletion,
  requestConnectionContentDeletion,
} from "../services/tool-access/connections/content-deletion.js";
import { DELETED_TEXT } from "../services/tool-access/connections/content-cleaning.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { chatInteractionPresentation } from "../services/chat-interaction-presentation.js";
import { getNativeReviewAssignment } from "../services/native-runtime/native-review-participant.js";
import {
  qualityReviewRequirementHash,
  readRequiredQualityReview,
} from "../services/required-quality-review.js";
import type { RunLogHandle, RunLogStore } from "../services/run-log-store.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SECRET = "Quarterly board notes from the shared drive";

function memoryRunLogs() {
  const logs = new Map<string, string>();
  const store = {
    remove: async (handle: RunLogHandle) => {
      logs.delete(handle.logRef);
    },
  } as unknown as RunLogStore;
  return { logs, store };
}

describeEmbeddedPostgres("deleting interaction card content stored from a connection's tool calls", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-interaction-content-deletion-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture(runLogs: ReturnType<typeof memoryRunLogs>) {
    const [company] = await db.insert(companies).values({
      name: `Interaction Deletion ${randomUUID()}`,
      issuePrefix: `ID${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    const [agent, reviewer] = await db.insert(agents).values([
      { companyId: company!.id, name: `Worker ${randomUUID().slice(0, 6)}`, role: "engineer", status: "active", adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId: company!.id, name: `Reviewer ${randomUUID().slice(0, 6)}`, role: "qa", status: "active", adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
    ]).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: company!.id,
      name: `Docs ${randomUUID().slice(0, 6)}`,
      type: "mcp_http",
    }).returning();
    const [connection, other] = await db.insert(toolConnections).values([
      { companyId: company!.id, applicationId: application!.id, name: "Docs", uid: randomUUID(), transport: "mcp_remote", status: "active" },
      { companyId: company!.id, applicationId: application!.id, name: "Other", uid: randomUUID(), transport: "mcp_remote", status: "active" },
    ]).returning();
    const finishedAt = new Date(Date.now() - 60_000);
    const [settledRun, otherRun] = await db.insert(heartbeatRuns).values([
      { companyId: company!.id, agentId: agent!.id, status: "succeeded", finishedAt, logStore: "local_file", logRef: `${company!.id}/settled.ndjson`, stdoutExcerpt: SECRET },
      { companyId: company!.id, agentId: agent!.id, status: "succeeded", finishedAt, logStore: "local_file", logRef: `${company!.id}/other.ndjson`, stdoutExcerpt: SECRET },
    ]).returning();
    for (const run of [settledRun!, otherRun!]) runLogs.logs.set(run.logRef!, SECRET);
    const created = new Date(Date.now() - 30_000);
    await db.insert(toolInvocations).values([
      { companyId: company!.id, connectionId: connection!.id, runId: settledRun!.id, toolName: "read_doc", status: "succeeded", createdAt: created },
      { companyId: company!.id, connectionId: other!.id, runId: otherRun!.id, toolName: "read_doc", status: "succeeded", createdAt: created },
    ]);
    return {
      company: company!,
      agent: agent!,
      reviewer: reviewer!,
      connection: connection!,
      other: other!,
      settledRun: settledRun!,
      otherRun: otherRun!,
    };
  }

  it("scrubs request_decision_view, ask_user_questions, and request_item_verdicts interactions from tainted runs while keeping historical cards readable", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    const [issue] = await db.insert(issues).values({ companyId: seed.company.id, title: "Decision view scrub" }).returning();
    await db.update(heartbeatRuns).set({ sessionIdAfter: "tainted-decision-session" }).where(eq(heartbeatRuns.id, seed.settledRun.id));
    const lowContinuationId = `00000000-${randomUUID().slice(9)}`;
    const continuationLogRef = `${seed.company.id}/continuation.ndjson`;
    runLogs.logs.set(continuationLogRef, SECRET);
    const [continuationRun, interactionOnlyRun] = await db.insert(heartbeatRuns).values([
      {
        id: lowContinuationId,
        companyId: seed.company.id,
        agentId: seed.agent.id,
        issueId: issue!.id,
        status: "succeeded",
        finishedAt: new Date(Date.now() - 30_000),
        sessionIdBefore: "tainted-decision-session",
        sessionIdAfter: "tainted-decision-session",
        logStore: "local_file",
        logRef: continuationLogRef,
        stdoutExcerpt: SECRET,
        resultJson: { summary: SECRET },
      },
      { companyId: seed.company.id, agentId: seed.agent.id, issueId: issue!.id, status: "succeeded", finishedAt: new Date(Date.now() - 30_000) },
    ]).returning();
    await db.insert(toolInvocations).values({
      companyId: seed.company.id,
      connectionId: seed.connection.id,
      runId: interactionOnlyRun!.id,
      toolName: "read_doc",
      status: "succeeded",
      createdAt: new Date(Date.now() - 20_000),
    });

    const mediaUri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const [decisionView, interactionOnlyDecisionView, askQuestions, itemVerdicts, untaintedDecisionView] = await db.insert(issueThreadInteractions).values([
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_decision_view",
        status: "answered",
        sourceRunId: seed.settledRun.id,
        title: `Title: ${SECRET}`,
        summary: `Summary: ${SECRET}`,
        payload: {
          version: 1,
          prompt: `Review ${SECRET}`,
          html: `<main><h1>${SECRET}</h1><img data-media="preview" /></main>`,
          data: { threadSnippet: SECRET, nested: [SECRET] },
          media: { preview: mediaUri },
          submitLabel: `Send ${SECRET}`,
          cancelLabel: `Skip ${SECRET}`,
          requireDraft: true,
          defaultHeight: 420,
          target: { type: "custom", key: "gmail-draft-1", label: SECRET, href: `/search?q=${encodeURIComponent(SECRET)}` },
        } as never,
        result: {
          version: 1,
          outcome: "submitted",
          value: { approvedBody: SECRET },
          summary: `Chosen: ${SECRET}`,
          reason: `Reason: ${SECRET}`,
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_decision_view",
        status: "pending",
        sourceRunId: interactionOnlyRun!.id,
        payload: { version: 1, prompt: `Pending ${SECRET}`, html: `<section>${SECRET}</section>`, data: { draft: SECRET }, media: { preview: mediaUri }, requireDraft: true } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "ask_user_questions",
        status: "answered",
        sourceRunId: seed.settledRun.id,
        title: `Questions: ${SECRET}`,
        payload: {
          version: 1,
          title: `Header ${SECRET}`,
          submitLabel: `Answer ${SECRET}`,
          questions: [{
            id: "q1",
            prompt: `Question about ${SECRET}?`,
            helpText: `Context: ${SECRET}`,
            selectionMode: "single",
            required: true,
            allowOther: true,
            options: [{ id: "opt1", label: `Option ${SECRET}`, description: `Detail ${SECRET}` }],
          }],
          questionSet: {
            schema: "paperclip.question_set.v1",
            title: `Set ${SECRET}`,
            description: `Desc ${SECRET}`,
            questions: [{
              id: "q1",
              header: `Hdr ${SECRET}`,
              prompt: `Question about ${SECRET}?`,
              helpText: `Context: ${SECRET}`,
              required: true,
              answerMode: "single_select",
              options: [{ id: "opt1", label: `Option ${SECRET}`, description: `Detail ${SECRET}` }],
              customAnswer: { enabled: true, label: `Other ${SECRET}`, placeholder: `Type ${SECRET}` },
            }],
          },
        } as never,
        result: { version: 1, answers: [{ questionId: "q1", optionIds: ["opt1"], otherText: `Typed ${SECRET}` }], summaryMarkdown: `Summary ${SECRET}`, reason: `Reason ${SECRET}` } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_item_verdicts",
        status: "answered",
        sourceRunId: continuationRun!.id,
        payload: {
          version: 1,
          prompt: `Approve items from ${SECRET}`,
          detailsMarkdown: `Details ${SECRET}`,
          reasonLabel: `Why ${SECRET}`,
          verdicts: ["approve", "reject"],
          requireReasonOn: ["reject"],
          allowBulkApprove: true,
          items: [{ id: "item-1", label: `Row ${SECRET}`, description: `Desc ${SECRET}`, previewMarkdown: `Preview ${SECRET}`, href: `#${encodeURIComponent(SECRET)}` }],
        } as never,
        result: {
          version: 1,
          outcome: "resolved",
          complete: true,
          reason: `Overall ${SECRET}`,
          items: [{ id: "item-1", verdict: "approve", reason: `Item ${SECRET}`, resolvedByUserId: "board-user", resolvedAt: "2026-01-01T00:00:00.000Z" }],
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_decision_view",
        status: "pending",
        sourceRunId: seed.otherRun.id,
        payload: { version: 1, prompt: `Keep ${SECRET}`, html: `<p>${SECRET}</p>`, requireDraft: true } as never,
      },
    ]).returning();

    const [suggestTasksCard, suggestRoutineCard, checkboxCard, dashboardChangesCard] = await db.insert(issueThreadInteractions).values([
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "suggest_tasks",
        status: "accepted",
        sourceRunId: continuationRun!.id,
        title: `Suggested ${SECRET}`,
        summary: `Summary ${SECRET}`,
        payload: {
          version: 1,
          tasks: [{
            clientKey: "task-0123456789ab",
            title: `Draft ${SECRET}`,
            description: `Body ${SECRET}`,
            initialPlan: `Full confidential plan: ${SECRET}`,
            requiredQualityReview: { version: 1, deliverables: [{ key: "board-brief", label: `Deliverable ${SECRET}` }] },
            billingCode: `BILL-${SECRET}`,
            labels: ["confidential"],
          }],
        } as never,
        result: {
          version: 1,
          reason: `Reason ${SECRET}`,
          rejectionReason: `Reject ${SECRET}`,
          createdTasks: [{ clientKey: "task-0123456789ab", issueId: issue!.id, identifier: "TST-1", title: `Created ${SECRET}` }],
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "suggest_routine",
        status: "accepted",
        sourceRunId: continuationRun!.id,
        payload: {
          version: 1,
          title: `Routine ${SECRET}`,
          instructions: `Run instructions ${SECRET}`,
          message: `Message ${SECRET}`,
          cadence: { frequency: "weekly", dayOfWeek: "monday", time: "09:00" },
          cadenceLabel: "Every Monday at 9 AM",
          cronExpression: "0 9 * * 1",
          assigneeAgentId: seed.agent.id,
          projectId: null,
        } as never,
        result: { version: 1, outcome: "accepted", reason: `Routine reason ${SECRET}`, routineId: "routine-1", routineTitle: `Routine title ${SECRET}`, cadenceLabel: "Every Monday at 9 AM", timezone: "UTC" } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_checkbox_confirmation",
        status: "accepted",
        sourceRunId: continuationRun!.id,
        payload: {
          version: 1,
          prompt: `Confirm ${SECRET}`,
          detailsMarkdown: `Details ${SECRET}`,
          options: [{ id: `opt-${SECRET}`, label: `Option ${SECRET}`, description: `Desc ${SECRET}` }],
          defaultSelectedOptionIds: [`opt-${SECRET}`],
          minSelected: 0,
        } as never,
        result: { version: 1, outcome: "accepted", reason: `Reason ${SECRET}`, selectedOptionIds: [`opt-${SECRET}`] } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "propose_dashboard_changes",
        status: "accepted",
        sourceRunId: continuationRun!.id,
        payload: {
          version: 1,
          ownerUserId: "board-user",
          mode: "edit",
          message: `Dashboard ${SECRET}`,
          changes: [
            {
              index: 0, op: "add_area", reason: `Why ${SECRET}`, dependsOn: [], groupAreaId: null,
              groupRef: `secret-ref-${SECRET}`, groupName: `Area ${SECRET}`, name: `Area ${SECRET}`,
              fromName: null, responsibilityId: null, sentence: null, fromSentence: null,
              fromAreaId: null, fromAreaName: null, lettingGo: [], sharedWith: 0,
            },
            {
              index: 1, op: "add_responsibility", reason: `Why ${SECRET}`, dependsOn: [0], groupAreaId: null,
              groupRef: `secret-ref-${SECRET}`, groupName: `Area ${SECRET}`, name: null,
              fromName: null, responsibilityId: null, sentence: `Own ${SECRET}`, fromSentence: null,
              fromAreaId: null, fromAreaName: null, lettingGo: [], sharedWith: 0,
            },
          ],
        } as never,
        result: { version: 1, outcome: "accepted", reason: `Result ${SECRET}`, summary: `Summary ${SECRET}` } as never,
      },
    ]).returning();

    const { deletion } = await service.request(seed.connection, { actorType: "user", actorId: "board-user" });
    await service.process(deletion.id, new AbortController().signal);

    const [cleanedContinuation] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, continuationRun!.id));
    expect(cleanedContinuation!.logRef).toBeNull();
    expect(cleanedContinuation!.stdoutExcerpt).toBeNull();
    expect(JSON.stringify(cleanedContinuation!.resultJson)).not.toContain(SECRET);
    expect(runLogs.logs.has(continuationLogRef)).toBe(false);

    const rowsById = new Map(
      (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issue!.id))).map((row) => [row.id, row]),
    );
    const allTaintedIds = [
      decisionView!.id,
      interactionOnlyDecisionView!.id,
      askQuestions!.id,
      itemVerdicts!.id,
      suggestTasksCard!.id,
      suggestRoutineCard!.id,
      checkboxCard!.id,
      dashboardChangesCard!.id,
    ];
    for (const taintedId of allTaintedIds) {
      const row = rowsById.get(taintedId)!;
      expect(row.title).toBeNull();
      expect(row.summary).toBeNull();
      const serialized = JSON.stringify({ payload: row.payload, result: row.result });
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain(encodeURIComponent(SECRET));
      expect(serialized).not.toContain("iVBORw0KGgo");
      expect(serialized).not.toContain("task-0123456789ab");
    }

    const scrubbedDecisionRow = rowsById.get(decisionView!.id)!;
    expect(() => requestDecisionViewPayloadSchema.parse(scrubbedDecisionRow.payload)).not.toThrow();
    expect(() => requestDecisionViewResultSchema.parse(scrubbedDecisionRow.result)).not.toThrow();
    expect(JSON.stringify(rowsById.get(untaintedDecisionView!.id)!.payload)).toContain(SECRET);

    const hydrated = await issueThreadInteractionService(db).listForIssue(issue!.id);
    expect(hydrated).toHaveLength(9);
    const hydratedDecision = hydrated.find((item) => item.id === decisionView!.id)!;
    if (hydratedDecision.kind === "request_decision_view") {
      expect(hydratedDecision.payload.prompt).toBe(DELETED_TEXT);
      expect(hydratedDecision.payload.data).toBeNull();
      expect(hydratedDecision.payload.media).toBeNull();
      expect(hydratedDecision.payload.target?.href).toBeNull();
      expect(hydratedDecision.result?.value).toBeUndefined();
      expect(hydratedDecision.result?.summary).toBeNull();
    }
    const hydratedTasks = hydrated.find((item) => item.id === suggestTasksCard!.id)!;
    if (hydratedTasks.kind === "suggest_tasks") {
      expect(hydratedTasks.payload.tasks[0]!.initialPlan).toBeNull();
      expect(hydratedTasks.payload.tasks[0]!.clientKey).toMatch(/^task-[0-9a-f]{12}$/);
      expect(hydratedTasks.payload.tasks[0]!.clientKey).not.toBe("task-0123456789ab");
      expect(hydratedTasks.result?.createdTasks?.[0]?.clientKey).toBe(hydratedTasks.payload.tasks[0]!.clientKey);
      expect(hydratedTasks.payload.tasks[0]!.requiredQualityReview?.deliverables).toEqual([
        { key: expect.stringMatching(/^item-[0-9a-f]{12}$/), label: DELETED_TEXT },
      ]);
    }
    const hydratedDashboard = hydrated.find((item) => item.id === dashboardChangesCard!.id)!;
    if (hydratedDashboard.kind === "propose_dashboard_changes") {
      expect(hydratedDashboard.payload.changes[0]!.groupRef).toMatch(/^area-[0-9a-f]{12}$/);
      expect(hydratedDashboard.payload.changes[1]!.groupRef).toBe(hydratedDashboard.payload.changes[0]!.groupRef);
    }
    const hydratedRoutine = hydrated.find((item) => item.id === suggestRoutineCard!.id)!;
    if (hydratedRoutine.kind === "suggest_routine") {
      expect(hydratedRoutine.payload.cadence).toEqual({ frequency: "weekly", dayOfWeek: "monday", time: "09:00" });
    }
    for (const taintedId of allTaintedIds) {
      const card = hydrated.find((item) => item.id === taintedId)!;
      expect(JSON.stringify(chatInteractionPresentation(card))).not.toContain(SECRET);
    }
  });

  it("preserves server-owned native_completion_review target identifiers so assigned reviewers retain access after cleanup", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    const [issue] = await db.insert(issues).values({
      companyId: seed.company.id,
      title: "Native completion review",
      status: "in_review",
      statusVersion: 2,
      assigneeAgentId: seed.agent.id,
    }).returning();
    const [contract] = await db.insert(completionContracts).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "fixture",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: {},
      canonicalSha256: randomUUID(),
      createdByActorType: "user",
      createdByActorId: "board-user",
    }).returning();
    await db
      .update(heartbeatRuns)
      .set({
        nativeIssueId: issue!.id,
        runtimeMode: "native",
        completionContractId: contract!.id,
        completionContractSha256: contract!.canonicalSha256,
      })
      .where(eq(heartbeatRuns.id, seed.settledRun.id));
    const [runResult] = await db.insert(nativeRunResults).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      runId: seed.settledRun.id,
      completionContractId: contract!.id,
      serverFingerprint: randomUUID(),
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: randomUUID(),
    }).returning();
    const [assessment] = await db.insert(workAssessments).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      runId: seed.settledRun.id,
      contractId: contract!.id,
      resultId: runResult!.id,
      triggerKind: "native_result",
      triggerActorCompanyId: seed.company.id,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 1,
      policyVersion: "fixture",
      assessmentJson: { attentionRequests: [] },
      inputDigest: randomUUID(),
    }).returning();
    const [decision] = await db.insert(statusDecisions).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      runId: seed.settledRun.id,
      assessmentId: assessment!.id,
      decisionVersion: 1,
      policyVersion: "fixture",
      fromStatus: "in_progress",
      toStatus: "in_review",
      reasonCode: "explicit_review",
      applicationState: "applied",
      decisionJson: { projectedStatusVersion: 2 },
      decisionDigest: randomUUID(),
    }).returning();
    await db.update(issues).set({ lastStatusDecisionId: decision!.id }).where(eq(issues.id, issue!.id));

    const [reviewCard] = await db.insert(issueThreadInteractions).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      kind: "request_confirmation",
      status: "pending",
      sourceRunId: seed.settledRun.id,
      createdByAgentId: seed.agent.id,
      addresseeAgentId: seed.reviewer.id,
      continuationPolicy: "wake_assignee",
      title: `Review: ${SECRET}`,
      summary: `Summary: ${SECRET}`,
      payload: {
        version: 1,
        prompt: `Approve ${SECRET}?`,
        detailsMarkdown: `Evidence: ${SECRET}`,
        target: { type: "custom", key: "native_completion_review", revisionId: decision!.id, label: `Decision ${SECRET}` },
      } as never,
    }).returning();
    const reviewContext = {
      issueId: issue!.id,
      nativeReviewInteractionId: reviewCard!.id,
      nativeReviewDecisionId: decision!.id,
    };
    const [actingRun] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.reviewer.id,
      nativeIssueId: issue!.id,
      status: "running",
      contextSnapshot: reviewContext,
    }).returning();

    const { deletion } = await service.request(seed.connection, { actorType: "user", actorId: "board-user" });
    await service.process(deletion.id, new AbortController().signal);

    const [scrubbedCard] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, reviewCard!.id));
    expect(JSON.stringify(scrubbedCard!.payload)).not.toContain(SECRET);
    expect(scrubbedCard!.payload).toMatchObject({
      prompt: DELETED_TEXT,
      detailsMarkdown: null,
      target: { type: "custom", key: "native_completion_review", revisionId: decision!.id, label: DELETED_TEXT },
    });

    const assignment = await getNativeReviewAssignment(db, {
      companyId: seed.company.id,
      issueId: issue!.id,
      agentId: seed.reviewer.id,
      actingRunId: actingRun!.id,
      issueExecutionRunId: actingRun!.id,
      contextSnapshot: reviewContext,
    });
    expect(assignment?.interaction.id).toBe(reviewCard!.id);
    expect(assignment?.sourceDecision.id).toBe(decision!.id);
  });

  it("preserves qualityReview deliverable keys bound to executionPolicy.requiredQualityReview across approved and pending cards", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    const requirement: RequiredQualityReview = {
      version: 1,
      deliverables: [
        { key: "copy", label: "Blog copy" },
        { key: "visual", label: "Visual" },
      ],
    };
    const requirementHash = qualityReviewRequirementHash(requirement);
    const [issue] = await db.insert(issues).values({
      companyId: seed.company.id,
      title: "Quality review deliverables",
      executionPolicy: { mode: "normal", commentRequired: true, stages: [], requiredQualityReview: requirement } as never,
    }).returning();

    const [copyDoc, visualDoc] = await db.insert(documents).values([
      { companyId: seed.company.id, title: "Copy", latestBody: "Clean copy", latestRevisionNumber: 1 },
      { companyId: seed.company.id, title: "Visual", latestBody: "Clean visual", latestRevisionNumber: 1 },
    ]).returning();
    const [copyRev, visualRev] = await db.insert(documentRevisions).values([
      { companyId: seed.company.id, documentId: copyDoc!.id, revisionNumber: 1, body: "Clean copy" },
      { companyId: seed.company.id, documentId: visualDoc!.id, revisionNumber: 1, body: "Clean visual" },
    ]).returning();
    await db.update(documents).set({ latestRevisionId: copyRev!.id }).where(eq(documents.id, copyDoc!.id));
    await db.update(documents).set({ latestRevisionId: visualRev!.id }).where(eq(documents.id, visualDoc!.id));
    await db.insert(issueDocuments).values([
      { companyId: seed.company.id, issueId: issue!.id, documentId: copyDoc!.id, key: "copy" },
      { companyId: seed.company.id, issueId: issue!.id, documentId: visualDoc!.id, key: "visual" },
    ]);

    const [approvedCopyCard, pendingVisualCard] = await db.insert(issueThreadInteractions).values([
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_confirmation",
        status: "accepted",
        sourceRunId: seed.settledRun.id,
        effectiveResolverPolicy: "human_only",
        resolvedByUserId: "board-user",
        payload: {
          version: 1,
          prompt: `Approve copy ${SECRET}?`,
          qualityReview: { key: "copy", requirementHash },
          target: { type: "issue_document", issueId: issue!.id, documentId: copyDoc!.id, key: "copy", revisionId: copyRev!.id, label: `Copy ${SECRET}` },
        } as never,
        result: { version: 1, outcome: "accepted", reason: `Approved ${SECRET}` } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_item_verdicts",
        status: "pending",
        sourceRunId: seed.settledRun.id,
        effectiveResolverPolicy: "human_only",
        payload: {
          version: 1,
          prompt: `Review visual ${SECRET}`,
          items: [{
            id: `slot-${SECRET}`,
            label: `Visual ${SECRET}`,
            qualityReview: { key: "visual", requirementHash },
            target: { type: "issue_document", issueId: issue!.id, documentId: visualDoc!.id, key: "visual", revisionId: visualRev!.id, label: `Visual ${SECRET}` },
          }],
        } as never,
      },
    ]).returning();

    const { deletion } = await service.request(seed.connection, { actorType: "user", actorId: "board-user" });
    await service.process(deletion.id, new AbortController().signal);

    const scrubbedRows = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issue!.id));
    expect(JSON.stringify(scrubbedRows)).not.toContain(SECRET);
    expect(approvedCopyCard!.id).toBeTruthy();

    expect(await readRequiredQualityReview(db, issue!)).toEqual({
      required: true,
      satisfied: false,
      missing: [{ key: "visual", label: "Visual", reason: "pending", interactionId: pendingVisualCard!.id }],
    });

    const hydratedVisual = (await issueThreadInteractionService(db).listForIssue(issue!.id))
      .find((card) => card.id === pendingVisualCard!.id)!;
    const scrubbedVisualItemId =
      hydratedVisual.kind === "request_item_verdicts" ? hydratedVisual.payload.items[0]!.id : "";
    await issueThreadInteractionService(db).submitItemVerdicts(
      { id: issue!.id, companyId: seed.company.id },
      pendingVisualCard!.id,
      { verdicts: [{ id: scrubbedVisualItemId, verdict: "approve" }] },
      { userId: "board-user" },
    );

    expect(await readRequiredQualityReview(db, issue!)).toEqual({
      required: true,
      satisfied: true,
      missing: [],
    });
  });

  it("preserves payload-owned IDs during result-only cleanup and scrubs tainted per-item verdict reasons", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    const [issue] = await db.insert(issues).values({ companyId: seed.company.id, title: "Result-only cleanup" }).returning();

    const [verdictCard, mixedVerdictCard, questionCard, taskCard] = await db.insert(issueThreadInteractions).values([
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_item_verdicts",
        status: "answered",
        sourceRunId: seed.otherRun.id,
        resolvedByAgentId: seed.agent.id,
        resolvedByRunId: seed.settledRun.id,
        payload: {
          version: 1,
          prompt: "Review untainted items",
          verdicts: ["approve", "reject"],
          requireReasonOn: ["reject"],
          items: [{ id: "item-keep", label: "Untainted item" }],
        } as never,
        result: {
          version: 1,
          outcome: "resolved",
          complete: true,
          reason: `Top ${SECRET}`,
          items: [{
            id: "item-keep",
            verdict: "reject",
            reason: `Verdict ${SECRET}`,
            resolvedByAgentId: seed.agent.id,
            resolvedByRunId: seed.settledRun.id,
            resolvedAt: "2026-01-01T00:00:00.000Z",
          }],
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "request_item_verdicts",
        status: "answered",
        sourceRunId: seed.otherRun.id,
        resolvedByUserId: "board-user",
        resolvedByRunId: null,
        payload: {
          version: 1,
          prompt: "Mixed actor verdicts",
          items: [{ id: "item-agent", label: "Agent item" }, { id: "item-human", label: "Human item" }],
        } as never,
        result: {
          version: 1,
          outcome: "resolved",
          complete: true,
          items: [
            { id: "item-agent", verdict: "reject", reason: `Agent ${SECRET}`, resolvedByAgentId: seed.agent.id, resolvedByRunId: seed.settledRun.id, resolvedAt: "2026-01-01T00:00:00.000Z" },
            { id: "item-human", verdict: "approve", reason: "Untainted human note", resolvedByUserId: "board-user", resolvedAt: "2026-01-01T00:01:00.000Z" },
          ],
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "ask_user_questions",
        status: "answered",
        sourceRunId: seed.otherRun.id,
        resolvedByAgentId: seed.agent.id,
        resolvedByRunId: seed.settledRun.id,
        payload: {
          version: 1,
          questions: [{ id: "q-keep", prompt: "Untainted question?", selectionMode: "single", required: true, allowOther: true, options: [{ id: "opt-keep", label: "Keep option" }] }],
        } as never,
        result: {
          version: 1,
          answers: [{ questionId: "q-keep", optionIds: ["opt-keep"], otherText: `Answer ${SECRET}` }],
          reason: `Reason ${SECRET}`,
        } as never,
      },
      {
        companyId: seed.company.id,
        issueId: issue!.id,
        kind: "suggest_tasks",
        status: "accepted",
        sourceRunId: seed.otherRun.id,
        resolvedByAgentId: seed.agent.id,
        resolvedByRunId: seed.settledRun.id,
        payload: { version: 1, tasks: [{ clientKey: "task-keep", title: "Keep task" }, { clientKey: "task-skip", title: "Skip task" }] } as never,
        result: {
          version: 1,
          reason: `Reason ${SECRET}`,
          createdTasks: [{ clientKey: "task-keep", issueId: issue!.id, identifier: "TST-9", title: "Keep task" }],
          skippedClientKeys: ["task-skip"],
        } as never,
      },
    ]).returning();

    const { deletion } = await service.request(seed.connection, { actorType: "user", actorId: "board-user" });
    await service.process(deletion.id, new AbortController().signal);

    const rows = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issue!.id));
    expect(JSON.stringify(rows)).not.toContain(SECRET);

    const hydrated = await issueThreadInteractionService(db).listForIssue(issue!.id);
    const hydratedVerdict = hydrated.find((card) => card.id === verdictCard!.id)!;
    if (hydratedVerdict.kind === "request_item_verdicts") {
      expect(hydratedVerdict.payload.items[0]!.id).toBe("item-keep");
      expect(hydratedVerdict.result?.items[0]!.id).toBe("item-keep");
    }
    const hydratedMixed = hydrated.find((card) => card.id === mixedVerdictCard!.id)!;
    if (hydratedMixed.kind === "request_item_verdicts") {
      expect(hydratedMixed.result?.items.find((item) => item.id === "item-agent")?.reason).toBeNull();
      expect(hydratedMixed.result?.items.find((item) => item.id === "item-human")?.reason).toBe("Untainted human note");
    }
    const hydratedQuestion = hydrated.find((card) => card.id === questionCard!.id)!;
    if (hydratedQuestion.kind === "ask_user_questions") {
      expect(hydratedQuestion.result?.answers[0]).toMatchObject({ questionId: "q-keep", optionIds: ["opt-keep"] });
    }
    const hydratedTasks = hydrated.find((card) => card.id === taskCard!.id)!;
    if (hydratedTasks.kind === "suggest_tasks") {
      expect(hydratedTasks.result?.createdTasks?.[0]?.clientKey).toBe("task-keep");
      expect(hydratedTasks.result?.skippedClientKeys).toEqual(["task-skip"]);
    }

    const idempotentRetry = await issueThreadInteractionService(db).submitItemVerdicts(
      { id: issue!.id, companyId: seed.company.id },
      verdictCard!.id,
      { verdicts: [{ id: "item-keep", verdict: "reject", reason: "retry" }] },
      { agentId: seed.agent.id, runId: seed.settledRun.id },
    );
    expect(idempotentRetry.newlyResolvedItemIds).toEqual([]);

    // If the source run's connection is later deleted too, payload and result IDs hash together in lockstep.
    const { deletion: sourceDeletion } = await service.request(seed.other, { actorType: "user", actorId: "board-user" });
    await service.process(sourceDeletion.id, new AbortController().signal);

    const verdictAfterSource = (await issueThreadInteractionService(db).listForIssue(issue!.id))
      .find((card) => card.id === verdictCard!.id)!;
    if (verdictAfterSource.kind === "request_item_verdicts") {
      expect(verdictAfterSource.payload.items[0]!.id).toMatch(/^item-[0-9a-f]{12}$/);
      expect(verdictAfterSource.result?.items[0]!.id).toBe(verdictAfterSource.payload.items[0]!.id);
    }
  });

  it("scrubs a withdrawing run's reason in a second pass after an earlier pass cleaned another run's item verdict", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    const [untaintedCreatorRun] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      status: "succeeded",
      finishedAt: new Date(Date.now() - 90_000),
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId: seed.company.id, title: "Two-pass withdrawal scrub" }).returning();
    const itemSecret = "Confidential item verdict from connection A";
    const withdrawSecret = "Confidential withdrawal reason from connection B";

    const [withdrawnCard] = await db.insert(issueThreadInteractions).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      kind: "request_item_verdicts",
      status: "withdrawn",
      sourceRunId: untaintedCreatorRun!.id,
      resolvedByAgentId: seed.agent.id,
      resolvedByRunId: seed.otherRun.id,
      payload: {
        version: 1,
        prompt: "Review two items",
        items: [
          { id: "item-1", label: "First" },
          { id: "item-2", label: "Second" },
        ],
      } as never,
      result: {
        version: 1,
        outcome: "withdrawn",
        complete: false,
        reason: withdrawSecret,
        items: [{
          id: "item-1",
          verdict: "reject",
          reason: itemSecret,
          resolvedByAgentId: seed.agent.id,
          resolvedByRunId: seed.settledRun.id,
          resolvedAt: "2026-01-01T00:00:00.000Z",
        }],
      } as never,
    }).returning();

    // Pass 1: clean connection A (which authored item-1's verdict).
    const { deletion: pass1 } = await service.request(seed.connection, { actorType: "user", actorId: "board-user" });
    await service.process(pass1.id, new AbortController().signal);

    const [afterPass1] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, withdrawnCard!.id));
    expect(JSON.stringify(afterPass1!.result)).not.toContain(itemSecret);
    expect(JSON.stringify(afterPass1!.result)).toContain(withdrawSecret);

    // Pass 2: clean connection B (which withdrew the card with a top-level reason).
    const { deletion: pass2 } = await service.request(seed.other, { actorType: "user", actorId: "board-user" });
    await service.process(pass2.id, new AbortController().signal);

    const [afterPass2] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, withdrawnCard!.id));
    expect(JSON.stringify(afterPass2!.result)).not.toContain(itemSecret);
    expect(JSON.stringify(afterPass2!.result)).not.toContain(withdrawSecret);
    expect(afterPass2!.result).toMatchObject({
      outcome: "withdrawn",
      reason: null,
      items: [expect.objectContaining({ id: "item-1", reason: null })],
    });
  });

  it("waits for a still-running same-session continuation run with no tool calls of its own and scrubs its late cards once it settles", async () => {
    const runLogs = memoryRunLogs();
    const service = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    const seed = await seedFixture(runLogs);
    await db.update(heartbeatRuns).set({ sessionIdAfter: "live-continuation-session" }).where(eq(heartbeatRuns.id, seed.settledRun.id));
    const [issue] = await db.insert(issues).values({ companyId: seed.company.id, title: "Live continuation scrub" }).returning();
    const [runningContinuation] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      issueId: issue!.id,
      status: "running",
      sessionIdBefore: "live-continuation-session",
      sessionIdAfter: "live-continuation-session",
    }).returning();

    const { deletion } = await requestConnectionContentDeletion(db, seed.connection, { actorType: "system", actorId: null }, "access_revoked");
    await service.process(deletion.id, new AbortController().signal);

    const [waitingJob] = await db.select().from(toolConnectionContentDeletions).where(eq(toolConnectionContentDeletions.id, deletion.id));
    expect(waitingJob!.status).toBe("pending");
    const [afterSessionForget] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runningContinuation!.id));
    expect(afterSessionForget!.sessionIdBefore).toBeNull();
    expect(afterSessionForget!.sessionIdAfter).toBeNull();
    expect((await service.storedContent(seed.connection)).stored).toMatchObject({ runs: 1, runsInProgress: 1 });

    const [chainedContinuation] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      issueId: issue!.id,
      status: "running",
      sessionIdBefore: "live-continuation-session-2",
    }).returning();
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(), sessionIdAfter: "live-continuation-session-2" }).where(eq(heartbeatRuns.id, runningContinuation!.id));
    await db.update(toolConnectionContentDeletions).set({ notBefore: new Date(Date.now() - 1_000) }).where(eq(toolConnectionContentDeletions.id, deletion.id));

    const restarted = createConnectionContentDeletion(db, { runLogStore: () => runLogs.store });
    await restarted.process(deletion.id, new AbortController().signal);
    await restarted.process(deletion.id, new AbortController().signal);

    const [stillWaitingForChained] = await db.select().from(toolConnectionContentDeletions).where(eq(toolConnectionContentDeletions.id, deletion.id));
    expect(stillWaitingForChained!.status).toBe("pending");

    const [lateCard] = await db.insert(issueThreadInteractions).values({
      companyId: seed.company.id,
      issueId: issue!.id,
      kind: "request_decision_view",
      status: "pending",
      sourceRunId: chainedContinuation!.id,
      title: `Late ${SECRET}`,
      payload: { version: 1, prompt: `Late prompt ${SECRET}`, html: `<p>${SECRET}</p>`, requireDraft: true } as never,
    }).returning();

    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, chainedContinuation!.id));
    await db.update(toolConnectionContentDeletions).set({ notBefore: new Date(Date.now() - 1_000) }).where(eq(toolConnectionContentDeletions.id, deletion.id));

    await restarted.process(deletion.id, new AbortController().signal);
    await restarted.process(deletion.id, new AbortController().signal);

    const [completedJob] = await db.select().from(toolConnectionContentDeletions).where(eq(toolConnectionContentDeletions.id, deletion.id));
    expect(completedJob!.status).toBe("completed");

    const [scrubbedLateCard] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, lateCard!.id));
    expect(scrubbedLateCard!.title).toBeNull();
    expect(JSON.stringify(scrubbedLateCard!.payload)).not.toContain(SECRET);
  });
});
