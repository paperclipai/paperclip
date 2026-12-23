import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE,
  pluginTaskOperationFailureMessage,
} from "./plugin-task-error.js";

describe("pluginTaskOperationFailureMessage", () => {
  it("returns the runner revision mismatch message instead of the generic unavailable message", () => {
    const expected =
      "The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.";

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "describe", errorCode: "runner_revision_mismatch", rpcErrorCode: "worker_error", retryable: true },
        "runner_revision_mismatch",
        null,
      ),
    ).toBe(expected);

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", errorCode: "runner_revision_mismatch" },
        null,
        null,
      ),
    ).toBe(expected);
  });

  it("keeps the default unavailable message and non-retryable / workspace failure messages for other failures", () => {
    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "timeout", cause: "rpc_timeout", retryable: true },
        null,
        null,
      ),
    ).toBe(DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE);

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "capability_denied", cause: "capability_denied", retryable: false },
        null,
        null,
      ),
    ).toContain("automatic retry is disabled");

    expect(
      pluginTaskOperationFailureMessage(
        { operation: "submit", rpcErrorCode: "worker_error", workspaceFailureReason: "storage_grant_unavailable", retryable: false },
        null,
        "storage_grant_unavailable",
      ),
    ).toBe("Project storage access is unavailable or out of date; reconcile the project's storage before retrying");
  });
});
