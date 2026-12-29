import { describe, expect, it } from "vitest";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("remote workspace environment configuration notice", () => {
  it("names the saved remote workspace instead of a missing secret", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "remote_workspace_environment_incompatible", environmentDriver: "plugin", adapterType: "paperclip_runner",
    });

    expect(notice).toEqual({
      title: "Saved workspace needs a compatible environment",
      body: "The agent did not start because this task's saved workspace is kept in remote workspace storage, "
        + "and the agent's environment cannot use it. Only a Paperclip Runner agent in a sandbox environment, or a supported agent in an SSH environment, can continue this workspace.",
      nextAction: "Assign the task to an agent whose environment can use this saved workspace, or change this agent's environment, then press Retry.",
      tone: "danger",
    });
    expect(JSON.stringify(notice)).not.toMatch(/secret/i);
  });

  it.each([
    [true, "To continue the saved work, assign the task back to the agent that keeps its saved workspace, then press Retry. "
      + "Another agent in that environment starts in a new workspace."],
    [false, "To continue the saved work, change this agent's environment back to the one that keeps its saved workspace, "
      + "then press Retry."],
  ])("names a saved plugin workspace kept in another environment (another agent owns it: %s)", (retainedByAnotherAgent, nextAction) => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "retained_workspace_environment_incompatible", environmentDriver: "plugin", adapterType: "paperclip_runner",
      retainedByAnotherAgent,
    });

    expect(notice).toEqual({
      title: "Saved workspace is in another environment",
      body: "The agent did not start because this task's saved workspace is kept in another environment, "
        + "and the agent's environment cannot use it. The saved workspace was not changed.",
      nextAction,
      tone: "danger",
    });
    expect(JSON.stringify(notice)).not.toMatch(/secret/i);
  });
});
