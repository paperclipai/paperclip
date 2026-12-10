import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { ExecutionBlockerNotice } from "./ExecutionBlockerNotice";

const basePresentation: TaskInterruptionPresentation = {
  intentId: null,
  responsibility: "system",
  state: "failed",
  nextRetryAt: null,
  canRetry: true,
  userAction: null,
  sourceRunIds: ["failed-run"],
  observedRunId: "failed-run",
};

describe("ExecutionBlockerNotice", () => {
  it("renders workspace storage incompatibility guidance instead of the generic failure banner", () => {
    const message =
      "The agent did not start because the project that stores this task's files uses workspace storage that the agent's environment cannot use. " +
      "Assign the task to an agent whose environment can use this project's workspace storage, or choose a workspace from a project for this agent's environment, then press Retry.";
    const html = renderToStaticMarkup(
      <ExecutionBlockerNotice
        presentation={{
          ...basePresentation,
          retryWait: {
            reason: "project_storage_environment_incompatible",
            message,
          },
        }}
        canRetry
        onRetry={() => {}}
      />,
    );
    expect(html).toContain("uses workspace storage that the agent&#x27;s environment cannot use");
    expect(html).toContain("choose a workspace from a project for this agent&#x27;s environment");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Couldn’t finish this attempt. Your message is saved.");
  });

  it("hides the Retry button when the viewer cannot retry", () => {
    const html = renderToStaticMarkup(
      <ExecutionBlockerNotice
        presentation={{
          ...basePresentation,
          retryWait: {
            reason: "remote_workspace_environment_incompatible",
            message: "The agent did not start because this task's saved workspace is kept in remote workspace storage.",
          },
        }}
        canRetry={false}
        onRetry={() => {}}
      />,
    );
    expect(html).toContain("kept in remote workspace storage");
    expect(html).not.toContain("data-testid=\"task-execution-retry\"");
  });
});
