import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, approvals, companies, completionContracts, createDb, heartbeatRuns, issueApprovals,
  issueComments, issueQuestionResponseDeliveries, issueThreadInteractions, issueWorkProducts, issues, statusDecisions,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { readTaskQuestionContext } from "../issue-question-context.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { finalizeNativeRun, pendingNativeGovernance } from "./native-run-finalizer.js";
import { enqueueOwnQuestionDismissalWake, ownQuestionWaitReleasedByDismissal } from "./own-question-wait.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../../vendor/paperclip-runner/testing.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { PaperclipRunnerSemanticAuthority } from "./runner-semantic-authority.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";

const questionTime = new Date("2026-01-01T12:00:00Z");
const messageTime = new Date("2026-01-01T12:01:00Z");
const done: PrpStructuredRunResult = {
  schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Configuration verified.",
  completionClaim: { contractRevision: "test", objectiveSatisfied: true, criteria: [], remainingWork: [] },
  evidence: [], verification: [], attentionRequests: [], artifacts: [],
};

describe("historical task questions", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("historical-task-questions-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(conversationMode = false) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Question history", issuePrefix: `Q${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Verify configuration", status: "in_progress",
      assigneeAgentId: agentId, ...(conversationMode ? { conversationAgentId: agentId,
        conversationUserId: "board-user", conversationState: "active" as const } : {}) });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running",
      runtimeMode: "native", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const [question] = await db.insert(issueThreadInteractions).values({
      companyId, issueId, kind: "ask_user_questions", status: "pending", sourceRunId: runId,
      createdByAgentId: agentId, effectiveResolverPolicy: "human_only", title: "Enable configuration",
      createdAt: questionTime, payload: { version: 1, supersedeOnUserComment: false,
        questions: [{ id: "configuration", prompt: "Which configuration action did you complete?",
          selectionMode: "single", required: true, options: [{ id: "configured", label: "Configured" }] }] },
    }).returning();
    return { companyId, agentId, issueId, runId, question, conversationMode };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function message(f: Fixture, changes: Partial<typeof issueComments.$inferInsert> = {}) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: "board-user", body: "Figure it out and verify it.", createdAt: messageTime, ...changes }).returning();
    return comment;
  }
  const gate = (f: Fixture) => pendingNativeGovernance({ db, ...f, executionState: null });

  it.each([false, true])("keeps old questions answerable without reminders or completion gates (chat=%s)", async conversationMode => {
    const f = await fixture(conversationMode);
    await message(f);
    expect(await gate(f)).toBeNull();
    const feedback = await nativeCompletionFeedback(db, f.runId, done);
    expect(feedback).not.toContain("waiting for a response");
    expect(feedback).not.toContain("Tell the user");
    expect(feedback).not.toContain(f.question.id);
    await expect(nativeCompletionFeedback(db, f.runId, {
      ...done, reportedWorkDisposition: "blocked",
      completionClaim: { ...done.completionClaim, objectiveSatisfied: false },
      blocker: { reasonCode: "missing_access", reason: "Missing test environment access",
        owner: { name: "Environment owner", kind: "user" }, unblockAction: "Grant test access", scope: "task_wide" },
    })).rejects.toThrow("request_human_input");
    const authority = new PaperclipRunnerToolAuthority(db, f);
    expect(await authority.execute({ tool: "get_task_context", callId: "context", arguments: {} }))
      .toMatchObject({ taskQuestionContext: { questions: [{ id: f.question.id, historical: true }], truncated: false } });
    const semantic = new PaperclipRunnerSemanticAuthority(db, f);
    expect(await semantic.dispatch({ callId: "context", operationId: "get_task_context", input: {},
      correlation: { runId: f.runId, normalizedSessionId: randomUUID(), turnId: "turn", itemId: "item" } }))
      .toMatchObject({ ok: true, value: { taskQuestionContext: { questions: [{ id: f.question.id, historical: true }] } } });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))
      .toEqual([expect.objectContaining({ status: "pending", result: null, resolvedAt: null, payload: f.question.payload })]);
  });

  it.each([false, true])("shows an unanswered question to an agent that reads only the history (chat=%s)", async conversationMode => {
    const f = await fixture(conversationMode);
    const read = async () => {
      const authority = new PaperclipRunnerToolAuthority(db, f);
      const live = await authority.execute({ tool: "get_task_history", callId: randomUUID(), arguments: {} }) as Record<string, unknown>;
      authority.close();
      const semantic = await new PaperclipRunnerSemanticAuthority(db, f).dispatch({ callId: randomUUID(), operationId: "get_task_history",
        input: {}, correlation: { runId: f.runId, normalizedSessionId: randomUUID(), turnId: "turn", itemId: "item" } });
      return [live, (semantic as { value: Record<string, unknown> }).value];
    };
    for (const history of await read()) {
      expect(history).toMatchObject({ comments: [], taskQuestionContext: {
        questions: [{ id: f.question.id, title: "Enable configuration", kind: "ask_user_questions" }], truncated: false } });
    }
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, f.question.id));
    for (const history of await read()) expect(history).not.toHaveProperty("taskQuestionContext");
  });

  it.each(["ask_user_questions", "request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "suggest_tasks"])("defers a human-dismissed %s without resolving it or waking the agent", async kind => {
    const f = await fixture();
    const payload = kind === "ask_user_questions" ? f.question.payload
      : kind === "request_confirmation" ? { version: 1, prompt: "Provide app configuration", target: { type: "custom", key: "native_completion_review" } }
      : kind === "request_checkbox_confirmation" ? { version: 1, prompt: "Choose items", options: [{ id: "one", label: "One" }] }
      : kind === "request_item_verdicts" ? { version: 1, prompt: "Review items", items: [{ id: "one", label: "One" }] }
      : { version: 1, tasks: [{ clientKey: "one", title: "One" }] };
    await db.update(issueThreadInteractions).set({ kind, payload: payload as typeof f.question.payload }).where(eq(issueThreadInteractions.id, f.question.id));
    const service = issueThreadInteractionService(db);
    const task = { id: f.issueId, companyId: f.companyId };
    expect(await gate(f)).not.toBeNull();
    await expect(service.dismissInteraction(task, f.question.id, { agentId: f.agentId })).rejects.toMatchObject({ status: 403 });
    await expect(service.dismissInteraction({ ...task, companyId: randomUUID() }, f.question.id, { userId: "board-user" })).rejects.toMatchObject({ status: 404 });
    const dismissed = await service.dismissInteraction(task, f.question.id, { userId: "board-user" });
    expect(dismissed).toMatchObject({ status: "pending", dismissedByUserId: "board-user", resolvedAt: null, result: null });
    expect((await service.dismissInteraction(task, f.question.id, { userId: "board-user" })).dismissedAt).toEqual(dismissed.dismissedAt);
    expect(await gate(f)).toBeNull();
    expect(await nativeCompletionFeedback(db, f.runId, done)).not.toContain("Tell the user");
    expect((await readTaskQuestionContext(db, f)).questions).toEqual([expect.objectContaining({ id: f.question.id, historical: true, dismissedAt: dismissed.dismissedAt })]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toEqual([]);
  });

  it("keeps a dismissed protected request gated without demanding another reminder", async () => {
    const f = await fixture();
    await db.update(issueThreadInteractions).set({ kind: "request_confirmation", effectiveResolverPolicySource: "company_cap",
      payload: { version: 1, prompt: "Approve deployment?" } }).where(eq(issueThreadInteractions.id, f.question.id));
    await issueThreadInteractionService(db).dismissInteraction({ id: f.issueId, companyId: f.companyId }, f.question.id, { userId: "board-user" });
    expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    const feedback = await nativeCompletionFeedback(db, f.runId, done);
    expect(feedback).toContain("Dismissal does not authorize");
    expect(feedback).not.toContain("Tell the user");
  });

  it.each(["request_confirmation", "request_checkbox_confirmation"])("enforces the current issue review policy when dismissing a %s", async kind => {
    const f = await fixture();
    await db.update(issues).set({ status: "in_review", reviewPolicy: "not_creator", createdByUserId: "original-author" })
      .where(eq(issues.id, f.issueId));
    await db.update(issueThreadInteractions).set({ kind, createdByAgentId: null, createdByUserId: "review-requester",
      payload: kind === "request_confirmation"
        ? { version: 1, prompt: "Review completed work", target: { type: "custom", key: "native_completion_review" } }
        : { version: 1, prompt: "Review completed work", options: [{ id: "verified", label: "Verified" }] },
    }).where(eq(issueThreadInteractions.id, f.question.id));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "review-requester",
      action: "issue.updated", entityType: "issue", entityId: f.issueId,
      details: { status: "in_review", _previous: { status: "in_progress" }, reviewInteractionId: f.question.id },
    });
    const service = issueThreadInteractionService(db);
    const staleTask = { id: f.issueId, companyId: f.companyId, status: "in_progress", reviewPolicy: "anyone" };
    await expect(service.dismissInteraction(staleTask, f.question.id, { userId: "review-requester" }))
      .rejects.toMatchObject({ status: 403, details: { code: "review_policy_denied" } });
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))[0])
      .toMatchObject({ dismissedAt: null, status: "pending", resolvedAt: null, result: null });
    expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    expect(await service.dismissInteraction(staleTask, f.question.id, { userId: "original-author" }))
      .toMatchObject({ dismissedByUserId: "original-author", status: "pending", resolvedAt: null, result: null });
    expect(await gate(f)).toBeNull();
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toEqual([]);
  });

  it("keeps a real current question gated without commanding another reminder", async () => {
    const f = await fixture();
    expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    const feedback = await nativeCompletionFeedback(db, f.runId, done);
    expect(feedback).toContain("Reassess whether");
    expect(feedback).toContain("Withdraw the question");
    expect(feedback).not.toContain("Tell the user");
  });

  it.each([
    "current",
    "newer-message",
    "dismissed-question",
    "dismissed-review",
    "newer-message-review",
    "newer-message-addressed-review",
    "newer-message-wrong-addressee-review",
    "newer-message-not-creator-policy-review",
    "newer-message-governed-review",
  ])("commits the correct native task status (%s)", async mode => {
    const f = await fixture();
    const historical = ![
      "current",
      "newer-message-governed-review",
      "newer-message-wrong-addressee-review",
      "newer-message-not-creator-policy-review",
    ].includes(mode);
    if (
      mode === "dismissed-review" ||
      mode === "newer-message-review" ||
      mode === "newer-message-addressed-review" ||
      mode === "newer-message-wrong-addressee-review" ||
      mode === "newer-message-not-creator-policy-review"
    ) {
      await db.update(issueThreadInteractions).set({
        kind: "request_confirmation",
        addresseeUserId:
          mode === "newer-message-addressed-review"
            ? "board-user"
            : mode === "newer-message-wrong-addressee-review"
              ? "other-reviewer"
              : null,
        payload: {
          version: 1,
          prompt: "Provide app configuration",
          target: { type: "custom", key: "native_completion_review" },
        },
      }).where(eq(issueThreadInteractions.id, f.question.id));
    }
    if (mode === "newer-message-not-creator-policy-review") {
      await db.update(issues).set({ reviewPolicy: "not_creator" }).where(eq(issues.id, f.issueId));
    }
    if (mode === "newer-message-governed-review") {
      await db.update(issueThreadInteractions).set({ kind: "request_confirmation", payload: { version: 1,
        prompt: "Approve external write",
        toolAction: {
          version: 1,
          actionRequestId: randomUUID(),
          invocationId: randomUUID(),
          toolName: "send_email",
          toolDisplayName: "Send email",
          connectionId: null,
          applicationId: null,
          appDisplayName: "Gmail",
          risk: "write",
          previewMarkdown: "Send email",
          argumentsSummaryJson: "{}",
          argumentsHash: "hash",
          expiresAt: null,
        },
        target: { type: "custom", key: "native_completion_review" } } })
        .where(eq(issueThreadInteractions.id, f.question.id));
    }
    if (mode.startsWith("newer-message")) await message(f);
    if (mode.startsWith("dismissed-")) {
      await issueThreadInteractionService(db).dismissInteraction({ id: f.issueId, companyId: f.companyId }, f.question.id, { userId: "board-user" });
    }
    if (mode === "newer-message-review" || mode === "newer-message-addressed-review") {
      expect(await gate(f)).toBeNull();
      const feedback = await nativeCompletionFeedback(db, f.runId, done);
      expect(feedback).not.toContain("still waiting for a response");
      expect(feedback).not.toContain(f.question.id);
    }
    if (
      mode === "newer-message-governed-review" ||
      mode === "newer-message-wrong-addressee-review" ||
      mode === "newer-message-not-creator-policy-review"
    ) {
      expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    }
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID();
    const contractSha256 = "historical-question-contract";
    await db.insert(completionContracts).values({ id: contractId, companyId: f.companyId, issueId: f.issueId,
      revision: 1, schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Verify configuration", criteria: [{ id: "objective", requirement: "Verify configuration" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, f.runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId: f.companyId, issueId: f.issueId,
      type: "artifact", provider: "test", title: "Configuration verification", status: "completed", reviewState: "approved" }).returning();
    const evidenceRef = `work_product:${verified.id}`;
    const verifiedResult: PrpStructuredRunResult = { ...CONTROL_PLANE_CONFORMANCE_RESULT,
      completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
        criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [evidenceRef] }] },
      evidence: [{ kind: "work_product", ref: evidenceRef }],
      verification: [{ commandOrCheck: "Configuration verification", status: "passed", artifactRef: evidenceRef }] };
    const port = new PaperclipControlPlanePort(db, { ...f, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...f, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result: verifiedResult, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL,
      callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "succeeded" });
    expect(await db.select().from(issues).where(eq(issues.id, f.issueId)))
      .toEqual([expect.objectContaining({ status: historical ? "done" : "in_review" })]);
    expect(await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, f.issueId)))
      .toEqual([expect.objectContaining({ reasonCode: historical ? "completion_contract_satisfied" : "governed_gate_pending" })]);
    if (mode === "dismissed-review") {
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))[0]).toMatchObject({ status: "expired", dismissedByUserId: "board-user" });
    } else if (mode === "newer-message-review" || mode === "newer-message-addressed-review") {
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))[0]).toMatchObject({ status: "expired", dismissedByUserId: null });
    } else if (historical) {
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))
        .toEqual([expect.objectContaining({ status: "pending", result: null, resolvedAt: null })]);
      const answered = await issueThreadInteractionService(db).answerQuestions(
        { id: f.issueId, companyId: f.companyId, status: "done" }, f.question.id,
        { answers: [{ questionId: "configuration", optionIds: ["configured"] }] }, { userId: "board-user" });
      expect(answered).toMatchObject({ status: "answered", resolvedByUserId: "board-user",
        result: { answers: [{ questionId: "configuration", optionIds: ["configured"] }] } });
      expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0].status).toBe("done");
      expect(await db.select().from(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.issueId, f.issueId)))
        .toEqual([]);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
        .toEqual([]);
    }
  });

  it.each(["unreported", "unreported-dismissed", "unreported-answered", "verified"])("keeps the agent's own unanswered question open after an unreported turn (%s)", async mode => {
    const f = await fixture();
    await message(f);
    if (mode === "unreported-dismissed") {
      await issueThreadInteractionService(db).dismissInteraction({ id: f.issueId, companyId: f.companyId }, f.question.id, { userId: "board-user" });
    }
    if (mode === "unreported-answered") {
      await db.update(issueThreadInteractions).set({ status: "answered", resolvedByUserId: "board-user", resolvedAt: new Date(),
        result: { version: 1, answers: [{ questionId: "configuration", optionIds: ["configured"] }] } })
        .where(eq(issueThreadInteractions.id, f.question.id));
    }
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID();
    const contractSha256 = "own-question-contract";
    await db.insert(completionContracts).values({ id: contractId, companyId: f.companyId, issueId: f.issueId,
      revision: 1, schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "low",
      completionAuthority: "agent_claim_policy", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Verify configuration", criteria: [{ id: "objective", requirement: "Verify configuration" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, f.runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId: f.companyId, issueId: f.issueId,
      type: "artifact", provider: "test", title: "Configuration verification", status: "completed", reviewState: "approved" }).returning();
    const workProductRef = `work_product:${verified.id}`;
    const providerRef = "provider:opencode:agent-message";
    const result: PrpStructuredRunResult = mode === "verified"
      ? { ...CONTROL_PLANE_CONFORMANCE_RESULT,
        completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
          criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [workProductRef] }] },
        evidence: [{ kind: "work_product", ref: workProductRef }],
        verification: [{ commandOrCheck: "Configuration verification", status: "passed", artifactRef: workProductRef }] }
      : { ...CONTROL_PLANE_CONFORMANCE_RESULT,
        summary: "I will not write the configuration until the answer arrives. Ending turn to await the answer.",
        completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim, objectiveSatisfied: true, remainingWork: [],
          criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [providerRef] }] },
        evidence: [{ ref: providerRef }], verification: [], artifacts: [], attentionRequests: [] };
    const port = new PaperclipControlPlanePort(db, { ...f, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...f, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "succeeded" });
    const waits = mode === "unreported";
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.status).toBe(waits ? "in_review" : "done");
    expect(await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, f.issueId)))
      .toEqual([expect.objectContaining({ toStatus: waits ? "in_review" : "done",
        ...(waits ? { reasonCode: "own_question_unanswered" } : {}) })]);
    if (waits) {
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.question.id)))[0])
        .toMatchObject({ status: "pending", resolvedAt: null });
      const scope = { companyId: f.companyId, issueId: f.issueId, interactionId: f.question.id };
      expect(await ownQuestionWaitReleasedByDismissal(db, scope)).toBeNull();
      const [second] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
        kind: "ask_user_questions", status: "pending", sourceRunId: f.runId, createdByAgentId: f.agentId,
        title: "Second question", payload: f.question.payload }).returning();
      await issueThreadInteractionService(db).dismissInteraction({ id: f.issueId, companyId: f.companyId }, f.question.id, { userId: "board-user" });
      expect(await ownQuestionWaitReleasedByDismissal(db, scope)).toBeNull();
      const wakeIds: Array<string | null> = [];
      const dismissSecond = () => issueThreadInteractionService(db).dismissInteraction({ id: f.issueId, companyId: f.companyId },
        second!.id, { userId: "board-user" }, async tx => {
          wakeIds.push(await enqueueOwnQuestionDismissalWake(tx, { ...scope, interactionId: second!.id }));
        });
      await dismissSecond();
      await dismissSecond();
      expect(await ownQuestionWaitReleasedByDismissal(db, { ...scope, interactionId: second!.id })).toEqual({ agentId: f.agentId });
      expect(wakeIds).toHaveLength(1);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
        .toEqual([expect.objectContaining({ id: wakeIds[0], agentId: f.agentId, status: "queued", reason: "issue_question_dismissed",
          requestedByActorId: "native-status-committer", idempotencyKey: `issue_question_dismissed:${second!.id}` })]);
    }
  });

  it("keeps a new input blocker active after the earlier question becomes historical", async () => {
    const f = await fixture();
    await message(f);
    const [current] = await db.insert(issueThreadInteractions).values({ ...f.question, id: randomUUID(),
      title: "Select the remaining test environment", createdAt: new Date("2026-01-01T12:02:00Z") }).returning();
    expect(await gate(f)).toEqual({ kind: "interaction", id: current.id });
    expect(await nativeCompletionFeedback(db, f.runId, done)).toContain(current.id);
    expect((await readTaskQuestionContext(db, f)).questions).toEqual([
      expect.objectContaining({ id: current.id, historical: false }),
      expect.objectContaining({ id: f.question.id, historical: true }),
    ]);
  });

  it.each(["agent", "run", "derived_agent", "derived_run", "derived_source", "system", "system_notice", "deleted", "untrusted", "earlier", "same_time", "other_issue", "other_company"])
    ("does not mistake a %s comment for newer human direction", async kind => {
      const f = await fixture();
      const changes: Partial<typeof issueComments.$inferInsert> = {};
      if (kind === "agent") changes.authorAgentId = f.agentId;
      if (kind === "run") changes.createdByRunId = f.runId;
      if (kind === "derived_agent") changes.derivedAuthorAgentId = f.agentId;
      if (kind === "derived_run") changes.derivedCreatedByRunId = f.runId;
      if (kind === "derived_source") changes.derivedAuthorSource = "run_log_comment_post";
      if (kind === "system") changes.authorType = "system";
      if (kind === "system_notice") changes.presentation = { kind: "system_notice", tone: "neutral",
        title: "Automation update", detailsDefaultOpen: false };
      if (kind === "deleted") changes.deletedAt = messageTime;
      if (kind === "untrusted") changes.sourceTrust = { preset: "low_trust_review", disposition: "quarantined" };
      if (kind === "earlier") changes.createdAt = new Date("2026-01-01T11:59:00Z");
      if (kind === "same_time") changes.createdAt = questionTime;
      if (kind === "other_issue") {
        const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Other task" }).returning();
        changes.issueId = other.id;
      }
      if (kind === "other_company") {
        const other = await fixture(); changes.companyId = other.companyId; changes.issueId = other.issueId;
      }
      await message(f, changes);
      expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
      expect((await readTaskQuestionContext(db, f)).questions[0].historical).toBe(false);
    });

  it("compares database timestamp precision rather than rounded JavaScript dates", async () => {
    const f = await fixture(), comment = await message(f);
    await db.update(issueThreadInteractions).set({ createdAt: sql`'2026-01-01 12:00:00.000001+00'::timestamptz` })
      .where(eq(issueThreadInteractions.id, f.question.id));
    await db.update(issueComments).set({ createdAt: sql`'2026-01-01 12:00:00.000002+00'::timestamptz` })
      .where(eq(issueComments.id, comment.id));
    expect(await gate(f)).toBeNull();
  });

  it.each([
    ["request_confirmation", { version: 1, prompt: "Create Sentry integration?", supersedeOnUserComment: false }],
    ["request_checkbox_confirmation", { version: 1, prompt: "Choose regions", options: [{ id: "us", label: "US" }], supersedeOnUserComment: false }],
    ["request_item_verdicts", { version: 1, prompt: "Review items", items: [{ id: "one", label: "One" }], supersedeOnUserComment: false }],
    ["suggest_tasks", { version: 1, tasks: [{ clientKey: "one", title: "One" }] }],
    ["request_decision_view", { version: 1, prompt: "Pick a plan", view: { kind: "html", html: "<p>Hi</p>" }, supersedeOnUserComment: false }],
  ] as const)("treats a deferrable %s as historical after a newer human message", async (kind, payload) => {
    const f = await fixture();
    await db.update(issueThreadInteractions)
      .set({ kind, payload: payload as typeof f.question.payload })
      .where(eq(issueThreadInteractions.id, f.question.id));
    await message(f);
    expect(await gate(f)).toBeNull();
    const feedback = await nativeCompletionFeedback(db, f.runId, done);
    expect(feedback).not.toContain("waiting for a response");
    expect(feedback).not.toContain("Tell the user");
  });

  it("softens completion feedback for an active non-governed confirmation so the agent can withdraw obsolete cards", async () => {
    const f = await fixture();
    await db.update(issueThreadInteractions)
      .set({
        kind: "request_confirmation",
        payload: { version: 1, prompt: "Create Sentry integration?", supersedeOnUserComment: false } as typeof f.question.payload,
      })
      .where(eq(issueThreadInteractions.id, f.question.id));
    const feedback = await nativeCompletionFeedback(db, f.runId, done);
    expect(feedback).toContain("withdraw");
    expect(feedback).not.toContain("Tell the user to accept or decline");
    expect(feedback).toContain(`POST /api/issues/${f.issueId}/interactions/${f.question.id}/withdraw`);
    expect(feedback).toContain("even if another agent created it");
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await nativeCompletionFeedback(db, f.runId, done)).not.toContain("even if another agent created it");
  });

  it.each([
    ["connection_intent", { version: 1, service: "github" }, {}],
    ["request_confirmation (toolAction)", { version: 1, prompt: "Run tool?", toolAction: { version: 1, actionRequestId: randomUUID() } }, { kind: "request_confirmation" }],
    ["request_confirmation (secretProposal)", { version: 1, prompt: "Store secret?", secretProposal: { version: 1 } }, { kind: "request_confirmation" }],
    ["request_confirmation (connectionAuthorization)", { version: 1, prompt: "Authorize?", connectionAuthorization: { version: 1 } }, { kind: "request_confirmation" }],
    ["request_confirmation (projectGitAuthorization)", { version: 1, prompt: "Authorize repo?", projectGitAuthorization: { projectId: randomUUID() } }, { kind: "request_confirmation" }],
    ["request_confirmation (qualityReview)", { version: 1, prompt: "Review deliverable?", qualityReview: { key: "report" } }, { kind: "request_confirmation" }],
    ["request_confirmation (issue_document)", { version: 1, prompt: "Approve plan?", target: { type: "issue_document", key: "plan" } }, { kind: "request_confirmation" }],
    ["request_confirmation (policy-clamped)", { version: 1, prompt: "Approve deploy?" }, { kind: "request_confirmation", effectiveResolverPolicySource: "company_cap" as const }],
    ["request_item_verdicts (item qualityReview)", { version: 1, prompt: "Review deliverables", items: [{ id: "a", label: "Report", qualityReview: { key: "report" } }] }, { kind: "request_item_verdicts" }],
  ] as const)("preserves a governed %s gate after a newer human message", async (label, payload, extra) => {
    const f = await fixture();
    const kind = "kind" in extra ? extra.kind : label === "connection_intent" ? "connection_intent" : "request_confirmation";
    await db.update(issueThreadInteractions).set({
      kind,
      payload: payload as typeof f.question.payload,
      ...("effectiveResolverPolicySource" in extra ? { effectiveResolverPolicySource: extra.effectiveResolverPolicySource } : {}),
    }).where(eq(issueThreadInteractions.id, f.question.id));
    await message(f);
    expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    expect(await nativeCompletionFeedback(db, f.runId, done)).toContain("Tell the user");
  });

  it("preserves linked approvals and configured review stages", async () => {
    const f = await fixture(); await message(f);
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval",
      status: "pending", payload: { title: "Approve action" } }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval.id });
    expect(await gate(f)).toEqual({ kind: "approval", id: approval.id });
    expect(await nativeCompletionFeedback(db, f.runId, done)).toContain("waiting for approval");
    expect(await pendingNativeGovernance({ db, ...f, executionState: { status: "pending" } }))
      .toEqual({ kind: "execution_stage", id: f.runId });
  });

  it.each(["toolAction", "secretProposal", "connectionAuthorization"])
    ("preserves a governed %s payload even on a question-shaped request", async key => {
      const f = await fixture(true);
      await db.update(issueThreadInteractions).set({ sourceRunId: null,
        payload: sql`${issueThreadInteractions.payload} || jsonb_build_object(${key}::text, '{}'::jsonb)` })
        .where(eq(issueThreadInteractions.id, f.question.id));
      await message(f);
      expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
      expect(await nativeCompletionFeedback(db, f.runId, done)).toContain("Tell the user");
      expect((await readTaskQuestionContext(db, f)).questions).toEqual([]);
    });

  it("does not make a task question historical merely because it belongs to an earlier run", async () => {
    const f = await fixture();
    await db.update(issueThreadInteractions).set({ sourceRunId: null }).where(eq(issueThreadInteractions.id, f.question.id));
    expect(await gate(f)).toEqual({ kind: "interaction", id: f.question.id });
    expect((await readTaskQuestionContext(db, f)).questions[0].historical).toBe(false);
  });

  it.each([false, true])("expires questions on cancellation and rejects answers with stale task state (historical=%s)", async historical => {
    const f = await fixture();
    if (historical) await message(f);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.issueId));
    const service = issueThreadInteractionService(db);
    await expect(service.answerQuestions({ id: f.issueId, companyId: f.companyId, status: "in_progress" },
      f.question.id, { answers: [{ questionId: "configuration", optionIds: ["configured"] }] },
      { userId: "board-user" })).rejects.toMatchObject({ status: 409, details: { code: "interaction_issue_closed" } });
    expect(await service.expirePendingInteractionsForTerminalIssue({ id: f.issueId, companyId: f.companyId, status: "cancelled" }))
      .toEqual([expect.objectContaining({ id: f.question.id, status: "expired" })]);
  });

  it("keeps current questions and governed confirmations closed on completion", async () => {
    const f = await fixture();
    const [confirmation] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve publication?",
        target: { type: "custom", key: "publish" }, supersedeOnUserComment: false, rejectRequiresReason: false } }).returning();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    const service = issueThreadInteractionService(db);
    await expect(service.answerQuestions({ id: f.issueId, companyId: f.companyId, status: "in_progress" },
      f.question.id, { answers: [{ questionId: "configuration", optionIds: ["configured"] }] },
      { userId: "board-user" })).rejects.toMatchObject({ status: 409, details: { code: "interaction_issue_closed" } });
    expect(await service.expirePendingInteractionsForTerminalIssue({ id: f.issueId, companyId: f.companyId, status: "done" }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: f.question.id, status: "expired" }),
        expect.objectContaining({ id: confirmation.id, status: "expired" }),
      ]));
  });

  it("keeps Agent Chat's previous-turn exception aligned in context and completion feedback", async () => {
    const f = await fixture(true);
    await db.update(issueThreadInteractions).set({ sourceRunId: null }).where(eq(issueThreadInteractions.id, f.question.id));
    expect(await gate(f)).toBeNull();
    expect(await nativeCompletionFeedback(db, f.runId, done)).not.toContain("current question remains unanswered");
    expect((await readTaskQuestionContext(db, f)).questions[0].historical).toBe(true);
  });
});
