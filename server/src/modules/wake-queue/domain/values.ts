// Small, shared domain values for the wake-queue module: string readers, the
// two failed-run codes, and the recovery retry reason they gate. The
// application and adapter layers both need these, so they live here once
// instead of twice.

import { DEFERRED_WAKE_CONTEXT_KEY } from "../../../lib/queued-comment-context.js";

export function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function parseObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export const QUEUED_MESSAGE_DISCARD_REASON = "Queued message discarded before dispatch";
export const WORKSPACE_VALIDATION_FAILURE_CODE = "workspace_validation_failed";
export const CONFIGURATION_INCOMPLETE_FAILURE_CODE = "configuration_incomplete";
export const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON = "execution_review_participant_recovery";

export function isWorkspaceValidationFailedRun(run: { errorCode: string | null }): boolean {
  return run.errorCode === WORKSPACE_VALIDATION_FAILURE_CODE;
}

// The wake reasons and payload/context markers that prove a person asked the
// agent to act on the agent's own pending work — the board wake/run controls,
// retries, recovery actions, resolving the agent's interaction or approval,
// or asking for a resume. Everything the gates read is already persisted on
// the wakeup request row (`reason`, `payload`, and the snapshot embedded
// under the deferred-wake context key), so wake admission, queued-run claim,
// and the execution-start gate classify one request identically.
export const PERSON_RECOVERY_WAKE_REASONS = new Set([
  "retry_failed_run",
  "task_retry",
  "issue_recovery_action_restored",
]);

const PERSON_RECOVERY_WAKE_MARKERS = [
  "manualUserWake",
  "taskRetry",
  "recoveryActionId",
  "interactionId",
  "approvalId",
  "resumeIntent",
  "interruptedRunId",
  "taskRetryRequestId",
  "failedRunId",
] as const;

/**
 * Whether a user-attributed wake is a person-requested recovery action
 * rather than ordinary user-authored work. A wake that is merely authored
 * by a person — an issue comment, an annotation reaction, an assignment, an
 * inbound chat message — carries none of these markers and must wait until
 * the agent's error clears instead of restarting provider execution.
 */
export function isPersonRecoveryWakeup(request: {
  requestedByActorType?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown> | null;
}): boolean {
  if (request.requestedByActorType !== "user") return false;
  const payload = parseObject(request.payload);
  const context = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
  // A Slack board comment is a person's message, not a recovery action: the
  // board path marks resumeIntent to reopen the issue, which is continuation
  // semantics, so its markers must not lift the errored-agent block.
  if (payload.slackBoardComment === true || context.slackBoardComment === true) {
    return false;
  }
  return (
    PERSON_RECOVERY_WAKE_REASONS.has(request.reason ?? "") ||
    PERSON_RECOVERY_WAKE_MARKERS.some(
      (key) => payload[key] != null || context[key] != null,
    )
  );
}

export function isConfigurationIncompleteFailedRun(run: { errorCode: string | null }): boolean {
  return run.errorCode === CONFIGURATION_INCOMPLETE_FAILURE_CODE || run.errorCode === "model_not_found" ||
    run.errorCode === "native_provider_model_rejected" || run.errorCode === "claude_cli_version_incompatible" ||
    run.errorCode === "dot_remote_workspace_access_unavailable";
}
