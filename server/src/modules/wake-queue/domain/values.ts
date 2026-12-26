// Small, shared domain values for the wake-queue module: string readers, the
// two failed-run codes, and the recovery retry reason they gate. The
// application and adapter layers both need these, so they live here once
// instead of twice.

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

export {
  ISSUE_CONTINUATION_NEEDED_WAKE_REASON,
  ISSUE_RECOVERY_ACTION_RESTORED_WAKE_REASON,
  PERSON_RECOVERY_WAKE_REASONS,
  RETRY_FAILED_RUN_WAKE_REASON,
  TASK_RETRY_WAKE_REASON,
  isErroredAgentRecoveryWakeup,
  isPersonRecoveryWakeup,
} from "../../../lib/wake-reasons.js";

export function isConfigurationIncompleteFailedRun(run: { errorCode: string | null }): boolean {
  return run.errorCode === CONFIGURATION_INCOMPLETE_FAILURE_CODE || run.errorCode === "model_not_found" ||
    run.errorCode === "native_provider_model_rejected" || run.errorCode === "claude_cli_version_incompatible" ||
    run.errorCode === "dot_remote_workspace_access_unavailable";
}
