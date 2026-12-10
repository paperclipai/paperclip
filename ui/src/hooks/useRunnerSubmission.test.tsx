// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import type { IssueChatComment } from "../lib/issue-chat-messages";
import { ExecutionBlockerNotice } from "../components/ExecutionBlockerNotice";
import { useRunnerSubmission } from "./useRunnerSubmission";

it("settles a newer saved message while the same Retry explanation remains visible", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const wait: TaskInterruptionPresentation = { intentId: "retry", responsibility: "system", state: "failed",
    canRetry: true, nextRetryAt: null, userAction: null, observedRunId: "failed-run", sourceRunIds: ["failed-run"],
    retryWait: { reason: "remote_cleanup", message: "Retry is waiting for the previous environment to stop. Your message is saved." } };
  function View({ interruption = wait, comments = [] }: { interruption?: TaskInterruptionPresentation; comments?: IssueChatComment[] }) {
    const submission = useRunnerSubmission({ issueId: "task", agentId: "agent", agent: { status: "idle" },
      issueStatus: "blocked", runId: null, comments, interruption });
    return <><button onClick={() => submission.begin("message")}>Send</button>
      {submission.pending && <span>{submission.takingLonger ? "Taking longer than usual…" : "Thinking"}</span>}
      <ExecutionBlockerNotice presentation={interruption} canRetry onRetry={() => {}} /></>;
  }
  try {
    await act(async () => root.render(<View />));
    await act(async () => container.querySelector("button")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(container.textContent).toContain("Taking longer than usual…");
    const comments: IssueChatComment[] = [{ id: "comment", clientRequestId: "message", companyId: "company", issueId: "task",
      authorType: "user", authorAgentId: null, authorUserId: "board", body: "Keep my saved message.",
      presentation: null, metadata: null, createdAt: new Date(), updatedAt: new Date() }];
    await act(async () => root.render(<View comments={comments} />));
    expect(container.textContent).toContain("Taking longer than usual…");
    await act(async () => root.render(<View comments={comments} interruption={{ ...wait, intentId: "new-message-receipt" }} />));
    expect(container.textContent).not.toContain("Taking longer than usual…");
    expect(container.textContent).not.toContain("Thinking");
    expect(container.textContent).toContain(wait.retryWait!.message);
  } finally {
    await act(async () => root.unmount()); container.remove(); vi.useRealTimers();
  }
});

it("ends reopened startup on a later completion, but keeps a normal terminal note idle", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  function View({ status }: { status: string }) {
    const submission = useRunnerSubmission({ issueId: "task", agentId: "agent", agent: { status: "idle" },
      issueStatus: status, runId: null, comments: [] });
    return <><button onClick={() => submission.begin("message", undefined, true)}>Reopen</button>
      <button onClick={() => submission.begin("note")}>Note</button>
      {submission.pending && <span>Starting response</span>}</>;
  }
  try {
    await act(async () => root.render(<View status="done" />));
    await act(async () => container.querySelectorAll("button")[1].click());
    expect(container.textContent).not.toContain("Starting response");
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toContain("Starting response");
    await act(async () => root.render(<View status="todo" />));
    expect(container.textContent).toContain("Starting response");
    await act(async () => root.render(<View status="done" />));
    expect(container.textContent).not.toContain("Starting response");
  } finally {
    await act(async () => root.unmount()); container.remove();
  }
});

it("clears pending optimistic startup immediately when cancelled for its attempt", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  function View() {
    const submission = useRunnerSubmission({ issueId: "task", agentId: "agent", agent: { status: "idle" },
      issueStatus: "todo", runId: null, comments: [] });
    return <>
      <button onClick={() => submission.begin("message")}>Send</button>
      <button onClick={() => submission.cancel(submission.attemptId)}>Stop</button>
      {submission.pending && <span>Starting response</span>}
    </>;
  }
  try {
    await act(async () => root.render(<View />));
    await act(async () => container.querySelectorAll("button")[0].click());
    expect(container.textContent).toContain("Starting response");
    await act(async () => container.querySelectorAll("button")[1].click());
    expect(container.textContent).not.toContain("Starting response");
  } finally {
    await act(async () => root.unmount()); container.remove();
  }
});

it("keeps a newer submission pending when an older Stop finishes", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  let latest!: ReturnType<typeof useRunnerSubmission>;
  function View() {
    latest = useRunnerSubmission({ issueId: "task", agentId: "agent", agent: { status: "idle" },
      issueStatus: "todo", runId: null, comments: [] });
    return latest.pending ? <span>Starting response</span> : null;
  }
  try {
    await act(async () => root.render(<View />));
    let firstAttempt: number | null = null;
    let secondAttempt: number | null = null;
    await act(async () => { firstAttempt = latest.begin("message-1"); });
    await act(async () => { secondAttempt = latest.begin("message-2"); });
    expect(latest.pending).toBe(true);
    expect(latest.attemptId).toBe(secondAttempt);

    await act(async () => { latest.cancel(firstAttempt); });
    expect(latest.pending).toBe(true);
    expect(latest.attemptId).toBe(secondAttempt);

    await act(async () => { latest.cancel(secondAttempt); });
    expect(latest.pending).toBe(false);
    expect(latest.attemptId).toBeNull();
  } finally {
    await act(async () => root.unmount()); container.remove();
  }
});
