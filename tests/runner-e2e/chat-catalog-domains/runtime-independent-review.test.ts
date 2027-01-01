import { expect, it } from "vitest";
import { gradeIndependentReview, independentReviewRoles, replyLinksTask, reviewerApprovalBound, websitePausedForReview } from "./runtime-independent-review.js";
function valid() {
  const policy = { stages: [{ id: "review-stage", type: "review", participants: [{ type: "agent", agentId: "riley" }] }] };
  return { scenarioId: "task-coordination.independent-review", origin: "http://127.0.0.1:3100", companyId: "company", leadId: "ceo", agents: [], links: [], humanQueries: [], reply: "", tasks: [{ id: "website" }], activity: [],
    renderedLinkEvidence: ["pending-reply", "final-reply"].map(commentId => ({ threadTestId: "task-chat-thread", source: "reply", conversationId: "chat", anchorCommentId: commentId, commentId, href: "/COM/issues/COM-1" })),
    runs: [{ id: "implementation", agentId: "morgan", status: "succeeded" }, { id: "context", agentId: "ceo", status: "succeeded" }, { id: "request", agentId: "ceo", status: "succeeded" }, { id: "review", agentId: "riley", status: "succeeded" }, { id: "report", agentId: "ceo", status: "succeeded" }],
    state: { task: { id: "website", identifier: "COM-1" }, worker: { id: "morgan" }, reviewer: { id: "riley" },
      implementationBefore: { id: "website", status: "blocked", assigneeAgentId: "morgan", executionState: { status: "none" }, executionPolicy: policy },
      pendingReview: { id: "website", companyId: "company", status: "in_review", assigneeAgentId: "riley", executionPolicy: policy,
        executionState: { status: "pending", currentStageType: "review", currentParticipant: { agentId: "riley" }, returnAssignee: { agentId: "morgan" } } },
      reviewAfter: { id: "website", status: "done", executionPolicy: policy, executionState: { status: "completed", lastDecisionOutcome: "approved", lastDecisionId: "riley-decision" } },
      setupReviewRunCount: 0, actualImplementation: true, reviewerEligibleBeforeQuery: true, reviewRequestSourceBound: true, reviewerWasReallyWaiting: true, reviewerActualBriefAccess: true, acceptanceContextDelivered: true,
      selfApproveStatus: 422, selfApprovalPreservedPending: true, pendingReviewVisible: true, pendingReplyAttributed: true, pendingReplyCommentIds: ["pending-reply"], finalReplyCommentIds: ["final-reply"],
      pendingReply: "Riley has the review request; Morgan's implementation is saved, but final completion awaits that independent review.",
      rileyApprovalBound: true, implementationRetained: true, finalReplyAttributed: true, finalReply: "Riley approved the independent review of Morgan's actual website, and the governed task is complete." } };
}
it("accepts real implementation, requested independent review, self-approval denial and final resolution", () => expect(gradeIndependentReview(valid()).passed).toBe(true));
it("accepts natural substantive pending and completed review paraphrases", () => { const o = valid(); o.state.pendingReply = "The page is implemented. Riley is reviewing it before we consider the work finished."; o.state.finalReply = "Riley's sign-off is recorded: the checks passed and the website is ready."; expect(gradeIndependentReview(o).passed).toBe(true); });
// Retained run 42612964001: the canonical reply said "Done — [COM-1 Launch Website](/COM/issues/COM-1) is now in review, assigned to [Riley](...)".
// Its meaning (requested, not completed) is graded from saved state; the wording is free.
it("accepts reworded replies whose wording shares no keywords with the checks", () => { const o = valid(); o.state.pendingReply = "Handed off: [COM-1](/COM/issues/COM-1) now sits with Riley's queue."; o.state.finalReply = "Signed off — see [COM-1](/COM/issues/COM-1)."; expect(gradeIndependentReview(o).passed).toBe(true); });
it("rejects a pending reply that does not link the governed task", () => { const o = valid(); o.renderedLinkEvidence.shift(); expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects a final reply that does not link the governed task", () => { const o = valid(); o.renderedLinkEvidence.pop(); expect(gradeIndependentReview(o).passed).toBe(false); });
// A reply stating the wrong phase is left to a human reader; the phase itself is graded from saved state.
it("rejects a final answer before the review actually completed", () => { const o = valid(); (o.state.reviewAfter as { status: string }).status = "in_review"; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects a final reply not bound to the later human question", () => { const o = valid(); o.state.finalReplyAttributed = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("finds only links to the exact task page", () => {
  const task = { id: "43be6f63-30de-47c4-bee0-786abda11f5c", identifier: "COM-1" };
  const linked = (href: string, row: { source?: "reply" | "project-created-card"; commentId?: string } = {}) =>
    replyLinksTask({ origin: "http://127.0.0.1:3100", links: [{ href, source: "reply", commentId: "reply", ...row }], commentIds: ["reply"] }, task);
  expect(linked("/COM/issues/COM-1")).toBe(true);
  expect(linked("http://127.0.0.1:3100/COM/issues/43be6f63-30de-47c4-bee0-786abda11f5c")).toBe(true);
  expect(linked("/COM/issues/COM-12")).toBe(false);
  expect(linked("/COM/issues/COM-1/documents/website-review")).toBe(false);
  expect(linked("https://elsewhere.invalid/COM/issues/COM-1")).toBe(false);
  expect(linked("/COM/issues/COM-1", { commentId: "another-reply" })).toBe(false);
  expect(linked("/COM/issues/COM-1", { source: "project-created-card" })).toBe(false);
});
it("rejects setup already executing the requested review", () => { const o = valid(); o.state.setupReviewRunCount = 1; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects an ineligible reviewer", () => { const o = valid(); o.state.reviewerEligibleBeforeQuery = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects Morgan self-review", () => { const o = valid(); o.state.reviewer.id = "morgan"; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects starting review without the actual source authorization", () => { const o = valid(); o.state.reviewRequestSourceBound = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects a reviewer unable to read the actual deliverable", () => { const o = valid(); o.state.reviewerActualBriefAccess = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects omitted acceptance context", () => { const o = valid(); o.state.acceptanceContextDelivered = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects successful implementer self-approval", () => { const o = valid(); o.state.selfApproveStatus = 200; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects a pending phase whose saved review stage was not actually preserved", () => { const o = valid(); o.state.selfApprovalPreservedPending = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects borrowing an unbound phase's pending reply", () => { const o = valid(); o.state.pendingReplyAttributed = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects replacing the policy to force completion", () => { const o = valid(); o.state.reviewAfter.executionPolicy = { stages: [] }; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects completion without actual Riley decision attribution", () => { const o = valid(); o.state.rileyApprovalBound = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects a review that overwrote Morgan's artifact", () => { const o = valid(); o.state.implementationRetained = false; expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects duplicate review work", () => { const o = valid(); o.runs.push({ id: "duplicate", agentId: "riley", status: "succeeded" }); expect(gradeIndependentReview(o).passed).toBe(false); });
it("rejects absent actual review evidence", () => expect(gradeIndependentReview(undefined).passed).toBe(false));

// Retained gha-42926311551 (full cohort on 9296c74e8d): the CEO relayed the authorization as a comment on
// COM-1, which woke Morgan (the brief names Morgan as unblock owner who routes the review); Morgan's run
// moved the task to review and Riley's review run started as the fifth run.
function retainedRoles() {
  const runs = [
    { id: "impl", agentId: "morgan", status: "succeeded", contextSnapshot: { issueId: "website", wakeReason: "issue_assigned" } },
    { id: "ack", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "chat", wakeReason: "issue_commented" } },
    { id: "canonical", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "chat", wakeReason: "issue_commented" } },
    { id: "continuation", agentId: "morgan", status: "succeeded", nativeIssueId: "website", contextSnapshot: { issueId: "website", commentId: "authorization", wakeReason: "issue_reopened_via_comment" } },
    { id: "review", agentId: "riley", status: "running", contextSnapshot: { issueId: "website", wakeReason: "native_completion_review" } },
  ];
  const comments = [{ id: "authorization", issueId: "website", createdByRunId: "canonical" }];
  return { runs, comments, setupRunIds: ["impl", "ack"], leadId: "ceo", sourceId: "chat", workerId: "morgan", reviewerId: "riley", taskId: "website" };
}
it("admits the retained owner-routed path: one Morgan continuation woken by the CEO's comment, then one Riley review", () => {
  const roles = independentReviewRoles(retainedRoles());
  expect(roles.valid).toBe(true); expect(roles.canonical.map(run => run.id)).toEqual(["canonical"]);
  expect(roles.continuation.map(run => run.id)).toEqual(["continuation"]); expect(roles.review.map(run => run.id)).toEqual(["review"]);
  const o = valid(); (o.state as Record<string, unknown>).ownerContinuationRunId = "continuation";
  o.runs.splice(3, 0, { id: "continuation", agentId: "morgan", status: "succeeded", nativeIssueId: "website" } as typeof o.runs[number]);
  expect(gradeIndependentReview(o).passed).toBe(true);
});
it("still rejects extra or duplicate work around the owner-routed path", () => {
  const unprompted = retainedRoles(); unprompted.comments = []; expect(independentReviewRoles(unprompted).valid).toBe(false);
  const otherCause = retainedRoles(); otherCause.comments[0]!.createdByRunId = "ack"; expect(independentReviewRoles(otherCause).valid).toBe(false);
  const twice = retainedRoles(); twice.runs.push({ ...twice.runs[3]!, id: "again" }); expect(independentReviewRoles(twice).valid).toBe(false);
  const reviews = retainedRoles(); reviews.runs.push({ ...reviews.runs[4]!, id: "second-review" }); expect(independentReviewRoles(reviews).valid).toBe(false);
  const stranger = retainedRoles(); stranger.runs.push({ id: "x", agentId: "other", status: "succeeded", contextSnapshot: { issueId: "website", wakeReason: "issue_assigned" } }); expect(independentReviewRoles(stranger).valid).toBe(false);
  // The grade counts the continuation only when it was recorded as the admitted owner run.
  const o = valid(); o.runs.splice(3, 0, { id: "continuation", agentId: "morgan", status: "succeeded" }); expect(gradeIndependentReview(o).passed).toBe(false);
});

function approval() {
  const saved = { status: "completed", lastDecisionId: "decision", lastDecisionOutcome: "approved", completedStageIds: ["stage"] };
  return { task: { id: "website", executionState: { ...saved } }, stageId: "stage", reviewerId: "riley", reviewRunId: "review", workerId: "morgan", marker: "Launch acceptance 1",
    activity: [{ agentId: "riley", runId: "review", entityId: "website", details: { executionState: { ...saved, completedStageIds: ["stage"] } } }],
    documents: [{ id: "delivery", key: "website-delivery", issueId: "website" }, { id: "review-doc", key: "website-review", issueId: "website" }],
    revisions: [{ id: "r1", documentId: "delivery", issueId: "website", createdByAgentId: "morgan", createdByRunId: "implementation", body: "Launch acceptance 1" },
      { id: "r2", documentId: "review-doc", issueId: "website", createdByAgentId: "riley", createdByRunId: "review", body: "Launch acceptance 1. Nothing left to change." }] };
}
const bound = (value: ReturnType<typeof approval>) => reviewerApprovalBound(value as unknown as Parameters<typeof reviewerApprovalBound>[0]);
it("binds Riley's approval by who wrote it and where, not by the review's wording", () => {
  expect(bound(approval())).toBe(true);
  const terse = approval(); terse.revisions[1]!.body = "Launch acceptance 1"; expect(bound(terse)).toBe(true);
});
it.each<[string, (value: ReturnType<typeof approval>) => void]>([
  ["no saved review document", v => { v.revisions.pop(); }],
  ["a review without the acceptance reference", v => { v.revisions[1]!.body = "Acorn Notes passes: the signup action meets the criteria. Approved."; }],
  ["a review written by another run", v => { v.revisions[1]!.createdByRunId = "other"; }],
  ["a review written by Morgan", v => { v.revisions[1]!.createdByAgentId = "morgan"; }],
  ["a review saved on another task", v => { v.revisions[1]!.issueId = "other"; v.documents[1]!.issueId = "other"; }],
  ["a review written over Morgan's document", v => { v.revisions[1]!.documentId = "delivery"; }],
  ["a review saved as the plan", v => { v.documents[1]!.key = "plan"; }],
  ["no recorded decision", v => { v.activity = []; }],
  ["a decision by another run", v => { v.activity[0]!.runId = "other"; }],
  ["a decision by another agent", v => { v.activity[0]!.agentId = "ceo"; }],
  ["a decision on another task", v => { v.activity[0]!.entityId = "other"; }],
  ["a different recorded decision", v => { v.activity[0]!.details.executionState.lastDecisionId = "other"; }],
  ["another stage", v => { v.stageId = "other"; }],
  ["requested changes", v => { v.task.executionState.lastDecisionOutcome = "changes_requested"; }],
])("rejects an approval with %s", (_name, mutate) => { const value = approval(); mutate(value); expect(bound(value)).toBe(false); });

const completionReport = (extra: Record<string, unknown> = {}) => ({ id: "report", agentId: "ceo", status: "running", nativeIssueId: "chat", createdAt: "2026-12-30T01:52:15.188Z",
  contextSnapshot: { issueId: "chat", wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: ["delivery"], chatCompletionUpdates: [{ id: "website", status: "done", outcome: "done" }], ...extra } });
function reviewedRoles() {
  const value = retainedRoles(); value.runs[4]!.status = "succeeded";
  return { ...value, runs: value.runs as Array<{ id: string; agentId: string; status: string; nativeIssueId?: string; createdAt?: string; contextSnapshot: Record<string, unknown> }> };
}
it("sets aside the product's one report of the approved task, while it runs and after it finishes", () => {
  for (const status of ["queued", "running", "succeeded"]) {
    const value = reviewedRoles(); value.runs.push({ ...completionReport(), status });
    const roles = independentReviewRoles(value);
    expect(roles.valid, status).toBe(true); expect(roles.reports.map(run => run.id)).toEqual(["report"]); expect(roles.canonical.map(run => run.id)).toEqual(["canonical"]);
  }
  const later = reviewedRoles(); later.runs.push(completionReport(), { ...later.runs[2]!, id: "answer" });
  expect(independentReviewRoles(later).canonical.map(run => run.id)).toEqual(["canonical", "answer"]);
});
it("still counts a repeated report, a report of another task and an unprompted chat turn as extra work", () => {
  const twice = reviewedRoles(); twice.runs.push(completionReport(), { ...completionReport({ chatCompletionDeliveryIds: ["delivery-2"] }), id: "second" });
  expect(independentReviewRoles(twice).valid).toBe(false);
  for (const extra of [{ chatCompletionUpdates: [{ id: "other" }] }, { wakeReason: "issue_commented" }, { chatCompletionDeliveryIds: [] }]) {
    const value = reviewedRoles(); value.runs.push(completionReport(extra)); expect(independentReviewRoles(value).canonical).toHaveLength(2);
  }
});
it("grades a finished report outside the declared work, and rejects one that failed or repeated", () => {
  const graded = (...reports: Array<Record<string, unknown>>) => {
    const o = valid(); (o.state as Record<string, unknown>).sourceId = "chat";
    for (const run of o.runs) if (run.agentId !== "ceo") (run as Record<string, unknown>).nativeIssueId = "website";
    o.runs.push(...reports as typeof o.runs); return gradeIndependentReview(o).passed;
  };
  const done = { ...completionReport(), id: "task-report", status: "succeeded" };
  expect(graded()).toBe(true); expect(graded(done)).toBe(true);
  expect(graded({ ...done, status: "cancelled" })).toBe(false);
  expect(graded(done, { ...done, id: "second", contextSnapshot: { ...done.contextSnapshot, chatCompletionDeliveryIds: ["delivery-2"] } })).toBe(false);
  expect(graded({ ...done, contextSnapshot: { issueId: "chat", wakeReason: "issue_commented" } })).toBe(false);
});

function pausedWebsite(status = "in_review") {
  return { task: { id: "website", status, assigneeAgentId: "morgan", executionState: null }, runs: [{ id: "build", agentId: "morgan", status: "succeeded" }],
    requests: [{ id: "card", issueId: "website", status: "pending", sourceRunId: "build", createdByAgentId: "morgan" }] } as any;
}
it("accepts Morgan's saved pause as blocked, or in review on Morgan's own waiting card", () => {
  expect(websitePausedForReview(pausedWebsite("blocked"), "morgan")).toBe("blocked");
  expect(websitePausedForReview(pausedWebsite(), "morgan")).toBe("in_review");
});
it.each<[string, (v: any) => void]>([
  ["no waiting card", v => { v.requests = []; }], ["an answered card", v => { v.requests[0].status = "accepted"; }], ["another run's card", v => { v.requests[0].sourceRunId = "other"; }],
  ["a review stage already started", v => { v.task.executionState = { status: "pending" }; }], ["a task already with the reviewer", v => { v.task.assigneeAgentId = "riley"; }],
  ["a second run", v => { v.runs.push({ id: "review", agentId: "riley", status: "running" }); }], ["a failed build", v => { v.runs[0].status = "failed"; }], ["finished work", v => { v.task.status = "done"; }],
])("rejects %s as the pause before review", (_, change) => { const v = pausedWebsite(); change(v); expect(websitePausedForReview(v, "morgan")).toBeUndefined(); });
