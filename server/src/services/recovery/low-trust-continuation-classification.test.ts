import { describe, expect, it } from "vitest";
import { continuesAutomatically, isPersonOwnedFailureCode } from "../continuation-cause.js";
import { isConfigurationIncompleteFailedRun } from "../../modules/wake-queue/domain/values.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../heartbeat/run-lifecycle.js";
import { TRUST_PRESET_DENY_REASONS } from "../trust-preset-resolver.js";
import { evaluateAssignedWork } from "./assigned-work-invariant.js";
import { classifyAdapterFailureForRecovery, classifyContinuationFailure } from "./service.js";
import { buildStrandedRecoveryEscalationNotice } from "./stranded-notice.js";

// Low-trust preflight denials are owner policy decisions: the same agent,
// task and boundary deny again on every attempt until a person changes them.
const LOW_TRUST_PREFLIGHT_DENIAL_CODES = [
  "binding_not_allowed",
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
  ...TRUST_PRESET_DENY_REASONS,
] as const;

function failedSetupRun(errorCode: string) {
  return {
    id: "run-1",
    status: "failed",
    errorCode,
    error: "denied",
    retryOfRunId: null,
    scheduledRetryReason: null,
    contextSnapshot: {},
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
  };
}

describe("low-trust preflight denial continuation", () => {
  it.each(LOW_TRUST_PREFLIGHT_DENIAL_CODES)(
    "does not queue a stranded-task continuation after a %s setup failure",
    (code) => {
      expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(code)).toBe(true);
      expect(continuesAutomatically(failedSetupRun(code) as never)).toBe(false);
      expect(classifyContinuationFailure(failedSetupRun(code) as never)).toMatchObject({
        kind: "non_retryable",
        maxAttempts: 0,
        errorCode: code,
      });
    },
  );

  it("shows the owner why a binding_not_allowed task stopped and what to change", () => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: "action-1",
      recoveryOwner: null,
      retryOffered: true,
      sourceRun: { id: "run-1", status: "failed", errorCode: "binding_not_allowed" },
    });
    expect(notice.presentation).toMatchObject({ title: "Secret not allowed by the low-trust boundary" });
    expect(notice.body).toContain("low-trust boundary");
    // A "system" notice is hidden from the task thread; this one needs the owner.
    expect(notice.metadata.recoveryResponsibility).toBe("user");
  });

  it.each([
    "paperclip_runner_attachment_staging_not_authorized",
    "paperclip_runner_attachment_staging_count_denied",
    "workspace_provider_failed",
    "github_auth_required",
    "github_repo_not_accessible",
  ] as const)(
    "treats %s as non-retryable for continuation recovery",
    (code) => {
      expect(continuesAutomatically(failedSetupRun(code) as never)).toBe(false);
      expect(classifyContinuationFailure(failedSetupRun(code) as never)).toMatchObject({
        kind: "non_retryable",
        maxAttempts: 0,
        errorCode: code,
      });
    },
  );

  it.each([
    ["github_auth_required", "GitHub authorization required"],
    ["github_repo_not_accessible", "GitHub repository not accessible"],
  ] as const)(
    "builds a user-owned recovery notice for %s instead of a generic retry-only notice",
    (errorCode, expectedTitle) => {
      const notice = buildStrandedRecoveryEscalationNotice({
        recoveryActionId: "action-1",
        recoveryOwner: null,
        retryOffered: true,
        sourceRun: { id: "run-1", status: "failed", errorCode },
      });
      expect(notice.presentation).toMatchObject({ title: expectedTitle });
      expect(notice.body).toContain("GitHub");
      expect(notice.body).not.toContain("tried to continue this task again");
      expect(notice.metadata.recoveryResponsibility).toBe("user");
      const recoverySection = notice.metadata.sections?.find((section) => section.title === "Recovery");
      const nextActionRow = recoverySection?.rows.find((row) => row.type === "key_value" && row.label === "Next action");
      expect(nextActionRow && nextActionRow.type === "key_value" ? nextActionRow.value : "").toContain("GitHub");
    },
  );

  it("treats dot_remote_workspace_access_unavailable as person-owned, configuration-incomplete, and non-retryable", () => {
    const code = "dot_remote_workspace_access_unavailable";
    expect(isPersonOwnedFailureCode(code)).toBe(true);
    expect(continuesAutomatically(failedSetupRun(code) as never)).toBe(false);
    expect(classifyContinuationFailure(failedSetupRun(code) as never)).toMatchObject({
      kind: "non_retryable",
      maxAttempts: 0,
      errorCode: code,
    });
    expect(classifyAdapterFailureForRecovery({ errorCode: code, error: code, resultJson: null })).toEqual({
      kind: "configuration_incomplete",
    });
    expect(isConfigurationIncompleteFailedRun({ errorCode: code })).toBe(true);
    expect(evaluateAssignedWork({
      issue: {
        status: "blocked",
        assigneeAgentId: "agent-1",
        assigneeUserId: null,
        hidden: false,
        blockedTransitionAt: new Date(1000),
        updatedAt: new Date(1000),
        createdAt: new Date(0),
        unblockOwner: null,
        monitorNextCheckAt: null,
        isConversation: false,
        awaitingFirstMessage: false,
      },
      activeRuns: [],
      latestRun: {
        id: "run-1",
        agentId: "agent-1",
        status: "failed",
        runtimeMode: "native",
        errorCode: code,
        finishedAt: new Date(1000),
        settlingUntil: null,
        operatorStopped: false,
      },
      pendingWakes: 0,
      nativeRecoveryPending: false,
      sessionGoal: null,
      interruption: null,
      pendingInteractions: 0,
      pendingApprovals: 0,
      openBlockers: 0,
      openChildren: 0,
      reviewPending: false,
      activeRecoveryAction: { cause: code, ownerType: "board", resumeAt: null },
      agent: { status: "idle", invokable: true },
      companyPaused: false,
      pauseHold: false,
      budgetStop: false,
      blockedBy: "system",
    }, new Date(10_000_000))).toEqual({ kind: "ok", clause: "waiting", reason: "credential" });
  });
});
