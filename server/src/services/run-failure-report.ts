import { currentRunFailureText } from "./native-runtime/native-exact-resume-failure.js";
import { and, eq, gte, sql } from "drizzle-orm";
import { agents, dotRunnerAssignments, grokBotDispatches, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import {
  readRunFailureReportingMode,
  reportServerRunFailure,
  type RunFailureReportingMode,
  type RunFailureStatus,
} from "../error-reporter.js";
import {
  collectRunFailureDiagnostics,
  collectRunFailureHostTokenSecrets,
  collectRunFailureSecretValues,
  redactRunFailureSecretValues,
  sanitizeRunFailureDiagnostics,
  sanitizeRunFailureText,
  type RunFailureReportOptions,
} from "./run-failure-diagnostics.js";
import { logger } from "../middleware/logger.js";
import { isUnexpectedRunCancellation } from "./run-cancellation.js";
import { postgresErrorCode } from "./transient-lock-contention.js";
import { readConnectionFailure, type ConnectionFailure } from "@paperclipai/adapter-utils/connection-failure";
import { isOwnedAiConnectionSelectionRejection } from "./ai-connection-configuration-failure.js";
import { RESTRICTED_WORKSPACE_SOURCE_REASON } from "./workspace-source-restriction.js";
import { PLUGIN_RUNNER_AI_CONNECTION_REQUIRED } from "./plugin-runner-ai-connection.js";
import { PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE } from "./project-storage-environment-reason.js";
import { REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "./remote-workspace-environment-reason.js";
import { RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "./retained-workspace-environment-reason.js";
import { SSH_WORKSPACE_PATH_UNAVAILABLE } from "./ssh-workspace-path-reason.js";
import { NATIVE_PROVIDER_OVERLOADED_CODE } from "./native-runtime/native-provider-failure.js";
import { NATIVE_TOOL_RECEIPT_LIMIT_CODE } from "./native-runtime/native-tool-receipt-limit.js";
import { PROJECT_ACCESS_DENIED } from "./project-access-denial.js";
import { LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE } from "./low-trust-external-provider-reason.js";
import { REVIEWED_CHAT_BINDING_NOT_READY } from "./reviewed-chat-binding-diagnostics.js";
import { REUSABLE_SANDBOX_RESUME_FAILED_CODE } from "./reusable-sandbox-resume-error.js";
import { WORKSPACE_STORAGE_RETRY_CODES } from "./workspace-provider-failure.js";
import { REPOSITORY_CATALOG_UNAVAILABLE_CODE } from "./repository-catalog-unavailable-error.js";
import { MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE } from "./managed-project-auth-check-unavailable-error.js";
import { PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE } from "./plugin-runner-task-cleanup-pending-error.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "./environment-provider-unavailable-error.js";
import { REMOTE_WORKSPACE_RESTORE_FAILED_CODE } from "./remote-workspace-transport.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";
import { NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE } from "./native-runtime/predecessor-retirement.js";
import { readProviderFailure } from "@paperclipai/shared";
import { isAiAuthenticationRepairable } from "./ai-auth-failure.js";
import {
  emitAgentTaskRun,
  isNewTerminalRunFailure,
  isPendingNativeRetry,
  isRunFailureStatus,
} from "./agent-task-run-telemetry.js";

export { isNewTerminalRunFailure, isPendingNativeRetry, isRunFailureStatus };

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

const UNKNOWN_ADAPTER = "unknown";

/** Sentry rejects an oversized event with HTTP 413. Bound the error message. */
const MAX_ERROR_MESSAGE_LENGTH = 4096;
/** The error code is a short label. Bound it well under the message limit. */
const MAX_ERROR_CODE_LENGTH = 200;

/**
 * Every report that `reportRunFailure` started and has not yet settled.
 * Shutdown must wait for this set to drain — see `waitForPendingRunFailureReports`.
 */
const pendingRunFailureReports = new Set<Promise<void>>();

/** Bounds the shutdown wait, so one stuck report cannot hang the process exit. */
const PENDING_REPORT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Emits post-commit terminal failure telemetry (`agent.task_run`) and, unless
 * disabled with `failureReport: false`, reports the failure to Sentry.
 * Skips pending native retries (`failed` with `nativePhase: "retryable_failure"`).
 * When `before` is provided, emits only when `isNewTerminalRunFailure(before, run)`
 * is true. Always fire-and-forget; never blocks or throws.
 */
export function emitTerminalRunFailure(
  db: Db,
  run: HeartbeatRun,
  options?: {
    before?: Pick<HeartbeatRun, "status" | "runtimeMode" | "nativePhase"> | null;
    failureReport?: RunFailureReportOptions | false;
  },
): boolean {
  if (options?.before !== undefined) {
    if (!options.before || !isNewTerminalRunFailure(options.before, run)) return false;
  } else if (!isRunFailureStatus(run.status) || isPendingNativeRetry(run)) {
    return false;
  }
  void emitAgentTaskRun(db, run, options?.before);
  if (options?.failureReport !== false) {
    void reportRunFailure(db, run, options?.failureReport);
  }
  return true;
}

function readTaskId(run: HeartbeatRun): string | null {
  if (run.issueId) return run.issueId;
  if (run.nativeIssueId) return run.nativeIssueId;
  const contextIssueId = run.contextSnapshot?.issueId;
  return typeof contextIssueId === "string" && contextIssueId.length > 0 ? contextIssueId : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** An owned AI selection rejection before dispatch, not its broad catch wrapper. */
function isAiConnectionSelectionBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  // Resumed native input may already have provider effects, even during preparation.
  if (run.runtimeMode === "native" && asRecord(run.runnerProfileJson)?.nativeExecutionInput !== undefined) return false;
  if (
    run.status !== "failed" || run.errorCode !== "configuration_incomplete" ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return isOwnedAiConnectionSelectionRejection(run.resultJson?.configurationIncomplete) &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

/** A known owner action before dispatch, not a secret-provider or runtime failure. */
function isMissingSecretConfigurationBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" ||
    run.errorCode !== "configuration_incomplete" ||
    run.executionStage !== "preparing" ||
    options.phase !== "setup" ||
    run.exitCode != null ||
    run.signal != null
  ) return false;

  const configuration = asRecord(run.resultJson?.configurationIncomplete);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  if (
    configuration?.reason !== "secret_binding_missing" ||
    recovery?.kind !== "bootstrap" ||
    recovery.providerWorkStarted !== false ||
    !Array.isArray(configuration.missingBindings) ||
    configuration.missingBindings.length === 0
  ) return false;

  return configuration.missingBindings.every((value: unknown) => {
    const binding = asRecord(value);
    if (!binding) return false;
    if (binding.bindingType === "secret_ref") {
      return binding.errorCode == null || binding.errorCode === "binding_missing";
    }
    if (binding.bindingType !== "user_secret_ref") return false;
    // Missing-definition resolution can also catch a database error. Keep that
    // ambiguous case, unknown codes, and provider errors visible in Sentry.
    return binding.errorCode === "binding_missing" ||
      binding.errorCode === "responsible_user_missing" ||
      binding.errorCode === "user_secret_missing" ||
      binding.errorCode === "secret_inactive" ||
      binding.errorCode === "user_secret_definition_inactive";
  });
}

/** The workspace resolver proved an explicit local-path/worktree policy mismatch. */
function isLocalPathWorkspaceConfigurationBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== "workspace_validation_failed" ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;

  const validation = asRecord(run.resultJson?.workspaceValidation);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return validation?.reason === "git_worktree_base_not_git_checkout" &&
    validation.configurationReason === "local_path_requires_git_checkout" &&
    validation.resolvedWorkspaceSource === "project_primary" &&
    validation.workspaceStrategyType === "git_worktree" &&
    (validation.requestedExecutionWorkspaceMode === "isolated_workspace" ||
      validation.requestedExecutionWorkspaceMode === "operator_branch") &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

/** A retained shared checkout denied by task privacy before dispatch; the task notice names the owner action. */
function isRestrictedWorkspaceSourceBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== "configuration_incomplete" ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const configuration = asRecord(run.resultJson?.configurationIncomplete);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return configuration?.reason === RESTRICTED_WORKSPACE_SOURCE_REASON &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

/** A plugin Runner-task run without a managed AI connection, refused before dispatch; the task notice names the owner action. */
function isPluginRunnerAiConnectionRequiredBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== "configuration_incomplete" ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const configuration = asRecord(run.resultJson?.configurationIncomplete);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return configuration?.reason === PLUGIN_RUNNER_AI_CONNECTION_REQUIRED &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

const WORKSPACE_STORAGE_ENVIRONMENT_REASONS: ReadonlySet<unknown> = new Set([
  PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE, REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE, RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE,
  SSH_WORKSPACE_PATH_UNAVAILABLE,
]);

/**
 * The source project's storage cannot serve the agent's environment, the
 * task's saved workspace is kept in another environment, or the SSH user
 * cannot create the environment's remote workspace path, refused
 * before dispatch; the task notice names the owner action.
 */
function isWorkspaceStorageEnvironmentBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== "configuration_incomplete" ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const configuration = asRecord(run.resultJson?.configurationIncomplete);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return WORKSPACE_STORAGE_ENVIRONMENT_REASONS.has(configuration?.reason) &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

function isProjectAccessDenialBlocker(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== PROJECT_ACCESS_DENIED ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const denial = asRecord(run.resultJson?.projectAccessDenied);
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return typeof denial?.projectId === "string" &&
    recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

/**
 * A low-trust agent that runs on an external provider (Dot, Grok Bot, Duet,
 * Muse or a provider API placement) cannot be contained, so setup refuses the
 * run before the provider receives work. Only the agent owner can resolve this
 * by changing the trust preset or the assignee, so it stays on the task.
 */
function isLowTrustExternalProviderConflict(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (
    run.status !== "failed" || run.errorCode !== LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE ||
    run.executionStage !== "preparing" || options.phase !== "setup" ||
    run.exitCode != null || run.signal != null
  ) return false;
  const recovery = asRecord(run.resultJson?.executionRecovery);
  return recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

/** Only the managed-clone producer can attach this bounded pre-dispatch evidence. */
function isGitConnectionFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  const connection = readConnectionFailure(run.resultJson?.connectionFailure);
  if (connection?.provider !== "git" || run.status !== "failed" || run.executionStage !== "preparing" ||
      options.phase !== "setup" || run.exitCode != null || run.signal != null) return false;
  const recovery = asRecord(run.resultJson?.executionRecovery);
  if (recovery?.kind !== "bootstrap" || recovery.providerWorkStarted !== false) return false;
  const validation = asRecord(run.resultJson?.workspaceValidation);
  if (run.errorCode === "setup_failed" || run.errorCode === "github_auth_required") return !validation;
  if (run.errorCode !== "workspace_validation_failed" || validation?.reason !== "git_worktree_base_materialization_failed") return false;
  const failures = validation.materializationFailures;
  return Array.isArray(failures) && failures.length > 0 && failures.every((failure) => {
    const marker = readConnectionFailure(asRecord(failure)?.connectionFailure);
    return marker?.provider === "git";
  }) && readConnectionFailure(asRecord(failures[0])?.connectionFailure)?.reason === connection.reason;
}

const hermesTransportReasons = new Set([
  "connection_refused", "dns_failure", "network_unreachable", "connection_reset", "connection_timeout", "tls_failure",
]);

/** An adapter result remains failed; this only excludes its proven external cause. */
function isHermesConnectionFailure(run: HeartbeatRun, options: RunFailureReportOptions, adapterType: string | undefined): boolean {
  if (adapterType !== "hermes_gateway" || run.status !== "failed" || run.exitCode !== 1 || run.signal != null || options.phase === "setup") return false;
  const connection = readConnectionFailure(run.resultJson?.connectionFailure);
  if (connection?.provider !== "hermes_gateway") return false;
  const code = run.errorCode;
  if (connection.operation === "configuration") {
    const codes: Record<Extract<ConnectionFailure, { provider: "hermes_gateway"; operation: "configuration" }>["reason"], string> = {
      endpoint_missing: "hermes_gateway_api_base_url_missing",
      endpoint_invalid: "hermes_gateway_api_base_url_invalid",
      insecure_transport: "hermes_gateway_plain_http_remote_denied",
      credentials_missing: "hermes_gateway_api_key_missing",
    };
    return code === codes[connection.reason];
  }
  if (hermesTransportReasons.has(connection.reason)) return code === "hermes_gateway_connect_failed" || code === "hermes_gateway_protocol_error";
  return (connection.reason === "authentication_failed" && code === "hermes_gateway_auth_failed") ||
    (connection.reason === "endpoint_not_found" && code === "hermes_gateway_runs_unsupported") ||
    (connection.reason === "rate_limited" && code === "hermes_gateway_rate_limited") ||
    (connection.reason === "remote_unavailable" && code === "hermes_gateway_upstream_error");
}

/**
 * The orphan reaper proved a server restart stopped legacy setup before
 * dispatch and made the run eligible for its bounded retry. Only that reaper
 * branch pairs process loss with bootstrap evidence.
 */
function isRestartInterruptedSetup(run: HeartbeatRun): boolean {
  if (
    run.status !== "failed" || run.errorCode !== "process_lost" || run.runtimeMode !== "legacy" ||
    run.executionStage !== "preparing" || run.processPid != null || run.processGroupId != null
  ) return false;
  const recovery = asRecord(run.resultJson?.executionRecovery);
  const processLoss = asRecord(run.resultJson?.processLossDiagnostic);
  return recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false &&
    processLoss?.retryEligible === true && processLoss.runPredatesObserver === true &&
    processLoss.localCheck === "no_identifiers";
}

/**
 * The adapter proved the user's provider account is out of quota, and recovery
 * waits for its reset. Both fields come from the adapter's own classifier.
 */
function isProviderQuotaFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === "provider_quota" &&
    asRecord(run.resultJson)?.errorFamily === "provider_quota" &&
    options.phase !== "setup" && run.signal == null;
}

/** A typed native allowance failure stays on the task and its cooldown path. */
function isNativeProviderUsageLimitFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (run.status !== "failed" || run.runtimeMode !== "native" ||
      run.errorCode !== "native_provider_usage_limit" || options.phase === "setup" || run.signal != null) return false;
  const result = asRecord(run.resultJson);
  // A same-run startup retry keeps the first attempt's providerFailure; the
  // limit that ended the run is saved beside it.
  return [result?.providerFailure, asRecord(asRecord(result?.providerLimitStartup)?.failure)].some(value => {
    const category = readProviderFailure(value)?.category;
    return category === "quota_exhausted" || category === "rate_limit";
  });
}

/**
 * A server restart can interrupt a run whose provider turn already ended on an
 * exhausted allowance, before its executor saves `native_provider_usage_limit`.
 * Restart recovery then ends the run as `provider_checkpoint_permanently_failed`.
 * The task still takes its provider-limit wait, so the same expected failure
 * stays unreported. The run's persisted runner terminal is the proof.
 */
async function isRestartEndedNativeUsageLimit(db: Db, run: HeartbeatRun, options: RunFailureReportOptions): Promise<boolean> {
  if (run.status !== "failed" || run.runtimeMode !== "native" || run.errorCode !== "native_restart_recovery_blocked" ||
      run.error !== "provider_checkpoint_permanently_failed" || options.phase === "setup" || run.signal != null) return false;
  const { readPersistedNativeTerminalUsageLimit } = await import("./native-runtime/native-provider-failure-evidence.js");
  return readPersistedNativeTerminalUsageLimit(db, run);
}

function isCodexAcpModelCapacityFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  const result = asRecord(run.resultJson);
  return run.status === "failed" && run.errorCode === "codex_transient_upstream" &&
    result?.errorFamily === "transient_upstream" &&
    asRecord(result.terminalSessionFailure)?.category === "service" &&
    options.phase !== "setup" && run.signal == null;
}

/**
 * A Codex `serverOverloaded` terminal chose the bounded capacity retry. Only
 * that committed status decision creates a successor with this retry reason,
 * so the successor row is the proof. The run's own `resultJson` is not: the
 * live heartbeat's failed-status write replaces it with the adapter's copy,
 * which lacks the finalizer's diagnostic and finalization fields.
 * The retry owns recovery; a later failure reports itself. Held and exhausted
 * capacity failures have no automatic retry and stay reportable. The retry
 * carries the task in its context, so the company/context-issue index bounds
 * the read to that task's runs created since this one.
 */
function scheduledNativeRetryReason(run: HeartbeatRun, options: RunFailureReportOptions): string | null {
  if (run.runtimeMode !== "native" || run.nativeIssueId == null || options.phase === "setup" || run.signal != null) return null;
  if (run.status === "failed" && run.errorCode === NATIVE_PROVIDER_OVERLOADED_CODE) return NATIVE_PROVIDER_OVERLOADED_CODE;
  return run.status === "failed" || run.status === "cancelled" ? NATIVE_TOOL_RECEIPT_LIMIT_CODE : null;
}

/**
 * What the scheduled-retry check found for a native run that it could cover.
 * A reported run carries `no_successor` or `lookup_failed` in its execution
 * diagnostics, so the report itself shows whether the retry was absent or the
 * read failed open.
 */
type ScheduledNativeRetryCheck =
  | { outcome: "not_applicable" | "scheduled" }
  | { outcome: "no_successor"; reason: string }
  | { outcome: "lookup_failed"; reason: string; errorCode: string };

async function checkScheduledNativeRetry(db: Db, run: HeartbeatRun, options: RunFailureReportOptions): Promise<ScheduledNativeRetryCheck> {
  const reason = scheduledNativeRetryReason(run, options);
  if (!reason) return { outcome: "not_applicable" };
  try {
    const [retry] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${run.nativeIssueId}`, gte(heartbeatRuns.createdAt, run.createdAt),
      eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.retryOfRunId, run.id), eq(heartbeatRuns.scheduledRetryReason, reason),
    )).limit(1);
    return retry ? { outcome: "scheduled" } : { outcome: "no_successor", reason };
  } catch (err) {
    logger.warn({ err, runId: run.id }, "failed to read native scheduled retry for run failure report");
    return { outcome: "lookup_failed", reason, errorCode: scheduledRetryLookupErrorCode(err) };
  }
}

/**
 * A closed label for a failed read: the SQLSTATE or the error class, never its
 * message. Drizzle wraps driver errors, so the SQLSTATE is read through the
 * `cause` chain.
 */
function scheduledRetryLookupErrorCode(err: unknown): string {
  const code = postgresErrorCode(err);
  if (code) return code;
  const name = err instanceof Error ? err.name : "";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "unknown";
}

/**
 * A reviewed chat attestation exhausted its short lock or delivery wait before
 * provider dispatch, and the setup path scheduled the bounded retry. The retry
 * owns recovery; an exhausted or unscheduled wait stays reportable.
 */
function isScheduledReviewedChatRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === REVIEWED_CHAT_BINDING_NOT_READY &&
    options.reviewedChatRetry === "scheduled";
}

/**
 * The sandbox provider answered a saved-sandbox resume with an HTTP 5xx before
 * provider dispatch, and the setup path scheduled the bounded retry of the same
 * lease. The retry owns recovery; an exhausted or unscheduled retry, and any
 * other resume refusal, stays reportable.
 */
function isScheduledSandboxResumeRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === REUSABLE_SANDBOX_RESUME_FAILED_CODE &&
    options.sandboxResumeRetry === "scheduled";
}

/**
 * The workspace provider reported a retryable pre-dispatch storage failure
 * (`workspace_storage_pending`, `workspace_storage_incomplete` or
 * `workspace_runtime_updating`), and setup scheduled the bounded retry of the
 * same workspace. The retry owns recovery;
 * an exhausted or unscheduled retry stays reportable.
 */
function isScheduledWorkspaceStorageRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && typeof run.errorCode === "string"
    && WORKSPACE_STORAGE_RETRY_CODES.has(run.errorCode)
    && options.workspaceStorageRetry === "scheduled";
}

function isScheduledRepositoryCatalogRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === REPOSITORY_CATALOG_UNAVAILABLE_CODE &&
    options.repositoryCatalogRetry === "scheduled";
}

/**
 * The remote project authentication check could not finish before dispatch,
 * and setup scheduled the bounded retry. The retry owns recovery; an exhausted
 * or unscheduled retry stays reportable.
 */
function isScheduledProjectAuthCheckRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE &&
    options.projectAuthCheckRetry === "scheduled";
}

/**
 * The remote Runner host was still updating, and the failure path scheduled the
 * bounded `runner_revision_wait` retry. That wait owns recovery; an exhausted or
 * unscheduled wait stays reportable.
 */
function isScheduledRunnerRevisionRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === RUNNER_REVISION_MISMATCH_CODE &&
    options.runnerRevisionRetry === "scheduled";
}

function isScheduledPluginTaskCleanupRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE &&
    options.pluginTaskCleanupRetry === "scheduled";
}

function isScheduledEnvironmentProviderRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE &&
    options.environmentProviderRetry === "scheduled";
}

function isScheduledRemoteWorkspaceRestoreRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === REMOTE_WORKSPACE_RESTORE_FAILED_CODE &&
    options.remoteWorkspaceRestoreRetry === "scheduled";
}

/**
 * The predecessor session on a reused sandbox could not be retired (for
 * example, its idle warm Runner exited), so this run did no provider work and
 * the failure path scheduled its bounded retry on a fresh sandbox restored from
 * the save. The retry owns recovery; an unscheduled or exhausted retry stays
 * reportable.
 */
function isScheduledPredecessorRetirementRetry(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode === NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE &&
    options.predecessorRetirementRetry === "scheduled";
}

/**
 * A native pre-turn Runner mismatch with no wait decision yet. The native
 * executor settles it as its coordinator's terminal failure and rethrows to the
 * heartbeat boundary, which decides the `runner_revision_wait` and reports the
 * run with that decision. The native projection can commit the failed status
 * first; its undecided report stays local.
 */
function isUndecidedNativeRunnerRevisionMismatch(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.runtimeMode === "native" && run.errorCode === RUNNER_REVISION_MISMATCH_CODE
    && options.runnerRevisionRetry === undefined;
}

const providerAuthErrorCodes = new Set(["claude_auth_required", "acpx_auth_required"]);

/**
 * The ACP agent typed its terminal failure as `access` (provider auth_required),
 * and the adapter kept it on the sign-in recovery path. The run blocks and the
 * user gets a reconnect request, so Sentry adds no signal.
 */
function isAcpProviderAccessFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  return run.status === "failed" && run.errorCode != null && providerAuthErrorCodes.has(run.errorCode) &&
    asRecord(asRecord(run.resultJson)?.terminalSessionFailure)?.category === "access" &&
    options.phase !== "setup" && run.signal == null;
}

/**
 * The AI provider refused to start a native session because the account is not
 * signed in. That refusal is typed `requires_action` and ends the run at once
 * as `native_provider_startup_rejected`. The task then waits on the user's
 * reconnect request, the same path as an ACP `auth_required` failure above, so
 * Sentry adds no signal. A sandbox, permission or untyped refusal stays reportable.
 */
function isNativeStartupAuthenticationFailure(run: HeartbeatRun, options: RunFailureReportOptions): boolean {
  if (run.status !== "failed" || run.runtimeMode !== "native" || run.errorCode !== "native_provider_startup_rejected" ||
      options.phase === "setup" || run.signal != null) return false;
  const failure = readProviderFailure(asRecord(run.resultJson)?.providerFailure);
  return failure?.phase === "startup" && failure.category === "authentication" &&
    failure.retryability === "requires_action" && isAiAuthenticationRepairable(run);
}

/**
 * The Grok endpoint refused every work wake with an HTTP 4xx, so the offer
 * expired unaccepted. Durable delivery receipts prove the external cause. A
 * local rejection (no HTTP status), any delivered wake, or accepted work stays
 * reportable.
 */
async function isRejectedExternalBotWake(db: Db, run: HeartbeatRun): Promise<boolean> {
  if (run.status !== "failed" || run.runtimeMode !== "native" || run.errorCode !== "native_provider_terminal_failed") return false;
  const [finalization] = await db.select({ failureDetail: nativeRunFinalizations.failureDetail }).from(nativeRunFinalizations)
    .where(and(eq(nativeRunFinalizations.runId, run.id), eq(nativeRunFinalizations.companyId, run.companyId)));
  if (finalization?.failureDetail?.originalFailureCode !== "dot_assignment_expired") return false;
  const offers = await db.select({ id: dotRunnerAssignments.id, acceptedAt: dotRunnerAssignments.acceptedAt }).from(dotRunnerAssignments)
    .where(and(eq(dotRunnerAssignments.runId, run.id), eq(dotRunnerAssignments.companyId, run.companyId)));
  if (offers.length !== 1 || offers[0]!.acceptedAt) return false;
  const wakes = await db.select({ status: grokBotDispatches.status, httpStatus: grokBotDispatches.httpStatus }).from(grokBotDispatches)
    .where(and(eq(grokBotDispatches.assignmentId, offers[0]!.id), eq(grokBotDispatches.companyId, run.companyId),
      eq(grokBotDispatches.kind, "mailbox_updated")));
  return wakes.length > 0 && wakes.every((wake) =>
    wake.status === "rejected" && wake.httpStatus != null && wake.httpStatus >= 400 && wake.httpStatus < 500);
}

/**
 * Report a terminal run failure to Sentry. Returns at once for any status
 * other than failures and unexpected started cancellations, and for a native
 * run that still waits for a same-run retry. Never throws — a Sentry failure or a
 * database read failure must not change the caller's control flow.
 *
 * Call this beside the caller's own terminal-status write, with
 * `void reportRunFailure(db, run)`. Do not await it — a Sentry read must
 * not delay the caller's own required lifecycle work. The function tracks
 * its own in-flight promise, so a caller that does not await it still lets
 * shutdown find and wait for the report — see `waitForPendingRunFailureReports`.
 */
export function reportRunFailure(db: Db, run: HeartbeatRun, options: RunFailureReportOptions = {}): Promise<void> {
  const mode = readRunFailureReportingMode();
  if (mode === "off") return Promise.resolve();
  if (!isRunFailureStatus(run.status)) return Promise.resolve();
  if (run.status === "cancelled" && !isUnexpectedRunCancellation(run)) return Promise.resolve();
  // The terminal write that ends the retry reports instead (`isNewTerminalRunFailure`).
  if (isPendingNativeRetry(run)) return Promise.resolve();
  // The setup or failure path reports this run again once it has decided the retry.
  if (options.reviewedChatRetry === "pending" || options.sandboxResumeRetry === "pending"
    || options.workspaceStorageRetry === "pending" || options.repositoryCatalogRetry === "pending"
    || options.runnerRevisionRetry === "pending" || options.projectAuthCheckRetry === "pending"
    || options.pluginTaskCleanupRetry === "pending" || options.predecessorRetirementRetry === "pending"
    || options.environmentProviderRetry === "pending" || options.remoteWorkspaceRestoreRetry === "pending") return Promise.resolve();
  if (isUndecidedNativeRunnerRevisionMismatch(run, options)) return Promise.resolve();
  if (mode === "unexpected" && (
    isMissingSecretConfigurationBlocker(run, options) ||
    isAiConnectionSelectionBlocker(run, options) ||
    isLocalPathWorkspaceConfigurationBlocker(run, options) ||
    isRestrictedWorkspaceSourceBlocker(run, options) ||
    isPluginRunnerAiConnectionRequiredBlocker(run, options) ||
    isWorkspaceStorageEnvironmentBlocker(run, options) ||
    isProjectAccessDenialBlocker(run, options) ||
    isLowTrustExternalProviderConflict(run, options) ||
    isGitConnectionFailure(run, options) ||
    isProviderQuotaFailure(run, options) ||
    isNativeProviderUsageLimitFailure(run, options) ||
    isCodexAcpModelCapacityFailure(run, options) ||
    isAcpProviderAccessFailure(run, options) ||
    isNativeStartupAuthenticationFailure(run, options) ||
    isScheduledReviewedChatRetry(run, options) ||
    isScheduledSandboxResumeRetry(run, options) ||
    isScheduledWorkspaceStorageRetry(run, options) ||
    isScheduledRepositoryCatalogRetry(run, options) ||
    isScheduledRunnerRevisionRetry(run, options) ||
    isScheduledProjectAuthCheckRetry(run, options) ||
    isScheduledPluginTaskCleanupRetry(run, options) ||
    isScheduledPredecessorRetirementRetry(run, options) ||
    isScheduledEnvironmentProviderRetry(run, options) ||
    isScheduledRemoteWorkspaceRestoreRetry(run, options) ||
    isRestartInterruptedSetup(run)
  )) return Promise.resolve();
  const runStatus = run.status;
  const report = captureTerminalRunFailure(db, run, runStatus, options, mode);
  pendingRunFailureReports.add(report);
  void report.finally(() => pendingRunFailureReports.delete(report));
  return report;
}

async function captureTerminalRunFailure(
  db: Db,
  run: HeartbeatRun,
  runStatus: RunFailureStatus,
  options: RunFailureReportOptions,
  mode: RunFailureReportingMode,
): Promise<void> {
  try {
    const snapshot = redactRunFailureSecretValues({
      // A refused exact resume keeps the interrupted attempt's provider text
      // in `error` for operators only; Sentry gets the current refusal.
      errorMessage: currentRunFailureText(run) ?? "",
      errorCode: run.errorCode ?? null,
      diagnostics: collectRunFailureDiagnostics(run, options),
    }, [...new Set([
      // The server's own environment: short host settings under unknown
      // names are private only as whole tokens (see collectHostEnvironmentTokenSecrets).
      ...collectRunFailureSecretValues(process.env, [], { hostProcess: true }),
      ...(options.secretValues ?? []),
    ])].sort((a, b) => b.length - a.length), collectRunFailureHostTokenSecrets(process.env));
    const agent = await db
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)))
      .then((rows) => rows[0] ?? null);

    if (mode === "unexpected") {
      if (isHermesConnectionFailure(run, options, agent?.adapterType)) return;
      const rejectedExternally = await isRejectedExternalBotWake(db, run).catch((err) => {
        logger.warn({ err, runId: run.id }, "failed to read bot wake receipts for run failure report");
        return false;
      });
      if (rejectedExternally) return;
      const scheduledRetry = await checkScheduledNativeRetry(db, run, options);
      if (scheduledRetry.outcome === "scheduled") return;
      if (scheduledRetry.outcome === "no_successor" || scheduledRetry.outcome === "lookup_failed") {
        snapshot.diagnostics.execution.scheduledRetryCheck = scheduledRetry.outcome;
        snapshot.diagnostics.execution.scheduledRetryReason = scheduledRetry.reason;
        if (scheduledRetry.outcome === "lookup_failed") snapshot.diagnostics.execution.scheduledRetryLookupError = scheduledRetry.errorCode;
      }
      const restartEndedUsageLimit = await isRestartEndedNativeUsageLimit(db, run, options).catch((err) => {
        logger.warn({ err, runId: run.id }, "failed to read native usage-limit terminal for run failure report");
        return false;
      });
      if (restartEndedUsageLimit) return;
    }

    const taskId = readTaskId(run);

    // Resolve registered values before truncation. A failed resolution must
    // not send an incompletely redacted report.
    let redacted = snapshot;
    if (Array.isArray(run.contextSnapshot?.paperclipSecretRedactions)) {
      const { createRunSecretRedactionRegistry } = await import("./run-secret-redaction.js");
      redacted = await createRunSecretRedactionRegistry(db).redactForRun(run.companyId, run.id, snapshot);
    }
    reportServerRunFailure({
      companyId: run.companyId,
      agentId: run.agentId,
      taskId,
      runId: run.id,
      errorMessage: sanitizeRunFailureText(redacted.errorMessage, MAX_ERROR_MESSAGE_LENGTH),
      errorCode:
        redacted.errorCode === null
          ? null
          : sanitizeRunFailureText(redacted.errorCode, MAX_ERROR_CODE_LENGTH),
      agentAdapter: agent?.adapterType ?? UNKNOWN_ADAPTER,
      runStatus,
      exitCode: run.exitCode,
      signal: run.signal,
      diagnostics: sanitizeRunFailureDiagnostics(redacted.diagnostics),
    });
  } catch (err) {
    const errorName = err instanceof Error ? err.name : typeof err;
    logger.warn({ errorName, runId: run.id }, "failed to report run failure");
  }
}

/**
 * Wait for every run-failure report that is still in flight, up to
 * `timeoutMs`. Call this during server shutdown, before the database pool
 * ends and before Sentry flushes — `reportRunFailure` reads the database and
 * then calls Sentry, so a report started just before shutdown can otherwise
 * lose its database read, its Sentry call, or both. Never throws.
 */
export async function waitForPendingRunFailureReports(
  timeoutMs = PENDING_REPORT_DRAIN_TIMEOUT_MS,
): Promise<void> {
  if (pendingRunFailureReports.size === 0) return;
  const drained = Promise.allSettled(Array.from(pendingRunFailureReports));
  await Promise.race([
    drained,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
}
