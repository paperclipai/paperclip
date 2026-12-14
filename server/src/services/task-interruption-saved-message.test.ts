import { describe, expect, it } from "vitest";
import { projectTaskInterruption } from "./task-interruption-presentation.js";

const issue = { id: "task", companyId: "company", status: "blocked", assigneeAgentId: "agent", projectId: null };
const run = { id: "run", agentId: "agent", status: "failed", scheduledRetryAt: null,
  errorCode: "native_provider_terminal_failed", error: null, livenessState: null, resultJson: null };
const agent = { status: "idle", pauseReason: null };

describe("saved message copy", () => {
  const retry = { id: "retry", requestedAt: new Date(Date.now() - 60_000), sourceRunId: run.id };
  it("does not claim a saved message for a failed attempt that carried none", () => {
    const presentation = projectTaskInterruption(issue, { run, agent, paused: false, approval: false });
    expect(presentation).toMatchObject({ state: "failed", canRetry: true });
    expect(presentation).not.toHaveProperty("hasSavedInput");
    for (const reason of ["remote_cleanup", "decision_pending", "unknown-reason"]) {
      const shown = projectTaskInterruption(issue, { run, agent, wait: { ...retry, executionWaitReason: reason },
        paused: false, approval: false });
      expect(shown?.retryWait?.message).toMatch(/^Retry is waiting /);
      expect(shown?.retryWait?.message).not.toContain("Your message is saved.");
    }
    const unidentified = projectTaskInterruption(issue, { run, agent, unidentifiedLaunchConfirmable: true,
      wait: { ...retry, executionWaitReason: "process_identity_missing" }, paused: false, approval: false });
    expect(unidentified).toMatchObject({ userAction: "confirm_run_stopped" });
    expect(unidentified?.retryWait?.message).not.toContain("Your message is saved.");
  });
  it("keeps the sentence when the run, a queued message or the Retry carried saved input", () => {
    for (const input of [{ run: { ...run, hasSavedInput: true } }, { run, wait: { ...retry, hasSavedInput: true } },
      { run, retryWait: { ...retry, hasSavedInput: true }, wait: { id: "message", requestedAt: new Date(Date.now() - 60_000) } }]) {
      expect(projectTaskInterruption(issue, { agent, paused: false, approval: false, ...input }))
        .toMatchObject({ state: "failed", hasSavedInput: true });
    }
    expect(projectTaskInterruption(issue, { run: { ...run, hasSavedInput: true }, agent,
      wait: { ...retry, executionWaitReason: "remote_cleanup" }, paused: false, approval: false })?.retryWait)
      .toEqual({ reason: "remote_cleanup", message: "Retry is waiting for the previous environment to stop. Your message is saved." });
  });
});
