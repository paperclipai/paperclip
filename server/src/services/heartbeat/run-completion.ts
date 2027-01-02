import { preserveAcceptedRunUsageProjectionSql } from "../usage-receipts.js";
import { answerDocumentQuestions } from "../document-questions.js";
import { isContextCompactionRun } from "../context-compaction.js";
import { isProviderInputLimitError, PROVIDER_INPUT_LIMIT_ERROR_CODE } from "../provider-input-limit.js";
import { providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import { GENERIC_RUN_FAILURE_CODES, NATIVE_PRE_DISPATCH_FAILURE_CODE, NATIVE_PRE_DISPATCH_FAILURE_KEY, NATIVE_PRE_DISPATCH_FAILURE_RECORD,
  PRE_DISPATCH_TASK_WAIT_KEY, failureCauseFromAdapterResult, failureCauseFromError,
  isNativePreDispatchTransientFailure, isPreDispatchTaskWaitGateErrorCode } from "./run-failure-cause.js";
import { INTERRUPTED_PREPARATION_RETRY_REASON } from "../execution-recovery-attempt.js";
import {
  findNativePredecessorRetirementUnproven,
  NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE,
  PREDECESSOR_RETIREMENT_FALLBACK_KEY,
  readPredecessorRetirementFallback,
  type PredecessorRetirementFallback,
} from "../native-runtime/predecessor-retirement.js";
import { classifyPluginTaskResumeRefusal } from "../plugin-task-resume.js";
import { readUnconfirmedPluginCheckpointStatus } from "../plugin-checkpoint-status-diagnostics.js";
import {
  hasPortableTaskOwnershipUnverifiedError,
  PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX,
} from "../plugin-task-ownership.js";
import { releaseUnchangedFallbackWorkspace } from "./predecessor-retirement-fallback.js";
import { type NativeRestartRecoveryClaim } from "../native-runtime/native-restart-recovery.js";
import { hasProvenNoNativeProviderWork, settleUnclaimedNativeCoordinatorRow } from "../native-runtime/unclaimed-coordinator.js";
import { isRemoteRecoveryLeaseMismatchError, NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH } from "../native-runtime/remote-recovery-lease-mismatch.js";
import {
  NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
  NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
} from "../continuation-cause.js";
import { isSandboxProviderDiskFullError, NATIVE_SANDBOX_DISK_FULL } from "../native-runtime/native-sandbox-disk-full.js";
import {
  classifyNativeAttachmentStagingRefusal,
  hasDeterministicStagedAttachmentRefusal,
  nativeAttachmentStagingRefusalAction,
  readNativeStagedAttachmentError,
  STAGED_ATTACHMENT_REFUSAL_ACTION,
} from "../native-runtime/native-staged-attachment-diagnostics.js";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
  withoutSqlStatementText,
} from "@paperclipai/shared";
import {
  isCloudTrialExhaustedError,
  isCloudTrialWorkRequiresModelError,
} from "../cloud-trial-inference.js";
import {
  findExhaustedBoundAiProviderPluginKey,
  isAiProviderBudgetExhaustedError,
  publishAiProviderBudgetExhaustedEvent,
  shouldCheckAiProviderBudgetExhaustion,
} from "../ai-provider-exhaustion-signal.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { nativeTaskSessionPublicationHandled } from "../native-runtime/native-task-session-publication.js";
import { boundOriginalMessage, describeRefusedExactResume, interruptedExactResumeCause } from "../native-runtime/native-exact-resume-failure.js";
import { settledResponsePublicationSql } from "../native-runtime/native-response-publication-receipt.js";
import { persistValidFencedSchemaBlocksOnComment } from "../native-runtime/native-task-metadata.js";
import { externalObjectService } from "../external-objects.js";
import { notifyChatRunMilestones } from "../chat-run-milestone-notifications.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { PROJECT_ACCESS_DENIED, ProjectAccessDeniedError } from "../project-access-denial.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "../antigravity-swarm-refusal.js";
import { PaperclipRunnerProviderProfileError } from "../native-runtime/provider-profile.js";
import { NativeRuntimeEligibilityError } from "../native-runtime/runtime-mode.js";
import { isDotBindingUnavailableReason } from "../dot-runner-broker.js";
import { DOT_SUBSCRIPTION_EXPIRED, dotSubscriptionExpiredConfiguration, isDotSubscriptionExpiredConfiguration } from "../configuration-incomplete.js";
import { McpOAuthError } from "../public-mcp/oauth.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES, isHeartbeatRunTerminalStatus } from "./run-lifecycle.js";
import { ChatControlRecoveryUnresolvedError } from "./queue.js";
import { readTransientRecoveryContractFromRun, readHeartbeatRunErrorFamily, isTransientWorkspacePreparationCode } from "./retries.js";
import { isInteractionOwnedTransientSetupCode } from "../failed-preparation-retry.js";
import {
  CHAT_COMPLETION_SUPERSEDED_CODE,
  ChatCompletionSupersededError,
  hasPendingChatCompletionOutboxRetry,
} from "../chat-completion-delivery.js";
import { RemoteWorkspacePreparationTimeoutError, REMOTE_WORKSPACE_RESTORE_FAILED_CODE, findRemoteWorkspaceRestoreError, isRemoteWorkspaceGitAuthFailedError, isRemoteWorkspaceGitNetworkFailedError, isRemoteWorkspaceSandboxDiskFullError, readRemoteWorkspaceGitAuthRepoUrl } from "../remote-workspace-transport.js";
import { isPluginWorkspaceLifecycleChangedError, PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE } from "../plugin-workspace-lifecycle-error.js";
import { isRemoteWorkspaceAuthorityChangedError, REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE } from "../remote-workspace-authority-error.js";
import { escalateRemoteWorkspaceRestoreFailure } from "../remote-workspace-restore-recovery.js";
import { findReusableSandboxResumeError } from "../reusable-sandbox-resume-error.js";
import { findPluginWorkerUnavailableError, PLUGIN_WORKER_UNAVAILABLE_CODE } from "../plugin-worker-unavailable-error.js";
import { findPluginRunnerTaskCleanupPendingError } from "../plugin-runner-task-cleanup-pending-error.js";
import { EnvironmentRunError } from "../environment-run-orchestrator.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE, findEnvironmentProviderUnavailableError, findTransientEnvironmentRpcUnavailableError } from "../environment-provider-unavailable-error.js";
import { REPOSITORY_CATALOG_UNAVAILABLE_CODE, findRepositoryCatalogUnavailableError } from "../repository-catalog-unavailable-error.js";
import { ManagedProjectAuthCheckUnavailableError } from "../managed-project-auth-check-unavailable-error.js";
import { findPermanentWorkspaceProviderFailureCode, findRetryableWorkspaceStorageSetupCode,
  findWorkspaceProviderFailureSummary, workspaceRuntimeWaitRetry, WORKSPACE_STORAGE_RETRY_CODES } from "../workspace-provider-failure.js";
import { isRunnerRevisionMismatch, RUNNER_REVISION_MISMATCH_CODE, RUNNER_REVISION_MISMATCH_RETRY } from "../runner-revision-mismatch.js";
import {
  RUNNER_REVISION_MISMATCH_EXHAUSTED_MESSAGE,
  RUNNER_REVISION_MISMATCH_HELD_MESSAGE,
  RUNNER_REVISION_MISMATCH_MESSAGE,
} from "../plugin-task-error.js";
import {
  isNonRetryablePluginTaskError,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
  readPluginTaskError,
} from "../environment-task-runtime.js";
import { isStorageUnavailableError, STORAGE_CREDENTIALS_REJECTED_MESSAGE, STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_EXHAUSTED_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_RETRY, storageUnavailableHeldMessage, storageUnavailableMessage } from "../../storage/storage-unavailable.js";
import { type RunSessionOutcome, resolveNextSessionState, normalizeUsageTotals, resolveCacheAdjustedCostUsd, resolveLedgerBiller, resolveLedgerCostStatus, normalizeLedgerBillingType } from "./run-state.js";
import { readGitConnectionFailure } from "../git-connection-failure.js";
import { CONFIGURATION_INCOMPLETE_FAILURE_CODE, ConfigurationIncompleteFailure } from "./run-preparation.js";
import { isWorkspaceValidationFailedRun, isWorkspaceValidationFailure, resolveWorkspaceValidationErrorCode, attachPaperclipSessionMetadataToSessionParams } from "./workspaces.js";
import { isSecretProviderClientError } from "../../secrets/types.js";
import { preserveWorkspaceRestoreRecoveryMetadataSql } from "../legacy-workspace-restore-recovery.js";
import { cancellationResultJson, controllerLeaseLossCancellation, readRunCancellation } from "../run-cancellation.js";
import { isGovernancePauseStop } from "../governance-pause-stop.js";
import { CONTROLLER_LEASE_LOST_FAILURE_CODE, LegacyControllerLeaseLostError } from "../legacy-controller-lease.js";
import { isOwnedAiConnectionSelectionRejection } from "../ai-connection-configuration-failure.js";
import { REVIEWED_CHAT_BINDING_NOT_READY, ReviewedChatBindingDeniedError, ReviewedChatBindingNotReadyError, reviewedChatBindingDenialResultJson } from "../reviewed-chat-binding-diagnostics.js";
import { reportRunFailure } from "../run-failure-report.js";
import { accountRunCost } from "../run-cost-accounting.js";
import { forgetSessionsOfDeletedRun } from "../tool-access/connections/run-session-reset.js";
import { forgetHandoffAfterDeletedRuns } from "../tool-access/connections/run-copies.js";
import { isConversation, settleConversationTurn } from "../agent-conversations.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../legacy-execution-recovery.js";
import { findTemporaryRepositoryError } from "../repository-busy-error.js";
import { isWorkspaceGitScanError } from "../workspace-git-operation-scheduler.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyExecutionRunWork, writeExecutionControl } from "../execution-control-notifications.js";
import { notifyNativeFinalizationWork } from "../native-finalization-notifications.js";
import { findPendingTaskWorkspaceRecoveryHoldError } from "../execution-workspace-policy.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "../heartbeat-run-status-payload.js";
import { publishLiveEvent } from "../live-events.js";
import { HttpError } from "../../errors.js";
import { assertLowTrustTaskWriteAllowed } from "../low-trust-privacy.js";
import { logger } from "../../middleware/logger.js";
import { normalizeResponsibleUserDenialCode } from "../responsible-user-denial-run-outcomes.js";
import { parseObject } from "../../adapters/utils.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON, isChatOriginPublicationCandidate, isExternalChatPresentationContext, mergeHeartbeatRunResultJson, resolveHeartbeatRunResponse, type RunPresentationDecision } from "../heartbeat-run-summary.js";
import { normalizeMaxTurnStopReason } from "../heartbeat-stop-metadata.js";
import { CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE } from "../chat-control-recovery-stop.js";
import { logActivity } from "../activity-log.js";
import { isUnresolvedWorkspaceBaseRefError, readUnresolvedWorkspaceBaseRefDiagnostic, type UnresolvedWorkspaceBaseRefError } from "../workspace-runtime.js";
import { runnerGoalService } from "../runner-goals.js";
import { resolveChatRunPresentationAuthorizationReason } from "../chat-run-publications.js";
import { hasChatRunOwnedProviderInteraction } from "../chat-interaction-arbitration.js";
import { boardResponseWaitPresentsAnswer, conversationTurnPresentsAnswer } from "../native-runtime/native-governance.js";
import { readAcceptedTaskContinuationSummary } from "../heartbeat-run-summary.js";
import { SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON } from "../recovery/stranded-notice.js";
import { MAX_TURN_CONTINUATION_RETRY_REASON, allowsIssueInteractionWake, isResolvedInteractionContinuationWakeContext } from "../../modules/run-dispatch/index.js";
import { ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS } from "../issue-tree-control.js";
import { redactCurrentUserText } from "../../log-redaction.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type { createHeartbeatRunPreparation } from "./run-preparation.js";
import type { createHeartbeatRetries, HeartbeatRetryDependencies } from "./retries.js";
import type { createHeartbeatQueue } from "./queue.js";
import type { createHeartbeatRunControl, HeartbeatRunControlDependencies } from "./run-control.js";
import type { issueService } from "../issues.js";
import type { recoveryService } from "../recovery/index.js";
import { isRunCancellationRefusal } from "../budget-reservations.js";
import type { BudgetServiceHooks } from "../budgets.js";
import type { providerTraceStore } from "../provider-trace-store.js";
import type { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import type { CurrentUserRedactionOptions } from "../../log-redaction.js";
import { ACCOUNTING_CONTENTION_MESSAGE, isAccountingContentionError } from "../accounting-transaction.js";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import type { getRunLogStore, RunLogFinalizeSummary, RunLogHandle } from "../run-log-store.js";
import type { createHeartbeatRunState, getAdapterSessionCodec } from "./run-state.js";
import type { EffectiveRunSessionConfigMetadata } from "./workspaces.js";
import type { Db, agents } from "@paperclipai/db";
import { setupCommandFailureResultJson } from "../workspace-setup-command-failure.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type RunState = ReturnType<typeof createHeartbeatRunState>;
type IssueContext = Awaited<ReturnType<ReturnType<typeof createHeartbeatRunPreparation>["getIssueExecutionContext"]>> | null;
type TaskSession = Awaited<ReturnType<RunState["getTaskSession"]>> | null;

function classifyPreExecutionNativePlatformErrorCode(
  error: unknown,
  depth = 0,
):
  | "runner_remote_process_identity_unavailable"
  | "native_log_source_coverage_unproven"
  | "runner_harness_state_mismatch"
  | "native_session_supervisor_busy"
  | null {
  if (!error || depth > 5) return null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/\bnative_session_supervisor_busy\b/.test(message)) {
    return "native_session_supervisor_busy";
  }
  if (/\brunner_remote_process_identity_unavailable\b/.test(message)) {
    return "runner_remote_process_identity_unavailable";
  }
  if (/\bnative_log_source_coverage_unproven\b/.test(message)) {
    return "native_log_source_coverage_unproven";
  }
  if (
    /\brunner_state_identity_mismatch:\s*(?:prior_attach_failed|prior_owner_terminal_state_indeterminate)\b/.test(message) ||
    /\bprior_owner_terminal_state_indeterminate\b/.test(message)
  ) {
    return "runner_harness_state_mismatch";
  }
  if (typeof error === "object") {
    const value = error as Record<string, unknown>;
    const nested = classifyPreExecutionNativePlatformErrorCode(value.cause, depth + 1);
    if (nested) return nested;
    if (Array.isArray(value.errors)) {
      for (const item of value.errors.slice(0, 3)) {
        const branch = classifyPreExecutionNativePlatformErrorCode(item, depth + 1);
        if (branch) return branch;
      }
    }
  }
  return null;
}
export const OPTIONAL_FINALIZE_TIMEOUT_MS = 30_000;

const PLUGIN_RECOVERY_SETUP_CODES = [
  NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH,
  NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
] as const;

type PluginRecoverySetupCode = (typeof PLUGIN_RECOVERY_SETUP_CODES)[number];

/** Match same-run plugin recovery refusals by explicit error code or bare/prefixed message. */
function classifyPluginRecoverySetupErrorCode(error: unknown, depth = 0): PluginRecoverySetupCode | null {
  if (!error || depth > 4) return null;
  if (typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    for (const candidate of PLUGIN_RECOVERY_SETUP_CODES) {
      if (code === candidate) return candidate;
    }
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  for (const candidate of PLUGIN_RECOVERY_SETUP_CODES) {
    if (message === candidate || message.startsWith(`${candidate}: `)) return candidate;
  }
  if (typeof error === "object") {
    const value = error as { cause?: unknown; errors?: unknown };
    const nested = classifyPluginRecoverySetupErrorCode(value.cause, depth + 1);
    if (nested) return nested;
    if (Array.isArray(value.errors)) {
      for (const item of value.errors.slice(0, 3)) {
        const branch = classifyPluginRecoverySetupErrorCode(item, depth + 1);
        if (branch) return branch;
      }
    }
  }
  return null;
}

/** Completion persists terminal outcomes; the executor retains dispatch and cleanup ownership. */
export interface HeartbeatRunCompletionDependencies extends Pick<RunState,
  "getRun" | "getAgent" | "resolveNormalizedUsageForSession" | "clearTaskSessions" | "upsertTaskSession">,
  Pick<ReturnType<typeof createHeartbeatLifecycle>,
    "mergeRunStopMetadataForAgent" | "setRunStatusIfRunning" | "setWakeupStatus" | "appendRunEvent" |
    "classifyAndPersistRunLiveness" | "completeSkillTestRunForHeartbeatOutcome" | "refreshContinuationSummaryForRun" |
    "findRunIssueComment" | "findLatestCompletedFinalAgentMessage" | "parseMaxTurnContinuationPolicy" |
    "finalizeIssueCommentPolicy" | "handleIssueReviewPathDisposition" | "handleRunLivenessContinuation" |
    "handleSuccessfulRunHandoff" | "updateRuntimeState">,
  Pick<ReturnType<typeof createHeartbeatRetries>,
    "scheduleBoundedRetryForRun" | "scheduleInteractionContinuationInfrastructureRetryIfEligible" | "timerClaimWasFirstHeartbeat">,
  Pick<ReturnType<typeof createHeartbeatRunControl>, "releaseIssueExecutionAndPromote">,
  Pick<HeartbeatRetryDependencies, "finalizeAgentStatus">,
  Pick<ReturnType<typeof createHeartbeatQueue>, "enqueueWakeup"> {
  issuesSvc: Pick<ReturnType<typeof issueService>, "addComment">;
  recovery: Pick<ReturnType<typeof recoveryService>, "reconcileLegacyContinuation" | "reconcileResolvedDependencyWakeBackstop">;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  budgetHooks: BudgetServiceHooks;
  runLogStore: Pick<ReturnType<typeof getRunLogStore>, "finalize">;
  traceStore: Pick<ReturnType<typeof providerTraceStore>, "finalize">;
  finalizeTimeoutMs?: number;
  processRunCancellationSettlements: Pick<HeartbeatRunControlDependencies["processRunCancellationSettlements"], "get">;
  failedProcessRunCancellations: HeartbeatRunCompletionDependencies["processRunCancellationSettlements"];
  pluginWorkerManager?: PluginWorkerManager;
}

interface RunCompletionOutput {
  handle: RunLogHandle | null;
  outputProgressState: { pending: { bytes: number } | null };
  flushOutputProgress: (options?: { force?: boolean }) => Promise<void>;
  settleDeferredLogRecovery?: () => Promise<void>;
  // Getters in the executor retain output that arrives while finalization awaits I/O.
  readonly stdoutExcerpt: string;
  readonly stderrExcerpt: string;
}

interface RunCompletionSession {
  runtimeForAdapter: { sessionId: string | null; sessionDisplayId: string | null };
  previousSessionParams: Record<string, unknown> | null;
  taskKey: string | null;
  configuredModel: string | null;
  sessionConfigMetadata: EffectiveRunSessionConfigMetadata;
}

interface RunCompletionInput {
  run: Run;
  agent: Agent;
  issueId: string | null;
  issueRef: Pick<NonNullable<IssueContext>, "workMode" | "identifier" | "title"> | null;
  signal: AbortSignal;
  output: RunCompletionOutput;
  session: RunCompletionSession;
  readFailureReportSecrets: () => string[];
}

export interface CompleteHeartbeatRunInput extends RunCompletionInput {
  adapterResult: AdapterExecutionResult;
  sessionCodec: ReturnType<typeof getAdapterSessionCodec>;
  taskSessionForRun: TaskSession;
  sessionCompaction: Pick<Awaited<ReturnType<RunState["evaluateSessionCompaction"]>>, "rotate" | "reason">;
  configFreshnessResultMetadata: Record<string, unknown>;
  runLedgerScope: Record<string, unknown>;
  currentUserRedactionOptions: CurrentUserRedactionOptions;
  providerTraceCapture: boolean;
  // Update the executor immediately: a later completion step can still throw.
  onProviderTraceFinalized: () => void;
  issueContext: IssueContext;
  resolvedAiConnectionId?: string | null;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

export interface FailHeartbeatRunInput extends RunCompletionInput {
  runId: string;
  err: unknown;
  identityRedactor: Pick<ReturnType<typeof createAgentIdentityRedactor>, "redact">;
  requiredWorkspaceRestoreEvidence: Record<string, unknown> | null;
  legacyAdapterEntered: boolean;
  /**
   * False only when this controller never entered the native dispatch gate and
   * is not resuming a restart claim. Omitted means provider work may have
   * started, so the failure keeps the native hold.
   */
  nativeDispatchMayHaveStarted?: boolean;
  nativeRestartRecovery?: NativeRestartRecoveryClaim;
  nativeLeaseOwner?: string;
  nativeResumeClaim?: { leaseOwner: string; attempt: number };
  preparingNativeResume?: boolean;
  goalCheckpointSession: { current: { params: Record<string, unknown>; displayId: string } | null };
  previousSessionDisplayId: string | null;
  taskSession: TaskSession;
  /** Set when the run failed on an unretired predecessor and its next attempt was prepared for a fresh sandbox. */
  predecessorRetirementFallback?: PredecessorRetirementFallback | null;
}

export interface FailHeartbeatRunSetupInput {
  run: Run;
  runId: string;
  outerErr: unknown;
  signal: AbortSignal;
  /** True once a legacy adapter or native dispatch began provider work. */
  providerDispatchStarted: boolean;
  preparingNativeResume?: boolean;
  /** See FailHeartbeatRunInput.nativeDispatchMayHaveStarted. */
  nativeDispatchMayHaveStarted?: boolean;
  identityRedactor: Pick<ReturnType<typeof createAgentIdentityRedactor>, "redact">;
  readFailureReportSecrets: () => string[];
}

function mapErrorInCauseChain<T>(
  error: unknown,
  map: (value: unknown) => T | null | undefined,
): T | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    const matched = map(cause);
    if (matched !== null && matched !== undefined) return matched;
  }
  return null;
}

function isChatCompletionSupersededFailure(
  error: unknown,
  thrownFailureCause: string | null,
): boolean {
  if (thrownFailureCause === CHAT_COMPLETION_SUPERSEDED_CODE) return true;
  return Boolean(
    mapErrorInCauseChain(error, (cause) =>
      cause instanceof ChatCompletionSupersededError ||
      (typeof cause === "object" &&
        cause !== null &&
        (cause as { code?: unknown }).code === CHAT_COMPLETION_SUPERSEDED_CODE)
        ? true
        : null,
    ),
  );
}

function findSecretProviderAccessDenied(error: unknown): boolean {
  return Boolean(
    mapErrorInCauseChain(error, (cause) =>
      isSecretProviderClientError(cause) && cause.code === "access_denied" ? true : null,
    ),
  );
}

function findGitConnectionFailure(error: unknown) {
  const failure = mapErrorInCauseChain(error, (cause) => readGitConnectionFailure(cause));
  if (failure) return failure;
  if (!isRemoteWorkspaceSandboxDiskFullError(error) && isRemoteWorkspaceGitAuthFailedError(error)) {
    return {
      schemaVersion: 1 as const,
      provider: "git" as const,
      operation: "clone" as const,
      reason: "authentication_failed" as const,
    };
  }
  return null;
}

function findGitAuthenticationFailureCode(error: unknown): string | null {
  const failure = findGitConnectionFailure(error);
  return failure?.provider === "git" && failure.reason === "authentication_failed"
    ? "github_auth_required"
    : null;
}

function findProjectAccessDeniedError(error: unknown): ProjectAccessDeniedError | null {
  return mapErrorInCauseChain(error, (value) =>
    value instanceof ProjectAccessDeniedError ? value : null,
  );
}

function findConfigurationIncompleteFailure(error: unknown): ConfigurationIncompleteFailure | null {
  return mapErrorInCauseChain(error, (value) =>
    value instanceof ConfigurationIncompleteFailure ? value : null,
  );
}

function findEnvironmentInactiveOrNotFoundFailure(error: unknown): ConfigurationIncompleteFailure | null {
  return mapErrorInCauseChain(error, (value) => {
    if (value instanceof EnvironmentRunError && (value.code === "environment_inactive" || value.code === "environment_not_found")) {
      return new ConfigurationIncompleteFailure(value.message, {
        configurationIncomplete: {
          reason: value.code,
          environmentId: value.environmentId ?? null,
        },
      });
    }
    return null;
  });
}

function findWorkspaceValidationFailure(error: unknown) {
  return mapErrorInCauseChain(error, (value) =>
    isWorkspaceValidationFailure(value) ? value : null,
  );
}

function nonRetryablePreflightFailureCode(error: unknown): string | null {
  if (findProjectAccessDeniedError(error)) return PROJECT_ACCESS_DENIED;
  if (findSecretProviderAccessDenied(error)) return "permission_denied";
  const gitAuthCode = findGitAuthenticationFailureCode(error);
  if (gitAuthCode) return gitAuthCode;
  return mapErrorInCauseChain(error, (cause) => {
    if (cause instanceof PaperclipRunnerProviderProfileError && cause.code === ANTIGRAVITY_SWARM_UNAVAILABLE) {
      return ANTIGRAVITY_SWARM_UNAVAILABLE;
    }
    if (cause instanceof ChatControlRecoveryUnresolvedError) {
      return CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE;
    }
    if (!(cause instanceof HttpError)) return null;
    const code = readNonEmptyString(parseObject(cause.details).code);
    if (cause.status === 409 && code === "chat_failed_run_retry_not_authorized") {
      return "chat_failed_run_retry_not_authorized";
    }
    if (
      (cause.status === 403 || cause.status === 404 || cause.status === 409 || cause.status === 422) &&
      code &&
      NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(code)
    ) {
      return code;
    }
    return null;
  });
}

export const MAX_TURN_CONTINUATION_WAKE_REASON = "max_turns_continuation_retry";

// Build the configuration-incomplete result payload for a workspace base ref
// that never resolved to a commit. The setup catch maps this to errorCode
// `configuration_incomplete`, so the recovery path routes it to a human owner
// instead of a dispatched-then-failed run. The `fingerprint` uses the canonical
// remote ref, not the operator spelling. Two equivalent spellings of one remote
// branch (`fix/foo` and `origin/fix/foo`) share one fingerprint, so a repeated
// failure reuses one active recovery action and does not reset the attempt
// count or post a duplicate notice. A different branch makes a new action.
// Build the configuration-incomplete result payload for a sandbox provider
// plugin that is installed but not `ready`. The `fingerprint` is the plugin
// key plus its status, so every run that hits the same stuck plugin reuses
// one active recovery action instead of posting a fresh notice per attempt,
// while a status change (say `error` -> `disabled`) makes a new one.
function buildSandboxProviderPluginNotReadyResultJson(
  run: typeof heartbeatRuns.$inferSelect,
  failure: { provider: string; pluginKey: string; pluginStatus: string },
): Record<string, unknown> {
  const context = parseObject(run.contextSnapshot);
  return {
    configurationIncomplete: {
      reason: SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON,
      companyId: run.companyId,
      agentId: run.agentId,
      issueId: readNonEmptyString(context.issueId) ?? null,
      projectId: readNonEmptyString(context.projectId) ?? null,
      sandboxProvider: failure.provider,
      pluginKey: failure.pluginKey,
      pluginStatus: failure.pluginStatus,
      fingerprint: `sandbox_provider_plugin:${failure.pluginKey}:${failure.pluginStatus}`,
      missingBindings: [],
    },
  };
}

function buildUnresolvedWorkspaceBaseRefResultJson(
  run: typeof heartbeatRuns.$inferSelect,
  error: UnresolvedWorkspaceBaseRefError,
): Record<string, unknown> {
  const context = parseObject(run.contextSnapshot);
  const diagnostic = readUnresolvedWorkspaceBaseRefDiagnostic(error);
  return {
    configurationIncomplete: {
      reason: "workspace_base_ref_unresolved",
      ...(diagnostic ? { baseRefDiagnostic: diagnostic } : {}),
      companyId: run.companyId,
      agentId: run.agentId,
      issueId: readNonEmptyString(context.issueId) ?? null,
      projectId: readNonEmptyString(context.projectId) ?? null,
      requestedRef: error.requestedRef,
      defaultBranch: error.defaultBranch,
      attemptedRefs: error.attemptedRefs,
      fetchError: error.fetchError,
      fingerprint: `workspace_base_ref:${error.recoveryIdentityRef}`,
      missingBindings: [],
    },
  };
}

function isMaxTurnExhaustionRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "errorCode" | "resultJson">,
) {
  const resultJson = parseObject(run.resultJson);
  return Boolean(
    normalizeMaxTurnStopReason(resultJson.stopReason) ??
    normalizeMaxTurnStopReason(run.errorCode),
  );
}

// environment-runtime.ts's resolveSandboxProviderPlugin "not_ready" message,
// e.g. 'Sandbox provider "kubernetes" is installed via plugin
// "acme.kubernetes-sandbox-provider", but that plugin is currently error.'
// The plugin row exists but its status is `error` (a failed activation),
// `disabled` (an operator switched it off) or `upgrade_pending`. Unlike the
// worker restart window above, nothing on the run path ever changes that
// status: only an operator enabling the plugin, or a server boot that
// re-activates a bundled plugin, does. Re-running the agent produces the
// identical failure every time, so the setup catch classifies it as
// `configuration_incomplete` (routed to a human owner) instead of a retryable
// `setup_failed` that the scheduler would keep re-dispatching.
const SANDBOX_PROVIDER_PLUGIN_NOT_READY_RE =
  /sandbox provider "([^"]*)" is installed via plugin "([^"]*)", but that plugin is currently (error|disabled|upgrade_pending)\b/i;

export function parseSandboxProviderPluginNotReadyFailureMessage(
  value: unknown,
): { provider: string; pluginKey: string; pluginStatus: string } | null {
  if (typeof value !== "string") return null;
  const match = SANDBOX_PROVIDER_PLUGIN_NOT_READY_RE.exec(value);
  if (!match) return null;
  return {
    provider: match[1] ?? "",
    pluginKey: match[2] ?? "",
    pluginStatus: (match[3] ?? "").toLowerCase(),
  };
}

function mergeAdapterRecoveryMetadata(input: {
  resultJson: Record<string, unknown> | null | undefined;
  errorFamily?: string | null;
  retryNotBefore?: string | null;
}) {
  const errorFamily = readNonEmptyString(input.errorFamily);
  const retryNotBefore = readNonEmptyString(input.retryNotBefore);
  if (!input.resultJson && !errorFamily && !retryNotBefore)
    return input.resultJson ?? null;

  return {
    ...(input.resultJson ?? {}),
    ...(errorFamily ? { errorFamily } : {}),
    ...(retryNotBefore
      ? {
          retryNotBefore,
          transientRetryNotBefore: retryNotBefore,
          ...(errorFamily === "provider_quota"
            ? { providerQuotaRetryNotBefore: retryNotBefore }
            : {}),
        }
      : {}),
  };
}

type DotConfigurationIncompleteReason =
  | typeof DOT_SUBSCRIPTION_EXPIRED
  | "dot_pairing_required"
  | "dot_disabled"
  | "dot_config_invalid";

function dotConfigIncompleteFailure(
  error: unknown,
  run: Pick<typeof heartbeatRuns.$inferSelect, "companyId" | "agentId">,
): ConfigurationIncompleteFailure | null {
  let reason: DotConfigurationIncompleteReason | null = null;
  if (error instanceof McpOAuthError && isDotBindingUnavailableReason(error.reason)) {
    reason = error.reason;
  } else if (error instanceof PaperclipRunnerProviderProfileError || error instanceof NativeRuntimeEligibilityError) {
    if (error.code === "paperclip_runner_dot_disabled") {
      reason = "dot_disabled";
    } else if (error.code === "paperclip_runner_dot_config_invalid") {
      reason = error.detailReason === "dot_pairing_required" ? "dot_pairing_required" : "dot_config_invalid";
    }
  }
  if (!reason) return null;
  const message = error instanceof Error ? error.message : "Dot configuration is incomplete.";
  if (reason === DOT_SUBSCRIPTION_EXPIRED) {
    return new ConfigurationIncompleteFailure(message, {
      configurationIncomplete: dotSubscriptionExpiredConfiguration(run.companyId, run.agentId),
    });
  }
  const actionUrl = reason === "dot_disabled"
    ? "/instance/settings/experimental"
    : `/agents/${run.agentId}/configuration`;
  return new ConfigurationIncompleteFailure(message, {
    configurationIncomplete: {
      reason,
      companyId: run.companyId,
      agentId: run.agentId,
      actionUrl,
      fingerprint: `${reason}:${run.agentId}`,
    },
  });
}

export function isConfigurationIncompleteFailedRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "errorCode"> | null | undefined,
) {
  return (
    run?.errorCode === CONFIGURATION_INCOMPLETE_FAILURE_CODE ||
    run?.errorCode === "model_not_found"
  );
}

/**
 * Failure signatures from sandbox→host git workspace reconciliation. These
 * describe the state of the SHARED workspace (divergent histories written by
 * different runs), not a defect in the agent that happened to run last —
 * putting the agent into a sticky `error` state over them removes a healthy
 * agent from rotation while leaving the actual problem (the workspace)
 * untouched. The run still fails and carries the full message.
 */
const WORKSPACE_SYNC_CONFLICT_SIGNATURES = [
  "Failed to merge concurrent remote git histories",
  "Failed to integrate concurrent remote git history",
  "did not send all necessary objects",
  "lacks these prerequisite commits",
];

export function isWorkspaceSyncConflictFailure(
  message: string | null | undefined,
): boolean {
  if (!message) return false;
  return WORKSPACE_SYNC_CONFLICT_SIGNATURES.some((signature) =>
    message.includes(signature),
  );
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// Keep the watchdog's closed cause and timings so the run and its failure
// report show whether renewal stalled in the database or the event loop.
function controllerLeaseLossEvidence(reason: unknown) {
  return reason instanceof LegacyControllerLeaseLostError
    ? { controllerLeaseLoss: { cause: reason.leaseLossCause, ...reason.leaseLossTiming } }
    : {};
}

// Attribute a stop the lease watchdog caused, whether the adapter returned
// or threw. A requested stop recorded earlier still wins in cancellationResultJson.
function controllerLeaseLossResultJson(signal: AbortSignal) {
  return signal.reason instanceof LegacyControllerLeaseLostError
    ? {
        cancellation: controllerLeaseLossCancellation(signal.reason.leaseLossCause),
        ...controllerLeaseLossEvidence(signal.reason),
      }
    : {};
}

/** Persist the resolved presentation and wake dependents in its committing transaction. */
export async function recordRunPresentationDecision(db: Db, input: {
  companyId: string; runId: string; issueId?: string; decision: RunPresentationDecision;
}) {
  await db.transaction(async tx => {
    await notifyChatRunMilestones(tx, { companyId: input.companyId, runId: input.runId, issueId: input.issueId });
    await tx.update(heartbeatRuns).set({
      resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ presentationDecision: input.decision })}::jsonb
        || ${typeof input.decision.commentId === "string" ? settledResponsePublicationSql() : sql`'{}'::jsonb`}`,
      updatedAt: new Date(),
    }).where(eq(heartbeatRuns.id, input.runId));
  });
}

export function withFinalizeTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`finalization timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Bound optional run-log finalization without abandoning the log writer when a
 * reattached run's deferred log recovery is still pending. Completion waits at
 * most `timeoutMs` for recovery, then for finalization. When recovery outlives
 * the timeout, the writer is finalized once recovery settles, so the store
 * releases the open writer and its upload demand.
 */
export async function finalizeRunLogBounded(input: {
  settleDeferredLogRecovery?: () => Promise<void>;
  finalize: () => Promise<RunLogFinalizeSummary>;
  timeoutMs: number;
  onFailure: (error: unknown) => void;
  onLateFailure: (error: unknown) => void;
}): Promise<RunLogFinalizeSummary | null> {
  const recovery = Promise.resolve()
    .then(() => input.settleDeferredLogRecovery?.() ?? undefined)
    .catch(() => undefined);
  let recoverySettled = false;
  try {
    await withFinalizeTimeout(
      recovery.then(() => { recoverySettled = true; }),
      input.timeoutMs,
    );
  } catch (error) {
    input.onFailure(error);
  }
  if (!recoverySettled) {
    void recovery
      .then(() => input.finalize())
      .catch((lateError) => input.onLateFailure(lateError));
    return null;
  }
  try {
    return await withFinalizeTimeout(input.finalize(), input.timeoutMs);
  } catch (error) {
    input.onFailure(error);
    return null;
  }
}

/**
 * Finalize a provider trace during executor teardown with a bound, so optional
 * trace storage cannot hold environment leases or the active-run entry open.
 */
export async function finalizeProviderTraceOnTeardown(input: {
  providerTraceCapture: boolean;
  providerTraceFinalized: boolean;
  nativeSessionResumeScheduled: boolean;
  traceStore: Pick<ReturnType<typeof providerTraceStore>, "finalize">;
  run: { id: string; companyId: string };
  timeoutMs?: number;
  onFailure: (error: unknown) => void;
}): Promise<boolean> {
  if (!input.providerTraceCapture || input.providerTraceFinalized || input.nativeSessionResumeScheduled) {
    return input.providerTraceFinalized;
  }
  try {
    await withFinalizeTimeout(
      input.traceStore.finalize(input.run.id, input.run.companyId),
      input.timeoutMs ?? OPTIONAL_FINALIZE_TIMEOUT_MS,
    );
    return true;
  } catch (error) {
    input.onFailure(error);
    return false;
  }
}

export function createHeartbeatRunCompletion(db: Db, dependencies: HeartbeatRunCompletionDependencies) {
  const {
    getRun,
    getAgent,
    resolveNormalizedUsageForSession,
    clearTaskSessions,
    upsertTaskSession,
    mergeRunStopMetadataForAgent,
    setRunStatusIfRunning,
    setWakeupStatus,
    appendRunEvent,
    classifyAndPersistRunLiveness,
    completeSkillTestRunForHeartbeatOutcome,
    refreshContinuationSummaryForRun,
    findRunIssueComment,
    findLatestCompletedFinalAgentMessage,
    parseMaxTurnContinuationPolicy,
    finalizeIssueCommentPolicy,
    handleIssueReviewPathDisposition,
    handleRunLivenessContinuation,
    handleSuccessfulRunHandoff,
    updateRuntimeState,
    scheduleBoundedRetryForRun,
    scheduleInteractionContinuationInfrastructureRetryIfEligible,
    timerClaimWasFirstHeartbeat,
    releaseIssueExecutionAndPromote,
    finalizeAgentStatus,
    enqueueWakeup,
    issuesSvc,
    recovery,
    getCurrentUserRedactionOptions,
    budgetHooks,
    runLogStore,
    traceStore,
    finalizeTimeoutMs = OPTIONAL_FINALIZE_TIMEOUT_MS,
    processRunCancellationSettlements,
    failedProcessRunCancellations,
    pluginWorkerManager,
  } = dependencies;

  async function completeRun(input: CompleteHeartbeatRunInput) {
    const { run, agent, issueId, issueRef, signal, output, session, readFailureReportSecrets, adapterResult, sessionCodec, taskSessionForRun, sessionCompaction,
      configFreshnessResultMetadata, runLedgerScope, currentUserRedactionOptions,
      providerTraceCapture, onProviderTraceFinalized, issueContext, onLog } = input;
    const { runtimeForAdapter, previousSessionParams, taskKey, configuredModel, sessionConfigMetadata } = session;
    const { handle, outputProgressState, flushOutputProgress } = output;
    const processCancellation =
      processRunCancellationSettlements.get(run.id) ??
      failedProcessRunCancellations.get(run.id);
    await processCancellation?.settled;
    let outcome: RunSessionOutcome;
    const latestRun = await getRun(run.id, { unsafeFullResultJson: true });
    if (isHeartbeatRunTerminalStatus(latestRun?.status)) {
      outcome = latestRun.status;
    } else if (signal.aborted) {
      outcome = "cancelled";
    } else if (adapterResult.nativeFinalization) {
      const nativeTerminal =
        adapterResult.nativeFinalization.terminal.runTerminalState;
      outcome =
        nativeTerminal === "succeeded"
          ? "succeeded"
          : nativeTerminal === "cancelled"
            ? "cancelled"
            : "failed";
    } else if (adapterResult.timedOut) {
      outcome = "timed_out";
    } else if (adapterResult.resultJson?.status === "cancelled") {
      outcome = "cancelled";
    } else if (
      (adapterResult.exitCode ?? 0) === 0 &&
      !adapterResult.errorMessage &&
      !adapterResult.signal &&
      !processCancellation?.failed
    ) {
      outcome = "succeeded";
    } else {
      outcome = "failed";
    }

    const nextSessionState = resolveNextSessionState({
      adapterType: agent.adapterType,
      codec: sessionCodec,
      adapterResult,
      outcome,
      previousParams: previousSessionParams,
      previousDisplayId: runtimeForAdapter.sessionDisplayId,
      previousLegacySessionId: runtimeForAdapter.sessionId,
    });
    const rawUsage = normalizeUsageTotals(adapterResult.usage);
    const sessionUsageResolution = await resolveNormalizedUsageForSession({
      agentId: agent.id,
      runId: run.id,
      sessionId:
        nextSessionState.displayId ?? nextSessionState.legacySessionId,
      rawUsage,
      usageBasis: adapterResult.usageBasis ?? null,
    });
    const normalizedUsage = sessionUsageResolution.normalizedUsage;
    const runErrorMessage =
      outcome === "cancelled"
        ? redactCurrentUserText(withoutSqlStatementText(latestRun?.error ?? adapterResult.errorMessage ?? "Cancelled"), currentUserRedactionOptions)
        : outcome === "succeeded"
          ? null
          : redactCurrentUserText(
              withoutSqlStatementText(adapterResult.errorMessage ??
                (outcome === "timed_out" ? "Timed out" : "Adapter failed")),
              currentUserRedactionOptions,
            );
    const recordedResponsibleUserDenialCode =
      normalizeResponsibleUserDenialCode(latestRun?.errorCode);
    const providerInputRejected = outcome === "failed" &&
      isProviderInputLimitError(adapterResult.errorCode, adapterResult.errorMessage);
    const exhaustedAiProviderPluginKey =
      outcome === "failed" && !providerInputRejected && shouldCheckAiProviderBudgetExhaustion(adapterResult.errorCode)
        ? await findExhaustedBoundAiProviderPluginKey(
            db,
            pluginWorkerManager,
            agent,
            input.resolvedAiConnectionId,
          )
        : null;
    const runErrorCode =
      outcome === "timed_out"
        ? "timeout"
        : outcome === "cancelled"
          ? (latestRun?.errorCode ?? "cancelled")
          : outcome === "failed"
            ? (providerInputRejected
                ? PROVIDER_INPUT_LIMIT_ERROR_CODE
                : exhaustedAiProviderPluginKey
                ? AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE
                : (adapterResult.errorCode ??
                  recordedResponsibleUserDenialCode ??
                  "adapter_failed"))
            : null;
    // A generic code alone does not say what failed; record a bounded cause.
    const failureCause = outcome === "failed" && runErrorCode && GENERIC_RUN_FAILURE_CODES.has(runErrorCode)
      ? failureCauseFromAdapterResult(adapterResult, { processCancellationFailed: Boolean(processCancellation?.failed) })
      : null;
    if (failureCause) {
      logger.warn({ runId: run.id, errorCode: runErrorCode, failureCause }, "heartbeat run failed");
    }

    async function persistSessionState(finalizedRun: Run) {
      await updateRuntimeState(
        agent,
        finalizedRun,
        adapterResult,
        { legacySessionId: nextSessionState.legacySessionId },
        normalizedUsage,
      );
      if (!taskKey) return;
      if (nativeTaskSessionPublicationHandled(finalizedRun.runnerProfileJson, {
        runId: finalizedRun.id,
        companyId: finalizedRun.companyId,
        agentId: agent.id,
        taskKey,
        adapterType: agent.adapterType,
      })) return;
      if (
        adapterResult.clearSession ||
        (!nextSessionState.params && !nextSessionState.displayId)
      ) {
        await clearTaskSessions(agent.companyId, agent.id, {
          taskKey,
          adapterType: agent.adapterType,
          expectedRunId: finalizedRun.id,
        });
      } else {
        await upsertTaskSession({
          companyId: agent.companyId,
          agentId: agent.id,
          adapterType: agent.adapterType,
          taskKey,
          sessionParamsJson: attachPaperclipSessionMetadataToSessionParams(
            nextSessionState.params,
            configuredModel,
            sessionConfigMetadata,
          ),
          sessionDisplayId: nextSessionState.displayId,
          lastRunId: finalizedRun.id,
          lastError: runErrorMessage,
        });
      }
    }

    let logSummary: RunLogFinalizeSummary | null = null;
    if (handle) {
      logSummary = await finalizeRunLogBounded({
        settleDeferredLogRecovery: output.settleDeferredLogRecovery,
        finalize: () => measureRunPhase("completion.output", () => runLogStore.finalize(handle)),
        timeoutMs: finalizeTimeoutMs,
        onFailure: (error) => logger.warn(
          { error, runId: run.id },
          "run log finalization failed without affecting run outcome",
        ),
        onLateFailure: (error) => logger.warn(
          { error, runId: run.id },
          "deferred run log finalization failed after completion",
        ),
      });
    }
    const finalLogBytes = logSummary?.bytes;
    if (outputProgressState.pending && typeof finalLogBytes === "number") {
      outputProgressState.pending.bytes = finalLogBytes;
    }
    await flushOutputProgress({ force: true });

    if (providerTraceCapture) {
      try {
        await withFinalizeTimeout(
          traceStore.finalize(run.id, run.companyId),
          finalizeTimeoutMs,
        );
        onProviderTraceFinalized();
      } catch (error) {
        logger.warn(
          { error, runId: run.id },
          "provider trace finalization failed without affecting run outcome",
        );
      }
    }

    const status =
      outcome === "succeeded"
        ? "succeeded"
        : outcome === "cancelled"
          ? "cancelled"
          : outcome === "timed_out"
            ? "timed_out"
            : "failed";

    const cacheAdjustedCostUsd = adapterResult.costUsdExact != null && adapterResult.cacheAdjustedCostUsd == null
      ? null : resolveCacheAdjustedCostUsd(adapterResult);
    const usageJson: Record<string, unknown> = {
      accountingReceiptReady: adapterResult.usageComplete !== false,
      costUsdExact: adapterResult.costUsdExact ?? null,
      providerRequestId: adapterResult.providerRequestId ?? null,
      ...(normalizedUsage ?? {}),
      ...(adapterResult.usageByModel ? { usageByModel: adapterResult.usageByModel } : {}),
      ...(rawUsage
        ? {
            rawInputTokens: rawUsage.inputTokens,
            rawInputIncludesCached: false,
            rawCachedInputTokens: rawUsage.cachedInputTokens,
            rawOutputTokens: rawUsage.outputTokens,
          }
        : {}),
      ...(sessionUsageResolution.derivedFromSessionTotals
        ? { usageSource: "session_delta" }
        : adapterResult.usageBasis === "per_run"
          ? { usageSource: "per_run" }
          : {}),
      ...((nextSessionState.displayId ??
      nextSessionState.legacySessionId)
        ? {
            persistedSessionId:
              nextSessionState.displayId ??
              nextSessionState.legacySessionId,
          }
        : {}),
      sessionReused:
        runtimeForAdapter.sessionId != null ||
        runtimeForAdapter.sessionDisplayId != null,
      taskSessionReused: taskSessionForRun != null,
      freshSession:
        runtimeForAdapter.sessionId == null &&
        runtimeForAdapter.sessionDisplayId == null,
      sessionRotated: sessionCompaction.rotate,
      sessionRotationReason: sessionCompaction.reason,
      configFreshness: configFreshnessResultMetadata,
      provider:
        readNonEmptyString(adapterResult.provider) ?? "unknown",
      biller: resolveLedgerBiller(adapterResult),
      model: readNonEmptyString(adapterResult.model) ?? "unknown",
      ...(adapterResult.costUsd != null
        ? { costUsd: adapterResult.costUsd }
        : {}),
      ...(cacheAdjustedCostUsd != null
        ? { cacheAdjustedCostUsd }
        : {}),
      pricingProvenance: adapterResult.pricingProvenance,
      costStatus: adapterResult.costStatus ?? resolveLedgerCostStatus({
        costUsd: cacheAdjustedCostUsd ?? (adapterResult.costUsdExact != null ? Number(adapterResult.costUsdExact) : null),
        billingType: normalizeLedgerBillingType(adapterResult.billingType),
        inputTokens: normalizedUsage?.inputTokens ?? 0,
        cachedInputTokens: normalizedUsage?.cachedInputTokens ?? 0,
        outputTokens: normalizedUsage?.outputTokens ?? 0,
      }),
      billingType: normalizeLedgerBillingType(
        adapterResult.billingType,
      ),
    };

    const persistedResultJson = cancellationResultJson(latestRun ?? run, outcome, mergeHeartbeatRunResultJson(
      mergeRunStopMetadataForAgent(agent, outcome, {
        resultJson: mergeAdapterRecoveryMetadata({
          resultJson: {
            ...(adapterResult.nativeFinalization || outcome === "cancelled"
              ? parseObject(latestRun?.resultJson)
              : {}),
            ...parseObject(adapterResult.resultJson),
            ...(adapterResult.executionRecovery
              ? { executionRecovery: adapterResult.executionRecovery }
              : {}),
            ...(outcome === "cancelled" ? controllerLeaseLossResultJson(signal) : {}),
            ...(failureCause ? { failureCause } : {}),
            configFreshness: configFreshnessResultMetadata,
          },
          errorFamily: adapterResult.errorFamily ?? null,
          retryNotBefore: adapterResult.retryNotBefore ?? null,
        }),
        errorCode: runErrorCode,
        errorMessage: runErrorMessage,
      }),
      adapterResult.summary ?? null,
    ), runErrorCode, runErrorMessage);

    const ledgerScope = runLedgerScope;
    const finalRunPatch: Partial<typeof heartbeatRuns.$inferInsert> = {
      // Accounting must acknowledge even a proven pre-provider failure:
      // that transaction releases the reservation without creating a charge.
      costAccountingPending: true,
      finishedAt: new Date(),
      error: runErrorMessage,
      errorCode: runErrorCode,
      exitCode: adapterResult.exitCode,
      signal: adapterResult.signal,
      usageJson: { ...usageJson, ledgerScope },
      resultJson: persistedResultJson,
      sessionIdAfter:
        nextSessionState.displayId ?? nextSessionState.legacySessionId,
      stdoutExcerpt: output.stdoutExcerpt,
      stderrExcerpt: output.stderrExcerpt,
      logBytes: logSummary?.bytes,
      logSha256: logSummary?.sha256,
      logCompressed: logSummary?.compressed ?? false,
    };
    const deferFailedStatusBroadcast = outcome === "failed";
    const persistedRunWrite = await measureRunPhase("completion.terminal_write", () =>
      deferFailedStatusBroadcast
        ? setRunStatusIfRunning(
            run.id,
            status,
            finalRunPatch,
            { adapterErrorMeta: adapterResult.errorMeta, secretValues: readFailureReportSecrets() },
            { deferLiveStatusBroadcast: true },
          )
        : setRunStatusIfRunning(
            run.id,
            status,
            finalRunPatch,
            { adapterErrorMeta: adapterResult.errorMeta, secretValues: readFailureReportSecrets() },
          ),
    );
    let autoRetryScheduled = false;
    let broadcastRun: typeof heartbeatRuns.$inferSelect | null =
      deferFailedStatusBroadcast && persistedRunWrite.updated ? persistedRunWrite.run : null;
    try {
    let persistedRun: typeof heartbeatRuns.$inferSelect | null =
      persistedRunWrite.run;
    if (!persistedRunWrite.updated) {
      persistedRun = null;
      // Native reconciliation can commit and project the terminal status in
      // the narrow window between adapter completion and this live write.
      // The status is authoritative, but it must not make us discard the
      // adapter's semantic result, usage, logs, or presentation decision.
      // Only complete the late metadata write when the reconciler chose the
      // same terminal status; a conflicting terminal outcome remains owned
      // by the path that won the compare-and-set. Owned legacy cancellation
      // likewise keeps the provider session, logs, and usage after Stop wins.
      if (
        (adapterResult.nativeFinalization ||
          (processCancellation && !processCancellation.failed && status === "cancelled")) &&
        persistedRunWrite.run?.status === status
      ) {
        persistedRun = await db
          .update(heartbeatRuns)
          .set({
            ...finalRunPatch,
            resultJson: preserveWorkspaceRestoreRecoveryMetadataSql(
              cancellationResultJson(persistedRunWrite.run, status, finalRunPatch.resultJson, runErrorCode, runErrorMessage) ?? null,
            ),

            usageJson: preserveAcceptedRunUsageProjectionSql({ ...parseObject(persistedRunWrite.run.usageJson), ...parseObject(finalRunPatch.usageJson) }),
            finishedAt:
              persistedRunWrite.run.finishedAt ?? finalRunPatch.finishedAt,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(heartbeatRuns.id, run.id),
              eq(heartbeatRuns.status, status),
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null);
      }
      if (!persistedRun) {
        await measureRunPhase("completion.cost", () => accountRunCost(db, run.id, budgetHooks)).catch((err) => {
          logger.error({ err, runId: run.id }, "Late run accounting queued for recovery");
        });
        logger.info(
          {
            runId: run.id,
            attemptedStatus: status,
            currentStatus: persistedRunWrite.run?.status ?? null,
          },
          "skipping late run finalization because the run already left running state",
        );
        return;
      }
    }
    if (persistedRun) {
      if (exhaustedAiProviderPluginKey) {
        publishAiProviderBudgetExhaustedEvent({
          companyId: run.companyId,
          pluginKey: exhaustedAiProviderPluginKey,
          agentId: run.agentId,
        });
      }
      // Accounting recovery is independent of workspace or issue finalization.
      await measureRunPhase("completion.cost", () => accountRunCost(db, persistedRun!.id, budgetHooks)).catch((err) => {
        logger.error({ err, runId: run.id }, "Run accounting queued for recovery");
      });
      persistedRun =
        (await measureRunPhase("completion.liveness", () => classifyAndPersistRunLiveness(
          persistedRun!,
          persistedResultJson,
        ))) ?? persistedRun;
    }

    await setWakeupStatus(
      run.wakeupRequestId,
      outcome === "succeeded" ? "completed" : status,
      {
        finishedAt: new Date(),
        error: runErrorMessage,
      },
    );

    const finalizedRun = persistedRun ?? (await getRun(run.id));
    if (broadcastRun && finalizedRun) broadcastRun = finalizedRun;
    const settleAgent = () => finalizeAgentStatus(agent.id, outcome, runErrorMessage, {
      keepIdleOnFailure:
        outcome === "failed" &&
        (autoRetryScheduled ||
          runErrorCode === AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE ||
          (finalizedRun
            ? readHeartbeatRunErrorFamily(finalizedRun) === "provider_quota"
            : runErrorCode === "provider_quota") ||
          isWorkspaceSyncConflictFailure(adapterResult.errorMessage)),
      wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
    });
    if (finalizedRun) {
      await appendRunEvent(finalizedRun, {
        eventType: "lifecycle",
        stream: "system",
        level: outcome === "succeeded" ? "info" : "error",
        message: `run ${outcome}`,
        payload: {
          status,
          exitCode: adapterResult.exitCode,
          ...(readRunCancellation(finalizedRun.resultJson) ? { cancellation: readRunCancellation(finalizedRun.resultJson) } : {}),
        },
      });
      try {
        await completeSkillTestRunForHeartbeatOutcome({
          run: finalizedRun,
          issueId,
          issueWorkMode: issueRef?.workMode ?? null,
          outcome,
          error: runErrorMessage,
        });
      } catch (err) {
        logger.warn(
          { err, runId: finalizedRun.id, issueId },
          "failed to complete skill test run after heartbeat finalization",
        );
        await onLog(
          "stderr",
          `[paperclip] Failed to complete skill test run: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      const livenessRun = finalizedRun;
      await measureRunPhase("completion.summary", () => refreshContinuationSummaryForRun(livenessRun, agent));
      const skipRunIssueComment =
        parseObject(livenessRun.contextSnapshot).skipIssueComment === true;
      let resolvedPresentationDecision: RunPresentationDecision | null =
        null;
      try {
        const existingRunComment = issueId
          ? await measureRunPhase("response.resolve", () => findRunIssueComment(
              livenessRun.id,
              livenessRun.companyId,
              issueId,
              persistedResultJson,
            ))
          : null;
        const finalAgentMessage =
          await measureRunPhase("response.resolve", () => findLatestCompletedFinalAgentMessage(
            livenessRun.id,
            livenessRun.companyId,
          ));
        const externalChatPresentationCandidate = isChatOriginPublicationCandidate(livenessRun.contextSnapshot);
        const externalChatPresentationAuthorization =
          issueId && externalChatPresentationCandidate
            ? await measureRunPhase("response.authorize", () => resolveChatRunPresentationAuthorizationReason(db, {
                companyId: livenessRun.companyId,
                issueId,
                runId: livenessRun.id,
              }))
            : null;
        const externalChatPresentationContext = isExternalChatPresentationContext(
          livenessRun.contextSnapshot,
          externalChatPresentationAuthorization === CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON,
        );
        const resolved = resolveHeartbeatRunResponse({
          resultJson: persistedResultJson,
          interactionOwnsResponse: Boolean(issueId && readAcceptedTaskContinuationSummary(persistedResultJson) &&
            await hasChatRunOwnedProviderInteraction(db, { companyId: livenessRun.companyId, issueId, runId: livenessRun.id })),
          conversationTurnFinished: Boolean(issueId) && isConversation(issueContext) && livenessRun.status === "succeeded"
            && await measureRunPhase("response.resolve", () => conversationTurnPresentsAnswer({
              db, companyId: livenessRun.companyId, issueId: issueId!, runId: livenessRun.id,
              finalizationPhase: persistedResultJson?.finalizationPhase,
              finalizationReasonCode: persistedResultJson?.finalizationReasonCode,
            })),
          boardResponseTurnFinished: Boolean(issueId) && !isConversation(issueContext) && !externalChatPresentationContext && livenessRun.status === "succeeded"
            && await measureRunPhase("response.resolve", () => boardResponseWaitPresentsAnswer({
              db, companyId: livenessRun.companyId, issueId: issueId!, runId: livenessRun.id,
              agentId: livenessRun.agentId,
              finalizationPhase: persistedResultJson?.finalizationPhase,
              finalizationReasonCode: persistedResultJson?.finalizationReasonCode,
            })),
          nativeConversationFinalResponse: livenessRun.runtimeMode === "native" && isConversation(issueContext),
          existingComment: existingRunComment,
          finalAgentMessage,
          preferFinalResponseOverExistingComment:
            externalChatPresentationContext,
          externalChatReviewResponseSummaryAuthorized:
            persistedResultJson?.finalizationReasonCode ===
              "governed_response_waiting" &&
            externalChatPresentationAuthorization ===
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON,
          externalChatResponseWakeSummaryAuthorized:
            Boolean(adapterResult.nativeFinalization) &&
            externalChatPresentationAuthorization ===
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON,
        });
        let presentationDecision: RunPresentationDecision =
          resolved.decision;

        if (
          issueId &&
          !skipRunIssueComment &&
          presentationDecision.commentAction === "create" &&
          resolved.text
        ) {
          // The presentation resolver exposes only the final assistant
          // surface selected from completed final messages or accepted
          // semantic results. For an exactly bound external-chat run,
          // authorize that narrow presentation as the provider reply;
          // ordinary internal runs retain the private default.
          const presentationAuthorizationReason =
            await measureRunPhase("response.authorize", () => resolveChatRunPresentationAuthorizationReason(db, {
              companyId: livenessRun.companyId,
              issueId,
              runId: livenessRun.id,
            }));
          let comment: Awaited<ReturnType<typeof issuesSvc.addComment>> | null = null;
          try {
            comment = await measureRunPhase("response.add_comment", () => issuesSvc.addComment(
              issueId!,
              resolved.text!,
              { agentId: agent.id, runId: livenessRun.id },
              {
                authorizationReason: presentationAuthorizationReason,
                completionReply: true,
                beforeLockedWrite: async (tx) => {
                  await assertLowTrustTaskWriteAllowed(
                    tx,
                    livenessRun.companyId,
                    { id: issueId!, companyId: livenessRun.companyId },
                    { type: "agent", agentId: agent.id, runId: livenessRun.id },
                  );
                },
              },
            ));
          } catch (err) {
            if (
              err instanceof HttpError &&
              err.status === 403 &&
              (err.details as { code?: string } | undefined)?.code === "low_trust_mixed_trust_write_blocked"
            ) {
              logger.warn(
                { issueId, runId: livenessRun.id, agentId: agent.id },
                "suppressed low-trust completion reply on shared or open task",
              );
              presentationDecision = {
                ...presentationDecision,
                commentAction: "none",
                reasonCodes: [
                  ...presentationDecision.reasonCodes,
                  "issue_comment_suppressed",
                ],
              };
            } else {
              throw err;
            }
          }
          if (comment) {
            await persistValidFencedSchemaBlocksOnComment(
              db,
              livenessRun.companyId,
              comment.id,
              resolved.text!,
            );
            await externalObjectService(db).syncCommentSafely(comment.id);
            presentationDecision = {
              ...presentationDecision,
              commentId: comment.id,
              reasonCodes: [
                ...presentationDecision.reasonCodes,
                "resolved_response_materialized",
              ],
            };
            await measureRunPhase("response.activity", () => logActivity(db, {
              companyId: livenessRun.companyId,
              actorType: "agent",
              actorId: agent.id,
              agentId: agent.id,
              runId: livenessRun.id,
              issueId,
              action: "issue.comment_added",
              entityType: "issue",
              entityId: issueId,
              details: {
                commentId: comment.id,
                bodySnippet: comment.body.slice(0, 120),
                identifier: issueRef?.identifier ?? null,
                issueTitle: issueRef?.title ?? null,
                authorizationReason: presentationAuthorizationReason,
                source: "run_presentation_resolver",
                presentationSource: presentationDecision.chosenSource,
              },
            }));
          }
        } else if (presentationDecision.commentAction === "create") {
          presentationDecision = {
            ...presentationDecision,
            commentAction: "none",
            reasonCodes: [
              ...presentationDecision.reasonCodes,
              skipRunIssueComment
                ? "issue_comment_suppressed"
                : "run_has_no_issue",
            ],
          };
        }

        if (existingRunComment && isConversation(issueContext) && livenessRun.status === "succeeded") {
          await db.transaction((tx) => answerDocumentQuestions(tx, {
            id: existingRunComment.id, body: existingRunComment.body, companyId: livenessRun.companyId,
            agentId: agent.id, runId: livenessRun.id,
          }));
        }

        await recordRunPresentationDecision(db, { companyId: livenessRun.companyId,
          runId: livenessRun.id, issueId: issueId ?? undefined, decision: presentationDecision });
        await appendRunEvent(livenessRun, {
          eventType: "run.presentation.resolved",
          stream: "system",
          level: "info",
          message: "run presentation resolved",
          payload: { presentationDecision },
        });
        resolvedPresentationDecision = presentationDecision;
      } catch (err) {
        await onLog(
          "stderr",
          `[paperclip] Failed to resolve run presentation: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      if (outcome === "failed" && isMaxTurnExhaustionRun(livenessRun)) {
        const policy = parseMaxTurnContinuationPolicy(agent);
        if (policy.enabled && policy.maxAttempts > 0) {
          const retry = await scheduleBoundedRetryForRun(livenessRun, agent, {
            retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
            wakeReason: MAX_TURN_CONTINUATION_WAKE_REASON,
            maxAttempts: policy.maxAttempts,
            delayMs: policy.delayMs,
          });
          autoRetryScheduled = retry?.outcome === "scheduled";
        } else {
          await appendRunEvent(livenessRun, {
            eventType: "lifecycle",
            stream: "system",
            level: "warn",
            message:
              "Max-turn continuation suppressed because the policy is disabled",
            payload: {
              retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
              policy,
            },
          });
        }
      } else if (
        outcome === "failed" &&
        readTransientRecoveryContractFromRun(livenessRun)
      ) {
        const retry = await scheduleBoundedRetryForRun(livenessRun, agent);
        autoRetryScheduled = retry?.outcome === "scheduled";
      } else if (
        outcome === "failed" &&
        !(await legacyExecutionNeedsReconciliationWithEvidence(db, livenessRun))
      ) {
        const retry = await scheduleInteractionContinuationInfrastructureRetryIfEligible(
          livenessRun,
          agent,
        );
        autoRetryScheduled = retry?.outcome === "scheduled";
      }
      const issueCommentPolicyResult = await finalizeIssueCommentPolicy(
        livenessRun,
        agent,
        resolvedPresentationDecision,
      );
      const conversationSettled = await settleConversationTurn(db, livenessRun);
      await releaseIssueExecutionAndPromote(livenessRun, {
        suppressImmediateRecovery: conversationSettled ||
          readNonEmptyString(
            parseObject(livenessRun.contextSnapshot).goalControlRequestId,
          ) !== null ||
          isContextCompactionRun(livenessRun.contextSnapshot) ||
          parseObject(livenessRun.contextSnapshot)
            .resumeSessionGoalHeartbeat === true,
      });
      if (!conversationSettled) {
        await handleIssueReviewPathDisposition(livenessRun);
        if (livenessRun.runtimeMode !== "native") {
          await recovery.reconcileLegacyContinuation(livenessRun.id);
        } else {
          await handleRunLivenessContinuation(livenessRun);
          await handleSuccessfulRunHandoff(
            issueCommentPolicyResult.outcome === "retry_queued" ||
              issueCommentPolicyResult.outcome === "retry_exhausted"
              ? { ...livenessRun, issueCommentStatus: issueCommentPolicyResult.outcome }
              : livenessRun,
            agent,
          );
        }
      }
      if (
        outcome === "succeeded" &&
        issueId &&
        parseObject(adapterResult.resultJson).goalRolloverRequired === true
      ) {
        const rolloverProjection = await runnerGoalService(db).projection(
          livenessRun.companyId,
          issueId,
          agent.id,
        );
        if (rolloverProjection?.goal?.status === "active") {
          await enqueueWakeup(agent.id, {
            source: "automation",
            triggerDetail: "system",
            reason: "goal_control",
            payload: {
              issueId,
              intent: "goal_rollover",
              predecessorRunId: livenessRun.id,
            },
            idempotencyKey: `goal_rollover:${livenessRun.id}`,
            requestedByActorType: "system",
            contextSnapshot: {
              issueId,
              taskKey: issueId,
              resumeSessionGoalHeartbeat: true,
              skipIssueComment: true,
              goalRolloverFromRunId: livenessRun.id,
            },
          });
        }
      }

      // Dependency wake re-check: if this run's issue was marked done mid-run,
      // the route-time `issue_blockers_resolved` wake may have been gated by
      // workspace finalization or merged into this run. Reuse the level-triggered
      // dependency backstop so finalize and periodic recovery share idempotency,
      // readiness, active-path, and observability rules.
      if (issueId && finalizedRun) {
        try {
          const blockerIssueStatus = await db
            .select({ status: issues.status })
            .from(issues)
            .where(eq(issues.id, issueId))
            .then((rows) => rows[0]?.status ?? null);
          if (blockerIssueStatus === "done") {
            await recovery.reconcileResolvedDependencyWakeBackstop({
              runId: finalizedRun.id,
              companyId: finalizedRun.companyId,
              blockerIssueId: issueId,
              source: "workspace.finalize",
            });
          }
        } catch (finalizeWakeErr) {
          logger.warn(
            { err: finalizeWakeErr, runId: run.id, issueId },
            "failed to evaluate dependent wakes after workspace_finalize",
          );
        }
      }
    }

    if (finalizedRun) {
      await persistSessionState(finalizedRun);
      await forgetSessionsOfDeletedRun(db, finalizedRun);
      await forgetHandoffAfterDeletedRuns(db, finalizedRun);
    }
    await settleAgent();
    } finally {
      if (broadcastRun) {
        await publishDeferredRunStatus(broadcastRun, autoRetryScheduled);
      }
    }
  }

  async function publishDeferredRunStatus(
    targetRun: Run,
    autoRetryScheduled: boolean,
  ) {
    const stamped = await writeExecutionControl(
      db,
      DELIVERY_QUEUES.executionStatus,
      (tx) =>
        tx
          .update(heartbeatRuns)
          .set({
            executionStatusDeliveryId: randomUUID(),
            resultJson: autoRetryScheduled
              ? sql`(coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'autoRetryDecisionPending') || '{"autoRetryScheduled":true}'::jsonb`
              : sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'autoRetryDecisionPending'`,
            updatedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, targetRun.id))
          .returning()
          .then((rows) => rows[0] ?? null),
      {
        companyId: targetRun.companyId,
        agentId: targetRun.agentId,
        runId: targetRun.id,
      },
    ).catch((err) => {
      logger.warn(
        { err, runId: targetRun.id },
        "failed to persist deferred run status delivery; emitting live event directly",
      );
      return null;
    });
    const payloadRun = stamped ?? targetRun;
    publishLiveEvent({
      companyId: payloadRun.companyId,
      type: "heartbeat.run.status",
      payload: buildHeartbeatRunStatusLiveEventPayload(payloadRun, {
        autoRetryScheduled,
      }),
    });
  }

  /**
   * The pre-dispatch record for a native run that failed before provider work
   * could start, else nothing. Only a failure path calls it, so the normal
   * path gains no I/O. Missing or unreadable evidence keeps the native hold.
   */
  async function nativePreDispatchFailureResult(runId: string, dispatchMayHaveStarted: boolean | undefined) {
    if (dispatchMayHaveStarted !== false) return null;
    try {
      return (await hasProvenNoNativeProviderWork(db, runId))
        ? { [NATIVE_PRE_DISPATCH_FAILURE_KEY]: NATIVE_PRE_DISPATCH_FAILURE_RECORD }
        : null;
    } catch (error) {
      logger.warn({ err: error, runId }, "could not prove a native failure started no provider work; keeping the native hold");
      return null;
    }
  }

  /**
   * Runtime selection leaves an unclaimed coordinator ("observed", attempt 0).
   * It counts as pending cleanup and would hold the re-queued successor, so a
   * failure proven to start no provider work closes it as a terminal failure
   * and clears any shutdown-stamped recoveryState.
   * The guard matches only an unclaimed row; a claimed one keeps its owner.
   */
  async function settleUnclaimedNativeCoordinator(
    run: Pick<Run, "id" | "companyId">,
    failureCode: string = NATIVE_PRE_DISPATCH_FAILURE_CODE,
  ) {
    await settleUnclaimedNativeCoordinatorRow(db, {
      companyId: run.companyId,
      runId: run.id,
      failureCode,
    });
  }

  async function settleUnclaimedNativeCoordinatorIfProvenNoWork(
    run: Pick<Run, "id" | "companyId" | "runtimeMode">,
    failureCode: string = NATIVE_PRE_DISPATCH_FAILURE_CODE,
  ) {
    if (run.runtimeMode !== "native") return;
    if (!(await hasProvenNoNativeProviderWork(db, run.id))) return;
    await settleUnclaimedNativeCoordinator(run, failureCode);
  }

  /**
   * A native run that failed on a transient database fault before provider
   * work re-queues itself in the uncharged, bounded interrupted-preparation
   * lane. An answered interaction keeps its own continuation retry.
   */
  async function scheduleNativePreDispatchRetry(run: Run, agent: Agent) {
    if (!isNativePreDispatchTransientFailure(run) || isResolvedInteractionContinuationWakeContext(run.contextSnapshot)) return null;
    try {
      await settleUnclaimedNativeCoordinator(run);
    } catch (error) {
      logger.warn({ err: error, runId: run.id }, "could not close the unclaimed native coordinator; keeping the native hold");
      return null;
    }
    const scheduled = await scheduleBoundedRetryForRun(run, agent, { retryReason: INTERRUPTED_PREPARATION_RETRY_REASON }).catch((retryError) => {
      logger.warn({ err: retryError, runId: run.id }, "failed to re-queue a native run that failed before provider work");
      return null;
    });
    if (scheduled?.outcome === "not_scheduled" && "errorCode" in scheduled && isPreDispatchTaskWaitGateErrorCode(scheduled.errorCode)) {
      const waitPatch = {
        [PRE_DISPATCH_TASK_WAIT_KEY]: { version: 1 as const, providerWorkStarted: false as const, errorCode: scheduled.errorCode },
      };
      await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify(waitPatch)}::jsonb` })
        .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "failed")))
        .catch(error => logger.warn({ err: error, runId: run.id }, "could not record that a pre-dispatch retry is waiting on a task gate"));
    }
    return scheduled;
  }

  /**
   * A run that failed only because its predecessor on the reused sandbox could
   * not be retired did no provider work, and its next attempt starts on a fresh
   * sandbox. It re-queues itself in the uncharged interrupted-preparation lane,
   * like a transient pre-dispatch fault, whatever its runtime mode. An answered
   * interaction keeps its response through its own continuation retry. Its own
   * coordinator, claimed or not, ends without a result: nothing ran under it.
   */
  async function schedulePredecessorRetirementFallbackRetry(run: Run, agent: Agent, fallback: PredecessorRetirementFallback | null | undefined) {
    if (!fallback || run.status !== "failed") return null;
    const scheduled = await schedulePredecessorRetirementContinuation(run, agent, fallback);
    if (scheduled?.outcome !== "scheduled") {
      const taskWaitCode = scheduled?.outcome === "not_scheduled" && "errorCode" in scheduled && isPreDispatchTaskWaitGateErrorCode(scheduled.errorCode)
        ? scheduled.errorCode : null;
      const refusalPatch = {
        continuationScheduling: "refused",
        ...(taskWaitCode ? { [PRE_DISPATCH_TASK_WAIT_KEY]: { version: 1 as const, providerWorkStarted: false as const, errorCode: taskWaitCode } } : {}),
      };
      await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify(refusalPatch)}::jsonb` })
        .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "failed")))
        .catch(error => logger.warn({ err: error, runId: run.id }, "could not record that a run's continuation was not scheduled"));
    }
    return scheduled;
  }

  async function schedulePredecessorRetirementContinuation(run: Run, agent: Agent, fallback: PredecessorRetirementFallback) {
    // Files this run's setup may have written are never dropped: without the
    // shared unchanged-files proof the workspace stays dirty and preserved.
    const released = await releaseUnchangedFallbackWorkspace(db, run).catch((error) => {
      logger.warn({ err: error, runId: run.id }, "could not prove the failed run left its workspace unchanged");
      return false;
    });
    if (!released) return { outcome: "workspace_preservation_required" as const };
    try {
      // Recorded only once the workspace is settled: it makes the run eligible for retry.
      if (!readPredecessorRetirementFallback(run.resultJson)) {
        const [task] = run.issueId ? await db.select({ status: issues.status }).from(issues)
          .where(and(eq(issues.companyId, run.companyId), eq(issues.id, run.issueId))) : [];
        const record = { [PREDECESSOR_RETIREMENT_FALLBACK_KEY]: { ...fallback, ...(task ? { issueStatusAtFailure: task.status } : {}) },
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };
        await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify(record)}::jsonb` })
          .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "failed")));
        run = { ...run, resultJson: { ...parseObject(run.resultJson), ...record } };
      }
      await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureCode: NATIVE_PRE_DISPATCH_FAILURE_CODE,
        leaseOwner: null, leaseExpiresAt: null, recoveryState: null, nextAttemptAt: null, controlDeadlineAt: null, updatedAt: new Date() })
        .where(and(eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
          isNull(nativeRunFinalizations.resultId), inArray(nativeRunFinalizations.phase, ["observed", "retryable_failure", "terminal_failure"])));
    } catch (error) {
      logger.warn({ err: error, runId: run.id }, "could not close the native coordinator of a run that did no provider work");
      return null;
    }
    // An answered interaction keeps its own wake, so the retry still carries
    // the answer as a resolved-interaction continuation, in the uncharged lane.
    const wakeReason = isResolvedInteractionContinuationWakeContext(run.contextSnapshot)
      || allowsIssueInteractionWake(parseObject(run.contextSnapshot), ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS)
      ? readNonEmptyString(parseObject(run.contextSnapshot).wakeReason) : null;
    return scheduleBoundedRetryForRun(run, agent, { retryReason: INTERRUPTED_PREPARATION_RETRY_REASON,
      ...(wakeReason ? { wakeReason } : {}) }).catch((retryError) => {
      logger.warn({ err: retryError, runId: run.id }, "failed to re-queue a run whose predecessor could not be retired");
      return null;
    });
  }

  async function settleStagedAttachmentRefusalCoordinator(input: {
    run: Pick<Run, "id" | "companyId" | "agentId">;
    issueId: string;
    message: string;
    err: unknown;
    failureCode: string;
    nextAction: string;
    identityRedactor: FailHeartbeatRunInput["identityRedactor"];
    nativeRestartRecovery?: NativeRestartRecoveryClaim;
    nativeLeaseOwner?: string;
    nativeResumeClaim?: { leaseOwner: string; attempt: number };
  }): Promise<Run | null> {
    const claim = input.nativeRestartRecovery;
    const resumeClaim = input.nativeResumeClaim;
    const leaseOwner = input.nativeLeaseOwner;
    const ownerMatch = claim
      ? and(
          eq(nativeRunFinalizations.phase, "observed"),
          eq(nativeRunFinalizations.leaseOwner, claim.leaseOwner),
          eq(nativeRunFinalizations.controllerGeneration, claim.controllerGeneration),
          eq(nativeRunFinalizations.attempt, claim.providerAttempt),
        )
      : resumeClaim
        ? and(
            eq(nativeRunFinalizations.phase, "observed"),
            eq(nativeRunFinalizations.leaseOwner, resumeClaim.leaseOwner),
            eq(nativeRunFinalizations.attempt, resumeClaim.attempt),
          )
        : leaseOwner
          ? and(
              eq(nativeRunFinalizations.phase, "observed"),
              eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            )
          : and(
              inArray(nativeRunFinalizations.phase, ["observed", "retryable_failure"]),
              isNull(nativeRunFinalizations.leaseOwner),
            );
    const diagnostic = readNativeStagedAttachmentError(input.err);
    const detailPatch = input.identityRedactor.redact({
      message: input.message,
      originalFailureCode: input.failureCode,
      recoverable: false,
      ...(diagnostic ? { stagedAttachment: diagnostic } : {}),
      recoveryOwner: { kind: "board" },
      nextAction: input.nextAction,
    });
    const now = new Date();
    return db.transaction(async (tx) => {
      const [task] = await tx
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          executionRunId: issues.executionRunId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.run.companyId)))
        .for("update");
      await notifyExecutionRunWork(tx as unknown as Db, {
        companyId: input.run.companyId,
        runId: input.run.id,
        issueId: input.issueId,
      });
      await notifyNativeFinalizationWork(tx as unknown as Db, {
        companyId: input.run.companyId,
        runId: input.run.id,
        issueId: input.issueId,
      });
      await notifyDeliveryWork(tx as unknown as Db, DELIVERY_QUEUES.accounting, input.run.companyId);
      const [settled] = await tx
        .update(nativeRunFinalizations)
        .set({
          phase: "terminal_failure",
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
          controlDeadlineAt: null,
          recoveryState: "blocked",
          failureCode: input.failureCode,
          failureDetail: sql`coalesce(${nativeRunFinalizations.failureDetail}, '{}'::jsonb) || ${JSON.stringify(detailPatch)}::jsonb`,
          updatedAt: now,
        })
        .where(
          and(
            eq(nativeRunFinalizations.companyId, input.run.companyId),
            eq(nativeRunFinalizations.runId, input.run.id),
            isNull(nativeRunFinalizations.resultId),
            ownerMatch,
          ),
        )
        .returning({ runId: nativeRunFinalizations.runId, attempt: nativeRunFinalizations.attempt });
      if (!settled) return null;
      const [updatedRun] = await tx
        .update(heartbeatRuns)
        .set({
          nativePhase: "terminal_failure",
          nativePhaseUpdatedAt: now,
          executionControlDeadlineAt: null,
        })
        .where(
          and(
            eq(heartbeatRuns.companyId, input.run.companyId),
            eq(heartbeatRuns.id, input.run.id),
            eq(heartbeatRuns.status, "failed"),
          ),
        )
        .returning();
      const stillOwnsTask =
        task?.assigneeAgentId === input.run.agentId &&
        ["in_progress", "in_review"].includes(task.status) &&
        (!task.executionRunId || task.executionRunId === input.run.id) &&
        (!task.checkoutRunId || task.checkoutRunId === input.run.id);
      if (stillOwnsTask) {
        await issueRecoveryActionService(tx as unknown as Db).upsertSourceScoped({
          companyId: input.run.companyId,
          sourceIssueId: input.issueId,
          kind: "active_run_watchdog",
          ownerType: "board",
          ownerAgentId: null,
          returnOwnerAgentId: input.run.agentId,
          cause: input.failureCode,
          fingerprint: createHash("sha256")
            .update(`${input.run.id}:${input.failureCode}`)
            .digest("hex"),
          evidence: {
            runId: input.run.id,
            coordinatorAttempt: settled.attempt,
            sourceFailureCode: input.failureCode,
            ...(diagnostic ? { stagedAttachment: diagnostic } : {}),
            recoveryDisposition: input.failureCode,
          },
          nextAction: input.nextAction,
          wakePolicy: null,
          maxAttempts: 3,
          supersedeOnIdentityChange: true,
        });
      }
      return updatedRun ?? null;
    });
  }

  async function failRun(input: FailHeartbeatRunInput): Promise<{ preserveFailedWorkspace: true } | undefined> {
    const { run, agent, issueId, issueRef, signal, output, session, readFailureReportSecrets, runId, err, identityRedactor, requiredWorkspaceRestoreEvidence,
      legacyAdapterEntered, nativeDispatchMayHaveStarted, nativeRestartRecovery, nativeLeaseOwner, nativeResumeClaim,
      goalCheckpointSession, previousSessionDisplayId, taskSession, predecessorRetirementFallback } = input;
    const { runtimeForAdapter, previousSessionParams, taskKey, configuredModel, sessionConfigMetadata } = session;
    const { handle, outputProgressState, flushOutputProgress } = output;
    // A process adapter may throw while its owned Stop is joining the
    // child. Let the cancellation write settle before attempting failure.
    await processRunCancellationSettlements.get(run.id)?.settled;
    const providerFailure = providerFailureFromError(err);
    let preserveFailedWorkspace = false;
    let runnerRevisionWaitOutcome: string | undefined;
    let runtimeWaitScheduled = false;
    let autoRetryScheduled = false;
    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const redactFailureText = (text: string) =>
      redactCurrentUserText(identityRedactor.redact(text), currentUserRedactionOptions);
    // Bounded code from the error or its first three causes; never message text.
    const thrownFailureCause = failureCauseFromError(err, providerFailure);
    // Exhausted accounting retries carry their own bounded message. The code
    // stays generic (adapter_failed) so existing retry paths still apply;
    // failureCause records the SQLSTATE.
    const accountingContention = isAccountingContentionError(err);
    const thrownMessage = accountingContention ? ACCOUNTING_CONTENTION_MESSAGE : withoutSqlStatementText(
      redactFailureText(err instanceof Error ? err.message : "Unknown adapter failure"), thrownFailureCause);
    const workspaceValidationFailure = findWorkspaceValidationFailure(err);
    const configurationIncompleteFailure =
      findConfigurationIncompleteFailure(err) ??
      findEnvironmentInactiveOrNotFoundFailure(err) ??
      dotConfigIncompleteFailure(err, run);
    const recordedRun = await getRun(run.id).catch(() => null);
    const recordedResponsibleUserDenialCode =
      normalizeResponsibleUserDenialCode(recordedRun?.errorCode);
    // The runtime resolution is scoped to the adapter try block. The
    // durable coordinator is also the stronger authority here: legacy
    // runs simply have no row, while native result-less exhaustion keeps
    // its named failure instead of being flattened to `adapter_failed`.
    const nativeCoordinator = await db
      .select({
        issueId: nativeRunFinalizations.issueId,
        phase: nativeRunFinalizations.phase,
        resultId: nativeRunFinalizations.resultId,
        failureCode: nativeRunFinalizations.failureCode,
        attempt: nativeRunFinalizations.attempt,
        recoveryHistory: nativeRunFinalizations.recoveryHistory,
      })
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, run.id))
      .limit(1)
      .then((rows) => rows[0] ?? null)
      .catch(() => null);
    const nativeTerminalFailureCode =
      nativeCoordinator?.phase === "terminal_failure" &&
      nativeCoordinator.resultId === null
        ? nativeCoordinator.failureCode
        : null;
    const stagedAttachmentRefusal = nativeTerminalFailureCode === null && hasDeterministicStagedAttachmentRefusal(err);
    const attachmentStagingRefusal = nativeTerminalFailureCode === null ? classifyNativeAttachmentStagingRefusal(err) : null;
    // A same-run exact-checkpoint retry can fail closed before the executor
    // claims a provider attempt, for example when the interrupted attempt left
    // its checkpoint unresumable. The refusal alone hides why the run retried,
    // so the reported failure names the interrupted attempt first. Failure
    // classification reads only the thrown error (here and, through
    // `nativeExactResumeRefusal.refusal`, in the retry and recovery
    // classifiers). Both texts are masked whole before any length budget cuts
    // them, so a cut cannot leave an unmasked username prefix.
    const exactResumeCause = interruptedExactResumeCause(nativeCoordinator);
    const interruptedExactResume = exactResumeCause
      ? { ...exactResumeCause, originalMessage: redactFailureText(exactResumeCause.originalMessage) }
      : null;
    const storageUnavailable = isStorageUnavailableError(err);
    const runnerRevisionMismatch = nativeTerminalFailureCode === null && isRunnerRevisionMismatch(err);
    const workspaceStorageRetryCode = nativeTerminalFailureCode === null ? findRetryableWorkspaceStorageSetupCode(err) : null;
    const permanentWorkspaceProviderCode = nativeTerminalFailureCode === null ? findPermanentWorkspaceProviderFailureCode(err) : null;
    const remoteWorkspacePreparationTimeout = !legacyAdapterEntered && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null && err instanceof RemoteWorkspacePreparationTimeoutError
      ? err : null;
    const nonRetryablePreflightCode = nonRetryablePreflightFailureCode(err);
    const predecessorRetirementUnproven =
      nativeTerminalFailureCode === null && Boolean(findNativePredecessorRetirementUnproven(err));
    const pluginTaskResumeRefusal =
      run.runtimeMode === "native" && nativeTerminalFailureCode === null
        ? classifyPluginTaskResumeRefusal(err)
        : null;
    const portableTaskOwnershipUnverified =
      run.runtimeMode === "native" && nativeTerminalFailureCode === null && hasPortableTaskOwnershipUnverifiedError(err);
    const preExecutionNativePlatformCode =
      run.runtimeMode === "native" && nativeTerminalFailureCode === null
        ? classifyPreExecutionNativePlatformErrorCode(err)
        : null;
    const failureErrorCode =
      nonRetryablePreflightCode ??
      (workspaceValidationFailure ? resolveWorkspaceValidationErrorCode(workspaceValidationFailure) : null) ??
      configurationIncompleteFailure?.code ??
      recordedResponsibleUserDenialCode ??
      nativeTerminalFailureCode ??
      (isChatCompletionSupersededFailure(err, thrownFailureCause) ? CHAT_COMPLETION_SUPERSEDED_CODE : null) ??
      (storageUnavailable ? STORAGE_UNAVAILABLE_CODE : null) ??
      (runnerRevisionMismatch ? RUNNER_REVISION_MISMATCH_CODE : null) ??
      workspaceStorageRetryCode ??
      permanentWorkspaceProviderCode ??
      remoteWorkspacePreparationTimeout?.code ??
      (predecessorRetirementUnproven ? NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE : null) ??
      (pluginTaskResumeRefusal === "permanent" ? "runner_harness_state_mismatch" : null) ??
      (pluginTaskResumeRefusal === "transient" ? "native_session_interrupted" : null) ??
      (portableTaskOwnershipUnverified ? PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX : null) ??
      (stagedAttachmentRefusal ? "runner_harness_state_mismatch" : null) ??
      attachmentStagingRefusal ??
      preExecutionNativePlatformCode ??
      "adapter_failed";
    // Only a `storage_unavailable` run gets a storage wait. Under any other code
    // (for example a native recovery hold that keeps the files without
    // replaying an unfinished turn) nothing retries it, so offer Retry instead.
    const message = interruptedExactResume
      ? describeRefusedExactResume(interruptedExactResume, thrownMessage)
      // A refused /swarm explains itself in one plain sentence (its provider failure); the
      // Runner's command JSON stays in the run's log and recovery history, not in the error.
      : failureErrorCode === ANTIGRAVITY_SWARM_UNAVAILABLE && providerFailure?.message.trim()
        ? redactFailureText(providerFailure.message.trim())
      : !storageUnavailable ? thrownMessage
        : failureErrorCode === STORAGE_UNAVAILABLE_CODE ? storageUnavailableMessage(err) : storageUnavailableHeldMessage(err);
    const failureCause = GENERIC_RUN_FAILURE_CODES.has(failureErrorCode) ? thrownFailureCause : null;
    if (recordedRun?.status === "cancelled" && isRunCancellationRefusal(err)) {
      logger.info({ runId, errorCode: recordedRun.errorCode }, "run stopped before dispatch");
    } else {
      logger.error({ err: identityRedactor.redact({ message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined }), runId,
        errorCode: failureErrorCode, failureCause: thrownFailureCause }, "heartbeat execution failed");
    }

    let logSummary: RunLogFinalizeSummary | null = null;
    if (handle) {
      logSummary = await finalizeRunLogBounded({
        settleDeferredLogRecovery: output.settleDeferredLogRecovery,
        finalize: () => measureRunPhase("completion.output", () => runLogStore.finalize(handle)),
        timeoutMs: finalizeTimeoutMs,
        onFailure: (finalizeErr) => logger.warn(
          { err: finalizeErr, runId },
          "failed to finalize run log after error",
        ),
        onLateFailure: (finalizeErr) => logger.warn(
          { err: finalizeErr, runId },
          "failed to finalize run log after deferred recovery",
        ),
      });
    }
    const finalLogBytes = logSummary?.bytes;
    if (outputProgressState.pending && typeof finalLogBytes === "number") {
      outputProgressState.pending.bytes = finalLogBytes;
    }
    await flushOutputProgress({ force: true }).catch((flushErr) => {
      logger.warn(
        { err: flushErr, runId },
        "failed to flush run output progress after error",
      );
    });

    const latestRunAtFailure = await getRun(run.id).catch(() => null);
    const governancePauseStopAtFailure = Boolean(
      latestRunAtFailure &&
      isGovernancePauseStop({ status: "cancelled", resultJson: latestRunAtFailure.resultJson }),
    );
    const stoppedDuringFailure = signal.aborted || governancePauseStopAtFailure;
    const stopSnapshot = stoppedDuringFailure ? latestRunAtFailure : null;
    const failureOutcome = stoppedDuringFailure ? "cancelled" : "failed";
    // A Runner host that is still updating is reported only when no runner_revision_wait owns it.
    const deferRunnerRevisionReport = !stoppedDuringFailure && failureErrorCode === RUNNER_REVISION_MISMATCH_CODE;
    // An unretired predecessor is reported only when no fresh-sandbox retry owns it.
    const deferPredecessorRetirementReport = !stoppedDuringFailure && Boolean(predecessorRetirementFallback)
      && failureErrorCode === NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE;
    const pluginTaskError = !stoppedDuringFailure ? readPluginTaskError(err) : null;
    const pluginTaskCheckpointStatus = !stoppedDuringFailure ? readUnconfirmedPluginCheckpointStatus(err) : null;
    const workspaceProviderFailure = !stoppedDuringFailure ? findWorkspaceProviderFailureSummary(err) : null;
    const nativePreDispatchFailure = !stoppedDuringFailure && nativeTerminalFailureCode === null
      ? await nativePreDispatchFailureResult(run.id, nativeDispatchMayHaveStarted) : null;
    const deferFailedStatusBroadcast = failureOutcome === "failed";
    const failedRunPatch = {
      error: message,
      errorCode: stopSnapshot?.errorCode ?? (stoppedDuringFailure ? "cancelled" : failureErrorCode),
      finishedAt: new Date(),
      resultJson: mergeRunStopMetadataForAgent(agent, failureOutcome, {
        errorCode: failureErrorCode,
        errorMessage: thrownMessage,
        resultJson: {
          ...parseObject(stopSnapshot?.resultJson),
          ...(failureCause && !stoppedDuringFailure ? { failureCause } : {}),
          ...(pluginTaskError ? { pluginTaskError } : {}),
          ...(pluginTaskCheckpointStatus ? { pluginTaskCheckpointStatus } : {}),
          ...(workspaceProviderFailure ? { workspaceProviderFailure } : {}),
          ...(providerFailure ? { providerFailure: { ...providerFailure,
            message: redactCurrentUserText(identityRedactor.redact(providerFailure.message), currentUserRedactionOptions) } } : {}),
          ...(interruptedExactResume ? { nativeExactResumeRefusal: {
            originalFailureCode: interruptedExactResume.originalFailureCode,
            originalMessage: boundOriginalMessage(interruptedExactResume.originalMessage),
            interruptedAttempt: interruptedExactResume.interruptedAttempt,
            refusal: thrownMessage,
          } } : {}),
          ...requiredWorkspaceRestoreEvidence,
          ...((!nonRetryablePreflightCode ? workspaceValidationFailure?.resultJson : null) ??
            configurationIncompleteFailure?.resultJson ??
            {}),
          ...(stoppedDuringFailure ? controllerLeaseLossResultJson(signal) : {}),
          ...nativePreDispatchFailure,
          ...(!legacyAdapterEntered && run.runtimeMode !== "native"
            ? {
                executionRecovery: {
                  kind: "bootstrap",
                  providerWorkStarted: false,
                },
              }
            : {}),
        },
      }),
      stdoutExcerpt: output.stdoutExcerpt,
      stderrExcerpt: output.stderrExcerpt,
      logBytes: logSummary?.bytes,
      logSha256: logSummary?.sha256,
      logCompressed: logSummary?.compressed ?? false,
    };
    const failedRunReportOptions = {
      error: err,
      phase: "execute" as const,
      secretValues: readFailureReportSecrets(),
      ...(deferRunnerRevisionReport ? { runnerRevisionRetry: "pending" as const } : {}),
      ...(deferPredecessorRetirementReport ? { predecessorRetirementRetry: "pending" as const } : {}),
    };
    const failedRunWrite = await measureRunPhase("completion.terminal_write", () =>
      deferFailedStatusBroadcast
        ? setRunStatusIfRunning(run.id, failureOutcome, failedRunPatch, failedRunReportOptions, {
            deferLiveStatusBroadcast: true,
            preparingNativeResume: input.preparingNativeResume,
          })
        : setRunStatusIfRunning(run.id, failureOutcome, failedRunPatch, failedRunReportOptions),
    );
    if (
      !failedRunWrite.updated &&
      !(
        nativeTerminalFailureCode && failedRunWrite.run?.status === "failed"
      )
    ) {
      logger.info(
        {
          runId: run.id,
          attemptedStatus: "failed",
          currentStatus: failedRunWrite.run?.status ?? null,
        },
        "skipping late adapter failure finalization because the run already left running state",
      );
      return;
    }

    let failedRun = failedRunWrite.run;
    let settledStagedAttachmentCoordinator = false;
    if (
      (stagedAttachmentRefusal || attachmentStagingRefusal) &&
      failureOutcome === "failed" &&
      failedRunWrite.updated &&
      nativeCoordinator !== null &&
      nativeCoordinator.resultId === null &&
      nativeCoordinator.phase !== "terminal_failure"
    ) {
      const settledRun = await settleStagedAttachmentRefusalCoordinator({
        run,
        issueId: nativeCoordinator.issueId,
        message,
        err,
        failureCode: stagedAttachmentRefusal ? "runner_harness_state_mismatch" : attachmentStagingRefusal!,
        nextAction: stagedAttachmentRefusal
          ? STAGED_ATTACHMENT_REFUSAL_ACTION
          : nativeAttachmentStagingRefusalAction(attachmentStagingRefusal!),
        identityRedactor,
        nativeRestartRecovery,
        nativeLeaseOwner,
        nativeResumeClaim,
      }).catch((settlementError) => {
        logger.warn({ err: settlementError, runId: run.id }, "failed to settle staged attachment refusal coordinator");
        return null;
      });
      if (settledRun) {
        failedRun = settledRun;
        settledStagedAttachmentCoordinator = true;
      }
    }
    let broadcastFailedRun: Run | null =
      deferFailedStatusBroadcast && failedRunWrite.updated ? failedRun : null;
    // The terminal write deferred this report: send it once, with the wait decision.
    // The native projection can commit a pre-turn Runner mismatch's failed status
    // first; it leaves that report to this decision too (`reportRunFailure`).
    const nativeRunnerRevisionTerminal = nativeTerminalFailureCode === RUNNER_REVISION_MISMATCH_CODE
      && failedRun?.status === "failed";
    let runnerRevisionReportRun = deferRunnerRevisionReport && (failedRunWrite.updated || nativeRunnerRevisionTerminal)
      ? failedRun : null;
    const reportRunnerRevisionDecision = (decision: "scheduled" | "not_scheduled") => {
      if (!runnerRevisionReportRun) return;
      void reportRunFailure(db, runnerRevisionReportRun, { error: err, phase: "execute",
        secretValues: readFailureReportSecrets(), runnerRevisionRetry: decision });
      runnerRevisionReportRun = null;
    };
    let predecessorRetirementReportRun = deferPredecessorRetirementReport && failedRunWrite.updated ? failedRun : null;
    const reportPredecessorRetirementDecision = (decision: "scheduled" | "not_scheduled") => {
      if (!predecessorRetirementReportRun) return;
      void reportRunFailure(db, predecessorRetirementReportRun, { error: err, phase: "execute",
        secretValues: readFailureReportSecrets(), predecessorRetirementRetry: decision });
      predecessorRetirementReportRun = null;
    };
    const settleAgent = () => finalizeAgentStatus(agent.id, "failed", message, {
      wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
      keepIdleOnFailure:
        autoRetryScheduled ||
        isDotSubscriptionExpiredConfiguration(configurationIncompleteFailure?.resultJson.configurationIncomplete) ||
        failureErrorCode === CHAT_COMPLETION_SUPERSEDED_CODE ||
        Boolean(nonRetryablePreflightCode) ||
        Boolean(permanentWorkspaceProviderCode) ||
        isWorkspaceSyncConflictFailure(thrownMessage) ||
        runnerRevisionWaitOutcome === "scheduled" ||
        runtimeWaitScheduled,
    });
    try {
      await setWakeupStatus(run.wakeupRequestId, "failed", {
        finishedAt: new Date(),
        error: message,
      });

      if (failedRun) {
        await appendRunEvent(failedRun, {
          eventType: "error",
          stream: "system",
          level: "error",
          message,
        });
        const livenessRun =
          (await measureRunPhase("completion.liveness", () => classifyAndPersistRunLiveness(failedRun))) ?? failedRun;
        try {
          await completeSkillTestRunForHeartbeatOutcome({
            run: livenessRun,
            issueId,
            issueWorkMode: issueRef?.workMode ?? null,
            outcome: "failed",
            error: message,
          });
        } catch (err) {
          logger.warn(
            { err, runId: livenessRun.id, issueId },
            "failed to complete skill test run after heartbeat adapter failure",
          );
        }
        await measureRunPhase("completion.summary", () => refreshContinuationSummaryForRun(livenessRun, agent));
        if (
          !isWorkspaceValidationFailedRun(livenessRun) &&
          !isConfigurationIncompleteFailedRun(livenessRun)
        ) {
          await finalizeIssueCommentPolicy(livenessRun, agent);
        }
        const storageWait = livenessRun.errorCode === STORAGE_UNAVAILABLE_CODE && nativeTerminalFailureCode === null
          ? await scheduleBoundedRetryForRun(livenessRun, agent, STORAGE_UNAVAILABLE_RETRY).catch((retryError) => {
            logger.warn({ err: retryError, runId: livenessRun.id }, "failed to schedule a storage wait after a storage outage");
            return null;
          })
          : null;
        const runnerRevisionWait = storageWait !== null ? null
          : livenessRun.errorCode === RUNNER_REVISION_MISMATCH_CODE
            && (nativeTerminalFailureCode === null || nativeTerminalFailureCode === RUNNER_REVISION_MISMATCH_CODE)
            ? await scheduleBoundedRetryForRun(livenessRun, agent, RUNNER_REVISION_MISMATCH_RETRY).catch((retryError) => {
              logger.warn({ err: retryError, runId: livenessRun.id }, "failed to schedule a runner revision wait after a Runner mismatch");
              return null;
            })
            : null;
        runnerRevisionWaitOutcome = runnerRevisionWait?.outcome;
        if (
          livenessRun.runtimeMode === "native" &&
          runnerRevisionWait?.outcome === "scheduled" &&
          "run" in runnerRevisionWait &&
          runnerRevisionWait.run?.id &&
          runnerRevisionWait.run.id !== livenessRun.id
        ) {
          if (nativeTerminalFailureCode === null) {
            await settleUnclaimedNativeCoordinatorIfProvenNoWork(livenessRun, RUNNER_REVISION_MISMATCH_CODE).catch((settleError) => {
              logger.warn({ err: settleError, runId: livenessRun.id }, "could not close unclaimed native coordinator after scheduling runner_revision_wait");
            });
          }
          await db
            .update(nativeRunFinalizations)
            .set({
              failureDetail: sql`coalesce(${nativeRunFinalizations.failureDetail}, '{}'::jsonb) || ${JSON.stringify({ successorRunId: runnerRevisionWait.run.id })}::jsonb`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(nativeRunFinalizations.companyId, livenessRun.companyId),
                eq(nativeRunFinalizations.runId, livenessRun.id),
                eq(nativeRunFinalizations.phase, "terminal_failure"),
                eq(nativeRunFinalizations.failureCode, RUNNER_REVISION_MISMATCH_CODE),
                isNull(nativeRunFinalizations.resultId),
              ),
            )
            .catch((updateError: unknown) => {
              logger.warn({ err: updateError, runId: livenessRun.id }, "failed to record runner_revision_wait successorRunId on native coordinator");
            });
        }
        const isChatCompletionOutboxOwnedRetry = (
          candidate: { outcome: string; errorCode?: unknown } | null | undefined,
        ) =>
          candidate?.outcome === "not_scheduled" &&
          "errorCode" in candidate &&
          candidate.errorCode === "chat_completion_outbox_owns_retry";
        const runtimeWait = workspaceRuntimeWaitRetry(livenessRun.errorCode);
        const workspaceStorageWait = storageWait !== null || runnerRevisionWait !== null ? null
          : livenessRun.errorCode !== null && WORKSPACE_STORAGE_RETRY_CODES.has(livenessRun.errorCode)
            && (nativeTerminalFailureCode === null || WORKSPACE_STORAGE_RETRY_CODES.has(nativeTerminalFailureCode))
            ? await (runtimeWait ? scheduleBoundedRetryForRun(livenessRun, agent, runtimeWait) : scheduleBoundedRetryForRun(livenessRun, agent)).catch((retryError) => {
              logger.warn({ err: retryError, runId: livenessRun.id }, "failed to schedule a bounded retry after a plugin workspace storage failure");
              return null;
            })
            : null;
        runtimeWaitScheduled = runtimeWait !== null && workspaceStorageWait?.outcome === "scheduled";
        const nativePreDispatchRetry = storageWait !== null || runnerRevisionWait !== null || workspaceStorageWait !== null ? null
          : !stoppedDuringFailure && predecessorRetirementFallback
            ? await schedulePredecessorRetirementFallbackRetry(livenessRun, agent, predecessorRetirementFallback)
            : await scheduleNativePreDispatchRetry(livenessRun, agent);
        const chatCompletionOutboxRetryPending =
          [storageWait, runnerRevisionWait, workspaceStorageWait, nativePreDispatchRetry].some(
            isChatCompletionOutboxOwnedRetry,
          ) &&
          (await hasPendingChatCompletionOutboxRetry(db, livenessRun).catch(() => false));
        reportRunnerRevisionDecision(
          runnerRevisionWait?.outcome === "scheduled" ||
            (isChatCompletionOutboxOwnedRetry(runnerRevisionWait) && chatCompletionOutboxRetryPending)
            ? "scheduled"
            : "not_scheduled",
        );
        reportPredecessorRetirementDecision(
          nativePreDispatchRetry?.outcome === "scheduled" ||
            (isChatCompletionOutboxOwnedRetry(nativePreDispatchRetry) && chatCompletionOutboxRetryPending)
            ? "scheduled"
            : "not_scheduled",
        );
        // The workspace may hold this run's setup files: the caller preserves it as today.
        preserveFailedWorkspace = nativePreDispatchRetry?.outcome === "workspace_preservation_required";
        let fallbackRetry: { outcome: string } | null | undefined = nativePreDispatchRetry;
        // The predecessor fallback already asked the interaction continuation retry once.
        if (storageWait?.outcome !== "scheduled" && storageWait?.outcome !== "retry_exhausted"
          && runnerRevisionWait?.outcome !== "scheduled" && runnerRevisionWait?.outcome !== "retry_exhausted"
          && workspaceStorageWait?.outcome !== "scheduled" && workspaceStorageWait?.outcome !== "retry_exhausted"
          && nativePreDispatchRetry === null
          && livenessRun.errorCode !== CHAT_COMPLETION_SUPERSEDED_CODE
          && !(predecessorRetirementFallback && !stoppedDuringFailure)) {
          fallbackRetry = await scheduleInteractionContinuationInfrastructureRetryIfEligible(
            livenessRun,
            agent,
          );
        }
        // Another retry that took over after a failed storage wait keeps the promise.
        autoRetryScheduled =
          storageWait?.outcome === "scheduled" ||
          runnerRevisionWait?.outcome === "scheduled" ||
          workspaceStorageWait?.outcome === "scheduled" ||
          nativePreDispatchRetry?.outcome === "scheduled" ||
          fallbackRetry?.outcome === "scheduled" ||
          chatCompletionOutboxRetryPending;
        if (
          livenessRun.runtimeMode === "native" &&
          nativeTerminalFailureCode === null &&
          runnerRevisionWait?.outcome !== "scheduled"
        ) {
          const settledCode = storageWait !== null
            ? STORAGE_UNAVAILABLE_CODE
            : runnerRevisionWait !== null
              ? RUNNER_REVISION_MISMATCH_CODE
              : workspaceStorageWait !== null && livenessRun.errorCode
                ? livenessRun.errorCode
                : NATIVE_PRE_DISPATCH_FAILURE_CODE;
          await settleUnclaimedNativeCoordinatorIfProvenNoWork(livenessRun, settledCode).catch((settleError) => {
            logger.warn({ err: settleError, runId: livenessRun.id }, "could not close unclaimed native coordinator after native failure");
          });
        }
        await settleStorageWaitMessage(livenessRun, fallbackRetry?.outcome === "scheduled" ? fallbackRetry : storageWait, err);
        await settleRunnerRevisionWaitMessage(
          livenessRun,
          fallbackRetry?.outcome === "scheduled" ? fallbackRetry : runnerRevisionWait,
        );
        if (broadcastFailedRun) {
          broadcastFailedRun = (await getRun(livenessRun.id).catch(() => null)) ?? livenessRun;
        }
        const nativePreDispatchTaskWait = nativePreDispatchRetry?.outcome === "not_scheduled"
          && "errorCode" in nativePreDispatchRetry
          && isPreDispatchTaskWaitGateErrorCode(nativePreDispatchRetry.errorCode);
        await releaseIssueExecutionAndPromote(livenessRun, {
          // Native recovery owns the original heartbeat run through
          // exhaustion. Once its durable coordinator has classified a
          // terminal failure, generic issue recovery must not create a
          // replacement retryOfRunId chain for the same provider work.
          suppressImmediateRecovery: nativeTerminalFailureCode !== null || settledStagedAttachmentCoordinator || attachmentStagingRefusal !== null || storageWait?.outcome === "scheduled"
            || storageWait?.outcome === "retry_exhausted" || runnerRevisionWait?.outcome === "scheduled"
            || runnerRevisionWait?.outcome === "retry_exhausted"
            || workspaceStorageWait?.outcome === "scheduled" || workspaceStorageWait?.outcome === "retry_exhausted"
            || nativePreDispatchRetry?.outcome === "scheduled"
            || nativePreDispatchTaskWait
            || livenessRun.errorCode === CHAT_COMPLETION_SUPERSEDED_CODE
            || chatCompletionOutboxRetryPending,
        });
        await handleIssueReviewPathDisposition(livenessRun);

        await updateRuntimeState(
          agent,
          livenessRun,
          {
            exitCode: null,
            signal: null,
            timedOut: false,
            errorMessage: message,
          },
          {
            legacySessionId: runtimeForAdapter.sessionId,
          },
        );

        if (
          taskKey &&
          (goalCheckpointSession.current ||
            previousSessionParams ||
            previousSessionDisplayId ||
            taskSession)
        ) {
          await upsertTaskSession({
            companyId: agent.companyId,
            agentId: agent.id,
            adapterType: agent.adapterType,
            taskKey,
            sessionParamsJson:
              goalCheckpointSession.current?.params ??
              attachPaperclipSessionMetadataToSessionParams(
                previousSessionParams,
                configuredModel,
                sessionConfigMetadata,
              ),
            sessionDisplayId:
              goalCheckpointSession.current?.displayId ??
              previousSessionDisplayId,
            lastRunId: failedRun.id,
            lastError: message,
          });
        }
      }
    } finally {
      reportRunnerRevisionDecision("not_scheduled");
      reportPredecessorRetirementDecision("not_scheduled");
      if (broadcastFailedRun) {
        await publishDeferredRunStatus(broadcastFailedRun, autoRetryScheduled);
      }
    }
    await settleAgent();
    if (
      failureOutcome === "failed" &&
      failedRun?.runtimeMode === "native" &&
      (nativeTerminalFailureCode !== null || settledStagedAttachmentCoordinator) &&
      !(
        nativeTerminalFailureCode === RUNNER_REVISION_MISMATCH_CODE &&
        (runnerRevisionWaitOutcome === "scheduled" || runnerRevisionWaitOutcome === "retry_exhausted")
      )
    ) {
      await import("./restart-interrupted-turn.js").then(({ requestInterruptedNativeTurnRetry }) =>
        requestInterruptedNativeTurnRetry(db, run.id)).catch(error => {
        logger.warn({ err: error, runId: run.id }, "interrupted native turn Retry request failed");
      });
    }
    return preserveFailedWorkspace ? { preserveFailedWorkspace: true } : undefined;
  }

  /**
   * A `storage_unavailable` failure first promises its storage wait. Keep that
   * promise only when the wait was scheduled. An exhausted wait says so; a wait
   * that was refused, could not be written, or was preempted by a case handoff
   * offers Retry instead, because nothing else will retry the run.
   */
  async function settleStorageWaitMessage(run: typeof heartbeatRuns.$inferSelect,
    wait: { outcome: string } | null | undefined, cause: unknown) {
    if (run.errorCode !== STORAGE_UNAVAILABLE_CODE || wait?.outcome === "scheduled") return;
    const error = wait?.outcome === "retry_exhausted" ? STORAGE_UNAVAILABLE_EXHAUSTED_MESSAGE : storageUnavailableHeldMessage(cause);
    await db.update(heartbeatRuns).set({ error, updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.errorCode, STORAGE_UNAVAILABLE_CODE)))
      .catch((writeError: unknown) => logger.warn({ err: writeError, runId: run.id }, "failed to record why no storage wait follows"));
    // The failure's error event was written before the retry decision. Its
    // transcript text must not keep a promise that this run no longer makes.
    await db.update(heartbeatRunEvents).set({ message: error })
      .where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
        eq(heartbeatRunEvents.eventType, "error"),
        inArray(heartbeatRunEvents.message, [STORAGE_UNAVAILABLE_MESSAGE, STORAGE_CREDENTIALS_REJECTED_MESSAGE])))
      .catch((writeError: unknown) => logger.warn({ err: writeError, runId: run.id }, "failed to correct the storage failure event"));
  }

  /**
   * A `runner_revision_mismatch` failure initially reports that Paperclip will
   * check again automatically. Replace that text when automatic retries were
   * exhausted or no wait was scheduled so the run never promises a retry that
   * will not happen.
   */
  async function settleRunnerRevisionWaitMessage(
    run: typeof heartbeatRuns.$inferSelect,
    wait: { outcome: string } | null | undefined,
  ) {
    if (run.errorCode !== RUNNER_REVISION_MISMATCH_CODE || wait?.outcome === "scheduled") return;
    const error = wait?.outcome === "retry_exhausted"
      ? RUNNER_REVISION_MISMATCH_EXHAUSTED_MESSAGE
      : RUNNER_REVISION_MISMATCH_HELD_MESSAGE;
    await db.update(heartbeatRuns).set({ error, updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.errorCode, RUNNER_REVISION_MISMATCH_CODE)))
      .catch((writeError: unknown) => logger.warn({ err: writeError, runId: run.id }, "failed to record why no runner revision wait follows"));
    await db.update(heartbeatRunEvents).set({ message: error })
      .where(and(
        eq(heartbeatRunEvents.companyId, run.companyId),
        eq(heartbeatRunEvents.runId, run.id),
        eq(heartbeatRunEvents.eventType, "error"),
        eq(heartbeatRunEvents.message, RUNNER_REVISION_MISMATCH_MESSAGE),
      ))
      .catch((writeError: unknown) => logger.warn({ err: writeError, runId: run.id }, "failed to correct the runner revision failure event"));
  }

  async function failRunSetup(input: FailHeartbeatRunSetupInput) {
    const { run, runId, outerErr, signal, providerDispatchStarted, nativeDispatchMayHaveStarted, identityRedactor, readFailureReportSecrets } = input;
    // The lease watchdog stopped preparation because this host no longer owns
    // the run. That is host infrastructure, not a defect in the agent or setup.
    // A post-dispatch error can also land here (for example a failed usage
    // capture write), so only a stop before dispatch is a retryable lease loss.
    const controllerLeaseLost = !providerDispatchStarted &&
      signal.reason instanceof LegacyControllerLeaseLostError;
    // Setup code before adapter.execute threw (e.g. ensureRuntimeState, resolveWorkspaceForRun).
    // The inner catch did not fire, so we must record the failure here.
    const providerFailure = providerFailureFromError(outerErr);
    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const storageUnavailable = isStorageUnavailableError(outerErr);
    // Bounded code from the error or its first three causes; never message text.
    const thrownFailureCause = failureCauseFromError(outerErr, providerFailure);
    // A lost controller lease takes the code below and its own retry, so only a
    // `storage_unavailable` failure carries the storage wait's text.
    const message = storageUnavailable && !controllerLeaseLost ? storageUnavailableMessage(outerErr) : withoutSqlStatementText(redactCurrentUserText(
      identityRedactor.redact(outerErr instanceof Error
        ? outerErr.message
        : "Unknown setup failure"),
      currentUserRedactionOptions,
    ), thrownFailureCause);
    // A missing secret/env binding is a known pre-dispatch configuration gap,
    // not an opaque setup crash. Surface it with its own errorCode so the
    // recovery path routes it to a human owner instead of looping retries.
    const workspaceValidationSetupFailure = findWorkspaceValidationFailure(
      outerErr,
    );
    const configurationIncompleteSetupFailure =
      findConfigurationIncompleteFailure(outerErr) ??
      findEnvironmentInactiveOrNotFoundFailure(outerErr) ??
      dotConfigIncompleteFailure(outerErr, run);
    const unresolvedBaseRefSetupFailure = isUnresolvedWorkspaceBaseRefError(
      outerErr,
    )
      ? outerErr
      : null;
    // A sandbox provider plugin stuck in error/disabled/upgrade_pending
    // fails every lease the same way until an operator acts, so it is a
    // configuration gap, not a transient setup failure.
    const sandboxProviderPluginNotReadySetupFailure =
      parseSandboxProviderPluginNotReadyFailureMessage(
        outerErr instanceof Error ? outerErr.message : null,
      );
    const recordedResponsibleUserDenialCode =
      normalizeResponsibleUserDenialCode(
        (await getRun(runId).catch(() => null))?.errorCode,
      );
    const nonRetryablePreflightCode =
      nonRetryablePreflightFailureCode(outerErr);
    const workspaceGitScanFailure = isWorkspaceGitScanError(outerErr) ? outerErr : null;
    const remoteWorkspacePreparationTimeout = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null && outerErr instanceof RemoteWorkspacePreparationTimeoutError
      ? outerErr : null;
    // A preserved sandbox that could not be resumed before provider dispatch
    // is retried with the same bounded bootstrap budget. The retry resumes the
    // same recorded lease; it never creates a replacement or a second executor.
    const reusableSandboxResumeFailure = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findReusableSandboxResumeError(outerErr) : null;
    // A saved workspace that could not be restored before provider dispatch
    // keeps its saved version. Retry it within the bootstrap budget only when
    // the owner proved the same clean writer and saved version; otherwise, and
    // on exhaustion, the board gets a named recovery action.
    const remoteWorkspaceRestoreFailure = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findRemoteWorkspaceRestoreError(outerErr) : null;
    // A plugin worker that was not running refused the call before sending it,
    // so no provider work or plugin side effect started. Retry within the
    // bootstrap budget; the worker is restarted or replaced meanwhile.
    const pluginWorkerUnavailableFailure = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findPluginWorkerUnavailableError(outerErr) : null;
    // A prior plugin Runner lease moved to pending_cleanup before this run
    // started any provider work. Retry within the bootstrap budget while the
    // cleanup sweep retires the prior lease; predecessor_cleanup_pending holds
    // the retry until the prior lease clears so a second executor never starts.
    const pluginRunnerTaskCleanupPending = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null
      ? findPluginRunnerTaskCleanupPendingError(outerErr) : null;
    // Retryable pre-dispatch workspace storage failures (`storage_pending` and
    // `remote_incomplete`) retry the same workspace within the bootstrap budget;
    // an updating runtime (`runtime_updating`) or a provider without free
    // capacity (`capacity_unavailable`) waits in its own lane.
    const workspaceStorageRetryCode = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null
      ? findRetryableWorkspaceStorageSetupCode(outerErr) : null;
    const permanentWorkspaceProviderCode = findPermanentWorkspaceProviderFailureCode(outerErr);
    // The environment provider refused lease acquisition with a transient
    // status (HTTP 5xx/429/timeout) before dispatch. Each retry is a new,
    // separately owned creation attempt; an unconfirmed provisional allocation
    // stays with its creation record and the cleanup reconciler.
    const environmentProviderUnavailable = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findEnvironmentProviderUnavailableError(outerErr) : null;
    const pluginRecoverySetupErrorCode = classifyPluginRecoverySetupErrorCode(outerErr);
    const restoreIsNonRetryable = Boolean(remoteWorkspaceRestoreFailure && !remoteWorkspaceRestoreFailure.retryable);
    const transientEnvironmentRpcUnavailable = !providerDispatchStarted && !environmentProviderUnavailable
      && !restoreIsNonRetryable
      && !pluginRecoverySetupErrorCode
      && !(outerErr instanceof EnvironmentRunError && outerErr.code === "lease_acquire_failed")
      ? findTransientEnvironmentRpcUnavailableError(outerErr)
      : null;
    const resolvedEnvironmentProviderUnavailable = restoreIsNonRetryable
      ? null
      : (environmentProviderUnavailable ?? transientEnvironmentRpcUnavailable);
    const effectiveProviderFailure = providerFailure ?? transientEnvironmentRpcUnavailable?.providerFailure ?? null;
    const pluginTaskError = readPluginTaskError(outerErr);
    const pluginTaskFailureCode =
      pluginTaskError && !pluginTaskError.workspaceFailureReason
        ? isNonRetryablePluginTaskError(pluginTaskError)
          ? PLUGIN_TASK_OPERATION_FAILED_CODE
          : pluginTaskError.rpcErrorCode
            ? PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE
            : null
        : null;
    const repositoryCatalogUnavailable = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findRepositoryCatalogUnavailableError(outerErr) : null;
    const reviewedChatBindingDenied = outerErr instanceof ReviewedChatBindingDeniedError;
    const reviewedChatBindingNotReady = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null && outerErr instanceof ReviewedChatBindingNotReadyError
      ? outerErr : null;
    // The remote project authentication check timed out or exited abnormally
    // before dispatch. It neither found nor ruled out a conflict, so the run is
    // retried within the bootstrap budget; a found conflict stays a configuration gap.
    const projectAuthCheckUnavailable = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null && outerErr instanceof ManagedProjectAuthCheckUnavailableError
      ? outerErr : null;
    const repositoryBusy = !providerDispatchStarted && run.runtimeMode === "legacy"
      && run.nativeSessionId === null && run.runnerInstanceId === null ? findTemporaryRepositoryError(outerErr) : null;
    const runnerRevisionMismatch = !providerDispatchStarted && isRunnerRevisionMismatch(outerErr);
    const remoteWorkspaceGitNetworkFailure = !providerDispatchStarted && isRemoteWorkspaceGitNetworkFailedError(outerErr);
    const pluginWorkspaceLifecycleChanged = !providerDispatchStarted && isPluginWorkspaceLifecycleChangedError(outerErr);
    const remoteWorkspaceAuthorityChanged = !providerDispatchStarted && isRemoteWorkspaceAuthorityChangedError(outerErr);
    const portableTaskOwnershipUnverified = !providerDispatchStarted && hasPortableTaskOwnershipUnverifiedError(outerErr);
    const pendingTaskWorkspaceRecoveryHold = !providerDispatchStarted
      ? findPendingTaskWorkspaceRecoveryHoldError(outerErr)
      : null;
    const attachmentStagingRefusal = !providerDispatchStarted ? classifyNativeAttachmentStagingRefusal(outerErr) : null;
    const sandboxDiskFull = !storageUnavailable
      && (isSandboxProviderDiskFullError(outerErr) || isRemoteWorkspaceSandboxDiskFullError(outerErr));
    // A lease lost while AI selection rejected the account does not make the
    // run retryable: every host repeats that rejection until its owner acts.
    const ownedAiSelectionRejection = isOwnedAiConnectionSelectionRejection(
      configurationIncompleteSetupFailure?.resultJson.configurationIncomplete);
    const setupFailureErrorCode =
      (isAiProviderBudgetExhaustedError(outerErr) ? AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE : null) ??
      (isCloudTrialExhaustedError(outerErr) ? CLOUD_TRIAL_EXHAUSTED_ERROR_CODE : null) ??
      (isCloudTrialWorkRequiresModelError(outerErr) ? CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE : null) ??
      (isChatCompletionSupersededFailure(outerErr, thrownFailureCause) ? CHAT_COMPLETION_SUPERSEDED_CODE : null) ??
      (controllerLeaseLost && !ownedAiSelectionRejection ? CONTROLLER_LEASE_LOST_FAILURE_CODE : null) ??
      (storageUnavailable ? STORAGE_UNAVAILABLE_CODE : null) ??
      remoteWorkspacePreparationTimeout?.code ??
      reusableSandboxResumeFailure?.code ??
      (restoreIsNonRetryable ? remoteWorkspaceRestoreFailure?.code : null) ??
      pluginRecoverySetupErrorCode ??
      resolvedEnvironmentProviderUnavailable?.code ??
      remoteWorkspaceRestoreFailure?.code ??
      pluginWorkerUnavailableFailure?.code ??
      pluginRunnerTaskCleanupPending?.code ??
      workspaceStorageRetryCode ??
      permanentWorkspaceProviderCode ??
      repositoryCatalogUnavailable?.code ??
      reviewedChatBindingNotReady?.code ??
      projectAuthCheckUnavailable?.code ??
      repositoryBusy?.code ??
      (runnerRevisionMismatch ? RUNNER_REVISION_MISMATCH_CODE : null) ??
      workspaceGitScanFailure?.code ??
      nonRetryablePreflightCode ??
      (workspaceValidationSetupFailure ? resolveWorkspaceValidationErrorCode(workspaceValidationSetupFailure) : null) ??
      configurationIncompleteSetupFailure?.code ??
      (unresolvedBaseRefSetupFailure ||
      sandboxProviderPluginNotReadySetupFailure
        ? CONFIGURATION_INCOMPLETE_FAILURE_CODE
        : null) ??
      recordedResponsibleUserDenialCode ??
      (sandboxDiskFull ? NATIVE_SANDBOX_DISK_FULL : null) ??
      (remoteWorkspaceGitNetworkFailure ? "provider_transport_failed" : null) ??
      (pluginWorkspaceLifecycleChanged ? PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE : null) ??
      (remoteWorkspaceAuthorityChanged ? REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE : null) ??
      (isRemoteRecoveryLeaseMismatchError(outerErr) ? NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH : null) ??
      (portableTaskOwnershipUnverified ? PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX : null) ??
      pendingTaskWorkspaceRecoveryHold?.code ??
      attachmentStagingRefusal ??
      pluginTaskFailureCode ??
      "setup_failed";
    const failureCause = GENERIC_RUN_FAILURE_CODES.has(setupFailureErrorCode) ? thrownFailureCause : null;
    // The bounded retry resumes the same lease once the provider recovers, so
    // a provider outage is reported only after that retry decision.
    const sandboxResumeOutage = setupFailureErrorCode === reusableSandboxResumeFailure?.code
      && reusableSandboxResumeFailure.providerOutage;
    // Retryable pre-dispatch workspace storage failures are reported only when no bounded retry owns them.
    const workspaceStorageRetry = WORKSPACE_STORAGE_RETRY_CODES.has(setupFailureErrorCode);
    const repositoryCatalogRetry = setupFailureErrorCode === REPOSITORY_CATALOG_UNAVAILABLE_CODE;
    const projectAuthCheckRetry = setupFailureErrorCode === projectAuthCheckUnavailable?.code;
    const pluginTaskCleanupRetry = setupFailureErrorCode === pluginRunnerTaskCleanupPending?.code;
    // A Runner host that is still updating is reported only when no runner_revision_wait owns it.
    const runnerRevisionRetry = setupFailureErrorCode === RUNNER_REVISION_MISMATCH_CODE;
    const environmentProviderRetry = setupFailureErrorCode === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE;
    const remoteWorkspaceRestoreRetry = setupFailureErrorCode === REMOTE_WORKSPACE_RESTORE_FAILED_CODE
      && Boolean(remoteWorkspaceRestoreFailure?.retryable);
    // Bounded kind and reason only: a workspace provider's own text never crosses into Core.
    const workspaceProviderFailure = findWorkspaceProviderFailureSummary(outerErr);
    // A wrapped query error hides its driver cause (for example
    // CONNECTION_CLOSED or SQLSTATE 53300). Log the bounded code only.
    const causeCode = outerErr instanceof Error ? (outerErr.cause as { code?: unknown } | undefined)?.code : undefined;
    const setupFailureCauseCode = typeof causeCode === "string" && /^[A-Z0-9_]{1,64}$/.test(causeCode) ? causeCode : null;
    logger.error(
      { err: identityRedactor.redact({ message: outerErr instanceof Error ? outerErr.message : String(outerErr), stack: outerErr instanceof Error ? outerErr.stack : undefined }), runId,
        errorCode: setupFailureErrorCode, failureCause: thrownFailureCause, ...(setupFailureCauseCode ? { causeCode: setupFailureCauseCode } : {}),
        ...(workspaceProviderFailure ? { workspaceProviderFailure } : {}) },
      "heartbeat execution setup failed",
    );
    const setupFailureAgent = await getAgent(run.agentId).catch(() => null);
    // The structured failure payload drives the recovery notice and next
    // action, so it is persisted even when the agent lookup failed and the
    // agent-scoped stop metadata cannot be merged in.
    const projectAccessDenied = findProjectAccessDeniedError(outerErr);
    const setupFailureDetails =
      (projectAccessDenied
        ? {
            projectAccessDenied: {
              projectId: projectAccessDenied.projectId,
              ...(projectAccessDenied.reason === "private_project"
                ? { reason: projectAccessDenied.reason }
                : {}),
            },
          }
        : null) ??
      (workspaceGitScanFailure ? {
        workspaceGitScan: {
          code: workspaceGitScanFailure.code,
          phase: "workspace_setup",
          retryable: isTransientWorkspacePreparationCode(workspaceGitScanFailure.code),
        },
      } : null) ??
      (!nonRetryablePreflightCode ? workspaceValidationSetupFailure?.resultJson : null) ??
      configurationIncompleteSetupFailure?.resultJson ??
      (unresolvedBaseRefSetupFailure
        ? buildUnresolvedWorkspaceBaseRefResultJson(
            run,
            unresolvedBaseRefSetupFailure,
          )
        : null) ??
      (sandboxProviderPluginNotReadySetupFailure
        ? buildSandboxProviderPluginNotReadyResultJson(
            run,
            sandboxProviderPluginNotReadySetupFailure,
          )
        : null);
    const connectionFailure = findGitConnectionFailure(outerErr);
    const connectionFailureRepoUrl = connectionFailure
      ? readRemoteWorkspaceGitAuthRepoUrl(outerErr)
      : null;
    const setupFailureResultJson = {
      ...setupFailureDetails,
      ...(isAiProviderBudgetExhaustedError(outerErr)
        ? {
            aiProviderBudgetExhausted: {
              pluginKey: outerErr.pluginKey,
              ...(outerErr.connectionId ? { connectionId: outerErr.connectionId } : {}),
            },
          }
        : {}),
      ...(failureCause ? { failureCause } : {}),
      ...(repositoryCatalogUnavailable ? { errorFamily: "transient_upstream",
        ...(repositoryCatalogUnavailable.retryAt ? { retryNotBefore: new Date(repositoryCatalogUnavailable.retryAt).toISOString() } : {}),
      } : {}),
      ...(effectiveProviderFailure ? { providerFailure: { ...effectiveProviderFailure,
        message: redactCurrentUserText(identityRedactor.redact(effectiveProviderFailure.message), currentUserRedactionOptions) } } : {}),
      ...(connectionFailure ? { connectionFailure } : {}),
      ...(connectionFailureRepoUrl ? { repoUrl: connectionFailureRepoUrl } : {}),
      ...(pluginTaskError ? { pluginTaskError } : {}),
      ...(resolvedEnvironmentProviderUnavailable?.environmentId ? { environmentProvider: {
        environmentId: resolvedEnvironmentProviderUnavailable.environmentId,
        environmentName: resolvedEnvironmentProviderUnavailable.environmentName } } : {}),
      ...(workspaceProviderFailure ? { workspaceProviderFailure } : {}),
      // Names the configured setup command that exited non-zero, for the task page.
      ...setupCommandFailureResultJson(outerErr, readFailureReportSecrets()),
      // A lease lost during setup surfaces as the thrown abort reason, or as
      // the signal's reason when a setup step threw a different error after it.
      ...controllerLeaseLossEvidence(outerErr),
      ...controllerLeaseLossResultJson(signal),
      ...reviewedChatBindingDenialResultJson(outerErr),
      ...(remoteWorkspaceRestoreFailure ? { remoteWorkspaceRestore: {
        step: remoteWorkspaceRestoreFailure.step, retryable: remoteWorkspaceRestoreFailure.retryable } } : {}),
      ...(!providerDispatchStarted && !reviewedChatBindingDenied
        ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }
        : {}),
      ...(!providerDispatchStarted && !signal.aborted
        ? await nativePreDispatchFailureResult(runId, nativeDispatchMayHaveStarted) : null),
    };
    const setupFailureWrite = await setRunStatusIfRunning(runId, "failed", {
      error: message,
      errorCode: setupFailureErrorCode,
      finishedAt: new Date(),
      ...(setupFailureAgent
        ? {
            resultJson: mergeRunStopMetadataForAgent(
              setupFailureAgent,
              "failed",
              {
                errorCode: setupFailureErrorCode,
                errorMessage: message,
                resultJson: setupFailureResultJson,
              },
            ),
          }
        : setupFailureResultJson
          ? { resultJson: setupFailureResultJson }
          : {}),
    }, { error: outerErr, phase: "setup", secretValues: readFailureReportSecrets(),
      // The Sentry report waits for the bounded retry decision below.
      ...(reviewedChatBindingNotReady ? { reviewedChatRetry: "pending" as const } : {}),
      ...(sandboxResumeOutage ? { sandboxResumeRetry: "pending" as const } : {}),
      ...(workspaceStorageRetry ? { workspaceStorageRetry: "pending" as const } : {}),
      ...(repositoryCatalogRetry ? { repositoryCatalogRetry: "pending" as const } : {}),
      ...(projectAuthCheckRetry ? { projectAuthCheckRetry: "pending" as const } : {}),
      ...(pluginTaskCleanupRetry ? { pluginTaskCleanupRetry: "pending" as const } : {}),
      ...(runnerRevisionRetry ? { runnerRevisionRetry: "pending" as const } : {}),
      ...(environmentProviderRetry ? { environmentProviderRetry: "pending" as const } : {}),
      ...(remoteWorkspaceRestoreRetry ? { remoteWorkspaceRestoreRetry: "pending" as const } : {}),
    }, { setupFailure: true, deferLiveStatusBroadcast: true, preparingNativeResume: input.preparingNativeResume })
      .catch(() => ({ run: null, updated: false as const }));
    let setupRetryScheduled = false;
    let broadcastSetupRun: Run | null = setupFailureWrite.updated ? setupFailureWrite.run : null;
    try {
    if (!setupFailureWrite.updated) {
      logger.info(
        {
          runId,
          attemptedStatus: "failed",
          currentStatus: setupFailureWrite.run?.status ?? null,
        },
        "skipping late setup failure finalization because the run already left running state",
      );
    } else {
      await setWakeupStatus(run.wakeupRequestId, "failed", {
        finishedAt: new Date(),
        error: message,
      }).catch(() => undefined);
    }
    const failedRun = await getRun(runId).catch(() => null);
    if (broadcastSetupRun && failedRun) broadcastSetupRun = failedRun;
    if (setupFailureWrite.updated && failedRun) {
      // Emit a run-log event so the failure is visible in the run timeline,
      // consistent with what the inner catch block does for adapter failures.
      await appendRunEvent(failedRun, {
        eventType: "error",
        stream: "system",
        level: "error",
        message,
      }).catch(() => undefined);
      const livenessRun = await classifyAndPersistRunLiveness(
        failedRun,
      ).catch(() => failedRun);
      if (broadcastSetupRun) broadcastSetupRun = livenessRun;
      let storageWaitScheduled = false;
      let storageWait: { outcome: string } | null = null;
      let nativePreDispatchRetryScheduled = false;
      let chatCompletionOutboxRetryPending = false;
      const setupFailureIssueId = readNonEmptyString(
        parseObject(livenessRun.contextSnapshot).issueId,
      );
      if (setupFailureIssueId) {
        await completeSkillTestRunForHeartbeatOutcome({
          run: livenessRun,
          issueId: setupFailureIssueId,
          outcome: "failed",
          error: message,
        }).catch((completionErr) => {
          logger.warn(
            {
              err: completionErr,
              runId: livenessRun.id,
              issueId: setupFailureIssueId,
            },
            "failed to complete skill test run after heartbeat setup failure",
          );
        });
      }
      const failedAgent =
        setupFailureAgent ??
        (await getAgent(run.agentId).catch(() => null));
      if (failedAgent) {
        await refreshContinuationSummaryForRun(
          livenessRun,
          failedAgent,
        ).catch(() => undefined);
        if (
          !isWorkspaceValidationFailedRun(livenessRun) &&
          !isConfigurationIncompleteFailedRun(livenessRun) &&
          livenessRun.errorCode !== PROJECT_ACCESS_DENIED
        ) {
          await finalizeIssueCommentPolicy(livenessRun, failedAgent).catch(
            () => undefined,
          );
        }
        if (livenessRun.errorCode === REMOTE_WORKSPACE_RESTORE_FAILED_CODE) {
          const retry = remoteWorkspaceRestoreFailure?.retryable
            ? await scheduleBoundedRetryForRun(livenessRun, failedAgent).catch((retryError) => {
              logger.warn({ err: retryError, runId: livenessRun.id }, "failed to schedule a retry after a remote workspace restore failure");
              return null;
            })
            : null;
          chatCompletionOutboxRetryPending =
            retry?.outcome === "not_scheduled" &&
            "errorCode" in retry &&
            retry.errorCode === "chat_completion_outbox_owns_retry" &&
            (await hasPendingChatCompletionOutboxRetry(db, livenessRun).catch(() => false));
          setupRetryScheduled = retry?.outcome === "scheduled" || chatCompletionOutboxRetryPending;
          if (!setupRetryScheduled) {
            await escalateRemoteWorkspaceRestoreFailure(db, livenessRun).catch((escalationError) => {
              logger.error({ err: escalationError, runId: livenessRun.id }, "failed to record a recovery action for a remote workspace restore failure");
            });
          }
        } else if (
          livenessRun.errorCode !== PROJECT_ACCESS_DENIED &&
          livenessRun.errorCode !== CHAT_COMPLETION_SUPERSEDED_CODE &&
          !reviewedChatBindingDenied
        ) {
          // An accepted interaction keeps its own continuation retry, which
          // carries the interaction and escalates on exhaustion.
          const interactionOwnsRetry = isInteractionOwnedTransientSetupCode(livenessRun.errorCode)
            && isResolvedInteractionContinuationWakeContext(livenessRun.contextSnapshot);
          const runtimeWait = workspaceRuntimeWaitRetry(livenessRun.errorCode);
          const retry = await (isTransientWorkspacePreparationCode(livenessRun.errorCode) && !interactionOwnsRetry
            ? livenessRun.errorCode === RUNNER_REVISION_MISMATCH_CODE
              ? scheduleBoundedRetryForRun(livenessRun, failedAgent, RUNNER_REVISION_MISMATCH_RETRY)
              : livenessRun.errorCode === STORAGE_UNAVAILABLE_CODE
                ? scheduleBoundedRetryForRun(livenessRun, failedAgent, STORAGE_UNAVAILABLE_RETRY)
                : runtimeWait
                  ? scheduleBoundedRetryForRun(livenessRun, failedAgent, runtimeWait)
                  : scheduleBoundedRetryForRun(livenessRun, failedAgent)
            : scheduleNativePreDispatchRetry(livenessRun, failedAgent).then(nativeRetry => nativeRetry
              ?? scheduleInteractionContinuationInfrastructureRetryIfEligible(livenessRun, failedAgent))
          ).catch((retryError) => {
            logger.warn(
              { err: retryError, runId: livenessRun.id },
              "failed to schedule interaction continuation retry after setup failure",
            );
            return null;
          });
          chatCompletionOutboxRetryPending =
            retry?.outcome === "not_scheduled" &&
            "errorCode" in retry &&
            retry.errorCode === "chat_completion_outbox_owns_retry" &&
            (await hasPendingChatCompletionOutboxRetry(db, livenessRun).catch(() => false));
          setupRetryScheduled = retry?.outcome === "scheduled" || chatCompletionOutboxRetryPending;
          storageWait = retry;
          storageWaitScheduled = livenessRun.errorCode === STORAGE_UNAVAILABLE_CODE
            && (retry?.outcome === "scheduled" || retry?.outcome === "retry_exhausted");
          nativePreDispatchRetryScheduled = retry?.outcome === "scheduled" && isNativePreDispatchTransientFailure(livenessRun);
        }
      }
      if (livenessRun.runtimeMode === "native") {
        const setupCode = livenessRun.errorCode === RUNNER_REVISION_MISMATCH_CODE
          || livenessRun.errorCode === STORAGE_UNAVAILABLE_CODE
          || (livenessRun.errorCode !== null && WORKSPACE_STORAGE_RETRY_CODES.has(livenessRun.errorCode))
          ? livenessRun.errorCode
          : NATIVE_PRE_DISPATCH_FAILURE_CODE;
        await settleUnclaimedNativeCoordinatorIfProvenNoWork(livenessRun, setupCode).catch((settleError) => {
          logger.warn({ err: settleError, runId: livenessRun.id }, "could not close unclaimed native coordinator after setup failure");
        });
      }
      await settleStorageWaitMessage(livenessRun, storageWait, outerErr);
      await settleRunnerRevisionWaitMessage(livenessRun, storageWait);
      if (broadcastSetupRun) {
        broadcastSetupRun = (await getRun(livenessRun.id).catch(() => null)) ?? livenessRun;
      }
      await releaseIssueExecutionAndPromote(livenessRun, {
        suppressImmediateRecovery: storageWaitScheduled || nativePreDispatchRetryScheduled ||
          chatCompletionOutboxRetryPending ||
          livenessRun.errorCode === CHAT_COMPLETION_SUPERSEDED_CODE ||
          readNonEmptyString(
            parseObject(livenessRun.contextSnapshot).goalControlRequestId,
          ) !== null ||
          isContextCompactionRun(livenessRun.contextSnapshot) ||
          parseObject(livenessRun.contextSnapshot)
            .resumeSessionGoalHeartbeat === true,
      }).catch((releaseError) => {
        logger.error(
          { err: releaseError, runId },
          "failed to release issue execution after heartbeat setup failure",
        );
      });
      await handleIssueReviewPathDisposition(livenessRun).catch(
        (reviewPathError) => {
          logger.error(
            { err: reviewPathError, runId },
            "failed to evaluate review-path disposition after heartbeat setup failure",
          );
        },
      );
    }
    // This path owned the failed-status write, which deferred the report.
    const deferredReportRun = (reviewedChatBindingNotReady || sandboxResumeOutage || workspaceStorageRetry || repositoryCatalogRetry
      || runnerRevisionRetry || projectAuthCheckRetry || pluginTaskCleanupRetry || environmentProviderRetry
      || remoteWorkspaceRestoreRetry) && setupFailureWrite.updated ? failedRun ?? setupFailureWrite.run : null;
    if (deferredReportRun) {
      const retryDecision = setupRetryScheduled ? "scheduled" as const : "not_scheduled" as const;
      void reportRunFailure(db, deferredReportRun, { error: outerErr, phase: "setup", secretValues: readFailureReportSecrets(),
        ...(reviewedChatBindingNotReady ? { reviewedChatRetry: retryDecision }
          : workspaceStorageRetry ? { workspaceStorageRetry: retryDecision }
            : repositoryCatalogRetry ? { repositoryCatalogRetry: retryDecision }
              : runnerRevisionRetry ? { runnerRevisionRetry: retryDecision }
                : projectAuthCheckRetry ? { projectAuthCheckRetry: retryDecision }
                  : pluginTaskCleanupRetry ? { pluginTaskCleanupRetry: retryDecision }
                    : environmentProviderRetry ? { environmentProviderRetry: retryDecision }
                      : remoteWorkspaceRestoreRetry ? { remoteWorkspaceRestoreRetry: retryDecision }
                        : { sandboxResumeRetry: retryDecision }) });
    }
    // Ensure the agent is not left stuck in "running" if the setup-failure
    // path owned the terminal transition. If another path already finalized
    // the run, keep that terminal outcome authoritative.
    if (setupFailureWrite.updated) {
      await finalizeAgentStatus(run.agentId, "failed", message, {
        wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
        // Low-trust admission failures are task/principal preconditions,
        // not evidence that the immutable endpoint agent is unhealthy.
        // Keep the failed run and its safe provider refusal authoritative,
        // but return the agent to idle so clients do not also announce a
        // misleading agent-wide error for the same rejected chat turn.
        keepIdleOnFailure:
          Boolean(nonRetryablePreflightCode) ||
          setupFailureErrorCode === CHAT_COMPLETION_SUPERSEDED_CODE ||
          controllerLeaseLost ||
          setupRetryScheduled ||
          setupFailureErrorCode === AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
      }).catch(() => undefined);
    }
    } finally {
      if (broadcastSetupRun) {
        await publishDeferredRunStatus(broadcastSetupRun, setupRetryScheduled);
      }
    }
  }

  return { completeRun, failRun, failRunSetup };
}
