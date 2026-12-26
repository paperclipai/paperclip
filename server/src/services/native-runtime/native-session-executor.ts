import { currentControllerProcess } from "../controller-process-identity.js";
import { assertHostProcessAllowed, hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { isConfirmedStoppedUnavailablePluginCheckpoint } from "../environment-task-runtime.js";
import { remoteExecutionHasStopped } from "../remote-execution-termination.js";
import { isAntigravitySwarmExecution } from "../antigravity-swarm.js";
import { applyNativeAcceptedOutcome, nativeRetainsWarmSession, readNativeAcceptedOutcome, type NativeAcceptedOutcome } from "./native-accepted-outcome.js";
import { settleReattachRun } from "../heartbeat/run-admission.js";
import { remoteRecoveryLeaseMismatch } from "./remote-recovery-lease-mismatch.js";
import { isGovernancePauseStop } from "../governance-pause-stop.js";
import { retryTransientLockContention } from "../transient-lock-contention.js";
import { nativeLeaseHolder, notifyNativeTokenLeaseClaimed } from "./native-token-lease-settlement.js";
import { captureRemoteNativeProviderArtifacts, shareNativeProviderArtifactCapture } from "./native-provider-artifact-capture.js";
import { NativeSessionDiagnostics, nativeSessionDiagnostics, type NativeDiagnosticLease } from "./native-session-diagnostics.js";
import { NATIVE_SANDBOX_DISK_FULL, NATIVE_SANDBOX_DISK_FULL_ACTION, nativeSandboxDiskFullSourceCode } from "./native-sandbox-disk-full.js";
import { isNativeRunPayloadTooLarge, NATIVE_RUN_PAYLOAD_TOO_LARGE, NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION } from "./native-run-payload-too-large.js";
import { runFailureMessage } from "@paperclipai/shared";
import { recordAgentProviderRateLimits } from "../agent-provider-rate-limits.js";
import { nativePostResultFailureCategory, type NativePostResultFailureCategory } from "./native-post-result-failure.js";
import { logger } from "../../middleware/logger.js";
import { canRestoreMigratedNativeSession } from "./native-workspace-migration.js";
import { NATIVE_PROVIDER_DURABLE_EVENT_TYPES, nativeHarnessBackupManifestSha256, retiredSourceAuthorizesNativeBackupRestore } from "./native-retired-backup-source.js";
import { NATIVE_CLEANUP_SETTLING_MESSAGE, NATIVE_COMPLETED_TURN_CLEANUP_MESSAGE, NATIVE_SESSION_CLEANUP_QUARANTINED,
  nativeCheckpointRecordsCompletedTurn } from "./completed-turn-cleanup.js";
import { prepareCursorCloudRuntime } from "./cursor-cloud-runtime.js";
import { prepareAzureFoundryRuntime, type AzureFoundryExecutionInput } from "./azure-foundry-runtime.js";
import { revokeFoundryRunMcpTokensForRun } from "./foundry-mcp-service.js";
import { LocalRuntimeApiListenerClosedError, resolveLocalRuntimeApiUrl } from "../../runtime-api.js";
import { sandboxProviderFailureLabel } from "../remote-workspace-transport.js";
import { providerFailureFromError, type PrpTerminalState } from "../../vendor/paperclip-runner/index.js";
import { isProviderQuotaActionRequired } from "../provider-quota-reset.js";
import { readProviderFailure, type ProviderFailure } from "@paperclipai/shared";
import { nativeCancellationHasUnsettledOwner, notifyNativeCancellation, waitForNativeCancellation } from "./native-cancellation-delivery.js";
import { readClaimedNativeStopRecovery } from "./native-cancellation-request.js";
import { publishNativeHarnessBackup } from "./native-harness-backup-publication.js";
import { restartRecoveryMeasurementFor, speedBudgetAdapter } from "./native-speed-budgets.js";
import { getStartupRecoveryState } from "../../startup-recovery-state.js";
import { assertNativeHarnessBackupOwner, durableNativeHarnessStorage, NATIVE_HARNESS_DOWNLOAD_IDLE_TIMEOUT_MS, NATIVE_HARNESS_UPLOAD_IDLE_TIMEOUT_MS,
  nativeHarnessBackupOwner, persistNativeHarnessBackup, restoreDurableNativeHarnessBackup } from "./native-harness-backup-storage.js";
import { restoreNativeProviderArtifacts, retainNativeProviderArtifacts, retainExistingNativeProviderArtifacts,
  retainReadyNativeProviderArtifacts, NativeProviderArtifactTransferTimeoutError, nativeProviderArtifactTransferBounds,
  type NativeProviderArtifactReceipt } from "./native-provider-artifacts.js";
import { prepareRemoteOpenCodeArtifacts, type OpenCodeLaunchArtifacts } from "./remote-opencode-artifacts.js";
import { prepareRuntimeContextSource, rehydratePinnedInstructionAsset } from "./runtime-context.js";
import { createNativeUsageDelivery } from "./native-usage-delivery.js";
import { createNativeRecoveryUsageDelivery } from "./native-recovery-usage-delivery.js";
import { nativeProviderStartedTurns, nativeProviderTurnWaitOptions } from "./native-provider-turn-wait.js";
import { createNativeTurnAccounting, NATIVE_LOST_TURN_USAGE_EVIDENCE, nativeUsageCostUsd, nativeUsageBiller, normalizeNativeUsage, usesNativeUsageDelivery, isNativeUsageAccountingEvent, isNativeUsageDeliveryEvent } from "./native-usage-accounting.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
export { nativeUsageCostUsd, nativeUsageBiller, normalizeNativeUsage } from "./native-usage-accounting.js";
import { measureRunnerOperation, recordRunnerTimingReceipt } from "./runner-operation-timing.js";
import { formatNativeRunLogEvent } from "./native-run-log-export.js";
import { notifyExternalAgentSettlement } from "../../modules/external-agents/index.js";
import { notifyNativeResultCommit } from "../native-result-commit-notifications.js";
import { releaseRetainedNativeSessionCleanup } from "../retained-native-session-cleanup-notifications.js";
import { registerIdleLocalWorkProbe, type IdleLocalWork } from "../idle-local-work.js";
import { isLeavingRunStartsToReplacement, subscribeRunStartHandoverChanges } from "../run-start-handover.js";
import type { NativeCleanupOutcome } from "./retained-native-session-cleanup.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { notifyNativeFinalizationWork } from "../native-finalization-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "../instruction-collection-notifications.js";
import { providerPackWorkspaceId, recordAdmittedRemoteProviderPack, resolveRemoteProviderPackAuthority } from "./remote-provider-pack-authority.js";
import { nativeProviderPackAdmissionFailureCode, prepareNativeProviderPackAdmission, rememberAdmittedNativeProviderPack, rememberRecoveredNativeProviderPack, recordNativeProviderPackAdmission, type NativeProviderPackAdmissionSource } from "./native-provider-pack-admission.js";
import { type AdmittedProviderPackReceipt, type PackProvider, type ProviderPackInstallation, providerPackIncompatible, verifyRemoteProviderPack as verifyRemoteProviderPackIdentity } from "./remote-provider-pack-verification.js";
import { toPackProvider } from "./provider-pack-compatibility.js";
import { writeEnvironmentCleanup } from "../environment-cleanup-notifications.js";
import { NATIVE_SESSION_EXECUTION_LEASE_TTL_MS, lockNativeExecutionLeaseForReacquire, nativeExecutionLeaseHeldCondition, releaseUnstartedNativeExecutionClaim, startNativeSessionExecutionLeaseRenewal, type NativeExecutionLeaseRenewal } from "./native-execution-lease.js";
export { renewNativeSessionExecutionLease } from "./native-execution-lease.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { writeExecutionControl } from "../execution-control-notifications.js";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { createRunUsageRecorder } from "../usage-receipts.js";
import { syncPluginTaskCredentialHandoff, registerPluginTaskCredentialHandoff } from "../plugin-task-credential-writeback.js";
import { classifyPluginTaskResumeRefusal } from "../plugin-task-resume.js";
import {
  isNonRetryablePluginTaskError,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
  readPluginTaskError,
  resolvePluginTaskResume,
  type PluginTaskDescription,
  type PluginTaskOperationErrorMetadata,
} from "../environment-task-runtime.js";
import { isRunnerRevisionMismatch, RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import {
  findPermanentWorkspaceProviderFailureCode,
  findRetryableWorkspaceStorageSetupCode,
  WORKSPACE_PROVIDER_FAILED_CODE,
  type WorkspaceStorageRetryCode,
} from "../workspace-provider-failure.js";
import {
  assertAttachedPortableTask,
  hasPortableTaskOwnershipUnverifiedError,
  PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX,
  formatRunnerTaskIdentityMetadata,
  readyPortableTaskSource,
  syncAttachedPluginTaskLeaseIdentity,
  unlaunchedPortableTaskLease,
} from "../plugin-task-ownership.js";
import { environmentTaskOperationSchema, environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { preparePluginRunnerCredentials } from "./plugin-runner-credentials.js";
import {
  createPluginRunnerTaskOwner,
  verifyPluginRunnerTaskReattachment,
} from "./plugin-runner-task.js";
import { retireResumedPluginRunnerTask } from "./plugin-runner-task-retirement.js";
import { findNativeFailedBeforeProviderTurn, NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE, NativeFailedBeforeProviderTurnError } from "./failed-before-provider-turn.js";
import { materializeNativeResumeRefusedContinuation } from "./native-provider-capacity-retry.js";
import { nativeResumeRefusedMessage } from "./native-resume-refused-continuation.js";
import { findNativePredecessorRetirementUnproven, NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE, NativePredecessorRetirementDirectoryBusyError, NativePredecessorRetirementUnprovenError, readSettledPluginRunnerTaskExitState } from "./predecessor-retirement.js";
import {
  inspectSandboxSessionRunner, retireSandboxRunnerPortHolders, sandboxSessionRunnerExited, type SandboxSessionRunnerInspection,
} from "./sandbox-runner-port-holders.js";
import { AgentDirectoryOperationBusyError } from "../agent-directory-working-copies.js";
import { agentDirectoryBusyRetryDelayMs } from "../heartbeat/agent-directory-busy.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { NativeStartupCleanupPendingError, clearNativeStartupContext } from "./native-startup-cleanup.js";
import { readUnreadSteeredMessages } from "./unread-steered-messages.js";
import {
  coldAdmissionTimeoutMs,
  nativeRunAttachReservedBytes,
  releasedResumeAdmissionTimeoutMs,
} from "../../vendor/paperclip-runner/index.js";
import { applyObservabilityEnvironment, type ProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";
import { museRunnerBroker } from "../muse-runner-broker.js";
import { assertExternalNativeRunAuthority } from "./external-native-authority.js";
import { stageRemoteLaunchAssets } from "./remote-launch-assets.js";
import { READ_PROVIDER_CHECKPOINT_SCRIPT } from "./remote-file-checks.js";
import {
  createRemoteRunnerDiskReserve,
  isSandboxDiskFullError,
  remoteRunnerDiskReservePath,
  remoteStagingFailure,
  sandboxDiskFullFailure,
} from "./remote-runner-disk-reserve.js";
import {
  NATIVE_CONTINUITY_ARCHIVE_ENTRY, NATIVE_CONTINUITY_STATE_ENTRIES, NATIVE_SESSION_ROOT_HELD_ENTRIES,
  NATIVE_SESSION_ROOT_RETIRED_ENTRIES, describeUnexpectedNativeSessionRootEntries,
  isKnownNativeSessionRootEntry,
} from "./native-session-root-entries.js";
import {
  describePriorSandboxLeaseStatuses, describeUnansweredToolInputs, isToolInputEvent, toolInputCallId,
} from "./native-unanswered-tool-inputs.js";
import { createRunPreparationTiming } from "../execution-preparation-timing.js";
import { endRunStartup, noteRunStartupSessionResumed } from "../run-startup-stage.js";
import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironment, PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS } from "../../vendor/paperclip-runner/index.js";
import { parseProviderPerformanceSpans } from "../../vendor/paperclip-runner/index.js";
import { apiKeyBillingType } from "@paperclipai/adapter-utils/api-billing-type";
import { agents } from "@paperclipai/db";
import { isCloudManagedInstance } from "../cloud-instance.js";
import { dotRunnerBroker } from "../dot-runner-broker.js";
import { CURSOR_DISTRIBUTION_PINS, KIMI_DISTRIBUTION_CLOSURE_SHA256, QUALIFIED_ACPX_PROFILES, QUALIFIED_ACPX_VERSION } from "../../vendor/paperclip-runner/index.js";
import { isProviderMode } from "../../vendor/paperclip-runner/index.js";
import { codexUsageBaselineForNextRun } from "../../vendor/paperclip-runner/index.js";
import { PROVIDER_PACK_COMPATIBILITY, bundledRemoteProviderPackManifestPath, runnerBinaryTarget } from "../../vendor/paperclip-runner/index.js";
import { nativeRetryCancellationEligible, rethrowNativeCancellationLockConflict, assertCancellationRequest, cancellationIntentId as callerCancellationIntentId, cancellationRequestId } from "./native-cancellation-request.js";
import { readNativePlanWait } from "./native-plan-wait.js";
import { nativeProviderLifecycle } from "./provider-lifecycle.js";
import { NativePermissionDeclinedError, readCompletedNativePermissionDecline } from "./native-permission-decline.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { resolveAcpxQualification, resolveAntigravityCandidateAdmission, resolveKimiCandidateAdmission } from "./acpx-qualification.js";
import { readLocalAiCredentialFile } from "../local-ai-credential-file.js";
import { prepareGrokRunnerCredentials } from "./grok-runner-credentials.js";
import { AntigravityConnectionConfigurationError, antigravityConnectionRefusal } from "./antigravity-connection-policy.js";
import { antigravityCandidateTarget, antigravityForcesSameSessionRecovery, antigravityReleasePending, antigravityUsesRunScopedState, assertAntigravityExecutionAdmissible } from "./antigravity-release.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "../antigravity-swarm-refusal.js";
import { bindAntigravityTransportRetirement, prepareAntigravityRunnerCredentials } from "./antigravity-runner-credentials.js";

import { inferOpenAiCompatibleBiller, type AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { redactNativeFailureError } from "./native-failure-redaction.js";
import { parseCodexCliVersion } from "./codex-runtime-compatibility.js";
import { createNativeToolTrace, type NativeToolTrace } from "./native-tool-trace.js";
import { createNativeProviderFailureObservation, nativeAttemptProviderFailure, nativeProviderUsageLimitFromEvent, type NativeTurnFailureDiagnostic } from "./native-provider-failure.js";
import { explainNativeTurnFailure } from "./native-run-failure-explanation.js";
import { nativeStartupRetryExhaustedAction, nativeStartupRetryWait, planNativeStartupRetry } from "./native-startup-retry.js";
import { nativeToolCatalogFallbackMode, openWithNativeToolCatalog, type NativeToolCatalogStartup } from "./native-tool-catalog-fallback.js";
import {
  admitPreProviderRemoteBootstrapRetry,
  admitUnclaimedNativeBootstrapRetry,
  admitUnconnectedContinuationRetry,
  hasScheduledRemoteBootstrapRetryProofInDb,
} from "./native-bootstrap-retry.js";
import { attemptLaunchesFreshBootstrap, RUNNERD_CONTROL_PLANE_STATE_SCHEMAS, runnerdStateIsIncompleteBootstrap,
  runnerdStateHasNoProviderTurn, runnerdStateHasNoTurnCommand, runnerdStateIsOpenedSessionBeforeTurn,
  runnerdStateIsUnconnectedAuthority, runnerdStateIsUnconnectedBootstrap, runnerJournalProvesNoProviderTurn,
  unconnectedAuthorityRefusals,
  type UnconnectedAuthorityRelaunchRefusal,
  type UnconnectedAuthorityIdentity } from "./native-bootstrap-proof.js";
import { createNativeDeliverableTextObservation } from "./native-deliverable-text.js";
import { reconcileControllerJournalWithRunner, refreshRetiredWarmOwnerProjection } from "./warm-controller-journal.js";
import { inspectPluginRunnerCheckpointSettlement, pendingPluginRunnerSuspend } from "./plugin-runner-checkpoint-recovery.js";
import { createNativeGitHubAccess, type NativeGitHubAccess } from "./native-github-access.js";
import { resolveGitHubOperationCredentials } from "../github-operation-credentials.js";
import type { ManagedAiCredentialWritebackBinding } from "../managed-ai-credential-writeback.js";
import { prepareNativeCredentialWriteback } from "./native-credential-writeback.js";
import { completeManagedNativeCredentialTurn } from "./managed-native-credentials.js";
import { createLocalNativeQuestionBridge } from "./local-native-question-bridge.js";
import { createArtifactInstaller, createPluginArtifactInstaller } from "./artifact-transfer.js";
import { imageGenerationBindingForRun } from "./generate-image-tool.js";
import { createPluginGitPatchExtractor, createRemoteGitPatchExtractor } from "./propose-pull-request-tool.js";
import {
  readRemoteWorkspaceApiFile,
  readVerifiedRemoteWorkspaceFile,
  streamRemoteWorkspaceFileToTemp,
} from "./remote-deliverable-file.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import {
  hasAcknowledgedNativeGitHubSupersessionStopIntent,
  hasAcknowledgedNativeLifecycleStopIntent,
  hasAcknowledgedNativeReassignmentStopIntent,
  hasAcknowledgedNativeStopIntent,
  hasAcknowledgedNativeRunStopReceipt,
} from "../acknowledged-native-stop.js";
import { stoppedCodexTurnIsTextOnly } from "./stopped-codex-turn.js";
import { ANTIGRAVITY_PATCHED_CLOSURE_SHA256, isMissingProviderPackBinaryError, prepareVerifiedRemoteProviderPack, remoteProviderPackEntryRefusal, providerPackProvenanceReuseAllowed, useVerifiedPreinstalledRemoteProviderPack, shouldUseBundledAcpxImageAssets, verifiedProviderPackAdmissionReceipt } from "./remote-provider-pack.js";
import { uploadVerifiedProviderPack } from "./provider-pack-upload.js";
import { selectRemotePiCompanion } from "./remote-pi-companion.js";
import { scheduledResumeContinuationAllowed } from "./scheduled-resume-continuation.js";
import { readNativeLocalProcessStop, recordedLocalExecutionStopped, PRIOR_OWNER_FENCE_REFUSED, PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, withReleasedNativeRunProcess } from "../native-local-process-stop.js";
import { hasRemoteTerminationReceipt, remoteLeaseCleanupScope, resolveRemoteTerminationLease } from "../remote-execution-termination.js";
import { connectorToolDefinitionsForSkills } from "../connector-runtime.js";
import { NATIVE_PREPARATION_FENCING_VERSION, setNativeExecutionActive } from "./native-active-runs.js";
import { preserveNativeFailedWorkspace } from "./native-failed-workspace-recovery.js";
import {
  boundedExecutionCleanup,
  EXECUTION_CONTROL_DEADLINE_MS,
} from "../execution-control-deadline.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, readFile, readdir, readlink, stat } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES, loadNativeRunnerCheckpoint, loadNativeRunnerCheckpointHeader, loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerCheckpointError, nativeRunnerCheckpointPersistence, nativeRunnerCheckpointRemoteBootstrapEvidence, nativeRunnerNeverAuthenticated, nativeRunnerCheckpointRegistration, restoreNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { REMOTE_CONTROLLER_LEASE_MS, REMOTE_RUNNER_RECONNECT_GRACE_MS, localRunnerProcessReconnectGraceMs } from "./native-runner-recovery-contract.js";
import type { NativeTaskSessionPublicationContext } from "./native-task-session-publication.js";
import { basename, dirname, join, posix, resolve } from "node:path";
import type {
  AdapterExecutionResult,
  AdapterRuntimeEvent,
} from "../../adapters/index.js";
import type { NativeFinalizationResult } from "@paperclipai/shared";
import type {
  DurablePrpControlPlane,
  DurableRecoveryIdentity,
  HarnessRuntimeRequestResolution,
  NativeExecutionInput,
  NativeRuntimeContextSnapshot,
  NativeSession,
  NativeSessionBackend,
  PaperclipQuestionSet,
  PersistedNativeSession,
  PrpEvent,
  PrpStructuredRunResult,
} from "../../vendor/paperclip-runner/index.js";
import {
  NativeFinalizationMissingError,
  NativeProviderSideEffectPendingError,
  NativeProviderStateIncompatibleError,
  NativeProviderTerminalFailure,
  NativeGovernedWaitSettlementPendingError,
  NativeRunnerSourceReconciliationRequiredError,
  NativeSessionCleanupQuarantinedError,
  NativeSessionCloseUnrecoverableError,
  NativeSessionProtocolIntegrityError,
  completeRetainedNativeSessionCleanup,
  completeTerminatedLocalNativeSessionCleanup,
  nativeSessionCleanupBlock,
  acpxRuntimeSessionDirectoryName,
  OPENCODE_ISOLATED_HOMES_DIRECTORY,
  opencodeRuntimeSessionDirectoryName,
  createNativeSessionBackend,
  validatePreparedRunnerLaunch,
  createRunnerdCodexTransport,
  executeNativeSession,
  runnerProviderSupportsHostParking,
  applyNativeSessionGoalControl,
  inspectStagedRunAttachment,
  inspectReconcilableSuspendReceiptState,
  inspectDurablePrpCheckpointHeader,
  inspectDurablePrpCheckpointRunner,
  revertUnattachedRelaunchRotation,
  inspectStagedRunAttachmentHeader,
  inspectRetainedRunInstructions,
  inspectWarmRunTransition,
  parseNativeExecutionInput,
  parsePaperclipQuestionSet,
  resolveSourceCodexHome,
  readRunnerdArtifactBinding,
  retainedRunnerdMaintenanceIsIdle,
  drainRetainedRunnerdMaintenanceOperations,
  settleRetainedRunnerdSession,
  validatePrpEvent,
  validatePrpStructuredRunResult,
  type RunnerProcessHandle,
  type RunnerProcessLaunchSpec,
  type NativeSessionGoalControl,
} from "../../vendor/paperclip-runner/index.js";
import { adapterExecutionTargetEnablesSandboxDuplexBridge, type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { streamDirectoryToSsh, streamFileToSsh } from "@paperclipai/adapter-utils/ssh";
import { createNativeSshCommandRunner } from "./native-ssh-command-runner.js";
import { createRemoteAttachmentStager } from "./remote-attachment-staging.js";
import { createRunnerAttachmentGrant, runnerAttachmentDownloadUrl } from "./runner-attachment-download.js";
import type { NativeRunnerAttachmentDownload, NativeRunnerAttachmentStage } from "./native-runner-file-handoff.js";
import { discoverRemoteExecutable, parseRemoteExecutableCandidate } from "./codex-model-fallback.js";
export { parseRemoteExecutableCandidate } from "./codex-model-fallback.js";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  MAX_SANDBOX_SYNC_TIMEOUT_MS,
  resolveSandboxSyncOptions,
  sandboxSyncTimeoutMsForBytes,
  type SandboxSyncOperation,
  type SandboxSyncOptions,
} from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import { readRemoteUserHome } from "./remote-user-home.js";
import { NativeRunnerIngressAcquisitionError, prepareNativeRemoteRunner, createNativeRunnerExecutionDriver, resolveRemoteRunnerTransportMode, type NativeRunnerAttachmentContext, type RemoteRunnerTransportMode } from "./native-runner-execution-driver.js";
import { NativeRunnerAttachmentRegistry } from "./native-runner-attachment-contexts.js";
import type { Db } from "@paperclipai/db";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  isNotNull,
  like,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  agentWakeupRequests,
  documentRevisions,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueDocuments,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
} from "@paperclipai/db";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { assertNativeRetainedSandboxBinding, deferNativeControllerRecovery, NativeControllerRecoveryWaitingError, readNativeControllerRecovery, resolveNativeControllerRecovery } from "./native-controller-recovery.js";
import { redactRunnerApiPayloads } from "./runner-api-log-redaction.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { createNativeCredentialUpdateOwner, appendNativeCredentialUpdate } from "./native-credential-updates.js";
import { canonicalNativeJson, nativeSha256 } from "./canonical.js";
import { RepeatedToolFailureGuard, ToolCallLoopError, toolCallLoopContinuationKey } from "./repeated-tool-failure-guard.js";
import { lockSourceRecoveryCoordinators } from "./native-source-recovery-ownership.js";
import {
  inspectPriorRemoteSandboxLeases,
  nativeRunNeverOpened,
  nativeRunStartNeverReachedRunner,
  priorRemoteSandboxLeasesExcludeCurrent,
} from "./native-never-opened-run.js";
import { nativeToolTelemetryOperation, PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import {
  dispatchToolCallback, interruptedToolCallbackOutcome, recoverToolCallback, toolCallbackRunningInThisProcess,
  type SemanticInputAdmission,
} from "../../vendor/paperclip-runner/index.js";
import { usesLiveApps } from "./app-tool-contract.js";
import { liveAppsForExecution, warmAppCatalog } from "./live-assigned-mcp-tools.js";
import { createAssignedMcpTools, getAssignedMcpGateway } from "./assigned-mcp-tools.js";
import { withToolDiscoveryScope } from "../tool-gateway.js";
import { getNativeReviewAssignment, readNativeReviewAssignmentContext } from "./native-review-participant.js";
import { NativeChatAttachmentReadScope } from "./chat-attachment-read.js";
import {
  assertCurrentWakeCommentsRead,
  NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ,
  NATIVE_CURRENT_WAKE_COMMENTS_UNREAD,
  resolveCurrentWakeCommentsBinding,
} from "./current-wake-comments.js";
import { claimFirstTurnQueuedInput } from "./first-turn-queued-input.js";
import {
  renderNativeRunnerStagedAttachmentPrompt,
  stageNativeRunnerWakeAttachments,
} from "./native-runner-file-handoff.js";
import {
  NATIVE_PROVIDER_SIDE_EFFECT_PENDING,
  NATIVE_PROVIDER_STATE_INCOMPATIBLE,
  nativeRuntimeContextsMatch,
  nativeRuntimeContractForProvider,
  nativeToolContractFingerprintForTarget,
  resolveValidLockedToolContractFingerprint,
  type NativeToolExecutionTargetKind,
} from "./native-session-resume.js";
import { deterministicRunAttachFailure, runAttachRefusedSavedSession } from "./native-run-attach-failure.js";
import { clearRunProviderStateUnsaved, markAcceptedRunProviderStateUnsaved } from "./native-provider-state-unsaved.js";
import { verifyRetainedMaintenanceNoLaunch } from "./native-maintenance-no-launch.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { emitTerminalRunFailure, isNewTerminalRunFailure } from "../run-failure-report.js";
import {
  REMOTE_RECOVERY_MARKER_READ_SCRIPT, REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, REMOTE_RUNNER_RECOVERY_ERROR_CODE,
  REMOTE_RUNNER_EXIT_EVIDENCE_SCRIPT, RemoteRunnerRecoveryError, attachRemoteRunnerRecoveryDiagnostic, boundRemoteRunnerExitEvidence,
  describeExitedRemoteRunner, describeExitedRemoteRunnerReason, diagnosticMatchesSettledRunnerExit,
  exitedRunnerRequestedFreshBootstrap, formatRemoteRunnerRecoveryLabel, readRemoteRunnerRecoveryError, remoteRecoveryProbeReason,
  runnerStateAllowsFreshStart, runnerStateMatchesSettledExitPolicy, runnerStateRequestsFreshBootstrap,
  type RemoteRunnerRecoveryDiagnostic, type SettledRemoteRunnerExitPolicy,
} from "./remote-runner-recovery-diagnostics.js";
import {
  classifyNativeAttachmentStagingRefusal,
  hasDeterministicStagedAttachmentRefusal,
  nativeAttachmentStagingRefusalAction,
  nativeStagedAttachmentRefusal,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED,
  STAGED_ATTACHMENT_REFUSAL_ACTION,
  type NativeAttachmentStagingRefusalCode,
  type NativeStagedAttachmentCheck,
  type NativeStagedAttachmentRefusal,
} from "./native-staged-attachment-diagnostics.js";
import { isPluginRpcTimeout, readRemoteRunnerRecoveryProbe, REMOTE_RUNNER_PLUGIN_STALL_BUDGET_MS, REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS, remoteRunnerPluginStall, type RemoteRunnerPluginStall } from "./remote-runner-recovery-probe.js";
import { describeOwnFailedAttachment, inspectRemoteWarmSessionRecovery, isSettledRemoteWarmControlState, summarizePostTerminalEvents, type RemoteWarmSessionRecovery, unsettledControllerCommands, waitForLiveWarmSessionOwner } from "./remote-warm-session-recovery.js";
import { assertNativeWarmIngressRetirement, nativeWarmIngressAllocation, nativeWarmIngressIdentity, type NativeWarmIngressClaim, type NativeWarmIngressOwner } from "./native-warm-ingress-ownership.js";
import { nativeSupervisorBusyError, type NativeSupervisorBusyReason } from "./native-supervisor-busy-diagnostics.js";
import { resolveNativeStagedAttachmentRecovery, type NativeStagedAttachmentRecovery } from "./native-staged-attachment-recovery.js";
import { emitStartupReuse, environmentStartupReuse } from "@paperclipai/adapter-utils/startup-reuse";
import { persistActivity, publishActivity } from "../activity-log.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { documentService } from "../documents.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { issueService } from "../issues.js";
import {
  NATIVE_STATUS_ARBITER_POLICY_VERSION,
  type NativeAuthoritativeIssueStatus,
  type NativeStatusDecision,
} from "./status-arbiter.js";
import { conflict, HttpError } from "../../errors.js";
import { planReviewConfirmationInput } from "./native-plan-review-card.js";
import { redactSensitiveText } from "../../redaction.js";
import { classifyRemoteConnectionError } from "../remote-connection-failure.js";
import { resolvePaperclipRunnerBinary, resolvePaperclipRunnerBinaryAsync, resolveRemotePaperclipRunnerBinary, verifiedBundledRemoteRunnerBinary } from "./native-codex-runner.js";
import { resolveRemoteOpenCodeArtifacts } from "./remote-opencode-runtime.js";
import {
  createNativeRunTrace,
  isNativeRunRootHistoricalSpan,
  nativeRunPreparationStarts,
  recordNativeProviderPerformanceSpans,
  recordNativeRunnerStartupStep,
  resolveNativeTimeToFirstTokenStart,
  type NativeRunHistoricalSpan,
  type NativeRunSpanScope,
  type NativeRunTrace,
} from "./native-run-trace.js";
import { createNativeHarnessBackupStamp } from "./native-harness-backup-stamp.js";
import { readNativeRunWakeRequestedAtMs } from "./native-run-wake-anchor.js";
import { noteNativeRunnerEvidence } from "./native-runner-evidence-signal.js";
import { removeNativeHarnessBackup } from "./native-harness-backup-cleanup.js";
import { registerLiveRunnerGoalController } from "../runner-goal-control-broker.js";
import { applyRunnerGoalPrpEvent } from "../runner-goals.js";
import { currentControllerProcessStamp, currentProcessSpaceHash } from "../controller-process-identity.js";
import { proveOwnerGone } from "../owner-proof.js";
import {
  binaryTargetFromHeader,
  cachedDirectoryTreeSha256,
  cachedFileSha256,
  execFileBuffered,
} from "./off-loop-file-work.js";
import {
  SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT,
  discoverCachedSshRunner,
  installCachedSshProviderPack,
  installCachedSshRunner,
  isSshCachedProviderPackPath,
  normalizeSha256Hex,
  populateCachedSshProviderPack,
  populateCachedSshRunner,
} from "./ssh-artifact-cache.js";
import { reuseSandboxRunnerArtifact } from "./sandbox-runner-artifact.js";
import {
  NativeRunnerOwnershipUnverifiedError,
  isNativeRunnerOwnershipHeld,
  nativeManualAdmissionHoldMatches,
  nativeManualAdmissionOwnerColumns,
  NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE,
  NATIVE_ADOPTED_RUNNER_AUTHENTICATION_TIMEOUT,
} from "./native-runner-ownership.js";
import {
  currentNativeControllerIdentity,
  evaluateNativeControllerTakeover,
  recordLegacyHostFallbackProof,
  type NativeControllerTakeoverDecision,
  proveNativeLocalRunnerStopped,
  nativeProviderProcessIdentities,
  NATIVE_PROVIDER_PROCESS_EVENT_TYPES,
  type NativeLocalRunnerStopProof,
  isCurrentNativeControllerProcess,
  nextNativeProviderAttempt,
  NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT,
  type NativeControllerIdentity,
  type NativeRestartRecoveryClaim,
  carriesSettledPredecessorSession,
} from "./native-restart-recovery.js";
import {
  NativeCancellationPendingRecoveryError,
  NativeControllerDetachedForRestartError,
  detachNativeSessionsForRestart,
  NativeResultPendingFinalizationError,
  NativePostResultFailureError,
  activeNativeSessions,
  nativeRunsDetachingForRestart,
  nativeRunRecoveryFlushers,
  takePrefetchedPluginTaskDescriptionForRun,
  takePrefetchedLiveAppsForRun,
  nativeSessionStartups,
  detachActiveNativeSessionForRestart,
  waitForNativeSessionStartup,
  type ActiveNativeSession,
  type NativeSessionStartup,
} from "./native-session-registry.js";
import { TerminalPriorRunLoader, VerifiedTerminalPriorRun, VerifiedWarmTransitionBinding, createTerminalPriorRunLoader, hasRetainedWarmTransitionEvidence, isWarmTransitionSchema, nativeFailedRunRetryStateIsSafe, nativePreProviderRetryAfterCleanupStateIsSafe, readWarmTransitionSnapshot, verifyPriorRunnerdStateForSessionScope, verifyWarmTransitionRestart } from "./native-session-retry-recovery.js";
import { CLEANUP_GATE_OWNER_SCAN_LIMIT, CleanupGateOwner, SESSION_OPEN_EVENT_TYPES, assertCleanupActivationCommitted, assertRetainedNativeSourceArchiveSettled, failedStartupRetired, inspectRetainedNativeSessionCleanup, isCurrentLocalCodexToolContractFingerprint, provenStoppedOwnNativeSession, quarantinedOwnerStateRoot, reconcileRetainedNativeSessionCleanup, retireStoppedSessionCleanupGates, verifyStoppedNativeSessionForAutomaticReplacement, verifyStoppedNativeSessionForContinuation, verifyStoppedNativeSessionForReplacement } from "./native-session-stopped-cleanup.js";
import { FirstAgentEventKind, NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER, NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION, NATIVE_HARNESS_STATE_MISMATCH, NATIVE_PROVIDER_SESSION_CLOSED, NATIVE_PROVIDER_SESSION_CLOSED_ACTION, NATIVE_PROVIDER_SIDE_EFFECT_PENDING_ACTION, NATIVE_PROVIDER_STARTUP_REJECTED, NATIVE_PROVIDER_STARTUP_REJECTED_ACTION, NATIVE_PROVIDER_STATE_INCOMPATIBLE_ACTION, NATIVE_STARTUP_MODEL_REJECTED_ACTION, NATIVE_TURN_MODEL_REJECTED_ACTION, NativeRecoveryMode, NativeRuntimeRequestResolutionError, NativeSessionSteeringError, NativeSessionSteeringState, PERMANENT_HARNESS_STATE_MISMATCH_REASONS, PLUGIN_RESUME_REFUSAL_ACTION, PRE_SESSION_PLUGIN_TASK_OPERATIONS, PROVIDER_DURABLE_EVENT_TYPES, REFUSED_INTERRUPTED_START_ACTION, RUNNER_PROVIDER_SESSION_CLOSED, RUNNER_TASK_ADMISSION_REJECTED_ACTION, cancelNativeSession, classifyNativeSessionFailure, clearSteeringDeliveries, collectUnprovenCauseMessages, createRemoteWarmSessionUnprovenError, deterministicProviderStartupFailure, firstMeaningfulAgentEventKind, formatRemoteRunnerRecoverySummary, formatRemoteWarmSessionUnprovenDetail, getNativeSessionSteeringState, harnessStateMismatchAction, hasDeterministicPluginResumeRefusal, nativeAdmittedProviderAttemptLimit, nativeCancellationsInFlight, nativeCleanupRefusalAction, nativePreviousStartupFailureSignature, nativeProviderRecoveryEvidence, nativeRecoveryCommandUnanswered, nativeRemoteStartupRejectionCode, nativeRepeatedStartupFailure, nativeRepeatedStartupFailureAction, nativeRunnerExitConfirmed, nativeRunnerExitedBeforeSessionOpen, nativeSessionFailureDisposition, nativeSessionFailureSourceCode, nativeSessionRecoveryProjection, nativeStartupFailureMessage, nativeStartupFailureSignature, nativeUnansweredRunnerReplacementDisposition, performNativeCancellation, readSavedNativeAcceptedOutcome, record, resolveNativeCancellationStatus, resolveNativeRuntimeRequest, retireAndRelaunchSettledWarmPluginTask, runnerClosedTurnStartSession, runnerExitBeforeSessionOpenMessage, runnerIngressConnectionFailure, steerNativeSession, steeringDeliveries } from "./native-session-failure-steering.js";
import { CLEANUP_ACTIVATION_FILE, CLEANUP_CANONICAL_FILES, COARSE_FILE_TIMESTAMP_MARGIN_MS, NATIVE_PROVIDER_HOST_ENV_KEYS, PlanSynchronization, PriorRunnerdStateVerification, RuntimeQuestionFallback, SessionAuthorityEpoch, SessionSemanticToolInputRecovery, TURN_END_GOVERNED_WAIT_KINDS, appendRetainedNativeCleanupEvent, buildNativeProviderEnvironment, cleanupArchiveRootIdentity, cleanupCanonicalVacancy, cleanupProcessAbsent, cleanupProviderHomeSnapshot, cleanupStateSnapshot, continuingPendingInteractionIds, copyCleanupProviderHome, createGovernedWaitEventObservation, createSessionSemanticToolInputRecovery, executingNativeIngressAllocations, executingNativeOwnerScopes, executingRunnerdSessionScopes, initializingSessionToolAuthorities, legacyCompanyNativeSessionScopeKey, legacyCompanyRunnerdStateRoot, legacyRunnerdStateRoot, logPostTerminalEvents, materializeRuntimeQuestionFallback, measureNativeRunnerSpan, migrateLegacyRunnerdStateRoot, nativeConversationReplyResult, nativeGitHubLauncherKey, nativeGovernedWaitResult, nativeProviderSessionScope, nativeSessionKey, nativeSessionOwnerScope, nativeSessionScopeDigestIsBusy, nativeSessionScopeKey, nativeSessionWorkspaceScope, nativeToolCallLoopWaitResult, nativeToolsRefreshWaitResult, noLocalRunnerProcessForRun, pluginRunnerdAuthorityLifecycle, proposalBaseRevisionId, providerPlanMarkdown, quarantineRunnerdStateRoot, readBoundedNativeFile, readPendingGovernedWaitInteraction, readPluginRunnerReceiptRunId, rebaseRetainedNativeCleanupProviderHome, releaseIdleSessionToolAuthority, resolveNativeProviderEnvironment, retainedNativeCleanupJournalMatches, retireFailedBeforeTurnSessionRoot, retireSupersededWarmNativeSessions, runnerStateUnchangedSince, runnerdAuthorityLifecycle, runnerdAuthorityLifecycleWithVerifiedBackup, runnerdStateBase, runtimeInputLifecycleMetric, runtimeQuestionFallbackFromEvent, savePluginRunnerCheckpoint, scopedRunnerdStateRoot, scrubRunnerdQuarantineLaunchState, semanticProviderPlanMarkdown, sessionAttachmentRegistrationContexts, sessionHarnessBackupOwners, sessionToolAuthorityCount, sessionToolAuthorityEpochs, settlingNativeSessionScopes, synchronizeCompletedProviderPlan, unidentifiedLocalRunnerProvenAbsent, warmRetirementBusyReasons } from "./native-session-authority-plan.js";
import { NativeDriverKind, NativeHarnessBackupManifest, NativeHarnessBackupManifestInput, NativeHarnessPersistenceDirectory, NativeHarnessPersistenceProfile, NativeProviderKind, RELEASED_SOURCE_KEYS, RetiredRunnerLineage, VerifiedHarnessBackup, acpxRecoveryClaudeEffortMatches, acpxRecoveryGrokEffortMatches, acpxRecoveryGrokWebSearchMatches, acpxRecoveryModeMatches, acpxRecoveryPiThinkingMatches, archiveNeverOpenedRunnerdOwner, archiveRunnerdStateKeepingBackup, archivedRunnerStatePathForIdentity, armWarmNativeSessionIdleTimer, buildNativeHarnessBackupManifest, buildNativeHarnessBackupManifestStreamed, canReuseNativeProcess, canonicalJson, compatibleNativeHarnessBackupManifests, controllerProjectionInput, digestBackupDirectory, digestBackupDirectoryStreamed, durableProviderCheckpointFailureReason, harnessBackupCandidates, harnessBackupHoldsSession, harnessBackupRoot, hasRetiredPriorRunArchive, hasRetiredSessionContinuityBreak, idleWarmNativeSessionOwnerRunId, interruptedStartDownloadLimits, legacyCompanyNativeSessionCheckpointPath, legacyNativeSessionCheckpointPath, loadWarmNativeCheckpoint, matchesRemoteWarmExecution, matchesStagedAttachmentExecution, nativeControllerMigrationDescriptor, nativeHarnessBackupCursorConflict, nativeHarnessBackupManifest, nativeHarnessEnvironmentFingerprint, nativeProcessReuseKey, nativeSessionCanonicalJson, nativeSessionCheckpointDirectory, nativeSessionCheckpointPath, needsCoreGitHubAccess, neverOpenedRunnerdOwner, ownStartNeverReachedRunner, persistWarmNativeCheckpoint, pluginTaskConfiguredEnvironment, providerSessionIdentityFromDurableProviderState, providerSessionIdentityIsPresent, providerSessionIdentityTransitionIsAllowed, providerSessionReplaceableAfterStateLoss, readsControlPlaneSuspendSettlement, rebindWarmNativeCheckpointForExecution, recordedSessionProviderArtifacts, refreshFinishedPerTurnRunnerdProjection, releaseWarmNativeSession, releasedDurableIdentity, releasedWarmSource, remoteHarnessBackupExcludeEntries, remoteProviderStateNeverOpened, remoteResumeProviderSessionIdentity, resolveNativeHarnessPersistenceProfile, resolveReplacementWarmCheckpoint, resolveResumedIncompleteHarnessRecovery, restoreDurableHarnessForExecution, restoreInterruptedStartHarness, restoreNativeControllerProjections, restorePerTurnRunnerdController, restoreRemoteSuspendedRunnerCheckpoint, restoreWarmRunnerdController, retiredPriorArchiveIdentities, retiredRunnerLineage, runnerProviderStateFilename, shouldFastPathBrandNewWarmControllerRestore, shouldFastPathWarmControllerRestore, shouldRestoreNativeHarnessBackupIntoSandbox, startsInOwnSandbox, verifyNativeHarnessBackup, verifyNativeHarnessBackupStreamed, writeWarmNativeEnvelope } from "./native-session-checkpoints.js";
import { ACPX_BOOTSTRAP_TIMING_SPAN_NAMES, executePaperclipNativeSession, executePaperclipNativeSessionWithinScope, parseAcpxBootstrapTimingSpans, partitionProviderPerformanceSpans, preExecutionTerminalFailureCode, preExecutionTerminalFailureCodeForMessage, settlePreExecutionTerminalFailure, supportsWarmSandboxExecutionContext, warmSandboxExecutionContextTimeoutMs } from "./native-session-entry-plan.js";
export { executePaperclipNativeSession, parseAcpxBootstrapTimingSpans, partitionProviderPerformanceSpans, supportsWarmSandboxExecutionContext };
export type { NativeHarnessBackupManifest, NativeHarnessPersistenceDirectory, NativeHarnessPersistenceProfile, RetiredRunnerLineage };
export { buildNativeHarnessBackupManifest, buildNativeHarnessBackupManifestStreamed, canonicalJson, durableProviderCheckpointFailureReason, interruptedStartDownloadLimits, loadWarmNativeCheckpoint, matchesRemoteWarmExecution, nativeControllerMigrationDescriptor, nativeHarnessBackupCursorConflict, nativeSessionCanonicalJson, nativeSessionCheckpointPath, persistWarmNativeCheckpoint, providerSessionIdentityFromDurableProviderState, providerSessionIdentityTransitionIsAllowed, providerSessionReplaceableAfterStateLoss, remoteHarnessBackupExcludeEntries, remoteProviderStateNeverOpened, remoteResumeProviderSessionIdentity, resolveNativeHarnessPersistenceProfile, resolveResumedIncompleteHarnessRecovery, restoreRemoteSuspendedRunnerCheckpoint, runnerProviderStateFilename, shouldFastPathBrandNewWarmControllerRestore, shouldFastPathWarmControllerRestore, shouldRestoreNativeHarnessBackupIntoSandbox, verifyNativeHarnessBackup, verifyNativeHarnessBackupStreamed };
export type { PriorRunnerdStateVerification };
export { CLEANUP_ACTIVATION_FILE, CLEANUP_CANONICAL_FILES, SessionAuthorityEpoch, TURN_END_GOVERNED_WAIT_KINDS, appendRetainedNativeCleanupEvent, buildNativeProviderEnvironment, cleanupArchiveRootIdentity, cleanupCanonicalVacancy, cleanupProcessAbsent, cleanupProviderHomeSnapshot, cleanupStateSnapshot, continuingPendingInteractionIds, copyCleanupProviderHome, createGovernedWaitEventObservation, executingRunnerdSessionScopes, initializingSessionToolAuthorities, legacyCompanyRunnerdStateRoot, legacyRunnerdStateRoot, materializeRuntimeQuestionFallback, nativeConversationReplyResult, nativeGovernedWaitResult, nativeSessionKey, nativeSessionScopeDigestIsBusy, nativeSessionScopeKey, nativeSessionWorkspaceScope, nativeToolCallLoopWaitResult, nativeToolsRefreshWaitResult, noLocalRunnerProcessForRun, providerPlanMarkdown, readBoundedNativeFile, readPendingGovernedWaitInteraction, rebaseRetainedNativeCleanupProviderHome, resolveNativeProviderEnvironment, retainedNativeCleanupJournalMatches, runnerdAuthorityLifecycle, runnerdAuthorityLifecycleWithVerifiedBackup, runnerdStateBase, runtimeInputLifecycleMetric, runtimeQuestionFallbackFromEvent, scopedRunnerdStateRoot, scrubRunnerdQuarantineLaunchState, semanticProviderPlanMarkdown, sessionToolAuthorityCount, synchronizeCompletedProviderPlan, unidentifiedLocalRunnerProvenAbsent };
export type { NativeSessionSteeringState };
export { NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER, NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION, NATIVE_HARNESS_STATE_MISMATCH, NATIVE_PROVIDER_SESSION_CLOSED, NATIVE_PROVIDER_SESSION_CLOSED_ACTION, NATIVE_PROVIDER_STARTUP_REJECTED, NATIVE_PROVIDER_STARTUP_REJECTED_ACTION, NativeRuntimeRequestResolutionError, NativeSessionSteeringError, cancelNativeSession, createRemoteWarmSessionUnprovenError, firstMeaningfulAgentEventKind, getNativeSessionSteeringState, nativeAdmittedProviderAttemptLimit, nativePreviousStartupFailureSignature, nativeProviderRecoveryEvidence, nativeRecoveryCommandUnanswered, nativeRemoteStartupRejectionCode, nativeRepeatedStartupFailure, nativeRepeatedStartupFailureAction, nativeRunnerExitConfirmed, nativeRunnerExitedBeforeSessionOpen, nativeSessionFailureDisposition, nativeSessionFailureSourceCode, nativeSessionRecoveryProjection, nativeStartupFailureMessage, nativeStartupFailureSignature, nativeUnansweredRunnerReplacementDisposition, record, resolveNativeCancellationStatus, resolveNativeRuntimeRequest, retireAndRelaunchSettledWarmPluginTask, steerNativeSession };
export { assertCleanupActivationCommitted, assertRetainedNativeSourceArchiveSettled, provenStoppedOwnNativeSession, reconcileRetainedNativeSessionCleanup, retireStoppedSessionCleanupGates, verifyStoppedNativeSessionForAutomaticReplacement, verifyStoppedNativeSessionForContinuation, verifyStoppedNativeSessionForReplacement };
export { nativeFailedRunRetryStateIsSafe, nativePreProviderRetryAfterCleanupStateIsSafe };
export {
  NativeCancellationPendingRecoveryError,
  NativeControllerDetachedForRestartError,
  prefetchPluginTaskDescriptionForRun,
  clearPrefetchedPluginTaskDescriptionForRun,
  prefetchLiveAppsForRun,
  clearPrefetchedLiveAppsForRun,
  detachNativeSessionsForRestart,
} from "./native-session-registry.js";

const MAX_REMOTE_CHECKPOINT_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_CHECKPOINT_ENTRIES = 20_000;
// Identity is read from the complete control-plane state, including its PRP
// event window. Match the transport's bounded reader so verbose valid turns do
// not lose continuation authority merely because their history exceeds 64 MiB.
export const NATIVE_CONTROL_PLANE_STATE_MAX_BYTES = 256 * 1024 * 1024;
export const NATIVE_RUNNER_STATE_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_WARM_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024;
export const CODEX_HOME_NON_PERSISTENT_ENTRIES = [
  "tmp",
  ".tmp",
  "auth.json",
  "config.toml",
] as const;
const CODEX_REMOTE_PLUGIN_MARKETPLACES = [
  "openai-curated-remote",
  "created-by-me-remote",
  "workspace-directory",
  "workspace-shared-with-me",
  "workspace-shared-with-me-private",
  "workspace-shared-with-me-unlisted",
] as const;
const CODEX_HOME_REDOWNLOADABLE_ENTRIES = [
  ".remote-plugin-install-staging",
  "cache/remote_plugin_catalog",
  "plugins/.remote-plugin-install-staging",
  ...CODEX_REMOTE_PLUGIN_MARKETPLACES.map((marketplace) => `plugins/cache/${marketplace}`),
] as const;
export const CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES = [
  ...CODEX_HOME_NON_PERSISTENT_ENTRIES,
  "auth-refresh.json",
  "auth-refresh.json.tmp",
  ...CODEX_HOME_REDOWNLOADABLE_ENTRIES,
] as const;
export const CODEX_HOME_REMOTE_BACKUP_EXCLUDED_ENTRIES = [
  "skills",
] as const;
export const OPENCODE_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES = [
  OPENCODE_ISOLATED_HOMES_DIRECTORY,
  "config/opencode/node_modules",
] as const;
export const ACPX_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES = [
  "home/.npm",
  "data/pnpm/store",
] as const;
export const RUNNERD_STATE_SCHEMA = "paperclip.runner.durable.state.v1";
export const CODEX_PROVIDER_STATE_SCHEMA = "paperclip.runner.codex-provider-state.v1";
export const ACPX_PROVIDER_STATE_SCHEMA = "paperclip.runner.acpx-provider-state.v3";
export const MANAGED_PROVIDER_STATE_SCHEMA =
  "paperclip.runner.managed-provider-state.v1";
export const RUNNERD_STATE_LIFECYCLES = new Set([
  "connecting",
  "ready",
  "backpressure",
  "recoverable_failure",
  "unrecoverable",
  "suspended",
  "stopped",
  "revoked",
]);
export const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);
export const NATIVE_SESSION_CANCELLATION_CLEANUP_GRACE_MS = 2_000;
const NATIVE_RUNTIME_REQUEST_RESOLUTION_CACHE_MAX = 256;
export type NativeRuntimeRequestResolution = {
  runId: string;
  fingerprint: string;
  commandId: string;
  pending: Promise<void>;
  completedAt: number | null;
};
export const nativeRuntimeRequestResolutions = new Map<
  string,
  NativeRuntimeRequestResolution
>();

/** The shared prover's verdict on a recovered local runner, recorded on this
 * host by an earlier boot (no boot id, so this process is never assumed). */
function proveRecoveryProcess(input: { pid: number; startedAt: string }) {
  return proveOwnerGone({ kind: "local", scope: "native_recovery_runner", generation: null, host: null,
    processSpace: currentProcessSpaceHash(), bootId: null, pid: input.pid, processStartedAt: input.startedAt,
    processGroupId: null });
}

/**
 * False only when the shared prover proves the recorded runner gone (its PID
 * is dead or reused by a later process). The runner treats false as exit
 * evidence, so an unreadable or inconsistent start time stays alive.
 */
export async function recoveryProcessMayBeAlive(input: {
  pid: number;
  startedAt: string;
}): Promise<boolean> {
  return (await proveRecoveryProcess(input)).verdict !== "gone";
}

async function signalVerifiedRecoveryProcess(
  input: { pid: number; startedAt: string },
  signal: NodeJS.Signals,
): Promise<boolean> {
  // Signal only the proven same process (start time within the shared
  // precision window), never an ambiguous or reused PID.
  if ((await proveRecoveryProcess(input)).verdict !== "alive") return false;
  try {
    return process.kill(input.pid, signal);
  } catch {
    return false;
  }
}

export function pruneNativeRuntimeRequestResolutionCache(): void {
  const completed = [...nativeRuntimeRequestResolutions.entries()]
    .filter(([, resolution]) => resolution.completedAt !== null)
    .sort(
      ([, left], [, right]) =>
        (left.completedAt ?? 0) - (right.completedAt ?? 0),
    );
  for (
    let index = 0;
    index < completed.length - NATIVE_RUNTIME_REQUEST_RESOLUTION_CACHE_MAX;
    index += 1
  ) {
    nativeRuntimeRequestResolutions.delete(completed[index]![0]);
  }
}

function clearNativeRuntimeRequestResolutions(runId: string): void {
  for (const [key, resolution] of nativeRuntimeRequestResolutions) {
    if (resolution.runId === runId) {
      nativeRuntimeRequestResolutions.delete(key);
    }
  }
}

export type NativeInstructionWorkingCopy = {
  /** Present only for a complete registered agent_files materialization. */
  runId?: string;
  preparationKey?: string;
  root?: string;
  checkpointWarm?: () => Promise<boolean>;
  hasChanges: () => Promise<boolean>;
  collectStopped: () => Promise<void>;
  retirementFailed?: () => Promise<void>;
};

type WarmAttachAssignedMcpHandle = {
  readonly forInitialAuthority: Awaited<ReturnType<typeof createAssignedMcpTools>> | undefined;
  borrow(): Awaited<ReturnType<typeof createAssignedMcpTools>> | undefined;
  borrowForRun(next: {
    gatewayPublicId: string;
    bearerToken: string;
    expectedAssignmentDigest: string;
  }): Promise<Awaited<ReturnType<typeof createAssignedMcpTools>> | null>;
  claimForWarmSession(): boolean;
  releaseWarmSession(): void;
  isClosed(): boolean;
};

export function createTransferableAssignedMcpHandle<T extends { close?: () => void }>(
  assignedMcpTools: T | undefined,
): {
  readonly forInitialAuthority: T | undefined;
  borrow(): T | undefined;
  borrowForRun(next: {
    gatewayPublicId: string;
    bearerToken: string;
    expectedAssignmentDigest: string;
  }): Promise<T | null>;
  claimForWarmSession(): boolean;
  releaseWarmSession(): void;
  isClosed(): boolean;
} {
  let ownedByWarmSession = false;
  let closed = false;
  const originalClose = assignedMcpTools?.close?.bind(assignedMcpTools);
  const closeUnderlying = () => {
    if (closed) return;
    closed = true;
    originalClose?.();
  };
  let initialAuthority = assignedMcpTools;
  if (assignedMcpTools && originalClose) {
    const guardedClose = () => {
      if (!ownedByWarmSession) closeUnderlying();
    };
    const closeDescriptor = Object.getOwnPropertyDescriptor(assignedMcpTools, "close");
    if (closeDescriptor?.writable !== false && Object.isExtensible(assignedMcpTools)) {
      assignedMcpTools.close = guardedClose;
    } else {
      initialAuthority = { ...assignedMcpTools, close: guardedClose } as T;
    }
  }
  return {
    forInitialAuthority: initialAuthority,
    borrow: () =>
      assignedMcpTools && !closed
        ? ({ ...assignedMcpTools, close: () => {} } as T)
        : undefined,
    borrowForRun: async (next: {
      gatewayPublicId: string;
      bearerToken: string;
      expectedAssignmentDigest: string;
    }): Promise<T | null> => {
      if (!assignedMcpTools || closed) return null;
      const rebindable = assignedMcpTools as T & {
        rebindForRun?: (input: {
          gatewayPublicId: string;
          bearerToken: string;
          expectedAssignmentDigest: string;
        }) => Promise<T | null>;
      };
      if (typeof rebindable.rebindForRun !== "function") return null;
      return rebindable.rebindForRun(next);
    },
    claimForWarmSession: () => {
      if (closed) return false;
      ownedByWarmSession = true;
      return true;
    },
    releaseWarmSession: () => {
      closeUnderlying();
    },
    isClosed: () => closed,
  };
}

export function computeWarmAssignedMcpKey(input: {
  companyId: string;
  workMode: string;
  providerKind: NativeExecutionInput["provider"]["kind"];
  providerAgent?: string;
  pinnedMcpDigest?: string;
  pinnedSkillKeys: readonly string[];
  runnerEnvironment?: NodeJS.ProcessEnv;
}): string {
  const assignedMcpUrl = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_URL ?? "";
  const assignedMcpToken = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_TOKEN ?? "";
  const assignedMcpName = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_NAME ?? "";
  const hasAssignedMcp = Boolean(assignedMcpName || assignedMcpUrl || assignedMcpToken);
  const firstPartyOnly = input.providerKind === "grok_bot";
  const museRuntime = input.providerKind === "muse";
  const delivery = input.providerKind === "opencode" ? "on_demand" : "default";
  const presentation = input.providerKind === "acpx" && input.providerAgent === "claude" ? "claude" : "default";
  const connectorSkillKeys = [...new Set(input.pinnedSkillKeys)].sort();
  return nativeSha256({
    companyId: input.companyId,
    workMode: input.workMode,
    providerKind: input.providerKind,
    providerAgent: input.providerAgent ?? null,
    firstPartyOnly,
    museRuntime,
    delivery,
    presentation,
    hasAssignedMcp,
    assignedMcpUrl,
    assignedMcpName,
    pinnedMcpDigest: input.pinnedMcpDigest ?? null,
    connectorSkillKeys,
  });
}

export function computeWarmPluginCredentialKey(input: {
  providerKind: NativeExecutionInput["provider"]["kind"];
  providerAgent?: string;
  taskId?: string;
  leaseId?: string | null;
  managedAiCredentialIdentity?: string;
  managedAiAccountIdentity?: string;
  managedAiCredentialHome?: string;
  hasWriteback: boolean;
  hasGoogleWriteback: boolean;
  projectIds: readonly string[];
  configuredEnvironment: Record<string, string>;
  geminiApiKeyPresent: boolean;
  openRouterProxyDigest?: string | null;
  lifecycleMode: string;
}): string {
  const sortedConfiguredEnv = Object.fromEntries(
    Object.entries(input.configuredEnvironment).sort(([a], [b]) => a.localeCompare(b)),
  );
  const stableManagedIdentity = Boolean(
    input.hasWriteback && input.managedAiCredentialIdentity && input.managedAiAccountIdentity,
  );
  const normalizedTaskId = input.taskId?.trim() || null;
  const normalizedLeaseId = input.leaseId?.trim() || null;
  return nativeSha256({
    providerKind: input.providerKind,
    providerAgent: input.providerAgent ?? null,
    taskId: normalizedTaskId,
    leaseId: normalizedTaskId ? null : normalizedLeaseId,
    hasLeaseId: normalizedLeaseId !== null,
    managedAiCredentialIdentity: input.managedAiCredentialIdentity ?? null,
    managedAiAccountIdentity: input.managedAiAccountIdentity ?? null,
    managedAiCredentialHome: stableManagedIdentity ? null : (input.managedAiCredentialHome ?? null),
    hasWriteback: input.hasWriteback,
    hasGoogleWriteback: input.hasGoogleWriteback,
    projectIds: [...input.projectIds],
    configuredEnvironment: sortedConfiguredEnv,
    geminiApiKeyPresent: input.geminiApiKeyPresent,
    openRouterProxyDigest: input.openRouterProxyDigest ?? null,
    lifecycleMode: input.lifecycleMode,
  });
}

function createRemoteWorkspaceBindings(
  remoteCwd: string,
  runner: CommandManagedRuntimeRunner,
) {
  return {
    installRemoteArtifact: createArtifactInstaller(remoteCwd, runner),
    extractRemoteGitPatch: createRemoteGitPatchExtractor(remoteCwd, runner),
    readRemoteWorkspaceFile: (
      file: Parameters<typeof readVerifiedRemoteWorkspaceFile>[0] extends infer P
        ? Omit<P, "runner" | "workspaceRoot">
        : never,
    ) => readVerifiedRemoteWorkspaceFile({ runner, workspaceRoot: remoteCwd, ...file }),
    readRemoteApiFile: (filePath: string, maxBytes: number) =>
      readRemoteWorkspaceApiFile({ runner, workspaceRoot: remoteCwd, filePath, maxBytes }),
    streamRemoteApiFile: (filePath: string, maxBytes: number, onBytesWritten?: (bytes: number) => void) =>
      streamRemoteWorkspaceFileToTemp({
        runner,
        workspaceRoot: remoteCwd,
        filePath,
        maxBytes,
        onBytesWritten,
      }),
  };
}

type AttachedPluginTaskLeaseBinding = {
  db: Db;
  companyId: string;
  leaseId: string;
  runId: string;
  taskId: string;
  syncOnControlPlaneAttach: boolean;
};

type WarmAttachReusableState = {
  assignedMcpKey: string;
  assignedMcpTokenDigest?: string | null;
  assignedMcpHandle: WarmAttachAssignedMcpHandle;
  descriptor: () => ReturnType<NativeSessionBackend["descriptor"]>;
  providerKind: NativeExecutionInput["provider"]["kind"];
  providerAgent?: string;
  targetKind: "local" | "remote";
  usesPluginTask: boolean;
  pluginTaskId?: string;
  pluginTaskLeaseId?: string | null;
  setAttachedPluginTaskLease?: (next: AttachedPluginTaskLeaseBinding | null) => void;
  pluginTaskDescription?: PluginTaskDescription;
  pluginTaskOwner?: ReturnType<typeof createPluginRunnerTaskOwner>;
  pluginTaskCredentialKey?: string;
  pluginTaskOwnerInputBase?: Parameters<typeof createPluginRunnerTaskOwner>[0];
  pluginTaskLiveWriteback?: boolean;
  pluginWorkspaceBindings?: {
    readRemoteApiFile?: PaperclipRunnerToolAuthority["binding"]["readRemoteApiFile"];
    readRemoteTaskFile?: PaperclipRunnerToolAuthority["binding"]["readRemoteTaskFile"];
    installRemoteArtifact?: PaperclipRunnerToolAuthority["binding"]["installRemoteArtifact"];
    extractRemoteGitPatch?: PaperclipRunnerToolAuthority["binding"]["extractRemoteGitPatch"];
  };
  remoteCwd?: string;
  remoteTransport?: "ssh" | "sandbox";
  remoteEnvironmentId?: string | null;
  remoteProviderKey?: string;
  remoteLeaseId?: string;
  remoteProviderLeaseId?: string;
  createRemoteCheckpoint?: (runCtx: {
    execution: NativeExecutionInput;
    runnerInstanceId: string;
    remoteLeaseId?: string;
    remoteProviderLeaseId?: string;
    reusableLeaseConfigured?: boolean;
    remoteCommandRunner?: CommandManagedRuntimeRunner;
    trace?: NativeRunnerAttachmentContext["trace"];
    onLog?: NativeRunnerAttachmentContext["onLog"];
  }) => (settlement: "settled" | "unsettled") => Promise<void>;
  remoteCredentialTarget?: { root: string; runner: Pick<CommandManagedRuntimeRunner, "execute"> };
  preconfiguredHome?: boolean;
  hasAntigravityOrGrokOrCursorCloud?: boolean;
  remoteWorkspaceBindings?: {
    installRemoteArtifact?: PaperclipRunnerToolAuthority["binding"]["installRemoteArtifact"];
    extractRemoteGitPatch?: PaperclipRunnerToolAuthority["binding"]["extractRemoteGitPatch"];
    readRemoteWorkspaceFile?: PaperclipRunnerToolAuthority["binding"]["readRemoteWorkspaceFile"];
    readRemoteApiFile?: PaperclipRunnerToolAuthority["binding"]["readRemoteApiFile"];
    streamRemoteApiFile?: PaperclipRunnerToolAuthority["binding"]["streamRemoteApiFile"];
  };
  remoteCleanupLease?: { leaseId: string; provider: string | null; providerLeaseId: string | null } | null;
  managedAiCredentialHome?: string;
  managedAiAccountIdentity?: string;
  managedAiCredentialIdentity?: string;
  hasManagedAiCredentialWriteback?: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  isNativeReview: boolean;
  isReleased: () => boolean;
  claim: () => boolean;
  release: () => void;
};

export function explainFastPathWarmSessionAttach(input: {
  useRunnerd: boolean;
  hasCustomBackend: boolean;
  hasExistingWarmSession: boolean;
  reusingReleasedRunner: boolean;
  hasRelaunchReleased: boolean;
  hasRemoteWarmRecovery: boolean;
  hasRestartRecovery: boolean;
  refreshTools?: boolean;
  toolRefreshOnResume?: boolean;
  executionSchema: NativeExecutionInput["schema"];
  currentAssignedMcpKey: string;
  currentProviderKind: NativeExecutionInput["provider"]["kind"];
  currentProviderAgent?: string;
  currentTargetKind: "local" | "remote";
  currentUsesPluginTask: boolean;
  currentPluginTaskId?: string;
  currentRetainedPluginTaskOwner?: unknown;
  currentPluginCredentialKey?: string;
  currentRemoteCwd?: string;
  currentRemoteTransport?: "ssh" | "sandbox";
  currentRemoteEnvironmentId?: string | null;
  currentRemoteProviderKey?: string;
  currentRemoteLeaseId?: string;
  currentRemoteProviderLeaseId?: string;
  requiresRemoteOpencodeArtifactStorage: boolean;
  managedAiCredentialHome?: string;
  managedAiAccountIdentity?: string;
  managedAiCredentialIdentity?: string;
  hasManagedAiCredentialWriteback?: boolean;
  currentInstallableRoutinesEnabled?: boolean;
  currentCodeModeEnabled?: boolean;
  currentInteractiveDecisionViewsEnabled?: boolean;
  warmAttachState?: {
    assignedMcpKey: string;
    providerKind: NativeExecutionInput["provider"]["kind"];
    providerAgent?: string;
    targetKind: "local" | "remote";
    usesPluginTask: boolean;
    pluginTaskId?: string;
    pluginTaskDescription?: { taskId: string };
    pluginTaskOwner?: unknown;
    pluginTaskCredentialKey?: string;
    remoteCwd?: string;
    remoteTransport?: "ssh" | "sandbox";
    remoteEnvironmentId?: string | null;
    remoteProviderKey?: string;
    remoteLeaseId?: string;
    remoteProviderLeaseId?: string;
    hasRemoteCheckpoint?: boolean;
    hasRemoteCredentialTarget?: boolean;
    hasAntigravityOrGrokOrCursorCloud?: boolean;
    managedAiCredentialHome?: string;
    managedAiAccountIdentity?: string;
    managedAiCredentialIdentity?: string;
    hasManagedAiCredentialWriteback?: boolean;
    installableRoutinesEnabled?: boolean;
    codeModeEnabled?: boolean;
    interactiveDecisionViewsEnabled?: boolean;
    isNativeReview: boolean;
    isReleased: () => boolean;
  };
}): string | null {
  if (!input.useRunnerd) return "not_runnerd";
  if (input.hasCustomBackend) return "custom_backend";
  if (!input.hasExistingWarmSession) return "no_existing_warm_session";
  if (input.reusingReleasedRunner) return "reusing_released_runner";
  if (input.hasRelaunchReleased) return "relaunch_released";
  if (input.hasRemoteWarmRecovery) return "remote_warm_recovery";
  if (input.hasRestartRecovery) return "restart_recovery";
  if (input.refreshTools === true) return "refresh_tools";
  // Note: `toolRefreshOnResume` is a static harness capability flag (true for
  // Codex/Claude), not a per-run refresh request. Explicit refresh requests are
  // gated by `input.refreshTools === true` above, and any actual MCP/assignment
  // change between turns is gated by `state.assignedMcpKey !== input.currentAssignedMcpKey`
  // below (plus generation-fenced `rebindForRun` + live `validateNamedGatewayToken`).
  if (input.executionSchema === "paperclip.native-execution-input.v6" || input.executionSchema === "paperclip.native-execution-input.v8") {
    return "unsupported_execution_schema";
  }
  const state = input.warmAttachState;
  if (!state) return "no_warm_attach_state";
  if (state.isReleased()) return "warm_state_released";
  if (state.isNativeReview) return "native_review";
  if (Boolean(state.installableRoutinesEnabled) !== Boolean(input.currentInstallableRoutinesEnabled)) return "installable_routines_mismatch";
  if (Boolean(state.codeModeEnabled) !== Boolean(input.currentCodeModeEnabled)) return "code_mode_mismatch";
  if (Boolean(state.interactiveDecisionViewsEnabled) !== Boolean(input.currentInteractiveDecisionViewsEnabled)) return "decision_views_mismatch";
  if (state.assignedMcpKey !== input.currentAssignedMcpKey) return "assigned_mcp_key_mismatch";
  if (state.providerKind !== input.currentProviderKind || state.providerAgent !== input.currentProviderAgent) {
    return "provider_mismatch";
  }
  if (state.targetKind !== input.currentTargetKind || state.usesPluginTask !== input.currentUsesPluginTask) {
    return "target_kind_mismatch";
  }
  if (input.currentUsesPluginTask) {
    if (!input.currentPluginTaskId || state.pluginTaskId !== input.currentPluginTaskId) return "plugin_task_id_mismatch";
    if (state.pluginTaskDescription?.taskId !== input.currentPluginTaskId) return "plugin_task_description_mismatch";
    if (!state.pluginTaskOwner || state.pluginTaskOwner !== input.currentRetainedPluginTaskOwner) return "plugin_task_owner_mismatch";
    if (!input.currentPluginCredentialKey || state.pluginTaskCredentialKey !== input.currentPluginCredentialKey) return "plugin_credential_key_mismatch";
  } else if (input.currentTargetKind === "remote") {
    if (input.requiresRemoteOpencodeArtifactStorage) return "remote_opencode_artifact_storage";
    if (state.hasAntigravityOrGrokOrCursorCloud) return "remote_antigravity_grok_or_cursor_cloud";
    if (!input.currentRemoteCwd || state.remoteCwd !== input.currentRemoteCwd) return "remote_cwd_mismatch";
    if (state.remoteTransport !== input.currentRemoteTransport) return "remote_transport_mismatch";
    if (state.remoteEnvironmentId !== input.currentRemoteEnvironmentId) return "remote_environment_mismatch";
    if (state.remoteProviderKey !== input.currentRemoteProviderKey) return "remote_provider_key_mismatch";
    if (!state.hasRemoteCheckpoint) return "remote_checkpoint_missing";
    const priorProviderLeaseId = state.remoteProviderLeaseId?.trim() || undefined;
    const currentProviderLeaseId = input.currentRemoteProviderLeaseId?.trim() || undefined;
    const priorLeaseId = state.remoteLeaseId?.trim() || undefined;
    const currentLeaseId = input.currentRemoteLeaseId?.trim() || undefined;
    if (priorProviderLeaseId || currentProviderLeaseId) {
      if (!priorProviderLeaseId || !currentProviderLeaseId || priorProviderLeaseId !== currentProviderLeaseId) {
        return "remote_provider_lease_mismatch";
      }
      if (!priorLeaseId || !currentLeaseId) {
        return "remote_lease_mismatch";
      }
    } else if (priorLeaseId !== currentLeaseId) {
      return "remote_lease_mismatch";
    }
    if (
      (input.managedAiCredentialHome !== undefined || input.hasManagedAiCredentialWriteback === true) &&
      !state.hasRemoteCredentialTarget
    ) {
      return "remote_credential_target_missing";
    }
  }
  if (!input.currentUsesPluginTask) {
    if (state.hasAntigravityOrGrokOrCursorCloud) return "antigravity_grok_or_cursor_cloud";
    const hasWriteback = Boolean(input.hasManagedAiCredentialWriteback);
    if (
      Boolean(state.hasManagedAiCredentialWriteback) !== hasWriteback ||
      state.managedAiAccountIdentity !== input.managedAiAccountIdentity ||
      state.managedAiCredentialIdentity !== input.managedAiCredentialIdentity ||
      (!hasWriteback && state.managedAiCredentialHome !== input.managedAiCredentialHome)
    ) {
      return "managed_ai_credential_mismatch";
    }
  }
  return null;
}

export function canFastPathWarmSessionAttach(input: Parameters<typeof explainFastPathWarmSessionAttach>[0]): boolean {
  return explainFastPathWarmSessionAttach(input) === null;
}

export type WarmNativeSession = {
  ingressOwner?: NativeWarmIngressOwner;
  onReleased: () => void;
  sessionCheckpointPersisted?: (snapshot: PersistedNativeSession) => void;
  warmAttachState?: WarmAttachReusableState;
  pluginTaskId?: string;
  /** The sandbox that holds this owner's Runner, when it runs in one. */
  providerLeaseId?: string;
  sandboxLeaseDb?: Db;
  sandboxRunner?: { runner: CommandManagedRuntimeRunner; remoteCwd: string };
  closeFailureEvidenceLogged?: boolean;
  /** A successor's retirement of this owner failed; it stays registered for its own sandbox. */
  retirementUnproven?: boolean;
  observabilityCompatibilityKey?: string;
  runId: string;
  issueId: string;
  instructionWorkingCopy?: NativeInstructionWorkingCopy;
  instructionPreparationRunId?: string;
  agentId: string;
  instructionCopy?: { runId: string; root?: string; targetIdentity: string; collectStopped: () => Promise<void> };
  preparingRunId?: string;
  githubAccess?: NativeGitHubAccess;
  session: NativeSession;
  ownerToken: symbol;
  configDigest: string;
  processConfigDigest?: string;
  ownerScope: string;
  normalizedSessionId: string;
  companyId: string;
  environmentId: string | null;
  busy: boolean;
  released?: boolean;
  controllerDetachedForRestart?: boolean;
  finishRelease?: () => Promise<void>;
  closeOnReleaseReason?: string;
  idleCloseRetries?: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastActivityAt: string;
};

const WARM_CLOSE_FAILURE_DETAIL_MAX = 2_000;
const WARM_NATIVE_SESSION_CLOSE_CONCURRENCY = 4;
export const WARM_IDLE_CLOSE_RETRY_MS = 5_000;
export const WARM_IDLE_CLOSE_MAX_RETRIES = 3;

export function describeWarmCloseFailure(error: unknown): string {
  const describe = (value: unknown): string => {
    if (value instanceof AggregateError) return [value.message, ...value.errors.map(describe)].join("; ");
    if (!(value instanceof Error)) return String(value);
    const code = "code" in value && typeof value.code === "string" ? `${value.code}: ` : "";
    const settlement = value instanceof NativeSessionCloseUnrecoverableError && value.settlement
      ? ` ${JSON.stringify(value.settlement)}` : "";
    const remote = readRemoteRunnerRecoveryError(value);
    const recovery = remote ? ` [${remote.stage}/${remote.reason}${remote.runnerLifecycle ? `/${remote.runnerLifecycle}` : ""}]` : "";
    const cause = value.cause === undefined ? "" : ` (cause: ${describe(value.cause)})`;
    return `${code}${value.message}${recovery}${settlement}${cause}`;
  };
  const text = describe(error).replaceAll(/[\r\n]+/g, " ");
  return text.length > WARM_CLOSE_FAILURE_DETAIL_MAX ? `${text.slice(0, WARM_CLOSE_FAILURE_DETAIL_MAX)}…` : text;
}

export type WarmNativeSessionCloseFailure = {
  runId: string;
  issueId: string;
  environmentId: string | null;
  providerLeaseId: string | null;
  reason: string;
};

export type WarmNativeSessionCloseResult = {
  closed: number;
  busy: number;
  failed: number;
  failures: WarmNativeSessionCloseFailure[];
};

export async function closeWarmNativeSession(entry: WarmNativeSession, reason: string, options?: {
  preserveInstructionsForRunId?: string;
  discardUnsettledSession?: boolean;
  onForcedStopFailed?: (error: unknown) => void;
  timeController?: ReturnType<typeof createRunPreparationTiming>;
  sameSandboxRetirementTarget?: AdapterExecutionTarget | null;
}) {
  if (entry.controllerDetachedForRestart) return detachReleasedWarmNativeSession(entry);
  const measure = <T>(phase: Parameters<ReturnType<typeof createRunPreparationTiming>>[0], work: () => Promise<T>) =>
    options?.timeController ? options.timeController(phase, work) : work();
  const retirementTask = sameSandboxRetirementTask(entry, options?.sameSandboxRetirementTarget);
  const retirementOwner = retirementTask
    ? (pluginTaskSessionOwners.get(entry.session) ?? entry.warmAttachState?.pluginTaskOwner)
    : undefined;
  const runWithRetirementTransport = <T>(work: () => Promise<T>): Promise<T> =>
    retirementOwner && retirementTask && typeof retirementOwner.withSameTaskRetirementTransport === "function"
      ? retirementOwner.withSameTaskRetirementTransport(retirementTask, work)
      : work();
  // Revoke before awaiting process retirement/checkpoint IO.
  const stopping = entry.githubAccess?.stop();
  try {
    await measure("warm_session_close", () => runWithRetirementTransport(async () => {
      try { await entry.session.close({ reason }); }
      catch (error) {
        // A new conversation does not consume the old checkpoint, so the old
        // owner's unprovable close must not fail it once that owner is contained:
        // Launcher proves the exact task stopped and completed its credential
        // handoff (the successor forces this when close left it unproven), or,
        // without a task owner, the Runner itself durably suspended. Unsettled
        // Core tool callbacks (a governed-wait park leaves one) belong to the
        // discarded conversation: its run is terminal, its provider is stopped,
        // and the new conversation never replays them. With a Launcher receipt
        // any close error qualifies, including a controller journal drain that
        // outlived the close grace: the old journal lives in the discarded
        // session's own state root, and its Runner is stopped. Without a task
        // owner, other close errors can mean controller authority is still live.
        const discardable = options?.discardUnsettledSession === true;
        const owner = discardable ? pluginTaskSessionOwners.get(entry.session) : undefined;
        const retiredWithoutCheckpoint = discardable && (owner
          ? owner.isRetired() || await owner.retireSupersededTask().catch(stopError => {
            options?.onForcedStopFailed?.(stopError);
            return false;
          })
          : error instanceof NativeSessionCloseUnrecoverableError && error.settlement?.runnerSuspended === true);
        if (retiredWithoutCheckpoint) {
          logger.warn({ runId: entry.runId, issueId: entry.issueId, environmentId: entry.environmentId,
            providerLeaseId: entry.providerLeaseId ?? null, reason, closeFailure: describeWarmCloseFailure(error) },
          "warm native session close did not settle; its Runner was stopped and the session discarded");
        }
        if (!retiredWithoutCheckpoint) {
          try { await entry.instructionWorkingCopy?.retirementFailed?.(); }
          catch (receiptError) { throw new AggregateError([error, receiptError], "Warm instruction retirement and receipt both failed"); }
          throw error;
        }
      }
    }));
    const collectOwn = entry.instructionWorkingCopy !== undefined;
    const collectCopy = entry.instructionCopy !== undefined && entry.instructionCopy.runId !== options?.preserveInstructionsForRunId;
    if (collectOwn || collectCopy) {
      await measure("warm_instruction_collection", async () => {
        await entry.instructionWorkingCopy?.collectStopped();
        if (collectCopy) await entry.instructionCopy?.collectStopped();
      });
    }
  }
  finally { await stopping; }
}

function warmSandboxRunner(target?: AdapterExecutionTarget | null): WarmNativeSession["sandboxRunner"] {
  return target?.kind === "remote" && target.transport === "sandbox" && target.runner && !target.runnerTask
    ? { runner: target.runner, remoteCwd: target.remoteCwd } : undefined;
}

export function sandboxProviderLeaseId(target?: AdapterExecutionTarget | null): string | null {
  return target?.kind === "remote" && target.transport === "sandbox" ? target.sandboxLeaseAcquisition?.providerLeaseId ?? null : null;
}

function sameSandboxRetirementTask(
  entry: WarmNativeSession,
  target?: AdapterExecutionTarget | null,
): {
  taskId: string;
  task: NonNullable<Extract<AdapterExecutionTarget, { kind: "remote"; transport: "sandbox" }>["runnerTask"]>;
} | null {
  if (!entry.providerLeaseId || target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask) {
    return null;
  }
  const targetLeaseId = sandboxProviderLeaseId(target);
  if (!targetLeaseId || targetLeaseId !== entry.providerLeaseId) return null;
  if (entry.pluginTaskId && entry.pluginTaskId !== targetLeaseId) return null;
  return { taskId: targetLeaseId, task: target.runnerTask };
}

/**
 * Retire a predecessor before a new run starts. A failed close keeps the owner
 * registered, so a successor on the same sandbox never launches over it, and
 * reports the typed pre-provider failure that sends the next attempt to a
 * fresh sandbox instead of failing the task.
 */
async function retireInProcessWarmOwnerOnSandbox(runId: string, providerLeaseId: string | null): Promise<boolean> {
  for (const [scope, entry] of warmNativeSessions) {
    if (entry.runId !== runId || entry.released || (providerLeaseId && entry.providerLeaseId !== providerLeaseId)) continue;
    if (entry.busy || entry.preparingRunId) {
      throw new NativePredecessorRetirementUnprovenError(runId, providerLeaseId, new Error("runner_port_holder_busy"));
    }
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.busy = true;
    entry.closeOnReleaseReason = "warm Runner held the sandbox Runner port for another session";
    try {
      await retireWarmPredecessor(entry, entry.closeOnReleaseReason);
      forgetWarmNativeSession(scope, entry);
    } finally { entry.busy = false; }
    return true;
  }
  return false;
}

type WarmRetirementOutcome = "retired" | "forgotten";

export function isDifferentSandboxTarget(entry: WarmNativeSession, target?: AdapterExecutionTarget | null): boolean {
  const next = sandboxProviderLeaseId(target);
  return Boolean(entry.providerLeaseId && next && next !== entry.providerLeaseId);
}

export async function retireWarmPredecessor(
  entry: WarmNativeSession,
  reason: string,
  options?: Parameters<typeof closeWarmNativeSession>[2] & {
    otherSandboxTarget?: AdapterExecutionTarget | null;
  },
): Promise<WarmRetirementOutcome> {
  // Chaos cell SR1U: a sandbox owner whose stop stays unconfirmed even when
  // forced. Test instrumentation only: armed only in a NODE_ENV=test server.
  if (process.env.NODE_ENV === "test" && process.env.PAPERCLIP_TEST_WARM_RETIREMENT_FAULT === "unconfirmed" && entry.providerLeaseId) {
    entry.retirementUnproven = true;
    if (options?.otherSandboxTarget && isDifferentSandboxTarget(entry, options.otherSandboxTarget)) {
      logger.warn(
        { runId: entry.runId, providerLeaseId: entry.providerLeaseId, nextProviderLeaseId: sandboxProviderLeaseId(options.otherSandboxTarget) },
        "forgetting warm predecessor after unconfirmed stop on a different sandbox",
      );
      return "forgotten";
    }
    throw new NativePredecessorRetirementUnprovenError(entry.runId, entry.providerLeaseId,
      new Error("warm Runner stop unconfirmed (injected test fault)"));
  }
  const { otherSandboxTarget, ...restCloseOptions } = options ?? {};
  const closeOptions = restCloseOptions.sameSandboxRetirementTarget === undefined && otherSandboxTarget !== undefined
    ? { ...restCloseOptions, sameSandboxRetirementTarget: otherSandboxTarget }
    : restCloseOptions;
  const closeArg = Object.keys(closeOptions).length > 0 ? closeOptions : undefined;
  const directoryWaitDeadline = Date.now() + warmRetirementDirectoryWait.timeoutMs;
  for (;;) {
    try {
      await closeWarmNativeSession(entry, reason, closeArg);
      return "retired";
    } catch (error) {
      if (error instanceof AgentDirectoryOperationBusyError) {
        if (Date.now() + warmRetirementDirectoryWait.pollMs <= directoryWaitDeadline) {
          await new Promise(resolve => setTimeout(resolve, warmRetirementDirectoryWait.pollMs));
          continue;
        }
        await entry.instructionWorkingCopy?.retirementFailed?.().catch(receiptError => {
          logger.warn({ err: receiptError, runId: entry.runId }, "could not keep the predecessor's agent files for later collection");
        });
        throw new NativePredecessorRetirementDirectoryBusyError(entry.runId, error);
      }
      entry.retirementUnproven = true;
      if (otherSandboxTarget && isDifferentSandboxTarget(entry, otherSandboxTarget)) {
        logger.warn(
          { err: error, runId: entry.runId, providerLeaseId: entry.providerLeaseId, nextProviderLeaseId: sandboxProviderLeaseId(otherSandboxTarget) },
          "forgetting warm predecessor on a different sandbox after close failed",
        );
        return "forgotten";
      }
      throw new NativePredecessorRetirementUnprovenError(entry.runId, entry.providerLeaseId ?? null, error);
    }
  }
}

export const warmRetirementDirectoryWait = { timeoutMs: 300_000, pollMs: 1_000 };

export const postTurnInstructionDirectoryWait = {
  timeoutMs: 30_000,
  initialDelayMs: 100,
  maxDelayMs: 2_000,
};

async function waitForPostTurnAgentDirectoryOperation<T>(operation: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + postTurnInstructionDirectoryWait.timeoutMs;
  let delayMs = Math.max(1, postTurnInstructionDirectoryWait.initialDelayMs);
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof AgentDirectoryOperationBusyError)) throw error;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || delayMs > remainingMs) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, Math.max(delayMs, postTurnInstructionDirectoryWait.maxDelayMs));
    }
  }
}

function formatRemoteArtifactVerificationError(
  stage: string,
  result: { exitCode: number | null; timedOut?: boolean; signal?: string | null; stderr?: string },
  detail?: string,
): string {
  const timedOut = result.timedOut === true;
  const incomplete = timedOut || result.exitCode === null || Boolean(result.signal);
  const parts = [`exitCode=${result.exitCode ?? "null"}`, `timedOut=${timedOut}`];
  if (result.signal) parts.push(`signal=${result.signal}`);
  const stderr = typeof result.stderr === "string" ? result.stderr.trim().replace(/\s+/g, " ") : "";
  if (stderr) parts.push(`stderr=${stderr.slice(0, 240)}`);
  const reason = detail ? `${detail} (${parts.join("; ")})` : parts.join("; ");
  const code = timedOut
    ? "runner_remote_artifact_verification_timed_out"
    : incomplete
      ? "runner_remote_artifact_verification_unavailable"
      : "runner_remote_artifact_verification_failed";
  return `${code}: ${stage} check ${timedOut ? "timed out" : "failed"} (${reason})`;
}

/**
 * An owner whose retirement stayed unproven lives only in its own sandbox,
 * which its successor's attempt left for cleanup. A run on a different sandbox
 * cannot meet that Runner, so it forgets the owner instead of replaying its
 * rejected close. Any other run keeps retrying retirement.
 */
export function forgetUnretiredOwnerOnOtherSandbox(scope: string, entry: WarmNativeSession,
  target?: AdapterExecutionTarget | null): boolean {
  if (entry.released || !entry.retirementUnproven || !isDifferentSandboxTarget(entry, target)
    || entry.busy || entry.preparingRunId) return false;
  forgetWarmNativeSession(scope, entry);
  return true;
}

export async function detachReleasedWarmNativeSession(entry: WarmNativeSession) {
  entry.controllerDetachedForRestart = true;
  if (!entry.session.detachControllerForRestart) throw new Error("native_session_released_detach_unavailable");
  try {
    await entry.session.detachControllerForRestart();
  } finally {
    await entry.githubAccess?.stop({ preserveLaunchers: true });
  }
}

export async function detachEndedSandboxWarmInBackground(
  entry: WarmNativeSession,
  reason: string,
  options?: { preserveInstructionsForRunId?: string; nextProviderLeaseId?: string | null },
): Promise<void> {
  try {
    if (entry.session.detachControllerForRestart) {
      try {
        await detachReleasedWarmNativeSession(entry);
      } finally {
        await entry.instructionWorkingCopy?.retirementFailed?.().catch(() => undefined);
      }
    } else {
      await closeWarmNativeSession(entry, reason, {
        ...(options?.preserveInstructionsForRunId
          ? { preserveInstructionsForRunId: options.preserveInstructionsForRunId }
          : {}),
      });
    }
  } catch (err) {
    logger.warn(
      {
        err,
        runId: entry.runId,
        providerLeaseId: entry.providerLeaseId ?? null,
        nextProviderLeaseId: options?.nextProviderLeaseId ?? null,
      },
      "background cleanup of ended-sandbox warm predecessor failed",
    );
  }
}

export const warmNativeSessions = new Map<string, WarmNativeSession>();
export function forgetWarmNativeSession(scope: string, entry: WarmNativeSession) {
  if (warmNativeSessions.get(scope) !== entry) return;
  warmNativeSessions.delete(scope);
  entry.warmAttachState?.release();
  entry.onReleased();
  releaseIdleSessionToolAuthority(scope);
}

const pluginTaskSessionOwners = new WeakMap<NativeSession, ReturnType<typeof createPluginRunnerTaskOwner>>();
const settledWarmRunnerRelaunchBackends = new WeakSet<object>();
// Closing a remote owner saves its checkpoint asynchronously. A new turn must
// not inspect or quarantine that owner's state until the save has finished.
export const closingWarmNativeSessions = new Map<string, Promise<void>>();

export function readNativeSessionIdleWork(): IdleLocalWork {
  return closingWarmNativeSessions.size !== 0 || [...warmNativeSessions.values()].some(entry =>
    entry.busy || entry.preparingRunId || entry.instructionPreparationRunId || entry.closeOnReleaseReason || !entry.released)
    ? "present" : "none";
}
registerIdleLocalWorkProbe(readNativeSessionIdleWork);

export const WARM_HANDOFF_CLOSE_DELAY_MS = 1_000;

export function warmIdleCloseDelay(idleTimeoutMs: number): number {
  return isLeavingRunStartsToReplacement() ? Math.min(idleTimeoutMs, WARM_HANDOFF_CLOSE_DELAY_MS) : idleTimeoutMs;
}

subscribeRunStartHandoverChanges(() => {
  if (!isLeavingRunStartsToReplacement()) return;
  for (const [sessionId, entry] of warmNativeSessions) {
    if (entry.busy || entry.idleTimer === null) continue;
    clearTimeout(entry.idleTimer);
    armWarmNativeSessionIdleTimer(sessionId, entry, WARM_HANDOFF_CLOSE_DELAY_MS);
  }
});

/**
 * How long a new run's admission waits for the warm session to stop being busy.
 * A follow-up comment can wake the next run within milliseconds of the previous
 * run settling, while that run's warm release is still finishing. Waiting out
 * the release lets the follow-up reuse the session instead of failing. A
 * session still busy at the deadline is a real concurrent owner and fails as
 * before.
 */
export const warmSessionReleaseWait = { timeoutMs: 30_000, closeTimeoutMs: 120_000, pollMs: 25 };

async function waitForWarmNativeSessionSettled(scope: string): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + warmSessionReleaseWait.timeoutMs;
  // Wait while the owner's turn is over and it is releasing the session, until
  // it has handed every scope back (its execution's final cleanup), so the
  // follow-up's own admission does not meet the old owner's scopes either.
  while (settlingNativeSessionScopes.has(scope) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, warmSessionReleaseWait.pollMs));
  }
  const closing = closingWarmNativeSessions.get(scope);
  if (!closing) return;
  const closeDeadline = startedAt + warmSessionReleaseWait.closeTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    closing.catch(() => undefined),
    new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, closeDeadline - Date.now())); }),
  ]).finally(() => clearTimeout(timer));
}

/** Reserve the existing physical copy before heartbeat composes AGENT_HOME and
 * task guidance. The final execution/configuration fence still owns admission. */
export async function claimWarmNativeInstructionCopy(input: {
  observabilityCompatibilityKey?: string;
  priorExecution: NativeExecutionInput;
  companyId: string;
  agentId: string;
  executionWorkspaceId: string;
  workspace: NativeExecutionInput["workspace"];
  environmentId: string | null;
  runId: string;
  preparationKey: string;
  forceRetirement?: boolean;
  /** This run's execution target; a different sandbox never meets an unretired owner. */
  target?: AdapterExecutionTarget | null;
  adopt: (previousRunId: string) => Promise<NativeInstructionWorkingCopy | null>;
}): Promise<(() => Promise<void>) | null> {
  const prior = input.priorExecution;
  if (prior.binding.companyId !== input.companyId || prior.binding.agentId !== input.agentId
    || JSON.stringify(nativeSessionWorkspaceScope(prior)) !== JSON.stringify(nativeSessionWorkspaceScope({
      binding: { ...prior.binding, runId: input.runId, executionWorkspaceId: input.executionWorkspaceId }, workspace: input.workspace,
    })) || prior.workspace.cwd !== input.workspace.cwd) return null;
  const scope = nativeSessionScopeKey(prior);
  const busyEntry = warmNativeSessions.get(scope);
  if (busyEntry?.busy || settlingNativeSessionScopes.has(scope) || closingWarmNativeSessions.has(scope)) await waitForWarmNativeSessionSettled(scope);
  // Re-read after the wait: the release may have retired or replaced the session.
  const entry = warmNativeSessions.get(scope);
  if (!entry || !entry.instructionWorkingCopy?.runId || entry.environmentId !== input.environmentId) return null;
  if (forgetUnretiredOwnerOnOtherSandbox(scope, entry, input.target)) return null;
  if (entry.busy) throw new Error("native_session_supervisor_busy");
  entry.busy = true;
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  const retire = async (reason: string) => {
    if (warmNativeSessions.get(scope) !== entry) return;
    entry.closeOnReleaseReason = reason;
    try {
      await retireWarmPredecessor(entry, reason, { otherSandboxTarget: input.target });
      forgetWarmNativeSession(scope, entry);
    } finally { entry.busy = false; }
  };
  try {
    const preparationChanged = input.forceRetirement === true || isDifferentSandboxTarget(entry, input.target) || entry.observabilityCompatibilityKey !== input.observabilityCompatibilityKey || entry.githubAccess?.ready === false || entry.instructionWorkingCopy.preparationKey !== input.preparationKey;
    // The prior capability may close over an expired remote lease. Rebind
    // collection authority first; adoption itself grants no reuse permission.
    const adopted = await input.adopt(entry.instructionWorkingCopy.runId);
    if (!adopted) {
      await retire("warm instruction materialization cannot be handed off");
      return null;
    }
    if (adopted.runId !== input.runId || adopted.preparationKey !== input.preparationKey) throw new Error("native_instruction_materialization_handoff_mismatch");
    entry.instructionWorkingCopy = adopted;
    entry.instructionPreparationRunId = input.runId;
    if (entry.closeOnReleaseReason !== undefined || preparationChanged || await adopted.hasChanges()) {
      await retire("warm instruction materialization changed before preparation");
      return null;
    }
    return async () => {
      if (entry.instructionPreparationRunId === input.runId) await retire("warm instruction preparation abandoned");
    };
  } catch (error) {
    if (entry.closeOnReleaseReason === undefined) await retire("warm instruction preparation failed");
    throw error;
  }
}

function instructionTargetIdentity(target?: AdapterExecutionTarget | null): string {
  return JSON.stringify(target?.kind === "remote" ? {
    environmentId: target.environmentId, cwd: target.remoteCwd,
    providerLeaseId: target.transport === "sandbox" ? target.sandboxLeaseAcquisition?.providerLeaseId : target.spec,
  } : { kind: "local", environmentId: target?.environmentId });
}

/** Reserve the actual live owner before handing its directory to another run.
 * A persisted conversation alone is not proof that a working tree is reusable. */
export async function reserveWarmNativeInstructionDirectory(input: {
  companyId: string; agentId: string; previousRunId: string; runId: string; target?: AdapterExecutionTarget | null;
  observabilityCompatibilityKey?: string;
  canReuse: () => Promise<boolean>;
}): Promise<{ reuseRunId: string; adopt: (root: string, collectStopped: () => Promise<void>) => void; release: () => Promise<void> } | null> {
  let id: string | null = null;
  for (const [candidateId, candidate] of warmNativeSessions) {
    if (candidate.companyId !== input.companyId || candidate.agentId !== input.agentId || candidate.instructionCopy?.runId !== input.previousRunId) continue;
    id = candidateId;
    break;
  }
  if (id === null) return null;
  const busyEntry = warmNativeSessions.get(id);
  if (busyEntry?.busy || settlingNativeSessionScopes.has(id) || closingWarmNativeSessions.has(id)) {
    await waitForWarmNativeSessionSettled(id);
  }
  // Re-read after the wait: the release or idle close may have retired or replaced the session.
  const entry = warmNativeSessions.get(id);
  if (!entry || entry.companyId !== input.companyId || entry.agentId !== input.agentId || entry.instructionCopy?.runId !== input.previousRunId) return null;
  if (forgetUnretiredOwnerOnOtherSandbox(id, entry, input.target)) return null;
  if (entry.busy || entry.preparingRunId) throw new Error("native_session_supervisor_busy");
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  entry.preparingRunId = input.runId;
  const retire = async (reason: string) => {
    entry.closeOnReleaseReason = reason;
    try {
      await retireWarmPredecessor(entry, reason, { otherSandboxTarget: input.target });
      forgetWarmNativeSession(id, entry);
    } finally {
      // Failed containment remains registered and cannot be adopted. The next
      // admission retries retirement instead of launching over a live owner.
      entry.preparingRunId = undefined;
    }
  };
  let reusable = false;
  const targetProven = input.target?.kind !== "remote" || input.target.transport !== "sandbox" || Boolean(input.target.sandboxLeaseAcquisition?.providerLeaseId);
  try { reusable = targetProven && entry.observabilityCompatibilityKey === input.observabilityCompatibilityKey && !entry.closeOnReleaseReason && entry.instructionCopy.targetIdentity === instructionTargetIdentity(input.target) && await input.canReuse(); }
  finally {
    if (!reusable) {
      await retire("managed agent files changed or environment replaced");
    }
  }
  if (!reusable) return null;
  return { reuseRunId: input.previousRunId, adopt: (root, collectStopped) => {
    entry.instructionCopy = { runId: input.runId, root, targetIdentity: instructionTargetIdentity(input.target), collectStopped };
  }, release: async () => {
    if (warmNativeSessions.get(id) === entry && entry.preparingRunId === input.runId) {
      await retire("managed warm turn preparation ended without attachment");
    }
  } };
}

/**
 * Close idle native sessions before an operator destroys their remote
 * environment. A warm runner owns a long-lived sandbox command stream, so the
 * provider cannot safely delete that sandbox until the session has closed the
 * stream. Busy sessions are reported instead of interrupted; the environment
 * delete guard can then fail closed while their heartbeat run is still live.
 */
export async function closeWarmNativeSessionsForEnvironment(input: {
  environmentId: string;
  providerLeaseId?: string;
  runId?: string;
  reason: string;
  forceStopUnsettled?: boolean;
  db?: Db;
}): Promise<WarmNativeSessionCloseResult> {
  return closeIdleWarmNativeSessions(input);
}

async function warmSandboxTerminated(db: Db, entry: WarmNativeSession): Promise<boolean> {
  if (!entry.providerLeaseId || !entry.environmentId) return false;
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, entry.companyId),
    eq(environmentLeases.environmentId, entry.environmentId),
    eq(environmentLeases.providerLeaseId, entry.providerLeaseId),
  ));
  const resolved = await Promise.all(leases.map(lease => resolveRemoteTerminationLease(db, lease)));
  return resolved.some(lease => {
    if (!hasRemoteTerminationReceipt(lease)) return false;
    const state = (lease.metadata?.remoteExecutionTermination as { state?: unknown } | undefined)?.state;
    return state === "destroyed" || (state === "stopped" && lease.heartbeatRunId === entry.runId);
  });
}

async function warmRunnerPortTakenBySuccessor(db: Db, entry: WarmNativeSession): Promise<boolean> {
  if (!entry.providerLeaseId || !entry.environmentId) return false;
  const [owner] = await db.select({ finishedAt: heartbeatRuns.finishedAt,
    lastRunnerEventAt: sql<string | null>`(select max(owner_event.created_at)::text from ${heartbeatRunEvents} owner_event
      where owner_event.company_id = ${entry.companyId} and owner_event.run_id = ${entry.runId}
        and owner_event.source_event_id is not null)` }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, entry.runId), eq(heartbeatRuns.companyId, entry.companyId)));
  if (!owner?.finishedAt || !owner.lastRunnerEventAt) return false;
  const ownerLastRunnerEventAt = owner.lastRunnerEventAt;
  const [successor] = await db.select({ runId: heartbeatRuns.id }).from(environmentLeases)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, entry.companyId)))
    .where(and(
      eq(environmentLeases.providerLeaseId, entry.providerLeaseId),
      eq(environmentLeases.companyId, entry.companyId),
      eq(environmentLeases.environmentId, entry.environmentId),
      sql`${heartbeatRuns.id} <> ${entry.runId}`,
      sql`exists (select 1 from ${heartbeatRunEvents} launch
        where launch.company_id = ${entry.companyId} and launch.run_id = ${heartbeatRuns.id}
          and launch.event_type = ${PROCESS_IDENTITY_RECORDED} and launch.source_event_id is null
          and launch.created_at > ${ownerLastRunnerEventAt}::timestamptz)`,
      sql`exists (select 1 from ${heartbeatRunEvents} started
        where started.company_id = ${entry.companyId} and started.run_id = ${heartbeatRuns.id}
          and started.event_type in ('session.started', 'session.resumed') and started.source_instance_id = ${heartbeatRuns.runnerInstanceId}::text
          and started.created_at > ${ownerLastRunnerEventAt}::timestamptz)`,
    )).limit(1);
  return Boolean(successor);
}

/** A failed close is complete when its Runner is proven gone, its sandbox is destroyed, the run's own sandbox lease has a stop receipt, or a later run launched its own Runner on the same sandbox. */
export async function warmCloseFailureProvesOwnerGone(entry: WarmNativeSession, error: unknown, db = entry.sandboxLeaseDb): Promise<boolean> {
  const diagnostic = readRemoteRunnerRecoveryError(error);
  if (diagnostic?.stage === "process_verification" && diagnostic.reason === "process_not_running") return true;
  const runnerIdMissing = diagnostic?.stage === "process_verification" && diagnostic.reason === "process_runner_id_missing";
  const logEvidence = Boolean(entry.sandboxRunner) && !entry.closeFailureEvidenceLogged
    && (diagnostic !== null || error instanceof NativeSessionCloseUnrecoverableError);
  const inspection = entry.sandboxRunner && (runnerIdMissing || logEvidence)
    ? await inspectSandboxSessionRunner({ runner: entry.sandboxRunner.runner,
      stateDirectory: remoteRunnerStateDirectory(entry.sandboxRunner.remoteCwd, entry.normalizedSessionId) }) : null;
  if (logEvidence) {
    entry.closeFailureEvidenceLogged = true;
    logger.warn({ runId: entry.runId, issueId: entry.issueId, environmentId: entry.environmentId,
      providerLeaseId: entry.providerLeaseId ?? null, ...warmCloseFailureEvidence(entry, error, inspection) },
    "warm native session close failed; sandbox Runner evidence");
  }
  if (runnerIdMissing && suspendedRunnerHasExited(entry, inspection)) return true;
  try {
    if (db && (await warmSandboxTerminated(db, entry) || await warmRunnerPortTakenBySuccessor(db, entry))) return true;
  } catch (proofError) {
    logger.warn({ err: proofError, runId: entry.runId }, "could not read the warm session's sandbox lease");
    return false;
  }
  return db ? stopRetainedRunnerOfFinishedOwner(entry, error, db) : false;
}

function warmCloseFailureEvidence(entry: WarmNativeSession, error: unknown, inspection: SandboxSessionRunnerInspection | null) {
  const diagnostic = readRemoteRunnerRecoveryError(error);
  const settlement = error instanceof NativeSessionCloseUnrecoverableError ? error.settlement : undefined;
  const suspension = settlement?.suspensionState && typeof settlement.suspensionState === "object"
    ? settlement.suspensionState as Record<string, unknown> : null;
  return {
    closeStage: diagnostic?.stage ?? null,
    closeReason: diagnostic?.reason ?? (error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null),
    closeRunnerLifecycle: diagnostic?.runnerLifecycle ?? suspension?.runnerLifecycle ?? null,
    runnerSuspended: settlement?.runnerSuspended ?? null,
    runnerRetained: settlement?.runnerRetained ?? null,
    suspendCommandStatus: suspension?.commandStatus ?? null,
    proofWindowEnd: settlement?.proofWindowEnd ?? null,
    sandboxRunner: inspection ? {
      lifecycle: inspection.state?.lifecycle ?? null,
      settled: inspection.state?.settled ?? null,
      identityMatches: inspection.state !== null && inspection.state.runId === entry.runId
        && inspection.state.normalizedSessionId === entry.normalizedSessionId && inspection.markerRunnerIdMatchesState,
      markerPid: inspection.markerPid,
      procfs: inspection.procfs,
      unreadableProcesses: inspection.unreadableProcesses,
      processes: inspection.processes.slice(0, 20),
    } : "unavailable",
  };
}

function suspendedRunnerHasExited(entry: WarmNativeSession, inspection: SandboxSessionRunnerInspection | null): boolean {
  return inspection !== null && inspection.procfs && inspection.unreadableProcesses === 0 && inspection.state?.lifecycle === "suspended" && inspection.state.settled
    && inspection.state.runId === entry.runId && inspection.state.normalizedSessionId === entry.normalizedSessionId
    && inspection.markerRunnerIdMatchesState && !inspection.processes.some(process => process.carriesRunnerId);
}

export const warmRetainedRunnerStopWait = { waitMs: 10_000, pollMs: 500 };

async function stopRetainedRunnerOfFinishedOwner(entry: WarmNativeSession, error: unknown, db: Db): Promise<boolean> {
  if (!entry.sandboxRunner || !(error instanceof NativeSessionCloseUnrecoverableError)
    || error.settlement?.runnerRetained !== true || error.settlement.runnerSuspended === true) return false;
  const { runner, remoteCwd } = entry.sandboxRunner;
  const runtimeRoot = posix.join(remoteCwd, ".paperclip-runtime", "paperclip-runner");
  const sessionDirectory = createHash("sha256").update(entry.normalizedSessionId).digest("hex");
  try {
    await retireSandboxRunnerPortHolders({ db, companyId: entry.companyId, agentId: entry.agentId, runId: entry.runId,
      runner, runtimeRoot, ownSessionRoot: "", providerLeaseId: entry.providerLeaseId ?? null,
      only: { sessionDirectory, runId: entry.runId }, retireInProcess: async () => false, ...warmRetainedRunnerStopWait });
  } catch (stopError) {
    logger.warn({ runId: entry.runId, providerLeaseId: entry.providerLeaseId ?? null, stopFailure: describeWarmCloseFailure(stopError) },
      "could not stop the retained Runner of a finished warm session");
    return false;
  }
  if (!await sandboxSessionRunnerExited({ runner, runtimeRoot, sessionDirectory })) return false;
  logger.warn({ runId: entry.runId, issueId: entry.issueId, environmentId: entry.environmentId,
    providerLeaseId: entry.providerLeaseId ?? null },
  "stopped the retained Runner of a finished warm session whose suspend was refused; released it without a checkpoint");
  return true;
}

export function armWarmIdleCloseRetry(sessionId: string, entry: WarmNativeSession): void {
  if (warmNativeSessions.get(sessionId) !== entry || entry.released || (entry.idleCloseRetries ?? 0) >= WARM_IDLE_CLOSE_MAX_RETRIES) return;
  entry.idleCloseRetries = (entry.idleCloseRetries ?? 0) + 1;
  armWarmNativeSessionIdleTimer(sessionId, entry, WARM_IDLE_CLOSE_RETRY_MS);
}

/** Detach released owners and checkpoint unreleased owners before a controller
 * exits. Active turns keep their separate authenticated restart handoff. */
export async function closeIdleWarmNativeSessionsForRestart(): Promise<WarmNativeSessionCloseResult> {
  return closeIdleWarmNativeSessions({
    reason: "controller restart",
    closeBusyOnRelease: true,
    detachReleased: true,
  });
}

export async function prepareIdleWarmNativeSessionsForSleep(input: {
  canRetire: () => boolean;
}): Promise<WarmNativeSessionCloseResult> {
  return closeIdleWarmNativeSessions({ reason: "tenant idle sleep", canRetire: input.canRetire });
}

function warmSessionMatchesCloseScope(
  entry: Pick<WarmNativeSession, "environmentId" | "providerLeaseId" | "pluginTaskId" | "runId" | "preparingRunId">,
  input: { environmentId?: string; providerLeaseId?: string; runId?: string },
): boolean {
  if (input.environmentId !== undefined && entry.environmentId !== input.environmentId) return false;
  if (input.providerLeaseId !== undefined) {
    const sameLease = entry.providerLeaseId === input.providerLeaseId
      || entry.pluginTaskId === input.providerLeaseId;
    const sameRunWithoutLease = input.runId !== undefined
      && entry.providerLeaseId === undefined
      && entry.pluginTaskId === undefined
      && (entry.runId === input.runId || entry.preparingRunId === input.runId);
    return sameLease || sameRunWithoutLease;
  }
  if (input.runId !== undefined) {
    return entry.runId === input.runId || entry.preparingRunId === input.runId;
  }
  return true;
}

async function closeIdleWarmNativeSessions(input: {
  environmentId?: string;
  providerLeaseId?: string;
  runId?: string;
  reason: string;
  closeBusyOnRelease?: boolean;
  detachReleased?: boolean;
  canRetire?: () => boolean;
  forceStopUnsettled?: boolean;
  db?: Db;
}): Promise<WarmNativeSessionCloseResult> {
  let closed = 0;
  let busy = 0;
  let failed = 0;
  const failures: WarmNativeSessionCloseFailure[] = [];
  const retryIdleCloseAfterSweep: [string, WarmNativeSession][] = [];
  let stopped = false;
  const closeEntry = async (sessionId: string, entry: WarmNativeSession) => {
    if (entry.busy || entry.preparingRunId || executingRunnerdSessionScopes.has(sessionId)
      || (input.canRetire && (entry.instructionPreparationRunId || closingWarmNativeSessions.has(sessionId)))) {
      // A busy turn can complete while another idle session is checkpointing.
      // Fence that entry now so its eventual release cannot leave a new idle
      // owner behind after the shutdown sweep has already passed it.
      if (input.closeBusyOnRelease) entry.closeOnReleaseReason = input.reason;
      busy += 1;
      return;
    }
    // The host owns retention after release; a quiet local handle needs no retirement for sleep.
    if (input.canRetire && entry.released && !entry.closeOnReleaseReason) return;
    const detach = input.detachReleased === true && entry.released === true && !entry.closeOnReleaseReason;
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    // Keep a fenced owner until both retirement and stopped collection succeed.
    // Failure must not make a live directory eligible for a replacement owner.
    entry.busy = true;
    if (!detach) entry.closeOnReleaseReason = input.reason;
    let forcedStopFailure: unknown;
    const closing: Promise<void> = Promise.resolve().then(async () => {
      try {
        await (detach ? detachReleasedWarmNativeSession(entry) : closeWarmNativeSession(entry, input.reason, input.forceStopUnsettled ? {
          discardUnsettledSession: true,
          onForcedStopFailed: error => { forcedStopFailure = error; },
        } : undefined));
        forgetWarmNativeSession(sessionId, entry);
        closed += 1;
      } catch (error) {
        if (detach) entry.closeOnReleaseReason = "released Runner local detach is unconfirmed";
        if (!detach && error instanceof AgentDirectoryOperationBusyError) {
          busy += 1;
          return;
        }
        if (!detach && await warmCloseFailureProvesOwnerGone(entry, error, input.db ?? entry.sandboxLeaseDb)) {
          logger.warn({ runId: entry.runId, issueId: entry.issueId, environmentId: entry.environmentId,
            providerLeaseId: entry.providerLeaseId ?? null, reason: input.reason, closeFailure: describeWarmCloseFailure(error) },
          "warm native session's Runner or sandbox is gone; released its owner");
          forgetWarmNativeSession(sessionId, entry);
          closed += 1;
          return;
        }
        failed += 1;
        if (!detach && entry.idleCloseRetries !== undefined) retryIdleCloseAfterSweep.push([sessionId, entry]);
        const forced = forcedStopFailure === undefined ? "" : `; forced Runner stop failed: ${describeWarmCloseFailure(forcedStopFailure)}`;
        failures.push({ runId: entry.runId, issueId: entry.issueId, environmentId: entry.environmentId,
          providerLeaseId: entry.providerLeaseId ?? null,
          reason: `${detach ? "released Runner detach failed" : "close failed"}: ${describeWarmCloseFailure(error)}${forced}` });
      } finally {
        entry.busy = false;
        if (closingWarmNativeSessions.get(sessionId) === closing) {
          closingWarmNativeSessions.delete(sessionId);
        }
        releaseIdleSessionToolAuthority(sessionId);
      }
    });
    closingWarmNativeSessions.set(sessionId, closing);
    await closing;
  };
  const agentQueues = new Map<string, [string, WarmNativeSession][]>();
  for (const [sessionId, entry] of [...warmNativeSessions]) {
    if (!warmSessionMatchesCloseScope(entry, input)) continue;
    const agentKey = `${entry.companyId}:${entry.agentId}`;
    const queue = agentQueues.get(agentKey);
    if (queue) queue.push([sessionId, entry]); else agentQueues.set(agentKey, [[sessionId, entry]]);
  }
  const pendingAgents = [...agentQueues.values()];
  const closeAgentQueues = async () => {
    for (let queue = pendingAgents.shift(); queue; queue = pendingAgents.shift()) {
      for (const [sessionId, entry] of queue) {
        if (stopped || (input.canRetire && !input.canRetire())) {
          stopped = true;
          return;
        }
        await closeEntry(sessionId, entry);
      }
    }
  };
  const concurrency = input.canRetire ? 1 : WARM_NATIVE_SESSION_CLOSE_CONCURRENCY;
  await Promise.all(Array.from({ length: Math.min(concurrency, pendingAgents.length) }, closeAgentQueues));
  if (failures.length > 0) logger.warn({ reason: input.reason, failures }, "idle warm native sessions did not close");
  for (const [sessionId, entry] of retryIdleCloseAfterSweep) armWarmIdleCloseRetry(sessionId, entry);
  return { closed, busy, failed, failures };
}


/** Physical cleanup for an explicitly authorized NEW conversation turn. Unlike
 * automatic replacement, this does not certify or replay the interrupted actions.
 * The caller holds the issue/controller/run locks and preserves their history.
 * Retain the old durable root permanently; only the exact in-memory cleanup
 * owner is retired, and the successor must use a fresh normalized session.
 */
/** A provider launch that failed its own admission (for example a restore
 * that refused an ambiguous turn start), whose direct child exited and whose
 * process and process group are gone, owns nothing. Any other recorded
 * launch may own a process that never reported its session identity. */

/** Read-only admission evidence for an explicit retry of a terminal failed
 * run. Never migrate/archive state, release an owner, or contact a provider.
 * Normal executor admission independently verifies the state again. */
async function describePluginTaskBeforeRead(
  input: { pluginTaskDescribed?: boolean; onPluginTaskDescribed?: (description: PluginTaskDescription) => void },
  runnerTask: PluginRunnerTask,
): Promise<void> {
  if (input.pluginTaskDescribed) return;
  const description = environmentTaskResultSchema.parse(await runnerTask({ kind: "describe" }));
  if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
  input.onPluginTaskDescribed?.(description);
}

export async function recoverPluginRunnerCheckpoint(input: {
  db: Db;
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  /** The caller already described this run's plugin task. */
  pluginTaskDescribed?: boolean;
  onPluginTaskDescribed?: (description: PluginTaskDescription) => void;
  onCheckpointVerified?: () => void;
  loadPriorRun?: TerminalPriorRunLoader;
}, scoped: string): Promise<{ checkpointUnavailable?: true; quarantinedOwnerRetired?: true } | void> {
  const target = input.runnerExecutionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask || !target.leaseId ||
      target.sandboxLeaseAcquisition?.outcome === "resumed") return;
  let root = scoped;
  const quarantined = !existsSync(scoped);
  const deny = (reason: string): never => { throw new Error(`runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: ${reason}`); };
  if (quarantined) {
    const quarantine = resolve(runnerdStateBase(), "quarantine");
    if (!existsSync(quarantine)) return;
    if (!isSafeNativeStateDirectory(quarantine)) return deny("quarantine_unsafe");
    const candidates = readdirSync(quarantine).filter(name => name.startsWith(`${basename(scoped)}.identity_indeterminate.`));
    if (candidates.length === 0) return;
    if (candidates.length !== 1) return deny("quarantine_ambiguous");
    root = resolve(quarantine, candidates[0]!);
  }
  if (!existsSync(root)) return;
  if (!isSafeNativeStateDirectory(root)) return deny("root_unsafe");
  if (hasRetainedWarmTransitionEvidence(root)) {
    if (quarantined) return deny("quarantined_warm_transition");
    return;
  }
  const identity = readRunnerdDurableIdentity(root);
  if (!durableIdentityMatchesSession(identity, input.execution) || identity.runId === input.execution.binding.runId) {
    if (quarantined) return deny("quarantined_identity_mismatch");
    return;
  }
  const direct = runnerdAuthorityLifecycle(root, identity);
  const verifiedPluginReceipt = direct === "suspended" &&
    !existsSync(resolve(root, "runner", "runner-state.json")) && pluginRunnerdAuthorityLifecycle(root, identity) === "suspended";
  // Never hide contradictory direct authority behind a remote checkpoint.
  if (direct !== "absent" && !(quarantined && direct === "suspended") && !verifiedPluginReceipt) {
    if (quarantined) return deny("quarantined_authority_conflict");
    return;
  }
  await assertCleanupActivationCommitted(input.db, root, input.execution);
  const prior = await verifyPriorRunnerdStateForSessionScope({ ...input, root, identity, allowVerifiedBackup: true });
  if (prior !== "terminal_state_indeterminate" && !((quarantined || verifiedPluginReceipt || direct === "absent") && prior === "verified")) {
    if (quarantined) return deny("quarantined_prior_owner_unverified");
    return;
  }
  const controlPath = resolve(root, "control-plane", "control-plane-state.json");
  const controlBytes = readBoundedNativeFile(controlPath,
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8");
  const control = record(JSON.parse(controlBytes));
  const pendingSuspend = pendingPluginRunnerSuspend(control, identity);
  if (!isSettledRemoteWarmControlState(control, identity) && !pendingSuspend) return deny("journal_not_settled");
  const journalUnchanged = () => {
    try {
      return readBoundedNativeFile(controlPath,
        NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8") === controlBytes;
    } catch {
      return false;
    }
  };
  const resumeFrom = await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
    leaseId: target.leaseId, priorIdentity: identity, inspectCheckpoint: true });
  let checkpoint: ReturnType<typeof environmentTaskResultSchema.parse>;
  try {
    await describePluginTaskBeforeRead(input, target.runnerTask);
    checkpoint = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "read_state", identity, resumeFrom }));
  } catch (error) {
    // When the provider explicitly attests that the prior task stopped and its
    // retained session state is no longer available, allow the caller to retire
    // the settled prior root cleanly into a fresh session instead of failing.
    if (isConfirmedStoppedUnavailablePluginCheckpoint(error)) {
      if (!journalUnchanged()) return deny("journal_changed");
      if (quarantined) {
        const retired = resolve(dirname(root), `${basename(scoped)}.retired_unavailable.${Date.now()}.${process.pid}.${randomUUID()}`);
        renameSync(root, retired);
        return { checkpointUnavailable: true, quarantinedOwnerRetired: true };
      }
      return { checkpointUnavailable: true };
    }
    throw error;
  }
  if (checkpoint.kind !== "state") return deny("checkpoint_not_settled");
  const settlement = inspectPluginRunnerCheckpointSettlement(control, identity, checkpoint.state);
  if (settlement === "identity_mismatch") throw new Error("Plugin Runner checkpoint identity mismatch");
  if (settlement !== "settled") return deny("checkpoint_not_settled");
  if (!journalUnchanged()) return deny("journal_changed");
  savePluginRunnerCheckpoint(root, checkpoint.state, identity);
  if (await verifyPriorRunnerdStateForSessionScope({ ...input, root, identity, allowVerifiedBackup: true }) !== "verified") return deny("checkpoint_unverified");
  if (!journalUnchanged()) return deny("journal_changed");
  if (quarantined) {
    if (existsSync(scoped)) return deny("quarantine_destination_exists");
    renameSync(root, scoped);
  }
  input.onCheckpointVerified?.();
}

export function moveNativeContinuityState(root: string, archiveRoot: string, extraEntries: readonly string[] = []): void {
  for (const name of [...NATIVE_CONTINUITY_STATE_ENTRIES, ...extraEntries]) {
    const source = resolve(root, name);
    if (existsSync(source)) renameSync(source, resolve(archiveRoot, name));
  }
}

/**
 * Returns the journal bytes when a root holds only a settled controller
 * journal for this exact owner. The controller acknowledged its terminal,
 * completed every command and answered every tool input, so the unreadable
 * Runner outbox can hold only post-terminal telemetry. Local lifecycle
 * evidence, even an unsuspended receipt, and unknown entries are owner
 * claims that this proof never overrides.
 *
 * `localRunner` names a local Runner that wrote its own lifecycle receipt in
 * this root. Its unsuspended receipt and its own unfinished lifecycle commands
 * (suspend, drain, shutdown) are claims of that one process. The caller must
 * separately prove that process stopped before it relies on this projection.
 */
type SettledRunnerdProjection = { bytes: string; refused?: never } | { bytes?: never; refused: string };

const LOCAL_RUNNER_LIFECYCLE_COMMANDS = new Set(["runner.suspend", "runner.drain", "runner.shutdown"]);
/** Commands that only deliver something to the Runner that held this journal:
 * its attachment, an answer to a tool it already called, or a read. None
 * carries new user intent, and none can run without that Runner. When its
 * sandbox lease ended on another sandbox, no process remains to receive them. */
const GONE_REMOTE_RUNNER_DELIVERY_COMMANDS = new Set(["run.attach", "semantic_tool.result", "session.snapshot",
  "session.goal.get"]);

function readSettledRunnerdProjection(root: string, identity: Record<string, string>,
  options: { localRunner?: boolean; controlBytes?: string; remoteRunnerGone?: boolean; parkedGovernedWait?: boolean; confirmedGonePluginTask?: boolean } = {}): SettledRunnerdProjection {
  const refuse = (refused: string): SettledRunnerdProjection => ({ refused });
  try {
    if (!isSafeNativeStateDirectory(root)) return refuse("root_unsafe");
    const lifecycle = runnerdAuthorityLifecycle(root, identity as RunnerdDurableIdentity);
    const verifiedPluginReceipt = options.confirmedGonePluginTask && lifecycle === "suspended"
      && !existsSync(resolve(root, "runner", "runner-state.json"))
      && pluginRunnerdAuthorityLifecycle(root, identity as RunnerdDurableIdentity) === "suspended";
    if (lifecycle !== "absent" && !(options.localRunner && lifecycle === "not_suspended") && !verifiedPluginReceipt) {
      return refuse(`runner_lifecycle_${lifecycle}`);
    }
    // Every legitimate writer's entry is classified in native-session-root-entries.ts.
    // Held entries are known evidence that needs its own settlement; anything
    // else is writer drift. Name each kind separately.
    const unknown = readdirSync(root).filter(
      name => !isKnownNativeSessionRootEntry(name) && !(verifiedPluginReceipt && name === "plugin-runner-state.json"),
    );
    const held = unknown.filter(name => NATIVE_SESSION_ROOT_HELD_ENTRIES.includes(name));
    if (held.length > 0) return refuse(`held_root_entry(${describeUnexpectedNativeSessionRootEntries(held)})`);
    if (unknown.length > 0) return refuse(`unexpected_root_entry(${describeUnexpectedNativeSessionRootEntries(unknown)})`);
    const bytes = options.controlBytes ?? readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8");
    const control = record(JSON.parse(bytes));
    const commands = (Array.isArray(control.commands) ? control.commands : []).map(record);
    // A stopped local Runner can no longer act on its own lifecycle commands.
    // A remote Runner whose sandbox lease ended elsewhere also cannot receive
    // a delivery that it never acknowledged.
    const goneCommandTypes = options.remoteRunnerGone ? new Set([...LOCAL_RUNNER_LIFECYCLE_COMMANDS, ...GONE_REMOTE_RUNNER_DELIVERY_COMMANDS])
      : LOCAL_RUNNER_LIFECYCLE_COMMANDS;
    const settledCommands = ((options.localRunner && lifecycle === "not_suspended") || options.remoteRunnerGone) && Array.isArray(control.commands)
      ? commands.filter(command => !goneCommandTypes.has(String(command.type)) || command.status === "completed")
      : commands;
    const settledControl = settledCommands === commands ? control : { ...control, commands: settledCommands };
    // The controller journals a tool's answer after the tool ran. Only its
    // delivery can be outstanding, and only to a Runner that is gone.
    const answered = new Set(commands
      .filter(command => command.type === "semantic_tool.result" && (command.status === "completed" || options.remoteRunnerGone))
      .map(command => record(command.payload).sourceEventId));
    if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(control.schema))) return refuse("journal_schema_unsupported");
    if (control.warmTransition != null) return refuse("journal_warm_transition");
    if (control.stagedRunAttachment != null) return refuse("journal_staged_attachment");
    if (Object.entries(identity).some(([key, value]) => record(control.identity)[key] !== value)) {
      return refuse("journal_identity_mismatch");
    }
    if (!isSettledRemoteWarmControlState(settledControl, identity)) {
      // Closed vocabulary only: known command types and statuses, never payloads.
      const unsettled = unsettledControllerCommands(settledCommands)
        .map(command => `${retirementReasonName("commandType", command.type)}.${retirementReasonName("commandStatus", command.status)}`);
      return refuse(unsettled.length > 0 ? `journal_commands_unsettled(${[...new Set(unsettled)].slice(0, 4).join(",")})`
        : "journal_terminal_unsettled");
    }
    // A turn parked on a durable governed interaction leaves its question's
    // tool input unanswered by design: the answer reaches a new provider turn
    // through that interaction, never this Runner. Once that Runner is gone,
    // the committed park settles the input.
    if (!(options.remoteRunnerGone && options.parkedGovernedWait)) {
      const orphaned = (event: Record<string, unknown>) => {
        const callId = toolInputCallId(event);
        return options.remoteRunnerGone === true && callId !== null
          && !toolCallbackRunningInThisProcess(identity.runId, callId);
      };
      const unanswered = (control.committedEvents as unknown[]).map(record)
        .filter(event => isToolInputEvent(event) && !answered.has(event.sourceEventId) && !orphaned(event));
      // Name which input and what its answer looks like, in closed vocabulary only.
      if (unanswered.length > 0) {
        return refuse(`journal_tool_input_unanswered(${describeUnansweredToolInputs(unanswered, commands)})`);
      }
    }
    return { bytes };
  } catch {
    return refuse("journal_unreadable");
  }
}

// Refusal reasons reach run errors, so they draw only from these closed sets.
// Any other persisted value reports as "other".
const RETIREMENT_REASON_NAMES = {
  // Mirrors the durable controller's stored-journal contract (commandTypes and
  // the command status union in paperclip-runner's durable PRP control plane).
  commandType: new Set(["run.prepare", "run.attach", "session.open", "turn.start", "turn.steer", "turn.interrupt",
    "turn.stop", "request.resolve", "interaction.receipt", "semantic_tool.result", "external_provider.operation",
    "session.snapshot", "session.goal.get", "session.goal.set", "session.goal.clear", "session.close",
    "session.budget.increase", "session.destroy", "run.cancel", "runner.drain", "runner.suspend", "runner.shutdown"]),
  commandStatus: new Set(["pending", "failed", "rejected", "indeterminate"]),
  ownerPhase: new Set(["observed", "retryable_failure", "terminal_failure", "workspace_finalizing",
    "recovery_needed"]),
  recoveryState: new Set(["blocked", "resuming_session", "awaiting_evidence", "awaiting_runner_reattach"]),
  controllerReason: new Set(["controller_still_alive", "coordinated_controller_still_alive", "remote_controller_lease_live",
    "expired_lease_without_controller_identity", "live_legacy_lease_without_controller_identity",
    "controller_host_unprovable", "controller_host_unrecorded", "controller_pid_start_inconsistent"]),
  sandboxOutcome: new Set(["created", "resumed", "replacement"]),
} as const;

function retirementReasonName(kind: keyof typeof RETIREMENT_REASON_NAMES, value: unknown): string {
  return typeof value === "string" && RETIREMENT_REASON_NAMES[kind].has(value) ? value : "other";
}

/**
 * A per-turn sandbox turn can finish through recovery after its post-turn
 * checkpoint copy failed: the result is committed and the controller lease is
 * released, but no suspended Runner receipt or failover backup ever reached
 * this root. Its database projection can never prove that suspension, so
 * quarantine only lets the next run rebuild and reject it again. When the
 * owner is provably finished and this run uses a different sandbox, archive
 * that authority as a continuity break instead. This run then bootstraps its
 * own authority, and the provider session follows the ordinary
 * resume-or-replace policy. Any missing proof keeps the original rejection.
 *
 * A local per-turn Runner can end the same way: the result is accepted but its
 * suspend command does not finish, so its own receipt stays unsuspended. That
 * receipt is a claim of one recorded Runner process. Once that process and its
 * recorded provider processes are proven stopped by exact PID and start time,
 * the claim has no owner left and the same retirement applies.
 *
 * A warm sandbox owner keeps its Runner `ready` in its own sandbox after the
 * turn, waiting for live adoption. A restart or deploy that replaces its
 * controller leaves that Runner without anyone who could adopt it, and when
 * this run received a different sandbox (created or replacement) it can never
 * be adopted here. Its terminal state is then as knowable as a per-turn
 * owner's: the same committed result, released lease, stopped controller and
 * settled journal prove it finished, so the same retirement applies. A local
 * warm Runner, or a resumed sandbox that still holds it, keeps the live path.
 */
export async function inspectFinishedPerTurnRunnerdOwner(input: {
  db: Db;
  root: string;
  identity: RunnerdDurableIdentity;
  execution: NativeExecutionInput;
  projectedControlBytes?: string;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  pluginCheckpointUnavailableConfirmed?: boolean;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<{ finished: true; run: typeof heartbeatRuns.$inferSelect; recheck: () => Promise<string | null> }
  | { finished: false; refused: string }> {
  const target = input.runnerExecutionTarget;
  // A resumed sandbox still holds the prior Runner's own lifecycle, which its
  // existing recovery path reads. Plugin tasks own a separate saved checkpoint,
  // unless the provider explicitly confirmed it is stopped and no state remains.
  const refuse = (refused: string) => ({ finished: false as const, refused });
  const lifecycle = input.execution.session.lifecyclePolicy.mode;
  const localRunner = !target || target.kind === "local";
  if (lifecycle !== "per_turn" && !(lifecycle === "warm" && !localRunner)) return refuse("lifecycle_not_per_turn");
  let confirmedGonePluginTask = false;
  if (!localRunner) {
    confirmedGonePluginTask = Boolean(
      input.pluginCheckpointUnavailableConfirmed
      && target.kind === "remote" && target.transport === "sandbox" && target.runnerTask
      && await remoteExecutionHasStopped(input.db, input.execution.binding.companyId, input.identity.runId),
    );
    if (target.kind !== "remote" || target.transport !== "sandbox"
      || (!confirmedGonePluginTask && (!target.runner || target.runnerTask))) {
      return refuse("target_not_sandbox_runner");
    }
  }
  const identity: Record<string, string> = {};
  for (const key of ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"]) {
    const value = input.identity[key];
    if (typeof value !== "string" || !value) return refuse("durable_identity_incomplete");
    identity[key] = value;
  }
  if (!localRunner && target.kind === "remote" && target.transport === "sandbox") {
    const outcome = target.sandboxLeaseAcquisition?.outcome ?? "";
    // A retry resuming a separate sandbox (such as its own bootstrap sandbox)
    // that never held this owner's leases cannot hold its live Runner, even if
    // the predecessor's separate sandbox lease is retained or pending cleanup;
    // same-sandbox resumes stay on the live path. remoteRunnerGone below still
    // enforces ended leases before ignoring unanswered tool inputs.
    const resumedOtherSandbox = outcome === "resumed"
      && Boolean(target.sandboxLeaseAcquisition?.providerLeaseId)
      && await priorRemoteSandboxLeasesExcludeCurrent(input.db, {
        companyId: input.execution.binding.companyId,
        runId: identity.runId,
        currentProviderLeaseId: target.sandboxLeaseAcquisition?.providerLeaseId,
      });
    if (!["created", "replacement"].includes(outcome) && !resumedOtherSandbox) {
      return refuse(`sandbox_${retirementReasonName("sandboxOutcome", outcome)}`);
    }
  }
  const statePath = resolve(input.root, "control-plane", "control-plane-state.json");
  if (!isSafeNativeStateDirectory(resolve(input.root, "control-plane"))) return refuse("journal_unreadable");
  let originalBytes: string;
  try { originalBytes = readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8"); }
  catch { return refuse("journal_unreadable"); }
  const { binding } = input.execution;
  const remoteRunnerGone = !localRunner && await priorRemoteSandboxLeasesEnded(input.db, {
    companyId: binding.companyId, runId: identity.runId,
    currentProviderLeaseId: target?.kind === "remote" && target.transport === "sandbox"
      ? target.sandboxLeaseAcquisition?.providerLeaseId : undefined,
  });
  if (confirmedGonePluginTask && !remoteRunnerGone) {
    return refuse("prior_lease_active");
  }
  const parkedGovernedWait = remoteRunnerGone && await priorRunParkedOnGovernedWait(input.db, {
    companyId: binding.companyId, issueId: binding.issueId, runId: identity.runId });
  const projectionOptions = { localRunner, controlBytes: input.projectedControlBytes, remoteRunnerGone, parkedGovernedWait, confirmedGonePluginTask };
  const projection = readSettledRunnerdProjection(input.root, identity, projectionOptions);
  if (projection.refused !== undefined) {
    // A remote Runner counts as gone only once every prior sandbox lease ended.
    // Record which lease states kept this unanswered input outstanding.
    if (!localRunner && !remoteRunnerGone && projection.refused.startsWith("journal_tool_input_unanswered(")) {
      const leases = await describePriorRemoteSandboxLeases(input.db, {
        companyId: binding.companyId, runId: identity.runId,
        currentProviderLeaseId: target?.kind === "remote" && target.transport === "sandbox"
          ? target.sandboxLeaseAcquisition?.providerLeaseId : undefined,
      });
      return refuse(`${projection.refused.slice(0, -1)};lease=${leases})`);
    }
    return refuse(projection.refused);
  }
  const controlBytes = projection.bytes;
  let prior: { run: typeof heartbeatRuns.$inferSelect; owner: typeof nativeRunFinalizations.$inferSelect } | undefined;
  try {
    [prior] = await input.db.select({ run: heartbeatRuns, owner: nativeRunFinalizations }).from(heartbeatRuns)
      .innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.runId, heartbeatRuns.id),
        eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId)))
      .where(and(eq(heartbeatRuns.id, identity.runId), eq(heartbeatRuns.companyId, binding.companyId),
        eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.nativeIssueId, binding.issueId),
        eq(nativeRunFinalizations.issueId, binding.issueId)))
      .limit(1);
  } catch {
    return refuse("owner_unavailable");
  }
  if (!prior || prior.run.runtimeMode !== "native") return refuse("owner_missing");
  if (!TERMINAL_HEARTBEAT_RUN_STATUSES.has(prior.run.status)) return refuse("owner_run_not_terminal");
  const stoppedOwner = remoteRunnerGone && prior.run.status === "cancelled"
    && prior.owner.phase === "terminal_failure" && prior.owner.failureCode === "native_retry_cancelled"
    && !prior.owner.resultId && hasAcknowledgedNativeRunStopReceipt(prior.run);
  if (!stoppedOwner && prior.owner.phase !== "committed") return refuse(`owner_${retirementReasonName("ownerPhase", prior.owner.phase)}`);
  if (!stoppedOwner && !prior.owner.resultId) return refuse("owner_result_missing");
  if (prior.owner.leaseOwner) return refuse("owner_lease_held");
  if (prior.owner.recoveryState) return refuse(`owner_recovery_${retirementReasonName("recoveryState", prior.owner.recoveryState)}`);
  // A durable controller is fenced by its released database lease; a legacy
  // controller still needs process evidence, exactly as for warm recovery.
  const finishedHere = () => isCurrentNativeControllerProcess(prior!.owner) &&
    !activeNativeSessions.has(identity.runId) && !nativeSessionStartups.has(identity.runId);
  const profile = record(prior.run.runnerProfileJson);
  const stopped: NativeControllerTakeoverDecision = finishedHere() ? { allowed: true, reason: "finished_here" } : await evaluateNativeControllerTakeover({ owner: prior.owner,
    now: new Date(), requireStoppedController: true,
    remoteLeaseFenced: readNativeControllerRecovery(profile.nativeControllerRecovery, profile.sessionCheckpoint) !== null });
  if (!stopped.allowed) return refuse(`controller_${retirementReasonName("controllerReason", stopped.reason)}`);
  await recordLegacyHostFallbackProof(input.db, prior.run, stopped, "native_retirement");
  const provenFinishedHere = finishedHere();
  const proveLocalRunnerStopped = async (): Promise<NativeLocalRunnerStopProof> => {
    const run = prior!.run;
    // Settlement may already have cleared the process fields after it saved a
    // server-authored stop receipt; that receipt is the identity to check.
    const released = run.processPid === null && run.processGroupId === null && run.processStartedAt === null;
    const receipt = released ? await readNativeLocalProcessStop(input.db, run.companyId, run.id) : null;
    if (released && !receipt) return { stopped: false, reason: "runner_process_identity_missing" };
    const providerEvents = await input.db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
      .where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
        inArray(heartbeatRunEvents.eventType, [...NATIVE_PROVIDER_PROCESS_EVENT_TYPES])))
      .orderBy(desc(heartbeatRunEvents.id)).limit(100);
    return proveNativeLocalRunnerStopped({
      processPid: receipt?.processPid ?? run.processPid,
      processGroupId: receipt?.processGroupId ?? run.processGroupId,
      processStartedAt: receipt ? null : run.processStartedAt,
      runnerStopRecorded: receipt !== null,
      providerProcesses: nativeProviderProcessIdentities(record(profile.sessionCheckpoint), providerEvents),
    });
  };
  if (localRunner) {
    const runnerStopped = await proveLocalRunnerStopped();
    if (!runnerStopped.stopped) return refuse(runnerStopped.reason);
  }
  // Earlier rejected admissions can quarantine the same projection. Each copy
  // must pass the same proof: a rebuilt root never carries the local Runner
  // evidence that held an earlier attempt, so that evidence stays decisive.
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  if (existsSync(quarantine)) {
    if (!isSafeNativeStateDirectory(quarantine)) return refuse("quarantine_unsafe");
    for (const name of readdirSync(quarantine)) {
      if (!name.startsWith(`${basename(input.root)}.`)) continue;
      if (quarantinedBootstrapOfOwnerHeldNoProviderWork(resolve(quarantine, name), identity, localRunner)) continue;
      const copy = readSettledRunnerdProjection(resolve(quarantine, name), identity, { localRunner, remoteRunnerGone, parkedGovernedWait, confirmedGonePluginTask });
      if (copy.refused !== undefined) return refuse(`quarantine_${copy.refused}`);
    }
  }
  const recheck = async (): Promise<string | null> => {
    // Database reads can await. Retire only the exact evidence proven above.
    if (readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8") !== originalBytes
      || readSettledRunnerdProjection(input.root, identity, projectionOptions).bytes !== controlBytes) return "journal_changed";
    if (provenFinishedHere && !finishedHere()) return "controller_restarted_here";
    if (localRunner && !(await proveLocalRunnerStopped()).stopped) return "runner_process_restarted";
    return null;
  };
  return { finished: true, run: prior.run, recheck };
}

export function quarantinedBootstrapOfOwnerHeldNoProviderWork(root: string, identity: Record<string, string>,
  localRunner: boolean): boolean {
  if (!isSafeNativeStateDirectory(root)) return false;
  const copied = readRunnerdDurableIdentity(root);
  if (!copied || Object.entries(identity).some(([key, value]) => copied[key] !== value)) return false;
  return runnerdStateProvesIncompleteBootstrap(root, { localProcesses: localRunner })
    || (!localRunner && runnerdStateProvesNoRemoteProviderTurn(root));
}

/** The prior run committed a governed-wait park: its accepted result waits on a durable task interaction. */
async function priorRunParkedOnGovernedWait(db: Db, input: { companyId: string; issueId: string; runId: string }): Promise<boolean> {
  try {
    const [row] = await db.select({ result: nativeRunResults.resultJson }).from(nativeRunFinalizations)
      .innerJoin(nativeRunResults, and(eq(nativeRunResults.id, nativeRunFinalizations.resultId),
        eq(nativeRunResults.companyId, nativeRunFinalizations.companyId), eq(nativeRunResults.runId, nativeRunFinalizations.runId)))
      .where(and(eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.issueId, input.issueId),
        eq(nativeRunFinalizations.runId, input.runId), eq(nativeRunFinalizations.phase, "committed")))
      .limit(1);
    const result = record(row?.result);
    return record(result.continuation).kind === "response_wake" && Array.isArray(result.artifacts)
      && result.artifacts.some(artifact => record(artifact).kind === "issue_thread_interaction"
        && typeof record(artifact).ref === "string" && String(record(artifact).ref).startsWith("interaction:"));
  } catch {
    return false;
  }
}

export const priorLeaseReleaseWait = { timeoutMs: 5_000, pollMs: 100 };

async function describePriorRemoteSandboxLeases(db: Db, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<string> {
  try {
    const leases = await db.select({
      status: environmentLeases.status,
      releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus,
      providerLeaseId: environmentLeases.providerLeaseId,
    }).from(environmentLeases)
      .where(and(eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId)));
    return describePriorSandboxLeaseStatuses(leases, input.currentProviderLeaseId);
  } catch {
    return "unreadable";
  }
}

export async function priorRemoteSandboxLeasesEnded(db: Db, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<boolean> {
  return await inspectPriorRemoteSandboxLeases(db, input) === "ended";
}

export async function waitForPriorRemoteSandboxLeasesToEnd(db: Db, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<boolean> {
  if (priorLeaseReleaseWait.timeoutMs <= 0) return false;
  const deadline = Date.now() + priorLeaseReleaseWait.timeoutMs;
  const pollMs = Math.max(1, priorLeaseReleaseWait.pollMs);
  for (;;) {
    const state = await inspectPriorRemoteSandboxLeases(db, input);
    if (state === "ended") return true;
    if (state === "permanent_refusal") return false;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remainingMs)));
  }
}

async function retireFinishedPerTurnRunnerdOwner(input: Parameters<typeof inspectFinishedPerTurnRunnerdOwner>[0])
  : Promise<{ retired: true } | { retired: false; refused: string }> {
  let proof = await inspectFinishedPerTurnRunnerdOwner(input);
  if (!proof.finished && proof.refused === "prior_lease_active" && typeof input.identity.runId === "string" && input.identity.runId) {
    const target = input.runnerExecutionTarget;
    const currentProviderLeaseId = target?.kind === "remote" && target.transport === "sandbox"
      ? target.sandboxLeaseAcquisition?.providerLeaseId
      : undefined;
    if (await waitForPriorRemoteSandboxLeasesToEnd(input.db, {
      companyId: input.execution.binding.companyId,
      runId: input.identity.runId,
      currentProviderLeaseId,
    })) {
      proof = await inspectFinishedPerTurnRunnerdOwner(input);
    }
  }
  if (!proof.finished) return { retired: false, refused: proof.refused };
  const changed = await proof.recheck();
  if (changed) return { retired: false, refused: changed };
  const archivedAt = Date.now();
  const archiveRoot = resolve(input.root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
  mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
  noteNativeRunnerEvidence(archivedAt);
  moveNativeContinuityState(
    input.root,
    archiveRoot,
    input.pluginCheckpointUnavailableConfirmed ? ["plugin-runner-state.json"] : [],
  );
  await input.onLog?.(
    "stdout",
    `[paperclip-runner] Run ${input.identity.runId} finished without a saved runner checkpoint; starting a new runner for this conversation.\n`,
  );
  return { retired: true };
}

function latestArchivedEpoch(
  root: string,
  matches: (prior: Record<string, unknown>) => boolean,
  options: { requireRunnerState: boolean },
): string | null {
  const archives = resolve(root, "authority-epochs");
  if (!isSafeNativeStateDirectory(archives)) return null;
  const candidates = readdirSync(archives).map(name => resolve(archives, name)).filter(epoch => {
    const state = resolve(epoch, "control-plane", "control-plane-state.json");
    return isSafeNativeStateDirectory(epoch)
      && isSafeNativeStateDirectory(resolve(epoch, "control-plane"))
      && existsSync(state)
      && (!options.requireRunnerState || existsSync(resolve(epoch, "runner-state.json")));
  }).sort((left, right) => lstatSync(resolve(right, "control-plane", "control-plane-state.json")).mtimeMs
    - lstatSync(resolve(left, "control-plane", "control-plane-state.json")).mtimeMs);
  const latest = candidates[0];
  if (!latest) return null;
  const control = readRunnerdControlPlaneState(latest);
  if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(control.schema))) return null;
  const prior = record(control.identity);
  const digest = createHash("sha256").update(JSON.stringify(prior)).digest("hex").slice(0, 24);
  if (basename(latest) !== `epoch-${digest}` || !matches(prior)) return null;
  if (options.requireRunnerState) {
    const runner = record(JSON.parse(readBoundedNativeFile(resolve(latest, "runner-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8")));
    if (runner.schema !== RUNNERD_STATE_SCHEMA || runner.lifecycle !== "suspended" ||
        ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId"].some(key => runner[key] !== prior[key])) {
      return null;
    }
  }
  return latest;
}

function latestSuspendedArchivedEpoch(root: string, matches: (prior: Record<string, unknown>) => boolean): string | null {
  return latestArchivedEpoch(root, matches, { requireRunnerState: true });
}

function copySafeDirectoryFiles(sourceDir: string, targetDir: string): void {
  if (!isSafeNativeStateDirectory(sourceDir)) {
    throw new Error("runner_state_directory_unsafe");
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(sourceDir)) {
    const sourcePath = resolve(sourceDir, name);
    const targetPath = resolve(targetDir, name);
    const stats = lstatSync(sourcePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("runner_state_directory_unsafe");
    }
    writeFileSync(targetPath, readFileSync(sourcePath), { mode: 0o600 });
  }
}

export function readUnconnectedSameRunContinuationControl(
  root: string,
  execution: NativeExecutionInput,
): {
  expectedIdentity: {
    runId: string;
    normalizedSessionId: string;
    runnerInstanceId: string;
    environmentLeaseId: string;
    turnId: string;
    itemId: string;
  };
  replacementBootstrap: boolean;
} | null {
  try {
    if (!existsSync(root) || !isSafeNativeStateDirectory(root)) return null;
    if (existsSync(resolve(root, "runner", "runner-state.json"))) return null;
    if (readPluginRunnerReceiptRunId(root) === execution.binding.runId) return null;
    const control = readSafeRunnerdControlPlaneState(root);
    if (!control) return null;
    const identity = record(control.identity);
    if (!durableIdentityMatchesExecution(identity, execution)) return null;
    const requiredFields = ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"] as const;
    if (requiredFields.some(key => typeof identity[key] !== "string" || !identity[key])) return null;
    const expectedIdentity = {
      runId: String(identity.runId),
      normalizedSessionId: String(identity.normalizedSessionId),
      runnerInstanceId: String(identity.runnerInstanceId),
      environmentLeaseId: String(identity.environmentLeaseId),
      turnId: String(identity.turnId),
      itemId: String(identity.itemId),
    };
    if (!runnerdStateIsUnconnectedAuthority(control, expectedIdentity)) return null;
    if (Object.keys(record(control.commandDeliveryCounts)).length !== 0
      || control.replayDeliveries !== 0
      || control.duplicateCommandResults !== 0) return null;
    const commands = Array.isArray(control.commands) ? control.commands.map(record) : [];
    const replacementBootstrap = commands.length === 2
      && commands[0]?.type === "run.prepare"
      && commands[1]?.type === "session.open";
    const allowedCommands = commands.length === 0
      || (commands.length === 1 && commands[0]?.type === "run.attach")
      || replacementBootstrap;
    if (!allowedCommands || commands.some(command => command.status !== "pending" || (command.result !== null && command.result !== undefined))) {
      return null;
    }
    const runnerDir = resolve(root, "runner");
    if (lstatSync(runnerDir, { throwIfNoEntry: false })) {
      if (!isSafeNativeStateDirectory(runnerDir)) return null;
      if (replacementBootstrap && readdirSync(runnerDir).length > 0) return null;
    }
    return { expectedIdentity, replacementBootstrap };
  } catch {
    return null;
  }
}

async function rollBackUnconnectedContinuationRotation(input: {
  db: Db;
  root: string;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  leaseOwner: string;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<boolean> {
  const { root, execution } = input;
  let diskEpoch: string | null = null;
  let localTarget = true;
  let retiredPriorArchive = false;
  let retiredPriorPluginReceipt = false;
  let retiredReplacementWithoutLocalArchive = false;
  let recovered: Awaited<ReturnType<typeof resolveNativeControllerRecovery>> | null = null;
  try {
    const unconnected = readUnconnectedSameRunContinuationControl(root, execution);
    if (!unconnected) return false;
    const { expectedIdentity, replacementBootstrap } = unconnected;

    localTarget = !input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local";
    diskEpoch = latestArchivedEpoch(root, prior => prior.runId !== expectedIdentity.runId
      && ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].every(key => prior[key] === expectedIdentity[key as keyof typeof expectedIdentity]),
    { requireRunnerState: localTarget });
    const retiredPriorIdentities = !diskEpoch && replacementBootstrap
      ? retiredPriorArchiveIdentities(root, execution)
      : new Map<string, RunnerdDurableIdentity[]>();
    retiredPriorArchive = retiredPriorIdentities.size > 0;
    if (!diskEpoch && !retiredPriorArchive && localTarget) return false;
    recovered = diskEpoch || retiredPriorArchive
      ? null
      : await resolveNativeControllerRecovery(input.db, {
          ...execution.binding,
          currentRunId: execution.binding.runId,
          normalizedSessionId: nativeSessionKey(execution),
        });
    if (!diskEpoch && !retiredPriorArchive && recovered?.kind !== "recoverable") return false;
    let matchingPriorIdentities = retiredPriorArchive ? retiredPriorIdentities : null;
    if (!diskEpoch && !retiredPriorArchive && replacementBootstrap && recovered?.kind === "recoverable") {
      const ownCheckpoint = await loadNativeRunnerCheckpoint(input.db, execution.binding);
      if (ownCheckpoint && ownCheckpoint.predecessor === null) {
        retiredReplacementWithoutLocalArchive = true;
        const priorStage = mkdtempSync(resolve(dirname(root), `.prior-identity-${basename(root)}-`));
        let priorIdentity: Record<string, unknown> | null = null;
        try {
          recovered.checkpoint.restoreSessionDirectory(priorStage);
          priorIdentity = readRunnerdDurableIdentity(priorStage);
        } finally {
          rmSync(priorStage, { recursive: true, force: true });
        }
        matchingPriorIdentities = typeof priorIdentity?.runId === "string"
          ? new Map([[priorIdentity.runId, [priorIdentity as RunnerdDurableIdentity]]])
          : new Map();
      }
    }
    if (retiredPriorArchive || retiredReplacementWithoutLocalArchive) {
      const pluginReceiptPath = resolve(root, "plugin-runner-state.json");
      const pluginReceiptStats = lstatSync(pluginReceiptPath, { throwIfNoEntry: false });
      if (pluginReceiptStats) {
        if (pluginReceiptStats.isSymbolicLink() || !pluginReceiptStats.isFile()) return false;
        const pluginState = record(JSON.parse(
          readBoundedNativeFile(pluginReceiptPath, NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8"),
        ));
        const matchingArchived = typeof pluginState.runId === "string"
          ? matchingPriorIdentities?.get(pluginState.runId) ?? []
          : [];
        if (pluginState.schema !== RUNNERD_STATE_SCHEMA
          || pluginState.lifecycle !== "suspended"
          || !durableIdentityMatchesSession(pluginState, execution)
          || !matchingArchived.some(archived =>
            ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].every(key => pluginState[key] === archived[key]))) {
          return false;
        }
        retiredPriorPluginReceipt = true;
      }
      const allowedReplacementEntries = new Set([
        ...NATIVE_SESSION_ROOT_RETIRED_ENTRIES,
        "control-plane",
        "runner",
        "codex-home",
        "opencode",
        "acpx",
        "launch-preparation.json",
        ...(retiredPriorPluginReceipt ? ["plugin-runner-state.json"] : []),
      ]);
      if (readdirSync(root).some(entry => !allowedReplacementEntries.has(entry))) {
        return false;
      }
    }

    const admitted = await admitUnconnectedContinuationRetry({
      db: input.db,
      execution,
      preparedExecutionAdmission: input.preparedExecutionAdmission,
      leaseOwner: input.leaseOwner,
      runnerInstanceId: expectedIdentity.runnerInstanceId,
    });
    if (!admitted) return false;
  } catch {
    return false;
  }

  // Stage restored control-plane files before touching the live root so a
  // copy/restore error cannot leave the live root missing control-plane/.
  let stageRoot: string | null = null;
  let stagedControlPlane: string | null = null;
  try {
    if (diskEpoch) {
      if (localTarget) {
        const runnerStats = lstatSync(resolve(diskEpoch, "runner-state.json"));
        if (runnerStats.isSymbolicLink() || !runnerStats.isFile()) {
          throw new Error("runner_state_directory_unsafe");
        }
      } else {
        stageRoot = mkdtempSync(resolve(dirname(root), `.rollback-stage-${basename(root)}-`));
        stagedControlPlane = resolve(stageRoot, "control-plane");
        copySafeDirectoryFiles(resolve(diskEpoch, "control-plane"), stagedControlPlane);
      }
    } else if (recovered?.kind === "recoverable" && !retiredReplacementWithoutLocalArchive) {
      stageRoot = mkdtempSync(resolve(dirname(root), `.rollback-stage-${basename(root)}-`));
      recovered.checkpoint.restoreSessionDirectory(stageRoot);
      stagedControlPlane = resolve(stageRoot, "control-plane");
    }

    const archivedAt = Date.now();
    noteNativeRunnerEvidence(archivedAt);
    const breakRoot = resolve(root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
    mkdirSync(breakRoot, { recursive: true, mode: 0o700 });
    const archivedControlPlane = resolve(breakRoot, "control-plane");
    const liveControlPlane = resolve(root, "control-plane");
    const liveRunnerState = resolve(root, "runner", "runner-state.json");
    let movedLocalRunnerState = false;
    renameSync(liveControlPlane, archivedControlPlane);
    try {
      if (diskEpoch && localTarget) {
        mkdirSync(resolve(root, "runner"), { recursive: true, mode: 0o700 });
        renameSync(resolve(diskEpoch, "runner-state.json"), liveRunnerState);
        movedLocalRunnerState = true;
        renameSync(resolve(diskEpoch, "control-plane"), liveControlPlane);
        if (readdirSync(diskEpoch).length === 0) rmdirSync(diskEpoch);
        const archives = resolve(root, "authority-epochs");
        if (existsSync(archives) && readdirSync(archives).length === 0) rmdirSync(archives);
      } else if (stagedControlPlane) {
        // On remote keep epoch-<P>/control-plane intact so the next rotation
        // takes the idempotent archived-control-plane path instead of expecting
        // live runner-state.json to still be outside authority-epochs on sandbox.
        renameSync(stagedControlPlane, liveControlPlane);
      } else if (retiredPriorArchive || retiredReplacementWithoutLocalArchive) {
        if (retiredReplacementWithoutLocalArchive && recovered?.kind === "recoverable") {
          const priorArchiveRoot = resolve(root, "continuity-breaks", `${archivedAt}-prior-${randomUUID()}`);
          mkdirSync(priorArchiveRoot, { recursive: true, mode: 0o700 });
          recovered.checkpoint.restoreSessionDirectory(priorArchiveRoot);
        }
        moveNativeContinuityState(
          root,
          breakRoot,
          retiredPriorPluginReceipt ? ["plugin-runner-state.json"] : [],
        );
      }
    } catch (swapError) {
      if (movedLocalRunnerState && diskEpoch && existsSync(liveRunnerState) && !existsSync(resolve(diskEpoch, "runner-state.json"))) {
        renameSync(liveRunnerState, resolve(diskEpoch, "runner-state.json"));
      }
      if (!existsSync(liveControlPlane) && existsSync(archivedControlPlane)) {
        renameSync(archivedControlPlane, liveControlPlane);
      }
      throw swapError;
    }
  } finally {
    if (stageRoot && existsSync(stageRoot)) {
      rmSync(stageRoot, { recursive: true, force: true });
    }
  }
  await input.onLog?.("stdout",
    `[paperclip-runner] Run ${execution.binding.runId} stopped before any runner connected; resuming from the previous turn.\n`);
  return true;
}

function interruptedRotationSource(root: string, execution: NativeExecutionInput): string | null {
  try {
    if (existsSync(resolve(root, "runner", "runner-state.json"))) return null;
    if (!existsSync(resolve(root, "control-plane", "control-plane-state.json"))) {
      if (existsSync(resolve(root, "control-plane")) && readdirSync(resolve(root, "control-plane")).length > 0) return null;
      return latestSuspendedArchivedEpoch(root, prior => typeof prior.runId === "string" &&
        prior.runId !== execution.binding.runId && prior.normalizedSessionId === nativeSessionKey(execution));
    }
    const control = readRunnerdControlPlaneState(root);
    const identity = record(control.identity);
    const commands = Array.isArray(control.commands) ? control.commands.map(record) : [];
    const history = record(control.bootstrapHistory);
    if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(control.schema)) ||
        !durableIdentityMatchesExecution(identity, execution) ||
        control.connectionCount !== 0 || control.ackedSourceSeq !== 0 ||
        !Array.isArray(control.committedEvents) || control.committedEvents.length !== 0 ||
        Object.keys(record(control.commandDeliveryCounts)).length !== 0 ||
        control.warmTransition != null || control.completedWarmTransition != null || control.stagedRunAttachment != null ||
        history.adopted === true || history.credentialsIssued !== 0 ||
        commands.length !== 1 || commands[0]!.type !== "run.attach" || commands[0]!.status !== "pending") return null;
    return latestSuspendedArchivedEpoch(root, prior => prior.runId !== identity.runId &&
      ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].every(key => prior[key] === identity[key]));
  } catch {
    return null;
  }
}

async function rollBackUndeliveredAttachRotation(root: string, execution: NativeExecutionInput,
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>): Promise<void> {
  if (!existsSync(root) || !isSafeNativeStateDirectory(root)) return;
  const epoch = interruptedRotationSource(root, execution);
  if (!epoch) return;
  const archivedAt = Date.now();
  noteNativeRunnerEvidence(archivedAt);
  if (existsSync(resolve(root, "control-plane"))) {
    const breakRoot = resolve(root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
    mkdirSync(breakRoot, { recursive: true, mode: 0o700 });
    renameSync(resolve(root, "control-plane"), resolve(breakRoot, "control-plane"));
  }
  mkdirSync(resolve(root, "runner"), { recursive: true, mode: 0o700 });
  renameSync(resolve(epoch, "runner-state.json"), resolve(root, "runner", "runner-state.json"));
  renameSync(resolve(epoch, "control-plane"), resolve(root, "control-plane"));
  rmdirSync(epoch);
  if (readdirSync(resolve(root, "authority-epochs")).length === 0) rmdirSync(resolve(root, "authority-epochs"));
  await onLog?.("stdout",
    `[paperclip-runner] Run ${execution.binding.runId} stopped before its runner received the session; resuming from the previous turn.\n`);
}

/** The fence refused this run before any launch, because another run's saved
 * state could not be proven finished. Retry and new input read this event as
 * proof that the run never had a runner (native-local-process-stop.ts). A
 * failed write leaves the run held, which is the safe side. */
async function recordPriorOwnerFenceRefusal(input: { db: Db; execution: NativeExecutionInput }, reason: string): Promise<void> {
  const { binding } = input.execution;
  await appendHeartbeatRunEvent(input.db, {
    companyId: binding.companyId, runId: binding.runId, agentId: binding.agentId,
    eventType: PRIOR_OWNER_FENCE_REFUSED, stream: "system", level: "warn",
    message: "The saved runner state of a previous run could not be proven finished; this run started no runner.",
    payload: { reason },
  }).catch(() => undefined);
}

async function assertPluginTaskReattachmentBinding(input: {
  db: Db;
  execution: NativeExecutionInput;
  restartRecovery?: NativeRestartRecoveryClaim;
}, target: Extract<AdapterExecutionTarget, { kind: "remote" }>, identity: Record<string, unknown> | null | undefined) {
  const claim = input.restartRecovery;
  const leaseId = target.leaseId;
  if (claim?.kind !== "reattach_remote_runner" || claim.remote.kind !== "plugin_task" ||
      claim.runId !== input.execution.binding.runId || !leaseId || claim.remote.leaseId !== leaseId ||
      !identity || !durableIdentityMatchesExecution(identity, input.execution) ||
      typeof identity.turnId !== "string" || !identity.turnId || typeof identity.itemId !== "string" || !identity.itemId) {
    throw new Error("native_plugin_recovery_lease_mismatch");
  }
  const taskId = target.transport === "sandbox" ? target.sandboxLeaseAcquisition?.providerLeaseId : undefined;
  if (identity.environmentLeaseId !== leaseId) {
    if (!taskId) throw new Error("native_plugin_recovery_lease_mismatch");
    await assertAttachedPortableTask(input.db, {
      companyId: input.execution.binding.companyId, leaseId, taskId, runId: claim.runId, identity,
    });
  }
  return taskId;
}

type PluginRunnerTask = NonNullable<Extract<AdapterExecutionTarget, { kind: "remote"; transport: "sandbox" }>["runnerTask"]>;

async function readAndSavePluginRunnerCheckpoint(
  root: string,
  runnerTask: PluginRunnerTask,
  identity: RunnerdDurableIdentity,
  resumeFrom?: string,
): Promise<void> {
  const operation = resumeFrom !== undefined
    ? { kind: "read_state" as const, identity, resumeFrom }
    : { kind: "read_state" as const, identity };
  const result = environmentTaskResultSchema.parse(await runnerTask(operation));
  if (result.kind !== "state") throw new Error("Plugin Runner checkpoint unavailable");
  savePluginRunnerCheckpoint(root, result.state, identity);
}

export async function migrateRunnerdStateRootForExecution(
  input: Omit<Parameters<typeof migrateRunnerdStateRoot>[0], "onPriorOwnerRetired">,
): Promise<{ binding?: VerifiedWarmTransitionBinding; priorOwnerRetired: boolean }> {
  let priorOwnerRetired = false;
  const binding = await migrateRunnerdStateRoot({ ...input, onPriorOwnerRetired: () => { priorOwnerRetired = true; } });
  return { binding, priorOwnerRetired };
}

async function migrateRunnerdStateRoot(input: {
  db: Db;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  allowVerifiedBackup: boolean;
  retainedWarmOwnerRunId?: string;
  allowLocalRecovery: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  bootstrapRetryLeaseOwner?: string;
  pluginCheckpointUnavailableConfirmed?: boolean;
  skipWarmRestore?: boolean;
  pluginCheckpointRecoveryAttempted?: boolean;
  pluginTaskDescribed?: boolean;
  onPluginTaskDescribed?: (description: PluginTaskDescription) => void;
  onPriorOwnerRetired?: () => void;
}): Promise<VerifiedWarmTransitionBinding | undefined> {
  const scoped = scopedRunnerdStateRoot(input.execution);
  if (!input.skipWarmRestore) await restoreWarmRunnerdController(input);
  await archiveNeverOpenedRunnerdOwner(input, scoped);
  await restorePerTurnRunnerdController(input);
  const loadPriorRun = createTerminalPriorRunLoader(input.db);
  const prefetchedIdentity =
    existsSync(scoped) && isSafeNativeStateDirectory(scoped) && !hasRetainedWarmTransitionEvidence(scoped)
      ? readRunnerdDurableIdentity(scoped)
      : null;
  const prefetchedPriorRunId =
    prefetchedIdentity &&
    durableIdentityMatchesSession(prefetchedIdentity, input.execution) &&
    !durableIdentityMatchesExecution(prefetchedIdentity, input.execution)
      ? prefetchedIdentity.runId
      : null;
  // A crash can leave a source archive intent before/after its rename. Until
  // that exact maintenance is settled, absence of a canonical root is not
  // permission to bootstrap a replacement provider session.
  const archiveSettledPromise = assertRetainedNativeSourceArchiveSettled(input.db, {
    companyId: input.execution.binding.companyId,
    issueId: input.execution.binding.issueId,
    stateKey: basename(scoped),
  });
  if (prefetchedPriorRunId) {
    await Promise.all([
      archiveSettledPromise,
      loadPriorRun(
        input.execution.binding.companyId,
        input.execution.binding.agentId,
        prefetchedPriorRunId,
      ).catch(() => null),
    ]);
  } else {
    await archiveSettledPromise;
  }
  let pluginCheckpointUnavailableConfirmed = input.pluginCheckpointUnavailableConfirmed === true;
  if (!input.restartRecovery && !input.retainedWarmOwnerRunId && !pluginCheckpointUnavailableConfirmed && !input.pluginCheckpointRecoveryAttempted) {
    const recovered = await recoverPluginRunnerCheckpoint({ ...input, loadPriorRun }, scoped);
    if (recovered?.checkpointUnavailable) pluginCheckpointUnavailableConfirmed = true;
    if (recovered?.quarantinedOwnerRetired) input.onPriorOwnerRetired?.();
  }
  if (
    input.allowLocalRecovery &&
    !input.retainedWarmOwnerRunId &&
    !input.restartRecovery
  ) {
    await recoverQuiescentRunnerdState({ ...input, scoped });
  }
  if (input.restartRecovery?.kind === "reattach_remote_runner" && !existsSync(scoped)) {
    throw new Error("runner_state_identity_mismatch: remote_reattach_root_missing");
  }
  await captureClaimTimeRemoteBootstrapProof(input);
  await restoreRemoteBootstrapCheckpointForRecovery({ ...input, root: scoped });
  if (existsSync(scoped)) {
    if (!isSafeNativeStateDirectory(scoped)) {
      throw new Error("runner_state_directory_unsafe");
    }
    const staged = await verifyStagedAttachmentRestart(input);
    if (staged) {
      // Physical inspection belongs to backend admission after lease renewal
      // starts. This phase only validates the immutable source/target proof.
      return;
    }
    if (hasRetainedWarmTransitionEvidence(scoped)) {
      // A copied receipt is not restart/process authority. Keep both valid
      // unsupported and invalid forward evidence out of destructive legacy
      // migration until the exact transition admission path proves its owner.
      const verified = await verifyWarmTransitionRestart(input);
      return verified;
    }
    await assertCleanupActivationCommitted(input.db, scoped, input.execution);
    if (input.restartRecovery?.kind === "resume_dead_runner" && input.restartRecovery.runId === input.execution.binding.runId
      && (!input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local")) {
      await rollBackUndeliveredAttachRotation(scoped, input.execution, input.onLog);
    }
    if (!input.retainedWarmOwnerRunId
      && (!input.restartRecovery || input.restartRecovery.kind === "bootstrap_incomplete")
      && input.bootstrapRetryLeaseOwner) {
      await rollBackUnconnectedContinuationRotation({
        db: input.db,
        root: scoped,
        execution: input.execution,
        preparedExecutionAdmission: input.preparedExecutionAdmission,
        leaseOwner: input.bootstrapRetryLeaseOwner,
        runnerExecutionTarget: input.runnerExecutionTarget,
        onLog: input.onLog,
      });
    }
    const identity = readRunnerdDurableIdentity(scoped);
    if (!identity && !input.retainedWarmOwnerRunId &&
        (!input.restartRecovery || input.restartRecovery.kind === "bootstrap_incomplete") &&
        hasRetiredSessionContinuityBreak(scoped, input.execution)) {
      input.onPriorOwnerRetired?.();
      return;
    }
    if (!identity && input.restartRecovery?.kind === "bootstrap_incomplete" &&
        !existsSync(resolve(scoped, "control-plane", "control-plane-state.json")) &&
        (input.runnerExecutionTarget?.kind === "remote" || await noLocalRunnerProcessForRun(input.execution.binding.runId))) {
      // The server was killed between creating the root and the local runner's
      // first state write. No runner for the run is alive on this host and none
      // connected, so no provider started and no command was acknowledged.
      // Keep the partial root for inspection and start the bootstrap again.
      quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
      return;
    }
    if (!identity) {
      if (input.restartRecovery?.kind !== "reattach_existing_runner" &&
          input.restartRecovery?.kind !== "reattach_remote_runner") {
        quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
      }
      throw new Error("runner_state_identity_mismatch: durable_identity_unreadable");
    }
    if (!durableIdentityMatchesSession(identity, input.execution)) {
      if (input.restartRecovery?.kind !== "reattach_existing_runner" &&
          input.restartRecovery?.kind !== "reattach_remote_runner") {
        quarantineRunnerdStateRoot(scoped, "identity_mismatch");
      }
      throw new Error("runner_state_identity_mismatch: session_scope_mismatch");
    }
    const taskTarget = input.runnerExecutionTarget;
    if (durableIdentityMatchesExecution(identity, input.execution)
      && taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId
      && (input.restartRecovery?.kind === "resume_dead_runner"
        || (!input.restartRecovery && identity.environmentLeaseId !== taskTarget.leaseId))) {
      const resumeFrom = taskTarget.sandboxLeaseAcquisition?.outcome === "resumed" ? undefined : await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
        leaseId: taskTarget.leaseId, priorIdentity: identity, inspectCheckpoint: true });
      if (resumeFrom !== undefined) await describePluginTaskBeforeRead(input, taskTarget.runnerTask);
      await readAndSavePluginRunnerCheckpoint(scoped, taskTarget.runnerTask, identity, resumeFrom);
    }
    if (input.restartRecovery?.kind === "bootstrap_incomplete" && identity.runId === input.execution.binding.runId) {
      // A local runner's process ids belong to this host, so a fresh provider
      // session it opened before any turn can be proven gone here.
      const localProcesses = !input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local";
      const target = input.runnerExecutionTarget;
      const remoteSandbox = target?.kind === "remote" && target.transport === "sandbox" && !target.runnerTask;
      // A remote controller record restored from Postgres is complete once its
      // lease expired. A runner that opened its session but got no turn there
      // holds no provider work (RC-29d).
      if (runnerdStateProvesIncompleteBootstrap(scoped, { localProcesses })
        || (remoteSandbox && runnerdStateProvesNoRemoteProviderTurn(scoped))) {
        if (remoteSandbox) {
          takeRemoteBootstrapRestartProof(input.execution.binding.runId);
          recordRemoteBootstrapRestartProof(input.execution.binding.runId,
            await stopStaleRemoteRunnerBeforeBootstrap({ ...input, identity }));
        }
        if (await ownStartNeverReachedRunner(input)) {
          scrubRunnerdQuarantineLaunchState(scoped);
          archiveRunnerdStateKeepingBackup(scoped);
          await restorePerTurnRunnerdController(input);
        } else {
          quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
        }
        return;
      }
      // Database evidence alone cannot distinguish a never-connected runner
      // from a partially-persisted provider bootstrap. Only the durable PRP
      // root can authorize a fresh bootstrap; anything else stays fail-closed.
      throw new Error("runner_state_identity_mismatch: bootstrap_not_proven_incomplete");
    }
    if (input.restartRecovery?.kind === "reattach_remote_runner") {
      if (input.restartRecovery.remote.kind === "plugin_task") {
        const target = input.runnerExecutionTarget;
        if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask) {
          throw new Error("native_plugin_recovery_lease_mismatch");
        }
        const taskId = await assertPluginTaskReattachmentBinding(input, target, identity);
        try {
          await verifyPluginRunnerTaskReattachment(operation => target.runnerTask!(operation,
            taskId ? { expectedTaskId: taskId } : undefined), identity);
        } catch (error) {
          throw withRemoteRunnerTurnProof(error, scoped);
        }
        return;
      }
      try {
        await verifyRemoteRunnerOrSettledExit({
          claim: input.restartRecovery, target: input.runnerExecutionTarget, identity,
          runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
          providerAttempt: input.restartRecovery.providerAttempt,
          controlPlaneRoot: scoped,
        });
      } catch (error) {
        throw withRemoteRunnerTurnProof(error, scoped);
      }
      return;
    }
    if (durableIdentityMatchesExecution(identity, input.execution)) {
      if (!input.restartRecovery && !input.retainedWarmOwnerRunId
        && (!input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local")
        && await retireNeverOpenedCandidateRunRoot(input.execution, scoped)) return;
      if (!input.restartRecovery && !input.retainedWarmOwnerRunId && input.bootstrapRetryLeaseOwner
        && input.runnerExecutionTarget?.kind === "remote"
        && runnerdAuthorityLifecycle(scoped, identity) === "absent") {
        const localStateContents = readBoundedNativeFile(
          resolve(scoped, "control-plane", "control-plane-state.json"),
          8 * 1024 * 1024,
          "native_runner_checkpoint_invalid",
        ).toString("utf8");
        if (await admitUnclaimedNativeBootstrapRetry({
          db: input.db,
          execution: input.execution,
          leaseOwner: input.bootstrapRetryLeaseOwner,
          preparedExecutionAdmission: input.preparedExecutionAdmission,
          localStateContents,
        })) {
          return;
        }
        const taskLeaseTarget = input.runnerExecutionTarget;
        const preProviderBootstrap = await admitPreProviderRemoteBootstrapRetry({
          db: input.db,
          execution: input.execution,
          leaseOwner: input.bootstrapRetryLeaseOwner,
          preparedExecutionAdmission: input.preparedExecutionAdmission,
          localStateContents,
          expectedEnvironmentLeaseId: (
            taskLeaseTarget?.kind === "remote" && taskLeaseTarget.transport === "sandbox" && taskLeaseTarget.runnerTask
              ? taskLeaseTarget.leaseId
              : undefined
          ) ?? input.execution.binding.executionWorkspaceId,
        });
        if (preProviderBootstrap) {
          const target = input.runnerExecutionTarget;
          const remoteSandbox = target.kind === "remote" && target.transport === "sandbox" && !target.runnerTask;
          if (remoteSandbox && target.runner && target.sandboxLeaseAcquisition?.providerLeaseId
            && target.sandboxLeaseAcquisition.outcome !== "replacement") {
            const stopOutcome = await stopStaleRemoteRunnerBeforeBootstrap({ ...input, identity });
            recordRemoteBootstrapRestartProof(
              input.execution.binding.runId,
              stopOutcome,
              preProviderBootstrap.runnerInstanceId,
            );
            if (preProviderBootstrap.kind === "pre_turn" && (stopOutcome === "stop_failed" || stopOutcome === "stop_unproven")) {
              quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
              throw new Error("runner_state_identity_mismatch: authority_indeterminate");
            }
          }
          scrubRunnerdQuarantineLaunchState(scoped);
          archiveRunnerdStateKeepingBackup(scoped);
          return;
        }
      }
      if (!input.restartRecovery
        && taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId
        && identity.environmentLeaseId === taskTarget.leaseId
        && runnerdAuthorityLifecycle(scoped, identity) === "absent") {
        await readAndSavePluginRunnerCheckpoint(scoped, taskTarget.runnerTask, identity);
      }
      if (
        runnerdAuthorityLifecycleWithVerifiedBackup({
          root: scoped,
          identity,
          execution: input.execution,
          allowVerifiedBackup: input.allowVerifiedBackup,
        }) === "indeterminate"
      ) {
        if (input.restartRecovery?.kind !== "reattach_existing_runner") {
          quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
        }
        throw new Error("runner_state_identity_mismatch: authority_indeterminate");
      }
    } else {
      const verification = await verifyPriorRunnerdStateForSessionScope({
        db: input.db,
        root: scoped,
        identity,
        execution: input.execution,
        allowVerifiedBackup: input.allowVerifiedBackup,
        retainedWarmOwnerRunId: input.retainedWarmOwnerRunId,
        loadPriorRun,
      });
      // Name the failed retirement proof: the shared error otherwise hides
      // which of several independent fences held the follow-up.
      let retirementRefusedReason: string | null = null;
      if ((verification === "terminal_state_indeterminate"
        || (pluginCheckpointUnavailableConfirmed && verification === "verified"))
        && !input.retainedWarmOwnerRunId
        && (!input.restartRecovery || input.restartRecovery.kind === "bootstrap_incomplete")) {
        const retirement = await retireFinishedPerTurnRunnerdOwner({ ...input, root: scoped, identity, pluginCheckpointUnavailableConfirmed });
        if (retirement.retired) {
          input.onPriorOwnerRetired?.();
          return;
        }
        retirementRefusedReason = retirement.refused;
      }
      const retirementRefusal = retirementRefusedReason && retirementRefusedReason !== "lifecycle_not_per_turn"
        ? `; retirement_refused=${retirementRefusedReason}`
        : "";
      if (
        verification !== "verified" &&
        verification !== "retained_warm_runner"
      ) {
        if (
          verification !== "active"
          && verification !== "unavailable"
          && retirementRefusedReason !== "prior_lease_active"
        ) {
          quarantineRunnerdStateRoot(
            scoped,
            verification === "scope_mismatch"
              ? "identity_mismatch"
              : "identity_indeterminate",
          );
        }
        await recordPriorOwnerFenceRefusal(input, `prior_owner_${verification}`);
        const refusal = new Error(`runner_state_identity_mismatch: prior_owner_${verification}${retirementRefusal}`);
        // A terminal owner on this reused sandbox can be retired only from a
        // different sandbox, where its Runner cannot be. Send the next attempt there.
        const target = input.runnerExecutionTarget;
        if (verification === "terminal_state_indeterminate" && target?.kind === "remote" && target.transport === "sandbox"
          && !target.runnerTask && target.sandboxLeaseAcquisition?.outcome === "resumed") {
          throw new NativePredecessorRetirementUnprovenError(identity.runId ?? null,
            target.sandboxLeaseAcquisition.providerLeaseId ?? null, refusal);
        }
        throw refusal;
      }
    }
    return;
  }
  for (const legacy of [
    legacyCompanyRunnerdStateRoot(input.execution),
    legacyRunnerdStateRoot(input.execution),
  ]) {
    if (!existsSync(legacy)) continue;
    const identity = readRunnerdDurableIdentity(legacy);
    if (
      !identity ||
      !durableIdentityMatchesSession(identity, input.execution)
    ) {
      // Unlike the full-scope target above, this legacy name can legitimately
      // belong to another scope. Leave it in place for its owner and fail the
      // attempted migration visibly.
      throw new Error("runner_state_identity_mismatch: legacy_session_scope_mismatch");
    }
    let verifiedPriorRunId: string | undefined;
    if (!durableIdentityMatchesExecution(identity, input.execution)) {
      const verification = await verifyPriorRunnerdStateForSessionScope({
        db: input.db,
        root: legacy,
        identity,
        execution: input.execution,
        allowVerifiedBackup: input.allowVerifiedBackup,
        retainedWarmOwnerRunId: input.retainedWarmOwnerRunId,
      });
      if (
        verification !== "verified" &&
        verification !== "retained_warm_runner"
      ) {
        if (verification === "terminal_state_indeterminate") {
          // The database proves this ambiguous legacy path belongs to the same
          // full session scope and its owner is terminal, so it is now safe to
          // move aside. Scope mismatches and active/unavailable owners remain
          // untouched because the legacy name may still belong to them.
          quarantineRunnerdStateRoot(legacy, "identity_indeterminate");
        }
        await recordPriorOwnerFenceRefusal(input, `legacy_prior_owner_${verification}`);
        throw new Error(`runner_state_identity_mismatch: legacy_prior_owner_${verification}`);
      }
      verifiedPriorRunId = identity.runId;
    }
    migrateLegacyRunnerdStateRoot({
      legacy,
      scoped,
      execution: input.execution,
      ...(verifiedPriorRunId ? { verifiedPriorRunId } : {}),
    });
    return;
  }
}

// A terminal warm run can lose its controller before session.suspend. Older
// controllers quarantined even fully settled state in that case. Recover the
// exact provider thread, never bootstrap a replacement from an ambiguous root.
async function recoverQuiescentRunnerdState(input: {
  db: Db;
  execution: NativeExecutionInput;
  scoped: string;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<void> {
  if (input.execution.provider.kind !== "codex") return;
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  const scopedExists = existsSync(input.scoped);
  if (scopedExists && !isSafeNativeStateDirectory(input.scoped)) return;
  // Never hide corrupt or contradictory current authority behind an older
  // checkpoint. Only an absent/empty root may recover from quarantine.
  const currentEmpty = !scopedExists || readdirSync(input.scoped).length === 0;
  const candidates = currentEmpty
    ? isSafeNativeStateDirectory(quarantine)
      ? readdirSync(quarantine)
          .filter((name) =>
            name.startsWith(
              `${basename(input.scoped)}.identity_indeterminate.`,
            ),
          )
          .map((name) => resolve(quarantine, name))
      : []
    : [input.scoped];
  if (
    currentEmpty &&
    candidates.filter(
      (root) =>
        isSafeNativeStateDirectory(root) && readdirSync(root).length > 0,
    ).length > 1
  ) {
    // Do not roll back to an older valid checkpoint when a newer quarantined
    // root contains unconfirmed work, even if the newer root is unreadable.
    throw new Error("runner_state_identity_mismatch: quarantine_candidates_ambiguous");
  }
  const verified: Array<{
    root: string;
    runnerBytes: string;
    controlBytes: string;
    providerBytes: string;
    runner: Record<string, unknown>;
    runId: string;
    processPid: number;
    processGroupId: number;
  }> = [];
  for (const root of candidates) {
    if (!isSafeNativeStateDirectory(root)) continue;
    const identity = readRunnerdDurableIdentity(root);
    if (!durableIdentityMatchesSession(identity, input.execution)) continue;
    if (identity.runId === input.execution.binding.runId) continue;
    try {
      const readState = (directory: string, name: string) => {
        if (!isSafeNativeStateDirectory(resolve(root, directory)))
          throw new Error("unsafe_recovery_state");
        return readBoundedNativeFile(
          resolve(root, directory, name),
          directory === "control-plane" && name === "control-plane-state.json"
            ? NATIVE_CONTROL_PLANE_STATE_MAX_BYTES
            : NATIVE_RUNNER_STATE_MAX_BYTES,
          "recovery_state_too_large",
        ).toString("utf8");
      };
      const runnerBytes = readState("runner", "runner-state.json");
      const controlBytes = readState(
        "control-plane",
        "control-plane-state.json",
      );
      const providerBytes = readState("runner", "codex-provider-state.json");
      const runner = record(JSON.parse(runnerBytes));
      const control = record(JSON.parse(controlBytes));
      const provider = record(JSON.parse(providerBytes));
      const events = control.committedEvents;
      // A warm runner whose controller died exits after its reconnect grace
      // with settled, preserved state; it is as recoverable as a dead "ready"
      // runner. Any other recoverable failure stays unproven.
      const graceExpired = runner.lifecycle === "recoverable_failure"
        && runner.recoverableFailure === "transport_reconnect_grace_exceeded";
      if (
        runner.schema !== RUNNERD_STATE_SCHEMA ||
        (!["ready", "suspended"].includes(String(runner.lifecycle)) && !graceExpired) ||
        (!currentEmpty && runner.lifecycle === "suspended") ||
        [
          "runId",
          "normalizedSessionId",
          "runnerInstanceId",
          "environmentLeaseId",
          "turnId",
          "itemId",
        ].some((key) => runner[key] !== identity[key]) ||
        !Array.isArray(runner.outbox) ||
        runner.outbox.length !== 0 ||
        runner.pendingTerminalDelivery !== null ||
        !Array.isArray(events) ||
        !isSettledRemoteWarmControlState(control, identity) ||
        provider.completedTurnAuthoritative !== true
      )
        continue;
      const providerIdentity = providerSessionIdentityFromDurableProviderState({
        execution: input.execution,
        providerState: provider,
      });
      if (!providerIdentity.providerSessionId) continue;
      const prior = await input.db
        .select({
          status: heartbeatRuns.status,
          runnerProfileJson: heartbeatRuns.runnerProfileJson,
          processPid: heartbeatRuns.processPid,
          processGroupId: heartbeatRuns.processGroupId,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, identity.runId),
            eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            eq(heartbeatRuns.agentId, input.execution.binding.agentId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!prior || !TERMINAL_HEARTBEAT_RUN_STATUSES.has(prior.status))
        continue;
      const priorProcess =
        prior.processPid === null && prior.processGroupId === null
          ? await readNativeLocalProcessStop(
              input.db,
              input.execution.binding.companyId,
              identity.runId,
            )
          : { processPid: prior.processPid, processGroupId: prior.processGroupId };
      const profile = record(prior.runnerProfileJson);
      const previous = parseNativeExecutionInput(profile.nativeExecutionInput);
      const checkpoint = record(profile.sessionCheckpoint);
      const checkpointIdentity = record(checkpoint.identity);
      const current = await input.db
        .select({
          runnerProfileJson: heartbeatRuns.runnerProfileJson,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.execution.binding.runId),
            eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            eq(heartbeatRuns.agentId, input.execution.binding.agentId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      const latestCheckpoint = record(
        record(current?.runnerProfileJson).sessionCheckpoint,
      );
      const latestIdentity = record(latestCheckpoint.identity);
      const previousInstallableRoutinesEnabled =
        record(prior.contextSnapshot).paperclipInstallableRoutinesEnabled === true;
      const currentInstallableRoutinesEnabled =
        input.installableRoutinesEnabled ??
        (record(current?.contextSnapshot).paperclipInstallableRoutinesEnabled === true);
      const previousCodeModeEnabled =
        record(prior.contextSnapshot).paperclipCodeModeEnabled === true;
      const currentCodeModeEnabled =
        input.codeModeEnabled ??
        (record(current?.contextSnapshot).paperclipCodeModeEnabled === true);
      const previousDecisionViewsEnabled =
        record(prior.contextSnapshot).paperclipInteractiveDecisionViewsEnabled === true;
      const currentDecisionViewsEnabled =
        input.interactiveDecisionViewsEnabled ??
        (record(current?.contextSnapshot).paperclipInteractiveDecisionViewsEnabled === true);
      if (
        previous.binding.runId !== identity.runId ||
        previous.binding.issueId !== input.execution.binding.issueId ||
        nativeSessionScopeKey(previous) !==
          nativeSessionScopeKey(input.execution) ||
        nativeSessionConfigDigest(previous, {
          executionTargetKind: "local",
          installableRoutinesEnabled: previousInstallableRoutinesEnabled,
          codeModeEnabled: previousCodeModeEnabled,
          interactiveDecisionViewsEnabled: previousDecisionViewsEnabled,
          recordedToolContractFingerprint: recordedToolContractFingerprintFromProfile(profile),
        }) !==
          nativeSessionConfigDigest(input.execution, {
            executionTargetKind: "local",
            installableRoutinesEnabled: currentInstallableRoutinesEnabled,
            codeModeEnabled: currentCodeModeEnabled,
            interactiveDecisionViewsEnabled: currentDecisionViewsEnabled,
          }) ||
        record(record(prior.contextSnapshot).paperclipEnvironment).driver !==
          "local" ||
        checkpointIdentity.runId !== identity.runId ||
        checkpointIdentity.sessionId !== identity.normalizedSessionId ||
        checkpointIdentity.companyId !== previous.binding.companyId ||
        checkpointIdentity.agentId !== previous.binding.agentId ||
        checkpointIdentity.issueId !== previous.binding.issueId ||
        checkpoint.driverKind !== previous.session.driverKind ||
        checkpoint.providerSessionId !== providerIdentity.providerSessionId ||
        latestCheckpoint.providerSessionId !==
          providerIdentity.providerSessionId ||
        latestIdentity.sessionId !== identity.normalizedSessionId ||
        latestIdentity.companyId !== previous.binding.companyId ||
        latestIdentity.agentId !== previous.binding.agentId ||
        latestIdentity.issueId !== previous.binding.issueId ||
        checkpoint.activeTurnId !== null ||
        !Array.isArray(checkpoint.pendingRuntimeRequests) ||
        checkpoint.pendingRuntimeRequests.length !== 0 ||
        !localProcessDefinitelyGone(priorProcess?.processPid) ||
        !localProcessDefinitelyGone(priorProcess?.processGroupId, true)
      )
        continue;
      // Provider processes are normally inside the runner group. Check any
      // independently recorded child identities too, including detached ones.
      const processIds = [
        ...Object.entries(record(checkpoint.process))
          .filter(([key]) => /^(provider|codex|sidecar|agent)Pid$/.test(key))
          .map(([, value]) => value),
        ...events
          .map(
            (event) => record(record(record(event).envelope).payload).payload,
          )
          .map((payload) => record(payload).processId)
          .filter((pid) => pid !== undefined),
      ];
      if (processIds.some((pid) => !localProcessDefinitelyGone(pid))) continue;
      // No mutation if any evidence changed while the database was read.
      if (
        runnerBytes !== readState("runner", "runner-state.json") ||
        controlBytes !==
          readState("control-plane", "control-plane-state.json") ||
        providerBytes !== readState("runner", "codex-provider-state.json")
      )
        continue;
      verified.push({
        root,
        runnerBytes,
        controlBytes,
        providerBytes,
        runner,
        runId: identity.runId,
        processPid: priorProcess!.processPid!,
        processGroupId: priorProcess!.processGroupId!,
      });
    } catch {
      // Unreadable, unsafe, unscoped, or unprovable state stays quarantined.
    }
  }
  if (verified.length !== 1) {
    if (
      currentEmpty &&
      candidates.some(
        (root) =>
          isSafeNativeStateDirectory(root) && readdirSync(root).length > 0,
      )
    ) {
      // Known provider history is not permission to start a replacement when
      // recovery cannot prove a unique, settled owner.
      throw new Error("runner_state_identity_mismatch: quarantine_owner_unverified");
    }
    return;
  }
  const candidate = verified[0]!;
  // Candidate enumeration can await other database reads. Revalidate the
  // selected evidence and dead owner immediately before the atomic moves.
  for (const [relativePath, expected, maxBytes] of [
    ["runner/runner-state.json", candidate.runnerBytes, NATIVE_RUNNER_STATE_MAX_BYTES],
    ["runner/codex-provider-state.json", candidate.providerBytes, NATIVE_RUNNER_STATE_MAX_BYTES],
    ["control-plane/control-plane-state.json", candidate.controlBytes, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES],
  ] as const) {
    if (
      readBoundedNativeFile(
        resolve(candidate.root, relativePath),
        maxBytes,
        "recovery_state_too_large",
      ).toString("utf8") !== expected
    ) {
      throw new Error("runner_state_identity_mismatch: recovery_evidence_changed");
    }
  }
  if (
    !localProcessDefinitelyGone(candidate.processPid) ||
    !localProcessDefinitelyGone(candidate.processGroupId, true)
  ) {
    throw new Error("runner_state_identity_mismatch: recovery_process_not_gone");
  }
  if (candidate.root !== input.scoped) {
    if (existsSync(input.scoped)) {
      if (
        !isSafeNativeStateDirectory(input.scoped) ||
        readdirSync(input.scoped).length !== 0
      )
        return;
      quarantineRunnerdStateRoot(input.scoped, "identity_indeterminate");
    }
    renameSync(candidate.root, input.scoped);
  }
  // The provider and its process group are gone and all work is settled. Seal
  // this old authority so the standard epoch rotation archives it before the
  // next run, retaining the provider's history and exact thread identity.
  const statePath = resolve(input.scoped, "runner", "runner-state.json");
  const temporary = `${statePath}.${randomUUID()}.tmp`;
  writeFileSync(
    temporary,
    // A grace-expired runner's failure cause is resolved by this proof.
    JSON.stringify({ ...candidate.runner, lifecycle: "suspended",
      ...(candidate.runner.recoverableFailure === "transport_reconnect_grace_exceeded" ? { recoverableFailure: null } : {}) }),
    { encoding: "utf8", mode: 0o600, flag: "wx" },
  );
  renameSync(temporary, statePath);
  await input.onLog?.(
    "stdout",
    `[paperclip-runner] Automatically recovered settled session from run ${candidate.runId}; preserving the existing provider thread.\n`,
  );
}

function localProcessDefinitelyGone(value: unknown, group = false): boolean {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 1)
    return false;
  try {
    process.kill(group ? -value : value, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** `undefined` when the runner never journaled, `null` when unreadable. */
function readRunnerdBootstrapJournal(root: string): Record<string, unknown> | null | undefined {
  const runnerRoot = resolve(root, "runner");
  if (!existsSync(runnerRoot)) return undefined;
  if (!isSafeNativeStateDirectory(runnerRoot)) return null;
  const statePath = resolve(runnerRoot, "runner-state.json");
  if (!existsSync(statePath)) return undefined;
  try {
    const state = record(JSON.parse(readBoundedNativeFile(statePath, NATIVE_RUNNER_STATE_MAX_BYTES,
      "runner_state_too_large").toString("utf8")));
    return state.schema === "paperclip.runner.durable.state.v1" ? state : null;
  } catch {
    return null;
  }
}

export function readRunnerdControlPlaneState(root: string): Record<string, unknown> {
  return record(
    JSON.parse(
      readBoundedNativeFile(
        resolve(root, "control-plane", "control-plane-state.json"),
        NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
        "runner_durable_identity_too_large",
      ).toString("utf8"),
    ),
  );
}

/**
 * A remote runner's controller state lives in Postgres; its local root holds
 * only a fail-closed marker. Before a `bootstrap_incomplete` recovery checks
 * that root, restore the exact checkpoint so the same incomplete-bootstrap
 * proof applies. A missing checkpoint leaves the marker, which stays fail-closed.
 */
export async function restoreRemoteBootstrapCheckpointForRecovery(input: {
  db: Db; execution: NativeExecutionInput; root: string;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<void> {
  const target = input.runnerExecutionTarget;
  if (input.restartRecovery?.kind !== "bootstrap_incomplete" || target?.kind !== "remote"
    || target.transport !== "sandbox" || target.runnerTask || !isSafeNativeStateDirectory(input.root)) return;
  // Preparation can create the session root before the executor opens any
  // controller state. An empty root holds no evidence; remove it so the fresh
  // bootstrap does not read it as an unreadable identity.
  if (readdirSync(input.root).length === 0) {
    try {
      rmdirSync(input.root);
      return;
    } catch (error) {
      // An entry that appeared after the read goes through the checks below.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
  if (readRunnerdDurableIdentity(input.root) !== null) return;
  const marker = readRunnerdDurableIdentity(input.root, true);
  if (!marker || marker.runId !== input.execution.binding.runId) return;
  await restoreNativeRunnerCheckpoint(input.db, input.execution.binding, input.root, nativeSessionKey(input.execution));
}

/**
 * A session.open timeout leaves an indeterminate root: the runner may have
 * opened a provider session after the controller stopped waiting. A same-run
 * bootstrap retry may start only from an empty root (or, on a remote runner,
 * a controller root or external checkpoint whose journal proves no turn or
 * event was ever committed so the retry can admit and stop any stale remote
 * runner before restarting). A local root that proves no turn began (the
 * restart-recovery proof) is quarantined; a remote controller root or external
 * marker is preserved for retry admission; any other root keeps the run
 * fail-closed.
 */
export async function prepareNativeSessionOpenTimeoutRetry(
  execution: NativeExecutionInput,
  localRunner: boolean,
  db?: Pick<Db, "select">,
): Promise<boolean> {
  const root = scopedRunnerdStateRoot(execution);
  if (!lstatSync(root, { throwIfNoEntry: false })) return true;
  if (!isSafeNativeStateDirectory(root)) return false;
  const identity = readRunnerdDurableIdentity(root);
  if (identity) {
    if (identity.runId !== execution.binding.runId) return false;
    if (!runnerdStateProvesIncompleteBootstrap(root, { localProcesses: localRunner })) return false;
    if (localRunner) quarantineRunnerdStateRoot(root, "identity_indeterminate");
    return true;
  }
  if (localRunner || !db) return false;
  const externalIdentity = readRunnerdDurableIdentity(root, true);
  if (!durableIdentityMatchesSession(externalIdentity, execution) || externalIdentity.runId !== execution.binding.runId) {
    return false;
  }
  const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(db, execution.binding, nativeSessionKey(execution));
  return evidence?.proof === "bootstrap_incomplete" && evidence.runnerInstanceId === externalIdentity.runnerInstanceId;
}

/**
 * The pending Antigravity candidate's runner refuses every prior activation in
 * its run-scoped root. A same-run startup retry after a session.open that never
 * recorded a provider identity has nothing to adopt, so its root is retired and
 * the retry bootstraps fresh. A root whose provider state recorded an identity,
 * a turn, or anything unreadable is kept, and the runner's gate refuses it.
 */
export async function retireNeverOpenedCandidateRunRoot(execution: NativeExecutionInput, root: string): Promise<boolean> {
  if (!antigravityUsesRunScopedState(execution) || !isSafeNativeStateDirectory(root)) return false;
  const identity = readRunnerdDurableIdentity(root);
  if (!durableIdentityMatchesExecution(identity, execution)) return false;
  let state: Record<string, unknown>;
  try {
    state = record(JSON.parse(readBoundedNativeFile(resolve(root, "runner", "acpx-provider-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8")));
  } catch {
    return false;
  }
  const empty = (value: unknown) => value == null || (Array.isArray(value) ? value.length === 0 : Object.keys(record(value)).length === 0);
  if (state.schema !== ACPX_PROVIDER_STATE_SCHEMA || !["prepared", "closed"].includes(String(state.lifecycle))
    || state.identity !== null || state.activeTurnId !== null || state.providerExitUnconfirmed !== false
    || state.semanticResult != null || !empty(state.pendingEvents) || !empty(state.pendingRuntimeRequests)
    || !empty(state.openSemanticCalls)) return false;
  if (!(await noLocalRunnerProcessForRun(execution.binding.runId))) return false;
  quarantineRunnerdStateRoot(root, "identity_indeterminate");
  return true;
}

export function runnerdStateProvesIncompleteBootstrap(
  root: string,
  options: { localProcesses: boolean } = { localProcesses: false },
): boolean {
  try {
    const state = readRunnerdControlPlaneState(root);
    const journal = readRunnerdBootstrapJournal(root);
    return runnerdStateIsIncompleteBootstrap(state, journal) ||
      runnerdStateIsOpenedSessionBeforeTurn(state, journal, {
        localProcesses: options.localProcesses,
        processGone: (id, group) => localProcessDefinitelyGone(id, group),
      });
  } catch {
    return false;
  }
}

const STALE_REMOTE_RUNNER_STOP_WAIT_MS = 10_000;

/**
 * The same-run bootstrap reuses the run's sandbox. A runner from the
 * interrupted attempt can still be alive there (its reconnect grace is
 * minutes) and still hold the runner ingress port, so the new runner would fail
 * with runner_ingress_bind_conflict. Stop that exact runner first, using the
 * same verified identity marker and process check as reattachment, which only
 * signals a process whose identity matches this run. Best effort: if no prior
 * runner can be verified there is nothing to stop, and a remaining conflict is
 * still caught by the bounded same-run bootstrap retry.
 */
const provenRemoteBootstrapRestarts = new Map<string, "absent_confirmed" | "stopped" | "killed">();

export function noteRemoteBootstrapRestartProven(runId: string, stopped: "absent_confirmed" | "stopped" | "killed"): void {
  provenRemoteBootstrapRestarts.set(runId, stopped);
}

type RemoteBootstrapRestartProofOutcome = Awaited<ReturnType<typeof stopStaleRemoteRunnerBeforeBootstrap>>;
const REMOTE_BOOTSTRAP_RESTART_PROOF_OUTCOME_LIMIT = 1_000;
const remoteBootstrapRestartProofOutcomes = new Map<string, RemoteBootstrapRestartProofOutcome>();
const provenRemoteBootstrapRestartRunnerIds = new Map<string, Set<string>>();
const remoteScheduledBootstrapRetryProofs = new Map<string, string>();

export function recordRemoteBootstrapRestartProof(runId: string,
  stopped: RemoteBootstrapRestartProofOutcome,
  runnerInstanceId?: string): boolean {
  const priorRunnerIds = provenRemoteBootstrapRestarts.has(runId)
    ? provenRemoteBootstrapRestartRunnerIds.get(runId)
    : undefined;
  provenRemoteBootstrapRestarts.delete(runId);
  provenRemoteBootstrapRestartRunnerIds.delete(runId);
  remoteBootstrapRestartProofOutcomes.delete(runId);
  remoteBootstrapRestartProofOutcomes.set(runId, stopped);
  if (remoteBootstrapRestartProofOutcomes.size > REMOTE_BOOTSTRAP_RESTART_PROOF_OUTCOME_LIMIT) {
    const oldest = remoteBootstrapRestartProofOutcomes.keys().next().value;
    if (oldest !== undefined) remoteBootstrapRestartProofOutcomes.delete(oldest);
  }
  if (stopped !== "absent_confirmed" && stopped !== "stopped" && stopped !== "killed") return false;
  provenRemoteBootstrapRestarts.set(runId, stopped);
  if (typeof runnerInstanceId === "string" && runnerInstanceId.length > 0) {
    const nextRunnerIds = new Set(priorRunnerIds);
    nextRunnerIds.add(runnerInstanceId);
    provenRemoteBootstrapRestartRunnerIds.set(runId, nextRunnerIds);
  }
  return true;
}

/**
 * The controller checkpoint proof read before this server registers its own
 * controller for the run. A new controller rewrites that checkpoint with its
 * own bootstrap commands, so a later read would no longer describe what the
 * interrupted runner received.
 */
const claimTimeRemoteBootstrapProofs = new Map<string, string>();

export async function captureClaimTimeRemoteBootstrapProof(input: {
  db: Pick<Db, "select">;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  bootstrapRetryLeaseOwner?: string;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<void> {
  const runId = input.execution.binding.runId;
  claimTimeRemoteBootstrapProofs.delete(runId);
  remoteScheduledBootstrapRetryProofs.delete(runId);
  const target = input.runnerExecutionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || target.runnerTask) return;
  if (input.restartRecovery?.kind === "bootstrap_incomplete" && input.restartRecovery.runId === runId) {
    const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(input.db, input.execution.binding,
      nativeSessionKey(input.execution));
    if (evidence) claimTimeRemoteBootstrapProofs.set(runId, evidence.runnerInstanceId);
    return;
  }
  if (!input.restartRecovery && input.bootstrapRetryLeaseOwner) {
    const scheduled = await hasScheduledRemoteBootstrapRetryProofInDb({
      db: input.db as Db,
      execution: input.execution,
      leaseOwner: input.bootstrapRetryLeaseOwner,
      preparedExecutionAdmission: input.preparedExecutionAdmission,
    });
    if (!scheduled) return;
    remoteScheduledBootstrapRetryProofs.set(runId, input.bootstrapRetryLeaseOwner);
    const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(input.db, input.execution.binding,
      nativeSessionKey(input.execution));
    if (evidence) claimTimeRemoteBootstrapProofs.set(runId, evidence.runnerInstanceId);
  }
}

export function claimTimeRemoteBootstrapProofHolds(runId: string, runnerInstanceId: unknown): boolean {
  return typeof runnerInstanceId === "string" && claimTimeRemoteBootstrapProofs.get(runId) === runnerInstanceId;
}

export function hasRemoteBootstrapRestartProof(runId: string, runnerInstanceId?: unknown): boolean {
  if (!provenRemoteBootstrapRestarts.has(runId)) return false;
  if (typeof runnerInstanceId !== "string" || runnerInstanceId.length === 0) return true;
  const scopedRunnerIds = provenRemoteBootstrapRestartRunnerIds.get(runId);
  if (!scopedRunnerIds) return true;
  return scopedRunnerIds.has(runnerInstanceId);
}

export function hasScheduledRemoteBootstrapRetryProof(runId: string, leaseOwner: unknown): boolean {
  return typeof leaseOwner === "string"
    && leaseOwner.length > 0
    && remoteScheduledBootstrapRetryProofs.get(runId) === leaseOwner;
}

export function takeRemoteBootstrapRestartProof(runId: string): boolean {
  provenRemoteBootstrapRestartRunnerIds.delete(runId);
  remoteScheduledBootstrapRetryProofs.delete(runId);
  return provenRemoteBootstrapRestarts.delete(runId);
}

export function remoteBootstrapRestartRefusalDiagnostic(input: {
  restartKind: string | null;
  sameRun: boolean;
  providerUnopened: boolean;
  runId: string;
}): string {
  if (input.restartKind !== "bootstrap_incomplete") return "";
  const proof = hasRemoteBootstrapRestartProof(input.runId)
    ? "held"
    : remoteBootstrapRestartProofOutcomes.get(input.runId) ?? "not_recorded";
  remoteBootstrapRestartProofOutcomes.delete(input.runId);
  return `; bootstrap_restart=${input.sameRun ? "same_run" : "other_run"},`
    + `provider=${input.providerUnopened ? "unopened" : "opened"},proof=${proof}`;
}

export async function stopStaleRemoteRunnerBeforeBootstrap(input: {
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  identity: Record<string, unknown>;
  runId?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}, options: {
  verify?: typeof verifyRemoteRunnerReattachment;
  waitMs?: number;
  pollMs?: number;
} = {}): Promise<"no_prior_runner" | "absent_confirmed" | "stopped" | "killed" | "stop_failed" | "stop_unproven"> {
  const target = input.runnerExecutionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) return "no_prior_runner";
  const providerLeaseId = target.sandboxLeaseAcquisition?.providerLeaseId;
  if (!providerLeaseId) return "no_prior_runner";
  const runId = input.runId ?? input.execution.binding.runId;
  const verify = options.verify ?? verifyRemoteRunnerReattachment;
  let runner: Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>>;
  try {
    runner = await verify({
      claim: { runId, remote: { providerLeaseId, remoteCwd: target.remoteCwd } },
      target, identity: input.identity, runId, normalizedSessionId: nativeSessionKey(input.execution),
    });
  } catch (error) {
    // No runner with this run's exact identity and generation is alive here.
    return error instanceof RemoteRunnerRecoveryError && error.remoteRunnerRecovery.reason === "process_not_running"
      ? "absent_confirmed" : "stop_unproven";
  }
  try {
    let outcome: "stopped" | "killed" = "stopped";
    if (await runner.signal("SIGTERM")) {
      const deadline = Date.now() + (options.waitMs ?? STALE_REMOTE_RUNNER_STOP_WAIT_MS);
      while (Date.now() < deadline && await runner.isAlive()) {
        await new Promise(done => setTimeout(done, options.pollMs ?? 500));
      }
      if (await runner.isAlive()) {
        await runner.signal("SIGKILL");
        outcome = "killed";
        const killDeadline = Date.now() + (options.waitMs ?? STALE_REMOTE_RUNNER_STOP_WAIT_MS);
        while (Date.now() < killDeadline && await runner.isAlive()) {
          await new Promise(done => setTimeout(done, options.pollMs ?? 500));
        }
        if (await runner.isAlive()) return "stop_failed";
      }
    }
    await input.onLog?.("stdout", `[paperclip-runner] Stopped the interrupted runner ${runner.pid} before restarting the bootstrap.\n`);
    return outcome;
  } catch (error) {
    await input.onLog?.("stderr", `[paperclip-runner] Could not stop the interrupted runner before restarting the bootstrap: ${
      error instanceof Error ? error.message : String(error)}\n`);
    return "stop_failed";
  }
}

/** Resolve and stop (or confirm absent) the exact remote runner identity before continuity archiving. */
async function stopRemoteRunnerForReplacement(input: {
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  root: string;
  durableIdentity: Record<string, unknown> | null;
  stagedRecovery: NativeStagedAttachmentRecovery | null;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<Awaited<ReturnType<typeof stopStaleRemoteRunnerBeforeBootstrap>>> {
  const target = input.runnerExecutionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) return "no_prior_runner";
  if (!target.sandboxLeaseAcquisition?.providerLeaseId) return "no_prior_runner";

  if (!input.stagedRecovery) {
    const latestIdentity = readRunnerdDurableIdentity(input.root) ?? input.durableIdentity;
    return stopStaleRemoteRunnerBeforeBootstrap({
      execution: input.execution,
      runnerExecutionTarget: target,
      identity: latestIdentity ?? {},
      onLog: input.onLog,
    });
  }

  let latestControlPlane: Record<string, unknown> | null;
  try {
    latestControlPlane = readSafeRunnerdControlPlaneState(input.root);
  } catch {
    return "stop_unproven";
  }

  const staged = input.stagedRecovery;
  const matchesIdentity = (candidate: Record<string, unknown> | null, expected: DurableRecoveryIdentity) =>
    candidate !== null && REMOTE_RUNNER_IDENTITY_FIELDS.every(
      field => typeof candidate[field] === "string" && candidate[field].length > 0 && candidate[field] === expected[field],
    );

  let runnerState: Record<string, unknown>;
  try {
    runnerState = await readRemoteRunnerState({
      runner: target.runner,
      stateDirectory: remoteRunnerStateDirectory(target.remoteCwd, staged.sourceIdentity.normalizedSessionId),
    });
  } catch {
    return "stop_unproven";
  }

  const warm = latestControlPlane
    ? inspectWarmRunTransition({
        controlPlaneState: latestControlPlane,
        runnerState,
        expectedNewIdentity: staged.targetIdentity,
        expectedRunnerVersion: staged.runnerVersion,
        expectedRunnerDigest: staged.runnerDigest,
      })
    : null;
  const hasWarmEvidence = (state: Record<string, unknown> | null) =>
    state !== null && (state.warmTransition != null || isWarmTransitionSchema(state));
  if (!warm && (hasWarmEvidence(latestControlPlane) || hasWarmEvidence(runnerState))) {
    return "stop_unproven";
  }

  const latestControlIdentity = latestControlPlane ? record(latestControlPlane.identity) : null;
  const activatedTarget =
    matchesIdentity(latestControlIdentity, staged.targetIdentity) &&
    (latestControlPlane?.stagedRunAttachment == null ||
      inspectStagedRunAttachment(latestControlPlane, staged.targetIdentity) !== null) &&
    matchesIdentity(runnerState, staged.targetIdentity)
      ? staged.targetIdentity
      : null;

  const verificationIdentity = warm?.runnerIdentity
    ?? activatedTarget
    ?? (matchesIdentity(runnerState, staged.protocolIdentity) ? staged.protocolIdentity : null);
  if (!verificationIdentity) return "stop_unproven";

  return stopStaleRemoteRunnerBeforeBootstrap({
    execution: input.execution,
    runnerExecutionTarget: target,
    identity: { ...verificationIdentity },
    runId: verificationIdentity.runId,
    onLog: input.onLog,
  });
}

/**
 * A refused reattachment whose Runner process is proven gone records whether
 * this run's controller journal proves that no turn command was ever issued.
 * The controller writes each turn command there before sending it, so only
 * that positive record (never an absence of run events) allows an automatic
 * relaunch that cannot repeat provider work.
 */
export function withRemoteRunnerTurnProof(error: unknown, root: string): unknown {
  const diagnostic = readRemoteRunnerRecoveryError(error);
  if (diagnostic?.stage !== "process_verification" || diagnostic.reason !== "process_not_running" ||
      !runnerdStateProvesNoRemoteTurnCommand(root)) return error;
  return attachRemoteRunnerRecoveryDiagnostic(error, { ...diagnostic, providerTurnIssued: false });
}

/** The remote controller record proves its runner was never sent a turn. */
export function runnerdStateProvesNoRemoteProviderTurn(root: string): boolean {
  try {
    return runnerdStateHasNoProviderTurn(readRunnerdControlPlaneState(root));
  } catch {
    return false;
  }
}

function runnerdStateProvesNoRemoteTurnCommand(root: string): boolean {
  try {
    return runnerdStateHasNoTurnCommand(readRunnerdControlPlaneState(root));
  } catch {
    return false;
  }
}

function runnerdStateProvesUnconnectedAuthority(
  root: string,
  expected: UnconnectedAuthorityIdentity,
): boolean {
  try {
    return runnerdStateIsUnconnectedAuthority(readRunnerdControlPlaneState(root), expected);
  } catch {
    return false;
  }
}

function unconnectedAuthorityIdentity(
  identity: Record<string, unknown>,
  runId: string,
  normalizedSessionId: string,
): UnconnectedAuthorityIdentity {
  return {
    runId,
    normalizedSessionId,
    runnerInstanceId: String(identity.runnerInstanceId ?? ""),
    environmentLeaseId: String(identity.environmentLeaseId ?? ""),
    turnId: String(identity.turnId ?? ""),
    itemId: String(identity.itemId ?? ""),
  };
}

function runnerdStateProvesUnconnectedBootstrap(root: string): boolean {
  try {
    return runnerdStateIsUnconnectedBootstrap(readRunnerdControlPlaneState(root));
  } catch {
    return false;
  }
}

export function isSafeNativeStateDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  const stats = lstatSync(path);
  return stats.isDirectory() && !stats.isSymbolicLink();
}

export type RunnerdDurableIdentity = Record<string, unknown> & {
  runId: string;
  normalizedSessionId: string;
  runnerInstanceId: string;
  environmentLeaseId: string;
};

function readRunnerdControllerAckedSourceSeq(root: string): number | null {
  const statePath = resolve(root, "control-plane", "control-plane-state.json");
  if (!isSafeNativeStateDirectory(root) || !existsSync(statePath)) return null;
  try {
    const acked = record(JSON.parse(readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
      "runner_durable_identity_too_large").toString("utf8"))).ackedSourceSeq;
    return typeof acked === "number" && Number.isSafeInteger(acked) && acked >= 0 ? acked : null;
  } catch {
    return null;
  }
}

export function readSafeRunnerdControlPlaneState(root: string): Record<string, unknown> | null {
  if (!isSafeNativeStateDirectory(root)) return null;
  const controlPlaneRoot = resolve(root, "control-plane");
  if (!isSafeNativeStateDirectory(controlPlaneRoot)) return null;
  if (!existsSync(resolve(controlPlaneRoot, "control-plane-state.json"))) return null;
  return readRunnerdControlPlaneState(root);
}

export function readRunnerdDurableIdentity(
  root: string,
  allowExternal = false,
): Record<string, unknown> | null {
  try {
    const state = readSafeRunnerdControlPlaneState(root);
    if (!state) return null;
    if (state.schema === "paperclip.runner.durable.control-plane-state.staged-attachment.v1") {
      const staged = inspectStagedRunAttachment(state);
      if (!staged) throw new Error("native_runner_staged_attachment_binding_mismatch");
      return { ...staged.sourceIdentity };
    }
    if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema)) &&
        !(allowExternal && state.schema === "paperclip.runner.external-control-plane-state.v1")) return null;
    return record(state.identity);
  } catch {
    return null;
  }
}

function readStagedRunnerdAttachment(root: string) {
  const path = resolve(root, "control-plane", "control-plane-state.json");
  if (!existsSync(path)) return null;
  let state: Record<string, unknown>;
  try {
    state = record(JSON.parse(readBoundedNativeFile(path, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
      "runner_durable_identity_too_large").toString("utf8")));
  } catch {
    // Detection must not preempt the existing forward-evidence fence or
    // unreadable legacy identity quarantine. Neither path admits this state.
    return null;
  }
  if (state.stagedRunAttachment === undefined &&
      state.schema !== "paperclip.runner.durable.control-plane-state.staged-attachment.v1") return null;
  const staged = inspectStagedRunAttachment(state);
  if (!staged) throw new Error("native_runner_staged_attachment_binding_mismatch");
  return staged;
}

/** A staged attachment has not published a target session. Re-establish its
 * exact source and target from private durable evidence before any remote RPC. */
export type NativePreparedExecutionAdmission = Readonly<{ admissionSha256: string; preparedSha256: string }>;

async function verifyStagedAttachmentRestart(input: {
  db: Db; execution: NativeExecutionInput; restartRecovery?: NativeRestartRecoveryClaim;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  toolRefreshOnResume?: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
}, expected?: NativeStagedAttachmentRecovery,
check: NativeStagedAttachmentCheck = "restart_proof"): Promise<NativeStagedAttachmentRecovery | null> {
  const root = scopedRunnerdStateRoot(input.execution);
  const localStage = readStagedRunnerdAttachment(root);
  const staged = expected ?? localStage;
  if (!staged) return null;
  const deny = (refusedBy: NativeStagedAttachmentRefusal[]): never => {
    throw nativeStagedAttachmentRefusal({ check, refusedBy });
  };
  const target = input.runnerExecutionTarget;
  const claimedRemote = input.restartRecovery?.kind === "reattach_remote_runner" &&
    input.restartRecovery.remote.kind !== "plugin_task" ? input.restartRecovery.remote : null;
  const sandboxTarget = target?.kind === "remote" && target.transport === "sandbox" && !target.runnerTask ? target : null;
  const targetRefusals: NativeStagedAttachmentRefusal[] = [];
  if (!claimedRemote) targetRefusals.push("restart_not_remote_reattach");
  if (!sandboxTarget) targetRefusals.push("target_not_sandbox_runner");
  else {
    if (sandboxTarget.sandboxLeaseAcquisition?.outcome === "replacement") targetRefusals.push("sandbox_replaced");
    if (claimedRemote && claimedRemote.providerLeaseId !== sandboxTarget.sandboxLeaseAcquisition?.providerLeaseId) {
      targetRefusals.push("provider_lease_changed");
    }
    if (claimedRemote && claimedRemote.remoteCwd !== sandboxTarget.remoteCwd) targetRefusals.push("remote_cwd_changed");
  }
  if (targetRefusals.length) return deny(targetRefusals);
  const [current] = await input.db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.execution.binding.runId), eq(heartbeatRuns.companyId, input.execution.binding.companyId),
    eq(heartbeatRuns.agentId, input.execution.binding.agentId), eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId)));
  const header = await loadNativeRunnerCheckpointHeader(input.db, input.execution.binding);
  const runRefusals: NativeStagedAttachmentRefusal[] = [];
  if (!current || current.status !== "running") runRefusals.push("run_not_running");
  if (!header) runRefusals.push("checkpoint_header_missing");
  if (!current || current.status !== "running" || !header) return deny(runRefusals);
  const persistedToolRefreshOnResume = record(current.runnerProfileJson).nativeToolRefreshOnResume === true;
  const toolRefreshOnResume =
    input.toolRefreshOnResume === undefined
      ? persistedToolRefreshOnResume
      : input.toolRefreshOnResume && persistedToolRefreshOnResume;
  const installableRoutinesEnabled =
    input.installableRoutinesEnabled ??
    (record(current.contextSnapshot).paperclipInstallableRoutinesEnabled === true);
  const codeModeEnabled =
    input.codeModeEnabled ??
    (record(current.contextSnapshot).paperclipCodeModeEnabled === true);
  const interactiveDecisionViewsEnabled =
    input.interactiveDecisionViewsEnabled ??
    (record(current.contextSnapshot).paperclipInteractiveDecisionViewsEnabled === true);
  const verified = await resolveNativeStagedAttachmentRecovery({ db: input.db, currentRun: current, header,
    expectedTarget: staged.targetIdentity,
    toolRefreshOnResume,
    codeModeEnabled,
    matchesExecution: (previous, execution, previousProfile, currentProfile) => matchesStagedAttachmentExecution(previous, execution, {
      toolRefreshOnResume,
      installableRoutinesEnabled,
      codeModeEnabled,
      interactiveDecisionViewsEnabled,
      recordedPreviousToolContractFingerprint: recordedToolContractFingerprintFromProfile(previousProfile),
      recordedCurrentToolContractFingerprint: lockedValidRemoteToolContractFingerprint(currentProfile, execution.provider.kind),
    }),
  });
  if (!verified) return deny(["recovery_unresolved"]);
  const executionSha256 = nativeSha256(input.execution);
  const proofRefusals: NativeStagedAttachmentRefusal[] = [];
  if (nativeSha256(verified.currentExecution) !== (input.preparedExecutionAdmission?.admissionSha256 ?? executionSha256)) {
    proofRefusals.push("admission_changed");
  }
  if (input.preparedExecutionAdmission && executionSha256 !== input.preparedExecutionAdmission.preparedSha256) {
    proofRefusals.push("preparation_changed");
  }
  if (verified.templateDigest !== staged.templateDigest) proofRefusals.push("template_changed");
  if (nativeSha256(verified.sourceIdentity) !== nativeSha256(staged.sourceIdentity)) proofRefusals.push("source_identity_changed");
  if (proofRefusals.length) return deny(proofRefusals);
  if (localStage && nativeSha256(readStagedRunnerdAttachment(root)) !== nativeSha256(localStage)) return deny(["local_stage_changed"]);
  return verified;
}

export function durableIdentityMatchesExecution(
  identity: Record<string, unknown> | null,
  execution: NativeExecutionInput,
): boolean {
  return Boolean(
    identity &&
    identity.runId === execution.binding.runId &&
    durableIdentityMatchesSession(identity, execution),
  );
}

export function durableIdentityMatchesSession(
  identity: Record<string, unknown> | null,
  execution: NativeExecutionInput,
): identity is RunnerdDurableIdentity {
  return Boolean(
    identity &&
    identity.normalizedSessionId === nativeSessionKey(execution) &&
    typeof identity.runId === "string" &&
    identity.runId.length > 0 &&
    typeof identity.runnerInstanceId === "string" &&
    identity.runnerInstanceId.length > 0 &&
    typeof identity.environmentLeaseId === "string" &&
    identity.environmentLeaseId.length > 0,
  );
}

/**
 * Pre-v2 state is migrated for an exact active run, or for a suspended prior
 * run whose persisted, validated execution input proves the same full native
 * session scope. Ambiguous company/session-only state can never be claimed by
 * another agent, workspace, or provider profile.
 */
function runnerdStateRoot(execution: NativeExecutionInput): string {
  const scoped = scopedRunnerdStateRoot(execution);
  if (existsSync(scoped)) {
    if (!isSafeNativeStateDirectory(scoped)) {
      throw new Error("runner_state_directory_unsafe");
    }
    return scoped;
  }
  if (antigravityUsesRunScopedState(execution)) return scoped;
  for (const legacy of [
    legacyCompanyRunnerdStateRoot(execution),
    legacyRunnerdStateRoot(execution),
  ]) {
    const migrated = migrateLegacyRunnerdStateRoot({
      legacy,
      scoped,
      execution,
    });
    if (migrated) return migrated;
  }
  return scoped;
}

function loadRunnerdDurableBinding(
  execution: NativeExecutionInput,
  transition?: VerifiedWarmTransitionBinding,
): {
  runnerInstanceId: string;
  environmentLeaseId: string;
} | null {
  if (transition) {
    if (
      readWarmTransitionSnapshot(runnerdStateRoot(execution))
        .stateFingerprint !== transition.stateFingerprint
    ) {
      throw new Error("native_runner_warm_transition_recovery_unproven");
    }
    return transition;
  }
  const identity = readRunnerdDurableIdentity(runnerdStateRoot(execution));
  // The run id is intentionally different during a continuation. Reuse only
  // the verified runner/lease binding from the same company-scoped durable
  // session root; rotateAuthorityEpoch then requires that exact binding
  // before it can archive the prior per-run authority.
  if (!durableIdentityMatchesSession(identity, execution)) return null;
  return {
    runnerInstanceId: identity.runnerInstanceId,
    environmentLeaseId: identity.environmentLeaseId,
  };
}

export function recordedToolContractFingerprintFromProfile(profile: unknown): string | undefined {
  const fingerprint = record(profile).nativeToolContractFingerprint;
  return typeof fingerprint === "string" && fingerprint.length > 0 ? fingerprint : undefined;
}

function lockedValidRemoteToolContractFingerprint(
  fingerprintOrProfile: unknown,
  providerKind: NativeExecutionInput["provider"]["kind"],
): string | undefined {
  return resolveValidLockedToolContractFingerprint({
    executionTargetKind: "remote",
    providerKind,
    lockedFingerprint:
      typeof fingerprintOrProfile === "string"
        ? fingerprintOrProfile
        : recordedToolContractFingerprintFromProfile(fingerprintOrProfile),
  });
}

export type NativeSessionConfigDigestOptions = {
  executionTargetKind: NativeToolExecutionTargetKind;
  legacyProjectlessRunId?: string;
  installableRoutinesEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
} & (
  | { recordedToolContractFingerprint: string; codeModeEnabled?: never }
  | { recordedToolContractFingerprint?: string; codeModeEnabled: boolean }
);

export function nativeSessionConfigDigest(
  execution: NativeExecutionInput,
  options: NativeSessionConfigDigestOptions,
): string {
  const { executionTargetKind, legacyProjectlessRunId, recordedToolContractFingerprint } = options;
  const installableRoutinesEnabled = options.installableRoutinesEnabled === true;
  const codeModeEnabled = options.codeModeEnabled === true;
  const interactiveDecisionViewsEnabled = options.interactiveDecisionViewsEnabled === true;
  const executionLocation = {
    executionKind: "local_process",
    // Use the same workspace identity as the durable session scope. For a
    // projectless task, executionWorkspaceId is a per-run placeholder, not a
    // workspace change. Real workspace/provider/policy changes still fence
    // retained processes and checkpoints through the rest of this digest.
    workspaceId:
      execution.binding.executionWorkspaceId === execution.binding.runId
        ? (legacyProjectlessRunId ?? nativeSessionWorkspaceScope(execution))
        : execution.binding.executionWorkspaceId,
    cwd: execution.workspace.cwd,
  };
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        companyId: execution.binding.companyId,
        ...(execution.binding.agentKeyId ? { agentKeyId: execution.binding.agentKeyId } : {}),
        normalizedSessionId: nativeSessionKey(execution),
        executionLocation,
        provider: execution.provider,
        driverKind: execution.session.driverKind,
        lifecyclePolicy: execution.session.lifecyclePolicy,
        ...("homeMode" in execution ? { homeMode: execution.homeMode } : {}),
        executionMode:
          "executionMode" in execution ? execution.executionMode : "default",
        runtimeContextDigest:
          "runtimeContext" in execution
            ? execution.runtimeContext.aggregateDigest
            : null,
        // Provider threads retain their tool declarations across resume. Bump
        // this revision whenever the server-authorized native tool surface
        // changes so an older thread is rotated instead of falsely resuming
        // without newly required tools.
        nativeToolContractFingerprint:
          recordedToolContractFingerprint ?? nativeToolContractFingerprintForTarget(
            executionTargetKind,
            execution.provider.kind,
            {
              codeModeEnabled,
              installableRoutinesEnabled,
              interactiveDecisionViewsEnabled,
              liveApps: usesLiveApps(execution),
            },
          ),
        runtimeContract: nativeRuntimeContractForProvider(execution.provider),
      }),
    )
    .digest("hex")}`;
}

export type RemoteWarmExecutionMatchOptions = {
  toolRefreshOnResume?: boolean;
  installableRoutinesEnabled?: boolean;
  previousInstallableRoutinesEnabled?: boolean;
  codeModeEnabled: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  recordedPreviousToolContractFingerprint?: string;
  recordedCurrentToolContractFingerprint?: string;
};


export { nativeProviderUsageLimitFromEvent };

export async function executePaperclipNativeSessionAttempt(
  input: Parameters<typeof executePaperclipNativeSession>[0],
  prepareAfterClaim?: () => Promise<Parameters<typeof executePaperclipNativeSession>[0]>,
  cleanupOnly = false,
  ownDiagnosticLease?: (lease: NativeDiagnosticLease) => void,
): Promise<AdapterExecutionResult> {
  const attemptDiagnosticLeases: NativeDiagnosticLease[] = [];
  const ownRunDiagnosticLease = ownDiagnosticLease;
  ownDiagnosticLease = lease => { attemptDiagnosticLeases.push(lease); ownRunDiagnosticLease?.(lease); };
  assertAntigravityExecutionAdmissible({
    execution: input.execution, useRunnerd: input.useRunnerd, backend: input.backend,
    restartRecovery: input.restartRecovery, remoteTarget: input.runnerExecutionTarget?.kind === "remote",
    pluginTask: input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox" && Boolean(input.runnerExecutionTarget.runnerTask),
  });
  if (input.execution.provider.kind === "acpx" && input.execution.provider.agent === "kimi"
    && QUALIFIED_ACPX_PROFILES.kimi.qualificationStatus === "pending") {
    const target = input.runnerExecutionTarget?.kind === "remote"
      ? { platform: "linux", architecture: "x64" } : { platform: process.platform, architecture: process.arch };
    if (!input.useRunnerd || input.backend || !resolveKimiCandidateAdmission({
      companyId: input.execution.binding.companyId, model: input.execution.provider.model, target,
    }, process.env)) throw new Error("paperclip_runner_kimi_candidate_ineligible: exact trusted target admission is required");
  }
  const restoredController = input.restartRecovery?.kind === "reattach_remote_runner"
    ? await restoreNativeRunnerCheckpoint(input.db, input.execution.binding, scopedRunnerdStateRoot(input.execution))
    : null;
  const stagedRestart = input.restartRecovery?.kind === "reattach_remote_runner"
    ? await verifyStagedAttachmentRestart(input) : null;
  const rawTimeController = createRunPreparationTiming(input.execution.binding.runId, "native.controller");
  let activeControllerTrace: NativeRunTrace | null = null;
  let lastFastPathOutcome: { hit: boolean; missReason?: string } | null = null;
  const pendingControllerSpans: Array<{
    name: string;
    parentName: string;
    startedAtMs: number;
    endedAtMs: number;
    outcome?: "ok" | "failed";
    attributes?: Record<string, string | number | boolean>;
  }> = [];
  const recordControllerSpan = (
    phase: Parameters<typeof rawTimeController>[0],
    parentName: string,
    startedAtMs: number,
    endedAtMs: number,
    outcome: "ok" | "failed",
    attributes?: Record<string, string | number | boolean>,
  ) => {
    // Keep pre-trace and post-trace controller timings visible in run.performance.span
    // without blocking execution (deferRunLog writes run-log rows asynchronously).
    if (phase === "span_persistence") return;
    const span = {
      name: `native.controller.${phase}`,
      parentName,
      startedAtMs,
      endedAtMs,
      ...(outcome === "failed" ? { outcome: "failed" as const } : {}),
      ...(attributes ? { attributes } : {}),
    };
    if (activeControllerTrace) {
      void activeControllerTrace.record(span, { deferRunLog: true }).catch(() => undefined);
    } else if (pendingControllerSpans.length < 32) {
      pendingControllerSpans.push(span);
    }
  };
  const createScopedControllerTiming = (parentName: string): typeof rawTimeController =>
    async (phase, work) => {
      if (phase === "span_persistence") return rawTimeController(phase, work);
      const spanName = `native.controller.${phase}`;
      const startedAtMs = Date.now();
      const scope = activeControllerTrace?.start(spanName, { parentName, startedAtMs }) ?? null;
      let outcome: "ok" | "failed" = "failed";
      let attributes: Record<string, string | number | boolean> | undefined;
      try {
        const result = await rawTimeController(phase, work);
        outcome = "ok";
        if (phase === "assigned_mcp" && result && typeof result === "object" && "cacheMeta" in result) {
          const meta = (
            result as {
              cacheMeta?: {
                cacheHit: boolean;
                missReason?: string;
                lastInvalidatedBy?: string;
                lastInvalidatedAgoMs?: number;
                digestEntriesForCompany?: number;
              };
            }
          ).cacheMeta;
          if (meta) {
            attributes = {
              cacheHit: meta.cacheHit,
              ...(meta.missReason ? { missReason: meta.missReason } : {}),
              ...(meta.lastInvalidatedBy ? { lastInvalidatedBy: meta.lastInvalidatedBy } : {}),
              ...(meta.lastInvalidatedAgoMs !== undefined ? { lastInvalidatedAgoMs: meta.lastInvalidatedAgoMs } : {}),
              ...(meta.digestEntriesForCompany !== undefined
                ? { digestEntriesForCompany: meta.digestEntriesForCompany }
                : {}),
            };
          }
        } else if (phase === "backend_setup" && lastFastPathOutcome) {
          attributes = {
            fastPathHit: lastFastPathOutcome.hit,
            ...(lastFastPathOutcome.missReason ? { fastPathMissReason: lastFastPathOutcome.missReason } : {}),
          };
        }
        return result;
      } finally {
        const endedAtMs = Date.now();
        if (scope && activeControllerTrace) {
          void activeControllerTrace.end(scope, { endedAtMs, outcome, ...(attributes ? { attributes } : {}), deferRunLog: true }).catch(() => undefined);
        } else {
          recordControllerSpan(phase, parentName, startedAtMs, endedAtMs, outcome, attributes);
        }
      }
    };
  const timeController = createScopedControllerTiming("task.prepare");
  const backendTimeController = createScopedControllerTiming("native.controller.backend_setup");
  const target = input.runnerExecutionTarget;
  const portableTarget = target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask ? target : undefined;
  const companyId = input.execution.binding.companyId;
  const portablePreparationLeaseId = input.restartRecovery?.kind === "bootstrap_incomplete"
    ? input.restartRecovery.portablePreparationLeaseId : undefined;
  const targetLease = portableTarget?.leaseId ? (await input.db.select({
    provider: environmentLeases.provider,
    metadata: environmentLeases.metadata, providerLeaseId: environmentLeases.providerLeaseId,
    ...(portablePreparationLeaseId ? { unlaunchedPortable: unlaunchedPortableTaskLease() } : {}),
  }).from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId), eq(environmentLeases.id, portableTarget.leaseId))))[0] : undefined;
  if (portablePreparationLeaseId && (portableTarget?.leaseId !== portablePreparationLeaseId || targetLease?.unlaunchedPortable !== true)) {
    throw remoteRecoveryLeaseMismatch("runner_verification", "plugin_task");
  }
  const replayPortablePreparation = portablePreparationLeaseId !== undefined;
  const canRecoverWarmOwner = !input.restartRecovery || replayPortablePreparation;
  let otherSandboxPredecessorEnded = false;
  if (canRecoverWarmOwner && input.useRunnerd && input.runnerExecutionTarget?.kind === "remote"
    && input.execution.session.lifecyclePolicy.mode === "warm") {
    const prior = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
    if (prior && !prior.released && isDifferentSandboxTarget(prior, input.runnerExecutionTarget)) {
      otherSandboxPredecessorEnded = await priorRemoteSandboxLeasesEnded(input.db, {
        companyId: input.execution.binding.companyId,
        runId: prior.runId,
        currentProviderLeaseId: sandboxProviderLeaseId(input.runnerExecutionTarget) ?? undefined,
      });
    }
  }
  if (input.useRunnerd) {
    try {
      await timeController("warm_restore", () => restoreWarmRunnerdController(
        replayPortablePreparation
          ? { ...input, restartRecovery: undefined, ignoreWarmOwner: otherSandboxPredecessorEnded }
          : { ...input, ignoreWarmOwner: otherSandboxPredecessorEnded }));
    } catch (error) {
      await settlePreExecutionTerminalFailure(
        input.db,
        input.execution,
        input.leaseOwner ?? input.restartRecovery?.leaseOwner,
        error,
      );
      throw error;
    }
  }
  const identityRedactor = createAgentIdentityRedactor(input.runnerEnvironment?.PAPERCLIP_AGENT_PRIVATE_KEY);
  const outputRedactor = createAgentIdentityRedactor(input.runnerEnvironment?.PAPERCLIP_AGENT_PRIVATE_KEY, input.outputSecrets);
  const redactIdentityText = (text: string) => redactSensitiveText(
    identityRedactor.chunk("diagnostic", text) + identityRedactor.finish("diagnostic"),
  );
  const redactOutputText = (text: string) => redactSensitiveText(
    outputRedactor.chunk("diagnostic", text) + outputRedactor.finish("diagnostic"),
  );
  if (
    input.execution.provider.kind !== "cursor_cloud" &&
    input.execution.provider.kind !== "codex" &&
    input.execution.provider.kind !== "opencode" &&
    input.execution.provider.kind !== "claude_managed" &&
    input.execution.provider.kind !== "aws_agentcore" &&
    input.execution.provider.kind !== "azure_foundry" &&
    input.execution.provider.kind !== "acpx" &&
    input.execution.schema !== "paperclip.native-execution-input.v6" &&
    input.execution.schema !== "paperclip.native-execution-input.v8"
  ) {
    throw new Error("paperclip_runner_provider_unsupported");
  }
  if (
    input.execution.provider.kind === "acpx" &&
    ["copilot"].includes(input.execution.provider.agent) &&
    !resolveAcpxQualification(input.execution.provider, process.env)
  ) {
    throw new Error(
      "paperclip_runner_provider_unsupported: ACPX candidate requires exact host qualification authorization",
    );
  }
  const preparationSpans = input.preparationSpans ?? [];
  const preparationStarts = nativeRunPreparationStarts(
    preparationSpans,
    Date.now(),
  );
  const traceRunId = input.execution.binding.runId;
  const flushRecovery = () => {
    if (nativeRunRecoveryFlushers.get(traceRunId) === flushRecovery) nativeRunRecoveryFlushers.delete(traceRunId);
    trace.flushRestartRecovery();
  };
  const trace = createNativeRunTrace({
    runId: traceRunId,
    startedAtMs: preparationStarts.runStartedAtMs,
    onEvent: input.onEvent,
    onEventBatch: input.onEventBatch,
    onFinish: () => {
      if (nativeRunRecoveryFlushers.get(traceRunId) === flushRecovery) nativeRunRecoveryFlushers.delete(traceRunId);
      if (input.execution.provider.kind === "azure_foundry") {
        revokeFoundryRunMcpTokensForRun(traceRunId);
      }
    },
    budget: {
      adapter: speedBudgetAdapter(input.execution.provider),
      environment: !input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local" ? "local" : "remote",
      restartRecovery: Boolean(input.restartRecovery),
    },
  });
  nativeRunRecoveryFlushers.set(traceRunId, flushRecovery);
  await emitStartupReuse(input.onEvent, "environment", environmentStartupReuse(input.runnerExecutionTarget,
    { reattachedRetainedLease: input.restartRecovery?.kind === "reattach_remote_runner" }));
  if (!input.runnerExecutionTarget || input.runnerExecutionTarget.kind === "local") {
    await emitStartupReuse(input.onEvent, "workspace", { state: "not_applicable", reason: "not_applicable" });
  }
  const toolTrace = createNativeToolTrace(trace, Date.now, {
    classifyOperation: nativeToolTelemetryOperation, logger,
    runId: traceRunId, companyId: input.execution.binding.companyId,
  });
  const taskPrepareScope = trace.start("task.prepare", {
    parentName: "task.provider_session",
    startedAtMs: preparationStarts.preparationStartedAtMs,
  });
  const environmentSpans = preparationSpans.filter(
    (span) =>
      span.name === "environment.acquire" ||
      span.name === "environment.workspace.realize",
  );
  const environmentStartedAtMs = environmentSpans.reduce(
    (earliest, span) => Math.min(earliest, span.startedAtMs),
    Date.now(),
  );
  const environmentEndedAtMs = environmentSpans.reduce(
    (latest, span) => Math.max(latest, span.endedAtMs),
    environmentStartedAtMs,
  );
  const environmentScope =
    environmentSpans.length > 0
      ? trace.start("environment.startup", {
          parentName: "task.prepare",
          startedAtMs: environmentStartedAtMs,
        })
      : null;
  // The spans are recorded now; their run-log rows are written in the
  // background so the provider start does not wait for one insert per span.
  activeControllerTrace = trace;
  await timeController("span_persistence", async () => {
    for (const span of preparationSpans) {
      const rootMilestone = isNativeRunRootHistoricalSpan(span.name);
      await trace.record({
        ...span,
        parentName: rootMilestone
          ? "task.provider_session"
          : environmentSpans.includes(span)
            ? "environment.startup"
            : "task.prepare",
      }, { deferRunLog: true });
    }
    if (environmentScope) {
      await trace.end(environmentScope, { endedAtMs: environmentEndedAtMs, deferRunLog: true });
    }
    for (const span of pendingControllerSpans.splice(0)) {
      await trace.record(span, { deferRunLog: true });
    }
  });
  let retainedTransition: VerifiedWarmTransitionBinding | undefined;
  let remoteWarmRecovery: RemoteWarmSessionRecovery | undefined;
  let pluginTaskDescription: PluginTaskDescription | undefined;
  let portableSource: Awaited<ReturnType<typeof readyPortableTaskSource>>;
  if (portableTarget?.runnerTask && portableTarget.leaseId) {
    if (input.pluginTaskDescription && input.pluginTaskDescription.taskId === targetLease?.providerLeaseId) {
      pluginTaskDescription = input.pluginTaskDescription;
    }
    if (targetLease?.metadata?.portableTaskPreviousLeaseId || targetLease?.metadata?.portableTaskPredecessor) {
      const description = targetLease.metadata.portableTaskOwnershipReady === true && pluginTaskDescription
        ? pluginTaskDescription : environmentTaskResultSchema.parse(await portableTarget.runnerTask({ kind: "describe" }));
      if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
      pluginTaskDescription = description;
      portableSource = await readyPortableTaskSource(input.db, companyId, portableTarget.leaseId,
        readRunnerdDurableIdentity(scopedRunnerdStateRoot(input.execution)), {
          attachedRunId: input.execution.binding.runId,
          selectedSessionId: nativeSessionKey(input.execution),
          accountIdentity: input.managedAiAccountIdentity ?? input.managedAiCredentialIdentity,
        });
    }
  }
  const cachedReleasedOwner = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
  if (cachedReleasedOwner?.released) {
    // A task kept warm may continue one turn at a time; its saved source must be back before the owner is let go.
    await restorePerTurnRunnerdController(input);
    const identity = readRunnerdDurableIdentity(scopedRunnerdStateRoot(input.execution));
    const durable = portableSource ? undefined : releasedDurableIdentity(identity);
    const target = input.runnerExecutionTarget;
    const source = portableSource ?? (durable && cachedReleasedOwner.pluginTaskId
      ? { taskId: cachedReleasedOwner.pluginTaskId, identity: durable } : undefined);
    const replacementOutcome = target?.kind === "remote" && target.transport === "sandbox"
      && (target.sandboxLeaseAcquisition?.outcome === "created"
        || (cachedReleasedOwner.retirementUnproven && target.sandboxLeaseAcquisition?.outcome === "replacement"));
    if (source && target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId
      && (portableSource || replacementOutcome)
      && source.taskId !== target.sandboxLeaseAcquisition?.providerLeaseId) {
      const ownInstructionPreparation = cachedReleasedOwner.instructionPreparationRunId === input.execution.binding.runId
        && input.instructionWorkingCopy?.runId === input.execution.binding.runId;
      if ((cachedReleasedOwner.busy && !ownInstructionPreparation)
        || cachedReleasedOwner.preparingRunId && cachedReleasedOwner.preparingRunId !== input.execution.binding.runId
        || cachedReleasedOwner.instructionPreparationRunId && !ownInstructionPreparation
        || (cachedReleasedOwner.closeOnReleaseReason && !cachedReleasedOwner.retirementUnproven)) throw new Error("native_session_supervisor_busy");
      if (source.taskId !== cachedReleasedOwner.pluginTaskId || cachedReleasedOwner.runId !== identity?.runId) {
        throw new Error("native_session_released_owner_scope_mismatch");
      }
      const wasBusy = cachedReleasedOwner.busy;
      cachedReleasedOwner.busy = true;
      try {
        // Ordinary replacement still needs a stop receipt for the old task.
        const resumeFrom = portableSource?.taskId ?? await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
          leaseId: target.leaseId, priorIdentity: source.identity, inspectCheckpoint: true });
        if (resumeFrom !== source.taskId) throw new Error("native_session_released_owner_scope_mismatch");
        try {
          await detachReleasedWarmNativeSession(cachedReleasedOwner);
        } catch (error) {
          cachedReleasedOwner.retirementUnproven = undefined;
          cachedReleasedOwner.closeOnReleaseReason = "released Runner local detach is unconfirmed";
          throw error;
        }
        forgetWarmNativeSession(nativeSessionScopeKey(input.execution), cachedReleasedOwner);
      } finally { cachedReleasedOwner.busy = wasBusy; }
    } else releasedWarmSource(input, cachedReleasedOwner.pluginTaskId ?? null);
  }
  let pluginCheckpointUnavailableConfirmed = false;
  let pluginCheckpointRecoveryAttempted = false;
  let pluginCheckpointSettlementVerified = false;
  let priorOwnerRetired = false;
  let replacedPluginTaskPriorId: string | undefined;
  if (input.useRunnerd && canRecoverWarmOwner && !input.backend &&
      input.runnerExecutionTarget?.kind === "remote" &&
      input.execution.session.lifecyclePolicy.mode === "warm" &&
      !idleWarmNativeSessionOwnerRunId({ ...input, ignoreWarmOwner: otherSandboxPredecessorEnded })) {
    const root = scopedRunnerdStateRoot(input.execution);
    const identity = readRunnerdDurableIdentity(root);
    const taskTarget = input.runnerExecutionTarget;
    if (taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId &&
        durableIdentityMatchesSession(identity,input.execution) && identity.runId !== input.execution.binding.runId) {
      const preDescribeLeaseOutcome = taskTarget.sandboxLeaseAcquisition?.outcome;
      const preDescribeTaskId = taskTarget.sandboxLeaseAcquisition?.providerLeaseId;
      // Inspection can replace a stopped retained task before deciding between adoption and checkpoint recovery.
      if (!pluginTaskDescription || pluginTaskDescription.taskId !== taskTarget.sandboxLeaseAcquisition?.providerLeaseId) {
        const description = environmentTaskResultSchema.parse(await taskTarget.runnerTask({ kind: "describe" }));
        if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
        pluginTaskDescription = description;
      }
      if (
        !portableSource &&
        preDescribeLeaseOutcome === "resumed" &&
        preDescribeTaskId &&
        pluginTaskDescription.taskId !== preDescribeTaskId
      ) {
        replacedPluginTaskPriorId = preDescribeTaskId;
      }
      if (taskTarget.sandboxLeaseAcquisition?.outcome !== "resumed" && !portableSource) {
        pluginCheckpointRecoveryAttempted = true;
        const recovered = await recoverPluginRunnerCheckpoint({
          ...input,
          pluginTaskDescribed: true,
          onCheckpointVerified: () => { pluginCheckpointSettlementVerified = true; },
        }, root);
        if (recovered?.checkpointUnavailable) pluginCheckpointUnavailableConfirmed = true;
        if (recovered?.quarantinedOwnerRetired) priorOwnerRetired = true;
      }
    }
    if (durableIdentityMatchesSession(identity, input.execution) && identity.runId !== input.execution.binding.runId) {
      if (readPluginRunnerReceiptRunId(root) === input.execution.binding.runId) {
        const [finalization] = await input.db.select({ recoveryHistory: nativeRunFinalizations.recoveryHistory })
          .from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, input.execution.binding.runId));
        throw new Error(describeOwnFailedAttachment(finalization?.recoveryHistory));
      }
      await waitForLiveWarmSessionOwner({ db: input.db, execution: input.execution, priorRunId: identity.runId,
        checkpointedAt: async () => {
          const backup = await verifyNativeHarnessBackupStreamed({ root, execution: input.execution, runnerInstanceId: identity.runnerInstanceId });
          return backup && runnerdAuthorityLifecycle(backup.root, identity) === "suspended" ? new Date(backup.manifest.completedAt) : null;
        } });
      await logPostTerminalEvents(root, input.onLog);
    }
    const resumedOtherSandbox = !portableSource
      && taskTarget.transport === "sandbox"
      && taskTarget.sandboxLeaseAcquisition?.outcome === "resumed"
      && Boolean(taskTarget.sandboxLeaseAcquisition.providerLeaseId)
      && durableIdentityMatchesSession(identity, input.execution)
      && identity.runId !== input.execution.binding.runId
      && await priorRemoteSandboxLeasesExcludeCurrent(input.db, {
        companyId: input.execution.binding.companyId,
        runId: identity.runId,
        currentProviderLeaseId: taskTarget.sandboxLeaseAcquisition.providerLeaseId,
      });
    if (durableIdentityMatchesSession(identity, input.execution) && identity.runId !== input.execution.binding.runId &&
        !resumedOtherSandbox &&
        runnerdAuthorityLifecycleWithVerifiedBackup({ root, identity, execution: input.execution, allowVerifiedBackup: true }) !== "suspended") {
      remoteWarmRecovery = await inspectRemoteWarmSessionRecovery({
        db: input.db, execution: input.execution, target: input.runnerExecutionTarget, identity,
        portableSourceTaskId: portableSource?.taskId,
        readControlState: () => record(JSON.parse(readBoundedNativeFile(
          resolve(root, "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
          "runner_durable_identity_too_large").toString("utf8"))),
        matchesExecution: (previous, previousProfile) => matchesRemoteWarmExecution(
          previous,
          input.execution,
          {
            toolRefreshOnResume: input.toolRefreshOnResume,
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
            recordedPreviousToolContractFingerprint: recordedToolContractFingerprintFromProfile(previousProfile),
          },
        ),
        loadCheckpoint: (previous, previousProfile) => loadWarmNativeCheckpoint(
          previous,
          nativeSessionConfigDigest(previous, {
            executionTargetKind: "remote",
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
            recordedToolContractFingerprint: recordedToolContractFingerprintFromProfile(previousProfile),
          }),
          {
            executionTargetKind: "remote",
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
          },
        ),
        // After a controller restart we no longer have the prior reservations to
        // prove a live catalog match. Resume the checkpoint with fresh definitions.
        canReuseProcess: (previous, previousProfile) => !usesLiveApps(input.execution) && !portableSource && !needsCoreGitHubAccess(input) &&
          nativeSessionConfigDigest(previous, {
            executionTargetKind: "remote",
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
            recordedToolContractFingerprint: recordedToolContractFingerprintFromProfile(previousProfile),
          }) === nativeSessionConfigDigest(input.execution, {
            executionTargetKind: "remote",
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
          }) && canReuseNativeProcess(input,
          record(JSON.parse(readBoundedNativeFile(nativeSessionCheckpointPath(previous),
            NATIVE_WARM_CHECKPOINT_MAX_BYTES, "native_session_supervisor_checkpoint_too_large").toString("utf8"))).processConfigDigest),
      }) ?? undefined;
      if (remoteWarmRecovery) {
        const releasedSource = portableSource?.identity
          ?? (pluginTaskDescription?.releaseResumeVersion === 1
            && runnerProviderSupportsHostParking({
              provider: input.execution.provider,
              driverKind: input.execution.session.driverKind,
            })
            ? releasedDurableIdentity(identity)
            : undefined);
        remoteWarmRecovery.releasedSource = releasedSource;
        if (releasedSource) {
          const header = await loadNativeRunnerCheckpointHeader(input.db, remoteWarmRecovery.previousExecution.binding).catch((error: unknown) => {
            if (error instanceof Error && error.message === "native_runner_checkpoint_retired") return null;
            throw error;
          });
          remoteWarmRecovery.releasedSourceRunner = header ? inspectDurablePrpCheckpointRunner(header) ?? undefined : undefined;
        }
      }
    }
  }
  if (input.useRunnerd) {
    let migration: Awaited<ReturnType<typeof migrateRunnerdStateRootForExecution>>;
    try {
      migration = await timeController("state_migration", () => migrateRunnerdStateRootForExecution({
        db: input.db,
        execution: input.execution,
        preparedExecutionAdmission: input.preparedExecutionAdmission,
        allowVerifiedBackup: input.runnerExecutionTarget?.kind === "remote",
        retainedWarmOwnerRunId: idleWarmNativeSessionOwnerRunId({ ...input, ignoreWarmOwner: otherSandboxPredecessorEnded }) ?? remoteWarmRecovery?.identity.runId,
        allowLocalRecovery: input.runnerExecutionTarget?.kind !== "remote",
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        onLog: input.onLog,
        restartRecovery: input.restartRecovery,
        runnerExecutionTarget: input.runnerExecutionTarget,
        bootstrapRetryLeaseOwner: input.leaseOwner,
        pluginCheckpointUnavailableConfirmed,
        skipWarmRestore: true,
        pluginCheckpointRecoveryAttempted,
        pluginTaskDescribed: pluginTaskDescription !== undefined,
        onPluginTaskDescribed: description => { pluginTaskDescription = description; },
      }));
    } catch (error) {
      await settlePreExecutionTerminalFailure(
        input.db,
        input.execution,
        input.leaseOwner ?? input.restartRecovery?.leaseOwner,
        error,
      );
      throw error;
    }
    retainedTransition = migration.binding;
    priorOwnerRetired = priorOwnerRetired || migration.priorOwnerRetired;
  }
  let durableRunnerBinding = input.useRunnerd
    ? loadRunnerdDurableBinding(input.execution, retainedTransition)
    : null;
  let effectiveRunnerInstanceId =
    durableRunnerBinding?.runnerInstanceId ?? input.runnerInstanceId;
  const leaseOwner =
    input.leaseOwner ?? `${effectiveRunnerInstanceId}:${randomUUID()}`;
  const controller = await currentNativeControllerIdentity();
  const controllerHostHash = (await currentControllerProcess()).hostHash;
  const executionLeaseTtlMs = input.runnerExecutionTarget?.kind === "remote"
    ? REMOTE_CONTROLLER_LEASE_MS : NATIVE_SESSION_EXECUTION_LEASE_TTL_MS;
  let attempt: number;
  let claimedStopCleanup = false;
  let controllerGeneration = 0;
  let toolCatalogMode: NativeToolCatalogStartup["mode"] = "initial";
  const providerPackAdmissionEpoch = randomUUID();
  let providerPackAdmissionSource: NativeProviderPackAdmissionSource | undefined;
  let confirmedLeaseDeadline = 0;
  let claimedStartupContext: NativeExecutionContext | undefined;
  let freshClaimAttempt: number | undefined;
  let scheduledResumeContinuation = false;
  const startupContextBeforeClaim = nativeSessionStartups.get(input.execution.binding.runId)?.executionContext;
  try {
    attempt = await trace.measure(
      "native.coordinator.claim",
      () =>
        // The claim locks the coordinator, then the run row. A writer holding
        // those rows in the other order can deadlock it (40P01); a lock wait
        // can also time out (55P03). Either rolls the claim back whole and it
        // starts no provider work, so a fresh attempt re-reads and re-proves
        // everything. Without it the run failed before its first turn and the
        // task needed reconciliation.
        retryTransientLockContention(() => input.db.transaction(async (tx) => {
          // A rolled-back attempt may have opened a startup context; drop it.
          if (claimedStartupContext) {
            claimedStartupContext.finish();
            claimedStartupContext = undefined;
            const startup = nativeSessionStartups.get(input.execution.binding.runId);
            if (startup) startup.executionContext = startupContextBeforeClaim;
          }
          const [coordinator, boundRun] = await Promise.all([
            tx
              .select()
              .from(nativeRunFinalizations)
              .where(
                and(
                  eq(nativeRunFinalizations.runId, input.execution.binding.runId),
                  eq(
                    nativeRunFinalizations.companyId,
                    input.execution.binding.companyId,
                  ),
                  eq(
                    nativeRunFinalizations.issueId,
                    input.execution.binding.issueId,
                  ),
                ),
              )
              .for("update")
              .limit(1)
              .then((rows) => rows[0] ?? null),
            tx
              .select({
                retryOfRunId: heartbeatRuns.retryOfRunId,
                scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
                agentId: heartbeatRuns.agentId,
                companyId: heartbeatRuns.companyId,
                nativeIssueId: heartbeatRuns.nativeIssueId,
                resultJson: heartbeatRuns.resultJson,
                runtimeMode: heartbeatRuns.runtimeMode,
                status: heartbeatRuns.status,
                runnerProfileJson: heartbeatRuns.runnerProfileJson,
              })
              .from(heartbeatRuns)
              .where(eq(heartbeatRuns.id, input.execution.binding.runId))
              .for("update")
              .limit(1)
              .then((rows) => rows[0] ?? null),
          ]);
          if (!coordinator)
            throw new Error("native_finalization_coordinator_missing");
          // A durable result means provider execution already completed. The
          // recovery/finalization path must reconcile it; never reacquire a
          // provider session and execute the turn a second time.
          if (coordinator.resultId)
            throw new NativeResultPendingFinalizationError();
          if (
            !boundRun ||
            boundRun.runtimeMode !== "native" ||
            boundRun.companyId !== input.execution.binding.companyId ||
            boundRun.agentId !== input.execution.binding.agentId ||
            boundRun.nativeIssueId !== input.execution.binding.issueId
          ) {
            throw new Error("native_execution_binding_changed");
          }
          // A cancellation can win after heartbeat dispatch admission but
          // before this claim. Never revive a terminal run or a settled startup.
          const stopRecovery = input.restartRecovery?.kind === "reattach_remote_runner"
            && await readClaimedNativeStopRecovery(tx as unknown as Db, { ...boundRun, id: input.execution.binding.runId }, leaseOwner);
          if ((cleanupOnly && !stopRecovery) || boundRun.status !== "running" || (boundRun.resultJson?.startupCancellation && !stopRecovery) ||
              coordinator.phase === "terminal_failure") {
            throw new NativeCancellationPendingRecoveryError();
          }
          const cancellationIntent = record(
            record(boundRun.resultJson).nativeCancellation,
          );
          if (
            cancellationIntent.scope === "run" &&
            (cancellationIntent.dispatchState === "pending" ||
              cancellationIntent.dispatchState === "acknowledged")
          ) {
            const intentMatchesBinding =
              cancellationIntent.schema ===
                "paperclip.native-cancellation.v1" &&
              cancellationIntent.companyId ===
                input.execution.binding.companyId &&
              cancellationIntent.runId === input.execution.binding.runId &&
              cancellationIntent.issueId === input.execution.binding.issueId;
            if (!intentMatchesBinding)
              throw new Error("native_cancellation_intent_conflict");
            // A pending Stop must be able to reattach its already-admitted
            // remote execution for cleanup. The recovery claim is fenced below;
            // onSession dispatches this durable Stop before any turn submission.
            // Fresh execution, dead-runner resume and acknowledged Stops remain
            // fenced: none authorize launching another provider turn.
            if (input.restartRecovery?.kind !== "reattach_remote_runner"
              || cancellationIntent.dispatchState !== "pending" || !stopRecovery) {
              throw new NativeCancellationPendingRecoveryError();
            }
          }
          if (["committed", "applied"].includes(coordinator.phase))
            throw new Error("native_run_already_committed");
          if (
            coordinator.leaseOwner &&
            coordinator.leaseOwner !== leaseOwner
          )
            throw new NativeControllerDetachedForRestartError();
          const recovering = input.restartRecovery;
          if (
            recovering &&
            (recovering.runId !== coordinator.runId ||
              recovering.leaseOwner !== leaseOwner ||
              coordinator.leaseOwner !== leaseOwner ||
              coordinator.controllerBootId !== controller.bootId ||
              coordinator.controllerPid !== controller.pid ||
              coordinator.controllerGeneration !==
                recovering.controllerGeneration)
          ) {
            throw new Error("native_restart_recovery_claim_changed");
          }
          let incidentAttempts = coordinator.attempt;
          if (
            boundRun.retryOfRunId &&
            boundRun.scheduledRetryReason === "native_safe_replacement"
          ) {
            const [predecessor] = await tx
              .select()
              .from(nativeRunFinalizations)
              .where(
                and(
                  eq(nativeRunFinalizations.runId, boundRun.retryOfRunId),
                  eq(
                    nativeRunFinalizations.companyId,
                    input.execution.binding.companyId,
                  ),
                  eq(
                    nativeRunFinalizations.issueId,
                    input.execution.binding.issueId,
                  ),
                ),
              );
            if (
              !predecessor ||
              predecessor.failureDetail?.successorRunId !==
                input.execution.binding.runId ||
              predecessor.phase !== "terminal_failure"
            )
              throw new Error("native_replacement_lineage_invalid");
            incidentAttempts = Math.max(incidentAttempts, predecessor.attempt);
          }
          const nextAttempt = nextNativeProviderAttempt(
            incidentAttempts,
            recovering?.kind,
            !recovering || !("chargesProviderAttempt" in recovering) || recovering.chargesProviderAttempt !== false,
          );
          if (nextAttempt > nativeAdmittedProviderAttemptLimit(recovering))
            throw new Error("native_session_retry_exhausted");
          const scheduledResumeDecision = await scheduledResumeContinuationAllowed(tx as unknown as Db, {
            companyId: input.execution.binding.companyId,
            runId: input.execution.binding.runId,
            restartRecovery: Boolean(recovering),
            targetKind: input.runnerExecutionTarget?.kind === "remote" ? "remote" : "local",
            coordinatorPhase: coordinator.phase,
            failureDetail: coordinator.failureDetail,
            resumeClaim: Array.isArray(coordinator.recoveryHistory)
              ? (coordinator.recoveryHistory.at(-1) as Record<string, unknown> | undefined) ?? null : null,
            controllerBootId: controller.bootId,
            admittedAttempt: nextAttempt,
          });
          scheduledResumeContinuation = scheduledResumeDecision.allowed;
          if (!scheduledResumeDecision.allowed && coordinator.phase === "retryable_failure"
              && record(coordinator.failureDetail).recoveryMode === "exact_checkpoint_resume")
            logger.warn({ runId: input.execution.binding.runId, attempt: nextAttempt, reason: scheduledResumeDecision.reason },
              "scheduled same-run resume will not continue the interrupted provider turn");
          const nextControllerGeneration = recovering
            ? recovering.controllerGeneration
            : coordinator.controllerBootId === controller.bootId
              ? Math.max(1, coordinator.controllerGeneration)
              : coordinator.controllerGeneration + 1;
          const target = input.runnerExecutionTarget;
          const retained = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
          const hasRetainedIdleOwner = Boolean(
            retained?.pluginTaskId &&
            idleWarmNativeSessionOwnerRunId({ ...input, ignoreWarmOwner: otherSandboxPredecessorEnded }) !== undefined,
          );
          if (canRecoverWarmOwner && target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId &&
              (hasRetainedIdleOwner || remoteWarmRecovery?.releasedSource) &&
              supportsWarmSandboxExecutionContext(input.execution.provider)) {
            const releasedResume = Boolean(remoteWarmRecovery?.releasedSource || (hasRetainedIdleOwner && retained?.released));
            claimedStartupContext = new NativeExecutionContext(
              input.execution,
              Math.min(executionLeaseTtlMs, warmSandboxExecutionContextTimeoutMs(input.execution, releasedResume)),
            );
            nativeSessionStartups.get(input.execution.binding.runId)!.executionContext = claimedStartupContext;
          }
          const leaseNow = new Date();
          confirmedLeaseDeadline = performance.now() + executionLeaseTtlMs;
          currentControllerProcessStamp();
          const nextToolCatalogMode = !stopRecovery
            ? nativeToolCatalogFallbackMode(boundRun.runnerProfileJson, coordinator.runId)
            : toolCatalogMode;
          const providerPackAdmission = prepareNativeProviderPackAdmission(coordinator.runId, boundRun.runnerProfileJson, providerPackAdmissionEpoch);
          const [claimed] = await Promise.all([
            tx
              .update(nativeRunFinalizations)
              .set({
                phase: "observed",
                attempt: nextAttempt,
                leaseOwner,
                // Start the full lease after claim locks and lineage reads finish.
                leaseExpiresAt: sql`clock_timestamp() + ${executionLeaseTtlMs} * interval '1 millisecond'`,
                controllerBootId: controller.bootId,
                controllerHostHash,
                controllerPid: controller.pid,
                controllerProcessStartedAt: controller.processStartedAt,
                controllerGeneration: nextControllerGeneration,
                failureCode: null,
                failureDetail: null,
                nextAttemptAt: null,
                updatedAt: leaseNow,
              })
              .where(
                and(
                  eq(nativeRunFinalizations.runId, coordinator.runId),
                  eq(
                    nativeRunFinalizations.companyId,
                    input.execution.binding.companyId,
                  ),
                  eq(
                    nativeRunFinalizations.issueId,
                    input.execution.binding.issueId,
                  ),
                  eq(nativeRunFinalizations.attempt, coordinator.attempt),
                  eq(nativeRunFinalizations.phase, coordinator.phase),
                ),
              )
              .returning({ runId: nativeRunFinalizations.runId })
              .then((rows) => rows[0] ?? null),
            tx
              .update(heartbeatRuns)
              .set({
                nativePhase: "observed",
                nativePhaseUpdatedAt: leaseNow,
                ...(effectiveRunnerInstanceId !== input.runnerInstanceId
                  ? { runnerInstanceId: effectiveRunnerInstanceId }
                  : {}),
                runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) || ${JSON.stringify({ ...providerPackAdmission.patch,
                  ...(claimedStartupContext ? { nativeStartupContext: { schema: "paperclip.native-startup-context.v1",
                    companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId, runId: input.execution.binding.runId,
                    contextId: claimedStartupContext.id, deadlineAtMs: claimedStartupContext.deadlineAtMs, leaseId: target?.kind === "remote" ? target.leaseId : null,
                    leaseOwner, controllerGeneration: nextControllerGeneration, attempt: nextAttempt } } : {}),
                })}::jsonb`,
                updatedAt: leaseNow,
              })
              .where(eq(heartbeatRuns.id, coordinator.runId)),
          ]);
          if (!claimed) throw new Error("native_session_lease_lost");
          toolCatalogMode = nextToolCatalogMode;
          providerPackAdmissionSource = providerPackAdmission.source;
          controllerGeneration = nextControllerGeneration;
          claimedStopCleanup = stopRecovery;
          return nextAttempt;
        })).then(async claimedAttempt => {
          const startup = nativeSessionStartups.get(input.execution.binding.runId);
          if (!startup) throw new Error("native_session_startup_owner_missing");
          startup.leaseOwner = leaseOwner;
          if (!input.restartRecovery) freshClaimAttempt = claimedAttempt;
          // Own renewal as soon as the claim commits, including slow tracing,
          // accounting history and retained-session cleanup before dispatch.
          startup.executionLeaseRenewal = startNativeSessionExecutionLeaseRenewal({
            db: input.db, runId: input.execution.binding.runId,
            companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId,
            leaseOwner, attempt: claimedAttempt, controller,
            remote: input.runnerExecutionTarget?.kind === "remote",
            controllerGeneration,
            confirmedDeadline: confirmedLeaseDeadline,
            onLost: () => {
              startup.providerPackSourceAbort.abort(new Error("native_session_lease_lost"));
              startup.executionContext?.abort(new Error("native_session_lease_lost"));
              return input.runnerExecutionTarget?.kind === "remote"
                ? detachNativeSessionsForRestart([input.execution.binding.runId], leaseOwner)
                : cancelNativeSession(input.execution.binding.runId, "native session execution lease lost");
            },
          });
          claimedStartupContext?.assertOpen();
          await input.onExecutionLeaseAcquired?.();
          claimedStartupContext?.assertOpen();
          return claimedAttempt;
        }),
      { parentName: "task.prepare" },
    );
    const startup = nativeSessionStartups.get(input.execution.binding.runId);
    if (input.restartRecovery && startup?.priorRestartDetach !== undefined
      && nativeRunsDetachingForRestart.get(input.execution.binding.runId) === startup.priorRestartDetach) {
      nativeRunsDetachingForRestart.delete(input.execution.binding.runId);
    }
    // Runtime selection has already retired the legacy preparation lease.
    // Claim current native authority before the old warm checkpoint writer
    // must prove its same-controller successor. Shared staging stays after
    // strict predecessor suspension; it cannot run on a failed claim/Stop.
    const ingress = nativeWarmIngressIdentity(input.execution, input.runnerExecutionTarget);
    if (input.useRunnerd && !claimedStopCleanup) await retireSupersededWarmNativeSessions(
      nativeSessionOwnerScope(input.execution, input.runnerExecutionTarget?.environmentId ?? null),
      nativeSessionScopeKey(input.execution), nativeSessionKey(input.execution), input.execution.binding.runId,
      ingress ? { db: input.db, claim: { ...input.execution.binding, ingress, leaseOwner,
        controllerBootId: controller.bootId, controllerGeneration } } : undefined,
      input.runnerExecutionTarget,
      { db: input.db, companyId: input.execution.binding.companyId, timeController },
    );
    claimedStartupContext?.assertOpen();
    if (prepareAfterClaim) input = await prepareAfterClaim();
    claimedStartupContext?.assertOpen();
    await trace.end(taskPrepareScope);
  } catch (error) {
    await trace.end(taskPrepareScope, { outcome: "failed" });
    await trace.finish("failed");
    // No provider turn started under this fresh claim. Leaving it held makes
    // failure settlement treat this finished attempt as a live owner, so the
    // run waits for the control deadline. The startup owner releases only this
    // exact claim after renewal stops; a restart claim, startup cleanup, Stop or
    // restart detach keeps its owner.
    const startup = nativeSessionStartups.get(input.execution.binding.runId);
    if (startup && freshClaimAttempt !== undefined && !claimedStartupContext
      && !(error instanceof NativeCancellationPendingRecoveryError)
      && !(error instanceof NativeControllerDetachedForRestartError)) {
      startup.unstartedClaim = { leaseOwner, attempt: freshClaimAttempt };
    }
    throw error;
  }
  const assertControllerActive = () => {
    if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
      throw new NativeControllerDetachedForRestartError();
    }
  };
  const startupForAdmission = nativeSessionStartups.get(input.execution.binding.runId);
  const assertRunAdmissionActive = () => {
    if (startupForAdmission?.restartAdmissionPending
        && nativeSessionStartups.get(input.execution.binding.runId) === startupForAdmission) return;
    assertControllerActive();
  };
  const controllerCompatibility = {
    configDigest: nativeSessionConfigDigest(input.execution, {
      executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
      installableRoutinesEnabled: input.installableRoutinesEnabled === true,
      codeModeEnabled: input.codeModeEnabled === true,
      interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
    }),
    processConfigDigest: nativeProcessReuseKey(input) ?? null,
  };
  const lifecyclePolicy = input.execution.session?.lifecyclePolicy ?? {
    mode: "per_turn" as const,
    idleTimeoutMs: null,
  };
  const warmSessionId =
    lifecyclePolicy.mode === "warm"
      ? nativeSessionScopeKey(input.execution)
      : null;
  const warmConfigDigest =
    lifecyclePolicy.mode === "warm"
      ? controllerCompatibility.configDigest
      : null;
  const warmSessionOwnerToken = Symbol(
    `native-warm-session:${input.execution.binding.runId}`,
  );
  let existingWarmSession: NativeSession | undefined;
  let matchedWarmEntry: WarmNativeSession | undefined;
  let reusingReleasedRunner = false;
  let relaunchReleased: { owner?: ReturnType<typeof createPluginRunnerTaskOwner>; source: DurableRecoveryIdentity;
    runner: { version: string; digest: string }; published?: true } | undefined;
  let releasedRecoveryOwner: ReturnType<typeof createPluginRunnerTaskOwner> | undefined;
  let managedCredentialSession: NativeSession | undefined;
  let githubAccess: NativeGitHubAccess | undefined;
  let releaseGitHubRun: (() => void) | undefined;
  let persistedWarmSession: PersistedNativeSession | null | undefined = stagedRestart && !stagedRestart.hasTargetCheckpoint
    ? stagedRestart.checkpoint : undefined;
  let executionContext: NativeExecutionContext | undefined;
  let claimedStartupContextCleared = false;
  const finishStartupContextForFallback = async () => {
    if (claimedStartupContext && !claimedStartupContextCleared) {
      const context = claimedStartupContext;
      await context.wait(() => clearNativeStartupContext(input.db, { companyId: input.execution.binding.companyId,
        runId: input.execution.binding.runId, contextId: context.id, leaseOwner, controllerGeneration }));
      claimedStartupContextCleared = true;
    }
    (executionContext ?? claimedStartupContext)?.finish();
    executionContext = undefined;
    startupForAdmission!.executionContext = undefined;
  };
  const rotateStartupContextForReplacement = async (): Promise<NativeExecutionContext | undefined> => {
    const previous = executionContext;
    if (!previous) return undefined;
    previous.assertOpen();
    if (startupForAdmission?.stopRequested) {
      throw new Error("native_session_cancelled");
    }
    const remainingMs = Math.max(1, previous.deadlineAtMs - Date.now());
    const replacement = new NativeExecutionContext(input.execution, remainingMs);
    replacement.pluginSupported = previous.pluginSupported;
    if (claimedStartupContext && !claimedStartupContextCleared) {
      const previousId = claimedStartupContext.id;
      try {
        await previous.wait(async () => {
          const updated = await input.db.update(heartbeatRuns).set({
            runnerProfileJson: sql`jsonb_set(${heartbeatRuns.runnerProfileJson}, '{nativeStartupContext}', (${heartbeatRuns.runnerProfileJson}->'nativeStartupContext') || ${JSON.stringify({
              contextId: replacement.id,
              deadlineAtMs: replacement.deadlineAtMs,
            })}::jsonb)`,
          }).where(and(
            eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            eq(heartbeatRuns.id, input.execution.binding.runId),
            eq(heartbeatRuns.status, "running"),
            sql`coalesce(${heartbeatRuns.resultJson}->'nativeStartupCleanup'->>'state', '') != 'pending'`,
            sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'contextId' = ${previousId}`,
            sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'leaseOwner' = ${leaseOwner}`,
            sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'controllerGeneration' = ${String(controllerGeneration)}`,
          )).returning({ id: heartbeatRuns.id });
          if (updated.length !== 1) {
            throw new Error("Native startup fallback lost authority");
          }
        });
      } catch (error) {
        replacement.finish();
        throw error;
      }
      claimedStartupContext = replacement;
      claimedStartupContextCleared = false;
    }
    previous.finish();
    executionContext = replacement;
    if (startupForAdmission) {
      startupForAdmission.executionContext = replacement;
    }
    return replacement;
  };
  const retireUnretainedRemoteControllerState = async () => {
    if (!input.useRunnerd || input.runnerExecutionTarget?.kind !== "remote" || otherSandboxPredecessorEnded) return;
    let migration: Awaited<ReturnType<typeof migrateRunnerdStateRootForExecution>>;
    try {
      migration = await timeController("state_migration", () => migrateRunnerdStateRootForExecution({
        db: input.db,
        execution: input.execution,
        preparedExecutionAdmission: input.preparedExecutionAdmission,
        allowVerifiedBackup: true,
        retainedWarmOwnerRunId: undefined,
        allowLocalRecovery: false,
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        onLog: input.onLog,
        restartRecovery: input.restartRecovery,
        runnerExecutionTarget: input.runnerExecutionTarget,
        bootstrapRetryLeaseOwner: input.leaseOwner,
        pluginCheckpointUnavailableConfirmed,
      }));
    } catch (error) {
      await settlePreExecutionTerminalFailure(input.db, input.execution, leaseOwner, error);
      throw error;
    }
    retainedTransition = migration.binding;
    priorOwnerRetired = priorOwnerRetired || migration.priorOwnerRetired;
    const nextBinding = loadRunnerdDurableBinding(input.execution, retainedTransition);
    const nextRunnerInstanceId = nextBinding?.runnerInstanceId ?? input.runnerInstanceId;
    const runnerInstanceChanged = nextRunnerInstanceId !== effectiveRunnerInstanceId;
    durableRunnerBinding = nextBinding;
    effectiveRunnerInstanceId = nextRunnerInstanceId;
    if (runnerInstanceChanged) {
      await input.db
        .update(heartbeatRuns)
        .set({
          runnerInstanceId: effectiveRunnerInstanceId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(heartbeatRuns.id, input.execution.binding.runId),
            eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            eq(heartbeatRuns.agentId, input.execution.binding.agentId),
          ),
        );
    }
  };
  const clearStalePluginTaskDescription = () => {
    const currentPluginTaskId =
      input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox"
        ? input.runnerExecutionTarget.sandboxLeaseAcquisition?.providerLeaseId
        : undefined;
    if (!currentPluginTaskId || pluginTaskDescription?.taskId !== currentPluginTaskId) {
      pluginTaskDescription = undefined;
    }
  };
  const retireWarmEntry = async (scope: string, entry: WarmNativeSession) => {
    if (entry.preparingRunId && entry.preparingRunId !== input.execution.binding.runId) {
      throw new Error("native_session_supervisor_busy");
    }
    entry.preparingRunId = undefined;
    await finishStartupContextForFallback();
    clearStalePluginTaskDescription();
    const preparedCopy = entry.instructionPreparationRunId === input.execution.binding.runId;
    if (entry.busy && !preparedCopy) throw new Error("native_session_supervisor_busy");
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.busy = true;
    entry.closeOnReleaseReason = "warm native session configuration changed";
    let retirementOutcome: WarmRetirementOutcome;
    try {
      retirementOutcome = await retireWarmPredecessor(entry, entry.closeOnReleaseReason, {
        preserveInstructionsForRunId: input.execution.binding.runId,
        otherSandboxTarget: input.runnerExecutionTarget,
        sameSandboxRetirementTarget: input.runnerExecutionTarget,
        timeController,
      });
      if (
        retirementOutcome === "retired" &&
        !entry.controllerDetachedForRestart &&
        entry.pluginTaskId &&
        pluginTaskDescription?.taskId === entry.pluginTaskId &&
        (pluginTaskSessionOwners.has(entry.session) || Boolean(entry.warmAttachState?.pluginTaskOwner))
      ) {
        pluginTaskDescription = undefined;
      }
      forgetWarmNativeSession(scope, entry);
    } finally { entry.busy = false; }
    if (preparedCopy) throw new Error("native_instruction_preparation_configuration_changed");
    if (input.useRunnerd && input.runnerExecutionTarget?.kind === "remote") {
      if (retirementOutcome === "retired") {
        await timeController("refresh_warm_projection", () =>
          refreshRetiredWarmOwnerProjection(controllerProjectionInput(input, { runId: entry.runId, issueId: entry.issueId })),
        );
      } else {
        await retireUnretainedRemoteControllerState();
      }
    }
    persistedWarmSession = loadWarmNativeCheckpoint(
      input.execution,
      warmConfigDigest!,
      {
        executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
      },
    );
  };
  const detachEndedOtherSandboxWarmEntry = async (scope: string, entry: WarmNativeSession) => {
    entry.preparingRunId = undefined;
    await finishStartupContextForFallback();
    clearStalePluginTaskDescription();
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    const cleanupReason = "warm native session sandbox lease ended";
    entry.closeOnReleaseReason = cleanupReason;
    entry.retirementUnproven = true;
    forgetWarmNativeSession(scope, entry);
    void detachEndedSandboxWarmInBackground(entry, cleanupReason, {
      preserveInstructionsForRunId: input.execution.binding.runId,
      nextProviderLeaseId: sandboxProviderLeaseId(input.runnerExecutionTarget),
    });
    persistedWarmSession = loadWarmNativeCheckpoint(
      input.execution,
      warmConfigDigest!,
      {
        executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
      },
    );
  };
  if (warmSessionId !== null && warmConfigDigest !== null && canRecoverWarmOwner) {
    const initialRegistered = warmNativeSessions.get(warmSessionId);
    if (
      initialRegistered &&
      !initialRegistered.released &&
      isDifferentSandboxTarget(initialRegistered, input.runnerExecutionTarget) &&
      (initialRegistered.busy ||
        settlingNativeSessionScopes.has(warmSessionId) ||
        closingWarmNativeSessions.has(warmSessionId))
    ) {
      await timeController("wait_warm_settled", () => (claimedStartupContext
        ? claimedStartupContext.wait(() => waitForWarmNativeSessionSettled(warmSessionId))
        : waitForWarmNativeSessionSettled(warmSessionId)));
    }
    const registered = warmNativeSessions.get(warmSessionId);
    if (registered && isDifferentSandboxTarget(registered, input.runnerExecutionTarget)) {
      if (forgetUnretiredOwnerOnOtherSandbox(warmSessionId, registered, input.runnerExecutionTarget)) {
        await retireUnretainedRemoteControllerState();
      } else if (
        otherSandboxPredecessorEnded &&
        !registered.released &&
        !registered.busy &&
        (!registered.preparingRunId || registered.preparingRunId === input.execution.binding.runId) &&
        registered.instructionPreparationRunId !== input.execution.binding.runId
      ) {
        await timeController("retire_ended_sandbox_warm", () => detachEndedOtherSandboxWarmEntry(warmSessionId, registered));
      } else {
        await timeController("retire_warm_entry", () => retireWarmEntry(warmSessionId, registered));
      }
    }
  }
  const controlPlaneInstanceId = `${effectiveRunnerInstanceId}:control`;
  // Display data only; a failure never fails the run. The replay path repeats
  // it so a snapshot lost between the event commit and this write recovers.
  const recordRateLimits = async (event: unknown) => {
    await recordAgentProviderRateLimits(input.db, input.execution.binding, event as {
      eventType: string;
      payload: Record<string, unknown>;
    }).catch((error) => {
      logger.warn({ err: error, runId: input.execution.binding.runId }, "failed to record provider rate limits");
    });
  };
  const planSynchronizations: PlanSynchronization[] = [];
  const upsertPlanSynchronization = (
    synchronization: PlanSynchronization,
  ): void => {
    const existingIndex = planSynchronizations.findIndex(
      (candidate) => candidate.eventId === synchronization.eventId,
    );
    if (existingIndex >= 0) {
      planSynchronizations[existingIndex] = synchronization;
      return;
    }
    planSynchronizations.push(synchronization);
  };
  const recordPlanSynchronization = async (event: {
    sourceEventId: string;
    turnId?: string;
    eventType: string;
    payload: Record<string, unknown>;
  }) => {
    const synchronization = await synchronizeCompletedProviderPlan({
      db: input.db,
      execution: input.execution,
      event,
    });
    if (!synchronization) return;
    upsertPlanSynchronization(synchronization);
    const activity = await persistActivity(input.db, {
      companyId: input.execution.binding.companyId,
      actorType: "agent",
      actorId: input.execution.binding.agentId,
      agentId: input.execution.binding.agentId,
      runId: input.execution.binding.runId,
      issueId: input.execution.binding.issueId,
      action: "issue.document_updated",
      entityType: "issue",
      entityId: input.execution.binding.issueId,
      details: {
        key: "plan",
        source: "native_plan_synchronization",
        synchronization,
      },
    });
    publishActivity(activity.publication);
    if (input.onLog)
      await input.onLog(
        "stdout",
        `${JSON.stringify({ type: "paperclip.plan.synchronization", synchronization })}\n`,
      );
  };
  let nativeSessionExecuteStartedAtMs = Date.now();
  let sessionStartedAtMs: number | null = null;
  let sessionStartupMode: "bootstrap" | "resume" | null = null;
  let turnSubmittedAtMs: number | null = null;
  let turnStartedAtMs: number | null = null;
  let firstAgentEventRecorded = false;
  let firstTokenRecorded = false;
  const observeDeliverableText = createNativeDeliverableTextObservation();
  let providerUsageLimitObserved = false;
  // Antigravity runs on a Gemini API key exactly when one is bound; otherwise
  // on a Google sign-in (the same rule its credential preparation applies).
  const providerFailureObservation = createNativeProviderFailureObservation(input.execution.provider,
    input.execution.provider.kind === "acpx" && input.execution.provider.agent === "antigravity"
      ? { antigravityRoute: input.runnerEnvironment?.GEMINI_API_KEY?.trim() ? "api_key" : "subscription" } : {});
  let turnCompletedAtMs: number | null = null;
  let runnerSessionStartupScope: NativeRunSpanScope | null = null;
  let agentTurnScope: NativeRunSpanScope | null = null;
  let taskSettleScope: NativeRunSpanScope | null = null;
  const governedWaitObservation = createGovernedWaitEventObservation(
    () => resolvePendingGovernedWait({ midTurn: true }),
  );
  const projectSessionGoalEvent = (event: PrpEvent) =>
    applyRunnerGoalPrpEvent(
      input.db,
      {
        companyId: input.execution.binding.companyId,
        issueId: input.execution.binding.issueId,
        agentId: input.execution.binding.agentId,
        adapterType:
          input.adapterType ??
          (input.useRunnerd ? "paperclip_runner" : "codex_local"),
      },
      {
        eventType: event.eventType,
        sourceInstanceId: event.sourceInstanceId,
        sourceRunId: event.runId,
        sourceSeq: event.sourceSeq,
        payload: event.payload,
      },
    );
  const liveQuestions = createLocalNativeQuestionBridge({
    db: input.db,
    binding: { ...input.execution.binding, normalizedSessionId: nativeSessionKey(input.execution), runnerSourceInstanceId: effectiveRunnerInstanceId },
    resolve: resolveNativeRuntimeRequest,
  });
  let observedAccountingUsage: Record<string, unknown> | null = null;
  let observedAccountingTurn: string | undefined;
  let nativeAccountingComplete = false;
  const cursorCloudAccounting = input.execution.provider.kind === "cursor_cloud" ? new Map<string, boolean>() : null;
  const observeCursorCloudAccounting = (event: PrpEvent): boolean | undefined => {
    if (!cursorCloudAccounting || !event?.turnId) return;
    if (event.eventType === "turn.started") {
      cursorCloudAccounting.delete(event.turnId);
      return false;
    }
    if (["turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"].includes(event.eventType)) {
      const complete = record(event.payload).providerTerminalObserved !== false;
      cursorCloudAccounting.set(event.turnId, complete);
      return complete;
    }
  };
  // OpenCode and ACPX report their current turn; Codex reports a cumulative run delta.
  // Rebuild per-turn state from the durable event log when a controller resumes.
  const turnAccounting = ["opencode", "acpx"].includes(input.execution.provider.kind) ? createNativeTurnAccounting(input.execution.provider) : null;
  if (turnAccounting || cursorCloudAccounting) {
    const history = await timeController("accounting_history", () => input.db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, input.execution.binding.companyId), eq(heartbeatRunEvents.runId, input.execution.binding.runId),
      or(sql`${heartbeatRunEvents.payload}->'prpEvent'->'payload'->>'kind' = 'usage'`,
        inArray(heartbeatRunEvents.eventType, ["turn.started", "turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted", "session.resumed"])),
    )).orderBy(heartbeatRunEvents.seq));
    for (const row of history) {
      const event = record(row.payload).prpEvent as PrpEvent;
      if (turnAccounting) turnAccounting.observe(event);
      else observeCursorCloudAccounting(event);
    }
  }
  let fallbackUsageRecorder: ReturnType<typeof createRunUsageRecorder> | undefined;
  const producerOwnsUsage = usesNativeUsageDelivery({ runnerd: input.useRunnerd === true,
    remote: input.runnerExecutionTarget?.kind === "remote", provider: input.execution.provider });
  let producerUsage: Awaited<ReturnType<typeof createNativeUsageDelivery>> | undefined;
  const persistAccountingUsage = async (usage: Record<string, unknown> | null, complete: boolean) => {
    if (producerOwnsUsage) return;
    const accountingUsage = input.execution.provider.kind === "cursor_cloud" ? undefined : normalizeNativeUsage(usage, { inputIncludesCacheReads: input.execution.provider.kind === "codex" });
    const accountingCost = accountingUsage ? nativeUsageCostUsd(usage, input.execution.provider) : undefined;
    complete = complete && (cursorCloudAccounting !== null || accountingUsage !== undefined);
    const costStatus = cursorCloudAccounting !== null ? "unpriced" as const : complete && usage?.accountingCostIncomplete !== true
      ? input.execution.provider.kind === "aws_agentcore" || input.execution.provider.kind === "azure_foundry" ? "estimated" as const : undefined
      : "unpriced" as const;
    const billing = resolveNativeBilling(input.execution.provider, input.runnerEnvironment, input.billingIdentity);
    const costUsdExact = input.execution.provider.kind !== "cursor_cloud" && typeof usage?.accountingCostUsdExact === "string" ? usage.accountingCostUsdExact : undefined;
    const providerRequestId = typeof usage?.providerRequestId === "string" && usage.providerRequestId ? usage.providerRequestId.slice(0, 250) : undefined;
    const checkpoint: AdapterUsageCheckpoint = { usage: accountingUsage, ...billing, complete, usageBasis: "per_run", costUsdExact,
      ...(providerRequestId ? { providerRequestId } : {}),
      model: input.execution.provider.model ?? "unknown", costUsd: accountingCost ?? null, costStatus,
      ...(usage?.accountingUsageLost === true ? { pricingProvenance: { source: accountingCost != null || costUsdExact ? "provider_reported" as const : "unknown" as const,
        version: "accounting-receipt/v1", evidence: NATIVE_LOST_TURN_USAGE_EVIDENCE } } : {}) };
    if (input.onUsage) await input.onUsage(checkpoint);
    else {
      fallbackUsageRecorder ??= createRunUsageRecorder(input.db, { companyId: input.execution.binding.companyId,
        runId: input.execution.binding.runId, adapterType: "paperclip_runner" });
      await (await fallbackUsageRecorder).capture(checkpoint);
    }
  };
  // appendEvent awaits this receipt before the runtime may commit completeRun.
  // Replayed events must rebuild it too after a stop between event and receipt.
  const observeAccountingEvent = async (event: PrpEvent) => {
    if (cursorCloudAccounting) {
      const complete = observeCursorCloudAccounting(event);
      if (complete !== undefined) await persistAccountingUsage(null, complete);
      return;
    }
    if (turnAccounting) {
      if (!turnAccounting.observe(event)) return;
      const snapshot = turnAccounting.snapshot();
      observedAccountingUsage = snapshot.usage;
      observedAccountingTurn = snapshot.turnId;
      await persistAccountingUsage(snapshot.usage, snapshot.complete);
      return;
    }
    const payload = record(event.payload);
    const usage = record(payload.usage);
    const delta = record(usage.runDelta);
    if (event.eventType === "turn.started") {
      observedAccountingTurn = undefined;
      if (observedAccountingUsage) await persistAccountingUsage(observedAccountingUsage, false);
    }
    // A warm attachment seeds a zero snapshot before any provider report.
    // Only a fresh run delta for this turn can close its accounting. A later
    // malformed report invalidates completeness instead of retaining a
    // smaller earlier total or falling back to cumulative session usage.
    if (payload.kind === "usage") {
      observedAccountingTurn = undefined;
      if (Object.hasOwn(usage, "runDelta")) {
        observedAccountingUsage = { runDelta: delta, runDeltaComplete: usage.runDeltaComplete };
        if (normalizeNativeUsage(observedAccountingUsage, { inputIncludesCacheReads: input.execution.provider.kind === "codex" })) {
          observedAccountingTurn = event.turnId;
        }
      }
      if (observedAccountingUsage) await persistAccountingUsage(observedAccountingUsage, false);
    }
    if (["turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"].includes(event.eventType)
      && observedAccountingUsage && observedAccountingTurn !== undefined && event.turnId === observedAccountingTurn) {
      await persistAccountingUsage(observedAccountingUsage, true);
    }
  };
  let completedConversationReply: PrpEvent | null = null;
  const controlPlane = new PaperclipControlPlanePort(
    input.db,
    {
      companyId: input.execution.binding.companyId,
      issueId: input.execution.binding.issueId,
      runId: input.execution.binding.runId,
      agentId: input.execution.binding.agentId,
      sessionId: nativeSessionKey(input.execution),
      completionContractId: input.execution.completionContract.id,
      completionContractSha256: input.execution.completionContract.sha256,
      sourceInstanceId: effectiveRunnerInstanceId,
      controlPlaneSourceInstanceId: controlPlaneInstanceId,
    },
    {
      privateKeyPem: input.runnerEnvironment?.PAPERCLIP_AGENT_PRIVATE_KEY,
      secrets: input.outputSecrets,
      assertControllerActive,
      assertRunAdmissionActive,
      taskSessionPublication: input.taskSessionPublication,
      taskSessionPublicationOwner: input.taskSessionPublication ? {
        ...input.execution.binding, authorityRunId: input.execution.binding.runId,
        bootId: controller.bootId, leaseOwner, generation: controllerGeneration,
      } : undefined,
      nativeRecovery: input.useRunnerd && !input.backend && input.runnerExecutionTarget?.kind === "remote" ? {
        compatibility: controllerCompatibility,
        owner: { ...input.execution.binding, authorityRunId: input.execution.binding.runId,
          bootId: controller.bootId, leaseOwner, generation: controllerGeneration },
      } : undefined,
      onResultCommitted: async () => {
        const at=Date.now();
        await trace.record({name:"completion.result_committed",parentName:"native.session.execute",startedAtMs:at,endedAtMs:at});
      },
      onEventPersistence: async (event, startedAtMs, endedAtMs) => {
        if (["turn.submitted", "turn.started", "turn.accepted", "run.result.accepted"].includes(event.eventType)) {
          await trace.record({name: "runner.event.persist", parentName: "native.session.execute", startedAtMs, endedAtMs,
            attributes:{eventKind:event.eventType}});
        }
      },
      onCommittedEvent: async (event, cursor) => {
        if (event.eventType === "run.result.proposed") {
          const at = Date.now();
          await trace.record({name:"completion.tool_accepted",parentName:"native.session.execute",startedAtMs:at,endedAtMs:at});
        }
        if (event.eventType === "harness.diagnostic") {
          const observedAtMs = Date.now();
          const { runtimeSpans, openCodeStartupSpans } = partitionProviderPerformanceSpans(
            parseProviderPerformanceSpans(event.payload, observedAtMs),
          );
          await recordNativeProviderPerformanceSpans(trace, runtimeSpans);
          if (openCodeStartupSpans.length > 0) {
            trace.defer(async () => {
              await Promise.all(openCodeStartupSpans.map(span => trace.record(span, { deferRunLog: true })));
            });
          }
          const acpxBootstrapSpans = parseAcpxBootstrapTimingSpans(event.payload, nativeSessionExecuteStartedAtMs, observedAtMs);
          if (acpxBootstrapSpans.length > 0) {
            trace.defer(async () => {
              await Promise.all(acpxBootstrapSpans.map(span => trace.record(span, { deferRunLog: true })));
            });
          }
        }
        const textKind = !firstTokenRecorded ? observeDeliverableText(event) : null;
        if (textKind) {
          firstTokenRecorded = true;
          const textAt = Date.now();
          await trace.record({name:"response.first_nonempty_text",parentName:"native.session.execute",startedAtMs:textAt,endedAtMs:textAt});
          // Detached: the anchor read never delays this event, later events,
          // or turn.start (invariant 8). The trace settles it at finish.
          trace.defer(async () => {
            const ttftStart = resolveNativeTimeToFirstTokenStart({
              traceStartedAtMs: trace.traceStartedAtMs,
              preparationSpans,
              wakeRequestedAtMs: await readNativeRunWakeRequestedAtMs(input.db, input.execution.binding.runId),
            });
            await trace.record({
              name: "task.time_to_first_token",
              parentName: "task.provider_session",
              startedAtMs: ttftStart.startedAtMs,
              endedAtMs: textAt,
              attributes: { eventKind: textKind, anchor: ttftStart.anchor },
            });
          });
        }
        await observeAccountingEvent(event);
        await toolTrace.observe(event);
        if (event.eventType === "item.completed" &&
            record(event.payload).kind === "agentMessage" &&
            record(event.payload).channel === "final") {
          completedConversationReply = event;
        }
        await liveQuestions.observe(event);
        await projectSessionGoalEvent(event);
        providerUsageLimitObserved ||= nativeProviderUsageLimitFromEvent(event);
        providerFailureObservation.observe(event);
        const eventAtMs = Date.parse(event.emittedAt);
        const milestoneAtMs = Number.isFinite(eventAtMs)
          ? eventAtMs
          : Date.now();
        // Restart recovery latency (invariant 8): control plane ready to this
        // recovered run's first committed provider event. Checked once; run log only.
        if (input.restartRecovery) {
          const measurement = restartRecoveryMeasurementFor({ event, startup: getStartupRecoveryState(),
            committedAtMs: Date.now(), disposition: input.restartRecovery.kind });
          if (measurement) trace.checkRestartRecovery(measurement);
        }
        if (
          event.eventType === "session.started" &&
          sessionStartedAtMs === null
        ) {
          sessionStartedAtMs = milestoneAtMs;
          sessionStartupMode = "bootstrap";
          trace.setBudgetStart("cold");
          trace.defer(() =>
            emitStartupReuse(input.onEvent, "provider_session", {
              state: "fresh",
              reason: "created",
            }),
          );
          await trace.record(
            {
              name: "runner.session.bootstrap",
              parentName: "runner.session.startup",
              startedAtMs: nativeSessionExecuteStartedAtMs,
              endedAtMs: milestoneAtMs,
            },
            { deferRunLog: true },
          );
        }
        if (event.eventType === "session.resumed") {
          noteRunStartupSessionResumed(input.execution.binding.runId);
          trace.setBudgetStart("warm");
          trace.defer(() =>
            emitStartupReuse(input.onEvent, "provider_session", {
              state: "reused",
              reason: "verified_reuse",
            }),
          );
        }
        const externalBotAssignmentOffered = (input.execution.provider.kind === "openai_dot" || input.execution.provider.kind === "grok_bot")
          && event.eventType === "external_provider.dispatch_requested"
          && event.payload.kind !== "authority_revoked";
        if ((event.eventType === "turn.submitted" || externalBotAssignmentOffered) && turnSubmittedAtMs === null) {
          turnSubmittedAtMs = milestoneAtMs;
          // A recovered provider session does not emit session.started again. In
          // that case the first durable turn submission or assignment offer
          // proves that runnerd reattached to the exact provider session and
          // is ready for work. Keep that startup time out of
          // runner.turn.submit so cold-resume latency is visible as its own span.
          if (sessionStartedAtMs === null) {
            await trace.record(
              {
                name: "runner.session.resume",
                parentName: "runner.session.startup",
                startedAtMs: nativeSessionExecuteStartedAtMs,
                endedAtMs: milestoneAtMs,
                attributes: {
                  provider: input.execution.provider.kind,
                  strategy: "exact_provider_session",
                },
              },
              { deferRunLog: true },
            );
            sessionStartedAtMs = milestoneAtMs;
            sessionStartupMode = "resume";
          }
          await trace.record(
            {
              name: "runner.turn.submit",
              parentName: "runner.session.startup",
              startedAtMs: sessionStartedAtMs,
              endedAtMs: milestoneAtMs,
            },
            { deferRunLog: true },
          );
          if (runnerSessionStartupScope) {
            trace.annotate(runnerSessionStartupScope, {
              mode: sessionStartupMode ?? "bootstrap",
            });
            await trace.end(runnerSessionStartupScope, {
              endedAtMs: milestoneAtMs,
              deferRunLog: true,
            });
          }
          agentTurnScope = trace.start("agent.turn", {
            parentName: "native.session.execute",
            startedAtMs: milestoneAtMs,
            attributes: { provider: input.execution.provider.kind },
          });
          trace.activate(agentTurnScope);
        }
        if (event.eventType === "turn.started" && turnStartedAtMs === null) {
          turnStartedAtMs = milestoneAtMs;
          await trace.record(
            {
              name: "runner.turn.submitted_to_started",
              parentName: "agent.turn",
              startedAtMs: turnSubmittedAtMs ?? milestoneAtMs,
              endedAtMs: milestoneAtMs,
            },
            { deferRunLog: true },
          );
        }
        // Agent output means the turn is under way, even for an attempt that
        // reattached to a turn whose start was saved before a restart.
        if (firstMeaningfulAgentEventKind(event)) endRunStartup(input.execution.binding.runId);
        if (!firstAgentEventRecorded && turnStartedAtMs !== null) {
          const kind = firstMeaningfulAgentEventKind(event);
          if (kind) {
            firstAgentEventRecorded = true;
            // The commit observation, read before any diagnostic write so a slow
            // run-log sink never counts as time until the agent responded.
            const activityAt = Date.now();
            await trace.record({
              name: "provider.time_to_first_agent_event",
              parentName: "agent.turn",
              startedAtMs: turnStartedAtMs,
              endedAtMs: milestoneAtMs,
              attributes: { eventKind: kind },
            });
            // The user-visible response (the speed budget's metric): the same
            // anchor as time to first text, to this first visible agent event.
            // Detached like TTFT, so the anchor read never delays the turn.
            trace.defer(async () => {
              const activityStart = resolveNativeTimeToFirstTokenStart({
                traceStartedAtMs: trace.traceStartedAtMs,
                preparationSpans,
                wakeRequestedAtMs: await readNativeRunWakeRequestedAtMs(input.db, input.execution.binding.runId),
              });
              await trace.record({
                name: "task.time_to_first_agent_activity",
                parentName: "task.provider_session",
                startedAtMs: activityStart.startedAtMs,
                endedAtMs: activityAt,
                attributes: { eventKind: kind, anchor: activityStart.anchor },
              });
            });
          }
        }
        if (
          [
            "turn.completed",
            "turn.failed",
            "turn.interrupted",
            "turn.cancelled",
          ].includes(event.eventType) &&
          turnCompletedAtMs === null
        ) {
          turnCompletedAtMs = milestoneAtMs;
          if (!agentTurnScope) {
            agentTurnScope = trace.start("agent.turn", {
              parentName: "native.session.execute",
              startedAtMs:
                turnSubmittedAtMs ??
                turnStartedAtMs ??
                nativeSessionExecuteStartedAtMs,
              attributes: { provider: input.execution.provider.kind },
            });
            trace.activate(agentTurnScope);
          }
          const outcome =
            event.eventType === "turn.completed" ? "ok" : "failed";
          await trace.end(agentTurnScope, {
            endedAtMs: milestoneAtMs,
            outcome,
          });
          taskSettleScope = trace.start("task.settle", {
            parentName: "task.provider_session",
            startedAtMs: milestoneAtMs,
          });
          trace.activate(taskSettleScope);
        }
        if (input.onPersistedNativeLog) await input.onPersistedNativeLog(cursor, formatNativeRunLogEvent(event));
        else if (input.onLog)
          await input.onLog(
            "stdout",
            `${JSON.stringify({ type: "paperclip.prp.event", event })}\n`,
          );
        if (
          input.onEvent &&
          [
            "session.capabilities.updated",
            "session.goal.snapshot",
            "session.goal.updated",
            "session.goal.cleared",
            "turn.started",
            "turn.completed",
            "turn.failed",
            "turn.interrupted",
            "turn.cancelled",
          ].includes(event.eventType)
        ) {
          await input.onEvent({
            eventType: event.eventType,
            stream: "system",
            level: event.eventType.includes("failed") ? "error" : "info",
            payload: {
              ...(event.payload as Record<string, unknown>),
              prpSourceSeq: event.sourceSeq,
              prpSourceInstanceId: event.sourceInstanceId,
            },
          });
        }
        const inputMetric = runtimeInputLifecycleMetric(event);
        if (inputMetric && input.onLog) {
          await input.onLog(
            "stdout",
            `${JSON.stringify({
              type: "paperclip.runtime_input.metric",
              ...inputMetric,
            })}\n`,
          );
        }
        const questionFallback = await materializeRuntimeQuestionFallback({
          db: input.db,
          binding: input.execution.binding,
          event,
        });
        if (questionFallback) {
          if (input.onLog) {
            const origin = record(record(record(event.payload).request).origin);
            await input.onLog(
              "stdout",
              `${JSON.stringify({
                type: "paperclip.runtime_input.metric",
                outcome:
                  record(event.payload).reason === "durable_handoff"
                    ? "durable_handoff_materialized"
                    : "provider_loss_materialized",
                requestId: record(event.payload).requestId,
                interactionId: questionFallback.interaction.id,
                adapter:
                  typeof origin.adapter === "string"
                    ? origin.adapter
                    : "unknown",
              })}\n`,
            );
          }
        }
        await governedWaitObservation.observe(
          event,
          event.eventType === "item.completed" || questionFallback !== null,
        );
        await recordRateLimits(event);
        await recordPlanSynchronization(
          event as {
            sourceEventId: string;
            turnId?: string;
            eventType: string;
            payload: Record<string, unknown>;
          },
        );
      },
      onDuplicateEvent: async (event, cursor) => {
        // A replayed turn start or agent output, after a restart, shows the
        // turn was already under way, so the run is past startup.
        if (event.eventType === "turn.submitted" || event.eventType === "turn.started" || firstMeaningfulAgentEventKind(event)) {
          endRunStartup(input.execution.binding.runId);
        }
        await input.onPersistedNativeLog?.(cursor, formatNativeRunLogEvent(event));
        if (!firstTokenRecorded) observeDeliverableText(event);
        await observeAccountingEvent(event);
        await liveQuestions.observe(event);
        await projectSessionGoalEvent(event);
        providerUsageLimitObserved ||= nativeProviderUsageLimitFromEvent(event);
        providerFailureObservation.observe(event);
        const questionFallback = await materializeRuntimeQuestionFallback({
          db: input.db,
          binding: input.execution.binding,
          event,
        });
        await governedWaitObservation.observe(
          event,
          event.eventType === "item.completed" || questionFallback !== null,
        );
        await recordRateLimits(event);
        const planSynchronization = await synchronizeCompletedProviderPlan({
          db: input.db,
          execution: input.execution,
          event: event as {
            sourceEventId: string;
            turnId?: string;
            eventType: string;
            payload: Record<string, unknown>;
          },
        });
        if (planSynchronization) {
          upsertPlanSynchronization(planSynchronization);
        }
      },
    },
  );
  let native: Awaited<ReturnType<typeof executeNativeSession>>;
  let acceptedOutcome: NativeAcceptedOutcome | null = null;
  let releaseGoalController: (() => void) | null = null;
  const releaseRegisteredGoalController = () => {
    // The controller is assigned from the asynchronous onSession callback.
    // Keep release idempotent without relying on TypeScript's synchronous
    // control-flow model for that callback assignment.
    const release: unknown = releaseGoalController;
    if (typeof release === "function") release();
    releaseGoalController = null;
  };
  const toolCatalogStartup: NativeToolCatalogStartup = { mode: toolCatalogMode, claim: { leaseOwner, controllerBootId: controller.bootId, controllerGeneration, attempt } };
  using warmApps = warmAppCatalog();
  const leaseRenewal = nativeSessionStartups.get(input.execution.binding.runId)?.executionLeaseRenewal;
  if (!leaseRenewal) throw new Error("native_session_renewal_owner_missing");
  let prestartedWakePromise: Promise<Awaited<ReturnType<typeof resolveCurrentWakeCommentsBinding>>> | undefined;
  const prestartWakeBinding = () => {
    if (prestartedWakePromise) return;
    prestartedWakePromise = timeController("wake_binding", () => resolveCurrentWakeCommentsBinding(input.db, input.execution.binding));
    void prestartedWakePromise.catch(() => undefined);
  };
  if (warmSessionId !== null && warmConfigDigest !== null && canRecoverWarmOwner) {
    const entry = warmNativeSessions.get(warmSessionId);
    const releasedSource = entry?.released ? releasedWarmSource(input, entry.pluginTaskId ?? null) : undefined;
    let usedCachedEntryDescription = false;
    let warmAppsChecked = false;
    let warmAppsMatched = true;
    const syncPreDescribeIncompatible = entry ? (
      (entry.providerLeaseId !== undefined && entry.providerLeaseId !== sandboxProviderLeaseId(input.runnerExecutionTarget)) ||
      (entry.pluginTaskId !== undefined && (input.runnerExecutionTarget?.kind !== "remote" || input.runnerExecutionTarget.transport !== "sandbox" ||
        entry.pluginTaskId !== input.runnerExecutionTarget.sandboxLeaseAcquisition?.providerLeaseId)) ||
      entry.closeOnReleaseReason !== undefined ||
      entry.configDigest !== warmConfigDigest ||
      !canReuseNativeProcess(input, entry.processConfigDigest) ||
      Boolean(entry.githubAccess) !== needsCoreGitHubAccess(input) ||
      entry.githubAccess?.ready === false ||
      (entry.githubAccess !== undefined && entry.githubAccess.duplexRequested !== adapterExecutionTargetEnablesSandboxDuplexBridge(input.runnerExecutionTarget))
    ) : true;
    const previousWarmApps = entry?.warmAttachState?.assignedMcpHandle.forInitialAuthority;
    const needsWarmAppCheck = Boolean(
      entry &&
      !syncPreDescribeIncompatible &&
      usesLiveApps(input.execution) &&
      toolCatalogStartup.mode !== "deferred" &&
      previousWarmApps?.reservedDefinitions,
    );
    const checkWarmAppCatalog = () =>
      timeController("warm_app_catalog", async () => {
        const run = async () => {
          const prefetched = !input.restartRecovery
            ? takePrefetchedLiveAppsForRun(input.execution.binding.runId, input.execution)
            : undefined;
          const nextApps =
            (prefetched ? await prefetched : undefined) ??
            await liveAppsForExecution(input.db, input.execution);
          return warmApps.matches(previousWarmApps, nextApps);
        };
        return executionContext ? executionContext.wait(run) : run();
      });
    if (entry || remoteWarmRecovery?.releasedSource) {
      if (supportsWarmSandboxExecutionContext(input.execution.provider)) {
        const releasedResume = Boolean(remoteWarmRecovery?.releasedSource || entry?.released);
        executionContext = claimedStartupContext ?? new NativeExecutionContext(input.execution,
          Math.floor(Math.min(
            warmSandboxExecutionContextTimeoutMs(input.execution, releasedResume),
            startupForAdmission!.executionLeaseRenewal!.remainingMs(),
          )));
        startupForAdmission!.executionContext = executionContext;
        if (startupForAdmission!.stopRequested) executionContext.abort(new Error("native_session_cancelled"));
      }
      if (entry?.preparingRunId && entry.preparingRunId !== input.execution.binding.runId) throw new Error("native_session_supervisor_busy");
      if (entry) entry.preparingRunId = undefined;
      const taskTarget = input.runnerExecutionTarget;
      const needsPreRetirementDescribe = Boolean(
        remoteWarmRecovery?.releasedSource || (entry?.pluginTaskId && !syncPreDescribeIncompatible),
      );
      if (needsPreRetirementDescribe && taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask) {
        const cachedEntryDescription = !executionContext && entry && !entry.released
          && entry.warmAttachState?.pluginTaskDescription?.taskId === taskTarget.sandboxLeaseAcquisition?.providerLeaseId
          ? entry.warmAttachState?.pluginTaskDescription : undefined;
        const priorDescription = pluginTaskDescription?.taskId === taskTarget.sandboxLeaseAcquisition?.providerLeaseId
          ? pluginTaskDescription : (usedCachedEntryDescription = cachedEntryDescription !== undefined, cachedEntryDescription);
        const describePluginTask = async () => priorDescription ?? environmentTaskResultSchema.parse(await timeController("plugin_task_describe", () => (executionContext
          ? executionContext.wait(() => taskTarget.runnerTask!({ kind: "describe" }, { executionContext }))
          : taskTarget.runnerTask!({ kind: "describe" }))));
        const shouldOverlapWarmApps = !priorDescription && needsWarmAppCheck && (!entry?.busy || entry.instructionPreparationRunId === input.execution.binding.runId);
        if (shouldOverlapWarmApps) {
          prestartWakeBinding();
          const [describeResult, warmAppsResult] = await Promise.allSettled([
            describePluginTask(),
            checkWarmAppCatalog(),
          ]);
          if (describeResult.status === "rejected") throw describeResult.reason;
          const description = describeResult.value;
          if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
          pluginTaskDescription = description;
          if (executionContext && description.executionContextVersion === 1) executionContext.pluginSupported = true;
          else if (executionContext) await timeController("startup_context_fallback", finishStartupContextForFallback);
          if (warmAppsResult.status === "rejected") throw warmAppsResult.reason;
          warmAppsChecked = true;
          warmAppsMatched = warmAppsResult.value;
        } else {
          if (!priorDescription && entry && !syncPreDescribeIncompatible && (!entry.busy || entry.instructionPreparationRunId === input.execution.binding.runId)) {
            prestartWakeBinding();
          }
          const description = await describePluginTask();
          if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
          pluginTaskDescription = description;
          if (executionContext && description.executionContextVersion === 1) executionContext.pluginSupported = true;
          else if (executionContext) await timeController("startup_context_fallback", finishStartupContextForFallback);
        }
      }
    }
    if (entry) {
      const syncPostDescribeIncompatible =
        (entry.providerLeaseId !== undefined && entry.providerLeaseId !== sandboxProviderLeaseId(input.runnerExecutionTarget)) ||
        (entry.pluginTaskId !== undefined && (input.runnerExecutionTarget?.kind !== "remote" || input.runnerExecutionTarget.transport !== "sandbox" ||
          entry.pluginTaskId !== input.runnerExecutionTarget.sandboxLeaseAcquisition?.providerLeaseId)) ||
        entry.closeOnReleaseReason !== undefined ||
        (entry.pluginTaskId !== undefined && pluginTaskDescription?.configuredEnvironmentVersion === 1
          && pluginTaskSessionOwners.get(entry.session)?.configuredEnvironmentDelivered() === false
          && Object.keys(pluginTaskConfiguredEnvironment(input.runnerEnvironment)).length > 0);
      let liveAppsIncompatible = false;
      if (!syncPreDescribeIncompatible && !syncPostDescribeIncompatible && usesLiveApps(input.execution)) {
        if (toolCatalogStartup.mode === "deferred" || !previousWarmApps?.reservedDefinitions) {
          liveAppsIncompatible = true;
        } else if (warmAppsChecked) {
          liveAppsIncompatible = !warmAppsMatched;
        } else {
          if (!entry.busy || entry.instructionPreparationRunId === input.execution.binding.runId) {
            prestartWakeBinding();
          }
          liveAppsIncompatible = !await checkWarmAppCatalog();
        }
      }
      if (syncPreDescribeIncompatible || syncPostDescribeIncompatible || liveAppsIncompatible) {
        if (usedCachedEntryDescription) pluginTaskDescription = undefined;
        await timeController("retire_warm_entry", () => retireWarmEntry(warmSessionId, entry));
      } else {
        if (entry.busy && entry.instructionPreparationRunId !== input.execution.binding.runId) throw new Error("native_session_supervisor_busy");
        if (entry.instructionWorkingCopy?.runId && entry.instructionPreparationRunId !== input.execution.binding.runId) {
          throw new Error("native_instruction_materialization_not_claimed");
        }
        if (entry.instructionPreparationRunId !== undefined && await timeController("instruction_copy_check", () => (executionContext
          ? executionContext.wait(() => entry.instructionWorkingCopy!.hasChanges()) : entry.instructionWorkingCopy!.hasChanges()))) {
          entry.closeOnReleaseReason = "warm instruction copy changed during preparation";
          try {
            await timeController("retire_warm_entry", () => closeWarmNativeSession(entry, entry.closeOnReleaseReason!, {
              timeController,
              sameSandboxRetirementTarget: input.runnerExecutionTarget,
            }));
            forgetWarmNativeSession(warmSessionId, entry);
          } finally { entry.busy = false; }
          throw new Error("native_instruction_preparation_copy_changed");
        }
        entry.instructionPreparationRunId = undefined;
        entry.instructionWorkingCopy = input.instructionWorkingCopy?.checkpointWarm ? undefined : input.instructionWorkingCopy;
        entry.busy = true;
        entry.ownerToken = warmSessionOwnerToken;
        reusingReleasedRunner = entry.released === true;
        entry.released = false;
        entry.environmentId =
          input.runnerExecutionTarget?.environmentId ?? null;
        if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
        existingWarmSession = entry.session;
        matchedWarmEntry = entry;
        const relaunchOwner = reusingReleasedRunner && pluginTaskDescription?.resumeIdentityVersion === 1
          ? pluginTaskSessionOwners.get(entry.session) : undefined;
        if (relaunchOwner?.driver.releaseResume && releasedSource) {
          try {
            const checkpoint = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, {
              executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
              installableRoutinesEnabled: input.installableRoutinesEnabled === true,
              codeModeEnabled: input.codeModeEnabled === true,
              interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
            });
            const retired = checkpoint && entry.session.retireReleasedController
              ? await timeController("retire_released_controller", () => entry.session.retireReleasedController!())
              : null;
            if (retired) {
              if (canonicalJson(retired.source) !== canonicalJson(releasedSource)) throw new Error("native_session_released_source_mismatch");
              relaunchReleased = { owner: relaunchOwner, ...retired };
              existingWarmSession = undefined;
              matchedWarmEntry = undefined;
              persistedWarmSession = checkpoint;
            }
          } catch (error) {
            if (lifecyclePolicy.mode === "warm") {
              await releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true).catch(() => undefined);
            }
            throw error;
          }
        }
        const emitReuse = () => timeController("startup_reuse_emit", async () => {
          await emitStartupReuse(input.onEvent, "runner", relaunchReleased
            ? { state: "fresh", reason: "replacement" } : { state: "reused", reason: "verified_reuse" });
          executionContext?.assertOpen();
          await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
          trace.setBudgetStart("warm");
        });
        try {
          if (executionContext) await executionContext.wait(emitReuse); else await emitReuse();
        } catch (error) {
          if (lifecyclePolicy.mode === "warm") {
            await releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true).catch(() => undefined);
          }
          throw error;
        }
        githubAccess = entry.githubAccess;
      }
    } else {
      if (
        replacedPluginTaskPriorId &&
        !pluginCheckpointUnavailableConfirmed &&
        !retainedTransition &&
        !priorOwnerRetired &&
        !pluginCheckpointSettlementVerified
      ) {
        persistedWarmSession = null;
        throw new Error("runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: settlement_unverified");
      }
      persistedWarmSession = loadWarmNativeCheckpoint(
        input.execution,
        warmConfigDigest,
        {
          executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
          installableRoutinesEnabled: input.installableRoutinesEnabled === true,
          codeModeEnabled: input.codeModeEnabled === true,
          interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
          requireSettledPredecessor: Boolean(replacedPluginTaskPriorId),
        },
      );
      let replacementCheckpointRefusal: string | null = null;
      if (
        persistedWarmSession === null &&
        !pluginCheckpointUnavailableConfirmed &&
        pluginCheckpointSettlementVerified &&
        !portableSource &&
        input.runnerExecutionTarget?.kind === "remote" &&
        input.runnerExecutionTarget.transport === "sandbox" &&
        Boolean(input.runnerExecutionTarget.runnerTask) &&
        input.runnerExecutionTarget.sandboxLeaseAcquisition?.outcome === "replacement"
      ) {
        const replacement = await resolveReplacementWarmCheckpoint({
          db: input.db,
          execution: input.execution,
          toolRefreshOnResume: input.toolRefreshOnResume,
          installableRoutinesEnabled: input.installableRoutinesEnabled === true,
          codeModeEnabled: input.codeModeEnabled === true,
          interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        });
        persistedWarmSession = replacement.checkpoint;
        replacementCheckpointRefusal = replacement.refusal;
      }
      if (
        replacedPluginTaskPriorId &&
        !pluginCheckpointUnavailableConfirmed &&
        !retainedTransition &&
        !priorOwnerRetired &&
        !persistedWarmSession &&
        replacementCheckpointRefusal
      ) {
        throw new Error(`runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: ${replacementCheckpointRefusal}`);
      }
      if (replacedPluginTaskPriorId && persistedWarmSession) {
        await emitStartupReuse(input.onEvent, "runner", { state: "fresh", reason: "replacement" });
      }
    }
  }
  if ((claimedStartupContext && executionContext !== claimedStartupContext) || (executionContext && !existingWarmSession && !remoteWarmRecovery?.releasedSource)) {
    if (claimedStartupContext && !claimedStartupContextCleared) {
      await timeController("startup_context_fallback", finishStartupContextForFallback);
    } else {
      await finishStartupContextForFallback();
    }
  }
  async function resolvePendingGovernedWait(options: { midTurn?: boolean } = {}) {
    const interaction = await readPendingGovernedWaitInteraction(input.db, {
      ...input.execution.binding,
      continuingInteractionIds: continuingPendingInteractionIds(input.execution),
      midTurn: options.midTurn === true,
    });
    if (interaction)
      return nativeGovernedWaitResult({
        interaction,
        completionContract: input.execution.completionContract.contract,
      });
    // A ready connection can become installed after the provider snapshot was
    // pinned. Its already-durable wake is also a valid reason to end this turn.
    const [refresh] = await input.db
      .select({
        id: agentWakeupRequests.id,
        key: agentWakeupRequests.idempotencyKey,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, input.execution.binding.companyId),
          eq(agentWakeupRequests.agentId, input.execution.binding.agentId),
          like(
            agentWakeupRequests.idempotencyKey,
            `connection-intent:tools:${input.execution.binding.runId}:%`,
          ),
          notInArray(agentWakeupRequests.status, [
            "skipped",
            "failed",
            "cancelled",
          ]),
        ),
      )
      .limit(1);
    if (refresh?.key)
      return nativeToolsRefreshWaitResult({
        wakeId: refresh.id,
        key: refresh.key,
        completionContract: input.execution.completionContract.contract,
      });
    const loopKey = toolCallLoopContinuationKey(input.execution.binding.runId);
    const [loop] = await input.db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, input.execution.binding.companyId),
          eq(agentWakeupRequests.idempotencyKey, loopKey),
          notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
        ),
      )
      .limit(1);
    return loop
      ? nativeToolCallLoopWaitResult({
          wakeId: loop.id,
          key: loopKey,
          completionContract: input.execution.completionContract.contract,
        })
      : null;
  }
  const runnerExecution: NativeExecutionInput =
    input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8" && input.useRunnerd && input.runnerExecutionTarget?.kind === "remote"
      ? {
          ...input.execution,
          workspace: {
            ...input.execution.workspace,
            cwd: input.runnerExecutionTarget.remoteCwd,
          },
        }
      : input.execution;
  try {
    const usesPluginTask = input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox" && !!input.runnerExecutionTarget.runnerTask;
    const prepareRunnerEnvironment = async () => {
      if (needsCoreGitHubAccess(input) && input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8") {
        if (!input.execution.workspace.cwd) throw new Error("native_workspace_required");
        githubAccess ??= await timeController("github_access", () => createNativeGitHubAccess({
          scope: input.execution.binding,
          target: input.runnerExecutionTarget,
          cwd: input.execution.workspace.cwd!,
          env: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment, input.runnerExecutionTarget),
          resolveCredentials: (binding) => resolveGitHubOperationCredentials(input.db, binding),
          onLog: input.onLog,
          launcherKey: nativeGitHubLauncherKey(input.execution),
        }));
        executionContext?.assertOpen();
        releaseGitHubRun = githubAccess.activate(input.execution.binding);
        input = { ...input, runnerEnvironment: { ...input.runnerEnvironment, ...githubAccess.env } };
      }
      return input.runnerEnvironment;
    };
    const overlapGitHubPreparation = needsCoreGitHubAccess(input) && input.useRunnerd && input.backend === undefined
      && !existingWarmSession
      && input.runnerExecutionTarget?.kind === "remote"
      && (input.execution.provider.kind === "codex" || input.execution.provider.kind === "opencode" || input.execution.provider.kind === "acpx")
      && input.execution.schema !== "paperclip.native-execution-input.v6"
      && input.execution.schema !== "paperclip.native-execution-input.v8";
    const resolveWake = () => {
      if (prestartedWakePromise) {
        const pending = prestartedWakePromise;
        prestartedWakePromise = undefined;
        return pending;
      }
      return timeController("wake_binding", () => resolveCurrentWakeCommentsBinding(input.db, input.execution.binding));
    };
    const initProducerUsage = () => producerOwnsUsage
      ? timeController("usage_delivery", () => createNativeUsageDelivery(input.db, {
          companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
          runnerInstanceId: effectiveRunnerInstanceId, provider: input.execution.provider,
          billing: resolveNativeBilling(input.execution.provider, input.runnerEnvironment, input.billingIdentity),
        }))
      : Promise.resolve(undefined);
    let expectedCurrentWakeComments: Awaited<ReturnType<typeof resolveCurrentWakeCommentsBinding>>;
    if (!overlapGitHubPreparation) {
      const prepareEnv = () => executionContext ? executionContext.wait(prepareRunnerEnvironment) : prepareRunnerEnvironment();
      const resolveWakeGuarded = () => executionContext ? executionContext.wait(resolveWake) : resolveWake();
      const initUsageGuarded = () => executionContext ? executionContext.wait(initProducerUsage) : initProducerUsage();
      const [envResult, wakeResult, usageResult] = await Promise.allSettled([prepareEnv(), resolveWakeGuarded(), initUsageGuarded()]);
      if (envResult.status === "rejected") throw envResult.reason;
      if (wakeResult.status === "rejected") throw wakeResult.reason;
      if (usageResult.status === "rejected") throw usageResult.reason;
      expectedCurrentWakeComments = wakeResult.value;
      producerUsage = usageResult.value;
    } else {
      const resolveWakeGuarded = () => executionContext ? executionContext.wait(resolveWake) : resolveWake();
      const initUsageGuarded = () => executionContext ? executionContext.wait(initProducerUsage) : initProducerUsage();
      const [wakeResult, usageResult] = await Promise.allSettled([resolveWakeGuarded(), initUsageGuarded()]);
      if (wakeResult.status === "rejected") throw wakeResult.reason;
      if (usageResult.status === "rejected") throw usageResult.reason;
      expectedCurrentWakeComments = wakeResult.value;
      producerUsage = usageResult.value;
    }
    let remoteWarmRecoveryPending = remoteWarmRecovery !== undefined;
    let settledWarmPluginTaskResumeFrom: string | undefined =
      replacedPluginTaskPriorId && persistedWarmSession ? replacedPluginTaskPriorId : undefined;
    const beginRetainedRunAttachment = (session: NativeSession) => () => {
      session.beginRunAttachment?.({ identity: { runId: input.execution.binding.runId, sessionId: session.identity().sessionId,
        companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId, agentId: input.execution.binding.agentId } });
    };
    const createExecutionBackend = () => createRunnerdBackend({
      ...input,
      toolCatalogStartup,
      takeWarmAppTools: warmApps.take,
      onDiagnosticLease: ownDiagnosticLease,
      providerPackAdmissionSource,
      recoveryPurpose: claimedStopCleanup ? "stop_cleanup" : "execution",
      executionContext,
      onAccountingEvent: producerUsage?.capture,
      controllerPersistence: input.runnerExecutionTarget?.kind === "remote" ? {
        bootId: controller.bootId,
        runnerArtifact: restoredController ? { version: restoredController.runnerVersion, digest: restoredController.runnerDigest } : undefined,
      } : undefined,
      ...(overlapGitHubPreparation ? { prepareRunnerEnvironment } : {}),
      preResolvedWakeComments: { value: expectedCurrentWakeComments },
      timeController: backendTimeController,
      // Durable scope and prior-run verification use the controller's
      // canonical workspace identity. createRunnerdBackend separately
      // projects remoteCwd into the provider execution boundary.
      execution: input.execution,
      runnerInstanceId: effectiveRunnerInstanceId,
      pluginTaskDescription,
      settledWarmPluginTaskResumeFrom,
      retainedPluginTaskOwner: existingWarmSession ? pluginTaskSessionOwners.get(existingWarmSession) : relaunchReleased?.owner,
      relaunchReleased: relaunchReleased ? { source: relaunchReleased.source, runner: relaunchReleased.runner } : undefined,
      onPluginTaskOwner: owner => {
        if (relaunchReleased && !relaunchReleased.owner) relaunchReleased.owner = owner;
        else if (remoteWarmRecovery?.releasedSource && !releasedRecoveryOwner) releasedRecoveryOwner = owner;
      },
      beginRetainedRunAttachment: existingWarmSession && reusingReleasedRunner ? beginRetainedRunAttachment(existingWarmSession) : undefined,
      durableEnvironmentLeaseId: durableRunnerBinding?.environmentLeaseId,
      remoteWarmRecovery: remoteWarmRecovery ? (recovery => ({
        ...recovery,
        revalidate: async () => {
          if (remoteWarmRecoveryPending) await recovery.revalidate(leaseOwner);
        },
      }))(remoteWarmRecovery) : undefined,
      trace,
      toolTrace,
    });
    const activateSettledWarmPluginTaskRelaunch = async (options: {
      recovery: NonNullable<typeof remoteWarmRecovery>;
      resumeFrom: string;
      replacementDescription?: PluginTaskDescription;
    }) => {
      existingWarmSession = undefined;
      matchedWarmEntry = undefined;
      relaunchReleased = undefined;
      releasedRecoveryOwner = undefined;
      if (options.replacementDescription) {
        pluginTaskDescription = options.replacementDescription;
      }
      settledWarmPluginTaskResumeFrom = options.resumeFrom;
      await finishStartupContextForFallback();
      persistedWarmSession = rebindWarmNativeCheckpointForExecution(options.recovery.checkpoint, input.execution);
      remoteWarmRecovery = undefined;
      remoteWarmRecoveryPending = false;
      await emitStartupReuse(input.onEvent, "runner", { state: "fresh", reason: "replacement" });
      await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
      trace.setBudgetStart("warm");
    };
    const releasedRecovery = remoteWarmRecovery;
    if (releasedRecovery?.releasedSource && releasedRecovery.releasedSourceRunner && releasedRecovery.reuseProcess
        && !releasedRecovery.portableSourceTaskId && pluginTaskDescription?.resumeIdentityVersion === 1 && warmConfigDigest !== null) {
      const checkpoint = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, {
        executionTargetKind: "remote",
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
      });
      if (checkpoint) {
        if (executionContext) await executionContext.wait(() => releasedRecovery.revalidate(leaseOwner));
        else await releasedRecovery.revalidate(leaseOwner);
        relaunchReleased = { source: releasedRecovery.releasedSource, runner: releasedRecovery.releasedSourceRunner };
        persistedWarmSession = checkpoint;
        remoteWarmRecovery = undefined;
        remoteWarmRecoveryPending = false;
        await emitStartupReuse(input.onEvent, "runner", { state: "fresh", reason: "replacement" });
        executionContext?.assertOpen();
        await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
        trace.setBudgetStart("warm");
        if (executionContext) await finishStartupContextForFallback();
      }
    }
    const tryFastPathWarmAttach = async (): Promise<ManagedRunnerdBackend | null> => {
      if (toolCatalogStartup.mode === "deferred") return null;
      const target = input.runnerExecutionTarget ?? { kind: "local" as const };
      const remoteTarget = target.kind === "remote" ? target : null;
      const warmState = matchedWarmEntry?.warmAttachState;
      const pinnedSkills = new Set(
        "runtimeContext" in input.execution
          ? input.execution.runtimeContext.skills.map((skill) => skill.key)
          : [],
      );
      const currentAssignedMcpKey = computeWarmAssignedMcpKey({
        companyId: input.execution.binding.companyId,
        workMode: input.execution.task.workMode,
        providerKind: input.execution.provider.kind,
        providerAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
        pinnedMcpDigest: "runtimeContext" in input.execution ? input.execution.runtimeContext.mcp.digest : undefined,
        pinnedSkillKeys: [...pinnedSkills],
        runnerEnvironment: input.runnerEnvironment,
      });
      const currentPluginTaskId =
        usesPluginTask && remoteTarget?.transport === "sandbox"
          ? remoteTarget.sandboxLeaseAcquisition?.providerLeaseId
          : undefined;
      const currentPluginCredentialKey =
        usesPluginTask && remoteTarget?.transport === "sandbox"
          ? computeWarmPluginCredentialKey({
              providerKind: input.execution.provider.kind,
              providerAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
              taskId: currentPluginTaskId,
              leaseId: remoteTarget.leaseId,
              managedAiCredentialIdentity: input.managedAiCredentialIdentity,
              managedAiAccountIdentity: input.managedAiAccountIdentity,
              managedAiCredentialHome: input.managedAiCredentialHome,
              hasWriteback: Boolean(input.managedAiCredentialWriteback),
              hasGoogleWriteback: Boolean(input.managedAiCredentialWriteback?.google),
              projectIds: remoteTarget.runnerTaskProjectIds ?? [],
              configuredEnvironment: pluginTaskConfiguredEnvironment(input.runnerEnvironment),
              geminiApiKeyPresent:
                input.execution.provider.kind === "acpx" && input.execution.provider.agent === "antigravity"
                  ? Boolean(input.runnerEnvironment?.GEMINI_API_KEY?.trim())
                  : false,
              openRouterProxyDigest:
                input.execution.provider.kind === "opencode" &&
                (input.runnerEnvironment?.PAPERCLIP_AI_PROXY_BASE_URL?.trim() ||
                  input.runnerEnvironment?.PAPERCLIP_AI_PROXY_TOKEN?.trim() ||
                  input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_URL?.trim() ||
                  input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_TOKEN?.trim())
                  ? nativeSha256({
                      url:
                        input.runnerEnvironment?.PAPERCLIP_AI_PROXY_BASE_URL ??
                        input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_URL ??
                        "",
                      token:
                        input.runnerEnvironment?.PAPERCLIP_AI_PROXY_TOKEN ??
                        input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_TOKEN ??
                        "",
                    })
                  : null,
              lifecycleMode: input.execution.session.lifecyclePolicy.mode,
            })
          : undefined;
      const requiresRemoteOpencodeArtifactStorage = Boolean(
        !usesPluginTask &&
          remoteTarget?.transport === "sandbox" &&
          input.execution.provider.kind === "opencode" &&
          durableNativeHarnessStorage(),
      );
      const fastPathMissReason = explainFastPathWarmSessionAttach({
        useRunnerd: input.useRunnerd === true,
        hasCustomBackend: input.backend !== undefined,
        hasExistingWarmSession: existingWarmSession !== undefined,
        reusingReleasedRunner,
        hasRelaunchReleased: relaunchReleased !== undefined,
        hasRemoteWarmRecovery: remoteWarmRecovery !== undefined,
        hasRestartRecovery: input.restartRecovery !== undefined,
        refreshTools: input.refreshTools,
        toolRefreshOnResume: input.toolRefreshOnResume,
        executionSchema: input.execution.schema,
        currentAssignedMcpKey,
        currentProviderKind: input.execution.provider.kind,
        currentProviderAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
        currentTargetKind: target.kind,
        currentUsesPluginTask: usesPluginTask,
        currentPluginTaskId,
        currentRetainedPluginTaskOwner: existingWarmSession ? pluginTaskSessionOwners.get(existingWarmSession) : undefined,
        currentPluginCredentialKey,
        currentRemoteCwd: remoteTarget?.remoteCwd,
        currentRemoteTransport: remoteTarget?.transport,
        currentRemoteEnvironmentId: remoteTarget?.environmentId ?? null,
        currentRemoteProviderKey: !usesPluginTask && remoteTarget?.transport === "sandbox" ? (remoteTarget.providerKey ?? undefined) : undefined,
        currentRemoteLeaseId: !usesPluginTask && remoteTarget?.transport === "sandbox" ? (remoteTarget.leaseId ?? undefined) : undefined,
        currentRemoteProviderLeaseId: !usesPluginTask && remoteTarget?.transport === "sandbox" ? (remoteTarget.sandboxLeaseAcquisition?.providerLeaseId ?? undefined) : undefined,
        requiresRemoteOpencodeArtifactStorage,
        managedAiCredentialHome: input.managedAiCredentialHome,
        managedAiAccountIdentity: input.managedAiAccountIdentity,
        managedAiCredentialIdentity: input.managedAiCredentialIdentity,
        hasManagedAiCredentialWriteback: Boolean(input.managedAiCredentialWriteback),
        currentInstallableRoutinesEnabled: input.installableRoutinesEnabled === true,
        currentCodeModeEnabled: input.codeModeEnabled === true,
        currentInteractiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        warmAttachState: warmState
          ? {
              ...warmState,
              hasRemoteCheckpoint: Boolean(warmState.createRemoteCheckpoint),
              hasRemoteCredentialTarget: Boolean(warmState.remoteCredentialTarget),
            }
          : undefined,
      });
      if (fastPathMissReason !== null || !warmState) {
        lastFastPathOutcome = { hit: false, missReason: fastPathMissReason ?? "no_warm_attach_state" };
        return null;
      }
      const assignedMcpUrl = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_URL;
      const assignedMcpToken = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_TOKEN;
      const assignedMcpName = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_NAME;
      const hasAssignedMcp = Boolean(assignedMcpName || assignedMcpUrl || assignedMcpToken);
      const firstPartyOnly = input.execution.provider.kind === "grok_bot";
      const museRuntime = input.execution.provider.kind === "muse";
      const currentAssignedMcpTokenDigest = assignedMcpToken ? nativeSha256(assignedMcpToken) : null;
      const needsAssignedMcpRebind =
        hasAssignedMcp &&
        !firstPartyOnly &&
        !museRuntime &&
        currentAssignedMcpTokenDigest !== warmState.assignedMcpTokenDigest;
      let assignedGatewayPublicId: string | undefined;
      const missFastPath = (reason: string): null => {
        lastFastPathOutcome = { hit: false, missReason: reason };
        return null;
      };
      if (needsAssignedMcpRebind) {
        if (!assignedMcpName?.trim() || !assignedMcpUrl?.trim() || !assignedMcpToken?.trim()) {
          return missFastPath("assigned_mcp_env_incomplete");
        }
        try {
          assignedGatewayPublicId = new URL(assignedMcpUrl).pathname.match(/^\/mcp\/gateways\/([a-zA-Z0-9_-]+)$/)?.[1];
        } catch {
          return missFastPath("assigned_mcp_url_invalid");
        }
        if (!assignedGatewayPublicId) return missFastPath("assigned_mcp_gateway_id_missing");
      }
      const pinnedMcpDigest = "runtimeContext" in input.execution ? input.execution.runtimeContext.mcp.digest : undefined;
      if (needsAssignedMcpRebind && !pinnedMcpDigest?.trim()) {
        return missFastPath("assigned_mcp_digest_missing");
      }
      const [[reviewRun], reboundAssignedMcp, remoteBackupOwner] = await Promise.all([
        input.db
          .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, input.execution.binding.runId),
              eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            ),
          )
          .limit(1),
        usesLiveApps(input.execution) ? Promise.resolve(null) : needsAssignedMcpRebind
          ? timeController("assigned_mcp", () =>
              warmState.assignedMcpHandle.borrowForRun({
                gatewayPublicId: assignedGatewayPublicId!,
                bearerToken: assignedMcpToken!,
                expectedAssignmentDigest: pinnedMcpDigest!,
              }),
            )
          : Promise.resolve(warmState.assignedMcpHandle.borrow() ?? null),
        !usesPluginTask && remoteTarget && durableNativeHarnessStorage()
          ? nativeHarnessBackupOwner(input.db, {
              ...input.execution.binding,
              bootId: controller.bootId,
            })
          : Promise.resolve(null),
      ]);
      if (readNativeReviewAssignmentContext(reviewRun?.contextSnapshot)) {
        return missFastPath("native_review_run");
      }
      if (needsAssignedMcpRebind && !reboundAssignedMcp) {
        return missFastPath("assigned_mcp_rebind_declined");
      }
      executionContext?.assertOpen();
      const sessionScopeId = nativeSessionScopeKey(input.execution);
      const rawPluginTask = remoteTarget?.transport === "sandbox" ? remoteTarget.runnerTask : undefined;
      const pluginTask = rawPluginTask && executionContext
        ? (operation: unknown, options?: { expectedTaskId?: string }) => {
            const startupOperation = ["describe", "prepare", "check_project_auth", "connection"].includes(String(record(operation).kind));
            if (startupOperation) executionContext?.signal.throwIfAborted();
            return rawPluginTask(operation, {
              ...options,
              ...(executionContext?.active && startupOperation ? { executionContext } : {}),
            });
          }
        : rawPluginTask;
      if (usesPluginTask) {
        if (!pluginTask || remoteTarget?.transport !== "sandbox" || !warmState.pluginTaskOwner || !warmState.pluginTaskOwnerInputBase || !warmState.pluginTaskDescription) {
          return missFastPath("plugin_task_state_incomplete");
        }
        if (input.runnerIngressAuthorized !== true) throw new Error("runner_ingress_unavailable");
        const description = warmState.pluginTaskDescription;
        if (
          input.managedAiCredentialWriteback &&
          warmState.pluginTaskOwnerInputBase.accountIdentity &&
          remoteTarget.leaseId !== warmState.pluginTaskLeaseId
        ) {
          if (!remoteTarget.leaseId) throw new Error("Plugin Runner credential lease unavailable");
          await timeController("plugin_task_credential_handoff", () =>
            registerPluginTaskCredentialHandoff(
              input.db,
              { companyId: input.execution.binding.companyId, leaseId: remoteTarget.leaseId! },
              warmState.pluginTaskOwnerInputBase!.accountIdentity!,
              input.managedAiCredentialWriteback!,
              warmState.pluginTaskOwnerInputBase!.credential?.type === "auth-file"
                ? warmState.pluginTaskOwnerInputBase!.credential.provider
                : undefined,
            ),
          );
          warmState.pluginTaskLeaseId = remoteTarget.leaseId;
        }
        const harness = input.execution.provider.kind === "acpx" ? input.execution.provider.agent : input.execution.provider.kind;
        const root = runnerdStateRoot(input.execution);
        const currentGithubBroker = input.runnerEnvironment?.PAPERCLIP_GITHUB_BROKER_TOKEN
          ? {
              url: input.runnerEnvironment.PAPERCLIP_GITHUB_BROKER_URL ?? "",
              token: input.runnerEnvironment.PAPERCLIP_GITHUB_BROKER_TOKEN,
            }
          : undefined;
        warmState.pluginTaskOwner.rebind({
          ...warmState.pluginTaskOwnerInputBase,
          githubBroker: currentGithubBroker,
          task: pluginTask,
          executionContext: executionContext?.pluginSupported ? executionContext : undefined,
          authorityRunId: description.releaseResumeVersion === 1 ? input.execution.binding.runId : undefined,
          relaunch: undefined,
          releasedSource: undefined,
          releasedSourceRunner: undefined,
          sessionHandoff: false,
          adoptIdentity: undefined,
          resumeFrom: undefined,
          onCredentialsUpdated: event => appendNativeCredentialUpdate(input.db, {
            companyId: input.execution.binding.companyId,
            agentId: input.execution.binding.agentId,
            normalizedSessionId: nativeSessionKey(input.execution),
            runnerInstanceId: warmState.pluginTaskOwnerInputBase?.priorIdentity?.runnerInstanceId ?? effectiveRunnerInstanceId,
            event,
            liveWriteback: warmState.pluginTaskLiveWriteback ? {
              provider: harness,
              synchronize: () => syncPluginTaskCredentialHandoff(input.db, {
                companyId: input.execution.binding.companyId,
                leaseId: remoteTarget.leaseId!,
                expectedTaskId: description.taskId,
              }, async accountIdentity => {
                const snapshot = environmentTaskResultSchema.parse(
                  await pluginTask({ kind: "credentials", accountIdentity }, { expectedTaskId: description.taskId }),
                );
                if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
                return snapshot.credential;
              }),
            } : undefined,
          }),
          onSessionRetained: async state => {
            await input.db.transaction(async tx => {
              const saved = await tx.update(environmentLeases).set({
                metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
                  runnerTaskSessionRetained: true,
                  runnerTaskIdentity: formatRunnerTaskIdentityMetadata(state),
                })}::jsonb`,
              })
                .where(and(
                  eq(environmentLeases.id, remoteTarget.leaseId!),
                  eq(environmentLeases.companyId, input.execution.binding.companyId),
                  eq(environmentLeases.providerLeaseId, description.taskId),
                ))
                .returning({ id: environmentLeases.id });
              if (saved.length !== 1) throw new Error("Plugin Runner physical task changed");
              savePluginRunnerCheckpoint(root, state, state);
            });
          },
          onDispatched: input.onTaskDispatched,
          mapReattachmentError: error => withRemoteRunnerTurnProof(error, root),
        });
      }
      const connectorAssignments = input.execution.provider.kind !== "muse"
        ? connectorToolDefinitionsForSkills(pinnedSkills)
        : [];
      const cloudArtifactRoot = input.execution.provider.kind === "cursor_cloud"
        ? join(runnerdStateRoot(input.execution), "cursor-cloud", "artifacts")
        : undefined;
      if (!usesPluginTask && remoteTarget?.transport === "sandbox" && !remoteTarget.runner) {
        return missFastPath("remote_runner_missing");
      }
      const activeRemoteCommandRunner =
        !usesPluginTask && remoteTarget?.transport === "sandbox" && remoteTarget.runner
          ? remoteTarget.runner
          : undefined;
      const activeRemoteWorkspaceBindings =
        !usesPluginTask && remoteTarget?.remoteCwd && activeRemoteCommandRunner
          ? createRemoteWorkspaceBindings(remoteTarget.remoteCwd, activeRemoteCommandRunner)
          : warmState.remoteWorkspaceBindings;
      const authority = new PaperclipRunnerToolAuthority(input.db, {
        apiUrl: resolveLocalRuntimeApiUrl(),
        runAttachReservedBytes: nativeRunAttachReservedBytes(input.execution),
        responsibilitiesEnabled: input.responsibilitiesEnabled === true,
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        connectorAssignments,
        assignedMcpTools: warmApps.take() ?? reboundAssignedMcp ?? undefined,
        assignedToolResultPresentation: input.execution.provider.kind === "acpx" && input.execution.provider.agent === "claude"
          ? "claude" : undefined,
        companyId: input.execution.binding.companyId,
        issueId: input.execution.binding.issueId,
        runId: input.execution.binding.runId,
        agentId: input.execution.binding.agentId,
        normalizedSessionId: nativeSessionKey(input.execution),
        pinnedMcpDigest: "runtimeContext" in input.execution ? input.execution.runtimeContext.mcp.digest : undefined,
        workMode: input.execution.task.workMode,
        runtimeContext: "runtimeContext" in input.execution ? input.execution.runtimeContext : undefined,
        workspaceBridge: false,
        taskAttachmentRead: false,
        dotRuntime: false,
        firstPartyOnly,
        museRuntime,
        workspaceRoot: cloudArtifactRoot ?? remoteTarget?.remoteCwd ?? input.execution.workspace.cwd ?? undefined,
        executionTargetKind: target.kind,
        installRemoteArtifact: usesPluginTask
          ? warmState.pluginWorkspaceBindings?.installRemoteArtifact
          : activeRemoteWorkspaceBindings?.installRemoteArtifact,
        extractRemoteGitPatch: usesPluginTask
          ? warmState.pluginWorkspaceBindings?.extractRemoteGitPatch
          : activeRemoteWorkspaceBindings?.extractRemoteGitPatch,
        imageGeneration: usesPluginTask
          ? undefined
          : imageGenerationBindingForRun({ providerKind: input.execution.provider.kind, contextSnapshot: reviewRun?.contextSnapshot }),
        readRemoteWorkspaceFile: usesPluginTask ? undefined : activeRemoteWorkspaceBindings?.readRemoteWorkspaceFile,
        readRemoteApiFile: usesPluginTask
          ? warmState.pluginWorkspaceBindings?.readRemoteApiFile
          : activeRemoteWorkspaceBindings?.readRemoteApiFile,
        readRemoteTaskFile: usesPluginTask ? warmState.pluginWorkspaceBindings?.readRemoteTaskFile : undefined,
        streamRemoteApiFile: usesPluginTask ? undefined : activeRemoteWorkspaceBindings?.streamRemoteApiFile,
        currentWakeComments: expectedCurrentWakeComments ?? undefined,
        chatAttachmentReadScope: input.chatAttachmentReadScope,
        stopTaskForReassignment: input.stopTaskForReassignment,
        syncIssueExternalObjects: input.syncIssueExternalObjects,
        enqueueWakeup: input.enqueueWakeup,
      });
      const authorityEpoch = new SessionAuthorityEpoch(
        input.execution.binding.runId,
        authority,
        toolTrace,
        producerUsage?.capture,
        sessionToolAuthorityEpochs.get(sessionScopeId),
        trace,
      );
      executionContext?.assertOpen();
      const priorAuthorityEpoch = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (priorAuthorityEpoch && priorAuthorityEpoch !== authorityEpoch) {
        priorAuthorityEpoch.revoke();
      }
      sessionToolAuthorityEpochs.set(sessionScopeId, authorityEpoch);
      if (remoteBackupOwner) {
        sessionHarnessBackupOwners.set(authorityEpoch, remoteBackupOwner);
      }
      if (!usesPluginTask && target.kind === "remote" && warmState.createRemoteCheckpoint) {
        sessionAttachmentRegistrationContexts.set(sessionScopeId, input.execution.binding.runId, {
          checkpoint: warmState.createRemoteCheckpoint({
            execution: input.execution,
            runnerInstanceId: effectiveRunnerInstanceId,
            remoteLeaseId: remoteTarget?.transport === "sandbox" ? (remoteTarget.leaseId ?? undefined) : undefined,
            remoteProviderLeaseId:
              remoteTarget?.transport === "sandbox"
                ? (remoteTarget.sandboxLeaseAcquisition?.providerLeaseId ?? undefined)
                : undefined,
            reusableLeaseConfigured:
              remoteTarget?.transport === "sandbox" ? remoteTarget.reusableLeaseConfigured : undefined,
            remoteCommandRunner: activeRemoteCommandRunner,
            trace,
            onLog: input.onLog,
          }),
          trace,
          onLog: input.onLog,
        });
      }
      const fastPathRemoteCredentialTarget = warmState.remoteCredentialTarget
        ? {
            root: warmState.remoteCredentialTarget.root,
            runner: activeRemoteCommandRunner ?? warmState.remoteCredentialTarget.runner,
          }
        : undefined;
      const fastPathCredentials = !usesPluginTask
        ? prepareNativeCredentialWriteback({
            runId: input.execution.binding.runId,
            db: input.db,
            companyId: input.execution.binding.companyId,
            binding: input.managedAiCredentialWriteback,
            provider: input.execution.provider,
            sessionId: nativeSessionKey(input.execution),
            root: runnerdStateRoot(input.execution),
            preconfiguredHome: warmState.preconfiguredHome === true,
            destinationHome: input.managedAiCredentialHome,
            remote: fastPathRemoteCredentialTarget,
          })
        : undefined;
      const fastPathCredentialUpdates = fastPathCredentials
        ? createNativeCredentialUpdateOwner(event => appendNativeCredentialUpdate(input.db, {
            companyId: input.execution.binding.companyId,
            agentId: input.execution.binding.agentId,
            normalizedSessionId: nativeSessionKey(input.execution),
            runnerInstanceId: effectiveRunnerInstanceId,
            event,
            liveWriteback: fastPathCredentials.liveWriteback,
          }))
        : undefined;
      const fastPathBoundSessions = new WeakSet<NativeSession>();
      lastFastPathOutcome = { hit: true };
      return {
        descriptor: () => warmState.descriptor(),
        openSession: () => Promise.reject(new Error("native_warm_direct_attach_cannot_open_session")),
        recoverSession: () => Promise.reject(new Error("native_warm_direct_attach_cannot_recover_session")),
        bindManagedSession: (session, options) => {
          if (usesPluginTask && warmState.pluginTaskOwner && (!options?.releaseResumeOnly || warmState.pluginTaskDescription?.releaseResumeVersion === 1)) {
            pluginTaskSessionOwners.set(session, warmState.pluginTaskOwner);
          }
          fastPathCredentialUpdates?.bindSession(session);
          if (fastPathCredentials?.bindTurn && !fastPathBoundSessions.has(session)) {
            fastPathBoundSessions.add(session);
            return fastPathCredentials.bindTurn(session);
          }
          return session;
        },
        bindDiagnosticSession: (session) => {
          const retained = nativeSessionDiagnostics(session);
          if (retained) {
            const lease = retained.activate({
              companyId: input.execution.binding.companyId,
              runId: input.execution.binding.runId,
              sessionScope: sessionScopeId,
            }, input.onLog);
            ownDiagnosticLease(lease);
          }
        },
        providerAdmissionRequired: () => false,
        warmAttachState: warmState,
      };
    };
    let runnerdBackend =
      input.useRunnerd && input.backend === undefined
        ? await timeController("backend_setup", async () => {
            const fastPath = await (executionContext ? executionContext.wait(tryFastPathWarmAttach) : tryFastPathWarmAttach());
            if (fastPath) return fastPath;
            return executionContext ? executionContext.wait(createExecutionBackend) : createExecutionBackend();
          })
        : null;
    const controlPlaneStatePath =
      usesPluginTask && remoteWarmRecovery && !remoteWarmRecovery.portableSourceTaskId
        ? resolve(scopedRunnerdStateRoot(input.execution), "control-plane", "control-plane-state.json")
        : null;
    let releasedRecoveryUnavailable: Error | undefined;
    let recovered: Awaited<ReturnType<NonNullable<NonNullable<typeof runnerdBackend>["recoverSession"]>>> | undefined;
    if (remoteWarmRecovery) {
      const recovery = remoteWarmRecovery;
      if (executionContext) await executionContext.wait(() => recovery.revalidate(leaseOwner));
      else await recovery.revalidate(leaseOwner);
      const preRecoveryControlPlaneStateBytes =
        controlPlaneStatePath && existsSync(controlPlaneStatePath)
          ? readFileSync(controlPlaneStatePath)
          : null;
      let recoverThrown: unknown;
      try {
        recovered = await runnerdBackend?.recoverSession?.(remoteWarmRecovery.checkpoint, {
          signal: executionContext?.signal ?? new AbortController().signal,
        });
      } catch (error) {
        if (!recovery.releasedSource || !(error instanceof Error) || error.message !== "native_runner_reuse_unavailable") {
          recoverThrown = error;
        } else {
          releasedRecoveryUnavailable = error;
        }
      }
      if (!releasedRecoveryUnavailable && (!recovered?.recovered || !recovered.session)) {
        const failureCause = recoverThrown ?? recovered?.cause;
        const settledExitState =
          usesPluginTask && !recovery.portableSourceTaskId
            ? readSettledPluginRunnerTaskExitState(failureCause)
            : undefined;
        const target = input.runnerExecutionTarget;
        if (settledExitState) {
          const relaunchResult = await retireAndRelaunchSettledWarmPluginTask({
            target,
            warmConfigDigest,
            pluginTaskDescriptionTaskId: pluginTaskDescription?.taskId,
            recovery,
            recovered,
            failureCause,
            controlPlaneStatePath,
            preRecoveryControlPlaneStateBytes,
            rotateStartupContext: rotateStartupContextForReplacement,
            activateRelaunch: ({ resumeFrom, replacementDescription }) =>
              activateSettledWarmPluginTaskRelaunch({
                recovery,
                resumeFrom,
                replacementDescription,
              }),
            createBackend: createExecutionBackend,
            signal: executionContext?.signal,
          });
          if (relaunchResult.kind === "relaunched") {
            runnerdBackend = relaunchResult.backend;
            settledWarmRunnerRelaunchBackends.add(runnerdBackend);
          } else if (relaunchResult.kind === "unproven") {
            throw relaunchResult.error;
          } else if (recoverThrown !== undefined) {
            throw recoverThrown;
          }
        } else if (recoverThrown !== undefined) {
          throw recoverThrown;
        }
      }
    }
    if (remoteWarmRecovery && !releasedRecoveryUnavailable) {
      if (!recovered?.recovered || !recovered.session) {
        throw createRemoteWarmSessionUnprovenError(remoteWarmRecovery, recovered);
      }
      const movedSession = remoteWarmRecovery.portableSourceTaskId !== undefined;
      const relaunchedWarmRunner = runnerdBackend ? settledWarmRunnerRelaunchBackends.has(runnerdBackend) : false;
      // A portable resume already starts a new Runner. Its run attachment
      // prepares the current tools and runtime on the verified target.
      if (movedSession || remoteWarmRecovery.reuseProcess) {
        existingWarmSession = recovered.session;
        await emitStartupReuse(input.onEvent, "runner", movedSession || relaunchedWarmRunner
          ? { state: "fresh", reason: "replacement" } : { state: "reused", reason: "verified_reuse" });
        await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
        if (!movedSession) trace.setBudgetStart("warm");
        persistedWarmSession = null;
      } else {
        await recovered.session.close({ reason: "recovered warm session requires current process configuration" });
        if (executionContext) await finishStartupContextForFallback();
        // Closing an externally persisted controller leaves an identity marker,
        // not its attachment template. The next backend must rotate the saved
        // PRP authority from the committed suspension checkpoint.
        const suspendedController = await restoreNativeRunnerCheckpoint(input.db,
          remoteWarmRecovery.previousExecution.binding, scopedRunnerdStateRoot(input.execution),
          nativeSessionKey(input.execution));
        if (!suspendedController) throw new Error("native_runner_checkpoint_missing_after_suspension");
        const verifiedConfigDigest = nativeSessionConfigDigest(
          remoteWarmRecovery.previousExecution,
          {
            executionTargetKind: "remote",
            installableRoutinesEnabled: input.installableRoutinesEnabled === true,
            codeModeEnabled: input.codeModeEnabled === true,
            interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
          },
        );
        persistWarmNativeCheckpoint(remoteWarmRecovery.previousExecution, verifiedConfigDigest, await recovered.session.snapshot());
        persistedWarmSession = loadWarmNativeCheckpoint(input.execution, verifiedConfigDigest, {
          executionTargetKind: "remote",
          installableRoutinesEnabled: input.installableRoutinesEnabled === true,
          codeModeEnabled: input.codeModeEnabled === true,
          interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        });
        runnerdBackend = await createRunnerdBackend({
          ...input,
          toolCatalogStartup,
          pluginTaskDescription: undefined,
          onDiagnosticLease: ownDiagnosticLease,
          providerPackAdmissionSource,
          recoveryPurpose: claimedStopCleanup ? "stop_cleanup" : "execution",
          onAccountingEvent: producerUsage?.capture,
          runnerInstanceId: effectiveRunnerInstanceId,
          controllerPersistence: input.runnerExecutionTarget?.kind === "remote" ? { bootId: controller.bootId } : undefined,
          durableEnvironmentLeaseId: durableRunnerBinding?.environmentLeaseId,
          preResolvedWakeComments: { value: expectedCurrentWakeComments },
          timeController: backendTimeController,
          trace,
          toolTrace,
        });
      }
      if (remoteWarmRecovery?.releasedSource && executionContext?.active && executionContext === startupForAdmission?.executionContext) {
        executionContext.extendDeadline(Math.floor(Math.min(
          warmSandboxExecutionContextTimeoutMs(input.execution, false),
          startupForAdmission!.executionLeaseRenewal!.remainingMs(),
        )));
      }
    }
    const readRemoteCleanupLease = async () => input.runnerExecutionTarget?.kind === "remote" &&
        input.runnerExecutionTarget.transport === "sandbox" && input.runnerExecutionTarget.leaseId
      ? await input.db.select({ provider: environmentLeases.provider, providerLeaseId: environmentLeases.providerLeaseId })
          .from(environmentLeases).where(and(
            eq(environmentLeases.companyId, input.execution.binding.companyId),
            eq(environmentLeases.id, input.runnerExecutionTarget.leaseId),
          )).then(rows => rows[0])
      : null;
    const cachedRemoteCleanupLease =
      existingWarmSession &&
      input.runnerExecutionTarget?.kind === "remote" &&
      input.runnerExecutionTarget.transport === "sandbox" &&
      input.runnerExecutionTarget.leaseId &&
      matchedWarmEntry?.warmAttachState?.remoteCleanupLease &&
      matchedWarmEntry.warmAttachState.remoteCleanupLease.leaseId === input.runnerExecutionTarget.leaseId
        ? {
            provider: matchedWarmEntry.warmAttachState.remoteCleanupLease.provider,
            providerLeaseId: matchedWarmEntry.warmAttachState.remoteCleanupLease.providerLeaseId,
          }
        : undefined;
    let remoteCleanupLease =
      targetLease &&
      portableTarget?.leaseId &&
      input.runnerExecutionTarget?.kind === "remote" &&
      input.runnerExecutionTarget.transport === "sandbox" &&
      input.runnerExecutionTarget.leaseId === portableTarget.leaseId
        ? { provider: targetLease.provider, providerLeaseId: targetLease.providerLeaseId }
        : cachedRemoteCleanupLease ?? (await readRemoteCleanupLease());
    const continueAfterUnavailableReuse = async (error: unknown, recovering = false) => {
      const target = input.runnerExecutionTarget;
      const releasedRecovery = recovering && remoteWarmRecovery?.releasedSource ? remoteWarmRecovery : undefined;
      const retainedOwner = existingWarmSession ? pluginTaskSessionOwners.get(existingWarmSession)
        : relaunchReleased?.owner ?? (releasedRecovery ? releasedRecoveryOwner : undefined);
      if (!(error instanceof Error) || error.message !== "native_runner_reuse_unavailable" || !retainedOwner
        || retainedOwner.retiredBeforeClaim() !== true
        || (remoteWarmRecovery && !releasedRecovery) || warmConfigDigest === null || target?.kind !== "remote" || target.transport !== "sandbox"
        || !target.runnerTask || runnerdBackend === null) return false;
      const retainedTaskId = target.sandboxLeaseAcquisition?.providerLeaseId;
      if (existingWarmSession) await existingWarmSession.close({ reason: "retained Runner was unavailable for reuse" });
      else if (warmSessionId !== null) {
        const retired = warmNativeSessions.get(warmSessionId);
        if (retired?.ownerToken === warmSessionOwnerToken) {
          if (retired.idleTimer !== null) clearTimeout(retired.idleTimer);
          forgetWarmNativeSession(warmSessionId, retired);
        }
      }
      relaunchReleased = undefined;
      if (releasedRecovery) {
        if (remoteWarmRecoveryPending) {
          if (executionContext) await executionContext.wait(() => releasedRecovery.revalidate(leaseOwner));
          else await releasedRecovery.revalidate(leaseOwner);
        }
        remoteWarmRecovery = undefined;
        remoteWarmRecoveryPending = false;
        releasedRecoveryOwner = undefined;
        await finishStartupContextForFallback();
      }
      const inspect = () => target.runnerTask!({ kind: "describe" }, executionContext ? { executionContext } : undefined);
      const description = environmentTaskResultSchema.parse(await (executionContext ? executionContext.wait(inspect) : inspect()));
      if (description.kind !== "description" || description.taskId === retainedTaskId) return false;
      existingWarmSession = undefined;
      matchedWarmEntry = undefined;
      pluginTaskDescription = description;
      await finishStartupContextForFallback();
      persistedWarmSession = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, {
        executionTargetKind: target.kind,
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
      });
      runnerdBackend = await createExecutionBackend();
      remoteCleanupLease = await readRemoteCleanupLease();
      return true;
    };
    if (releasedRecoveryUnavailable && !await continueAfterUnavailableReuse(releasedRecoveryUnavailable, true)) throw releasedRecoveryUnavailable;
    const portTarget = input.runnerExecutionTarget;
    if (input.useRunnerd && !input.backend && !existingWarmSession && portTarget?.kind === "remote" && portTarget.transport === "sandbox"
      && portTarget.runner && !portTarget.runnerTask && portTarget.sandboxLeaseAcquisition?.outcome === "resumed"
      && input.restartRecovery?.kind !== "reattach_remote_runner"
      && input.restartRecovery?.kind !== "reattach_existing_runner") {
      const runtimeRoot = posix.join(portTarget.remoteCwd, ".paperclip-runtime", "paperclip-runner");
      const providerLeaseId = portTarget.sandboxLeaseAcquisition?.providerLeaseId ?? null;
      const retirePortHolders = () => retireSandboxRunnerPortHolders({
        db: input.db, companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
        runId: input.execution.binding.runId, runner: portTarget.runner!, runtimeRoot,
        ownSessionRoot: posix.join(runtimeRoot, "sessions", createHash("sha256").update(nativeSessionKey(input.execution)).digest("hex")),
        providerLeaseId, adoptedRunId: remoteWarmRecovery?.identity.runId ?? null,
        retireInProcess: holderRunId => retireInProcessWarmOwnerOnSandbox(holderRunId, providerLeaseId), onLog: input.onLog,
      });
      await trace.measure("runner.port_holders.retire", () => executionContext ? executionContext.wait(retirePortHolders) : retirePortHolders());
    }
    nativeSessionExecuteStartedAtMs = Date.now();
    native = await trace.measure(
      "native.session.execute",
      async () => {
        runnerSessionStartupScope = trace.start("runner.session.startup", {
          parentName: "native.session.execute",
          startedAtMs: nativeSessionExecuteStartedAtMs,
        });
        trace.activate(runnerSessionStartupScope);
        const providerTurnWait = nativeProviderStartedTurns(input.execution.provider)
          ? await nativeProviderTurnWaitOptions(input.db, input.execution.binding) : undefined;
        const runExecution = async () => {
          const stateLossCheckpoint = priorOwnerRetired && !existingWarmSession
            ? (persistedWarmSession ?? await controlPlane.loadSessionCheckpoint())
            : null;
          const target = input.runnerExecutionTarget;
          if (existingWarmSession && target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId) {
            const matchedAttachState = matchedWarmEntry?.warmAttachState;
            const backendAttachState = runnerdBackend?.warmAttachState;
            const taskId = target.sandboxLeaseAcquisition?.providerLeaseId
              ?? matchedAttachState?.pluginTaskId
              ?? backendAttachState?.pluginTaskId;
            if (taskId) {
              const leaseBinding: AttachedPluginTaskLeaseBinding = {
                db: input.db,
                companyId: input.execution.binding.companyId,
                leaseId: target.leaseId,
                runId: input.execution.binding.runId,
                taskId,
                syncOnControlPlaneAttach: true,
              };
              matchedAttachState?.setAttachedPluginTaskLease?.(leaseBinding);
              if (backendAttachState && backendAttachState !== matchedAttachState) {
                backendAttachState.setAttachedPluginTaskLease?.(leaseBinding);
              }
            }
          }
          return executeNativeSession({
            resumeInterruptedTurn: input.restartRecovery?.kind === "resume_dead_runner"
              || input.restartRecovery?.kind === "reattach_remote_runner" || scheduledResumeContinuation,
            providerTurnWait,
            getFreshSessionHandoff: isAntigravitySwarmExecution(input.execution) ? undefined : input.getFreshSessionHandoff,
            // A failed seal commits nothing: the messages stay queued for the
            // turn boundary instead of failing this run before its turn.
            // A swarm turn's instruction is only the user's recorded request:
            // no wake attachments, queued messages or handoff text join it.
            prepareWakeAttachmentPrompt: isAntigravitySwarmExecution(input.execution) ? undefined : input.prepareAttachmentPrompt,
            getFirstTurnQueuedInput: () => isAntigravitySwarmExecution(input.execution) ? Promise.resolve(null) : claimFirstTurnQueuedInput(input.db, input.execution.binding).catch((error) => {
              logger.warn({ err: error, runId: input.execution.binding.runId }, "first-turn queued input was not sealed");
              return null;
            }),
            getUnreadSteeredMessages: () => readUnreadSteeredMessages(input.db, {
              companyId: input.execution.binding.companyId,
              runId: input.execution.binding.runId,
              issueId: input.execution.binding.issueId,
            }),
            onSessionAdmission: async () => {
              if (existingWarmSession) runnerdBackend?.bindDiagnosticSession?.(existingWarmSession);
              // Invalidate prior stop evidence before a backend can spawn.
              await appendHeartbeatRunEvent(input.db, {
                companyId: input.execution.binding.companyId,
                runId: input.execution.binding.runId,
                agentId: input.execution.binding.agentId,
                eventType: PROCESS_START_REQUESTED,
                stream: "system",
                level: "info",
                message: "Native execution requested; prior local stop evidence no longer applies.",
                // Binds a later identity-less stop proof to the host that launched.
                // The provider attempt opens that attempt's outcome window for
                // the work-based budget (provider-attempt-outcome.ts).
                payload: { hostname: hostname(), providerAttempt: attempt, requestedAt: new Date().toISOString() },
              });
              // Fail mode (restart chaos only) is a runnerd start that failed before the process existed.
              crashPoint("native.process_start.after_requested_before_spawn", { fail: () => Object.assign(
                new Error("spawn paperclip-runnerd EAGAIN"), { code: "EAGAIN", syscall: "spawn paperclip-runnerd" }) });
            },
            input: runnerExecution,
            startup: executionContext && (!usesPluginTask || executionContext.pluginSupported) ? executionContext : undefined,
            remoteCleanupScope: remoteCleanupLease ? remoteLeaseCleanupScope(remoteCleanupLease) : undefined,
            retainedRunnerReattachment: input.restartRecovery?.kind === "reattach_remote_runner"
              && input.restartRecovery.runId === input.execution.binding.runId,
            turnTimeoutMs: input.turnTimeoutMs,
            backend:
              input.backend ??
              runnerdBackend ??
              createNativeSessionBackend(input.execution, {
                runnerInstanceId: input.runnerInstanceId,
                observability: input.observability,
                environment: input.runnerEnvironment,
                onSpawn: input.onSpawn,
                opencodeEnvironment: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment, input.runnerExecutionTarget),
                acpxEnvironment: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment, input.runnerExecutionTarget),
                opencodeRuntimeDirectory: resolve(
                  resolvePaperclipInstanceRoot(),
                  "runtime",
                  "paperclip-runner",
                  "opencode",
                ),
                acpxRuntimeDirectory: resolve(
                  resolvePaperclipInstanceRoot(),
                  "runtime",
                  "paperclip-runner",
                  "acpx",
                ),
              }),
            controlPlane,
            runnerInstanceId: effectiveRunnerInstanceId,
            controlPlaneInstanceId,
            resolveGovernedWait: ({ event }) => {
              assertControllerActive();
              const result = governedWaitObservation.consume(event);
              if (result) {
                const startup = nativeSessionStartups.get(input.execution.binding.runId);
                if (startup) startup.governedWait = true;
              }
              return result;
            },
            resolveMissingResult: async ({ terminalEvent }) => {
              // Governed waits take precedence over an ordinary chat reply.
              // Execution tasks still require their normal semantic finish.
              if (terminalEvent.eventType !== "turn.completed") return null;
              const governedWait = await resolvePendingGovernedWait();
              if (governedWait) return governedWait;
              if (nativeProviderLifecycle(input.execution.provider)?.planWait) {
                const planWait = await readNativePlanWait(input.db, input.execution.binding);
                if (planWait?.source.terminalEventId === terminalEvent.sourceEventId) return planWait.result;
              }
              if (await readCompletedNativePermissionDecline(input.db, input.execution.binding, terminalEvent, input.execution.provider)) {
                throw new NativePermissionDeclinedError();
              }
              const [conversation] = await input.db
                .select({ agentId: issues.conversationAgentId })
                .from(issues)
                .where(and(
                  eq(issues.id, input.execution.binding.issueId),
                  eq(issues.companyId, input.execution.binding.companyId),
                ))
                .limit(1);
              return nativeConversationReplyResult({
                conversation: conversation?.agentId === input.execution.binding.agentId,
                terminalEvent,
                replyEvent: completedConversationReply,
                completionContract: input.execution.completionContract.contract,
              });
            },
            existingSession: existingWarmSession,
            persistedSession: persistedWarmSession,
            replaceAfterConfirmedProviderStateLoss: stateLossCheckpoint
              ? providerSessionReplaceableAfterStateLoss(stateLossCheckpoint, input.execution) : false,
            keepSessionOpen: warmSessionId !== null,
            sessionGoalControl: input.sessionGoalControl,
            resumeSessionGoalHeartbeat: input.resumeSessionGoalHeartbeat,
            sessionCompaction: input.sessionCompaction,
            requireSessionCloseBeforeReturn: runnerdBackend !== null || input.instructionWorkingCopy !== undefined,
            onSessionClosed: input.instructionWorkingCopy?.collectStopped,
            onCheckpoint: async (snapshot) => {
              // The runtime invokes this only after its existing database
              // snapshot transaction commits. Retirement coalesces into the
              // next PRP command; this notification performs no persistence.
              const checkpointOwner = warmSessionId === null ? undefined
                : warmNativeSessions.get(warmSessionId)?.sessionCheckpointPersisted;
              (checkpointOwner ?? runnerdBackend?.sessionCheckpointPersisted)?.(snapshot);
              if (snapshot.governedWait) {
                const startup = nativeSessionStartups.get(input.execution.binding.runId);
                if (startup) startup.governedWait = true;
              }
              snapshot = identityRedactor.redact(snapshot);
              if (input.runnerExecutionTarget?.kind === "remote") snapshot = redactRunnerApiPayloads(snapshot);
              if (warmSessionId !== null && warmConfigDigest !== null) {
                await persistWarmNativeCheckpoint(
                  input.execution,
                  warmConfigDigest,
                  snapshot,
                  controllerCompatibility.processConfigDigest ?? undefined,
                );
              }
              if (
                snapshot.goal ||
                input.sessionGoalControl ||
                input.resumeSessionGoalHeartbeat
              ) {
                await input.onGoalCheckpoint?.(snapshot);
              }
            },
            onPostCompletionEnrichmentFailure: async ({ stage, error }) => {
              const detail = redactOutputText(
                error instanceof Error ? error.message : String(error),
              ).slice(-4_096);
              await input.onLog?.(
                "stderr",
                `[paperclip-runner] post-completion ${stage} enrichment failed: ${detail}\n`,
              );
            },
            onSessionQuarantined: async (reason) => {
              await input.onLog?.(
                "stderr",
                `[paperclip-runner] warm native session quarantined: ${redactOutputText(reason).slice(-1_000)}\n`,
              );
            },
            onContinuityBreak: async (continuity) => {
              const atMs = Date.now();
              await trace.record({
                name: "provider.session.continuity_break",
                parentName: "native.session.execute",
                startedAtMs: atMs,
                endedAtMs: atMs,
                outcome: "failed",
                attributes: {
                  reason: continuity.reason,
                  previousDriverSessionId: continuity.previousDriverSessionId,
                  previousProviderSessionId:
                    continuity.previousProviderSessionId ?? "unavailable",
                  replacementDriverSessionId:
                    continuity.replacementDriverSessionId,
                  replacementProviderSessionId:
                    continuity.replacementProviderSessionId ?? "unavailable",
                },
              });
              await input.onLog?.(
                "stderr",
                `[paperclip-runner] provider session continuity break: exact resume failed (${continuity.reason}); old driver session=${continuity.previousDriverSessionId}, old provider session=${continuity.previousProviderSessionId ?? "unavailable"}, replacement driver session=${continuity.replacementDriverSessionId}, replacement provider session=${continuity.replacementProviderSessionId ?? "unavailable"}\n`,
              );
            },
            onSession: async (session) => {
              if (session) settleReattachRun(input.execution.binding.runId, "reached");
              if (session && relaunchReleased) relaunchReleased.published = true;
              input.bindAttachmentSession?.(session);
              if (session) runnerdBackend?.bindDiagnosticSession?.(session);
              if (session && input.runnerExecutionTarget?.kind === "remote"
                && input.runnerExecutionTarget.transport === "sandbox") {
                rmSync(resolve(scopedRunnerdStateRoot(input.execution), "plugin-runner-state.json"), { force: true });
              }
              if (session && session === existingWarmSession) remoteWarmRecoveryPending = false;
              if (session && (input.managedAiCredentialHome || (input.runnerExecutionTarget?.kind === "remote"
                && input.runnerExecutionTarget.transport === "sandbox" && input.runnerExecutionTarget.runnerTask))) {
                const bound = runnerdBackend?.bindManagedSession(session, input.managedAiCredentialHome ? undefined : { releaseResumeOnly: true }) ?? session;
                if (input.managedAiCredentialHome) managedCredentialSession = bound;
              }
              releaseRegisteredGoalController();
              liveQuestions.close();
              if (session?.goal) {
                releaseGoalController = registerLiveRunnerGoalController(
                  {
                    companyId: input.execution.binding.companyId,
                    issueId: input.execution.binding.issueId,
                    agentId: input.execution.binding.agentId,
                    runId: input.execution.binding.runId,
                  },
                  {
                    control: async (control) => {
                      await applyNativeSessionGoalControl(session, control);
                    },
                  },
                );
              }
              if (
                session &&
                warmSessionId !== null &&
                warmConfigDigest !== null
              ) {
                const existing = warmNativeSessions.get(warmSessionId);
                if (existing && existing.ownerToken !== warmSessionOwnerToken) {
                  throw new Error("native_session_supervisor_busy");
                }
                const nextWarmAttachState = runnerdBackend?.warmAttachState;
                if (nextWarmAttachState) {
                  nextWarmAttachState.claim();
                  if (
                    input.runnerExecutionTarget?.kind === "remote" &&
                    input.runnerExecutionTarget.transport === "sandbox" &&
                    input.runnerExecutionTarget.leaseId &&
                    remoteCleanupLease
                  ) {
                    nextWarmAttachState.remoteCleanupLease = {
                      leaseId: input.runnerExecutionTarget.leaseId,
                      provider: remoteCleanupLease.provider,
                      providerLeaseId: remoteCleanupLease.providerLeaseId,
                    };
                  }
                }
                if (existing) {
                  if (existing.session !== session) {
                    existing.sessionCheckpointPersisted = runnerdBackend?.sessionCheckpointPersisted;
                  }
                  if (nextWarmAttachState && existing.warmAttachState !== nextWarmAttachState) {
                    const retainedLeaseSetter = existing.session === session
                      ? existing.warmAttachState?.setAttachedPluginTaskLease
                      : undefined;
                    existing.warmAttachState?.release();
                    existing.warmAttachState = retainedLeaseSetter
                      ? { ...nextWarmAttachState, setAttachedPluginTaskLease: retainedLeaseSetter }
                      : nextWarmAttachState;
                  }
                  const ingress = input.useRunnerd ? nativeWarmIngressIdentity(input.execution, input.runnerExecutionTarget) : undefined;
                  existing.ingressOwner = ingress ? { ...input.execution.binding, ingress,
                    controllerBootId: controller.bootId, controllerGeneration } : undefined;
                  existing.session = session;
                  existing.sandboxRunner = warmSandboxRunner(input.runnerExecutionTarget);
                  existing.closeFailureEvidenceLogged = false;
                  existing.runId = input.execution.binding.runId;
                  existing.issueId = input.execution.binding.issueId;
                } else
                  warmNativeSessions.set(warmSessionId, {
                    ingressOwner: (() => {
                      const ingress = input.useRunnerd ? nativeWarmIngressIdentity(input.execution, input.runnerExecutionTarget) : undefined;
                      return ingress ? { ...input.execution.binding, ingress, controllerBootId: controller.bootId, controllerGeneration } : undefined;
                    })(),
                    sessionCheckpointPersisted: runnerdBackend?.sessionCheckpointPersisted,
                    warmAttachState: nextWarmAttachState,
                    onReleased: () => releaseRetainedNativeSessionCleanup(input.db, {
                      companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
                    }, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
                      issueId: input.execution.binding.issueId }),
                    pluginTaskId: usesPluginTask && input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox"
                      ? input.runnerExecutionTarget.sandboxLeaseAcquisition?.providerLeaseId : undefined,
                    providerLeaseId: sandboxProviderLeaseId(input.runnerExecutionTarget) ?? undefined,
                    sandboxLeaseDb: input.db,
                    sandboxRunner: warmSandboxRunner(input.runnerExecutionTarget),
                    runId: input.execution.binding.runId,
                    issueId: input.execution.binding.issueId,
                    instructionWorkingCopy: input.instructionWorkingCopy?.checkpointWarm ? undefined : input.instructionWorkingCopy,
                    agentId: input.execution.binding.agentId,
                    githubAccess,
                    session,
                    ownerToken: warmSessionOwnerToken,
                    configDigest: warmConfigDigest,
                    processConfigDigest: controllerCompatibility.processConfigDigest ?? undefined,
                    observabilityCompatibilityKey: input.observability?.compatibilityKey,
                    ownerScope: nativeSessionOwnerScope(
                      input.execution, input.runnerExecutionTarget?.environmentId ?? null,
                    ),
                    normalizedSessionId: nativeSessionKey(input.execution),
                    companyId: input.execution.binding.companyId,
                    environmentId:
                      input.runnerExecutionTarget?.environmentId ?? null,
                    busy: true,
                    idleTimer: null,
                    lastActivityAt: new Date().toISOString(),
                  });
                const owner = warmNativeSessions.get(warmSessionId);
                if (owner && input.instructionWorkingCopy?.runId && input.instructionWorkingCopy.checkpointWarm) owner.instructionCopy = {
                  runId: input.instructionWorkingCopy.runId, root: input.instructionWorkingCopy.root, targetIdentity: instructionTargetIdentity(input.runnerExecutionTarget),
                  collectStopped: input.instructionWorkingCopy.collectStopped,
                };
              } else if (!session && warmSessionId !== null) {
                const existing = warmNativeSessions.get(warmSessionId);
                // onSession(null) quarantines a transport that can no longer
                // be reused. Remove only this execution's generation so a
                // late failure cannot evict a successor session.
                if (existing?.ownerToken === warmSessionOwnerToken) {
                  if (existing.idleTimer !== null) {
                    clearTimeout(existing.idleTimer);
                  }
                  forgetWarmNativeSession(warmSessionId, existing);
                }
              }
              if (session) {
                const active: ActiveNativeSession = { session, cancelRequested: false, admissionAbort: new AbortController() };
                activeNativeSessions.set(input.execution.binding.runId, active);
                const startup = nativeSessionStartups.get(input.execution.binding.runId);
                const stopBeforeProviderTurn = startup?.stopRequested === true && startup.sessionPublished !== true
                  && startup.providerWorkMayPrecede !== true;
                if (startup) startup.sessionPublished = true;
                startup?.resolve(active);
                if (startup?.stopRequested) {
                  // Publication wakes the Stop caller; wait for its durable ACK
                  // before unwinding. No provider turn may be submitted between
                  // session startup and the execution-owned cleanup below.
                  await startup.cancellationSettled;
                  // If startup exceeded the caller's deadline, its late handle
                  // must still be cancelled instead of escaping the Stop fence.
                  // The caller left its durable run Stop pending; acknowledge it
                  // against this exact published handle so the run settles as an
                  // operator cancellation rather than a provider failure.
                  try {
                    const [stopRun] = await input.db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(and(
                      eq(heartbeatRuns.id, input.execution.binding.runId),
                      eq(heartbeatRuns.companyId, input.execution.binding.companyId),
                    )).limit(1);
                    const pendingStop = record(record(stopRun?.resultJson).nativeCancellation);
                    if (pendingStop.scope === "run" && pendingStop.dispatchState === "pending") {
                      await cancelNativeSession(input.execution.binding.runId, "Stop requested during native startup",
                        { db: input.db, scope: "run", beforeProviderTurn: stopBeforeProviderTurn });
                    }
                  } catch (error) {
                    // Best effort: the in-memory Stop below still fences this
                    // handle; the intent stays pending for cancellation recovery.
                    logger.warn({ runId: input.execution.binding.runId, err: error },
                      "Late native startup Stop could not acknowledge its durable intent");
                  }
                  await cancelNativeSession(input.execution.binding.runId, "Stop requested during native startup");
                  throw new Error("native_finalization_missing: session returned no semantic result");
                }
                // Stop can win after the coordinator claim while the provider
                // session is still opening. Publishing the handle before this
                // read closes both sides of the race: earlier Stop is durable;
                // later Stop can cancel this exact active session.
                const [currentRun] = await input.db.select().from(heartbeatRuns).where(and(
                  eq(heartbeatRuns.id, input.execution.binding.runId),
                  eq(heartbeatRuns.companyId, input.execution.binding.companyId),
                  eq(heartbeatRuns.agentId, input.execution.binding.agentId),
                )).limit(1);
                const cancellation = record(currentRun?.resultJson?.nativeCancellation);
                if (active.cancelRequested) {
                  // A Stop can acquire the published handle while the authority
                  // read above is in flight. Keep its ACK/cleanup owner before
                  // unwinding admission; neither detach nor generic close wins.
                  await active.cancellationSettled;
                  throw new NativeCancellationPendingRecoveryError();
                }
                if (claimedStopCleanup) {
                  if (!currentRun || !await readClaimedNativeStopRecovery(input.db, currentRun, leaseOwner)) {
                    throw new NativeCancellationPendingRecoveryError();
                  }
                  await cancelNativeSession(input.execution.binding.runId, "Recovered durable native run cancellation", { db: input.db, scope: "run" });
                  throw new NativeCancellationPendingRecoveryError();
                }
                if (!currentRun || currentRun.status !== "running" ||
                    currentRun.resultJson?.startupCancellation ||
                    (cancellation.scope === "run" &&
                      ["pending", "acknowledged"].includes(String(cancellation.dispatchState)))) {
                  if (input.restartRecovery?.kind === "reattach_remote_runner") {
                    await cancelNativeSession(input.execution.binding.runId, "Run stopped during native session startup", { db: input.db, scope: "run" });
                  } else {
                    await cancelNativeSession(input.execution.binding.runId, "Run stopped during native session startup");
                  }
                  // The execution-owned finally closes the session when this
                  // callback fails; no provider turn may follow publication.
                  throw new NativeCancellationPendingRecoveryError();
                }
                if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
                  if (session.detachControllerForRestart) await detachActiveNativeSessionForRestart(active);
                  throw new NativeControllerDetachedForRestartError();
                }
                try {
                  const admissionVerified = await recordNativeProviderPackAdmission(input.db, {
                    session,
                    admissionEpoch: providerPackAdmissionEpoch,
                    identity: { runId: input.execution.binding.runId, companyId: input.execution.binding.companyId,
                      agentId: input.execution.binding.agentId, issueId: input.execution.binding.issueId,
                      sessionId: nativeSessionKey(input.execution) },
                    claim: { leaseOwner, attempt, controllerGeneration, controllerBootId: controller.bootId },
                    waitForClaim: runnerdBackend?.providerAdmissionRequired?.() === true,
                  });
                  if (!admissionVerified && runnerdBackend?.providerAdmissionRequired?.() === true) {
                    logger.warn({ runId: input.execution.binding.runId }, "native provider-pack admission was not verified for this session");
                    try { await input.onLog?.("stderr", "[paperclip-runner] native provider-pack admission was not verified for this session\n"); } catch {}
                  }
                } catch (error) {
                  // Name the database cause (a SQLSTATE only), so a lost
                  // admission is diagnosable from the run log.
                  const cause = nativeProviderPackAdmissionFailureCode(error)
                    ?? (error instanceof Error && /^native_[a-z_]+$/.test(error.message) ? error.message : "unknown");
                  try { await input.onLog?.("stderr", `[paperclip-runner] native provider-pack admission receipt could not be saved (cause=${cause})\n`); } catch {}
                }
                const admissionBackend: Pick<ManagedRunnerdBackend, "providerAdmissionPersisted" | "providerTurnNeverIssued"> | null =
                  runnerdBackend ?? (input.backend as ManagedRunnerdBackend | undefined) ?? null;
                try {
                  await admissionBackend?.providerAdmissionPersisted?.(active.admissionAbort!.signal);
                } catch (admissionError) {
                  if (active.cancelRequested || active.admissionAbort!.signal.aborted
                    || admissionBackend?.providerTurnNeverIssued?.() !== true) throw admissionError;
                  const beforeTurn = new NativeFailedBeforeProviderTurnError(sandboxProviderLeaseId(input.runnerExecutionTarget), admissionError);
                  const detail = admissionError instanceof NativeProviderArtifactTransferTimeoutError ? `: ${admissionError.message}` : "";
                  logger.warn({ runId: input.execution.binding.runId, technicalCause: beforeTurn.technicalCause,
                    err: admissionError instanceof Error ? admissionError.message : String(admissionError) },
                    "native session failed before its first provider turn; continuing on a fresh sandbox");
                  try { await input.onLog?.("stderr", `[paperclip-runner] the session failed before its first provider turn (cause=${beforeTurn.technicalCause}${detail})\n`); } catch {}
                  throw beforeTurn;
                }
                if (session.resolveRuntimeRequest) await liveQuestions.attach();
                if (active.cancelRequested) {
                  await active.cancellationSettled;
                  throw new NativeCancellationPendingRecoveryError();
                }
                executionContext?.assertOpen();
                executionContext?.finish();
              } else {
                liveQuestions.close();
                activeNativeSessions.delete(input.execution.binding.runId);
                clearSteeringDeliveries(input.execution.binding.runId);
                clearNativeRuntimeRequestResolutions(
                  input.execution.binding.runId,
                );
              }
            },
          });
        };
        let result: Awaited<ReturnType<typeof runExecution>>;
        try {
          result = await trace.run(runnerSessionStartupScope, runExecution);
        } catch (error) {
          if (relaunchReleased && !relaunchReleased.published && !relaunchReleased.owner?.relaunchMayHaveStarted()) {
            revertUnattachedRelaunchRotation(scopedRunnerdStateRoot(input.execution), relaunchReleased.source);
          }
          if (!await continueAfterUnavailableReuse(error)) throw error;
          result = await trace.run(runnerSessionStartupScope, runExecution);
        }
        await trace.end(runnerSessionStartupScope, {
          outcome:
            result.terminal.runTerminalState === "succeeded" ? "ok" : "failed",
        });
        return result;
      },
      { parentName: "task.provider_session" },
    );
    // A detached consumer can resolve successfully after its stream closes.
    // Only the replacement controller may settle the run or certify accounting.
    assertControllerActive();
    // Persist provider accounting before any workspace/issue finalization. A
    // detached controller or failed finalizer must not lose a completed turn.
    // session.usage() may be an attachment baseline, a partial report, or a
    // cumulative session total. Use the observed run delta, and require its
    // turn to match the terminal result before certifying it as complete.
    if (cursorCloudAccounting) nativeAccountingComplete = native.turnId !== null && cursorCloudAccounting.get(native.turnId) === true;
    else if (turnAccounting) {
      const snapshot = turnAccounting.finish(native.turnId);
      observedAccountingUsage = snapshot.usage;
      nativeAccountingComplete = snapshot.complete && snapshot.turnId === native.turnId;
    } else nativeAccountingComplete = observedAccountingUsage !== null
      && observedAccountingTurn !== undefined && observedAccountingTurn === native.turnId;
    native = { ...native, usage: observedAccountingUsage };
    await persistAccountingUsage(native.usage, nativeAccountingComplete);
    try {
      await completeManagedNativeCredentialTurn(managedCredentialSession);
    } catch {
      // A durable result remains successful if optional credential refresh
      // fails. Retire this owner so it cannot keep stale auth on a warm turn.
      if (warmSessionId !== null && lifecyclePolicy.mode === "warm") {
        await timeController("warm_release", () => releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true));
      }
      await input.onLog?.("stderr", "[paperclip-runner] managed credential refresh failed; provider session retired.\n");
    }
    acceptedOutcome = await readSavedNativeAcceptedOutcome(input.db, input.execution.binding, native.turnId);
    if (native.terminal.runTerminalState === "succeeded" || acceptedOutcome) {
      // A truncated, verified external-chat wake cannot settle from the
      // provider's partial inline prompt. The run-scoped reader records a
      // durable complete-page receipt; this fence revalidates that exact
      // current snapshot before any native finalization can become authoritative.
      await assertCurrentWakeCommentsRead(
        input.db,
        input.execution.binding,
        expectedCurrentWakeComments,
      );
    }
    await trace.record({
      name: "native.result.finalize",
      parentName: "task.settle",
      startedAtMs: turnCompletedAtMs ?? nativeSessionExecuteStartedAtMs,
      endedAtMs: Date.now(),
    });
    liveQuestions.close();
    activeNativeSessions.delete(input.execution.binding.runId);
    clearSteeringDeliveries(input.execution.binding.runId);
    clearNativeRuntimeRequestResolutions(input.execution.binding.runId);
  } catch (error) {
    // A failed turn releases its warm session here, before the finally below:
    // mark the scope settling first so a follow-up waits for that release too.
    settlingNativeSessionScopes.set(nativeSessionScopeKey(input.execution), input.execution.binding.runId);
    executionContext?.abort(error instanceof Error ? error : new Error("native_execution_startup_failed"));
    const startupUnsettled = executionContext ? !(await executionContext.drain()) : false;
    if (startupUnsettled) throw new NativeStartupCleanupPendingError(executionContext!.id, executionContext!.deadlineAtMs,
      leaseOwner, executionContext!.pluginSupported, input.runnerExecutionTarget?.kind === "remote" ? input.runnerExecutionTarget.leaseId ?? undefined : undefined);
    // Preserve typed failure semantics while removing credentials before any
    // persistence, reporting, logging, or rethrow at this boundary.
    if (error instanceof Error) {
      error = redactNativeFailureError(error, redactIdentityText);
    } else {
      error = identityRedactor.redact(error);
    }
    // A closed runtime API listener means this process is shutting down; it
    // closes HTTP admission before it drains runs. Keep the claim for the drain
    // to suspend for both local and remote Runners so neither burns a failure or
    // same-run bootstrap retries on a shutting-down controller; the next
    // controller adopts the run through restart recovery.
    if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)
      || error instanceof LocalRuntimeApiListenerClosedError) {
      await leaseRenewal.stop().catch(() => undefined);
      liveQuestions.close();
      activeNativeSessions.delete(input.execution.binding.runId);
      // Disconnecting deliberately ends the old event consumer. It is not a
      // provider failure and must not overwrite the shutdown adoption record
      // with a retry or release the still-live runner's lease.
      throw new NativeControllerDetachedForRestartError();
    }
    const protocolIntegrityFailure =
      error instanceof NativeSessionProtocolIntegrityError ? error : null;
    const ownershipUnverified =
      nativeSessionFailureSourceCode(error) ===
      NATIVE_ADOPTED_RUNNER_AUTHENTICATION_TIMEOUT;
    const attemptFailureStep = async (operation: () => unknown) => {
      try {
        await operation();
      } catch (secondaryError) {
        if (protocolIntegrityFailure === null) throw secondaryError;
      }
    };
    const stoppedLeaseRenewal = leaseRenewal.stop().catch(() => undefined);
    try {
      await writeExecutionControl(input.db, DELIVERY_QUEUES.executionFinalization, tx => tx
        .update(nativeRunFinalizations)
        .set({
          controlDeadlineAt: new Date(
            Date.now() + EXECUTION_CONTROL_DEADLINE_MS,
          ),
        })
        .where(
          and(
            eq(nativeRunFinalizations.runId, input.execution.binding.runId),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          ),
        ), { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });

      const failedAtMs = Date.now();
      const executionFailureMessage = redactOutputText(
        error instanceof Error ? error.message : String(error),
      ).slice(-4_096);
      if (!taskSettleScope) {
        taskSettleScope = trace.start("task.settle", {
          parentName: "task.provider_session",
          startedAtMs: failedAtMs,
        });
      }
      trace.activate(taskSettleScope);
      liveQuestions.close();
      const activeAtFailure = activeNativeSessions.get(input.execution.binding.runId);
      activeNativeSessions.delete(input.execution.binding.runId);
      clearSteeringDeliveries(input.execution.binding.runId);
      clearNativeRuntimeRequestResolutions(input.execution.binding.runId);
      // A Stop interrupts the provider before it saves its acknowledgement.
      // When the interrupted turn ends first, wait for that Stop to settle, so
      // the checks below judge its saved receipt, not a failure.
      if (activeAtFailure?.cancelRequested) await activeAtFailure.cancellationSettled?.catch(() => undefined);
      // Stop before paperclip_finish is normal. Bounded provider teardown has
      // finished; a missing result must not overwrite cancellation or trigger
      // another turn to perform completion bookkeeping.
      const stoppedBeforeFirstTurn = error instanceof Error && error.message === "native_session_cancelled";
      const cancellationRaceError = error instanceof Error && (
        stoppedBeforeFirstTurn
        || error instanceof NativePermissionDeclinedError
        || error instanceof NativeCancellationPendingRecoveryError
        || error instanceof NativeFinalizationMissingError
        || error.message === "native_finalization_missing: session returned no semantic result"
        || error.message === "Plugin Runner preparation cancelled"
        || error.message === "Plugin Runner startup cancelled"
        || error.message === "Plugin Runner operation failed; reconcile the saved task"
        || error.message === "Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"
        || error.message === "Plugin-provided Runner execution lease is not active"
        || readPluginTaskError(error) !== null
      );
      if (!startupUnsettled && protocolIntegrityFailure === null && cancellationRaceError) {
        const [stoppedRun] = await input.db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, input.execution.binding.runId),
          eq(heartbeatRuns.companyId, input.execution.binding.companyId),
          eq(heartbeatRuns.agentId, input.execution.binding.agentId),
          eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId),
        )).limit(1);
        const stopIntent = record(stoppedRun?.resultJson?.nativeCancellation);
        // The backend can reject the first turn while the Stop API is still
        // recording its acknowledgement. Preserve that audited, exactly bound
        // cancellation instead of racing it with a generic provider failure.
        const pendingStartupStop = stoppedBeforeFirstTurn &&
          stopIntent.schema === "paperclip.native-cancellation.v1" &&
          stopIntent.companyId === input.execution.binding.companyId &&
          stopIntent.runId === input.execution.binding.runId &&
          stopIntent.issueId === input.execution.binding.issueId &&
          stopIntent.scope === "run" &&
          typeof stopIntent.intentAuditId === "string" && stopIntent.intentAuditId.length > 0 &&
          ["pending", "acknowledged"].includes(String(stopIntent.dispatchState));
        // A governance pause (budget, company or agent pause) Stop is the same
        // kind of intentional stop. The fence records its cancellation before
        // dispatch, so judge it whether or not the terminal write has landed;
        // resume continues it (budget-resume-continuation.ts). Before a turn
        // starts (e.g. plugin prepare/poll racing a budget pause), the stop
        // receipt may not be acknowledged yet, so preserve the pause stop there too.
        const governancePauseStop = !!stoppedRun
          && isGovernancePauseStop({ status: "cancelled", resultJson: stoppedRun.resultJson })
          && (hasAcknowledgedNativeRunStopReceipt(stoppedRun) || turnStartedAtMs === null);
        if (stoppedRun && (pendingStartupStop || hasAcknowledgedNativeStopIntent(stoppedRun) || hasAcknowledgedNativeReassignmentStopIntent(stoppedRun)
          || governancePauseStop || hasAcknowledgedNativeLifecycleStopIntent(stoppedRun)
          || hasAcknowledgedNativeGitHubSupersessionStopIntent(stoppedRun)
          || (stoppedRun.status === "cancelled" && hasAcknowledgedNativeRunStopReceipt(stoppedRun))
          || (error instanceof NativeCancellationPendingRecoveryError && hasAcknowledgedNativeRunStopReceipt(stoppedRun)))) {
          const [settled] = await writeExecutionControl(input.db, [DELIVERY_QUEUES.executionFinalization, DELIVERY_QUEUES.accounting], tx => tx.update(nativeRunFinalizations).set({
            phase: "terminal_failure", failureCode: "native_retry_cancelled", nextAttemptAt: null,
            leaseOwner: null, leaseExpiresAt: null, controlDeadlineAt: null, recoveryState: null,
            updatedAt: new Date(),
          }).where(and(
            eq(nativeRunFinalizations.runId, input.execution.binding.runId),
            eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            eq(nativeRunFinalizations.attempt, attempt),
            isNull(nativeRunFinalizations.resultId),
          )).returning({ runId: nativeRunFinalizations.runId }), { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });
          if (settled) {
            await stoppedLeaseRenewal;
            if (warmSessionId !== null && lifecyclePolicy.mode === "warm") {
              await timeController("warm_release", () => releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true));
            }
            error = new NativeCancellationPendingRecoveryError();
          }
        }
      }
      const preTurnPluginFailureCode = turnStartedAtMs === null
        ? (isRunnerRevisionMismatch(error)
          ? RUNNER_REVISION_MISMATCH_CODE
          : (findRetryableWorkspaceStorageSetupCode(error) ?? findPermanentWorkspaceProviderFailureCode(error)))
        : null;
      if (preTurnPluginFailureCode !== null) {
        // A Runner revision mismatch or workspace provider failure from plugin
        // describe/prepare/submit happens before any Runner or provider turn
        // starts: settle this exact pre-turn coordinator claim (preserving any
        // existing result or competing owner) so a bounded wait successor is
        // not held by predecessor_cleanup_pending and permanent storage grant
        // errors do not open an ambiguous-state recovery loop.
        const [settled] = await writeExecutionControl(input.db, [DELIVERY_QUEUES.executionFinalization, DELIVERY_QUEUES.accounting], tx => tx.update(nativeRunFinalizations).set({
          phase: "terminal_failure",
          failureCode: preTurnPluginFailureCode,
          nextAttemptAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          controlDeadlineAt: null,
          recoveryState: null,
          updatedAt: new Date(),
        }).where(and(
          eq(nativeRunFinalizations.runId, input.execution.binding.runId),
          eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
          eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          eq(nativeRunFinalizations.attempt, attempt),
          isNull(nativeRunFinalizations.resultId),
        )).returning({ runId: nativeRunFinalizations.runId }), { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });
        await stoppedLeaseRenewal;
        if (settled && warmSessionId !== null && lifecyclePolicy.mode === "warm") {
          await timeController("warm_release", () => releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true));
        }
        if (taskSettleScope) {
          await trace.end(taskSettleScope, { outcome: "ok" });
        }
        await controlPlane.flushEventPersistenceObservers().catch(() => {});
        await trace.finish("ok");
        throw error;
      }
      if (
        error instanceof NativeResultPendingFinalizationError ||
        error instanceof NativeCancellationPendingRecoveryError ||
        // An unretired predecessor failed this run before it launched a Runner.
        // It is not a provider failure: the heartbeat boundary sends the next
        // attempt to a fresh sandbox, or keeps today's preservation.
        findNativePredecessorRetirementUnproven(error) ||
        findNativeFailedBeforeProviderTurn(error)
      ) {
        if (findNativeFailedBeforeProviderTurn(error)) retireFailedBeforeTurnSessionRoot(input.execution);
        // This is not a provider failure and must not overwrite the durable
        // result/coordinator state. The heartbeat boundary will either hand an
        // already-materialized result to the finalizer or retain the durable
        // cancellation intent for cancellation recovery.
        if (taskSettleScope) {
          await trace.end(taskSettleScope, { outcome: "ok" });
        }
        await controlPlane.flushEventPersistenceObservers().catch(() => {});
        await trace.finish("ok");
        throw error;
      }
      const now = new Date();
      const startupClassifiedFailureCode = nativeSessionFailureSourceCode(error,
        attemptDiagnosticLeases.some(lease => lease.sandboxDiskFullObserved()));
      // A timed-out session.open may still have opened a provider session
      // before its runner stopped. The same-run retry must not reuse it.
      const classifiedFailureCode = startupClassifiedFailureCode === "provider_session_open_timeout" &&
        !(await prepareNativeSessionOpenTimeoutRetry(
          input.execution,
          input.runnerExecutionTarget?.kind !== "remote",
          input.db,
        ))
        ? "native_session_interrupted" as const
        : startupClassifiedFailureCode;
      // The previous attempt's saved failure survives the retry claim; a
      // remote startup rejection compares against it to stop a repeat.
      const remoteStartupRejection = classifiedFailureCode === "provider_session_open_rejected"
        && input.runnerExecutionTarget?.kind === "remote";
      const previousStartupSignature = remoteStartupRejection
        ? await input.db.select({ recoveryHistory: nativeRunFinalizations.recoveryHistory }).from(nativeRunFinalizations)
          .where(and(eq(nativeRunFinalizations.runId, input.execution.binding.runId),
            eq(nativeRunFinalizations.companyId, input.execution.binding.companyId)))
          .limit(1).then(rows => nativePreviousStartupFailureSignature(rows[0]?.recoveryHistory))
          // Without the history no repeat is provable; the attempt budget still bounds retries.
          .catch(() => null)
        : null;
      const repeatedRemoteStartupFailure = remoteStartupRejection
        && nativeRepeatedStartupFailure(error, previousStartupSignature);
      const refusedInterruptedStart = input.restartRecovery?.kind === "bootstrap_incomplete"
        && input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox"
        && !input.runnerExecutionTarget.runnerTask && input.runnerExecutionTarget.reusableLeaseConfigured === false
        && error instanceof Error && error.message.includes("runner_harness_state_mismatch: ");
      const initialSourceFailureCode =
        refusedInterruptedStart
          ? NATIVE_HARNESS_STATE_MISMATCH
          : classifiedFailureCode === "native_event_replay_conflict"
          ? classifiedFailureCode
          : providerUsageLimitObserved
            ? "native_provider_usage_limit"
            : nativeRemoteStartupRejectionCode(classifiedFailureCode, error, input.runnerExecutionTarget?.kind === "remote",
              previousStartupSignature);
      const bootstrap = input.useRunnerd && input.runnerExecutionTarget?.kind === "remote"
          && attemptLaunchesFreshBootstrap(input.restartRecovery) && !retainedTransition && !remoteWarmRecovery
          ? {
              binding: input.execution.binding,
              identity: { runnerInstanceId: effectiveRunnerInstanceId,
                environmentLeaseId: durableRunnerBinding?.environmentLeaseId ?? input.execution.binding.executionWorkspaceId,
                runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
                turnId: `turn-${input.execution.binding.runId}`, itemId: `item-${input.execution.binding.runId}` },
              transientIngressFailure: initialSourceFailureCode === "runner_ingress_acquisition_failed" && error instanceof NativeRunnerIngressAcquisitionError
                && (error.failure.httpStatus === 429 || error.failure.httpStatus >= 500),
            } : undefined;
      const pluginTaskError = readPluginTaskError(error);
      const rawRecoveryEvidence = await nativeProviderRecoveryEvidence({
        db: input.db,
        runId: input.execution.binding.runId,
        executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
        sourceFailureCode: initialSourceFailureCode,
        pluginTaskError,
        bootstrap,
      });
      // An unexpected runner exit after a provider session is established cannot
      // be resumed via same-run exact_checkpoint_resume when either:
      // 1. The failure itself is non-recoverable (`scheduled-resume-continuation`
      //    refuses `recoverable: false`), OR
      // 2. The target is a remote plugin sandbox (`scheduled-resume-continuation`
      //    refuses `remote_target`, and same-run resume releases the dead task
      //    and provisions a fresh lease without a retained suspended checkpoint,
      //    causing `checkpoint_status_unconfirmed`).
      // Fail closed as ambiguous_state at Attempt 1 instead of scheduling a
      // doomed Attempt 2.
      const isPluginSandboxTarget =
        input.runnerExecutionTarget?.kind === "remote" &&
        input.runnerExecutionTarget.transport === "sandbox" &&
        Boolean(input.runnerExecutionTarget.runnerTask);
      const unresumableRunnerExitCheckpoint =
        rawRecoveryEvidence.recoveryMode === "exact_checkpoint_resume" &&
        initialSourceFailureCode === "native_runner_process_exited" &&
        ((error instanceof NativeProviderTerminalFailure && !error.recoverable) || isPluginSandboxTarget);
      const recoveryEvidence = unresumableRunnerExitCheckpoint
        ? { ...rawRecoveryEvidence, recoveryMode: "ambiguous_state" as const }
        : rawRecoveryEvidence;
      const adoptedRunnerUnanswered = input.runnerExecutionTarget?.kind === "remote"
        && input.restartRecovery?.kind === "reattach_remote_runner"
        && input.restartRecovery.remote.kind !== "plugin_task" && nativeRecoveryCommandUnanswered(error);
      const disposition = nativeUnansweredRunnerReplacementDisposition(nativeSessionFailureDisposition(
        attempt,
        now,
        initialSourceFailureCode,
        { freshBootstrap: bootstrap !== undefined },
      ), {
        attempt, now, adoptedRunnerUnanswered,
        replacing: input.restartRecovery?.kind === "reattach_remote_runner" && input.restartRecovery.replaceUnansweredRunner === true,
      });
      const finalizationMissingTerminal =
        error instanceof NativeFinalizationMissingError &&
        initialSourceFailureCode === "native_session_interrupted" &&
        (recoveryEvidence.recoveryMode === "ambiguous_state" ||
          disposition.phase === "terminal_failure");
      const sourceFailureCode = finalizationMissingTerminal
        ? ("native_provider_terminal_failed" as const)
        : initialSourceFailureCode;
      const phase =
        recoveryEvidence.recoveryMode === "ambiguous_state"
          ? ("terminal_failure" as const)
          : disposition.phase;
      const failureCode = finalizationMissingTerminal
        ? ("native_provider_terminal_failed" as const)
        : recoveryEvidence.recoveryMode === "ambiguous_state"
          ? sourceFailureCode
          : disposition.failureCode;
      const providerRefusedResume = sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE && !input.restartRecovery
        && error instanceof Error && runAttachRefusedSavedSession(error.message)
        && await controlPlane.provesNoRunProviderWork({ signal: AbortSignal.timeout(30_000) }).catch(() => false);
      // A later error (a busy agent-directory checkpoint, say) can end an
      // attempt whose turn already failed with a typed usage limit. Keep that
      // limit as the run's failure so its hold, report filter and message hold.
      const attemptFailure = nativeAttemptProviderFailure({
        sourceFailureCode,
        errorFailure: providerFailureFromError(error),
        observedUsageLimit: providerFailureObservation.usageLimitFailure(),
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      const providerFailure = attemptFailure.providerFailure;
      const startupFailureSignature = recoveryEvidence.recoveryMode === "bootstrap_retry" || remoteStartupRejection
        ? nativeStartupFailureSignature(providerFailure) : null;
      const startupRejectedAction = repeatedRemoteStartupFailure && providerFailure
        ? nativeRepeatedStartupFailureAction(providerFailure.message) : NATIVE_PROVIDER_STARTUP_REJECTED_ACTION;
      // Pre-provider startup retries back off and wait out a known provider
      // limit; their exhaustion explains the startup failure.
      const startupRetryExhausted =
        recoveryEvidence.recoveryMode === "bootstrap_retry" &&
        failureCode === "native_session_retry_exhausted";
      const startupExhaustedAction = sourceFailureCode === "runner_ingress_acquisition_failed"
        ? `Paperclip could not acquire the computer's connection endpoint after ${attempt} attempts. Automatic retries are stopped. Inspect the computer provider's service status before retrying.`
        : sourceFailureCode === PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE
          ? `The environment plugin failed a pre-session task operation after ${attempt} attempts. Automatic retries are stopped. Inspect the environment plugin and worker health before retrying.`
          : null;
      const startupRetry =
        recoveryEvidence.recoveryMode === "bootstrap_retry" &&
        (phase === "retryable_failure" || startupRetryExhausted)
          ? await planNativeStartupRetry({
              db: input.db,
              binding: input.execution.binding,
              attempt,
              retryable: phase === "retryable_failure",
              failure: providerFailure,
              now,
            })
          : null;
      const providerCooldownAt = startupRetry?.providerCooldownAt ?? null;
      const nextAttemptAt =
        recoveryEvidence.recoveryMode === "ambiguous_state"
          ? null
          : startupRetry
            ? startupRetry.nextAttemptAt
            : disposition.nextAttemptAt;
      // A cleanup-gate refusal after this run's own turn completed (for example
      // a same-run disposition recovery) leaves saved work; say so plainly. The
      // task disposition may still be missing, so ownership is unchanged.
      const completedTurnCleanup = sourceFailureCode === NATIVE_SESSION_CLEANUP_QUARANTINED
        && phase === "terminal_failure" && await input.db
          .select({ id: heartbeatRuns.id, runnerProfileJson: heartbeatRuns.runnerProfileJson })
          .from(heartbeatRuns).where(eq(heartbeatRuns.id, input.execution.binding.runId))
          .then(rows => rows.some(row => nativeCheckpointRecordsCompletedTurn(row.runnerProfileJson, input.execution.binding.runId)))
          .catch(() => false);
      // An exhausted provider allowance is not ambiguous session state: the
      // provider ended its turn. Say when it resets and whether Paperclip will
      // retry then. A failed read only loses that detail.
      // A limit at session start has no turn event; its reset comes from this
      // failure. The hold keeps it: the run row keeps an earlier attempt's failure.
      const startupProviderLimit = sourceFailureCode === "native_provider_usage_limit" && providerFailure?.phase === "startup"
        ? { failure: providerFailure, observedAt: now } : undefined;
      const providerLimit = sourceFailureCode === "native_provider_usage_limit" && phase === "terminal_failure"
        ? await import("./provider-limit-resume.js").then(async ({ planProviderLimitResume, providerLimitNextAction }) => {
          const plan = await planProviderLimitResume(input.db, input.execution.binding.runId, startupProviderLimit);
          return { plan, nextAction: providerLimitNextAction(plan) };
        }).catch((failure: unknown) => {
          logger.warn({ err: failure, runId: input.execution.binding.runId }, "provider limit reset unavailable");
          return null;
        })
        : null;
      const recoveryProjection = nativeSessionRecoveryProjection({
        phase,
        failureCode,
        agentId: input.execution.binding.agentId,
      });
      const { exhausted } = recoveryProjection;
      const integrityFailure =
        sourceFailureCode === "native_event_replay_conflict";
      const originalMessage = redactOutputText(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 2_000);
      const message = nativeStartupFailureMessage(sourceFailureCode,
        redactOutputText(attemptFailure.message).slice(0, 2_000), providerFailure);
      // The stderr tail keeps the error that ended the attempt for diagnostics.
      const sanitizedStderrTail = originalMessage.slice(-4_096);
      const remoteRunnerRecovery = readRemoteRunnerRecoveryError(error);
      // Set inside the transaction only when the write below genuinely
      // transitions the run into "failed". Read after the transaction
      // commits, so a rolled-back write never reports a false failure.
      let terminalRunToReport: typeof heartbeatRuns.$inferSelect | null = null;
      // A lock timeout rolls this write back whole, so a fresh attempt is safe.
      // Without it a briefly held row strands the run under its dead lease and
      // the task needs reconciliation instead of its recorded recovery.
      await retryTransientLockContention(() => input.db.transaction(async (tx) => {
        terminalRunToReport = null;
        await tx.execute(
          sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
        );
        // Use the same issue-before-run lock order as admission. A late failure
        // can terminalize its own run, but cannot change a reassigned task.
        const [failureTask] = await tx
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.id, input.execution.binding.issueId),
              eq(issues.companyId, input.execution.binding.companyId),
            ),
          )
          .for("update");
        // Issue → coordinator → run, as below. A lease that lapsed untouched
        // (host sleep) is still this owner's to settle; see the held condition.
        await lockNativeExecutionLeaseForReacquire(tx, { ...input.execution.binding, leaseOwner, preResultOnly: true });
        await notifyExecutionRunWork(tx, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });
        await notifyNativeFinalizationWork(tx, input.execution.binding);
        const updated = await tx
          .update(nativeRunFinalizations)
          .set({
            phase,
            controlDeadlineAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            recoveryState:
              phase === "retryable_failure" ? "resuming_session" : "blocked",
            failureCode,
            failureDetail: outputRedactor.redact({
              message,
              ...(providerFailure ? { providerFailure } : {}),
              ...(remoteRunnerRecovery ? { remoteRunnerRecovery } : {}),
              ...(pluginTaskError ? { pluginTaskError } : {}),
              ...(error instanceof NativeRunnerIngressAcquisitionError ? { runnerIngressFailure: error.failure } : {}),
              originalFailureCode:
                error instanceof NativeProviderTerminalFailure
                  ? error.providerCode
                  : sourceFailureCode,
              recoverable:
                error instanceof NativeProviderTerminalFailure
                  ? error.recoverable
                  : phase === "retryable_failure",
              recoveryMode: recoveryEvidence.recoveryMode,
              providerSessionEstablished:
                recoveryEvidence.providerSessionEstablished,
              providerEventsExist: recoveryEvidence.providerEventsExist,
              checkpointExists: recoveryEvidence.checkpointExists,
              // Restart recovery relaunches a remote runner for this retry only
              // with this proof that the failed runner is gone.
              ...(recoveryEvidence.recoveryMode === "bootstrap_retry" && nativeRunnerExitConfirmed(error)
                ? { runnerExitConfirmed: true } : {}),
              ...(input.runnerExecutionTarget?.kind === "remote" && nativeRunnerExitedBeforeSessionOpen(error)
                ? { runnerExitedBeforeSessionOpen: true } : {}),
              ...(adoptedRunnerUnanswered ? { adoptedRunnerUnanswered: true } : {}),
              ...(providerCooldownAt ? { providerCooldownAt: providerCooldownAt.toISOString() } : {}),
              ...(providerLimit?.plan.resetAt ? { providerLimitResetAt: providerLimit.plan.resetAt.toISOString() } : {}),
              recoveryOwner: recoveryProjection.recoveryOwner,
              nextAction:
                providerLimit
                  ? providerLimit.nextAction
                  : sourceFailureCode === "native_permission_declined"
                  ? "Provider permission was declined. Inspect the task and give explicit direction before starting further provider work. Automatic recovery is stopped."
                  : sourceFailureCode === "native_provider_approval_required"
                  ? "Approval required. Review the operation and update the agent's permission setting before retrying. This runner has no interactive approval handler."
                  : sourceFailureCode === NATIVE_PROVIDER_SESSION_CLOSED
                  ? NATIVE_PROVIDER_SESSION_CLOSED_ACTION
                  : sourceFailureCode === NATIVE_PROVIDER_STARTUP_REJECTED
                  ? startupRejectedAction
                  : sourceFailureCode === NATIVE_HARNESS_STATE_MISMATCH
                  ? harnessStateMismatchAction(error)
                  : sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED
                    || sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED
                  ? nativeAttachmentStagingRefusalAction(sourceFailureCode)
                  : sourceFailureCode === NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER
                  ? NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION
                  : sourceFailureCode === "native_session_cleanup_quarantined"
                  ? nativeCleanupRefusalAction(completedTurnCleanup)
                  : sourceFailureCode === "runner_remote_provider_verification_unavailable"
                    ? "Provider files could not be verified after two read attempts. Inspect the retained workspace and command transport before retrying the original run."
                  : sourceFailureCode === "runner_task_admission_rejected"
                    ? RUNNER_TASK_ADMISSION_REJECTED_ACTION
                  : sourceFailureCode === "runner_ingress_access_rejected"
                    ? "The computer provider rejected access. Restore the environment's credentials or permissions before retrying. Automatic retries are stopped."
                  : sourceFailureCode === "dot_remote_workspace_access_unavailable"
                    ? "OpenAI Dot workspace access is unsupported on remote or sandbox environments. Disable \"Workspace files and commands\" in the agent's settings or assign a local environment before retrying. Automatic retries are stopped."
                  : sourceFailureCode === NATIVE_SANDBOX_DISK_FULL
                    ? NATIVE_SANDBOX_DISK_FULL_ACTION
                  : sourceFailureCode === NATIVE_RUN_PAYLOAD_TOO_LARGE
                    ? NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION
                  : sourceFailureCode === "native_provider_terminal_failed"
                    ? "The provider session is permanently unusable. Verify stopped execution, completed actions, and task context before starting a linked continuation."
                  : sourceFailureCode === "native_governed_wait_settlement_pending"
                    ? "The work and waiting state are saved. Confirm shutdown of the retained execution and settle that same handoff without repeating provider work."
                  : sourceFailureCode === "native_provider_model_rejected" && !recoveryEvidence.providerSessionEstablished
                    ? NATIVE_STARTUP_MODEL_REJECTED_ACTION
                  : sourceFailureCode === "native_provider_model_rejected"
                    ? NATIVE_TURN_MODEL_REJECTED_ACTION
                  : sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE
                    ? NATIVE_PROVIDER_STATE_INCOMPATIBLE_ACTION
                  : sourceFailureCode === NATIVE_PROVIDER_SIDE_EFFECT_PENDING
                    ? NATIVE_PROVIDER_SIDE_EFFECT_PENDING_ACTION
                    : recoveryEvidence.recoveryMode === "ambiguous_state"
                      ? "Inspect the original provider failure and durable events; state is ambiguous and a replacement provider session is forbidden."
                      : integrityFailure
                        ? "Inspect the persisted runner events and checkpoint for a source-sequence integrity conflict; automatic recovery is stopped."
                        : sourceFailureCode === "native_provider_usage_limit"
                          ? "Restore model provider usage capacity, then explicitly retry the task. Automatic retries cannot resolve an exhausted provider allowance."
                          : ownershipUnverified
                            ? "Inspect the retained runner's executable and authenticated connection. Do not replace its provider until ownership is safely resolved."
                            : startupRetryExhausted
                              ? startupExhaustedAction ?? nativeStartupRetryExhaustedAction(attempt, providerCooldownAt)
                            : exhausted
                              ? "Inspect the persisted native session after its bounded resume budget was exhausted."
                              : recoveryEvidence.recoveryMode ===
                                  "bootstrap_retry"
                                ? recoveryEvidence.checkpointExists
                                  ? `Retry provider bootstrap on this same run${nativeStartupRetryWait(providerCooldownAt)}; durable evidence proves this run did no provider work of its own, and it resumes the provider session carried from its settled predecessor.`
                                  : `Retry provider bootstrap on this same run${nativeStartupRetryWait(providerCooldownAt)}; durable evidence proves no provider session or provider event was created.`
                                : "Resume this same run from its exact persisted native provider checkpoint after the retry delay.",
            }),
            nextAttemptAt,
            recoveryHistory: sql`(
              select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
              from jsonb_array_elements(
                coalesce(${nativeRunFinalizations.recoveryHistory}, '[]'::jsonb)
                || jsonb_build_array(${JSON.stringify({
                  at: now.toISOString(),
                  disposition: phase,
                  reason: sourceFailureCode,
                  controllerBootId: controller.bootId,
                  controllerGeneration:
                    input.restartRecovery?.controllerGeneration ?? null,
                  providerAttempt: attempt,
                  stderrTail: sanitizedStderrTail,
                  providerSessionEstablished:
                    recoveryEvidence.providerSessionEstablished,
                  checkpointExists: recoveryEvidence.checkpointExists,
                  ...(startupFailureSignature ? { startupFailureSignature } : {}),
                })}::jsonb)
              ) with ordinality as history(item, ordinal)
              where ordinal > greatest(
                jsonb_array_length(
                  coalesce(${nativeRunFinalizations.recoveryHistory}, '[]'::jsonb)
                  || jsonb_build_array(${JSON.stringify({
                    at: now.toISOString(),
                    disposition: phase,
                    reason: sourceFailureCode,
                    controllerBootId: controller.bootId,
                    controllerGeneration:
                      input.restartRecovery?.controllerGeneration ?? null,
                    providerAttempt: attempt,
                    stderrTail: sanitizedStderrTail,
                    providerSessionEstablished:
                      recoveryEvidence.providerSessionEstablished,
                    checkpointExists: recoveryEvidence.checkpointExists,
                    ...(startupFailureSignature ? { startupFailureSignature } : {}),
                  })}::jsonb)
                ) - 20,
                0
              )
            )`,
            updatedAt: now,
          })
          .where(
            and(
              eq(nativeRunFinalizations.runId, input.execution.binding.runId),
              eq(
                nativeRunFinalizations.companyId,
                input.execution.binding.companyId,
              ),
              eq(
                nativeRunFinalizations.issueId,
                input.execution.binding.issueId,
              ),
              eq(nativeRunFinalizations.leaseOwner, leaseOwner),
              eq(nativeRunFinalizations.attempt, attempt),
              eq(nativeRunFinalizations.controllerGeneration, controllerGeneration),
              isNull(nativeRunFinalizations.resultId),
              eq(nativeRunFinalizations.controllerBootId, controller.bootId),
              eq(nativeRunFinalizations.controllerPid, controller.pid),
              eq(
                nativeRunFinalizations.controllerProcessStartedAt,
                controller.processStartedAt,
              ),
              nativeExecutionLeaseHeldCondition({ remote: input.runnerExecutionTarget?.kind === "remote",
                controllerGeneration }),
            ),
          )
          .returning({ runId: nativeRunFinalizations.runId, resultId: nativeRunFinalizations.resultId })
          .then((rows) => rows[0] ?? null);
        if (!updated) {
          // Result acceptance intentionally prevents the failure transition.
          // Diagnose that case only under the same still-current authority;
          // stale or expired owners must retain the ordinary fencing error.
          const [acceptedUnderCurrentAuthority] = await tx
            .select({ runId: nativeRunFinalizations.runId })
            .from(nativeRunFinalizations)
            .innerJoin(nativeRunResults, and(
              eq(nativeRunResults.id, nativeRunFinalizations.resultId),
              eq(nativeRunResults.runId, input.execution.binding.runId),
              eq(nativeRunResults.companyId, input.execution.binding.companyId),
              eq(nativeRunResults.issueId, input.execution.binding.issueId),
              eq(nativeRunResults.schemaStatus, "accepted"),
            ))
            .where(and(
              eq(nativeRunFinalizations.runId, input.execution.binding.runId),
              eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
              eq(nativeRunFinalizations.issueId, input.execution.binding.issueId),
              eq(nativeRunFinalizations.leaseOwner, leaseOwner),
              eq(nativeRunFinalizations.attempt, attempt),
              eq(nativeRunFinalizations.controllerGeneration, controllerGeneration),
              eq(nativeRunFinalizations.controllerBootId, controller.bootId),
              eq(nativeRunFinalizations.controllerPid, controller.pid),
              eq(nativeRunFinalizations.controllerProcessStartedAt, controller.processStartedAt),
              gt(nativeRunFinalizations.leaseExpiresAt, sql`clock_timestamp()`),
              isNotNull(nativeRunFinalizations.resultId),
            ))
            .for("update", { of: nativeRunFinalizations, noWait: true })
            // A failed diagnostic read must retain the existing control error.
            .catch(() => []);
          if (acceptedUnderCurrentAuthority) throw new NativePostResultFailureError(error);
          throw new Error("native_session_lease_lost");
        }
        const [runBeforeWrite] = await tx
          .select({ status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode,
            nativePhase: heartbeatRuns.nativePhase, resultJson: heartbeatRuns.resultJson,
            runnerInstanceId: heartbeatRuns.runnerInstanceId, nativeSessionId: heartbeatRuns.nativeSessionId,
            costAccountedAt: heartbeatRuns.costAccountedAt })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, input.execution.binding.runId))
          .for("update");
        if (recoveryEvidence.unclaimedBootstrap && bootstrap) {
          const currentEvidence = await nativeProviderRecoveryEvidence({ db: tx as unknown as Db,
            runId: input.execution.binding.runId, executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
            sourceFailureCode, pluginTaskError, bootstrap });
          if (!runBeforeWrite || ["cancelled", "succeeded"].includes(runBeforeWrite.status)
            || Object.keys(record(runBeforeWrite.resultJson?.nativeCancellation)).length > 0
            || runBeforeWrite.runnerInstanceId !== bootstrap.identity.runnerInstanceId
            || runBeforeWrite.nativeSessionId !== bootstrap.identity.normalizedSessionId
            || currentEvidence.unclaimedBootstrap?.fingerprint !== recoveryEvidence.unclaimedBootstrap.fingerprint
            || currentEvidence.recoveryMode !== recoveryEvidence.recoveryMode) {
            throw new Error("native_runner_bootstrap_evidence_changed");
          }
        }
        const unusedTerminal = !!recoveryEvidence.unclaimedBootstrap && phase === "terminal_failure"
          && !runBeforeWrite?.costAccountedAt;
        if (unusedTerminal) await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, input.execution.binding.companyId);
        if (!ownershipUnverified) await notifyExternalAgentSettlement(tx, input.execution.binding);
        if (!ownershipUnverified) await notifyInstructionCollection(tx, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });
        if (!ownershipUnverified) await notifyCancelledWorkspacePreservation(tx, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId });
        if (!ownershipUnverified) await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId });
        let [updatedRun] = await tx
          .update(heartbeatRuns)
          .set({
            // An authentication timeout does not prove the retained runner or
            // its provider stopped. Preserve physical ownership until verified.
            ...(!ownershipUnverified
              ? {
                  status: "failed",
                  executionStatusDeliveryId: randomUUID(),
                  finishedAt: now,
                }
              : {}),
            nativePhase: phase,
            nativePhaseUpdatedAt: now,
            ...(unusedTerminal ? {
              usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || '{"accountingProviderWorkStarted":false}'::jsonb`,
              costAccountingPending: true,
            } : {}),
            error: message,
            resultJson: sql`(coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'remoteRunnerRecovery' - 'pluginTaskError')
              || ${JSON.stringify({
                ...(remoteRunnerRecovery ? { remoteRunnerRecovery } : {}),
                ...(pluginTaskError ? { pluginTaskError } : {}),
              })}::jsonb
              || ${providerFailure ? sql`jsonb_build_object('providerFailure', coalesce(${heartbeatRuns.resultJson}->'providerFailure', ${JSON.stringify(providerFailure)}::jsonb))` : sql`'{}'::jsonb`}
              || ${startupProviderLimit && phase === "terminal_failure"
                // providerFailure keeps an earlier attempt's failure; this names the limit that ended the run.
                ? sql`jsonb_build_object('providerLimitStartup', ${JSON.stringify({
                  failure: outputRedactor.redact(startupProviderLimit.failure),
                  observedAt: startupProviderLimit.observedAt.toISOString(),
                })}::jsonb)`
                : sql`'{}'::jsonb`}`,
            errorCode: ownershipUnverified
              ? NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE
              : sourceFailureCode,
            updatedAt: now,
          })
          .where(eq(heartbeatRuns.id, input.execution.binding.runId))
          .returning();
        if (updatedRun && exhausted && !ownershipUnverified && !updated.resultId) {
          updatedRun = await preserveNativeFailedWorkspace(tx as unknown as Db, updatedRun) ?? updatedRun;
        }
        if (
          updatedRun &&
          runBeforeWrite &&
          isNewTerminalRunFailure(runBeforeWrite, updatedRun)
        ) {
          terminalRunToReport = updatedRun;
        }
        const stillOwnsTask =
          failureTask?.assigneeAgentId === input.execution.binding.agentId &&
          ["in_progress", "in_review"].includes(failureTask.status) &&
          (!failureTask.executionRunId ||
            failureTask.executionRunId === input.execution.binding.runId) &&
          (!failureTask.checkoutRunId ||
            failureTask.checkoutRunId === input.execution.binding.runId);
        const resumeRefusedSuccessor = !ownershipUnverified && stillOwnsTask && phase === "terminal_failure"
          && (sourceFailureCode === "runner_task_admission_rejected" || providerRefusedResume)
          ? await materializeNativeResumeRefusedContinuation({ tx: tx as unknown as Db,
            companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId,
            runId: input.execution.binding.runId, agentId: input.execution.binding.agentId },
            providerRefusedResume ? "session_state_incompatible" : undefined)
          : null;
        let failureBlockStatusVersion: number | undefined;
        if (stillOwnsTask && recoveryProjection.issueStatus && !resumeRefusedSuccessor) {
          const projected = await issueService(tx as unknown as Db).update(
            input.execution.binding.issueId,
            { status: recoveryProjection.issueStatus },
            tx,
          );
          if (projected?.status === "blocked") failureBlockStatusVersion = projected.statusVersion;
        }
        if (
          !ownershipUnverified &&
          stillOwnsTask &&
          phase === "terminal_failure"
        ) {
          await notifyNativeStatusReassessment(tx, { companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId });
          await tx
            .update(issues)
            .set({ executionRunId: null, checkoutRunId: null, updatedAt: now })
            .where(eq(issues.id, input.execution.binding.issueId));
        }
        if (!stillOwnsTask) return;
        if (resumeRefusedSuccessor) {
          await tx.update(nativeRunFinalizations).set({
            failureDetail: sql`coalesce(${nativeRunFinalizations.failureDetail}, '{}'::jsonb) || ${JSON.stringify({
              successorRunId: resumeRefusedSuccessor.retryId, nextAction: nativeResumeRefusedMessage(resumeRefusedSuccessor.reason) })}::jsonb`,
          }).where(and(eq(nativeRunFinalizations.runId, input.execution.binding.runId),
            eq(nativeRunFinalizations.companyId, input.execution.binding.companyId)));
          return;
        }
        // The hold's reset deadline belongs to the provider-limit owner.
        if (providerLimit?.plan.automatic) await notifyDeliveryWork(tx, DELIVERY_QUEUES.providerLimitResume,
          JSON.stringify({ companyId: input.execution.binding.companyId }));
        await issueRecoveryActionService(
          tx as unknown as Db,
        ).upsertSourceScoped({
          companyId: input.execution.binding.companyId,
          sourceIssueId: input.execution.binding.issueId,
          kind: "active_run_watchdog",
          ownerType: recoveryProjection.recoveryActionOwnerType,
          ownerAgentId: recoveryProjection.recoveryActionOwnerAgentId,
          returnOwnerAgentId: input.execution.binding.agentId,
          cause: recoveryProjection.recoveryActionCause,
          fingerprint: createHash("sha256")
            .update(`${input.execution.binding.runId}:${failureCode}`)
            .digest("hex"),
          evidence: {
            runId: input.execution.binding.runId,
            ...(failureBlockStatusVersion !== undefined ? { nativeFailureBlock: {
              runId: input.execution.binding.runId,
              statusVersion: failureBlockStatusVersion,
            } } : {}),
            coordinatorAttempt: attempt,
            sourceFailureCode,
            ...(remoteRunnerRecovery ? { remoteRunnerRecovery } : {}),
            ...(pluginTaskError ? { pluginTaskError } : {}),
            recoveryDisposition: failureCode,
            recoveryMode: recoveryEvidence.recoveryMode,
            providerSessionEstablished:
              recoveryEvidence.providerSessionEstablished,
            ...(providerCooldownAt ? { providerCooldownAt: providerCooldownAt.toISOString() } : {}),
            ...(providerLimit?.plan.resetAt ? { providerLimitResetAt: providerLimit.plan.resetAt.toISOString() } : {}),
            ...(providerLimit ? { providerLimitAutomatic: providerLimit.plan.automatic,
              providerLimitEstimated: providerLimit.plan.estimated === true } : {}),
            ...(providerLimit && startupProviderLimit ? { providerLimitStartup: {
              failure: outputRedactor.redact(startupProviderLimit.failure),
              observedAt: startupProviderLimit.observedAt.toISOString(),
            } } : {}),
          },
          nextAction:
            providerLimit
              ? providerLimit.nextAction
              : sourceFailureCode === "native_permission_declined"
              ? "Provider permission was declined. Inspect the task and give explicit direction before starting further provider work. Automatic recovery is stopped."
              : sourceFailureCode === "native_provider_approval_required"
              ? "Approval required. Review the operation and update the agent's permission setting before retrying. This runner has no interactive approval handler."
              : sourceFailureCode === NATIVE_PROVIDER_SESSION_CLOSED
              ? NATIVE_PROVIDER_SESSION_CLOSED_ACTION
              : sourceFailureCode === NATIVE_PROVIDER_STARTUP_REJECTED
              ? startupRejectedAction
              : sourceFailureCode === NATIVE_HARNESS_STATE_MISMATCH
              ? harnessStateMismatchAction(error)
              : sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED
                || sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED
              ? nativeAttachmentStagingRefusalAction(sourceFailureCode)
              : sourceFailureCode === NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER
              ? NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION
              : sourceFailureCode === "native_session_cleanup_quarantined"
              ? nativeCleanupRefusalAction(completedTurnCleanup)
              : sourceFailureCode === "runner_task_admission_rejected"
                ? RUNNER_TASK_ADMISSION_REJECTED_ACTION
              : sourceFailureCode === "runner_ingress_access_rejected"
                ? "The computer provider rejected access. Restore the environment's credentials or permissions before retrying. Automatic retries are stopped."
              : sourceFailureCode === NATIVE_SANDBOX_DISK_FULL
                ? NATIVE_SANDBOX_DISK_FULL_ACTION
              : sourceFailureCode === NATIVE_RUN_PAYLOAD_TOO_LARGE
                ? NATIVE_RUN_PAYLOAD_TOO_LARGE_ACTION
              : sourceFailureCode === "native_provider_terminal_failed"
                ? "Verify that the failed provider stopped and reconcile its action outcomes. A linked continuation can proceed only after these checks succeed."
              : sourceFailureCode === "native_provider_model_rejected" && !recoveryEvidence.providerSessionEstablished
                ? NATIVE_STARTUP_MODEL_REJECTED_ACTION
              : sourceFailureCode === "native_provider_model_rejected"
                ? NATIVE_TURN_MODEL_REJECTED_ACTION
              : sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE
                ? NATIVE_PROVIDER_STATE_INCOMPATIBLE_ACTION
              : sourceFailureCode === NATIVE_PROVIDER_SIDE_EFFECT_PENDING
                ? NATIVE_PROVIDER_SIDE_EFFECT_PENDING_ACTION
                : recoveryEvidence.recoveryMode === "ambiguous_state"
                  ? "Inspect the original provider failure and explicitly resolve the ambiguous session state; do not open a replacement provider session."
                  : integrityFailure
                    ? "Inspect the persisted runner event collision and explicitly repair or replace the run; automatic retries are disabled."
                    : sourceFailureCode === "native_provider_usage_limit"
                      ? "Restore model provider usage capacity, then explicitly retry the task; automatic retries are stopped."
                      : ownershipUnverified
                        ? "Resolve the retained runner's authentication or executable compatibility before an explicit recovery; do not blindly restart, cancel, or replace its provider session."
                        : startupRetryExhausted
                          ? startupExhaustedAction ?? nativeStartupRetryExhaustedAction(attempt, providerCooldownAt)
                        : exhausted
                          ? "Inspect the provider trace and explicitly choose a replacement run or provider configuration; automatic provider work is stopped."
                          : recoveryEvidence.recoveryMode === "bootstrap_retry"
                            ? `Retry bootstrap on the same run${nativeStartupRetryWait(providerCooldownAt)} without manufacturing a provider checkpoint.`
                            : "Resume the exact persisted native session on the same heartbeat run.",
          wakePolicy: nextAttemptAt
            ? {
                kind: "resume_native_run",
                runId: input.execution.binding.runId,
                notBefore: nextAttemptAt.toISOString(),
              }
            : null,
          maxAttempts: 3,
          supersedeOnIdentityChange:
            recoveryProjection.supersedeOnIdentityChange,
        });
      })).catch(async (failure: unknown) => {
        // Emit after rollback so the diagnostic sink cannot deadlock on the
        // coordinator transaction. Reporting failure cannot change fencing.
        if (failure instanceof NativePostResultFailureError) {
          // The rejected write proved this exact, unexpired owner holds an
          // accepted result. Provider work is over and renewal is stopping, so
          // hand the lease to finalization now, as the success path does. A
          // retained lease would make the finalizer wait out its whole TTL.
          await stoppedLeaseRenewal;
          await boundedExecutionCleanup(async () => {
            await input.db.transaction(async tx => {
              await notifyNativeFinalizationWork(tx, input.execution.binding);
              await tx.update(nativeRunFinalizations)
                .set({ leaseOwner: null, leaseExpiresAt: null, recoveryState: null, recoveryRequestId: null, updatedAt: new Date() })
                .where(and(
                  eq(nativeRunFinalizations.runId, input.execution.binding.runId),
                  eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
                  eq(nativeRunFinalizations.issueId, input.execution.binding.issueId),
                  eq(nativeRunFinalizations.leaseOwner, leaseOwner),
                  eq(nativeRunFinalizations.attempt, attempt),
                  eq(nativeRunFinalizations.controllerGeneration, controllerGeneration),
                  eq(nativeRunFinalizations.controllerBootId, controller.bootId),
                  eq(nativeRunFinalizations.controllerPid, controller.pid),
                  eq(nativeRunFinalizations.controllerProcessStartedAt, controller.processStartedAt),
                  gt(nativeRunFinalizations.leaseExpiresAt, sql`clock_timestamp()`),
                  isNotNull(nativeRunFinalizations.resultId),
                ));
            });
          });
          await boundedExecutionCleanup(async () => {
            await input.onEvent?.({ eventType: "native.post_result_failure", level: "warn",
              message: "Native execution failed after its result was accepted.",
              payload: { ...failure.diagnostic } });
          });
        }
        throw failure;
      });
      // Pass the raw error only for closed settlement labels: its text bypasses
      // the identity redactor applied to the persisted message above.
      if (terminalRunToReport) {
        emitTerminalRunFailure(input.db, terminalRunToReport, { failureReport: { nativeCloseFailure: error } });
      }
      await boundedExecutionCleanup(async () => {
        await stoppedLeaseRenewal;
        await attemptFailureStep(() =>
          input.onLog?.(
            "stderr",
            `[paperclip-runner] native session execution failed: ${executionFailureMessage}\n`,
          ),
        );
        if (runnerSessionStartupScope) {
          await attemptFailureStep(() =>
            trace.end(runnerSessionStartupScope!, {
              endedAtMs: failedAtMs,
              outcome: "failed",
            }),
          );
        }
        if (agentTurnScope) {
          await attemptFailureStep(() =>
            trace.end(agentTurnScope!, {
              endedAtMs: failedAtMs,
              outcome: "failed",
            }),
          );
        }
        if (
          !ownershipUnverified &&
          warmSessionId !== null &&
          lifecyclePolicy.mode === "warm"
        ) {
          await attemptFailureStep(() =>
            releaseWarmNativeSession(
              warmSessionId!,
              warmSessionOwnerToken,
              lifecyclePolicy.idleTimeoutMs,
              true,
            ),
          );
        }
        if (taskSettleScope)
          await trace.end(taskSettleScope, { outcome: "failed" });
        await attemptFailureStep(() => controlPlane.flushEventPersistenceObservers());
        await trace.finish("failed");
      });
      throw error;
    } finally {
      // Even a secondary logging/recovery-write failure cannot authorize
      // heartbeat to release the retained process or its task ownership.
      if (ownershipUnverified) throw new NativeRunnerOwnershipUnverifiedError();
      if (protocolIntegrityFailure !== null) throw protocolIntegrityFailure;
    }
  } finally {
    // The provider turn is over, whether it succeeded or threw: what follows is
    // release and hand-back, which a follow-up's admission may wait for
    // (`warmSessionReleaseWait`). The outer execution's finally clears it.
    settlingNativeSessionScopes.set(nativeSessionScopeKey(input.execution), input.execution.binding.runId);
    releaseGitHubRun?.();
    if (githubAccess && (!warmSessionId || warmNativeSessions.get(warmSessionId)?.githubAccess !== githubAccess)) {
      const preserveLaunchers = nativeRunsDetachingForRestart.has(input.execution.binding.runId);
      await timeController("github_stop", () => githubAccess!.stop({ preserveLaunchers }));
    }
  }
  let postExecutionFailed = false;
  let postExecutionCleanupFailed = false;
  try {
    if (warmSessionId !== null && lifecyclePolicy.mode === "warm") {
      const retainSession = nativeRetainsWarmSession({ terminal: native.terminal, acceptedOutcome, continuationKind: native.result.continuation?.kind });
      const instructionCopy = input.instructionWorkingCopy;
      const ownedSession = warmNativeSessions.get(warmSessionId);
      let collectInstructions: boolean;
      try {
        collectInstructions = Boolean(instructionCopy && ownedSession?.ownerToken === warmSessionOwnerToken &&
          (instructionCopy.checkpointWarm
            ? !await timeController("instruction_checkpoint", () => waitForPostTurnAgentDirectoryOperation(() => instructionCopy.checkpointWarm!()))
            : await timeController("instruction_changes", () => instructionCopy.hasChanges())));
      } catch (error) {
        if (error instanceof AgentDirectoryOperationBusyError) {
          logger.warn(
            { runId: input.execution.binding.runId, issueId: input.execution.binding.issueId },
            "Post-turn agent directory checkpoint remained busy after bounded wait; retiring warm session for deferred collection",
          );
          collectInstructions = true;
        } else {
          await releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true)
            .catch(() => undefined);
          throw error;
        }
      }
      const collectedByOwner = ownedSession?.instructionCopy?.collectStopped === instructionCopy?.collectStopped
        || ownedSession?.instructionWorkingCopy?.collectStopped === instructionCopy?.collectStopped;
      if (collectInstructions && ownedSession) {
        ownedSession.closeOnReleaseReason = "registered instruction edits require stopped-provider collection";
      }
      if (retainSession && ownedSession?.ownerToken === warmSessionOwnerToken && !ownedSession.closeOnReleaseReason
        && pluginTaskSessionOwners.get(ownedSession.session)?.driver.releaseResume) {
        const scope = warmSessionId, entry = ownedSession, token = warmSessionOwnerToken;
        entry.finishRelease = async () => {
          const current = () => warmNativeSessions.get(scope) === entry && entry.ownerToken === token;
          if (!current()) return;
          try {
            if (nativeSessionStartups.get(input.execution.binding.runId)?.stopRequested) entry.closeOnReleaseReason = "warm native session cancelled";
            if (entry.closeOnReleaseReason) {
              await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
              forgetWarmNativeSession(scope, entry);
              return;
            }
            const deadline = Date.now() + Math.min(lifecyclePolicy.idleTimeoutMs,
              coldAdmissionTimeoutMs(input.execution.provider.kind,
                input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined, false));
            let released: DurableRecoveryIdentity | false | undefined;
            for (;;) {
              let gateTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                const gate = new Promise<never>((_resolve, reject) => {
                  const check = () => {
                    if (!current() || Date.now() >= deadline || entry.closeOnReleaseReason
                      || nativeSessionStartups.get(input.execution.binding.runId)?.stopRequested) {
                      reject(new Error("native_session_release_reconciliation_stopped"));
                    } else gateTimer = setTimeout(check, Math.min(25, deadline - Date.now()));
                  };
                  check();
                });
                // Observe late replies, but only this reservation may publish their result.
                released = await Promise.race([Promise.resolve().then(() => {
                  if (!current() || Date.now() >= deadline || entry.closeOnReleaseReason
                    || nativeSessionStartups.get(input.execution.binding.runId)?.stopRequested) {
                    throw new Error("native_session_release_reconciliation_stopped");
                  }
                  return entry.session.release?.();
                }), gate]);
                break;
              }
              catch {
                if (!current()) return;
                if (Date.now() >= deadline || entry.closeOnReleaseReason
                  || nativeSessionStartups.get(input.execution.binding.runId)?.stopRequested) {
                  entry.closeOnReleaseReason ??= "warm Runner release reconciliation expired";
                  await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
                  forgetWarmNativeSession(scope, entry);
                  return;
                }
                await new Promise(resolve => setTimeout(resolve, 250));
              }
              finally { clearTimeout(gateTimer); }
            }
            if (!current()) return;
            if (nativeSessionStartups.get(input.execution.binding.runId)?.stopRequested) entry.closeOnReleaseReason = "warm native session cancelled";
            if (entry.closeOnReleaseReason) {
              await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
              forgetWarmNativeSession(scope, entry);
              return;
            }
            if (released !== false && released !== undefined) {
              try {
                const operation = environmentTaskOperationSchema.parse({ kind: "release", identity: released });
                const target = input.runnerExecutionTarget;
                if (operation.kind !== "release" || operation.identity.runId !== input.execution.binding.runId
                  || operation.identity.normalizedSessionId !== nativeSessionKey(input.execution)
                  || operation.identity.runnerInstanceId !== effectiveRunnerInstanceId
                  || target?.kind !== "remote" || operation.identity.environmentLeaseId !== (durableRunnerBinding?.environmentLeaseId ?? target.leaseId)
                  || target.transport !== "sandbox" || !entry.pluginTaskId
                  || entry.pluginTaskId !== target.sandboxLeaseAcquisition?.providerLeaseId) {
                  throw new Error("native_session_released_source_mismatch");
                }
              } catch {
                entry.closeOnReleaseReason = "released Runner source could not be verified";
                await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
                forgetWarmNativeSession(scope, entry);
                return;
              }
              entry.released = true;
            }
          } catch {
            // The business turn already settled. An unknown release stays owned and active.
            logger.warn({ runId: input.execution.binding.runId }, "Retained Runner release remains unconfirmed");
          } finally {
            if (current()) {
              delete entry.finishRelease;
              entry.busy = false;
              armWarmNativeSessionIdleTimer(scope, entry, warmIdleCloseDelay(lifecyclePolicy.idleTimeoutMs));
            }
          }
        };
      } else await timeController("warm_release", () => releaseWarmNativeSession(
        warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, !retainSession,
      ));
      if (collectInstructions && !collectedByOwner) {
        try {
          await timeController("instruction_collection", () => waitForPostTurnAgentDirectoryOperation(() => instructionCopy!.collectStopped()));
        } catch (error) {
          if (error instanceof AgentDirectoryOperationBusyError) {
            logger.warn(
              { runId: input.execution.binding.runId, issueId: input.execution.binding.issueId },
              "Post-turn stopped agent directory collection remained busy after bounded wait; deferring to recovery sweep",
            );
          } else {
            throw error;
          }
        }
      }
    }
    assertControllerActive();
    if (
      planSynchronizations.length === 0 &&
      "executionMode" in input.execution &&
      input.execution.executionMode === "plan"
    ) {
      const markdown = semanticProviderPlanMarkdown(
        native.result as unknown as Record<string, unknown>,
      );
      if (markdown) {
        const digest = createHash("sha256").update(markdown).digest("hex");
        await recordPlanSynchronization({
          sourceEventId: `semantic-plan:${input.execution.binding.runId}:${digest}`,
          ...(native.turnId ? { turnId: native.turnId } : {}),
          eventType: "plan.updated",
          payload: {
            schema: "paperclip.plan.updated.v1",
            planId: `semantic:${native.turnId ?? input.execution.binding.runId}`,
            revision: 1,
            complete: true,
            markdown,
            source: "semantic_result_artifact",
          },
        });
      }
    }
  } catch (error) {
    postExecutionFailed = true;
    postExecutionCleanupFailed = !(error instanceof NativeControllerDetachedForRestartError);
    throw error;
  } finally {
    let renewalStopFailed = false;
    try {
      try {
        await leaseRenewal.stop();
      } catch (error) {
        renewalStopFailed = true;
        throw error;
      }
      if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
        throw new NativeControllerDetachedForRestartError();
      }
      const releaseNow = new Date();
      const released = await timeController("coordinator_release", () => input.db.transaction(async tx => {
        // A lease that lapsed untouched (host sleep) is still this owner's to release.
        await lockNativeExecutionLeaseForReacquire(tx, { ...input.execution.binding, leaseOwner });
        await notifyNativeFinalizationWork(tx, input.execution.binding);
        return tx.update(nativeRunFinalizations)
          .set({
            leaseOwner: null,
            leaseExpiresAt: null,
            recoveryState: null,
            recoveryRequestId: null,
            updatedAt: releaseNow,
          })
          .where(
            and(
              eq(nativeRunFinalizations.runId, input.execution.binding.runId),
              eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
              eq(nativeRunFinalizations.issueId, input.execution.binding.issueId),
              eq(nativeRunFinalizations.leaseOwner, leaseOwner),
              eq(nativeRunFinalizations.attempt, attempt),
              eq(nativeRunFinalizations.controllerBootId, controller.bootId),
              eq(nativeRunFinalizations.controllerPid, controller.pid),
              eq(
                nativeRunFinalizations.controllerProcessStartedAt,
                controller.processStartedAt,
              ),
              nativeExecutionLeaseHeldCondition({ remote: input.runnerExecutionTarget?.kind === "remote",
                controllerGeneration, relinquishAccepted: true }),
            ),
          )
          .returning({ runId: nativeRunFinalizations.runId })
          .then((rows) => rows[0] ?? null);
      }));
      if (!released) throw new Error("native_session_lease_lost");
    } catch (error) {
      if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
        throw new NativeControllerDetachedForRestartError({ stage: "post_result_cleanup",
          postExecutionCleanupFailed, renewalStopFailed });
      }
      if (!postExecutionFailed) throw error;
      logger.warn({ runId: input.execution.binding.runId }, "Native finalization claim release failed after an earlier error");
    }
  }
  const terminal = applyNativeAcceptedOutcome(acceptedOutcome, native.terminal);
  const finalization: NativeFinalizationResult = {
    schema: "paperclip.native-finalization.v1",
    runtimeMode: "native",
    runId: input.execution.binding.runId,
    issueId: input.execution.binding.issueId,
    companyId: input.execution.binding.companyId,
    result: native.result as unknown as Record<string, unknown>,
    terminal,
    turnId: native.turnId,
    sourceInstanceId: effectiveRunnerInstanceId,
    normalizedSessionId: native.normalizedSessionId,
    providerSessionId: native.providerSessionId,
    driverKind: native.driverKind,
    driverVersion: native.driverVersion,
    nativeEventCount: native.nativeEventCount,
    highestContiguousSourceSeq: native.highestContiguousSourceSeq,
    workspaceFinalizeStatus: "pending",
  };
  const providerFailure = acceptedOutcome ? null : providerFailureObservation.forTerminal(native.turnId, native.terminal);
  const providerExplanation = acceptedOutcome ? null : providerFailureObservation.providerFailureForTerminal(native.turnId, native.terminal);
  // Keep the generic failure behavior, but record why the turn failed.
  const unclassifiedTurnFailure = providerFailureObservation.unclassifiedTurnFailure(native.turnId, terminal);
  const terminalFailureOutcome = resolveNativeTerminalFailureOutcome({
    terminal,
    acceptedOutcome: Boolean(acceptedOutcome),
    providerFailure,
    providerExplanation,
    unclassifiedTurnFailure,
    providerUsageLimitObserved,
  });
  const adapterResult: AdapterExecutionResult = {
    exitCode: terminal.runTerminalState === "succeeded" ? 0 : 1,
    signal: null,
    timedOut: false,
    errorMessage: terminalFailureOutcome.errorMessage,
    ...(terminalFailureOutcome.errorCode ? { errorCode: terminalFailureOutcome.errorCode } : {}),
    resultJson: {
      nativeResult: native.result as unknown as Record<string, unknown>,
      nativeTerminal: terminal as unknown as Record<string, unknown>,
      ...((input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") ? { providerAccounting: { usage: null, cost: null, externallyBilled: true }, externalStopConfirmed: false } : {}),
      ...(input.execution.provider.kind === "cursor_cloud" ? { providerAccounting: { usage: null, cost: null, externallyBilled: true } } : {}),
      ...(providerFailure ? { nativeProviderFailure: providerFailure.diagnostic } : {}),
      ...(unclassifiedTurnFailure ? { nativeTurnFailure: unclassifiedTurnFailure } : {}),
      ...(providerExplanation ? { providerFailure: providerExplanation } : {}),
      ...(acceptedOutcome ? { providerFailureAfterAcceptedResult: {
        provider: acceptedOutcome.providerFailure.provider, category: acceptedOutcome.providerFailure.category } } : {}),
      ...(native.goalRolloverRequired ? { goalRolloverRequired: true } : {}),
      planSynchronizations,
    },
    summary: native.result.summary,
    sessionId: native.normalizedSessionId,
    sessionDisplayId: native.providerSessionId ?? native.normalizedSessionId,
    ...resolveNativeBilling(input.execution.provider, input.runnerEnvironment, input.billingIdentity),
    model: input.execution.provider.model,
    usage: input.execution.provider.kind === "cursor_cloud" ? undefined : normalizeNativeUsage(native.usage, { inputIncludesCacheReads: input.execution.provider.kind === "codex" }),
    costUsd: input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8" && normalizeNativeUsage(native.usage, { inputIncludesCacheReads: input.execution.provider.kind === "codex" })
      ? nativeUsageCostUsd(native.usage, input.execution.provider) ?? null : null,
    costUsdExact: input.execution.provider.kind !== "cursor_cloud" && typeof native.usage?.accountingCostUsdExact === "string" ? native.usage.accountingCostUsdExact : undefined,
    costStatus: input.execution.provider.kind !== "cursor_cloud" && nativeAccountingComplete && native.usage?.accountingCostIncomplete !== true
      ? input.execution.provider.kind === "aws_agentcore" || input.execution.provider.kind === "azure_foundry" ? "estimated" : undefined
      : "unpriced",
    usageComplete: nativeAccountingComplete,
    usageBasis: "per_run",
    ...(typeof native.usage?.providerRequestId === "string" && native.usage.providerRequestId
      ? { providerRequestId: native.usage.providerRequestId.slice(0, 250) } : {}),
    nativeFinalization: finalization,
  };
  if (taskSettleScope) {
    await trace.end(taskSettleScope, {
      outcome:
        terminal.runTerminalState === "succeeded" ? "ok" : "failed",
    });
  }
  await controlPlane.flushEventPersistenceObservers().catch(() => {});
  await trace.finish(
    terminal.runTerminalState === "succeeded" ? "ok" : "failed",
  );
  return adapterResult;
}

export function resolveNativeTerminalFailureOutcome(input: {
  terminal: Pick<PrpTerminalState, "runTerminalState" | "turnTerminalState" | "reportedWorkDisposition">;
  acceptedOutcome: boolean;
  providerFailure: { errorCode: string; errorMessage: string } | null;
  providerExplanation: ProviderFailure | null;
  unclassifiedTurnFailure: NativeTurnFailureDiagnostic | null;
  providerUsageLimitObserved: boolean;
}): { errorCode?: string; errorMessage: string | null } {
  if (input.terminal.runTerminalState === "succeeded") {
    return { errorMessage: null };
  }
  const usageLimitTerminal =
    !input.acceptedOutcome
    && input.terminal.runTerminalState === "failed"
    && input.terminal.turnTerminalState === "failed"
    && (
      input.providerUsageLimitObserved
      || input.providerExplanation?.category === "quota_exhausted"
      || input.providerExplanation?.category === "rate_limit"
      || (input.unclassifiedTurnFailure?.provider === "codex"
        && input.unclassifiedTurnFailure.codexErrorInfo === "usageLimitExceeded")
    );
  const errorCode =
    input.providerFailure?.errorCode
    ?? (usageLimitTerminal ? "native_provider_usage_limit" : undefined);
  const usageLimitMessage = usageLimitTerminal ? input.providerExplanation?.message.trim() || null : null;
  const errorMessage =
    input.providerFailure?.errorMessage
    ?? usageLimitMessage
    ?? explainNativeTurnFailure(input.unclassifiedTurnFailure)?.error
    ?? `Native session ${input.terminal.runTerminalState}`;
  return {
    ...(errorCode ? { errorCode } : {}),
    errorMessage,
  };
}

/** Billing identity follows the selected runtime and resolved credentials.
 * Unknown authentication remains unknown; a provider name does not prove billing mode. */
export function resolveNativeBilling(provider: NativeExecutionInput["provider"], env: NodeJS.ProcessEnv = {}, identity?: Pick<AdapterExecutionResult, "provider" | "biller" | "billingType">): Pick<AdapterExecutionResult, "provider" | "biller" | "billingType"> {
  if (provider.kind === "cursor_cloud") return { provider: "cursor", biller: "cursor", billingType: "unknown" };
  if (provider.kind === "grok_bot") return { provider: "grok_bot", biller: "unknown", billingType: "unknown" };
  if (identity) return identity.provider === "openai" && identity.billingType === "metered_api"
    ? { ...identity, biller: inferOpenAiCompatibleBiller(env, identity.biller ?? "unknown") }
    : identity;
  if (provider.kind === "claude_managed") return { provider: "anthropic", biller: "anthropic", billingType: "metered_api" };
  if (provider.kind === "aws_agentcore") return { provider: "aws_agentcore", biller: "aws_agentcore", billingType: "metered_api" };
  if (provider.kind === "azure_foundry") return { provider: "azure_foundry", biller: "microsoft_foundry", billingType: "metered_api" };
  if (provider.kind === "acpx" && ["cursor", "copilot"].includes(provider.agent)) {
    const biller = nativeUsageBiller(provider);
    return { provider: biller, biller, billingType: "unknown" };
  }
  if (provider.kind === "acpx" && provider.agent === "grok") {
    return { provider: "xai", biller: "xai", billingType: env.XAI_API_KEY ? "metered_api" : "unknown" };
  }
  if (provider.kind === "acpx" && provider.agent === "claude") {
    if (env.CLAUDE_CODE_USE_BEDROCK === "1") return { provider: "anthropic", biller: "aws_bedrock", billingType: "metered_api" };
    return { provider: "anthropic", biller: "anthropic", billingType: env.ANTHROPIC_API_KEY ? "metered_api" : env.CLAUDE_CODE_OAUTH_TOKEN ? "subscription_included" : "unknown" };
  }
  if (provider.kind === "opencode" || (provider.kind === "acpx" && provider.agent === "pi")) {
    const parts = (provider.model ?? "").split("/");
    const biller = parts.length > 1 ? parts[0] : provider.kind === "acpx" ? nativeUsageBiller(provider) : "unknown";
    const modelProvider = biller === "openrouter" && parts.length > 2 ? parts[1] : biller;
    const billingType = apiKeyBillingType(biller, env);
    const effectiveBiller = biller === "openai" && billingType === "metered_api"
      ? inferOpenAiCompatibleBiller(env, "openai") ?? "unknown" : biller;
    return { provider: modelProvider, biller: effectiveBiller, billingType };
  }
  if (provider.kind !== "codex" && !(provider.kind === "acpx" && provider.agent === "codex"))
    return { provider: "unknown", biller: "unknown", billingType: "unknown" };
  const billingType = apiKeyBillingType("openai", env, "codex");
  return { provider: "openai", biller: billingType === "metered_api" ? inferOpenAiCompatibleBiller(env, "openai") : "unknown", billingType };
}

function processEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** Preserve package-manager shims that resolve dependencies relative to argv[0]. */
export function buildRemoteCodexLauncherCommand(
  sourcePath: string,
  targetPath: string,
): string {
  if (sourcePath === targetPath)
    throw new Error("runner_remote_preinstalled_source_conflict");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const launcher = `#!/bin/sh\nexec ${quote(sourcePath)} "$@"\n`;
  // Replace atomically: writing through an existing symlink would corrupt the
  // image's shared CLI, and another run may be executing this launcher already.
  return (
    `umask 077; mkdir -p ${quote(posix.dirname(targetPath))} && ` +
    `[ ! -d ${quote(targetPath)} ] && ` +
    `paperclip_codex_launcher_tmp=$(mktemp ${quote(targetPath + ".tmp.XXXXXX")}) && ` +
    `trap 'rm -f "$paperclip_codex_launcher_tmp"' 0 && ` +
    `printf '%s' ${quote(launcher)} > "$paperclip_codex_launcher_tmp" && ` +
    `chmod 700 "$paperclip_codex_launcher_tmp" && ` +
    `mv -f "$paperclip_codex_launcher_tmp" ${quote(targetPath)}`
  );
}

export function mayUsePreinstalledRunnerArtifact(
  configuredRemoteBinaryPath: string | null | undefined,
  configuredArtifactAvailable = false,
): boolean {
  return !configuredRemoteBinaryPath?.trim() || configuredArtifactAvailable;
}

const RUNNERD_BUILD_METADATA_SCHEMA =
  "paperclip-runner/runnerd-build-metadata/v1";
export const RUNNERD_BINARY_CONTRACT_VERSION = 2;

const REMOTE_PROVIDER_PACK_SCHEMA = "paperclip-runner/remote-provider-pack/v1";
const REMOTE_PROVIDER_PACK_PINS = {
  nodeMinimum: "24.11.0",
  codex: QUALIFIED_ACPX_PROFILES.codex.agentRuntimeVersion,
  opencode: "1.18.34",
  acpx: QUALIFIED_ACPX_VERSION,
  claudeAcp: QUALIFIED_ACPX_PROFILES.claude.agentServerVersion,
  codexAcp: QUALIFIED_ACPX_PROFILES.codex.agentServerVersion,
  grok: QUALIFIED_ACPX_PROFILES.grok.agentRuntimeVersion,
} as const;
const REMOTE_PROVIDER_PACK_PROFILE_DIGESTS = {
  grok: QUALIFIED_ACPX_PROFILES.grok.commandDigest,
  claude:
    QUALIFIED_ACPX_PROFILES.claude.commandDigest,
  codex:
    QUALIFIED_ACPX_PROFILES.codex.commandDigest,
} as const;
const REMOTE_PROVIDER_PACK_ARTIFACT_PATHS = {
  grokLauncher: "dist/providers/grok/launcher.cjs",
  nodeCommand: "node_modules/node/bin/node",
  productionLock: "pnpm-lock.yaml",
  opencodeCommand: "node_modules/.bin/opencode",
  opencodeExecutable: "node_modules/opencode-ai/bin/opencode.exe",
  opencodeProxy: "dist/cli/opencode-app-server-proxy.cjs",
  acpxSidecar: "dist/cli/acpx-runtime-sidecar.cjs",
} as const;
// Antigravity may appear in either inventory; its release state, read at
// verification time, admits exactly one (antigravityProviderPackEntryRefusal).
const REMOTE_PROVIDER_PACK_PROVIDERS = ["pi", "cursor", "copilot", ...(QUALIFIED_ACPX_PROFILES.kimi.qualificationStatus !== "pending" ? ["kimi"] as const : []), "antigravity"] as const;
const REMOTE_PROVIDER_PACK_CANDIDATES = ["pi", "cursor", "copilot", ...(QUALIFIED_ACPX_PROFILES.kimi.qualificationStatus === "pending" ? ["kimi"] as const : []), "antigravity"] as const;

type RemoteProviderPackManifest = {
  schema: typeof REMOTE_PROVIDER_PACK_SCHEMA;
  digest: string;
  payload: {
    compatibility?: { opencode: number; acpx: number };
    pins: typeof REMOTE_PROVIDER_PACK_PINS;
    target: { platform: string; architecture: string };
    runnerSourceRevision: string;
    distDigest: string;
    bridgeDigest: string;
    acpxProfileDigests: typeof REMOTE_PROVIDER_PACK_PROFILE_DIGESTS;
    providers?: Partial<Record<typeof REMOTE_PROVIDER_PACK_PROVIDERS[number], {
      version: string; profileDigest: string; closureDigest: string; qualification: "qualified" | "pending";
      path: string; sha256: string;
    }>>;
    candidateProviders?: Partial<Record<typeof REMOTE_PROVIDER_PACK_CANDIDATES[number], {
      version: string; profileDigest: string; closureDigest: string; qualification: "qualified" | "pending";
      path: string; sha256: string;
    }>>;
    artifacts: {
      grokLauncher: { path: string; sha256: string };
      nodeCommand: { path: string; sha256: string };
      productionLock: { path: string; sha256: string };
      opencodeCommand: { path: string; sha256: string };
      opencodeExecutable: { path: string; sha256: string };
      opencodeProxy: { path: string; sha256: string };
      acpxSidecar: { path: string; sha256: string };
    };
  };
};

function sha256File(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

const unsupportedProviderDistEntry = (relativePath: string) => new Error(
  `runner_remote_provider_artifact_incompatible: unsupported dist entry ${relativePath}`,
);

export function sha256DirectoryTree(root: string): string {
  const hash = createHash("sha256");
  const visit = (directory: string, prefix = "") => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        hash.update(`directory\0${relativePath}\n`);
        visit(absolutePath, relativePath);
      } else if (entry.isFile()) {
        hash.update(`file\0${relativePath}\0${sha256File(absolutePath)}\n`);
      } else if (entry.isSymbolicLink()) {
        hash.update(
          `symlink\0${relativePath}\0${readlinkSync(absolutePath)}\n`,
        );
      } else {
        throw unsupportedProviderDistEntry(relativePath);
      }
    }
  };
  visit(root);
  return `sha256:${hash.digest("hex")}`;
}

function providerPackRelativePath(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    posix.normalize(value) !== value ||
    value.split("/").includes("..")
  ) {
    throw new Error(
      `runner_remote_provider_artifact_incompatible: invalid ${field}`,
    );
  }
  return value;
}

export function readRemoteProviderPackManifest(packRoot: string): RemoteProviderPackManifest {
  return readRemoteProviderPackIdentity(packRoot, true);
}

/**
 * `readRemoteProviderPackManifest` for a run path: the same checks in the same
 * order, but the controller files are hashed by streaming, off the event loop.
 */
export async function verifyRemoteProviderPackManifest(packRoot: string): Promise<RemoteProviderPackManifest> {
  const checks = providerPackIdentityChecks(packRoot, true);
  let step = checks.next();
  while (!step.done) {
    const request = step.value;
    const digest = request.kind === "file"
      ? await cachedFileSha256(request.path)
      : await cachedDirectoryTreeSha256(request.path, unsupportedProviderDistEntry);
    step = checks.next(digest);
  }
  return step.value;
}

export function readBundledRemoteProviderPackManifest(manifestPath = bundledRemoteProviderPackManifestPath(), target: "linux-x64" | "linux-arm64" = "linux-x64"): RemoteProviderPackManifest {
  const manifest = readRemoteProviderPackIdentity(dirname(manifestPath), false);
  if (`${manifest.payload.target.platform}-${manifest.payload.target.architecture}` !== target) {
    throw new Error(`runner_remote_provider_artifact_incompatible: bundled image pack must target ${target}`);
  }
  return manifest;
}

type ProviderPackHashRequest = { kind: "file" | "tree"; path: string };

function readRemoteProviderPackIdentity(packRoot: string, verifyControllerFiles: boolean): RemoteProviderPackManifest {
  const checks = providerPackIdentityChecks(packRoot, verifyControllerFiles);
  let step = checks.next();
  while (!step.done) {
    const request = step.value;
    step = checks.next(request.kind === "file" ? sha256File(request.path) : sha256DirectoryTree(request.path));
  }
  return step.value;
}

// Validates a provider pack manifest. Each controller-file digest it needs is
// yielded to the caller, so the sync and streamed readers share one order of
// checks and one set of errors.
function* providerPackIdentityChecks(
  packRoot: string,
  verifyControllerFiles: boolean,
): Generator<ProviderPackHashRequest, RemoteProviderPackManifest, string> {
  let manifest: RemoteProviderPackManifest;
  try {
    manifest = JSON.parse(
      readFileSync(resolve(packRoot, "provider-pack.json"), "utf8"),
    ) as RemoteProviderPackManifest;
  } catch (error) {
    // The terminal run report keeps the outer message, not the cause chain.
    // Keep a bounded reason there; raw filesystem errors include private paths.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const reason = error instanceof SyntaxError ? "invalid_json"
      : code === "ENOENT" ? "missing"
      : code === "EACCES" || code === "EPERM" ? "permission_denied"
      : code === "EISDIR" || code === "ENOTDIR" ? "invalid_path_type"
      : "io_error";
    throw new Error(
      `runner_remote_provider_artifact_incompatible: provider-pack.json is unreadable (${reason})`,
      { cause: error },
    );
  }
  const payload = manifest?.payload;
  if (
    manifest?.schema !== REMOTE_PROVIDER_PACK_SCHEMA ||
    !payload ||
    (payload.compatibility !== undefined && canonicalJson(payload.compatibility) !== canonicalJson(PROVIDER_PACK_COMPATIBILITY)) ||
    canonicalJson(payload.pins) !== canonicalJson(REMOTE_PROVIDER_PACK_PINS) ||
    canonicalJson(payload.acpxProfileDigests) !==
      canonicalJson(REMOTE_PROVIDER_PACK_PROFILE_DIGESTS) ||
    typeof payload.target?.platform !== "string" ||
    typeof payload.target?.architecture !== "string" ||
    !/^[0-9a-f]{40}(?:-dirty)?$/.test(payload.runnerSourceRevision) ||
    !/^sha256:[0-9a-f]{64}$/.test(payload.distDigest)
  ) {
    throw new Error(
      "runner_remote_provider_artifact_incompatible: provider pack pins or source revision do not match",
    );
  }
  const digest = `sha256:${createHash("sha256")
    .update(canonicalJson(payload))
    .digest("hex")}`;
  if (manifest.digest !== digest) {
    throw new Error(
      "runner_remote_provider_artifact_incompatible: provider pack manifest digest mismatch",
    );
  }
  const artifactEntries = [
    ["Grok builtin launcher", payload.artifacts?.grokLauncher, REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.grokLauncher],
    [
      "provider Node",
      payload.artifacts?.nodeCommand,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.nodeCommand,
    ],
    [
      "production lockfile",
      payload.artifacts?.productionLock,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.productionLock,
    ],
    [
      "OpenCode command",
      payload.artifacts?.opencodeCommand,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.opencodeCommand,
    ],
    [
      "OpenCode executable",
      payload.artifacts?.opencodeExecutable,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.opencodeExecutable,
    ],
    [
      "OpenCode proxy",
      payload.artifacts?.opencodeProxy,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.opencodeProxy,
    ],
    [
      "ACPX sidecar",
      payload.artifacts?.acpxSidecar,
      REMOTE_PROVIDER_PACK_ARTIFACT_PATHS.acpxSidecar,
    ],
  ] as const;
  for (const [label, artifact, expectedPath] of artifactEntries) {
    const artifactPath = providerPackRelativePath(
      artifact?.path,
      `${label} path`,
    );
    if (artifactPath !== expectedPath) {
      throw new Error(
        `runner_remote_provider_artifact_incompatible: ${label} path must be ${expectedPath}`,
      );
    }
    if (
      !/^sha256:[a-f0-9]{64}$/.test(artifact?.sha256 ?? "") ||
      (verifyControllerFiles && (yield { kind: "file", path: resolve(packRoot, artifactPath) }) !== artifact.sha256)
    ) {
      throw new Error(
        `runner_remote_provider_artifact_incompatible: ${label} digest mismatch`,
      );
    }
  }
  if (verifyControllerFiles && (yield { kind: "tree", path: resolve(packRoot, "dist") }) !== payload.distDigest) {
    throw new Error(
      "runner_remote_provider_artifact_incompatible: provider dist tree digest mismatch",
    );
  }
  for (const [inventory, candidates] of [["providers", payload.providers], ["candidateProviders", payload.candidateProviders]] as const) {
    if (candidates === undefined) continue;
    const allowedProviders: readonly string[] = inventory === "providers" ? REMOTE_PROVIDER_PACK_PROVIDERS : REMOTE_PROVIDER_PACK_CANDIDATES;
    if (!candidates || typeof candidates !== "object" || Array.isArray(candidates) || Object.keys(candidates).length > allowedProviders.length) {
      throw new Error("runner_remote_provider_artifact_incompatible: invalid candidate inventory");
    }
    for (const [provider, candidate] of Object.entries(candidates)) {
      const refusal = remoteProviderPackEntryRefusal({ provider, inventory, allowedProviders, target: payload.target, entry: candidate,
        listed: { providers: Boolean((payload.providers as Record<string, unknown> | undefined)?.[provider]),
          candidateProviders: Boolean((payload.candidateProviders as Record<string, unknown> | undefined)?.[provider]) },
        release: {
          profiles: QUALIFIED_ACPX_PROFILES, cursorClosures: CURSOR_DISTRIBUTION_PINS, kimiLinuxX64Closure: KIMI_DISTRIBUTION_CLOSURE_SHA256["linux-x64"],
          antigravityReleasePending: antigravityReleasePending(), antigravityPatchedClosures: ANTIGRAVITY_PATCHED_CLOSURE_SHA256,
        } });
      if (refusal) throw new Error(`runner_remote_provider_artifact_incompatible: ${refusal}`);
      const candidatePath = providerPackRelativePath(candidate.path, "candidate assets");
      if (verifyControllerFiles && (yield { kind: "tree", path: resolve(packRoot, candidatePath) }) !== candidate.sha256) {
        throw new Error("runner_remote_provider_artifact_incompatible: candidate asset tree digest mismatch");
      }
    }
  }
  const bridgeDigest = `sha256:${createHash("sha256")
    .update(payload.artifacts.opencodeProxy.sha256)
    .update("\n")
    .update(payload.artifacts.acpxSidecar.sha256)
    .update("\n")
    .update(payload.distDigest)
    .digest("hex")}`;
  if (payload.bridgeDigest !== bridgeDigest) {
    throw new Error(
      "runner_remote_provider_artifact_incompatible: provider bridge digest mismatch",
    );
  }
  return structuredClone(manifest);
}

export function assertRemoteRunnerBuildMetadata(
  value: unknown,
  requiredMode: RemoteRunnerTransportMode,
  requiredExternalProvider?: "openai_dot_mcp" | "grok_bot_mcp" | "muse_external_v1",
): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("runner_remote_artifact_metadata_invalid");
  }
  const metadata = value as Record<string, unknown>;
  if (
    metadata.schema !== RUNNERD_BUILD_METADATA_SCHEMA ||
    metadata.binaryName !== "paperclip-runnerd" ||
    metadata.packageName !== "@paperclipai/paperclip-runner" ||
    metadata.binaryContractVersion !== RUNNERD_BINARY_CONTRACT_VERSION
  ) {
    throw new Error("runner_remote_artifact_contract_incompatible");
  }
  // Older sandbox images share binary contract v2, but reject the zero
  // lifetime now used by the controller and cannot renew connection leases.
  // Reject them before launch so preparation stages the bundled runner instead.
  if (requiredExternalProvider && (!Array.isArray(metadata.externalProviderCapabilities)
      || !metadata.externalProviderCapabilities.includes(requiredExternalProvider))) {
    throw new Error(requiredExternalProvider === "muse_external_v1" ? "runner_remote_muse_capability_missing: install the current Paperclip Runner artifact" : "runner_remote_dot_capability_missing: install the current Paperclip Runner artifact");
  }
  const sessionCapabilities = Array.isArray(metadata.durableSessionCapabilities)
    ? metadata.durableSessionCapabilities
    : [];
  for (const capability of ["unlimited_runtime", "connection_lease_renewal"]) {
    if (!sessionCapabilities.includes(capability)) {
      throw new Error(`runner_remote_session_capability_missing:${capability}`);
    }
  }
  const modes = Array.isArray(metadata.prpTransportModes)
    ? metadata.prpTransportModes
    : [];
  if (!modes.includes(requiredMode)) {
    throw new Error(
      `runner_remote_transport_capability_missing:${requiredMode}`,
    );
  }
}

const REMOTE_RUNNER_STAGE_TIMEOUT_MS = 300_000;
const REMOTE_RUNNER_STREAM_FILE_MIN_BYTES = 1024 * 1024;
const REMOTE_SSH_PLATFORM_PROBE_TIMEOUT_MS = 60_000;

export async function stageRemoteRunnerFile(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  sourcePath: string;
  targetPath: string;
  mode: number;
  signal?: AbortSignal;
}): Promise<void> {
  const runner = input.runner;
  if (runner.syncIn) {
    await runner.syncIn([
      {
        operationId: `runner-stage-${randomUUID()}`,
        files: [
          {
            sourcePath: input.sourcePath,
            targetPath: input.targetPath,
            kind: "file",
            mode: input.mode,
          },
        ],
      },
    ]);
    return;
  }
  if (
    input.target.transport === "ssh" &&
    input.target.spec &&
    (await stat(input.sourcePath)).size >= REMOTE_RUNNER_STREAM_FILE_MIN_BYTES
  ) {
    try {
      await streamFileToSsh({
        spec: input.target.spec,
        sourcePath: input.sourcePath,
        targetPath: input.targetPath,
        mode: input.mode,
        timeoutMs: REMOTE_RUNNER_STAGE_TIMEOUT_MS,
        signal: input.signal,
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw remoteStagingFailure("runner_remote_staging_failed", {
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  const bytes = await readFile(input.sourcePath);
  const directory = posix.dirname(input.targetPath);
  const escapedDirectory = directory.replaceAll("'", "'\\''");
  const escapedTarget = input.targetPath.replaceAll("'", "'\\''");
  const script =
    `umask 077; mkdir -p '${escapedDirectory}' && ` +
    `paperclip_stage_file=$(mktemp '${escapedDirectory}/.paperclip-runner-file.XXXXXX') && ` +
    `trap 'rm -f "$paperclip_stage_file"' EXIT HUP INT TERM && ` +
    `base64 -d > "$paperclip_stage_file" && ` +
    `chmod ${input.mode.toString(8)} "$paperclip_stage_file" && ` +
    `[ ! -d '${escapedTarget}' ] && mv -f "$paperclip_stage_file" '${escapedTarget}'`;
  const result = await runner.execute({
    command: "sh",
    args: ["-c", script],
    stdin: bytes.toString("base64"),
    timeoutMs: REMOTE_RUNNER_STAGE_TIMEOUT_MS,
    bypassSession: true,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw remoteStagingFailure("runner_remote_staging_failed", result);
  }
}

function archiveExcludeArgs(entries: readonly string[]): string[] {
  for (const entry of entries) {
    const segments = entry.split("/");
    if (
      entry.length === 0 ||
      entry.startsWith("/") ||
      segments.some(
        (segment) =>
          segment === "" ||
          segment === "." ||
          segment === ".." ||
          !/^[A-Za-z0-9._-]+$/.test(segment),
      )
    ) {
      throw new Error("runner_remote_checkpoint_exclusion_invalid");
    }
  }
  return entries.map((entry) => `--exclude=./${entry}`);
}

// The provider sync-out recognizes the same tar diagnostics for a full disk.
const SANDBOX_DISK_FULL_PATTERN =
  /No space left on device|Disk quota exceeded|File\s?size limit exceeded|Wrote only \d+ of \d+ bytes/i;

async function removeRemoteCheckpointSnapshot(
  runner: CommandManagedRuntimeRunner,
  snapshotPath: string,
): Promise<void> {
  const escapedSnapshot = snapshotPath.replaceAll("'", "'\\''");
  await runner
    .execute({
      command: "sh",
      args: ["-c", `rm -rf -- '${escapedSnapshot}'`],
      bypassSession: true,
      timeoutMs: 30_000,
    })
    .catch(() => undefined);
}

const CHECKPOINT_SYNC_MS_PER_MIB = 2_000;

async function runRunnerDirectorySync(
  syncFn: NonNullable<CommandManagedRuntimeRunner["syncIn"]>,
  operations: SandboxSyncOperation[],
  options: SandboxSyncOptions | undefined,
): Promise<void> {
  // Preserve single-argument invocation when no override is needed so existing
  // runner test stubs matching `toHaveBeenCalledWith([operation])` keep passing.
  await (options ? syncFn(operations, options) : syncFn(operations));
}

const CHECKPOINT_ARCHIVE_BYTES_PREFIX = "__PAPERCLIP_ARCHIVE_BYTES__=";

function parsePositiveByteCount(stdout: string): number | null {
  const markerMatches = [...stdout.matchAll(/__PAPERCLIP_ARCHIVE_BYTES__=(\d+)/g)];
  const raw = markerMatches.at(-1)?.[1] ?? (/^\d+$/.test(stdout.trim()) ? stdout.trim() : null);
  if (!raw) return null;
  const bytes = Number(raw);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

export async function localDirectoryByteSize(
  root: string,
  fsOps: { readdir: typeof readdir; lstat: typeof lstat } = { readdir, lstat },
): Promise<number | null> {
  try {
    let totalBytes = 0;
    const pending = [root];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      for (const entry of await fsOps.readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          pending.push(path);
          continue;
        }
        const metadata = await fsOps.lstat(path);
        if (metadata.isDirectory()) {
          pending.push(path);
        } else if (metadata.isFile()) {
          totalBytes += metadata.size;
          if (
            sandboxSyncTimeoutMsForBytes(totalBytes, CHECKPOINT_SYNC_MS_PER_MIB) >=
            MAX_SANDBOX_SYNC_TIMEOUT_MS
          ) {
            return totalBytes;
          }
        }
      }
    }
    return totalBytes > 0 ? totalBytes : null;
  } catch {
    return null;
  }
}

async function remoteRunnerDirectoryByteSize(
  runner: CommandManagedRuntimeRunner,
  sourcePath: string,
): Promise<number | null> {
  const escapedSource = sourcePath.replaceAll("'", "'\\''");
  const result = await runner
    .execute({
      command: "sh",
      args: ["-c", `du -sk -- '${escapedSource}'`],
      bypassSession: true,
      timeoutMs: 10_000,
    })
    .catch(() => null);
  if (!result || result.exitCode !== 0 || result.timedOut) return null;
  const match = /^(\d+)\s/.exec(result.stdout.trim());
  if (!match) return null;
  const bytes = Number(match[1]) * 1024;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

export async function stageRemoteRunnerDirectory(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  sourcePath: string;
  targetPath: string;
  mode: number;
  excludeEntries?: readonly string[];
  signal?: AbortSignal;
}): Promise<void> {
  const excludeArgs = archiveExcludeArgs(input.excludeEntries ?? []);
  if (input.runner.syncIn) {
    let stagingParent: string | null = null;
    let sourcePath = input.sourcePath;
    try {
      if (excludeArgs.length > 0) {
        stagingParent = mkdtempSync(join(tmpdir(), "paperclip-runner-restore-"));
        const stagingRoot = join(stagingParent, "content");
        const archivePath = join(stagingParent, "stage.tar");
        mkdirSync(stagingRoot, { mode: 0o700 });
        const tarEnv = process.platform === "darwin" && process.env.COPYFILE_DISABLE !== "1"
          ? { ...process.env, COPYFILE_DISABLE: "1" }
          : process.env;
        try {
          await execFileBuffered(
            "tar",
            [...excludeArgs, "--no-xattrs", "-cf", archivePath, "-C", input.sourcePath, "."],
            {
              maxBuffer: 16 * 1024 * 1024,
              env: tarEnv,
            },
          );
          await execFileBuffered("tar", ["-xf", archivePath, "-C", stagingRoot], {
            maxBuffer: 16 * 1024 * 1024,
          });
        } finally {
          rmSync(archivePath, { force: true });
        }
        sourcePath = stagingRoot;
      }
      const syncOptions = resolveSandboxSyncOptions(
        await localDirectoryByteSize(sourcePath),
        CHECKPOINT_SYNC_MS_PER_MIB,
      );
      await runRunnerDirectorySync(
        input.runner.syncIn,
        [
          {
            operationId: `runner-stage-dir-${randomUUID()}`,
            files: [
              {
                sourcePath,
                targetPath: input.targetPath,
                kind: "directory",
                mode: input.mode,
              },
            ],
          },
        ],
        syncOptions,
      );
    } finally {
      if (stagingParent) rmSync(stagingParent, { recursive: true, force: true });
    }
    return;
  }
  if (input.target.transport === "ssh" && input.target.spec && (input.mode & 0o222) !== 0) {
    try {
      await streamDirectoryToSsh({
        spec: input.target.spec,
        sourceDir: input.sourcePath,
        targetDir: input.targetPath,
        mode: input.mode,
        excludeArgs,
        timeoutMs: REMOTE_RUNNER_STAGE_TIMEOUT_MS,
        signal: input.signal,
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw remoteStagingFailure("runner_remote_directory_staging_failed", {
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  const archive = await execFileBuffered(
    "tar",
    [...excludeArgs, "--no-xattrs", "-czf", "-", "-C", input.sourcePath, "."],
    {
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
  const escapedTarget = input.targetPath.replaceAll("'", "'\\''");
  const compareImmutable = `const fs=require("node:fs"),p=require("node:path");function same(a,b){const x=fs.lstatSync(a),y=fs.lstatSync(b);if((x.mode&511)!==(y.mode&511))return false;if(x.isDirectory())return y.isDirectory()&&fs.readdirSync(a).every(n=>same(p.join(a,n),p.join(b,n)));return x.isFile()&&y.isFile()&&fs.readFileSync(a).equals(fs.readFileSync(b));}try{process.exit(same(process.argv[1],process.argv[2])?0:1)}catch{process.exit(1)}`;
  const immutableStage = (input.mode & 0o222) === 0
    ? `staging=$(mktemp -d) && mkdir "$staging/compare" || exit 1; ` +
      `trap 'find "$staging" -type d -exec chmod u+w {} +; rm -rf -- "$staging"' EXIT; ` +
      `base64 -d > "$staging/archive" && ` +
      `tar "$@" -xzf "$staging/archive" -C "$staging/compare" && ` +
      `chmod ${input.mode.toString(8)} "$staging/compare" || exit 1; ` +
      `if node -e '${compareImmutable}' "$staging/compare" '${escapedTarget}'; then exit 0; fi; ` +
      `tar "$@" -xzf "$staging/archive" -C '${escapedTarget}'`
    : `base64 -d | tar "$@" -xzf - -C '${escapedTarget}'`;
  const script =
    `case "$(tar --version 2>/dev/null)" in *"GNU tar"*) set -- --delay-directory-restore ;; *) set -- ;; esac; ` +
    `umask 077; test ! -L '${escapedTarget}' && mkdir -p '${escapedTarget}' && ` +
    `{ ${immutableStage}; } && chmod ${input.mode.toString(8)} '${escapedTarget}'`;
  const result = await input.runner.execute({
    command: "sh",
    args: ["-c", script],
    stdin: archive.toString("base64"),
    timeoutMs: REMOTE_RUNNER_STAGE_TIMEOUT_MS,
    bypassSession: true,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw remoteStagingFailure("runner_remote_directory_staging_failed", result);
  }
}

/** The exact remote machine a pack sits on, when the target names one. */
export function remoteProviderPackSeal(target: Extract<AdapterExecutionTarget, { kind: "remote" }>): { targetKey: string } | null {
  const sandboxLease = "sandboxLeaseAcquisition" in target ? target.sandboxLeaseAcquisition?.providerLeaseId : undefined;
  const lease = sandboxLease ?? target.leaseId;
  if (!lease || !target.environmentId) return null;
  return { targetKey: `${target.transport}:${target.environmentId}:${lease}` };
}

/** The normal remote pack installer, without run/session/DB authority. Both
 * native execution and environment Test use the same admitted manifest and
 * complete archive/directory verification before a provider is invoked. */
export async function prepareRemoteProviderPackOnTarget(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  configuredProviderPackRoot: string | null;
  manifest: RemoteProviderPackManifest;
  provider?: PackProvider;
  signal?: AbortSignal;
  trace?: NativeRunTrace;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void | Promise<void>;
  acceptProvenanceDifferences?: boolean;
}): Promise<{ root: string; manifest: RemoteProviderPackManifest; source: "staged" | "preinstalled" | "uploaded" }> {
  const remoteTarget = input.target, remoteCommandRunner = input.runner;
  const configuredProviderPackRoot = input.configuredProviderPackRoot;
  const expectedProviderPackManifest = input.manifest;
  const stagedRemoteProviderPackRoot = posix.join(remoteTarget.remoteCwd, ".paperclip-runtime", "paperclip-runner", "provider-pack");
  let activeRemoteProviderPackRoot: string | null = null;
  let preinstalledProviderPackRoots: string[] = [];
  let selectedProviderPackManifest = expectedProviderPackManifest;
  const seal = remoteProviderPackSeal(remoteTarget);
  const verifyRemoteProviderPack = (packRoot: string, acceptProvenance = false) =>
    verifyRemoteProviderPackIdentity({ runner: remoteCommandRunner, cwd: remoteTarget.remoteCwd, packRoot,
      manifest: expectedProviderPackManifest, ...(input.provider ? { provider: input.provider } : {}),
      acceptProvenance: acceptProvenance && input.acceptProvenanceDifferences === true,
      ...(seal ? { seal } : {}) });
  const discoverPreinstalledProviderPack = async () => {
    if (!remoteTarget || !remoteCommandRunner) return [];
    const expectedDigestHex = remoteTarget.transport === "ssh"
      ? normalizeSha256Hex(expectedProviderPackManifest.digest)
      : null;
    const result = await remoteCommandRunner.execute({
      command: "sh",
      args: expectedDigestHex
        ? [
            "-c",
            SSH_PROVIDER_PACK_CACHE_DISCOVER_SCRIPT,
            "paperclip-ssh-provider-pack-discover",
            expectedDigestHex,
          ]
        : [
            "-c",
            'for candidate in /opt/paperclip-runner/provider-pack "$HOME/.local/share/paperclip-runner/provider-pack"; do if [ -f "$candidate/provider-pack.json" ]; then printf \'%s\\n\' "$candidate"; fi; done',
          ],
      cwd: remoteTarget.remoteCwd,
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0 || result.timedOut) return [];
    return result.stdout.split(/\r?\n/).map(parseRemoteExecutableCandidate)
      .filter((candidate): candidate is string => candidate !== null);
  };
  let rejectedSshCachedPack = false;
  const packSource = await prepareVerifiedRemoteProviderPack({
    trace: input.trace,
    verifyStaged: () => measureNativeRunnerSpan(
      input.trace,
      "provider_pack.verify",
      async () => { selectedProviderPackManifest = await verifyRemoteProviderPack(stagedRemoteProviderPackRoot, true); },
    ),
    usePreinstalled: async (onRejected) => useVerifiedPreinstalledRemoteProviderPack({
      onRejected,
      candidates: preinstalledProviderPackRoots = await measureNativeRunnerSpan(input.trace, "provider_pack.discover", discoverPreinstalledProviderPack),
      verifyAndLink: async (preinstalledProviderPack) => {
        const isSshCached = remoteTarget.transport === "ssh" && isSshCachedProviderPackPath(preinstalledProviderPack, expectedProviderPackManifest.digest);
        try {
          const preinstalledManifest = await measureNativeRunnerSpan(
            input.trace,
            "provider_pack.verify_preinstalled",
            () => verifyRemoteProviderPack(preinstalledProviderPack, true),
          );
          if (isSshCached) {
            const installed = await measureNativeRunnerSpan(input.trace, "provider_pack.link_preinstalled", () =>
              installCachedSshProviderPack({
                runner: remoteCommandRunner,
                cwd: remoteTarget.remoteCwd,
                cachedPackDir: preinstalledProviderPack,
                targetPath: stagedRemoteProviderPackRoot,
              }),
            );
            if (!installed) {
              throw providerPackIncompatible("link_failed", "cached SSH provider pack could not be installed");
            }
            activeRemoteProviderPackRoot = stagedRemoteProviderPackRoot;
            selectedProviderPackManifest = preinstalledManifest;
            await input.onLog?.(
              "stderr",
              "[paperclip-runner] reusing cached provider pack from the SSH host\n",
            );
            return;
          }
          const escapedSource = preinstalledProviderPack.replaceAll(
            "'",
            "'\\''",
          );
          const escapedTarget = stagedRemoteProviderPackRoot.replaceAll(
            "'",
            "'\\''",
          );
          const escapedParent = posix
            .dirname(stagedRemoteProviderPackRoot)
            .replaceAll("'", "'\\''");
          const linked = await measureNativeRunnerSpan(input.trace, "provider_pack.link_preinstalled", () => remoteCommandRunner.execute({
            command: "sh",
            args: [
              "-c",
              `umask 077; mkdir -p '${escapedParent}' && rm -rf '${escapedTarget}' && ln -s '${escapedSource}' '${escapedTarget}'`,
            ],
            cwd: remoteTarget.remoteCwd,
            bypassSession: true,
            timeoutMs: 10_000,
          }));
          if (linked.exitCode !== 0 || linked.timedOut) {
            throw providerPackIncompatible("link_failed", "preinstalled provider pack could not be linked");
          }
          activeRemoteProviderPackRoot = stagedRemoteProviderPackRoot;
          selectedProviderPackManifest = preinstalledManifest;
          await input.onLog?.(
            "stderr",
            "[paperclip-runner] using manifest-matched preinstalled provider pack\n",
          );
        } catch (error) {
          if (isSshCached) rejectedSshCachedPack = true;
          throw error;
        }
      },
    }),
    stageAndVerify: async () => {
      if (!configuredProviderPackRoot) {
        throw new Error("runner_remote_provider_artifact_incompatible: install the matching Paperclip package and Daytona image; the image provider pack did not match the bundled release identity");
      }
      if (!remoteCommandRunner.syncIn && !(remoteTarget.transport === "ssh" && remoteTarget.spec)) {
        throw new Error(
          "runner_remote_provider_artifact_incompatible: this remote transport cannot stage a provider pack; preinstall the exact manifest-matched pack",
        );
      }
      await uploadVerifiedProviderPack({
        root: configuredProviderPackRoot,
        sourceDigest: readRemoteProviderPackIdentity(configuredProviderPackRoot, false).digest,
        expectedDigest: expectedProviderPackManifest.digest,
        manifest: expectedProviderPackManifest,
        ...(input.provider ? { provider: input.provider } : {}),
        signal: input.signal,
        runner: remoteCommandRunner,
        cwd: remoteTarget.remoteCwd,
        targetPath: stagedRemoteProviderPackRoot,
        reuseRoots: preinstalledProviderPackRoots,
        trace: input.trace,
        verifyDirectory: async (sourceRoot) => { await verifyRemoteProviderPackManifest(sourceRoot); },
        stageDirectory: (sourceRoot) => stageRemoteRunnerDirectory({
          target: remoteTarget,
          runner: remoteCommandRunner,
          sourcePath: sourceRoot,
          targetPath: stagedRemoteProviderPackRoot,
          mode: 0o700,
          signal: input.signal,
        }),
        verifyStagedCore: async () => {
          const escapedTarget = stagedRemoteProviderPackRoot.replaceAll("'", "'\\''");
          const writable = await remoteCommandRunner.execute({
            command: "sh",
            args: ["-c", `test ! -L '${escapedTarget}' && test -d '${escapedTarget}'`],
            cwd: remoteTarget.remoteCwd,
            bypassSession: true,
            timeoutMs: 10_000,
          });
          if (writable.exitCode !== 0 || writable.timedOut) return false;
          try {
            await verifyRemoteProviderPackIdentity({
              runner: remoteCommandRunner,
              cwd: remoteTarget.remoteCwd,
              packRoot: stagedRemoteProviderPackRoot,
              manifest: expectedProviderPackManifest,
              provider: { kind: "opencode" },
              ...(seal ? { seal } : {}),
            });
            return true;
          } catch {
            return false;
          }
        },
        verifyUploaded: async () => { await verifyRemoteProviderPack(stagedRemoteProviderPackRoot); },
      });
      if (remoteTarget.transport === "ssh") {
        await populateCachedSshProviderPack({
          runner: remoteCommandRunner,
          cwd: remoteTarget.remoteCwd,
          sourcePackDir: stagedRemoteProviderPackRoot,
          digest: expectedProviderPackManifest.digest,
          replaceExisting: rejectedSshCachedPack,
        });
      }
      activeRemoteProviderPackRoot = stagedRemoteProviderPackRoot;
      selectedProviderPackManifest = expectedProviderPackManifest;
    },
  });
  activeRemoteProviderPackRoot = stagedRemoteProviderPackRoot;
  if (packSource === "staged") {
    await input.onLog?.(
      "stderr",
      "[paperclip-runner] reusing manifest-matched provider pack from the workspace\n",
    );
  }
  return { root: activeRemoteProviderPackRoot!, manifest: selectedProviderPackManifest, source: packSource };
}

/** Read selection identity only; verify controller contents only if upload is needed. */
export function resolveRemoteProviderPackSource(configuredPath?: string | null): {
  configuredRoot: string; manifest: RemoteProviderPackManifest;
} {
  const configuredRoot = configuredPath?.trim() || null;
  if (!configuredRoot || !existsSync(configuredRoot) || !lstatSync(configuredRoot).isDirectory()) {
    throw new Error("runner_remote_provider_artifact_incompatible: configure PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH with the build-owned provider pack");
  }
  return { configuredRoot, manifest: readRemoteProviderPackIdentity(configuredRoot, false) };
}

async function remoteRunnerPathExists(input: {
  runner: CommandManagedRuntimeRunner;
  path: string;
  kind: "file" | "directory";
}): Promise<boolean> {
  const escapedPath = input.path.replaceAll("'", "'\\''");
  const result = await input.runner.execute({
    command: "sh",
    args: ["-c", `test -${input.kind === "file" ? "f" : "d"} '${escapedPath}'`],
    bypassSession: true,
    timeoutMs: 10_000,
  });
  return result.exitCode === 0 && !result.timedOut;
}

async function assertSafeRemoteCheckpointArchive(archive: Buffer): Promise<void> {
  if (archive.length > MAX_REMOTE_CHECKPOINT_ARCHIVE_BYTES) {
    throw new Error("runner_remote_checkpoint_archive_too_large");
  }
  let names: string[];
  let verboseEntries: string[];
  try {
    names = (await execFileBuffered("tar", ["-tzf", "-"], {
      input: archive,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    }))
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    verboseEntries = (await execFileBuffered("tar", ["-tvzf", "-"], {
      input: archive,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    }))
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
  } catch {
    throw new Error("runner_remote_checkpoint_archive_invalid");
  }
  if (
    names.length === 0 ||
    names.length > MAX_REMOTE_CHECKPOINT_ENTRIES ||
    verboseEntries.length !== names.length
  ) {
    throw new Error("runner_remote_checkpoint_archive_invalid");
  }
  for (const name of names) {
    const normalized = name.replace(/^\.\//, "");
    if (
      name.includes("\0") ||
      name.startsWith("/") ||
      normalized.split("/").some((part) => part === "..")
    ) {
      throw new Error("runner_remote_checkpoint_archive_unsafe_path");
    }
  }
  for (const entry of verboseEntries) {
    const type = entry.trimStart()[0];
    if (type !== "-" && type !== "d") {
      throw new Error("runner_remote_checkpoint_archive_unsafe_entry");
    }
  }
  try {
    await execFileBuffered("tar", ["-xOzf", "-"], {
      input: archive,
      maxBuffer: MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES,
      timeout: 60_000,
    });
  } catch {
    throw new Error("runner_remote_checkpoint_archive_expanded_too_large");
  }
}

function assertSafeExtractedCheckpoint(root: string): void {
  const pending = [root];
  let entries = 0;
  let totalBytes = 0;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      entries += 1;
      if (entries > MAX_REMOTE_CHECKPOINT_ENTRIES) {
        throw new Error("runner_remote_checkpoint_too_many_entries");
      }
      const path = join(directory, entry.name);
      const metadata = lstatSync(path);
      if (
        metadata.isSymbolicLink() ||
        (!metadata.isDirectory() && !metadata.isFile())
      ) {
        throw new Error("runner_remote_checkpoint_unsafe_entry");
      }
      if (metadata.isDirectory()) {
        pending.push(path);
      } else {
        totalBytes += metadata.size;
        if (totalBytes > MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES) {
          throw new Error("runner_remote_checkpoint_expanded_too_large");
        }
      }
    }
  }
}

const REMOTE_CHECKPOINT_CAPTURE_ATTEMPTS = 3;
const REMOTE_CHECKPOINT_CAPTURE_RETRY_MS = 1_000;
const TRANSIENT_REMOTE_READ_MESSAGE = /\b(?:ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|socket hang up|fetch failed|no response returned)\b/;
/** `provider_state_unreadable` refusals whose underlying read was a dropped
 * connection. The refusal keeps its message for every other caller; only the
 * checkpoint read retry looks through it. */
const providerStateReadTransportFailures = new WeakMap<Error, unknown>();

/** A dropped or refused sandbox connection while reading settled state. A
 * mismatch, a missing directory or an unsafe archive is never transient. */
export function isTransientRemoteCheckpointReadFailure(error: unknown): boolean {
  if (error instanceof Error && providerStateReadTransportFailures.has(error)) {
    return isTransientRemoteCheckpointReadFailure(providerStateReadTransportFailures.get(error));
  }
  const reason = classifyRemoteConnectionError(error);
  if (reason !== null) return reason !== "tls_failure";
  return error instanceof Error && !error.message.startsWith("runner_")
    && TRANSIENT_REMOTE_READ_MESSAGE.test(error.message);
}

/** The refusal `inspectRemoteHarnessState` throws when the provider state
 * cannot be read, remembering the read failure behind it. */
export function remoteProviderStateUnreadable(readFailure: unknown): Error {
  const refusal = new Error("runner_harness_state_mismatch: provider_state_unreadable");
  providerStateReadTransportFailures.set(refusal, readFailure);
  return refusal;
}

/**
 * Repeats a read of settled state out of the sandbox after a dropped
 * connection, at most {@link REMOTE_CHECKPOINT_CAPTURE_ATTEMPTS} times in all.
 * Any other failure, and the last transient one, is thrown unchanged.
 */
export async function retryTransientRemoteCheckpointRead<T>(
  read: () => Promise<T>,
  onRetry: (attempt: number, attempts: number) => Promise<void> | void,
  retryDelayMs = REMOTE_CHECKPOINT_CAPTURE_RETRY_MS,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= REMOTE_CHECKPOINT_CAPTURE_ATTEMPTS || !isTransientRemoteCheckpointReadFailure(error)) throw error;
      await onRetry(attempt, REMOTE_CHECKPOINT_CAPTURE_ATTEMPTS);
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, retryDelayMs * attempt));
    }
  }
}

/**
 * Copy a remote runner directory into durable local state.
 *
 * Some provider homes contain process-local scratch trees (for example Codex's
 * `tmp/arg0` executable aliases). Those aliases can point outside the directory
 * and are neither portable nor required to resume a provider session. When a
 * provider supplies a native syncOut implementation, create a sibling snapshot
 * first so the live runtime remains untouched and the provider's archive safety
 * checks still apply to every persisted entry.
 *
 * The snapshot needs free sandbox disk. When the disk is full, the provider
 * applies the exclusions itself: its transfer can stream the directory without
 * writing an archive into the sandbox. Provider exclusions are not anchored to
 * the directory root, so this fallback also leaves out a nested entry that has
 * an excluded name (for example a nested `tmp`). It never copies more than the
 * snapshot would, and a checkpoint without those entries is more useful than
 * no checkpoint.
 */
export async function syncRemoteRunnerDirectoryOut(input: {
  runner: CommandManagedRuntimeRunner;
  sourcePath: string;
  targetPath: string;
  mode: number;
  excludeEntries?: readonly string[];
}): Promise<void> {
  if (
    !(await remoteRunnerPathExists({
      runner: input.runner,
      path: input.sourcePath,
      kind: "directory",
    }))
  )
    return;
  mkdirSync(resolve(input.targetPath, ".."), { recursive: true, mode: 0o700 });
  const excluded = input.excludeEntries ?? [];
  const excludeArgs = archiveExcludeArgs(excluded)
    .map((argument) => `'${argument}'`)
    .join(" ");
  if (input.runner.syncOut) {
    let syncSourcePath = input.sourcePath;
    let snapshotPath: string | null = null;
    let providerExclude: string[] | null = null;
    let syncBytes: number | null = null;
    let snapshotStdoutNonEmpty = false;
    if (excluded.length > 0) {
      const checkpointId = randomUUID();
      snapshotPath = posix.join(
        posix.dirname(input.sourcePath),
        `.paperclip-checkpoint-${checkpointId}`,
      );
      const archivePath = `${snapshotPath}.tar`;
      const escapedSource = input.sourcePath.replaceAll("'", "'\\''");
      const escapedSnapshot = snapshotPath.replaceAll("'", "'\\''");
      const escapedArchive = archivePath.replaceAll("'", "'\\''");
      const snapshotResult = await input.runner.execute({
        command: "sh",
        args: [
          "-c",
          `set -e; umask 077; mkdir -p '${escapedSnapshot}'; ` +
            `trap "rm -f '${escapedArchive}'" EXIT; ` +
            `tar ${excludeArgs} -cf '${escapedArchive}' -C '${escapedSource}' .; ` +
            `printf '\\n${CHECKPOINT_ARCHIVE_BYTES_PREFIX}%s\\n' "$(wc -c < '${escapedArchive}' | tr -d '[:space:]')"; ` +
            `tar -xf '${escapedArchive}' -C '${escapedSnapshot}'`,
        ],
        bypassSession: true,
        timeoutMs: REMOTE_RUNNER_STAGE_TIMEOUT_MS,
      });
      if (snapshotResult.exitCode !== 0 || snapshotResult.timedOut) {
        // A partial copy would hold sandbox disk that the next save needs.
        await removeRemoteCheckpointSnapshot(input.runner, snapshotPath);
        snapshotPath = null;
        if (
          snapshotResult.timedOut ||
          !SANDBOX_DISK_FULL_PATTERN.test(
            `${snapshotResult.stderr}\n${snapshotResult.stdout}`,
          )
        ) {
          throw new Error("runner_remote_checkpoint_snapshot_failed");
        }
        providerExclude = [...excluded];
      } else {
        syncSourcePath = snapshotPath;
        syncBytes = parsePositiveByteCount(snapshotResult.stdout);
        snapshotStdoutNonEmpty = snapshotResult.stdout.trim().length > 0;
      }
    }
    try {
      // Snapshot tar scripts emit a delimited archive size marker on stdout;
      // fall back to du -sk when no snapshot ran, disk-full fell back to provider
      // exclusions, or non-empty provider output omitted the marker.
      if (syncBytes === null && (excluded.length === 0 || providerExclude !== null || snapshotStdoutNonEmpty)) {
        syncBytes = await remoteRunnerDirectoryByteSize(input.runner, syncSourcePath);
      }
      const syncOptions = resolveSandboxSyncOptions(syncBytes, CHECKPOINT_SYNC_MS_PER_MIB);
      await runRunnerDirectorySync(
        input.runner.syncOut,
        [
          {
            operationId: `runner-checkpoint-dir-${randomUUID()}`,
            files: [
              {
                sourcePath: syncSourcePath,
                targetPath: input.targetPath,
                kind: "directory",
                mode: input.mode,
                ...(providerExclude ? { exclude: providerExclude } : {}),
              },
            ],
          },
        ],
        syncOptions,
      );
    } finally {
      if (snapshotPath) {
        await removeRemoteCheckpointSnapshot(input.runner, snapshotPath);
      }
    }
    return;
  }
  const escapedSource = input.sourcePath.replaceAll("'", "'\\''");
  const result = await input.runner.execute({
    command: "sh",
    args: ["-c", `tar ${excludeArgs} -czf - -C '${escapedSource}' . | base64`],
    bypassSession: true,
    timeoutMs: 120_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error("runner_remote_checkpoint_failed");
  }
  const archive = Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
  await assertSafeRemoteCheckpointArchive(archive);
  const parent = resolve(input.targetPath, "..");
  const stagingRoot = mkdtempSync(join(parent, ".paperclip-checkpoint-"));
  const stagedTarget = join(stagingRoot, "payload");
  const previousTarget = join(
    parent,
    `.paperclip-checkpoint-previous-${randomUUID()}`,
  );
  let previousMoved = false;
  let replacementInstalled = false;
  try {
    mkdirSync(stagedTarget, { recursive: true, mode: input.mode });
    // Extraction runs off the event loop into this call's private staging
    // directory. The swap below stays synchronous, so no other run can observe
    // or interleave with a half-installed checkpoint.
    await execFileBuffered(
      "tar",
      [
        "--no-same-owner",
        "--no-same-permissions",
        "-xzf",
        "-",
        "-C",
        stagedTarget,
      ],
      { input: archive, maxBuffer: 8 * 1024 * 1024, timeout: 60_000 },
    );
    assertSafeExtractedCheckpoint(stagedTarget);
    chmodSync(stagedTarget, input.mode);
    if (existsSync(input.targetPath)) {
      renameSync(input.targetPath, previousTarget);
      previousMoved = true;
    }
    renameSync(stagedTarget, input.targetPath);
    replacementInstalled = true;
    if (previousMoved) {
      rmSync(previousTarget, { recursive: true, force: true });
      previousMoved = false;
    }
  } catch (error) {
    if (
      previousMoved &&
      !replacementInstalled &&
      !existsSync(input.targetPath)
    ) {
      try {
        renameSync(previousTarget, input.targetPath);
        previousMoved = false;
      } catch {
        // Leave the last durable checkpoint at previousTarget. Deleting it in
        // finally would turn a failed replacement into irreversible data loss.
      }
    }
    throw error;
  } finally {
    if (previousMoved && replacementInstalled) {
      rmSync(previousTarget, { recursive: true, force: true });
    }
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export async function readRemoteRunnerState(input: {
  runner: CommandManagedRuntimeRunner;
  stateDirectory: string;
  recoveryDeadline?: number;
  stall?: RemoteRunnerPluginStall;
}): Promise<Record<string, unknown>> {
  const statePath = posix.join(input.stateDirectory, "runner-state.json");
  const escapedPath = statePath.replaceAll("'", "'\\''");
  const request = {
    command: "sh",
    args: ["-c", `test -f '${escapedPath}' && base64 < '${escapedPath}'`],
    bypassSession: true,
    timeoutMs: 10_000,
  };
  const result = input.recoveryDeadline === undefined
    ? await input.runner.execute(request)
    : await readRemoteRunnerRecoveryProbe({
        runner: input.runner, request, stage: "runner_state",
        deadline: input.recoveryDeadline, readOnly: true, stall: input.stall,
      });
  if (result.exitCode !== 0 || result.timedOut) {
    const error = new Error(
      `runner_remote_state_unavailable: exit=${result.exitCode} timedOut=${result.timedOut}${result.stderr.trim() ? ` ${redactSensitiveText(result.stderr).trim().slice(-512)}` : ""}`,
    );
    throw input.recoveryDeadline === undefined ? error : attachRemoteRunnerRecoveryDiagnostic(error,
      { stage: "runner_state", reason: result.timedOut ? "probe_timeout" : "state_read_failed" });
  }
  try {
    return record(JSON.parse(Buffer.from(result.stdout.replace(/\s+/g, ""), "base64").toString("utf8")));
  } catch (error) {
    throw input.recoveryDeadline === undefined ? error : attachRemoteRunnerRecoveryDiagnostic(error,
      { stage: "runner_state", reason: "state_invalid" });
  }
}

export function remoteRunnerStateNeverConnected(state: Record<string, unknown>): boolean {
  const empty = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 0;
  return state.lastConnectionProtocolVersion === null && state.lastControllerCommandSeq === 0
    && state.reconnectCount === 0 && Array.isArray(state.outbox) && state.outbox.length === 0
    && state.pendingTerminalDelivery === null && empty(state.processedCommands);
}

async function readRemoteRunnerProviderState(input: {
  runner: CommandManagedRuntimeRunner;
  stateDirectory: string;
  execution: NativeExecutionInput;
}): Promise<Record<string, unknown>> {
  const statePath = posix.join(
    input.stateDirectory,
    runnerProviderStateFilename(input.execution),
  );
  const escapedPath = statePath.replaceAll("'", "'\\''");
  const result = await input.runner.execute({
    command: "sh",
    args: ["-c", `test -f '${escapedPath}' && base64 < '${escapedPath}'`],
    bypassSession: true,
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error("runner_remote_provider_state_unavailable");
  }
  return record(
    JSON.parse(
      Buffer.from(result.stdout.replace(/\s+/g, ""), "base64").toString("utf8"),
    ),
  );
}

const REMOTE_RUNNER_PROCESS_IDENTITY_WAIT_MS = 20_000;
const REMOTE_RUNNER_SSH_PROCESS_IDENTITY_WAIT_MS = 60_000;
const REMOTE_RUNNER_PROCESS_IDENTITY_READ_TIMEOUT_MS = 2_000;
const REMOTE_RUNNER_SSH_PROCESS_IDENTITY_READ_TIMEOUT_MS = 15_000;
const REMOTE_RUNNER_PROCESS_POLL_MS = 1_000;

// Linux boot identity plus start ticks identifies a process generation across
// PID reuse. exec preserves both the launch shell's PID and its start ticks.
const REMOTE_RUNNER_PROCESS_FINGERPRINT_SCRIPT =
  "process_fingerprint=$(node -e 'const fs=require(\"node:fs\");const statPath=\"/proc/\"+process.argv[1]+\"/stat\";if(fs.existsSync(statPath)){try{const stat=fs.readFileSync(statPath,\"utf8\");const end=stat.lastIndexOf(\") \");const ticks=stat.slice(end+2).trim().split(/\\s+/)[19];const boot=fs.readFileSync(\"/proc/sys/kernel/random/boot_id\",\"utf8\").trim();if(end<0||!/^\\d+$/.test(ticks||\"\")||!/^[-a-fA-F0-9]+$/.test(boot))process.exit(4);process.stdout.write(\"linux:\"+boot+\":\"+ticks)}catch{process.exit(4)}}else if(process.platform===\"darwin\"){try{const cp=require(\"node:child_process\");const boot=cp.execFileSync(\"/usr/sbin/sysctl\",[\"-n\",\"kern.bootsessionuuid\"],{encoding:\"utf8\"}).trim().toLowerCase();const lstart=cp.execFileSync(\"/bin/ps\",[\"-o\",\"lstart=\",\"-p\",process.argv[1]],{encoding:\"utf8\",env:{...process.env,LC_ALL:\"C\",TZ:\"UTC\"}}).trim();const started=Date.parse(lstart+\" UTC\");if(!/^[-a-f0-9]+$/.test(boot)||!Number.isSafeInteger(started)||started<=0)process.exit(4);process.stdout.write(\"darwin:\"+boot+\":\"+started)}catch{process.exit(4)}}else{process.exit(4)}' \"$pid\")";

const REMOTE_RUNNER_IDENTITY_CHECK_SCRIPT =
  'set -eu; identity_path=$1; expected_nonce=$2; expected_runner_id=$3; expected_pid=$4; test -f "$identity_path" && test ! -L "$identity_path" || exit 3; { IFS= read -r nonce; IFS= read -r pid; IFS= read -r started_at; IFS= read -r runner_id; } < "$identity_path"; test "$nonce" = "$expected_nonce" && test "$runner_id" = "$expected_runner_id" && test "$pid" = "$expected_pid" && test -n "$started_at" || exit 4; kill -0 "$pid" 2>/dev/null || exit 3; if test -r "/proc/$pid/cmdline"; then command_line=$(tr "\\000" "\\n" < "/proc/$pid/cmdline"); printf "%s\\n" "$command_line" | grep -Fqx -- "--runner-id" || exit 4; printf "%s\\n" "$command_line" | grep -Fqx -- "$expected_runner_id" || exit 4; fi';

/**
 * Move the remote Runner state ($1) into its epoch archive directory ($2) as
 * $3, then print the archived snapshot. A retry succeeds when the state is
 * already archived, and when a byte-identical live copy sits beside the
 * archive (the same rules as the controller and the computer Launcher). Any
 * other live copy, or a host without `cmp`, fails closed.
 */
export const REMOTE_RUNNER_AUTHORITY_ARCHIVE_SCRIPT =
  'set -eu; if test -L "$2" || { test -e "$2" && test ! -d "$2"; }; then exit 1; fi; ' +
  'if test -f "$1" && test ! -L "$1" && test ! -e "$3" && test ! -L "$3"; then umask 077; install -d -m 0700 "$2"; mv -- "$1" "$3"; ' +
  'elif test ! -e "$1" && test ! -L "$1" && test -f "$3" && test ! -L "$3"; then :; ' +
  'elif test -f "$1" && test ! -L "$1" && test -f "$3" && test ! -L "$3" && command -v cmp >/dev/null 2>&1 && cmp -s "$1" "$3"; then rm -f -- "$1"; ' +
  'else exit 1; fi; base64 < "$3"';

/**
 * A detached remote runnerd has no controller-side stderr. Its stderr goes to
 * this file in its private diagnostics directory instead of /dev/null, so the
 * reason a Runner exited stays in the sandbox for recovery to read. The file
 * never leaves the sandbox on its own; recovery reads a short redacted tail.
 */
export const REMOTE_RUNNER_PROCESS_STDERR_FILE = "runnerd.process-stderr.log";
/** Above this size the file is rotated once at launch, so each runnerd starts with a fresh file. */
export const REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES = 1_048_576;
/** The disk backstop for one runnerd's lifetime: above this size the trimmer keeps the last 1 MiB. */
export const REMOTE_RUNNER_PROCESS_STDERR_TRIM_BYTES = 8_388_608;
const REMOTE_RUNNER_PROCESS_STDERR_KEEP_BYTES = 1_048_576;

/**
 * The disk backstop for a running runnerd's stderr file ($1 pid, $2 file). It
 * runs detached from runnerd (double fork) with its own argv and ends with
 * runnerd. Rewriting the kept tail can drop a line runnerd appends between the
 * copy and the rewrite, so it acts only past 8 MiB, which ordinary stderr
 * volume never reaches. runnerd's own exit reason is not on this stream: it
 * writes that to `runnerd.stderr.log` itself, which no trimmer touches.
 */
const REMOTE_RUNNER_PROCESS_STDERR_TRIM_SCRIPT =
  `pid=$1; log=$2; while kill -0 "$pid" 2>/dev/null; do sleep 15; size=$(wc -c 2>/dev/null < "$log" | tr -d " "); ` +
  `if test "\${size:-0}" -gt ${REMOTE_RUNNER_PROCESS_STDERR_TRIM_BYTES} && test -f "$log" && test ! -L "$log"; then ` +
  `tail -c ${REMOTE_RUNNER_PROCESS_STDERR_KEEP_BYTES} -- "$log" > "$log.trim" && cat -- "$log.trim" > "$log"; rm -f -- "$log.trim"; fi; done`;

/**
 * Two runnerd processes must never share one durable state directory. A Runner
 * from an interrupted attempt (for example, launched by the previous server
 * just before an upgrade) can still hold that state and the ingress port, and
 * each launch overwrites the identity marker that pointed at it, so no later
 * reattachment can adopt it and every new Runner fails to bind the port.
 *
 * A launch therefore stops a `paperclip-runnerd` that is still serving this
 * exact `--state-dir`. A launch only happens after the server chose not to
 * adopt a Runner: a same-run reattachment proves the marker's Runner gone
 * first, or replaces a Runner that left the previous attempt's recovery read
 * unanswered. Any other transient reattachment failure never reaches a launch.
 *
 * The stop runs in node ($1 the runnerd binary, $2 the state directory, then
 * candidate PIDs):
 * - It re-checks each candidate: argv[0] is `paperclip-runnerd`, it is not a
 *   `reap-lineage` command, and `--state-dir` is followed by this directory.
 * - It records processes by PID and start time: the Runner, its descendants,
 *   and members of a process group or session that a recorded process leads
 *   while that leader is alive (provider tools start their own sessions). It
 *   signals a PID only while its start time still matches, so a reused PID is
 *   never signalled, and it never signals a whole process group.
 * - It sends TERM and waits up to 5 s, then KILL with a 2 s wait. A survivor
 *   fails the launch with `runner_stale_state_holder_alive`.
 * - It runs `<binary> reap-lineage` for the stopped Runner, which stops the
 *   tools its journal recorded that have left the process tree. Any refusal
 *   fails the launch with `runner_stale_lineage_unproven`, with two
 *   exceptions that continue with a warning in the log. A Runner that kept no
 *   journal has nothing more to reap once its visible lineage is gone. And
 *   `unattributed_orphan` (reported only after every recorded process is gone)
 *   is accepted only when every orphan it names is proven to have another
 *   owner: this launch's own detached shell, a `paperclip-runnerd` serving a
 *   different state directory, or that Runner's stderr trimmer. Any other
 *   orphan could be an old tool, so the launch fails closed.
 *
 * A failure exits before the identity marker is written, so the existing
 * marker is kept, and the reason goes to the process stderr log when that path
 * is a plain file. A normal launch finds no runnerd on its state directory:
 * its cost is one grep over /proc plus reading argv[0] of the few processes
 * that name the directory (this launch's own subshell), and node does not
 * start.
 *
 * The script is embedded in a double-quoted shell word, so it must not contain
 * a double quote, dollar sign, backquote, or backslash.
 */
export const REMOTE_RUNNER_STALE_LINEAGE_STOP_SCRIPT = [
  "const fs=require('fs'),cp=require('child_process');",
  "const binary=process.argv[1],stateDir=process.argv[2],candidates=process.argv.slice(3).map(Number);",
  "const self=[process.pid,process.ppid];",
  "const stat=p=>{try{const s=fs.readFileSync('/proc/'+p+'/stat','utf8'),r=s.slice(s.lastIndexOf(')')+2).split(' ');",
  "return{state:r[0],ppid:Number(r[1]),pgrp:Number(r[2]),sid:Number(r[3]),start:r[19]}}catch{return null}};",
  "const table=()=>{const t=new Map();for(const d of fs.readdirSync('/proc')){if(String(Number(d))!==d)continue;const s=stat(d);if(s)t.set(Number(d),s)}return t};",
  "const args=p=>{try{return fs.readFileSync('/proc/'+p+'/cmdline','utf8').split(String.fromCharCode(0))}catch{return null}};",
  "const serving=p=>{const a=args(p);return a!==null&&a[0].split('/').pop()==='paperclip-runnerd'&&a[1]!=='reap-lineage'&&a.includes('--state-dir')?a:null};",
  "const holds=p=>{const a=serving(p);return a!==null&&a.some((v,i)=>v==='--state-dir'&&a[i+1]===stateDir)};",
  "const otherRunner=p=>{const a=serving(p);return a!==null&&!roots.includes(p)&&!holds(p)};",
  "const members=new Map(),roots=[];",
  "const live=(t,p)=>{const s=t.get(p);return s!==undefined&&members.get(p)===s.start&&s.state!=='Z'&&!self.includes(p)};",
  "const expand=t=>{for(let grew=true;grew;){grew=false;for(const[p,s]of t){if(members.has(p)||self.includes(p))continue;",
  "if(live(t,s.ppid)||(s.pgrp!==p&&live(t,s.pgrp)&&t.get(s.pgrp).pgrp===s.pgrp)||(s.sid!==p&&live(t,s.sid)&&t.get(s.sid).sid===s.sid)){members.set(p,s.start);grew=true}}}};",
  "const left=t=>[...members.keys()].filter(p=>live(t,p));",
  "const t0=table();for(const p of candidates){const s=t0.get(p);if(s&&s.state!=='Z'&&!self.includes(p)&&holds(p)){roots.push(p);members.set(p,s.start)}}",
  "if(roots.length===0)process.exit(0);",
  "const pause=new Int32Array(new SharedArrayBuffer(4));",
  "const stop=(sig,ms)=>{const sent=new Set(),end=Date.now()+ms;for(;;){const t=table();expand(t);const rest=left(t);if(rest.length===0)return true;if(Date.now()>=end)return false;",
  "for(const p of rest){const k=p+':'+members.get(p);if(!sent.has(k)){sent.add(k);try{process.kill(p,sig)}catch{}}}Atomics.wait(pause,0,0,100)}};",
  "if(!stop('SIGTERM',5000)&&!stop('SIGKILL',2000)){console.error('runner_stale_state_holder_alive: runner '+roots.join(',')+' still holds this state folder; alive: '+left(table()).join(','));process.exit(1)}",
  "for(const p of roots){let out='';try{out=cp.execFileSync(binary,['reap-lineage','--state-dir',stateDir,'--runner-pid',String(p),'--grace-ms','1000','--deadline-ms','5000'],",
  "{encoding:'utf8',timeout:7000,killSignal:'SIGKILL',stdio:['ignore','pipe','ignore']})}catch(e){out=String(e.stdout||'')}",
  "let r=null;try{r=JSON.parse(out.trim().split(String.fromCharCode(10)).pop())}catch{}",
  "if(r&&r.verified===true)continue;",
  "if(r&&r.reason==='journal_unavailable'){console.error('runner_stale_lineage_partial: runner '+p+': journal_unavailable');continue}",
  "const owned=x=>{const q=Number(x);if(self.includes(q))return true;const a=args(q);if(a===null)return true;",
  "return otherRunner(q)||(a[3]==='paperclip-runner-stderr-trim'&&otherRunner(Number(a[4])))};",
  "if(r&&r.reason==='unattributed_orphan'&&Array.isArray(r.remaining)&&r.remaining.every(owned)){console.error('runner_stale_lineage_partial: runner '+p+': unattributed_orphan owned elsewhere '+r.remaining.join(','));continue}",
  "console.error('runner_stale_lineage_unproven: runner '+p+': '+(r?r.reason:'no reap report'));process.exit(1)}",
  "process.exit(0)",
].join("");

const REMOTE_RUNNER_STALE_STATE_FENCE_SCRIPT =
  'state_dir=""; previous_arg=""; for arg in "$@"; do if test "$previous_arg" = "--state-dir"; then state_dir=$arg; fi; previous_arg=$arg; done; ' +
  'if test -n "$state_dir" && test -r /proc/self/cmdline; then stale_pids=""; ' +
  'for stale_cmdline in $(grep -l -s -z -F -x -- "$state_dir" /proc/[0-9]*/cmdline 2>/dev/null || true); do ' +
  'stale_pid=${stale_cmdline#/proc/}; stale_pid=${stale_pid%/cmdline}; ' +
  'case "$stale_pid" in ""|*[!0-9]*|"$$") continue ;; esac; ' +
  // This shell's own subshells and the grep name the directory too; only a runnerd goes on to node.
  'stale_binary=$( { tr "\\000" "\\n" < "$stale_cmdline" | head -n 1; } 2>/dev/null ) || continue; ' +
  'test "${stale_binary##*/}" = "paperclip-runnerd" || continue; stale_pids="$stale_pids $stale_pid"; done; ' +
  // The same path rules as the stderr log below: never write through a symlink or into a non-file.
  `if test -n "$stale_pids"; then fence_log="$diagnostics_directory/${REMOTE_RUNNER_PROCESS_STDERR_FILE}"; ` +
  'if test -L "$fence_log" || { test -e "$fence_log" && test ! -f "$fence_log"; }; then fence_log=/dev/null; fi; ' +
  `node -e "${REMOTE_RUNNER_STALE_LINEAGE_STOP_SCRIPT}" "$1" "$state_dir" $stale_pids 2>>"$fence_log" || exit 75; fi; fi; `;

export const REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT =
  'set -eu; identity_path=$1; identity_nonce=$2; runner_instance_id=$3; diagnostics_directory=$4; shift 4; umask 077; ' +
  'test ! -L "$diagnostics_directory"; if test -e "$diagnostics_directory"; then test -d "$diagnostics_directory"; else mkdir -p -- "$diagnostics_directory"; fi; chmod 0700 "$diagnostics_directory"; ' +
  REMOTE_RUNNER_STALE_STATE_FENCE_SCRIPT +
  'started_at=$(date -u +"%Y-%m-%dT%H:%M:%S.%3NZ"); case "$started_at" in *N*) started_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ") ;; esac; pid=$$; process_fingerprint=""; if ' +
  REMOTE_RUNNER_PROCESS_FINGERPRINT_SCRIPT +
  '; then :; else process_fingerprint=""; fi; ' +
  // Bounded stderr evidence: rotate an oversized file once, then trim it in place while runnerd runs.
  // A symlink or non-file at the path keeps the old /dev/null behavior.
  `stderr_log="$diagnostics_directory/${REMOTE_RUNNER_PROCESS_STDERR_FILE}"; ` +
  'if test -L "$stderr_log" || { test -e "$stderr_log" && test ! -f "$stderr_log"; }; then stderr_log=/dev/null; else ' +
  'stderr_size=0; if test -f "$stderr_log"; then stderr_size=$(wc -c < "$stderr_log" | tr -d " "); fi; ' +
  `if test "\${stderr_size:-0}" -gt ${REMOTE_RUNNER_PROCESS_STDERR_MAX_BYTES}; then mv -f -- "$stderr_log" "$stderr_log.1"; fi; ` +
  `( ( exec sh -c '${REMOTE_RUNNER_PROCESS_STDERR_TRIM_SCRIPT}' paperclip-runner-stderr-trim "$pid" "$stderr_log" </dev/null >/dev/null 2>&1 ) & ); fi; ` +
  'identity_tmp="${identity_path}.tmp.$$"; printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$identity_nonce" "$$" "$started_at" "$runner_instance_id" "$process_fingerprint" > "$identity_tmp"; chmod 0600 "$identity_tmp"; mv -f -- "$identity_tmp" "$identity_path"; exec "$@" 2>>"$stderr_log"';

const REMOTE_RUNNER_FAILED_IDENTITY_CLEANUP_SCRIPT =
  'set -eu; identity_path=$1; expected_nonce=$2; expected_runner_id=$3; marker_wait=0; while { test ! -f "$identity_path" || test -L "$identity_path"; } && test "$marker_wait" -lt 50; do marker_wait=$((marker_wait + 1)); sleep 0.1; done; test -f "$identity_path" && test ! -L "$identity_path" || exit 3; { IFS= read -r nonce; IFS= read -r pid; IFS= read -r started_at; IFS= read -r runner_id; } < "$identity_path"; test "$nonce" = "$expected_nonce" && test "$runner_id" = "$expected_runner_id" && test -n "$started_at" || exit 4; case "$pid" in ""|*[!0-9]*) exit 4 ;; esac; test "$pid" -gt 0 || exit 4; if kill -0 "$pid" 2>/dev/null; then if test -r "/proc/$pid/cmdline"; then command_line=$(tr "\\000" "\\n" < "/proc/$pid/cmdline"); printf "%s\\n" "$command_line" | grep -Fqx -- "--runner-id" || exit 4; printf "%s\\n" "$command_line" | grep -Fqx -- "$expected_runner_id" || exit 4; fi; signal_target=$pid; if command -v ps >/dev/null 2>&1; then session_id=$(ps -o sid= -p "$pid" 2>/dev/null | tr -d " ") || true; if test "$session_id" = "$pid"; then signal_target="-$pid"; fi; fi; kill -TERM -- "$signal_target" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true; term_wait=0; while kill -0 "$pid" 2>/dev/null && test "$term_wait" -lt 50; do term_wait=$((term_wait + 1)); sleep 0.1; done; if kill -0 "$pid" 2>/dev/null; then kill -KILL -- "$signal_target" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true; kill_wait=0; while kill -0 "$pid" 2>/dev/null && test "$kill_wait" -lt 50; do kill_wait=$((kill_wait + 1)); sleep 0.1; done; fi; kill -0 "$pid" 2>/dev/null && exit 5; fi; test -f "$identity_path" && test ! -L "$identity_path" || exit 4; { IFS= read -r final_nonce; IFS= read -r final_pid; IFS= read -r final_started_at; IFS= read -r final_runner_id; } < "$identity_path"; test "$final_nonce" = "$nonce" && test "$final_pid" = "$pid" && test "$final_started_at" = "$started_at" && test "$final_runner_id" = "$runner_id" || exit 4; rm -f -- "$identity_path"';

export function parseRemoteRunnerProcessIdentity(
  value: string,
  expected: { nonce: string; runnerInstanceId: string },
): { pid: number; startedAt: string; processStartFingerprint?: string } | null {
  const [nonce, rawPid, startedAt, runnerInstanceId, processStartFingerprint, ...remainder] = value
    .trim()
    .split("\n");
  const pid = Number(rawPid);
  if (
    remainder.length > 0 ||
    nonce !== expected.nonce ||
    runnerInstanceId !== expected.runnerInstanceId ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !startedAt ||
    Number.isNaN(new Date(startedAt).getTime()) ||
    (processStartFingerprint !== undefined && !/^(?:linux|darwin):[0-9a-f-]+:[0-9]+$/.test(processStartFingerprint))
  ) {
    return null;
  }
  return { pid, startedAt, ...(processStartFingerprint ? { processStartFingerprint } : {}) };
}

const REMOTE_RUNNER_IDENTITY_FIELDS = [
  "runId",
  "normalizedSessionId",
  "runnerInstanceId",
  "environmentLeaseId",
  "turnId",
  "itemId",
] as const;

export function remoteRunnerStateDirectory(remoteCwd: string, normalizedSessionId: string) {
  return posix.join(remoteCwd, ".paperclip-runtime", "paperclip-runner", "sessions",
    createHash("sha256").update(normalizedSessionId).digest("hex"), "runner");
}

function remoteRunnerRecoveryTarget(target: AdapterExecutionTarget | null | undefined) {
  if (target?.kind !== "remote") return null;
  if (target.transport === "ssh") {
    const binding = target.sshLeaseBinding;
    if (!binding || (["host", "port", "username", "remoteWorkspacePath"] as const)
      .some(field => target.spec[field] !== binding[field])) return null;
  }
  const runner = target.transport === "ssh"
    ? createNativeSshCommandRunner({ spec: target.spec, defaultCwd: target.remoteCwd })
    : target.runner;
  if (!runner) return null;
  return {
    runner,
    remoteCwd: target.remoteCwd,
    providerLeaseId: target.transport === "ssh"
      ? target.sshLeaseBinding!.providerLeaseId
      : target.sandboxLeaseAcquisition?.providerLeaseId,
    replacement: target.transport === "sandbox" && target.sandboxLeaseAcquisition?.outcome === "replacement",
  };
}

/** Verify remote ownership before exposing the transport's authenticated adoption path. */
export async function verifyRemoteRunnerReattachment(input: {
  claim: Pick<Extract<
    NativeRestartRecoveryClaim,
    { kind: "reattach_remote_runner" }
  >, "runId" | "remote">;
  target: AdapterExecutionTarget | null | undefined;
  identity: Record<string, unknown>;
  runId: string;
  normalizedSessionId: string;
  requireIdle?: boolean;
  recoveryDeadline?: number;
  stall?: RemoteRunnerPluginStall;
}) {
  const { claim, target, identity } = input;
  if (claim.remote.kind === "plugin_task") throw remoteRecoveryLeaseMismatch("runner_verification", "plugin_task");
  const recoveryTarget = remoteRunnerRecoveryTarget(target);
  if (target?.kind !== "remote" || !recoveryTarget) {
    throw remoteRecoveryLeaseMismatch("runner_verification", "target");
  }
  const mismatch = claim.runId !== input.runId ? "run_id" as const
    : identity.runId !== input.runId ? "identity_run_id" as const
    : identity.normalizedSessionId !== input.normalizedSessionId ? "identity_session_id" as const
    : claim.remote.providerLeaseId !== recoveryTarget.providerLeaseId ? "provider_lease_id" as const
    : recoveryTarget.replacement ? "replacement_sandbox" as const
    : claim.remote.remoteCwd !== target.remoteCwd ? "remote_cwd" as const : null;
  if (mismatch) throw remoteRecoveryLeaseMismatch("runner_verification", mismatch);
  const runner = recoveryTarget.runner;
  const probeDeadline = Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY,
    Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS);
  const stall = input.stall ?? remoteRunnerPluginStall(input.recoveryDeadline);
  const stateDirectory = remoteRunnerStateDirectory(target.remoteCwd, input.normalizedSessionId);
  const runnerState = await readRemoteRunnerState({ runner, stateDirectory, recoveryDeadline: probeDeadline, stall });
  if (!remoteRunnerStateMatchesIdentity(runnerState, identity)) {
    throw new Error("runner_remote_recovery_identity_mismatch");
  }
  const identityPath = posix.join(stateDirectory, "runner-process.identity");
  const marker = await readRemoteRunnerRecoveryProbe({
    runner, stage: "identity_marker", deadline: probeDeadline, readOnly: true, stall,
    request: {
      command: "sh",
      args: [
        "-c",
        REMOTE_RECOVERY_MARKER_READ_SCRIPT,
        "paperclip-runner-recovery-identity",
        identityPath,
      ],
      bypassSession: true,
    },
  });
  const nonce = marker.stdout.split("\n")[0] ?? "";
  const runnerInstanceId = identity.runnerInstanceId as string;
  const processIdentity =
    marker.exitCode === 0 && !marker.timedOut && /^[a-zA-Z0-9_-]+$/.test(nonce)
      ? parseRemoteRunnerProcessIdentity(marker.stdout, {
          nonce,
          runnerInstanceId,
        })
      : null;
  if (marker.exitCode !== 0 || marker.timedOut) {
    throw new RemoteRunnerRecoveryError({ stage: "identity_marker",
      reason: remoteRecoveryProbeReason("identity_marker", marker.exitCode, marker.timedOut) });
  }
  if (!processIdentity) throw new RemoteRunnerRecoveryError({ stage: "identity_marker", reason: "marker_invalid" });
  if (!processIdentity.processStartFingerprint) throw new RemoteRunnerRecoveryError({ stage: "identity_marker", reason: "fingerprint_missing" });
  const expectedStartFingerprint = processIdentity.processStartFingerprint;
  const check = async (signal?: NodeJS.Signals, deadline = Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS,
    verificationStall?: RemoteRunnerPluginStall) => {
    const result = await readRemoteRunnerRecoveryProbe({
      runner, stage: "process_verification", deadline, readOnly: !signal, stall: verificationStall,
      request: {
        command: "sh",
        args: [
          "-c",
          REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT +
            (signal ? '; kill -"$6" "$pid"' : ""),
          "paperclip-runner-recovery-check",
          identityPath,
          nonce,
          runnerInstanceId,
          String(processIdentity.pid),
          expectedStartFingerprint,
          ...(signal ? [signal.slice(3)] : []),
        ],
        bypassSession: true,
      },
    });
    const alive = result.exitCode === 0 && !result.timedOut;
    const reason = remoteRecoveryProbeReason("process_verification", result.exitCode, result.timedOut);
    if (!alive && reason !== "process_not_running") {
      throw new RemoteRunnerRecoveryError({ stage: "process_verification", reason });
    }
    return { alive, reason };
  };
  const verified = await check(undefined, probeDeadline, stall);
  if (!verified.alive) {
    throw new RemoteRunnerRecoveryError({ stage: "process_verification", reason: verified.reason,
      ...(verified.reason === "process_not_running" ? {
        ...describeExitedRemoteRunner(runnerState),
        // Why the Runner exited, from its own durable state and sandbox-local files, so the run log names it.
        ...describeExitedRemoteRunnerReason(runnerState, redactSensitiveText),
        // A session Runner logs beside its state; external (Dot, Muse, grok_bot) Runners log in the shared runtime root.
        ...await readRemoteRunnerExitEvidence(runner, [posix.join(posix.dirname(stateDirectory), "diagnostics"),
          posix.join(target.remoteCwd, ".paperclip-runtime", "paperclip-runner", "diagnostics")],
          Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY, Date.now() + 10_000)),
      } : {}) });
  }
  if (
    input.requireIdle &&
    (runnerState.lifecycle !== "ready" ||
      !Array.isArray(runnerState.outbox) ||
      runnerState.outbox.length !== 0 ||
      runnerState.pendingTerminalDelivery !== null ||
      runnerState.pendingProviderCleanup != null ||
      runnerState.warmTransition != null)
  ) {
    throw new Error("runner_state_identity_mismatch: remote_warm_session_not_idle");
  }
  // These checks authorize an attempt to reconnect, not the task itself. The
  // transport still requires authentication against the exact durable PRP key.
  return {
    ...processIdentity,
    processGroupId: null,
    isAlive: async () => (await check()).alive,
    signal: async (signal: NodeJS.Signals) => (await check(signal)).alive,
  };
}

/** Best effort: a missing, slow or unreadable file leaves the recovery outcome unchanged. */
async function readRemoteRunnerExitEvidence(runner: CommandManagedRuntimeRunner, diagnosticsDirectories: string[], deadline: number):
  Promise<{ runnerExitEvidence?: string }> {
  try {
    const result = await readRemoteRunnerRecoveryProbe({
      runner, stage: "process_verification", deadline, readOnly: true,
      request: { command: "sh", args: ["-c", REMOTE_RUNNER_EXIT_EVIDENCE_SCRIPT, "paperclip-runner-exit-evidence", ...diagnosticsDirectories],
        bypassSession: true },
    });
    if (result.exitCode !== 0 || result.timedOut) return {};
    const evidence = boundRemoteRunnerExitEvidence(result.stdout, redactSensitiveText);
    return evidence ? { runnerExitEvidence: evidence } : {};
  } catch {
    return {};
  }
}

export interface UnansweredRunnerProgressProbe {
  controllerAckedSourceSeq: number | null;
  onReplace: () => void;
  windowMs?: number;
  pollMs?: number;
}

const UNANSWERED_RUNNER_PROGRESS_WINDOW_MS = 10_000;
const UNANSWERED_RUNNER_PROGRESS_POLL_MS = 2_000;

async function observeUnansweredRunnerProgress(input: {
  runner: CommandManagedRuntimeRunner;
  stateDirectory: string;
  identity: Record<string, unknown>;
  probe: UnansweredRunnerProgressProbe;
  isAlive: () => Promise<boolean>;
  recoveryDeadline: number;
  stall: RemoteRunnerPluginStall;
}): Promise<"progressing" | "wedged" | "exited"> {
  const read = async () => {
    const state = await readRemoteRunnerState({ runner: input.runner, stateDirectory: input.stateDirectory,
      recoveryDeadline: input.recoveryDeadline, stall: input.stall }).catch(() => null);
    if (state && REMOTE_RUNNER_IDENTITY_FIELDS.some(field => state[field] !== input.identity[field])) {
      throw new Error("runner_remote_recovery_identity_mismatch");
    }
    return state;
  };
  const progressMarker = (state: Record<string, unknown> | null) => state ? JSON.stringify([state.generation ?? null,
    state.reconnectCount ?? null, state.nextSourceSeq ?? null, state.ackedSourceSeq ?? null,
    state.lastControllerCommandSeq ?? null, state.lifecycle ?? null]) : null;
  const settle = async () => await input.isAlive() ? "progressing" as const : "exited" as const;
  const emittedPastAck = (state: Record<string, unknown>) => {
    const emittedSourceSeq = Number(state.nextSourceSeq) - 1;
    return input.probe.controllerAckedSourceSeq !== null && Number.isSafeInteger(emittedSourceSeq)
      && emittedSourceSeq > input.probe.controllerAckedSourceSeq;
  };
  let baseline: string | null = null;
  const progressed = (state: Record<string, unknown> | null) => {
    if (!state) return false;
    if (emittedPastAck(state)) return true;
    const marker = progressMarker(state);
    if (baseline === null) {
      baseline = marker;
      return false;
    }
    return marker !== baseline;
  };
  if (progressed(await read())) return settle();
  const end = Math.min(Date.now() + (input.probe.windowMs ?? UNANSWERED_RUNNER_PROGRESS_WINDOW_MS), input.recoveryDeadline);
  while (Date.now() < end) {
    await new Promise(done => setTimeout(done, Math.min(input.probe.pollMs ?? UNANSWERED_RUNNER_PROGRESS_POLL_MS, end - Date.now())));
    if (progressed(await read())) return settle();
  }
  if (baseline === null) return settle();
  return await input.isAlive() ? "wedged" : "exited";
}

export async function verifyRemoteRunnerOrSettledExit(
  input: Parameters<typeof verifyRemoteRunnerReattachment>[0] & { providerAttempt: number;
    claim: { exitedBeforeSessionOpen?: true; replaceUnansweredRunner?: true };
    unansweredRunnerProgress?: UnansweredRunnerProgressProbe; admittedAttemptLimit?: number;
    controlPlaneRoot?: string },
): Promise<Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>> | undefined> {
  const recoveryDeadline = Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY,
    Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS);
  const stall = input.stall ?? remoteRunnerPluginStall(input.recoveryDeadline);
  const target = input.target;
  const recoveryTarget = remoteRunnerRecoveryTarget(target);
  const replaceUnanswered = input.claim.replaceUnansweredRunner === true
    && input.providerAttempt <= NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1
    && recoveryTarget !== null;
  let verified: Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>>;
  try {
    verified = await verifyRemoteRunnerReattachment({ ...input, recoveryDeadline, stall });
  } catch (error) {
    const diagnostic = readRemoteRunnerRecoveryError(error);
    const freshBootstrap = diagnostic !== null && exitedRunnerRequestedFreshBootstrap(diagnostic);
    const exitedBeforeSessionOpen = input.claim.exitedBeforeSessionOpen === true;
    const attemptLimit = Math.max(input.admittedAttemptLimit ?? 0, freshBootstrap && input.claim.replaceUnansweredRunner === true
      ? NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1 : NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT);
    if (input.providerAttempt > attemptLimit) throw error;
    if (diagnostic !== null
      && ((diagnostic.stage === "runner_state" && diagnostic.reason === "state_read_failed")
        || (diagnostic.stage === "identity_marker" && diagnostic.reason === "marker_missing"))) {
      const refusals = unconnectedAuthorityRelaunchRefusals({
        target, claim: input.claim, controlPlaneRoot: input.controlPlaneRoot,
        expected: unconnectedAuthorityIdentity(input.identity, input.runId, input.normalizedSessionId),
      });
      if (refusals.length === 0) return undefined;
      attachRemoteRunnerRecoveryDiagnostic(error, { ...diagnostic, freshRelaunchRefusedBy: refusals });
    }
    const noTurnCommand = input.controlPlaneRoot !== undefined
      && runnerdStateProvesNoRemoteTurnCommand(input.controlPlaneRoot);
    const policy: SettledRemoteRunnerExitPolicy = freshBootstrap
      ? "fresh_bootstrap"
      : exitedBeforeSessionOpen
        ? "fresh_start"
        : noTurnCommand
          ? "settled_pre_turn"
          : "suspended";
    await authorizeSettledRemoteRunnerExit({
      error,
      target,
      identity: input.identity,
      normalizedSessionId: input.normalizedSessionId,
      policy,
      recoveryDeadline,
      stall,
    });
    return undefined;
  }
  if (!replaceUnanswered || !recoveryTarget) return verified;
  if (!input.unansweredRunnerProgress) return undefined;
  const progress = await observeUnansweredRunnerProgress({ runner: recoveryTarget.runner,
    stateDirectory: remoteRunnerStateDirectory(recoveryTarget.remoteCwd, input.normalizedSessionId), identity: input.identity,
    probe: input.unansweredRunnerProgress, isAlive: () => verified.isAlive(), stall,
    recoveryDeadline: Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY, Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS) });
  if (progress === "progressing") return verified;
  if (progress === "exited") {
    const { replaceUnansweredRunner: _replace, ...claim } = input.claim;
    return verifyRemoteRunnerOrSettledExit({ ...input, claim, unansweredRunnerProgress: undefined,
      admittedAttemptLimit: NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1 });
  }
  input.unansweredRunnerProgress.onReplace();
  return undefined;
}

export function unconnectedAuthorityRelaunchRefusals(input: {
  target: AdapterExecutionTarget | null | undefined;
  claim: Parameters<typeof verifyRemoteRunnerReattachment>[0]["claim"];
  controlPlaneRoot: string | undefined;
  expected: UnconnectedAuthorityIdentity;
}): UnconnectedAuthorityRelaunchRefusal[] {
  const { target } = input;
  const remote = input.claim.remote;
  const recoveryTarget = remoteRunnerRecoveryTarget(target);
  const refusals: UnconnectedAuthorityRelaunchRefusal[] = [];
  if (remote.kind === "plugin_task") refusals.push("plugin_task");
  if (!recoveryTarget) {
    refusals.push("target_not_remote_sandbox");
  } else {
    if (recoveryTarget.replacement) refusals.push("replacement_lease");
    if (remote.kind !== "plugin_task") {
      if (remote.providerLeaseId !== recoveryTarget.providerLeaseId) refusals.push("provider_lease_mismatch");
      if (remote.remoteCwd !== recoveryTarget.remoteCwd) refusals.push("remote_cwd_mismatch");
    }
  }
  if (input.controlPlaneRoot === undefined) return [...refusals, "control_plane_root_missing"];
  let state: Record<string, unknown>;
  try {
    state = readRunnerdControlPlaneState(input.controlPlaneRoot);
  } catch {
    return [...refusals, "control_plane_unreadable"];
  }
  return [...refusals, ...unconnectedAuthorityRefusals(state, input.expected)];
}

function remoteRunnerStateMatchesIdentity(
  state: Record<string, unknown>,
  identity: Record<string, unknown>,
): boolean {
  return !REMOTE_RUNNER_IDENTITY_FIELDS.some(
    field => typeof identity[field] !== "string" || !identity[field] || state[field] !== identity[field],
  );
}

async function authorizeSettledRemoteRunnerExit(input: {
  error: unknown;
  target: AdapterExecutionTarget | null | undefined;
  identity: Record<string, unknown>;
  normalizedSessionId: string;
  policy: SettledRemoteRunnerExitPolicy;
  recoveryDeadline: number;
  stall: RemoteRunnerPluginStall;
}): Promise<void> {
  const diagnostic = readRemoteRunnerRecoveryError(input.error);
  const recoveryTarget = remoteRunnerRecoveryTarget(input.target);
  if (
    !diagnostic
    || !diagnosticMatchesSettledRunnerExit(diagnostic, input.policy)
    || !recoveryTarget
  ) {
    throw input.error;
  }
  const state = await readRemoteRunnerState({
    runner: recoveryTarget.runner,
    stateDirectory: remoteRunnerStateDirectory(recoveryTarget.remoteCwd, input.normalizedSessionId),
    recoveryDeadline: input.recoveryDeadline,
    stall: input.stall,
  });
  if (
    !remoteRunnerStateMatchesIdentity(state, input.identity)
    || !runnerStateMatchesSettledExitPolicy(state, input.policy)
  ) {
    throw input.error;
  }
}

/**
 * Adopts a verified idle warm Runner when alive, or authorizes a fresh
 * relaunch when the warm Runner exited cleanly with settled state after
 * `remoteWarmRecovery` already proved the prior run committed and its
 * control-plane journal settled.
 */
async function verifyRemoteWarmRunnerOrSettledExit(input: {
  remoteWarmRecovery: NonNullable<Parameters<typeof createRunnerdBackend>[0]["remoteWarmRecovery"]>;
  target: AdapterExecutionTarget | null | undefined;
  normalizedSessionId: string;
  recoveryDeadline?: number;
  stall?: RemoteRunnerPluginStall;
}): Promise<{
  adoptedProcess: Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>> | undefined;
  settledWarmRelaunch: boolean;
}> {
  const recoveryDeadline = Math.min(
    input.recoveryDeadline ?? Number.POSITIVE_INFINITY,
    Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS,
  );
  const stall = input.stall ?? remoteRunnerPluginStall(input.recoveryDeadline);
  await input.remoteWarmRecovery.revalidate();
  try {
    const adoptedProcess = await verifyRemoteRunnerReattachment({
      claim: {
        runId: input.remoteWarmRecovery.identity.runId,
        remote: input.remoteWarmRecovery.remote,
      },
      target: input.target,
      identity: input.remoteWarmRecovery.identity,
      runId: input.remoteWarmRecovery.identity.runId,
      normalizedSessionId: input.normalizedSessionId,
      requireIdle: true,
      recoveryDeadline,
      stall,
    });
    return { adoptedProcess, settledWarmRelaunch: false };
  } catch (error) {
    await authorizeSettledRemoteRunnerExit({
      error,
      target: input.target,
      identity: input.remoteWarmRecovery.identity,
      normalizedSessionId: input.normalizedSessionId,
      policy: "warm_settled",
      recoveryDeadline,
      stall,
    });
    return { adoptedProcess: undefined, settledWarmRelaunch: true };
  }
}

/** A crash before source bootstrap leaves a suspended Runner; a crash during
 * its drain leaves the same live source. Neither permits a replacement until
 * the physical process and all six persisted identity fields are proven. */
async function verifyStagedRemoteRunner(input: {
  recovery: NativeStagedAttachmentRecovery;
  execution: NativeExecutionInput;
  target: AdapterExecutionTarget | null | undefined;
  claim: Extract<NativeRestartRecoveryClaim, { kind: "reattach_remote_runner" }>;
}) {
  const { target } = input;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner || target.runnerTask) {
    throw new Error("native_runner_staged_attachment_profile_unsupported");
  }
  const sourceIdentity = input.recovery.sourceIdentity;
  const stateDirectory = remoteRunnerStateDirectory(target.remoteCwd, sourceIdentity.normalizedSessionId);
  const read = () => readRemoteRunnerState({ runner: target.runner!, stateDirectory });
  const state = await read();
  const control = record(JSON.parse(readBoundedNativeFile(resolve(scopedRunnerdStateRoot(input.execution),
    "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
    "runner_durable_identity_too_large").toString("utf8")));
  const warm = inspectWarmRunTransition({ controlPlaneState: control, runnerState: state,
    expectedNewIdentity: input.recovery.targetIdentity, expectedRunnerVersion: input.recovery.runnerVersion,
    expectedRunnerDigest: input.recovery.runnerDigest });
  if (!warm && (control.warmTransition !== undefined || state.warmTransition !== undefined)) {
    throw nativeStagedAttachmentRefusal({ check: "remote_runner_state", refusedBy: ["warm_transition_unproven"] });
  }
  const identity = warm?.runnerIdentity ?? input.recovery.protocolIdentity;
  const sameIdentity = (value: Record<string, unknown>) =>
    Object.entries(identity).every(([key, expected]) => value[key] === expected);
  if (!sameIdentity(state)) throw new Error("runner_remote_recovery_identity_mismatch");
  const claim = { ...input.claim, runId: identity.runId };
  const verify = () => verifyRemoteRunnerReattachment({ claim, target, identity: { ...identity },
    runId: identity.runId, normalizedSessionId: identity.normalizedSessionId });
  if (state.lifecycle !== "suspended" && input.claim.exitedBeforeSessionOpen === true && runnerStateAllowsFreshStart(state)) {
    try { return await verify(); }
    catch (error) {
      const diagnostic = readRemoteRunnerRecoveryError(error);
      if (diagnostic?.stage !== "process_verification" || diagnostic.reason !== "process_not_running") throw error;
      return undefined;
    }
  }
  const readyCleanup = state.lifecycle === "ready" && state.pendingProviderCleanup != null;
  if (state.lifecycle !== "suspended" && !readyCleanup) return verify();
  const settled = (value: Record<string, unknown>) =>
    sameIdentity(value) && inspectReconcilableSuspendReceiptState({
      runnerState: value,
      controlPlaneState: control,
      expectedIdentity: identity,
      allowPendingProviderCleanup: true,
      allowReadyCleanupWindow: true,
      allowTrailingRecoveryProbes: true,
    }).ok;
  if (!settled(state)) throw new Error("native_runner_staged_attachment_source_unsettled");
  try {
    const retiring = await verify();
    const deadline = Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS;
    while (await retiring.isAlive()) {
      if (Date.now() >= deadline) throw new Error("native_runner_staged_attachment_source_retiring");
      await new Promise<void>(resolveWait => setTimeout(resolveWait, 100));
    }
  } catch (error) {
    const diagnostic = readRemoteRunnerRecoveryError(error);
    if (diagnostic?.stage !== "process_verification" || diagnostic.reason !== "process_not_running") throw error;
  }
  // An absent/unsafe marker or a changed process generation never proves exit.
  // The package rechecks this same suspended source before launching it.
  if (!settled(await read())) throw new Error("native_runner_staged_attachment_source_unsettled");
  return undefined;
}

async function waitForRemoteRunnerProcessIdentity(input: {
  runner: CommandManagedRuntimeRunner;
  identityPath: string;
  nonce: string;
  runnerInstanceId: string;
  requireProcessStartFingerprint?: boolean;
  waitBudgetMs?: number;
  readTimeoutMs?: number;
}): Promise<{ pid: number; startedAt: string; processStartFingerprint?: string }> {
  let deadline = Date.now() + (input.waitBudgetMs ?? REMOTE_RUNNER_PROCESS_IDENTITY_WAIT_MS);
  const readTimeoutMs = input.readTimeoutMs ?? REMOTE_RUNNER_PROCESS_IDENTITY_READ_TIMEOUT_MS;
  const stallDeadline = Date.now() + REMOTE_RUNNER_PLUGIN_STALL_BUDGET_MS;
  while (Date.now() < deadline) {
    const result = await input.runner
      .execute({
        command: "sh",
        args: [
          "-c",
          'test -f "$1" && test ! -L "$1" && cat -- "$1"',
          "paperclip-runner-process-identity",
          input.identityPath,
        ],
        bypassSession: true,
        timeoutMs: readTimeoutMs,
      })
      .catch((error: unknown) => {
        if (isPluginRpcTimeout(error)) deadline = Math.max(deadline, stallDeadline);
        return null;
      });
    const identity =
      result && result.exitCode === 0 && !result.timedOut
        ? parseRemoteRunnerProcessIdentity(result.stdout, input)
        : null;
    if (identity && (!input.requireProcessStartFingerprint || identity.processStartFingerprint)) return identity;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("runner_remote_process_identity_unavailable");
}

async function cleanupRemoteRunnerAfterIdentityFailure(input: {
  runner: CommandManagedRuntimeRunner;
  identityPath: string;
  nonce: string;
  runnerInstanceId: string;
}): Promise<boolean> {
  const result = await input.runner
    .execute({
      command: "sh",
      args: [
        "-c",
        REMOTE_RUNNER_FAILED_IDENTITY_CLEANUP_SCRIPT,
        "paperclip-runner-identity-failure-cleanup",
        input.identityPath,
        input.nonce,
        input.runnerInstanceId,
      ],
      bypassSession: true,
      timeoutMs: 20_000,
    })
    .catch(() => null);
  return result?.exitCode === 0 && result.timedOut === false;
}

const injectedRunnerBindConflicts = new Set<string>();

async function injectRunnerBindConflictForTest(runner: CommandManagedRuntimeRunner, runnerInstanceId: string,
  args: readonly string[], onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>): Promise<void> {
  if (process.env.NODE_ENV !== "test" || process.env.PAPERCLIP_TEST_RUNNER_BIND_FAULT !== "first_launch"
    || injectedRunnerBindConflicts.has(runnerInstanceId)) return;
  const option = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] ?? null : null;
  const port = option("--listen-port");
  const address = option("--listen-address") ?? "127.0.0.1";
  if (!port || !/^\d+$/.test(port)) return;
  injectedRunnerBindConflicts.add(runnerInstanceId);
  const result = await runner.execute({
    command: "sh",
    args: ["-c",
      'ready=$(mktemp); rm -f "$ready"; nohup node -e "const s = require(\'net\').createServer().listen(Number(process.argv[1]), process.argv[2], () => { require(\'fs\').writeFileSync(process.argv[3], \'\'); setTimeout(() => s.close(), 15000); })" "$1" "$2" "$ready" </dev/null >/dev/null 2>&1 & i=0; while [ ! -e "$ready" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done; test -e "$ready" && rm -f "$ready"',
      "paperclip-runner-test-bind-fault", port, address],
    bypassSession: true,
    timeoutMs: 10_000,
  }).catch(() => null);
  const armed = result?.exitCode === 0 && !result.timedOut;
  await onLog?.("stderr", `[paperclip-runner] test bind fault ${armed ? "armed" : "failed"} on port ${port}\n`).catch(() => undefined);
}

export function createRemoteRunnerProcessLauncher(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  remoteBinary: string;
  processIdentityPath: string;
  stateDirectory: string;
  diagnosticsDirectory: string;
  runnerInstanceId: string;
  /** Managed sandboxes only; never on a user's own host. Outside every saved directory. */
  diskReservePath?: string;
  ensureArtifact?: (spec: RunnerProcessLaunchSpec) => Promise<void>;
  requireProcessStartFingerprint?: boolean;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  trace?: NativeRunTrace;
  onRunnerProcessSpawned?: () => void;
}): (spec: RunnerProcessLaunchSpec) => RunnerProcessHandle {
  const runner = input.runner;
  const reserve = input.diskReservePath ? createRemoteRunnerDiskReserve(runner, input.diskReservePath) : null;
  let launches = 0;
  return (spec) => {
    // Every later launch replaces a runner that was lost, possibly to a full disk.
    const relaunch = launches++ > 0;
    let exitConfirmed = false;
    // Set immediately before the launch RPC. Until then no sandbox command
    // could have started runnerd, so a staging failure proves no process.
    let launchDispatched = false;
    let pendingSignal: NodeJS.Signals | null = null;
    let launchedIdentity: {
      nonce: string;
      pid: number;
      startedAt: string;
    } | null = null;
    const child: RunnerProcessHandle["child"] = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: (requestedSignal) => {
        const requested = requestedSignal === "SIGKILL" || requestedSignal === 9
          ? "SIGKILL"
          : requestedSignal === "SIGINT" || requestedSignal === 2
            ? "SIGINT"
            : "SIGTERM";
        // Keep Stop through staging and launch RPC completion. Acceptance is
        // not exit evidence, and a later TERM must not undo an earlier KILL.
        pendingSignal = pendingSignal === "SIGKILL" ? pendingSignal : requested;
        const identity = launchedIdentity;
        if (!identity) return true;
        const signal =
          pendingSignal === "SIGKILL"
            ? "KILL"
            : pendingSignal === "SIGINT"
              ? "INT"
              : "TERM";
        // The durable marker, nonce, exact pid, and runner-id command line are
        // revalidated in the sandbox immediately before signalling. A recycled
        // pid or replaced marker therefore fails closed instead of killing an
        // unrelated process.
        void runner.execute({
          command: "sh",
          args: [
            "-c",
            `${REMOTE_RUNNER_IDENTITY_CHECK_SCRIPT}; kill -${signal} "$expected_pid"`,
            "paperclip-runner-signal",
            input.processIdentityPath,
            identity.nonce,
            input.runnerInstanceId,
            String(identity.pid),
          ],
          bypassSession: true,
          timeoutMs: 10_000,
        }).catch(async () => {
          // kill() follows Node's synchronous child-process contract. A deleted
          // sandbox or failed signal RPC must not reject outside that boundary
          // and crash the controller. This is not a termination receipt: the
          // monitor and cleanup verification still decide whether work stopped.
          await input.onLog?.(
            "stderr",
            "Remote runner signal failed; process termination is not confirmed.\n",
          );
        }).catch(() => undefined);
        return true;
      },
    };
    const cancelledBeforeDispatch = () => {
      exitConfirmed = true;
      child.signalCode = pendingSignal;
      return {
        code: null,
        signal: pendingSignal,
        stdout: "",
        stderr: "runner_process_launch_cancelled",
      };
    };
    const completion = (async () => {
      if (relaunch) await reserve?.release();
      if (input.ensureArtifact) {
        const stage = () => input.trace
          ? input.trace.measure("runner.runtime.stage", () => input.ensureArtifact!(spec),
            { parentName: "runner.session.startup" })
          : input.ensureArtifact!(spec);
        let restaged = false;
        for (;;) {
          try {
            await stage();
            break;
          } catch (error) {
            if (!isSandboxDiskFullError(error)) throw error;
            const released = reserve && !restaged ? await reserve.release() : "not_held";
            if (released === "released") {
              restaged = true;
              continue;
            }
            // The reserve may still be held, so recovery may try again.
            if (released === "failed") throw error;
            // Nothing Paperclip owns is left to free, and no runner is
            // running to free space, so retrying cannot succeed.
            throw sandboxDiskFullFailure(error);
          }
        }
      }
      if (pendingSignal) return cancelledBeforeDispatch();
      const bootstrapTicket = spec.refreshBootstrapTicket ? await spec.refreshBootstrapTicket() : null;
      if (pendingSignal) return cancelledBeforeDispatch();
      const launchEnvironment = bootstrapTicket
        ? { ...spec.environment, PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: bootstrapTicket }
        : spec.environment;
      const launchStartedAtMs = Date.now();
      // The provider's onSpawn callback is optional and some sandbox command
      // runners cannot report a remote pid until after the command has begun
      // streaming. Signal as soon as staging is complete and the launch RPC is
      // dispatched; this is late enough to avoid preview retries during staging
      // and early enough to avoid a callback-dependent deadlock.
      await input.trace?.record({
        name: "runner.process.dispatch",
        parentName: "runner.session.startup",
        startedAtMs: launchStartedAtMs,
        endedAtMs: Date.now(),
        attributes: { target: "remote" },
      });
      // Trace publication can yield after staging; recheck at dispatch.
      if (pendingSignal) return cancelledBeforeDispatch();
      input.onRunnerProcessSpawned?.();
      if (pendingSignal) return cancelledBeforeDispatch();
      const identityNonce = randomUUID();
      const remoteArgs = [...spec.args];
      const diagnosticsArgumentIndex = remoteArgs.indexOf(
        "--diagnostics-directory",
      );
      if (diagnosticsArgumentIndex >= 0) {
        remoteArgs[diagnosticsArgumentIndex + 1] = input.diagnosticsDirectory;
      } else {
        remoteArgs.push("--diagnostics-directory", input.diagnosticsDirectory);
      }
      // Do not keep runnerd as the foreground command of a provider RPC. Some
      // sandbox command/session transports impose a provider-side lifetime on
      // that RPC even when Paperclip requests a longer timeout. Detach runnerd
      // into its own session instead; its own bounded diagnostics directory and
      // durable PRP state remain the authorities, and the controller monitors
      // the exact persisted process identity below.
      await injectRunnerBindConflictForTest(runner, input.runnerInstanceId, remoteArgs, input.onLog);
      launchDispatched = true;
      const launchResult = await runner.execute({
        command: "sh",
        args: [
          "-c",
          'set -eu; node -e "process.kill(process.pid, 0)"; identity_path=$1; identity_nonce=$2; runner_instance_id=$3; child_script=$4; shift 4; umask 077; identity_dir=$(dirname -- "$identity_path"); mkdir -p -- "$identity_dir"; if command -v setsid >/dev/null 2>&1; then nohup setsid sh -c "$child_script" paperclip-runner-child "$identity_path" "$identity_nonce" "$runner_instance_id" "$@" </dev/null >/dev/null 2>&1 & else nohup sh -c "$child_script" paperclip-runner-child "$identity_path" "$identity_nonce" "$runner_instance_id" "$@" </dev/null >/dev/null 2>&1 & fi',
          "paperclip-runner-launch",
          input.processIdentityPath,
          identityNonce,
          input.runnerInstanceId,
          REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT,
          input.diagnosticsDirectory,
          input.remoteBinary,
          ...remoteArgs,
        ],
        cwd: input.target.remoteCwd,
        env: processEnvironment(launchEnvironment),
        timeoutMs: 20_000,
        bypassSession: true,
        onLog: input.onLog,
      }).catch((error: unknown) => {
        if (isPluginRpcTimeout(error)) return null;
        throw error;
      });
      if (launchResult && (launchResult.exitCode !== 0 || launchResult.timedOut)) {
        throw new Error(
          launchResult.timedOut
            ? "runner_remote_process_launch_timed_out"
            : "runner_remote_process_launch_failed",
        );
      }
      let identity: Awaited<ReturnType<typeof waitForRemoteRunnerProcessIdentity>>;
      try {
        identity = await waitForRemoteRunnerProcessIdentity({
          runner,
          identityPath: input.processIdentityPath,
          nonce: identityNonce,
          runnerInstanceId: input.runnerInstanceId,
          requireProcessStartFingerprint: input.requireProcessStartFingerprint,
          waitBudgetMs: input.target.transport === "ssh"
            ? REMOTE_RUNNER_SSH_PROCESS_IDENTITY_WAIT_MS
            : REMOTE_RUNNER_PROCESS_IDENTITY_WAIT_MS,
          readTimeoutMs: input.target.transport === "ssh"
            ? REMOTE_RUNNER_SSH_PROCESS_IDENTITY_READ_TIMEOUT_MS
            : REMOTE_RUNNER_PROCESS_IDENTITY_READ_TIMEOUT_MS,
        });
      } catch {
        const cleanupStartedAtMs = Date.now();
        const cleaned = await cleanupRemoteRunnerAfterIdentityFailure({
          runner,
          identityPath: input.processIdentityPath,
          nonce: identityNonce,
          runnerInstanceId: input.runnerInstanceId,
        });
        await input.trace?.record({
          name: "runner.process.identity_failure_cleanup",
          parentName: "runner.session.startup",
          startedAtMs: cleanupStartedAtMs,
          endedAtMs: Date.now(),
          attributes: { cleaned },
        });
        if (!cleaned) {
          throw new Error(
            "runner_remote_process_identity_unavailable_cleanup_failed",
          );
        }
        throw new Error("runner_remote_process_identity_unavailable");
      }
      launchedIdentity = { nonce: identityNonce, ...identity };
      child.pid = identity.pid;
      if (pendingSignal) child.kill(pendingSignal);
      await input.onSpawn?.({
        pid: identity.pid,
        processGroupId: null,
        startedAt: identity.startedAt,
      });
      await input.trace?.record({
        name: "runner.process.launch",
        parentName: "runner.session.startup",
        startedAtMs: launchStartedAtMs,
        endedAtMs: Date.now(),
        attributes: { identitySource: "remote_marker", detached: true },
      });
      // Off the startup path. A relaunch leaves the reserve released, so one
      // run cannot take space back from an agent that already filled the disk.
      if (!relaunch) reserve?.hold();

      let supervisionUnknownSince: number | null = null;
      while (true) {
        let observed: Awaited<ReturnType<typeof readRemoteRunnerRecoveryProbe>>;
        try {
          observed = await readRemoteRunnerRecoveryProbe({
            runner,
            stage: "process_verification",
            deadline: Date.now() + (
              input.target.transport === "ssh"
                ? REMOTE_RUNNER_SSH_PROCESS_IDENTITY_WAIT_MS
                : REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS
            ),
            ...(input.target.transport === "ssh"
              ? { attemptTimeoutMs: REMOTE_RUNNER_SSH_PROCESS_IDENTITY_READ_TIMEOUT_MS }
              : {}),
            readOnly: true,
            request: {
              command: "sh",
              args: [
                "-c",
                REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT,
                "paperclip-runner-monitor",
                input.processIdentityPath,
                identityNonce,
                input.runnerInstanceId,
                String(identity.pid),
                ...(identity.processStartFingerprint ? [identity.processStartFingerprint] : []),
              ],
              bypassSession: true,
            },
          });
        } catch (error) {
          supervisionUnknownSince ??= Date.now();
          if (
            spec.isRunnerConnected?.() !== true ||
            Date.now() - supervisionUnknownSince >= REMOTE_RUNNER_RECONNECT_GRACE_MS
          ) throw error;
          await new Promise<void>((resolve) =>
            setTimeout(resolve, REMOTE_RUNNER_PROCESS_POLL_MS),
          );
          continue;
        }
        supervisionUnknownSince = null;
        if (observed.exitCode === 0 && !observed.timedOut) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, REMOTE_RUNNER_PROCESS_POLL_MS),
          );
          continue;
        }
        if (observed.exitCode !== 45) {
          throw new RemoteRunnerRecoveryError({
            stage: "process_verification",
            reason: remoteRecoveryProbeReason("process_verification", observed.exitCode, observed.timedOut),
          });
        }
        exitConfirmed = true;
        child.exitCode = null;
        const diagnostic = await runner
          .execute({
            command: "sh",
            args: [
              "-c",
              REMOTE_RUNNER_EXIT_EVIDENCE_SCRIPT,
              "paperclip-runner-diagnostics",
              input.diagnosticsDirectory,
            ],
            bypassSession: true,
            timeoutMs: 10_000,
          })
          .catch(() => null);
        const diagnosticTail =
          diagnostic && diagnostic.exitCode === 0 && !diagnostic.timedOut
            ? redactSensitiveText(diagnostic.stdout).slice(-16_384).trim()
            : "";
        const durableState = await readRemoteRunnerState({
          runner,
          stateDirectory: input.stateDirectory,
        }).catch(() => null);
        const lifecycle =
          typeof durableState?.lifecycle === "string"
            ? durableState.lifecycle
            : "unavailable";
        const recoverableFailure =
          typeof durableState?.recoverableFailure === "string"
            ? durableState.recoverableFailure
            : typeof durableState?.recoverable_failure === "string"
              ? durableState.recoverable_failure
              : null;
        const stateDiagnostics = Array.isArray(durableState?.diagnostics)
          ? durableState.diagnostics
              .filter((value): value is string => typeof value === "string")
              .slice(-4)
              .map((value) => redactSensitiveText(value).slice(-1_000))
          : [];
        const stateSummary = `runner_remote_process_exited lifecycle=${lifecycle}${recoverableFailure ? ` recoverableFailure=${redactSensitiveText(recoverableFailure).slice(-1_000)}` : ""}${stateDiagnostics.length > 0 ? ` diagnostics=${JSON.stringify(stateDiagnostics)}` : ""}`;
        return {
          code: null,
          signal: null,
          stdout: "",
          // The durable state names a graceful exit; the files name a panic or what runnerd wrote to stderr.
          stderr: diagnosticTail ? `${stateSummary}\n${diagnosticTail}` : stateSummary,
        };
      }
    })().catch((error: unknown) => {
      // A failure before dispatch (for example a full sandbox disk rejecting
      // the staged upload) has no process to supervise. Report the exit as
      // confirmed so reconnect recovery can retry within its grace window
      // instead of failing closed on an unverifiable replacement.
      if (!launchDispatched) exitConfirmed = true;
      throw error;
    });
    return {
      child,
      completion,
      get startedAt() { return launchedIdentity?.startedAt; },
      isExitConfirmed: () => exitConfirmed,
    };
  };
}

export { resolveRemoteRunnerTransportMode } from "./native-runner-execution-driver.js";

export function remoteCheckpointIncompleteFailure(
  settlement: "settled" | "unsettled",
  incompleteReason: "unavailable" | "not_suspended" | "provider_unopened" | null,
): Error | null {
  // A transport that never completed provider bootstrap has no provider state
  // to preserve; its original launch failure remains authoritative. Once
  // runnerd has proved suspension, however, an unreadable or incomplete
  // checkpoint must fail the required close so outer sandbox release is
  // withheld. Process containment still happens in the transport finally.
  if (settlement === "unsettled") return null;
  return new Error(
    `runner_remote_checkpoint_incomplete: exact suspended harness state unavailable (${incompleteReason ?? "unknown"})`,
  );
}

/** Production runnerd backend seam, exported so provider wiring can be regression tested. */
export async function createRunnerdBackend(input: {
  toolCatalogStartup?: NativeToolCatalogStartup;
  takeWarmAppTools?: ReturnType<typeof warmAppCatalog>["take"];
  executionContext?: NativeExecutionContext;
  responsibilitiesEnabled?: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  refreshTools?: boolean;
  toolRefreshOnResume?: boolean;
  db: Db;
  providerPackAdmissionSource?: NativeProviderPackAdmissionSource;
  controllerPersistence?: { bootId: string; runnerArtifact?: { version: string; digest: string } };
  onAccountingEvent?: (event: PrpEvent) => Promise<void>;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerInstanceId: string;
  leaseOwner?: string;
  chatAttachmentReadScope?: NativeChatAttachmentReadScope;
  restartRecovery?: NativeRestartRecoveryClaim;
  recoveryPurpose?: "execution" | "stop_cleanup";
  durableEnvironmentLeaseId?: string;
  remoteWarmRecovery?: Omit<RemoteWarmSessionRecovery, "revalidate"> & { revalidate: () => Promise<void> };
  retainedPluginTaskOwner?: ReturnType<typeof createPluginRunnerTaskOwner>;
  relaunchReleased?: { source: DurableRecoveryIdentity; runner: { version: string; digest: string } };
  onPluginTaskOwner?: (owner: ReturnType<typeof createPluginRunnerTaskOwner>) => void;
  beginRetainedRunAttachment?: () => void;
  pluginTaskDescription?: PluginTaskDescription;
  settledWarmPluginTaskResumeFrom?: string;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  dotWorkspaceRoot?: string;
  observability?: ProviderObservabilityLaunch;
  runnerEnvironment?: NodeJS.ProcessEnv;
  prepareRunnerEnvironment?: () => Promise<NodeJS.ProcessEnv | undefined>;
  /** Private grant materialization; never a user-configured host path. */
  managedAiCredentialHome?: string;
  managedAiCredentialIdentity?: string;
  managedAiAccountIdentity?: string;
  /** The Google account of an Antigravity subscription grant (Runner compares only its digest). */
  managedAiAccountEmail?: string;
  managedAiCredentialWriteback?: ManagedAiCredentialWritebackBinding;
  onTaskDispatched?: () => Promise<void> | void;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  /** Resolved per-run authorization; not an independent instance setting. */
  runnerIngressAuthorized?: boolean;
  runnerPublicUrl?: string | null;
  runnerCaBundlePath?: string | null;
  runnerRemoteBinaryPath?: string | null;
  runnerRemoteCodexPath?: string | null;
  runnerRemoteCodexNpmSpec?: string | null;
  runnerRemoteProviderPackPath?: string | null;
  preResolvedWakeComments?: { value: Awaited<ReturnType<typeof resolveCurrentWakeCommentsBinding>> };
  timeController?: ReturnType<typeof createRunPreparationTiming>;
  trace?: NativeRunTrace;
  toolTrace?: NativeToolTrace;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  onDiagnosticLease?: (lease: NativeDiagnosticLease) => void;
  stopTaskForReassignment?: (target: { companyId: string; issueId: string; agentId: string; runId: string | null }) => Promise<void>;
  syncIssueExternalObjects?: (issueId: string) => Promise<void>;
  enqueueWakeup?: (
    agentId: string,
    options: {
      source: "assignment" | "automation";
      triggerDetail: "system";
      reason: "issue_assigned" | "issue_commented";
      payload: Record<string, unknown>;
      idempotencyKey: string;
      requestedByActorType: "agent";
      requestedByActorId: string;
      contextSnapshot: Record<string, unknown>;
    },
  ) => Promise<unknown>;
}): Promise<ManagedRunnerdBackend> {
  if (input.recoveryPurpose === "stop_cleanup") {
    const [run] = await input.db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, input.execution.binding.runId), eq(heartbeatRuns.companyId, input.execution.binding.companyId),
      eq(heartbeatRuns.agentId, input.execution.binding.agentId), eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId),
    )).limit(1);
    if (input.restartRecovery?.kind !== "reattach_remote_runner" || input.restartRecovery.runId !== input.execution.binding.runId
      || !run || !await readClaimedNativeStopRecovery(input.db, run, input.restartRecovery.leaseOwner)) {
      throw new NativeCancellationPendingRecoveryError();
    }
  }
  const sessionScopeId = nativeSessionScopeKey(input.execution);
  const scopeOwner = executingRunnerdSessionScopes.get(sessionScopeId);
  if (scopeOwner && scopeOwner !== input.execution.binding.runId) {
    throw new Error("native_session_supervisor_busy");
  }
  if (initializingSessionToolAuthorities.has(sessionScopeId)) {
    throw new Error("native_session_supervisor_busy");
  }
  initializingSessionToolAuthorities.add(sessionScopeId);
  try {
    input.executionContext?.signal.throwIfAborted();
    let retainedTransition: VerifiedWarmTransitionBinding | undefined;
    // executePaperclipNativeSession holds the full session-scope claim and
    // verifies/migrates the durable root before it acquires the coordinator
    // lease. Avoid reclassifying the same root after that path has marked its
    // retained warm owner busy for this run. Direct backend construction still
    // performs the complete fail-closed verification here.
    if (
      executingRunnerdSessionScopes.get(sessionScopeId) !==
        input.execution.binding.runId ||
      hasRetainedWarmTransitionEvidence(scopedRunnerdStateRoot(input.execution))
    ) {
      retainedTransition = (await migrateRunnerdStateRootForExecution({
        db: input.db,
        execution: input.execution,
        preparedExecutionAdmission: input.preparedExecutionAdmission,
        allowVerifiedBackup: input.runnerExecutionTarget?.kind === "remote",
        retainedWarmOwnerRunId: undefined,
        allowLocalRecovery: input.runnerExecutionTarget?.kind !== "remote",
        installableRoutinesEnabled: input.installableRoutinesEnabled === true,
        codeModeEnabled: input.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
        onLog: input.onLog,
        restartRecovery: input.restartRecovery,
        runnerExecutionTarget: input.runnerExecutionTarget,
        bootstrapRetryLeaseOwner: input.leaseOwner,
      })).binding;
    }
    input.executionContext?.signal.throwIfAborted();
    const backend = await createRunnerdBackendWithinSessionClaim(
      input,
      sessionScopeId,
      retainedTransition,
    );
    input.executionContext?.signal.throwIfAborted();
    return backend;
  } catch (error) {
    const authority = sessionToolAuthorityEpochs.get(sessionScopeId);
    if (input.executionContext?.signal.aborted && authority?.runId === input.execution.binding.runId) {
      authority.revoke();
      sessionToolAuthorityEpochs.delete(sessionScopeId);
    }
    throw error;
  } finally {
    initializingSessionToolAuthorities.delete(sessionScopeId);
    releaseRetainedNativeSessionCleanup(input.db, {
      companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
    }, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
      issueId: input.execution.binding.issueId });
  }
}

export async function prepareRemoteExternalRunnerArtifact({
  target, runner, runnerBinary, remoteBinary, requiredMode, requiredProvider, expectedDigest,
  explicitRunnerBinary, recovery, trace,
}: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  runnerBinary: string;
  remoteBinary: string;
  requiredMode: RemoteRunnerTransportMode;
  requiredProvider: NonNullable<Parameters<typeof assertRemoteRunnerBuildMetadata>[2]>;
  expectedDigest: string;
  explicitRunnerBinary: boolean;
  recovery?: "reattach_verified" | "reattach_unverified";
  trace?: NativeRunTrace;
}): Promise<void> {
  if (recovery === "reattach_verified") return;
  if (recovery !== "reattach_unverified") {
    if (!explicitRunnerBinary) {
      const platform = await runner.execute({
        command: "sh",
        args: ["-c", "uname -s; uname -m"],
        bypassSession: true,
        timeoutMs: target.transport === "ssh" ? REMOTE_SSH_PLATFORM_PROBE_TIMEOUT_MS : 10000,
      });
      const [os, arch] = platform.stdout.trim().split(/\r?\n/);
      if (platform.exitCode !== 0 || platform.timedOut) {
        throw new Error("runner_remote_platform_probe_failed: could not probe the sandbox platform");
      }
      if (os !== (process.platform === "darwin" ? "Darwin" : "Linux")
        || ![process.arch === "x64" ? "x86_64" : "aarch64", process.arch].includes(arch)) {
        throw new Error("runner_remote_artifact_platform_mismatch: configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH for the sandbox platform");
      }
    }
    const reused = target.transport === "sandbox" && await measureNativeRunnerSpan(
      trace,
      "runner.artifact.reuse_sandbox",
      () => reuseSandboxRunnerArtifact({
        runner, workspace: target.remoteCwd, source: runnerBinary, destination: remoteBinary, expectedDigest,
      }),
    );
    if (reused === "unsafe-directory") throw new Error("runner_remote_artifact_directory_unsafe");
    if (!reused) await stageRemoteRunnerFile({ target, runner, sourcePath: runnerBinary, targetPath: remoteBinary, mode: 0o700 });
  }
  const metadata = await runner.execute({ command: remoteBinary, args: ["--build-metadata"], bypassSession: true, timeoutMs: 30000 });
  if (metadata.exitCode !== 0 || metadata.timedOut) throw new Error(formatRemoteArtifactVerificationError("build metadata", metadata));
  assertRemoteRunnerBuildMetadata(JSON.parse(metadata.stdout), requiredMode, requiredProvider);
  const checksum = await runner.execute({ command: "sh", args: ["-c",
    'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi', "paperclip-dot-artifact", remoteBinary],
    bypassSession: true, timeoutMs: 10000 });
  if (checksum.exitCode !== 0 || checksum.timedOut || `sha256:${checksum.stdout.trim().split(/\s+/)[0]}` !== expectedDigest) {
    throw new Error(formatRemoteArtifactVerificationError(
      "checksum",
      checksum,
      checksum.exitCode === 0 && !checksum.timedOut ? "digest mismatch" : undefined,
    ));
  }
}

/** Dot uses the same managed process launcher and authenticated PRP transports.
 * Its execution contract still exposes no workspace, shell, or provider secrets. */
async function prepareRemoteExternalRunner({ input, target, runner, root, identity }: {
  input: Parameters<typeof createRunnerdBackend>[0];
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  root: string;
  identity: NonNullable<NonNullable<Parameters<typeof createNativeSessionBackend>[1]>["dotRunnerOptions"]>["identity"];
}) {
  const muse = input.execution.provider.kind === "muse";
  const checkpointFile = muse ? "muse-provider-state.json" : "dot-provider-state.json";
  const checkpointSchema = muse ? "paperclip.runner.muse-provider-state.v1" : "paperclip.runner.dot-provider-state.v1";
  const runnerBinary = input.runnerRemoteBinaryPath?.trim() || resolvePaperclipRunnerBinary();
  const remoteRoot = posix.join(target.remoteCwd, ".paperclip-runtime", "paperclip-runner");
  const remoteBinary = posix.join(remoteRoot, "bin", "paperclip-runnerd");
  const runnerStateDirectory = posix.join(remoteRoot, "sessions",
    createHash("sha256").update(identity.normalizedSessionId).digest("hex"), "runner");
  const requiredMode = resolveRemoteRunnerTransportMode({ target, runnerIngressAuthorized: input.runnerIngressAuthorized === true, runnerPublicUrl: input.runnerPublicUrl });
  const artifact = input.controllerPersistence?.runnerArtifact ?? readRunnerdArtifactBinding(runnerBinary);
  const prepare = () => prepareRemoteExternalRunnerArtifact({
    target, runner, runnerBinary, remoteBinary, requiredMode,
    requiredProvider: muse ? "muse_external_v1" : input.execution.provider.kind === "grok_bot" ? "grok_bot_mcp" : "openai_dot_mcp",
    expectedDigest: artifact.digest,
    explicitRunnerBinary: Boolean(input.runnerRemoteBinaryPath?.trim()),
    trace: input.trace,
    recovery: input.restartRecovery?.kind === "reattach_remote_runner"
      ? input.controllerPersistence?.runnerArtifact ? "reattach_verified" : "reattach_unverified"
      : undefined,
  });
  const readProviderState = async () => {
    const result = await runner.execute({ command: "sh", args: ["-c",
      READ_PROVIDER_CHECKPOINT_SCRIPT,
      "paperclip-dot-checkpoint", posix.join(runnerStateDirectory, checkpointFile)], bypassSession: true, timeoutMs: 10000 });
    if (result.exitCode === 3 && !result.timedOut) return null;
    if (result.exitCode !== 0 || result.timedOut) throw new Error("dot_provider_checkpoint_unavailable");
    const state = record(JSON.parse(Buffer.from(result.stdout.replace(/\s+/g, ""), "base64").toString("utf8")));
    if (state.schema !== checkpointSchema || state.runId !== identity.runId
      || state.sessionId !== identity.normalizedSessionId || state.turnId !== identity.turnId) throw new Error("dot_runner_checkpoint_authority_mismatch");
    // Retain inspectable recovery evidence on the controller without changing
    // which execution target is authoritative for replay.
    mkdirSync(join(root, "runner"), { recursive: true, mode: 0o700 });
    const saved = join(root, "runner", checkpointFile);
    const temporary = `${saved}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, saved);
    return state;
  };
  let spawned: () => void = () => {};
  const processStarted = new Promise<void>(resolve => { spawned = resolve; });
  // A transport handshake alone does not prove a recoverable process owner.
  // Do not attach the Dot broker until the exact sandbox marker is validated.
  let identityReady: () => void = () => {};
  let identityFailed: (error: unknown) => void = () => {};
  const processIdentityReady = new Promise<void>((resolve, reject) => { identityReady = resolve; identityFailed = reject; });
  void processIdentityReady.catch(() => {});
  const adoptExistingRunner = input.restartRecovery?.kind === "reattach_remote_runner"
    ? await verifyRemoteRunnerOrSettledExit({ claim: input.restartRecovery, target, identity: { ...identity },
        runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
        providerAttempt: input.restartRecovery.providerAttempt }) : undefined;
  if (adoptExistingRunner) { spawned(); identityReady(); }
  const launch = createRemoteRunnerProcessLauncher({ target, runner, remoteBinary,
    processIdentityPath: posix.join(runnerStateDirectory, "runner-process.identity"), stateDirectory: runnerStateDirectory,
    diagnosticsDirectory: posix.join(remoteRoot, "diagnostics"), runnerInstanceId: input.runnerInstanceId,
    diskReservePath: remoteRunnerDiskReservePath(target),
    requireProcessStartFingerprint: true,
    onSpawn: async meta => { await input.onSpawn?.(meta); identityReady(); },
    onLog: input.onLog, trace: input.trace, onRunnerProcessSpawned: () => spawned() });
  const runnerProcessLauncher: typeof launch = spec => {
    const handle = launch(spec);
    void handle.completion.then(() => identityFailed(new Error("runner_remote_process_identity_unavailable")), identityFailed);
    return handle;
  };
  const executionDriver = createNativeRunnerExecutionDriver({
    target, binding: input.execution.binding,
    controllerPersistence: input.controllerPersistence ? nativeRunnerCheckpointPersistence(
      input.db, input.controllerPersistence.bootId, input.execution.binding.runId, detachNativeSessionsForRestart) : undefined,
    runnerIngressAuthorized: input.runnerIngressAuthorized,
    runnerPublicUrl: input.runnerPublicUrl,
    runnerCaBundlePath: input.runnerCaBundlePath,
    prepareRemote: prepare,
    processStarted, processIdentityReady,
    mapCaBundle: async sourcePath => {
      const targetPath = posix.join(remoteRoot, "bin", "runner-ca-bundle.pem");
      await stageRemoteRunnerFile({ target, runner, sourcePath, targetPath, mode: 0o600 });
      return targetPath;
    },
    process: {
      runnerStateDirectory,
      readRunnerState: () => readRemoteRunnerState({ runner, stateDirectory: runnerStateDirectory }),
      runnerProcessLauncher,
      adoptExistingRunner,
    },
    onLog: input.onLog,
    trace: input.trace,
  });
  return { runnerBinary, readProviderState, ...executionDriver };
}

type ManagedRunnerdBackend = NativeSessionBackend & {
  bindManagedSession(session: NativeSession, options?: { releaseResumeOnly: true }): NativeSession;
  bindDiagnosticSession?(session: NativeSession): void;
  sessionCheckpointPersisted?(snapshot: PersistedNativeSession): void;
  providerAdmissionPersisted?(signal?: AbortSignal): Promise<void>;
  providerAdmissionRequired?(): boolean;
  providerTurnNeverIssued?(): boolean;
  warmAttachState?: WarmAttachReusableState;
};

async function createRunnerdBackendWithinSessionClaim(
  input: Parameters<typeof createRunnerdBackend>[0],
  sessionScopeId: string,
  retainedTransition?: VerifiedWarmTransitionBinding,
): Promise<ManagedRunnerdBackend> {
  const timeController = input.timeController ?? createRunPreparationTiming(input.execution.binding.runId, "native.controller");
  let recoveryPending = retainedTransition !== undefined;
  const target = input.runnerExecutionTarget ?? { kind: "local" as const };
  const remoteTarget = target.kind === "remote" ? target : null;
  const cloudArtifactRoot = input.execution.provider.kind === "cursor_cloud" ? join(runnerdStateRoot(input.execution), "cursor-cloud", "artifacts") : undefined;
  if (input.execution.provider.kind === "cursor_cloud" && remoteTarget) throw new Error("cursor_cloud_local_controller_required");
  if (!remoteTarget && ["codex", "acpx", "opencode"].includes(input.execution.provider.kind)) await assertHostProcessAllowed();
  const rawPluginTask = remoteTarget?.transport === "sandbox" ? remoteTarget.runnerTask : undefined;
  const pluginTask = rawPluginTask && input.executionContext ? (operation: unknown, options?: { expectedTaskId?: string }) => {
    const startupOperation = ["describe", "prepare", "check_project_auth", "connection"].includes(String(record(operation).kind));
    if (startupOperation) input.executionContext?.signal.throwIfAborted();
    return rawPluginTask(operation, { ...options,
      ...(input.executionContext?.active && startupOperation ? { executionContext: input.executionContext } : {}) });
  } : rawPluginTask;
  let runnerControlPlane: DurablePrpControlPlane | undefined;
  if (pluginTask && input.runnerIngressAuthorized !== true) throw new Error("runner_ingress_unavailable");
  const remoteCommandRunner = remoteTarget
    ? remoteTarget.transport === "ssh"
      ? createNativeSshCommandRunner({
          spec: remoteTarget.spec,
          defaultCwd: remoteTarget.remoteCwd,
        })
      : remoteTarget.runner
    : null;
  if (remoteTarget && !remoteCommandRunner && !pluginTask) {
    throw new Error(
      "runner_transport_ineligible: remote process runner is unavailable",
    );
  }
  const pinnedSkills = new Set("runtimeContext" in input.execution ? input.execution.runtimeContext.skills.map((skill) => skill.key) : []);
  const connectorAssignments = input.execution.provider.kind !== "muse" ? connectorToolDefinitionsForSkills(pinnedSkills) : [];
  // Native harnesses send dynamic tool calls over authenticated PRP. Keep
  // the assigned gateway on the control plane instead of asking the sandbox to
  // reach the host's HTTP origin (which may be private or loopback-only).
  const assignedMcpUrl = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_URL;
  const assignedMcpToken = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_TOKEN;
  const assignedMcpName = input.runnerEnvironment?.PAPERCLIP_NATIVE_MCP_NAME;
  const hasAssignedMcp = Boolean(assignedMcpName || assignedMcpUrl || assignedMcpToken);
  if (hasAssignedMcp && (!assignedMcpName?.trim() || !assignedMcpUrl?.trim() || !assignedMcpToken?.trim())) {
    throw new Error("assigned native MCP launch binding is incomplete");
  }
  const assignedGatewayPublicId = assignedMcpUrl
    ? new URL(assignedMcpUrl).pathname.match(/^\/mcp\/gateways\/([a-zA-Z0-9_-]+)$/)?.[1]
    : undefined;
  if (hasAssignedMcp && !assignedGatewayPublicId) {
    throw new Error("assigned native MCP gateway path is invalid");
  }
  const firstPartyOnly = input.execution.provider.kind === "grok_bot";
  const museRuntime = input.execution.provider.kind === "muse";
  let durableState: ReturnType<typeof readDurableState> | undefined;
  let pluginTaskOwner: ReturnType<typeof preparePluginTaskOwner> | undefined;
  const isPluginTaskWorkspace = Boolean(
    pluginTask &&
    remoteTarget?.transport === "sandbox" &&
    input.execution.schema !== "paperclip.native-execution-input.v6" &&
    input.execution.schema !== "paperclip.native-execution-input.v8",
  );
  function pluginTaskTransitionAllowSame() {
    return remoteTarget?.transport === "sandbox" && remoteTarget.sandboxLeaseAcquisition?.outcome === "resumed";
  }
  function lookupPluginTaskTransition(
    priorIdentity: { runnerInstanceId: string; environmentLeaseId: string; runId: string; normalizedSessionId: string },
    allowSameProviderTask: boolean,
  ) {
    return resolvePluginTaskResume(input.db, {
      companyId: input.execution.binding.companyId,
      leaseId: remoteTarget!.leaseId!,
      priorIdentity,
      ...(allowSameProviderTask ? { allowSameProviderTask: true } : {}),
    });
  }
  const localRuntimeApiUrl = resolveLocalRuntimeApiUrl();
  const toSettled = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> =>
    promise.then(
      (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
      (reason): PromiseSettledResult<T> => ({ status: "rejected", reason }),
    );
  const earlyPluginTaskOwner = isPluginTaskWorkspace && input.beginRetainedRunAttachment
    && input.retainedPluginTaskOwner && !input.remoteWarmRecovery && !input.restartRecovery && !input.prepareRunnerEnvironment
    ? pluginTaskOwner = preparePluginTaskOwner().then(prepared => { input.beginRetainedRunAttachment!(); return prepared; })
    : undefined;
  const isPluginTaskHarness =
    input.execution.provider.kind === "codex" ||
    input.execution.provider.kind === "opencode" ||
    input.execution.provider.kind === "acpx";
  const canPrefetchPluginTaskReads = isPluginTaskWorkspace
    && isPluginTaskHarness
    && !earlyPluginTaskOwner
    && input.restartRecovery?.kind !== "reattach_remote_runner";
  const prefetchedDurableForPlugin = canPrefetchPluginTaskReads ? (durableState ??= readDurableState()) : undefined;
  const needsResumedStopBeforeDescribe = Boolean(
    remoteTarget?.transport === "sandbox" &&
    remoteTarget.sandboxLeaseAcquisition?.outcome === "resumed" &&
    !prefetchedDurableForPlugin?.durableBinding &&
    !input.retainedPluginTaskOwner &&
    !input.remoteWarmRecovery &&
    !input.relaunchReleased,
  );
  const hasMatchingPriorDescription = Boolean(
    input.pluginTaskDescription &&
    remoteTarget?.transport === "sandbox" &&
    (input.settledWarmPluginTaskResumeFrom ||
      input.pluginTaskDescription.taskId === remoteTarget.sandboxLeaseAcquisition?.providerLeaseId),
  );
  const prefetchedPluginPrior = prefetchedDurableForPlugin?.durableBinding
    ? prefetchedDurableForPlugin.durableIdentity as RunnerdDurableIdentity
    : undefined;
  const allowSameAtPrefetch = pluginTaskTransitionAllowSame();
  const canPrefetchPluginResume = Boolean(
    canPrefetchPluginTaskReads &&
    hasMatchingPriorDescription &&
    !input.retainedPluginTaskOwner &&
    !input.remoteWarmRecovery &&
    !input.relaunchReleased &&
    prefetchedPluginPrior &&
    remoteTarget?.leaseId &&
    prefetchedPluginPrior.environmentLeaseId !== remoteTarget.leaseId,
  );
  const runtimeContextForRehydrate = "runtimeContext" in input.execution ? input.execution.runtimeContext : undefined;
  const instructionRehydrate = runtimeContextForRehydrate
    ? timeController("instruction_rehydrate", () =>
        rehydratePinnedInstructionAsset(input.db, input.execution.binding, runtimeContextForRehydrate).catch(() => undefined))
    : Promise.resolve(undefined);
  const reviewRunPromise = timeController("review_run", () =>
    input.db.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, input.execution.binding.runId),
        eq(heartbeatRuns.companyId, input.execution.binding.companyId),
      )).limit(1).then((rows) => rows[0]));
  let pluginTaskPrefetchCancelled = false;
  const expectedSandboxTaskId =
    remoteTarget?.transport === "sandbox"
      ? remoteTarget.sandboxLeaseAcquisition?.providerLeaseId
      : undefined;
  const earlyPrefetchedPluginTaskDescription =
    canPrefetchPluginTaskReads &&
    pluginTask &&
    !needsResumedStopBeforeDescribe &&
    !hasMatchingPriorDescription &&
    !input.restartRecovery
      ? takePrefetchedPluginTaskDescriptionForRun(
          input.execution.binding.runId,
          expectedSandboxTaskId,
        )
      : undefined;
  const shouldPrefetchPluginTaskDescription = Boolean(
    canPrefetchPluginTaskReads && pluginTask && (needsResumedStopBeforeDescribe || !hasMatchingPriorDescription),
  );
  const runReadOnlyPluginTaskDescribe = () =>
    timeController("plugin_task_describe", async () => {
      if (earlyPrefetchedPluginTaskDescription) {
        const prefetched = await earlyPrefetchedPluginTaskDescription;
        if (
          prefetched &&
          expectedSandboxTaskId &&
          prefetched.taskId === expectedSandboxTaskId
        ) {
          return environmentTaskResultSchema.parse(prefetched);
        }
      }
      return environmentTaskResultSchema.parse(await pluginTask!({ kind: "describe" }));
    });
  const pluginTaskDescriptionPromise = shouldPrefetchPluginTaskDescription
    ? toSettled(reviewRunPromise.then(async (reviewRow) => {
        if (pluginTaskPrefetchCancelled || readNativeReviewAssignmentContext(reviewRow?.contextSnapshot)) return undefined;
        input.executionContext?.signal.throwIfAborted();
        if (needsResumedStopBeforeDescribe) {
          let stoppedCleanly = false;
          await timeController("plugin_task_resumed_reset", async () => {
            stoppedCleanly = await retireResumedPluginRunnerTask(pluginTask!, {
              shouldContinue: () => !pluginTaskPrefetchCancelled,
              signal: input.executionContext?.signal,
            });
          });
          if (pluginTaskPrefetchCancelled || !stoppedCleanly) return undefined;
        }
        if (pluginTaskPrefetchCancelled) return undefined;
        return runReadOnlyPluginTaskDescribe();
      }))
    : undefined;
  const pluginTaskResumeFromPromise = canPrefetchPluginResume && prefetchedPluginPrior && remoteTarget?.leaseId
    ? {
        allowSameProviderTask: allowSameAtPrefetch,
        promise: toSettled(timeController("plugin_task_resume_lookup", () =>
          lookupPluginTaskTransition({
            runnerInstanceId: prefetchedPluginPrior.runnerInstanceId,
            environmentLeaseId: prefetchedPluginPrior.environmentLeaseId,
            runId: prefetchedPluginPrior.runId,
            normalizedSessionId: prefetchedPluginPrior.normalizedSessionId,
          }, allowSameAtPrefetch))),
      }
    : undefined;
  const drainPluginTaskPrefetch = async () => {
    pluginTaskPrefetchCancelled = true;
    await Promise.allSettled([pluginTaskDescriptionPromise, pluginTaskResumeFromPromise?.promise]);
  };
  const adoptingPersistedRemoteRunner = remoteTarget !== null
    && input.restartRecovery?.kind === "reattach_remote_runner"
    && input.controllerPersistence?.runnerArtifact !== undefined;
  const targetMatchedCodexArtifact = remoteTarget !== null && input.execution.provider.kind === "codex";
  const canPrefetchRemoteCodexBinary = targetMatchedCodexArtifact
    && !adoptingPersistedRemoteRunner
    && Boolean(remoteCommandRunner)
    && !pluginTask
    && !input.executionContext?.signal.aborted
    && !nativeRunsDetachingForRestart.has(input.execution.binding.runId)
    && getStartupRecoveryState().phase !== "draining";
  const settledRemoteCodexBinaryPromise = canPrefetchRemoteCodexBinary
    ? toSettled(timeController("runner_binary", () =>
        resolveRemotePaperclipRunnerBinary({
          runner: remoteCommandRunner!,
          remoteCwd: remoteTarget.remoteCwd,
          configuredPath: input.runnerRemoteBinaryPath,
        })))
    : undefined;
  const settledRunnerEnvPromise = toSettled(
    input.prepareRunnerEnvironment
      ? timeController("runner_env", async () => (await input.prepareRunnerEnvironment!()) ?? input.runnerEnvironment)
      : Promise.resolve(input.runnerEnvironment),
  );
  const settledPluginTaskOwnerPromise = toSettled(
    earlyPluginTaskOwner ?? Promise.resolve(undefined),
  );
  const drainIndependentSetup = async () => {
    await Promise.allSettled([
      settledRunnerEnvPromise,
      settledPluginTaskOwnerPromise,
      settledRemoteCodexBinaryPromise,
    ]);
    await drainPluginTaskPrefetch();
  };
  const resolveIndependentPrecedenceError = async (fallbackError: unknown, includeOwner = true): Promise<unknown> => {
    await drainIndependentSetup();
    const envResult = await settledRunnerEnvPromise;
    if (envResult.status === "rejected") return envResult.reason;
    if (includeOwner) {
      const ownerResult = await settledPluginTaskOwnerPromise;
      if (ownerResult.status === "rejected") return ownerResult.reason;
    }
    return fallbackError;
  };
  const [
    ,
    preparedWakeComments,
    preparedReviewRun,
    preparedAssignedMcp,
    preparedDotAttachmentActor,
    preparedMuseAuthorizingUserId,
  ] = await Promise.allSettled([
    instructionRehydrate,
    input.preResolvedWakeComments
      ? Promise.resolve(input.preResolvedWakeComments.value)
      : timeController("wake_binding", () => resolveCurrentWakeCommentsBinding(
          input.db,
          input.execution.binding,
        )),
    reviewRunPromise,
    Promise.resolve().then(() => usesLiveApps(input.execution)
      ? input.takeWarmAppTools?.() ?? (() => {
          const prefetchedLiveApps = !input.restartRecovery
            ? takePrefetchedLiveAppsForRun(input.execution.binding.runId, input.execution)
            : undefined;
          return instructionRehydrate.then(() =>
            timeController("assigned_mcp", async () => {
              if (prefetchedLiveApps) {
                const prefetched = await prefetchedLiveApps;
                if (prefetched) return prefetched;
              }
              return liveAppsForExecution(input.db, input.execution);
            }),
          );
        })()
      : !firstPartyOnly && !museRuntime && assignedMcpUrl && assignedMcpToken
      ? timeController("assigned_mcp", () => withToolDiscoveryScope(
        input.db,
        {
          companyId: input.execution.binding.companyId,
          agentId: input.execution.binding.agentId,
          runId: input.execution.binding.runId,
        },
        () => createAssignedMcpTools({
          gateway: getAssignedMcpGateway(input.db),
          gatewayPublicId: assignedGatewayPublicId!,
          bearerToken: assignedMcpToken,
          companyId: input.execution.binding.companyId,
          agentId: input.execution.binding.agentId,
          issueId: input.execution.binding.issueId,
          expectedAssignmentDigest: "runtimeContext" in input.execution ? input.execution.runtimeContext.mcp.digest : undefined,
          refreshTools: input.refreshTools === true,
          workMode: input.execution.task.workMode,
          ...(input.execution.provider.kind === "opencode" ? { delivery: "on_demand" as const } : {}),
        }),
      ))
      : undefined),
    input.execution.schema === "paperclip.native-execution-input.v6"
      ? input.db.select({ config: agents.adapterConfig }).from(agents).where(and(
          eq(agents.id, input.execution.binding.agentId), eq(agents.companyId, input.execution.binding.companyId),
        )).limit(1).then(rows => rows[0])
      : Promise.resolve(undefined),
    input.execution.provider.kind === "muse"
      ? museRunnerBroker(input.db).authorizingUserIdForBinding(input.execution.provider.binding)
      : Promise.resolve(undefined),
  ]);
  const releaseUnusedAssignedMcp = () => {
    if (preparedAssignedMcp.status === "fulfilled") preparedAssignedMcp.value?.close?.();
  };
  if (preparedWakeComments.status === "rejected") { releaseUnusedAssignedMcp(); await drainIndependentSetup(); throw preparedWakeComments.reason; }
  if (preparedReviewRun.status === "rejected") { releaseUnusedAssignedMcp(); await drainIndependentSetup(); throw preparedReviewRun.reason; }
  const currentWakeComments = preparedWakeComments.value;
  const reviewRun = preparedReviewRun.value;
  const nativeReview = readNativeReviewAssignmentContext(reviewRun?.contextSnapshot);
  if (nativeReview) {
    releaseUnusedAssignedMcp();
    if (!await getNativeReviewAssignment(input.db, {
      ...input.execution.binding, contextSnapshot: nativeReview,
    })) {
      await drainIndependentSetup();
      throw new Error("native_review_assignment_no_longer_available");
    }
  }
  if (!nativeReview && preparedAssignedMcp.status === "rejected") {
    throw await resolveIndependentPrecedenceError(preparedAssignedMcp.reason, false);
  }
  if (preparedDotAttachmentActor.status === "rejected") {
    releaseUnusedAssignedMcp();
    throw await resolveIndependentPrecedenceError(preparedDotAttachmentActor.reason, true);
  }
  if (preparedMuseAuthorizingUserId.status === "rejected") {
    releaseUnusedAssignedMcp();
    throw await resolveIndependentPrecedenceError(preparedMuseAuthorizingUserId.reason, true);
  }
  const assignedMcpTools = nativeReview ? undefined : (preparedAssignedMcp.status === "fulfilled" ? preparedAssignedMcp.value : undefined);
  if (input.toolCatalogStartup?.mode === "deferred") assignedMcpTools?.deferDirectTools?.();
  const assignedMcpHandle = createTransferableAssignedMcpHandle(assignedMcpTools);
  const assignedMcpTokenDigest = assignedMcpToken ? nativeSha256(assignedMcpToken) : null;
  const dotAttachmentActor = preparedDotAttachmentActor.value;
  const museAuthorizingUserId = preparedMuseAuthorizingUserId.value;
  if (input.executionContext?.signal.aborted) {
    releaseUnusedAssignedMcp();
    throw await resolveIndependentPrecedenceError(input.executionContext.signal.reason ?? new Error("native_session_cancelled"), true);
  }
  const remoteWorkspaceBindings = !pluginTask && remoteTarget && remoteCommandRunner
    ? createRemoteWorkspaceBindings(remoteTarget.remoteCwd, remoteCommandRunner)
    : undefined;
  const authority = new PaperclipRunnerToolAuthority(input.db, {
    apiUrl: localRuntimeApiUrl,
    runAttachReservedBytes: nativeRunAttachReservedBytes(input.execution),
    responsibilitiesEnabled: input.responsibilitiesEnabled === true,
    installableRoutinesEnabled: input.installableRoutinesEnabled === true,
    codeModeEnabled: input.codeModeEnabled === true,
    interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
    ...(nativeReview ? { nativeReview } : {}),
    connectorAssignments,
    assignedMcpTools: assignedMcpHandle.forInitialAuthority,
    assignedToolResultPresentation: input.execution.provider.kind === "acpx" && input.execution.provider.agent === "claude"
      ? "claude" : undefined,
    companyId: input.execution.binding.companyId,
    issueId: input.execution.binding.issueId,
    runId: input.execution.binding.runId,
    agentId: input.execution.binding.agentId,
    normalizedSessionId: nativeSessionKey(input.execution),
    pinnedMcpDigest:
      "runtimeContext" in input.execution
        ? input.execution.runtimeContext.mcp.digest
        : undefined,
    workMode: input.execution.task.workMode,
    runtimeContext: "runtimeContext" in input.execution ? input.execution.runtimeContext : undefined,
    workspaceBridge: input.execution.schema === "paperclip.native-execution-input.v6" && !!input.dotWorkspaceRoot,
    taskAttachmentRead: dotAttachmentActor?.config.dotAttachmentAccess === true,
    dotRuntime: input.execution.schema === "paperclip.native-execution-input.v6",
    firstPartyOnly,
    museRuntime,
    externalAuthorizingUserId: museAuthorizingUserId,
    assertBridgeAuthority: input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8" ? (database = input.db) => assertExternalNativeRunAuthority(input.db, input.execution, database) : undefined,
    workspaceRoot: cloudArtifactRoot ?? input.dotWorkspaceRoot ?? remoteTarget?.remoteCwd ?? input.execution.workspace.cwd ?? undefined,
    executionTargetKind: target.kind,
    installRemoteArtifact: remoteWorkspaceBindings?.installRemoteArtifact,
    extractRemoteGitPatch: remoteWorkspaceBindings?.extractRemoteGitPatch,
    imageGeneration: nativeReview || pluginTask ? undefined
      : imageGenerationBindingForRun({ providerKind: input.execution.provider.kind, contextSnapshot: reviewRun?.contextSnapshot }),
    readRemoteWorkspaceFile: remoteWorkspaceBindings?.readRemoteWorkspaceFile,
    readRemoteApiFile: remoteWorkspaceBindings?.readRemoteApiFile,
    streamRemoteApiFile: remoteWorkspaceBindings?.streamRemoteApiFile,
    currentWakeComments: currentWakeComments ?? undefined,
    chatAttachmentReadScope: input.chatAttachmentReadScope,
    stopTaskForReassignment: input.stopTaskForReassignment,
    syncIssueExternalObjects: input.syncIssueExternalObjects,
    enqueueWakeup: input.enqueueWakeup,
  });
  const authorityEpoch = new SessionAuthorityEpoch(
    input.execution.binding.runId,
    authority,
    input.toolTrace,
    input.onAccountingEvent,
    sessionToolAuthorityEpochs.get(sessionScopeId),
    input.trace,
  );
  const measureAttachOperation = <T>(
    name: string,
    fn: () => Promise<T>,
    attributes?: Record<string, number | boolean>,
  ): Promise<T> => {
    const activeTrace = sessionToolAuthorityEpochs.get(sessionScopeId)?.trace;
    const recordInTrace = activeTrace && (name === "runner.transport.attach" || name.startsWith("runner.attach.") || name.startsWith("runner.resume."));
    const run = recordInTrace
      ? () => activeTrace.measure(name, fn, { parentName: "runner.session.startup", attributes })
      : fn;
    return process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
      ? measureRunnerOperation(name, run, attributes)
      : run();
  };
  const prepareTools = async <T>(phase: "tool_authority" | "tool_selection", work: () => Promise<T>) => {
    try {
      const result = await timeController(phase, work);
      input.executionContext?.signal.throwIfAborted();
      return result;
    } catch (error) {
      authorityEpoch.revoke();
      throw await resolveIndependentPrecedenceError(error, true);
    }
  };
  const selectTools = async () => {
    if (assignedMcpTools?.prepareDirectTools) await authority.prepareDirectTools();
    return authorityEpoch.definitions();
  };
  // A plugin's workspace tools are unknown until describe finishes. Overlap only
  // candidate discovery with setup and select once the workspace bindings exist.
  let dynamicTools: Awaited<ReturnType<typeof selectTools>> = [];
  if (isPluginTaskWorkspace) {
    await prepareTools("tool_authority", async () => assignedMcpTools?.discoverDirectTools?.());
  } else {
    dynamicTools = await prepareTools("tool_authority", selectTools);
  }
  const [preparedEnvironment, preparedPluginTaskOwner] = await Promise.all([
    settledRunnerEnvPromise,
    settledPluginTaskOwnerPromise,
  ]);
  if (preparedEnvironment.status === "rejected") { authorityEpoch.revoke(); await drainIndependentSetup(); throw preparedEnvironment.reason; }
  if (preparedPluginTaskOwner.status === "rejected") { authorityEpoch.revoke(); await drainIndependentSetup(); throw preparedPluginTaskOwner.reason; }
  const runnerEnvironment = preparedEnvironment.value;
  const assignedMcpKey = computeWarmAssignedMcpKey({
    companyId: input.execution.binding.companyId,
    workMode: input.execution.task.workMode,
    providerKind: input.execution.provider.kind,
    providerAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
    pinnedMcpDigest: "runtimeContext" in input.execution ? input.execution.runtimeContext.mcp.digest : undefined,
    pinnedSkillKeys: [...pinnedSkills],
    runnerEnvironment,
  });
  if (input.executionContext?.signal.aborted) {
    authorityEpoch.revoke();
    await drainIndependentSetup();
    input.executionContext.signal.throwIfAborted();
  }
  const { root, durableIdentity, durableBinding } = durableState ??= readDurableState();
  const stagedRecovery = input.restartRecovery?.kind === "reattach_remote_runner"
    ? await verifyStagedAttachmentRestart(input) : null;
  const retainedSystemInstructions = input.restartRecovery?.kind === "reattach_remote_runner"
    && "runtimeContext" in input.execution
    && input.execution.schema !== "paperclip.native-execution-input.v6"
    && input.execution.schema !== "paperclip.native-execution-input.v8"
    ? inspectRetainedRunInstructions(JSON.parse(readBoundedNativeFile(
        resolve(root, "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
        "native_runner_recovery_instructions_unavailable").toString("utf8")), {
        runId: input.execution.binding.runId,
        normalizedSessionId: nativeSessionKey(input.execution),
        runtimeContextDigest: input.execution.runtimeContext.aggregateDigest,
        ...(input.toolRefreshOnResume === true
          ? { runtimeContextMcp: input.execution.runtimeContext.mcp }
          : {}),
      })
    : undefined;
  if (retainedSystemInstructions === null) throw new Error("native_runner_recovery_instructions_unavailable");
  let stagedRecoveryPending = stagedRecovery !== null;
  const recoveryUsageIdentity = stagedRecovery?.sourceIdentity ?? input.remoteWarmRecovery?.identity ?? durableIdentity;
  const installableRoutinesEnabled = input.installableRoutinesEnabled === true;
  const codeModeEnabled = input.codeModeEnabled === true;
  const interactiveDecisionViewsEnabled = input.interactiveDecisionViewsEnabled === true;
  const recoveryUsage = input.onAccountingEvent && recoveryUsageIdentity
    ? createNativeRecoveryUsageDelivery({
        db: input.db, execution: input.execution, sourceIdentity: { ...recoveryUsageIdentity },
        matchesExecution: (previous, previousProfile) => {
          const recordedPreviousToolContractFingerprint =
            recordedToolContractFingerprintFromProfile(previousProfile);
          return stagedRecovery
            ? matchesStagedAttachmentExecution(previous, input.execution, {
                toolRefreshOnResume: stagedRecovery.toolRefreshOnResume,
                installableRoutinesEnabled,
                codeModeEnabled,
                interactiveDecisionViewsEnabled,
                recordedPreviousToolContractFingerprint,
                recordedCurrentToolContractFingerprint: lockedValidRemoteToolContractFingerprint(
                  stagedRecovery.currentToolContractFingerprint,
                  input.execution.provider.kind,
                ),
              })
            : input.remoteWarmRecovery
              ? matchesRemoteWarmExecution(previous, input.execution, {
                  toolRefreshOnResume: input.toolRefreshOnResume,
                  installableRoutinesEnabled,
                  codeModeEnabled,
                  interactiveDecisionViewsEnabled,
                  recordedPreviousToolContractFingerprint,
                })
              : nativeSessionScopeKey(previous) === nativeSessionScopeKey(input.execution) &&
                nativeSessionConfigDigest(previous, {
                  executionTargetKind: target.kind,
                  installableRoutinesEnabled,
                  codeModeEnabled,
                  interactiveDecisionViewsEnabled,
                  recordedToolContractFingerprint: recordedPreviousToolContractFingerprint,
                }) === nativeSessionConfigDigest(input.execution, {
                  executionTargetKind: target.kind,
                  installableRoutinesEnabled,
                  codeModeEnabled,
                  interactiveDecisionViewsEnabled,
                });
        },
      })
    : undefined;
  const accountingTransportOptions = {
    onAccountingEvent: input.onAccountingEvent ? async (event: PrpEvent) => {
      const current = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (!current) throw new Error("native_session_authority_unavailable");
      if (input.remoteWarmRecovery && event.runId === input.remoteWarmRecovery.identity.runId) {
        if (!recoveryUsage) throw new Error("native_recovery_usage_source_unproven");
        const source = input.remoteWarmRecovery.identity;
        await current.acceptRecoveryAccountingEvent(event, () => recoveryUsage(event, {
          runnerInstanceId: source.runnerInstanceId, environmentLeaseId: source.environmentLeaseId,
          runId: source.runId, normalizedSessionId: source.normalizedSessionId,
          turnId: source.turnId, itemId: source.itemId,
        }));
        return;
      }
      await current.acceptAccountingEvent(event);
    } : undefined,
    onRecoveryAccountingEvent: input.onAccountingEvent ? async (event: PrpEvent, source: Parameters<NonNullable<typeof recoveryUsage>>[1]) => {
      // Only usage needs a proven recovery source. A lifecycle event that
      // fails here closes the Runner connection without an ACK, and the
      // Runner then replays that event without end.
      if (!isNativeUsageAccountingEvent(event)) return;
      const current = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (!current) throw new Error("native_recovery_usage_source_unproven");
      await current.acceptRecoveryAccountingEvent(event, () => {
        if (!recoveryUsage) throw new Error("native_recovery_usage_source_unproven");
        return recoveryUsage(event, source);
      });
    } : undefined,
  };
  const effectiveRunnerInstanceId =
    durableBinding?.runnerInstanceId ?? input.runnerInstanceId;
  const effectiveEnvironmentLeaseId =
    (pluginTask ? remoteTarget?.leaseId : undefined) ?? durableBinding?.environmentLeaseId ??
    input.durableEnvironmentLeaseId ??
    input.execution.binding.executionWorkspaceId;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  function readDurableState() {
    const root = runnerdStateRoot(input.execution);
    const durableIdentity = readRunnerdDurableIdentity(root);
    const durableBinding = retainedTransition
      ? loadRunnerdDurableBinding(input.execution, retainedTransition)
      : durableIdentityMatchesSession(durableIdentity, input.execution)
        ? durableIdentity
        : null;
    return { root, durableIdentity, durableBinding };
  }
  let launchedProcess: { pid: number; processGroupId: number | null } | undefined;
  function openWithCatalog(
    session: Parameters<NativeSessionBackend["openSession"]>[0],
    backend: NativeSessionBackend,
    rebuild: () => NativeSessionBackend | Promise<NativeSessionBackend>,
    archiveSubmitted?: () => Promise<void>,
  ) {
    if (!input.toolCatalogStartup || !assignedMcpTools?.directToolNames?.length
        || input.recoveryPurpose === "stop_cleanup" || durableIdentity || retainedTransition || input.remoteWarmRecovery
        || input.retainedPluginTaskOwner || input.relaunchReleased || input.restartRecovery) return backend.openSession(session);
    const runId = input.execution.binding.runId;
    const assertActive = () => {
      if (nativeRunsDetachingForRestart.has(runId)) throw new NativeControllerDetachedForRestartError();
      input.executionContext?.assertOpen();
      if (sessionToolAuthorityEpochs.get(sessionScopeId) !== authorityEpoch || authorityEpoch.revoked)
        throw new Error("native_tool_authority_epoch_revoked");
    };
    return openWithNativeToolCatalog(input.db, {
      startup: input.toolCatalogStartup, assignments: assignedMcpTools,
      identity: { runId, runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
        normalizedSessionId: nativeSessionKey(input.execution), turnId: `turn-${runId}`, itemId: `item-${runId}` },
      execution: input.execution, preparedExecutionAdmission: input.preparedExecutionAdmission,
      signal: session.signal ?? input.executionContext?.signal, tools: dynamicTools,
      open: () => backend.openSession(session),
      readJournal: () => {
        assertActive();
        return runnerControlPlane ? record(runnerControlPlane.store.state) : readRunnerdControlPlaneState(root);
      },
      spawnedProcess: () => launchedProcess,
      archiveUnsent: () => archiveRunnerdStateKeepingBackup(root),
      archiveSubmitted,
      launchFresh: async () => {
        assertActive();
        const fresh = await rebuild();
        assertActive();
        session.signal?.throwIfAborted();
        return fresh.openSession(session);
      },
    });
  }
  async function preparePluginTaskOwner(prefetched?: {
    description?: Promise<PromiseSettledResult<Awaited<ReturnType<typeof environmentTaskResultSchema.parse>> | undefined>>;
    resumeFrom?: {
      allowSameProviderTask: boolean;
      promise: Promise<PromiseSettledResult<string | undefined>>;
    };
    resumedStopApplied?: boolean;
    afterRejectedBootstrap?: boolean;
  }) {
    if (!pluginTask || remoteTarget?.transport !== "sandbox" || input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
      throw new Error("Plugin Runner tasks require a workspace session");
    }
    const { root, durableIdentity, durableBinding } = durableState ??= readDurableState();
    const provider = input.execution.provider;
    if (provider.kind !== "codex" && provider.kind !== "opencode" && provider.kind !== "acpx") throw new Error("Plugin Runner tasks require a workspace harness");
    if (input.restartRecovery?.kind === "reattach_remote_runner") {
      await assertPluginTaskReattachmentBinding(input, remoteTarget, durableBinding ? durableIdentity : null);
    }
    let priorDescription = !prefetched?.afterRejectedBootstrap &&
      (input.settledWarmPluginTaskResumeFrom || input.pluginTaskDescription?.taskId === remoteTarget.sandboxLeaseAcquisition?.providerLeaseId)
      ? input.pluginTaskDescription : undefined;
    if (!prefetched?.afterRejectedBootstrap && remoteTarget.sandboxLeaseAcquisition?.outcome === "resumed" && !durableBinding && !input.retainedPluginTaskOwner && !input.remoteWarmRecovery
      && !input.relaunchReleased) {
      if (!prefetched?.resumedStopApplied) {
        // A new logical session (including fresh retries) cannot inherit the old process authority.
        const retired = await timeController("plugin_task_resumed_reset", () =>
          retireResumedPluginRunnerTask(pluginTask, { signal: input.executionContext?.signal }),
        );
        if (!retired) {
          input.executionContext?.signal.throwIfAborted();
          throw new Error("Plugin Runner termination cancelled; reconcile the saved task");
        }
      }
      priorDescription = undefined;
    }
    const harness = provider.kind === "acpx" ? provider.agent : provider.kind;
    const settledCredentialsPromise = toSettled(
      timeController("plugin_task_credentials", () => preparePluginRunnerCredentials({
        provider: harness,
        identity: input.managedAiCredentialIdentity, accountIdentity: input.managedAiAccountIdentity,
        home: input.managedAiCredentialHome, environment: input.runnerEnvironment ?? {},
      })),
    );
    const settledDescription = prefetched?.description ? await prefetched.description : undefined;
    const description = priorDescription
      ?? (settledDescription?.status === "fulfilled" && settledDescription.value
        ? settledDescription.value
        : settledDescription?.status === "rejected"
          ? (() => { throw settledDescription.reason; })()
          : await timeController("plugin_task_describe", async () =>
              environmentTaskResultSchema.parse(await pluginTask({ kind: "describe" }))));
    if (description.kind !== "description" || description.launchPreparationVersion !== 1 || description.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner launch preparation v1 unavailable");
    const saved = durableBinding ? durableIdentity as RunnerdDurableIdentity : undefined;
    const prior = saved ? {
      runnerInstanceId: saved.runnerInstanceId, environmentLeaseId: saved.environmentLeaseId,
      runId: saved.runId, normalizedSessionId: saved.normalizedSessionId,
      turnId: typeof saved.turnId === "string" ? saved.turnId : "",
      itemId: typeof saved.itemId === "string" ? saved.itemId : "",
    } : undefined;
    const retainedOwner = input.retainedPluginTaskOwner;
    const adopting = input.remoteWarmRecovery !== undefined || input.restartRecovery?.kind === "reattach_remote_runner";
    const adoptionIdentity = input.remoteWarmRecovery ? {
      runnerInstanceId: input.remoteWarmRecovery.identity.runnerInstanceId,
      environmentLeaseId: input.remoteWarmRecovery.identity.environmentLeaseId,
      runId: input.remoteWarmRecovery.identity.runId,
      normalizedSessionId: input.remoteWarmRecovery.identity.normalizedSessionId,
      turnId: input.remoteWarmRecovery.identity.turnId, itemId: input.remoteWarmRecovery.identity.itemId,
    } : undefined;

    const needsPluginTaskResume = Boolean(
      !retainedOwner &&
      !adopting &&
      !input.relaunchReleased &&
      prior &&
      prior.environmentLeaseId !== remoteTarget.leaseId,
    );
    const allowSameAtPrepare = pluginTaskTransitionAllowSame();
    const settledResumeFrom = needsPluginTaskResume &&
      prefetched?.resumeFrom &&
      prefetched.resumeFrom.allowSameProviderTask === allowSameAtPrepare
      ? await prefetched.resumeFrom.promise
      : undefined;
    const resolvedResumeFrom = needsPluginTaskResume
      ? (settledResumeFrom
        ? (settledResumeFrom.status === "fulfilled"
          ? settledResumeFrom.value
          : (() => { throw settledResumeFrom.reason; })())
        : await timeController("plugin_task_resume_lookup", () => lookupPluginTaskTransition(prior!, allowSameAtPrepare)))
      : undefined;
    const resumeFrom = resolvedResumeFrom || (
      prior &&
      prior.environmentLeaseId === remoteTarget.leaseId &&
      input.settledWarmPluginTaskResumeFrom &&
      input.settledWarmPluginTaskResumeFrom !== description.taskId
        ? input.settledWarmPluginTaskResumeFrom
        : undefined
    );
    if (provider.kind === "acpx" && provider.agent === "antigravity") {
      const refusal = antigravityConnectionRefusal({
        apiKey: Boolean(input.runnerEnvironment?.GEMINI_API_KEY?.trim()),
        remote: true,
        lifecycleMode: input.execution.session.lifecyclePolicy.mode,
        releasePending: antigravityReleasePending(),
        remoteCandidateAdmitted: false,
      });
      if (refusal) throw new AntigravityConnectionConfigurationError(refusal);
    }
    const settledCredentials = await settledCredentialsPromise;
    if (settledCredentials.status === "rejected") throw settledCredentials.reason;
    const credentials = settledCredentials.value;
    if (credentials.writeback && (!input.managedAiCredentialWriteback
      || Boolean(credentials.writeback.requiresGoogleGeneration) !== Boolean(input.managedAiCredentialWriteback.google))) {
      throw new Error("Plugin Runner credential writeback authority unavailable");
    }
    // Same-lease recovery already has a writeback binding. A portable move creates a new lease.
    if ((!adopting || input.remoteWarmRecovery?.portableSourceTaskId) && input.managedAiCredentialWriteback && credentials.accountIdentity) {
      if (!remoteTarget.leaseId) throw new Error("Plugin Runner credential lease unavailable");
      await timeController("plugin_task_credential_handoff", () =>
        registerPluginTaskCredentialHandoff(input.db, { companyId: input.execution.binding.companyId, leaseId: remoteTarget.leaseId! },
          credentials.accountIdentity!, input.managedAiCredentialWriteback!,
          credentials.credential?.type === "auth-file" ? credentials.credential.provider : undefined));
    }
    const taskConfiguredEnvironment = pluginTaskConfiguredEnvironment(input.runnerEnvironment);
    if (description.configuredEnvironmentVersion !== 1 && Object.keys(taskConfiguredEnvironment).length > 0) {
      await input.onLog?.("stderr", `[paperclip] The environment plugin does not support configured environment variables. These variables were not set: ${
        Object.keys(taskConfiguredEnvironment).sort().join(", ")}. Update the plugin to deliver them.\n`);
    }
    const ownerInput: Parameters<typeof createPluginRunnerTaskOwner>[0] = { ...credentials, taskId: description.taskId,
      executionContext: input.executionContext?.pluginSupported ? input.executionContext : undefined,
      // Warm retirement can outlive the run's temporary credential home; complete uses the durable handoff.
      onCredentials: input.managedAiCredentialWriteback || input.execution.session.lifecyclePolicy.mode === "warm" ? undefined : credentials.onCredentials,
      onCredentialsUpdated: event => appendNativeCredentialUpdate(input.db, {
        companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
        normalizedSessionId: nativeSessionKey(input.execution),
        runnerInstanceId: adoptionIdentity?.runnerInstanceId ?? prior?.runnerInstanceId ?? effectiveRunnerInstanceId,
        event,
        liveWriteback: credentials.writeback?.mode === "live" ? {
          provider: harness,
          synchronize: () => syncPluginTaskCredentialHandoff(input.db, {
            companyId: input.execution.binding.companyId, leaseId: remoteTarget.leaseId!, expectedTaskId: description.taskId,
          }, async accountIdentity => {
            const snapshot = environmentTaskResultSchema.parse(await pluginTask({ kind: "credentials", accountIdentity }, { expectedTaskId: description.taskId }));
            if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
            return snapshot.credential;
          }),
        } : undefined,
      }),
      warmTaskVersion: description.warmTaskVersion,
      githubCredentialBrokerVersion: description.githubCredentialBrokerVersion,
      configuredEnvironmentVersion: description.configuredEnvironmentVersion,
      configuredEnvironment: taskConfiguredEnvironment,
      releaseResumeVersion: description.releaseResumeVersion,
      resumeLaunchInputsVersion: description.resumeLaunchInputsVersion,
      resumeRelaunchedRunnerVersion: description.resumeRelaunchedRunnerVersion,
      resumeIdentityVersion: description.resumeIdentityVersion,
      relaunch: input.relaunchReleased,
      launchDigestVersion: description.launchDigestVersion,
      authorityRunId: description.releaseResumeVersion === 1 ? input.execution.binding.runId : undefined,
      releasedSource: input.remoteWarmRecovery?.releasedSource,
      releasedSourceRunner: input.remoteWarmRecovery?.releasedSourceRunner,
      sessionHandoff: !!input.remoteWarmRecovery?.portableSourceTaskId,
      settledExitPolicy: input.remoteWarmRecovery && !input.remoteWarmRecovery.portableSourceTaskId
        ? "warm_settled" : undefined,
      adoptIdentity: adoptionIdentity ?? (adopting && prior ? {
        runnerInstanceId: prior.runnerInstanceId, environmentLeaseId: prior.environmentLeaseId,
        runId: prior.runId, normalizedSessionId: prior.normalizedSessionId,
        turnId: prior.turnId ?? "", itemId: prior.itemId ?? "",
      } : undefined), projectAuthCheckVersion: description.projectAuthCheckVersion, task: pluginTask, projectIds: remoteTarget.runnerTaskProjectIds ?? [],
      harness, acpxProfile: provider.kind === "acpx" ? provider.profile : undefined, resumeFrom, priorIdentity: prior ? {
        runnerInstanceId: prior.runnerInstanceId, environmentLeaseId: prior.environmentLeaseId,
        runId: prior.runId, normalizedSessionId: prior.normalizedSessionId,
        turnId: typeof prior.turnId === "string" ? prior.turnId : "",
        itemId: typeof prior.itemId === "string" ? prior.itemId : "",
      } : undefined,
      credentialIdentity: input.managedAiCredentialIdentity,
      onSessionRetained: async state => {
        const retentionPatch = {
          runnerTaskSessionRetained: true,
          runnerTaskIdentity: formatRunnerTaskIdentityMetadata(state),
        };
        await input.db.transaction(async tx => {
          const saved = await tx.update(environmentLeases).set({
            metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify(retentionPatch)}::jsonb`,
          })
            .where(and(eq(environmentLeases.id, remoteTarget.leaseId!), eq(environmentLeases.companyId, input.execution.binding.companyId),
              eq(environmentLeases.providerLeaseId, description.taskId))).returning({ id: environmentLeases.id });
          if (saved.length !== 1) throw new Error("Plugin Runner physical task changed");
          // Closing an adopted predecessor session (e.g. remoteWarmRecovery with reuseProcess=false)
          // must also persist retention and identity proof on the predecessor run's lease for this task.
          if (typeof state.runId === "string" && state.runId !== input.execution.binding.runId && !input.remoteWarmRecovery?.portableSourceTaskId) {
            await tx.update(environmentLeases).set({
              metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify(retentionPatch)}::jsonb`,
            }).where(and(
              eq(environmentLeases.companyId, input.execution.binding.companyId),
              eq(environmentLeases.heartbeatRunId, state.runId),
              eq(environmentLeases.providerLeaseId, description.taskId),
              ne(environmentLeases.id, remoteTarget.leaseId!),
              sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null`,
            ));
          }
          // Keep the lease row locked until its local checkpoint has been saved.
          savePluginRunnerCheckpoint(root, state, state);
        });
      }, onDispatched: input.onTaskDispatched,
      mapReattachmentError: error => withRemoteRunnerTurnProof(error, root),
    };
    if (input.remoteWarmRecovery?.releasedSource && description.releaseResumeVersion !== 1) throw new Error("Plugin Runner release/resume unavailable");
    if (input.execution.session.lifecyclePolicy.mode === "warm" && (!credentials.accountIdentity || description.warmTaskVersion !== 1)) throw new Error("Plugin warm task capability or account unavailable");
    const owner = retainedOwner ?? createPluginRunnerTaskOwner(ownerInput);
    if (retainedOwner) retainedOwner.rebind(ownerInput);
    input.onPluginTaskOwner?.(owner);
    const pluginTaskCredentialKey = computeWarmPluginCredentialKey({
      providerKind: provider.kind,
      providerAgent: provider.kind === "acpx" ? provider.agent : undefined,
      taskId: description.taskId,
      leaseId: remoteTarget.leaseId,
      managedAiCredentialIdentity: input.managedAiCredentialIdentity,
      managedAiAccountIdentity: input.managedAiAccountIdentity,
      managedAiCredentialHome: input.managedAiCredentialHome,
      hasWriteback: Boolean(input.managedAiCredentialWriteback),
      hasGoogleWriteback: Boolean(input.managedAiCredentialWriteback?.google),
      projectIds: remoteTarget.runnerTaskProjectIds ?? [],
      configuredEnvironment: taskConfiguredEnvironment,
      geminiApiKeyPresent: provider.kind === "acpx" && provider.agent === "antigravity"
        ? Boolean(input.runnerEnvironment?.GEMINI_API_KEY?.trim())
        : false,
      openRouterProxyDigest:
        provider.kind === "opencode" &&
        (input.runnerEnvironment?.PAPERCLIP_AI_PROXY_BASE_URL?.trim() ||
          input.runnerEnvironment?.PAPERCLIP_AI_PROXY_TOKEN?.trim() ||
          input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_URL?.trim() ||
          input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_TOKEN?.trim())
          ? nativeSha256({
              url:
                input.runnerEnvironment?.PAPERCLIP_AI_PROXY_BASE_URL ??
                input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_URL ??
                "",
              token:
                input.runnerEnvironment?.PAPERCLIP_AI_PROXY_TOKEN ??
                input.runnerEnvironment?.PAPERCLIP_OPENROUTER_PROXY_TOKEN ??
                "",
            })
          : null,
      lifecycleMode: input.execution.session.lifecyclePolicy.mode,
    });
    return {
      provider,
      description,
      prior,
      adoptionIdentity,
      adopting,
      owner,
      ownerInput,
      pluginTaskCredentialKey,
      pluginTaskLiveWriteback: credentials.writeback?.mode === "live",
    };
  }
  if (pluginTask && remoteTarget?.transport === "sandbox" && input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8") {
    let pluginTaskState = await timeController("plugin_task_owner", async () => {
      try {
        return await (pluginTaskOwner ??= preparePluginTaskOwner({
          description: pluginTaskDescriptionPromise,
          ...(pluginTaskResumeFromPromise ? { resumeFrom: pluginTaskResumeFromPromise } : {}),
          resumedStopApplied: Boolean(shouldPrefetchPluginTaskDescription && needsResumedStopBeforeDescribe && !nativeReview),
        }));
      } catch (error) {
        await drainPluginTaskPrefetch();
        throw error;
      }
    });
    const pluginWorkspaceBindings: WarmAttachReusableState["pluginWorkspaceBindings"] = {};
    const applyPluginTaskWorkspaceBindings = ({ description, owner }: typeof pluginTaskState) => {
      const canRead = description.workspaceFileReadVersion === 1;
      // Replace all bindings, including capabilities the replacement task no longer offers.
      pluginWorkspaceBindings.readRemoteApiFile = canRead ? owner.readWorkspaceFile : undefined;
      pluginWorkspaceBindings.readRemoteTaskFile = canRead
        ? file => owner.readWorkspaceFile(file.contentRef, file.byteSize) : undefined;
      pluginWorkspaceBindings.extractRemoteGitPatch = canRead ? createPluginGitPatchExtractor(owner.readWorkspaceFile) : undefined;
      pluginWorkspaceBindings.installRemoteArtifact = description.workspaceFileWriteVersion === 1
        ? createPluginArtifactInstaller(owner.writeWorkspaceFile) : undefined;
      Object.assign(authority.binding, pluginWorkspaceBindings);
    };
    applyPluginTaskWorkspaceBindings(pluginTaskState);
    dynamicTools = await prepareTools("tool_selection", selectTools);
    const executeTool = (call: Parameters<SessionAuthorityEpoch["execute"]>[0]) => {
      const current = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (!current) throw new Error("native_session_tool_authority_unavailable");
      return current.execute(call);
    };
    let attachedPluginTaskLease: AttachedPluginTaskLeaseBinding | null = remoteTarget.leaseId
      ? {
          db: input.db,
          companyId: input.execution.binding.companyId,
          leaseId: remoteTarget.leaseId,
          runId: input.execution.binding.runId,
          taskId: pluginTaskState.description.taskId,
          syncOnControlPlaneAttach: Boolean(input.remoteWarmRecovery),
        }
      : null;
    const syncAttachedLeaseIdentity = async (
      identity: Record<string, unknown> | undefined,
    ) => {
      if (!attachedPluginTaskLease?.syncOnControlPlaneAttach || !identity) return;
      await syncAttachedPluginTaskLeaseIdentity(
        attachedPluginTaskLease.db,
        attachedPluginTaskLease,
        identity,
      );
    };
    const buildBackend = () => {
      const { provider, description, prior, adoptionIdentity, adopting, owner } = pluginTaskState;
      return createNativeSessionBackend(input.execution, {
        retainedSystemInstructions,
        // The plugin resolves the VM directory while preparing the launch. Core keeps
        // its host environment out of the plugin and records the prepared directory.
        runnerInstanceId: prior?.runnerInstanceId ?? effectiveRunnerInstanceId, environment: {},
        workingDirectoryAuthority: "runner_prepared_launch", dynamicTools, dynamicToolHandler: executeTool,
        completionFeedback: async result => {
          const current = sessionToolAuthorityEpochs.get(sessionScopeId);
          if (!current) throw new Error("native_session_tool_authority_unavailable");
          await current.definitions();
          return nativeCompletionFeedback(input.db, current.runId, result);
        },
        codexTransportFactory: recovery => createRunnerdCodexTransport({ provider: provider.kind, stateDirectory: root,
          ...accountingTransportOptions,
          ...(input.recoveryPurpose === "stop_cleanup" ? { recoveryPurpose: "stop_cleanup" as const } : {}),
          measureOperation: measureAttachOperation,
          recordTimingReceipt: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? recordRunnerTimingReceipt : undefined,
          ...owner.driver, get authorityRunId() { return owner.driver.authorityRunId; }, runnerArtifact: input.controllerPersistence?.runnerArtifact ?? description.runner,
          ...(input.execution.session.lifecyclePolicy.mode === "warm" && owner.driver.prepareLaunch ? {
            prepareLaunch: async (requirements, recoveryLaunch) => {
              const prepared = await owner.driver.prepareLaunch!(requirements, recoveryLaunch);
              await syncAttachedLeaseIdentity(requirements.identity as unknown as Record<string, unknown>);
              return prepared;
            },
          } : {}),
          onCredentialsUpdated: event => owner.credentialsUpdated(event),
          controlPlaneRegistration: (input.controllerPersistence || (input.execution.session.lifecyclePolicy.mode === "warm" && !owner.driver.prepareLaunch)) && owner.driver.controlPlaneRegistration ? async (authority, identity, signal) => {
            if (input.controllerPersistence) {
              await nativeRunnerCheckpointRegistration({
                ...nativeRunnerCheckpointPersistence(input.db, input.controllerPersistence.bootId,
                () => {
                  const current = sessionToolAuthorityEpochs.get(sessionScopeId);
                  if (!current) throw new Error("native_session_tool_authority_unavailable");
                  return current.runId;
                }, detachNativeSessionsForRestart),
              binding: input.execution.binding,
            })(authority, identity);
            }
            const registration = await owner.driver.controlPlaneRegistration!(authority, identity, signal);
            if (!owner.driver.prepareLaunch) {
              try {
                await syncAttachedLeaseIdentity(identity as Record<string, unknown> | undefined);
              } catch (error) {
                try {
                  await (registration as { release?: () => Promise<void> | void } | undefined)?.release?.();
                } catch {
                  // Preserve the lease-sync error so the caller sees the ownership failure.
                }
                throw error;
              }
            }
            return registration;
          } : owner.driver.controlPlaneRegistration,
          recoverSemanticToolInput: input.controllerPersistence
            ? createSessionSemanticToolInputRecovery({
                sessionScopeId,
                authorityEpoch,
                remoteWarmRecoveryIdentity: input.remoteWarmRecovery?.identity,
              })
            : undefined,
          ...(provider.kind === "codex" ? { disableCodexWebSearch: "webSearch" in provider && provider.webSearch === "disabled" } : {}),
          ...(provider.kind === "acpx" ? { acpxAgent: provider.agent,
            acpxCandidateProfile: provider.agent === "pi" ? undefined : resolveAcpxQualification(provider, process.env),
            acpxPermissionMode: provider.permissionMode, acpxMode: provider.mode, piThinkingLevel: provider.piThinkingLevel,
            claudeEffort: "claudeEffort" in provider ? provider.claudeEffort : undefined,
            grokEffort: "grokEffort" in provider ? provider.grokEffort : undefined,
            grokDisableWebSearch: "grokDisableWebSearch" in provider ? provider.grokDisableWebSearch : undefined,
            acpxPermissionModePinned: true } : {}),
          ...(nativeProviderStartedTurns(provider) ? { providerStartedTurns: true } : {}),
          ...(provider.kind === "opencode" ? { opencodePermissionMode: provider.permissionMode } : {}),
          runnerReconnectGraceMs: REMOTE_RUNNER_RECONNECT_GRACE_MS, runnerProcessReconnectGraceMs: null,
          lifecyclePolicy: input.execution.session.lifecyclePolicy,
          runtimeContext: "runtimeContext" in input.execution ? input.execution.runtimeContext : null,
          externallySandboxed: true, baseInstructions: recovery?.baseInstructions,
          resumeDynamicTools: dynamicTools, resumeCompletionContract: { revision: input.execution.completionContract.contract.revision,
            criterionIds: input.execution.completionContract.contract.criteria.map(criterion => criterion.id) },
          resumeActiveTurnId: recovery?.persistedSession?.activeTurnId ?? null, resumeProviderSession: recovery?.persistedSession,
          prpIdentity: adoptionIdentity ?? { runnerInstanceId: prior?.runnerInstanceId ?? effectiveRunnerInstanceId,
            environmentLeaseId: prior?.environmentLeaseId ?? effectiveEnvironmentLeaseId,
            runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
            turnId: adopting ? prior!.turnId : `turn-${input.execution.binding.runId}`,
            itemId: adopting ? prior!.itemId : `item-${input.execution.binding.runId}` },
        }).transport,
      });
    };
    let backend = buildBackend();
    input.executionContext?.signal.throwIfAborted();
    sessionToolAuthorityEpochs.get(sessionScopeId)?.revoke();
    sessionToolAuthorityEpochs.set(sessionScopeId, authorityEpoch);
    const pluginWarmAttachState: WarmAttachReusableState = {
      assignedMcpKey,
      assignedMcpTokenDigest,
      assignedMcpHandle,
      descriptor: () => backend.descriptor(),
      providerKind: input.execution.provider.kind,
      providerAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
      targetKind: target.kind,
      usesPluginTask: true,
      pluginTaskId: pluginTaskState.description.taskId,
      pluginTaskLeaseId: remoteTarget.leaseId ?? null,
      setAttachedPluginTaskLease: next => { attachedPluginTaskLease = next; },
      pluginTaskDescription: pluginTaskState.description,
      pluginTaskOwner: pluginTaskState.owner,
      pluginTaskCredentialKey: pluginTaskState.pluginTaskCredentialKey,
      pluginTaskOwnerInputBase: pluginTaskState.ownerInput,
      pluginTaskLiveWriteback: pluginTaskState.pluginTaskLiveWriteback,
      pluginWorkspaceBindings,
      installableRoutinesEnabled: input.installableRoutinesEnabled === true,
      codeModeEnabled: input.codeModeEnabled === true,
      interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
      isNativeReview: Boolean(nativeReview),
      isReleased: () => assignedMcpHandle.isClosed(),
      claim: () => assignedMcpHandle.claimForWarmSession(),
      release: () => assignedMcpHandle.releaseWarmSession(),
    };
    let submittedBootstrapRetired = false;
    return { ...backend, descriptor: () => backend.descriptor(),
      openSession: session => openWithCatalog(session, backend, async () => {
        if (submittedBootstrapRetired) {
          submittedBootstrapRetired = false;
          pluginTaskOwner = undefined;
          pluginTaskState = await timeController("plugin_task_owner", () => preparePluginTaskOwner({ afterRejectedBootstrap: true }));
          applyPluginTaskWorkspaceBindings(pluginTaskState);
          pluginWarmAttachState.pluginTaskId = pluginTaskState.description.taskId;
          pluginWarmAttachState.pluginTaskDescription = pluginTaskState.description;
          pluginWarmAttachState.pluginTaskOwner = pluginTaskState.owner;
          pluginWarmAttachState.pluginTaskOwnerInputBase = pluginTaskState.ownerInput;
          pluginWarmAttachState.pluginTaskCredentialKey = pluginTaskState.pluginTaskCredentialKey;
          pluginWarmAttachState.pluginTaskLiveWriteback = pluginTaskState.pluginTaskLiveWriteback;
        }
        dynamicTools = await authorityEpoch.definitions();
        return backend = buildBackend();
      }, async () => {
        if (!pluginTaskState.owner.isRetired() && !await pluginTaskState.owner.retireSupersededTask()) {
          throw new Error("Plugin Runner termination is unconfirmed; reconcile the saved task");
        }
        archiveRunnerdStateKeepingBackup(root);
        submittedBootstrapRetired = true;
      }),
      recoverSession: (snapshot, options) => backend.recoverSession!(snapshot, options),
      bindManagedSession: (session, options) => {
        if (!options?.releaseResumeOnly || pluginTaskState.description.releaseResumeVersion === 1) {
          pluginTaskSessionOwners.set(session, pluginTaskState.owner);
        }
        return session;
      },
      warmAttachState: pluginWarmAttachState };
  }
  if (input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
    if (target.kind === "remote" && input.dotWorkspaceRoot) throw new Error("dot_remote_workspace_access_unavailable");
    const externalExecution = input.execution;
    const identity = { runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
      runId: externalExecution.binding.runId, normalizedSessionId: nativeSessionKey(externalExecution),
      turnId: `turn-${externalExecution.binding.runId}`, itemId: `item-${externalExecution.binding.runId}` };
    let pluginOwner: ReturnType<typeof createPluginRunnerTaskOwner> | undefined;
    let pluginOptions: Partial<NonNullable<NonNullable<Parameters<typeof createNativeSessionBackend>[1]>["dotRunnerOptions"]>> | undefined;
    if (pluginTask && remoteTarget?.transport === "sandbox") {
      const description = environmentTaskResultSchema.parse(await pluginTask({ kind: "describe" }));
      if (description.kind !== "description" || description.externalProviderBridgeVersion !== 1
        || description.launchPreparationVersion !== 1 || description.projectAuthCheckVersion !== 1
        || !remoteTarget.leaseId || description.taskId !== remoteTarget.sandboxLeaseAcquisition?.providerLeaseId
        || remoteTarget.runnerTaskProjectIds?.length) throw new Error("Plugin environment does not support a controller-only external Runner");
      const recovering = input.restartRecovery?.kind === "reattach_remote_runner";
      if (recovering) await assertPluginTaskReattachmentBinding(input, remoteTarget, durableBinding ? durableIdentity : null);
      else if (remoteTarget.sandboxLeaseAcquisition.outcome === "resumed") throw new Error("External Runner requires a new task lease");
      const owner = pluginOwner = createPluginRunnerTaskOwner({
        taskId: description.taskId, task: pluginTask, projectIds: [], harness: externalExecution.provider.kind,
        executionContext: input.executionContext?.pluginSupported ? input.executionContext : undefined,
        projectAuthCheckVersion: description.projectAuthCheckVersion, launchDigestVersion: description.launchDigestVersion,
        authorityRunId: identity.runId, onDispatched: input.onTaskDispatched,
        ...(recovering ? { adoptIdentity: identity } : {}),
      });
      input.onPluginTaskOwner?.(owner);
      if (!recovering) {
        const requirements = {
          schema: "paperclip.runner.launch-requirements.v1" as const, identity, provider: externalExecution.provider.kind,
          model: null, instructions: "", runtimeContext: null, settings: {}, approvalPolicy: "never" as const,
          readOnly: true, preparedConversation: false, includeCollaborationModeInstructions: false,
        };
        validatePreparedRunnerLaunch(requirements, await owner.driver.prepareLaunch!(requirements));
      }
      let firstCheckpointRead = true;
      pluginOptions = {
        runnerArtifact: input.controllerPersistence?.runnerArtifact ?? description.runner,
        runnerProcessLauncher: owner.driver.runnerProcessLauncher,
        adoptExistingRunner: owner.driver.adoptExistingRunner,
        runnerReconnectGraceMs: REMOTE_RUNNER_RECONNECT_GRACE_MS,
        readProviderState: async () => {
          // A fresh controller reads before run.prepare creates its provider
          // checkpoint. Every subsequent read must come from the owned task.
          if (!recovering && firstCheckpointRead) {
            firstCheckpointRead = false;
            return null;
          }
          const state = environmentTaskResultSchema.parse(await pluginTask({
            kind: "read_external_provider_state", identity,
          }, { expectedTaskId: description.taskId }));
          if (state.kind !== "state" || state.taskId !== description.taskId) throw new Error("External Runner checkpoint unavailable");
          return state.state;
        },
        controlPlaneRegistration: async (authority, attachmentIdentity, signal) => {
          if (input.controllerPersistence) {
            await nativeRunnerCheckpointRegistration({
              ...nativeRunnerCheckpointPersistence(input.db, input.controllerPersistence.bootId, identity.runId, detachNativeSessionsForRestart),
              binding: externalExecution.binding,
            })(authority, attachmentIdentity);
          }
          return owner.driver.controlPlaneRegistration!(authority, attachmentIdentity, signal);
        },
      };
    }
    const remoteDot = target.kind === "remote" && !pluginOptions
      ? await prepareRemoteExternalRunner({ input, target, runner: remoteCommandRunner!, root,
          identity })
      : null;
    const recoveredProcess = input.restartRecovery?.kind === "reattach_existing_runner" ? input.restartRecovery.process : null;
    const externalOptions = {
        stateDirectory: root, runnerBinary: remoteDot?.runnerBinary ?? resolvePaperclipRunnerBinary(),
        runnerArtifact: input.controllerPersistence?.runnerArtifact,
        runnerReconnectGraceMs: remoteDot ? REMOTE_RUNNER_RECONNECT_GRACE_MS : undefined,
        recoverSemanticToolInput: (call: { operationId: string; callId: string; input: unknown; admission: SemanticInputAdmission }) =>
          authorityEpoch.recover({ tool: call.operationId, callId: call.callId, arguments: call.input }, call.admission),
        ...(remoteDot ?? {}),
        identity,
        controlPlaneRegistration: remoteDot?.controlPlaneRegistration ?? createNativeRunnerExecutionDriver({
          target, binding: input.execution.binding, trace: input.trace, onLog: input.onLog,
        }).controlPlaneRegistration,
        adoptExistingRunner: remoteDot?.adoptExistingRunner ?? (recoveredProcess ? { ...recoveredProcess,
          isAlive: () => recoveryProcessMayBeAlive(recoveredProcess),
          signal: (signal: NodeJS.Signals = "SIGTERM") => signalVerifiedRecoveryProcess(recoveredProcess, signal) } : undefined),
        ...pluginOptions,
    };
    const backendOptions = {
      onSpawn: input.onSpawn, dynamicTools,
      dynamicToolHandler: async (call: Parameters<SessionAuthorityEpoch["execute"]>[0]) => {
        await assertExternalNativeRunAuthority(input.db, externalExecution); return authorityEpoch.execute(call);
      },
      completionFeedback: async (result: PrpStructuredRunResult) => {
        await assertExternalNativeRunAuthority(input.db, externalExecution); await timeController("tool_authority", () => authorityEpoch.definitions());
        return nativeCompletionFeedback(input.db, externalExecution.binding.runId, result);
      },
    };
    const backend = externalExecution.schema === "paperclip.native-execution-input.v8"
      ? createNativeSessionBackend(externalExecution, { ...backendOptions, museRunnerOptions: { ...externalOptions, port: museRunnerBroker(input.db).port(externalExecution) } })
      : createNativeSessionBackend(externalExecution, { ...backendOptions, dotRunnerOptions: { ...externalOptions, port: dotRunnerBroker(input.db).port(externalExecution) } });
    const prior = sessionToolAuthorityEpochs.get(sessionScopeId); if (prior) prior.revoke();
    sessionToolAuthorityEpochs.set(sessionScopeId, authorityEpoch);
    return { ...backend, descriptor: () => backend.descriptor(), openSession: input => backend.openSession(input),
      recoverSession: (snapshot, options) => backend.recoverSession!(snapshot, options),
      bindManagedSession: session => {
        if (pluginOwner) pluginTaskSessionOwners.set(session, pluginOwner);
        return session;
      } };
  }
  if (remoteTarget && input.controllerPersistence && durableNativeHarnessStorage()) {
    sessionHarnessBackupOwners.set(authorityEpoch, await nativeHarnessBackupOwner(input.db, {
      ...input.execution.binding, bootId: input.controllerPersistence.bootId,
    }));
  }
  const remoteRuntimeRoot = remoteTarget
    ? posix.join(
        remoteTarget.remoteCwd,
        ".paperclip-runtime",
        "paperclip-runner",
      )
    : null;
  const requiresRemoteProviderPack =
    remoteTarget !== null &&
    (input.execution.provider.kind === "opencode" ||
      input.execution.provider.kind === "acpx");
  const artifactStorage = remoteTarget?.transport === "sandbox" && input.controllerPersistence
    && input.execution.provider.kind === "opencode" ? durableNativeHarnessStorage() : null;
  const providerArtifactsSignal = (stop?: AbortSignal) => {
    const signals = [input.executionContext?.signal, stop].filter((signal): signal is AbortSignal => signal !== undefined);
    return signals.length ? AbortSignal.any(signals) : new AbortController().signal;
  };
  const liveProviderRecovery = input.restartRecovery?.kind === "reattach_remote_runner" || input.remoteWarmRecovery !== undefined;
  const artifactBackup = artifactStorage ? await verifyNativeHarnessBackupStreamed({ root, execution: input.execution,
    runnerInstanceId: input.runnerInstanceId }) : null;
  let providerArtifacts = artifactStorage ? artifactBackup?.manifest.providerArtifacts
    ?? input.providerPackAdmissionSource?.artifacts as NativeProviderArtifactReceipt | undefined : undefined;
  if (artifactStorage && !providerArtifacts && durableBinding !== null && !liveProviderRecovery
      && durableIdentityMatchesSession(durableIdentity, input.execution)) {
    providerArtifacts = await recordedSessionProviderArtifacts(input.db, input.execution, durableIdentity.runId);
  }
  let legacyProviderContinuity = durableBinding !== null && !providerArtifacts;
  if (providerArtifacts && artifactStorage && !liveProviderRecovery) await restoreNativeProviderArtifacts({ db: input.db, storage: artifactStorage,
    companyId: input.execution.binding.companyId, receipt: providerArtifacts,
    targetRoot: artifactBackup ? join(artifactBackup.root, "provider-artifacts") : join(root, "provider-artifacts"),
    signal: providerArtifactsSignal() });
  const restoredArtifactDirectory = artifactBackup ? join(artifactBackup.root, "provider-artifacts") : join(root, "provider-artifacts");
  let openCodeLaunchArtifacts: OpenCodeLaunchArtifacts | undefined;
  const remoteOpenCodeArtifacts = remoteTarget?.transport === "ssh" && input.execution.provider.kind === "opencode" && !adoptingPersistedRemoteRunner
    ? await timeController("companion_selection", () => resolveRemoteOpenCodeArtifacts({
      runner: remoteCommandRunner!, remoteCwd: remoteTarget.remoteCwd,
      configuredProviderPack: input.runnerRemoteProviderPackPath, configuredRunner: input.runnerRemoteBinaryPath,
      runtimeRoot: process.env.PAPERCLIP_RUNNER_REMOTE_RUNTIMES_PATH,
    })) : null;
  const remoteOpenCodeManifest = remoteOpenCodeArtifacts
    ? await verifyRemoteProviderPackManifest(remoteOpenCodeArtifacts.providerPack) : null;
  const remoteClaude = remoteTarget !== null && input.execution.provider.kind === "acpx" && input.execution.provider.agent === "claude";
  const remoteClaudeRunnerBinary = remoteClaude && !adoptingPersistedRemoteRunner
    ? await resolveRemotePaperclipRunnerBinary({ runner: remoteCommandRunner!, remoteCwd: remoteTarget!.remoteCwd, configuredPath: input.runnerRemoteBinaryPath })
    : null;
  const remoteClaudeTarget = remoteClaudeRunnerBinary ? await binaryTargetFromHeader(remoteClaudeRunnerBinary, runnerBinaryTarget) : null;
  const useBundledClaudePack = remoteClaude && !adoptingPersistedRemoteRunner && !input.runnerRemoteProviderPackPath?.trim();
  if (useBundledClaudePack && remoteClaudeTarget !== "linux-x64" && remoteClaudeTarget !== "linux-arm64") {
    throw new Error("runner_remote_provider_artifact_incompatible: Claude remote provider packs require a qualified Linux target");
  }
  const bundledClaudeManifest = useBundledClaudePack && (remoteClaudeTarget === "linux-x64" || remoteClaudeTarget === "linux-arm64")
    ? bundledRemoteProviderPackManifestPath(undefined, remoteClaudeTarget) : null;
  const bundledClaudeRoot = bundledClaudeManifest && existsSync(join(dirname(bundledClaudeManifest), "node_modules"))
    ? dirname(bundledClaudeManifest) : null;
  // Pi's explicit operator import supplies the target-platform authority. Never
  // substitute a Mac controller daemon or trust an image's self-reported hashes.
  // Existing explicit overrides and every other provider keep their old path.
  const remotePiCompanion = adoptingPersistedRemoteRunner ? null : await timeController("companion_selection", () => selectRemotePiCompanion({
    provider: input.execution.provider, remote: remoteTarget !== null,
    binaryOverride: input.runnerRemoteBinaryPath, packOverride: input.runnerRemoteProviderPackPath,
    workspaceRoot: input.execution.workspace.cwd!,
  }));
  const configuredProviderPackRoot =
    remoteOpenCodeArtifacts?.providerPack || input.runnerRemoteProviderPackPath?.trim() || remotePiCompanion?.providerPack || bundledClaudeRoot || null;
  const useBundledRemoteImageAssets =
    (requiresRemoteProviderPack && !configuredProviderPackRoot &&
      (input.execution.provider.kind === "opencode" || remoteClaude)) ||
    shouldUseBundledAcpxImageAssets({
      requiresRemoteProviderPack, configuredProviderPackRoot,
      provider: input.execution.provider,
    });
  const stagedRemoteProviderPackRoot = remoteRuntimeRoot
    ? posix.join(remoteRuntimeRoot, "provider-pack")
    : null;
  let activeRemoteProviderPackRoot: string | null = null;
  const remoteBinary = remoteRuntimeRoot
    ? posix.join(remoteRuntimeRoot, "bin", "paperclip-runnerd")
    : null;
  let currentProviderPackManifest: RemoteProviderPackManifest | undefined;
  const resolveCurrentProviderPackManifest = () => {
    if (currentProviderPackManifest) return currentProviderPackManifest;
    currentProviderPackManifest = (() => {
      if (useBundledRemoteImageAssets) {
        return bundledClaudeManifest && (remoteClaudeTarget === "linux-x64" || remoteClaudeTarget === "linux-arm64")
          ? readBundledRemoteProviderPackManifest(bundledClaudeManifest, remoteClaudeTarget)
          : readBundledRemoteProviderPackManifest();
      }
      return remoteOpenCodeManifest ?? resolveRemoteProviderPackSource(configuredProviderPackRoot).manifest;
    })();
    return currentProviderPackManifest;
  };
  // Ordinary per-turn OpenCode continuation restores the same durable provider
  // state even when no daemon survived. Its launch profile binds the admitted
  // artifact bytes and paths just as a live reattachment does.
  const reattachProviderPack = input.restartRecovery?.kind === "reattach_remote_runner" || input.remoteWarmRecovery !== undefined;
  let retainProviderPack = reattachProviderPack || input.execution.provider.kind === "opencode" && durableBinding !== null;
  if (requiresRemoteProviderPack && !retainProviderPack) resolveCurrentProviderPackManifest();
  // The transport hashes runnerBinary on the controller before an external
  // launcher starts runnerd. Keep that artifact identity in the controller's
  // filesystem; the remote launcher separately owns the sandbox command path.
  // When an explicit remote artifact is configured, prepareRemoteRunner stages
  // these exact bytes at remoteBinary before launch.
  const controllerRunnerBinary = adoptingPersistedRemoteRunner
    ? input.runnerRemoteBinaryPath?.trim() || await resolvePaperclipRunnerBinaryAsync()
    : targetMatchedCodexArtifact
    ? (settledRemoteCodexBinaryPromise
      ? await settledRemoteCodexBinaryPromise.then((res) => {
          if (res.status === "rejected") throw res.reason;
          return res.value;
        })
      : await timeController("runner_binary", () => resolveRemotePaperclipRunnerBinary({ runner: remoteCommandRunner!, remoteCwd: remoteTarget.remoteCwd, configuredPath: input.runnerRemoteBinaryPath })))
    : remoteTarget
    ? remoteOpenCodeArtifacts?.runnerBinary || remoteClaudeRunnerBinary || input.runnerRemoteBinaryPath?.trim() || remotePiCompanion?.runnerBinary || (useBundledRemoteImageAssets ? await verifiedBundledRemoteRunnerBinary() : await resolvePaperclipRunnerBinaryAsync())
    : await resolvePaperclipRunnerBinaryAsync();
  let providerPackAuthorityFromFallback = false;
  const providerPackAuthorityBinding = () => ({
    companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
    workspaceId: providerPackWorkspaceId(input.execution.binding.executionWorkspaceId, input.execution.binding.runId, effectiveEnvironmentLeaseId), sessionId: nativeSessionKey(input.execution),
    runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
    remoteCwd: remoteTarget!.remoteCwd, providerDigest: nativeSha256(input.execution.provider),
  });
  const selectProviderPackAuthority = (reattach: boolean) => {
    providerPackAuthorityFromFallback = false;
    return requiresRemoteProviderPack ? resolveRemoteProviderPackAuthority({
      stateDirectory: root,
      binding: providerPackAuthorityBinding(),
      reattach,
      retainProviderPack: !providerArtifacts && (reattach || retainProviderPack),
      runnerArtifact: () => readRunnerdArtifactBinding(controllerRunnerBinary),
      current: () => {
        if (providerArtifacts?.manifest) return providerArtifacts.manifest as RemoteProviderPackManifest;
        providerPackAuthorityFromFallback = true;
        return resolveCurrentProviderPackManifest();
      },
    }) : null;
  };
  let providerPackAuthority = adoptingPersistedRemoteRunner ? null : selectProviderPackAuthority(reattachProviderPack);
  let expectedProviderPackManifest: RemoteProviderPackManifest | null = providerPackAuthority?.manifest
    ?? providerArtifacts?.manifest as RemoteProviderPackManifest ?? null;
  let providerPackVerified = false;
  // Set when a persisted-runner reattachment finds that runner settled and
  // exited. The transport then relaunches it from durable state, which needs
  // the admitted provider pack's launch inputs that adoption does not.
  let relaunchesSettledRemoteRunner = false;
  let replacesUnansweredLiveRunner = false;
  const explicitRemoteCodex = input.runnerRemoteCodexPath?.trim() || null;
  const remoteCodexNpmSpec = input.runnerRemoteCodexNpmSpec?.trim() || null;
  if (explicitRemoteCodex && remoteCodexNpmSpec) {
    throw new Error("runner_remote_codex_source_conflict");
  }
  const remoteCodexBinary =
    remoteRuntimeRoot && input.execution.provider.kind === "codex"
      ? remoteCodexNpmSpec
        ? posix.join(
            remoteRuntimeRoot,
            "harnesses",
            "codex",
            "node_modules",
            ".bin",
            "codex",
          )
        : posix.join(remoteRuntimeRoot, "bin", "codex")
      : null;
  const remoteSessionDigest = createHash("sha256")
    .update(nativeSessionKey(input.execution))
    .digest("hex");
  const remoteSessionRoot = remoteRuntimeRoot
    ? posix.join(remoteRuntimeRoot, "sessions", remoteSessionDigest)
    : null;
  const remoteStateDirectory = remoteSessionRoot
    ? posix.join(remoteSessionRoot, "runner")
    : undefined;
  const remoteRunnerFilesystemRoot = remoteSessionRoot
    ? posix.join(remoteSessionRoot, "filesystem")
    : null;
  const persistenceProfile = resolveNativeHarnessPersistenceProfile(
    input.execution,
  );
  const sandboxLeaseAcquisition =
    remoteTarget?.transport === "sandbox"
      ? (remoteTarget.sandboxLeaseAcquisition ?? null)
      : null;
  const remotePersistencePath = (
    directory: NativeHarnessPersistenceDirectory,
  ): string | null =>
    directory.location === "runner"
      ? (remoteStateDirectory ?? null)
      : remoteRunnerFilesystemRoot
        ? posix.join(remoteRunnerFilesystemRoot, directory.name)
        : null;
  // A reconnect to a live remote Runner stages nothing unless it relaunches, so
  // it does not wait on this server's skill cache before reaching the Runner.
  const runtimeContextSource = "runtimeContext" in input.execution
    ? await prepareRuntimeContextSource(input.db, input.execution.binding, input.execution.runtimeContext,
      { deferUntilStaged: input.restartRecovery?.kind === "reattach_remote_runner" && remoteRunnerFilesystemRoot !== null,
        remoteLaunch: remoteRunnerFilesystemRoot !== null && input.restartRecovery?.kind !== "reattach_remote_runner" })
    : null;
  const sourceRuntimeContext = runtimeContextSource?.described ?? null;
  const remoteRuntimeContext: NativeRuntimeContextSnapshot | null =
    remoteRunnerFilesystemRoot && sourceRuntimeContext
      ? {
          ...sourceRuntimeContext,
          instructions: {
            ...sourceRuntimeContext.instructions,
            bundle: {
              ...sourceRuntimeContext.instructions.bundle,
              rootPath: posix.join(
                remoteRunnerFilesystemRoot,
                "context",
                "instructions",
              ),
            },
          },
          skills: sourceRuntimeContext.skills.map((skill, index) => ({
            ...skill,
            bundle: {
              ...skill.bundle,
              rootPath: posix.join(
                remoteRunnerFilesystemRoot,
                "context",
                "skills",
                `${index}-${skill.bundle.digest.slice(0, 12)}`,
              ),
            },
          })),
        }
      : sourceRuntimeContext;
  let remotePrepared = false;
  let remoteHarnessStatePrepared = false;
  // Set when this invocation's authority rotation moved the live Runner state
  // into its epoch archive. Later host preparation validates that snapshot
  // instead of requiring, or re-staging, the retired live state.
  let archivedRotationRunnerStatePath: string | null = null;
  let selectedRemoteMode: RemoteRunnerTransportMode | null = null;
  let remoteCaBundleMapping: { sourcePath: string; targetPath: string } | null =
    null;
  let resolveRemoteRunnerProcessSpawned: (() => void) | null = null;
  const remoteRunnerProcessSpawned = remoteTarget
    ? new Promise<void>((resolveSpawned) => {
        resolveRemoteRunnerProcessSpawned = resolveSpawned;
      })
    : Promise.resolve();

  const packProvider = toPackProvider(input.execution.provider);
  const verifyRemoteProviderPack = async (packRoot: string) => {
    if (providerPackVerified && packRoot === activeRemoteProviderPackRoot) return;
    if (!remoteTarget || !remoteCommandRunner || !expectedProviderPackManifest)
      return;
    const seal = remoteProviderPackSeal(remoteTarget);
    await verifyRemoteProviderPackIdentity({ runner: remoteCommandRunner,
      cwd: remoteTarget.remoteCwd, packRoot, manifest: expectedProviderPackManifest,
      ...(packProvider ? { provider: packProvider } : {}), ...(seal ? { seal } : {}) });
    providerPackVerified = true;
  };

  const remoteNativeArtifacts = remoteTarget && remoteCommandRunner && remoteBinary && remoteRuntimeRoot
    ? createRemoteNativeArtifactPreparation({
        target: remoteTarget, runner: remoteCommandRunner, remoteBinary, controllerRunnerBinary,
        remoteRuntimeRoot, remoteCodexBinary, runnerRemoteBinaryPath: input.runnerRemoteBinaryPath,
        runnerRemoteCodexPath: input.runnerRemoteCodexPath, runnerRemoteCodexNpmSpec: input.runnerRemoteCodexNpmSpec,
        model: input.execution.provider.kind === "codex" ? input.execution.provider.model : null,
        reuseRetainedRunner: sandboxLeaseAcquisition?.outcome === "resumed", targetPlatformArtifactVerified: remoteOpenCodeArtifacts !== null || remotePiCompanion !== null || useBundledRemoteImageAssets || targetMatchedCodexArtifact || remoteClaude,
        trace: input.trace, onLog: input.onLog,
        providerPackRoots: requiresRemoteProviderPack && stagedRemoteProviderPackRoot
          ? [stagedRemoteProviderPackRoot, "/opt/paperclip-runner/provider-pack"] : undefined,
      })
    : null;
  const verifyRemoteRunner = async (mode: RemoteRunnerTransportMode, executable?: string | null) => {
    if (remoteNativeArtifacts) await remoteNativeArtifacts.verifyRemoteRunner(mode, executable ?? undefined);
  };
  const verifyRemoteCodex = async () => { await remoteNativeArtifacts?.verifyRemoteCodex(); };

  // A custom operator-selected pack is an explicit runtime selection. The
  // standard app-image path is the default transport source, not an upgrade request.
  const explicitProviderPackSelection = Boolean(input.runnerRemoteProviderPackPath?.trim()
    && input.runnerRemoteProviderPackPath.trim() !== "/opt/paperclip-runner/provider-pack");
  const loadAdmittedProviderPackReceipt = async (): Promise<AdmittedProviderPackReceipt | undefined> => {
    if (!retainProviderPack || !providerPackAuthorityFromFallback || explicitProviderPackSelection) return undefined;
    const candidateRunIds = [...new Set([
      ...(input.remoteWarmRecovery ? [input.remoteWarmRecovery.identity.runId] : []),
      ...(input.providerPackAdmissionSource ? [input.providerPackAdmissionSource.runId] : []),
      durableIdentity?.runId,
      input.execution.binding.runId,
    ].filter((value): value is string => typeof value === "string" && value.length > 0))];
    const sessionId = nativeSessionKey(input.execution);
    for (const sourceRunId of candidateRunIds) {
      let source: { receipt?: unknown; state?: unknown } | undefined =
        input.providerPackAdmissionSource?.runId === sourceRunId ? input.providerPackAdmissionSource : undefined;
      if (!source && input.db && typeof input.db.select === "function") {
        try {
          source = (await input.db.select({
            receipt: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeProviderPackAdmission'`,
            state: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeProviderPackAdmissionState'`,
          }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, sourceRunId),
            eq(heartbeatRuns.companyId, input.execution.binding.companyId),
            eq(heartbeatRuns.agentId, input.execution.binding.agentId),
            eq(heartbeatRuns.runtimeMode, "native"),
          )).limit(1))[0];
        } catch {
          source = undefined;
        }
      }
      const verified = verifiedProviderPackAdmissionReceipt({
        receipt: source?.receipt,
        state: source?.state,
        companyId: input.execution.binding.companyId,
        agentId: input.execution.binding.agentId,
        runId: sourceRunId,
        sessionId,
        runnerInstanceId: sourceRunId === input.remoteWarmRecovery?.identity.runId
          ? input.remoteWarmRecovery.identity.runnerInstanceId
          : effectiveRunnerInstanceId,
        environmentLeaseId: sourceRunId === input.remoteWarmRecovery?.identity.runId
          ? input.remoteWarmRecovery.identity.environmentLeaseId
          : effectiveEnvironmentLeaseId,
      });
      if (verified) return verified;
    }
    return undefined;
  };
  const useInstalledProviderPack = async (onImmutableRejected?: (error: unknown) => void) => {
    const expected = expectedProviderPackManifest;
    if (!expected || !remoteTarget || !remoteCommandRunner) return false;
    const admittedReceipt = await loadAdmittedProviderPackReceipt();
    for (const installation of remoteNativeArtifacts?.providerPackInventory() ?? []) {
      try {
        const manifest = await measureNativeRunnerSpan(input.trace, "provider_pack.compatibility", () => verifyRemoteProviderPackIdentity({
          runner: remoteCommandRunner, cwd: remoteTarget.remoteCwd, packRoot: installation.root,
          manifest: expected, installation,
          provider: input.execution.provider as { kind: "opencode" } | { kind: "acpx"; agent: string },
          requireExactIdentity: retainProviderPack || explicitProviderPackSelection,
          requireCurrentOpenCodeProxy: !retainProviderPack
            && runnerEnvironment?.PAPERCLIP_OPENCODE_PERFORMANCE_DIAGNOSTICS === "1",
          ...(admittedReceipt ? { admittedReceipt } : {}),
        }), { attributes: { target: installation.root === stagedRemoteProviderPackRoot ? "workspace" : "image" } });
        if (!retainProviderPack) {
          providerPackAuthority!.select(manifest);
        } else if (admittedReceipt && providerPackAuthority && manifest.digest !== providerPackAuthority.manifest.digest) {
          const preservedRunner = providerPackAuthority.runnerArtifact;
          providerPackAuthority = resolveRemoteProviderPackAuthority({
            stateDirectory: root,
            binding: providerPackAuthorityBinding(),
            reattach: false,
            retainProviderPack: false,
            runnerArtifact: () => preservedRunner,
            current: () => manifest,
          });
          providerPackAuthorityFromFallback = false;
        }
        expectedProviderPackManifest = manifest;
        activeRemoteProviderPackRoot = installation.root;
        providerPackVerified = true;
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (installation.immutable) onImmutableRejected?.(error);
      }
    }
    return false;
  };

  const prepareRemoteRunnerAssets = async (
    requiredMode: RemoteRunnerTransportMode,
  ) => {
    if (
      !remoteTarget ||
      !remoteCommandRunner ||
      !remoteBinary ||
      remotePrepared
    )
      return;
    selectedRemoteMode = requiredMode;
    if (input.restartRecovery?.kind === "reattach_remote_runner" || input.remoteWarmRecovery) {
      if (input.controllerPersistence?.runnerArtifact && !relaunchesSettledRemoteRunner) {
        remotePrepared = true;
        return;
      }
      await remoteNativeArtifacts?.verifyRemoteRunner(requiredMode, undefined, true);
      if (artifactStorage && providerArtifacts) {
        providerPackVerified = true;
        remotePrepared = true;
        return;
      }
      if (requiresRemoteProviderPack) {
        let immutableRejection: unknown = null;
        if (await useInstalledProviderPack(error => { immutableRejection ??= error; })) {
          remotePrepared = true;
          return;
        }
        if (stagedRemoteProviderPackRoot) {
          try {
            await verifyRemoteProviderPack(stagedRemoteProviderPackRoot);
          } catch (error) {
            if (immutableRejection && isMissingProviderPackBinaryError(error)) {
              throw immutableRejection;
            }
            throw error;
          }
          activeRemoteProviderPackRoot = stagedRemoteProviderPackRoot;
        } else if (immutableRejection) {
          throw immutableRejection;
        }
      }
      remotePrepared = true;
      return;
    }
    await remoteNativeArtifacts?.prepare(requiredMode);
    if (artifactStorage && providerArtifacts) {
      providerPackVerified = true;
      remotePrepared = true;
      return;
    }
    if (requiresRemoteProviderPack && await useInstalledProviderPack()) {
      remotePrepared = true;
      return;
    }
    if (
      requiresRemoteProviderPack &&
      expectedProviderPackManifest &&
      stagedRemoteProviderPackRoot
    ) {
      const sourceRunId = sessionToolAuthorityEpochs.get(sessionScopeId)?.runId ?? input.execution.binding.runId;
      const startupSignal = nativeSessionStartups.get(sourceRunId)?.providerPackSourceAbort.signal;
      const contextSignal = input.executionContext?.active ? input.executionContext.signal : undefined;
      const sourceSignals = [startupSignal, contextSignal].filter((signal): signal is AbortSignal => !!signal);
      const prepared = await prepareRemoteProviderPackOnTarget({
        target: remoteTarget, runner: remoteCommandRunner, configuredProviderPackRoot,
        manifest: expectedProviderPackManifest, ...(packProvider ? { provider: packProvider } : {}),
        trace: input.trace, onLog: input.onLog,
        signal: sourceSignals.length ? AbortSignal.any(sourceSignals) : undefined,
        acceptProvenanceDifferences: providerPackProvenanceReuseAllowed({ retainProviderPack, explicitProviderPackSelection,
          authoritySelectable: providerPackAuthority !== null }),
      });
      if (prepared.manifest.digest !== expectedProviderPackManifest.digest) {
        providerPackAuthority!.select(prepared.manifest);
        expectedProviderPackManifest = prepared.manifest;
      }
      activeRemoteProviderPackRoot = prepared.root;
      providerPackVerified = true;
    }
    remotePrepared = true;
  };

  const prepareRemoteRunner = async (mode: RemoteRunnerTransportMode) => {
    await prepareRemoteRunnerAssets(mode);
    // A settled Runner relaunched from its durable state replays the run's
    // first launch, whose OpenCode command lives under the admitted artifact
    // root. Rebuild that same root; the pack root would fail the Runner's
    // qualified-profile check.
    const relaunchAdmittedArtifacts = relaunchesSettledRemoteRunner && providerArtifacts !== undefined;
    if (!artifactStorage || openCodeLaunchArtifacts || !remoteCommandRunner || !remoteTarget
      || !expectedProviderPackManifest || (liveProviderRecovery && !relaunchAdmittedArtifacts) || legacyProviderContinuity) return;
    if (!remoteCommandRunner.syncIn || !remoteCommandRunner.syncOut) throw new Error("native_provider_artifacts_bulk_transport_required");
    if (relaunchAdmittedArtifacts && liveProviderRecovery) await restoreNativeProviderArtifacts({ db: input.db, storage: artifactStorage,
      companyId: input.execution.binding.companyId, receipt: providerArtifacts!, targetRoot: restoredArtifactDirectory,
      signal: providerArtifactsSignal() });
    const bootstrap = activeRemoteProviderPackRoot
      ? { root: activeRemoteProviderPackRoot, manifest: expectedProviderPackManifest }
      : remoteNativeArtifacts?.providerPackInventory().find(pack =>
          pack.immutable && typeof (pack.manifest as RemoteProviderPackManifest | null)?.payload?.artifacts?.nodeCommand?.path === "string");
    if (!bootstrap) throw new Error("native_provider_artifacts_bootstrap_unavailable");
    const bootstrapManifest = bootstrap.manifest as RemoteProviderPackManifest;
    openCodeLaunchArtifacts = await prepareRemoteOpenCodeArtifacts({ runner: remoteCommandRunner,
      bootstrapNode: posix.join(bootstrap.root, bootstrapManifest.payload.artifacts.nodeCommand.path),
      manifest: expectedProviderPackManifest, nonce: randomUUID(),
      ...(providerArtifacts ? { restored: { receipt: providerArtifacts, directory: restoredArtifactDirectory } }
        : { sourceRoot: activeRemoteProviderPackRoot! }),
      stageFile: asset => stageRemoteRunnerFile({ target: remoteTarget, runner: remoteCommandRunner, ...asset }),
    });
  };

  /**
   * Inspect the remote harness state. Only in-place host preparation may use
   * this invocation's archived rotation snapshot; every other caller,
   * including close checkpointing, must inspect the live Runner state.
   */
  const provenOwnBootstrapRestart = (runId: string | null | undefined, runnerInstanceId?: unknown) =>
    (input.restartRecovery?.kind === "bootstrap_incomplete"
      || (!input.restartRecovery && hasScheduledRemoteBootstrapRetryProof(input.execution.binding.runId, input.leaseOwner)))
    && runId === input.execution.binding.runId
    && hasRemoteBootstrapRestartProof(input.execution.binding.runId, runnerInstanceId);
  const restartableBootstrapState = (state: {
    incompleteReason: string | null;
    notSuspendedRunId?: string | null;
    verifiedBootstrapRestart?: boolean;
    verifiedRunnerInstanceId?: unknown;
  }) =>
    state.verifiedBootstrapRestart === true
    && (state.incompleteReason === "not_suspended" || state.incompleteReason === "provider_unopened")
    && provenOwnBootstrapRestart(state.notSuspendedRunId, state.verifiedRunnerInstanceId);
  /**
   * A controller detached mid-bootstrap can stop after staging launch files
   * into the session root but before launching its Runner. The launch writes
   * the process identity marker before the Runner starts, and the Runner
   * writes its state file, so a real session root holding neither never had a
   * Runner and no provider work. Only the caller's same-run claim, granted
   * after the previous controller's lease ended, may act on this.
   */
  const remoteBootstrapNeverLaunchedRunner = async (): Promise<boolean> => {
    if (!remoteCommandRunner || !remoteSessionRoot || !remoteStateDirectory) return false;
    const probe = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c",
        // An archived authority epoch holds a real session's Runner state, and a
        // provider-state file can hold an opened provider thread even without a
        // runner journal, so any Runner/provider state or launch marker anywhere
        // under the root fails closed.
        'set -eu; test -d "$1" && test ! -L "$1" || exit 1; for path in "$2" "$3" "$4" "$1/authority-epochs"; do if test -e "$path" || test -L "$path"; then exit 1; fi; done; found=$(find "$1" \\( -name runner-state.json -o -name runner-process.identity -o -name "*-provider-state*.json" \\) -print); test -z "$found"',
        "paperclip-runner-unlaunched-bootstrap", remoteSessionRoot,
        posix.join(remoteStateDirectory, "runner-state.json"), posix.join(remoteStateDirectory, "runner-process.identity"),
        posix.join(remoteStateDirectory, runnerProviderStateFilename(input.execution))],
      bypassSession: true,
      timeoutMs: 10_000,
    }).catch(() => null);
    return probe?.exitCode === 0 && !probe.timedOut;
  };
  const inspectOwnUnpreparedBootstrap = async (): Promise<{ runId: string; runnerInstanceId?: unknown } | null> => {
    const runId = input.execution.binding.runId;
    const bootstrapIncomplete = input.restartRecovery?.kind === "bootstrap_incomplete" && input.restartRecovery.runId === runId;
    const scheduledBootstrapRetry = !input.restartRecovery
      && hasScheduledRemoteBootstrapRetryProof(runId, input.leaseOwner);
    if (!remoteCommandRunner || !remoteStateDirectory || archivedRotationRunnerStatePath
      || (!bootstrapIncomplete && !scheduledBootstrapRetry)
      || harnessBackupCandidates(root).some(candidate => existsSync(resolve(candidate, "manifest.json")))) return null;
    const runnerState = await readRemoteRunnerState({ runner: remoteCommandRunner, stateDirectory: remoteStateDirectory })
      .then(record, () => null);
    if (!runnerState && await remoteBootstrapNeverLaunchedRunner()) {
      recordRemoteBootstrapRestartProof(runId, "absent_confirmed");
      await input.onLog?.("stdout", "[paperclip-runner] The interrupted bootstrap never started its runner; restarting the bootstrap.\n");
      return provenOwnBootstrapRestart(runId) ? { runId } : null;
    }
    if (!runnerState || runnerState.runId !== runId
      || runnerState.normalizedSessionId !== nativeSessionKey(input.execution)
      || typeof runnerState.lifecycle !== "string" || runnerState.lifecycle === "suspended") return null;
    if (bootstrapIncomplete) {
      if (runnerState.runnerInstanceId !== input.runnerInstanceId) return null;
      if (!hasRemoteBootstrapRestartProof(runId, runnerState.runnerInstanceId) && !((remoteRunnerStateNeverConnected(runnerState)
        || claimTimeRemoteBootstrapProofHolds(runId, runnerState.runnerInstanceId))
        && recordRemoteBootstrapRestartProof(runId, await stopStaleRemoteRunnerBeforeBootstrap({
          execution: input.execution, runnerExecutionTarget: input.runnerExecutionTarget, identity: runnerState, onLog: input.onLog,
        }), String(runnerState.runnerInstanceId)))) return null;
    } else {
      if (!runnerJournalProvesNoProviderTurn(runnerState, {
        runId,
        normalizedSessionId: nativeSessionKey(input.execution),
      })) {
        takeRemoteBootstrapRestartProof(runId);
        return null;
      }
      if (!hasRemoteBootstrapRestartProof(runId, runnerState.runnerInstanceId)
        && !recordRemoteBootstrapRestartProof(runId, await stopStaleRemoteRunnerBeforeBootstrap({
          execution: input.execution, runnerExecutionTarget: input.runnerExecutionTarget, identity: runnerState, onLog: input.onLog,
        }), String(runnerState.runnerInstanceId))) return null;
      try {
        const providerState = await readRemoteRunnerProviderState({
          runner: remoteCommandRunner,
          stateDirectory: remoteStateDirectory,
          execution: input.execution,
        });
        if (!remoteProviderStateNeverOpened(input.execution, providerState)) {
          takeRemoteBootstrapRestartProof(runId);
          return null;
        }
      } catch {
        takeRemoteBootstrapRestartProof(runId);
        return null;
      }
    }
    return provenOwnBootstrapRestart(runId, runnerState.runnerInstanceId)
      ? { runId, runnerInstanceId: runnerState.runnerInstanceId }
      : null;
  };
  const inspectRemoteHarnessState = async (
    source: "live" | "host_preparation" = "live",
    runnerOverride?: CommandManagedRuntimeRunner,
  ): Promise<{
    complete: boolean;
    runnerState: Record<string, unknown> | null;
    providerSessionIdentity: Record<string, unknown> | null;
    incompleteReason: "unavailable" | "not_suspended" | "provider_unopened" | null;
    notSuspendedRunId?: string | null;
    verifiedBootstrapRestart?: boolean;
    verifiedRunnerInstanceId?: unknown;
  }> => {
    const activeRemoteCommandRunner = runnerOverride ?? remoteCommandRunner;
    if (!activeRemoteCommandRunner || !remoteStateDirectory) {
      return {
        complete: false,
        runnerState: null,
        providerSessionIdentity: null,
        incompleteReason: "unavailable",
      };
    }
    const runRemoteHarnessProbe = async (candidateRunnerStatePath: string) => {
      const escapedRunnerState = candidateRunnerStatePath.replaceAll("'", "'\\''");
      const useArchivedSnapshot = candidateRunnerStatePath !== posix.join(remoteStateDirectory, "runner-state.json");
      const requirements = persistenceProfile.directories.flatMap((directory) => {
        const path = remotePersistencePath(directory);
        if (!path) return [];
        const escaped = path.replaceAll("'", "'\\''");
        if (directory.name !== "runner") return [`test -d '${escaped}'`];
        return [useArchivedSnapshot
          ? `test -d '${escaped}' && test -f '${escapedRunnerState}'`
          : `test -f '${escaped}/runner-state.json'`];
      });
      const escapedProviderState = posix
        .join(remoteStateDirectory, runnerProviderStateFilename(input.execution))
        .replaceAll("'", "'\\''");
      return activeRemoteCommandRunner.execute({
        command: "sh",
        args: [
          "-c",
          `${requirements.join(" && ")} && test -f '${escapedProviderState}' && base64 < '${escapedRunnerState}'`,
        ],
        bypassSession: true,
        timeoutMs: 10_000,
      });
    };
    const archivedEpochCandidatePath = (): { path: string; identity: Record<string, unknown> } | null => {
      if (source !== "host_preparation" || archivedRotationRunnerStatePath || !remoteSessionRoot) return null;
      const prior = readRunnerdDurableIdentity(root);
      if (!prior || prior.runId === input.execution.binding.runId
        || !durableIdentityMatchesSession(prior, input.execution)
        || prior.runnerInstanceId !== effectiveRunnerInstanceId) {
        return null;
      }
      const path = archivedRunnerStatePathForIdentity(remoteSessionRoot, prior);
      return path ? { path, identity: prior } : null;
    };
    const archivedRunnerStatePath = source === "host_preparation"
      ? archivedRotationRunnerStatePath : null;
    const runnerStatePath = archivedRunnerStatePath ??
      posix.join(remoteStateDirectory, "runner-state.json");
    let inspected = await runRemoteHarnessProbe(runnerStatePath);
    let recoveredArchivedEpoch: { path: string; identity: Record<string, unknown> } | null = null;
    if (inspected.exitCode !== 0 || inspected.timedOut) {
      const archivedCandidate = archivedEpochCandidatePath();
      if (archivedCandidate) {
        const archivedInspected = await runRemoteHarnessProbe(archivedCandidate.path);
        if (archivedInspected.exitCode === 0 && !archivedInspected.timedOut) {
          recoveredArchivedEpoch = archivedCandidate;
          inspected = archivedInspected;
        }
      }
    }
    if (inspected.exitCode !== 0 || inspected.timedOut) {
      const unpreparedBootstrap = source === "host_preparation" ? await inspectOwnUnpreparedBootstrap() : null;
      if (unpreparedBootstrap) {
        return {
          complete: false,
          runnerState: null,
          providerSessionIdentity: null,
          incompleteReason: "not_suspended",
          notSuspendedRunId: unpreparedBootstrap.runId,
          verifiedBootstrapRestart: true,
          verifiedRunnerInstanceId: unpreparedBootstrap.runnerInstanceId,
        };
      }
      return {
        complete: false,
        runnerState: null,
        providerSessionIdentity: null,
        incompleteReason: "unavailable",
      };
    }
    let runnerState: Record<string, unknown>;
    try {
      runnerState = record(
        JSON.parse(
          Buffer.from(inspected.stdout.replace(/\s+/g, ""), "base64").toString(
            "utf8",
          ),
        ),
      );
    } catch {
      throw new Error("runner_harness_state_mismatch: runner_state_invalid_json");
    }
    const expectedHarnessRunnerInstanceId = stagedRecovery?.targetIdentity.runnerInstanceId ?? effectiveRunnerInstanceId;
    if (
      runnerState.runnerInstanceId !== expectedHarnessRunnerInstanceId ||
      runnerState.normalizedSessionId !== nativeSessionKey(input.execution)
    ) {
      if (
        source === "host_preparation"
        && runnerState.runId === input.execution.binding.runId
        && runnerState.normalizedSessionId === nativeSessionKey(input.execution)
        && runnerState.lifecycle !== "suspended"
        && !input.restartRecovery
        && hasScheduledRemoteBootstrapRetryProof(input.execution.binding.runId, input.leaseOwner)
      ) {
        const providerState = await readRemoteRunnerProviderState({
          runner: activeRemoteCommandRunner,
          stateDirectory: remoteStateDirectory,
          execution: input.execution,
        }).catch(() => null);
        if (providerState && remoteProviderStateNeverOpened(input.execution, providerState)) {
          const unpreparedBootstrap = await inspectOwnUnpreparedBootstrap();
          if (unpreparedBootstrap) {
            return {
              complete: false,
              runnerState: null,
              providerSessionIdentity: null,
              incompleteReason: "not_suspended",
              notSuspendedRunId: unpreparedBootstrap.runId,
              verifiedBootstrapRestart: true,
              verifiedRunnerInstanceId: unpreparedBootstrap.runnerInstanceId,
            };
          }
        }
      }
      throw new Error("runner_harness_state_mismatch: runner_identity");
    }
    const stagedReadyCleanup =
      stagedRecovery !== null &&
      runnerState.lifecycle === "ready" &&
      runnerState.pendingProviderCleanup != null &&
      inspectReconcilableSuspendReceiptState({
        runnerState,
        controlPlaneState: record(JSON.parse(readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8"))),
        expectedIdentity: stagedRecovery.protocolIdentity,
        allowPendingProviderCleanup: true,
        allowReadyCleanupWindow: true,
        allowTrailingRecoveryProbes: true,
      }).ok;
    if (runnerState.lifecycle !== "suspended" && !stagedReadyCleanup) {
      const notSuspendedRunId = typeof runnerState.runId === "string" ? runnerState.runId : null;
      const unpreparedBootstrap = source === "host_preparation" && notSuspendedRunId === input.execution.binding.runId
        ? await inspectOwnUnpreparedBootstrap()
        : null;
      return {
        complete: false,
        runnerState: null,
        providerSessionIdentity: null,
        incompleteReason: "not_suspended",
        notSuspendedRunId,
        verifiedBootstrapRestart: unpreparedBootstrap !== null && unpreparedBootstrap.runId === notSuspendedRunId,
        verifiedRunnerInstanceId: unpreparedBootstrap?.runnerInstanceId,
      };
    }
    if (recoveredArchivedEpoch) {
      if (["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId"]
        .some(key => runnerState[key] !== recoveredArchivedEpoch.identity[key])) {
        throw new Error("runner_harness_state_mismatch: runner_identity");
      }
      archivedRotationRunnerStatePath = recoveredArchivedEpoch.path;
    }
    let providerState: Record<string, unknown>;
    try {
      providerState = await readRemoteRunnerProviderState({
        runner: activeRemoteCommandRunner,
        stateDirectory: remoteStateDirectory,
        execution: input.execution,
      });
    } catch (error) {
      throw remoteProviderStateUnreadable(error);
    }
    // Only the in-place resume hands an ambiguous turn start to the restored
    // Runner. A live checkpoint still requires settled provider state.
    const providerSessionIdentity = (source === "host_preparation"
      ? remoteResumeProviderSessionIdentity : providerSessionIdentityFromDurableProviderState)({
      execution: input.execution,
      providerState,
    });
    if (!providerSessionIdentityIsPresent(providerSessionIdentity)) {
      const runnerRunId = typeof runnerState.runId === "string" ? runnerState.runId : null;
      const runnerInstId = runnerState.runnerInstanceId;
      const scheduledJournalSafe =
        input.restartRecovery?.kind === "bootstrap_incomplete"
        || runnerJournalProvesNoProviderTurn(runnerState, {
          runId: input.execution.binding.runId,
          normalizedSessionId: nativeSessionKey(input.execution),
        });
      if (!scheduledJournalSafe && !input.restartRecovery) {
        takeRemoteBootstrapRestartProof(input.execution.binding.runId);
      }
      if (source === "host_preparation" && remoteProviderStateNeverOpened(input.execution, providerState)
        && scheduledJournalSafe
        && provenOwnBootstrapRestart(runnerRunId, runnerInstId)) {
        return {
          complete: false,
          runnerState: null,
          providerSessionIdentity: null,
          incompleteReason: "provider_unopened",
          notSuspendedRunId: input.execution.binding.runId,
          verifiedBootstrapRestart: true,
          verifiedRunnerInstanceId: runnerInstId,
        };
      }
      const restartRefusal = source === "host_preparation" ? remoteBootstrapRestartRefusalDiagnostic({
        restartKind: input.restartRecovery?.kind ?? null,
        sameRun: runnerState.runId === input.execution.binding.runId,
        providerUnopened: remoteProviderStateNeverOpened(input.execution, providerState),
        runId: input.execution.binding.runId,
      }) : "";
      throw new Error(`runner_harness_state_mismatch: provider_identity_incomplete (${durableProviderCheckpointFailureReason(input.execution, providerState)}${restartRefusal})`);
    }
    const previousManifest = compatibleNativeHarnessBackupManifests({
      root,
      execution: input.execution,
      runnerInstanceId: expectedHarnessRunnerInstanceId,
    })[0]?.manifest;
    if (
      previousManifest &&
      !providerSessionIdentityTransitionIsAllowed({
        execution: input.execution,
        previous: previousManifest.providerSessionIdentity,
        current: providerSessionIdentity,
      })
    ) {
      throw new Error("runner_harness_state_mismatch: provider_identity_changed");
    }
    return {
      complete: true,
      runnerState,
      providerSessionIdentity,
      incompleteReason: null,
    };
  };

  const retainsFreshBootstrapRunnerState = async (): Promise<boolean> => {
    if (!remoteCommandRunner || !remoteStateDirectory || !durableIdentity) return false;
    if (runnerdStateProvesUnconnectedAuthority(
      root,
      unconnectedAuthorityIdentity(durableIdentity, input.execution.binding.runId, nativeSessionKey(input.execution)),
    )) {
      return true;
    }
    const runnerState = await readRemoteRunnerState({ runner: remoteCommandRunner, stateDirectory: remoteStateDirectory });
    if (!REMOTE_RUNNER_IDENTITY_FIELDS.every(field => runnerState[field] === durableIdentity[field])) {
      return false;
    }
    return runnerStateRequestsFreshBootstrap(runnerState)
      || (runnerdStateProvesNoRemoteTurnCommand(root)
        && runnerStateMatchesSettledExitPolicy(runnerState, "settled_pre_turn"));
  };

  const claimUntouchedRemoteSession = async (): Promise<boolean> => {
    if (!remoteCommandRunner || !remoteRuntimeRoot || !remoteSessionRoot) return false;
    const controllerState = runnerControlPlane?.store.state;
    const identity = controllerState ? record(controllerState.identity) : readRunnerdDurableIdentity(root);
    if (!durableIdentityMatchesExecution(identity, input.execution) ||
        identity?.runnerInstanceId !== effectiveRunnerInstanceId ||
        identity?.environmentLeaseId !== effectiveEnvironmentLeaseId ||
        !(controllerState ? runnerdStateIsUnconnectedBootstrap(record(controllerState)) : runnerdStateProvesUnconnectedBootstrap(root))) return false;
    // Workspace reuse or replacement can acquire a lease for a new session.
    // Claim this exact new session atomically under readable real directories.
    // Missing files inside an existing session never authorize a fresh start.
    const probe = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c",
        'set -eu; umask 077; test -d "$1" && test ! -L "$1" && test -r "$1" && test -x "$1" || exit 1; if test ! -e "$2" && test ! -L "$2"; then mkdir -- "$2"; fi; test -d "$2" && test ! -L "$2" && test -r "$2" && test -x "$2" || exit 1; mkdir -- "$3"',
        "paperclip-runner-claim-unstarted-session", remoteRuntimeRoot,
        posix.dirname(remoteSessionRoot), remoteSessionRoot],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    return probe.exitCode === 0 && !probe.timedOut;
  };

  const moveInterruptedBootstrapSessionAside = async (): Promise<boolean> => {
    if (!remoteCommandRunner || !remoteRuntimeRoot || !remoteSessionRoot) return false;
    const moved = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c",
        'set -eu; for directory in "$1" "$2" "$3"; do test -d "$directory" && test ! -L "$directory" || exit 1; done; mv -- "$3" "$4"',
        "paperclip-runner-bootstrap-restart", remoteRuntimeRoot, posix.dirname(remoteSessionRoot), remoteSessionRoot,
        `${remoteSessionRoot}.bootstrap-restart-${Date.now()}-${randomUUID()}`],
      bypassSession: true,
      timeoutMs: 30_000,
    });
    return moved.exitCode === 0 && !moved.timedOut;
  };

  const loadInterruptedStartBackup = async (): Promise<VerifiedHarnessBackup | null> => {
    const verify = () => verifyNativeHarnessBackupStreamed({ root, execution: input.execution, runnerInstanceId: input.runnerInstanceId });
    const local = await verify();
    if (local) return local;
    await restoreInterruptedStartHarness(input, root, { replaceLocal: true });
    return verify();
  };
  const loadBackupAndClearInterruptedStart = async (): Promise<VerifiedHarnessBackup | null> => {
    if (!remoteCommandRunner || !remoteRuntimeRoot || !remoteSessionRoot || !remoteStateDirectory || !startsInOwnSandbox(remoteTarget)
      || input.restartRecovery?.kind !== "bootstrap_incomplete" || input.restartRecovery.runId !== input.execution.binding.runId) return null;
    const probe = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c",
        'set -eu; test -d "$1" && test ! -L "$1" && test -r "$1" && test -x "$1" || exit 1; '
        + 'parent=$(dirname -- "$2"); if test -e "$parent" || test -L "$parent"; then test -d "$parent" && test ! -L "$parent" || exit 1; fi; '
        + 'if test ! -e "$2" && test ! -L "$2"; then echo absent; exit 0; fi; '
        + 'test -d "$2" && test ! -L "$2" || exit 1; for path in "$2/authority-epochs" "$2/diagnostics"; do if test -e "$path" || test -L "$path"; then exit 1; fi; done; '
        + 'find "$2" \\( -name runner-state.json -o -name runner-process.identity -o -name "$3" \\) -exec sh -c \'set -eu; for file do '
        + 'if test ! -f "$file" || test -L "$file"; then echo unreadable; exit 1; fi; '
        + 'size=$(wc -c < "$file" | tr -d " "); if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum < "$file"); else digest=$(shasum -a 256 < "$file"); fi; '
        + 'printf "%s %s %s\\n" "$size" "${digest%% *}" "$file"; done\' sh {} + || exit 1; echo present',
        "paperclip-runner-interrupted-restore", remoteRuntimeRoot, remoteSessionRoot, runnerProviderStateFilename(input.execution)],
      bypassSession: true,
      timeoutMs: 10_000,
    }).catch(() => null);
    if (probe?.exitCode !== 0 || probe.timedOut) return null;
    const lines = probe.stdout.trim().split("\n");
    const absent = lines.length === 1 && lines[0] === "absent";
    if (!absent && lines.pop() !== "present") return null;
    const runnerStatePath = posix.join(remoteStateDirectory, "runner-state.json");
    const hasRunnerState = lines.some(line => line.endsWith(` ${runnerStatePath}`));
    if (hasRunnerState) {
      const state = await readRemoteRunnerState({ runner: remoteCommandRunner, stateDirectory: remoteStateDirectory }).catch(() => null);
      if (state?.runId === input.execution.binding.runId) {
        await input.onLog?.("stdout", "[paperclip-runner] The sandbox already holds the session of this run; keeping it.\n");
        return null;
      }
    }
    const backup = await loadInterruptedStartBackup();
    if (!backup && hasRunnerState) throw new Error("runner_harness_state_mismatch: resumed_unavailable");
    if (!backup || absent) return backup;
    for (const line of lines) {
      const [size, digest, path] = /^(\d+) ([0-9a-f]{64}) (.+)$/.exec(line)?.slice(1) ?? [];
      const name = path && posix.dirname(path) === remoteStateDirectory ? posix.basename(path) : null;
      const saved = name ? await readFile(resolve(backup.root, "runner", name)).catch(() => null) : null;
      if (!saved || Number(size) > saved.length
        || createHash("sha256").update(saved.subarray(0, Number(size))).digest("hex") !== digest) {
        await input.onLog?.("stderr", "[paperclip-runner] The sandbox holds session files that differ from the backup; keeping them.\n");
        return null;
      }
    }
    return await moveInterruptedBootstrapSessionAside() ? backup : null;
  };

  const logMissingHarnessState = async (): Promise<void> => {
    if (!remoteCommandRunner || !remoteSessionRoot || !remoteStateDirectory) return;
    const probe = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c", 'test -d "$1" || echo session_directory; test -f "$2" || echo runner_state; test -f "$3" || echo provider_state; if test -e "$4"; then echo runner_was_launched; fi',
        "paperclip-runner-missing-state", remoteSessionRoot, posix.join(remoteStateDirectory, "runner-state.json"),
        posix.join(remoteStateDirectory, runnerProviderStateFilename(input.execution)), posix.join(remoteStateDirectory, "runner-process.identity")],
      bypassSession: true,
      timeoutMs: 10_000,
    }).catch(() => null);
    const names = new Set((probe?.stdout ?? "").split(/\s+/));
    const missing = ["session_directory", "runner_state", "provider_state"].filter(name => names.has(name));
    const detail = !probe || probe.timedOut ? "check_timed_out" : probe.exitCode !== 0 ? "check_failed"
      : `missing=${missing.join(",") || "none"},runner_launched=${names.has("runner_was_launched")}`;
    await input.onLog?.("stderr", `[paperclip-runner] The reused sandbox has no usable saved state (${detail},restart=${input.restartRecovery?.kind ?? "none"}).\n`);
  };

  const recordInPlaceHarnessReuse = async (
    providerSessionIdentity: Record<string, unknown>,
    startedAtMs = Date.now(),
  ) => {
    const now = Date.now();
    const attributes = {
      provider: input.execution.provider.kind,
      harness: input.execution.session.driverKind,
      lifecycleMode: input.execution.session.lifecyclePolicy.mode,
      stateSource: "sandbox_filesystem",
      bytesTransferred: 0,
    };
    await input.trace?.record({
      name: "harness_state.reuse",
      startedAtMs,
      endedAtMs: now,
      attributes,
    });
    await input.trace?.record({
      name: "provider.session.resume",
      startedAtMs: now,
      endedAtMs: now,
      attributes: {
        provider: input.execution.provider.kind,
        harness: input.execution.session.driverKind,
        identityPresent: providerSessionIdentityIsPresent(
          providerSessionIdentity,
        ),
      },
    });
  };

  const recordHarnessBackupStampForCurrentLease = async (
    backup: VerifiedHarnessBackup,
    overrideLeaseId?: string,
  ) => {
    const leaseId = overrideLeaseId ?? remoteTarget?.leaseId;
    if (remoteTarget?.transport !== "sandbox" || !leaseId) {
      return;
    }
    const leaseRow = await input.db
      .select({
        metadata: environmentLeases.metadata,
        providerLeaseId: environmentLeases.providerLeaseId,
        companyId: environmentLeases.companyId,
        heartbeatRunId: environmentLeases.heartbeatRunId,
      })
      .from(environmentLeases)
      .where(eq(environmentLeases.id, leaseId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!leaseRow?.providerLeaseId) {
      throw new Error("runner_harness_backup_lease_missing");
    }
    if (
      sandboxLeaseAcquisition?.providerLeaseId &&
      sandboxLeaseAcquisition.providerLeaseId !== leaseRow.providerLeaseId
    ) {
      throw new Error("runner_harness_backup_lease_mismatch");
    }
    const stamp = createNativeHarnessBackupStamp({
      manifestPath: resolve(backup.root, "manifest.json"),
      sessionScopeId,
      authorizedProviderLeaseId: leaseRow.providerLeaseId,
      normalizedSessionId: backup.manifest.normalizedSessionId,
      runnerInstanceId: backup.manifest.runnerInstanceId,
      completedAt: backup.manifest.completedAt,
    });
    const updated = await writeEnvironmentCleanup(input.db, tx => tx
      .update(environmentLeases)
      .set({
        metadata: {
          ...(leaseRow.metadata ?? {}),
          nativeHarnessBackup: stamp,
        },
        updatedAt: new Date(),
      })
      .where(eq(environmentLeases.id, leaseId))
      .returning({ id: environmentLeases.id })
      .then((rows) => rows[0] ?? null), { companyId: leaseRow.companyId, runId: leaseRow.heartbeatRunId ?? undefined, leaseId });
    if (!updated) throw new Error("runner_harness_backup_lease_missing");
  };

  // A lease without this session's state may restore the backup when its
  // source sandbox is retired or idle and no provider work followed the
  // checkpoint. The verified backup is reused by the restore, so files are
  // hashed once.
  let retiredSourceBackup: VerifiedHarnessBackup | null = null;
  const retiredSourceBackupAuthorized = async (): Promise<boolean> => {
    const backup = await verifyNativeHarnessBackupStreamed({ root, execution: input.execution, runnerInstanceId: input.runnerInstanceId });
    const sessionId = nativeSessionKey(input.execution);
    if (!backup || !sessionId) return false;
    retiredSourceBackup = backup;
    return retiredSourceAuthorizesNativeBackupRestore(input.db, {
      companyId: input.execution.binding.companyId, currentRunId: input.execution.binding.runId,
      normalizedSessionId: sessionId, manifest: backup.manifest,
      manifestSha256: nativeHarnessBackupManifestSha256(readFileSync(resolve(backup.root, "manifest.json"))),
      targetProviderLeaseId: sandboxLeaseAcquisition?.providerLeaseId ?? null,
    });
  };

  const restoreVerifiedHarnessBackup = async (interruptedStart: VerifiedHarnessBackup | null = null) => {
    if (!remoteTarget || !remoteCommandRunner) {
      throw new Error("runner_harness_backup_unavailable");
    }
    const backup = retiredSourceBackup ?? interruptedStart ?? await verifyNativeHarnessBackupStreamed({
      root,
      execution: input.execution,
      runnerInstanceId: input.runnerInstanceId,
    });
    if (!backup) throw new Error("runner_harness_backup_unavailable");
    const cursorConflict = nativeHarnessBackupCursorConflict({ backupRoot: backup.root, stateRoot: root,
      controllerState: runnerControlPlane?.store.state });
    if (cursorConflict) throw new Error(cursorConflict);
    await measureNativeRunnerSpan(
      input.trace,
      "harness_state.failover_restore",
      async () => {
        const runnerStateLast = [...persistenceProfile.directories]
          .sort((left, right) => Number(left.location === "runner") - Number(right.location === "runner"));
        for (const directory of runnerStateLast) {
          const targetPath = remotePersistencePath(directory);
          if (!targetPath) throw new Error("runner_harness_state_mismatch: restore_target_unavailable");
          await stageRemoteRunnerDirectory({
            target: remoteTarget,
            runner: remoteCommandRunner,
            sourcePath: resolve(backup.root, directory.name),
            targetPath,
            mode: 0o700,
          });
        }
      },
      {
        attributes: {
          provider: input.execution.provider.kind,
          harness: input.execution.session.driverKind,
          lifecycleMode: input.execution.session.lifecyclePolicy.mode,
          stateSource: "verified_failover_backup",
          bytesTransferred: backup.bytes,
        },
      },
    );
    const restored = await measureNativeRunnerSpan(input.trace, "harness_state.inspect", () => inspectRemoteHarnessState());
    if (
      !restored.complete ||
      !restored.runnerState ||
      !restored.providerSessionIdentity ||
      canonicalJson(restored.providerSessionIdentity) !==
        canonicalJson(backup.manifest.providerSessionIdentity)
    ) {
      throw new Error("runner_harness_state_mismatch: restored_provider_identity_changed");
    }
    // A deliberately non-reusable environment receives a fresh provider lease
    // for every turn. Stamp that new lease as soon as the verified host backup
    // has been restored so a later provider/bootstrap failure can still clean
    // the ephemeral sandbox up without discarding the only durable copy.
    await recordHarnessBackupStampForCurrentLease(backup);
    return backup;
  };

  const setStaleRunnerStateAside = async (): Promise<void> => {
    if (!remoteCommandRunner || !remoteStateDirectory) throw new Error("runner_harness_backup_unavailable");
    const moved = await remoteCommandRunner.execute({
      command: "sh",
      args: ["-c", 'set -eu; if test -e "$1" || test -L "$1"; then mv -- "$1" "$2"; fi', "paperclip-runner-stale-state",
        posix.join(remoteStateDirectory, "runner-state.json"),
        posix.join(remoteStateDirectory, `runner-state.json.before-restore-${Date.now()}-${randomUUID()}`)],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (moved.exitCode !== 0 || moved.timedOut) throw new Error("runner_harness_state_mismatch: restore_target_unavailable");
  };
  const restoreBackupIntoResumedSandbox = (interruptedStart: VerifiedHarnessBackup | null) =>
    measureNativeRunnerSpan(input.trace, "sandbox.lease.replacement", async () => {
      if (!interruptedStart) await setStaleRunnerStateAside();
      return restoreVerifiedHarnessBackup(interruptedStart);
    }, {
      attributes: { provider: (remoteTarget?.transport === "sandbox" ? remoteTarget.providerKey : null) ?? "sandbox", harness: input.execution.session.driverKind,
        lifecycleMode: input.execution.session.lifecyclePolicy.mode, outcome: "resumed",
        reason: interruptedStart ? "start_interrupted" : "state_absent" },
    });

  const ensureRemoteRunner = async (launchScope: "launch" | "recovery" | "none" = "launch") => {
    await measureNativeRunnerSpan(
      input.trace,
      "stage.sync",
      async () => {
        if (!selectedRemoteMode) {
          throw new Error("runner_remote_transport_mode_unresolved");
        }
        try {
          await verifyRemoteRunner(selectedRemoteMode);
          await verifyRemoteCodex();
          if (requiresRemoteProviderPack) {
            if (!activeRemoteProviderPackRoot) {
              throw new Error(
                "runner_remote_provider_artifact_incompatible: provider pack was not prepared",
              );
            }
            await verifyRemoteProviderPack(activeRemoteProviderPackRoot);
          }
        } catch {
          remotePrepared = false;
          await prepareRemoteRunner(selectedRemoteMode);
        }
        if (!remoteHarnessStatePrepared) {
          await measureNativeRunnerSpan(input.trace, "stage.asset.home", () =>
            measureNativeRunnerSpan(
              input.trace,
              "session.checkpoint.restore",
              async () => {
                if (
                  remoteTarget?.transport === "sandbox" &&
                  remoteCommandRunner
                ) {
                  const acquisitionRecordedAtMs = Date.now();
                  const backupAvailable = harnessBackupCandidates(root).some(
                    (candidate) =>
                      existsSync(resolve(candidate, "manifest.json")),
                  );
                  // Workspace replacement is independent of provider-session
                  // continuity. Decide the source before recording acquisition.
                  const freshReplacement =
                    sandboxLeaseAcquisition?.outcome === "replacement" &&
                    !backupAvailable && await measureNativeRunnerSpan(
                      input.trace,
                      "harness_state.bootstrap_claim",
                      claimUntouchedRemoteSession,
                    );
                  const migratedSessionContinuation = sandboxLeaseAcquisition?.outcome === "created" && backupAvailable
                    && remoteTarget.reusableLeaseConfigured === true && await canRestoreMigratedNativeSession(input.db, {
                      ...input.execution.binding, workspaceId: input.execution.binding.executionWorkspaceId,
                      sessionId: nativeSessionKey(input.execution), logicalCwd: input.execution.workspace.cwd, remoteCwd: remoteTarget.remoteCwd,
                    });
                  const restoreIntoCreatedSandbox =
                    shouldRestoreNativeHarnessBackupIntoSandbox({
                      acquisitionOutcome:
                        sandboxLeaseAcquisition?.outcome ?? null,
                      reusableLeaseConfigured:
                        remoteTarget.reusableLeaseConfigured,
                      backupAvailable,
                      migratedSessionContinuation,
                      // Migration already authorizes the restore; skip the second proof.
                      retiredSourceContinuation: !migratedSessionContinuation && sandboxLeaseAcquisition?.outcome === "created"
                        && backupAvailable && remoteTarget.reusableLeaseConfigured === true && await retiredSourceBackupAuthorized(),
                    });
                  await input.trace?.record({
                    name: "sandbox.lease.acquisition",
                    startedAtMs: acquisitionRecordedAtMs,
                    endedAtMs: acquisitionRecordedAtMs,
                    attributes: {
                      provider: remoteTarget.providerKey ?? "sandbox",
                      harness: input.execution.session.driverKind,
                      lifecycleMode:
                        input.execution.session.lifecyclePolicy.mode,
                      outcome: sandboxLeaseAcquisition?.outcome ?? "unknown",
                      stateSource:
                        freshReplacement
                          ? "new_sandbox"
                          : sandboxLeaseAcquisition?.outcome === "replacement" ||
                              restoreIntoCreatedSandbox
                            ? "verified_failover_backup"
                            : sandboxLeaseAcquisition?.outcome === "resumed"
                              ? "sandbox_filesystem"
                              : "new_sandbox",
                      bytesTransferred: 0,
                    },
                  });
                  let interruptedStart: VerifiedHarnessBackup | null = null;
                  if (sandboxLeaseAcquisition?.outcome === "resumed" && adoptedProcess &&
                      (input.restartRecovery?.kind === "reattach_remote_runner" || input.remoteWarmRecovery)) {
                    // Active recovery and a verified idle warm handoff adopt the
                    // exact surviving process, rather than restoring a suspended
                    // per-turn backup. Identity/lease/PID generation were verified
                    // above; refresh that proof after any preparation wait. The
                    // transport still authenticates the durable PRP authority.
                    await measureNativeRunnerSpan(input.trace, "sandbox.lease.resume", async () => {
                      await input.remoteWarmRecovery?.revalidate();
                      if (!await adoptedProcess.isAlive()) {
                        throw new RemoteRunnerRecoveryError({ stage: "process_verification", reason: "process_not_running" });
                      }
                    });
                  } else if (sandboxLeaseAcquisition?.outcome === "resumed" && replacesUnansweredLiveRunner) {
                    await input.onLog?.("stdout", "[paperclip-runner] The runner left its recovery read unanswered and made no progress; "
                      + "the relaunch stops it and its process lineage, then restores its saved journal.\n");
                  } else if (sandboxLeaseAcquisition?.outcome === "resumed" && !adoptedProcess && !stagedRecovery &&
                      input.restartRecovery?.kind === "reattach_remote_runner" &&
                      await measureNativeRunnerSpan(input.trace, "sandbox.lease.resume", retainsFreshBootstrapRunnerState)) {
                    await input.onLog?.("stdout", "[paperclip-runner] Starting a new runner from the saved state of the runner whose connection lease ended.\n");
                  } else if (sandboxLeaseAcquisition?.outcome === "resumed" && settledWarmRelaunch && input.remoteWarmRecovery) {
                    await measureNativeRunnerSpan(input.trace, "sandbox.lease.resume", () =>
                      input.remoteWarmRecovery!.revalidate(),
                    );
                    await input.onLog?.("stdout", "[paperclip-runner] Starting a new warm runner from the saved state of the exited runner.\n");
                  } else if (sandboxLeaseAcquisition?.outcome === "resumed" && (interruptedStart = await loadBackupAndClearInterruptedStart())) {
                    await input.onLog?.("stdout", "[paperclip-runner] The interrupted start never started its runner; restoring the saved session.\n");
                    await restoreBackupIntoResumedSandbox(interruptedStart);
                  } else if (sandboxLeaseAcquisition?.outcome === "resumed") {
                    const reuseStartedAtMs = Date.now();
                    const state = await measureNativeRunnerSpan(
                      input.trace,
                      "sandbox.lease.resume",
                      () => inspectRemoteHarnessState("host_preparation"),
                      {
                        attributes: {
                          provider: remoteTarget.providerKey ?? "sandbox",
                          harness: input.execution.session.driverKind,
                          lifecycleMode:
                            input.execution.session.lifecyclePolicy.mode,
                          outcome: "resumed",
                        },
                      },
                    );
                    if (
                      !state.complete ||
                      !state.runnerState ||
                      !state.providerSessionIdentity
                    ) {
                      const decision = await resolveResumedIncompleteHarnessRecovery({
                        root,
                        backupAvailable,
                        incompleteReason: state.incompleteReason,
                        reusableLeaseConfigured: remoteTarget.reusableLeaseConfigured,
                        restartableBootstrap: restartableBootstrapState(state),
                        restoreDurableBackup: () => input.restartRecovery && startsInOwnSandbox(remoteTarget)
                          ? restoreInterruptedStartHarness(input, root) : restoreDurableHarnessForExecution(input.db, input.execution, root),
                        takeProvenBootstrapRestart: async () =>
                          await moveInterruptedBootstrapSessionAside()
                          && takeRemoteBootstrapRestartProof(input.execution.binding.runId),
                        retiredSourceBackupAuthorized,
                        claimUntouchedRemoteSession,
                        retiredLineage: retiredRunnerLineage({ root, execution: input.execution,
                          currentRunnerInstanceIds: [input.runnerInstanceId, effectiveRunnerInstanceId] }),
                      });
                      if (decision === "restore_retired_source") {
                        await restoreBackupIntoResumedSandbox(null);
                      } else if (decision === "fail_closed") {
                        await logMissingHarnessState();
                        throw new Error(`runner_harness_state_mismatch: resumed_${state.incompleteReason}`);
                      }
                    } else {
                      await recordInPlaceHarnessReuse(
                        state.providerSessionIdentity,
                        reuseStartedAtMs,
                      );
                    }
                  } else if (
                    sandboxLeaseAcquisition?.outcome === "replacement"
                  ) {
                    await measureNativeRunnerSpan(
                      input.trace,
                      "sandbox.lease.replacement",
                      async () => {
                        if (!freshReplacement) await restoreVerifiedHarnessBackup();
                      },
                      {
                        attributes: {
                          provider: remoteTarget.providerKey ?? "sandbox",
                          harness: input.execution.session.driverKind,
                          lifecycleMode:
                            input.execution.session.lifecyclePolicy.mode,
                          outcome: "replacement",
                          reason: sandboxLeaseAcquisition.reason ?? "unknown",
                        },
                      },
                    );
                  } else if (restoreIntoCreatedSandbox) {
                    await measureNativeRunnerSpan(
                      input.trace,
                      "sandbox.lease.replacement",
                      () => restoreVerifiedHarnessBackup(),
                      {
                        attributes: {
                          provider: remoteTarget.providerKey ?? "sandbox",
                          harness: input.execution.session.driverKind,
                          lifecycleMode:
                            input.execution.session.lifecyclePolicy.mode,
                          outcome: "created",
                          reason: "reuse_disabled",
                        },
                      },
                    );
                  } else {
                    const reuseStartedAtMs = Date.now();
                    const state = await measureNativeRunnerSpan(input.trace, "harness_state.inspect", () => inspectRemoteHarnessState("host_preparation"));
                    if (
                      state.complete &&
                      state.runnerState &&
                      state.providerSessionIdentity
                    ) {
                      // Re-entry while this newly-created lease is already running (for
                      // example a transport reconnect) still uses the in-place state.
                      await recordInPlaceHarnessReuse(
                        state.providerSessionIdentity,
                        reuseStartedAtMs,
                      );
                    } else if (backupAvailable) {
                      // A continuation that has a durable backup but no recorded reusable
                      // lease was not provider-confirmed lost. Never silently create a new
                      // provider session from that ambiguous state.
                      throw new Error("runner_harness_state_mismatch: backup_without_reusable_lease");
                    } else if (restartableBootstrapState(state)) {
                      if (!(await moveInterruptedBootstrapSessionAside()
                        && takeRemoteBootstrapRestartProof(input.execution.binding.runId)
                        && await claimUntouchedRemoteSession())) {
                        throw new Error("runner_harness_state_mismatch: created_not_suspended");
                      }
                    }
                  }
                } else if (remoteTarget && remoteCommandRunner) {
                  // Local and generic SSH execution retain their existing checkpoint
                  // behavior. The manifest-only failover gate applies to managed sandbox
                  // replacement, where provider lease provenance is available.
                  for (const directory of persistenceProfile.directories) {
                    const localDirectory = resolve(root, directory.name);
                    const remoteDirectory = remotePersistencePath(directory);
                    if (
                      remoteDirectory &&
                      existsSync(localDirectory) &&
                      !(await measureNativeRunnerSpan(input.trace, "harness_state.path_check", () => remoteRunnerPathExists({
                        runner: remoteCommandRunner,
                        // An archived rotation snapshot counts as present, so
                        // retired Runner state is not staged beside it again.
                        path:
                          directory.name === "runner"
                            ? archivedRotationRunnerStatePath ?? posix.join(remoteDirectory, "runner-state.json")
                            : remoteDirectory,
                        kind:
                          directory.name === "runner" ? "file" : "directory",
                      })))
                    ) {
                      await stageRemoteRunnerDirectory({
                        target: remoteTarget,
                        runner: remoteCommandRunner,
                        sourcePath: localDirectory,
                        targetPath: remoteDirectory,
                        mode: 0o700,
                        excludeEntries: directory.excludeEntries,
                      });
                    }
                  }
                }
              },
              {
                attributes: {
                  mode: remoteTarget?.transport ?? "local",
                  lifecycleMode: input.execution.session.lifecyclePolicy.mode,
                },
              },
            ),
          );
          remoteHarnessStatePrepared = true;
        }
        // Authority rotation needs durable history, before the transport writes
        // this turn's launch files. Stage assets only at the actual launch so we
        // neither upload stale context nor transfer every bundle twice on resume.
        if (launchScope === "none") return;
        // Resume can prepare/rotate durable state before the transport creates
        // this invocation's isolated Codex auth/config. The later launch must
        // still stage those fresh files even when history was already restored.
        // Launch material is never recovered from a failover backup.
        if (remoteTarget && remoteCommandRunner) {
          const skillDelivery = launchScope === "launch" && remoteBinary && remoteNativeArtifacts?.supportsSkillPackages()
            ? { binary: remoteBinary, workspace: remoteTarget.remoteCwd, packages: new Map() } : undefined;
          await stageRemoteLaunchAssets({
            scope: launchScope,
            retainedSession: sandboxLeaseAcquisition?.outcome === "resumed" || remoteTarget.transport === "ssh",
            root,
            transport: remoteTarget.transport,
            runner: remoteCommandRunner,
            persistenceDirectories: persistenceProfile.directories.map(directory => ({
              name: directory.name,
              location: directory.location,
              targetPath: remotePersistencePath(directory),
            })),
            runtimeContext: remoteRunnerFilesystemRoot && runtimeContextSource && remoteRuntimeContext
              ? { source: await runtimeContextSource.forStaging(skillDelivery?.packages), target: remoteRuntimeContext,
                filesystemRoot: remoteRunnerFilesystemRoot, skillDelivery, deferredSkills: true }
              : null,
            caBundleMapping: remoteCaBundleMapping,
            stageFile: asset => stageRemoteRunnerFile({ target: remoteTarget, runner: remoteCommandRunner, ...asset }),
            stageDirectory: asset => stageRemoteRunnerDirectory({ target: remoteTarget, runner: remoteCommandRunner, ...asset }),
            isolatedCodexSkills: input.execution.provider.kind === "codex"
              && !("homeMode" in input.execution && input.execution.homeMode === "preconfigured")
              ? { workspaceRoot: remoteTarget.remoteCwd } : undefined,
            trace: input.trace,
          });
        }
      },
      {
        attributes: {
          target: remoteTarget?.transport ?? "local",
          lifecycleMode: input.execution.session.lifecyclePolicy.mode,
        },
      },
    );
  };

  // A per-turn sandbox is released after the run, so the backup is the only
  // copy of the provider session. When it is not saved after the result was
  // accepted, mark the checkpoint not resumable: the next run starts a fresh
  // provider session instead of failing once on the missing state. A retained
  // sandbox or SSH host keeps the live state, so it keeps the resume path.
  const createRunCheckpointRemoteRunner = (runCtx: {
    execution: NativeExecutionInput;
    runnerInstanceId: string;
    remoteLeaseId?: string;
    remoteProviderLeaseId?: string;
    reusableLeaseConfigured?: boolean;
    remoteCommandRunner?: CommandManagedRuntimeRunner;
    trace?: NativeRunnerAttachmentContext["trace"];
    onLog?: NativeRunnerAttachmentContext["onLog"];
  }) => {
    let providerStateUnsavedMarked = false;
    return async (settlement: "settled" | "unsettled") => {
      let saved: boolean;
      let checkpointBackupStored = false;
      try {
        saved = await persistRemoteRunnerCheckpoint(settlement, runCtx, () => {
          checkpointBackupStored = true;
        });
      } catch (error) {
        const reusableLeaseConfigured = runCtx.reusableLeaseConfigured ?? (
          remoteTarget?.transport === "sandbox" ? remoteTarget.reusableLeaseConfigured : undefined
        );
        if (!checkpointBackupStored && remoteTarget?.transport === "sandbox" && reusableLeaseConfigured !== true) {
          providerStateUnsavedMarked = await markAcceptedRunProviderStateUnsaved(input.db, runCtx.execution.binding)
            .catch(() => false) || providerStateUnsavedMarked;
          // A log failure cannot replace the checkpoint error.
          if (providerStateUnsavedMarked) await Promise.resolve(runCtx.onLog?.(
            "stderr",
            "[paperclip-runner] provider state was not saved after the accepted result; the next run starts a fresh provider session\n",
          )).catch(() => undefined);
        }
        throw error;
      }
      // A later save of this run's state restores the resume path. If clearing
      // fails, the next run still starts fresh, which is safe.
      if (saved && providerStateUnsavedMarked) {
        await clearRunProviderStateUnsaved(input.db, runCtx.execution.binding).catch(() => undefined);
        providerStateUnsavedMarked = false;
      }
    };
  };
  const checkpointRemoteRunner = createRunCheckpointRemoteRunner({
    execution: input.execution,
    runnerInstanceId: input.runnerInstanceId,
    trace: input.trace,
    onLog: input.onLog,
  });
  const persistRemoteRunnerCheckpoint = async (
    settlement: "settled" | "unsettled",
    runCtx: {
      execution: NativeExecutionInput;
      runnerInstanceId: string;
      remoteLeaseId?: string;
      remoteProviderLeaseId?: string;
      reusableLeaseConfigured?: boolean;
      remoteCommandRunner?: CommandManagedRuntimeRunner;
      trace?: NativeRunnerAttachmentContext["trace"];
      onLog?: NativeRunnerAttachmentContext["onLog"];
    },
    onBackupStored: () => void,
  ): Promise<boolean> => {
    const activeRemoteRunner = runCtx.remoteCommandRunner ?? remoteCommandRunner;
    if (
      !activeRemoteRunner ||
      !remoteStateDirectory ||
      !remoteRunnerFilesystemRoot
    )
      return false;
    const durableStorage = durableNativeHarnessStorage();
    const currentAuthority = sessionToolAuthorityEpochs.get(sessionScopeId) ?? authorityEpoch;
    const backupOwner = durableStorage
      ? sessionHarnessBackupOwners.get(currentAuthority) ?? sessionHarnessBackupOwners.get(authorityEpoch) ?? null
      : null;
    if (durableStorage && !backupOwner) throw new Error("native_harness_storage_owner_missing");
    if (backupOwner) await assertNativeHarnessBackupOwner(input.db, backupOwner);
    // Transport release also runs when provider bootstrap failed. In that case
    // runnerd has no durable provider identity (and may not have created the
    // provider persistence directory at all), so attempting a failover backup
    // would replace the original provider error with
    // `runner_harness_state_mismatch`. Only checkpoint a harness that runnerd
    // has proved complete. A malformed or identity-conflicting state still
    // throws from inspectRemoteHarnessState and therefore fails closed.
    // A dropped sandbox connection repeats the read (bounded) instead of
    // losing the only backup of the provider session.
    const inspectForCheckpoint = () => retryTransientRemoteCheckpointRead(
      () => measureNativeRunnerSpan(runCtx.trace, "harness_state.inspect", () => inspectRemoteHarnessState("live", activeRemoteRunner)),
      (attempt, attempts) => runCtx.onLog?.(
        "stderr",
        `[paperclip-runner] remote checkpoint inspection interrupted (attempt ${attempt} of ${attempts}); reading the settled state again\n`,
      ),
    );
    let checkpointable = await inspectForCheckpoint();
    // The remote runner writes its suspended lifecycle and provider state
    // before the outer process-owner RPC necessarily observes completion.
    // Allow a very small bounded visibility window without ever accepting an
    // active, incomplete, malformed, or identity-conflicting checkpoint.
    for (let attempt = 1; !checkpointable.complete && attempt < 3; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      checkpointable = await inspectForCheckpoint();
    }
    if (!checkpointable.complete) {
      const incompleteFailure = remoteCheckpointIncompleteFailure(
        settlement,
        checkpointable.incompleteReason,
      );
      await runCtx.onLog?.(
        "stderr",
        `[paperclip-runner] remote checkpoint ${incompleteFailure ? "failed" : "skipped"}: exact suspended harness state unavailable (process=${settlement} reason=${checkpointable.incompleteReason})\n`,
      );
      if (incompleteFailure) throw incompleteFailure;
      return false;
    }
    const backupSpanAttributes = {
      provider: runCtx.execution.provider.kind,
      harness: runCtx.execution.session.driverKind,
      lifecycleMode: runCtx.execution.session.lifecyclePolicy.mode,
      stateSource: "sandbox_filesystem",
      bytesTransferred: 0,
    };
    try {
      await measureNativeRunnerSpan(
        runCtx.trace,
        "session.checkpoint.persist",
        () =>
          measureNativeRunnerSpan(
            runCtx.trace,
            "harness_state.backup.persist",
            async () => {
              const backupRoot = harnessBackupRoot(root);
              mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
              const pendingRoot = resolve(
                backupRoot,
                `.pending-${randomUUID()}`,
              );
              // Reading the settled state out of the sandbox writes nothing
              // durable, so a dropped sandbox connection can repeat the whole
              // read. Without this, one reset loses the only copy of the
              // provider session when the per-turn sandbox is released.
              const captureSettledState = async () => {
                rmSync(pendingRoot, { recursive: true, force: true });
                const verified = await measureNativeRunnerSpan(runCtx.trace, "harness_state.inspect", () => inspectRemoteHarnessState("live", activeRemoteRunner));
                if (
                  !verified.complete ||
                  !verified.runnerState ||
                  !verified.providerSessionIdentity
                ) {
                  throw new Error("runner_harness_state_mismatch: checkpoint_identity_incomplete");
                }
                mkdirSync(pendingRoot, { recursive: true, mode: 0o700 });
                for (const directory of persistenceProfile.directories) {
                  const sourcePath = remotePersistencePath(directory);
                  if (!sourcePath)
                    throw new Error("runner_harness_state_mismatch: checkpoint_source_unavailable");
                  const targetPath = resolve(pendingRoot, directory.name);
                  await syncRemoteRunnerDirectoryOut({
                    runner: activeRemoteRunner,
                    sourcePath,
                    targetPath,
                    mode: 0o700,
                    excludeEntries: remoteHarnessBackupExcludeEntries(directory),
                  });
                  if (!existsSync(targetPath)) {
                    throw new Error("runner_harness_state_mismatch: checkpoint_directory_missing");
                  }
                }
                return verified.providerSessionIdentity;
              };
              try {
                const providerSessionIdentity = await retryTransientRemoteCheckpointRead(
                  captureSettledState,
                  (attempt, attempts) => runCtx.onLog?.(
                    "stderr",
                    `[paperclip-runner] remote checkpoint read interrupted (attempt ${attempt} of ${attempts}); reading the settled state again\n`,
                  ),
                );
                const effectiveCheckpointLeaseId = runCtx.remoteLeaseId ?? remoteTarget?.leaseId;
                const manifest = await buildNativeHarnessBackupManifestStreamed({
                  backupRoot: pendingRoot,
                  execution: runCtx.execution,
                  runnerInstanceId: runCtx.runnerInstanceId,
                  providerSessionIdentity,
                  sourceProviderLeaseId:
                    runCtx.remoteProviderLeaseId ??
                    sandboxLeaseAcquisition?.providerLeaseId ??
                    effectiveCheckpointLeaseId ??
                    input.durableEnvironmentLeaseId ??
                    "unknown",
                });
                if (providerArtifacts) manifest.providerArtifacts = providerArtifacts;
                backupSpanAttributes.bytesTransferred =
                  manifest.directories.reduce(
                    (total, directory) => total + directory.bytes,
                    0,
                  );
                const temporaryManifest = resolve(
                  pendingRoot,
                  "manifest.json.tmp",
                );
                const manifestPath = resolve(pendingRoot, "manifest.json");
                writeFileSync(temporaryManifest, JSON.stringify(manifest), {
                  encoding: "utf8",
                  mode: 0o600,
                });
                renameSync(temporaryManifest, manifestPath);

                if (durableStorage && backupOwner) {
                  await persistNativeHarnessBackup({ db: input.db, storage: durableStorage, owner: backupOwner,
                    scopeDigest: createHash("sha256").update(sessionScopeId).digest("hex"), root: pendingRoot,
                    transferIdleTimeoutMs: NATIVE_HARNESS_UPLOAD_IDLE_TIMEOUT_MS });
                }
                // Without durable storage the local publication below is the
                // save; its result is uncertain once it starts, so keep the
                // resume path rather than discard a backup that may exist.
                onBackupStored();
                await publishNativeHarnessBackup({
                  db: input.db, companyId: runCtx.execution.binding.companyId,
                  scopeDigest: createHash("sha256").update(sessionScopeId).digest("hex"), backupRoot, pendingRoot,
                  stamp: remoteTarget?.transport === "sandbox" && effectiveCheckpointLeaseId ? async currentRoot => {
                    await recordHarnessBackupStampForCurrentLease({
                      root: currentRoot, manifest, bytes: backupSpanAttributes.bytesTransferred,
                    }, effectiveCheckpointLeaseId);
                  } : undefined,
                });
              } finally {
                await removeNativeHarnessBackup(pendingRoot);
              }
            },
            {
              attributes: backupSpanAttributes,
            },
          ),
        { parentName: "task.settle" },
      );
    } catch (error) {
      const detail = redactSensitiveText(
        error instanceof Error ? error.message : String(error),
      )
        .replace(/[\r\n]+/g, " ")
        .slice(0, 512);
      await runCtx.onLog?.(
        "stderr",
        `[paperclip-runner] remote checkpoint failed: ${detail || "unknown failure"}\n`,
      );
      throw error;
    }
    return true;
  };
  const attachmentContext: NativeRunnerAttachmentContext = {
    checkpoint: checkpointRemoteRunner,
    trace: input.trace,
    onLog: input.onLog,
  };
  sessionAttachmentRegistrationContexts.set(sessionScopeId, input.execution.binding.runId, attachmentContext);

  const prepareExternalRunnerState =
    remoteTarget && remoteCommandRunner
      ? async () => {
          selectedRemoteMode ??= resolveRemoteRunnerTransportMode({
            target: remoteTarget,
            runnerIngressAuthorized: input.runnerIngressAuthorized === true,
            runnerPublicUrl: input.runnerPublicUrl,
          });
          await ensureRemoteRunner("none");
        }
      : undefined;
  const archiveExternalRunnerState =
    remoteCommandRunner && remoteStateDirectory && remoteSessionRoot
      ? async (archive: { archiveKey: string }) => {
          if (!/^[0-9a-f]{24}$/.test(archive.archiveKey)) {
            throw new Error("runner_remote_authority_archive_invalid");
          }
          const sourcePath = posix.join(
            remoteStateDirectory,
            "runner-state.json",
          );
          const archiveDirectory = posix.join(
            remoteSessionRoot,
            "authority-epochs",
            `epoch-${archive.archiveKey}`,
          );
          const archivedStatePath = posix.join(
            archiveDirectory,
            "runner-state.json",
          );
          const result = await remoteCommandRunner.execute({
            command: "sh",
            args: [
              "-c",
              REMOTE_RUNNER_AUTHORITY_ARCHIVE_SCRIPT,
              "paperclip-runner-authority-archive",
              sourcePath,
              archiveDirectory,
              archivedStatePath,
            ],
            bypassSession: true,
            timeoutMs: 10_000,
          });
          if (result.exitCode !== 0 || result.timedOut) {
            throw new Error("runner_remote_authority_archive_failed");
          }
          let archivedState: Record<string, unknown>;
          try {
            archivedState = record(
              JSON.parse(
                Buffer.from(
                  result.stdout.replace(/\s+/g, ""),
                  "base64",
                ).toString("utf8"),
              ),
            );
          } catch {
            throw new Error("runner_remote_authority_archive_failed");
          }
          // A resumed rotation never prepared the host before this move, so
          // the launch's host preparation must find the state here.
          archivedRotationRunnerStatePath = archivedStatePath;
          return archivedState;
        }
      : undefined;

  const inheritControllerNetworkSettings = !(await hostProcessesRestricted());
  const remoteProcessLauncher =
    remoteTarget && remoteCommandRunner && remoteBinary && remoteStateDirectory
      ? createRemoteRunnerProcessLauncher({
          target: remoteTarget,
          runner: remoteCommandRunner,
          remoteBinary,
          processIdentityPath: posix.join(
            remoteStateDirectory,
            "runner-process.identity",
          ),
          stateDirectory: remoteStateDirectory,
          diagnosticsDirectory: posix.join(remoteSessionRoot!, "diagnostics"),
          runnerInstanceId: stagedRecovery?.targetIdentity.runnerInstanceId ?? effectiveRunnerInstanceId,
          diskReservePath: remoteRunnerDiskReservePath(remoteTarget),
          ensureArtifact: spec => {
            const sourceRun = spec.nativeRunner && spec.nativeRunner.identity.runId !== input.execution.binding.runId;
            const isolatedCodex = input.execution.provider.kind === "codex"
              && !("homeMode" in input.execution && input.execution.homeMode === "preconfigured");
            return ensureRemoteRunner(sourceRun ? isolatedCodex ? "recovery" : "none" : "launch");
          },
          onSpawn: input.onSpawn,
          onLog: input.onLog,
          trace: input.trace,
          onRunnerProcessSpawned: () => resolveRemoteRunnerProcessSpawned?.(),
        })
      : undefined;
  const runnerExecution: NativeExecutionInput = remoteTarget
    ? {
        ...input.execution,
        workspace: {
          ...input.execution.workspace,
          cwd: remoteTarget.remoteCwd,
        },
      }
    : input.execution;
  const preconfiguredHome = "homeMode" in input.execution && input.execution.homeMode === "preconfigured";
  const isGrok = input.execution.provider.kind === "acpx" && input.execution.provider.agent === "grok";
  const isAntigravity = input.execution.provider.kind === "acpx" && input.execution.provider.agent === "antigravity";
  let effectiveRunnerEnvironmentBase: NodeJS.ProcessEnv = {
    ...(isGrok || isAntigravity
      ? runnerEnvironment ?? {}
      : resolveNativeProviderEnvironment(input.execution.provider, runnerEnvironment, remoteTarget)),
  };
  const grokCredential = isGrok ? await prepareGrokRunnerCredentials({
    companyId: input.execution.binding.companyId, environment: effectiveRunnerEnvironmentBase, remote: Boolean(remoteTarget),
    managedHome: input.managedAiCredentialHome,
  }) : null;
  if (grokCredential) effectiveRunnerEnvironmentBase = grokCredential.environment;
  const antigravityCredential = isAntigravity ? await prepareAntigravityRunnerCredentials({
    environment: effectiveRunnerEnvironmentBase, remote: Boolean(remoteTarget), managedHome: input.managedAiCredentialHome,
    lifecycleMode: input.execution.session.lifecyclePolicy.mode, accountEmail: input.managedAiAccountEmail,
  }) : null;
  if (antigravityCredential) effectiveRunnerEnvironmentBase = antigravityCredential.environment;
  // The server-held tool authority owns this credential. Do not deliver a
  // duplicate HTTP MCP server or its bearer token to the provider.
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_NATIVE_MCP_NAME;
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_NATIVE_MCP_URL;
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_NATIVE_MCP_TOKEN;
  // This authority bit is derived only from the selected execution target.
  // Never let an agent, environment binding, or host variable disable the
  // Codex sandbox for a local runner by supplying the same key.
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_RUNNER_EXTERNAL_SANDBOX;
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_RUNNER_HOME_MODE;
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME;
  delete effectiveRunnerEnvironmentBase.PAPERCLIP_ACPX_AUTH_JSON_FILE;
  if (preconfiguredHome) {
    if (remoteCommandRunner) {
      const home = await readRemoteUserHome(remoteCommandRunner);
      // Paths from the controller's account cannot select a remote account's config.
      const hostPathKeys = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]);
      const configured = configuredEnvironment(effectiveRunnerEnvironmentBase);
      for (const key of hostPathKeys) delete effectiveRunnerEnvironmentBase[key];
      if (configured.PAPERCLIP_CONFIGURED_ENV_KEYS !== undefined) {
        effectiveRunnerEnvironmentBase.PAPERCLIP_CONFIGURED_ENV_KEYS = JSON.stringify(
          Object.keys(configured).filter(key => key !== "PAPERCLIP_CONFIGURED_ENV_KEYS" && key !== "PAPERCLIP_SECRET_ENV_KEYS" && !hostPathKeys.has(key)),
        );
      }
      effectiveRunnerEnvironmentBase.HOME = home;
    } else {
      effectiveRunnerEnvironmentBase.HOME ??= userInfo().homedir;
    }
  }
  if (preconfiguredHome) effectiveRunnerEnvironmentBase.PAPERCLIP_RUNNER_HOME_MODE = "preconfigured";
  const cursorCloudRuntime = input.execution.provider.kind === "cursor_cloud"
    ? prepareCursorCloudRuntime({ db: input.db, execution: input.execution, root, environment: effectiveRunnerEnvironmentBase,
        authorityCurrent: () => sessionToolAuthorityEpochs.get(sessionScopeId) === authorityEpoch }) : null;
  if (cursorCloudRuntime) effectiveRunnerEnvironmentBase = cursorCloudRuntime.environment;
  const azureFoundryRuntime = input.execution.provider.kind === "azure_foundry"
    ? await prepareAzureFoundryRuntime({
        db: input.db,
        execution: input.execution as AzureFoundryExecutionInput,
        environment: effectiveRunnerEnvironmentBase,
        runnerPublicUrl: input.runnerPublicUrl,
      })
    : null;
  if (azureFoundryRuntime) effectiveRunnerEnvironmentBase = azureFoundryRuntime.environment;
  const effectiveRunnerEnvironment: NodeJS.ProcessEnv = remoteRuntimeRoot
    ? {
        ...effectiveRunnerEnvironmentBase,
        // The provider home is runner-owned state, not the execution workspace.
        // Codex's permission profile explicitly denies HOME and CODEX_HOME. If
        // either points at remoteCwd, that deny rule shadows the workspace write
        // grant and the provider cannot initialize its shell sandbox or edit.
        ...(preconfiguredHome ? {} : {
          HOME: posix.join(remoteRunnerFilesystemRoot!, "codex-home"),
          CODEX_HOME: posix.join(remoteRunnerFilesystemRoot!, "codex-home"),
        }),
        PAPERCLIP_WORKSPACE_CWD: remoteTarget!.remoteCwd,
        ...(remoteTarget!.transport === "sandbox"
          ? { PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1" }
          : {}),
      }
    : {
        ...effectiveRunnerEnvironmentBase,
        PAPERCLIP_WORKSPACE_CWD: input.execution.workspace.cwd,
      };
  const archiveContinuityState = async (
    previous?: PersistedNativeSession,
    options?: {
      verifiedRemoteStagedStop?: Awaited<ReturnType<typeof stopRemoteRunnerForReplacement>> | null;
    },
  ) => {
    const provenRemoteStagedStop = options?.verifiedRemoteStagedStop === "absent_confirmed"
      || options?.verifiedRemoteStagedStop === "stopped"
      || options?.verifiedRemoteStagedStop === "killed";
    if (!provenRemoteStagedStop && hasRetainedWarmTransitionEvidence(root)) {
      throw new Error("native_runner_warm_transition_recovery_unproven");
    }
    const archivedAt = Date.now();
    const archiveToken = `${archivedAt}-${randomUUID()}`;
    const archiveRoot = resolve(root, "continuity-breaks", archiveToken);
    mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
    await cursorCloudRuntime?.archiveCheckpoint(archiveRoot, previous);
    if (remoteCommandRunner && remoteSessionRoot) {
      const escapedSource = remoteSessionRoot.replaceAll("'", "'\\''");
      const archivedRemote = `${remoteSessionRoot}.continuity-break-${archiveToken}`;
      const escapedArchive = archivedRemote.replaceAll("'", "'\\''");
      const result = await remoteCommandRunner.execute({
        command: "sh",
        args: [
          "-c",
          `if test -d '${escapedSource}'; then mv '${escapedSource}' '${escapedArchive}'; fi`,
        ],
        bypassSession: true,
        timeoutMs: 30_000,
      });
      if (result.exitCode !== 0 || result.timedOut) {
        // The local continuity state has not moved yet. Keep the bounded,
        // redacted remote output: it is the only evidence of why the move
        // failed and how much of the remote session folder it changed.
        const output = redactSensitiveText(`${result.stderr ?? ""}\n${result.stdout ?? ""}`).trim().slice(-512);
        throw new Error(
          `runner_continuity_break_archive_failed: exit=${result.exitCode} timedOut=${result.timedOut}${output ? ` ${output}` : ""}`,
        );
      }
    }
    noteNativeRunnerEvidence(archivedAt);
    moveNativeContinuityState(root, archiveRoot);
    remotePrepared = false;
    retainProviderPack = false;
    legacyProviderContinuity = false;
    providerArtifacts = undefined;
    openCodeLaunchArtifacts = undefined;
    providerPackAuthority = selectProviderPackAuthority(false);
    expectedProviderPackManifest = providerPackAuthority?.manifest ?? null;
    providerPackVerified = false;
  };
  const localRecoveryProcess =
    input.restartRecovery?.kind === "reattach_existing_runner"
      ? input.restartRecovery.process
      : null;
  const warmVerification = input.remoteWarmRecovery
    ? await verifyRemoteWarmRunnerOrSettledExit({
        remoteWarmRecovery: input.remoteWarmRecovery,
        target,
        normalizedSessionId: nativeSessionKey(input.execution),
      })
    : null;
  const settledWarmRelaunch = warmVerification?.settledWarmRelaunch === true;
  const adoptedProcess =
    stagedRecovery && input.restartRecovery?.kind === "reattach_remote_runner"
      ? await verifyStagedRemoteRunner({ recovery: stagedRecovery, execution: input.execution, target, claim: input.restartRecovery })
      : warmVerification
      ? warmVerification.adoptedProcess
      : input.restartRecovery?.kind === "reattach_remote_runner"
      ? await verifyRemoteRunnerOrSettledExit({
          claim: input.restartRecovery,
          target,
          identity: durableIdentity ?? {},
          runId: input.execution.binding.runId,
          normalizedSessionId: nativeSessionKey(input.execution),
          providerAttempt: input.restartRecovery.providerAttempt,
          controlPlaneRoot: root,
          unansweredRunnerProgress: {
            controllerAckedSourceSeq: readRunnerdControllerAckedSourceSeq(root),
            onReplace: () => { replacesUnansweredLiveRunner = true; },
          },
        }).catch(error => {
          throw withRemoteRunnerTurnProof(error, root);
        })
      : target.kind === "local" && localRecoveryProcess
        ? {
            ...localRecoveryProcess,
            isAlive: () => recoveryProcessMayBeAlive(localRecoveryProcess),
            signal: (signal: NodeJS.Signals) =>
              signalVerifiedRecoveryProcess(localRecoveryProcess, signal),
          }
        : undefined;
  if ((input.restartRecovery?.kind === "reattach_remote_runner" || settledWarmRelaunch) && !adoptedProcess) {
    // Bind the relaunch to the pack this session was admitted with (the saved
    // authority, verified as an exact installed identity), never a newer one.
    relaunchesSettledRemoteRunner = true;
    if (requiresRemoteProviderPack) {
      if (artifactStorage && !providerArtifacts && durableBinding !== null && durableIdentityMatchesSession(durableIdentity, input.execution)) {
        providerArtifacts = await recordedSessionProviderArtifacts(input.db, input.execution, durableIdentity.runId);
        if (providerArtifacts) legacyProviderContinuity = false;
      }
      if (adoptingPersistedRemoteRunner || providerArtifacts) {
        providerPackAuthority = selectProviderPackAuthority(true);
        expectedProviderPackManifest = providerPackAuthority?.manifest
          ?? providerArtifacts?.manifest as RemoteProviderPackManifest
          ?? expectedProviderPackManifest;
      }
    }
  }
  if (adoptedProcess && remoteTarget) {
    const markSpawned = resolveRemoteRunnerProcessSpawned as (() => void) | null;
    markSpawned?.();
  }
  const executeCurrentToolAuthority = (
    call: Parameters<SessionAuthorityEpoch["execute"]>[0],
  ) => {
    const current = sessionToolAuthorityEpochs.get(sessionScopeId);
    if (!current) throw new Error("native_session_tool_authority_unavailable");
    const attachmentRunId = runnerControlPlane?.store?.state.identity.runId;
    if (attachmentRunId && attachmentRunId !== current.runId) {
      throw new NativeRunnerSourceReconciliationRequiredError("semantic");
    }
    return current.execute(call);
  };
  if (requiresRemoteProviderPack) {
    await prepareNativeRemoteRunner({ target, runnerIngressAuthorized: input.runnerIngressAuthorized === true,
      runnerPublicUrl: input.runnerPublicUrl, runnerCaBundlePath: input.runnerCaBundlePath,
      runId: input.execution.binding.runId, prepareRemote: prepareRemoteRunner });
  }
  const diagnosticOwner = { companyId: input.execution.binding.companyId,
    runId: input.execution.binding.runId, sessionScope: nativeSessionScopeKey(input.execution) };
  const diagnostics = new NativeSessionDiagnostics(diagnosticOwner, diagnosticOwner,
    (owner, diagnosticKind) => logger.info({ companyId: owner.companyId, runId: owner.runId, diagnosticKind }, "Native session diagnostic without an active run recorder"),
    owner => logger.warn({ companyId: owner.companyId, runId: owner.runId }, "Native session diagnostic recording failed"));
  const diagnosticLease = diagnostics.activate(diagnosticOwner, input.onLog);
  input.onDiagnosticLease?.(diagnosticLease);
  const credentials = prepareNativeCredentialWriteback({
    runId: input.execution.binding.runId, db: input.db, companyId: input.execution.binding.companyId, binding: input.managedAiCredentialWriteback,
    provider: input.execution.provider, sessionId: nativeSessionKey(input.execution), root, preconfiguredHome,
    destinationHome: grokCredential ? grokCredential.home : input.managedAiCredentialHome, antigravityCredential,
    remote: remoteRunnerFilesystemRoot && remoteCommandRunner ? { root: remoteRunnerFilesystemRoot, runner: remoteCommandRunner } : undefined,
  });
  const credentialUpdates = credentials && createNativeCredentialUpdateOwner(event => appendNativeCredentialUpdate(input.db, {
    companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
    normalizedSessionId: nativeSessionKey(input.execution), runnerInstanceId: effectiveRunnerInstanceId, event, liveWriteback: credentials.liveWriteback,
  }));
  const onSpawn: typeof input.onSpawn = input.toolCatalogStartup?.mode === "initial" && assignedMcpTools?.directToolNames?.length
    ? async meta => {
        await input.onSpawn?.(meta);
        launchedProcess = meta;
      }
    : input.onSpawn;
  const buildBackend = () => createNativeSessionBackend(runnerExecution, {
    retainedSystemInstructions,
    runnerInstanceId:
      retainedTransition?.runnerInstanceId ?? input.runnerInstanceId,
    environment: effectiveRunnerEnvironment,
    observability: input.observability,
    workingDirectoryAuthority: remoteTarget
      ? "remote_runner"
      : "local_filesystem",
    onSpawn,
    dynamicTools,
    completionFeedback: async (result) => {
      const current = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (!current) throw new Error("native_session_tool_authority_unavailable");
      await current.definitions(); // Reject a revoked run authority before reading task state.
      return nativeCompletionFeedback(input.db, current.runId, result);
    },
    dynamicToolHandler: executeCurrentToolAuthority,
    acpxDynamicToolHandler: executeCurrentToolAuthority,
    opencodeRuntimeDirectory: resolve(
      resolvePaperclipInstanceRoot(),
      "runtime",
      "paperclip-runner",
      "opencode",
    ),
    acpxRuntimeDirectory: resolve(
      resolvePaperclipInstanceRoot(),
      "runtime",
      "paperclip-runner",
      "acpx",
    ),
    codexTransportFactory: (recoveryContext) => {
      const bundle = createRunnerdCodexTransport({
        ...(input.recoveryPurpose === "stop_cleanup" ? { recoveryPurpose: "stop_cleanup" as const } : {}),
        measureOperation: measureAttachOperation,
        recordTimingReceipt: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? recordRunnerTimingReceipt : undefined,
        // Remote launchers record their own stage and launch spans.
        onStartupStep: (step: Parameters<typeof recordNativeRunnerStartupStep>[1]) =>
          recordNativeRunnerStartupStep(input.trace, step, remoteTarget ? "remote" : "local"),
        onSpawn,
        ...(input.execution.provider.kind === "codex" ? { disableCodexWebSearch: "webSearch" in input.execution.provider && input.execution.provider.webSearch === "disabled" } : {}),
        homeMode: preconfiguredHome ? "preconfigured" : "isolated",
        ...accountingTransportOptions,
        onCredentialsUpdated: credentialUpdates?.onCredentialsUpdated,
        provider:
          input.execution.provider.kind === "cursor_cloud" ? "cursor_cloud" : input.execution.provider.kind === "codex"
            ? "codex"
            : input.execution.provider.kind === "opencode"
              ? "opencode"
              : input.execution.provider.kind === "claude_managed"
                ? "claude_managed"
                : input.execution.provider.kind === "aws_agentcore"
                  ? "aws_agentcore"
                  : input.execution.provider.kind === "azure_foundry"
                    ? "azure_foundry"
                  : input.execution.provider.kind === "acpx"
                    ? "acpx"
                    : undefined,
        ...(input.execution.provider.kind === "acpx"
          ? {
              acpxAgent: input.execution.provider.agent,
              // Read only the server operator environment, never agent/runtime env.
              acpxCandidateProfile: input.execution.provider.agent === "pi"
                ? undefined
                : resolveAcpxQualification(input.execution.provider, process.env),
              acpxCandidateAdmission: input.execution.provider.agent === "antigravity"
                // A released profile carries no candidate grant.
                ? antigravityReleasePending() ? resolveAntigravityCandidateAdmission({ companyId: input.execution.binding.companyId, model: input.execution.provider.model,
                  target: antigravityCandidateTarget(Boolean(remoteTarget)) }, process.env) : undefined
                : input.execution.provider.agent === "kimi" && QUALIFIED_ACPX_PROFILES.kimi.qualificationStatus === "pending"
                  ? resolveKimiCandidateAdmission({ companyId: input.execution.binding.companyId, model: input.execution.provider.model,
                    target: remoteTarget ? { platform: "linux", architecture: "x64" } : { platform: process.platform, architecture: process.arch } }, process.env)
                  : undefined,
              acpxPermissionMode: input.execution.provider.permissionMode,
              acpxMode: input.execution.provider.mode,
              piThinkingLevel: input.execution.provider.piThinkingLevel,
              claudeEffort: "claudeEffort" in input.execution.provider ? input.execution.provider.claudeEffort : undefined,
              grokEffort: "grokEffort" in input.execution.provider ? input.execution.provider.grokEffort : undefined,
          grokDisableWebSearch: "grokDisableWebSearch" in input.execution.provider ? input.execution.provider.grokDisableWebSearch : undefined,
              acpxPermissionModePinned:
                input.execution.schema === "paperclip.native-execution-input.v4" ||
                input.execution.schema === "paperclip.native-execution-input.v5" ||
                input.execution.schema === "paperclip.native-execution-input.v7" ||
                input.execution.schema === "paperclip.native-execution-input.v9" || input.execution.schema === "paperclip.native-execution-input.v10",
              acpxRuntimeDirectory: remoteRunnerFilesystemRoot
                ? posix.join(remoteRunnerFilesystemRoot, "acpx")
                : resolve(
                    resolvePaperclipInstanceRoot(),
                    "runtime",
                    "paperclip-runner",
                    "acpx",
                  ),
            }
          : {}),
        ...(nativeProviderStartedTurns(input.execution.provider) ? { providerStartedTurns: true } : {}),
        ...(input.execution.provider.kind === "cursor_cloud" ? { cursorCloud: input.execution.provider.cursorCloud } : {}),
        ...(input.execution.provider.kind === "opencode"
          ? {
              opencodePermissionMode: input.execution.provider.permissionMode,
            }
          : {}),
        ...(input.execution.provider.kind === "claude_managed"
          ? {
              managedProfile: {
                ...input.execution.provider.managedProfile,
                maxSessionListCostUsd:
                  input.execution.provider.maxSessionListCostUsd,
                model: input.execution.provider.model,
              },
            }
          : {}),
        ...(input.execution.provider.kind === "aws_agentcore"
          ? {
              agentCoreProfile: {
                ...input.execution.provider.agentCoreProfile,
                maxEstimatedSessionCostUsd:
                  input.execution.provider.maxEstimatedSessionCostUsd,
                maxIterations:
                  input.execution.provider.invocationLimits.maxIterations,
                maxOutputTokens:
                  input.execution.provider.invocationLimits.maxOutputTokens,
                timeoutSeconds:
                  input.execution.provider.invocationLimits.timeoutSeconds,
                model: input.execution.provider.model,
              },
            }
          : {}),
        ...(input.execution.provider.kind === "azure_foundry"
          ? {
              azureFoundryProfile: {
                ...input.execution.provider.azureFoundryProfile,
                maxEstimatedSessionCostUsd:
                  input.execution.provider.maxEstimatedSessionCostUsd,
              },
            }
          : {}),
        ...(expectedProviderPackManifest && activeRemoteProviderPackRoot
          ? {
              providerPackRoot: activeRemoteProviderPackRoot,
              providerNodeCommand: posix.join(
                activeRemoteProviderPackRoot,
                expectedProviderPackManifest.payload.artifacts.nodeCommand.path,
              ),
              providerNodeCommandSha256:
                expectedProviderPackManifest.payload.artifacts.nodeCommand
                  .sha256,
              providerPackAuthorityDigest: expectedProviderPackManifest.digest,
              opencodeCommand: posix.join(
                activeRemoteProviderPackRoot,
                expectedProviderPackManifest.payload.artifacts
                  .opencodeExecutable.path,
              ),
              opencodeCommandSha256:
                expectedProviderPackManifest.payload.artifacts
                  .opencodeExecutable.sha256,
              opencodeProxyPath: posix.join(
                activeRemoteProviderPackRoot,
                expectedProviderPackManifest.payload.artifacts.opencodeProxy
                  .path,
              ),
              opencodeProxySha256:
                expectedProviderPackManifest.payload.artifacts.opencodeProxy
                  .sha256,
              acpxSidecarPath: posix.join(
                activeRemoteProviderPackRoot,
                expectedProviderPackManifest.payload.artifacts.acpxSidecar.path,
              ),
              acpxSidecarSha256:
                expectedProviderPackManifest.payload.artifacts.acpxSidecar
                  .sha256,
            }
          : {}),
        ...(openCodeLaunchArtifacts ? {
          providerPackRoot: openCodeLaunchArtifacts.root,
          providerNodeCommand: openCodeLaunchArtifacts.paths.nodeCommand,
          providerNodeCommandSha256: expectedProviderPackManifest!.payload.artifacts.nodeCommand.sha256,
          opencodeCommand: openCodeLaunchArtifacts.paths.opencodeExecutable,
          opencodeCommandSha256: expectedProviderPackManifest!.payload.artifacts.opencodeExecutable.sha256,
          opencodeProxyPath: openCodeLaunchArtifacts.paths.opencodeProxy,
          opencodeProxySha256: expectedProviderPackManifest!.payload.artifacts.opencodeProxy.sha256,
          providerPackAuthorityDigest: expectedProviderPackManifest!.digest,
        } : {}),
        stateDirectory: root,
        inheritControllerNetworkSettings,
        runnerBinary: controllerRunnerBinary,
        runnerArtifact: input.controllerPersistence?.runnerArtifact ?? providerPackAuthority?.runnerArtifact,
        recoverSemanticToolInput: createSessionSemanticToolInputRecovery({
          sessionScopeId,
          authorityEpoch,
          remoteWarmRecoveryIdentity: input.remoteWarmRecovery?.identity,
        }),
        codexCommand: remoteCodexBinary ?? undefined,
        sourceCodexHome: remoteTarget
          ? resolveSourceCodexHome(runnerEnvironment ?? buildNativeProviderEnvironment({}))
          : undefined,
        runnerReconnectGraceMs: remoteTarget ? REMOTE_RUNNER_RECONNECT_GRACE_MS : undefined,
        // A controller's bounded reconnect attempt is not the remote owner's
        // lifetime. Retain it through restarts until its authenticated lease
        // expires or explicit Stop/suspension proves that execution ended.
        // A warm local runner outlives its turn; bound it if its controller dies.
        runnerProcessReconnectGraceMs: remoteTarget ? null : localRunnerProcessReconnectGraceMs(input.execution.session.lifecyclePolicy),
        environment: effectiveRunnerEnvironment,
        observability: input.observability,
        onDiagnostic: message => diagnostics.record(
          `[paperclip-runner] runnerd diagnostic: ${redactSensitiveText(message).slice(-4_096)}\n`,
        ),
        lifecyclePolicy: input.execution.session.lifecyclePolicy,
        runtimeContext:
          "runtimeContext" in input.execution
            ? input.execution.runtimeContext
            : null,
        runnerRuntimeContext: remoteRuntimeContext,
        deferRemoteSkills: remoteRunnerFilesystemRoot !== null && !!runtimeContextSource,
        baseInstructions: recoveryContext?.baseInstructions,
        runnerFilesystemRoot: remoteRunnerFilesystemRoot ?? undefined,
        resumeWorkingDirectory: runnerExecution.workspace.cwd,
        externallySandboxed: remoteTarget?.transport === "sandbox",
        opencodeRuntimeDirectory: remoteRunnerFilesystemRoot
          ? posix.join(remoteRunnerFilesystemRoot, "opencode")
          : undefined,
        resumeDynamicTools: dynamicTools,
        resumeCompletionContract: {
          revision: input.execution.completionContract.contract.revision,
          criterionIds:
            input.execution.completionContract.contract.criteria.map(
              (criterion) => criterion.id,
            ),
        },
        resumeActiveTurnId:
          recoveryContext?.persistedSession?.activeTurnId ?? null,
        resumeProviderSession: recoveryContext?.persistedSession,
        providerRecoveryPolicy:
          antigravityForcesSameSessionRecovery(input.execution.provider)
            ? "same_session_only"
            : recoveryContext?.providerRecoveryPolicy ??
          (input.execution.provider.kind === "acpx" &&
          input.execution.interactionResponses.length > 0
            ? "allow_replacement_after_governed_wait"
            : undefined),
        prpIdentity: stagedRecovery ? stagedRecovery.targetIdentity : input.remoteWarmRecovery ? {
          runnerInstanceId: input.remoteWarmRecovery.identity.runnerInstanceId,
          environmentLeaseId: input.remoteWarmRecovery.identity.environmentLeaseId,
          runId: input.remoteWarmRecovery.identity.runId,
          normalizedSessionId: input.remoteWarmRecovery.identity.normalizedSessionId,
          turnId: input.remoteWarmRecovery.identity.turnId,
          itemId: input.remoteWarmRecovery.identity.itemId,
        } : input.restartRecovery?.kind === "reattach_remote_runner" ? {
          // Reattachment verified all six durable fields against the surviving
          // Runner. Warm handoff uses opaque attachment turn/item IDs; deriving
          // replacements from runId would request a different same-run authority.
          runnerInstanceId: durableIdentity!.runnerInstanceId as string,
          environmentLeaseId: durableIdentity!.environmentLeaseId as string,
          runId: durableIdentity!.runId as string,
          normalizedSessionId: durableIdentity!.normalizedSessionId as string,
          turnId: durableIdentity!.turnId as string,
          itemId: durableIdentity!.itemId as string,
        } : {
          runnerInstanceId: effectiveRunnerInstanceId,
          environmentLeaseId: effectiveEnvironmentLeaseId,
          runId: input.execution.binding.runId,
          normalizedSessionId:
            input.execution.session.normalizedSessionId ??
            `session-${input.execution.binding.runId}`,
          turnId: `turn-${input.execution.binding.runId}`,
          itemId: `item-${input.execution.binding.runId}`,
        },
        warmTransitionRegistrationMode: stagedRecovery && remoteTarget?.transport === "sandbox" &&
          remoteTarget.effectiveCapabilities?.runnerWebSocketIngress === true
          ? "routed_same_endpoint"
          : retainedTransition || stagedRecovery ? "routed_connect" : undefined,
        authorizeWarmTransitionRecovery: stagedRecovery
          ? async () => {
              if (!stagedRecoveryPending) return;
              const current = await verifyStagedAttachmentRestart(input, stagedRecovery, "warm_authorization");
              if (!current || current.templateDigest !== stagedRecovery.templateDigest) {
                throw nativeStagedAttachmentRefusal({ check: "warm_authorization", refusedBy: ["template_changed"] });
              }
            }
          : retainedTransition
          ? async (
              stage:
                "before_bootstrap" | "before_spawn" | "before_authentication",
            ) => {
              if (!recoveryPending) return;
              const current = await verifyWarmTransitionRestart(input);
              if (
                current.transitionId !== retainedTransition.transitionId ||
                (stage === "before_bootstrap" &&
                  current.stateFingerprint !==
                    retainedTransition.stateFingerprint)
              ) {
                throw new Error(
                  "native_runner_warm_transition_recovery_unproven",
                );
              }
            }
          : undefined,
        onWarmTransitionRecoveryCompleted: retainedTransition
          ? (completed: { transitionId: string }) => {
              // Only the package's fresh completed new-authority snapshot can
              // reach this callback. A tombstone or caller hint cannot retire
              // the server's pending-recovery admission checks.
              if (completed?.transitionId !== retainedTransition.transitionId) {
                throw new Error(
                  "native_runner_warm_transition_recovery_unproven",
                );
              }
              recoveryPending = false;
            }
          : undefined,
        ...createNativeRunnerExecutionDriver({
          process: {
            runnerStateDirectory: remoteStateDirectory,
            readRunnerState:
              remoteStateDirectory && remoteCommandRunner
                ? async () => {
                    try {
                      return await readRemoteRunnerState({
                        runner: remoteCommandRunner,
                        stateDirectory: remoteStateDirectory,
                      });
                    } catch (error) {
                      const fallback = archivedRotationRunnerStatePath;
                      // Consult the archived predecessor snapshot only before
                      // controller authority rotates to the current run; once
                      // rotated, close/suspension checks must read live state.
                      if (!fallback || readRunnerdDurableIdentity(root, true)?.runId === input.execution.binding.runId) {
                        throw error;
                      }
                      return readRemoteRunnerState({
                        runner: remoteCommandRunner,
                        stateDirectory: posix.dirname(fallback),
                      });
                    }
                  }
                : undefined,
            prepareExternalRunnerState,
            archiveExternalRunnerState,
            runnerProcessLauncher: remoteProcessLauncher,
            adoptExistingRunner: adoptedProcess,
          },
          target,
          controllerPersistence: input.controllerPersistence ? nativeRunnerCheckpointPersistence(
            input.db, input.controllerPersistence.bootId, () => {
              return (sessionToolAuthorityEpochs.get(sessionScopeId) ?? authorityEpoch).runId;
            }, detachNativeSessionsForRestart) : undefined,
          binding: input.remoteWarmRecovery
            ? { ...input.execution.binding, runId: input.remoteWarmRecovery.identity.runId }
            : input.execution.binding,
          runnerIngressAuthorized: input.runnerIngressAuthorized,
          runnerPublicUrl: input.runnerPublicUrl,
          runnerCaBundlePath: input.runnerCaBundlePath,
          prepareRemote: prepareRemoteRunner,
          processStarted: remoteRunnerProcessSpawned,
          checkpoint: checkpointRemoteRunner,
          trace: input.trace,
          onLog: input.onLog,
          resolveAttachmentRegistrationContext: runId =>
            sessionAttachmentRegistrationContexts.get(sessionScopeId, runId),
          mapCaBundle: sourcePath => {
            if (!remoteBinary) return sourcePath;
            const targetPath = posix.join(posix.dirname(remoteBinary), "runner-ca-bundle.pem");
            remoteCaBundleMapping = { sourcePath, targetPath };
            return targetPath;
          },
          beforeConnect: async (_identity, authority) => {
            runnerControlPlane = authority;
            await input.remoteWarmRecovery?.revalidate();
            if (stagedRecovery && authority.store.state.stagedRunAttachment) {
              const current = await verifyStagedAttachmentRestart(input, stagedRecovery, "connect_recheck");
              const refusedBy: NativeStagedAttachmentRefusal[] = [];
              if (!current || current.templateDigest !== stagedRecovery.templateDigest) refusedBy.push("template_changed");
              if (!current || nativeSha256(current.targetIdentity) !== nativeSha256(stagedRecovery.targetIdentity)) {
                refusedBy.push("target_identity_changed");
              }
              if (refusedBy.length) throw nativeStagedAttachmentRefusal({ check: "connect_recheck", refusedBy });
            }
            if (retainedTransition && recoveryPending) {
              const current = await verifyWarmTransitionRestart(input);
              if (current.stateFingerprint !== retainedTransition.stateFingerprint) {
                throw new Error("native_runner_warm_transition_recovery_unproven");
              }
            }
          },
        }),
      });
      return antigravityCredential?.home ? bindAntigravityTransportRetirement(bundle) : bundle.transport;
    },
  });
  let backend = buildBackend();
  const boundManagedSessions = new WeakSet<NativeSession>();
  const wrapManagedSession = (session: NativeSession): NativeSession => {
    credentialUpdates?.bindSession(session);
    if (cursorCloudRuntime && !boundManagedSessions.has(session)) {
      boundManagedSessions.add(session);
      const close = session.close.bind(session);
      session.close = async (options) => { cursorCloudRuntime.unregister(); return close(options); };
      const cancel = session.cancel?.bind(session);
      if (cancel) session.cancel = (...args) => { cursorCloudRuntime.unregister(); return cancel(...args); };
      const detach = session.detachControllerForRestart?.bind(session);
      if (detach) session.detachControllerForRestart = async () => { cursorCloudRuntime.unregister(); return detach(); };
    }
    if (azureFoundryRuntime && !boundManagedSessions.has(session)) {
      boundManagedSessions.add(session);
      const close = session.close.bind(session);
      session.close = async (options) => {
        try {
          return await close(options);
        } finally {
          azureFoundryRuntime.revoke();
        }
      };
      const cancel = session.cancel?.bind(session);
      if (cancel) session.cancel = (...args) => { azureFoundryRuntime.revoke(); return cancel(...args); };
      const detach = session.detachControllerForRestart?.bind(session);
      if (detach) {
        session.detachControllerForRestart = async () => {
          try {
            return await detach();
          } finally {
            azureFoundryRuntime.revoke();
          }
        };
      }
    }
    if (credentials?.bindTurn && !boundManagedSessions.has(session)) {
      boundManagedSessions.add(session);
      return credentials.bindTurn(session);
    }
    return session;
  };
  input.executionContext?.signal.throwIfAborted();
  const priorAuthorityEpoch = sessionToolAuthorityEpochs.get(sessionScopeId);
  if (priorAuthorityEpoch && priorAuthorityEpoch !== authorityEpoch) {
    priorAuthorityEpoch.revoke();
  }
  sessionToolAuthorityEpochs.set(sessionScopeId, authorityEpoch);
  const recordAdmittedProviderPack = async (session: NativeSession, identity: Parameters<NativeSessionBackend["openSession"]>[0]["identity"], retained: boolean) => {
    if (retained && remoteTarget && requiresRemoteProviderPack) {
      const sourceRunId = input.remoteWarmRecovery?.identity.runId ?? durableIdentity?.runId;
      if (typeof sourceRunId === "string" && sourceRunId) {
        try {
          await rememberRecoveredNativeProviderPack(input.db, session, { identity, sourceRunId,
            runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
            source: input.providerPackAdmissionSource,
            onRefused: async reason => {
              logger.warn({ runId: input.execution.binding.runId, sourceRunId, reason }, "saved provider-pack admission was not reused");
              await input.onLog?.("stderr", `[paperclip-runner] saved provider-pack admission was not reused (reason=${reason})\n`);
            } });
        } catch {
          try { await input.onLog?.("stderr", "[paperclip-runner] prior provider-pack admission receipt is unavailable\n"); } catch {}
        }
      }
    } else if (providerPackVerified && providerPackAuthority && expectedProviderPackManifest) {
      rememberAdmittedNativeProviderPack(session, { identity, manifest: expectedProviderPackManifest,
        runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId });
    }
    if (providerPackVerified && providerPackAuthority) {
      await recordAdmittedRemoteProviderPack(providerPackAuthority, message => input.onLog?.("stderr", message));
    }
  };
  let replacementBackend: ManagedRunnerdBackend | null = null;
  const standardWarmAttachState: WarmAttachReusableState = {
    assignedMcpKey,
    assignedMcpTokenDigest,
    assignedMcpHandle,
    descriptor: () => backend.descriptor(),
    providerKind: input.execution.provider.kind,
    providerAgent: input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined,
    targetKind: target.kind,
    usesPluginTask: false,
    remoteCwd: remoteTarget?.remoteCwd,
    remoteTransport: remoteTarget?.transport,
    remoteEnvironmentId: remoteTarget?.environmentId ?? null,
    remoteProviderKey: remoteTarget?.transport === "sandbox" ? (remoteTarget.providerKey ?? undefined) : undefined,
    remoteLeaseId: remoteTarget?.transport === "sandbox" ? (remoteTarget.leaseId ?? undefined) : undefined,
    remoteProviderLeaseId: remoteTarget?.transport === "sandbox" ? (remoteTarget.sandboxLeaseAcquisition?.providerLeaseId ?? undefined) : undefined,
    createRemoteCheckpoint: remoteTarget && remoteCommandRunner ? createRunCheckpointRemoteRunner : undefined,
    remoteCredentialTarget: remoteRunnerFilesystemRoot && remoteCommandRunner
      ? { root: remoteRunnerFilesystemRoot, runner: remoteCommandRunner }
      : undefined,
    preconfiguredHome,
    hasAntigravityOrGrokOrCursorCloud: Boolean(antigravityCredential || grokCredential || cursorCloudRuntime),
    remoteWorkspaceBindings,
    managedAiCredentialHome: input.managedAiCredentialHome,
    managedAiAccountIdentity: input.managedAiAccountIdentity,
    managedAiCredentialIdentity: input.managedAiCredentialIdentity,
    hasManagedAiCredentialWriteback: Boolean(input.managedAiCredentialWriteback),
    installableRoutinesEnabled: input.installableRoutinesEnabled === true,
    codeModeEnabled: input.codeModeEnabled === true,
    interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled === true,
    isNativeReview: Boolean(nativeReview),
    isReleased: () => assignedMcpHandle.isClosed(),
    claim: () => assignedMcpHandle.claimForWarmSession(),
    release: () => assignedMcpHandle.releaseWarmSession(),
  };
  const managedBackend = {
    get warmAttachState() {
      return replacementBackend?.warmAttachState ?? standardWarmAttachState;
    },
    bindManagedSession: (session, options) => replacementBackend
      ? replacementBackend.bindManagedSession(session, options) : wrapManagedSession(session),
    providerTurnNeverIssued: () => replacementBackend?.providerTurnNeverIssued
      ? replacementBackend.providerTurnNeverIssued()
      : runnerControlPlane !== undefined && runnerdStateHasNoProviderTurn(runnerControlPlane.store.state as unknown as Record<string, unknown>),
    providerAdmissionRequired: () => replacementBackend?.providerAdmissionRequired
      ? replacementBackend.providerAdmissionRequired()
      : Boolean(artifactStorage && (providerArtifacts || !legacyProviderContinuity && !liveProviderRecovery)),
    providerAdmissionPersisted: artifactStorage ? async (stop?: AbortSignal) => {
      if (replacementBackend) return replacementBackend.providerAdmissionPersisted?.(stop);
      const backupOwner = sessionHarnessBackupOwners.get(authorityEpoch);
      if ((liveProviderRecovery || legacyProviderContinuity) && !providerArtifacts) return;
      if (!backupOwner || !expectedProviderPackManifest || !remoteCommandRunner) {
        throw new Error("native_provider_artifacts_admission_missing");
      }
      if (providerArtifacts) {
        await retainExistingNativeProviderArtifacts({ db: input.db, owner: backupOwner, receipt: providerArtifacts });
        return;
      }
      if (!openCodeLaunchArtifacts) throw new Error("native_provider_artifacts_admission_missing");
      const signal = providerArtifactsSignal(stop);
      if (!remoteTarget) throw new Error("native_provider_artifacts_admission_missing");
      const launch = openCodeLaunchArtifacts, manifest = expectedProviderPackManifest;
      crashPoint("native.provider_artifacts.before_capture", { fail: () =>
        new NativeProviderArtifactTransferTimeoutError("upload", nativeProviderArtifactTransferBounds.minimumStepMs, 0) });
      const reuse = () => retainReadyNativeProviderArtifacts({ db: input.db, owner: backupOwner, manifest,
        launchRoot: launch.root, accountUid: launch.accountUid });
      providerArtifacts = await reuse() ?? await shareNativeProviderArtifactCapture({
        key: `${input.execution.binding.companyId}:${manifest.digest}`, signal, reuse,
        capture: (captureSignal, hold) => captureRemoteNativeProviderArtifacts({ runner: remoteCommandRunner,
          remoteCwd: remoteTarget.remoteCwd, launch, manifest, signal: captureSignal, context: input.executionContext, hold },
          source => retainNativeProviderArtifacts({ db: input.db, storage: artifactStorage, owner: backupOwner, source,
            signal: captureSignal })),
      });
    } : undefined,
    bindDiagnosticSession: session => {
      if (replacementBackend) return replacementBackend.bindDiagnosticSession?.(session);
      const retained = nativeSessionDiagnostics(session);
      if (retained && retained !== diagnostics) {
        const lease = retained.activate(diagnosticOwner, input.onLog);
        input.onDiagnosticLease?.(lease);
      } else diagnostics.bind(session);
    },
    sessionCheckpointPersisted: snapshot => {
      if (replacementBackend) return replacementBackend.sessionCheckpointPersisted?.(snapshot);
      const staged = runnerControlPlane?.store.state.stagedRunAttachment;
      if (staged && snapshot.identity.runId === staged.targetIdentity.runId &&
          snapshot.identity.sessionId === staged.targetIdentity.normalizedSessionId) {
        if (runnerControlPlane!.markStagedTargetCheckpointPublished(staged.targetIdentity)) {
          stagedRecoveryPending = false;
        }
      }
    },
    descriptor: () => (replacementBackend ?? backend).descriptor(),
    openSession: async (sessionInput) => {
      cursorCloudRuntime?.register();
      try {
        const session = await openWithCatalog(sessionInput, backend, async () => {
          dynamicTools = await authorityEpoch.definitions();
          return backend = buildBackend();
        }, async () => {
          await archiveContinuityState();
          if (requiresRemoteProviderPack) await prepareNativeRemoteRunner({ target,
            runnerIngressAuthorized: input.runnerIngressAuthorized === true, runnerPublicUrl: input.runnerPublicUrl,
            runnerCaBundlePath: input.runnerCaBundlePath, runId: input.execution.binding.runId, prepareRemote: prepareRemoteRunner });
        });
        const managed = wrapManagedSession(session);
        await recordAdmittedProviderPack(managed, sessionInput.identity, Boolean(adoptedProcess));
        return managed;
      } catch (error) { cursorCloudRuntime?.unregister(); azureFoundryRuntime?.revoke(); throw error; }
    },
    recoverSession: async (snapshot, options) => {
      cursorCloudRuntime?.register({ cleanupOnly: true });
      try {
        const result = backend.recoverSession ? await backend.recoverSession(snapshot, options) : { recovered: false, reason: "driver does not support recovery" };
        const session = result.session ? wrapManagedSession(result.session) : undefined;
        if (result.recovered && session) await recordAdmittedProviderPack(session, snapshot.identity, Boolean(adoptedProcess));
        if (!result.recovered || !session) { cursorCloudRuntime?.unregister(); azureFoundryRuntime?.revoke(); }
        return session ? { ...result, session } : result;
      } catch (error) { cursorCloudRuntime?.unregister(); azureFoundryRuntime?.revoke(); throw error; }
    },
    openReplacementSession: async (sessionInput, previous) => {
      if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
        throw new NativeControllerDetachedForRestartError();
      }
      const reattachClaim = input.restartRecovery?.kind === "reattach_remote_runner" ? input.restartRecovery : null;
      if (!reattachClaim && input.remoteWarmRecovery) {
        throw new Error("native_runner_replacement_requires_fresh_launch");
      }
      let verifiedStagedStop: Awaited<ReturnType<typeof stopRemoteRunnerForReplacement>> | null = null;
      if (reattachClaim) {
        verifiedStagedStop = await stopRemoteRunnerForReplacement({
          execution: input.execution,
          runnerExecutionTarget: input.runnerExecutionTarget,
          root,
          durableIdentity,
          stagedRecovery,
          onLog: input.onLog,
        });
        if (verifiedStagedStop === "stop_failed" || verifiedStagedStop === "stop_unproven") {
          throw new Error(`native_runner_replacement_${verifiedStagedStop}`);
        }
      }
      if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)) {
        throw new NativeControllerDetachedForRestartError();
      }
      await measureNativeRunnerSpan(
        input.trace,
        "provider.session.archive_before_replacement",
        () => archiveContinuityState(previous, {
          verifiedRemoteStagedStop: stagedRecovery ? verifiedStagedStop : null,
        }),
        { parentName: "native.session.execute" },
      );
      if (reattachClaim) {
        const { remote: _remote, stagedAttachment: _staged, ...claim } = reattachClaim;
        const fresh = await createRunnerdBackendWithinSessionClaim({
          ...input,
          runnerEnvironment,
          prepareRunnerEnvironment: undefined,
          remoteWarmRecovery: undefined,
          restartRecovery: { ...claim, kind: "bootstrap_incomplete" },
        }, sessionScopeId);
        replacementBackend = fresh;
        return fresh.openSession(sessionInput);
      }
      // The archive dropped the restored provider artifacts and their launch
      // paths. The replacement transport reads its launch inputs when it is
      // built, before its Runner is staged, so stage them again first. Without
      // this a session restored from saved artifacts (which never selects a
      // pack root) replaces itself with no OpenCode executable, and any other
      // session launches from the pack root while its saved receipt names the
      // artifact root, which the next continuation's Runner rejects.
      if (requiresRemoteProviderPack) {
        // Force a full preparation here rather than relying on the archive
        // having cleared it: a prepared flag or cached launch inputs left over
        // from the archived session would make this a silent no-op.
        remotePrepared = false;
        openCodeLaunchArtifacts = undefined;
        await prepareNativeRemoteRunner({ target, runnerIngressAuthorized: input.runnerIngressAuthorized === true,
          runnerPublicUrl: input.runnerPublicUrl, runnerCaBundlePath: input.runnerCaBundlePath,
          runId: input.execution.binding.runId, prepareRemote: prepareRemoteRunner });
      }
      cursorCloudRuntime?.register();
      try {
        const session = await backend.openSession(sessionInput);
        const managed = wrapManagedSession(session);
        await recordAdmittedProviderPack(managed, sessionInput.identity, false);
        return managed;
      } catch (error) { cursorCloudRuntime?.unregister(); azureFoundryRuntime?.revoke(); throw error; }
    },
  } satisfies ManagedRunnerdBackend;
  if (settledWarmRelaunch) {
    settledWarmRunnerRelaunchBackends.add(managedBackend);
  }
  return managedBackend;
}

export function createRemoteNativeArtifactPreparation(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  remoteBinary: string;
  controllerRunnerBinary: string;
  remoteRuntimeRoot: string;
  remoteCodexBinary?: string | null;
  runnerRemoteBinaryPath?: string | null;
  runnerRemoteCodexPath?: string | null;
  runnerRemoteCodexNpmSpec?: string | null;
  model?: string | null;
  reuseRetainedRunner?: boolean;
  targetPlatformArtifactVerified?: boolean;
  providerPackRoots?: readonly string[];
  trace?: NativeRunTrace;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const remoteTarget = input.target;
  const remoteCommandRunner = input.runner;
  const { remoteBinary, controllerRunnerBinary, remoteRuntimeRoot } = input;
  const remoteCodexBinary = input.remoteCodexBinary ?? null;
  const explicitRemoteCodex = input.runnerRemoteCodexPath?.trim() || null;
  const remoteCodexNpmSpec = input.runnerRemoteCodexNpmSpec?.trim() || null;
  if (explicitRemoteCodex && remoteCodexNpmSpec) throw new Error("runner_remote_codex_source_conflict");
  let providerPackInventory: ProviderPackInstallation[] = [];
  let runtimeSkillPackages = false;
  const verifyRemoteRunner = async (
    requiredMode: RemoteRunnerTransportMode,
    executable = remoteBinary,
    inspectProviderPacks = false,
  ) => {
    if (!remoteTarget || !remoteCommandRunner || !executable) return;
    let metadataResult = await remoteCommandRunner.execute({
      command: executable,
      args: ["--build-metadata", ...(inspectProviderPacks ? (input.providerPackRoots ?? []).flatMap(root => ["--provider-pack-root", root]) : [])],
      cwd: remoteTarget.remoteCwd,
      bypassSession: true,
      timeoutMs: 30_000,
    });
    if (inspectProviderPacks && input.providerPackRoots?.length && metadataResult.exitCode !== null
      && metadataResult.exitCode !== 0 && !metadataResult.timedOut && !metadataResult.signal) {
      metadataResult = await remoteCommandRunner.execute({ command: executable, args: ["--build-metadata"],
        cwd: remoteTarget.remoteCwd, bypassSession: true, timeoutMs: 30_000 });
    }
    if (metadataResult.exitCode !== 0 || metadataResult.timedOut) {
      throw new Error(formatRemoteArtifactVerificationError("build metadata", metadataResult));
    }
    let metadata: Record<string, unknown>;
    try {
      metadata = JSON.parse(metadataResult.stdout) as Record<string, unknown>;
    } catch (error) {
      throw new Error("runner_remote_artifact_metadata_invalid", {
        cause: error,
      });
    }
    assertRemoteRunnerBuildMetadata(metadata, requiredMode);
    runtimeSkillPackages = metadata.runtimeSkillPackagesVersion === 1;
    if (inspectProviderPacks) {
      providerPackInventory = Array.isArray(metadata.providerPacks)
        ? metadata.providerPacks.filter((pack): pack is ProviderPackInstallation =>
            typeof pack?.root === "string" && input.providerPackRoots?.includes(pack.root) === true
            && typeof pack.immutable === "boolean") : [];
    }
  };

  const reportedCodexVersions = new Set<string | null>();
  const verifyRemoteCodex = async (executable = remoteCodexBinary) => {
    if (!remoteTarget || !remoteCommandRunner || !executable) return;
    const versionResult = await remoteCommandRunner.execute({
      command: executable,
      args: ["--version"],
      cwd: remoteTarget.remoteCwd,
      bypassSession: true,
      timeoutMs: 30_000,
    });
    if (versionResult.exitCode !== 0 || versionResult.timedOut) {
      throw new Error("runner_remote_codex_artifact_verification_failed");
    }
    const versionOutput = `${versionResult.stdout}\n${versionResult.stderr}`;
    const version = parseCodexCliVersion(versionOutput);
    if (version !== REMOTE_PROVIDER_PACK_PINS.codex && !reportedCodexVersions.has(version)) {
      reportedCodexVersions.add(version);
      await input.onLog?.(
        "stderr",
        `[paperclip-runner] using installed Codex ${version ?? "unrecognized version"} (image install pin ${REMOTE_PROVIDER_PACK_PINS.codex}); compatibility is checked by the native app-server\n`,
      );
    }
  };

  const discoverPreinstalledExecutable = async (
    name: "paperclip-runnerd" | "codex",
  ) => {
    if (!remoteTarget || !remoteCommandRunner) return null;
    return discoverRemoteExecutable(remoteCommandRunner, remoteTarget.remoteCwd, name);
  };

  const linkPreinstalledExecutable = async (
    sourcePath: string,
    targetPath: string,
  ) => {
    if (!remoteTarget || !remoteCommandRunner) return;
    const escapedSource = sourcePath.replaceAll("'", "'\\''");
    const escapedTarget = targetPath.replaceAll("'", "'\\''");
    const escapedDirectory = posix.dirname(targetPath).replaceAll("'", "'\\''");
    const result = await remoteCommandRunner.execute({
      command: "sh",
      args: [
        "-c",
        targetPath === remoteCodexBinary
          ? buildRemoteCodexLauncherCommand(sourcePath, targetPath)
          : `umask 077; mkdir -p '${escapedDirectory}' && ` +
            `ln -sfn '${escapedSource}' '${escapedTarget}'`,
      ],
      cwd: remoteTarget.remoteCwd,
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error("runner_remote_preinstalled_link_failed");
    }
  };

  const prepare = async (requiredMode: RemoteRunnerTransportMode) => {
    const matchesControllerRunnerArtifact = async (executable: string): Promise<boolean> => {
      // Streamed once per boot and reused while the binary is unchanged; a
      // synchronous 31 MB read here blocked the event loop on every run.
      const expected = (await cachedFileSha256(controllerRunnerBinary)).slice("sha256:".length);
      try {
        const probe = await remoteCommandRunner.execute({
          command: "sh",
          args: [
            "-c",
            'test -x "$1" || exit 1; if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi',
            "paperclip-runner-artifact",
            executable,
          ],
          cwd: remoteTarget.remoteCwd,
          bypassSession: true,
          timeoutMs: 10_000,
        });
        return probe.exitCode === 0 && !probe.timedOut &&
          /^[a-f0-9]{64}\s/.test(probe.stdout) &&
          probe.stdout.trim().split(/\s+/)[0] === expected;
      } catch {
        return false;
      }
    };
    const prepareRunner = async () => {
      let runnerArtifactPrepared = false;
      let uploadedRunner = false;
      let controllerRunnerDigest: string | null = null;
      if (
        input.reuseRetainedRunner === true &&
        existsSync(controllerRunnerBinary)
      ) {
        runnerArtifactPrepared = await measureNativeRunnerSpan(
          input.trace,
          "runner.artifact.verify_retained",
          () => matchesControllerRunnerArtifact(remoteBinary),
        );
      }
      const explicitRemoteBinary = input.runnerRemoteBinaryPath?.trim() || null;
      const controllerArtifactAvailable = existsSync(controllerRunnerBinary);
      if (!runnerArtifactPrepared &&
          mayUsePreinstalledRunnerArtifact(explicitRemoteBinary, controllerArtifactAvailable)) {
        const preinstalledRunner = await measureNativeRunnerSpan(
          input.trace,
          "runner.artifact.discover",
          () => explicitRemoteBinary
            ? discoverPreinstalledExecutable("paperclip-runnerd").catch(() => null)
            : discoverPreinstalledExecutable("paperclip-runnerd"),
        );
        if (preinstalledRunner) {
          try {
            await measureNativeRunnerSpan(
              input.trace,
              "runner.artifact.verify_preinstalled",
              () => verifyRemoteRunner(requiredMode, preinstalledRunner),
            );
            if (controllerArtifactAvailable &&
                !await matchesControllerRunnerArtifact(preinstalledRunner)) {
              throw new Error("runner_remote_preinstalled_artifact_mismatch");
            }
            await measureNativeRunnerSpan(
              input.trace,
              "runner.artifact.link",
              () => linkPreinstalledExecutable(preinstalledRunner, remoteBinary),
            );
            runnerArtifactPrepared = true;
            await input.onLog?.(
              "stderr",
              "[paperclip-runner] using preinstalled runnerd from the sandbox image\n",
            );
          } catch {
            runnerArtifactPrepared = false;
          }
        }
      }
      if (!runnerArtifactPrepared && remoteTarget.transport === "ssh" && controllerArtifactAvailable) {
        controllerRunnerDigest = await cachedFileSha256(controllerRunnerBinary);
        const cachedRunner = await measureNativeRunnerSpan(
          input.trace,
          "runner.artifact.cache_lookup",
          () => discoverCachedSshRunner({
            runner: remoteCommandRunner,
            cwd: remoteTarget.remoteCwd,
            digest: controllerRunnerDigest!,
          }),
        );
        if (cachedRunner) {
          try {
            await measureNativeRunnerSpan(
              input.trace,
              "runner.artifact.verify_cached",
              () => verifyRemoteRunner(requiredMode, cachedRunner),
            );
            await measureNativeRunnerSpan(
              input.trace,
              "runner.artifact.install_cached",
              () => installCachedSshRunner({
                runner: remoteCommandRunner,
                cwd: remoteTarget.remoteCwd,
                cachedPath: cachedRunner,
                targetPath: remoteBinary,
              }),
            );
            runnerArtifactPrepared = true;
            await input.onLog?.(
              "stderr",
              "[paperclip-runner] reusing cached runnerd from the SSH host\n",
            );
          } catch {
            runnerArtifactPrepared = false;
          }
        }
      }
      if (!runnerArtifactPrepared) {
        const sourceBinary = controllerRunnerBinary;
        if (!existsSync(sourceBinary)) {
          throw new Error("runner_remote_artifact_unavailable");
        }
        if (!explicitRemoteBinary && !input.targetPlatformArtifactVerified) {
          const platform = await remoteCommandRunner.execute({
            command: "sh",
            args: ["-c", "uname -s; uname -m"],
            cwd: remoteTarget.remoteCwd,
            bypassSession: true,
            timeoutMs: remoteTarget.transport === "ssh" ? REMOTE_SSH_PLATFORM_PROBE_TIMEOUT_MS : 10_000,
          });
          const [remoteOs = "", remoteArch = ""] = platform.stdout
            .trim()
            .split(/\r?\n/);
          const localOs =
            process.platform === "darwin"
              ? "Darwin"
              : process.platform === "linux"
                ? "Linux"
                : process.platform;
          const localArch =
            process.arch === "x64"
              ? "x86_64"
              : process.arch === "arm64"
                ? "aarch64"
                : process.arch;
          const archMatches =
            remoteArch === localArch ||
            (localArch === "aarch64" && remoteArch === "arm64");
          if (platform.exitCode !== 0 || platform.timedOut) {
            throw new Error(
              "runner_remote_platform_probe_failed: could not probe the remote OS and architecture",
            );
          }
          if (remoteOs !== localOs || !archMatches) {
            throw new Error(
              "runner_remote_artifact_platform_mismatch: configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH for the remote OS and architecture",
            );
          }
        }
        await stageRemoteRunnerFile({
          target: remoteTarget,
          runner: remoteCommandRunner,
          sourcePath: sourceBinary,
          targetPath: remoteBinary,
          mode: 0o700,
        });
        uploadedRunner = true;
      }
      await measureNativeRunnerSpan(input.trace, "runner.artifact.verify", () =>
        verifyRemoteRunner(requiredMode, undefined, true),
      );
      if (uploadedRunner && remoteTarget.transport === "ssh" && controllerArtifactAvailable) {
        controllerRunnerDigest ??= await cachedFileSha256(controllerRunnerBinary);
        await populateCachedSshRunner({
          runner: remoteCommandRunner,
          cwd: remoteTarget.remoteCwd,
          sourceBinary: remoteBinary,
          digest: controllerRunnerDigest,
        });
      }
    };
    const prepareHarness = async () => {
      if (remoteCodexBinary && explicitRemoteCodex) {
        if (!existsSync(explicitRemoteCodex)) {
          throw new Error("runner_remote_codex_artifact_unavailable");
        }
        await stageRemoteRunnerFile({
          target: remoteTarget,
          runner: remoteCommandRunner,
          sourcePath: explicitRemoteCodex,
          targetPath: remoteCodexBinary,
          mode: 0o700,
        });
        await verifyRemoteCodex();
      }
      if (remoteCodexBinary && remoteCodexNpmSpec) {
        let usedPreinstalledCodex = false;
        const preinstalledCodex = await measureNativeRunnerSpan(
          input.trace,
          "harness.artifact.discover",
          () => discoverPreinstalledExecutable("codex"),
        );
        if (preinstalledCodex) {
          try {
            await measureNativeRunnerSpan(
              input.trace,
              "harness.artifact.verify_preinstalled",
              () => verifyRemoteCodex(preinstalledCodex),
            );
            await measureNativeRunnerSpan(
              input.trace,
              "harness.artifact.link",
              () =>
                linkPreinstalledExecutable(preinstalledCodex, remoteCodexBinary),
            );
            usedPreinstalledCodex = true;
            await input.onLog?.(
              "stderr",
              "[paperclip-runner] using preinstalled Codex from the sandbox image\n",
            );
          } catch {
            usedPreinstalledCodex = false;
          }
        }
        if (!usedPreinstalledCodex) {
          const installRoot = posix.join(
            remoteRuntimeRoot!,
            "harnesses",
            "codex",
          );
          const installResult = await remoteCommandRunner.execute({
            command: "npm",
            args: [
              "install",
              "--prefix",
              installRoot,
              "--no-audit",
              "--no-fund",
              remoteCodexNpmSpec,
            ],
            cwd: remoteTarget.remoteCwd,
            bypassSession: true,
            timeoutMs: 180_000,
          });
          if (installResult.exitCode !== 0 || installResult.timedOut) {
            throw new Error("runner_remote_codex_install_failed");
          }
        }
        await measureNativeRunnerSpan(
          input.trace,
          "harness.artifact.verify",
          () => verifyRemoteCodex(),
        );
      }
      if (remoteCodexBinary && !explicitRemoteCodex && !remoteCodexNpmSpec) {
        const preinstalledCodex = await measureNativeRunnerSpan(
          input.trace,
          "harness.artifact.discover",
          () => discoverPreinstalledExecutable("codex"),
        );
        if (!preinstalledCodex) {
          throw new Error(
            "runner_remote_codex_artifact_unavailable: install codex in the sandbox image or configure PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC",
          );
        }
        await measureNativeRunnerSpan(
          input.trace,
          "harness.artifact.verify_preinstalled",
          () => verifyRemoteCodex(preinstalledCodex),
        );
        await measureNativeRunnerSpan(input.trace, "harness.artifact.link", () =>
          linkPreinstalledExecutable(preinstalledCodex, remoteCodexBinary),
        );
        await measureNativeRunnerSpan(
          input.trace,
          "harness.artifact.verify",
          () => verifyRemoteCodex(),
        );
        await input.onLog?.(
          "stderr",
          "[paperclip-runner] using preinstalled Codex from the sandbox image\n",
        );
      }
    };
    if (remoteCommandRunner.allowConcurrentSyncOperations === true &&
        remoteCodexBinary && !explicitRemoteCodex && !remoteCodexNpmSpec) {
      const settled = await Promise.allSettled([prepareRunner(), prepareHarness()]);
      for (const result of settled) if (result.status === "rejected") throw result.reason;
    } else {
      await prepareRunner();
      await prepareHarness();
    }
  };
  return { prepare, verifyRemoteRunner, verifyRemoteCodex, providerPackInventory: () => providerPackInventory,
    supportsSkillPackages: () => runtimeSkillPackages };
}
