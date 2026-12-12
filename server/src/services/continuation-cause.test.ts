import { describe, expect, it } from "vitest";
import {
  canContinueRecoveryRunAutomatically,
  continuationCauseIsSystemOwned,
  continuesAutomatically,
  isSystemOwnedFailureCode,
} from "./continuation-cause.js";
import { RUNNER_REVISION_MISMATCH_CODE, RUNNER_REVISION_WAIT_RETRY_REASON } from "./runner-revision-mismatch.js";
import { WORKSPACE_RUNTIME_UPDATING_CODE, WORKSPACE_RUNTIME_UPDATING_RETRY } from "./workspace-provider-failure.js";
import { STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_WAIT_RETRY_REASON } from "../storage/storage-unavailable.js";

describe("continuation-cause dedicated wait-retry classification", () => {
  it.each([
    { code: RUNNER_REVISION_MISMATCH_CODE, retryReason: RUNNER_REVISION_WAIT_RETRY_REASON },
    { code: WORKSPACE_RUNTIME_UPDATING_CODE, retryReason: WORKSPACE_RUNTIME_UPDATING_RETRY.retryReason },
    { code: STORAGE_UNAVAILABLE_CODE, retryReason: STORAGE_UNAVAILABLE_WAIT_RETRY_REASON },
  ])("excludes exhausted $code runs from generic automatic continuation", ({ code, retryReason }) => {
    const exhaustedRetryRun = {
      status: "failed",
      errorCode: code,
      error: "Dedicated bounded wait exhausted",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: retryReason,
      contextSnapshot: { wakeReason: "runner_revision_retry", retryReason },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };

    expect(isSystemOwnedFailureCode(code)).toBe(false);
    expect(continuationCauseIsSystemOwned(exhaustedRetryRun)).toBe(false);
    expect(canContinueRecoveryRunAutomatically(exhaustedRetryRun)).toBe(false);
    expect(continuesAutomatically(exhaustedRetryRun)).toBe(false);
  });

  it("still continues restart-class, pre-provider setup, and ordinary recovery runs automatically", () => {
    expect(continuesAutomatically({
      status: "failed",
      errorCode: "native_session_interrupted",
      error: "process interrupted",
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: null,
    })).toBe(true);

    expect(continuesAutomatically({
      status: "failed",
      errorCode: "remote_workspace_prepare_timeout",
      error: "workspace prepare timed out",
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(true);

    expect(continuesAutomatically({
      status: "failed",
      errorCode: "adapter_failed",
      error: "transient adapter failure",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: "transient_failure",
      contextSnapshot: { wakeReason: "transient_failure_retry" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: null,
    })).toBe(true);
  });
});
