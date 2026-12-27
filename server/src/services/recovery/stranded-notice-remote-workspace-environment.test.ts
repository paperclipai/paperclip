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

  it("names a saved plugin workspace kept in another environment", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "retained_workspace_environment_incompatible", environmentDriver: "plugin", adapterType: "paperclip_runner",
      retainedByAnotherAgent: true,
    });

    expect(notice).toEqual({
      title: "Saved workspace is in another environment",
      body: "The agent did not start because this task's saved workspace is kept in another environment, "
        + "and the agent's environment cannot use it. The saved workspace was not changed.",
      nextAction: "Assign the task to an agent in the environment that keeps its saved workspace, "
        + "or change this agent's environment to that one, then press Retry.",
      tone: "danger",
    });
    expect(JSON.stringify(notice)).not.toMatch(/secret/i);
  });
});
