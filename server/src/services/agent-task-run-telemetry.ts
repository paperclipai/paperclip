import { finishRunTrace } from "../task-run-trace.js";
import { isHeartbeatRunTerminalStatus } from "./heartbeat/terminal-status.js";
import { and, eq, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
  RESPONSIBLE_USER_DENIAL_CODES,
  agentHarnessName,
  requiresExecutionReconciliation,
} from "@paperclipai/shared";
import {
  DEDICATED_WAIT_RETRY_FAILURE_CODES,
  PERMANENT_FAILURE_CODES,
  RESTART_CLASS_FAILURE_CODES,
  SETUP_FAILURE_CODES,
} from "./continuation-cause.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "./antigravity-swarm-refusal.js";
import { QUEUED_RUN_STALLED_CODE } from "./heartbeat/stalled-queued-run.js";
import {
  NATIVE_AGENT_BLOCKER_CONTINUATION_CODE,
  NATIVE_AGENT_BLOCKER_HANDOFF_CODE,
} from "./native-runtime/native-agent-blocker.js";
import { NATIVE_RUN_PAYLOAD_TOO_LARGE } from "./native-runtime/native-run-payload-too-large.js";
import { NATIVE_SANDBOX_DISK_FULL } from "./native-runtime/native-sandbox-disk-full.js";
import { PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED } from "./native-runtime/native-staged-attachment-diagnostics.js";
import { NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE } from "./native-runtime/predecessor-retirement.js";
import { PROVIDER_INPUT_LIMIT_ERROR_CODE } from "./provider-input-limit.js";
import { REVIEWED_CHAT_BINDING_NOT_READY } from "./reviewed-chat-binding-diagnostics.js";
import { TRUST_PRESET_DENY_REASONS } from "./trust-preset-resolver.js";
import { trackAgentTaskCompleted, trackAgentTaskRun } from "@paperclipai/shared/telemetry";
import { parseObject } from "../adapters/utils.js";
import { logger } from "../middleware/logger.js";
import { getTelemetryClient } from "../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../telemetry-company-scope.js";
import { runBoundIssueContextSnapshotProjection, runBoundIssueReference } from "./issue-creation-source.js";
import { reportFinalizedRunDiagnostics } from "./run-platform-diagnostics.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type TelemetryRun = Pick<HeartbeatRun,
  "id" | "companyId" | "agentId" | "status" | "startedAt" | "finishedAt" | "usageJson" | "contextSnapshot"
  | "errorCode" | "resultJson">
  & Partial<Pick<HeartbeatRun, "createdAt" | "issueId" | "nativeIssueId" | "responsibleUserId" | "error" | "stderrExcerpt" | "driverKind" | "runtimeMode" | "nativePhase">>;

export type RunFailureStatus = "failed" | "timed_out" | "cancelled";
export type RunFailureTransitionState = Pick<HeartbeatRun, "status" | "runtimeMode" | "nativePhase">;

export function isRunFailureStatus(status: string): status is RunFailureStatus {
  return status === "failed" || status === "timed_out" || status === "cancelled";
}

/**
 * A native run that waits for a same-run retry is stored as `failed` with
 * `nativePhase: "retryable_failure"`. That is not terminal: the retry or the
 * workspace copy-back retry can still finish the run as succeeded.
 */
export function isPendingNativeRetry(run: RunFailureTransitionState): boolean {
  return run.status === "failed" && run.runtimeMode === "native" && run.nativePhase === "retryable_failure";
}

export const PREDECESSOR_RETIREMENT_RETRY_KEY = "predecessorRetirementRetry";
export type PredecessorRetirementRetryDecision = "pending" | "scheduled" | "not_scheduled";

/**
 * A failed pre-turn probe run whose predecessor on a reused sandbox could not
 * be retired and whose fresh-sandbox replacement retry is pending or has been
 * scheduled. Zero provider work ran under this run, and the replacement run
 * emits the task's actual terminal `agent.task_run` telemetry.
 */
export function isScheduledPredecessorRetirementRetry(
  run: Pick<TelemetryRun, "status" | "errorCode" | "resultJson">,
): boolean {
  if (run.status !== "failed" || run.errorCode !== NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE) {
    return false;
  }
  const decision = parseObject(run.resultJson)[PREDECESSOR_RETIREMENT_RETRY_KEY];
  return decision === "pending" || decision === "scheduled";
}

/**
 * Whether a status write is a new terminal failure for telemetry and
 * `reportRunFailure`. A write into a pending native retry (`failed` with
 * `nativePhase: "retryable_failure"`) is not terminal. A run that leaves a
 * pending native retry into a terminal failure status counts, even when
 * `status` stays `failed`, because its earlier write was skipped.
 */
export function isNewTerminalRunFailure(before: RunFailureTransitionState, after: RunFailureTransitionState): boolean {
  if (!isRunFailureStatus(after.status)) return false;
  if (isPendingNativeRetry(after)) return false;
  if (after.status !== before.status) return true;
  return isPendingNativeRetry(before);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AgentRunFailureCause =
  | "missing_access"
  | "provider_limit"
  | "provider_error"
  | "waiting_for_person"
  | "task_changed"
  | "platform_error"
  | "agent_error"
  | "unknown";

const FAILURE_STATES = new Set(["failed", "timed_out", "interrupted"]);

function mapFailureCodes(
  codes: readonly string[],
  cause: AgentRunFailureCause,
): Record<string, AgentRunFailureCause> {
  return Object.fromEntries(
    codes.map((code): readonly [string, AgentRunFailureCause] => [code, cause]),
  );
}

const FAILURE_CAUSE_BY_ERROR_CODE: Record<string, AgentRunFailureCause> = {
  // Base platform failure families first; explicit non-platform causes below override
  // any overlapping codes (e.g. configuration/workspace access, provider errors, task changes).
  ...mapFailureCodes(RESTART_CLASS_FAILURE_CODES, "platform_error"),
  ...mapFailureCodes(SETUP_FAILURE_CODES, "platform_error"),
  ...mapFailureCodes(PERMANENT_FAILURE_CODES, "platform_error"),
  ...mapFailureCodes(DEDICATED_WAIT_RETRY_FAILURE_CODES, "platform_error"),
  [NATIVE_SANDBOX_DISK_FULL]: "platform_error",
  [NATIVE_RUN_PAYLOAD_TOO_LARGE]: "platform_error",
  [QUEUED_RUN_STALLED_CODE]: "platform_error",
  [REVIEWED_CHAT_BINDING_NOT_READY]: "platform_error",
  // Kept as literals to avoid circular/side-effectful imports from heavy scheduler,
  // vendor-runner, and recovery modules; agent-task-run-telemetry.test.ts verifies
  // coverage against their canonical exports.
  workspace_git_scan_cancelled: "platform_error",
  workspace_git_scan_failed: "platform_error",
  workspace_git_scan_output_limit: "platform_error",
  native_environment_blocker: "platform_error",
  chat_control_recovery_proof_unresolved: "platform_error",
  workspace_finalization_failed: "platform_error",
  native_workspace_sync_out_failed: "platform_error",
  native_plugin_workspace_branch_mismatch: "platform_error",
  native_plugin_workspace_owner_mismatch: "platform_error",
  native_workspace_sync_out_unrecoverable: "platform_error",
  native_workspace_sync_out_retry_exhausted: "platform_error",
  workspace_validation_failed: "platform_error",
  workspace_restore_failed: "platform_error",
  remote_workspace_restore_failed: "platform_error",
  workspace_busy: "platform_error",
  native_execution_ownership_unverified: "platform_error",
  native_portable_task_ownership_unverified: "platform_error",
  lease_released_before_terminal: "platform_error",
  plugin_worker_unavailable: "platform_error",
  plugin_runner_task_cleanup_pending: "platform_error",
  queued_run_claim_rejected: "platform_error",
  remote_workspace_sandbox_disk_full: "platform_error",
  runner_remote_provider_launch_unprepared: "platform_error",
  runner_remote_provider_artifact_incompatible: "platform_error",
  runner_remote_provider_verification_unavailable: "platform_error",
  runner_task_admission_rejected: "platform_error",
  runner_ingress_acquisition_failed: "platform_error",
  runner_ingress_startup_failed: "platform_error",
  native_controller_journal_behind_runner: "platform_error",
  native_provider_runtime_missing: "platform_error",
  native_provider_state_incompatible: "platform_error",
  native_provider_session_closed: "platform_error",
  native_adopted_runner_authentication_timeout: "platform_error",
  native_predecessor_retirement_unproven: "platform_error",
  native_log_source_coverage_unproven: "platform_error",
  native_session_supervisor_busy: "platform_error",
  native_failed_before_provider_turn: "platform_error",
  native_startup_cleanup_pending: "platform_error",
  native_pre_dispatch_failure: "platform_error",
  native_finalization_retry_exhausted: "platform_error",
  native_workspace_sync_out_unsafe_archive: "platform_error",
  native_controller_host_unverified: "platform_error",
  native_workspace_finalization_owner_unverified: "platform_error",
  planning_mode_unsupported: "platform_error",
  workspace_worktree_requires_project: "platform_error",
  workspace_verification_cleanup_pending: "platform_error",
  remote_workspace_writer_pending: "platform_error",
  agent_directory_busy: "platform_error",
  process_detached: "platform_error",
  execution_interrupted: "platform_error",
  provider_session_open_timeout: "platform_error",

  // Missing access / user setup / credentials
  configuration_incomplete: "missing_access",
  ephemeral_execution_configuration_required: "missing_access",
  slack_configuration_incomplete: "missing_access",
  signing_secret_unconfigured: "missing_access",
  user_secret_missing: "missing_access",
  user_secret_definition_missing: "missing_access",
  user_secret_definition_inactive: "missing_access",
  secret_inactive: "missing_access",
  version_inactive: "missing_access",
  secret_deleted: "missing_access",
  version_missing: "missing_access",
  secret_team_access_denied: "missing_access",
  secret_system_only: "missing_access",
  secret_connection_oauth: "missing_access",
  secret_scope_invalid: "missing_access",
  binding_missing: "missing_access",
  responsible_user_missing: "missing_access",
  github_access_denied: "missing_access",
  github_app_installation_suspended: "missing_access",
  github_repo_outside_app_installations: "missing_access",
  github_repo_not_accessible: "missing_access",
  github_auth_required: "missing_access",
  project_access_denied: "missing_access",
  permission_denied: "missing_access",
  agent_interaction_denied: "missing_access",
  low_trust_boundary_mismatch: "missing_access",
  low_trust_isolation_unavailable: "missing_access",
  low_trust_requires_isolated_workspace: "missing_access",
  low_trust_requires_sandbox_environment: "missing_access",
  low_trust_runtime_services_denied: "missing_access",
  binding_not_allowed: "missing_access",
  ...mapFailureCodes(TRUST_PRESET_DENY_REASONS, "missing_access"),
  workspace_provider_failed: "missing_access",
  plugin_workspace_owner_mismatch: "missing_access",
  runner_remote_artifact_platform_mismatch: "missing_access",
  runner_remote_codex_artifact_unavailable: "missing_access",
  dot_remote_workspace_access_unavailable: "missing_access",
  responsible_user_unauthorized: "missing_access",
  ...mapFailureCodes(RESPONSIBLE_USER_DENIAL_CODES, "missing_access"),
  [CLOUD_TRIAL_EXHAUSTED_ERROR_CODE]: "missing_access",
  [CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE]: "missing_access",
  runner_ingress_access_rejected: "missing_access",
  chat_failed_run_retry_not_authorized: "missing_access",
  oauth_access_projection_disabled: "missing_access",
  acpx_auth_required: "missing_access",
  codex_auth_required: "missing_access",
  claude_auth_required: "missing_access",
  provider_auth_failed: "missing_access",
  hermes_gateway_auth_failed: "missing_access",
  connection_unavailable: "missing_access",

  // Provider limits
  provider_quota: "provider_limit",
  provider_limit_wait: "provider_limit",
  native_provider_usage_limit: "provider_limit",
  native_provider_overloaded: "provider_limit",
  github_rate_limited: "provider_limit",
  ai_connection_busy: "provider_limit",
  ai_connection_pool_exhausted: "provider_limit",

  // Provider errors (fallback when providerFailure.category is absent or unknown)
  native_provider_model_rejected: "provider_error",
  model_not_found: "provider_error",
  provider_tool_definition_invalid: "provider_error",
  provider_transport_failed: "provider_error",
  provider_process_exited: "provider_error",
  provider_stdout_closed: "provider_error",
  provider_process_output_closed: "provider_error",
  provider_process_status_failed: "provider_error",
  provider_initialize_timeout: "provider_error",
  provider_initialize_protocol_error: "provider_error",
  provider_request_timeout: "provider_error",
  provider_request_protocol_error: "provider_error",
  provider_frame_too_large: "provider_error",
  [PROVIDER_INPUT_LIMIT_ERROR_CODE]: "provider_error",
  environment_provider_unavailable: "provider_error",
  codex_transient_upstream: "provider_error",
  provider_failed: "provider_error",
  provider_session_open_rejected: "provider_error",
  native_provider_startup_rejected: "provider_error",
  paperclip_runner_provider_failed: "provider_error",

  // Waiting for person
  issue_waiting_for_response: "waiting_for_person",
  claude_cli_version_incompatible: "waiting_for_person",
  issue_continuation_waiting_on_review: "waiting_for_person",
  approval_required: "waiting_for_person",
  formal_approval_unavailable: "waiting_for_person",
  [ANTIGRAVITY_SWARM_UNAVAILABLE]: "waiting_for_person",
  native_provider_approval_required: "waiting_for_person",
  native_permission_declined: "waiting_for_person",
  [NATIVE_AGENT_BLOCKER_HANDOFF_CODE]: "waiting_for_person",
  native_environment_blocker_exhausted: "waiting_for_person",
  "heartbeat.daily_run_limit": "waiting_for_person",
  "heartbeat.daily_cost_limit": "waiting_for_person",
  budget_blocked: "waiting_for_person",
  budget_hard_stop: "waiting_for_person",
  budget_exceeded: "waiting_for_person",

  // Task changed / cancelled / superseded
  cancelled: "task_changed",
  operator_cancelled: "task_changed",
  operator_interrupted: "task_changed",
  interrupted: "task_changed",
  server_shutdown_interrupted: "task_changed",
  issue_cancelled: "task_changed",
  issue_paused: "task_changed",
  agent_paused: "task_changed",
  issue_reassigned: "task_changed",
  issue_assignee_changed: "task_changed",
  issue_terminal_status: "task_changed",
  issue_not_in_progress: "task_changed",
  issue_execution_lock_changed: "task_changed",
  issue_dependencies_blocked: "task_changed",
  issue_blocked: "task_changed",
  issue_not_found: "task_changed",
  issue_review_participant_changed: "task_changed",
  queued_comment_discarded: "task_changed",
  task_workspace_binding_unavailable: "task_changed",
  plugin_workspace_lifecycle_changed: "task_changed",
  remote_workspace_authority_changed: "task_changed",
  native_current_wake_comments_changed_after_read: "task_changed",
  native_retry_cancelled: "task_changed",
  native_retry_superseded: "task_changed",
  native_cancelled_continuations: "task_changed",
  native_blocker_superseded_by_queued_request: "task_changed",
  continuation_task_ownership_changed: "task_changed",
  chat_completion_superseded: "task_changed",
  chat_control_completed_source: "task_changed",
  chat_mention_required: "task_changed",
  issue_closed_before_start: "task_changed",
  issue_in_backlog: "task_changed",
  issue_disposition_repair_superseded: "task_changed",
  issue_terminalized: "task_changed",
  lock_released_on_reassignment: "task_changed",
  recovery_no_longer_needed: "task_changed",
  scheduled_retry_superseded: "task_changed",
  legacy_disposition_repair_suppressed: "task_changed",
  heartbeat_wake_on_demand_disabled: "task_changed",
  chat_completion_outbox_owns_retry: "task_changed",
  [PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED]: "task_changed",

  // Agent errors
  invalid_output: "agent_error",
  invalid_response: "agent_error",
  tool_error: "agent_error",
  acpx_turn_failed: "agent_error",
  acpx_stalled_tool: "agent_error",
  test_run_failed: "agent_error",
  prompt_injection_blocked: "agent_error",
  tool_execution_outcome_unknown: "agent_error",
  turn_limit_exhausted: "agent_error",
  semantic_tool_turn_receipt_limit: "agent_error",
  [NATIVE_AGENT_BLOCKER_CONTINUATION_CODE]: "agent_error",
  native_current_wake_comments_unread: "agent_error",
  timeout: "agent_error",
  adapter_failed: "agent_error",
};

const FAILURE_CAUSE_BY_PROVIDER_CATEGORY: Record<string, AgentRunFailureCause> = {
  authentication: "missing_access",
  permission: "missing_access",
  rate_limit: "provider_limit",
  quota_exhausted: "provider_limit",
  overloaded: "provider_limit",
  model_unavailable: "provider_error",
  invalid_request: "provider_error",
  timeout: "provider_error",
  unknown: "provider_error",
};

const PROVIDER_CATEGORY_CODES = new Set([
  "adapter_failed",
  "provider_failed",
  "provider_session_open_rejected",
  "provider_session_open_timeout",
  "native_provider_startup_rejected",
  "paperclip_runner_provider_failed",
  "remote_workspace_restore_failed",
]);

export function agentRunFailureCause(input: {
  errorCode: string | null | undefined;
  providerFailureCategory: string | null | undefined;
  gitAuthFailure?: boolean;
}): AgentRunFailureCause {
  const code = input.errorCode ?? null;
  if (code === "acpx_stalled_tool") {
    return "agent_error";
  }
  if (code && (code === "execution_reconciliation_required" || requiresExecutionReconciliation(code))) {
    return "waiting_for_person";
  }
  if (input.gitAuthFailure && code === "workspace_validation_failed") {
    return "missing_access";
  }
  const providerCause = input.providerFailureCategory
    ? FAILURE_CAUSE_BY_PROVIDER_CATEGORY[input.providerFailureCategory]
    : undefined;
  if (providerCause && (!code || PROVIDER_CATEGORY_CODES.has(code))) return providerCause;
  if (!code) return "unknown";
  return FAILURE_CAUSE_BY_ERROR_CODE[code] ?? "unknown";
}

export function telemetryAdapterType(agent: { adapterType: string; adapterConfig: unknown }): string {
  return agentHarnessName(agent.adapterType, parseObject(agent.adapterConfig));
}

function providerFailureCategory(resultJson: unknown): string | null {
  const providerFailure = parseObject(parseObject(resultJson).providerFailure);
  return typeof providerFailure.category === "string" ? providerFailure.category : null;
}

function gitAuthConnectionFailure(resultJson: unknown): boolean {
  const connectionFailure = parseObject(parseObject(resultJson).connectionFailure);
  return connectionFailure.provider === "git" && connectionFailure.reason === "authentication_failed";
}

function resolveFailureCause(run: TelemetryRun): AgentRunFailureCause | undefined {
  if (!FAILURE_STATES.has(run.status)) return undefined;
  return agentRunFailureCause({
    errorCode: run.errorCode,
    providerFailureCategory: providerFailureCategory(run.resultJson),
    gitAuthFailure: gitAuthConnectionFailure(run.resultJson),
  });
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function readUsageToken(
  source: Record<string, unknown>,
  ...keys: string[]
): number {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
  }
  return 0;
}

function resolveDurationSeconds(
  run: Pick<TelemetryRun, "startedAt" | "finishedAt">,
  now: Date,
): number | undefined {
  if (!run.startedAt) return undefined;
  const startedAtMs = new Date(run.startedAt).getTime();
  const endMs = run.finishedAt ? new Date(run.finishedAt).getTime() : now.getTime();
  return Math.max(0, Math.round((endMs - startedAtMs) / 1000));
}

/**
 * Emits one `agent.task_run` telemetry event for a run that a caller already
 * wrote to a terminal status. The native runtime and the legacy run engine
 * both call this function beside each terminal status write. Call this
 * function after the run commits.
 *
 * This function never throws. A telemetry failure must never fail a run.
 * Telemetry enrichment does an awaited database lookup, so treat this call
 * as best-effort background work: do not let a caller's own required
 * lifecycle work (publishing a live event, cancelling a wake, clearing an
 * issue lock, returning a response) wait behind it. Fire this call with
 * `void emitAgentTaskRun(...)` and never await it, even alongside other
 * required work with `Promise.all` — an awaited `Promise.all` still blocks
 * the caller's return on the slower of the two promises, so it does not
 * remove the delay.
 */
export async function emitAgentTaskRun(db: Db, run: TelemetryRun, before?: RunFailureTransitionState | null): Promise<void> {
  if (
    isPendingNativeRetry({
      status: run.status,
      runtimeMode: run.runtimeMode ?? "legacy",
      nativePhase: run.nativePhase ?? null,
    })
  ) {
    return;
  }
  const wasTerminal = before && isHeartbeatRunTerminalStatus(before.status) && !isPendingNativeRetry(before);
  if (!wasTerminal && isHeartbeatRunTerminalStatus(run.status)) finishRunTrace(run);
  void reportFinalizedRunDiagnostics(db, run);
  if (isScheduledPredecessorRetirementRetry(run)) {
    return;
  }
  try {
    const client = getTelemetryClient();
    if (!client) return;

    const taskId = runBoundIssueReference(run, { includeTaskKey: false }) ?? undefined;
    const taskRowId = taskId && UUID_RE.test(taskId) ? taskId : null;

    const agent = await db
      .select({
        role: agents.role,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
        taskCreatedByUserId: issues.createdByUserId,
        taskResponsibleUserId: issues.responsibleUserId,
      })
      .from(agents)
      .leftJoin(
        issues,
        taskRowId
          ? and(eq(issues.id, taskRowId), eq(issues.companyId, run.companyId))
          : sql`false`,
      )
      .where(eq(agents.id, run.agentId))
      .then((rows) => rows[0] ?? null);

    const usage = parseObject(run.usageJson);
    const model =
      readNonEmptyString(usage.model) ??
      readNonEmptyString(parseObject(agent?.adapterConfig).model) ??
      undefined;

    const person = resolveTelemetryPerson({
      taskCreatedByUserId: agent?.taskCreatedByUserId,
      taskAssignedByUserId: agent?.taskResponsibleUserId,
      runOwnerUserId: run.responsibleUserId,
    });
    const failureCause = resolveFailureCause(run);

    withTelemetryActor({ companyId: run.companyId, person, runId: run.id }, () => trackAgentTaskRun(client, {
      agentId: run.agentId,
      state: run.status,
      ...(agent
        ? { adapterType: telemetryAdapterType(agent), agentRole: agent.role }
        : {}),
      ...(model ? { model } : {}),
      ...(() => {
        const durationSeconds = resolveDurationSeconds(run, new Date());
        return durationSeconds === undefined ? {} : { durationSeconds };
      })(),
      ...(run.usageJson != null
        ? {
            inputTokens: readUsageToken(
              usage,
              "inputTokens",
              "input_tokens",
              "rawInputTokens",
              "raw_input_tokens",
            ),
            outputTokens: readUsageToken(
              usage,
              "outputTokens",
              "output_tokens",
              "rawOutputTokens",
              "raw_output_tokens",
            ),
            cachedTokens: readUsageToken(
              usage,
              "cachedInputTokens",
              "cached_input_tokens",
              "cacheReadInputTokens",
              "cache_read_input_tokens",
            ),
          }
        : {}),
      ...(taskId ? { taskId } : {}),
      ...(failureCause ? { failureCause } : {}),
    }));
  } catch (err) {
    logger.warn(
      { err, runId: run.id },
      "failed to emit agent.task_run telemetry",
    );
  }
}

/** Loads a committed run before emitting telemetry, keeping database rows out of application contracts. */
export async function emitAgentTaskRunById(
  db: Db,
  input: { runId: string; companyId: string },
): Promise<void> {
  try {
    const run = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        issueId: heartbeatRuns.issueId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        status: heartbeatRuns.status,
        createdAt: heartbeatRuns.createdAt,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        usageJson: heartbeatRuns.usageJson,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        contextSnapshot: runBoundIssueContextSnapshotProjection({ includeTaskKey: false }),
        errorCode: heartbeatRuns.errorCode,
        error: heartbeatRuns.error,
        stderrExcerpt: heartbeatRuns.stderrExcerpt,
        driverKind: heartbeatRuns.driverKind,
        runtimeMode: heartbeatRuns.runtimeMode,
        nativePhase: heartbeatRuns.nativePhase,
        resultJson: sql<Record<string, unknown> | null>`jsonb_build_object(
          'providerFailure', jsonb_build_object('category', ${heartbeatRuns.resultJson}->'providerFailure'->'category'),
          'connectionFailure', jsonb_build_object(
            'provider', ${heartbeatRuns.resultJson}->'connectionFailure'->'provider',
            'reason', ${heartbeatRuns.resultJson}->'connectionFailure'->'reason'
          ),
          ${sql.raw(`'${PREDECESSOR_RETIREMENT_RETRY_KEY}'`)}, ${heartbeatRuns.resultJson}->${sql.raw(`'${PREDECESSOR_RETIREMENT_RETRY_KEY}'`)}
        )`,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (run) await emitAgentTaskRun(db, run);
  } catch (err) {
    logger.warn({ err, runId: input.runId }, "failed to load run for agent.task_run telemetry");
  }
}

export async function emitAgentTaskCompleted(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    issueId: string;
    taskCreatedByUserId?: string | null;
    taskAssignedByUserId?: string | null;
    runOwnerUserId?: string | null;
  },
): Promise<void> {
  try {
    const client = getTelemetryClient();
    if (!client) return;

    const agent = await db
      .select({
        id: agents.id,
        role: agents.role,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
      })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) return;

    const model = readNonEmptyString(parseObject(agent.adapterConfig).model) ?? undefined;
    const person = resolveTelemetryPerson({
      taskCreatedByUserId: input.taskCreatedByUserId,
      taskAssignedByUserId: input.taskAssignedByUserId,
      runOwnerUserId: input.runOwnerUserId,
    });
    withTelemetryActor({ companyId: input.companyId, person }, () => trackAgentTaskCompleted(client, {
      agentRole: agent.role,
      agentId: agent.id,
      adapterType: telemetryAdapterType(agent),
      ...(model ? { model } : {}),
      taskId: input.issueId,
    }));
  } catch (err) {
    logger.warn(
      { err, issueId: input.issueId },
      "failed to emit agent.task_completed telemetry",
    );
  }
}
