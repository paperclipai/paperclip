import { describe, expect, it } from "vitest";
import { NativeProviderTerminalFailure } from "../../vendor/paperclip-runner/index.js";
import { continuesAutomatically } from "../continuation-cause.js";
import { isSpawnLikeFailureMessage } from "../heartbeat/retries.js";
import { nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "./native-session-executor.js";
import {
  describeNativeRunConfigurationLimit,
  isNativeRunPayloadTooLarge,
  NATIVE_RUN_PAYLOAD_TOO_LARGE,
} from "./native-run-payload-too-large.js";

describe("a native run whose setup is too large for the runner", () => {
  it("distinguishes catalog overflow from an oversized schema without advising disconnection", () => {
    const count = describeNativeRunConfigurationLimit("authorized tool set exceeds the operation limit");
    const schema = describeNativeRunConfigurationLimit("Codex tool input schema exceeds the 1 MiB limit");
    expect(count.message).toContain("too many tools");
    expect(schema.message).toContain("1 MiB");
    for (const failure of [
      count, schema,
      describeNativeRunConfigurationLimit("ACPX sidecar request exceeds the frame limit"),
      describeNativeRunConfigurationLimit("command_payload_too_large"),
    ]) {
      expect(failure.message).not.toMatch(/turn off|disable|disconnect/i);
    }
  });

  it.each([
    "durable_prp_canonical_json_too_large",
    "runner_ingress_unavailable: command_payload_too_large",
    "native_run_payload_too_large",
    "PRP command run.prepare failed: Codex arguments exceed the bounded launch contract",
    "PRP command run.prepare failed: Codex instructions exceed the 1 MiB limit",
    "PRP command run.prepare failed: Codex authorized tool set exceeds the operation limit",
    "PRP command run.prepare failed: Codex tool input schema exceeds the 1 MiB limit",
    "PRP command run.prepare failed: AgentCore context exceeds the Harness skill-source limit",
    "PRP command run.prepare failed: AgentCore context exceeds the aggregate file limit",
    "PRP command run.prepare failed: AgentCore context exceeds the aggregate byte limit",
    "PRP command run.prepare failed: managed runtime context exceeds the provider skill limit",
    "PRP command run.prepare failed: managed runtime context exceeds the aggregate file limit",
    "PRP command run.prepare failed: managed runtime context exceeds the aggregate byte limit",
    "PRP command session.open failed: ACPX sidecar request exceeds the frame limit",
    "PRP command run.prepare failed: ACPX system instructions exceed their bounded contract",
    "PRP command run.prepare failed: ACPX authorized tools are invalid: authorized tool set exceeds the operation limit",
    "runtime context bundle exceeds its bound",
    "runtime context bundle is empty or exceeds its bound",
    "Cursor Cloud instructions are empty or exceed the inline delivery bound",
    "Cursor Cloud instruction/skill assets exceed the 1 MiB inline delivery bound",
    "Cursor Cloud asset is unsupported or exceeds its bound",
    "Cursor Cloud asset is binary or exceeds its inline bound",
    "Cursor Cloud rendered instruction/skill payload exceeds 1 MiB",
    "The encoded Cursor Cloud request exceeds the client limit. Reduce the task or instructions before retrying; no provider request was sent.",
    "runner_skill_file_size_limit: skill exceeds 16 MiB",
    "spawn claude E2BIG",
    'Failed to start command "claude" in "/workspace": spawn claude E2BIG',
    "E2BIG: argument list too long, spawn",
  ])("stops on the first attempt with 0 retries for %s instead of retrying the same setup", message => {
    const code = nativeSessionFailureSourceCode(new Error(message));
    expect(code).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    expect(nativeSessionFailureDisposition(1, new Date(), code)).toEqual({
      phase: "terminal_failure", failureCode: NATIVE_RUN_PAYLOAD_TOO_LARGE, nextAttemptAt: null });
  });

  it("classifies a NativeProviderTerminalFailure carrying a run.prepare skill/config limit as permanent payload too large", () => {
    const failure = new NativeProviderTerminalFailure(
      "invalid_request",
      false,
      "AgentCore context exceeds the Harness skill-source limit",
    );
    const code = nativeSessionFailureSourceCode(failure);
    expect(code).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    expect(nativeSessionFailureDisposition(1, new Date(), code)).toEqual({
      phase: "terminal_failure", failureCode: NATIVE_RUN_PAYLOAD_TOO_LARGE, nextAttemptAt: null });
  });

  it("does not misclassify unrelated transient or provider output frame errors", () => {
    expect(nativeSessionFailureSourceCode(new Error("native_session_lease_lost"))).not.toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    expect(nativeSessionFailureSourceCode(new Error("provider_process_exited"))).not.toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    expect(
      nativeSessionFailureSourceCode(new Error("provider_frame_too_large: harness stdout frame exceeded 4194304 bytes")),
    ).toBe("provider_frame_too_large");
  });

  it("finds the oversized setup inside a wrapped runner failure", () => {
    const wrapped = new Error("runner_ingress_unavailable: runnerd exited", { cause: new Error("durable_prp_canonical_json_too_large") });
    expect(nativeSessionFailureSourceCode(wrapped)).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    const aggregate = new AggregateError([new Error("unrelated"), new Error("command_payload_too_large")], "transport failed");
    expect(nativeSessionFailureSourceCode(aggregate)).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
  });

  it("keeps naming the oversized setup when the sandbox disk is also full", () => {
    expect(nativeSessionFailureSourceCode(new Error("durable_prp_canonical_json_too_large"), true)).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
  });

  it("classifies errno E2BIG errors as non-retryable payload limit and excludes them from transient spawn retries", () => {
    const errnoError = Object.assign(new Error("spawn codex"), { code: "E2BIG" });
    expect(isNativeRunPayloadTooLarge(errnoError)).toBe(true);
    expect(nativeSessionFailureSourceCode(errnoError)).toBe(NATIVE_RUN_PAYLOAD_TOO_LARGE);
    expect(describeNativeRunConfigurationLimit(errnoError)).toMatchObject({
      manageSkills: true,
      message: expect.stringContaining("E2BIG"),
    });

    expect(isSpawnLikeFailureMessage('Failed to start command "claude" in "/work": spawn claude E2BIG')).toBe(false);
    expect(isSpawnLikeFailureMessage("spawn claude E2BIG")).toBe(false);
    expect(isSpawnLikeFailureMessage("sh: 1: claude: Argument list too long")).toBe(false);
    expect(isSpawnLikeFailureMessage("spawn claude ENOENT")).toBe(true);

    expect(
      continuesAutomatically({
        status: "failed",
        errorCode: NATIVE_RUN_PAYLOAD_TOO_LARGE,
        retryOfRunId: "prev-run",
        scheduledRetryReason: null,
        contextSnapshot: { wakeReason: "issue_continuation_needed" },
      }),
    ).toBe(false);
  });
});
