import { describe, expect, it } from "vitest";
import {
  canContinueRecoveryRunAutomatically,
  continuationCauseIsSystemOwned,
  continuesAutomatically,
  isRestartClassFailureCode,
  isSetupFailureBeforeProviderWork,
  isSystemOwnedFailureCode,
  isWaitRetryFailureCode,
  NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
  NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
} from "./continuation-cause.js";
import { STRANDED_KIND, strandedHoldContinuesAutomatically, strandedRunCauseIsTemporary } from "./recovery/stranded-hold-continuation.js";
import { RUNNER_REVISION_MISMATCH_CODE, RUNNER_REVISION_WAIT_RETRY_REASON } from "./runner-revision-mismatch.js";
import {
  WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
  WORKSPACE_RUNTIME_CAPACITY_CODE,
  WORKSPACE_RUNTIME_CAPACITY_RETRY,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_UPDATING_RETRY,
  WORKSPACE_STORAGE_INCOMPLETE_CODE,
  WORKSPACE_STORAGE_PENDING_CODE,
} from "./workspace-provider-failure.js";
import { STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_WAIT_RETRY_REASON } from "../storage/storage-unavailable.js";
import { PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE } from "./execution-workspace-policy.js";

describe("continuation-cause dedicated wait-retry classification", () => {
  it("excludes oversized provider input from automatic recovery", () => {
    const run = {
      status: "failed",
      errorCode: "provider_input_limit_exceeded",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: "transient_failure",
      contextSnapshot: { wakeReason: "transient_failure_retry" },
    };
    expect(canContinueRecoveryRunAutomatically(run)).toBe(false);
    expect(continuesAutomatically(run)).toBe(false);
  });

  it.each([
    { code: RUNNER_REVISION_MISMATCH_CODE, retryReason: RUNNER_REVISION_WAIT_RETRY_REASON, wakeReason: "runner_revision_retry", attempt: 10 },
    { code: WORKSPACE_RUNTIME_UPDATING_CODE, retryReason: WORKSPACE_RUNTIME_UPDATING_RETRY.retryReason, wakeReason: "runtime_update_retry", attempt: 30 },
    { code: WORKSPACE_RUNTIME_CAPACITY_CODE, retryReason: WORKSPACE_RUNTIME_CAPACITY_RETRY.retryReason, wakeReason: "runtime_capacity_retry", attempt: 120 },
    { code: STORAGE_UNAVAILABLE_CODE, retryReason: STORAGE_UNAVAILABLE_WAIT_RETRY_REASON, wakeReason: "storage_unavailable_retry", attempt: 10 },
    { code: WORKSPACE_STORAGE_PENDING_CODE, retryReason: "transient_failure", wakeReason: "transient_failure_retry", attempt: 2 },
    { code: WORKSPACE_STORAGE_INCOMPLETE_CODE, retryReason: "transient_failure", wakeReason: "transient_failure_retry", attempt: 2 },
    { code: WORKSPACE_RUNTIME_UNAVAILABLE_CODE, retryReason: "transient_failure", wakeReason: "transient_failure_retry", attempt: 2 },
    { code: PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE, retryReason: "transient_failure", wakeReason: "transient_failure_retry", attempt: 2 },
  ])("excludes exhausted $code runs from generic automatic continuation", ({ code, retryReason, wakeReason, attempt }) => {
    const exhaustedRetryRun = {
      status: "failed",
      errorCode: code,
      error: "Bounded workspace/wait retry exhausted",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: retryReason,
      scheduledRetryAttempt: attempt,
      contextSnapshot: {
        wakeReason,
        retryReason,
        executionRetryAccounting: { version: 1, failureRetries: retryReason === "transient_failure" ? attempt : 0, maxTurnContinuations: 0 },
      },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };

    expect(isWaitRetryFailureCode(code)).toBe(true);
    expect(isSystemOwnedFailureCode(code)).toBe(false);
    expect(continuationCauseIsSystemOwned(exhaustedRetryRun)).toBe(false);
    expect(canContinueRecoveryRunAutomatically(exhaustedRetryRun)).toBe(false);
    expect(continuesAutomatically(exhaustedRetryRun)).toBe(false);
    expect(continuesAutomatically({ ...exhaustedRetryRun, retryOfRunId: null, scheduledRetryReason: null, contextSnapshot: { wakeReason: "issue_assigned" } })).toBe(false);
  });

  it("continues a first run that a previous release ended with a refused saved session", () => {
    expect(continuesAutomatically({
      status: "failed",
      errorCode: "runner_harness_state_mismatch",
      error: "runner_ingress_unavailable: runnerd process failed: runner_harness_state_mismatch: resumed_unavailable",
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "External chat message received" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "opencode" } } },
      resultJson: null,
    })).toBe(true);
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

  it.each(["authentication", "permission"] as const)("never auto-continues %s provider failures even under restart or recovery error codes", category => {
    const providerFailure = {
      schema: "paperclip.provider-failure.v1",
      provider: "anthropic",
      phase: "turn",
      category,
      message: "Not logged in · Please run /login",
      retryability: "requires_action",
    };
    for (const errorCode of ["adapter_failed", "native_session_interrupted", "native_provider_terminal_failed"]) {
      const failedRun = {
        status: "failed",
        errorCode,
        error: providerFailure.message,
        retryOfRunId: "11111111-1111-4111-8111-111111111111",
        scheduledRetryReason: "transient_failure",
        contextSnapshot: { wakeReason: "issue_continuation_needed" },
        runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
        resultJson: { providerFailure },
      };
      expect(continuationCauseIsSystemOwned(failedRun)).toBe(false);
      expect(canContinueRecoveryRunAutomatically(failedRun)).toBe(false);
      expect(continuesAutomatically(failedRun)).toBe(false);
      const now = new Date("2026-12-12T18:00:00Z");
      const strandedRun = {
        agentId: "agent-1",
        status: failedRun.status,
        errorCode: failedRun.errorCode,
        error: failedRun.error,
        finishedAt: new Date(now.getTime() - 60_000),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        providerFailure,
        retryOfRunId: failedRun.retryOfRunId,
        scheduledRetryReason: failedRun.scheduledRetryReason,
        contextSnapshot: failedRun.contextSnapshot,
        runnerProfileJson: failedRun.runnerProfileJson,
      };
      expect(strandedRunCauseIsTemporary(strandedRun)).toBe(false);
      expect(strandedHoldContinuesAutomatically({ kind: STRANDED_KIND, ownerType: "board" }, strandedRun, "agent-1", now)).toBe(false);
    }
  });

  it("never auto-continues setup_failed runs with non-retryable workspaceProviderFailure, git auth failure, or provider access failure", () => {
    const nonRetryableRuns = [
      {
        label: "storage_grant_unavailable",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          workspaceProviderFailure: { kind: "provider", reason: "storage_grant_unavailable", retryable: false },
        },
        expectSystemOwned: false,
      },
      {
        label: "credential_unavailable",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          workspaceProviderFailure: { kind: "provider", reason: "credential_unavailable", retryable: false },
        },
        expectSystemOwned: false,
      },
      {
        label: "binding_mismatch",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          workspaceProviderFailure: { kind: "provider", reason: "binding_mismatch", retryable: false },
        },
        expectSystemOwned: true,
      },
      {
        label: "git authentication_failed",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
        },
        expectSystemOwned: false,
      },
      {
        label: "provider authentication failure",
        error: "setup failed",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "anthropic",
            phase: "startup",
            category: "authentication",
            message: "Not logged in",
            retryability: "requires_action",
          },
        },
        expectSystemOwned: false,
      },
      {
        label: "reviewed chat execution binding denial",
        error: "reviewed_chat_execution_binding_not_authorized",
        resultJson: {
          reviewedChatBinding: { denialReason: "principal_denied" },
        },
        expectSystemOwned: false,
      },
      {
        label: "reviewed chat execution binding denial with bootstrap marker",
        error: "reviewed_chat_execution_binding_not_authorized",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          reviewedChatBinding: { denialReason: "question_response_missing" },
        },
        expectSystemOwned: false,
      },
    ];

    for (const entry of nonRetryableRuns) {
      const firstRun = {
        status: "failed",
        errorCode: "setup_failed",
        error: "error" in entry && entry.error ? entry.error : "setup failed",
        retryOfRunId: null,
        scheduledRetryReason: null,
        contextSnapshot: { wakeReason: "issue_assigned" },
        runnerProfileJson: null,
        resultJson: entry.resultJson,
      };
      expect(isSetupFailureBeforeProviderWork(firstRun), `${entry.label}: isSetupFailureBeforeProviderWork`).toBe(false);
      expect(continuationCauseIsSystemOwned(firstRun), `${entry.label}: continuationCauseIsSystemOwned`).toBe(entry.expectSystemOwned);
      expect(continuesAutomatically(firstRun), `${entry.label}: continuesAutomatically (first)`).toBe(false);

      const restoredWakeRun = {
        ...firstRun,
        retryOfRunId: "11111111-1111-4111-8111-111111111111",
        contextSnapshot: { wakeReason: "issue_recovery_action_restored" },
      };
      if (!entry.expectSystemOwned) {
        expect(canContinueRecoveryRunAutomatically(restoredWakeRun), `${entry.label}: canContinueRecoveryRunAutomatically`).toBe(false);
        expect(continuesAutomatically(restoredWakeRun), `${entry.label}: continuesAutomatically (restored)`).toBe(false);
      }
    }

    const retryableSetupRun = {
      status: "failed",
      errorCode: "setup_failed",
      error: "Workspace storage operation is incomplete; retry the same workspace",
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: null,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "remote_incomplete", retryable: true },
      },
    };
    expect(isSetupFailureBeforeProviderWork(retryableSetupRun)).toBe(true);
    expect(continuationCauseIsSystemOwned(retryableSetupRun)).toBe(true);
    expect(continuesAutomatically(retryableSetupRun)).toBe(true);

    const predecessorRetirementFallbackRun = {
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
      error: "The previous run's session on this sandbox could not be retired",
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "codex" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
    expect(isSetupFailureBeforeProviderWork(predecessorRetirementFallbackRun)).toBe(true);
    expect(continuesAutomatically(predecessorRetirementFallbackRun)).toBe(true);
    expect(continuesAutomatically({ ...predecessorRetirementFallbackRun, resultJson: null })).toBe(false);

    const pluginTerminationUnconfirmedRun = {
      status: "failed",
      errorCode: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
      error: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
    expect(isRestartClassFailureCode(NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED)).toBe(false);
    expect(isSetupFailureBeforeProviderWork(pluginTerminationUnconfirmedRun)).toBe(true);
    expect(continuesAutomatically(pluginTerminationUnconfirmedRun)).toBe(true);
    expect(continuesAutomatically({ ...pluginTerminationUnconfirmedRun, resultJson: null })).toBe(false);

    const pluginLeaseMismatchRun = {
      status: "failed",
      errorCode: NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
      error: NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: null,
    };
    expect(isRestartClassFailureCode(NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH)).toBe(true);
    expect(isSetupFailureBeforeProviderWork(pluginLeaseMismatchRun)).toBe(false);
    expect(continuesAutomatically(pluginLeaseMismatchRun)).toBe(true);

    const portableOwnershipRun = {
      status: "failed",
      errorCode: "native_portable_task_ownership_unverified",
      error: "native_portable_task_ownership_unverified (reason: portable_claim_missing)",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned", freshContinuationIsolation: true },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "codex" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
    expect(isSystemOwnedFailureCode(portableOwnershipRun.errorCode)).toBe(false);
    expect(continuesAutomatically(portableOwnershipRun)).toBe(false);

    for (const stagingCode of [
      "paperclip_runner_attachment_staging_not_authorized",
      "paperclip_runner_attachment_staging_count_denied",
    ] as const) {
      const stagingRefusalRun = {
        ...portableOwnershipRun,
        errorCode: stagingCode,
        error: stagingCode,
        retryOfRunId: null,
        contextSnapshot: { wakeReason: "issue_assigned" },
      };
      expect(isSystemOwnedFailureCode(stagingCode)).toBe(false);
      expect(continuesAutomatically(stagingRefusalRun)).toBe(false);
    }
  });

  it.each([
    "secret_inactive",
    "version_inactive",
    "secret_deleted",
    "version_missing",
    "secret_team_access_denied",
    "secret_system_only",
    "secret_connection_oauth",
    "secret_scope_invalid",
    "binding_missing",
    "responsible_user_missing",
    "user_secret_missing",
  ] as const)("excludes %s recovery runs from automatic continuation", errorCode => {
    const recoveryRun = {
      status: "failed",
      errorCode,
      error: "Secret preflight failed",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: "transient_failure",
      contextSnapshot: { wakeReason: "issue_continuation_needed" },
      runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
    expect(isSystemOwnedFailureCode(errorCode)).toBe(false);
    expect(continuationCauseIsSystemOwned(recoveryRun)).toBe(false);
    expect(canContinueRecoveryRunAutomatically(recoveryRun)).toBe(false);
    expect(continuesAutomatically(recoveryRun)).toBe(false);
  });
});
