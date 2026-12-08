import { describe, expect, it } from "vitest";
import { environmentTaskErrorCodeData, JsonRpcCallError, PluginEnvironmentTaskError } from "@paperclipai/plugin-sdk";
import { RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { nativeSessionFailureSourceCode } from "./native-session-executor.js";

describe("native runner_revision_mismatch failure classification", () => {
  const executeEnvironmentTaskMismatch = () =>
    Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );

  it("classifies a typed executeEnvironmentTask runner_revision_mismatch error instead of native_session_interrupted", () => {
    expect(nativeSessionFailureSourceCode(executeEnvironmentTaskMismatch())).toBe(RUNNER_REVISION_MISMATCH_CODE);
  });

  it("classifies a wrapped JsonRpcCallError runner_revision_mismatch cause", () => {
    const rpc = new JsonRpcCallError({
      code: -32002,
      message: "The installed Runner does not match the expected revision",
      data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
    });
    expect(nativeSessionFailureSourceCode(new Error("Plugin Runner task failed", { cause: rpc }))).toBe(
      RUNNER_REVISION_MISMATCH_CODE,
    );
  });

  it("does not trust plain text without typed environment task error metadata", () => {
    expect(
      nativeSessionFailureSourceCode(
        new Error("Plugin-provided Runner execution operation unavailable: runner_revision_mismatch"),
      ),
    ).toBe("native_session_interrupted");
  });
});
