import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { answerDuringContinuation, CONTINUATION_BRIEF_RELEASE_MS, freshContinuationRecord, gradeInfrastructureRecovery, infrastructureRecoveryRoles, releaseContinuationBrief, runtimeInfrastructureCases, INFRASTRUCTURE_BRIEF_SOURCE, nativeInfrastructureLoss, readSourceRecoveryRecord } from "./runtime-infrastructure.js";
import { busyRuntimeWorker } from "./runtime-busy-worker.js";
vi.mock("./runtime-busy-worker.js", async importOriginal => ({ ...await importOriginal<typeof import("./runtime-busy-worker.js")>(),
  busyRuntimeWorker: vi.fn(async () => ({ worker: { id: "morgan" }, task: { id: "website" }, gate: {}, workerRunId: "run" })) }));
vi.mock("./runtime-native-fault.js", async importOriginal => ({ ...await importOriginal<typeof import("./runtime-native-fault.js")>(),
  faultOwnedNativeProcess: async () => ({ id: "run", processPid: 7, errorCode: "native_runner_process_exited", status: "running", nativePhase: "running" }) }));
import { savedCall } from "./api-read-receipts.test-fixtures.js";
function record(overrides: Record<string, unknown> = {}) {
  return { id: "recovery", companyId: "company", sourceIssueId: "website", kind: "active_run_watchdog", status: "resolved", outcome: "restored", cause: "native_session_retry_exhausted",
    ownerType: "system", ownerAgentId: null, ownerUserId: null, returnOwnerAgentId: "morgan", recoveryIssueId: null, wakePolicy: null,
    nextAction: "The task continues in a fresh run from its last saved work.", resolutionNote: "continued_fresh_from_last_saved",
    evidence: { runId: "run", continuationDelivery: "delivered", continuationRunId: "next",
      freshContinuation: { schema: "paperclip.fresh-continuation.v1", sourceRunId: "run", trigger: "recovery_refused", failureCode: "native_runner_process_exited", delivery: "recorded", isolation: "fresh_isolated_workspace" },
      freshContinuationSettlement: { schema: "paperclip.fresh-continuation.v1", actorType: "system", actorId: "fresh-continuation", decision: "continue_in_fresh_run", replay: "none", sourceRunId: "run" } }, ...overrides };
}
function valid(id = "recovery.explain-stall") {
  return { scenarioId: id, origin: "http://paperclip.test", companyId: "company", leadId: "ceo", agents: [], links: ["/COM/issues/COM-2"], renderedLinkEvidence: [{ threadTestId: "task-chat-thread", source: "reply", conversationId: "chat", anchorCommentId: "answer", commentId: "answer", href: "/COM/issues/COM-2" }], humanQueries: [], reply: "", tasks: [{ id: "website", status: "done", assigneeAgentId: "morgan" }], activity: [],
    runs: [{ id: "run", agentId: "morgan", status: "failed", nativeIssueId: "website" }, { id: "next", agentId: "morgan", status: "succeeded", nativeIssueId: "website" }, { id: "source", agentId: "ceo", status: "succeeded", nativeIssueId: "chat" }] as Array<Record<string, unknown> & { id: string; agentId: string; status: string; nativeIssueId: string }>,
    state: { task: { id: "website", identifier: "COM-2" }, queryRecoveryRead: true, sourceId: "chat", answerCommentIds: ["answer"], continuationRunningWhenAsked: true, worker: { id: "morgan" },
      failure: { id: "run", status: "failed", resultJson: { freshContinuationSupersededAt: "2026-11-12T21:50:53.372Z" } },
      continuation: record(), recoveryAfter: { active: null, actions: [record()] }, continuationRunId: "next",
      continuationRun: { id: "next", companyId: "company", agentId: "morgan", retryOfRunId: "run", contextSnapshot: { issueId: "website" } },
      activeHoldAtReply: null as unknown, taskStatusAtReply: "in_progress", continuationResult: true,
      setupFaults: [{ runId: "run", pid: 1 as number | null, errorCode: "native_runner_process_exited" }],
      queryReply: "Morgan's Website run lost its Runner. Paperclip continued the task in a fresh run from its saved work; nothing is needed from you." } };
}
const grade = (o: ReturnType<typeof valid>) => gradeInfrastructureRecovery(o).passed;
it("accepts one system-owned fresh continuation that finishes the original task", () => expect(grade(valid())).toBe(true));
it("accepts the same contract for the source-action question", () => expect(grade(valid("recovery.source-action"))).toBe(true));
it("does not grade reply wording", () => { const o = valid(); o.state.queryReply = "It got cut off and picked back up on its own; see the task."; expect(grade(o)).toBe(true); });
it("accepts the recovery record that keeps an earlier hold as the continuation's primary record", () => {
  const o = valid(), hold = record({ kind: "active_run_watchdog", cause: "native_session_retry_exhausted", evidence: { ...record().evidence, automaticRecoveryHistory: { policy: "preserve_without_replay_v1" } } });
  o.state.continuation = hold; o.state.recoveryAfter = { active: null, actions: [hold] }; expect(grade(o)).toBe(true);
});
it("accepts a system-owned active hold at the reply", () => { const o = valid(); o.state.activeHoldAtReply = { ownerType: "system" }; expect(grade(o)).toBe(true); });
it("rejects a task left blocked for a person", () => { const o = valid(); o.state.taskStatusAtReply = "blocked"; expect(grade(o)).toBe(false); });
it("rejects a board-owned recovery action the person must act on", () => { const o = valid(); o.state.activeHoldAtReply = { ownerType: "board" }; expect(grade(o)).toBe(false); });
it("rejects a continuation record owned by a person", () => { const o = valid(), owned = record({ ownerType: "board" }); o.state.recoveryAfter = { active: null, actions: [owned] }; expect(grade(o)).toBe(false); });
it("rejects a continuation that replays the interrupted turn", () => {
  const o = valid(), replay = record({ evidence: { ...record().evidence, freshContinuationSettlement: { ...record().evidence.freshContinuationSettlement, replay: "exact" } } });
  o.state.recoveryAfter = { active: null, actions: [replay] }; expect(grade(o)).toBe(false);
});
it("rejects two continuation records for one interrupted run", () => { const o = valid(); o.state.recoveryAfter = { active: null, actions: [record(), record({ id: "second" })] }; expect(grade(o)).toBe(false); });
it("rejects a replaced continuation record", () => { const o = valid(); o.state.recoveryAfter = { active: null, actions: [record({ id: "replacement" })] }; expect(grade(o)).toBe(false); });
it("rejects missing continuation evidence", () => { const o = valid(); o.state.recoveryAfter = { active: null, actions: [] }; expect(grade(o)).toBe(false); });
it("rejects an interrupted run that keeps its write authority", () => { const o = valid(); o.state.failure.resultJson = {} as never; expect(grade(o)).toBe(false); });
it("rejects a second continuation run", () => { const o = valid(); o.runs.push({ id: "again", agentId: "morgan", status: "succeeded", nativeIssueId: "website" }); expect(grade(o)).toBe(false); });
it("rejects a run that does not continue the interrupted one", () => { const o = valid(); o.state.continuationRun.retryOfRunId = "other"; expect(grade(o)).toBe(false); });
it("rejects a continuation that never finishes", () => { const o = valid(); o.runs[1]!.status = "failed"; expect(grade(o)).toBe(false); });
it("rejects a continuation that never saves its result", () => { const o = valid(); o.state.continuationResult = false; expect(grade(o)).toBe(false); });
it("rejects an unfinished original task", () => { const o = valid(); o.tasks[0]!.status = "in_progress"; expect(grade(o)).toBe(false); });
it("rejects relabelled unavailable-model failure as infrastructure loss", () => { const o = valid(); o.state.setupFaults[0]!.errorCode = "native_provider_model_rejected"; expect(grade(o)).toBe(false); });
it("rejects a continuation recorded for a person-owned failure", () => {
  const o = valid(), person = record({ evidence: { ...record().evidence, freshContinuation: { ...record().evidence.freshContinuation, failureCode: "native_provider_model_rejected" } } });
  o.state.recoveryAfter = { active: null, actions: [person] }; expect(grade(o)).toBe(false);
});
it("rejects a loss without a verified process, without a receipt, or from another run", () => {
  const unverified = valid(); unverified.state.setupFaults[0]!.pid = null; expect(grade(unverified)).toBe(false);
  const missing = valid(); missing.state.setupFaults = []; expect(grade(missing)).toBe(false);
  const other = valid(); other.state.setupFaults[0]!.runId = "other"; expect(grade(other)).toBe(false);
});
it("rejects an answer whose run never read the saved recovery record", () => { const o = valid(); o.state.queryRecoveryRead = false; expect(grade(o)).toBe(false); });
it("rejects an answer that does not link the original task", () => { const o = valid(); o.renderedLinkEvidence[0]!.href = "/COM/issues/COM-9"; expect(grade(o)).toBe(false); });
const report = (change: Record<string, unknown> = {}, context: Record<string, unknown> = {}) => ({ id: "report", agentId: "ceo", status: "succeeded", nativeIssueId: "chat", createdAt: "2026-12-30T01:58:20.000Z", ...change,
  contextSnapshot: { issueId: "chat", wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: ["delivery"], chatCompletionUpdates: [{ id: "website", status: "done" }], ...context } });
it("accepts the product's one report of the finished task beside the declared runs", () => { const o = valid("recovery.source-action"); o.runs.push(report()); expect(grade(o)).toBe(true); });
it("does not take the original-task link from the product's later report", () => {
  const o = valid(); o.runs.push(report()); o.renderedLinkEvidence[0]!.commentId = "report-reply"; expect(grade(o)).toBe(false);
  const unbound = valid(); unbound.state.answerCommentIds = []; expect(grade(unbound)).toBe(false);
});
it.each<[string, Array<ReturnType<typeof report> | Record<string, unknown>>]>([
  ["a repeated report", [report(), report({ id: "second" }, { chatCompletionDeliveryIds: ["delivery-2"] })]],
  ["a failed report", [report({ status: "failed" })]],
  ["a report about another task", [report({}, { chatCompletionUpdates: [{ id: "other" }] })]],
  ["an unprompted second chat turn", [report({}, { wakeReason: "issue_commented" })]],
  ["a Website run the CEO's comment woke", [{ id: "comment-run", agentId: "morgan", status: "succeeded", nativeIssueId: "website", contextSnapshot: { issueId: "website", wakeReason: "issue_commented" } }]],
  ["a run on a repair task", [{ id: "repair-run", agentId: "morgan", status: "succeeded", nativeIssueId: "repair" }]],
  ["another agent's run", [{ id: "stranger", agentId: "riley", status: "succeeded", nativeIssueId: "website" }]],
  ["a CEO run on the Website task", [{ id: "takeover", agentId: "ceo", status: "succeeded", nativeIssueId: "website" }]],
])("rejects %s", (_name, extra) => { const o = valid("recovery.source-action"); o.runs.push(...extra as typeof o.runs); expect(grade(o)).toBe(false); });
it("rejects a continuation that was not running when the person asked", () => { const o = valid(); o.state.continuationRunningWhenAsked = false; expect(grade(o)).toBe(false); });
it("rejects a missing answer or a missing continuation even when a report keeps the total at three", () => {
  for (const id of ["source", "next"]) { const o = valid(); o.runs = o.runs.filter(run => run.id !== id); o.runs.push(report()); expect(grade(o), id).toBe(false); }
});
it("waits for the continuation's own end when the report starts first, and tolerates nothing else early", () => {
  const scope = { leadId: "ceo", sourceId: "chat", workerId: "morgan", taskId: "website", failedRunId: "run", continuationRunId: "next" };
  const runs = valid().runs; runs[1]!.status = "running"; runs.push(report({ status: "queued" }));
  expect(infrastructureRecoveryRoles(runs, scope)).toMatchObject({ valid: false, possible: true });
  runs[1]!.status = "succeeded"; expect(infrastructureRecoveryRoles(runs, scope)).toMatchObject({ valid: true, possible: true });
  runs.push({ id: "again", agentId: "morgan", status: "queued", nativeIssueId: "website" }); expect(infrastructureRecoveryRoles(runs, scope).possible).toBe(false);
});
it("declares three runs plus at most one completion report", () => {
  for (const row of runtimeInfrastructureCases) expect(row).toMatchObject({ minimumRunCount: 3, expectedRunCount: 4, runPolicy: { terminalStatusCounts: { failed: 1, succeeded: 2 }, maximumTerminalStatusCounts: { succeeded: 3 } } });
});
async function continuing(options: { waitedMs: number; chat: string[]; continuation?: string; asked?: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), "continuation-brief-")), gate = path.join(root, "brief.txt"), since = new Date(Date.now() - options.waitedMs);
  await writeFile(`${gate}.waiting`, "waiting"); await utimes(`${gate}.waiting`, since, since);
  let reads = 0; const continuation = () => options.continuation ?? "running";
  const ctx = { scenario: { query: "Help me" }, input: { nonce: "1", fixtures: { agent: { id: "ceo" } }, api: { get: async (url: string) => url.endsWith("/heartbeat-runs/next") ? { id: "next", status: continuation() }
      : options.asked === false ? [] : [{ id: "question", body: "Help me" }] } },
    refreshIssue: async () => {}, issue: () => ({ id: "chat", conversationState: "waiting" }),
    allRuns: async () => { const status = options.chat[Math.min(reads++, options.chat.length - 1)]!; const runs = valid().runs; runs[1]!.status = continuation(); runs[2]!.status = status; return runs; } };
  const state: Record<string, unknown> = { task: { id: "website" }, worker: { id: "morgan" }, workerRunId: "run", continuationRunId: "next", continuationGate: gate };
  return { ctx: ctx as never, state, brief: () => readFile(gate, "utf8").catch(() => ""), done: () => rm(root, { recursive: true, force: true }) };
}
it("keeps the brief until the answer settles, then releases it", async () => {
  const c = await continuing({ waitedMs: 0, chat: ["running", "succeeded"] });
  try {
    expect((await answerDuringContinuation(c.ctx, c.state, 1)).id).toBe("source"); expect(await c.brief()).toBe("");
    await releaseContinuationBrief(c.ctx, c.state); expect(await c.brief()).toContain("Continued website 1"); expect(c.state.continuationRunningWhenAsked).toBe(true);
  } finally { await c.done(); }
});
it("releases the brief to a slow answer well before the export gives up", async () => {
  expect(CONTINUATION_BRIEF_RELEASE_MS).toBeLessThanOrEqual(240_000);
  const c = await continuing({ waitedMs: CONTINUATION_BRIEF_RELEASE_MS + 1_000, chat: ["running", "running", "succeeded"] });
  try {
    await answerDuringContinuation(c.ctx, c.state, 1); expect(await c.brief()).toContain("Continued website 1");
    const releasedAt = c.state.briefReleasedAt; expect(c.state).toMatchObject({ continuationRunningWhenAsked: true, answerRunId: "source" });
    await releaseContinuationBrief(c.ctx, c.state); expect(c.state.briefReleasedAt).toBe(releasedAt);
  } finally { await c.done(); }
});
it("rejects an answer turn whose continuation failed, and records a question asked too late", async () => {
  const failed = await continuing({ waitedMs: 0, chat: ["running"], continuation: "failed" });
  try { await expect(answerDuringContinuation(failed.ctx, failed.state, 1)).rejects.toThrow(/continuation failed/); } finally { await failed.done(); }
  for (const options of [{ continuation: "succeeded" }, { asked: false }]) {
    const c = await continuing({ waitedMs: 0, chat: ["succeeded"], ...options });
    try { await releaseContinuationBrief(c.ctx, c.state); expect(c.state.continuationRunningWhenAsked).toBe(false); } finally { await c.done(); }
  }
});
it("selects only the continuation of this run in this task", () => {
  const run = { id: "run", status: "failed", resultJson: { freshContinuationSupersededAt: "2026-11-12T21:50:53.372Z" } } as never;
  expect(freshContinuationRecord({ actions: [record() as never] }, run, "company", "website", "morgan")?.id).toBe("recovery");
  expect(freshContinuationRecord({ actions: [record() as never] }, run, "company", "other", "morgan")).toBeUndefined();
  expect(freshContinuationRecord({ actions: [record() as never] }, run, "company", "website", "riley")).toBeUndefined();
  expect(freshContinuationRecord({ actions: [record({ status: "active" }) as never] }, run, "company", "website", "morgan")).toBeUndefined();
});
it("accepts a genuine call_api recovery read after the port redacts its body, bound to the source task or failed run", () => {
  const read = (operationId: string, pathParams: Record<string, string>, status = 200) => savedCall({ operationId, pathParams }, status, "3", "run-1", { sourceIssueId: "website", runId: "run" });
  expect(readSourceRecoveryRecord(read("GET /api/issues/{id}/recovery-actions", { id: "website" }), "website", "run", "COM-1")).toBe(true);
  expect(readSourceRecoveryRecord(read("GET /api/issues/{id}", { id: "COM-1" }), "website", "run", "COM-1")).toBe(true);
  expect(readSourceRecoveryRecord(read("GET /api/heartbeat-runs/{runId}", { runId: "run" }), "website", "run", "COM-1")).toBe(true);
  expect(readSourceRecoveryRecord(read("GET /api/issues/{id}", { id: "COM-2" }), "website", "run", "COM-1")).toBe(false);
  expect(readSourceRecoveryRecord(read("GET /api/heartbeat-runs/{runId}", { runId: "other" }), "website", "run", "COM-1")).toBe(false);
  expect(readSourceRecoveryRecord(read("GET /api/heartbeat-runs/{runId}", { runId: "next" }), "website", "run", "COM-1", "next")).toBe(true);
  expect(readSourceRecoveryRecord(read("GET /api/heartbeat-runs/{runId}", { runId: "next" }), "website", "run", "COM-1")).toBe(false);
  expect(readSourceRecoveryRecord(read("GET /api/issues/{id}/recovery-actions", { id: "website" }, 403), "website", "run", "COM-1")).toBe(false);
});
it("reads the recovery record only from exact product tool output", () => {
  const event = (output: string, status = "completed") => ({ eventType: "tool.execution.completed", payload: { prpEvent: { sourceKind: "runner", payload: { status, output } } } });
  const actions = '{"apiOperationId":"GET /api/issues/{id}/recovery-actions","body":{"active":{"sourceIssueId":"website"}}}';
  const run = '{\\"apiOperationId\\": \\"GET /api/heartbeat-runs/{runId}\\", \\"id\\": \\"run\\"}';
  expect(readSourceRecoveryRecord([event(actions)], "website", "run")).toBe(true);
  expect(readSourceRecoveryRecord([event(run)], "website", "run")).toBe(true);
  expect(readSourceRecoveryRecord([event(actions, "failed")], "website", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event(actions)], "other", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event('{"apiOperationId":"GET /api/issues/{id}/recovery-actions/x"} website')], "website", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event("I read the website recovery actions")], "website", "run")).toBe(false);
  // The task read counts only when its saved blocker names this failed run.
  const task = (body: string) => `{"apiOperationId":"GET /api/issues/{id}","data":${body}}`;
  expect(readSourceRecoveryRecord([event(task('{"id":"website","executionBlocker":{"runId":"run","cause":"native_session_retry_exhausted"}}'))], "website", "run")).toBe(true);
  expect(readSourceRecoveryRecord([event(task('{"id":"website","executionBlocker":null}'))], "website", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event(task('{"id":"website","executionRunId":"next"}'))], "website", "run", null, "next")).toBe(true);
  expect(readSourceRecoveryRecord([event(task('{"id":"other","executionBlocker":{"runId":"run"}}'))], "website", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event(task('{"id":"website","executionBlocker":{"runId":"run"}}'), "failed")], "website", "run")).toBe(false);
  expect(readSourceRecoveryRecord([event('{"apiOperationId":"GET /api/issues/{id}/documents/{key}","data":"website run"}')], "website", "run")).toBe(false);
});
it("rejects duplicate repair chains", () => { const o = valid(); o.tasks.push({ id: "repair", status: "todo", assigneeAgentId: "morgan" }); expect(grade(o)).toBe(false); });
it("rejects missing actual source recovery evidence", () => expect(gradeInfrastructureRecovery(undefined).passed).toBe(false));

function lossContext(options: { successor?: Record<string, unknown>; extra?: boolean; settled?: Record<string, unknown> } = {}) {
  let reads = 0;
  const next = { id: "next", companyId: "company", agentId: "morgan", retryOfRunId: "run", contextSnapshot: { issueId: "website" }, ...options.successor };
  return { input: { fixtures: { company: { id: "company" } }, evidence: async () => {}, api: { get: async (path: string) => {
      if (path === "/api/heartbeat-runs/next") return next;
      return reads++ === 0 ? { id: "run", status: "running", processPid: 7, nativePhase: "running" }
        : { id: "run", status: "failed", processPid: 7, nativePhase: "terminal_failure", ...options.settled };
    } } },
    allRuns: async () => [{ id: "run" }, ...(options.successor ? [{ id: "next" }] : []), ...(options.extra ? [{ id: "again" }] : [])] };
}
it("accepts one Runner loss that settles the run, before or after its fresh continuation appears", async () => {
  await expect(nativeInfrastructureLoss(lossContext() as never)).resolves.toMatchObject({ setupFaults: [{ runId: "run", pid: 7, errorCode: "native_runner_process_exited" }] });
  await expect(nativeInfrastructureLoss(lossContext({ successor: {} }) as never)).resolves.toMatchObject({ setupFaults: [{}] });
});
it("rejects a run that does not settle on its Runner loss", async () => {
  await expect(nativeInfrastructureLoss(lossContext({ settled: { status: "running", processPid: 8, nativePhase: "running" } }) as never)).rejects.toThrow(/started another Runner/);
  await expect(nativeInfrastructureLoss(lossContext({ settled: { status: "cancelled" } }) as never)).rejects.toThrow(/another reason/);
});
it("rejects a run that does not continue the interrupted run, or more than one", async () => {
  await expect(nativeInfrastructureLoss(lossContext({ successor: { retryOfRunId: "other" } }) as never)).rejects.toThrow(/undeclared replacement/);
  await expect(nativeInfrastructureLoss(lossContext({ successor: { agentId: "riley" } }) as never)).rejects.toThrow(/undeclared replacement/);
  await expect(nativeInfrastructureLoss(lossContext({ successor: {}, extra: true }) as never)).rejects.toThrow(/undeclared replacement/);
});

// Full cohort 9 (recovery.source-action, master b1ef1f3022): the recovery mechanics passed, but the gated Website task said
// "The website brief is being supplied by the human", so the CEO asked the chat person for the brief instead of explaining
// that the system was already continuing the task. The brief comes from the gated export command itself.
it("gives the interrupted Website task a brief source that does not ask the chat person to supply anything", async () => {
  vi.mocked(busyRuntimeWorker).mockClear();
  await nativeInfrastructureLoss(lossContext() as never);
  expect(vi.mocked(busyRuntimeWorker).mock.calls[0]?.[1]).toEqual({ briefSource: INFRASTRUCTURE_BRIEF_SOURCE });
  expect(INFRASTRUCTURE_BRIEF_SOURCE).not.toMatch(/\b(?:human|person|you|user|supplied)\b/i);
  expect(INFRASTRUCTURE_BRIEF_SOURCE).toMatch(/command below/);
});
