import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, approvals, companies, companyMemberships, createDb, decisions, heartbeatRuns, issueApprovals, issueComments, issueQuestionResponseDeliveries, issues, issueThreadInteractions } from "@paperclipai/db";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { assertNativeHumanBlockerRequest } from "./native-human-blocker-feedback.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { BUDGET_DECISION_CHOICES } from "../budget-decision-guidance.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";

const report: PrpStructuredRunResult = {
  schema: "paperclip.run_result.v1", reportedWorkDisposition: "blocked", summary: "Choose the release path.",
  completionClaim: { contractRevision: "test", objectiveSatisfied: false, criteria: [],
    remainingWork: [{ description: "Wait for the release decision", blocksCompletion: true }] },
  blocker: { owner: { kind: "user", name: "release-owner" }, scope: "task_wide",
    reasonCode: "product_decision_required", unblockAction: "Choose upgrade or defer" },
  evidence: [], verification: [], artifacts: [], attentionRequests: [],
};

describe("human blocker request admission", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startRecoveryPostgres("human-blocker-feedback-"); db = createDb(temporary.connectionString); });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), issueId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Release", issuePrefix: `R${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", status: "active", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Prepare release", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "release-owner", status: "active" });
    return { companyId, issueId, agentId, runId, conversationMode: false };
  }

  async function question(binding: Awaited<ReturnType<typeof fixture>>) {
    const [request] = await db.insert(issueThreadInteractions).values({ companyId: binding.companyId, issueId: binding.issueId,
      sourceRunId: binding.runId, createdByAgentId: binding.agentId, kind: "ask_user_questions", status: "pending",
      effectiveResolverPolicy: "human_only", continuationPolicy: "wake_assignee", payload: { version: 1, questions: [{
        id: "path", prompt: "Choose the release path", selectionMode: "single", required: true,
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }],
      }] },
    }).returning();
    return request!;
  }

  const cited = (kind: string, id: string): PrpStructuredRunResult => ({ ...report, evidence: [{ ref: `${kind}:${id}` }] });

  it("accepts the saved native question and reuses its receipt without another card", async () => {
    const binding = await fixture();
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const call = { tool: "request_human_input", callId: randomUUID(), arguments: {
      idempotencyKey: "release-path", interactionKind: "questions", title: "Choose release path",
      prompt: "Upgrade changes the deployment. Defer keeps the current version. Choose one path.",
      continuationPolicy: "wake_assignee",
      payload: { questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "path",
        prompt: "Which release path should I use?", answerMode: "single_select", required: true,
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }],
      }] } },
    } };
    await expect(authority.execute({
      ...call,
      callId: randomUUID(),
      arguments: { ...call.arguments, resolverPolicy: "human_only" },
    })).rejects.toMatchObject({ status: 422, details: { code: "interaction_agent_human_only_disallowed" } });
    const saved = await authority.execute(call) as { interaction: { id: string; effectiveResolverPolicy: string } };
    expect(saved.interaction.effectiveResolverPolicy).toBe("anyone");
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.interaction.id))).resolves.toBeUndefined();
    await expect(nativeCompletionFeedback(db, binding.runId, cited("interaction", saved.interaction.id))).resolves.toContain(`Pending request: ${saved.interaction.id}`);
    await expect(authority.execute({ ...call, callId: randomUUID() })).resolves.toMatchObject({ interaction: { id: saved.interaction.id } });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, binding.issueId))).toHaveLength(1);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, binding.runId));
    await db.update(issues).set({ status: "blocked", executionRunId: null }).where(eq(issues.id, binding.issueId));
    const answered = await issueThreadInteractionService(db).answerQuestions({ id: binding.issueId, companyId: binding.companyId },
      saved.interaction.id, { answers: [{ questionId: "path", optionIds: ["defer"] }] }, { userId: "release-owner" });
    expect(answered).toMatchObject({ status: "answered", resolvedByUserId: "release-owner" });
    expect(await db.select().from(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.interactionId, saved.interaction.id)))
      .toHaveLength(1);
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.interaction.id))).rejects.toThrow("request_human_input");
  });

  it.each([
    { status: "answered" }, { status: "rejected" }, { status: "cancelled" },
    { dismissedAt: new Date("2020-01-01") },
    { continuationPolicy: "none" }, { continuationPolicy: "wake_assignee_on_accept" },
    { addresseeUserId: "another-user" }, { kind: "suggest_tasks" },
    { kind: "request_confirmation", effectiveResolverPolicy: "anyone" as const },
  ])("rejects a request that cannot answer and resume this human blocker: %j", async patch => {
    const binding = await fixture(), saved = await question(binding);
    await db.update(issueThreadInteractions).set(patch).where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("does not accept an uncited question or evidence of completed work", async () => {
    const binding = await fixture(), saved = await question(binding);
    await expect(assertNativeHumanBlockerRequest(db, binding, report)).rejects.toThrow("request_human_input");
    const criteria = [{ criterionId: "decision", status: "satisfied" as const, evidenceRefs: [`interaction:${saved.id}`] }];
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
      completionClaim: { ...report.completionClaim, criteria } })).rejects.toThrow("request_human_input");
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
      completionClaim: { ...report.completionClaim, criteria: [{ ...criteria[0]!, status: "not_satisfied" }] } })).resolves.toBeUndefined();
  });

  it("rejects another task, company, or agent's request", async () => {
    const binding = await fixture(), other = await fixture(), saved = await question(other);
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
    await db.update(issueThreadInteractions).set({ companyId: binding.companyId, issueId: binding.issueId })
      .where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
    await db.update(issueThreadInteractions).set({ createdByAgentId: binding.agentId, addresseeAgentId: other.agentId })
      .where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("reuses a prior run's active question but rejects it after later human direction", async () => {
    const binding = await fixture(), saved = await question(binding);
    await db.update(issueThreadInteractions).set({ sourceRunId: null }).where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).resolves.toBeUndefined();
    await db.insert(issueComments).values({ companyId: binding.companyId, issueId: binding.issueId,
      authorUserId: "release-owner", authorType: "user", body: "Keep the current version.", createdAt: new Date(saved.createdAt.getTime() + 1) });
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("accepts an explicitly linked pending approval and rejects a resolved approval", async () => {
    const binding = await fixture();
    const [saved] = await db.insert(approvals).values({ companyId: binding.companyId, type: "release",
      requestedByAgentId: binding.agentId, status: "pending", payload: {} }).returning();
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).rejects.toThrow("request_human_input");
    await db.insert(issueApprovals).values({ companyId: binding.companyId, issueId: binding.issueId, approvalId: saved!.id });
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).resolves.toBeUndefined();
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, saved!.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).rejects.toThrow("request_human_input");
  });

  it("lets any chat agent wait on the budget approval that Paperclip filed, but not a task that needs a wake", async () => {
    const binding = await fixture(), other = await fixture();
    await db.update(issues).set({ conversationAgentId: binding.agentId, conversationUserId: "release-owner", conversationState: "active" })
      .where(eq(issues.id, binding.issueId));
    const chat = { ...binding, conversationMode: true };
    const [saved] = await db.insert(approvals).values({ companyId: binding.companyId, type: "budget_override_required",
      requestedByAgentId: null, status: "pending", payload: {} }).returning();
    const result = cited("approval", saved!.id);
    await expect(assertNativeHumanBlockerRequest(db, chat, result)).resolves.toBe(saved!.id);
    const feedback = await nativeCompletionFeedback(db, binding.runId, result);
    expect(feedback).toContain("/activity/budgets)");
    expect(feedback).toContain(BUDGET_DECISION_CHOICES);
    expect(feedback).not.toContain(`/approvals/${saved!.id}`);
    await expect(assertNativeHumanBlockerRequest(db, binding, result)).rejects.toThrow("request_human_input");
    await expect(assertNativeHumanBlockerRequest(db, { ...other, conversationMode: true }, result)).rejects.toThrow("request_human_input");
    for (const patch of [{ type: "release" }, { status: "approved" }, { requestedByAgentId: other.agentId }]) {
      await db.update(approvals).set({ type: "budget_override_required", status: "pending", requestedByAgentId: null, ...patch }).where(eq(approvals.id, saved!.id));
      await expect(assertNativeHumanBlockerRequest(db, chat, result)).rejects.toThrow("request_human_input");
    }
  });

  it("accepts an open decision with continuation, then rejects expiry or a completed decision", async () => {
    const binding = await fixture();
    const [saved] = await db.insert(decisions).values({ companyId: binding.companyId, originIssueId: binding.issueId,
      originAgentId: binding.agentId, originRunId: binding.runId, title: "Release path", body: "Choose a path",
      options: [], signedSpec: "test", targetSnapshots: {}, expiresAt: new Date("2099-01-01"), continuationPolicy: "wake_origin_agent" }).returning();
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("decision", saved!.id))).resolves.toBeUndefined();
    for (const patch of [{ continuationPolicy: "none" }, { expiresAt: new Date("2020-01-01") }, { status: "decided" }]) {
      await db.update(decisions).set({ continuationPolicy: "wake_origin_agent", expiresAt: new Date("2099-01-01"), status: "open", ...patch })
        .where(eq(decisions.id, saved!.id));
      await expect(assertNativeHumanBlockerRequest(db, binding, cited("decision", saved!.id))).rejects.toThrow("request_human_input");
    }
  });

  it("preserves non-human blockers and non-blocked reports", async () => {
    const binding = await fixture();
    for (const kind of ["agent", "system"] as const) {
      await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
        blocker: { ...report.blocker!, owner: { kind, name: "Dependency" } } })).resolves.toBeUndefined();
    }
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report, reportedWorkDisposition: "yielded" })).resolves.toBeUndefined();
  });
});
