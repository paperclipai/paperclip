import { describe, expect, it } from "vitest";
import { deterministicRunAttachFailure, runAttachRefusedSavedSession } from "./native-run-attach-failure.js";
import {
  nativeSessionFailureDisposition,
  nativeSessionFailureSourceCode,
} from "./native-session-executor.js";
import {
  NATIVE_PROVIDER_SIDE_EFFECT_PENDING,
  NATIVE_PROVIDER_STATE_INCOMPATIBLE,
} from "./native-session-resume.js";

function runAttachFailure(message: string, classification?: string, sidecarRejection?: object): Error {
  return new Error(
    `native_session_recovery_failed: Error: PRP command run.attach failed: ${JSON.stringify({
      commandId: "command_prp_00000001",
      commandType: "run.attach",
      controllerSeq: 1,
      result: {
        code: "command_execution_failed",
        message,
        ...(sidecarRejection ? { sidecarRejection } : {}),
        ...(classification ? { classification } : {}),
      },
      status: "failed",
    })}`,
  );
}

describe("deterministic run.attach failure classification", () => {
  it.each([
    "run.attach requires the same settled ACPX provider profile and session",
    "ACPX run.attach changed runtime context outside a new authenticated run",
    "ACPX agent must name a known immutable profile",
    "ACPX provider descriptor does not match a qualified immutable profile",
    "ACPX descriptor identity conflicts with the durable runner identity",
    "run.attach authority changed an immutable session binding",
    "run.attach cannot change the durable Codex provider profile",
    "run.attach cannot change protected launch arguments",
    "run.attach tool contract could not be rebound: schema mismatch",
    "managed run.attach changed the session identity",
    "Kimi run.attach requires exact trusted candidate admission",
    "OpenCode run.prepare launch does not match the runner-owned qualified profile",
    "OpenCode runner launch profile changed across durable recovery",
  ])("classifies profile/session run.attach refusal as permanent native_provider_state_incompatible: %s", (message) => {
    const code = nativeSessionFailureSourceCode(runAttachFailure(message));
    expect(code).toBe(NATIVE_PROVIDER_STATE_INCOMPATIBLE);
    expect(nativeSessionFailureDisposition(1, new Date("2026-12-05T14:25:24Z"), code)).toEqual({
      phase: "terminal_failure",
      failureCode: NATIVE_PROVIDER_STATE_INCOMPATIBLE,
      nextAttemptAt: null,
    });
  });

  it.each([
    "run.attach could not settle tool calls left by a closed turn: pending call",
    "managed run.attach requires an idle session with no pending work",
    "run.attach requires a settled Codex provider session: pending_tool_call",
  ])("classifies unsettled/pending-work run.attach refusal as permanent native_provider_side_effect_pending: %s", (message) => {
    const code = nativeSessionFailureSourceCode(runAttachFailure(message));
    expect(code).toBe(NATIVE_PROVIDER_SIDE_EFFECT_PENDING);
    expect(nativeSessionFailureDisposition(1, new Date("2026-12-05T14:25:24Z"), code)).toEqual({
      phase: "terminal_failure",
      failureCode: NATIVE_PROVIDER_SIDE_EFFECT_PENDING,
      nextAttemptAt: null,
    });
  });

  it("classifies typed runner classifications even when message text changes", () => {
    expect(
      deterministicRunAttachFailure(runAttachFailure("reworded attach mismatch", "provider_state_incompatible").message),
    ).toBe(NATIVE_PROVIDER_STATE_INCOMPATIBLE);
    expect(
      deterministicRunAttachFailure(runAttachFailure("reworded attach refusal", "provider_attach_refused").message),
    ).toBe(NATIVE_PROVIDER_STATE_INCOMPATIBLE);
    expect(
      deterministicRunAttachFailure(runAttachFailure("reworded pending tool", "provider_side_effect_pending").message),
    ).toBe(NATIVE_PROVIDER_SIDE_EFFECT_PENDING);
  });

  it.each([
    ["ACPX_ADMISSION_IDENTITY", "ACPX recovery identity does not match the persisted runtime record", NATIVE_PROVIDER_STATE_INCOMPATIBLE],
    ["ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH", "changed detail", NATIVE_PROVIDER_STATE_INCOMPATIBLE],
    ["ACPX_ADMISSION_IDENTITY", "runtime admission verification timed out", "native_session_interrupted"],
  ])("uses the sidecar's session.open rejection during attach (%s, %s)", (code, message, expected) => {
    const failure = runAttachFailure("failed to start ACPX provider", undefined, { command: "session.open", code, message });
    const source = nativeSessionFailureSourceCode(failure);
    expect(source).toBe(expected);
    expect(nativeSessionFailureDisposition(1, undefined, source).phase)
      .toBe(expected === NATIVE_PROVIDER_STATE_INCOMPATIBLE ? "terminal_failure" : "retryable_failure");
  });

  it("requires the incompatible attachment to be the failing command", () => {
    const refusal = runAttachFailure("saved state is incompatible", "provider_state_incompatible").message;
    expect(runAttachRefusedSavedSession(refusal)).toBe(true);
    const pending = runAttachFailure("run.attach could not settle tool calls left by a closed turn", "provider_state_incompatible");
    expect(runAttachRefusedSavedSession(pending.message)).toBe(false);
    expect(deterministicRunAttachFailure(pending.message)).toBe(NATIVE_PROVIDER_SIDE_EFFECT_PENDING);
    expect(runAttachRefusedSavedSession(`provider output quoted: ${refusal}`)).toBe(false);
  });

  it.each([
    "ACPX provider restore failed: connection reset by peer",
    "failed to reopen provider transport: temporary network error",
    "unexpected transient error during attach",
  ])("keeps unrecognized/transient run.attach command_execution_failed errors retryable: %s", (message) => {
    const err = runAttachFailure(message);
    expect(deterministicRunAttachFailure(err.message)).toBeNull();
    const code = nativeSessionFailureSourceCode(err);
    expect(code).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, new Date("2026-12-05T14:25:24Z"), code)).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
    });
  });

  it("keeps transient run.attach timeouts retryable as native_session_interrupted", () => {
    const timeoutError = new Error("native_session_recovery_failed: Error: PRP command run.attach timed out");
    const code = nativeSessionFailureSourceCode(timeoutError);
    expect(code).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, new Date("2026-12-05T14:25:24Z"), code)).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
    });
  });
});
