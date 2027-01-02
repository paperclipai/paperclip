import { expect, it } from "vitest";
import { projectTaskInterruption } from "./task-interruption-presentation.js";

it.each([false, true])("does not offer Retry on backlog with a pending question: %s", question => {
  const issue = { id: "task", companyId: "company", status: "blocked", assigneeAgentId: "agent", projectId: null };
  const run = { id: "run", agentId: "agent", status: "failed", scheduledRetryAt: null,
    errorCode: "native_session_interrupted", error: null, livenessState: null, resultJson: null };
  const input = { run, agent: { status: "idle", pauseReason: null }, paused: false, approval: false, question };
  expect(projectTaskInterruption(issue, input)).toMatchObject({ canRetry: true });
  expect(projectTaskInterruption({ ...issue, status: "backlog" }, input)).toMatchObject({ canRetry: false });
  expect(projectTaskInterruption({ ...issue, status: "todo" }, input)).toMatchObject({ canRetry: true });
});
