import { registerHeldPreparationResumer } from "./interrupted-preparation-hold-settlement.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { antigravitySwarmQuotaScope } from "./antigravity-swarm.js";
import { registerCompletedTurnCleanupResumer } from "./native-runtime/completed-turn-cleanup-hold-settlement.js";
import { endStorageOutageWaitOn, reportStorageOutageWaitsTo, runInOwnStorageScope } from "../storage/storage-unavailable.js";
import { createStorageWaitNotice } from "./heartbeat/storage-wait-notice.js";
import { createStalledQueuedRunCancel } from "./heartbeat/stalled-queued-run.js";
import { resolveProviderApiPlacement } from "./native-runtime/provider-api-placement.js";
import { isProcessRunAdmissionClosed } from "./heartbeat/run-admission.js";
import { isYieldingRunStarts, refreshRunStartYieldIfStale, RUN_START_YIELD_RECHECK_MS, type RunStartHandover } from "./run-start-handover.js";
import type { StopInvocationOptions } from "./heartbeat/run-control.js";
import { isContextCompactionRun } from "./context-compaction.js";
import { isUnstartedTaskQuestionAnswer } from "./unstarted-task-question-answer.js";
import { agentBlockingQuestionState } from "./blocked-question-answer.js";
import { isVerifiedDependencyInteractionResponse } from "./queued-interaction-response.js";
import { registerDeferredReceiptWork } from "./heartbeat/deferred-receipt-work.js";
import { registerProviderLimitResumeWork, type PrepareChatRetry } from "./native-runtime/provider-limit-resume.js";
import { reconcileTaskChatRetryReceipts } from "./task-retry.js";
import { registerIssueRecoveryWork } from "./recovery/work.js";
import type { RunDispatchScope } from "./run-dispatch-notifications.js";
import { registerQueuedRunDispatchWork, registerRunDispatchWork, registerScheduledRetryDispatchWork } from "./heartbeat/dispatch-work.js";
import { listUndispatchedQueuedRuns } from "./queued-run-dispatch-liveness.js";
import { NATIVE_RETAINED_OWNER_WAIT } from "./native-runtime/native-controller-recovery.js";
import { describeFailedAttachment } from "./native-runtime/remote-warm-session-recovery.js";
import { createProviderLimitWait } from "./heartbeat/provider-limit-wait.js";
import { externalConversationSettlementWork } from "./external-conversation-settlement-work.js";
import { nativeRecoveryNoticeWork } from "./native-runtime/native-recovery-notice-work.js";
import { nativeRunProjectionWork } from "./native-runtime/native-run-projection-work.js";
import { nativeResultCommitWork } from "./native-runtime/native-result-commit-work.js";
import { nativeStatusReassessmentWork } from "./native-runtime/native-status-reassessment-work.js";
import { publishStoppedNativeSession } from "./native-runtime/native-stopped-session-publication.js";
import type { NativeTaskSessionPublicationContext } from "./native-runtime/native-task-session-publication.js";
import { registerNativeReviewResponseWork } from "./native-runtime/native-review-response-work.js";
import { registerNativeResponsePresentationWork } from "./native-runtime/native-response-presentation-work.js";
import { registerNativePendingEffectWork } from "./native-runtime/native-pending-effect-work.js";
import { registerUnsafeWorkspaceExportWork } from "./native-runtime/native-workspace-export-recovery.js";
import { registerAutomaticCompletionReviewWork } from "./native-runtime/automatic-completion-reviews.js";
import { registerObsoletePolicyReviewWork } from "./native-runtime/obsolete-policy-reviews.js";
import { registerCancelledWorkspacePreservationWork } from "./native-runtime/native-failed-workspace-recovery.js";
import { readUpgradeReadiness } from "./heartbeat/upgrade-readiness.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { writeExecutionControl } from "./execution-control-notifications.js";
import { readFreshWorkspaceReadiness, verifyRetryWorkspace, type ContinuationReadiness } from "./fresh-workspace-continuation.js";
import { settleFailedNativeRecoveryPreparation } from "./native-runtime/native-recovery-preparation-failure.js";
import { promptInjectionPreventionService } from "./prompt-injection-prevention.js";
import { responsibilitySummaryModelGenerator } from "./responsibility-summary-generator.js";
import { createHeartbeatAgentStatus } from "./heartbeat/agent-status.js";
import { heartbeatExternalProvider, nativeRuntimeHasInstructionFilesystem } from "./heartbeat/external-provider.js";
import { recordLegacyPreparationSettlement, recordLegacyProcessSettlement, recoverLegacyProcessSettlement } from "./heartbeat/legacy-process-settlement.js";
import { hasStoppedLocalProcessTree, legacyAdapterNeedsLocalProcessSettlement } from "./heartbeat/process-settlement.js";
import { attemptClass, readRunInputClass } from "./heartbeat/run-history.js";
import { recordRunHistory, withRunExecutionTiming, measureRunPhase, measureWorkspaceSyncPhase, isWorkspaceSyncDetailPhase, drainRunPreparationPhases } from "./execution-preparation-timing.js";
import { canStartNewExternalBotWork } from "./heartbeat/external-bot-admission.js";
import { createHeartbeatPreparationTiming } from "./heartbeat/preparation-timing.js";
import { beginRunStartupStages, endRunStartup, finishRunStartupStages, setRunStartupSessionResumed } from "./run-startup-stage.js";
import { createHeartbeatInstructionCopyRelease, createHeartbeatInstructionWorkingCopy } from "./heartbeat/instruction-working-copy.js";
import { AgentDirectoryPreparationDeferral, deferRunForBusyAgentDirectory, prepareWithAgentDirectoryDeferral, REATTACH_AGENT_DIRECTORY_WAIT_MS } from "./heartbeat/agent-directory-busy.js";
import { preparePredecessorRetirementFallback } from "./heartbeat/predecessor-retirement-fallback.js";
import { prepareHeartbeatRuntimeServiceIntents, startHeartbeatRuntimeServices, recordHeartbeatAdapterRuntimeServices } from "./heartbeat/runtime-services.js";
import { bindHeartbeatRunnerHomeMode, buildHeartbeatWorkspaceConfiguration, prepareHeartbeatExecutionConfiguration } from "./heartbeat/execution-configuration.js";
import {
  createHeartbeatWarmSpeculationCoordinator,
  startWave1EarlyWarmPrefetches,
  type EarlyWarmAiAndAccessPrefetch,
  type WarmPrepareSpeculation,
} from "./heartbeat/warm-prepare-speculation.js";
import { defaultWarmTurnPrepareCache, type WarmTurnEarlyFingerprintPrefetch } from "./heartbeat/warm-turn-prepare-cache.js";
import {
  buildWarmEnvironmentSelectionPreload,
  buildWarmSessionPreload,
  buildWarmTaskContextPreload,
  computeRunIdentityMessageIds,
  createDeferredPreWorkspaceWriteBuffer,
  ensureWorkspaceProvidersCacheHooks,
  maybeExecuteWarmAttemptWave2,
  resolveEarlySshAuthWithWave1,
  resolvePreloadedEffectiveProjectWorkspacePolicy,
} from "./heartbeat/warm-attempt-preload.js";
import {
  createWarmPrestartedBudgetReservation,
  type WarmPrestartedBudgetReservation,
} from "./heartbeat/warm-budget-reservation.js";
import {
  createAgentPrewarmCoordinator,
  type AgentPrewarmCoordinator,
  type AgentPrewarmRequest,
} from "./heartbeat/agent-prewarm.js";
import { adoptsLiveRemoteRunner } from "./heartbeat/live-runner-adoption.js";
import { createRunLogWriterAuthority } from "./heartbeat/run-log-authority.js";
import { watchShutdownHandoff } from "./heartbeat/shutdown-handoff.js";
import {
  buildFusedWarmDeferredExecutionStart,
  cancelAbortedUninvokableHeartbeatExecution,
  createHeartbeatRunOutput,
  isNewRunLog,
  startInvokableHeartbeatExecution,
} from "./heartbeat/run-output.js";
import { readRecoverableRunLog } from "./native-runtime/native-run-log-recovery.js";
import { observabilitySecretValues } from "@paperclipai/adapter-utils/agent-observability";
import {
  prepareHeartbeatSession,
  resolveEarlyHeartbeatCompactionSessionId,
  resolveHeartbeatAdapterSession,
} from "./heartbeat/session-preparation.js";
import { runContentDeleted } from "./tool-access/connections/run-session-reset.js";
import { prepareHeartbeatTaskContext } from "./heartbeat/task-context.js";
import { applyConcurrentWorkspaceNoteToContext, executeParallelTaskAndEnvironmentPreparation, selectHeartbeatEnvironment, resolveSshAuthenticationBeforeRouting } from "./heartbeat/environment-selection.js";
import { reconcileMuseNativeTerminalRun } from "./native-runtime/muse-terminal-reconciliation.js";
import { prepareHeartbeatWorkspace, RetryWorkspaceRefused } from "./heartbeat/workspace-preparation.js";
import { nativeRecoveryClaimRelinquished, ownNativeExecutionLeaseLapsed, releaseLapsedNativeRestartClaim } from "./native-runtime/native-execution-lease.js";
import {
  executeHeartbeatRuntime,
  hasVerifiedZeroWakeAndIssueAttachments,
  NativeSessionResumeScheduledError,
  NativeWorkspaceFinalizeScheduledError,
  preEncryptOutputSecretRedactionsForContext,
  startFastCommitUserInteractionDeliveryCheck,
  type PrestartedUserInteractionDeliveryCheck,
} from "./heartbeat/runtime-execution.js";
import { preserveNativeFailedWorkspace } from "./native-runtime/native-failed-workspace-recovery.js";
import { startOverdueWorkspaceRecovery } from "./workspace-recovery.js";
import { hasRequiredWorkspaceRecovery, nativeRunHasNoWorkspaceAccess } from "./workspace-restore-recovery-state.js";
import {
  prepareAndSelectHeartbeatRuntime,
  prestartHeartbeatNativeRuntimeSelectionReads,
  shouldPrefetchHeartbeatPluginTaskDescription,
  type PrestartedHeartbeatNativeSelectionReads,
} from "./heartbeat/runtime-selection.js";
import { createHeartbeatRunCompletion } from "./heartbeat/run-completion.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
export {
  MAX_TURN_CONTINUATION_WAKE_REASON,
  parseSandboxProviderPluginNotReadyFailureMessage,
  isConfigurationIncompleteFailedRun,
  isWorkspaceSyncConflictFailure,
} from "./heartbeat/run-completion.js";
import {
  createHeartbeatScheduling,
  formatIssueIdentifierLink,
} from "./heartbeat/scheduling.js";
import { canApplyTaskWorkspaceSelectionAtAdmission, taskWorkspaceRuntimeSelectionEnabled } from "./execution-workspace-policy.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import {
  cancelHeartbeatNativeRun,
  terminateHeartbeatRunProcess,
  providerResourceDispositionForTerminalRun,
  createHeartbeatRunControl,
  type CancelRunOptions,
} from "./heartbeat/run-control.js";
export {
  leaseReleaseStatusForRunStatus,
  providerResourceDispositionForTerminalRun,
  cancelHeartbeatNativeRun,
} from "./heartbeat/run-control.js";
import {
  isHeartbeatRunTerminalStatus,
  decorateHeartbeatRunRuntimeStatus,
  createHeartbeatLifecycle,
  persistHeartbeatRunProcessMetadata,
  retryTransientRunWrite,
} from "./heartbeat/run-lifecycle.js";
export {
  redactDetectedSuccessfulRunProgressSummaryForBoard,
  redactSuccessfulRunHandoffEvidence,
  persistHeartbeatRunProcessMetadata,
  resolveSkillTestRunCompletionForHeartbeatOutcome,
} from "./heartbeat/run-lifecycle.js";
import {
  shouldDeferFollowupWakeForSameIssue,
  shouldQueueFollowupForRunningIssueWake,
  DEFERRED_WAKE_CONTEXT_KEY,
  createHeartbeatQueue,
  notifyOtherAgentsQueuedOnSettledIssue,
  unsavedWakeAdmissionCount,
} from "./heartbeat/queue.js";
import type { SelectedQueuedRun } from "../modules/external-agents/index.js";
export {
  shouldDeferFollowupWakeForSameIssue,
  shouldQueueFollowupForRunningIssueWake,
} from "./heartbeat/queue.js";
import {
  isProcessAlive,
  createHeartbeatRecovery,
} from "./heartbeat/recovery.js";
import {
  failedPreparationOwnsBoundedRetry,
  failedRunRetryBudgetSpent,
  isWorkspaceBusyDeferral,
  createHeartbeatRetries,
} from "./heartbeat/retries.js";
export {
  BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS,
  WORKSPACE_BUSY_RETRY_WAKE_REASON,
  WORKSPACE_BUSY_ERROR_CODE,
  WORKSPACE_BUSY_RETRY_BASE_DELAY_MS,
  WORKSPACE_BUSY_RETRY_JITTER_MS,
  WORKSPACE_BUSY_HOLDER_STALE_AFTER_MS,
  type SharedWorkspaceHolder,
  WorkspaceBusyDeferral,
  computeWorkspaceBusyRetryDelayMs,
  computeBoundedTransientHeartbeatRetrySchedule,
} from "./heartbeat/retries.js";
import {
  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
  deriveTaskKeyWithHeartbeatFallback,
  getAdapterSessionCodec,
  shouldResetTaskSessionForWake,
  normalizeSessionParams,
  normalizeResumeParamsForAdapter,
  truncateDisplayId,
  resolveLedgerScopeForRun,
  resolveNextSessionState,
  resolveCacheAdjustedCostUsd,
  resolveLedgerCostStatus,
  createHeartbeatRunState,
} from "./heartbeat/run-state.js";
export {
  summarizeHeartbeatRunContextSnapshot,
  summarizeHeartbeatRunListResultJson,
  normalizeBilledCostCents,
  resolveLedgerCostStatus,
  resolveCacheAdjustedCostUsd,
  resolveLedgerScopeForRun,
  buildExplicitResumeSessionOverride,
  normalizeAdapterRunUsage,
  parseSessionCompactionPolicy,
  deriveTaskKeyWithHeartbeatFallback,
  shouldResetTaskSessionForWake,
  describeSessionResetReason,
  normalizeSessionParams,
  resolveNextSessionState,
} from "./heartbeat/run-state.js";

import {
  ConfigurationIncompleteFailure,
  classifyManagedProjectAuthFailure,
  deriveTaskKey,
  type WakeupOptions,
  mergeCoalescedContextSnapshot,
  PAPERCLIP_EXTERNAL_CHAT_EXECUTION_BOUND_KEY,
  PAPERCLIP_HARNESS_CHECKOUT_KEY,
  attestReviewedExternalChatRun,
  resolveAcceptedPlanWakeRoutingDecision,
  clearInteractionContinuationWakeContext,
  PAPERCLIP_WAKE_PAYLOAD_KEY,
  MANAGED_GITHUB_TOKEN_KEYS,
  configuredPaperclipApiBaseUrl,
  createHeartbeatRunPreparation,
} from "./heartbeat/run-preparation.js";
export {
  ConfigurationIncompleteFailure,
  resolveExecutionRunAdapterConfig,
  extractMentionedSkillIdsFromSources,
  applyRunScopedMentionedSkillKeys,
  revokeHeartbeatRunGatewayTokens,
  buildPaperclipRuntimeMcpServers,
  createManagedMcpRunConfig,
  mergeCoalescedContextSnapshot,
  resolveExternalChatWakeProvider,
  attestReviewedExternalChatRun,
  buildPaperclipWakePayload,
} from "./heartbeat/run-preparation.js";
import {
  resolveRuntimeSessionParamsForWorkspace,
  buildRunWorkspaceHints,
  buildReferencedProjectRunObservability,
  assertGitSensitiveAdapterWorkspaceValid,
  createHeartbeatWorkspaceResolver,
} from "./heartbeat/workspaces.js";
export {
  WorkspaceValidationFailure,
  requiresPushCapabilityPreflight,
  applyPersistedExecutionWorkspaceConfig,
  mergeExecutionWorkspaceMetadataForPersistence,
  resolveExecutionWorkspaceBranchOwnership,
  stripWorkspaceRuntimeFromExecutionRunConfig,
  preflightLowTrustWorkspaceIsolation,
  resolveWorkspaceAfterLowTrustPreflight,
  ensureManagedProjectWorkspace,
  prepareProjectRepositoryWorkspaces,
  type ResolveAdditionalProjectWorkspaceDeps,
  resolveAdditionalProjectWorkspace,
  assertGitWorktreeBaseWorkspaceReady,
  assertPushCapabilityCheckoutValid,
  reconcileReusedExecutionWorkspaceProjectWorkspaceId,
  assertGitSensitiveAdapterWorkspaceValid,
  type ResolvedAdditionalWorkspace,
  type WorkspaceMaterializationFailure,
  type ResolvedWorkspaceForRun,
  buildAnchorFallbackWorkspaceNotes,
  buildRunWorkspaceHints,
  prioritizeProjectWorkspaceCandidatesForRun,
  MULTI_PROJECT_WORKSPACE_SYNC_ENV,
  isMultiProjectWorkspaceSyncEnabled,
  isRemoteExecutionEnvironmentDriver,
  MULTI_PROJECT_WORKSPACE_SYNC_REMOTE_ENV,
  isMultiProjectWorkspaceSyncRemoteEnabled,
  isConfinedRemoteStagingDriver,
  MAX_RUN_REFERENCED_ADDITIONAL_PROJECTS,
  MAX_RUN_REFERENCED_CANDIDATE_EVALUATIONS,
  type RunReferencedProject,
  type ReferencedProjectFailureReason,
  type ReferencedProjectFailure,
  type ResolvedRunReferencedProjects,
  type ResolveRunReferencedProjectsOptions,
  resolveRunReferencedProjects,
  type ResolveAdditionalRunWorkspacesOptions,
  resolveAdditionalRunWorkspaces,
  type ReferencedProjectRunObservability,
  buildReferencedProjectRunObservability,
  resolveRuntimeSessionParamsForWorkspace,
  type EffectiveRunWorkspaceConfigMetadata,
  type ExecutionWorkspaceReuseRequestForIssue,
  resolveNativeRecoveryExecutionWorkspaceBinding,
  resolveExecutionWorkspaceReuseRequestForIssue,
  resolveExecutionWorkspaceReuseProvisioningPolicy,
  provisionExecutionWorkspaceForFreshnessDecision,
  buildWorkspaceConfigFreshnessOperation,
  buildEffectiveRunSessionConfigMetadata,
  buildEffectiveRunWorkspaceConfigMetadata,
  resolveExecutionWorkspaceConfigFreshness,
  isTaskSessionCredentialCompatible,
  shouldResetTaskSessionForModelChange,
  stripConfiguredModelFromSessionParams,
  stripPaperclipSessionMetadataFromSessionParams,
  resolveTaskSessionConfigFreshness,
} from "./heartbeat/workspaces.js";
import { IsolatedRepositorySourceBusy } from "./workspace-source-lock.js";
import { boundHeartbeatRunEventPayloadForStorage } from "./heartbeat/run-log.js";
export {
  boundHeartbeatRunEventPayloadForStorage,
  compactRunLogChunk,
} from "./heartbeat/run-log.js";
export { buildPaperclipTaskMarkdown } from "./heartbeat/task-markdown.js";

import { decisionModelService } from "./decision-models.js";
import { TASK_QUESTION_GUIDANCE } from "./issue-question-context.js";
import { createAgentIdentityRedactor } from "./agent-identity-redaction.js";


import {
  startupCancellationFence,
} from "./native-runtime/native-cancellation-request.js";
import {
  prepareChatCompletionTurn,
  chatCompletionAlreadyReported,
  ChatCompletionSupersededError,
} from "./chat-completion-delivery.js";
import {
  createClaimedRunPrefetchCache,
  createWarmAttemptWave1Loaders,
  executePostCheckoutPreparationWave,
  loadInitialRunAttempt,
  loadPostCheckoutWorkspaceReads,
  needsChatCompletionPreparation,
  readIssueConversationIdentity,
  readWakeupActionIsFailedRunRetry,
  runTaskWorkspaceSelectionAtAdmission,
  selectReusablePostCheckoutPrefetch,
  settleWorkspaceAndContextWave,
  startReadOnlyPostCheckoutPrefetch,
} from "./heartbeat/claimed-run-prefetch.js";

import {
  NativeWorkspaceFinalizationBusyError,
  NativeWorkspaceFinalizationOwnershipLostError,
} from "./native-runtime/native-workspace-finalization-ownership.js";

import { isRunCancellationRefusal, reserveRunBudget } from "./budget-reservations.js";
import { readRunCancellation } from "./run-cancellation.js";
import { accountRunCost, createCostAccountingReconciler } from "./run-cost-accounting.js";

import { toolActionDeliveryService } from "./tool-action-delivery.js";
import { githubBotConnectionIdsForRun } from "./chat-github-tools.js";

import {
  isConversation,
  prepareConversationTurn,
  settleConversationTurn,
} from "./agent-conversations.js";
import { withAdapterExecutionPhase } from "@paperclipai/adapter-utils/execution-phase";
import {
  recordNativeLocalProcessStopInTransaction,
  settleNativeRunProcess,
} from "./native-local-process-stop.js";

import {
  LegacyControllerLeaseLostError,
  legacyControllerBootId,
  watchLegacyControllerLease,
} from "./legacy-controller-lease.js";
import { retryChatControlAdmission } from "./chat-control-admission-retry.js";
import { awaitFailedChatRetrySourceStop } from "./chat-channels/failed-chat-retry-source-stop-wait.js";


import {
  prepareManagedAiRuntime,
  assertManagedAiProjectAuth,
} from "./ai-connection-runtime.js";
import { shouldPreserveLivePluginAiLease } from "./plugin-ai-lease-handover.js";
import { aiConnectionBindingSchema, aiRuntimeConnectionBindingSchema, type AiConnectionRouterSelection } from "@paperclipai/shared";
import { aiConnectionRouterService, AiConnectionPoolExhausted, applyAiConnectionRouterTaskSettings } from "./ai-connection-router.js";
import {
  getExecutionBlocker,
} from "./execution-blocker.js";
import {
  claimedAdapterType,
} from "./conversation-continuation.js";

import {
  settleInterruptedNativeBootstrap,
  settleCancelledLegacyPreparation,
} from "./legacy-execution-recovery.js";
import { resumePauseInterruptedWork } from "./issue-tree-resume.js";
import {
  adapterExecutionControls,
  createAdapterExecutionControl,
  registerPreparationAbortController,
} from "./adapter-execution-control.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "./heartbeat-run-status-payload.js";
export { buildHeartbeatRunStatusLiveEventPayload } from "./heartbeat-run-status-payload.js";
import { StaleExecutionContinuationError } from "./execution-continuation.js";
import { deferUndeliveredCommentsOfStaleRun } from "./heartbeat/stale-comment-continuation.js";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";

import {
  initializeRunIdentity,
} from "./run-identity.js";
import {
  authorizeFailedChatRunRetryWake,
} from "./durable-chat-wakeup.js";
import { prepareHeartbeatGitHubExecution } from "./heartbeat-github-launchers.js";
import {
  cleanupGitHubOperationLaunchers,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import { agentInstructionWorkingCopyService } from "./agent-instruction-working-copies.js";

import fs from "node:fs/promises";
import path from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  CHAT_PROVIDERS,
  ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
  isEnvironmentDriverSupportedForAdapter,
} from "@paperclipai/shared";
import {
  accountingDb,
  agents,
  agentWakeupRequests,
  chatActions,
  heartbeatRuns,
  environmentLeases,
  issueComments,
  issues,
  nativeRunFinalizations,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { conflict, HttpError, notFound } from "../errors.js";

import { logger } from "../middleware/logger.js";
import { publishLiveEvent } from "./live-events.js";

import {
  queuedCommentIdsFromRunContext,
} from "./issue-queued-comment-queue.js";

import {
  clearPrefetchedLiveAppsForRun,
  clearPrefetchedPluginTaskDescriptionForRun,
  dispatchNativeSessionResumptions,
  prefetchLiveAppsForRun,
  hasIdleWarmPluginTaskSession,
  prefetchPluginTaskDescriptionForRun,
  prepareIdleWarmNativeSessionsForSleep,
  NativeCancellationPendingRecoveryError,
  NativeControllerDetachedForRestartError,
  prepareNativeWorkspaceSync,
  type NativeRestartRecoveryClaim,
  resolveHeartbeatNativeRuntimeMode,
} from "./native-runtime/index.js";
import { usesLiveApps } from "./native-runtime/app-tool-contract.js";
import type { PluginTaskDescription } from "./environment-task-runtime.js";

import { nativeChatWorkspaceCwd } from "./native-runtime/native-chat-workspace.js";
import {
  configuredEnvironmentProjection,
  configuredSecretEnvironment,
  type NativeExecutionInput,
  type NativeSessionBackend,
} from "../vendor/paperclip-runner/index.js";

import { getRunLogStore, isRunLogStoreType } from "./run-log-store.js";
import {
  providerTraceStore,
} from "./provider-trace-store.js";
import { getServerAdapter, runningProcesses } from "../adapters/index.js";

import { createRuntimeToolsToken } from "../runtime-tools-token.js";
import {
  parseObject,
} from "../adapters/utils.js";

import {
  EXTERNAL_CHAT_QUESTION_RESPONSE_KEY,
} from "./native-runtime/external-chat-question-response.js";

import {
  NativeRunnerOwnershipUnverifiedError,
  isNativeRunnerOwnershipHeld,
  NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE,
} from "./native-runtime/native-runner-ownership.js";
import { NativeStartupCleanupPendingError, requestNativeStartupCleanup, verifyNativeStartupCleanup, readNativeStartupCleanup } from "./native-runtime/native-startup-cleanup.js";
import { settleUnstartedNativeSessionResume } from "./native-runtime/native-failed-run-owner-release.js";
import {
  emitAgentTaskRun,
  emitAgentTaskRunById,
} from "./agent-task-run-telemetry.js";
import { reportRunFailure } from "./run-failure-report.js";
import {
  REVIEWED_CHAT_BINDING_NOT_READY,
  ReviewedChatBindingDeniedError,
  type ReviewedChatBindingDenialReason,
} from "./reviewed-chat-binding-diagnostics.js";
import { deferResumedRunForReviewedChatBinding } from "./heartbeat/reviewed-chat-binding-wait.js";
import { deferResumedRunForPluginTaskCleanup } from "./heartbeat/plugin-task-cleanup-wait.js";
import { NATIVE_PLUGIN_TASK_CLEANUP_WAIT } from "./native-runtime/native-controller-recovery.js";

import { collectRunFailureSecretValues, type RunFailureReportOptions } from "./run-failure-diagnostics.js";
import { companySkillService } from "./company-skills.js";
import {
  budgetService,
} from "./budgets.js";
import {
  secretService,
} from "./secrets.js";
import {
  resolveDefaultAgentWorkspaceDir,
} from "../home-paths.js";
import {
  buildHeartbeatRunIssueComment,
} from "./heartbeat-run-summary.js";

import {
  logActivity,
  type LogActivityInput,
} from "./activity-log.js";
import {
  releaseRuntimeServicesForRun,
} from "./workspace-runtime.js";

import { issueService } from "./issues.js";
import {
  failRunnerGoalAction,
} from "./runner-goals.js";

import {
  parseIssueExecutionState,
} from "./issue-execution-policy.js";
import {
  issueTreeControlService,
} from "./issue-tree-control.js";
import {
  continuationSummaryParksExecutor,
} from "./issue-continuation-summary.js";

import {
  executionWorkspaceService,
} from "./execution-workspaces.js";
import { readNativeReviewAssignmentContext } from "./native-runtime/native-review-participant.js";
import {
  workspaceOperationService,
} from "./workspace-operations.js";
import {
  isProcessGroupAlive,
} from "./local-service-supervisor.js";

import {
  HEARTBEAT_RUN_SCRATCH_MARKER,
  buildHeartbeatRunScratchEnv,
  cleanupHeartbeatRunScratch,
  prepareHeartbeatRunScratch,
  sweepOrphanedRunScratch,
  type HeartbeatRunScratch,
} from "./run-scratch.js";
import {
  applyDefaultIsolatedExecutionWorkspacePolicy,
  buildExecutionWorkspaceAdapterConfig,
  parseIssueAssigneeAdapterOverrides,
  gateProjectExecutionWorkspacePolicy,
  parseIssueExecutionWorkspaceSettings,
  resolveExecutionWorkspaceMode,
  selectEnvironmentExecutionWorkspaceSettings,
} from "./execution-workspace-policy.js";
import {
  instanceSettingsService,
  resolveWorktreeRunExecutionActivation,
} from "./instance-settings.js";

import {
  buildConfigurationIncompleteRecoveryNoticeSeed,
  buildExecutionReviewParticipantRecoveryNoticeSeed,
  buildImmediateExecutionPathRecoveryNoticeSeed,
  buildWorkspaceValidationRecoveryNoticeSeed,
  type StrandedRecoveryNoticeSeed,
} from "./recovery/stranded-notice.js";
import { readWorkspaceProviderFailure } from "./workspace-provider-failure.js";

import { recoveryService } from "./recovery/service.js";
import {
  createRunDispatch,
  type PostCommitEffect,
  MAX_TURN_CONTINUATION_RETRY_REASON,
  WORKSPACE_BUSY_RETRY_REASON,
  AI_CONNECTION_POOL_WAIT_RETRY_REASON,
  INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
  INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
  isNonAssigneeWorkspaceBusyRetry,
  extractWakeCommentIds,
  deriveCommentId,
  isResolvedInteractionContinuationWakeContext,
} from "../modules/run-dispatch/index.js";
import {
  createWakeQueue,
  type IssueSnapshot as WakeQueueIssueSnapshot,
  type PostCommitEffect as WakeQueuePostCommitEffect,
  type ReleaseRecoveryBlockedNoticeKind,
  type RunSnapshot as WakeQueueRunSnapshot,
} from "../modules/wake-queue/index.js";

import { taskWatchdogService } from "./task-watchdogs.js";

import {
  evaluateAgentInvokabilityFromDb,
  DIRECT_NON_INVOKABLE_STATUSES,
} from "./agent-invokability.js";


import { createRunOutputSecretStore, createRunSecretRedactionRegistry } from "./run-secret-redaction.js";


import { environmentService } from "./environments.js";

import {
  environmentRuntimeService,
  type ProviderResourceDisposition,
} from "./environment-runtime.js";
import { environmentRunOrchestrator } from "./environment-run-orchestrator.js";

import {
  clearHeartbeatRunRuntimeStatus,
} from "./heartbeat-run-runtime-status.js";

import { resolveAndRetainRunTrustPreset } from "./run-trust-preset.js";

import { effectiveProjectWorkspacePolicy, sourcelessProjectWorkspacePolicy } from "./project-workspace-provider.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

import { computeTaskDrain, applyTaskDrain, startTaskDrain, stopTaskDrain, readTaskDrain, subscribeTaskDrainChanges,
  subscribeTaskDrainExpiry } from "./task-admission.js";

const execFile = promisify(execFileCallback);
const UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES = [
  "failed",
  "cancelled",
  "timed_out",
] as const;

export {
  ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS,
  ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS,
  ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS,
} from "./recovery/service.js";
export { ACTIVE_RUN_OUTPUT_PROGRESS_FLUSH_INTERVAL_MS, ACTIVE_RUN_LOG_RUNTIME_STATUS_REFRESH_INTERVAL_MS } from "./heartbeat/run-output.js";

export {
  INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
  INTERACTION_CONTINUATION_INFRA_WAKE_REASON,
};
const WORKSPACE_VALIDATION_RECOVERY_CAUSE = "workspace_validation_failed";

const CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE = "configuration_incomplete";
const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON =
  "execution_review_participant_recovery";

const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE =
  "execution_review_participant_recovery";

export { MAX_TURN_CONTINUATION_RETRY_REASON };

export { WORKSPACE_BUSY_RETRY_REASON };

export { isNonAssigneeWorkspaceBusyRetry };

// Routes and the scheduler construct separate heartbeatService instances, but
// they must agree on in-process adapter executions when reaping stale runs.
const activeRunExecutions = new Set<string>();
// A legacy process adapter's signal exit can race the operator cancellation CAS while
// its owned process group is still being joined. Keep that exit from becoming
// a successful result (or a competing failure) before Stop settles. This is an
// in-process ordering barrier, not durable cancellation or provider authority.
// Embedded adapters use their own cancellation control and acknowledgement.
const processRunCancellationSettlements = new Map<
  string,
  {
    settled: Promise<void>;
    failed: boolean;
    error?: unknown;
  }
>();
// Keep failed Stop evidence until the exact executor exits, independently of
// the active owner barrier. A later Stop may retry a still-owned live child.
const failedProcessRunCancellations = new Map<
  string,
  { settled: Promise<void>; failed: boolean; error?: unknown }
>();
// Background heartbeat executions are dispatched fire-and-forget (see
// startNextQueuedRunForAgent), so the promise that resolves once a run's DB
// writes are fully flushed is otherwise unobservable. Track those promises here
// — shared across service instances like activeRunExecutions above — so callers
// that must guarantee no run write is still in flight (graceful shutdown, and
// tests tearing down a shared database) can await drainActiveRunExecutions().
const activeRunExecutionPromises = new Set<Promise<void>>();
// Routes dispatch a wakeup fire-and-forget (void heartbeat.wakeup(...)). The
// wakeup promise stays pending through its asynchronous prologue, and it
// resolves only after it inserts the queued run and registers the run
// execution in activeRunExecutionPromises. Before that point neither
// activeRunExecutionPromises nor the run table shows the pending run, so a
// caller cannot observe the wake. Track each wakeup promise here — shared
// across service instances like the two sets above — so drainActiveRunExecutions
// can await a wake that is still before run registration. A caller that tears
// down a shared database (a test afterEach) then cannot race a late wake.
const activeWakeupPromises = new Set<Promise<unknown>>();
// A native resume dispatch whose timer has fired reads and claims run state
// before it registers an execution. Track that work too, so a drain cannot
// return while it is still writing.
const activeNativeResumeDispatches = new Set<Promise<void>>();
// When each armed resume timer is due, so a drain can tell a dispatch that is
// already due (pending work) from one scheduled for later.
const nativeSessionResumeDispatchDueAt = new WeakMap<object, number>();
const nativeSessionResumeDispatchTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
// Routes and the scheduler can drain/resume through different service facades.
// Rearm through the original owner so its database and dispatch mode survive.
const nativeRecoveryDeadlines = new Map<string, { rearm: () => void }>();
// Shared with HTTP admission so an idle hold fences work before inspection.
export { computeTaskDrain, applyTaskDrain, startTaskDrain, stopTaskDrain } from "./task-admission.js";

/**
 * Report the task-drain state for this process only. `activeRuns` and
 * `pendingWakes` count in-process work. A process restart clears both
 * counters, even when the database still holds `running` rows for runs
 * this process did not finish.
 */
export function getTaskDrainStatus(): {
  draining: boolean;
  startedAt: Date | null;
  expiresAt: Date | null;
  activeRuns: number;
  pendingWakes: number;
  quiescent: boolean;
  ownerId?: string;
} {
  const state = readTaskDrain(new Date());
  const activeRuns = activeRunExecutionPromises.size;
  const pendingWakes = activeWakeupPromises.size;
  return {
    ...(state?.ownerId ? { ownerId: state.ownerId } : {}),
    draining: state !== null,
    startedAt: state?.startedAt ?? null,
    expiresAt: state?.expiresAt ?? null,
    activeRuns,
    pendingWakes,
    quiescent: activeRuns === 0 && pendingWakes === 0,
  };
}

export { type NativeSandboxLifecycle } from "./heartbeat/runtime-selection.js";

export { resolveReusableSandboxLifecycle } from "./heartbeat/runtime-selection.js";

export { resolveNativeSandboxLifecycle } from "./heartbeat/runtime-selection.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function formatRuntimeWorkspaceWarningLog(warning: string) {
  return {
    stream: "stdout" as const,
    chunk: `[paperclip] ${warning}\n`,
  };
}

/**
 * A run is a "zombie" if it's marked as running in the DB but has no live
 * execution tracked in memory. This happens when the server restarts and the
 * execution is lost, or when the DB row outlives the in-memory run state.
 *
 * Queued runs are never zombies — they don't have processes yet.
 */
export function isZombieRun(
  run: { status: string; id: string },
  tracked: { has(id: string): boolean },
): boolean {
  return run.status === "running" && !tracked.has(run.id);
}

/**
 * Filter a coalesce target — if it's a zombie run, return null so the
 * wakeup falls through to create a new queued run instead of coalescing
 * into the dead process (which would refresh updatedAt and make it immortal).
 *
 * Queued runs pass through unchanged (they have no process yet).
 * Null targets pass through unchanged.
 */
export function filterZombieCoalesceTarget<
  T extends { status: string; id: string },
>(target: T | null, tracked: { has(id: string): boolean }): T | null {
  return target && isZombieRun(target, tracked) ? null : target;
}

export function shouldAutoCheckoutIssueForWake(input: {
  contextSnapshot: Record<string, unknown> | null | undefined;
  issueStatus: string | null;
  issueAssigneeAgentId: string | null;
  issueExecutionState?: unknown;
  isDependencyReady: boolean;
  agentId: string;
}) {
  if (input.issueAssigneeAgentId !== input.agentId) return false;
  if (!input.isDependencyReady) return false;
  const executionState = parseIssueExecutionState(input.issueExecutionState);
  if (executionState?.status === "pending") return false;

  const issueStatus = readNonEmptyString(input.issueStatus);
  if (
    issueStatus !== "todo" &&
    issueStatus !== "backlog" &&
    issueStatus !== "blocked" &&
    issueStatus !== "in_progress"
  ) {
    return false;
  }

  // A compaction run does no task work, so it never claims a parked task.
  if (isContextCompactionRun(input.contextSnapshot)) return false;
  const wakeReason = readNonEmptyString(input.contextSnapshot?.wakeReason);
  if (!wakeReason) return false;
  if (wakeReason === "issue_comment_mentioned") return false;
  if (wakeReason === "source_scoped_recovery_action") return false;
  if (wakeReason.startsWith("execution_")) return false;

  return true;
}

export function resolvedInteractionCheckoutExpectedStatuses() {
  // A resolved interaction authorizes a new provider turn. Review describes
  // the idle handoff state; once this turn acquires execution it must become
  // in_progress in the same guarded checkout update.
  return ["in_progress", "in_review"] as const;
}

function isCheckoutConflictError(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 409 &&
    error.message === "Issue checkout conflict"
  );
}

export { extractWakeCommentIds };

function runTaskKey(run: typeof heartbeatRuns.$inferSelect) {
  return deriveTaskKey(
    run.contextSnapshot as Record<string, unknown> | null,
    null,
  );
}

function isSameTaskScope(left: string | null, right: string | null) {
  return (left ?? null) === (right ?? null);
}

export type HeartbeatEnvironmentRuntime = ReturnType<
  typeof environmentRuntimeService
>;

export interface HeartbeatServiceOptions {
  /** This server's run-start hand-over; defaults to the process's registered one. */
  runStartHandover?: Pick<RunStartHandover, "isYielding" | "refreshIfStale">;
  /** Test seam invoked at the start of executeRunAttempt with attemptStartedAtMs, before prepare_before_environment begins. */
  onExecuteRunAttemptStart?: (input: {
    runId: string;
    attemptStartedAtMs: number;
    holdAsActiveExecution: (until: Promise<void>) => Promise<"stop_before_prepare">;
  }) => Promise<"stop_before_prepare" | void> | "stop_before_prepare" | void;
  /** Test seam before the atomic native runtime handoff. */
  beforeNativeRuntimeSelection?: (runId: string) => Promise<void>;
  /** Test seam invoked when executeRunAttempt enters prepare_before_environment. */
  onRunAttemptStarted?: (input: { runId: string; attemptStartedAtMs: number }) => void;
  /** Test seam invoked at the end of prepare_before_environment right before environment.acquire. */
  onBeforeEnvironmentAcquire?: (input: { runId: string; environmentAcquireStartedAtMs: number }) => void;
  /** Test seam immediately before the durable chat-control admission check. */
  beforeChatControlRecoveryCheck?: (input: {
    runId: string;
    issueId: string;
    stage: "claim" | "dispatch";
  }) => Promise<void>;
  pluginWorkerManager?: PluginWorkerManager;
  environmentRuntime?: HeartbeatEnvironmentRuntime;
  agentPrewarmCoordinator?: AgentPrewarmCoordinator;
  runtimeEnv?: Record<string, string | undefined>;
  /**
   * Provider-boundary seam for persisted native-run recovery tests. Keeping
   * the seam here exercises the production reaper, claim, execution, package
   * session loop, persistence port, and finalizer without spawning a provider.
   */
  nativeSessionBackendFactory?: (
    execution: NativeExecutionInput,
    context?: { recoveryPurpose: "execution" | "stop_cleanup" },
  ) => NativeSessionBackend;
  /** Test seam for observing the native-session shutdown boundary before lease destruction. */
  closeWarmNativeSessionsForRun?: (input: {
    runId: string;
    reason: string;
  }) => Promise<{ closed: number; busy: number; failed: number }>;
  /** Test seam for changing a continuation issue at the final pre-dispatch boundary. */
  beforeResolvedInteractionContinuationDispatchCheck?: (input: {
    runId: string;
    issueId: string;
  }) => Promise<void>;
  /** Test seam for racing an issue mutation immediately before the final dispatch gate. */
  afterResolvedInteractionContinuationDispatchCheck?: (input: {
    runId: string;
    issueId: string;
  }) => Promise<void>;
}

export { postWorkspaceReadyComment } from "./heartbeat/runtime-services.js";

export { postNativeModelFallbackWarning } from "./heartbeat/runtime-selection.js";

function isTruthyRuntimeEnvValue(value: string | undefined) {
  return value === "true" || value === "1" || value === "yes" || value === "on";
}

export function resolveHeartbeatSchedulingSuppression(
  env: Record<string, string | undefined> = process.env,
  overrides: { allowWorktreeRunExecution?: boolean } = {},
): {
  suppressed: boolean;
  reason:
    "worktree_instance" | "database_restore_in_progress" | "task_drain" | null;
} {
  if (
    isTruthyRuntimeEnvValue(env.PAPERCLIP_IN_WORKTREE) &&
    !overrides.allowWorktreeRunExecution
  ) {
    return { suppressed: true, reason: "worktree_instance" };
  }
  if (
    isTruthyRuntimeEnvValue(env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS) ||
    isTruthyRuntimeEnvValue(env.PAPERCLIP_RESTORE_IN_PROGRESS)
  ) {
    return { suppressed: true, reason: "database_restore_in_progress" };
  }
  if (readTaskDrain(new Date()) !== null) {
    return { suppressed: true, reason: "task_drain" };
  }
  return { suppressed: false, reason: null };
}

export function heartbeatService(
  db: Db,
  options: HeartbeatServiceOptions = {},
) {
  const { finalizeAgentStatus } = createHeartbeatAgentStatus(db);
  const agentPrewarm =
    options.agentPrewarmCoordinator ??
    createAgentPrewarmCoordinator(db, {
      pluginWorkerManager: options.pluginWorkerManager,
    });
  const {
    getAgent,
    resolveSessionBeforeForWakeup,
    getRun,
    getRunCleanupState,
    getRunExecutionWait,
    getRunWorkspaceSettlement,
    getRunStatus,
    ensureRuntimeState,
    getTaskSession,
    getLatestAgentConfigRevision,
    evaluateSessionCompaction,
    upsertTaskSession,
    resolveNormalizedUsageForSession,
    clearTaskSessions,
    resolveExplicitResumeSessionOverride,
    hasResolvablePriorSessionWorkspaceForWake,
    getRunReadAccess,
    getRunLogAccess,
    getRunWorkspaceAccess,
    listRuns,
    getRuntimeStateWithSessions,
    listTaskSessions,
    resetRuntimeSession,
    listEvents,
    getRetryExhaustedReason,
    getRunIssueSummary,
    getRunIssueControl,
    getActiveRunIssueControlForAgent,
    getActiveRunForAgent,
    getQueuedAssignmentRunForIssue,
    getActiveRunIssueSummaryForAgent,
  } = createHeartbeatRunState(db);
  const {
    toAgentOrgRow,
    listCompanyAgentOrgRows,
    groupAgentOrgRowsByCompany,
    getIssueExecutionContext,
    mergeCheckedOutIssueIntoExecutionContext,
    getPinnedSkillTestContext,
    getRoutineEnvForExecutionIssue,
    resolveResponsibleUserIdForRunSeed,
    resolveResponsibleUserIdForRun,
    resolveResponsibleUserIdForRunContext,
  } = createHeartbeatRunPreparation(db);
  let shutdownInProgress = false;
  const instanceSettings = instanceSettingsService(db);
  const getCurrentUserRedactionOptions = async () => ({
    enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
  });
  const runtimeEnv = options.runtimeEnv ?? process.env;
  const inWorktreeRuntime = isTruthyRuntimeEnvValue(
    runtimeEnv.PAPERCLIP_IN_WORKTREE,
  );
  // Preview worktree instances suppress the run engine by default. Users can lift
  // that per-worktree via the `enableWorktreeRunExecution` experimental setting
  // (worktree instances have their own isolated DB, so it can't affect the parent).
  // Only worktree runtimes ever read the setting; a short TTL keeps the hot-path
  // suppression checks off the DB, and a read failure falls back to prior/default
  // (fail closed to suppression).
  let cachedWorktreeRunExecutionOverride: {
    allowed: boolean;
    cutoff: Date | null;
    at: number;
  } = {
    allowed: false,
    cutoff: null,
    at: 0,
  };
  const WORKTREE_RUN_EXECUTION_OVERRIDE_TTL_MS = 3_000;
  const resolveWorktreeRunExecutionOverride = async (fresh = false) => {
    if (!inWorktreeRuntime) return { allowed: false, cutoff: null };
    const now = Date.now();
    if (
      !fresh && now - cachedWorktreeRunExecutionOverride.at <
      WORKTREE_RUN_EXECUTION_OVERRIDE_TTL_MS
    ) {
      return cachedWorktreeRunExecutionOverride;
    }
    try {
      const activation = resolveWorktreeRunExecutionActivation(
        await instanceSettings.getExperimental(),
        runtimeEnv.PAPERCLIP_INSTANCE_ID?.trim() || null,
      );
      const cutoff = activation.armed ? new Date(activation.cutoff) : null;
      cachedWorktreeRunExecutionOverride = {
        allowed: Boolean(
          activation.armed && cutoff && !Number.isNaN(cutoff.getTime()),
        ),
        cutoff: cutoff && !Number.isNaN(cutoff.getTime()) ? cutoff : null,
        at: now,
      };
    } catch (error) {
      if (fresh) throw error;
      // Keep the prior (default-false) value so a settings read failure fails
      // closed to the safe suppressed state.
    }
    return cachedWorktreeRunExecutionOverride;
  };
  const getSchedulingSuppression = async (fresh = false) => {
    const override = await resolveWorktreeRunExecutionOverride(fresh);
    return resolveHeartbeatSchedulingSuppression(runtimeEnv, {
      allowWorktreeRunExecution: override.allowed,
    });
  };
  const getWorktreeExecutionCutoff = async () => {
    const override = await resolveWorktreeRunExecutionOverride();
    return override.allowed ? override.cutoff : null;
  };

  const runLogStore = getRunLogStore();
  const traceStore = providerTraceStore(db);
  const secretsSvc = secretService(db);
  const companySkills = companySkillService(db);
  const issuesSvc = issueService(db);
  const treeControlSvc = issueTreeControlService(db);
  const pluginWorkerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  const executionWorkspacesSvc = executionWorkspaceService(db, { pluginWorkerManager });
  const environmentsSvc = environmentService(db);
  const environmentRuntime =
    options.environmentRuntime ??
    environmentRuntimeService(db, {
      pluginWorkerManager,
    });
  const instructionCopies = agentInstructionWorkingCopyService(db, { environmentRuntime });
  const envOrchestrator = environmentRunOrchestrator(db, {
    pluginWorkerManager,
    environmentRuntime,
  });
  const workspaceOperationsSvc = workspaceOperationService(db);
  const liveRunExecutions = {
    has(id: string) {
      return runningProcesses.has(id) || activeRunExecutions.has(id);
    },
  };
  const budgetHooks = {
    cancelWorkForScope: cancelBudgetScopeWork,
  };
  const recoverLegacyAccountingReceipt = (companyId: string, runId: string) =>
    recoverLegacyProcessSettlement(db, companyId, runId, id =>
      !activeRunExecutions.has(id) && !runningProcesses.has(id) && !adapterExecutionControls.has(id)
      && !processRunCancellationSettlements.has(id) && !failedProcessRunCancellations.has(id));
  const accountingRecoveryDb = accountingDb(db);
  const reconcileCostAccounting = createCostAccountingReconciler(accountingRecoveryDb, budgetHooks, async () => {
    const outcomes = await Promise.allSettled([
      decisionModelService(accountingRecoveryDb, { budgetHooks }).recoverInterrupted(),
      promptInjectionPreventionService(accountingRecoveryDb, { budgetHooks }).recoverInterrupted(),
      responsibilitySummaryModelGenerator(accountingRecoveryDb).recoverInterrupted(),
    ]);
    const failed = outcomes.find(outcome => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  });
  const budgets = budgetService(db, budgetHooks);
  const recovery = recoveryService(db, {
    enqueueWakeup,
    liveRunExecutions,
    // Bound at call time: the heartbeat recovery module is created below.
    settleLostRunProcess: scope => recoverActiveExecutions(scope),
    startSavedWorkRecovery: source => startOverdueWorkspaceRecovery(db, environmentRuntime, resumeRemoteStopComments, source),
    cancelStalledQueuedRun: createStalledQueuedRunCancel({ setRunStatusFromLive, setWakeupStatus, appendRunEvent, releaseIssueExecutionAndPromote }),
    settleExplicitContinuationRetry: releaseIssueExecutionAndPromote,
    scheduleRecoveryRetry: async (runId, outcome) => {
      const [run] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      if (!run) return null;
      const agent = await getAgent(run.agentId);
      if (!agent || agent.companyId !== run.companyId) return null;
      const result = await scheduleBoundedRetryForRun(run, agent);
      // The scheduler's own lane verdict, so the sweep reports exhaustion even
      // when its lane (for example interrupted_preparation after cleanup)
      // differs from the synchronous budget check below.
      if (outcome && result.outcome === "retry_exhausted") outcome.retryExhausted = true;
      if (outcome && result.outcome === "not_scheduled" && "errorCode" in result
        && (result.errorCode === "continuation_user_authorization_missing"
          || result.errorCode === "non_retryable_preflight_failure")) outcome.continuationRefused = true;
      return result.outcome === "scheduled" ? result.run : null;
    },
    // Mirrors scheduleBoundedRetryForRun's transient budget check: a failed
    // or interrupted run that has already consumed every bounded transient
    // attempt cannot be retried again through this lane.
    transientRetryBudgetSpent: failedRunRetryBudgetSpent,
    ownsPreparationRetry: failedPreparationOwnsBoundedRetry,
  });
  const runDispatch = createRunDispatch(db);
  const {
    scheduleBoundedRetryForRun,
    timerClaimWasFirstHeartbeat,
    scheduleInteractionContinuationInfrastructureRetryIfEligible,
    findSharedWorkspaceHolder,
    findExecutionWorkspaceHolder,
    finalizeAiConnectionBusyDeferral,
    finalizeWorkspaceBusyDeferral,
    finalizeWorkspaceSourceLockWait,
    finalizeAgentDirectoryBusyDeferral,
    promoteDueScheduledRetries,
    nextScheduledRetryAt,
    retryScheduledRetryNow,
    scheduleBoundedRetry,
  } = createHeartbeatRetries(db, {
    appendRunEvent,
    escalatePlanApprovalResumeFailureNeedsAttention,
    getAgentInvokability,
    runDispatch,
    resolveSessionBeforeForWakeup,
    resolveResponsibleUserIdForRunContext,
    recordPlanApprovalResumeFailureRetry,
    setRunStatusIfRunning,
    setRunStatusFromLive,
    setWakeupStatus,
    getRun,
    getAgent,
    releaseIssueExecutionAndPromote,
    finalizeAgentStatus,
    getWorktreeExecutionCutoff,
    applyRunDispatchPostCommitEffects,
  });

  const {
    registerResidualRecoveryWork: registerResidualRecoveryOwner,
    sweepPendingCleanupLeases,
    markNativeOwnershipUnverified,
    prepareHotRestartShutdown,
    reconcileHotRestartAdoption,
    recoverNativeRunsAfterRestart,
    recoverActiveExecutions,
    reapOrphanedRuns,
    sweepOrphanedActiveLeases,
    drainRunningRunsForShutdown,
    handOffNativeRunsForShutdown,
    registerScheduledRetryCancellationWork,
    registerRetainedNativeSessionCleanupWork,
    registerNativeWorkspaceFinalizationWork,
    registerNativeEnvironmentSettlementWork,
  } = createHeartbeatRecovery(db, {
    pluginWorkerManager,
    enterShutdown: () => { shutdownInProgress = true; },
    scheduleBoundedRetryForRun,
    appendRunEvent,
    environmentRuntime,
    scheduleNativeSessionResumeDispatch,
    getRun,
    getRunWorkspaceSettlement,
    executeRun,
    activeRunExecutionPromises,
    cancelHeartbeatNativeRun,
    terminateHeartbeatRunProcess,
    setRunStatusIfRunning,
    mergeRunStopMetadataForAgent,
    setWakeupStatus,
    classifyAndPersistRunLiveness,
    releaseEnvironmentLeasesForRun,
    releaseIssueExecutionAndPromote,
    finalizeAgentStatus,
    timerClaimWasFirstHeartbeat,
    environmentsSvc,
    acknowledgeRemoteStop,
    resumeRemoteStopComments,
    setRunStatusFromLive,
    instructionCopies,
    dispatchPendingNativeStatusWakeups,
    runtimeEnv,
    cancelRunInternal,
    activeRunExecutions,
    setRunStatus,
    getAgent,
    scheduleInteractionContinuationInfrastructureRetryIfEligible,
    startNextQueuedRunForAgent,
  });

  // Applies the post-commit effects a run-dispatch operation returns, on a
  // best-effort basis, exactly as this service publishes them for every
  // other run write. A publish failure never rolls back the write that
  // already committed.
  function applyRunDispatchPostCommitEffects(effects: PostCommitEffect[]) {
    for (const effect of effects) {
      if (effect.kind === "run_queued") {
        publishLiveEvent({
          companyId: effect.companyId,
          type: "heartbeat.run.queued",
          payload: {
            runId: effect.runId,
            agentId: effect.agentId,
            invocationSource: effect.invocationSource,
            triggerDetail: effect.triggerDetail,
            wakeupRequestId: effect.wakeupRequestId,
          },
        });
      } else {
        publishLiveEvent({
          companyId: effect.companyId,
          type: "heartbeat.run.status",
          payload: buildHeartbeatRunStatusLiveEventPayload({
            id: effect.runId,
            agentId: effect.agentId,
            status: effect.status,
            invocationSource: effect.invocationSource,
            triggerDetail: effect.triggerDetail,
            error: effect.error,
            errorCode: effect.errorCode,
            startedAt: effect.startedAt,
            finishedAt: effect.finishedAt,
            resultJson: effect.result,
            contextSnapshot: { source: effect.contextSource },
          }),
        });
        publishRunLifecyclePluginEventData(effect);
        if (
          isHeartbeatRunTerminalStatus(effect.status) &&
          effect.previousStatus !== effect.status
        ) {
          clearHeartbeatRunRuntimeStatus(effect.runId);
          void emitAgentTaskRunById(db, {
            runId: effect.runId,
            companyId: effect.companyId,
          });
        }
      }
    }
  }

  // The wake-queue module's plain snapshots hold only the fields the release
  // decision needs; escalation needs the full row, so this re-reads both by
  // id after the release transaction has committed. Returns null when either
  // row is gone, so both escalation adapters below skip the escalation call.
  async function loadStrandedEscalationRows(input: {
    issue: WakeQueueIssueSnapshot;
    latestRun: WakeQueueRunSnapshot;
  }) {
    const [issueRow] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId)));
    const [runRow] = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.latestRun.id), eq(heartbeatRuns.companyId, input.latestRun.companyId)));
    if (!issueRow || !runRow) return null;
    return { issueRow, runRow };
  }

  // Reproduces `adapters/postgres.ts`'s former `buildBlockedRecoveryNotice`
  // four-arm switch, now built once here from the full run row this file
  // already re-reads through `loadStrandedEscalationRows`.
  function buildStrandedRecoveryNoticeForKind(
    noticeKind: ReleaseRecoveryBlockedNoticeKind,
    input: { issueStatus: "todo" | "in_progress"; runRow: typeof heartbeatRuns.$inferSelect },
  ): {
    notice: StrandedRecoveryNoticeSeed;
    recoveryCause:
      | typeof WORKSPACE_VALIDATION_RECOVERY_CAUSE
      | typeof CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE
      | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE
      | undefined;
  } {
    if (noticeKind === "workspace_validation") {
      return { notice: buildWorkspaceValidationRecoveryNoticeSeed(), recoveryCause: WORKSPACE_VALIDATION_RECOVERY_CAUSE };
    }
    if (noticeKind === "configuration_incomplete") {
      const configurationIncomplete = parseObject(parseObject(input.runRow.resultJson).configurationIncomplete);
      return {
        notice: buildConfigurationIncompleteRecoveryNoticeSeed(
          Object.keys(configurationIncomplete).length > 0 ? configurationIncomplete : null,
        ),
        recoveryCause: CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE,
      };
    }
    if (noticeKind === "execution_review_participant") {
      return {
        notice: buildExecutionReviewParticipantRecoveryNoticeSeed(),
        recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE,
      };
    }
    return {
      notice: buildImmediateExecutionPathRecoveryNoticeSeed({
        status: input.issueStatus,
        workspaceProviderFailure: readWorkspaceProviderFailure(input.runRow.resultJson),
      }),
      recoveryCause: undefined,
    };
  }

  const wakeQueue = createWakeQueue(db, {
    resolveResponsibleUserId: async (input, reader) => {
      // `input.issue` is the wake-queue module's own transaction-scoped
      // snapshot; using it here, instead of re-reading the issue through
      // `getIssueExecutionContext`, keeps this read off a second connection
      // while the module's transaction is open, and keeps it seeing the
      // in-transaction issue status rather than a stale one.
      return resolveResponsibleUserIdForRunSeed({
        companyId: input.companyId,
        contextSnapshot: input.contextSnapshot,
        issueContext: input.issue,
        // The wake-queue module's port type widens `env` to `unknown` so its
        // application layer stays free of this file's routine env type; the
        // value always comes from this file's own getRoutineEnvForExecutionIssue.
        routineEnvContext: input.routineEnvContext as Awaited<
          ReturnType<typeof getRoutineEnvForExecutionIssue>
        >,
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        source: input.source as WakeupOptions["source"],
        triggerDetail: input.triggerDetail as WakeupOptions["triggerDetail"],
        existingRunResponsibleUserId: input.existingRunResponsibleUserId,
      }, reader);
    },
    getRoutineEnv: async (input, reader) => {
      // Same reason as `resolveResponsibleUserId` above: use the passed-in
      // transaction-scoped issue snapshot instead of reading the issue again.
      return getRoutineEnvForExecutionIssue(input.companyId, input.issue, reader);
    },
    resolveSessionBeforeForWakeup: async (input, reader) => {
      // Scoped to this port only, so a wake-queue agent id can never resolve
      // a session against another company's agent row. The shared `getAgent`
      // helper below has no company predicate, so this reads the agent
      // directly with the company named in its own `WHERE` clause.
      const agent = await reader
        .select()
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) return null;
      return resolveSessionBeforeForWakeup(agent, input.taskKey, reader);
    },
    // These four helpers stay in this file today; the wake-queue module
    // receives them here so it never imports this file, the service it is
    // extracted from.
    wakeAdmissionHelpers: {
      filterZombieCoalesceTarget,
      mergeCoalescedContextSnapshot,
      shouldDeferFollowupWakeForSameIssue,
      shouldQueueFollowupForRunningIssueWake,
    },
    recovery: {
      escalateStrandedAssignedIssue: async (input) => {
        const rows = await loadStrandedEscalationRows(input);
        if (!rows) return;
        const { notice, recoveryCause } = buildStrandedRecoveryNoticeForKind(input.noticeKind, {
          issueStatus: input.issue.status === "todo" ? "todo" : "in_progress",
          runRow: rows.runRow,
        });
        await recovery.escalateStrandedAssignedIssue({
          issue: rows.issueRow,
          previousStatus: input.previousStatus,
          latestRun: rows.runRow,
          notice,
          recoveryCause,
        });
      },
      escalateStrandedRecoveryIssueInPlace: async (input) => {
        const rows = await loadStrandedEscalationRows(input);
        if (!rows) return;
        await recovery.escalateStrandedRecoveryIssueInPlace({
          issue: rows.issueRow,
          previousStatus: input.previousStatus,
          latestRun: rows.runRow,
        });
      },
    },
  });

  const claimedRunPrefetchCache = createClaimedRunPrefetchCache();

  const heartbeatQueue = createHeartbeatQueue(db, {
    onClaimedRunPrefetch: (claimedRun, claimedAgent) => {
      claimedRunPrefetchCache.capture(claimedRun, claimedAgent);
    },
    canStartNewExternalBotWork: (agent, runId) => canStartNewExternalBotWork(db, agent, runId),
    applyWakeQueuePostCommitEffects,
    setRunStatusFromLive,
    setWakeupStatus,
    appendRunEvent,
    releaseIssueExecutionAndPromote,
    issuesSvc,
    options,
    publishRunLifecyclePluginEvent,
    finalizeAgentStatus,
    getAgent,
    cancelRunInternal,
    toAgentOrgRow,
    getAgentInvokability,
    budgets,
    activeRunExecutions,
    treeControlSvc,
    runDispatch,
    applyRunDispatchPostCommitEffects,
    resolveResponsibleUserIdForRun,
    getIssueExecutionContext,
    isHeartbeatRunTerminalStatus,
    liveRunExecutions,
    getSchedulingSuppression,
    // A newer server that already starts runs takes new run starts during a deploy overlap.
    isRunAdmissionClosed: () => shutdownInProgress || isProcessRunAdmissionClosed()
      || (options.runStartHandover ? options.runStartHandover.isYielding() : isYieldingRunStarts()),
    refreshRunAdmission: () => options.runStartHandover ? options.runStartHandover.refreshIfStale() : refreshRunStartYieldIfStale(),
    resumeExecutionWaitComments,
    getWorktreeExecutionCutoff,
    resumeQueuedCommentInterrupt,
    resumeSavedLegacyComments,
    cancelActiveForAgentInternal,
    listCompanyAgentOrgRows,
    executeRun,
    activeRunExecutionPromises,
    activeWakeupPromises,
    instanceSettings,
    getRun,
    sweepPendingCleanupLeases,
    resolveExplicitResumeSessionOverride,
    resolveSessionBeforeForWakeup,
    hasResolvablePriorSessionWorkspaceForWake,
    getRoutineEnvForExecutionIssue,
    resolveResponsibleUserIdForRunSeed,
    formatIssueIdentifierLink,
    wakeQueue,
    isSameTaskScope,
    runTaskKey,
    filterZombieCoalesceTarget,
  });

  const {
    releaseRunClaimedJustBeforeSuppression,
    claimQueuedRun,
    withChatControlRecoveryGate,
    trackWakeup,
    resumeQueuedRuns,
    parseHeartbeatPolicy,
    nextTimerHeartbeatAt,
    claimDueTimerHeartbeat,
  } = heartbeatQueue;

  // Earlier factories capture these callbacks before queue construction.
  function enqueueWakeup(...args: Parameters<typeof heartbeatQueue.enqueueWakeup>) {
    return heartbeatQueue.enqueueWakeup(...args);
  }

  function startNextQueuedRunForAgent(...args: Parameters<typeof heartbeatQueue.startNextQueuedRunForAgent>) {
    return heartbeatQueue.startNextQueuedRunForAgent(...args);
  }

  function dispatchPendingNativeStatusWakeups(...args: Parameters<typeof heartbeatQueue.dispatchPendingNativeStatusWakeups>) {
    return heartbeatQueue.dispatchPendingNativeStatusWakeups(...args);
  }

  function resumeQueuedRunsAfterDrain(...args: Parameters<typeof heartbeatQueue.resumeQueuedRunsAfterDrain>) {
    for (const pending of nativeRecoveryDeadlines.values()) {
      pending.rearm();
    }
    const promise = heartbeatQueue.resumeQueuedRunsAfterDrain(...args);
    activeWakeupPromises.add(promise);
    void promise.then(
      () => { activeWakeupPromises.delete(promise); },
      () => { activeWakeupPromises.delete(promise); },
    );
    return promise;
  }

  // Counted as a pending wake so drain and upgrade readiness see it in flight.
  function resumeFreshQueuedRunsAtStartup() {
    const promise = heartbeatQueue.resumeFreshQueuedRunsAtStartup();
    activeWakeupPromises.add(promise);
    void promise.then(
      () => { activeWakeupPromises.delete(promise); },
      () => { activeWakeupPromises.delete(promise); },
    );
    return promise;
  }

  ensureWorkspaceProvidersCacheHooks(db);
  const runLifecycle = createHeartbeatLifecycle(db, {
    issuesSvc,
    recovery,
    companySkills,
    getRunStatus,
    emitTerminalAgentTaskRun,
    getIssueExecutionContext,
    budgets,
    enqueueWakeup,
    getCurrentUserRedactionOptions,
    treeControlSvc,
    getAgentInvokability,
    resolveSessionBeforeForWakeup,
    resolveResponsibleUserIdForRunContext,
    ensureRuntimeState,
    budgetHooks,
  });

  const {
    persistRunProcessMetadata,
    recordCurrentHeartbeatRunRuntimeProgress,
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
    terminalizeRunOnLeaseRelease,
    clearDetachedRunWarning,
  } = runLifecycle;

  // Earlier factories capture these callbacks before lifecycle construction.
  function appendRunEvent(...args: Parameters<typeof runLifecycle.appendRunEvent>) {
    return runLifecycle.appendRunEvent(...args);
  }

  function appendRunEventBatch(...args: Parameters<typeof runLifecycle.appendRunEventBatch>) {
    return runLifecycle.appendRunEventBatch(...args);
  }

  function escalatePlanApprovalResumeFailureNeedsAttention(...args: Parameters<typeof runLifecycle.escalatePlanApprovalResumeFailureNeedsAttention>) {
    return runLifecycle.escalatePlanApprovalResumeFailureNeedsAttention(...args);
  }

  function recordPlanApprovalResumeFailureRetry(...args: Parameters<typeof runLifecycle.recordPlanApprovalResumeFailureRetry>) {
    return runLifecycle.recordPlanApprovalResumeFailureRetry(...args);
  }

  function setRunStatusIfRunning(...args: Parameters<typeof runLifecycle.setRunStatusIfRunning>) {
    return runLifecycle.setRunStatusIfRunning(...args);
  }

  function setWakeupStatus(...args: Parameters<typeof runLifecycle.setWakeupStatus>) {
    return runLifecycle.setWakeupStatus(...args);
  }

  function mergeRunStopMetadataForAgent(...args: Parameters<typeof runLifecycle.mergeRunStopMetadataForAgent>) {
    return runLifecycle.mergeRunStopMetadataForAgent(...args);
  }

  function classifyAndPersistRunLiveness(...args: Parameters<typeof runLifecycle.classifyAndPersistRunLiveness>) {
    return runLifecycle.classifyAndPersistRunLiveness(...args);
  }

  function setRunStatusFromLive(...args: Parameters<typeof runLifecycle.setRunStatusFromLive>) {
    return runLifecycle.setRunStatusFromLive(...args);
  }

  function setRunStatus(...args: Parameters<typeof runLifecycle.setRunStatus>) {
    return runLifecycle.setRunStatus(...args);
  }

  function publishRunLifecyclePluginEventData(...args: Parameters<typeof runLifecycle.publishRunLifecyclePluginEventData>) {
    return runLifecycle.publishRunLifecyclePluginEventData(...args);
  }

  function publishRunLifecyclePluginEvent(...args: Parameters<typeof runLifecycle.publishRunLifecyclePluginEvent>) {
    return runLifecycle.publishRunLifecyclePluginEvent(...args);
  }

  const runControl = createHeartbeatRunControl(db, {
    scheduleBoundedRetry,
    verifyStartupCleanup: async run => {
      await verifyNativeStartupCleanup(db, run, () => envOrchestrator.releaseForRun({
        heartbeatRunId: run.id, companyId: run.companyId, agentId: run.agentId, status: "expired",
        cancelActiveWork: true, providerResourceDisposition: "destroy",
      }));
      const marker = readNativeStartupCleanup(run)!;
      await pluginWorkerManager?.retireStartup?.(marker.contextId);
    },
    getRun,
    getRunCleanupState,
    getRunExecutionWait,
    options,
    envOrchestrator,
    activeRunExecutions,
    enqueueWakeup,
    getAgent,
    sweepPendingCleanupLeases,
    getSchedulingSuppression,
    wakeQueue,
    applyWakeQueuePostCommitEffects,
    processRunCancellationSettlements,
    mergeRunStopMetadataForAgent,
    setRunStatusFromLive,
    failedProcessRunCancellations,
    setWakeupStatus,
    appendRunEvent,
    finalizeAgentStatus,
    timerClaimWasFirstHeartbeat,
    startNextQueuedRunForAgent,
    setRunStatus,
  });

  const {
    cancelInvocationsForAgentsInternal,
  } = runControl;

  // Earlier factories capture these callbacks before run-control construction.
  function cancelBudgetScopeWork(...args: Parameters<typeof runControl.cancelBudgetScopeWork>) {
    return runControl.cancelBudgetScopeWork(...args);
  }

  function releaseIssueExecutionAndPromote(...args: Parameters<typeof runControl.releaseIssueExecutionAndPromote>) {
    return runControl.releaseIssueExecutionAndPromote(...args);
  }

  function releaseEnvironmentLeasesForRun(...args: Parameters<typeof runControl.releaseEnvironmentLeasesForRun>) {
    return runControl.releaseEnvironmentLeasesForRun(...args);
  }

  function acknowledgeRemoteStop(...args: Parameters<typeof runControl.acknowledgeRemoteStop>) {
    return runControl.acknowledgeRemoteStop(...args);
  }

  function resumeRemoteStopComments(...args: Parameters<typeof runControl.resumeRemoteStopComments>) {
    return runControl.resumeRemoteStopComments(...args);
  }
  // The interrupted-preparation ownership kind settles a hold, then replays the
  // preparation through this same resume path (bounded, uncharged retry).
  const resumeSettledRun = async ({ companyId, runId }: { companyId: string; runId: string }) => {
    const run = await getRun(runId);
    if (run && run.companyId === companyId) await resumeRemoteStopComments(run);
  };
  registerHeldPreparationResumer(resumeSettledRun);
  registerCompletedTurnCleanupResumer(resumeSettledRun);

  function cancelRunInternal(...args: Parameters<typeof runControl.cancelRunInternal>) {
    return runControl.cancelRunInternal(...args);
  }

  function resumeExecutionWaitComments(...args: Parameters<typeof runControl.resumeExecutionWaitComments>) {
    return runControl.resumeExecutionWaitComments(...args);
  }

  function resumeQueuedCommentInterrupt(...args: Parameters<typeof runControl.resumeQueuedCommentInterrupt>) {
    return runControl.resumeQueuedCommentInterrupt(...args);
  }

  function resumeSavedLegacyComments(...args: Parameters<typeof runControl.resumeSavedLegacyComments>) {
    return runControl.resumeSavedLegacyComments(...args);
  }

  function cancelActiveForAgentInternal(...args: Parameters<typeof runControl.cancelActiveForAgentInternal>) {
    return runControl.cancelActiveForAgentInternal(...args);
  }

  // Applies the post-commit effects a wake-queue release returns, exactly as
  // the original release function did before its writes moved into that
  // module: publish + dispatch a promoted or recovery run, log a reopened
  // issue's activity entry.
  async function applyWakeQueuePostCommitEffects(effects: WakeQueuePostCommitEffect[]) {
    for (const effect of effects) {
      if (effect.kind === "conversation_retry_requested") {
        const [source] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, effect.companyId), eq(heartbeatRuns.id, effect.runId),
        ));
        const agent = source ? await getAgent(source.agentId) : null;
        if (source && agent && agent.companyId === source.companyId) {
          const retry = await scheduleBoundedRetryForRun(source, agent, effect.reviewParticipant ? {
            retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
            wakeReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
          } : undefined);
          const issueId = readNonEmptyString(source.contextSnapshot?.issueId);
          if (retry.outcome !== "scheduled" && source.contextSnapshot?.explicitUserContinuation && issueId &&
              !adapterExecutionControls.has(source.id) && !(await getExecutionBlocker(db, source.companyId, issueId))) {
            // Cleanup has settled, so exhaustion or revoked/missing authority
            // must not retain a terminal claim. Do not request another retry.
            const settled = await wakeQueue.releaseIssueExecution({ companyId: source.companyId,
              runId: source.id, now: new Date(), suppressImmediateRecovery: true });
            await applyWakeQueuePostCommitEffects(settled.postCommitEffects);
          }
        }
      } else if (effect.kind === "run_queued") {
        publishLiveEvent({
          companyId: effect.run.companyId,
          type: "heartbeat.run.queued",
          payload: {
            runId: effect.run.id,
            agentId: effect.run.agentId,
            invocationSource: effect.run.invocationSource,
            triggerDetail: effect.run.triggerDetail,
            wakeupRequestId: effect.run.wakeupRequestId,
          },
        });
        await startNextQueuedRunForAgent(effect.run.agentId);
      } else {
        await logActivity(db, {
          companyId: effect.companyId,
          actorType: "system",
          actorId: "heartbeat",
          agentId: effect.agentId,
          runId: effect.runId,
          action: "issue.updated",
          entityType: "issue",
          entityId: effect.issueId,
          details: {
            status: "todo",
            reopened: true,
            reopenedFrom: effect.reopenedFrom,
            source: "deferred_comment_wake",
            identifier: effect.identifier,
          },
        });
      }
    }
  }

  const taskWatchdogs = taskWatchdogService(db, { enqueueWakeup });
  async function getAgentInvokability(
    agent: typeof agents.$inferSelect | null | undefined,
  ) {
    return evaluateAgentInvokabilityFromDb(db, agent);
  }

  const {
    triggerIssueMonitor,
    tickTimers,
    tickAgentTimers,
    nextAgentTimerAt,
    tickIssueMonitors,
    nextIssueMonitorAt,
    recoverActiveSessionGoals,
    recoverPendingSessionGoalActions,
  } = createHeartbeatScheduling(db, {
    issuesSvc,
    enqueueWakeup,
    getRun,
    getAgent,
    scheduleBoundedRetryForRun,
    getSchedulingSuppression,
    getWorktreeExecutionCutoff,
    toAgentOrgRow,
    groupAgentOrgRowsByCompany,
    parseHeartbeatPolicy,
    nextTimerHeartbeatAt,
    claimDueTimerHeartbeat,
  });

  const {
    resolveReusedGitWorkspaceAnchor,
    resolveWorkspaceForRun,
  } = createHeartbeatWorkspaceResolver(db);

  // Emits agent.task_run for a run write that just reached a terminal
  // status, unless the write only re-set a status the run already had (a
  // status-preserving patch, such as a livenessReason update on a run that
  // finished earlier). Only a genuine transition into a terminal status
  // emits. The emission runs in the background: it never blocks the
  // caller's remaining lifecycle work, because emitAgentTaskRun never
  // throws (it logs and swallows its own failures).
  function emitTerminalAgentTaskRun(
    updated: typeof heartbeatRuns.$inferSelect,
    before: typeof heartbeatRuns.$inferSelect | null,
    failureReport?: RunFailureReportOptions,
  ) {
    if (!isHeartbeatRunTerminalStatus(updated.status)) return;
    if (before?.status === updated.status) return;
    clearHeartbeatRunRuntimeStatus(updated.id);
    if (failureReport?.predecessorRetirementRetry !== "pending") {
      void emitAgentTaskRun(db, updated, before);
    }
    void reportRunFailure(db, updated, failureReport);
  }

  async function reconcileStrandedAssignedIssues(opts?: Parameters<typeof recovery.reconcileStrandedAssignedIssues>[0]) {
    return recovery.reconcileStrandedAssignedIssues({
      ...opts,
      issueCreatedAtGte: await getWorktreeExecutionCutoff(),
    });
  }

  async function sweepStaleIssueLocks(opts?: Parameters<typeof recovery.sweepStaleIssueLocks>[0]) {
    return recovery.sweepStaleIssueLocks(opts);
  }

  function issueIdFromRunContext(contextSnapshot: unknown) {
    const context = parseObject(contextSnapshot);
    return (
      readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId)
    );
  }

  function issueIdFromWakePayload(payload: unknown) {
    const parsed = parseObject(payload);
    const nestedContext = parseObject(parsed[DEFERRED_WAKE_CONTEXT_KEY]);
    return (
      readNonEmptyString(parsed.issueId) ??
      readNonEmptyString(nestedContext.issueId) ??
      readNonEmptyString(nestedContext.taskId)
    );
  }

  async function scanSilentActiveRuns(opts?: {
    now?: Date;
    companyId?: string;
  }) {
    return recovery.scanSilentActiveRuns({
      ...opts,
      issueCreatedAtGte: await getWorktreeExecutionCutoff(),
    });
  }

  async function reconcileTaskWatchdogs(opts?: Parameters<typeof taskWatchdogs.reconcileTaskWatchdogs>[0]) {
    return taskWatchdogs.reconcileTaskWatchdogs({
      ...opts,
      issueCreatedAtGte: await getWorktreeExecutionCutoff(),
    });
  }

  async function buildRunOutputSilence(
    run: Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "companyId"
      | "status"
      | "lastOutputAt"
      | "lastOutputSeq"
      | "lastOutputStream"
      | "processStartedAt"
      | "startedAt"
      | "createdAt"
    >,
    now = new Date(),
  ) {
    return recovery.buildRunOutputSilence(run, now);
  }

  async function buildRunOutputSilences(
    runs: ReadonlyArray<Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "companyId"
      | "status"
      | "lastOutputAt"
      | "lastOutputSeq"
      | "lastOutputStream"
      | "processStartedAt"
      | "startedAt"
      | "createdAt"
    >>,
    now = new Date(),
    options?: Parameters<typeof recovery.buildRunOutputSilences>[2],
  ) {
    return recovery.buildRunOutputSilences(runs, now, options);
  }

  async function reconcileResolvedDependencyWakes(opts?: Parameters<typeof recovery.reconcileResolvedDependencyWakeBackstop>[0]) {
    return recovery.reconcileResolvedDependencyWakeBackstop(opts);
  }

  // Await every background heartbeat execution that is currently in flight. A
  // draining run can, in its finally block, promote and dispatch the next queued
  // run for the same agent — that follow-up execution is registered in the set
  // before the parent promise settles, so we loop until the set is empty rather
  // than snapshotting once. Callers use this to guarantee no run is still
  // writing rows/events (graceful shutdown, deterministic test teardown).
  //
  // Await in-flight wakeup promises first. A wakeup resolves only after it
  // registers its run execution, so a wake that is still before run registration
  // is invisible to activeRunExecutionPromises alone. Awaiting the wakeup promise
  // closes that window: once it settles, any run it dispatched is already in
  // activeRunExecutionPromises, and the second await drains that run. A wakeup or
  // a run can add more entries as it settles, so loop until both sets are empty.
  async function drainActiveRunExecutions() {
    for (const timer of nativeSessionResumeDispatchTimers.values()) {
      clearTimeout(timer);
    }
    nativeSessionResumeDispatchTimers.clear();
    const resumeDispatchDue = () => [...nativeSessionResumeDispatchTimers.values()]
      .some((timer) => (nativeSessionResumeDispatchDueAt.get(timer) ?? Infinity) <= Date.now());
    for (;;) {
      if (
        activeWakeupPromises.size > 0 ||
        activeNativeResumeDispatches.size > 0 ||
        activeRunExecutionPromises.size > 0
      ) {
        await Promise.allSettled([...activeWakeupPromises]);
        await Promise.allSettled([...activeNativeResumeDispatches]);
        await Promise.all([...activeRunExecutionPromises]);
        continue;
      }
      // Work that settled during the drain can arm an immediate resume
      // dispatch. It is pending work: let it fire, then drain what it starts.
      if (!resumeDispatchDue()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  // Native ownership waits survive a temporary drain without adding a polling
  // loop. A process restart rediscovers the same deadlines from coordinator rows.
  function scheduleNativeSessionResumeDispatch(
    runId: string,
    nextAttemptAt: Date,
    mode?: "restart",
  ) {
    const pending = { rearm: () => scheduleNativeSessionResumeDispatch(runId, nextAttemptAt, mode) };
    nativeRecoveryDeadlines.set(runId, pending);
    const prior = nativeSessionResumeDispatchTimers.get(runId);
    if (prior) clearTimeout(prior);
    const delayMs = Math.max(0, nextAttemptAt.getTime() - Date.now());
    const timer = setTimeout(() => {
      if (nativeSessionResumeDispatchTimers.get(runId) !== timer) return;
      nativeSessionResumeDispatchTimers.delete(runId);
      const dispatchWork: Promise<void> = (async () => {
        if ((await getSchedulingSuppression()).suppressed) return;
        if (nativeRecoveryDeadlines.get(runId) !== pending) return;
        if (options.runStartHandover ? options.runStartHandover.isYielding() : isYieldingRunStarts()) {
          scheduleNativeSessionResumeDispatch(runId, new Date(Date.now() + RUN_START_YIELD_RECHECK_MS), mode);
          return;
        }
        nativeRecoveryDeadlines.delete(runId);
        if (mode === "restart") {
          await recoverNativeRunsAfterRestart(new Date(), [runId]);
          return;
        }
        await dispatchNativeSessionResumptions({
          db,
          runnerInstanceId:
            runtimeEnv.PAPERCLIP_INSTANCE_ID?.trim() || "paperclip-heartbeat",
          runIds: [runId],
          dispatch: (claim) => {
            const execution = executeRun(claim.runId, {
              nativeLeaseOwner: claim.leaseOwner,
              nativeResumeClaim: { leaseOwner: claim.leaseOwner, attempt: claim.attempt },
            }).catch((error) => {
              logger.error(
                { err: error, runId: claim.runId },
                "scheduled native session resume failed",
              );
            }).finally(() => settleUnstartedNativeSessionResume(db, claim));
            activeRunExecutionPromises.add(execution);
            void execution.finally(() =>
              activeRunExecutionPromises.delete(execution),
            );
          },
        });
      })().catch((error) => {
        if (!nativeRecoveryDeadlines.has(runId) || nativeRecoveryDeadlines.get(runId) === pending) {
          scheduleNativeSessionResumeDispatch(runId, new Date(Date.now() + 30_000), mode);
        }
        logger.error(
          { err: error, runId },
          "failed to dispatch scheduled native session resume",
        );
      });
      activeNativeResumeDispatches.add(dispatchWork);
      void dispatchWork.finally(() => activeNativeResumeDispatches.delete(dispatchWork));
    }, delayMs);
    timer.unref?.();
    nativeSessionResumeDispatchDueAt.set(timer, Date.now() + delayMs);
    nativeSessionResumeDispatchTimers.set(runId, timer);
  }

  const runCompletion = createHeartbeatRunCompletion(db, {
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
    processRunCancellationSettlements,
    failedProcessRunCancellations,
    pluginWorkerManager,
  });

  async function executeRun(
    runId: string,
    runOptions: {
      nativeLeaseOwner?: string;
      nativeResumeClaim?: { leaseOwner: string; attempt: number };
      nativeRestartRecovery?: NativeRestartRecoveryClaim;
      portablePreparationLeaseId?: string;
      onNativeExecutionLeaseAcquired?: () => Promise<void>;
    } = {},
  ) {
    return withRunExecutionTiming(runId, () => runInOwnStorageScope(() => executeRunAttempt(runId, runOptions)));
  }

  const { deferRunForProviderLimit } = createProviderLimitWait(db, {
    setRunStatusIfRunning,
    setWakeupStatus,
    appendRunEvent,
    scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote,
    finalizeAgentStatus,
    // A task that names its own environment may run there as a low-trust
    // review; only workspace preparation decides that, so dispatch checks then.
    sshAuthentication: async (agent, run) => {
      const issueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);
      const [task] = issueId ? await db.select({ settings: issues.executionWorkspaceSettings }).from(issues)
        .where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId))) : [];
      if (parseIssueExecutionWorkspaceSettings(task?.settings, { includeEnvironmentId: true })?.environmentId) return "undecided";
      return resolveSshAuthenticationBeforeRouting({
        agentDefaultEnvironmentId: agent.defaultEnvironmentId, lowTrustIssueEnvironmentId: null,
        environmentsSvc, instanceSettings,
      });
    },
    // A recorded, unfulfilled /swarm draws on the Antigravity CLI's own quota.
    providerQuotaScope: async (agent, run) => {
      const issueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);
      return issueId ? antigravitySwarmQuotaScope(db, { companyId: run.companyId, issueId, runId: run.id, agent, context: run.contextSnapshot }) : null;
    },
  });

  async function executeRunAttempt(
    runId: string,
    runOptions: { nativeLeaseOwner?: string; nativeResumeClaim?: { leaseOwner: string; attempt: number }; nativeRestartRecovery?: NativeRestartRecoveryClaim; portablePreparationLeaseId?: string;
      onNativeExecutionLeaseAcquired?: () => Promise<void> },
  ) {
    const attemptStartedAtMs = Date.now();
    if (options.onExecuteRunAttemptStart) {
      const directive = await options.onExecuteRunAttemptStart({
        runId,
        attemptStartedAtMs,
        holdAsActiveExecution: async (until) => {
          activeRunExecutions.add(runId);
          try {
            await until;
          } finally {
            activeRunExecutions.delete(runId);
          }
          return "stop_before_prepare";
        },
      });
      if (directive === "stop_before_prepare") return;
    }
    options.onRunAttemptStarted?.({ runId, attemptStartedAtMs });
    const timePreparation = createHeartbeatPreparationTiming(runId);
    let attestedQuestionResponseAtMs: number | null = null;
    let legacyAdapterEntered = false;
    let legacyLocalAdapterEntered = false;
    let legacyPreparationFailedBeforeDispatch = false;
    let persistUsageCaptureFailure: (() => Promise<void>) | undefined;
    let earlyWarmFingerprintPrefetch = null as WarmTurnEarlyFingerprintPrefetch | null;
    let earlyWarmAiAndAccessPrefetch = null as EarlyWarmAiAndAccessPrefetch<
      import("./environment-run-orchestrator.js").VerifiedEnvironmentAccessProof
    > | null;
    let warmPrestartedBudgetReservation = null as WarmPrestartedBudgetReservation | null;
    let earlyNativeSelectionReads = null as PrestartedHeartbeatNativeSelectionReads | null;
    let wave1InstanceSettingsPromise: ReturnType<typeof instanceSettings.get> | null = null;
    const initialAttempt = await loadInitialRunAttempt({
      db,
      runId,
      attemptStartedAtMs,
      nativeLeaseOwner: Boolean(runOptions.nativeLeaseOwner),
      nativeRestartRecovery: Boolean(runOptions.nativeRestartRecovery),
      prefetchCache: claimedRunPrefetchCache,
      getSchedulingSuppression,
      releaseSuppressedRun: async (suppressedRunId) => {
        try {
          await releaseRunClaimedJustBeforeSuppression(suppressedRunId);
        } catch (err) {
          logger.error(
            { err, runId: suppressedRunId },
            "failed to release run claimed just before task-drain suppression; the run row stays running, and the orphan reaper finalizes it and releases the issue lock on its next cycle",
          );
        }
      },
      getRun,
      timeInitialWave: (work) => timePreparation("agent_read", work),
      buildWarmWave1Loaders: createWarmAttemptWave1Loaders({
        db,
        runId,
        timeIssueContext: (work) => timePreparation("issue_context", work),
        timeRuntimeState: (work) => timePreparation("runtime_state", work),
        getIssueExecutionContext,
        ensureRuntimeState,
        getTaskSession,
        getEnvironmentById: (id) => environmentsSvc.getById(id),
        ensureLocalEnvironment: () => environmentsSvc.ensureLocalEnvironment(),
        loadInstanceSettings: () => instanceSettings.get(),
        onSettingsPrefetched: (promise) => {
          wave1InstanceSettingsPromise = promise;
        },
        onEarlyFingerprintPrefetch: (prefetch) => {
          earlyWarmFingerprintPrefetch = prefetch;
        },
        getEarlyFingerprintPrefetch: () => earlyWarmFingerprintPrefetch,
      }),
    });
    if (initialAttempt.status !== "ready") {
      await earlyWarmFingerprintPrefetch?.drain();
      return;
    }
    let run = initialAttempt.run;
    if (run.status !== "queued" && run.status !== "running") return;

    if (run.status === "queued") {
      const claimed = await claimQueuedRun(run);
      if (!claimed) {
        // claimQueuedRun can also leave the run queued when dependencies are unresolved.
        return;
      }
      run = claimed;
    }

    const admittedRun = run;
    recordRunHistory(runId, attemptClass(admittedRun, Boolean(runOptions.nativeRestartRecovery || runOptions.nativeResumeClaim)),
      () => readRunInputClass(db, admittedRun));

    const releaseInstructionCopy = createHeartbeatInstructionCopyRelease(run, instructionCopies, appendRunEvent);

    if (
      runOptions.nativeLeaseOwner &&
      run.runtimeMode === "native" &&
      runOptions.nativeRestartRecovery?.kind !== "reattach_existing_runner" &&
      runOptions.nativeRestartRecovery?.kind !== "reattach_remote_runner"
    ) {
      // A numeric PID or process-group ID is a liveness signal, never an
      // ownership capability: the OS may have recycled it after the service
      // restart. A still-active in-memory child handle is also insufficient to
      // authorize recovery to kill it. Any live or active-looking process
      // therefore blocks replacement recovery without receiving a signal.
      const tracked = runningProcesses.get(run.id);
      const trackedChildIsActive =
        !!tracked &&
        tracked.child.exitCode === null &&
        tracked.child.signalCode === null;
      const trackedPid = tracked?.child.pid ?? null;
      const trackedProcessGroupId = tracked?.processGroupId ?? null;
      const trackedPidAlive = trackedPid ? isProcessAlive(trackedPid) : false;
      const trackedProcessGroupAlive = trackedProcessGroupId
        ? isProcessGroupAlive(trackedProcessGroupId)
        : false;
      const persistedPidAlive =
        !!run.processPid && isProcessAlive(run.processPid);
      const persistedProcessGroupAlive =
        !!run.processGroupId && isProcessGroupAlive(run.processGroupId);
      if (
        trackedChildIsActive ||
        trackedPidAlive ||
        trackedProcessGroupAlive ||
        persistedPidAlive ||
        persistedProcessGroupAlive
      ) {
        await markNativeOwnershipUnverified(run, {
          reason: "live_process_identifier",
          processPidAlive: trackedPidAlive || persistedPidAlive,
          processGroupAlive:
            trackedProcessGroupAlive || persistedProcessGroupAlive,
        });
        throw new Error(NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE);
      }
      runningProcesses.delete(run.id);
      if (run.processPid || run.processGroupId || run.processStartedAt) {
        const cleared = await db.transaction(async tx => {
          const cleared = await tx
            .update(heartbeatRuns)
            .set({
              processPid: null,
              processGroupId: null,
              processStartedAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(heartbeatRuns.id, run.id),
                eq(heartbeatRuns.runtimeMode, "native"),
                run.processPid === null
                  ? isNull(heartbeatRuns.processPid)
                  : eq(heartbeatRuns.processPid, run.processPid),
                run.processGroupId === null
                  ? isNull(heartbeatRuns.processGroupId)
                  : eq(heartbeatRuns.processGroupId, run.processGroupId),
                run.processStartedAt === null
                  ? isNull(heartbeatRuns.processStartedAt)
                  : eq(heartbeatRuns.processStartedAt, run.processStartedAt),
              ),
            )
            .returning()
            .then((rows) => rows[0] ?? null);
          if (cleared) await recordNativeLocalProcessStopInTransaction(tx as unknown as Db, run);
          return cleared;
        });
        if (!cleared) {
          const current = await getRun(run.id);
          if (current) {
            await markNativeOwnershipUnverified(current, {
              reason: "live_process_identifier",
            });
          }
          throw new Error(NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE);
        }
        run = cleared;
      }
    }
    // A failed session close (this run's own, or a finished predecessor's) may
    // still hold this process's cleanup gate for the task. When its runner and
    // providers are proven stopped, retire it so admission is not refused.
    const cleanupGateIssueId = run.nativeIssueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null);
    if (cleanupGateIssueId) {
      const { retireStoppedSessionCleanupGates } = await import("./native-runtime/native-session-executor.js");
      await retireStoppedSessionCleanupGates(db, { companyId: run.companyId, issueId: cleanupGateIssueId,
        ...(run.runtimeMode === "native" ? { run } : {}) });
    }

    if (run.runtimeMode === "legacy" && run.controllerBootId &&
        run.controllerBootId !== legacyControllerBootId) return;
    activeRunExecutions.add(run.id);
    try {
      beginRunStartupStages({ id: run.id, companyId: run.companyId, agentId: run.agentId,
        issueId: run.issueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null),
        sessionIdBefore: run.sessionIdBefore, nativeSessionId: run.nativeSessionId, contextSnapshot: run.contextSnapshot });
    } catch (error) { logger.warn({ runId: run.id, error }, "Could not start run startup status"); }
    const executionControl = createAdapterExecutionControl();
    const unregisterPreparationAbort = registerPreparationAbortController(run.id, executionControl.controller);
    endStorageOutageWaitOn(executionControl.controller.signal);
    reportStorageOutageWaitsTo(createStorageWaitNotice({ run, appendRunEvent }));
    // This coarse scope also covers host finalization after the adapter returns.
    // Nested scopes refine the label without making any termination claim.
    executionControl.phases.enter("host_execution");
    const executionPhaseContext = { onExecutionPhase: executionControl.phases.enter };
    const controllerLease = watchLegacyControllerLease(db, run, executionControl.controller);
    let runScratch: HeartbeatRunScratch | null = null;
    let githubLauncherLocation:
      Parameters<typeof cleanupGitHubOperationLaunchers>[0] | null = null;
    let nativeSessionResumeScheduled = false;
    let restartClaimLapsed = false;
    // The executor detached for "the next controller" because its own lease
    // lapsed (for example after a stall), with no shutdown or hot-restart
    // handoff. The next controller is this process: recover the run here once
    // the executor has exited. A shutdown detach leaves it to the next server.
    let detachedWithoutHandoff = false;
    const shutdownHandedOff = watchShutdownHandoff(run.id);
    let nativeOwnershipHeld = false;
    let nativeStartupCleanupScheduled = false;
    let nativeStartupCleanupError: NativeStartupCleanupPendingError | undefined;
    const requestStartupCleanup = async (error: NativeStartupCleanupPendingError) => {
      nativeStartupCleanupError = error;
      try {
        nativeStartupCleanupScheduled = await requestNativeStartupCleanup(db, { companyId: run.companyId, agentId: run.agentId, runId: run.id,
          contextId: error.contextId, deadlineAtMs: error.deadlineAtMs, leaseOwner: error.leaseOwner,
          leaseId: error.leaseId, requiresPreparationStop: error.requiresPreparationStop });
      } catch (writeError) {
        scheduleNativeSessionResumeDispatch(run.id, new Date(Date.now() + 30_000), "restart");
        throw writeError;
      }
    };
    let instructionWorkingCopy: ReturnType<typeof createHeartbeatInstructionWorkingCopy> | null = null;
    let nativeDispatchStarted = false;
    // Set once the dispatch gate enters the adapter or native executor. Unlike
    // nativeDispatchStarted it also covers a gate that fails after entering.
    let dispatchGateEntered = false;
    const preparingNativeResume = () => !dispatchGateEntered && !nativeDispatchStarted &&
      (Boolean(runOptions.nativeResumeClaim) || runOptions.nativeRestartRecovery?.kind === "bootstrap_incomplete"
        || runOptions.nativeRestartRecovery?.kind === "resume_dead_runner");
    const nativeDispatchMayHaveStarted = () => nativeDispatchStarted || dispatchGateEntered || nativeOwnershipHeld
      || Boolean(runOptions.nativeRestartRecovery || runOptions.nativeLeaseOwner);
    const preparationHandedOff = () => shutdownHandedOff() && !legacyAdapterEntered && !nativeDispatchStarted;
    const leaveToNextController = async (error: unknown) => {
      if (!preparationHandedOff()) return false;
      nativeSessionResumeScheduled = true;
      const reason = error instanceof Error ? error.message : String(error);
      const errorCode = /^[a-z][a-z0-9_]{0,80}$/.test(reason) ? reason : null;
      logger.info({ runId: run.id, err: reason }, "run preparation stopped after a graceful shutdown handed the run to the next controller");
      await appendRunEvent(run, {
        eventType: "lifecycle",
        stream: "system",
        level: "info",
        message: "Run preparation stopped; a graceful shutdown handed the run to the next controller",
        payload: { disposition: "left_to_next_controller", errorCode, processPid: process.pid },
      }).catch(() => undefined);
      return true;
    };
    let nativeWorkspaceFinalizeScheduled = false;
    let taskSessionPublication: NativeTaskSessionPublicationContext | undefined;
    let nativeWorkspaceSync: Awaited<
      ReturnType<typeof prepareNativeWorkspaceSync>
    > = null;
    let requiredWorkspaceRestoreEvidence: Record<string, unknown> | null = null;
    let providerResourceDispositionForRun:
      ProviderResourceDisposition | undefined;
    const preserveNativeWorkspaceOnFailure = async () => {
      const failureRun = await getRun(run.id);
      if (failureRun?.runtimeMode === "native"
        && (parseObject(failureRun.runnerProfileJson?.nativeWorkspaceSync).state === "prepared"
          || parseObject(failureRun.runnerProfileJson?.remoteWorkspace).state === "prepared")) {
        if (!nativeRunHasNoWorkspaceAccess(failureRun)) providerResourceDispositionForRun = "stop_and_retain";
        try {
          await preserveNativeFailedWorkspace(db, failureRun, {
            allowPreterminal: true,
            restartRecovery: runOptions.nativeRestartRecovery,
            resumeClaim: runOptions.nativeResumeClaim,
          });
        } catch (recoveryError) {
          const busy = recoveryError instanceof NativeWorkspaceFinalizationBusyError;
          if (busy || runOptions.nativeResumeClaim) nativeOwnershipHeld = true;
          if (!busy) logger.error({ err: recoveryError, runId: run.id }, "failed to record retained native workspace recovery");
        }
      }
      return !nativeOwnershipHeld;
    };
    let nativeLifecycleTelemetryForRun:
      | {
          provider: string;
          harness: string;
          lifecycleMode: "per_turn" | "warm";
          sandboxResource:
            "keep_running" | "stop_and_reuse" | "destroy_after_turn";
        }
      | undefined;
    let managedAiRuntime: Awaited<ReturnType<typeof prepareManagedAiRuntime>> | undefined;
    let cloudTrialRuntimeCleanup: (() => Promise<void>) | undefined;
    let releaseActiveWave2Lock: (() => Promise<void>) | null = null;
    let deferredWorkspaceBackgroundPromises: Promise<unknown>[] = [];
    let providerTraceCapture: Awaited<
      ReturnType<typeof traceStore.prepare>
    > | null = null;
    let providerTraceFinalized = false;
    let readFailureReportSecrets: () => string[] = () => [];
    let identityRedactor = createAgentIdentityRedactor();
    let workspaceWaitWasIssueAssignee = false;

    try {
      const dispatchIssueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);
      const resumingAdmittedConversationTurn = !!runOptions.nativeLeaseOwner
        && typeof run.contextSnapshot?.conversationSessionGeneration === "number";
      const wave1 = initialAttempt.prefetchedWave1;
      const [loadedAgent, conversationIdentity] = await Promise.all([
        initialAttempt.prefetchedAgent
          ? Promise.resolve(initialAttempt.prefetchedAgent)
          : timePreparation("agent_read", () => retryIdempotentDatabaseOperation(() => getAgent(run.agentId))),
        initialAttempt.conversationIdentity !== undefined
          ? Promise.resolve(initialAttempt.conversationIdentity)
          : dispatchIssueId && !resumingAdmittedConversationTurn
            ? readIssueConversationIdentity(db, run.companyId, dispatchIssueId)
            : Promise.resolve(null),
      ]);
      if (!loadedAgent) {
        await earlyWarmFingerprintPrefetch?.drain();
        await setRunStatus(runId, "failed", {
          error: "Agent not found",
          errorCode: "agent_not_found",
          finishedAt: new Date(),
        });
        await setWakeupStatus(run.wakeupRequestId, "failed", {
          finishedAt: new Date(),
          error: "Agent not found",
        });
        const failedRun = await getRun(runId);
        if (failedRun) await releaseIssueExecutionAndPromote(failedRun);
        return;
      }
      let agent = loadedAgent;

      // The claimed adapter identity is immutable recovery evidence. Do not
      // execute a newly selected adapter under a previous adapter's claim.
      const selectedAdapter = claimedAdapterType(run);
      if (selectedAdapter && selectedAdapter !== agent.adapterType) {
        throw new Error("Agent adapter changed during startup; start a new turn with the updated agent.");
      }

      if (await deferRunForProviderLimit(run, agent, {
        resumingAdmittedRun: !!runOptions.nativeLeaseOwner,
        conversation: isConversation(conversationIdentity),
        preloadedHasLimitEvidence: wave1?.sidecar.hasProviderLimitEvidence,
      })) {
        await earlyWarmFingerprintPrefetch?.drain();
        return;
      }
      if (needsChatCompletionPreparation(run)) {
        run = await timePreparation("chat_completion", () => prepareChatCompletionTurn(db, run));
      }
      if (chatCompletionAlreadyReported(run)) {
        await earlyWarmFingerprintPrefetch?.drain();
        // An earlier reply in this conversation already reported each completion.
        await setRunStatus(run.id, "succeeded", { finishedAt: new Date(), resultJson: { chatCompletionAlreadyReported: true }, issueCommentStatus: "not_applicable" });
        await setWakeupStatus(run.wakeupRequestId, "completed", { finishedAt: new Date() });
        await releaseIssueExecutionAndPromote((await getRun(run.id))!, { suppressImmediateRecovery: true });
        await finalizeAgentStatus(agent.id, "succeeded");
        return;
      }

      ({ earlyWarmFingerprintPrefetch, earlyWarmAiAndAccessPrefetch } =
        startWave1EarlyWarmPrefetches({
          db,
          run,
          agent,
          existingFingerprintPrefetch: earlyWarmFingerprintPrefetch,
          wave1,
          adoptingLiveRunner: adoptsLiveRemoteRunner({
            run,
            restartRecovery: runOptions.nativeRestartRecovery,
            leaseOwner: runOptions.nativeLeaseOwner,
          }),
          pluginWorkerManager,
          resolveResponsibleUserId: (wave1RunContext) =>
            resolveResponsibleUserIdForRun({
              run,
              contextSnapshot: wave1RunContext,
              issueContext: wave1!.issueContext,
              routineEnvContext: null,
              preloadedWakeupRequest: wave1!.sidecar.wakeupRequest,
              preloadedWakeComments: wave1!.wakeComments,
            }),
          preverifyEnvironmentAccess: ({ environmentId, actingUserId }) =>
            envOrchestrator.preverifyEnvironmentAccess({
              companyId: agent.companyId,
              environmentId,
              agentId: agent.id,
              actingUserId,
            }),
          time: timePreparation,
        }));

      const { wave2, preparedConversation } = await maybeExecuteWarmAttemptWave2({
        db,
        run,
        agent,
        conversationIdentity,
        wave1,
        nativeRestartRecovery: Boolean(runOptions.nativeRestartRecovery),
        nativeLeaseOwner: Boolean(runOptions.nativeLeaseOwner),
        wave1InstanceSettingsPromise,
        instanceSettings,
        executionWorkspacesSvc,
        resolveResponsibleUserIdForRun,
        shouldAutoCheckoutIssueForWake,
        findExecutionWorkspaceHolder,
        timePreparation,
      });
      releaseActiveWave2Lock = async () => {
        const held = wave2?.prewarmedWorkspaceSourceLock ?? null;
        if (wave2) wave2.prewarmedWorkspaceSourceLock = null;
        if (held) await held.release().catch(() => {});
      };

      run = { ...run, contextSnapshot: preparedConversation.context };
      if (preparedConversation.reset) {
        await releaseActiveWave2Lock();
        await earlyWarmFingerprintPrefetch?.drain();
        const contextSnapshot = { ...preparedConversation.context, conversationReset: true };
        await setRunStatus(run.id, "succeeded", { finishedAt: new Date(), contextSnapshot, resultJson: { conversationReset: true }, issueCommentStatus: "not_applicable" });
        await setWakeupStatus(run.wakeupRequestId, "completed", { finishedAt: new Date() });
        const resetRun = (await getRun(run.id))!;
        await settleConversationTurn(db, resetRun);
        await appendRunEvent(resetRun, { eventType: "lifecycle", stream: "system", level: "info", message: "New conversation session" });
        await releaseIssueExecutionAndPromote(resetRun, { suppressImmediateRecovery: true });
        await finalizeAgentStatus(agent.id, "succeeded");
        return;
      }
      const context = parseObject(run.contextSnapshot);
      const hasChatFailedRunRetryKey = Object.hasOwn(context, "chatFailedRunRetry");
      const providerTraceRequested =
        parseObject(context.debug).providerTrace === "raw";
      const taskKey = deriveTaskKeyWithHeartbeatFallback(context, null);
      const sessionCodec = getAdapterSessionCodec(agent.adapterType);
      const issueId = readNonEmptyString(context.issueId);
      const runWorkspaceAndContextWave = () =>
        settleWorkspaceAndContextWave({
          loadWorkspaceSelection: () =>
            timePreparation("workspace_selection", async () => {
              const { readiness, selectionChanged } = await runTaskWorkspaceSelectionAtAdmission({
                db,
                companyId: agent.companyId,
                issueId,
                processLossRetryCount: run.processLossRetryCount,
                canApplyWorkspaceSelection: Boolean(
                  issueId &&
                  canApplyTaskWorkspaceSelectionAtAdmission({
                    admittedInput: parseObject(run.runnerProfileJson).nativeExecutionInput,
                    restarting: Boolean(runOptions.nativeRestartRecovery),
                    hasLeaseOwner: Boolean(runOptions.nativeLeaseOwner),
                    nativeReview: Boolean(readNativeReviewAssignmentContext(context)),
                  }),
                ),
                readReadiness: () =>
                  wave2 &&
                  wave1 &&
                  issueId === wave1.hintedIssueId &&
                  !wave1.sidecar.hasExplicitFreshRecoveryAction &&
                  run.runnerProfileJson?.nativeExecutionInput === undefined &&
                  !context.freshContinuationIsolation &&
                  !context.explicitUserContinuation &&
                  typeof context.taskRetryRequestId !== "string"
                    ? Promise.resolve(null)
                    : readFreshWorkspaceReadiness(db, run),
                applyPendingSelection: () =>
                  executionWorkspacesSvc.applyPendingTaskWorkspaceSelection({
                    companyId: agent.companyId,
                    issueId: issueId!,
                    runId: run.id,
                    actor: { type: "agent", agentId: agent.id, companyId: agent.companyId, source: "agent_key" },
                  }),
                releaseAncestorBinding: () =>
                  executionWorkspacesSvc.releaseAncestorWorkspaceBindingAtAdmission({
                    companyId: agent.companyId,
                    issueId: issueId!,
                    runId: run.id,
                  }),
                reconcileStaleProjectWorkspace: () =>
                  executionWorkspacesSvc.reconcileStaleProjectWorkspaceAtAdmission({
                    companyId: agent.companyId,
                    issueId: issueId!,
                    runId: run.id,
                  }),
                ...(wave2 && wave1 && issueId === wave1.hintedIssueId
                  ? { preloadedIssueProbe: wave1.issueContext }
                  : {}),
              });
              if (selectionChanged) {
                delete context.resumeSessionParams;
                delete context.resumeSessionDisplayId;
                context.workspaceSelectionChanged = true;
              }
              return readiness;
            }),
          loadIssueContext: () =>
            wave2 && wave1 && issueId === wave1.hintedIssueId && !context.workspaceSelectionChanged
              ? Promise.resolve(
                  wave2.adoptedIssue && wave1.issueContext
                    ? mergeCheckedOutIssueIntoExecutionContext(wave1.issueContext, wave2.adoptedIssue)
                    : wave2.adoptedCheckout && wave1.issueContext
                      ? {
                          ...wave1.issueContext,
                          status: "in_progress" as const,
                          conversationState: "active" as const,
                          checkoutRunId: run.id,
                          executionRunId: run.id,
                        }
                      : wave1.issueContext,
                )
              : issueId
                ? timePreparation("issue_context", () => getIssueExecutionContext(agent.companyId, issueId))
                : Promise.resolve(null),
          loadDependencyReadiness: () =>
            issueId
              ? timePreparation("dependency_readiness", () =>
                  wave2 && wave1 && issueId === wave1.hintedIssueId && !wave1.sidecar.hasDependencyCandidates
                    ? Promise.resolve({
                        issueId,
                        blockerIssueIds: [],
                        unresolvedBlockerIssueIds: [],
                        pendingFinalizeBlockerIssueIds: [],
                        unresolvedBlockerCount: 0,
                        allBlockersDone: true,
                        isDependencyReady: true,
                      })
                    : issuesSvc.listDependencyReadiness(agent.companyId, [issueId]).then((rows) => rows.get(issueId) ?? null),
                )
              : Promise.resolve(null),
          loadExperimentalSettings: () =>
            timePreparation("instance_settings", () =>
              wave2
                ? Promise.resolve(wave2.resolvedInstanceSettings.experimental)
                : instanceSettings.getExperimental(),
            ),
          loadTaskSession: () =>
            wave2 && wave1 && taskKey === wave1.hintedTaskKey
              ? Promise.resolve(wave1.taskSession)
              : taskKey
                ? getTaskSession(agent.companyId, agent.id, agent.adapterType, taskKey)
                : Promise.resolve(null),
          shouldRefetchIssueContext: () => Boolean(issueId && context.workspaceSelectionChanged === true),
        });
      const canOverlapRuntimeAndWorkspaceWave =
        !hasChatFailedRunRetryKey &&
        initialAttempt.wakeupActionIsFailedRunRetry === false &&
        !providerTraceRequested;
      let runtime: Awaited<ReturnType<typeof ensureRuntimeState>>;
      let wakeupActionIsFailedRunRetry: boolean;
      let prefetchedWorkspaceWave: Awaited<ReturnType<typeof runWorkspaceAndContextWave>> | undefined;
      if (wave2 && wave1) {
        delete context[PAPERCLIP_EXTERNAL_CHAT_EXECUTION_BOUND_KEY];
        delete context[EXTERNAL_CHAT_QUESTION_RESPONSE_KEY];
        runtime = wave1.runtimeState;
        wakeupActionIsFailedRunRetry = false;
        prefetchedWorkspaceWave = await runWorkspaceAndContextWave();
        if (context.workspaceSelectionChanged) {
          wave2.hasBoundWorkspace = false;
          wave2.boundWorkspace = null;
          wave2.projectContextLoaded = false;
          await releaseActiveWave2Lock();
        }
      } else if (canOverlapRuntimeAndWorkspaceWave) {
        delete context[PAPERCLIP_EXTERNAL_CHAT_EXECUTION_BOUND_KEY];
        delete context[EXTERNAL_CHAT_QUESTION_RESPONSE_KEY];
        const [runtimeResult, workspaceWaveResult] = await Promise.allSettled([
          (async () => {
            const loadedRuntime = await timePreparation("runtime_state", () => ensureRuntimeState(agent));
            if (loadedRuntime.sessionId && await runContentDeleted(db, agent.companyId, loadedRuntime.lastRunId)) {
              loadedRuntime.sessionId = null;
            }
            return loadedRuntime;
          })(),
          runWorkspaceAndContextWave(),
        ]);
        if (runtimeResult.status === "rejected") throw runtimeResult.reason;
        if (workspaceWaveResult.status === "rejected") throw workspaceWaveResult.reason;
        runtime = runtimeResult.value;
        wakeupActionIsFailedRunRetry = false;
        prefetchedWorkspaceWave = workspaceWaveResult.value;
      } else {
        const [loadedRuntime, loadedWakeupActionIsFailedRunRetry] = await Promise.all([
          timePreparation("runtime_state", () => ensureRuntimeState(agent)),
          initialAttempt.wakeupActionIsFailedRunRetry !== undefined && !hasChatFailedRunRetryKey
            ? Promise.resolve(initialAttempt.wakeupActionIsFailedRunRetry)
            : !hasChatFailedRunRetryKey
              ? readWakeupActionIsFailedRunRetry(db, run.wakeupRequestId)
              : Promise.resolve(false),
        ]);
        runtime = loadedRuntime;
        wakeupActionIsFailedRunRetry = loadedWakeupActionIsFailedRunRetry;
        if (runtime.sessionId && await runContentDeleted(db, agent.companyId, runtime.lastRunId)) runtime.sessionId = null;
      }
      const needsFailedChatRetryAuthorization =
        hasChatFailedRunRetryKey || wakeupActionIsFailedRunRetry;
      // Workspace recovery can restart the failed run's sandbox to save its
      // files while this replay prepares. Wait for that stop to settle; the
      // retry authority still decides each attempt.
      const authorizeFailedChatRetryExecution = (stage?: "dispatching") => {
        if (!needsFailedChatRetryAuthorization) {
          if (stage === "dispatching") {
            return (async () => {
              executionControl.controller.signal.throwIfAborted();
              await controllerLease.assertOwned(stage);
              return false;
            })();
          }
          return Promise.resolve(false);
        }
        return awaitFailedChatRetrySourceStop(db, {
          companyId: run.companyId,
          sourceRunId: hasChatFailedRunRetryKey ? readNonEmptyString(context.retryOfRunId) : null,
          signal: executionControl.controller.signal,
          onWait: () => appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
            message: "Waiting for the failed run's sandbox to stop before repeating the chat request" }),
        }, () => retryChatControlAdmission(async () => {
          executionControl.controller.signal.throwIfAborted();
          await controllerLease.assertOwned(stage);
          return db.transaction((tx) =>
            authorizeFailedChatRunRetryWake(db, tx as unknown as Db, {
              phase: "execution",
              wakeupRequestId: run.wakeupRequestId,
              companyId: run.companyId,
              agentId: run.agentId,
              issueId: readNonEmptyString(context.issueId),
              runId: run.id,
              contextSnapshot: context,
            }));
        }));
      };
      const isFailedChatRunRetry = await timePreparation("chat_retry_admission", () =>
        authorizeFailedChatRetryExecution(),
      );
      // Never adopt a chat-execution attestation supplied in a wake payload.
      // Reviewed chat turns rebuild it from the current durable owner below.
      delete context[PAPERCLIP_EXTERNAL_CHAT_EXECUTION_BOUND_KEY];
      delete context[EXTERNAL_CHAT_QUESTION_RESPONSE_KEY];
      if (providerTraceRequested) {
        if (context.providerTraceRequestSource === "agent_debug_setting") {
          try {
            await logActivity(db, {
              companyId: run.companyId,
              actorType: "system",
              actorId: "system",
              agentId: run.agentId,
              runId: run.id,
              action: "provider_trace.capture_requested",
              entityType: "heartbeat_run",
              entityId: run.id,
              details: {
                mode: "raw",
                source: "agent_debug_setting",
                retentionHours: 24,
                maxBytes: 64 * 1024 * 1024,
              },
            });
          } catch (error) {
            logger.warn(
              { error, runId: run.id },
              "provider trace capture audit could not be recorded",
            );
          }
        }
        try {
          providerTraceCapture = await traceStore.prepare({
            assertWriterAuthority: createRunLogWriterAuthority(db, run, runOptions.nativeLeaseOwner),
            runId: run.id,
            companyId: run.companyId,
            provider:
              readNonEmptyString(parseObject(agent.adapterConfig).provider) ??
              agent.adapterType,
            requestedBy:
              readNonEmptyString(context.providerTraceRequestedBy) ??
              "local-admin",
          });
        } catch (error) {
          logger.warn(
            { error, runId: run.id },
            "provider trace sidecar could not be prepared",
          );
        }
      }
      let { freshWorkspace, issueContext, issueDependencyReadiness, experimentalInstanceSettings, taskSession } =
        prefetchedWorkspaceWave ?? await runWorkspaceAndContextWave();
      // A verified human answer on a task with open blockers is a bounded turn
      // without checkout. A blocked task keeps that turn even if its last
      // blocker finished during preparation. An active task (for example one
      // waiting in review) checks out normally once its blockers are resolved;
      // while they are open, checkout would refuse the answer with a 422.
      const dependencyResponse = issueId && (issueContext?.status === "blocked"
          || issueDependencyReadiness?.isDependencyReady === false)
        && context.dependencyBlockedInteraction === true
        && await isVerifiedDependencyInteractionResponse(db, { companyId: agent.companyId,
          issueId, agentId: agent.id, context });
      if (
        issueId &&
        issueContext &&
        !dependencyResponse &&
        isResolvedInteractionContinuationWakeContext(context)
      ) {
        let checkedOutIssue: Awaited<ReturnType<typeof issuesSvc.checkout>> | null = null;
        try {
          // Claim the issue under the same active-status predicate used by the
          // queued-run staleness gate. This is the final atomic guard before
          // dispatch: an operator parking the issue after claim but before this
          // checkout must not be overwritten by the continuation. A todo task
          // that has never started has nothing parked, so it may start here.
          const issueStatus = issueContext.status;
          checkedOutIssue = await timePreparation("issue_checkout", async () => {
            const startsUnstartedTask = issueStatus === "todo" &&
              await isUnstartedTaskQuestionAnswer(db, { companyId: agent.companyId, issueId, interactionId: context.interactionId });
            const blockedState = issueStatus === "blocked"
              ? await agentBlockingQuestionState(db, { companyId: agent.companyId, issueId, agentId: agent.id, context })
              : null;
            return issuesSvc.checkout(
              issueId,
              agent.id,
              [...resolvedInteractionCheckoutExpectedStatuses(), ...(startsUnstartedTask ? ["todo"] : []),
                ...(blockedState ? ["blocked"] : [])],
              run.id,
              blockedState
                ? { blockedState, companyId: agent.companyId, includeLabels: false }
                : { companyId: agent.companyId, includeLabels: false },
            );
          });
          context[PAPERCLIP_HARNESS_CHECKOUT_KEY] = true;
        } catch (error) {
          if (!isCheckoutConflictError(error)) throw error;
          const staleness = await runDispatch.cancelStaleQueuedRun({
            runId: run.id,
            companyId: run.companyId,
            expectedStatus: "running",
          });
          if (staleness.outcome === "cancelled") {
            applyRunDispatchPostCommitEffects(staleness.postCommitEffects);
            return;
          }
          throw error;
        }
        issueContext = checkedOutIssue
          ? mergeCheckedOutIssueIntoExecutionContext(issueContext, checkedOutIssue)
          : await timePreparation("issue_context", () => getIssueExecutionContext(agent.companyId, issueId));
      }
      const providerApiPlacement = resolveProviderApiPlacement({ run, agent });
      const externalProvider = heartbeatExternalProvider({ run, agent }) ?? providerApiPlacement?.provider;
      const contextProjectId = readNonEmptyString(context.projectId);
      const loadProjectContext = async (projectId: string | null | undefined) => {
        if (!projectId) return null;
        if (wave2?.projectContextLoaded && wave2.projectContextValue?.id === projectId) {
          return wave2.projectContextValue;
        }
        if (wave2?.workspaceProjectContextValue?.id === projectId) {
          return wave2.workspaceProjectContextValue;
        }
        return timePreparation("project_context", () => retryIdempotentDatabaseOperation(() => db
            .select({
              id: projects.id,
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
              hasWorkspace: exists(
                db.select({ id: projectWorkspaces.id })
                  .from(projectWorkspaces)
                  .where(and(
                    eq(projectWorkspaces.projectId, projects.id),
                    eq(projectWorkspaces.companyId, agent.companyId),
                    sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
                      or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
                  )),
              ).mapWith(Boolean),
              hasGitSource: exists(db.select({ id: projectWorkspaces.id }).from(projectWorkspaces)
                .where(and(eq(projectWorkspaces.projectId, projects.id), eq(projectWorkspaces.companyId, agent.companyId),
                  sql`nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null`))).mapWith(Boolean),
              env: projects.env,
              updatedAt: projects.updatedAt,
            })
            .from(projects)
            .where(
              and(
                eq(projects.id, projectId),
                eq(projects.companyId, agent.companyId),
              ),
            )
            .then((rows) => rows[0] ?? null)));
      };
      const savedRouterInput = parseObject(parseObject(run.runnerProfileJson).nativeExecutionInput);
      const routerHasPersistedInput = Object.keys(savedRouterInput).length > 0;
      const resolveEarlySshAuthCached = (lowTrustIssueEnvironmentId: string | null) =>
        resolveEarlySshAuthWithWave1({
          agentDefaultEnvironmentId: agent.defaultEnvironmentId,
          lowTrustIssueEnvironmentId,
          wave1,
          wave2,
          environmentsSvc,
          instanceSettings,
        });
      const readPostCheckoutWorkspaceScope = (scope: {
        taskProjectId: string | null;
        executionWorkspaceId: string | null | undefined;
        projectWorkspaceId: string | null | undefined;
      }) =>
        loadPostCheckoutWorkspaceReads({
          db,
          companyId: agent.companyId,
          issueId,
          externalProvider,
          scope,
          timeWorkspaceContext: (work) => timePreparation("workspace_context", work),
          getStoredExecutionWorkspace: (companyId, id) => executionWorkspacesSvc.getStoredById(companyId, id),
          loadProjectContext,
          hasPreloadedWorkspaceSelection: Boolean(issueContext && issueContext.id === issueId),
          preloadedWorkspaceSelection: issueContext?.workspaceSelection,
          preloadedBoundWorkspacePromise:
            wave2?.hasBoundWorkspace && wave2.boundWorkspace?.id === scope.executionWorkspaceId
              ? Promise.resolve(wave2.boundWorkspace)
              : wave2?.hasBoundWorkspace && wave2.boundWorkspace === null && scope.executionWorkspaceId === wave1?.issueContext?.executionWorkspaceId
                ? Promise.resolve(null)
                : undefined,
          preloadedProjectContextPromise:
            wave2?.projectContextLoaded &&
            ((scope.taskProjectId === null && wave2.projectContextValue === null) ||
              (scope.taskProjectId !== null && wave2.projectContextValue?.id === scope.taskProjectId))
              ? Promise.resolve(wave2.projectContextValue)
              : undefined,
        });
      let checkoutOverlappedPrefetch: ReturnType<typeof startReadOnlyPostCheckoutPrefetch<
        Awaited<ReturnType<typeof getRoutineEnvForExecutionIssue>>,
        Awaited<ReturnType<typeof readPostCheckoutWorkspaceScope>>,
        Awaited<ReturnType<typeof resolveSshAuthenticationBeforeRouting>>
      >> | null = null;
      // Overlap read-only warm-turn fingerprint validation + local skill-bundle
      // stat checks with `issue_checkout` -> `run_identity` -> `task_context`.
      // Zero DB work when no fresh candidate exists or when the effective
      // environment is inherited (not yet known before `selectHeartbeatEnvironment`);
      // consumers verify exact key/environment match and fall back fail-closed.
      if (!earlyWarmFingerprintPrefetch && issueId && issueContext && issueContext.workMode !== "skill_test") {
        const earlyTaskEnvId =
          parseIssueExecutionWorkspaceSettings(issueContext.executionWorkspaceSettings, {
            includeEnvironmentId: true,
          })?.environmentId ?? null;
        const earlySelectedEnvironmentId = earlyTaskEnvId ?? agent.defaultEnvironmentId ?? undefined;
        const earlyDerivedCommentId = deriveCommentId(context);
        const earlyWakeCommentIds = [
          ...new Set([
            ...extractWakeCommentIds(context),
            ...(earlyDerivedCommentId ? [earlyDerivedCommentId] : []),
          ]),
        ];
        earlyWarmFingerprintPrefetch = defaultWarmTurnPrepareCache.startEarlyFingerprintPrefetch(db, {
          key: { companyId: agent.companyId, agentId: agent.id, issueId },
          selectedEnvironmentId: earlySelectedEnvironmentId,
          wakeCommentIds: earlyWakeCommentIds,
        });
      }
      const alreadyAdoptedCheckoutInWave2 =
        Boolean(wave2?.adoptedCheckout || wave2?.adoptedIssue) && !context.workspaceSelectionChanged;
      if (alreadyAdoptedCheckoutInWave2) {
        context[PAPERCLIP_HARNESS_CHECKOUT_KEY] = true;
      }
      if (
        !alreadyAdoptedCheckoutInWave2 &&
        issueId &&
        issueContext &&
        !isResolvedInteractionContinuationWakeContext(context) &&
        shouldAutoCheckoutIssueForWake({
          contextSnapshot: context,
          issueStatus: issueContext.status,
          issueAssigneeAgentId: issueContext.assigneeAgentId,
          issueExecutionState: issueContext.executionState,
          isDependencyReady:
            issueDependencyReadiness?.isDependencyReady ?? true,
          agentId: agent.id,
        })
      ) {
        const prefetchScope = {
          taskProjectId: issueContext.projectId,
          executionWorkspaceId: issueContext.executionWorkspaceId,
          projectWorkspaceId: issueContext.projectWorkspaceId,
          taskEnvironmentId:
            parseIssueExecutionWorkspaceSettings(issueContext.executionWorkspaceSettings, {
              includeEnvironmentId: true,
            })?.environmentId ?? null,
        };
        const sourceIssueForPrefetch = issueContext;
        checkoutOverlappedPrefetch = startReadOnlyPostCheckoutPrefetch({
          scope: prefetchScope,
          loadRoutineEnv: () =>
            timePreparation("routine_environment", () =>
              retryIdempotentDatabaseOperation(() => getRoutineEnvForExecutionIssue(agent.companyId, sourceIssueForPrefetch)),
            ),
          loadWorkspaceReads: () => readPostCheckoutWorkspaceScope(prefetchScope),
          loadEarlySshAuth:
            !routerHasPersistedInput && !prefetchScope.taskEnvironmentId
              ? () =>
                  retryIdempotentDatabaseOperation(() => resolveSshAuthenticationBeforeRouting({
                    agentDefaultEnvironmentId: agent.defaultEnvironmentId,
                    lowTrustIssueEnvironmentId: null,
                    environmentsSvc,
                    instanceSettings,
                  }))
              : undefined,
        });
        let checkedOutIssue: Awaited<ReturnType<typeof issuesSvc.checkout>> | null = null;
        try {
          checkedOutIssue = await timePreparation("issue_checkout", () => issuesSvc.checkout(
            issueId,
            agent.id,
            typeof context.workspaceReconstructionActionId === "string" ? ["todo"] : ["todo", "backlog", "blocked"],
            run.id,
            { companyId: agent.companyId, includeLabels: false },
          ));
          context[PAPERCLIP_HARNESS_CHECKOUT_KEY] = true;
        } catch (error) {
          if (!isCheckoutConflictError(error)) {
            await Promise.allSettled([checkoutOverlappedPrefetch.drain(), earlyWarmFingerprintPrefetch?.drain()]);
            throw error;
          }
          context[PAPERCLIP_HARNESS_CHECKOUT_KEY] = false;
        }
        try {
          issueContext = checkedOutIssue
            ? mergeCheckedOutIssueIntoExecutionContext(issueContext, checkedOutIssue)
            : await timePreparation("issue_context", () => getIssueExecutionContext(agent.companyId, issueId));
        } catch (error) {
          await Promise.allSettled([checkoutOverlappedPrefetch.drain(), earlyWarmFingerprintPrefetch?.drain()]);
          throw error;
        }
      }
      if (
        issueId &&
        ((issueContext?.status === "in_review" &&
          CHAT_PROVIDERS.some(
            (provider) =>
              context.source === `chat:${provider}` ||
              context.source === `chat:${provider}:recovery`,
          )) ||
          (context.source === "issue.interaction.respond" &&
            context.externalChatContinuation === true &&
            context.interactionKind === "ask_user_questions" &&
            ["in_progress", "in_review"].includes(issueContext?.status ?? "")))
      ) {
        let denialReason: ReviewedChatBindingDenialReason | null = null;
        const attested = await attestReviewedExternalChatRun({
          db,
          companyId: agent.companyId,
          agentId: agent.id,
          issueId,
          runId: run.id,
          contextSnapshot: context,
          onQuestionResponseAttested: (answeredAtMs) => {
            attestedQuestionResponseAtMs = answeredAtMs;
          },
          onDenied: (reason) => {
            denialReason = reason;
          },
        });
        if (!attested) throw new ReviewedChatBindingDeniedError(denialReason);
        context[PAPERCLIP_EXTERNAL_CHAT_EXECUTION_BOUND_KEY] = true;
      }
      const wakeCommentId = deriveCommentId(context, null);
      let issueAssigneeOverrides =
        issueContext && issueContext.assigneeAgentId === agent.id
          ? parseIssueAssigneeAdapterOverrides(
              issueContext.assigneeAdapterOverrides,
            )
          : null;
      const isolatedWorkspacesEnabled =
        experimentalInstanceSettings.enableIsolatedWorkspaces;
      // Inert on its own: the operator default only reaches the resolver when
      // isolated workspaces are enabled at all, so a stack that has one flag
      // without the other keeps its current behavior.
      const defaultIsolatedWorkspacesEnabled =
        isolatedWorkspacesEnabled &&
        experimentalInstanceSettings.enableIsolatedWorkspacesByDefault;
      const executionWorkspaceId = issueContext?.executionWorkspaceId;
      const projectWorkspaceId = issueContext?.projectWorkspaceId;
      const taskProjectId = issueContext ? issueContext.projectId : contextProjectId;
      const acceptedPlanContinuationWake = issueContext && !isConversation(issueContext)
        ? readNonEmptyString(context.workspaceRefreshReason) ===
            "accepted_plan_confirmation" ||
          (issueContext.workMode === "planning" &&
            readNonEmptyString(context.interactionKind) ===
              "request_confirmation" &&
            readNonEmptyString(context.interactionStatus) === "accepted")
        : false;
      const taskEnvironmentId = parseIssueExecutionWorkspaceSettings(issueContext?.executionWorkspaceSettings, { includeEnvironmentId: true })?.environmentId ?? null;
      const reusableCheckoutPrefetch = await selectReusablePostCheckoutPrefetch(checkoutOverlappedPrefetch, {
        taskProjectId,
        executionWorkspaceId,
        projectWorkspaceId,
        taskEnvironmentId,
      });
      const applyPlanWakeDecisionToContext = (
        decision: Awaited<ReturnType<typeof resolveAcceptedPlanWakeRoutingDecision>>,
      ) => {
        if (decision) {
          context.forceFreshSession = true;
          context.acceptedPlanWakeRouting = {
            reason: "other_issue_claim_in_flight",
            otherActiveClaimIssueId: decision.otherActiveClaimIssueId,
            otherActiveClaimIdentifier: decision.otherActiveClaimIdentifier,
            otherActiveClaimTitle: decision.otherActiveClaimTitle,
          };
          if (decision.suppressAcceptedContinuation) {
            clearInteractionContinuationWakeContext(context);
            delete context.workspaceRefreshReason;
          }
        } else {
          delete context.acceptedPlanWakeRouting;
        }
      };
      const postCheckoutWave = await executePostCheckoutPreparationWave({
        loadRoutineEnv: () =>
          reusableCheckoutPrefetch
            ? reusableCheckoutPrefetch.routineEnvPromise
            : timePreparation("routine_environment", () =>
                retryIdempotentDatabaseOperation(() => getRoutineEnvForExecutionIssue(agent.companyId, issueContext)),
              ),
        loadPlanWake: () =>
          issueContext
            ? timePreparation("plan_wake_routing", () =>
                retryIdempotentDatabaseOperation(() => resolveAcceptedPlanWakeRoutingDecision({
                  db,
                  companyId: agent.companyId,
                  agentId: agent.id,
                  issueId,
                  acceptedPlanContinuationWake,
                  contextSnapshot: context,
                })),
              )
            : Promise.resolve(null),
        applyPlanWakeBeforeIdentity: applyPlanWakeDecisionToContext,
        waitForPlanWakeBeforeIdentity: acceptedPlanContinuationWake,
        loadIdentity: async (resolvedRoutineEnv) => {
          const actualMessageIds = computeRunIdentityMessageIds(
            run,
            context,
            wakeCommentId,
            isFailedChatRunRetry,
          );
          if (
            wave2?.identityResult &&
            !acceptedPlanContinuationWake &&
            !resolvedRoutineEnv?.routineId &&
            actualMessageIds.length === wave2.identityMessageIds.length &&
            actualMessageIds.every((id, idx) => id === wave2.identityMessageIds[idx])
          ) {
            return wave2.identityResult;
          }
          const resolvedResponsibleUserId = await timePreparation("responsible_user", () =>
            resolveResponsibleUserIdForRun({
              run,
              contextSnapshot: context,
              issueContext,
              routineEnvContext: resolvedRoutineEnv,
              ...(wave1
                ? {
                    preloadedWakeupRequest: wave1.sidecar.wakeupRequest,
                    preloadedWakeComments: wave1.wakeComments,
                  }
                : {}),
            }),
          );
          return timePreparation("run_identity", () =>
            initializeRunIdentity(db, {
              companyId: agent.companyId,
              runId: run.id,
              responsibleUserId: resolvedResponsibleUserId,
              interactionId: readNonEmptyString(context.interactionId),
              issueId,
              messageIds: actualMessageIds,
              parentContextId:
                run.retryOfRunId || context.retryOfRunId
                  ? null
                  : (readNonEmptyString(context.originIdentityContextId) ??
                    (run.triggerDetail === "manual" || context.parentRunId
                      ? null
                      : (issueContext?.continuationIdentityContextId ??
                        issueContext?.originIdentityContextId))),
              parentRunId:
                run.retryOfRunId ??
                readNonEmptyString(context.retryOfRunId) ??
                readNonEmptyString(context.parentRunId),
              cause:
                readNonEmptyString(context.executionIdentityCause) ??
                readNonEmptyString(context.wakeReason) ??
                "dispatch",
            }),
          );
        },
        loadWorkspaceAndTrust: async () => {
          const [
            taskWorkspaceIntentRows,
            boundSourceWorkspace,
            prefetchedWorkspaceSourceRows,
            taskProjectContext,
          ] = reusableCheckoutPrefetch
            ? await reusableCheckoutPrefetch.workspaceReadsPromise
            : await readPostCheckoutWorkspaceScope({
                taskProjectId,
                executionWorkspaceId,
                projectWorkspaceId,
              });
          const [taskWorkspaceIntentRow] = taskWorkspaceIntentRows;
          const [selectedWorkspaceSource] =
            !externalProvider && !boundSourceWorkspace && projectWorkspaceId
              ? executionWorkspaceId
                ? await timePreparation("workspace_context", () =>
                    retryIdempotentDatabaseOperation(() => db
                      .select({ projectId: projectWorkspaces.projectId })
                      .from(projectWorkspaces)
                      .where(and(eq(projectWorkspaces.id, projectWorkspaceId), eq(projectWorkspaces.companyId, agent.companyId)))),
                  )
                : prefetchedWorkspaceSourceRows
              : [];
          const executionProjectId = externalProvider
            ? null
            : boundSourceWorkspace
              ? boundSourceWorkspace.projectId
              : taskWorkspaceIntentRow?.intent?.selection.kind === "task_directory"
                ? null
                : selectedWorkspaceSource?.projectId ?? (taskProjectContext?.hasWorkspace ? taskProjectId : null);
          const workspaceProjectContext = externalProvider
            ? null
            : executionProjectId === taskProjectId
              ? taskProjectContext
              : await loadProjectContext(executionProjectId);
          const workspacePolicyContext =
            workspaceProjectContext ??
            (!boundSourceWorkspace && !taskWorkspaceIntentRow?.intent && !issueContext?.projectWorkspaceId
              ? taskProjectContext
              : null);
          const [parsedProjectExecutionWorkspacePolicy, retainedTrust] = await Promise.all([
            resolvePreloadedEffectiveProjectWorkspacePolicy({
              db,
              companyId: agent.companyId,
              workspacePolicyContext,
              preloadedProviders: wave2?.projectWorkspaceProviders,
            }),
            timePreparation("trust_preset", () =>
              resolveAndRetainRunTrustPreset(db, {
                companyId: agent.companyId,
                agentId: agent.id,
                runId: run.id,
                agent: {
                  companyId: agent.companyId,
                  permissions: agent.permissions,
                },
                project: taskProjectContext
                  ? { companyId: agent.companyId, executionWorkspacePolicy: taskProjectContext.executionWorkspacePolicy }
                  : null,
                workspaceSourceProject:
                  workspaceProjectContext && workspaceProjectContext.id !== taskProjectContext?.id
                    ? { companyId: agent.companyId, executionWorkspacePolicy: workspaceProjectContext.executionWorkspacePolicy }
                    : null,
                issue: issueContext
                  ? {
                      companyId: agent.companyId,
                      executionPolicy: issueContext.executionPolicy,
                    }
                  : null,
                ...(run.status === "running"
                  ? { preloadedRunningContextSnapshot: run.contextSnapshot ?? {} }
                  : {}),
              }),
            ),
          ]);
          return {
            taskWorkspaceIntentRow,
            boundSourceWorkspace,
            selectedWorkspaceSource,
            taskProjectContext,
            executionProjectId,
            workspaceProjectContext,
            parsedProjectExecutionWorkspacePolicy,
            retainedTrust,
          };
        },
        loadEarlySshAuth: !routerHasPersistedInput && !taskEnvironmentId
          ? () =>
              reusableCheckoutPrefetch?.earlySshAuthPromise ??
              retryIdempotentDatabaseOperation(() => resolveEarlySshAuthCached(null))
          : undefined,
      });
      const {
        routineEnvContext,
        acceptedPlanWakeRoutingDecision,
        identity: identityContext,
        earlySshAuth,
      } = postCheckoutWave;
      const {
        taskWorkspaceIntentRow,
        boundSourceWorkspace,
        selectedWorkspaceSource,
        taskProjectContext,
        executionProjectId,
        workspaceProjectContext,
        parsedProjectExecutionWorkspacePolicy,
        retainedTrust,
      } = postCheckoutWave.workspaceAndTrust;
      if (issueContext) {
        if (taskProjectId) context.projectId = taskProjectId;
        else delete context.projectId;
      }
      let responsibleUserId: string | null = identityContext.responsibleUserId;
      const freshRetryFallback = freshWorkspace?.mode === "fresh_isolated_workspace" ? freshWorkspace : undefined;
      let retryWorkspaceCandidate: Extract<ContinuationReadiness, { mode: "reuse_issue_workspace" }> | undefined;
      if (issueId && freshRetryFallback && !externalProvider &&
          parseObject(context.retryWorkspaceRefusal).intentId !== freshRetryFallback.retryIntentId) {
        let verifyManagedWorkspace = false;
        const retained = await timePreparation("workspace_verification", () =>
          verifyRetryWorkspace(db, pluginWorkerManager, run, issueId, responsibleUserId, freshRetryFallback,
            agent.adapterType === "paperclip_runner" && pluginWorkerManager
              ? { selectCandidate: async () => { verifyManagedWorkspace = true; return true; } } : { context }));
        if (retained.mode === "reuse_issue_workspace") {
          freshWorkspace = retained;
          if (verifyManagedWorkspace)
            retryWorkspaceCandidate = retained;
        }
      }
      run = {
        ...run,
        activeIdentityContextId: identityContext.id,
        responsibleUserId,
      };
      context.executionIdentityRunId = run.id;
      const shouldPersistIssueResponsibleUser = Boolean(
        responsibleUserId &&
        issueContext &&
        !issueContext.responsibleUserId,
      );
      if (shouldPersistIssueResponsibleUser && issueContext && responsibleUserId) {
        issueContext = { ...issueContext, responsibleUserId };
      }
      const projectExecutionWorkspacePolicy =
        applyDefaultIsolatedExecutionWorkspacePolicy({
          projectPolicy: gateProjectExecutionWorkspacePolicy(
            parsedProjectExecutionWorkspacePolicy,
            isolatedWorkspacesEnabled || Boolean(parsedProjectExecutionWorkspacePolicy?.storageProviderPluginId),
          ),
          defaultIsolatedWorkspacesEnabled,
          hasProjectWorkspace: workspaceProjectContext?.hasWorkspace ?? false,
        });
      const runtimeWorkspaceSelectionEnabled = !externalProvider && (freshWorkspace?.mode === "fresh_isolated_workspace" || taskWorkspaceRuntimeSelectionEnabled({ legacyUiEnabled: isolatedWorkspacesEnabled || Boolean(projectExecutionWorkspacePolicy?.storageProviderPluginId), hasTypedSelection: Boolean(taskWorkspaceIntentRow?.intent), hasBinding: Boolean(issueContext?.executionWorkspaceId) }));
      const parsedIssueExecutionWorkspaceSettings =
        parseIssueExecutionWorkspaceSettings(
          issueContext?.executionWorkspaceSettings,
        );
      const issueExecutionWorkspaceSettings = runtimeWorkspaceSelectionEnabled
        ? parsedIssueExecutionWorkspaceSettings
        : null;
      const environmentExecutionWorkspaceSettings =
        selectEnvironmentExecutionWorkspaceSettings(
          parsedIssueExecutionWorkspaceSettings,
          runtimeWorkspaceSelectionEnabled,
        );
      const trustPreset = retainedTrust.trustPreset;
      if (retainedTrust.executionPolicy !== undefined) {
        context.executionPolicy = retainedTrust.executionPolicy;
      }
      let config = parseObject(agent.adapterConfig);
      if (agent.adapterType === "paperclip_runner") {
        const homeConfig = bindHeartbeatRunnerHomeMode(config, savedRouterInput);
        if ("homeMode" in homeConfig) config = { ...config, homeMode: homeConfig.homeMode };
      }
      const persistedRouterPoolId = routerHasPersistedInput ? readNonEmptyString(parseObject(context.aiRouterSelection).poolId) : null;
      const sshAuthentication = routerHasPersistedInput
        ? null
        : !taskEnvironmentId
          ? earlySshAuth
          : await retryIdempotentDatabaseOperation(() => resolveSshAuthenticationBeforeRouting({
              agentDefaultEnvironmentId: agent.defaultEnvironmentId,
              lowTrustIssueEnvironmentId: trustPreset.kind === "low_trust_review" ? taskEnvironmentId : null,
              environmentsSvc, instanceSettings,
            }));
      // A task that names its own environment left the usage-limit check
      // undecided before workspace preparation. Its account is known now.
      if (taskEnvironmentId && !routerHasPersistedInput && await deferRunForProviderLimit(run, agent, {
        resumingAdmittedRun: !!runOptions.nativeLeaseOwner,
        conversation: isConversation(conversationIdentity),
        sshAuthentication,
        preloadedHasLimitEvidence: wave1?.sidecar.hasProviderLimitEvidence,
      })) return;
      if (agent.adapterType === "paperclip_runner" && sshAuthentication) {
        config = { ...config, homeMode: sshAuthentication === "host" ? "preconfigured" : "isolated" };
      }
      const preconfiguredHome = agent.adapterType === "paperclip_runner" && config.homeMode === "preconfigured";
      const requestedAiBinding = preconfiguredHome || sshAuthentication === "host" ? undefined : persistedRouterPoolId ? { mode: "router" as const, connectionId: persistedRouterPoolId } : agent.runtimeConfig?.aiConnection ? aiRuntimeConnectionBindingSchema.parse(agent.runtimeConfig.aiConnection) : undefined;
      let aiBinding = requestedAiBinding?.mode === "router" ? undefined : requestedAiBinding;
      const originalAiIssueOverrides = issueAssigneeOverrides;
      if (requestedAiBinding?.mode === "router") {
        try {
          const routerTaskKey = readNonEmptyString(context.aiRouterTaskKey) ?? taskKey ?? run.id;
          // A retry must retain the original run-key affinity even if the host
          // crashes after committing a pin but before recording its selection.
          if (routerTaskKey !== run.contextSnapshot?.aiRouterTaskKey) {
            await db.update(heartbeatRuns).set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ aiRouterTaskKey: routerTaskKey })}::jsonb` }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, agent.companyId)));
          }
          context.aiRouterTaskKey = routerTaskKey;
          const savedIdentity = taskSession?.sessionParamsJson?.paperclipAiCredentialIdentity;
          const selection = await aiConnectionRouterService(db, pluginWorkerManager).resolve({
            companyId: agent.companyId, poolId: requestedAiBinding.connectionId, agentId: agent.id,
            userId: responsibleUserId, adapterType: agent.adapterType, taskKey: String(context.aiRouterTaskKey),
            overrides: issueAssigneeOverrides?.adapterConfig ?? {},
            existingGrantId: typeof savedIdentity === "string" ? savedIdentity.split(":")[0] : undefined,
            requireExisting: Boolean(taskSession?.sessionDisplayId) && !shouldResetTaskSessionForWake(context),
            persisted: routerHasPersistedInput ? context.aiRouterSelection as AiConnectionRouterSelection | undefined : undefined,
          });
          aiBinding = selection.binding;
          // Provider-specific fields from the configured harness must not leak into the selected member.
          config = applyAiConnectionRouterTaskSettings(config, selection);
          if (issueAssigneeOverrides) issueAssigneeOverrides = { ...issueAssigneeOverrides, adapterConfig: applyAiConnectionRouterTaskSettings(issueAssigneeOverrides.adapterConfig ?? {}, selection) };
          agent = { ...agent, adapterConfig: config };
          context.aiRouterSelection = selection;
          await db.update(heartbeatRuns).set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ aiRouterTaskKey: context.aiRouterTaskKey, aiRouterSelection: selection })}::jsonb` }).where(eq(heartbeatRuns.id, run.id));
          await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info", message: "Using task-pinned pool account", payload: { poolId: selection.poolId, memberId: selection.memberId, provider: aiBinding.provider, model: config.model, notes: selection.notes } });
        } catch (error) {
          if (error instanceof AiConnectionPoolExhausted && !routerHasPersistedInput) {
            const now = new Date();
            context.aiConnectionBusyDeferredWhileAssignee = issueContext?.assigneeAgentId === agent.id;
            const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
              error: error.message, errorCode: error.code, finishedAt: now,
              resultJson: {
                executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
                cancellation: {
                  source: "control_plane",
                  expected: true,
                  initiator: { type: "system" },
                  reason: "Waiting for an AI connection pool account",
                  recordedAt: now.toISOString(),
                },
                retryAt: error.retryAt,
              },
              contextSnapshot: context,
            });
            if (cancelled.updated) {
              await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: error.message });
              const retry = await scheduleBoundedRetryForRun(cancelled.run ?? run, agent, { now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "ai_connection_pool_retry", maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1, delayMs: Math.max(1000, Date.parse(error.retryAt) - Date.now()) });
              if (retry.outcome !== "scheduled") await releaseIssueExecutionAndPromote(cancelled.run ?? run);
              await finalizeAgentStatus(run.agentId, "cancelled");
            }
            return;
          }
          throw new ConfigurationIncompleteFailure(error instanceof Error ? error.message : "Configure this connection pool", { configurationIncomplete: { reason: "ai_connection_unavailable", companyId: agent.companyId, agentId: agent.id, responsibleUserId, actionUrl: `/agents/${agent.id}/runtime`, fingerprint: `ai-router:${requestedAiBinding.connectionId}` } });
        }
      }
      if (isConversation(issueContext)) {
        delete context.resumeSessionParams;
        delete context.resumeSessionDisplayId;
        delete context.executionContinuation;
        delete context.paperclipContinuationSummary;
      }
      const taskSessionDecodedParams = normalizeSessionParams(
        sessionCodec.deserialize(context.workspaceSelectionChanged ? null : taskSession?.sessionParamsJson ?? null),
      );
      const explicitResumeSessionParams = normalizeResumeParamsForAdapter(
        agent.adapterType,
        sessionCodec.deserialize(parseObject(context.resumeSessionParams)),
      );
      const explicitResumeSessionDisplayId = truncateDisplayId(
        readNonEmptyString(context.resumeSessionDisplayId) ??
          (sessionCodec.getDisplayId
            ? sessionCodec.getDisplayId(explicitResumeSessionParams)
            : null) ??
          readNonEmptyString(explicitResumeSessionParams?.sessionId),
      );
      const resolvedExecutionWorkspaceMode = issueContext?.conversationProjectId ? "agent_default" as const : resolveExecutionWorkspaceMode({
        projectPolicy: projectExecutionWorkspacePolicy,
        issueSettings: issueExecutionWorkspaceSettings,
        legacyUseProjectWorkspace:
          issueAssigneeOverrides?.useProjectWorkspace ?? null,
      });
      const workspaceInputs = () => {
        const requestedExecutionWorkspaceMode = freshWorkspace?.mode === "fresh_isolated_workspace"
          ? "isolated_workspace" : trustPreset.kind === "low_trust_review" &&
          resolvedExecutionWorkspaceMode === "shared_workspace"
            ? "isolated_workspace"
            : resolvedExecutionWorkspaceMode;
        const issueRef = issueContext
          ? {
              id: issueContext.id,
              identifier: issueContext.identifier,
              title: issueContext.title,
              status: issueContext.status,
              priority: issueContext.priority,
              workMode: issueContext.workMode,
              conversationAgentId: issueContext.conversationAgentId,
              conversationUserId: issueContext.conversationUserId,
              reviewPolicy: issueContext.reviewPolicy,
              description: issueContext.description,
              projectId: issueContext.projectId,
              projectWorkspaceId: issueContext.projectWorkspaceId,
              executionWorkspaceId: freshWorkspace?.mode === "fresh_isolated_workspace" ? null : issueContext.executionWorkspaceId,
              executionWorkspacePreference: freshWorkspace?.mode === "fresh_isolated_workspace" ? "create_new" : issueContext.executionWorkspacePreference,
            }
          : null;
        return { requestedExecutionWorkspaceMode, issueRef };
      };
      let { requestedExecutionWorkspaceMode, issueRef } = workspaceInputs();
      const deferredPreWorkspaceWrites = createDeferredPreWorkspaceWriteBuffer({
        db,
        run,
        companyId: agent.companyId,
        context,
        storedLedgerScope: parseObject(parseObject(run.usageJson).ledgerScope),
        resolveLedgerScopeFromDb: () => resolveLedgerScopeForRun(db, agent.companyId, run),
      });
      const persistLedgerScope = () =>
        deferredPreWorkspaceWrites.persistLedgerScope({
          issueContext,
          issueId,
          contextProjectId,
          shouldPersistIssueResponsibleUser,
          responsibleUserId,
        });
      const selectWorkspace = async () => {
        const sourceWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
          agentConfig: config,
          projectPolicy: projectExecutionWorkspacePolicy,
          issueSettings: issueExecutionWorkspaceSettings,
          mode: requestedExecutionWorkspaceMode,
          legacyUseProjectWorkspace:
            issueAssigneeOverrides?.useProjectWorkspace ?? null,
          adapterConfigOverrides: {
            ...Object.fromEntries(Object.entries(issueAssigneeOverrides?.adapterConfig ?? {}).filter(([key]) => requestedAiBinding?.mode !== "router" || !["provider", "acpxAgent", "model", "modelReasoningEffort", "reasoningEffort", "effort", "variant"].includes(key))),
            ...(requestedAiBinding?.mode === "router" ? parseObject(parseObject(context.aiRouterSelection).runtimeConfig) : {}),
          },
        });
        const localEnvironment =
          wave1?.localEnvironment ?? (await environmentsSvc.ensureLocalEnvironment());
        const selection = await timePreparation("environment_selection", () => selectHeartbeatEnvironment(db, {
          run, agent,
          task: { issueRef, issueContext, issueId, context, executionProjectId, workspaceProjectContext, boundSourceWorkspace,
            freshWorkspace, hasSelectedWorkspaceSource: Boolean(selectedWorkspaceSource), taskWorkspaceIntent: taskWorkspaceIntentRow?.intent ?? null, responsibleUserId },
          policy: {
            trustPreset, requestedExecutionWorkspaceMode, isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
            projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings,
          },
          config: { config, sourceWorkspaceConfig, issueAssigneeOverrides },
          services: { executionWorkspacesSvc, environmentsSvc, instanceSettings, findSharedWorkspaceHolder, findExecutionWorkspaceHolder },
          preloaded: buildWarmEnvironmentSelectionPreload({
            run,
            agent,
            issueId,
            context,
            issueContext,
            responsibleUserId,
            taskProjectContext,
            workspaceProjectContext,
            boundSourceWorkspace,
            localEnvironment,
            wave1,
            wave2,
          }),
        }));
        return { ...selection, sourceWorkspaceConfig };
      };
      const adoptingLiveRunner = adoptsLiveRemoteRunner({
        run,
        restartRecovery: runOptions.nativeRestartRecovery,
        leaseOwner: runOptions.nativeLeaseOwner,
      });
      const warmSpeculation = createHeartbeatWarmSpeculationCoordinator<
        Awaited<ReturnType<typeof selectWorkspace>>
      >(db, {
        run,
        agent,
        issueId,
        workMode: issueRef?.workMode,
        context,
        responsibleUserId,
        acceptedPlanContinuationWake,
        taskProjectContext,
        routineEnvContext,
        adoptingLiveRunner,
        routerHasPersistedInput,
        requestedAiBinding,
        aiBinding,
        agentConfig: config,
        projectExecutionWorkspacePolicy,
        issueExecutionWorkspaceSettings,
        issueAssigneeOverrides,
        requestedExecutionWorkspaceMode,
        trustPreset,
        taskEnvironmentId,
        candidateEnvironment: wave1?.candidateEnvironment ?? null,
        pluginWorkerManager,
        earlyFingerprintPrefetch: earlyWarmFingerprintPrefetch,
        earlyAiAndAccessPrefetch: earlyWarmAiAndAccessPrefetch,
        bindHomeMode: bindHeartbeatRunnerHomeMode,
      });
      let prefetchedWarm: WarmPrepareSpeculation | null = warmSpeculation.readCurrent();
      const selectWorkspaceWithWarmPrefetch = async () => {
        const selection = await warmSpeculation.selectWorkspaceWithWarmPrefetch(selectWorkspace);
        prefetchedWarm = warmSpeculation.readCurrent();
        return selection;
      };
      let preparedTaskAndEnvironment: Awaited<ReturnType<typeof executeParallelTaskAndEnvironmentPreparation<
        Awaited<ReturnType<typeof prepareHeartbeatTaskContext>>,
        Awaited<ReturnType<typeof persistLedgerScope>>,
        Awaited<ReturnType<typeof selectWorkspace>>
      >>>;
      let workspaceSelection: Awaited<ReturnType<typeof selectWorkspace>>;
      let executionConfiguration: Awaited<ReturnType<typeof prepareHeartbeatExecutionConfiguration>>;
      const earlyMatchedEnvAccessPromise =
        earlyWarmAiAndAccessPrefetch?.consumeEnvironmentAccessIfMatching(
          responsibleUserId ?? null,
        ) ?? null;
      let preverifiedEnvironmentAccessPromise: Promise<
        import("./environment-run-orchestrator.js").VerifiedEnvironmentAccessProof | null
      > | null =
        earlyMatchedEnvAccessPromise ??
        (wave1?.candidateEnvironment &&
        wave1.candidateEnvironment.status === "active" &&
        wave1.candidateEnvironment.driver !== "local" &&
        wave1.candidateEnvironment.id !== wave1.localEnvironment?.id
          ? envOrchestrator
              .preverifyEnvironmentAccess({
                companyId: agent.companyId,
                environmentId: wave1.candidateEnvironment.id,
                agentId: agent.id,
                actingUserId: responsibleUserId ?? null,
              })
              .catch(() => null)
          : null);
      const preverifiedEnvironmentId =
        earlyMatchedEnvAccessPromise && earlyWarmAiAndAccessPrefetch?.environmentId
          ? earlyWarmAiAndAccessPrefetch.environmentId
          : preverifiedEnvironmentAccessPromise && wave1?.candidateEnvironment
            ? wave1.candidateEnvironment.id
            : null;
      try {
        preparedTaskAndEnvironment = await executeParallelTaskAndEnvironmentPreparation({
          context,
          prepareTaskContext: () => timePreparation("task_context", () => prepareHeartbeatTaskContext(db, {
            run, agent,
            task: { issueRef, issueContext, context, taskSession },
            policy: { trustPreset, experimentalInstanceSettings, recovering: Boolean(runOptions.nativeRestartRecovery || runOptions.nativeLeaseOwner) },
            services: { issuesSvc, getPinnedSkillTestContext },
            preloaded: buildWarmTaskContextPreload({
              issueId,
              context,
              wakeCommentId,
              trustPresetKind: trustPreset.kind,
              wave1,
              wave2,
            }),
          })),
          persistLedgerScope,
          selectWorkspace: selectWorkspaceWithWarmPrefetch,
        });
        workspaceSelection = preparedTaskAndEnvironment.workspaceSelection;
        if (workspaceSelection.detachedCrossStorageReview) {
          requestedExecutionWorkspaceMode = "isolated_workspace";
        }
        if (
          workspaceSelection.selectedEnvironmentId &&
          workspaceSelection.selectedEnvironmentId !== workspaceSelection.localEnvironment.id &&
          workspaceSelection.selectedEnvironmentForConfig?.id ===
            workspaceSelection.selectedEnvironmentId &&
          workspaceSelection.selectedEnvironmentForConfig.status === "active"
        ) {
          if (preverifiedEnvironmentId !== workspaceSelection.selectedEnvironmentId) {
            preverifiedEnvironmentAccessPromise = envOrchestrator
              .preverifyEnvironmentAccess({
                companyId: agent.companyId,
                environmentId: workspaceSelection.selectedEnvironmentId,
                agentId: agent.id,
                actingUserId: responsibleUserId ?? null,
              })
              .catch(() => null);
          }
        } else {
          preverifiedEnvironmentAccessPromise = null;
        }
        executionConfiguration = await timePreparation("execution_configuration", () => prepareHeartbeatExecutionConfiguration(db, {
          run, agent,
          task: { issueId, context, responsibleUserId, acceptedPlanContinuationWake, acceptedPlanWakeRoutingDecision, taskProjectContext, routineEnvContext, pinnedSkillTest: preparedTaskAndEnvironment.taskContext.pinnedSkillTest,
            adoptingLiveRunner },
          config: { sourceWorkspaceConfig: workspaceSelection.sourceWorkspaceConfig, aiBinding },
          policy: { trustPreset, useIsolatedTaskDirectory: workspaceSelection.useIsolatedTaskDirectory,
            explicitTaskDirectory: workspaceSelection.explicitTaskDirectory, requestedExecutionWorkspaceMode },
          environment: workspaceSelection,
          services: { secretsSvc, companySkills, appendRunEvent, finalizeAiConnectionBusyDeferral, pluginWorkerManager },
          onFailureSecretsResolved: (readSecrets) => { readFailureReportSecrets = () => [...readSecrets(), ...identityRedactor.values]; },
          onManagedAiRuntimeAcquired: (runtime) => { managedAiRuntime = runtime; },
          onCloudTrialRuntimeCleanup: (cleanup) => { cloudTrialRuntimeCleanup = cleanup; },
          onIdentityRedactorPrepared: (redactor) => { identityRedactor = redactor; },
          prefetchedWarm,
          earlyFingerprintPrefetch: earlyWarmFingerprintPrefetch,
          deferContextSnapshotPersist: true,
        }));
        if (executionConfiguration.prepared) {
          deferredPreWorkspaceWrites.markExecutionConfigPrepared();
        }
      } catch (prepErr) {
        await deferredPreWorkspaceWrites.flush(issueId, Boolean(issueContext)).catch(() => {});
        throw prepErr;
      } finally {
        await Promise.allSettled([
          (prefetchedWarm as WarmPrepareSpeculation | null)?.dispose(),
          earlyWarmAiAndAccessPrefetch?.dispose(),
          earlyWarmFingerprintPrefetch?.drain(),
        ]);
      }
      const {
        continuationSummary, executionContinuation, paperclipWakePayload, safeWakeComments, safeWakeCommentContext, pinnedSkillTest,
      } = preparedTaskAndEnvironment.taskContext;
      const runLedgerScope = preparedTaskAndEnvironment.ledgerScope;
      warmPrestartedBudgetReservation = createWarmPrestartedBudgetReservation({
        db,
        companyId: run.companyId,
        runId: run.id,
        agentId: run.agentId,
        projectId: readNonEmptyString(runLedgerScope.projectId),
        ledgerScope: runLedgerScope,
        nativeLeaseOwner: runOptions.nativeLeaseOwner,
        eligible:
          agent.adapterType === "paperclip_runner" &&
          !runOptions.nativeRestartRecovery &&
          !runOptions.nativeLeaseOwner,
        budgetHooks,
        measureBudgetReservation: (work) =>
          measureRunPhase("execution.budget_reservation", work),
      });
      if (!executionConfiguration.prepared) {
        await releaseActiveWave2Lock();
        await deferredPreWorkspaceWrites.flush(issueId, Boolean(issueContext));
        return;
      }
      let { mergedConfig, configSnapshot } = executionConfiguration;
      const { runScopedMentionedSkillKeys, githubSelection, useHostGitHub,
        resolvedConfig, configuredTaskEnvironment, secretKeys, secretManifest,
        runtimeSkillEntries, nativeRunnerPreparationSpans, agentIdentity, observability,
      } = executionConfiguration;
      let { runtimeConfig } = executionConfiguration;
      const resolvedFailureSecrets = readFailureReportSecrets();
      readFailureReportSecrets = () => [
        ...resolvedFailureSecrets,
        ...identityRedactor.values,
        ...collectRunFailureSecretValues(runtimeConfig.env, secretKeys),
      ];
      const sessionPreloaded = buildWarmSessionPreload({ wave1, wave2 });
      const prepareSession = () => timePreparation("session", () => prepareHeartbeatSession(db, {
        run, agent,
        task: { context, issueRef, issueContext, taskProjectContext, workspaceProjectContext, wakeCommentId, acceptedPlanContinuationWake, acceptedPlanWakeRoutingDecision },
        session: { taskSession, taskSessionDecodedParams, explicitResumeSessionParams, explicitResumeSessionDisplayId, sessionCodec },
        config: {
          runtimeConfig, agentIdentity, issueAssigneeOverrides, originalAiIssueOverrides,
          managedAiRuntime, aiBinding, requestedAiBinding, secretManifest, runtimeSkillEntries, routineEnvContext,
        },
        workspace: {
          ...workspaceSelection, requestedExecutionWorkspaceMode, projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings,
        },
        environment: workspaceSelection,
        getLatestAgentConfigRevision,
        ...(sessionPreloaded ? { preloaded: sessionPreloaded } : {}),
      }));
      // A source-lock wait can end the run inside workspace preparation, so
      // the assignee decision must be captured before that point.
      workspaceWaitWasIssueAssignee = issueContext?.assigneeAgentId === agent.id;
      let preparedSession: Awaited<ReturnType<typeof prepareHeartbeatSession>>;
      try {
        preparedSession = await prepareSession();
      } catch (sessionErr) {
        await deferredPreWorkspaceWrites.flush(issueId, Boolean(issueContext)).catch(() => {});
        throw sessionErr;
      }
      setRunStartupSessionResumed(
        run.id,
        Boolean(preparedSession.taskResumeSessionId || preparedSession.previousSessionParams) ||
          Boolean(run.nativeSessionId && !preparedSession.resetTaskSession),
      );
      const prepareWorkspace = () => {
        const { pendingLedgerScope, pendingIssueResponsibleUserId } =
          deferredPreWorkspaceWrites.getPendingForWorkspace();
        const prewarmedLockForAttempt = wave2?.prewarmedWorkspaceSourceLock ?? null;
        if (wave2) wave2.prewarmedWorkspaceSourceLock = null;
        return timePreparation("workspace", () => prepareHeartbeatWorkspace(db, {
          run, agent, controllerLease, nativeRunnerPreparationSpans, signal: executionControl.controller.signal,
          onBeforeEnvironmentAcquire: options.onBeforeEnvironmentAcquire,
          onWarmAttachedResumeRpc: async () => {
            if (!earlyNativeSelectionReads) {
              earlyNativeSelectionReads = prestartHeartbeatNativeRuntimeSelectionReads(db, {
                run,
                agent,
                issueRef,
                persistedNativeExecutionInput: workspaceSelection.persistedNativeExecutionInput,
                nativeRestartRecovery: runOptions.nativeRestartRecovery,
                nativeLeaseOwner: runOptions.nativeLeaseOwner,
                isDotRun: workspaceSelection.isDotRun,
                taskResumeSessionId: preparedSession.taskResumeSessionId,
                context,
                executionContinuation,
                safeWakeComments,
                safeWakeCommentContext,
                paperclipWakePayload,
              });
            }
            if (warmPrestartedBudgetReservation) {
              await warmPrestartedBudgetReservation.prestart();
            }
          },
          pendingLedgerScope,
          pendingIssueResponsibleUserId,
          prewarmedWorkspaceSourceLock: prewarmedLockForAttempt,
          deferEnvironmentActivityLogToRunSettlement: true,
          task: {
            issueRef,
            issueId,
            wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
            context,
            responsibleUserId,
            previousSessionParams: preparedSession.previousSessionParams,
            retryWorkspaceCandidate,
            workspaceSelection: taskWorkspaceIntentRow?.intent ?? null,
            freshWorkspace,
            hasProjectMentions: issueContext?.hasProjectMentions,
          },
          policy: {
            trustPreset,
            isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
            effectiveExecutionWorkspaceMode: workspaceSelection.effectiveExecutionWorkspaceMode,
            requestedExecutionWorkspaceMode,
            useIsolatedTaskDirectory: workspaceSelection.useIsolatedTaskDirectory,
            nativeChatWorkspaceScope: workspaceSelection.nativeChatWorkspaceScope,
            projectExecutionWorkspacePolicy,
            issueExecutionWorkspaceSettings,
            environmentExecutionWorkspaceSettings,
            executionPolicy: workspaceSelection.executionPolicy,
          },
          environment: {
            ...workspaceSelection,
            preverifiedAccessPromise: preverifiedEnvironmentAccessPromise,
            ...(wave1?.sidecar.preloadedPluginLeaseRows ? { preloadedPluginLeaseRows: wave1.sidecar.preloadedPluginLeaseRows } : {}),
          },
          config: {
            mergedConfig,
            configSnapshot,
            secretManifest,
            managedAiCredentialIdentity: managedAiRuntime?.identity,
            runnerTaskResumeSessionId: run.nativeSessionId ?? preparedSession.taskResumeSessionId,
          },
          reuse: {
            ...workspaceSelection,
            runOptions,
          },
          services: {
            workspaceWorkers: pluginWorkerManager,
            envOrchestrator,
            executionWorkspacesSvc,
            workspaceOperationsSvc,
            resolveWorkspaceForRun,
            resolveReusedGitWorkspaceAnchor,
            appendRunEvent,
          },
        })).then(
          async (result) => {
            deferredPreWorkspaceWrites.clearAfterWorkspaceSuccess();
            if (prewarmedLockForAttempt) {
              const releasePromise = prewarmedLockForAttempt.release().catch(() => {});
              deferredWorkspaceBackgroundPromises.push(releasePromise);
            }
            if (result.deferredEnvironmentActivityLogPromise) {
              result.deferredEnvironmentActivityLogPromise.catch(() => {});
              deferredWorkspaceBackgroundPromises.push(
                result.deferredEnvironmentActivityLogPromise,
              );
            }
            return result;
          },
          async (err) => {
            await prewarmedLockForAttempt?.release().catch(() => {});
            await deferredPreWorkspaceWrites.flush(issueId, Boolean(issueContext)).catch(() => {});
            throw err;
          },
        );
      };
      const earlyCompactionSessionId = resolveEarlyHeartbeatCompactionSessionId({
        adapterType: agent.adapterType,
        taskKey,
        resetTaskSession: preparedSession.resetTaskSession,
        runtimeSessionId: runtime.sessionId,
        explicitResumeSessionDisplayId,
        taskSessionDisplayId: preparedSession.taskSessionForRun?.sessionDisplayId,
        sessionCodec,
        previousSessionParams: preparedSession.previousSessionParams,
      });
      const earlyCompactionBody = continuationSummary?.body ?? null;
      const prestartedCompactionPromise = earlyCompactionSessionId
        ? evaluateSessionCompaction({
            agent,
            sessionId: earlyCompactionSessionId,
            issueId,
            continuationSummaryBody: earlyCompactionBody,
          })
        : null;
      prestartedCompactionPromise?.catch(() => {});
      let preparedWorkspace;
      try {
        executionControl.controller.signal.throwIfAborted();
        preparedWorkspace = await prepareWorkspace();
      } catch (error) {
        if (!(error instanceof RetryWorkspaceRefused) || !freshRetryFallback) {
          await prestartedCompactionPromise?.catch(() => {});
          throw error;
        }
        await earlyNativeSelectionReads?.settle().catch(() => {});
        earlyNativeSelectionReads = null;
        retryWorkspaceCandidate = undefined;
        freshWorkspace = freshRetryFallback;
        ({ requestedExecutionWorkspaceMode, issueRef } = workspaceInputs());
        const selected = await selectWorkspace();
        if (selected.selectedEnvironmentId !== workspaceSelection.selectedEnvironmentId)
          throw new Error("Retry environment changed during workspace verification");
        workspaceSelection = selected;
        applyConcurrentWorkspaceNoteToContext(context, selected.concurrentWorkspaceNote);
        if (selected.detachedCrossStorageReview) {
          requestedExecutionWorkspaceMode = "isolated_workspace";
        }
        ({ mergedConfig, configSnapshot } = buildHeartbeatWorkspaceConfiguration(
          { ...selected.sourceWorkspaceConfig, homeMode: mergedConfig.homeMode },
          { trustPreset, useIsolatedTaskDirectory: selected.useIsolatedTaskDirectory,
            explicitTaskDirectory: selected.explicitTaskDirectory, requestedExecutionWorkspaceMode },
          selected.selectedEnvironmentId));
        runtimeConfig = { ...runtimeConfig };
        if (Object.hasOwn(mergedConfig, "workspaceStrategy")) runtimeConfig.workspaceStrategy = mergedConfig.workspaceStrategy;
        else delete runtimeConfig.workspaceStrategy;
        preparedSession = await prepareSession();
        setRunStartupSessionResumed(
          run.id,
          Boolean(preparedSession.taskResumeSessionId || preparedSession.previousSessionParams) ||
            Boolean(run.nativeSessionId && !preparedSession.resetTaskSession),
        );
        preparedWorkspace = await prepareWorkspace();
      }
      const {
        persistedRunnerProfile,
        persistedNativeExecutionInput,
        isDotRun,
        existingExecutionWorkspace,
        nativeRecoveryExecutionWorkspaceId,
        workspaceReuseRequest,
        requestedShouldReuseExisting,
        reusableExistingExecutionWorkspace,
        requestedReusableExecutionWorkspaceConfig,
        localEnvironment,
        resolvedInstanceSettings,
        environmentResolution,
        effectiveExecutionWorkspaceMode,
        executionPolicy,
        selectedEnvironmentId,
        selectedEnvironmentForConfig,
        nativeChatWorkspaceScope,
        nativeChatExpectedCwd: selectedNativeChatExpectedCwd,
        materializeNativeChatWorktree,
        explicitTaskDirectory,
        useIsolatedTaskDirectory,
        sourceWorkspaceConfig,
      } = workspaceSelection;
      let nativeChatExpectedCwd = selectedNativeChatExpectedCwd;
      const { sessionConfigMetadata, configuredModel, resetTaskSession, sessionResetReason, taskSessionForRun, getFreshSessionHandoff, previousSessionParams } = preparedSession;
      const {
        resolvedWorkspace,
        hostExecutionWorkspaceConfig,
        skipHostProvision,
        latestWorkspaceConfigMetadata,
        workspaceConfigFreshness,
        workspaceOperationRecorder,
        executionWorkspace,
        reusedExecutionWorkspace,
        resolvedWorkspaceReusePolicy,
        persistedExecutionWorkspace,
        projectRepositoryPaths,
        environmentAcquireStartedAtMs,
        selectedEnvironment,
        activeEnvironmentLease,
        realizationResult,
        environmentRealizeEndedAtMs,
        workspaceRealization,
        executionTarget,
        workspaceRestoreSource,
      } = preparedWorkspace;
      if (
        agent.adapterType === "paperclip_runner" &&
        executionTarget?.kind === "remote" &&
        executionTarget.transport === "sandbox" &&
        executionTarget.runnerTask &&
        typeof executionTarget.sandboxLeaseAcquisition?.providerLeaseId === "string" &&
        executionTarget.sandboxLeaseAcquisition.providerLeaseId.length > 0 &&
        shouldPrefetchHeartbeatPluginTaskDescription(
          executionTarget.sandboxLeaseAcquisition.outcome,
          executionTarget.sandboxLeaseAcquisition.providerLeaseId,
        ) &&
        !activeEnvironmentLease?.pluginTaskDescription &&
        !runOptions.nativeRestartRecovery &&
        !runOptions.nativeLeaseOwner &&
        !readNativeReviewAssignmentContext(context)
      ) {
        const prefetchedTaskId = executionTarget.sandboxLeaseAcquisition.providerLeaseId;
        const runnerTask = executionTarget.runnerTask;
        prefetchPluginTaskDescriptionForRun(
          run.id,
          prefetchedTaskId,
          Promise.resolve()
            .then(() => runnerTask({ kind: "describe" }))
            .then((result) =>
              result && typeof result === "object" && (result as { kind?: unknown }).kind === "description"
                ? (result as PluginTaskDescription)
                : undefined,
            )
            .catch(() => undefined),
        );
      }
      const preparedInstructions = instructionWorkingCopy = createHeartbeatInstructionWorkingCopy({
        observabilityCompatibilityKey: observability?.compatibilityKey,
        db, instructionCopies, readRun: () => run!, agent, context,
        session: { taskSession, taskSessionForRun, sessionConfigMetadata },
        workspace: { executionTarget, executionWorkspace, persistedExecutionWorkspace },
        appendRunEvent,
      });
      if (managedAiRuntime && aiBinding) {
        try {
          await assertManagedAiProjectAuth({ ...resolvedConfig, cwd: executionWorkspace.cwd }, aiBinding.provider, executionTarget, {
            deferRunnerTaskCapabilityCheck: agent.adapterType === "paperclip_runner" && !runOptions.nativeRestartRecovery,
          });
        } catch (error) {
          throw classifyManagedProjectAuthFailure(error, agent.id);
        }
      }
      const remoteExecution = realizationResult.remoteExecution;
      if (nativeChatWorkspaceScope && materializeNativeChatWorktree) {
        nativeChatExpectedCwd = nativeChatWorkspaceCwd(nativeChatWorkspaceScope, persistedExecutionWorkspace, true);
      }
      if (
        nativeChatWorkspaceScope &&
        (executionTarget?.kind === "remote" ||
          path.resolve(executionWorkspace.cwd) !== nativeChatExpectedCwd)
      ) {
        throw new ConfigurationIncompleteFailure(
          "External chat workspace realization did not preserve this task's isolated filesystem. Repair its workspace before retrying.",
          {
            configurationIncomplete: {
              reason: "native_chat_workspace_realization_mismatch",
              issueId,
            },
          },
        );
      }
      const dispatchResolvedInteractionContinuationAfterAdmission = async <T>(
        dispatch: (markDispatchStarted: () => void) => Promise<T>,
        reservation: { id: string; reused: boolean },
      ): Promise<
        { dispatched: true; resultPromise: Promise<T> } | { dispatched: false }
      > => {
        // Recheck after preparation. The final locked gate commits a dispatch
        // claim before entering adapter bootstrap or contacting a provider.
        let chatGateResult: PromiseSettledResult<typeof run | null>;
        let repairBlockResult: PromiseSettledResult<string | null>;
        if (!needsFailedChatRetryAuthorization) {
          const [leaseCheckResult, gateRes, repairRes] = await measureRunPhase("execution.dispatch_gate", () =>
            Promise.allSettled([
              authorizeFailedChatRetryExecution("dispatching"),
              withChatControlRecoveryGate(
                run,
                "dispatch",
                async () => run,
                Boolean(
                  runOptions.nativeLeaseOwner || runOptions.nativeRestartRecovery,
                ),
                { allowSingleStatementDispatchFastPath: true },
              ),
              parseObject(context.legacyDispositionEpisode).id
                ? recovery.legacyRepairDispatchBlock(run.id)
                : Promise.resolve(null),
            ]),
          );
          if (leaseCheckResult.status === "rejected") throw leaseCheckResult.reason;
          chatGateResult = gateRes;
          repairBlockResult = repairRes;
        } else {
          await authorizeFailedChatRetryExecution("dispatching");
          [chatGateResult, repairBlockResult] = await measureRunPhase("execution.dispatch_gate", () =>
            Promise.allSettled([
              withChatControlRecoveryGate(
                run,
                "dispatch",
                async () => run,
                Boolean(
                  runOptions.nativeLeaseOwner || runOptions.nativeRestartRecovery,
                ),
                { allowSingleStatementDispatchFastPath: true },
              ),
              parseObject(context.legacyDispositionEpisode).id
                ? recovery.legacyRepairDispatchBlock(run.id)
                : Promise.resolve(null),
            ]),
          );
        }
        if (chatGateResult.status === "rejected") throw chatGateResult.reason;
        if (!chatGateResult.value) return { dispatched: false };
        if (repairBlockResult.status === "rejected") throw repairBlockResult.reason;
        const repairBlock = repairBlockResult.value;
        if (repairBlock) {
          const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
            finishedAt: new Date(), errorCode: "legacy_disposition_repair_suppressed",
            error: `Disposition repair suppressed: ${repairBlock}`,
          });
          if (cancelled.updated) {
            await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: new Date(), error: repairBlock });
            await releaseIssueExecutionAndPromote(cancelled.run!, { suppressImmediateRecovery: true });
            await finalizeAgentStatus(run.agentId, "cancelled");
          }
          return { dispatched: false };
        }
        const enforceContinuationOwnership = Boolean(issueId && (isFailedChatRunRetry || isResolvedInteractionContinuationWakeContext(context) ||
          typeof context.workspaceReconstructionActionId === "string" ||
          ["native_safe_replacement", "native_provider_overloaded", "native_environment_blocker", "native_agent_blocker_continuation",
            "native_resume_refused_continuation"].includes(run.scheduledRetryReason ?? "")));
        if (issueId && enforceContinuationOwnership) {
          await options.beforeResolvedInteractionContinuationDispatchCheck?.({ runId: run.id, issueId });
          await options.afterResolvedInteractionContinuationDispatchCheck?.({ runId: run.id, issueId });
        }
        const gate = await runDispatch.dispatchResolvedInteractionIfCurrent({
          runId: run.id,
          companyId: run.companyId,
          expectedStatus: "running",
          reservationId: reservation.id,
          enforceContinuationOwnership,
          ...(runOptions.nativeLeaseOwner ? { recoveryLeaseOwner: runOptions.nativeLeaseOwner } : {}),
          // The gate persists admission under the ownership lock, then invokes
          // this callback after commit so provider I/O holds no accounting lock.
          dispatch,
        });

        if (gate.dispatched) return gate;
        if ("admissionBlockReason" in gate) throw conflict(gate.admissionBlockReason);
        if (gate.cancellation.outcome === "cancelled") {
          applyRunDispatchPostCommitEffects(
            gate.cancellation.postCommitEffects,
          );
        }
        return { dispatched: false };
      };
      const dispatchResolvedInteractionContinuationWithAtomicGate = async <T>(
        dispatch: (markDispatchStarted: () => void) => Promise<T>,
        gateOptions?: {
          checkInteractionDeliveryDenied?: () => Promise<boolean>;
          onInteractionDeliveryDenied?: () => Promise<void>;
        },
      ) => {
        const relinquished = async () => runOptions.nativeLeaseOwner !== undefined && await nativeRecoveryClaimRelinquished({
          db, companyId: run.companyId, runId: run.id, leaseOwner: runOptions.nativeLeaseOwner });
        // Admission can wait for accounting locks. Finish that wait (and any
        // overlapped interaction-delivery recheck) before the final ownership
        // gate, whose callback must enter the adapter directly.
        const [reservationResult, deniedResult] = await Promise.allSettled([
          (warmPrestartedBudgetReservation
            ? warmPrestartedBudgetReservation.consumeOrReserve()
            : measureRunPhase("execution.budget_reservation", () =>
                reserveRunBudget(db, run.companyId, run.id,
                  readNonEmptyString(runLedgerScope.projectId), runLedgerScope, runOptions.nativeLeaseOwner, run.agentId)))
            .catch(async (error: unknown) => { throw await relinquished() ? new NativeControllerDetachedForRestartError() : error; }),
          gateOptions?.checkInteractionDeliveryDenied
            ? gateOptions.checkInteractionDeliveryDenied()
            : Promise.resolve(false),
        ]);
        if (reservationResult.status === "rejected") throw reservationResult.reason;
        const reservation = reservationResult.value;
        crashPoint("budget.reservation.after_hold_before_dispatch");
        let entered = false, handedOff = false;
        try {
          if (deniedResult.status === "rejected") throw deniedResult.reason;
          if (deniedResult.value) {
            await gateOptions?.onInteractionDeliveryDenied?.();
            return { dispatched: false as const };
          }
          return await dispatchResolvedInteractionContinuationAfterAdmission((markDispatchStarted) => {
            entered = true;
            dispatchGateEntered = true;
            return dispatch(markDispatchStarted);
          }, reservation);
        } catch (error) {
          if (!entered && await relinquished()) {
            handedOff = true;
            throw new NativeControllerDetachedForRestartError();
          }
          throw error;
        } finally {
          if (!entered && !reservation.reused && !handedOff) {
            await db.update(heartbeatRuns).set({ costAccountingPending: true,
              usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || '{"accountingProviderWorkStarted":false}'::jsonb`,
            }).where(and(eq(heartbeatRuns.id, run.id), isNull(heartbeatRuns.costAccountedAt)));
            await accountRunCost(db, run.id, budgetHooks).catch((err) => {
              logger.warn({ err, runId: run.id }, "Undispatched reservation release remains pending");
            });
          }
        }
      };
      if (!executionTarget || executionTarget.kind === "local") {
        try {
          runScratch = await prepareHeartbeatRunScratch({
            companyId: agent.companyId,
            agentId: agent.id,
            runId: run.id,
            issueId: issueRef?.id ?? null,
            issueIdentifier: issueRef?.identifier ?? null,
          });
          const existingRuntimeEnv = parseObject(runtimeConfig.env);
          const scratchEnv = buildHeartbeatRunScratchEnv(
            existingRuntimeEnv,
            runScratch,
          );
          runtimeConfig = {
            ...runtimeConfig,
            env: {
              ...existingRuntimeEnv,
              ...scratchEnv.env,
            },
          };
          context.paperclipScratch = {
            type: "heartbeat_run",
            dir: runScratch.dir,
            cleanupPolicy: "terminal_run",
            marker: HEARTBEAT_RUN_SCRATCH_MARKER,
            tempKeysApplied: scratchEnv.tempKeysApplied,
          };
        } catch (scratchPrepareError) {
          runScratch = null;
          delete context.paperclipScratch;
          logger.warn(
            {
              err: scratchPrepareError,
              runId: run.id,
              issueId,
              agentId: agent.id,
            },
            "failed to prepare heartbeat run scratch directory; continuing without scratch env",
          );
        }
      } else {
        delete context.paperclipScratch;
      }
      const gitExecution = await prepareHeartbeatGitHubExecution({
        native: agent.adapterType === "paperclip_runner",
        grokBotController: externalProvider === "grok_bot" &&
          (!run.runtimeModeResolvedAt || run.driverKind === "grok_bot_mcp"),
        githubConfigured: githubSelection.configured,
        providerApiPlacement: Boolean(providerApiPlacement),
        agentId: agent.id,
        runId: run.id,
        target: executionTarget,
        cwd: executionWorkspace.cwd,
        env: Object.fromEntries(
          Object.entries(parseObject(runtimeConfig.env)).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        hostCredentials: useHostGitHub,
        // Networking is a controller-owned trust decision, independent of
        // whether GitHub is configured or a credential can be acquired.
        networkAccess:
          trustPreset.kind === "standard" &&
          process.env.PAPERCLIP_RUNNER_NETWORK_ACCESS !== "disabled",
        brokerUrl: configuredPaperclipApiBaseUrl() ?? "",
        createBrokerToken: () => createRuntimeToolsToken({
          agentId: agent.id,
          companyId: agent.companyId,
          runId: run.id,
          responsibleUserId: responsibleUserId ?? "",
          scope: "github_credentials",
        })?.token ?? "",
      }, timePreparation);
      githubLauncherLocation = gitExecution.cleanupLocation;
      runtimeConfig = { ...runtimeConfig, env: gitExecution.env };
      for (const key of MANAGED_GITHUB_TOKEN_KEYS) secretKeys.add(key);
      context.githubAuthenticationMode = useHostGitHub ? "host" : "managed";
      if (!useHostGitHub && !providerApiPlacement) {
        secretKeys.add("PAPERCLIP_GITHUB_BROKER_TOKEN");
      }
      context.paperclipEnvironment = selectedEnvironment && activeEnvironmentLease ? {
        id: selectedEnvironment.id,
        name: selectedEnvironment.name,
        driver: selectedEnvironment.driver,
        leaseId: activeEnvironmentLease.lease.id,
        workspaceRealization,
        sandboxLeaseAcquisition:
          activeEnvironmentLease.lease.metadata?.sandboxLeaseAcquisition ??
          null,
        ...(typeof activeEnvironmentLease.lease.metadata?.remoteCwd === "string"
          ? {
              remoteCwd: activeEnvironmentLease.lease.metadata.remoteCwd,
              host:
                typeof activeEnvironmentLease.lease.metadata?.host === "string"
                  ? activeEnvironmentLease.lease.metadata.host
                  : undefined,
              port:
                typeof activeEnvironmentLease.lease.metadata?.port === "number"
                  ? activeEnvironmentLease.lease.metadata.port
                  : undefined,
              username:
                typeof activeEnvironmentLease.lease.metadata?.username ===
                "string"
                  ? activeEnvironmentLease.lease.metadata.username
                  : undefined,
            }
          : {}),
      } : { placement: providerApiPlacement };
      const runtimeSessionResolution = resolveRuntimeSessionParamsForWorkspace({
        agentId: agent.id,
        previousSessionParams,
        resolvedWorkspace: {
          ...resolvedWorkspace,
          cwd: executionWorkspace.cwd,
        },
      });
      const runtimeSessionParams = runtimeSessionResolution.sessionParams;
      const runtimeWorkspaceWarnings = [
        ...resolvedWorkspace.warnings,
        ...executionWorkspace.warnings,
        ...(runtimeSessionResolution.warning
          ? [runtimeSessionResolution.warning]
          : []),
        ...(requestedShouldReuseExisting &&
        workspaceConfigFreshness.reasons.length > 0
          ? [
              `Execution workspace reuse freshness action "${workspaceConfigFreshness.action}" because ${workspaceConfigFreshness.reasons.join("; ")}.`,
            ]
          : []),
        ...(resetTaskSession && sessionResetReason
          ? [
              taskKey
                ? `Skipping saved session resume for task "${taskKey}" because ${sessionResetReason}.`
                : `Skipping saved session resume because ${sessionResetReason}.`,
            ]
          : []),
      ];
      context.paperclipWorkspace = {
        cwd: executionWorkspace.cwd,
        source: executionWorkspace.source,
        mode: effectiveExecutionWorkspaceMode,
        strategy: executionWorkspace.strategy,
        projectId: executionWorkspace.projectId,
        workspaceId: executionWorkspace.workspaceId,
        repoUrl: executionWorkspace.repoUrl,
        repoRef: executionWorkspace.repoRef,
        branchName: executionWorkspace.branchName,
        worktreePath: executionWorkspace.worktreePath,
        realization: workspaceRealization,
        agentHome: await (async () => {
          const home = resolveDefaultAgentWorkspaceDir(agent.id);
          await fs.mkdir(home, { recursive: true });
          return home;
        })(),
      };
      context.paperclipWorkspaces = buildRunWorkspaceHints(resolvedWorkspace);
      // Emit exactly one requested-vs-synced observability line for the referenced-project set. A run
      // with no referenced project stays silent, so this adds no noise to the anchor-only default. The
      // per-drop human warning already rides `runtimeWorkspaceWarnings`; this line carries the counts
      // and the per-failure reason for a partial sync.
      const referencedProjectObservability =
        buildReferencedProjectRunObservability({
          syncedProjectIds: resolvedWorkspace.runnerTaskProjectIds?.filter(id => id !== resolvedWorkspace.projectId) ?? resolvedWorkspace.additionalWorkspaces.map(
            (additional) => additional.projectId,
          ),
          failures: resolvedWorkspace.referencedProjectFailures,
        });
      if (referencedProjectObservability.referenced_projects_requested > 0) {
        logger.info(
          {
            runId: run.id,
            companyId: agent.companyId,
            issueId: issueRef?.id ?? null,
            ...referencedProjectObservability,
          },
          "run referenced-project sync",
        );
      }
      // The wake payload is built before the execution workspace is resolved, so
      // attach the branch pin here; the shared wake-prompt renderer surfaces it as
      // a one-time "stay on this branch" hint on non-resumed sessions.
      if (executionWorkspace.branchName) {
        const wakePayloadForWorkspace = parseObject(
          context[PAPERCLIP_WAKE_PAYLOAD_KEY],
        );
        context[PAPERCLIP_WAKE_PAYLOAD_KEY] = {
          ...wakePayloadForWorkspace,
          executionWorkspace: { branchName: executionWorkspace.branchName },
        };
      }
      prepareHeartbeatRuntimeServiceIntents({ hostExecutionWorkspaceConfig, context, trustPreset });
      if (
        !issueContext && executionWorkspace.projectId &&
        !readNonEmptyString(context.projectId)
      ) {
        context.projectId = executionWorkspace.projectId;
      }
      const {
        previousSessionDisplayId, runtimeSessionParamsForAdapter, runtimeForAdapter, configFreshnessResultMetadata, sessionCompaction,
      } = await resolveHeartbeatAdapterSession({
        agent,
        task: { context, taskKey, issueId, continuationSummary, executionContinuation },
        session: { runtime, taskSession, sessionCodec, explicitResumeSessionDisplayId, runtimeSessionParams, managedAiRuntime, prepared: preparedSession },
        workspace: {
          latestWorkspaceConfigMetadata, workspaceConfigFreshness, reusedExecutionWorkspace, resolvedWorkspaceReusePolicy,
          persistedExecutionWorkspace, runtimeWorkspaceWarnings, requestedShouldReuseExisting, workspaceReuseRequest,
        },
        evaluateSessionCompaction: (req) =>
          prestartedCompactionPromise &&
          req.agent.id === agent.id &&
          req.sessionId === earlyCompactionSessionId &&
          req.issueId === issueId &&
          (req.continuationSummaryBody ?? null) === earlyCompactionBody
            ? prestartedCompactionPromise
            : evaluateSessionCompaction(req),
      });
      setRunStartupSessionResumed(
        run.id,
        Boolean(runtimeForAdapter.sessionDisplayId ?? runtimeForAdapter.sessionId) ||
          Boolean(
            run.nativeSessionId &&
              !preparedSession.resetTaskSession &&
              !sessionCompaction.rotate &&
              preparedSession.taskSessionCredentialCompatible,
          ),
      );

      const runOutput = createHeartbeatRunOutput(db, {
        run, runId, issueId, runLogStore, identityRedactor, secretKeys,
        appendRunEvent, appendRunEventBatch, getCurrentUserRedactionOptions,
        assertWriterAuthority: createRunLogWriterAuthority(db, run, runOptions.nativeLeaseOwner),
        runtimeLogSecretValues: observabilitySecretValues(observability),
        retainedOutputSecretValues: () => createRunOutputSecretStore(db).valuesForRun(run.companyId, run.id),
        deferNativeLogRecovery: runOptions.nativeRestartRecovery?.kind === "reattach_remote_runner",
        signal: executionControl.controller.signal,
      });
      const goalCheckpointSession: {
        current: {
          params: Record<string, unknown>;
          displayId: string;
        } | null;
      } = { current: null };
      try {
        const startedAt = run.startedAt ?? new Date();
        if (
          agent.adapterType === "paperclip_runner" &&
          !runOptions.nativeRestartRecovery &&
          !runOptions.nativeLeaseOwner
        ) {
          await preEncryptOutputSecretRedactionsForContext(
            context,
            identityRedactor.secretSources,
          );
        }
        const prestartedNativeSelectionReads =
          earlyNativeSelectionReads ??
          prestartHeartbeatNativeRuntimeSelectionReads(db, {
            run,
            agent,
            issueRef,
            persistedNativeExecutionInput,
            nativeRestartRecovery: runOptions.nativeRestartRecovery,
            nativeLeaseOwner: runOptions.nativeLeaseOwner,
            isDotRun,
            taskResumeSessionId: preparedSession.taskResumeSessionId,
            context,
            executionContinuation,
            safeWakeComments,
            safeWakeCommentContext,
            paperclipWakePayload,
          });
        const sessionIdBefore =
          runtimeForAdapter.sessionDisplayId ?? runtimeForAdapter.sessionId;
        const adapterEnv = Object.fromEntries(
          Object.entries(parseObject(runtimeConfig.env)).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === "string" && typeof entry[1] === "string",
          ),
        );
        const adapter = getServerAdapter(agent.adapterType);
        const canAttemptFusedWarmStart =
          agent.adapterType === "paperclip_runner" &&
          Boolean(issueRef) &&
          !isDotRun &&
          Boolean(run.nativeSessionId ?? preparedSession.taskResumeSessionId) &&
          Boolean(prestartedNativeSelectionReads.reads.previousNativeRunPromise) &&
          Boolean(prestartedNativeSelectionReads.reads.completionContractCandidatePromise) &&
          !persistedNativeExecutionInput &&
          !runOptions.nativeRestartRecovery &&
          !runOptions.nativeLeaseOwner &&
          !options.beforeNativeRuntimeSelection &&
          isNewRunLog(run) &&
          !DIRECT_NON_INVOKABLE_STATUSES.has(agent.status) &&
          agent.lifecycleState === "ready" &&
          typeof runOutput.prepareLogHandle === "function" &&
          runScopedMentionedSkillKeys.length === 0 &&
          runtimeWorkspaceWarnings.length === 0 &&
          Object.keys(parseObject(hostExecutionWorkspaceConfig.workspaceRuntime)).length === 0;
        const provisionalNativeResolution = canAttemptFusedWarmStart
          ? (() => {
              try {
                return resolveHeartbeatNativeRuntimeMode({
                  persisted: run,
                  enabled: true,
                  museEnabled: resolvedInstanceSettings.experimental.enableMuse === true,
                  grokEnabled: resolvedInstanceSettings.experimental.enableGrokBot === true,
                  duetEnabled: resolvedInstanceSettings.experimental.enableClaudeDuet === true,
                  dotEnabled: resolvedInstanceSettings.experimental.enableOpenAiDot === true,
                  runtimeConfig: agent.runtimeConfig,
                  adapterConfig: agent.adapterConfig,
                  agent: {
                    id: agent.id,
                    companyId: agent.companyId,
                    status: "running",
                    adapterType: agent.adapterType,
                  },
                  issue: issueRef,
                  target: executionTarget,
                  workspaceId: persistedExecutionWorkspace?.id ?? null,
                });
              } catch {
                return null;
              }
            })()
          : null;
        const canFuseWarmNativeExecutionStart =
          canAttemptFusedWarmStart &&
          provisionalNativeResolution?.kind === "native" &&
          !["muse_external", "openai_dot_mcp", "grok_bot_mcp", "claude_duet_mcp"].includes(
            provisionalNativeResolution.profile.backend,
          );

        let runningAgent: typeof agents.$inferSelect | null = null;
        let handlePersistedOnRun = false;
        let fusedPreparedLogPatch: Awaited<ReturnType<typeof runOutput.prepareLogHandle>> | null = null;
        if (canFuseWarmNativeExecutionStart) {
          fusedPreparedLogPatch = await runOutput.prepareLogHandle(run);
        } else {
          try {
            ({ run, runningAgent, handlePersistedOnRun } = await startInvokableHeartbeatExecution(db, {
              run,
              agent,
              startedAt,
              sessionIdBefore,
              context,
              nonInvokableStatuses: DIRECT_NON_INVOKABLE_STATUSES,
              runOutput,
              finalizeLogHandleOnAbort: async (h) => {
                await runLogStore.finalize(h);
              },
              timeExecutionStart: (work) => timePreparation("execution_start", work),
            }));
          } catch (startErr) {
            await prestartedNativeSelectionReads.settle();
            throw startErr;
          }

          if (!runningAgent) {
            await cancelAbortedUninvokableHeartbeatExecution({
              run,
              agent,
              settleBackgroundReads: () => prestartedNativeSelectionReads.settle(),
              setRunStatus,
              mergeStopMetadata: mergeRunStopMetadataForAgent,
              setWakeupStatus,
              releaseIssueExecutionAndPromote,
            });
            return;
          }

          publishLiveEvent({
            companyId: runningAgent.companyId,
            type: "agent.status",
            payload: {
              agentId: runningAgent.id,
              status: runningAgent.status,
              outcome: "running",
            },
          });
        }

        const durableGoalControlRun =
          readNonEmptyString(context.goalControlRequestId) !== null ||
          context.resumeSessionGoalHeartbeat === true;
        // Compaction resumes a runner session; a direct adapter would run it as a prompt.
        if (isContextCompactionRun(context) && agent.adapterType !== "paperclip_runner") {
          throw new Error("context_compaction_requires_paperclip_runner");
        }
        // Goals must use the selected durable runner, never silently convert a
        // direct adapter or let an old goal-control wake become a normal prompt.
        if (durableGoalControlRun && agent.adapterType !== "paperclip_runner") {
          const requestId = readNonEmptyString(context.goalControlRequestId);
          if (issueRef && requestId) {
            await failRunnerGoalAction(
              db,
              {
                companyId: run.companyId,
                issueId: issueRef.id,
                agentId: agent.id,
                adapterType: agent.adapterType,
              },
              requestId,
              "direct_adapter_goal_controller_unavailable",
            );
          }
          throw new Error("direct_adapter_goal_controller_unavailable");
        }
        // Runtime selection is immutable once persisted so already-native runs keep their recovery path.
        const nativeRuntimeResolution =
          canFuseWarmNativeExecutionStart && provisionalNativeResolution
            ? provisionalNativeResolution
            : resolveHeartbeatNativeRuntimeMode({
                persisted: run,
                enabled: true,
                museEnabled: resolvedInstanceSettings.experimental.enableMuse === true,
                grokEnabled: resolvedInstanceSettings.experimental.enableGrokBot === true,
                duetEnabled: resolvedInstanceSettings.experimental.enableClaudeDuet === true,
                dotEnabled: resolvedInstanceSettings.experimental.enableOpenAiDot === true,
                runtimeConfig: agent.runtimeConfig,
                adapterConfig: agent.adapterConfig,
                agent: {
                  id: agent.id,
                  companyId: agent.companyId,
                  status: runningAgent?.status ?? "running",
                  adapterType: agent.adapterType,
                },
                issue: issueRef,
                target: executionTarget,
                workspaceId: persistedExecutionWorkspace?.id ?? null,
              });
        const hasInstructionFilesystem = nativeRuntimeResolution.kind !== "native"
          ? adapter.supportsInstructionsBundle === true
          : nativeRuntimeHasInstructionFilesystem(nativeRuntimeResolution.profile.backend);
        const validateAdapterWorkspace = () =>
          timePreparation("workspace_validation", () => assertGitSensitiveAdapterWorkspaceValid({
            adapterType: agent.adapterType,
            agentId: agent.id,
            issue: issueRef
              ? {
                  id: issueRef.id,
                  identifier: issueRef.identifier,
                  projectId: issueRef.projectId,
                  projectWorkspaceId: issueRef.projectWorkspaceId,
                }
              : null,
            resolvedWorkspace,
            executionWorkspace,
            persistedExecutionWorkspace,
            executionTarget,
            environmentDriver: selectedEnvironment?.driver ?? "provider_api",
            leaseMetadata: activeEnvironmentLease?.lease.metadata ?? {},
          }));

        let settledRunStartOutput: Awaited<ReturnType<typeof runOutput.begin>> | null = null;
        let runStartedEventPromise: Promise<void> = Promise.resolve();
        let runOutputAndWorkspacePromise: Promise<
          [
            PromiseSettledResult<Awaited<ReturnType<typeof runOutput.begin>>>,
            PromiseSettledResult<void>,
          ]
        > | null = null;
        let runStartWavePromise: Promise<unknown> = Promise.resolve();
        if (!canFuseWarmNativeExecutionStart) {
          const currentRun = run;
          runStartedEventPromise = timePreparation("execution_start", () =>
            appendRunEvent(currentRun, {
              eventType: "lifecycle",
              stream: "system",
              level: "info",
              message: "run started",
            }),
          );
          runStartedEventPromise.catch(() => {});
          runOutputAndWorkspacePromise = Promise.allSettled([
            timePreparation("run_output", () =>
              runOutput.begin(
                currentRun,
                handlePersistedOnRun ? { handlePersistedOnRun: true } : undefined,
              ),
            ),
            validateAdapterWorkspace(),
          ]);
          runStartWavePromise = Promise.allSettled([
            runStartedEventPromise,
            runOutputAndWorkspacePromise,
          ]);
        }
        let runOutputReadyPromise: Promise<Awaited<ReturnType<typeof runOutput.begin>>> | null = null;
        const ensureRunOutputAndValidationReady = () =>
          (runOutputReadyPromise ??= (async () => {
            if (settledRunStartOutput) return settledRunStartOutput;
            const [runOutputBeginResult, workspaceValidationResult] = await runOutputAndWorkspacePromise!;
            if (runOutputBeginResult.status === "rejected") throw runOutputBeginResult.reason;
            const output = runOutputBeginResult.value;
            if (runScopedMentionedSkillKeys.length > 0) {
              await output.onLog(
                "stdout",
                `[paperclip] Enabled run-scoped skills from issue mentions: ${runScopedMentionedSkillKeys.join(", ")}\n`,
              );
            }
            for (const warning of runtimeWorkspaceWarnings) {
              const logEntry = formatRuntimeWorkspaceWarningLog(warning);
              await output.onLog(logEntry.stream, logEntry.chunk);
            }
            if (workspaceValidationResult.status === "rejected") throw workspaceValidationResult.reason;
            settledRunStartOutput = output;
            return output;
          })());
        let runStartFinalizedPromise: Promise<Awaited<ReturnType<typeof runOutput.begin>>> | null = null;
        const ensureRunStartReady = () =>
          (runStartFinalizedPromise ??= (async () => {
            if (settledRunStartOutput && canFuseWarmNativeExecutionStart) {
              return settledRunStartOutput;
            }
            const [output, eventSettled] = await Promise.all([
              ensureRunOutputAndValidationReady(),
              runStartedEventPromise.then(
                () => ({ status: "fulfilled" as const }),
                (reason) => ({ status: "rejected" as const, reason }),
              ),
            ]);
            if (eventSettled.status === "rejected") throw eventSettled.reason;
            return output;
          })());
        const canOverlapRunStartWithRuntimeSelection =
          nativeRuntimeResolution.kind === "native" &&
          runScopedMentionedSkillKeys.length === 0 &&
          runtimeWorkspaceWarnings.length === 0 &&
          Object.keys(parseObject(hostExecutionWorkspaceConfig.workspaceRuntime)).length === 0;
        const wakeCommentIdSet = new Set(safeWakeComments.map((c) => c.id));
        const isPureDirectHumanWake =
          run.invocationSource === "on_demand" &&
          !run.retryOfRunId &&
          !parseObject(context).interactionOrigin &&
          (executionContinuation?.messages ?? [])
            .filter((m) => wakeCommentIdSet.has(m.id))
            .every((m) => m.authorType === "user" && !m.createdByRunId);
        let prestartedInteractionDeniedCheck =
          null as PrestartedUserInteractionDeliveryCheck | null;
        const maybeStartFastCommitUserInteractionCheck = () => {
          if (prestartedInteractionDeniedCheck) return;
          prestartedInteractionDeniedCheck =
            startFastCommitUserInteractionDeliveryCheck(db, {
              getCurrentRun: () => run,
              context,
              isPureDirectHumanWake,
            });
        };
        const runRuntimeSelection = (
          overrides: Pick<
            Parameters<typeof prepareAndSelectHeartbeatRuntime>[1],
            | "onAdapterEvent"
            | "beforeRuntimeSelectionCommit"
            | "afterRuntimeSelectionCommit"
            | "onBeforeFastWarmCommit"
            | "deferredExecutionStart"
          >,
        ) =>
          prepareAndSelectHeartbeatRuntime(db, {
            run,
            agent,
            nativeRuntimeResolution,
            prestartedReads: prestartedNativeSelectionReads.reads,
            task: {
              issueRef,
              issueContext,
              context,
              executionContinuation,
              safeWakeComments,
              safeWakeCommentContext,
              paperclipWakePayload,
              acceptedPlanContinuationWake,
            },
            session: {
              persistedNativeExecutionInput,
              persistedRunnerProfile,
              taskResumeSessionId: preparedSession.taskResumeSessionId,
              isFailedChatRunRetry,
              getFreshSessionHandoff,
            },
            workspace: {
              persistedExecutionWorkspace,
              executionWorkspace,
              executionTarget,
              activeEnvironmentLease,
              isDotRun,
              projectRepositoryPaths,
              onCheckpoint: async (metrics) => {
                await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
                  message: "workspace_checkpoint", payload: { phase: "workspace_checkpoint", ...metrics } });
              },
              onPhase: async (name, work) => {
                if (isWorkspaceSyncDetailPhase(name)) return measureWorkspaceSyncPhase(name, work);
                const started = Date.now();
                try { return await measureWorkspaceSyncPhase(name, work); }
                finally { await measureRunPhase("workspace_sync.progress", () => appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
                  message: name, payload: { phase: name, durationMs: Date.now() - started } })); }
              },
            },
            config: {
              runtimeConfig,
              runtimeSkillEntries,
              runScopedMentionedSkillKeys,
              configuredSecretNames: configuredSecretEnvironment(
                configuredEnvironmentProjection(configuredTaskEnvironment, secretKeys),
              ).map(secret => secret.name),
              instructionCopy: preparedInstructions.instructionCopy,
              agentIdentity,
              issueAssigneeOverrides,
              resolvedConfig,
              managedAiRuntime,
              codeModeEnabled: context.paperclipCodeModeEnabled === true,
              interactiveDecisionViewsEnabled: context.paperclipInteractiveDecisionViewsEnabled === true,
              installableRoutinesEnabled: context.paperclipInstallableRoutinesEnabled === true,
            },
            recovery: runOptions,
            trace: { providerTraceRequested, providerTraceCapture },
            issuesSvc,
            runtimeEnv,
            beforeNativeRuntimeSelection: options.beforeNativeRuntimeSelection,
            ...overrides,
            onNativeLifecycleSelected: (telemetry) => {
              nativeLifecycleTelemetryForRun = telemetry;
            },
            onProviderResourceDisposition: (disposition) => {
              providerResourceDispositionForRun = disposition;
            },
            onNativeOwnershipHeld: () => {
              nativeOwnershipHeld = true;
            },
            stopControllerLease: () => controllerLease.stop(),
          }, {
            measure: timePreparation,
            prepareInstructions: async nativeLifecyclePolicy => {
              runtimeConfig = await prepareWithAgentDirectoryDeferral(() => preparedInstructions.prepare({ runtimeConfig, nativeRuntimeResolution, hasInstructionFilesystem, nativeLifecyclePolicy }),
                { waitMs: runOptions.nativeRestartRecovery ? REATTACH_AGENT_DIRECTORY_WAIT_MS : 0 });
              return { runtimeConfig, instructionCopy: preparedInstructions.instructionCopy };
            },
          });
        let runtimeServices: Awaited<ReturnType<typeof startHeartbeatRuntimeServices>>;
        let runtimeSelection: Awaited<ReturnType<typeof prepareAndSelectHeartbeatRuntime>>;
        if (canFuseWarmNativeExecutionStart && fusedPreparedLogPatch) {
          let workspaceValidatedPromise: Promise<void> | null = null;
          const ensureWorkspaceValidatedOnce = () =>
            (workspaceValidatedPromise ??= validateAdapterWorkspace());
          try {
            runtimeSelection = await runRuntimeSelection({
              beforeRuntimeSelectionCommit: async () => {
                await ensureWorkspaceValidatedOnce();
              },
              onBeforeFastWarmCommit: maybeStartFastCommitUserInteractionCheck,
              deferredExecutionStart: buildFusedWarmDeferredExecutionStart(db, {
                getRun: () => run,
                setRun: (next) => {
                  run = next;
                },
                agent,
                startedAt,
                sessionIdBefore,
                getContextSnapshot: () => context,
                fusedPreparedLogPatch,
                nonInvokableStatuses: DIRECT_NON_INVOKABLE_STATUSES,
                runOutput,
                finalizeLogHandleOnAbort: async (h) => {
                  await runLogStore.finalize(h);
                },
                timeExecutionStart: (work) => timePreparation("execution_start", work),
                timeRunOutput: (work) => timePreparation("run_output", work),
                ensureWorkspaceValidatedOnce,
                appendRunStartedEvent: (r) =>
                  appendRunEvent(r, {
                    eventType: "lifecycle",
                    stream: "system",
                    level: "info",
                    message: "run started",
                  }),
                publishPersistedRunStartedEvent: (r, seq, at) =>
                  runLifecycle.publishAlreadyPersistedRunEvent(
                    r,
                    {
                      eventType: "lifecycle",
                      stream: "system",
                      level: "info",
                      message: "run started",
                    },
                    seq,
                    at,
                  ),
                setSettledOutput: (output) => {
                  settledRunStartOutput = output;
                },
                abortOnNotInvokable: async (abortedRun) => {
                  await prestartedInteractionDeniedCheck?.settle();
                  prestartedInteractionDeniedCheck = null;
                  await cancelAbortedUninvokableHeartbeatExecution({
                    run: abortedRun,
                    agent,
                    settleBackgroundReads: () => prestartedNativeSelectionReads.settle(),
                    setRunStatus,
                    mergeStopMetadata: mergeRunStopMetadataForAgent,
                    setWakeupStatus,
                    releaseIssueExecutionAndPromote,
                  });
                },
              }),
              onAdapterEvent: async (event) => {
                return settledRunStartOutput!.onAdapterEvent(event);
              },
            });
          } catch (error) {
            await prestartedInteractionDeniedCheck?.settle();
            prestartedInteractionDeniedCheck = null;
            if (!settledRunStartOutput && runOutput.handle) {
              await runLogStore.finalize(runOutput.handle).catch(() => {});
            }
            throw error;
          }
          if (!runtimeSelection.selected) {
            await prestartedInteractionDeniedCheck?.settle();
            return;
          }
          runtimeServices = await timePreparation("runtime_services", () => startHeartbeatRuntimeServices(db, {
            run, agent, issueId, issueRef, executionWorkspace, context, issuesSvc, onLog: settledRunStartOutput!.onLog,
            persistedExecutionWorkspace, hostExecutionWorkspaceConfig, skipHostProvision, adapterEnv, workspaceOperationRecorder,
          }));
        } else if (canOverlapRunStartWithRuntimeSelection) {
          try {
            runtimeSelection = await runRuntimeSelection({
              beforeRuntimeSelectionCommit: async () => {
                await ensureRunOutputAndValidationReady();
              },
              afterRuntimeSelectionCommit: async () => {
                await ensureRunStartReady();
              },
              onBeforeFastWarmCommit: maybeStartFastCommitUserInteractionCheck,
              onAdapterEvent: async (event) => {
                const output = settledRunStartOutput ?? await ensureRunStartReady();
                return output.onAdapterEvent(event);
              },
            });
          } catch (error) {
            await Promise.allSettled([
              runStartWavePromise,
              ...(prestartedInteractionDeniedCheck
                ? [prestartedInteractionDeniedCheck.settle()]
                : []),
            ]);
            throw error;
          }
          const readyOutput = await ensureRunStartReady();
          runtimeServices = await timePreparation("runtime_services", () => startHeartbeatRuntimeServices(db, {
            run, agent, issueId, issueRef, executionWorkspace, context, issuesSvc, onLog: readyOutput.onLog,
            persistedExecutionWorkspace, hostExecutionWorkspaceConfig, skipHostProvision, adapterEnv, workspaceOperationRecorder,
          }));
        } else {
          const readyOutput = await ensureRunStartReady();
          runtimeServices = await timePreparation("runtime_services", () => startHeartbeatRuntimeServices(db, {
            run, agent, issueId, issueRef, executionWorkspace, context, issuesSvc, onLog: readyOutput.onLog,
            persistedExecutionWorkspace, hostExecutionWorkspaceConfig, skipHostProvision, adapterEnv, workspaceOperationRecorder,
          }));
          try {
            runtimeSelection = await runRuntimeSelection({
              onAdapterEvent: readyOutput.onAdapterEvent,
            });
          } catch (error) {
            await prestartedInteractionDeniedCheck?.settle();
            throw error;
          }
        }
        const { currentUserRedactionOptions, appendIdentityRedactedLog, onLog, onPersistedNativeLog, onAdapterMeta, onAdapterEvent, onAdapterEventBatch } =
          settledRunStartOutput!;
        if (!runtimeSelection.selected) {
          await prestartedInteractionDeniedCheck?.settle();
          return;
        }
        const {
          nativeExecution,
          nativeRunnerInstanceId,
          brandNewNativeSession,
          getNativeFreshSessionHandoff,
          pluginTaskDescription: selectedPluginTaskDescription,
          toolRefreshOnResume: selectedToolRefreshOnResume,
        } = runtimeSelection;
        if (
          nativeExecution &&
          usesLiveApps(nativeExecution) &&
          !readNativeReviewAssignmentContext(context) &&
          nativeExecution.task.workMode !== "skill_test" &&
          !runOptions.nativeRestartRecovery
        ) {
          prefetchLiveAppsForRun(run.id, db, nativeExecution);
        }
        nativeWorkspaceSync = runtimeSelection.nativeWorkspaceSync;
        const knownZeroWakeAndIssueAttachments = hasVerifiedZeroWakeAndIssueAttachments({
          issueId,
          context,
          safeWakeComments,
          wave1,
        });
        const execution = await measureRunPhase("execution.runtime", () => executeHeartbeatRuntime(db, {
          run, agent, options,
          task: {
            issueRef,
            issueContext,
            context,
            issueId,
            taskKey,
            executionContinuation,
          },
          runtime: {
            nativeRuntimeResolution,
            nativeExecution,
            nativeRunnerInstanceId,
            brandNewNativeSession,
            knownZeroWakeAndIssueAttachments,
            adapter,
            runtimeForAdapter,
            getNativeFreshSessionHandoff,
            pluginTaskDescription: selectedPluginTaskDescription,
            toolRefreshOnResume: selectedToolRefreshOnResume,
            getFreshSessionHandoff,
            runOptions,
          },
          workspace: {
            persistedExecutionWorkspace,
            executionWorkspace,
            executionTarget,
            workspaceOperationRecorder,
            nativeWorkspaceSync,
            workspaceRestoreSource,
            remoteExecution,
          },
          config: {
            runtimeConfig,
            resolvedConfig,
            resolvedInstanceSettings,
            configuredTaskEnvironment,
            secretKeys,
            adapterEnv,
            agentIdentity,
            observability,
            managedAiRuntime,
            runtimeEnv,
            useHostGitHub,
            githubSelection,
          },
          session: {
            runtimeSessionParamsForAdapter,
            configuredModel,
            sessionConfigMetadata,
            goalCheckpointSession,
          },
          instructions: {
            nativeInstructionWorkingCopy: preparedInstructions.nativeInstructionWorkingCopy,
            collectStoppedInstructions: preparedInstructions.collectStoppedInstructions,
            nativeInstructionReservation: preparedInstructions.nativeInstructionReservation,
            releaseInstructionCopy,
            get instructionCopy() { return preparedInstructions.instructionCopy; },
            getInstructionSave: preparedInstructions.getInstructionSave,
          },
          trace: {
            providerTraceCapture,
            nativeRunnerPreparationSpans,
            attestedQuestionResponseAtMs,
            attemptStartedAtMs,
            environmentAcquireStartedAtMs,
            environmentRealizeEndedAtMs,
          },
          control: {
            executionControl,
            executionPhaseContext,
            prestartedInteractionDeniedCheck,
            dispatchResolvedInteractionContinuationWithAtomicGate,
          },
          output: {
            identityRedactor,
            appendIdentityRedactedLog,
            onLog,
            onPersistedNativeLog,
            onAdapterEvent,
            onAdapterEventBatch,
            onAdapterMeta,
          },
          services: {
            executionWorkspacesSvc,
            instanceSettings,
            envOrchestrator,
            upsertTaskSession,
            getRun,
            cancelRunInternal,
            enqueueWakeup,
            persistRunProcessMetadata,
            recordCurrentHeartbeatRunRuntimeProgress,
            dispatchPendingNativeStatusWakeups,
          },
          effects: {
            onUsageCaptureReady: (value) => { persistUsageCaptureFailure = value; },
            onNativeDispatchStarted: () => { nativeDispatchStarted = true; },
            onTaskSessionPublicationReady: (value) => { taskSessionPublication = value; },
            onLegacyAdapterEntered: () => {
              legacyAdapterEntered = true;
              // A direct adapter reports its own progress from here on.
              try { endRunStartup(run.id); } catch { /* Status display never blocks dispatch. */ }
              legacyLocalAdapterEntered = legacyAdapterNeedsLocalProcessSettlement({
                adapterType: adapter.type, executionTargetKind: executionTarget?.kind,
              });
            },
            onNativeWorkspaceFinalizeScheduled: () => { nativeWorkspaceFinalizeScheduled = true; },
            onNativeSessionResumeScheduled: () => { nativeSessionResumeScheduled = true; },
            onNativeOwnershipHeld: () => { nativeOwnershipHeld = true; },
            onProviderResourceDisposition: (value) => { providerResourceDispositionForRun = value; },
            onWorkspaceRestoreFailure: (evidence) => { requiredWorkspaceRestoreEvidence = evidence; },
          },
        }));
        if (!execution.dispatched) return;
        const { adapterResult } = execution;
        // Reconcile the referenced-project set against the real remote staging outcome. A referenced
        // project can pass authorization and clone locally at run prep, then fail to stage into the
        // sandbox during execution. The run-prep observability above counts such a project as synced,
        // so emit a second, stage-time line that counts each staging failure as a first-class
        // `staging` failure. The synced set is the resolved referenced projects minus the ones that
        // failed to stage. A run with no staging failure stays silent, so the anchor-only and
        // fully-synced paths add no noise.
        const referencedProjectStagingFailures =
          adapterResult.referencedProjectStagingFailures ?? [];
        if (referencedProjectStagingFailures.length > 0) {
          const stagingFailedProjectIds = new Set(
            referencedProjectStagingFailures.map(
              (failure) => failure.projectId,
            ),
          );
          const stagedProjectObservability =
            buildReferencedProjectRunObservability({
              syncedProjectIds: resolvedWorkspace.additionalWorkspaces
                .map((additional) => additional.projectId)
                .filter((projectId) => !stagingFailedProjectIds.has(projectId)),
              failures: referencedProjectStagingFailures.map((failure) => ({
                projectId: failure.projectId,
                reason: "staging" as const,
                error: failure.error,
              })),
            });
          logger.info(
            {
              runId: run.id,
              companyId: agent.companyId,
              issueId: issueRef?.id ?? null,
              ...stagedProjectObservability,
            },
            "run referenced-project remote staging",
          );
        }
        await recordHeartbeatAdapterRuntimeServices(db, {
          run, agent, issueId, issueRef, executionWorkspace, context, issuesSvc, onLog,
          adapterResult, runtimeServices,
        });
        if (deferredWorkspaceBackgroundPromises.length > 0) {
          const settledDeferred = await Promise.allSettled(deferredWorkspaceBackgroundPromises);
          deferredWorkspaceBackgroundPromises = [];
          const rejectedDeferred = settledDeferred.find(
            (res): res is PromiseRejectedResult => res.status === "rejected",
          );
          if (rejectedDeferred) throw rejectedDeferred.reason;
        }
        await measureRunPhase("completion.run", () => runCompletion.completeRun({
          run, agent, issueId, issueRef, signal: executionControl.controller.signal,
          output: runOutput,
          session: { runtimeForAdapter, previousSessionParams, taskKey, configuredModel, sessionConfigMetadata },
          readFailureReportSecrets,
          adapterResult, sessionCodec, taskSessionForRun, sessionCompaction,
          configFreshnessResultMetadata, runLedgerScope, currentUserRedactionOptions,
          providerTraceCapture: providerTraceCapture !== null,
          onProviderTraceFinalized: () => { providerTraceFinalized = true; },
          issueContext,
          resolvedAiConnectionId:
            managedAiRuntime?.attribution?.connectionId ??
            (aiBinding && "connectionId" in aiBinding ? aiBinding.connectionId : undefined),
          onLog,
        }));
      } catch (err) {
        await persistUsageCaptureFailure?.();
        const agentDirectoryDeferral = await deferRunForBusyAgentDirectory(db, {
          run, error: err, leaseOwner: runOptions.nativeLeaseOwner, restartRecovery: runOptions.nativeRestartRecovery,
          schedule: (runId, retryAt, mode) => scheduleNativeSessionResumeDispatch(runId, retryAt, mode),
          record: retryAt => appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
            message: "Another run of this agent is still using its files; this run continues when it finishes",
            payload: { retryReasonCode: "agent_directory_operation_busy", nextAttemptAt: retryAt.toISOString() } }),
        });
        if (agentDirectoryDeferral === "deferred") {
          nativeSessionResumeScheduled = true;
          return;
        }
        if (agentDirectoryDeferral === "pre_admission") throw err;
        if (err instanceof NativeStartupCleanupPendingError) {
          await requestStartupCleanup(err);
          return;
        }
        if (err instanceof NativeControllerDetachedForRestartError) {
          nativeSessionResumeScheduled = true;
          detachedWithoutHandoff = !shutdownHandedOff() && await ownNativeExecutionLeaseLapsed(db, run)
            .catch(() => false);
          return;
        }
        if (err instanceof NativeRunnerOwnershipUnverifiedError) {
          nativeOwnershipHeld = true;
          const heldRun = await getRun(run.id);
          if (heldRun)
            await markNativeOwnershipUnverified(heldRun, {
              reason: err.reason,
            });
          return;
        }
        if (err instanceof NativeCancellationPendingRecoveryError) {
          await preserveNativeWorkspaceOnFailure();
          // A fresh attempt that never entered dispatch had no provider work and
          // no other controller, so it settles the recorded Stop itself. So does
          // an attempt whose startup the Stop aborted before any provider turn,
          // while this process still coordinates the run. A restart-recovery or
          // reattach attempt may still have a live remote runner; it keeps
          // waiting for that owner's acknowledgement.
          await cancelRunInternal(
            run.id,
            "Recovered durable native run cancellation",
            { nativeStopRecovery: { exitedBeforeDispatch: !nativeDispatchMayHaveStarted(),
              exitedBeforeProviderTurn: err.beforeProviderTurn } },
          );
          return;
        }
        if (!legacyAdapterEntered && !nativeDispatchStarted && isRunCancellationRefusal(err)) {
          const stopping = await getRun(run.id, { includeExecutionEvidence: true });
          const requested = readRunCancellation(stopping?.resultJson);
          const startup = parseObject(stopping?.resultJson?.startupCancellation);
          if (stopping?.runtimeMode !== "native" && requested && !startup.budgetEnforcement) {
            const errorCode = readNonEmptyString(startup.errorCode) ?? "cancelled";
            await cancelRunInternal(run.id, requested.reason, {
              expectedStatus: "running",
              errorCode,
              suppressImmediateRecovery: errorCode === "issue_reassigned",
            });
          }
        }
        if (err instanceof NativeSessionResumeScheduledError) {
          const retryMessage =
            err.original instanceof Error
              ? err.original.message
              : String(err.original ?? "");
          const waitingForRetainedOwner = retryMessage === NATIVE_RETAINED_OWNER_WAIT;
          const retryReasonCode = waitingForRetainedOwner ? NATIVE_RETAINED_OWNER_WAIT : /native_finalization_missing/i.test(
            retryMessage,
          )
            ? "semantic_result_missing"
            : "native_session_interrupted";
          const coordinator = await db
            .select({
              nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
              attempt: nativeRunFinalizations.attempt,
              failureDetail: nativeRunFinalizations.failureDetail,
            })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, run.id))
            .limit(1)
            .then((rows) => rows[0] ?? null);
          await appendRunEvent(run, {
            eventType: "lifecycle",
            stream: "system",
            level: "warn",
            message:
              waitingForRetainedOwner ? "native continuation waiting for the retained controller lease"
                : retryReasonCode === "semantic_result_missing"
                ? "provider turn completed without a semantic result; same-run disposition recovery persisted"
                : "native session transport interrupted; same-run resume persisted",
            payload: {
              attempt: coordinator?.attempt ?? null,
              nextAttemptAt: coordinator?.nextAttemptAt?.toISOString() ?? null,
              fallbackSuppressed: true,
              retryReasonCode,
              // The executor has already redacted and bounded this diagnostic
              // before persisting it. Retain it on the immutable transition
              // event as well: a same-run retry reopens the log stream, so the
              // first attempt's stderr must not be the only explanation for
              // why a live warm runner was replaced.
              failureDetail: coordinator?.failureDetail ?? null,
            },
          }).catch(() => undefined);
          const failedAttachment = describeFailedAttachment(
            (coordinator?.failureDetail as { message?: unknown } | null)?.message,
          );
          if (failedAttachment) {
            await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "warn", message: failedAttachment,
              payload: { code: "native_run_attach_failed" } }).catch(() => undefined);
          }
          if (coordinator?.nextAttemptAt) {
            scheduleNativeSessionResumeDispatch(
              run.id,
              coordinator.nextAttemptAt,
            );
          }
          return;
        }
        if (err instanceof NativeWorkspaceFinalizationBusyError
          || err instanceof NativeWorkspaceFinalizationOwnershipLostError) {
          // Another exact owner is finishing copyback, or this owner lost its
          // lock connection. Preserve the accepted result and let reconciliation
          // inspect durable ownership; neither case consumes an export retry.
          logger.info({ runId: run.id, reason: err.message }, "native workspace finalization deferred to its durable owner");
          return;
        }
        if (err instanceof NativeWorkspaceFinalizeScheduledError) {
          const coordinator = await db
            .select({
              nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
              attempt: nativeRunFinalizations.attempt,
            })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, run.id))
            .limit(1)
            .then((rows) => rows[0] ?? null);
          await appendRunEvent(run, {
            eventType: "lifecycle",
            stream: "system",
            level: err.terminalFailure ? "error" : "warn",
            message: err.terminalFailure
              ? err.reasonCode === "workspace_sync_out_failed"
                  ? "native result is durable; automatic workspace copy-back retries stopped and saved work is retained for export repair"
                  : "native result is durable, but the sandbox containing unexported workspace changes is unrecoverable"
              : "native result is durable; workspace copy-back will retry without another provider turn",
            payload: {
              attempt: coordinator?.attempt ?? null,
              nextAttemptAt: coordinator?.nextAttemptAt?.toISOString() ?? null,
              fallbackSuppressed: true,
              retryReasonCode: err.reasonCode,
            },
          }).catch(() => undefined);
          if (err.terminalFailure) {
            // The durable coordinator already failed the run, blocked the
            // issue, and cleared its execution lock. Let ordinary teardown
            // release the lease while retaining the sandbox and its unexported work.
            nativeWorkspaceFinalizeScheduled = false;
            providerResourceDispositionForRun = "stop_and_retain";
            await finalizeAgentStatus(
              run.agentId,
              "failed",
              `native_${err.reasonCode}`,
              { wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run) },
            ).catch(() => undefined);
          }
          return;
        }
        if (await leaveToNextController(err)) return;
        // An unretired predecessor on a reused sandbox: no provider work ran,
        // so the next attempt starts on a fresh sandbox restored from the save.
        const predecessorRetirementFallback = await preparePredecessorRetirementFallback(db, run, err).catch(error => {
          logger.warn({ err: error, runId: run.id }, "could not prepare a fresh sandbox for the next attempt; keeping the failed workspace");
          return null;
        });
        if (!predecessorRetirementFallback && !(await preserveNativeWorkspaceOnFailure())) {
          const claim = runOptions.nativeRestartRecovery;
          let releaseFailed = false;
          restartClaimLapsed = claim !== undefined && await releaseLapsedNativeRestartClaim({ db, companyId: run.companyId, runId: run.id,
            leaseOwner: claim.leaseOwner, controllerGeneration: claim.controllerGeneration, providerAttempt: claim.providerAttempt })
            .catch(releaseError => {
              logger.warn({ err: releaseError, runId: run.id }, "lapsed native restart claim could not be released; restart recovery will reclaim it after expiry");
              releaseFailed = true;
              return false;
            });
          logger.warn({ runId: run.id, err: identityRedactor.redact({ message: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined }), restartClaim: claim?.kind ?? null, restartClaimLapsed },
            restartClaimLapsed ? "native restart claim lapsed during a failed preparation; released it for restart recovery"
              : releaseFailed ? "native run failure left to restart recovery after its claim release failed"
              : "native run failure left to the workspace owner that holds the run");
          return;
        }
        const failed = await runCompletion.failRun({
          run, agent, issueId, issueRef, signal: executionControl.controller.signal,
          output: runOutput,
          session: { runtimeForAdapter, previousSessionParams, taskKey, configuredModel, sessionConfigMetadata },
          readFailureReportSecrets,
          runId, err, identityRedactor, requiredWorkspaceRestoreEvidence, legacyAdapterEntered,
          nativeDispatchMayHaveStarted: nativeDispatchMayHaveStarted(),
          nativeRestartRecovery: runOptions.nativeRestartRecovery,
          nativeLeaseOwner: runOptions.nativeLeaseOwner,
          nativeResumeClaim: runOptions.nativeResumeClaim,
          preparingNativeResume: preparingNativeResume(),
          goalCheckpointSession, previousSessionDisplayId, taskSession, predecessorRetirementFallback,
        });
        // The failed run's workspace could not be proven unchanged: keep it as today.
        if (failed?.preserveFailedWorkspace) await preserveNativeWorkspaceOnFailure();
      }
    } catch (outerErr) {
      if (!nativeDispatchMayHaveStarted()) {
        await budgets.markRunAttemptPreLeaseFailed(run.companyId, {
          agentId: run.agentId,
          projectId: readNonEmptyString(parseObject(run.contextSnapshot).projectId),
          heartbeatRunId: run.id,
          triggerKind: "pre_lease_failed",
        }).catch(() => undefined);
      }
      if (nativeStartupCleanupScheduled || nativeStartupCleanupError || outerErr instanceof NativeStartupCleanupPendingError) {
        const pending = outerErr instanceof NativeStartupCleanupPendingError ? outerErr : nativeStartupCleanupError;
        if (!nativeStartupCleanupScheduled && pending) await requestStartupCleanup(pending).catch(error => {
          logger.warn({ err: error, runId: run.id }, "Native startup cleanup intent will retry through owned recovery");
        });
      } else if (
        nativeOwnershipHeld ||
        outerErr instanceof NativeRunnerOwnershipUnverifiedError
      ) {
        nativeOwnershipHeld = true;
        const heldRun = await getRun(run.id).catch(() => null);
        if (heldRun)
          await markNativeOwnershipUnverified(heldRun, {
            reason:
              outerErr instanceof NativeRunnerOwnershipUnverifiedError
                ? outerErr.reason
                : "adopted_runner_authentication_timeout",
          }).catch(() => undefined);
      } else if (outerErr instanceof StaleExecutionContinuationError) {
        // The queued continuation became obsolete before adapter dispatch.
        // Use cancellation settlement so wakeup, issue ownership, agent state,
        // and notifications agree; do not retry work for the previous owner.
        // A user's message it carried that no run read is saved first, so the
        // release reopens the finished task for it (work-intent outbox). If
        // this fast path fails or the closing run has not settled yet, the
        // ownership reconciler saves it once that run settles.
        await deferUndeliveredCommentsOfStaleRun(db, run).catch(err =>
          logger.warn({ err, runId: run.id }, "could not save the messages of a stale continuation"));
        await cancelRunInternal(run.id, outerErr.code, {
          errorCode: outerErr.code,
          eventMessage: "stale execution continuation cancelled before dispatch",
          suppressImmediateRecovery: true,
        });
      } else if (outerErr instanceof ChatCompletionSupersededError && !nativeDispatchMayHaveStarted()) {
        await cancelRunInternal(run.id, outerErr.code, {
          errorCode: outerErr.code,
          eventMessage: "superseded chat completion turn cancelled before dispatch",
          suppressImmediateRecovery: true,
        });
      } else if (outerErr instanceof AgentDirectoryPreparationDeferral && await finalizeAgentDirectoryBusyDeferral(run, outerErr)
        .catch(deferralErr => {
          logger.error({ err: deferralErr, runId }, "failed to finalize agent-directory deferral");
          return false;
        })) {
        logger.info({ runId }, "run deferred while another run of the agent uses its files");
      } else if (isWorkspaceBusyDeferral(outerErr)) {
        // Expected contention on a shared project workspace, not a
        // failure: park the run as a bounded scheduled retry and leave the
        // holder undisturbed. The finally block below still releases
        // leases, runtime services, and scratch for this run.
        await finalizeWorkspaceBusyDeferral(run, outerErr).catch(
          (deferralErr) => {
            logger.error(
              { err: deferralErr, runId },
              "failed to finalize workspace-busy deferral",
            );
          },
        );
      } else if (!preparationHandedOff() && !legacyAdapterEntered && !nativeDispatchStarted
        && await deferResumedRunForReviewedChatBinding(db, {
          run, error: outerErr, leaseOwner: runOptions.nativeLeaseOwner, restartRecovery: runOptions.nativeRestartRecovery,
          schedule: (runId, retryAt, mode) => scheduleNativeSessionResumeDispatch(runId, retryAt, mode),
          record: retryAt => appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
            message: "The chat conversation for this run is not confirmed yet; this run checks again shortly",
            payload: { retryReasonCode: REVIEWED_CHAT_BINDING_NOT_READY, nextAttemptAt: retryAt.toISOString() } }),
        }).catch(error => {
          logger.warn({ err: error, runId: run.id }, "reviewed chat resume wait could not be scheduled; failing the run");
          return "refused" as const;
        }) === "deferred") {
        // The same run re-proves its chat binding on the next claim; no provider work started.
        nativeSessionResumeScheduled = true;
      } else if (!preparationHandedOff() && !legacyAdapterEntered && !nativeDispatchStarted
        && await deferResumedRunForPluginTaskCleanup(db, {
          run, error: outerErr, leaseOwner: runOptions.nativeLeaseOwner, restartRecovery: runOptions.nativeRestartRecovery,
          schedule: (runId, retryAt, mode) => scheduleNativeSessionResumeDispatch(runId, retryAt, mode),
          record: retryAt => appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
            message: "Previous sandbox cleanup is still finishing; this run checks again shortly",
            payload: { retryReasonCode: NATIVE_PLUGIN_TASK_CLEANUP_WAIT, nextAttemptAt: retryAt.toISOString() } }),
        }).catch(error => {
          logger.warn({ err: error, runId: run.id }, "plugin task cleanup resume wait could not be scheduled; failing the run");
          return "refused" as const;
        }) === "deferred") {
        // The prior plugin task lease has no confirmed stop yet; keep the same run
        // on its bounded retry schedule so cleanup can settle without starting a second task.
        nativeSessionResumeScheduled = true;
      } else if (outerErr instanceof IsolatedRepositorySourceBusy) {
        // A bounded workspace source lock wait ran out while this run was
        // preparing: resource contention, not a failure. The finally block
        // below still releases leases, runtime services, and scratch.
        await finalizeWorkspaceSourceLockWait(run, outerErr, {
          wasIssueAssignee: workspaceWaitWasIssueAssignee,
        }).catch(
          (deferralErr) => {
            logger.error(
              { err: deferralErr, runId },
              "failed to finalize source-lock wait deferral",
            );
          },
        );
        if (runOptions.nativeRestartRecovery && !legacyAdapterEntered && !nativeDispatchStarted)
          await settleFailedNativeRecoveryPreparation(db, { companyId: run.companyId, runId: run.id,
            claim: runOptions.nativeRestartRecovery }).catch(error =>
            logger.warn({ err: error, runId: run.id }, "Failed native recovery preparation could not be settled"));
      } else if (!(await leaveToNextController(outerErr))) {
        const cancelledBeforeDispatch =
          !legacyAdapterEntered &&
          !nativeDispatchStarted &&
          executionControl.controller.signal.aborted &&
          !(executionControl.controller.signal.reason instanceof LegacyControllerLeaseLostError) &&
          (await getRun(run.id).catch(() => null))?.status === "cancelled";
        if (cancelledBeforeDispatch) {
          logger.info({ runId: run.id }, "run preparation stopped after cancellation");
        } else {
          await preserveNativeWorkspaceOnFailure();
          if (!nativeOwnershipHeld && !nativeStartupCleanupScheduled && !nativeStartupCleanupError) {
            await runCompletion.failRunSetup({
              run, runId, outerErr, signal: executionControl.controller.signal,
              providerDispatchStarted: legacyAdapterEntered || nativeDispatchStarted,
              preparingNativeResume: preparingNativeResume(),
              nativeDispatchMayHaveStarted: nativeDispatchMayHaveStarted(),
              identityRedactor, readFailureReportSecrets,
            });
            legacyPreparationFailedBeforeDispatch = !legacyAdapterEntered && !nativeDispatchStarted;
          } else {
            logger.warn({ runId: run.id, err: identityRedactor.redact({ message: outerErr instanceof Error ? outerErr.message : String(outerErr),
              stack: outerErr instanceof Error ? outerErr.stack : undefined }), nativeOwnershipHeld },
            "native run setup failure left to the owner that holds the run");
          }
        }
        // A failed re-preparation must not keep its recovery claim open.
        if (runOptions.nativeRestartRecovery && !legacyAdapterEntered && !nativeDispatchStarted)
          await settleFailedNativeRecoveryPreparation(db, { companyId: run.companyId, runId: run.id,
            claim: runOptions.nativeRestartRecovery }).catch(error =>
            logger.warn({ err: error, runId: run.id }, "Failed native recovery preparation could not be settled"));
      }
    } finally {
      await releaseActiveWave2Lock?.();
      if (deferredWorkspaceBackgroundPromises.length > 0) {
        await Promise.allSettled(deferredWorkspaceBackgroundPromises);
        deferredWorkspaceBackgroundPromises = [];
      }
      let legacyCleanupSettled = false;
      let failedProcessCancellationSeen = failedProcessRunCancellations.has(run.id);
      await instructionWorkingCopy?.nativeInstructionReservation?.release().catch(error => logger.warn({ runId: run.id, err: error }, "Managed warm session preparation cleanup failed"));
      let latestRun = await getRun(run.id).catch(() => null);
      let stoppedResume: typeof latestRun = null;
      if (preparationHandedOff() && (!latestRun || latestRun.status === "running")) nativeSessionResumeScheduled = true;
      nativeOwnershipHeld =
        nativeOwnershipHeld ||
        Boolean(latestRun && isNativeRunnerOwnershipHeld(latestRun));
      const preserveLivePluginAiLease = shouldPreserveLivePluginAiLease({
        currentAttemptDispatched: nativeDispatchStarted || dispatchGateEntered,
        nativeSessionResumeScheduled,
        nativeOwnershipHeld,
        shutdownHandedOff: shutdownHandedOff(),
        latestRunTerminal: Boolean(latestRun && isHeartbeatRunTerminalStatus(latestRun.status)),
      });
      if (managedAiRuntime) {
        await managedAiRuntime
          .cleanup(preserveLivePluginAiLease ? { preservePluginLease: true } : undefined)
          .catch(() => logger.warn({ runId: run.id }, "AI connection refresh or cleanup failed"));
      }
      if (cloudTrialRuntimeCleanup) await cloudTrialRuntimeCleanup().catch(() => logger.warn({ runId: run.id }, "Cloud trial inference proxy cleanup failed"));
      await earlyWarmAiAndAccessPrefetch?.dispose();
      await earlyWarmFingerprintPrefetch?.drain();
      await earlyNativeSelectionReads?.settle().catch(() => undefined);
      await warmPrestartedBudgetReservation
        ?.releaseIfUnconsumed({
          handedOff:
            nativeSessionResumeScheduled ||
            nativeOwnershipHeld ||
            shutdownHandedOff(),
        })
        .catch(() => undefined);
      try {
        if (latestRun && isHeartbeatRunTerminalStatus(latestRun.status)) {
          await writeExecutionControl(db, DELIVERY_QUEUES.executionFinalization, tx => tx
            .update(heartbeatRuns)
            .set({ executionControlDeadlineAt: null })
            .where(eq(heartbeatRuns.id, run.id)), { companyId: run.companyId, runId: run.id });
        }
        // Trace capture is debug-only and must settle independently of every
        // provider outcome. Adapter/setup failures used to skip the success-path
        // finalizer, leaving metadata permanently stuck at `capturing` even when
        // runnerd had already closed (or never managed to write) its sidecar.
        // Same-run native resumes retain the open capture until the resumed
        // execution reaches a true terminal boundary.
        if (
          providerTraceCapture &&
          !providerTraceFinalized &&
          !nativeSessionResumeScheduled
        ) {
          try {
            await traceStore.finalize(run.id, run.companyId);
            providerTraceFinalized = true;
          } catch (traceFinalizeError) {
            logger.warn(
              { err: traceFinalizeError, runId: run.id },
              "provider trace finalization failed during heartbeat teardown",
            );
          }
        }
        // Close the invariant "environment lease released implies the run is
        // terminal". When the teardown reaches this point with the run still
        // running or queued, force a terminal status before the lease is
        // released, so the UI never shows a finished task as "Live".
        if (
          latestRun &&
          !nativeSessionResumeScheduled &&
          !nativeWorkspaceFinalizeScheduled &&
          !nativeOwnershipHeld && !nativeStartupCleanupScheduled && !nativeStartupCleanupError
        ) {
          const disposition = await runLifecycle.terminalizeForLeaseRelease(latestRun, preparingNativeResume()).catch(err => {
            logger.error({ err, runId: run.id }, "failed to terminalize run before environment lease release");
            return null;
          });
          if (disposition) {
            latestRun = disposition.run;
            if (disposition.releaseStoppedResume) stoppedResume = disposition.run;
          }
          if (preparingNativeResume() && latestRun?.status === "cancelled" && !hasRequiredWorkspaceRecovery(latestRun.resultJson)) {
            await preserveNativeWorkspaceOnFailure();
          }
        }
        // Warm retention is earned only by a fully successful turn. A failed,
        // cancelled, or timed-out run stops the reusable sandbox so the next
        // acquisition must revalidate and explicitly resume it.
        nativeOwnershipHeld =
          nativeOwnershipHeld ||
          Boolean(latestRun && isNativeRunnerOwnershipHeld(latestRun));
        providerResourceDispositionForRun =
          providerResourceDispositionForTerminalRun(
            providerResourceDispositionForRun,
            latestRun?.status,
          );
        if (
          !nativeSessionResumeScheduled &&
          !nativeWorkspaceFinalizeScheduled &&
          !nativeOwnershipHeld && !nativeStartupCleanupScheduled && !nativeStartupCleanupError
        ) {
          // Keep launchers during same-run recovery. At a terminal boundary all
          // operations have settled; clean before the remote lease can be stopped.
          if (
            githubLauncherLocation &&
            latestRun &&
            isHeartbeatRunTerminalStatus(latestRun.status)
          ) {
            await cleanupGitHubOperationLaunchers(githubLauncherLocation).catch(
              (err) => {
                logger.warn(
                  { err, runId: run.id },
                  "failed to clean managed GitHub launchers",
                );
              },
            );
          }
          // A retained or unverified process stays above this release boundary.
          // If no stopped-copy capture occurred, preserve an explicit loss report.
          // Never let instruction-copy cleanup errors skip environment lease release.
          await instructionWorkingCopy?.releaseWarmInstructionPreparation?.().catch((err) => {
            logger.warn({ err, runId: run.id }, "failed to release warm instruction preparation during teardown");
          });
          const uncapturedInstructions = await instructionCopies.reportUnavailable(run.companyId, run.id).catch((err) => {
            logger.warn({ err, runId: run.id }, "failed to report unavailable instruction copy during teardown");
            return null;
          });
          if (uncapturedInstructions?.state === "unavailable") {
            await appendRunEvent(run, { eventType: "instruction_save", stream: "system", level: "warn",
              message: "Instruction edits could not be recovered before environment release. No instruction save is claimed.",
              payload: { state: "unavailable", code: uncapturedInstructions.errorCode } }).catch((err) => {
              logger.warn({ err, runId: run.id }, "failed to append unavailable instruction save event during teardown");
            });
          }
          await withAdapterExecutionPhase(executionPhaseContext, "instruction_cleanup", releaseInstructionCopy).catch((err) => {
            logger.warn({ err, runId: run.id }, "failed to clean up instruction copy during teardown");
          });
          await withAdapterExecutionPhase(executionPhaseContext, "lease_release", () => releaseEnvironmentLeasesForRun({
            runId: run.id,
            companyId: run.companyId,
            agentId: run.agentId,
            status: latestRun?.status,
            failureReason: latestRun?.error ?? undefined,
            providerResourceDisposition: providerResourceDispositionForRun,
            nativeLifecycleTelemetry: nativeLifecycleTelemetryForRun,
          }));
          if (taskSessionPublication && latestRun?.status === "cancelled" && latestRun.runtimeMode === "native") {
            await publishStoppedNativeSession(db, run.id, taskSessionPublication)
              .then(outcome => logger.info({ runId: run.id, outcome }, "stopped run's task session"))
              .catch(err => logger.warn({ err, runId: run.id }, "could not keep a stopped run's task session"));
          }
          crashPoint("environment.lease.after_release_before_runtime_services");
          await releaseRuntimeServicesForRun(run.id).catch(() => undefined);
          legacyCleanupSettled = true;
        }
        if (
          runScratch &&
          latestRun &&
          isHeartbeatRunTerminalStatus(latestRun.status)
        ) {
          const scratchForCleanup = runScratch;
          let scratchCleanup: Awaited<
            ReturnType<typeof cleanupHeartbeatRunScratch>
          > | null = null;
          try {
            scratchCleanup = await cleanupHeartbeatRunScratch({
              scratch: scratchForCleanup,
              processGroupId: latestRun.processGroupId,
              isProcessGroupAlive,
            });
          } catch (scratchCleanupError) {
            legacyCleanupSettled = false;
            logger.warn(
              {
                err: scratchCleanupError,
                runId: run.id,
                scratchDir: scratchForCleanup.dir,
              },
              "failed to clean heartbeat run scratch directory",
            );
            await appendRunEvent(latestRun, {
              eventType: "error",
              stream: "system",
              level: "warn",
              message: "run scratch cleanup failed",
              payload: {
                dir: scratchForCleanup.dir,
                error:
                  scratchCleanupError instanceof Error
                    ? scratchCleanupError.message
                    : String(scratchCleanupError),
              },
            }).catch(() => undefined);
          }
          if (scratchCleanup) {
            // Scratch cleanup verifies the owned process group, including
            // grandchildren. The main adapter's exit is not this proof.
            if (!scratchCleanup.removed) legacyCleanupSettled = false;
            await appendRunEvent(latestRun, {
              eventType: "lifecycle",
              stream: "system",
              level: scratchCleanup.removed ? "info" : "warn",
              message: scratchCleanup.removed
                ? "run scratch cleaned"
                : `run scratch cleanup skipped: ${scratchCleanup.reason}`,
              payload: scratchCleanup,
            }).catch((scratchCleanupEventError) => {
              logger.warn(
                {
                  err: scratchCleanupEventError,
                  runId: run.id,
                  scratchDir: scratchForCleanup.dir,
                },
                "failed to record heartbeat run scratch cleanup event",
              );
            });
            // Earlier process attempts of this run (before a restart) left their
            // own scratch directories; the run is terminal, so remove them too.
            if (scratchCleanup.removed) {
              await sweepOrphanedRunScratch({
                runId: run.id,
                resolveRunStates: async (ids) => new Map(ids.map((id) => [id, "terminal" as const])),
              }).catch((sweepError) => {
                logger.warn({ err: sweepError, runId: run.id }, "failed to sweep earlier run scratch attempts");
              });
            }
          }
        }
        if (latestRun?.status === "interrupted" && latestRun.runtimeMode === "legacy" &&
            !latestRun.runtimeModeResolvedAt && latestRun.executionStage === "preparing") {
          latestRun = await settleInterruptedNativeBootstrap(db, { run: latestRun,
            providerDispatchStarted: legacyAdapterEntered || nativeDispatchStarted || nativeOwnershipHeld,
          }) ?? latestRun;
        }
        if (latestRun?.status === "cancelled" && latestRun.runtimeMode === "legacy") {
          const settled = await settleCancelledLegacyPreparation(db, { run: latestRun,
            providerDispatchStarted: legacyAdapterEntered || nativeDispatchStarted || nativeOwnershipHeld,
          });
          latestRun = settled ?? latestRun;
          // A pause may already have been released while this Stop unwound.
          const settledIssueId = settled?.issueId ?? settled?.contextSnapshot?.issueId;
          if (typeof settledIssueId === "string") {
            await resumePauseInterruptedWork(db, { companyId: settled!.companyId, issueIds: [settledIssueId],
              actor: { actorType: "system", actorId: "system" }, wakeup: enqueueWakeup,
            }).catch(error => logger.warn({ err: error, runId: run.id }, "Could not resume work after a released pause"));
          }
        }
        if (latestRun?.status === "cancelled" && !nativeDispatchStarted && !nativeOwnershipHeld &&
            (latestRun.runtimeMode === "native" ||
              parseObject(latestRun.resultJson?.startupCancellation).beforeNativeSelection === true)) {
          // This executor has finished preparation and lease cleanup without
          // handing off to native execution. Keep a durable receipt for admission
          // after a restart; cleanup receipts are independently rechecked there.
          await db.update(heartbeatRuns).set({
            resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ||
              ${JSON.stringify({ startupPreparationSettledAt: new Date().toISOString() })}::jsonb`,
          }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "cancelled")));
        }
        if (latestRun?.runtimeMode === "native" && isHeartbeatRunTerminalStatus(latestRun.status) &&
            !nativeSessionResumeScheduled && !nativeWorkspaceFinalizeScheduled && !nativeOwnershipHeld && !nativeStartupCleanupScheduled && !nativeStartupCleanupError) {
          await settleNativeRunProcess(db, run.id).catch(error => {
            logger.warn({ err: error, runId: run.id }, "failed to release settled native process identity");
          });
          await acknowledgeRemoteStop(run.id, run.companyId).catch(error => {
            logger.warn({ err: error, runId: run.id }, "failed to acknowledge Stop after native process settlement");
          });
        }
        await db.update(heartbeatRuns).set({
          executionStage: sql`case when ${heartbeatRuns.status} = 'cancelled' then 'settled' else ${heartbeatRuns.executionStage} end`,
          controllerLeaseExpiresAt: null,
        }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.runtimeMode, "legacy"),
          eq(heartbeatRuns.controllerBootId, legacyControllerBootId),
          inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out", "interrupted"])));

        latestRun = await getRun(run.id).catch(() => null);
        if (latestRun && isHeartbeatRunTerminalStatus(latestRun.status) && !isNativeRunnerOwnershipHeld(latestRun)) {
          await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info", message: "task.run.measured",
            payload: { phase: "task.run.measured", durationMs: Date.now() - (latestRun.startedAt ?? latestRun.createdAt).getTime(),
              outcome: latestRun.status, durableSettlement: true } }).catch(error => logger.warn({ runId: run.id, error }, "Could not record terminal run duration"));
        }
      } finally {
        clearPrefetchedPluginTaskDescriptionForRun(run.id);
        clearPrefetchedLiveAppsForRun(run.id);
        controllerLease.stop();
        unregisterPreparationAbort();
        activeRunExecutions.delete(run.id);
        try { finishRunStartupStages(run.id); } catch { /* Status display never blocks settlement. */ }
        drainRunPreparationPhases(run.id);
        heartbeatQueue.releaseClaimBackoffsForTask(run);
        if (restartClaimLapsed || detachedWithoutHandoff) scheduleNativeSessionResumeDispatch(run.id, new Date(), "restart");
        // A failed owned Stop remains visible until this exact executor settles,
        // including a graceful exit result arriving after the cancellation error.
        // It is never retained beyond the active execution's cleanup.
        failedProcessCancellationSeen ||= failedProcessRunCancellations.has(run.id);
        failedProcessRunCancellations.delete(run.id);
        executionControl.finish();
        if (adapterExecutionControls.get(run.id) === executionControl) {
          adapterExecutionControls.delete(run.id);
        }
      }
      if (stoppedResume && !nativeOwnershipHeld) {
        await runControl.releaseCancelledRun(stoppedResume, stoppedResume.error ?? "Run cancelled").catch(err => {
          logger.error({ err, runId: run.id }, "Failed to release a cancelled native resume after cleanup");
        });
      }
      if (latestRun) await reconcileMuseNativeTerminalRun(db, latestRun);
      // Scratch preparation is optional. Its removal cannot be the only proof
      // that a local legacy adapter's closed-stdio descendants stopped.
      if (legacyCleanupSettled && latestRun?.runtimeMode === "legacy" && legacyLocalAdapterEntered) {
        legacyCleanupSettled = hasStoppedLocalProcessTree(latestRun);
        const canRecordSettlement = () => legacyCleanupSettled &&
          !nativeSessionResumeScheduled && !nativeWorkspaceFinalizeScheduled && !nativeOwnershipHeld &&
          !nativeStartupCleanupScheduled && !nativeStartupCleanupError && !failedProcessCancellationSeen &&
          !failedProcessRunCancellations.has(run.id) && !processRunCancellationSettlements.has(run.id) &&
          !adapterExecutionControls.has(run.id) && !activeRunExecutions.has(run.id);
        if (canRecordSettlement()) await recordLegacyProcessSettlement(db, latestRun, canRecordSettlement)
          .catch(error => logger.warn({ runId: run.id, error }, "Could not record optional legacy process settlement"));
      }
      if (legacyCleanupSettled && latestRun?.runtimeMode === "legacy" && legacyPreparationFailedBeforeDispatch) {
        const canRecordPreparation = () => legacyCleanupSettled && legacyPreparationFailedBeforeDispatch &&
          !legacyAdapterEntered && !nativeDispatchStarted && !nativeSessionResumeScheduled && !nativeWorkspaceFinalizeScheduled &&
          !nativeOwnershipHeld && !nativeStartupCleanupScheduled && !nativeStartupCleanupError && !failedProcessCancellationSeen &&
          !failedProcessRunCancellations.has(run.id) && !processRunCancellationSettlements.has(run.id) &&
          !adapterExecutionControls.has(run.id) && !activeRunExecutions.has(run.id) && !runningProcesses.has(run.id);
        if (canRecordPreparation()) await recordLegacyPreparationSettlement(db, latestRun, canRecordPreparation)
          .catch(error => logger.warn({ runId: run.id, error }, "Could not record optional legacy preparation settlement"));
      }
      // Terminalization precedes lease and adapter cleanup. Only now is the
      // owner gone; retry pending input for ordinary completions as well as Stop.
      if (latestRun?.runtimeMode === "legacy" && ["failed", "timed_out"].includes(latestRun.status) &&
          latestRun.contextSnapshot?.explicitUserContinuation) {
        // Re-run the same queue-first recovery decision after cleanup. Its
        // earlier retry request could not authorize work while this executor
        // still held its controller or environment lease.
        await releaseIssueExecutionAndPromote(latestRun).catch(err => {
          logger.error({ err, runId: run.id }, "failed to settle explicit continuation after cleanup");
        });
      }
      if (latestRun?.runtimeMode === "legacy" && isHeartbeatRunTerminalStatus(latestRun.status)) {
        const [pending] = await db.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${String(latestRun.contextSnapshot?.issueId)}`,
        )).limit(1);
        if (pending) await (pending.payload?.queuedCommentInterrupt
          ? resumeQueuedCommentInterrupt(run.companyId, pending.id)
          : releaseIssueExecutionAndPromote(latestRun, { suppressImmediateRecovery: true })).catch(err => {
          logger.error({ err, runId: run.id }, "failed to promote legacy comment queue after cleanup");
        });
      }
      if (
        !nativeSessionResumeScheduled &&
        !nativeWorkspaceFinalizeScheduled &&
        !shutdownInProgress
      ) {
        if (latestRun) await resumeRemoteStopComments(latestRun).catch(err => {
          logger.warn({ err, runId: run.id }, "failed to resume user messages after remote Stop");
        });
        if (latestRun && isHeartbeatRunTerminalStatus(latestRun.status)) {
          await toolActionDeliveryService(db, { wakeup: trackWakeup })
            .deliverForRun({ companyId: run.companyId, runId: run.id })
            .catch(err => {
              logger.warn({ err, runId: run.id }, "failed to deliver settled tool reviews after execution cleanup");
            });
        }
        await startNextQueuedRunForAgent(run.agentId);
        if (latestRun && isHeartbeatRunTerminalStatus(latestRun.status)) {
          await notifyOtherAgentsQueuedOnSettledIssue(db, latestRun).catch(err => {
            logger.warn({ err, runId: run.id }, "failed to wake the task's next owner after execution cleanup");
          });
        }
      }
    }
  }

  async function agentInvocationStopBlocker(agentIds: string[], reason: string, options: StopInvocationOptions = {}) {
    await cancelInvocationsForAgentsInternal(agentIds, reason, options);
    const runs = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
    const leasesToRelease = await db.select({ runId: environmentLeases.heartbeatRunId }).from(environmentLeases)
      .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, environmentLeases.heartbeatRunId))
      .where(and(inArray(heartbeatRuns.agentId, agentIds),
        or(and(eq(heartbeatRuns.status, "cancelled"), inArray(environmentLeases.status, ["active", "pending_cleanup"])),
          and(eq(environmentLeases.status, "retained"), eq(environmentLeases.cleanupStatus, "failed"))),
        sql`not (coalesce((${environmentLeases.metadata}->'releaseDeferral'->>'retryAt')::timestamptz > now(), false)
          and (${options.trigger ?? null}::text is null
            or coalesce(${environmentLeases.metadata}->'releaseDeferral'->'triggers', '[]'::jsonb) ? ${options.trigger ?? ""}::text))`));
    const needsRelease = new Set(leasesToRelease.map(lease => lease.runId));
    let blocker: string | null = null;
    for (const run of runs) {
      const runBlocker = !isHeartbeatRunTerminalStatus(run.status) ? "run_not_terminal"
        : liveRunExecutions.has(run.id) || adapterExecutionControls.has(run.id) || processRunCancellationSettlements.has(run.id)
          ? "run_executing_here"
          : run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date() ? "run_controller_lease_held" : null;
      if (runBlocker) {
        blocker ??= runBlocker;
        continue;
      }
      if (needsRelease.has(run.id)) {
        await releaseEnvironmentLeasesForRun({ runId: run.id, companyId: run.companyId,
          agentId: run.agentId, status: run.status, providerResourceDisposition: "destroy",
          ...(options.trigger ? { trigger: options.trigger } : {}) });
      }
    }
    return blocker ?? agentExecutionStopBlocker(db, agentIds);
  }

  async function stopInvocationsForAgents(agentIds: string[], reason: string, options: StopInvocationOptions = {}) {
    return (await agentInvocationStopBlocker(agentIds, reason, options)) === null;
  }

  const runDispatchWorkOwner = {
    promoteDueScheduledRetries,
    nextScheduledRetryAt,
    resumeQueuedRunsAfterDrain,
    listUndispatchedQueuedRuns: async (scope?: RunDispatchScope) => listUndispatchedQueuedRuns(db,
      { ...scope, createdAfter: await getWorktreeExecutionCutoff() }),
    schedulingSuppressed: async () => (await getSchedulingSuppression(true)).suppressed,
  };

  return {
    recoverLegacyAccountingReceipt,
    stopInvocationsForAgents,
    agentInvocationStopBlocker,
    prewarmAgent: (input: AgentPrewarmRequest) => agentPrewarm.request(input),
    cancelAgentPrewarm: (companyId: string, userId: string, agentId: string) =>
      agentPrewarm.cancel(companyId, userId, agentId),
    waitForRunExecutionDrain: async (
      runId: string,
      options: { timeoutMs?: number; intervalMs?: number } = {},
    ) => {
      const timeoutMs = options.timeoutMs ?? 5_000;
      const intervalMs = options.intervalMs ?? 25;
      const deadline = Date.now() + timeoutMs;

      while (liveRunExecutions.has(runId)) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for heartbeat run ${runId} execution to drain`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    },
    list: listRuns,

    getRun,

    decorateActiveRunStatus: decorateHeartbeatRunRuntimeStatus,
    recordRuntimeProgress: recordCurrentHeartbeatRunRuntimeProgress,

    getRunReadAccess,
    getRunLogAccess,
    getRunWorkspaceAccess,

    getRuntimeState: getRuntimeStateWithSessions,

    listTaskSessions,

    resetRuntimeSession,

    listEvents,

    getRetryExhaustedReason,

    readLog: async (
      runOrLookup:
        | string
        | {
            id: string;
            companyId: string;
            logStore: string | null;
            logRef: string | null;
            runtimeMode?: string | null;
            status?: string;
            logBytes?: number | null;
          },
      opts?: { offset?: number; limitBytes?: number; alignStartToRecord?: boolean; signal?: AbortSignal },
    ) => {
      const run =
        typeof runOrLookup === "string"
          ? await getRunLogAccess(runOrLookup)
          : runOrLookup;
      const runId =
        typeof runOrLookup === "string" ? runOrLookup : runOrLookup.id;
      if (!run) throw notFound("Heartbeat run not found");
      if (!run.logStore || !run.logRef) throw notFound("Run log not found");

      if (!isRunLogStoreType(run.logStore)) throw notFound("Run log backend not supported");
      const result = await readRecoverableRunLog(db, runLogStore,
        {
          store: run.logStore,
          logRef: run.logRef,
        },
        opts,
        run,
      );

      return {
        runId,
        store: run.logStore,
        logRef: run.logRef,
        ...result,
        // Run-log chunks are already redacted before they are appended to the store.
        // Rewriting the full chunk again on every poll creates avoidable string copies.
        content: result.content,
      };
    },

    invoke: async (
      agentId: string,
      source: "timer" | "assignment" | "on_demand" | "automation" = "on_demand",
      contextSnapshot: Record<string, unknown> = {},
      triggerDetail: "manual" | "ping" | "callback" | "system" = "manual",
      actor?: {
        actorType?: "user" | "agent" | "system";
        actorId?: string | null;
      },
    ) =>
      trackWakeup(agentId, {
        source,
        triggerDetail,
        contextSnapshot,
        requestedByActorType: actor?.actorType,
        requestedByActorId: actor?.actorId ?? null,
      }),

    wakeup: trackWakeup,
    prefetchInteractiveCommentWake: heartbeatQueue.prefetchInteractiveCommentWake,
    readInteractiveCommentDirectClaimWaveInTx:
      heartbeatQueue.readInteractiveCommentDirectClaimWaveInTx,
    buildInteractiveCommentDirectClaimWriteInTx:
      heartbeatQueue.buildInteractiveCommentDirectClaimWriteInTx,
    readWarmBoardChatPreflight: heartbeatQueue.readWarmBoardChatPreflight,
    tryDirectClaimWarmBoardChatComment: heartbeatQueue.tryDirectClaimWarmBoardChatComment,
    resumeDeferredExecutionReceipts: heartbeatQueue.resumeDeferredExecutionReceipts,
    dispatchPendingNativeStatusWakeups,
    triggerIssueMonitor,

    reportRunActivity: clearDetachedRunWarning,
    registerExternalConversationSettlementWork: (
      coordinator: Parameters<ReturnType<typeof externalConversationSettlementWork>["register"]>[0], canRun: () => boolean,
    ) => externalConversationSettlementWork(db).register(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerNativeRecoveryNoticeWork: (
      coordinator: Parameters<ReturnType<typeof nativeRecoveryNoticeWork>["register"]>[0], canRun: () => boolean,
    ) => nativeRecoveryNoticeWork(db).register(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerNativeRunProjectionWork: (
      coordinator: Parameters<ReturnType<typeof nativeRunProjectionWork>["register"]>[0], canRun: () => boolean,
    ) => nativeRunProjectionWork(db).register(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerNativeResultCommitWork: (
      coordinator: Parameters<ReturnType<typeof nativeResultCommitWork>["register"]>[0], canRun: () => boolean,
    ) => nativeResultCommitWork(db).register(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerNativeEnvironmentSettlementWork: (
      coordinator: Parameters<typeof registerNativeEnvironmentSettlementWork>[0], canRun: () => boolean,
    ) => registerNativeEnvironmentSettlementWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerNativeWorkspaceFinalizationWork: (
      coordinator: Parameters<typeof registerNativeWorkspaceFinalizationWork>[0], canRun: () => boolean,
    ) => registerNativeWorkspaceFinalizationWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerRetainedNativeSessionCleanupWork: (
      coordinator: Parameters<typeof registerRetainedNativeSessionCleanupWork>[0], canRun: () => boolean,
    ) => registerRetainedNativeSessionCleanupWork(coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerNativeStatusReassessmentWork: (coordinator: Parameters<ReturnType<typeof nativeStatusReassessmentWork>["register"]>[0], canRun: () => boolean) =>
      nativeStatusReassessmentWork(db).register(coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerNativeReviewResponseWork: (coordinator: Parameters<typeof registerNativeReviewResponseWork>[1], canRun: () => boolean) =>
      registerNativeReviewResponseWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerNativeResponsePresentationWork: (coordinator: Parameters<typeof registerNativeResponsePresentationWork>[1], canRun: () => boolean) =>
      registerNativeResponsePresentationWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerNativePendingEffectWork: (coordinator: Parameters<typeof registerNativePendingEffectWork>[1], canRun: () => boolean) =>
      registerNativePendingEffectWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerUnsafeWorkspaceExportWork: (coordinator: Parameters<typeof registerUnsafeWorkspaceExportWork>[1], canRun: () => boolean) =>
      registerUnsafeWorkspaceExportWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerAutomaticCompletionReviewWork: (coordinator: Parameters<typeof registerAutomaticCompletionReviewWork>[1], canRun: () => boolean) =>
      registerAutomaticCompletionReviewWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerObsoletePolicyReviewWork: (coordinator: Parameters<typeof registerObsoletePolicyReviewWork>[1], canRun: () => boolean) =>
      registerObsoletePolicyReviewWork(db, coordinator, () => canRun() && readTaskDrain(new Date()) === null),
    registerCancelledWorkspacePreservationWork: (
      coordinator: Parameters<typeof registerCancelledWorkspacePreservationWork>[1], canRun: () => boolean,
    ) => registerCancelledWorkspacePreservationWork(db, coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerStoppedInstructionCollectionWork: (
      coordinator: Parameters<typeof instructionCopies.registerStoppedCollectionWork>[0], canRun: () => boolean,
    ) => instructionCopies.registerStoppedCollectionWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerInstructionDirectoryCleanupWork: (
      coordinator: Parameters<typeof instructionCopies.registerDirectoryCleanupWork>[0], canRun: () => boolean,
    ) => instructionCopies.registerDirectoryCleanupWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerCapturedInstructionCommitWork: (
      coordinator: Parameters<typeof instructionCopies.registerCapturedCommitWork>[0], canRun: () => boolean,
    ) => instructionCopies.registerCapturedCommitWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),
    registerScheduledRetryCancellationWork: (
      coordinator: Parameters<typeof registerScheduledRetryCancellationWork>[0], canRun: () => boolean,
    ) => registerScheduledRetryCancellationWork(coordinator,
      () => canRun() && readTaskDrain(new Date()) === null,
      async () => {
        const state = await getSchedulingSuppression(true);
        return !state.suppressed || state.reason === "task_drain";
      }),

    prepareHotRestartShutdown,
    reconcileHotRestartAdoption,
    recoverNativeRunsAfterRestart,
    reapOrphanedRuns,
    sweepOrphanedActiveLeases,
    sweepPendingCleanupLeases,
    // Override-aware scheduling-suppression check (honors the worktree
    // run-execution experimental setting). Callers outside the service that
    // gate on suppression should prefer this over the env-only resolver.
    resolveSchedulingSuppression: getSchedulingSuppression,
    drainRunningRunsForShutdown,
    handOffNativeRunsForShutdown,
    drainActiveRunExecutions,
    scheduleNativeSessionResumeDispatch,
    startTaskDrain,
    stopTaskDrain,
    getTaskDrainStatus,
    prepareIdleWarmNativeSessionsForSleep,
    readUpgradeReadiness: () => readUpgradeReadiness(db, { activeRunIds: activeRunExecutions,
      counters: () => ({ ...getTaskDrainStatus(), unsavedWakes: unsavedWakeAdmissionCount() }) }),
    computeTaskDrain,
    applyTaskDrain,

    registerResidualRecoveryWork: (coordinator: Parameters<typeof registerResidualRecoveryOwner>[0], canRun: () => boolean) =>
      registerResidualRecoveryOwner(coordinator, () => canRun() && readTaskDrain(new Date()) === null,
        async () => !(await getSchedulingSuppression(true)).suppressed),
    registerActiveRunSilenceWork: (coordinator: Parameters<typeof recovery.registerActiveRunSilenceWork>[0], canRun: () => boolean) =>
      recovery.registerActiveRunSilenceWork(coordinator, () => canRun() && readTaskDrain(new Date()) === null,
        async scope => recovery.scanSilentActiveRuns({ ...scope, issueCreatedAtGte: await getWorktreeExecutionCutoff() }),
        async () => !(await getSchedulingSuppression(true)).suppressed),
    registerDeferredReceiptWork: (coordinator: Parameters<typeof registerDeferredReceiptWork>[1], canRun: () => boolean) =>
      registerDeferredReceiptWork(db, coordinator, {
        resume: scope => heartbeatQueue.resumeDeferredExecutionReceipts(scope),
        settleTaskChat: scope => reconcileTaskChatRetryReceipts(db, { ...scope, settleOnly: true }),
        createNativeBatch: heartbeatQueue.createNativeStatusWakeBatch,
        schedulingSuppressed: async () => (await getSchedulingSuppression(true)).suppressed,
        subscribeRefresh: refresh => {
          const unsubscribe = [subscribeTaskDrainChanges(refresh), subscribeTaskDrainExpiry(refresh)];
          return () => { for (const stop of unsubscribe) stop(); };
        },
      }, () => canRun() && readTaskDrain(new Date()) === null),
    readIdleWatchdogSchedule: taskWatchdogs.readIdleSchedule,
    registerProviderLimitResumeWork: (coordinator: Parameters<typeof registerProviderLimitResumeWork>[1], canRun: () => boolean,
      prepareChatRetry?: () => PrepareChatRetry | undefined) =>
      registerProviderLimitResumeWork(db, coordinator, {
        resume: (companyId, requestId) => runControl.resumeTaskRetry(companyId, requestId),
        schedulingSuppressed: async () => (await getSchedulingSuppression(true)).suppressed,
        prepareChatRetry,
      }, () => canRun() && readTaskDrain(new Date()) === null),
    registerIssueStateRecoveryWork: (coordinator: Parameters<typeof registerIssueRecoveryWork>[1], canRun: () => boolean,
      options?: Parameters<typeof registerIssueRecoveryWork>[4]) =>
      registerIssueRecoveryWork(db, coordinator, {
        stranded: scope => reconcileStrandedAssignedIssues({ ...scope, skipExternalConversationSettlement: true, skipRelatedRecovery: true }),
        orphanBlockers: recovery.reconcileUnassignedBlockingIssues,
        recoveryActions: recovery.reconcileActiveRecoveryActions,
        dependencies: reconcileResolvedDependencyWakes,
        locks: sweepStaleIssueLocks,
        watchdogs: reconcileTaskWatchdogs,
        assignedWork: {
          listSuspects: async (scope, cursor, limit) => recovery.assignedWork.listSuspects(
            { ...scope, createdAfter: await getWorktreeExecutionCutoff() }, cursor, limit),
          prefetchBatch: recovery.assignedWork.prefetchBatch,
          checkIssue: recovery.assignedWork.checkIssue,
        },
        schedulingSuppressed: async () => (await getSchedulingSuppression(true)).suppressed,
      }, () => canRun() && readTaskDrain(new Date()) === null, options),
    registerRunDispatchWork: (coordinator: Parameters<typeof registerRunDispatchWork>[0], canRun: () => boolean) =>
      registerRunDispatchWork(coordinator, runDispatchWorkOwner, () => canRun() && readTaskDrain(new Date()) === null),
    registerQueuedRunDispatchWork: (coordinator: Parameters<typeof registerQueuedRunDispatchWork>[0], canRun: () => boolean) =>
      registerQueuedRunDispatchWork(coordinator, runDispatchWorkOwner, () => canRun() && readTaskDrain(new Date()) === null),
    registerScheduledRetryDispatchWork: (coordinator: Parameters<typeof registerScheduledRetryDispatchWork>[0], canRun: () => boolean) =>
      registerScheduledRetryDispatchWork(coordinator, runDispatchWorkOwner, () => canRun() && readTaskDrain(new Date()) === null),
    promoteDueScheduledRetries,
    retryScheduledRetryNow,

    resumeQueuedRuns,

    resumeQueuedRunsAfterDrain,

    resumeFreshQueuedRunsAtStartup,

    resumeQueuedRunsForAgent: async (companyId: string, agentId: string, selected?: SelectedQueuedRun) => {
      const agent = await getAgent(agentId);
      if (!agent || agent.companyId !== companyId) return [];
      return startNextQueuedRunForAgent(agentId, false, false, undefined, selected);
    },

    scheduleBoundedRetry,

    reconcileStrandedAssignedIssues,
    checkAssignedWorkInvariant: recovery.assignedWork.checkIssue,
    reportAssignedWorkInvariant: recovery.assignedWork.report,
    recoverPendingSessionGoalActions,
    recoverActiveSessionGoals,

    terminalizeRunOnLeaseRelease,

    releaseEnvironmentLeasesForRun,
    resumeRemoteStopComments,
    resumeTaskRetry: runControl.resumeTaskRetry,
    resumeQueuedCommentInterrupt,
    resumeExecutionWaitComments,

    sweepStaleIssueLocks,

    reconcileResolvedDependencyWakes,

    scanSilentActiveRuns,

    reconcileTaskWatchdogs,
    reconcileCostAccounting,

    buildRunOutputSilence,
    buildRunOutputSilences,

    tickTimers,
    tickAgentTimers,
    nextAgentTimerAt,
    tickIssueMonitors,
    nextIssueMonitorAt,

    cancelRun: (runId: string, reason?: string, options?: CancelRunOptions) =>
      cancelRunInternal(runId, reason, options),

    /**
     * Pause-only. Emits errorCode "agent_paused" unconditionally; its sole caller is the
     * agent pause route. For non-pause cancellations use cancelRun, or call the internal
     * cancelActiveForAgentInternal(agentId, reason, errorCode) with an explicit errorCode.
     */
    cancelActiveForAgent: (agentId: string, reason?: string) =>
      cancelActiveForAgentInternal(agentId, reason, "agent_paused"),

    cancelInvocationsForAgents: (agentIds: string[], reason: string) =>
      cancelInvocationsForAgentsInternal(agentIds, reason),

    cancelBudgetScopeWork,

    getRunIssueSummary,

    getRunIssueControl,

    getActiveRunIssueControlForAgent,

    getActiveRunForAgent,

    getQueuedAssignmentRunForIssue,

    getActiveRunIssueSummaryForAgent,
  };
}
