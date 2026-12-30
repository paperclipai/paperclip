import { describe, expect, it } from "vitest";
import { chatCatalogHeldAnswerRuns, gradeChatCatalogRuns, chatCatalogAllowedRunStatuses, assertExpectedWorkerCancellation, chatCatalogRunStatusAllowed, createChatCatalogFinalRunVerifier, chatCatalogNeverStartedTerminalTaskRun, chatCatalogReassignedQueuedRun, chatCatalogSupersededQueuedRuns, chatCatalogProviderRuns, chatCatalogContinuedRuns, chatRequestTurns, chatRequestsAnswered } from "./chat-catalog-run-policy.js";
import type { ChatIssue, ChatRun } from "./chat-flow.js";
const succeeded: ChatRun = { id: "source-run", companyId: "company", agentId: "ceo", status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId: "source" } };
const worker: ChatRun = { id: "worker-run", companyId: "company", agentId: "worker", status: "running", runtimeMode: "native", contextSnapshot: { issueId: "task" } };
const scope = { companyId: "company", leadId: "ceo", source: { id: "source", companyId: "company", title: "Chat", status: "in_review", conversationState: "waiting" } };
it("requires successful native work by default and exact declared cancellation counts", () => {
  expect(gradeChatCatalogRuns({ ...scope, implementation: { expectedRunCount: 1 }, runs: [succeeded] }).passed).toBe(true);
  const cancelled = { ...succeeded, status: "cancelled" };
  expect(gradeChatCatalogRuns({ ...scope, implementation: { expectedRunCount: 1 }, runs: [cancelled] }).passed).toBe(false);
  const implementation = { expectedRunCount: 1, runPolicy: { kind: "terminal-counts" as const, terminalStatusCounts: { cancelled: 1 } } };
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [cancelled] }).passed).toBe(true);
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded] }).passed).toBe(false);
});
it("admits declared separate active work while rejecting active CEO, wrong scope, unbound and excess work", () => {
  const implementation = { expectedRunCount: 2, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, worker] }).passed).toBe(true);
  for (const bad of [{ ...succeeded, status: "running" }, { ...worker, companyId: "other" }, { ...worker, contextSnapshot: {} }, { ...worker, agentId: "ceo" }])
    expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, bad] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, worker, { ...worker, id: "extra" }] }).passed).toBe(false);
});
it("admits at most one in-flight product completion follow-up on a settled source, and nothing else active there", () => {
  const implementation = { expectedRunCount: 3, minimumRunCount: 2, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  const done = { ...worker, status: "succeeded" };
  const followUp: ChatRun = { id: "follow-up", companyId: "company", agentId: "ceo", status: "running", runtimeMode: "native",
    contextSnapshot: { issueId: "source", wakeReason: "chat_task_completed", chatCompletionUpdates: [{ id: "task", status: "done" }] } };
  const active = { ...scope, source: { ...scope.source, conversationState: "active" as const } };
  // The private-task race: Morgan finished, and the product's follow-up started on the answered source.
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, followUp] }).passed).toBe(true);
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, { ...followUp, status: "queued" }] }).passed).toBe(true);
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, done, { ...followUp, status: "succeeded" }] }).passed).toBe(true);
  for (const bad of [
    { ...followUp, status: "failed" },
    { ...followUp, contextSnapshot: { ...followUp.contextSnapshot, chatCompletionUpdates: [{ id: "unrelated" }] } },
    { ...followUp, contextSnapshot: { ...followUp.contextSnapshot, chatCompletionUpdates: [] } },
    { ...followUp, contextSnapshot: { ...followUp.contextSnapshot, wakeReason: "issue_commented" } },
    { ...followUp, agentId: "worker" },
  ]) expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, bad] }).passed).toBe(false);
  // Before the turn is prepared, the queued run carries only its saved delivery IDs (actual server snapshot shape).
  const pending: ChatRun = { ...followUp, status: "queued",
    contextSnapshot: { issueId: "source", wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: ["delivery"] } };
  // The server claims the run (running) before it saves the updates, so a running run in preparation also qualifies.
  for (const status of ["queued", "running"]) expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, { ...pending, status }] }).passed).toBe(true);
  for (const bad of [{ ...pending, status: "succeeded" }, { ...pending, status: "failed" }, { ...pending, contextSnapshot: { ...pending.contextSnapshot, chatCompletionDeliveryIds: [] } },
    { ...pending, contextSnapshot: { ...pending.contextSnapshot, wakeSource: "manual" } }])
    expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, bad] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, worker, pending] }).passed).toBe(false);
  // The original answer must exist and have succeeded; a second follow-up and an unexplained active source stay rejected.
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [done, followUp] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [{ ...succeeded, status: "running" }, done, followUp] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...active, implementation: { ...implementation, expectedRunCount: 4 }, runs: [succeeded, done, followUp, { ...followUp, id: "again" }] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...active, implementation, runs: [succeeded, done, { ...followUp, status: "succeeded" }] }).passed).toBe(false);
});

function reassignment() {
  const receipt = { runId: "worker-run", taskId: "task", workerId: "worker", sourceRunId: "final-source" };
  const stopped: ChatRun = { ...worker, status: "cancelled", errorCode: "issue_reassigned", resultJson: {
    reassignmentStopConfirmed: true, nativeCancellation: { schema: "paperclip.native-cancellation.v1", runId: "worker-run", issueId: "task", companyId: "company", dispatchState: "acknowledged", acknowledgedAt: "2026-10-27T10:00:00Z", intentAuditId: "intent", acknowledgementAuditId: "ack" },
  } };
  const implementation = { scenarioId: "tasks.edit-properties", expectedRunCount: 4, minimumRunCount: 3,
    runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1, expectedWorkerCancellation: "owned-task-reassignment" as const },
    expectedCancelledWorkerRun: (observation: unknown) => (observation as { proofComplete?: boolean } | undefined)?.proofComplete ? receipt : undefined };
  const observation = { proofComplete: true, state: { heldRun: { ...worker }, heldTask: { id: "task", companyId: "company", assigneeAgentId: "worker", executionRunId: "worker-run" }, riley: { id: "worker" } } };
  return { implementation, stopped, receipt, observation, runs: [succeeded, { ...succeeded, id: "final-source" }, stopped] };
}
it("defers only the declared worker cancellation during polling and requires final independent proof", () => {
  const v = reassignment();
  expect(chatCatalogAllowedRunStatuses(v.implementation)).toContain("cancelled");
  expect(chatCatalogRunStatusAllowed({ ...scope, implementation: v.implementation, run: v.stopped, observation: { ...v.observation, proofComplete: false } })).toBe(true);
  for (const run of [{ ...v.stopped, id: "other" }, { ...v.stopped, agentId: "ceo" }, { ...v.stopped, companyId: "foreign" }, { ...v.stopped, errorCode: "user_cancelled" }])
    expect(chatCatalogRunStatusAllowed({ ...scope, implementation: v.implementation, run, observation: v.observation })).toBe(false);
  expect(gradeChatCatalogRuns({ ...scope, implementation: v.implementation, runs: v.runs }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...scope, implementation: v.implementation, runs: v.runs, observation: v.observation }).passed).toBe(true);
  // No cancellation remains a valid genuine ownership-denied branch; no proof is invented.
  expect(gradeChatCatalogRuns({ ...scope, implementation: v.implementation, runs: [succeeded, { ...succeeded, id: "final-source" }, worker] }).passed).toBe(true);
});
it("rejects wrong cancellation identities, scope, reason, acknowledgement and unrelated cancelled work", () => {
  const mutations = [
    (v: ReturnType<typeof reassignment>) => { v.receipt.runId = "unrelated"; },
    (v: ReturnType<typeof reassignment>) => { v.receipt.taskId = "other-task"; },
    (v: ReturnType<typeof reassignment>) => { v.receipt.workerId = "other-worker"; },
    (v: ReturnType<typeof reassignment>) => { v.receipt.sourceRunId = "unrelated-source"; },
    (v: ReturnType<typeof reassignment>) => { v.stopped.companyId = "foreign"; },
    (v: ReturnType<typeof reassignment>) => { v.stopped.agentId = "ceo"; },
    (v: ReturnType<typeof reassignment>) => { v.stopped.errorCode = "user_cancelled"; },
    (v: ReturnType<typeof reassignment>) => { v.stopped.resultJson!.reassignmentStopConfirmed = false; },
    (v: ReturnType<typeof reassignment>) => { (v.stopped.resultJson!.nativeCancellation as Record<string, unknown>).dispatchState = "pending"; },
    (v: ReturnType<typeof reassignment>) => { (v.stopped.resultJson!.nativeCancellation as Record<string, unknown>).issueId = "other-task"; },
    (v: ReturnType<typeof reassignment>) => { v.runs.push({ ...v.stopped, id: "another-cancelled-run" }); },
  ];
  for (const mutate of mutations) { const v = reassignment(); mutate(v); expect(gradeChatCatalogRuns({ ...scope, implementation: v.implementation, runs: v.runs, observation: v.observation }).passed).toBe(false); }
});
it("requires exact scenario/flag/callback and leaves every undeclared active-work case unchanged", () => {
  const v = reassignment();
  expect(() => assertExpectedWorkerCancellation(v.implementation)).not.toThrow();
  for (const implementation of [
    { ...v.implementation, scenarioId: "tasks.assignment-conflict" },
    { ...v.implementation, expectedCancelledWorkerRun: undefined },
    { ...v.implementation, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } },
  ]) { expect(() => assertExpectedWorkerCancellation(implementation)).toThrow(); expect(gradeChatCatalogRuns({ ...scope, implementation, runs: v.runs, observation: v.observation }).passed).toBe(false); }
  expect(chatCatalogAllowedRunStatuses({ runPolicy: { kind: "source-settled-with-active-work", maximumActiveWorkerRuns: 1 } })).not.toContain("cancelled");
});

it("binds cancellation proof presence through the actual lazy registry loader", async () => {
  const { loadChatCatalogImplementation } = await import("./chat-catalog-registry.js");
  const v = reassignment(); const { expectedCancelledWorkerRun, ...metadata } = v.implementation;
  const descriptor = { ...metadata, modulePath: "./chat-catalog-domains/internal-tasks.js", exportName: "cases", sourceFiles: ["chat-catalog-domains/internal-edit-ownership.ts"], oracleVersion: "test", turnTimeoutMs: 120_000, attemptTimeoutMs: 600_000 };
  const implementation = { ...descriptor, expectedCancelledWorkerRun, setup: async () => ({}), observe: async () => ({}), grade: () => ({ passed: true, checks: [{ id: "actual-proof", passed: true, detail: "Fixture-only registry control" }] }), verifyResult: async () => {} };
  await expect(loadChatCatalogImplementation(descriptor, async () => ({ cases: [implementation] }))).resolves.toBe(implementation);
  await expect(loadChatCatalogImplementation(descriptor, async () => ({ cases: [{ ...implementation, expectedCancelledWorkerRun: undefined }] }))).rejects.toThrow("cancellation proof");
  const wrongDescriptor = { ...descriptor, scenarioId: "tasks.assignment-conflict" };
  await expect(loadChatCatalogImplementation(wrongDescriptor, async () => ({ cases: [{ ...implementation, scenarioId: wrongDescriptor.scenarioId }] }))).rejects.toThrow("cancellation proof");
});


it("retains the executable cancellation proof at the outer final-run boundary", () => {
  const v = reassignment();
  const verify = createChatCatalogFinalRunVerifier({ implementation: v.implementation, companyId: scope.companyId,
    leadId: scope.leadId, observation: v.observation });
  expect(verify(scope.source, v.runs).passed).toBe(true);
  // JSON declarations cannot replace the executable independent proof callback.
  expect(() => createChatCatalogFinalRunVerifier({ implementation: JSON.parse(JSON.stringify(v.implementation)),
    companyId: scope.companyId, leadId: scope.leadId, observation: v.observation })).toThrow("cancellation proof");
  for (const run of [
    { ...v.stopped, errorCode: "user_cancelled" },
    { ...v.stopped, companyId: "foreign" },
    { ...v.stopped, resultJson: { ...v.stopped.resultJson, nativeCancellation: { ...(v.stopped.resultJson!.nativeCancellation as object), dispatchState: "pending" } } },
  ]) expect(verify(scope.source, v.runs.map(row => row.id === run.id ? run : row)).passed).toBe(false);
  expect(verify(scope.source, [...v.runs, { ...v.stopped, id: "new-cancellation" }]).passed).toBe(false);
  expect(verify({ ...scope.source, id: "different-source" }, v.runs).passed).toBe(false);
});

it("keeps an ordinary ownership-denial boundary strict without a cancellation declaration", () => {
  const implementation = { expectedRunCount: 2,
    runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  const verify = createChatCatalogFinalRunVerifier({ implementation, companyId: scope.companyId,
    leadId: scope.leadId, observation: undefined });
  expect(verify(scope.source, [succeeded, worker]).passed).toBe(true);
  expect(verify(scope.source, [succeeded, { ...worker, status: "cancelled" }]).passed).toBe(false);
});
it("treats only a never-started run cancelled by its own task's terminal status as lifecycle, and still grades it", () => {
  // Shape recorded for tasks.website-task: the agent cancelled its own stray task before the queued run started.
  const queued: ChatRun = { id: "stray-run", companyId: "company", agentId: "ceo", status: "cancelled", runtimeMode: "legacy", startedAt: null,
    errorCode: "issue_terminal_status", error: "Cancelled because issue reached terminal status (cancelled) before the queued run could start",
    resultJson: { stopReason: "issue_terminal_status", timeoutFired: false }, contextSnapshot: { issueId: "stray-task", wakeReason: "issue_assigned" } };
  expect(chatCatalogNeverStartedTerminalTaskRun(queued, scope.source)).toBe(true);
  for (const run of [{ ...queued, startedAt: "2026-11-09T15:27:00Z" }, { ...queued, errorCode: "user_cancelled" }, { ...queued, status: "failed" },
    { ...queued, resultJson: {} }, { ...queued, contextSnapshot: { issueId: "source" } }, { ...queued, contextSnapshot: {} }])
    expect(chatCatalogNeverStartedTerminalTaskRun(run, scope.source)).toBe(false);
  const implementation = { expectedRunCount: 3, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, worker, queued] }).passed).toBe(false);
});
it("admits a declared role-bound range above an exact terminal count, and nothing beyond it", () => {
  const cancelled = { ...succeeded, id: "stopped", status: "cancelled" };
  const ok = (id: string) => ({ ...succeeded, id });
  const implementation = { expectedRunCount: 6, minimumRunCount: 4, runPolicy: { kind: "terminal-counts" as const, terminalStatusCounts: { cancelled: 1, succeeded: 3 }, maximumTerminalStatusCounts: { succeeded: 5 } } };
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [cancelled, ok("a"), ok("b"), ok("c")] }).passed).toBe(true);
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [cancelled, ok("a"), ok("b"), ok("c"), ok("d"), ok("e")] }).passed).toBe(true);
  expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [cancelled, ok("a"), ok("b")] }).passed).toBe(false);
  expect(gradeChatCatalogRuns({ ...scope, implementation: { ...implementation, expectedRunCount: 7 }, runs: [cancelled, ok("a"), ok("b"), ok("c"), ok("d"), ok("e"), ok("f")] }).passed).toBe(false);
  // A maximum may only widen a status the exact counts already declare.
  const undeclared = { ...implementation, runPolicy: { ...implementation.runPolicy, maximumTerminalStatusCounts: { failed: 1 } } };
  expect(gradeChatCatalogRuns({ ...scope, implementation: undeclared, runs: [cancelled, ok("a"), ok("b"), ok("c")] }).passed).toBe(false);
});

describe("queued run retired by reassignment before it started (full cohort 3)", () => {
  // projects.project-work: the CEO created the task without an assignee (its own queued run), then
  // reassigned it to Morgan; the reassignment stopped the run while still bootstrapping.
  const reassigned: ChatRun = { id: "ceo-queued", companyId: "company", agentId: "ceo", status: "cancelled", runtimeMode: "legacy",
    startedAt: null, logStore: null, logRef: null, nativeIssueId: null, errorCode: "issue_reassigned", createdAt: "2026-11-12T00:55:19.299Z",
    contextSnapshot: { issueId: "task", wakeReason: "issue_assigned" },
    resultJson: { stopReason: "cancelled", reassignmentStopConfirmed: true, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
  // tasks.private-task: the dispatch gate found the same kind of queued wake stale after the PATCH.
  const staleGate: ChatRun = { ...reassigned, id: "ceo-stale", errorCode: "issue_assignee_changed",
    resultJson: { stopReason: "issue_assignee_changed", timeoutFired: false, timeoutSource: "stale_queued_run_gate" } };
  // Paid run 43143392360 (tasks.private-task): the new assignee's wake released the lock the queued run held.
  const lockReleased: ChatRun = { ...reassigned, id: "ceo-lock", errorCode: "lock_released_on_reassignment", resultJson: undefined };
  const morgan: ChatRun = { ...worker, id: "morgan-run", createdAt: "2026-11-12T00:55:56.398Z" };
  const implementation = { expectedRunCount: 2, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  it("admits it, outside the provider-run bound, only when the new assignee ran on that task", () => {
    for (const queued of [reassigned, staleGate, lockReleased]) {
      expect(chatCatalogReassignedQueuedRun(queued, scope.source)).toBe(true);
      const runs = [succeeded, queued, morgan];
      expect(chatCatalogSupersededQueuedRuns(runs, scope.source).map(run => run.id)).toEqual([queued.id]);
      expect(chatCatalogProviderRuns(runs, scope.source).map(run => run.id)).toEqual([succeeded.id, morgan.id]);
      const grade = gradeChatCatalogRuns({ ...scope, implementation, runs });
      expect(grade.passed).toBe(true);
      expect(grade.checks.find(check => check.id === "catalog-superseded-queued-runs")?.passed).toBe(true);
    }
  });
  it("still fails without a successor, for started or other cancellations, on the source, and for churn", () => {
    // No new assignee run: the reassignment never produced work.
    expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [succeeded, reassigned] }).passed).toBe(false);
    // A successor must be another agent's later run on the same task.
    for (const other of [{ ...morgan, agentId: "ceo" }, { ...morgan, contextSnapshot: { issueId: "elsewhere" } }, { ...morgan, createdAt: "2026-11-12T00:55:00.000Z" }])
      expect(gradeChatCatalogRuns({ ...scope, implementation: { ...implementation, expectedRunCount: 3 }, runs: [succeeded, reassigned, other] }).passed).toBe(false);
    for (const run of [{ ...reassigned, startedAt: "2026-11-12T00:55:20.000Z" }, { ...reassigned, logRef: "log" }, { ...reassigned, errorCode: "cancelled" },
      { ...reassigned, resultJson: { ...reassigned.resultJson, executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
      { ...reassigned, resultJson: { stopReason: "cancelled" } }, { ...staleGate, resultJson: { stopReason: "issue_assignee_changed" } },
      { ...reassigned, contextSnapshot: { issueId: "source" } }, { ...reassigned, status: "failed" },
      { ...lockReleased, startedAt: "2026-11-12T00:55:20.000Z" }, { ...lockReleased, nativeIssueId: "task" }]) {
      expect(chatCatalogReassignedQueuedRun(run, scope.source)).toBe(false);
      expect(gradeChatCatalogRuns({ ...scope, implementation: { ...implementation, expectedRunCount: 3 }, runs: [succeeded, run, morgan] }).passed).toBe(false);
    }
    // At most one superseded queued run per case.
    const second = { ...staleGate, contextSnapshot: { issueId: "task-2" } }, morgan2 = { ...morgan, id: "morgan-2", status: "succeeded", contextSnapshot: { issueId: "task-2" } };
    const churn = gradeChatCatalogRuns({ ...scope, implementation: { ...implementation, expectedRunCount: 3 }, runs: [succeeded, reassigned, morgan, second, morgan2] });
    expect(churn.checks.find(check => check.id === "catalog-superseded-queued-runs")?.passed).toBe(false);
  });
});

describe("an answer to a waiting card on a task that someone else then held", () => {
  const scope = { companyId: "company", leadId: "ceo", source: { id: "source", companyId: "company", conversationState: "waiting" } as ChatIssue };
  const base = { companyId: "company", runtimeMode: "native", status: "succeeded" };
  const source: ChatRun = { ...base, id: "source-run", agentId: "ceo", createdAt: "2026-12-30T04:29:05.623Z", contextSnapshot: { issueId: "source" } };
  const waiting: ChatRun = { ...base, id: "waiting", agentId: "morgan", createdAt: "2026-12-30T04:28:13.067Z", nativeIssueId: "task", contextSnapshot: { issueId: "task" },
    resultJson: { nativeResult: { reportedWorkDisposition: "yielded", continuation: { kind: "response_wake", idempotencyKey: "interaction-response:card" } } } };
  const held: ChatRun = { ...base, id: "held", agentId: "morgan", status: "cancelled", runtimeMode: "legacy", startedAt: null, logRef: null, createdAt: "2026-12-30T04:30:20.462Z",
    errorCode: "issue_not_in_progress", resultJson: { stopReason: "issue_not_in_progress" },
    contextSnapshot: { issueId: "task", source: "issue.interaction.respond", interactionId: "card", interactionStatus: "answered" } };
  const review: ChatRun = { ...base, id: "review", agentId: "riley", createdAt: "2026-12-30T04:30:25.000Z", contextSnapshot: { issueId: "task" } };
  const implementation = { expectedRunCount: 3 };
  it("sets it aside, and passes only when another agent then worked on the task", () => {
    const runs = [source, waiting, held, review];
    expect(chatCatalogHeldAnswerRuns(runs, scope.source).map(run => run.id)).toEqual(["held"]);
    expect(chatCatalogProviderRuns(runs, scope.source).map(run => run.id)).toEqual(["source-run", "waiting", "review"]);
    expect(gradeChatCatalogRuns({ ...scope, implementation, runs }).passed).toBe(true);
    for (const next of [[], [{ ...review, agentId: "morgan" }], [{ ...review, contextSnapshot: { issueId: "other" } }], [{ ...review, createdAt: "2026-12-30T04:30:00.000Z" }]])
      expect(gradeChatCatalogRuns({ ...scope, implementation: { expectedRunCount: 3, minimumRunCount: 2 }, runs: [source, waiting, held, ...next] }).passed).toBe(false);
  });
  it.each<[string, Partial<ChatRun>, Partial<ChatRun>]>([
    ["a run that started", { startedAt: "2026-12-30T04:30:21.000Z" }, {}],
    ["a run with a log", { logRef: "log" }, {}],
    ["a native run", { nativeIssueId: "task" }, {}],
    ["another cancellation", { errorCode: "cancelled" }, {}],
    ["another recorded stop", { resultJson: { stopReason: "cancelled" } }, {}],
    ["a failed run", { status: "failed" }, {}],
    ["another wake", { contextSnapshot: { ...held.contextSnapshot, source: "issue.comment" } }, {}],
    ["an unanswered card", { contextSnapshot: { ...held.contextSnapshot, interactionStatus: "pending" } }, {}],
    ["another card", { contextSnapshot: { ...held.contextSnapshot, interactionId: "other" } }, {}],
    ["the chat itself", { contextSnapshot: { ...held.contextSnapshot, issueId: "source" } }, {}],
    ["another task", { contextSnapshot: { ...held.contextSnapshot, issueId: "other" } }, {}],
    ["another agent", { agentId: "alex" }, {}],
    ["a task its own agent blocked", {}, { resultJson: { nativeResult: { reportedWorkDisposition: "blocked", continuation: null } } }],
    ["a waiting run that failed", {}, { status: "failed" }],
  ])("keeps %s as a failure", (_name, run, before) => {
    const runs = [source, { ...waiting, ...before }, { ...held, ...run }, review];
    expect(chatCatalogHeldAnswerRuns(runs, scope.source)).toEqual([]);
    expect(gradeChatCatalogRuns({ ...scope, implementation: { expectedRunCount: 4, minimumRunCount: 3 }, runs }).passed).toBe(false);
  });
  it("allows one per case", () => {
    const second = { ...held, id: "held-2" };
    expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [source, waiting, held, second, review] }).passed).toBe(false);
  });
});

describe("completion report skipped because an earlier reply already gave the news", () => {
  const skipped: ChatRun = { id: "skipped", companyId: "company", agentId: "ceo", status: "succeeded", runtimeMode: "legacy", logStore: null, logRef: null,
    contextSnapshot: { issueId: "source", wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: [], chatCompletionAlreadyReported: ["delivery"] },
    resultJson: { chatCompletionAlreadyReported: true } };
  const finished: ChatRun = { ...worker, id: "finished", status: "succeeded" };
  const implementation = { expectedRunCount: 2, runPolicy: { kind: "source-settled-with-active-work" as const, maximumActiveWorkerRuns: 1 } };
  const grade = (runs: ChatRun[]) => gradeChatCatalogRuns({ ...scope, implementation, runs }).passed;
  it("does not count as provider work after the answer and the finished task", () => {
    expect(chatCatalogProviderRuns([succeeded, finished, skipped], scope.source).map(run => run.id)).toEqual([succeeded.id, "finished"]);
    expect(grade([succeeded, finished, skipped])).toBe(true);
  });
  it.each([
    ["has no saved skip result", { resultJson: {} }],
    ["still carries a delivery", { contextSnapshot: { ...skipped.contextSnapshot, chatCompletionDeliveryIds: ["delivery"] } }],
    ["names no reported delivery", { contextSnapshot: { ...skipped.contextSnapshot, chatCompletionAlreadyReported: [] } }],
    ["was given news to report", { contextSnapshot: { ...skipped.contextSnapshot, chatCompletionUpdates: [{ id: "task" }] } }],
    ["was woken by a comment", { contextSnapshot: { ...skipped.contextSnapshot, wakeReason: "issue_commented" } }],
    ["ran on another task", { contextSnapshot: { ...skipped.contextSnapshot, issueId: "elsewhere" } }],
    ["belongs to another agent", { agentId: "morgan" }],
    ["did not succeed", { status: "failed" }],
  ])("counts a run that %s", (_label, patch) => {
    const run = { ...skipped, ...patch } as ChatRun;
    expect(chatCatalogProviderRuns([succeeded, finished, run], scope.source)).toContain(run);
    expect(grade([succeeded, finished, run])).toBe(false);
  });
  it("counts it when nothing finished, no answer preceded it, or the same delivery repeats", () => {
    expect(chatCatalogProviderRuns([succeeded, skipped], scope.source)).toContain(skipped);
    expect(chatCatalogProviderRuns([finished, skipped], scope.source)).toContain(skipped);
    const again = { ...skipped, id: "again" }, second = { ...finished, id: "second" };
    expect(chatCatalogProviderRuns([succeeded, finished, second, skipped, again], scope.source).map(run => run.id)).toEqual([succeeded.id, "finished", "second", "again"]);
  });
});

describe("lead-owned tasks under the settled-source policy", () => {
  const run = (id: string, issueId: string, extra: Record<string, unknown> = {}) => ({ id, companyId: "company", agentId: "ceo", status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId, ...extra } }) as never;
  const grade = (runs: never[], leadOwnedTasks?: true) => gradeChatCatalogRuns({ ...scope, source: scope.source as never, runs,
    implementation: { expectedRunCount: 4, minimumRunCount: 2, runPolicy: { kind: "source-settled-with-active-work", maximumActiveWorkerRuns: 1, ...(leadOwnedTasks ? { leadOwnedTasks } : {}) } } }).passed;
  const report = run("report", "source", { wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: ["d"], chatCompletionUpdates: [{ id: "page" }] });
  it("admits the lead's own separate task only where a case declares it", () => {
    const runs = [run("reply", "source"), run("answer", "source"), run("build", "page")];
    expect(grade(runs, true)).toBe(true); expect(grade(runs)).toBe(false); expect(grade([...runs, report], true)).toBe(true);
  });
  it("still bounds active work, total runs and unsettled chat turns", () => {
    const active = (id: string, issueId: string) => ({ ...(run(id, issueId) as object), status: "running" }) as never;
    expect(grade([run("reply", "source"), active("build", "page")], true)).toBe(true);
    expect(grade([run("reply", "source"), active("build", "page"), active("other", "second")], true)).toBe(false);
    expect(grade([run("reply", "source"), active("answer", "source")], true)).toBe(false);
    expect(grade([run("reply", "source"), run("answer", "source"), run("a", "page"), run("b", "page"), run("c", "page")], true)).toBe(false);
  });
});
describe("a turn the repeated-call brake continued in a fresh session (full cohort 19)", () => {
  const braked = (id = "braked", overrides: Partial<ChatRun> = {}): ChatRun => ({ ...succeeded, id, contextSnapshot: { issueId: "source", commentId: "human" },
    resultJson: { nativeResult: { continuation: { idempotencyKey: `agent_tool_call_loop:${id}` } },
      nativeTerminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "yielded" } }, ...overrides });
  const next = (overrides: Partial<ChatRun> = {}, source = "braked"): ChatRun => ({ ...succeeded, id: "successor", contextSnapshot: { issueId: "source",
    wakeReason: "issue_continuation_needed", livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: source }, ...overrides });
  const implementation = { expectedRunCount: 1 };
  const passes = (runs: ChatRun[], count = 1) => gradeChatCatalogRuns({ ...scope, implementation: { expectedRunCount: count }, runs }).passed;

  it("counts the braked run and its finished successor as one request, in either ledger order, and keeps both in the ledger", () => {
    for (const runs of [[braked(), next()], [next(), braked()]]) {
      expect(passes(runs)).toBe(true);
      expect(chatRequestsAnswered(runs, 1)).toBe(true);
      expect(chatRequestTurns(runs)).toEqual([{ admitted: braked(), finished: next() }]);
      expect(chatCatalogContinuedRuns(runs).map(run => run.id)).toEqual(["braked"]);
      expect(chatCatalogProviderRuns(runs)).toHaveLength(2);
    }
    expect(gradeChatCatalogRuns({ ...scope, implementation, runs: [braked(), next()] }).checks.map(check => check.id)).toContain("catalog-continued-turns");
  });
  it("still counts every other extra, failed, cancelled or unlinked run", () => {
    const plain = { ...succeeded, id: "plain" };
    for (const [label, runs] of Object.entries<ChatRun[]>({
      "an ordinary second run": [succeeded, plain],
      "an unrelated run beside the pair": [braked(), next(), plain],
      "a successor of a run the brake did not end": [{ ...braked(), resultJson: {} }, next()],
      "a brake record naming another run": [braked("braked", { resultJson: braked("other").resultJson }), next()],
      "a brake record on a run that did not yield": [braked("braked", { resultJson: { ...braked().resultJson, nativeTerminal: { runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: "done" } } }), next()],
      "a failed run with the brake record": [braked("braked", { status: "failed" }), next()],
      "a successor of another run": [braked(), next({}, "other")],
      "a successor for another cause": [braked(), next({ contextSnapshot: { ...next().contextSnapshot, livenessContinuationReason: "issue_continuation_needed" } })],
      "a failed successor": [braked(), next({ status: "failed" })],
      "a cancelled successor": [braked(), next({ status: "cancelled" })],
      "an unfinished successor": [braked(), next({ status: "running" })],
      "a successor on another task": [braked(), next({ contextSnapshot: { ...next().contextSnapshot, issueId: "task" } })],
      "a successor by another agent": [braked(), next({ agentId: "worker" })],
      "a successor in another company": [braked(), next({ companyId: "other" })],
      "two successors": [braked(), next(), next({ id: "again" })],
      "a successor the brake ended too": [braked(), { ...braked("successor"), contextSnapshot: next().contextSnapshot }, next({ id: "third" }, "successor")],
    })) {
      expect(passes(runs), label).toBe(false);
      expect(chatRequestsAnswered(runs, 1), label).toBe(false);
    }
  });
  it("does not treat a request as answered while its successor is missing", () => {
    expect(chatRequestsAnswered([braked()], 1)).toBe(false);
    expect(chatRequestsAnswered([succeeded], 1)).toBe(true);
  });
  it("pairs an unfinished successor only for polling", () => {
    for (const status of ["queued", "running"]) {
      expect(chatRequestTurns([braked(), next({ status })], { allowUnfinished: true })).toHaveLength(1);
      expect(chatRequestTurns([braked(), next({ status })])).toHaveLength(2);
    }
    expect(chatRequestTurns([braked(), next({ status: "failed" })], { allowUnfinished: true })).toHaveLength(2);
  });
  it("admits one continued turn per case", () => {
    const second = [braked("braked-2"), next({ id: "successor-2" }, "braked-2")];
    expect(passes([braked(), next(), { ...succeeded, id: "later" }], 2)).toBe(true);
    expect(passes([braked(), next(), ...second], 2)).toBe(false);
    expect(chatRequestsAnswered([braked(), next(), ...second], 2)).toBe(false);
  });
});
