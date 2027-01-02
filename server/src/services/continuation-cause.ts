import { sql, type SQL } from "drizzle-orm";
import type { heartbeatRuns } from "@paperclipai/db";
import { CLAUDE_CODE_VERSION_FAILURE } from "./claude-code-version-failure.js";
import { LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE } from "./low-trust-external-provider-reason.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "./antigravity-swarm-refusal.js";
import { CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE } from "./chat-control-recovery-stop.js";
import { PROVIDER_INPUT_LIMIT_ERROR_CODE } from "./provider-input-limit.js";

/**
 * Run failure codes that only a person can resolve (the test for each: did a
 * person fail to do something, or did the system fail to carry it forward? Only
 * the first belongs here; e.g. a lost carry-over of a Retry's authorization,
 * `continuation_user_authorization_missing`, is the system's): they stopped the work, a
 * credential or access they must share, a configuration choice they must make,
 * a budget stop, or a provider usage limit that is waiting as designed. Every
 * other code, including codes that do not exist yet, gets the fallback.
 */
import { TRUST_PRESET_DENY_REASONS } from "./trust-preset-resolver.js";
import {
  WORKSPACE_PROVIDER_FAILED_CODE,
  WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_CAPACITY_CODE,
  WORKSPACE_STORAGE_INCOMPLETE_CODE,
  WORKSPACE_STORAGE_PENDING_CODE,
} from "./workspace-provider-failure.js";
import { PLUGIN_TASK_OPERATION_FAILED_CODE, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE } from "./plugin-task-error-codes.js";
import { PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE } from "./plugin-workspace-lifecycle-error.js";
import { REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE } from "./remote-workspace-authority-error.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";
import { STORAGE_UNAVAILABLE_CODE } from "../storage/storage-unavailable.js";
import { NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH } from "./native-runtime/remote-recovery-lease-mismatch.js";
import { NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE } from "./native-runtime/predecessor-retirement.js";
import { PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX } from "./plugin-task-ownership.js";
import {
  PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE,
  PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE,
} from "./execution-workspace-policy.js";
import {
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED,
} from "./native-runtime/native-staged-attachment-diagnostics.js";
import { isProviderAccessActionRequired, providerAccessFailureSql } from "./ai-auth-failure.js";
import {
  REVIEWED_CHAT_BINDING_DENIAL_REASONS,
  REVIEWED_CHAT_BINDING_NOT_AUTHORIZED,
  readReviewedChatBindingDenialReason,
} from "./reviewed-chat-binding-diagnostics.js";

export const NON_RETRYABLE_PREFLIGHT_FAILURE_CODES = new Set<string>([
  "project_access_denied",
  "permission_denied",
  "github_repo_not_accessible",
  "github_auth_required",
  "codex_auth_required",
  "ephemeral_execution_configuration_required",
  "task_workspace_binding_unavailable",
  "plugin_workspace_owner_mismatch",
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
  LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE,
  "binding_not_allowed",
  "binding_missing",
  "secret_inactive",
  "version_inactive",
  "secret_deleted",
  "version_missing",
  "secret_team_access_denied",
  "secret_system_only",
  "secret_connection_oauth",
  "secret_scope_invalid",
  "responsible_user_missing",
  "user_secret_missing",
  ...TRUST_PRESET_DENY_REASONS,
  "chat_failed_run_retry_not_authorized",
  CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
  PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE,
  // A requested /swarm that cannot run waits for the user (send /swarm again or Retry).
  ANTIGRAVITY_SWARM_UNAVAILABLE,
]);

export const PERSON_OWNED_FAILURE_CODES = [
  // A person stopped or paused the work.
  "cancelled", "operator_cancelled", "operator_interrupted", "issue_cancelled", "issue_paused", "agent_paused",
  // A credential, secret or access the person must share.
  "configuration_incomplete", "slack_configuration_incomplete", "signing_secret_unconfigured",
  "user_secret_missing", "user_secret_definition_missing", "user_secret_definition_inactive",
  "secret_inactive", "version_inactive", "secret_deleted", "version_missing",
  "secret_team_access_denied", "binding_missing", "responsible_user_missing",
  "github_access_denied", "github_app_installation_suspended", "github_repo_outside_app_installations", "github_repo_not_accessible", "github_auth_required", "project_access_denied",
  "permission_denied", "responsible_user_unauthorized", "oauth_access_projection_disabled",
  "acpx_auth_required", "codex_auth_required", "claude_auth_required", "provider_auth_failed", "hermes_gateway_auth_failed",
  // A configuration choice the person must change.
  "native_provider_model_rejected", "provider_tool_definition_invalid", "turn_limit_exhausted", CLAUDE_CODE_VERSION_FAILURE,
  PROVIDER_INPUT_LIMIT_ERROR_CODE,
  "dot_remote_workspace_access_unavailable",
  // Budget stops.
  "budget_blocked", "budget_hard_stop", "budget_exceeded",
  // Provider usage limits that wait (and resume) as designed.
  "provider_quota", "provider_limit_wait", "native_provider_usage_limit",
  // An approval the person must give.
  "approval_required", "formal_approval_unavailable",
] as const;

export function isPersonOwnedFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && (PERSON_OWNED_FAILURE_CODES as readonly string[]).includes(code);
}

export const AUTOMATIC_CONTINUATION_WAKE_REASONS = [
  "issue_continuation_needed", "issue_assignment_recovery", "issue_recovery_action_restored", "transient_failure_retry",
] as const;

export const PERMANENT_FAILURE_CODES = [
  "agent_interaction_delivery_denied", "adapter_engine_unavailable", "agent_not_invokable", "agent_not_found",
  "low_trust_isolation_unavailable", "low_trust_requires_isolated_workspace", "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment", "low_trust_runtime_services_denied",
  LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE,
  "binding_not_allowed",
  "secret_system_only", "secret_connection_oauth", "secret_scope_invalid",
  "ephemeral_execution_configuration_required",
  "task_workspace_binding_unavailable",
  "plugin_workspace_owner_mismatch",
  "runner_remote_artifact_platform_mismatch",
  "runner_remote_codex_artifact_unavailable",
  "runner_remote_artifact_verification_failed",
  WORKSPACE_PROVIDER_FAILED_CODE,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX,
  PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED,
  ...TRUST_PRESET_DENY_REASONS,
] as const;

/**
 * Infrastructure wait and bounded workspace-preparation codes that own their
 * own bounded retry lane (`runner_revision_wait`, `runtime_update_wait`,
 * `runtime_capacity_wait`,
 * `storage_unavailable_wait`, or bounded `transient_failure` preparation
 * retries for `workspace_storage_pending`, `workspace_storage_incomplete`, and
 * `workspace_runtime_unavailable`). Once that bounded retry exhausts, generic
 * fresh-continuation must not override the exhaustion, force a fresh session,
 * or reset the retry counter into an unbounded loop.
 */
export const DEDICATED_WAIT_RETRY_FAILURE_CODES = [
  RUNNER_REVISION_MISMATCH_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_CAPACITY_CODE,
  STORAGE_UNAVAILABLE_CODE,
  WORKSPACE_STORAGE_PENDING_CODE,
  WORKSPACE_STORAGE_INCOMPLETE_CODE,
  WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
  PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE,
] as const;

export function isWaitRetryFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && (DEDICATED_WAIT_RETRY_FAILURE_CODES as readonly string[]).includes(code);
}

export const NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH = "native_plugin_recovery_lease_mismatch";
export const NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED = "native_plugin_recovery_termination_unconfirmed";

export const RESTART_CLASS_FAILURE_CODES = [
  "native_restart_recovery_blocked", "native_continuation_requires_reconciliation", "native_session_interrupted",
  "native_runner_process_exited", "server_shutdown_interrupted", "process_lost", "controller_lease_lost",
  "execution_finalization_deadline_exceeded", "local_runtime_api_listener_unavailable",
  "runner_remote_process_identity_unavailable", "continuation_user_authorization_missing", "runner_harness_state_mismatch",
  NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH, NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
] as const;

/**
 * Older releases recorded this as an incompatible provider pack and blocked
 * the task. The pack was fine: the controller built a replacement Runner
 * launch without its OpenCode inputs. A fresh run prepares them again.
 * Releases since then report it as `runner_remote_provider_launch_unprepared`
 * and retry it within the run.
 */
export const LEGACY_LAUNCH_UNPREPARED_FAILURE = {
  code: "runner_remote_provider_artifact_incompatible",
  /** The stable part of the message. The stored error may carry a prefix, a
   * suffix or redaction, so match it anywhere, together with the code. */
  marker: "OpenCode executable is missing from the provider pack",
} as const;

export function isLegacyLaunchUnpreparedFailure(cause: string | null | undefined, run: { error?: string | null }): boolean {
  return cause === LEGACY_LAUNCH_UNPREPARED_FAILURE.code
    && typeof run.error === "string" && run.error.includes(LEGACY_LAUNCH_UNPREPARED_FAILURE.marker);
}

const REUSABLE_SANDBOX_RESUME_FAILED = "reusable_sandbox_resume_failed";
const TRANSIENT_SANDBOX_CAUSES = ["transport_timeout", "transport_closed", "sandbox_state_transition", "provider_rate_limited",
  "provider_unavailable"] as const;
const EXTERNAL_STOP_UNCONFIRMED_PROVIDERS = ["openai_dot", "claude_duet", "muse"] as const;
const UNFINISHED_RUN_STATUSES = ["failed", "timed_out", "interrupted", "cancelled"];

type ClassifiedRun = Pick<typeof heartbeatRuns.$inferSelect, "status" | "errorCode" | "retryOfRunId" | "scheduledRetryReason"
  | "contextSnapshot"> & { error?: string | null; runnerProfileJson?: unknown; resultJson?: unknown };

const TRANSIENT_SETUP_FAILURE_CODES = [
  REUSABLE_SANDBOX_RESUME_FAILED, "remote_workspace_prepare_timeout", "environment_provider_unavailable",
  "workspace_git_scan_timeout", "workspace_git_scan_saturated", "repository_catalog_unavailable",
  "managed_project_auth_check_unavailable", "workspace_repository_busy", "workspace_repository_not_writable",
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE, "provider_transport_failed", PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE,
  REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE, NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE,
  NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
] as const;

export const SETUP_FAILURE_CODES = ["setup_failed", ...TRANSIENT_SETUP_FAILURE_CODES] as const;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function isSystemOwnedFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && code.length > 0 && !isPersonOwnedFailureCode(code)
    && !(PERMANENT_FAILURE_CODES as readonly string[]).includes(code)
    && !isWaitRetryFailureCode(code);
}

function isGitAuthenticationFailure(resultJson: unknown): boolean {
  const connectionFailure = object(object(resultJson).connectionFailure);
  return connectionFailure.provider === "git" && connectionFailure.reason === "authentication_failed";
}

function isNonRetryableWorkspaceProviderFailure(
  resultJson: unknown,
  options?: { allowBindingMismatch?: boolean },
): boolean {
  const failure = object(object(resultJson).workspaceProviderFailure);
  if (failure.retryable !== false) return false;
  if (options?.allowBindingMismatch && failure.reason === "binding_mismatch") return false;
  return true;
}

function isReviewedChatBindingDenial(
  run: { error?: string | null; resultJson?: unknown },
): boolean {
  return run.error === REVIEWED_CHAT_BINDING_NOT_AUTHORIZED
    || readReviewedChatBindingDenialReason(object(run.resultJson).reviewedChatBinding) !== null;
}

export function continuationCauseIsSystemOwned(
  run: Pick<ClassifiedRun, "status" | "errorCode" | "error" | "runnerProfileJson" | "resultJson">,
): boolean {
  if (!UNFINISHED_RUN_STATUSES.includes(run.status) || !isSystemOwnedFailureCode(run.errorCode)) return false;
  if (isProviderAccessActionRequired(run)) return false;
  if (isGitAuthenticationFailure(run.resultJson)) return false;
  if (isNonRetryableWorkspaceProviderFailure(run.resultJson, { allowBindingMismatch: true })) return false;
  if (isReviewedChatBindingDenial(run)) return false;
  const provider = object(object(object(run.runnerProfileJson).nativeExecutionInput).provider).kind;
  if ((EXTERNAL_STOP_UNCONFIRMED_PROVIDERS as readonly unknown[]).includes(provider)) return false;
  if (run.errorCode !== REUSABLE_SANDBOX_RESUME_FAILED) return true;
  const cause = /\(cause=([a-z_]+)/.exec(run.error ?? "")?.[1];
  return cause !== undefined && (TRANSIENT_SANDBOX_CAUSES as readonly string[]).includes(cause);
}

export function isRecoveryRun(run: Pick<ClassifiedRun, "retryOfRunId" | "scheduledRetryReason" | "contextSnapshot">): boolean {
  const context = object(run.contextSnapshot);
  if (context.explicitUserContinuation || context.wakeReason === "task_retry") return false;
  return Boolean(run.retryOfRunId || run.scheduledRetryReason || context.previousRunId || context.retryReason
    || context.freshContinuationIsolation
    || (AUTOMATIC_CONTINUATION_WAKE_REASONS as readonly unknown[]).includes(context.wakeReason));
}

export function canContinueRecoveryRunAutomatically(run: ClassifiedRun): boolean {
  return continuationCauseIsSystemOwned(run) && isRecoveryRun(run);
}

/**
 * A setup failure the run recorded as ending before any provider work started
 * (`executionRecovery` bootstrap, `providerWorkStarted: false`): an environment
 * lease, sandbox qualification, provider or workspace preparation step failed,
 * so the task never began and running it again repeats nothing. The generic
 * `setup_failed` belongs here too; person-owned causes have their own codes
 * and never reach it. Repetition is bounded by the per-task continuation
 * allowance and the company-wide automatic run brake, not by this test.
 */
export function isSetupFailureBeforeProviderWork(
  run: Pick<ClassifiedRun, "errorCode" | "resultJson"> & { error?: string | null },
): boolean {
  if (isProviderAccessActionRequired(run)) return false;
  if (isGitAuthenticationFailure(run.resultJson)) return false;
  if (isNonRetryableWorkspaceProviderFailure(run.resultJson)) return false;
  if (isReviewedChatBindingDenial(run)) return false;
  const recovery = object(object(run.resultJson).executionRecovery);
  return (SETUP_FAILURE_CODES as readonly unknown[]).includes(run.errorCode)
    && recovery.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

function firstRunFailureContinues(run: Pick<ClassifiedRun, "errorCode" | "resultJson">): boolean {
  return isRestartClassFailureCode(run.errorCode) || isSetupFailureBeforeProviderWork(run);
}

export function continuesAutomatically(run: ClassifiedRun): boolean {
  return continuationCauseIsSystemOwned(run) && (isRecoveryRun(run) || firstRunFailureContinues(run));
}

export function isRestartClassFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && (RESTART_CLASS_FAILURE_CODES as readonly string[]).includes(code);
}

const list = (values: readonly string[]) => sql.join(values.map(value => sql`${value}`), sql`, `);

function gitAuthenticationFailureSql(alias: string): SQL {
  const resultJson = sql.raw(`${alias}.result_json`);
  return sql`(coalesce(${resultJson}#>>'{connectionFailure,provider}', '') = 'git'
    and coalesce(${resultJson}#>>'{connectionFailure,reason}', '') = 'authentication_failed')`;
}

function nonRetryableWorkspaceProviderFailureSql(
  alias: string,
  options?: { allowBindingMismatch?: boolean },
): SQL {
  const resultJson = sql.raw(`${alias}.result_json`);
  return options?.allowBindingMismatch
    ? sql`(coalesce(${resultJson}#>>'{workspaceProviderFailure,retryable}', '') = 'false'
      and coalesce(${resultJson}#>>'{workspaceProviderFailure,reason}', '') <> 'binding_mismatch')`
    : sql`coalesce(${resultJson}#>>'{workspaceProviderFailure,retryable}', '') = 'false'`;
}

function reviewedChatBindingDenialSql(alias: string): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(coalesce(${column("error")}, '') = ${REVIEWED_CHAT_BINDING_NOT_AUTHORIZED}
    or coalesce(${column("result_json")}#>>'{reviewedChatBinding,denialReason}', '') in (${list(REVIEWED_CHAT_BINDING_DENIAL_REASONS)}))`;
}

export function continuationCauseIsSystemOwnedSql(alias: string): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const code = column("error_code");
  return sql`(${column("status")} in (${list(UNFINISHED_RUN_STATUSES)}) and ${code} is not null and ${code} <> ''
    and ${code} not in (${list([...PERSON_OWNED_FAILURE_CODES, ...PERMANENT_FAILURE_CODES, ...DEDICATED_WAIT_RETRY_FAILURE_CODES])})
    and not (${providerAccessFailureSql(alias)})
    and not (${gitAuthenticationFailureSql(alias)})
    and not (${nonRetryableWorkspaceProviderFailureSql(alias, { allowBindingMismatch: true })})
    and not (${reviewedChatBindingDenialSql(alias)})
    and coalesce(${column("runner_profile_json")}#>>'{nativeExecutionInput,provider,kind}', '') not in (${list(EXTERNAL_STOP_UNCONFIRMED_PROVIDERS)})
    and (${code} <> ${REUSABLE_SANDBOX_RESUME_FAILED}
      or substring(coalesce(${column("error")}, '') from '\\(cause=([a-z_]+)') in (${list(TRANSIENT_SANDBOX_CAUSES)})))`;
}

export function recoveryRunSql(alias: string): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const context = column("context_snapshot");
  return sql`(not coalesce(${context} ? 'explicitUserContinuation', false)
    and coalesce(${context}->>'wakeReason', '') <> 'task_retry'
    and (${column("retry_of_run_id")} is not null or ${column("scheduled_retry_reason")} is not null
      or ${context} ? 'previousRunId' or ${context} ? 'retryReason' or ${context} ? 'freshContinuationIsolation'
      or ${context}->>'wakeReason' in (${list(AUTOMATIC_CONTINUATION_WAKE_REASONS)})))`;
}

/** SQL twin of `isSetupFailureBeforeProviderWork`. */
export function setupFailureBeforeProviderWorkSql(alias: string): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(${column("error_code")} in (${list(SETUP_FAILURE_CODES)})
    and not (${providerAccessFailureSql(alias)})
    and not (${gitAuthenticationFailureSql(alias)})
    and not (${nonRetryableWorkspaceProviderFailureSql(alias)})
    and not (${reviewedChatBindingDenialSql(alias)})
    and ${column("result_json")}#>>'{executionRecovery,kind}' = 'bootstrap'
    and ${column("result_json")}#>>'{executionRecovery,providerWorkStarted}' = 'false')`;
}

export function continuesAutomaticallySql(alias: string): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(${continuationCauseIsSystemOwnedSql(alias)} and (${recoveryRunSql(alias)}
    or ${column("error_code")} in (${list(RESTART_CLASS_FAILURE_CODES)})
    or ${setupFailureBeforeProviderWorkSql(alias)}))`;
}
