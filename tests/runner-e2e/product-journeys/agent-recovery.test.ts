import { afterEach, expect, it, vi } from "vitest";
import { agentTaskSettled, validateAgentTaskState, waitFor } from "./agent-flows.js";
import type { JourneyContext } from "./types.js";

type Row = Record<string, any>;
const context = { company: { id: "company" }, environmentId: "environment",
  agent: { id: "agent", provider: "opencode", model: "model", runtimeMode: "native" } } as JourneyContext;
function snapshot() {
  const now = Date.now();
  const run: Row & { status: string } = { id: "run", companyId: "company", agentId: "agent", issueId: "task", nativeIssueId: "task",
    runtimeMode: "native", status: "failed", nativePhase: "retryable_failure", errorCode: "native_session_interrupted",
    finishedAt: new Date(now - 1_000).toISOString(), contextSnapshot: { issueId: "task", paperclipEnvironment: { id: "environment" } },
    runnerProfileJson: { nativeExecutionInput: { provider: { kind: "opencode", model: "model" } } },
    execution: { phase: "retry_scheduled", cause: "native_session_interrupted", attempt: 1, maxAttempts: 3,
      recoveryOwner: "agent", retryAt: new Date(now + 1_000).toISOString() } };
  return { currentIssue: { id: "task", companyId: "company", assigneeAgentId: "agent", status: "in_progress" },
    taskRuns: [run], comments: [], interactions: [], attachments: [] };
}
afterEach(() => vi.useRealTimers());

it.each(["retry_scheduled", "reconnecting"])("reports an owned pre-provider outage with a %s successor first", phase => {
  const state = snapshot();
  const source = {
    id: "bootstrap", companyId: "company", agentId: "agent", issueId: "task",
    status: "failed", runtimeMode: "legacy", runtimeModeResolvedAt: null,
    errorCode: "environment_provider_unavailable",
    contextSnapshot: { issueId: "task" },
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
  };
  const retry = {
    id: "retry", companyId: "company", agentId: "agent", issueId: "task",
    status: "scheduled_retry", runtimeMode: "legacy", runtimeModeResolvedAt: null,
    startedAt: null, finishedAt: null, retryOfRunId: source.id,
    contextSnapshot: { issueId: "task", retryOfRunId: source.id },
    scheduledRetryAt: "2026-12-09T11:32:03.551Z",
    execution: { phase, predecessorRunId: source.id },
  };
  state.taskRuns = [retry, source];
  expect(() => validateAgentTaskState(context, "task", state, 3)).toThrow("environment_provider_unavailable");
  expect(agentTaskSettled(state, 3)).toBe(false);
  expect(() => validateAgentTaskState(context, "task", state, 1)).toThrow("agent_task_binding_mismatch");

  retry.agentId = "another-agent";
  expect(() => validateAgentTaskState(context, "task", state, 3)).toThrow("agent_run_binding_mismatch");
  retry.agentId = "agent";
  retry.contextSnapshot.retryOfRunId = "another-run";
  expect(() => validateAgentTaskState(context, "task", state, 3)).toThrow("agent_run_binding_mismatch");
});

it.each([
  ["failed acquisition in a different environment", {
    environmentProvider: { environmentId: "wrong-environment" },
  }, {}],
  ["resolved environment differing from the fixture", {}, {
    contextSnapshot: { issueId: "task", paperclipEnvironment: { id: "wrong-environment" } },
  }],
  ["provider session already selected", {}, { nativeSessionId: "provider-session" }],
  ["provider work already started", { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } }, {}],
])("keeps a binding mismatch with %s", (_name, result, run) => {
  const state = snapshot();
  state.taskRuns = [{
    id: "bootstrap", companyId: "company", agentId: "agent", issueId: "task",
    status: "failed", runtimeMode: "legacy", runtimeModeResolvedAt: null,
    errorCode: "environment_provider_unavailable",
    contextSnapshot: { issueId: "task" },
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, ...result },
    ...run,
  }];
  expect(() => validateAgentTaskState(context, "task", state, 3)).toThrow("agent_run_binding_mismatch");
});

it("observes a scheduled exact-run recovery through success within the original deadline and run limit", async () => {
  vi.useFakeTimers();
  const state = snapshot(), deadline = Date.now() + 5_000;
  const pending = waitFor(deadline, async () => {
    validateAgentTaskState(context, "task", state, 1, [], deadline);
    return state;
  }, value => agentTaskSettled(value, 1), "agent_task_not_completed");
  const assertion = expect(pending).resolves.toBe(state);
  await vi.advanceTimersByTimeAsync(1_000);
  state.taskRuns[0]!.status = "succeeded";
  state.taskRuns[0]!.nativePhase = "committed";
  state.currentIssue.status = "done";
  await vi.advanceTimersByTimeAsync(1_000);
  await assertion;
  expect(state.taskRuns.map(run => run.id)).toEqual(["run"]);
});

it.each([
  ["terminal phase", (run: Row) => { run.nativePhase = "terminal_failure"; }],
  ["terminal cause", (run: Row) => { run.errorCode = run.execution.cause = "native_provider_terminal_failed"; }],
  ["no retry owner", (run: Row) => { run.execution.recoveryOwner = "board"; }],
  ["exhausted retry", (run: Row) => { run.execution.attempt = 3; }],
  ["late retry", (run: Row) => { run.execution.retryAt = new Date(Date.now() + 6_000).toISOString(); }],
  ["different successor", (run: Row) => { run.execution.successorRunId = "other-run"; }],
  ["foreign model", (run: Row) => { run.runnerProfileJson.nativeExecutionInput.provider.model = "other"; }],
  ["foreign task", (run: Row) => { run.nativeIssueId = "other"; }],
] as const)("keeps %s fatal", (_label, change) => {
  const state = snapshot(); change(state.taskRuns[0]!);
  expect(() => validateAgentTaskState(context, "task", state, 1, [], Date.now() + 5_000)).toThrow();
});

it("never counts a pending recovery as settled even if the task snapshot says done", () => {
  const state = snapshot(); state.currentIssue.status = "done";
  expect(agentTaskSettled(state, 1)).toBe(false);
});

it("keeps the original campaign deadline when recovery never completes", async () => {
  vi.useFakeTimers();
  const state = snapshot(), deadline = Date.now() + 2_000;
  const pending = waitFor(deadline, async () => {
    validateAgentTaskState(context, "task", state, 1, [], deadline);
    return state;
  }, value => agentTaskSettled(value, 1), "agent_task_not_completed");
  const assertion = expect(pending).rejects.toMatchObject({ code: "agent_task_not_completed" });
  await vi.advanceTimersByTimeAsync(2_000);
  await assertion;
});


it.each([null, undefined])("accepts an explicitly scheduled same-run retry with successor %s", successor => {
  const state = snapshot(); state.taskRuns[0]!.execution.successorRunId = successor;
  expect(() => validateAgentTaskState(context, "task", state, 1, [], Date.now() + 5_000)).not.toThrow();
  expect(() => validateAgentTaskState(context, "task", state, 1)).toThrow("agent_run_failed");
  expect(() => validateAgentTaskState(context, "task", state, 0, [], Date.now() + 5_000)).toThrow("agent_task_binding_mismatch");
});
