import { describe, expect, it } from "vitest";
import {
  NATIVE_HARNESS_STATE_MISMATCH,
  createRemoteWarmSessionUnprovenError,
  nativeSessionFailureDisposition,
  nativeSessionFailureSourceCode,
} from "./native-session-executor.js";
import { NATIVE_PROVIDER_STATE_INCOMPATIBLE } from "./native-session-resume.js";
import {
  NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE,
  NativePredecessorRetirementUnprovenError,
  findNativePredecessorRetirementUnproven,
} from "./predecessor-retirement.js";

describe("plugin Runner identity mismatch and remote warm session unproven classification", () => {
  const now = new Date("2026-12-18T00:00:00.000Z");

  it.each([
    ["wrapped resume identity mismatch", "native_session_recovery_failed: Error: Plugin Runner resume identity mismatch"],
    ["direct resume identity mismatch", "Plugin Runner resume identity mismatch"],
    ["state identity mismatch", "Plugin Runner state identity mismatch"],
    ["unwrapped remote warm session unproven", "runner_state_identity_mismatch: remote_warm_session_unproven"],
  ] as const)("classifies %s as permanent runner_harness_state_mismatch instead of retrying", (_label, message) => {
    const code = nativeSessionFailureSourceCode(new Error(message));
    expect(code).toBe(NATIVE_HARNESS_STATE_MISMATCH);
    const disposition = nativeSessionFailureDisposition(1, now, code);
    expect(disposition.phase).toBe("terminal_failure");
    expect(disposition.failureCode).toBe(NATIVE_HARNESS_STATE_MISMATCH);
    expect(disposition.nextAttemptAt).toBeNull();
  });

  it("wraps reused-sandbox remote_warm_session_unproven in NativePredecessorRetirementUnprovenError and preserves diagnostic cause", () => {
    const err = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-1" },
        remote: { providerLeaseId: "sandbox-lease-1", remoteCwd: "/workspace" },
      },
      { recovered: false, reason: "thread/read returned empty session" } as never,
    );
    const wrapped = findNativePredecessorRetirementUnproven(err);
    expect(wrapped).toBeInstanceOf(NativePredecessorRetirementUnprovenError);
    expect(wrapped?.predecessorRunId).toBe("prior-run-1");
    expect(wrapped?.providerLeaseId).toBe("sandbox-lease-1");
    expect(err.message).toContain("runner_state_identity_mismatch: remote_warm_session_unproven");
    expect(((err.cause as Error)?.cause as Error)?.message).toBe("thread/read returned empty session");

    const code = nativeSessionFailureSourceCode(err);
    expect(code).toBe(NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE);
    const disposition = nativeSessionFailureDisposition(1, now, code);
    expect(disposition.phase).toBe("terminal_failure");
    expect(disposition.nextAttemptAt).toBeNull();
  });

  it("does not wrap portable-move remote_warm_session_unproven as predecessor retirement and classifies it permanently", () => {
    const plain = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-2" },
        portableSourceTaskId: "source-task-1",
        remote: { providerLeaseId: "fresh-sandbox-2", remoteCwd: "/workspace" },
      },
      { reason: "portable checkpoint rejected" },
    );
    expect(findNativePredecessorRetirementUnproven(plain)).toBeNull();
    expect(nativeSessionFailureSourceCode(plain)).toBe(NATIVE_HARNESS_STATE_MISMATCH);
    expect(nativeSessionFailureDisposition(1, now, nativeSessionFailureSourceCode(plain)).phase).toBe("terminal_failure");

    const incompatible = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-2" },
        portableSourceTaskId: "source-task-1",
        remote: { providerLeaseId: "fresh-sandbox-2", remoteCwd: "/workspace" },
      },
      { reason: "provider state incompatible", failureClass: "provider_state_incompatible" },
    );
    expect(findNativePredecessorRetirementUnproven(incompatible)).toBeNull();
    expect(nativeSessionFailureSourceCode(incompatible)).toBe(NATIVE_PROVIDER_STATE_INCOMPATIBLE);
    expect(nativeSessionFailureDisposition(1, now, nativeSessionFailureSourceCode(incompatible)).phase).toBe("terminal_failure");
  });

  it("preserves retryable classification for transient recovery failures and never weakens journal_terminal_unsettled", () => {
    const transient = nativeSessionFailureSourceCode(
      new Error("native_session_recovery_failed: PRP command session.snapshot timed out"),
    );
    expect(transient).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, now, transient).phase).toBe("retryable_failure");

    const unsettled = nativeSessionFailureSourceCode(
      new Error("runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate; retirement_refused=journal_terminal_unsettled"),
    );
    expect(unsettled).not.toBe(NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE);
    expect(unsettled).not.toBe(NATIVE_HARNESS_STATE_MISMATCH);
  });

  it("exposes redacted diagnostic cause and RemoteRunnerRecoveryDiagnostic across deep cause chains", async () => {
    const { RemoteRunnerRecoveryError, readRemoteRunnerRecoveryError } = await import("./remote-runner-recovery-diagnostics.js");
    const recoveryError = new RemoteRunnerRecoveryError({
      stage: "process_verification",
      reason: "process_not_running",
      runnerLifecycle: "recoverable_failure",
      runnerSettled: true,
      runnerRecoverableFailure: "transport_reconnect_grace_exceeded",
      providerTurnIssued: false,
    });
    const adoptedExited = Object.assign(
      new Error("native_adopted_runner_exited: Authorization: Bearer sk-secret-token-value-1234", { cause: recoveryError }),
      {
        code: "runner_remote_process_identity_unavailable",
        remoteRunnerRecovery: recoveryError.remoteRunnerRecovery,
      },
    );
    const wrappedCause = new Error("transport wrapper", { cause: adoptedExited });
    const err = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-3" },
        remote: { providerLeaseId: "sandbox-lease-3", remoteCwd: "/workspace" },
      },
      { recovered: false, reason: "Authorization: Bearer sk-secret-token-value-1234", cause: wrappedCause } as never,
    );
    expect(err).toBeInstanceOf(NativePredecessorRetirementUnprovenError);
    expect(err.message).toContain("runner_state_identity_mismatch: remote_warm_session_unproven");
    expect(err.message).toContain("process_verification/process_not_running/recoverable_failure:transport_reconnect_grace_exceeded");
    expect(err.message).toContain("native_adopted_runner_exited");
    expect(err.message).not.toContain("sk-secret-token-value-1234");
    expect(readRemoteRunnerRecoveryError(err)).toEqual(recoveryError.remoteRunnerRecovery);

    // Depth-6 wrap (depth > 4) must still resolve through readRemoteRunnerRecoveryError.
    let deepWrapped: Error = recoveryError;
    for (let i = 1; i <= 6; i++) {
      deepWrapped = new Error(`wrapper-${i}`, { cause: deepWrapped });
    }
    expect(readRemoteRunnerRecoveryError(deepWrapped)).toEqual(recoveryError.remoteRunnerRecovery);

    // Cyclic cause chains must terminate cleanly without hanging.
    const cycleA = new Error("cycle-a") as Error & { cause?: unknown };
    const cycleB = new Error("cycle-b", { cause: cycleA });
    cycleA.cause = cycleB;
    expect(readRemoteRunnerRecoveryError(cycleA)).toBeNull();
    const cyclicErr = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-cycle" },
        remote: { providerLeaseId: "sandbox-lease-cycle", remoteCwd: "/workspace" },
      },
      { recovered: false, reason: "cyclic refusal", cause: cycleA } as never,
    );
    expect(cyclicErr).toBeInstanceOf(NativePredecessorRetirementUnprovenError);
    expect(cyclicErr.message).toContain("cycle-a");
  });

  it("surfaces the redacted underlying resume error chained under native_runner_resume_reconciliation_expired while keeping predecessor retirement fallback", () => {
    const resumeError = new Error(
      "Retained task outcome unavailable: Authorization: Bearer sk-secret-resume-token-9999",
    );
    const expired = new Error("native_runner_resume_reconciliation_expired", {
      cause: resumeError,
    });
    const err = createRemoteWarmSessionUnprovenError(
      {
        identity: { runId: "prior-run-expired" },
        remote: { providerLeaseId: "sandbox-lease-expired", remoteCwd: "/workspace" },
      },
      { recovered: false, reason: expired.message, cause: expired } as never,
    );
    expect(err).toBeInstanceOf(NativePredecessorRetirementUnprovenError);
    expect(err.message).toContain("native_runner_resume_reconciliation_expired");
    expect(err.message).toContain("Retained task outcome unavailable");
    expect(err.message).not.toContain("sk-secret-resume-token-9999");

    const code = nativeSessionFailureSourceCode(err);
    expect(code).toBe(NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE);
    const disposition = nativeSessionFailureDisposition(1, now, code);
    expect(disposition.phase).toBe("terminal_failure");
    expect(disposition.nextAttemptAt).toBeNull();
  });
});
