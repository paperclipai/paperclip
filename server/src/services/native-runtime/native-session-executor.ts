import { currentControllerProcess } from "../controller-process-identity.js";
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
import { LocalRuntimeApiListenerClosedError, resolveLocalRuntimeApiUrl } from "../../runtime-api.js";
import { providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import { isProviderQuotaActionRequired } from "../provider-quota-reset.js";
import { readProviderFailure } from "@paperclipai/shared";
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
import { readPluginTaskError, resolvePluginTaskResume, type PluginTaskDescription } from "../environment-task-runtime.js";
import { isRunnerRevisionMismatch, RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { assertAttachedPortableTask, readyPortableTaskSource, unlaunchedPortableTaskLease } from "../plugin-task-ownership.js";
import { environmentTaskOperationSchema, environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { preparePluginRunnerCredentials } from "./plugin-runner-credentials.js";
import { createPluginRunnerTaskOwner, verifyPluginRunnerTaskReattachment } from "./plugin-runner-task.js";
import { findNativeFailedBeforeProviderTurn, NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE, NativeFailedBeforeProviderTurnError } from "./failed-before-provider-turn.js";
import { materializeNativeResumeRefusedContinuation } from "./native-provider-capacity-retry.js";
import { nativeResumeRefusedMessage } from "./native-resume-refused-continuation.js";
import { findNativePredecessorRetirementUnproven, NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE, NativePredecessorRetirementDirectoryBusyError, NativePredecessorRetirementUnprovenError } from "./predecessor-retirement.js";
import {
  inspectSandboxSessionRunner, retireSandboxRunnerPortHolders, sandboxSessionRunnerExited, type SandboxSessionRunnerInspection,
} from "./sandbox-runner-port-holders.js";
import { AgentDirectoryOperationBusyError } from "../agent-directory-working-copies.js";
import { agentDirectoryBusyRetryDelayMs } from "../heartbeat/agent-directory-busy.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { NativeStartupCleanupPendingError, clearNativeStartupContext } from "./native-startup-cleanup.js";
import { readUnreadSteeredMessages } from "./unread-steered-messages.js";
import { coldAdmissionTimeoutMs, nativeRunAttachReservedBytes } from "../../vendor/paperclip-runner/index.js";
import { applyObservabilityEnvironment, type ProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";
import { museRunnerBroker } from "../muse-runner-broker.js";
import { nativeCaseHandoffResult } from "./native-case-handoff.js";
import { assertExternalNativeRunAuthority } from "./external-native-authority.js";
import { stageRemoteLaunchAssets } from "./remote-launch-assets.js";
import {
  createRemoteRunnerDiskReserve,
  isSandboxDiskFullError,
  remoteRunnerDiskReservePath,
  remoteStagingFailure,
  sandboxDiskFullFailure,
} from "./remote-runner-disk-reserve.js";
import {
  NATIVE_CONTINUITY_STATE_ENTRIES, NATIVE_SESSION_ROOT_HELD_ENTRIES, describeUnexpectedNativeSessionRootEntries,
  isKnownNativeSessionRootEntry,
} from "./native-session-root-entries.js";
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
import { createNativeProviderFailureObservation, nativeProviderUsageLimitFromEvent } from "./native-provider-failure.js";
import { explainNativeTurnFailure } from "./native-run-failure-explanation.js";
import { nativeStartupRetryExhaustedAction, nativeStartupRetryWait, planNativeStartupRetry } from "./native-startup-retry.js";
import { admitUnclaimedNativeBootstrapRetry, recoverConfirmedStoppedPluginBootstrap } from "./native-bootstrap-retry.js";
import { attemptLaunchesFreshBootstrap, RUNNERD_CONTROL_PLANE_STATE_SCHEMAS, runnerdStateIsIncompleteBootstrap,
  runnerdStateHasNoProviderTurn, runnerdStateIsOpenedSessionBeforeTurn, runnerdStateIsUnconnectedBootstrap } from "./native-bootstrap-proof.js";
import { createNativeDeliverableTextObservation } from "./native-deliverable-text.js";
import { reconcileControllerJournalWithRunner, refreshRetiredWarmOwnerProjection } from "./warm-controller-journal.js";
import { createNativeGitHubAccess, type NativeGitHubAccess } from "./native-github-access.js";
import { resolveGitHubOperationCredentials } from "../github-operation-credentials.js";
import type { ManagedAiCredentialWritebackBinding } from "../managed-ai-credential-writeback.js";
import { prepareNativeCredentialWriteback } from "./native-credential-writeback.js";
import { completeManagedNativeCredentialTurn } from "./managed-native-credentials.js";
import { createLocalNativeQuestionBridge } from "./local-native-question-bridge.js";
import { createArtifactInstaller } from "./artifact-transfer.js";
import { imageGenerationBindingForRun } from "./generate-image-tool.js";
import { readVerifiedRemoteWorkspaceFile } from "./remote-deliverable-file.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { hasAcknowledgedNativeLifecycleStopIntent, hasAcknowledgedNativeReassignmentStopIntent, hasAcknowledgedNativeStopIntent, hasAcknowledgedNativeRunStopReceipt } from "../acknowledged-native-stop.js";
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
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES, loadNativeRunnerCheckpoint, loadNativeRunnerCheckpointHeader, loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerCheckpointPersistence, nativeRunnerCheckpointRemoteBootstrapEvidence, nativeRunnerNeverAuthenticated, nativeRunnerCheckpointRegistration, restoreNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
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
  createRunnerdCodexTransport,
  executeNativeSession,
  applyNativeSessionGoalControl,
  inspectStagedRunAttachment,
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
import { createNativeSshCommandRunner } from "./native-ssh-command-runner.js";
import { createRemoteAttachmentStager } from "./remote-attachment-staging.js";
import { createRunnerAttachmentGrant, runnerAttachmentDownloadUrl } from "./runner-attachment-download.js";
import type { NativeRunnerAttachmentDownload, NativeRunnerAttachmentStage } from "./native-runner-file-handoff.js";
import { discoverRemoteExecutable, parseRemoteExecutableCandidate } from "./codex-model-fallback.js";
export { parseRemoteExecutableCandidate } from "./codex-model-fallback.js";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { readRemoteUserHome } from "./remote-user-home.js";
import { NativeRunnerIngressAcquisitionError, prepareNativeRemoteRunner, createNativeRunnerExecutionDriver, resolveRemoteRunnerTransportMode } from "./native-runner-execution-driver.js";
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
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { dispatchToolCallback, recoverToolCallback, type SemanticInputAdmission } from "../../vendor/paperclip-runner/index.js";
import { createAssignedMcpTools, getAssignedMcpGateway } from "./assigned-mcp-tools.js";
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
import { NATIVE_PROVIDER_SIDE_EFFECT_PENDING, NATIVE_PROVIDER_STATE_INCOMPATIBLE, nativeRuntimeContextsMatch, nativeRuntimeContractForProvider, nativeToolContractFingerprintForTarget } from "./native-session-resume.js";
import { deterministicRunAttachFailure, runAttachRefusedSavedSession } from "./native-run-attach-failure.js";
import { clearRunProviderStateUnsaved, markAcceptedRunProviderStateUnsaved } from "./native-provider-state-unsaved.js";
import { verifyRetainedMaintenanceNoLaunch } from "./native-maintenance-no-launch.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { emitTerminalRunFailure, isNewTerminalRunFailure } from "../run-failure-report.js";
import {
  REMOTE_RECOVERY_MARKER_READ_SCRIPT, REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT,
  REMOTE_RUNNER_EXIT_EVIDENCE_SCRIPT, RemoteRunnerRecoveryError, attachRemoteRunnerRecoveryDiagnostic, boundRemoteRunnerExitEvidence,
  describeExitedRemoteRunner, describeExitedRemoteRunnerReason, exitedRunnerRequestedFreshBootstrap, readRemoteRunnerRecoveryError,
  remoteRecoveryProbeReason, runnerStateRequestsFreshBootstrap,
} from "./remote-runner-recovery-diagnostics.js";
import { isPluginRpcTimeout, readRemoteRunnerRecoveryProbe, REMOTE_RUNNER_PLUGIN_STALL_BUDGET_MS, REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS, remoteRunnerPluginStall, type RemoteRunnerPluginStall } from "./remote-runner-recovery-probe.js";
import { describeOwnFailedAttachment, inspectRemoteWarmSessionRecovery, isSettledRemoteWarmControlState, summarizePostTerminalEvents, type RemoteWarmSessionRecovery, unsettledControllerCommands, waitForLiveWarmSessionOwner } from "./remote-warm-session-recovery.js";
import { assertNativeWarmIngressRetirement, nativeWarmIngressAllocation, nativeWarmIngressIdentity, type NativeWarmIngressClaim, type NativeWarmIngressOwner } from "./native-warm-ingress-ownership.js";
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
  cachedFileSha256,
  execFileBuffered,
  sha256DirectoryTreeStreamed,
  sha256FileStreamed,
} from "./off-loop-file-work.js";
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

type ActiveNativeSession = {
  session: NativeSession;
  cancelRequested: boolean;
  admissionAbort?: AbortController;
  cancellationSettled?: Promise<void>;
  restartDetach?: Promise<void>;
};

class NativeResultPendingFinalizationError extends Error {
  constructor() {
    super("native_result_pending_finalization");
    this.name = "NativeResultPendingFinalizationError";
  }
}

export class NativeCancellationPendingRecoveryError extends Error {
  constructor() {
    super("native_cancellation_pending_recovery");
    this.name = "NativeCancellationPendingRecoveryError";
  }
}

class NativePostResultFailureError extends Error {
  readonly diagnostic: Readonly<{
    stage: "post_result_execution";
    category: NativePostResultFailureCategory;
    resultAlreadyAccepted: true;
  }>;

  constructor(error: unknown) {
    // Keep the existing control classification. These labels explain why its
    // failure write was rejected; they grant no finalization or retry authority.
    super("native_session_lease_lost");
    const category = nativePostResultFailureCategory(error);
    this.diagnostic = Object.freeze({ stage: "post_result_execution", category, resultAlreadyAccepted: true });
  }
}

export class NativeControllerDetachedForRestartError extends Error {
  readonly diagnostic?: Readonly<{ stage: "post_result_cleanup"; postExecutionCleanupFailed: boolean; renewalStopFailed: boolean }>;

  constructor(diagnostic?: { stage: "post_result_cleanup"; postExecutionCleanupFailed: boolean; renewalStopFailed: boolean }) {
    super("native_controller_detached_for_restart");
    this.name = "NativeControllerDetachedForRestartError";
    if (diagnostic) this.diagnostic = Object.freeze(diagnostic);
  }
}

const activeNativeSessions = new Map<string, ActiveNativeSession>();
// Shutdown can race provider startup before onSession publishes its handle.
const nativeRunsDetachingForRestart = new Map<string, symbol>();

/** Flushes a run's pending restart-recovery budget check when the controller
 * detaches it for another restart (its trace never finishes). */
const nativeRunRecoveryFlushers = new Map<string, () => void>();

// A restart must not cut authority rotation between archiving the previous
// runner state and authenticating its replacement. Keep the startup owner
// alive until onSession can detach it, or until startup itself has settled.
type NativeSessionStartup = {
  promise: Promise<ActiveNativeSession | null>;
  resolve: (session: ActiveNativeSession | null) => void;
  stopRequested?: boolean;
  restartAdmissionPending?: boolean;
  cancellationSettled?: Promise<void>;
  governedWait?: boolean;
  priorRestartDetach?: symbol;
  leaseOwner?: string;
  executionLeaseRenewal?: NativeExecutionLeaseRenewal;
  providerPackSourceAbort: AbortController;
  /** A fresh claim whose preparation failed before any provider turn. */
  unstartedClaim?: { leaseOwner: string; attempt: number };
  /** A provider session handle was published; a turn may have followed it. */
  sessionPublished?: boolean;
  /** Restart recovery reattaches a provider that may already have worked. */
  providerWorkMayPrecede?: boolean;
  executionContext?: NativeExecutionContext;
  settled: Promise<void>;
  settle: () => void;
};
const nativeSessionStartups = new Map<string, NativeSessionStartup>();

function detachActiveNativeSessionForRestart(active: ActiveNativeSession) {
  active.restartDetach ??= active.session.detachControllerForRestart!();
  return active.restartDetach;
}

async function waitForNativeSessionStartup(
  runId: string,
  timeoutError: () => Error = () => new Error("native_restart_startup_not_ready"),
  timeoutMs = 30_000,
) {
  const startup = nativeSessionStartups.get(runId);
  if (!startup) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      startup.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function detachNativeSessionsForRestart(
  runIds: readonly string[],
  leaseOwner?: string,
): Promise<{
  detachedRunIds: string[];
  inactiveRunIds: string[];
  unsupportedRunIds: string[];
  pendingRunIds: string[];
}> {
  const detachedRunIds: string[] = [];
  const inactiveRunIds: string[] = [];
  const unsupportedRunIds: string[] = [];
  const pendingRunIds: string[] = [];
  const restartDeadline = Date.now() + 30_000;
  const settlementDeadline = Date.now() + 20_000;
  for (const runId of new Set(runIds)) {
    // A governed stop already revoked new work and is collecting terminal
    // accounting. Give that exact owner a bounded chance to persist it before
    // fencing callbacks and relinquishing the runner. Timeout is not success.
    const settling = nativeSessionStartups.get(runId);
    if (settling?.governedWait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([settling.settled, new Promise<void>(resolve => {
          timer = setTimeout(resolve, Math.max(0, settlementDeadline - Date.now()));
        })]);
      } finally { clearTimeout(timer); }
    }
    if (leaseOwner !== undefined && nativeSessionStartups.get(runId)?.leaseOwner !== leaseOwner) {
      inactiveRunIds.push(runId);
      continue;
    }
    nativeRunsDetachingForRestart.set(runId, Symbol("native controller detach"));
    try { nativeRunRecoveryFlushers.get(runId)?.(); } catch { /* Diagnostics cannot change detach. */ }
    let active = activeNativeSessions.get(runId);
    if (!active) {
      // Only a startup registered before this fence may complete read-only
      // admission. It must publish its exact session for detachment; writes and
      // new turns remain revoked, including after the bounded wait expires.
      const startup = nativeSessionStartups.get(runId);
      if (startup && Date.now() >= restartDeadline) {
        pendingRunIds.push(runId);
        continue;
      }
      if (startup) startup.restartAdmissionPending = true;
      try {
        active = await waitForNativeSessionStartup(runId, undefined, Math.max(0, restartDeadline - Date.now())) ?? undefined;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "native_restart_startup_not_ready") throw error;
        pendingRunIds.push(runId);
        continue;
      } finally {
        if (startup) startup.restartAdmissionPending = false;
      }
    }
    if (!active) {
      inactiveRunIds.push(runId);
      continue;
    }
    const stopping = nativeSessionStartups.get(runId);
    if (stopping?.stopRequested || active.cancelRequested) {
      // Stop owns cancellation and final cleanup, including after publication.
      // A deadline leaves this run pending; it must not abort healthy adoption
      // or claim that the transport/cleanup owner has settled.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = stopping && await Promise.race([
          stopping.settled.then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), Math.max(0, restartDeadline - Date.now()));
          }),
        ]);
        (settled ? inactiveRunIds : pendingRunIds).push(runId);
      } finally { clearTimeout(timer); }
      continue;
    }
    if (active.session.detachControllerForRestart === undefined) {
      unsupportedRunIds.push(runId);
      continue;
    }
    await detachActiveNativeSessionForRestart(active);
    detachedRunIds.push(runId);
  }
  return { detachedRunIds, inactiveRunIds, unsupportedRunIds, pendingRunIds };
}
const MAX_REMOTE_CHECKPOINT_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_REMOTE_CHECKPOINT_ENTRIES = 20_000;
// Identity is read from the complete control-plane state, including its PRP
// event window. Match the transport's bounded reader so verbose valid turns do
// not lose continuation authority merely because their history exceeds 64 MiB.
const NATIVE_CONTROL_PLANE_STATE_MAX_BYTES = 256 * 1024 * 1024;
const NATIVE_RUNNER_STATE_MAX_BYTES = 16 * 1024 * 1024;
const NATIVE_WARM_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024;
const CODEX_HOME_NON_PERSISTENT_ENTRIES = [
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
const CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES = [
  ...CODEX_HOME_NON_PERSISTENT_ENTRIES,
  "auth-refresh.json",
  "auth-refresh.json.tmp",
  ...CODEX_HOME_REDOWNLOADABLE_ENTRIES,
] as const;
const OPENCODE_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES = [
  OPENCODE_ISOLATED_HOMES_DIRECTORY,
  "config/opencode/node_modules",
] as const;
const ACPX_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES = [
  "home/.npm",
  "data/pnpm/store",
] as const;
const RUNNERD_STATE_SCHEMA = "paperclip.runner.durable.state.v1";
const CODEX_PROVIDER_STATE_SCHEMA = "paperclip.runner.codex-provider-state.v1";
const ACPX_PROVIDER_STATE_SCHEMA = "paperclip.runner.acpx-provider-state.v3";
const MANAGED_PROVIDER_STATE_SCHEMA =
  "paperclip.runner.managed-provider-state.v1";
const RUNNERD_STATE_LIFECYCLES = new Set([
  "connecting",
  "ready",
  "backpressure",
  "recoverable_failure",
  "unrecoverable",
  "suspended",
  "stopped",
  "revoked",
]);
const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);
const NATIVE_SESSION_CANCELLATION_CLEANUP_GRACE_MS = 2_000;
const NATIVE_RUNTIME_REQUEST_RESOLUTION_CACHE_MAX = 256;
type NativeRuntimeRequestResolution = {
  runId: string;
  fingerprint: string;
  commandId: string;
  pending: Promise<void>;
  completedAt: number | null;
};
const nativeRuntimeRequestResolutions = new Map<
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

function pruneNativeRuntimeRequestResolutionCache(): void {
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

type WarmNativeSession = {
  ingressOwner?: NativeWarmIngressOwner;
  onReleased: () => void;
  sessionCheckpointPersisted?: (snapshot: PersistedNativeSession) => void;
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

async function closeWarmNativeSession(entry: WarmNativeSession, reason: string, options?: {
  preserveInstructionsForRunId?: string;
  discardUnsettledSession?: boolean;
  onForcedStopFailed?: (error: unknown) => void;
}) {
  if (entry.controllerDetachedForRestart) return detachReleasedWarmNativeSession(entry);
  // Revoke before awaiting process retirement/checkpoint IO.
  const stopping = entry.githubAccess?.stop();
  try {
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
    await entry.instructionWorkingCopy?.collectStopped();
    if (entry.instructionCopy?.runId !== options?.preserveInstructionsForRunId) await entry.instructionCopy?.collectStopped();
  }
  finally { await stopping; }
}

function warmSandboxRunner(target?: AdapterExecutionTarget | null): WarmNativeSession["sandboxRunner"] {
  return target?.kind === "remote" && target.transport === "sandbox" && target.runner && !target.runnerTask
    ? { runner: target.runner, remoteCwd: target.remoteCwd } : undefined;
}

function sandboxProviderLeaseId(target?: AdapterExecutionTarget | null): string | null {
  return target?.kind === "remote" && target.transport === "sandbox" ? target.sandboxLeaseAcquisition?.providerLeaseId ?? null : null;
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

async function retireWarmPredecessor(entry: WarmNativeSession, reason: string,
  options?: Parameters<typeof closeWarmNativeSession>[2]) {
  // Chaos cell SR1U: a sandbox owner whose stop stays unconfirmed even when
  // forced. Test instrumentation only: armed only in a NODE_ENV=test server.
  if (process.env.NODE_ENV === "test" && process.env.PAPERCLIP_TEST_WARM_RETIREMENT_FAULT === "unconfirmed" && entry.providerLeaseId) {
    entry.retirementUnproven = true;
    throw new NativePredecessorRetirementUnprovenError(entry.runId, entry.providerLeaseId,
      new Error("warm Runner stop unconfirmed (injected test fault)"));
  }
  const directoryWaitDeadline = Date.now() + warmRetirementDirectoryWait.timeoutMs;
  for (;;) {
    try {
      await closeWarmNativeSession(entry, reason, options);
      return;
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
      throw new NativePredecessorRetirementUnprovenError(entry.runId, entry.providerLeaseId ?? null, error);
    }
  }
}

export const warmRetirementDirectoryWait = { timeoutMs: 300_000, pollMs: 1_000 };

/**
 * An owner whose retirement stayed unproven lives only in its own sandbox,
 * which its successor's attempt left for cleanup. A run on a different sandbox
 * cannot meet that Runner, so it forgets the owner instead of replaying its
 * rejected close. Any other run keeps retrying retirement.
 */
function forgetUnretiredOwnerOnOtherSandbox(scope: string, entry: WarmNativeSession,
  target?: AdapterExecutionTarget | null): boolean {
  const next = sandboxProviderLeaseId(target);
  if (!entry.retirementUnproven || !entry.providerLeaseId || !next || next === entry.providerLeaseId
    || entry.busy || entry.preparingRunId) return false;
  forgetWarmNativeSession(scope, entry);
  return true;
}

async function detachReleasedWarmNativeSession(entry: WarmNativeSession) {
  entry.controllerDetachedForRestart = true;
  if (!entry.session.detachControllerForRestart) throw new Error("native_session_released_detach_unavailable");
  await entry.session.detachControllerForRestart();
  await entry.githubAccess?.stop({ preserveLaunchers: true });
}

const warmNativeSessions = new Map<string, WarmNativeSession>();
function forgetWarmNativeSession(scope: string, entry: WarmNativeSession) {
  if (warmNativeSessions.get(scope) !== entry) return;
  warmNativeSessions.delete(scope);
  entry.onReleased();
  releaseIdleSessionToolAuthority(scope);
}

const pluginTaskSessionOwners = new WeakMap<NativeSession, ReturnType<typeof createPluginRunnerTaskOwner>>();
// Closing a remote owner saves its checkpoint asynchronously. A new turn must
// not inspect or quarantine that owner's state until the save has finished.
const closingWarmNativeSessions = new Map<string, Promise<void>>();

export function readNativeSessionIdleWork(): IdleLocalWork {
  return closingWarmNativeSessions.size !== 0 || [...warmNativeSessions.values()].some(entry =>
    entry.busy || entry.preparingRunId || entry.instructionPreparationRunId || entry.closeOnReleaseReason || !entry.released)
    ? "present" : "none";
}
registerIdleLocalWorkProbe(readNativeSessionIdleWork);

export const WARM_HANDOFF_CLOSE_DELAY_MS = 1_000;

function warmIdleCloseDelay(idleTimeoutMs: number): number {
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
      await retireWarmPredecessor(entry, reason);
      forgetWarmNativeSession(scope, entry);
    } finally { entry.busy = false; }
  };
  try {
    const preparationChanged = input.forceRetirement === true || entry.observabilityCompatibilityKey !== input.observabilityCompatibilityKey || entry.githubAccess?.ready === false || entry.instructionWorkingCopy.preparationKey !== input.preparationKey;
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
      await retireWarmPredecessor(entry, reason);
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
async function warmCloseFailureProvesOwnerGone(entry: WarmNativeSession, error: unknown, db = entry.sandboxLeaseDb): Promise<boolean> {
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

function armWarmIdleCloseRetry(sessionId: string, entry: WarmNativeSession): void {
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

function readBoundedNativeFile(
  path: string,
  maxBytes: number,
  errorCode: string,
): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size > maxBytes) throw new Error(errorCode);
    const output = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < output.length) {
      const bytesRead = readSync(
        descriptor,
        output,
        offset,
        output.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = fstatSync(descriptor);
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ino !== before.ino
    ) {
      throw new Error("native_state_file_changed");
    }
    return output;
  } finally {
    closeSync(descriptor);
  }
}

const NATIVE_PROVIDER_HOST_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SystemRoot",
  "PATHEXT",
] as const;

async function measureNativeRunnerSpan<T>(
  trace: NativeRunTrace | undefined,
  name: string,
  fn: () => Promise<T>,
  options:
    | string
    | {
        parentName?: string;
        attributes?: Record<string, string | number | boolean>;
      } = {},
): Promise<T> {
  return trace
    ? trace.measure(
        name,
        fn,
        typeof options === "string" ? { parentName: options } : options,
      )
    : fn();
}

/**
 * Provider bootstrap needs a small amount of host process context even when
 * the agent has no configured env. In particular, an empty environment makes
 * a bare `codex` command unresolvable. Agent-configured values remain
 * authoritative and may intentionally override the host defaults, while the
 * server-selected workspace remains an immutable containment boundary.
 */
export function buildNativeProviderEnvironment(
  configured: NodeJS.ProcessEnv,
  host: NodeJS.ProcessEnv = process.env,
  assignedWorkspaceCwd?: string,
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    NATIVE_PROVIDER_HOST_ENV_KEYS.flatMap((key) => {
      const value = host[key];
      return typeof value === "string" && value.length > 0
        ? [[key, value]]
        : [];
    }),
  );
  const environment = { ...inherited, ...configured };
  if (assignedWorkspaceCwd?.trim()) {
    environment.PAPERCLIP_WORKSPACE_CWD = assignedWorkspaceCwd;
  }
  return environment;
}

/** Missing candidate bindings must not turn the controller's ambient credentials into explicit input. */
export function resolveNativeProviderEnvironment(
  provider: NativeExecutionInput["provider"],
  configured: NodeJS.ProcessEnv | undefined,
  host: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (configured !== undefined) return configured;
  if (provider.kind === "acpx" && ["pi", "cursor", "copilot", "kimi", "antigravity"].includes(provider.agent)) {
    return buildNativeProviderEnvironment({}, host);
  }
  if (provider.kind === "cursor_cloud") return {};
  return host;
}

type PlanSynchronization = {
  eventId: string;
  planId: string;
  providerRevision: number;
  status:
    | "synchronized"
    | "already_synchronized"
    | "conflict"
    | "invalid"
    | "approval_failed";
  baseRevisionId: string | null;
  digest: string;
  documentRevision: number | null;
  currentRevisionId: string | null;
  confirmationId: string | null;
};

type RuntimeQuestionFallback = {
  kind: "ask_user_questions";
  idempotencyKey: string;
  sourceRunId: string;
  title: string | null;
  summary: string | null;
  continuationPolicy: "wake_assignee";
  payload: {
    version: 1;
    title?: string;
    submitLabel?: string;
    supersedeOnUserComment: false;
    runtimeRequestId: string;
    questionSet: PaperclipQuestionSet;
    questions: Array<{
      id: string;
      prompt: string;
      helpText?: string;
      selectionMode: "single" | "multi";
      required: boolean;
      options: Array<{
        id: string;
        label: string;
        description?: string;
        freeText?: boolean;
      }>;
    }>;
  };
};

/** Translate non-replayable live-input expirations into one durable interaction. */
export function runtimeQuestionFallbackFromEvent(
  event: Pick<PrpEvent, "eventType" | "payload" | "runId">,
): RuntimeQuestionFallback | null {
  if (event.eventType !== "runtime_request.expired") return null;
  const payload = record(event.payload);
  if (
    !["durable_handoff", "provider_process_lost"].includes(
      String(payload.reason),
    ) ||
    payload.replayAllowed !== false
  )
    return null;
  const request = record(payload.request);
  if (
    payload.requestKind !== "runtime" ||
    payload.requestType !== "input" ||
    request.schema !== "paperclip.runtime_request.v2" ||
    request.requestKind !== "runtime" ||
    request.type !== "input" ||
    typeof request.requestId !== "string" ||
    payload.requestId !== request.requestId ||
    typeof request.turnId !== "string" ||
    typeof request.itemId !== "string"
  )
    return null;
  let questionSet: PaperclipQuestionSet;
  try {
    questionSet = parsePaperclipQuestionSet(request.input);
  } catch {
    return null;
  }
  const questions = questionSet.questions.map((question) => ({
    id: question.id,
    prompt: question.prompt,
    ...(question.helpText ? { helpText: question.helpText } : {}),
    selectionMode:
      question.answerMode === "multi_select"
        ? ("multi" as const)
        : ("single" as const),
    required: question.required,
    options:
      question.answerMode === "text"
        ? [
            {
              id: "__paperclip_text__",
              label:
                question.textValidation?.inputType === "integer"
                  ? "Enter an integer"
                  : question.textValidation?.inputType === "number"
                    ? "Enter a number"
                    : "Enter your answer",
              freeText: true,
            },
          ]
        : (question.options ?? []).map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
          })),
  }));
  return {
    kind: "ask_user_questions",
    idempotencyKey: `runtime-input-durable:v1:${event.runId}:${request.requestId}`,
    sourceRunId: event.runId,
    title: questionSet.title?.slice(0, 240) ?? null,
    summary: questionSet.description?.slice(0, 1000) ?? null,
    continuationPolicy: "wake_assignee",
    payload: {
      version: 1,
      ...(questionSet.title ? { title: questionSet.title.slice(0, 240) } : {}),
      ...(questionSet.submitLabel
        ? { submitLabel: questionSet.submitLabel.slice(0, 120) }
        : {}),
      supersedeOnUserComment: false,
      runtimeRequestId: request.requestId,
      questionSet,
      questions,
    },
  };
}

/**
 * Materialize the durable replacement for a non-replayable runtime question.
 *
 * The interaction service enforces the fallback's stable idempotency key, so
 * this is safe both immediately after the event commit and while recovering an
 * exact duplicate whose original post-commit callback did not finish.
 */
export async function materializeRuntimeQuestionFallback(input: {
  db: Db;
  binding: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
  };
  event: Pick<PrpEvent, "eventType" | "payload" | "runId">;
}): Promise<{
  fallback: RuntimeQuestionFallback;
  interaction: { id: string };
} | null> {
  const fallback = runtimeQuestionFallbackFromEvent(input.event);
  if (!fallback) return null;
  const interaction = await issueThreadInteractionService(input.db).create(
    {
      id: input.binding.issueId,
      companyId: input.binding.companyId,
    },
    fallback as never,
    {
      agentId: input.binding.agentId,
      runId: input.binding.runId,
      systemId: "native-runtime-question-handoff",
    },
  );
  return { fallback, interaction };
}

export function runtimeInputLifecycleMetric(
  event: Pick<PrpEvent, "eventType" | "payload">,
): {
  outcome:
    | "normalized"
    | "rejected"
    | "resolved"
    | "expired"
    | "durable_handoff"
    | "provider_loss_handoff"
    | "cancelled";
  adapter: string;
  requestId: string | null;
} | null {
  const payload = record(event.payload);
  const request = record(payload.request);
  if (
    event.eventType === "runtime_request.created" &&
    request.type === "input"
  ) {
    const origin = record(request.origin);
    return {
      outcome: "normalized",
      adapter: typeof origin.adapter === "string" ? origin.adapter : "unknown",
      requestId:
        typeof request.requestId === "string" ? request.requestId : null,
    };
  }
  if (
    event.eventType === "harness.diagnostic" &&
    payload.code === "runtime_input_rejected"
  ) {
    return {
      outcome: "rejected",
      adapter:
        typeof payload.adapter === "string" ? payload.adapter : "unknown",
      requestId: null,
    };
  }
  const terminalOutcome =
    event.eventType === "runtime_request.resolved"
      ? "resolved"
      : event.eventType === "runtime_request.expired" &&
          payload.reason === "durable_handoff"
        ? "durable_handoff"
        : event.eventType === "runtime_request.expired" &&
            payload.reason === "provider_process_lost"
          ? "provider_loss_handoff"
          : event.eventType === "runtime_request.expired"
            ? "expired"
            : event.eventType === "runtime_request.cancelled"
              ? "cancelled"
              : null;
  const requestType = payload.requestType ?? request.type;
  if (!terminalOutcome || requestType !== "input") return null;
  const origin = record(request.origin);
  return {
    outcome: terminalOutcome,
    adapter:
      typeof payload.adapter === "string"
        ? payload.adapter
        : typeof origin.adapter === "string"
          ? origin.adapter
          : "unknown",
    requestId:
      typeof payload.requestId === "string"
        ? payload.requestId
        : typeof request.requestId === "string"
          ? request.requestId
          : null,
  };
}

export function providerPlanMarkdown(payload: Record<string, unknown>): string {
  const completedMarkdown =
    typeof payload.markdown === "string" ? payload.markdown.trim() : "";
  if (completedMarkdown) return completedMarkdown.slice(0, 256_000);
  const explanation =
    typeof payload.explanation === "string" ? payload.explanation.trim() : "";
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const lines = steps.slice(0, 256).flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const step = value as Record<string, unknown>;
    const body =
      typeof step.body === "string" ? step.body.trim().slice(0, 4_000) : "";
    if (!body) return [];
    const status = step.status === "completed" ? "x" : " ";
    const suffix =
      step.status === "blocked"
        ? " _(blocked)_"
        : step.status === "in_progress"
          ? " _(in progress)_"
          : "";
    return [`- [${status}] ${body}${suffix}`];
  });
  return [explanation, lines.join("\n")]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 256_000);
}

export function semanticProviderPlanMarkdown(
  result: Record<string, unknown>,
): string | null {
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  for (const value of artifacts) {
    const artifact = record(value);
    if (
      artifact.kind !== "native_provider_plan" ||
      typeof artifact.ref !== "string"
    )
      continue;
    const match = artifact.ref.match(
      /<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/i,
    );
    const completedMarkdown = match?.[1]?.trim();
    if (completedMarkdown) return completedMarkdown.slice(0, 256_000);

    const embedded = artifact.ref.match(
      /^native-provider-plan:([^\n]+)\n([\s\S]+)$/i,
    );
    if (embedded) {
      const title = embedded[1]!
        .replace(/^(?:DOT-\d+-)?/i, "")
        .replace(/-v\d+$/i, "")
        .replace(/-/g, " ")
        .trim();
      const body = embedded[2]!.trim();
      if (title && body) {
        return [`# ${title.charAt(0).toUpperCase()}${title.slice(1)}`, "", body]
          .join("\n")
          .slice(0, 256_000);
      }
    }

    if (/^\s*1\.\s+/.test(artifact.ref)) {
      const numberedPlan = artifact.ref
        .split(/\s+\|\s+(?=\d+\.\s+)/)
        .join("\n")
        .trim();
      if (numberedPlan) return `# Plan\n\n${numberedPlan}`.slice(0, 256_000);
    }

    // Some qualified Codex builds use the artifact reference itself as a
    // compact, human-readable plan. Accept only an explicitly numbered form;
    // arbitrary opaque artifact references must never become plan documents.
    const inlineNumbered = artifact.ref.trim();
    if (/\(1\)\s+.+\(2\)\s+/s.test(inlineNumbered)) {
      const body = inlineNumbered
        .replace(/^DOT-\d+\s+plan:\s*/i, "")
        .replace(/^\(1\)\s*/, "1. ")
        .replace(/;\s*\((\d+)\)\s*/g, "\n$1. ")
        .trim();
      if (body) return `# Plan\n\n${body}`.slice(0, 256_000);
    }

    const compact =
      artifact.ref.match(/^native-provider-plan:([^#]+)#(.+)$/i) ??
      artifact.ref.match(/^native-plan:\/\/[^/]+\/([^#]+)#(.+)$/i);
    if (!compact) continue;
    const humanize = (slug: string) =>
      slug
        .replace(
          /\b(GET|POST|PUT|PATCH|DELETE)-([a-z0-9][a-z0-9-]*)/gi,
          (_whole, method: string, path: string) =>
            `${method.toUpperCase()} /${path}`,
        )
        .replace(/-/g, " ")
        .replace(/\bjson\b/gi, "JSON")
        .replace(/\bapi\b/gi, "API")
        .replace(/\s+/g, " ")
        .trim();
    const title = humanize(compact[1]!.replace(/-v\d+$/i, ""));
    const steps = compact[2]!.split(";").flatMap((encoded) => {
      const parsed = encoded.match(/^\d+-(.+)$/);
      const sentence = humanize(parsed?.[1] ?? encoded);
      return sentence
        ? [sentence.charAt(0).toUpperCase() + sentence.slice(1)]
        : [];
    });
    if (!title || steps.length === 0) continue;
    return [
      `# ${title.charAt(0).toUpperCase()}${title.slice(1)}`,
      "",
      ...steps.map((step, index) => `${index + 1}. ${step}`),
    ]
      .join("\n")
      .slice(0, 256_000);
  }
  const hasNativePlanArtifact = artifacts.some(
    (value) => record(value).kind === "native_provider_plan",
  );
  const summary =
    typeof result.summary === "string" ? result.summary.trim() : "";
  const summaryPlan = hasNativePlanArtifact
    ? summary.match(
        /(?:^|:\s*)(1\)\s+[\s\S]+;\s*2\)\s+[\s\S]+;\s*3\)\s+[\s\S]+)$/,
      )
    : null;
  if (summaryPlan) {
    const body = summaryPlan[1]!
      .replace(/^1\)\s*/, "1. ")
      .replace(/;\s*(\d+)\)\s*/g, "\n$1. ")
      .trim();
    if (body) return `# Plan\n\n${body}`.slice(0, 256_000);
  }
  return null;
}

/**
 * Convert a server-owned pending interaction into the semantic wait that a
 * provider omitted. This is not a fabricated final response: it records that
 * the current turn intentionally yielded to a durable governance surface.
 */
export function nativeGovernedWaitResult(input: {
  interaction: { id: string; title: string | null; summary: string | null };
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const interactionRef = `interaction:${input.interaction.id}`;
  const label =
    input.interaction.title?.trim() ||
    input.interaction.summary?.trim() ||
    "the requested response";
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: `Waiting for ${label}.`,
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [interactionRef],
      })),
      remainingWork: [
        {
          description: "Resume after the durable interaction is resolved.",
          blocksCompletion: true,
        },
      ],
    },
    evidence: [{ ref: interactionRef }],
    verification: [],
    attentionRequests: [],
    artifacts: [{ kind: "issue_thread_interaction", ref: interactionRef }],
    continuation: {
      kind: "response_wake",
      summary:
        "Resume from the resolved interaction response without repeating prior work.",
      idempotencyKey: `interaction-response:${input.interaction.id}`,
    },
  };
}

/** A completed chat reply yields to the next message without claiming task completion. */
export function nativeConversationReplyResult(input: {
  conversation: boolean;
  terminalEvent: PrpEvent;
  replyEvent: PrpEvent | null;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult | null {
  const reply = input.replyEvent;
  const payload = record(reply?.payload);
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!input.conversation || input.terminalEvent.eventType !== "turn.completed" ||
      !reply || reply.eventType !== "item.completed" || payload.kind !== "agentMessage" ||
      payload.channel !== "final" || !text || reply.runId !== input.terminalEvent.runId ||
      reply.turnId !== input.terminalEvent.turnId ||
      reply.normalizedSessionId !== input.terminalEvent.normalizedSessionId) return null;
  const ref = `run-event:${reply.sourceEventId}`;
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: text.slice(0, 12_000),
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion) => ({
        criterionId: criterion.id, status: "unknown", evidenceRefs: [ref],
      })),
      remainingWork: [],
    },
    evidence: [{ ref }],
    verification: [],
    attentionRequests: [],
    artifacts: [],
    continuation: {
      kind: "response_wake",
      summary: "Wait for the next user message in this conversation.",
      idempotencyKey: `conversation-reply:${reply.sourceEventId}`,
    },
  };
}

/**
 * Bridge an asynchronous durable-interaction lookup to the runner package's
 * synchronous governed-wait boundary. Observations are single-use and bound
 * to one exact source event so a delayed or replayed lookup cannot leak into a
 * later provider event.
 */
export function createGovernedWaitEventObservation(
  resolvePending: () => Promise<PrpStructuredRunResult | null>,
) {
  const pendingTools = new Set<string>();
  let providerLost = false;
  let generation = 0;
  let observation: {
    sourceInstanceId: string;
    sourceEventId: string;
    sourceSeq: number;
    result: PrpStructuredRunResult;
  } | null = null;

  return {
    async observe(event: PrpEvent, eligible: boolean): Promise<void> {
      const currentGeneration = ++generation;
      observation = null;
      const payload = record(event.payload);
      providerLost ||= event.eventType === "runtime_request.expired" && payload.reason === "provider_process_lost";
      const kind = payload.kind;
      const tool = ["dynamicToolCall", "mcpToolCall", "commandExecution"].includes(String(kind));
      if (event.itemId) {
        if (tool && event.eventType === "item.started") pendingTools.add(event.itemId);
        // Terminal error events can omit kind; the tracked ID owns cleanup.
        if (event.eventType === "item.completed" || event.eventType === "item.failed") {
          pendingTools.delete(event.itemId);
        }
      }
      // Usage/model messages can arrive while the tool creating the card is
      // still awaiting its response. Parking then interrupts that in-flight
      // response and cannot produce a durable suspension checkpoint.
      if (event.eventType === "item.completed" && (
        pendingTools.size > 0 || (!tool && !(kind === "agentMessage" && payload.channel === "final"))
      )) return;
      // A replacement question preserves human input after a provider crash;
      // it does not authorize a successful suspension of the failed execution.
      if (providerLost || !eligible) return;
      const result = await resolvePending();
      if (generation !== currentGeneration || result === null) return;
      // If the interaction is answered after this read, parking remains the
      // fail-closed outcome: the durable answer owns the response-wake path.
      // Continuing provider work on a possibly stale authorization does not.
      observation = {
        sourceInstanceId: event.sourceInstanceId,
        sourceEventId: event.sourceEventId,
        sourceSeq: event.sourceSeq,
        result,
      };
    },
    consume(event: PrpEvent): PrpStructuredRunResult | null {
      generation += 1;
      const current = observation;
      observation = null;
      if (
        current === null ||
        current.sourceInstanceId !== event.sourceInstanceId ||
        current.sourceEventId !== event.sourceEventId ||
        current.sourceSeq !== event.sourceSeq
      ) {
        return null;
      }
      return current.result;
    },
  };
}

export function nativeToolsRefreshWaitResult(input: {
  wakeId: string;
  key: string;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const ref = `wakeup:${input.wakeId}`;
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: "Continuing with the newly installed connection tools.",
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [ref],
      })),
      remainingWork: [
        {
          description: "Continue in the queued session with updated tools.",
          blocksCompletion: true,
        },
      ],
    },
    evidence: [{ ref }],
    verification: [],
    attentionRequests: [],
    artifacts: [],
    continuation: {
      kind: "same_agent",
      summary: "Use the updated connection tools in a fresh session.",
      idempotencyKey: input.key,
    },
  };
}

export function nativeToolCallLoopWaitResult(input: {
  wakeId: string;
  key: string;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const ref = `wakeup:${input.wakeId}`;
  return {
    ...nativeToolsRefreshWaitResult(input),
    summary: "Paperclip stopped a tool call that kept failing the same way. The task continues in a fresh session.",
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [ref],
      })),
      remainingWork: [{ description: "Continue the task in a fresh session.", blocksCompletion: true }],
    },
    continuation: { kind: "same_agent", summary: "Continue the task in a fresh session.", idempotencyKey: input.key },
  };
}

/**
 * Partial item-verdict responses deliberately leave their original durable
 * interaction pending. They are already authority-checked before entering the
 * closed native envelope, so that exact interaction may park the continuation
 * run without requiring the model to recreate a second request.
 */
/**
 * Cards whose tool tells the agent to finish its independent work (such as its
 * chat reply) before it yields. They park a turn only after the provider stops:
 * parking on the tool result drops the reply the agent is about to write.
 */
export const TURN_END_GOVERNED_WAIT_KINDS = ["connection_intent"] as const;

/**
 * The newest pending interaction that ends this run's turn as a governed wait.
 * `midTurn` is the eager check on a provider event; it skips the kinds in
 * `TURN_END_GOVERNED_WAIT_KINDS`, which the turn-end check still returns.
 */
export async function readPendingGovernedWaitInteraction(db: Db, input: {
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
  continuingInteractionIds: readonly string[];
  midTurn: boolean;
}): Promise<{ id: string; title: string | null; summary: string | null } | null> {
  const rows = await db
    .select({
      id: issueThreadInteractions.id,
      title: issueThreadInteractions.title,
      summary: issueThreadInteractions.summary,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
        or(
          eq(issueThreadInteractions.sourceRunId, input.runId),
          and(
            eq(issueThreadInteractions.kind, "connection_intent"),
            eq(issueThreadInteractions.createdByAgentId, input.agentId),
          ),
          ...(input.continuingInteractionIds.length > 0
            ? [inArray(issueThreadInteractions.id, [...input.continuingInteractionIds])]
            : []),
        ),
        eq(issueThreadInteractions.status, "pending"),
        activeIssueInteractionCondition({ runId: input.runId }),
        // Live provider questions resume their current turn; only durable
        // wake-based cards park it. A timeout creates a separate fallback.
        sql`not (${issueThreadInteractions.kind} = 'ask_user_questions' and ${issueThreadInteractions.continuationPolicy} = 'none' and coalesce(${issueThreadInteractions.idempotencyKey}, '') like 'paperclip-runner-question:%')`,
        ...(input.midTurn
          ? [notInArray(issueThreadInteractions.kind, [...TURN_END_GOVERNED_WAIT_KINDS])]
          : []),
      ),
    )
    .orderBy(
      desc(issueThreadInteractions.createdAt),
      desc(issueThreadInteractions.id),
    )
    .limit(1);
  return rows[0] ?? null;
}

export function continuingPendingInteractionIds(
  execution: NativeExecutionInput,
): string[] {
  return execution.interactionResponses
    .filter(
      (response) =>
        response.kind === "request_item_verdicts" &&
        response.response.status === "pending",
    )
    .map((response) => response.interactionId);
}

/**
 * A planning run can synchronize its completed checklist before the harness's
 * full proposal arrives. The proposal then supersedes that same-run revision
 * (its pending review expires as stale); a revision written by anyone else
 * since the pinned base still fails the revision check.
 */
async function proposalBaseRevisionId(input: {
  db: Db;
  issueId: string;
  runId: string;
  pinnedRevisionId: string | null;
  proposal: boolean;
}): Promise<string | null> {
  if (!input.proposal) return input.pinnedRevisionId;
  const latest = await documentService(input.db).getIssueDocumentByKey(input.issueId, "plan");
  if (!latest?.latestRevisionId || latest.latestRevisionId === input.pinnedRevisionId) {
    return input.pinnedRevisionId;
  }
  const latestRevision = await input.db
    .select({ createdByRunId: documentRevisions.createdByRunId })
    .from(documentRevisions)
    .where(eq(documentRevisions.id, latest.latestRevisionId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return latestRevision?.createdByRunId === input.runId
    ? latest.latestRevisionId
    : input.pinnedRevisionId;
}

export async function synchronizeCompletedProviderPlan(input: {
  db: Db;
  execution: NativeExecutionInput;
  event: {
    sourceEventId: string;
    turnId?: string;
    eventType: string;
    payload: Record<string, unknown>;
  };
}): Promise<PlanSynchronization | null> {
  const planMode =
    "executionMode" in input.execution &&
    input.execution.executionMode === "plan";
  // A harness's own proposed-plan document (Codex plan item, Claude
  // ExitPlanMode) asks for approval in any work mode: in Planning it is the
  // planning deliverable, and in Standard the agent opted to stop and ask.
  // A within-turn checklist only stands in for the plan in Planning mode.
  const proposal =
    input.event.eventType === "plan.proposed" &&
    input.event.payload.status === "completed";
  const completedChecklist =
    input.event.eventType === "plan.updated" &&
    input.event.payload.complete === true;
  if (!proposal && !(completedChecklist && planMode)) return null;
  // Only plan-capable work modes may write the Plan document. Ask and skill
  // test runs answer in the thread; a proposal there must not become a plan.
  const workMode = input.execution.task.workMode;
  if (proposal && workMode !== "standard" && workMode !== "planning") return null;
  const planningContext =
    "executionMode" in input.execution && input.execution.executionMode === "plan"
      ? input.execution.planningContext
      : null;
  if (planMode && !planningContext) return null;
  const baseRevisionId = planningContext
    ? await proposalBaseRevisionId({
        db: input.db,
        issueId: input.execution.binding.issueId,
        runId: input.execution.binding.runId,
        pinnedRevisionId: planningContext.baseRevisionId,
        proposal,
      })
    : ((
        await documentService(input.db).getIssueDocumentByKey(
          input.execution.binding.issueId,
          "plan",
        )
      )?.latestRevisionId ?? null);
  const planId = proposal
    ? typeof input.event.payload.proposalId === "string"
      ? input.event.payload.proposalId
      : ""
    : typeof input.event.payload.planId === "string"
      ? input.event.payload.planId
      : "";
  const providerRevision = proposal
    ? 1
    : Number.isSafeInteger(input.event.payload.revision)
      ? Number(input.event.payload.revision)
      : 0;
  const body = providerPlanMarkdown(input.event.payload);
  const digest = createHash("sha256").update(body).digest("hex");
  if (!planId || providerRevision < 1 || !body) {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "invalid",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: null,
      currentRevisionId: null,
      confirmationId: null,
    };
  }
  const provenance = `runner-plan-sync:v2 run=${input.execution.binding.runId} turn=${input.event.turnId ?? "unknown"} provider=${input.execution.provider.kind} plan=${planId} revision=${providerRevision} digest=${digest}`;
  const existingRevision = await input.db
    .select({
      revisionNumber: documentRevisions.revisionNumber,
      id: documentRevisions.id,
    })
    .from(documentRevisions)
    .innerJoin(
      issueDocuments,
      eq(issueDocuments.documentId, documentRevisions.documentId),
    )
    .where(
      and(
        eq(issueDocuments.issueId, input.execution.binding.issueId),
        eq(issueDocuments.key, "plan"),
        eq(documentRevisions.changeSummary, provenance),
      ),
    )
    .orderBy(desc(documentRevisions.revisionNumber))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const documents = documentService(input.db);
  let revision = existingRevision;
  let status: PlanSynchronization["status"] = existingRevision
    ? "already_synchronized"
    : "synchronized";
  if (!revision) {
    const latest = await documents.getIssueDocumentByKey(
      input.execution.binding.issueId,
      "plan",
    );
    if (latest?.latestRevisionId && latest.body === body) {
      const sameRunRevision = await input.db
        .select({
          id: documentRevisions.id,
          revisionNumber: documentRevisions.revisionNumber,
          createdByRunId: documentRevisions.createdByRunId,
        })
        .from(documentRevisions)
        .where(eq(documentRevisions.id, latest.latestRevisionId))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (sameRunRevision?.createdByRunId === input.execution.binding.runId) {
        revision = sameRunRevision;
        status = "already_synchronized";
      }
    }
  }
  try {
    if (!revision) {
      const write = await documents.upsertIssueDocument({
        issueId: input.execution.binding.issueId,
        key: "plan",
        title: "Plan",
        format: "markdown",
        body,
        baseRevisionId: baseRevisionId,
        changeSummary: provenance,
        createdByAgentId: input.execution.binding.agentId,
        createdByRunId: input.execution.binding.runId,
      });
      revision = {
        revisionNumber: write.document.latestRevisionNumber,
        id: write.document.latestRevisionId!,
      };
    }
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    const latest = await documents.getIssueDocumentByKey(
      input.execution.binding.issueId,
      "plan",
    );
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "conflict",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: latest?.latestRevisionNumber ?? null,
      currentRevisionId: latest?.latestRevisionId ?? null,
      confirmationId: null,
    };
  }
  const current = await documents.getIssueDocumentByKey(
    input.execution.binding.issueId,
    "plan",
  );
  if (!current || !revision?.id || current.latestRevisionId !== revision.id) {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "conflict",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: current?.latestRevisionNumber ?? null,
      currentRevisionId: current?.latestRevisionId ?? null,
      confirmationId: null,
    };
  }
  let confirmationId: string;
  try {
    const confirmation = await issueThreadInteractionService(input.db).create(
      {
        id: input.execution.binding.issueId,
        companyId: input.execution.binding.companyId,
      },
      planReviewConfirmationInput({
        issueId: input.execution.binding.issueId,
        documentId: current.id,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
        sourceRunId: input.execution.binding.runId,
        source: "provider_plan",
        idempotencyKey: `runner-plan-approval:v1:${input.execution.binding.runId}:${planId}:${providerRevision}:${digest}`,
      }) as never,
      {
        agentId: input.execution.binding.agentId,
        runId: input.execution.binding.runId,
      },
    );
    confirmationId = confirmation.id;
  } catch {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "approval_failed",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: revision.revisionNumber,
      currentRevisionId: revision.id,
      confirmationId: null,
    };
  }
  // Synchronization runs while the native run still owns the task. Changing
  // the task status here would revoke the run's execution lease; the pending
  // confirmation is a governance gate that the run finalizer turns into the
  // review wait.
  return {
    eventId: input.event.sourceEventId,
    planId,
    providerRevision,
    status,
    baseRevisionId: baseRevisionId,
    digest,
    documentRevision: revision.revisionNumber,
    currentRevisionId: revision.id,
    confirmationId,
  };
}

export class SessionAuthorityEpoch {
  readonly runId: string;
  #authority: PaperclipRunnerToolAuthority;
  // Per run: a new run gets a new epoch and starts with no remembered failures.
  readonly #repeatedFailures = new RepeatedToolFailureGuard();
  #revoked = false;
  readonly #drainingRun?: { runId: string; capture?: (event: PrpEvent) => Promise<void> };

  constructor(runId: string, authority: PaperclipRunnerToolAuthority, private readonly toolTrace?: NativeToolTrace,
    private readonly onAccountingEvent?: (event: PrpEvent) => Promise<void>, previous?: SessionAuthorityEpoch) {
    this.runId = runId;
    this.#authority = authority;
    if (previous) {
      this.#drainingRun = previous.runId === runId ? previous.#drainingRun
        : { runId: previous.runId, capture: previous.onAccountingEvent };
    }
  }

  revoke(): void {
    this.#revoked = true;
    this.#authority.close();
  }

  #assertCurrent(): void {
    if (this.#revoked) {
      throw new Error("native_tool_authority_epoch_revoked");
    }
  }

  async acceptAccountingEvent(event: PrpEvent) {
    if (!isNativeUsageDeliveryEvent(event)) return;
    // A restore carries no usage; it never fails delivery for another run.
    if (!isNativeUsageAccountingEvent(event) && event.runId !== this.runId && event.runId !== this.#drainingRun?.runId) return;
    this.#assertCurrent();
    if (event.runId !== this.runId && event.runId !== this.#drainingRun?.runId) throw new Error("native_usage_run_binding_mismatch");
    await (event.runId === this.runId ? this.onAccountingEvent : this.#drainingRun?.capture)?.(event);
    this.#assertCurrent();
  }

  async acceptRecoveryAccountingEvent(event: PrpEvent, capture: () => Promise<void>) {
    if (!isNativeUsageAccountingEvent(event)) return;
    this.#assertCurrent();
    if (event.runId === this.runId) throw new Error("native_recovery_usage_source_unproven");
    if (event.runId === this.#drainingRun?.runId) {
      await this.acceptAccountingEvent(event);
      return;
    }
    await capture();
    this.#assertCurrent();
  }

  definitions() {
    this.#assertCurrent();
    return this.#authority.definitions();
  }

  /** Replay a durable receipt, or settle a callback a restart orphaned
   * (orphaned-tool-callback.ts). Never executes the tool again. */
  async recover(call: Parameters<PaperclipRunnerToolAuthority["recover"]>[0], admission?: SemanticInputAdmission) {
    this.#assertCurrent();
    const result = await recoverToolCallback({ runId: this.runId, call, admission,
      recover: () => this.#authority.recover(call) });
    this.#assertCurrent();
    return result;
  }

  async execute(call: Parameters<PaperclipRunnerToolAuthority["execute"]>[0]) {
    this.#assertCurrent();
    const execute = () => this.#repeatedFailures.run(call, () => this.#authority.execute(call)).catch(async (error: unknown) => {
      if (error instanceof ToolCallLoopError) {
        await this.#authority.scheduleToolCallLoopContinuation?.(error).catch((scheduleError: unknown) => {
          logger.warn({ err: scheduleError, runId: this.runId, tool: error.tool }, "tool-call loop continuation was not queued");
        });
      }
      throw error;
    });
    return dispatchToolCallback(this.runId, call.callId, async () => this.toolTrace
      ? await this.toolTrace.execute(call, execute)
      : await execute());
  }
}

const sessionToolAuthorityEpochs = new Map<string, SessionAuthorityEpoch>();
const sessionHarnessBackupOwners = new WeakMap<SessionAuthorityEpoch, Awaited<ReturnType<typeof nativeHarnessBackupOwner>>>();
const initializingSessionToolAuthorities = new Set<string>();
const executingRunnerdSessionScopes = new Map<string, string>();
const executingNativeOwnerScopes = new Map<string, symbol>();
const executingNativeIngressAllocations = new Map<string, symbol>();
/** Session scope -> the run releasing it after its turn (warm release and
 * hand-back), which a follow-up's instruction claim may wait for. */
const settlingNativeSessionScopes = new Map<string, string>();

function releaseIdleSessionToolAuthority(scope: string): void {
  if (executingRunnerdSessionScopes.has(scope) || initializingSessionToolAuthorities.has(scope)
    || settlingNativeSessionScopes.has(scope) || warmNativeSessions.has(scope) || closingWarmNativeSessions.has(scope)) return;
  const epoch = sessionToolAuthorityEpochs.get(scope);
  if (!epoch) return;
  sessionToolAuthorityEpochs.delete(scope);
  epoch.revoke();
}

export function sessionToolAuthorityCount(): number {
  return sessionToolAuthorityEpochs.size;
}

export function nativeSessionScopeDigestIsBusy(digest: string): boolean {
  const scopes = [
    ...executingRunnerdSessionScopes.keys(),
    ...initializingSessionToolAuthorities,
    ...warmNativeSessions.keys(),
    ...closingWarmNativeSessions.keys(),
  ];
  return scopes.some(
    (scope) => createHash("sha256").update(scope).digest("hex") === digest,
  );
}

function nativeSessionKey(execution: NativeExecutionInput): string {
  return (
    execution.session.normalizedSessionId ??
    `session-${execution.binding.runId}`
  );
}

export function nativeSessionWorkspaceScope(execution: { binding: Pick<NativeExecutionInput["binding"], "runId" | "executionWorkspaceId">; workspace: NativeExecutionInput["workspace"] }) {
  if ("access" in execution.workspace) return { kind: "none" as const };
  // Projectless local runs use the heartbeat run id as a durable placeholder
  // rather than fabricating an execution_workspaces row. Do not let that
  // per-run placeholder break continuity for the same provider session; the
  // immutable workspace descriptor is the stable identity in that case.
  const transientWorkspace =
    execution.binding.executionWorkspaceId === execution.binding.runId;
  return transientWorkspace
    ? {
        kind: "transient" as const,
        cwd: execution.workspace.cwd,
        repoUrl: execution.workspace.repoUrl,
        repoRef: execution.workspace.repoRef,
        branchName: execution.workspace.branchName,
      }
    : {
        kind: "managed" as const,
        executionWorkspaceId: execution.binding.executionWorkspaceId,
      };
}

function nativeProviderSessionScope(execution: NativeExecutionInput) {
  switch (execution.provider.kind) {
    case "muse":
    case "grok_bot":
    case "openai_dot": return { kind: execution.provider.kind, bindingId: execution.provider.binding.bindingId, generation: execution.provider.binding.bindingGeneration };
    case "claude_managed":
      return {
        kind: execution.provider.kind,
        profileId: execution.provider.managedProfile.profileId,
      };
    case "aws_agentcore":
      return {
        kind: execution.provider.kind,
        profileId: execution.provider.agentCoreProfile.profileId,
      };
    case "acpx":
      return {
        kind: execution.provider.kind,
        agent: execution.provider.agent,
        profile: execution.provider.profile,
      };
    case "codex":
    case "opencode":
      // These local providers have no separate persisted profile id. Company,
      // agent, and workspace bind their credential/session context; mutable
      // model and permission settings remain in nativeSessionConfigDigest so
      // they rotate an incompatible warm session within the same scope.
      return { kind: execution.provider.kind };
  }
}

function nativeSessionScopeKey(execution: NativeExecutionInput): string {
  return canonicalJson({
    schema: "paperclip.native-session-scope.v2",
    companyId: execution.binding.companyId,
    agentId: execution.binding.agentId,
    workspace: nativeSessionWorkspaceScope(execution),
    provider: {
      driverKind: execution.session.driverKind,
      identity: nativeProviderSessionScope(execution),
    },
    normalizedSessionId: nativeSessionKey(execution),
  });
}

function nativeGitHubLauncherKey(execution: NativeExecutionInput): string {
  return canonicalJson({
    schema: "paperclip.native-github-launcher.v1",
    session: nativeSessionScopeKey(execution),
    issueId: execution.binding.issueId,
  });
}

// A plan acceptance or explicit reset can rotate the provider/session identity
// while retaining the same task sandbox and its fixed ingress port.
function nativeSessionOwnerScope(
  execution: NativeExecutionInput,
  environmentId: string | null,
): string {
  return canonicalJson({
    companyId: execution.binding.companyId,
    agentId: execution.binding.agentId,
    issueId: execution.binding.issueId,
    workspace: nativeSessionWorkspaceScope(execution),
    environmentId,
  });
}

async function retireSupersededWarmNativeSessions(
  ownerScope: string,
  nextSessionScope: string,
  nextSessionId: string,
  runId: string,
  ingress?: { db: Db; claim: NativeWarmIngressClaim },
  target?: AdapterExecutionTarget | null,
): Promise<void> {
  for (const [scope, entry] of warmNativeSessions) {
    if (scope === nextSessionScope) continue;
    const logicalOwner = entry.ownerScope === ownerScope;
    if (logicalOwner && forgetUnretiredOwnerOnOtherSandbox(scope, entry, target)) continue;
    const priorIngress = entry.ingressOwner;
    const physicalOwner = ingress && priorIngress && nativeWarmIngressAllocation(priorIngress.ingress) === nativeWarmIngressAllocation(ingress.claim.ingress);
    if (!logicalOwner && !physicalOwner) continue;
    // This run's own instruction-directory reservation on the prior owner of
    // the same task is not contention. A follow-up that cannot resume the
    // saved session reserves that directory, then must retire the old provider
    // while keeping the directory it adopted. Any other reservation is busy.
    const ownReservation = logicalOwner && entry.preparingRunId === runId;
    if (entry.busy || (entry.preparingRunId && !ownReservation) || executingRunnerdSessionScopes.has(scope)) {
      throw new Error("native_session_supervisor_busy");
    }
    if (!logicalOwner) {
      await assertNativeWarmIngressRetirement(ingress!.db, ingress!.claim, priorIngress!);
      if (warmNativeSessions.get(scope) !== entry || entry.ingressOwner !== priorIngress
        || entry.busy || entry.preparingRunId || executingRunnerdSessionScopes.has(scope)) throw new Error("native_session_supervisor_busy");
    }
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.busy = true;
    entry.closeOnReleaseReason = logicalOwner ? "warm native session identity changed" : "warm native ingress requires another session";
    try {
      await retireWarmPredecessor(entry, entry.closeOnReleaseReason, {
        discardUnsettledSession: logicalOwner && entry.normalizedSessionId !== nextSessionId,
        ...(ownReservation ? { preserveInstructionsForRunId: runId } : {}),
      });
      // A failed close keeps the reservation, so its release retries retirement.
      if (ownReservation) entry.preparingRunId = undefined;
      forgetWarmNativeSession(scope, entry);
      if (!logicalOwner) await assertNativeWarmIngressRetirement(ingress!.db, ingress!.claim, priorIngress!);
    } finally {
      // A failed close retains the owner and prevents launch. A later attempt
      // must retry retirement, never adopt this partially closed transport.
      entry.busy = false;
    }
  }
}

function legacyCompanyNativeSessionScopeKey(
  execution: NativeExecutionInput,
): string {
  return JSON.stringify([
    execution.binding.companyId,
    nativeSessionKey(execution),
  ]);
}

function runnerdStateBase(): string {
  return (
    process.env.PAPERCLIP_RUNNER_STATE_DIR ??
    resolve(
      resolvePaperclipInstanceRoot(),
      "runtime",
      "paperclip-runner",
      "durable-sessions",
    )
  );
}

/**
 * A runner launch requested without a recorded process identity leaves no PID
 * to verify. On this host it is proven absent when no process carries the
 * run's runner arguments and no saved runner state belongs to the run, or,
 * when the caller passes `launchRequestedAt` because every earlier runner of
 * the run was proven stopped, when that state's command journal and lineage
 * files all predate the launch request: a provider starts only from a command
 * the runner journals first.
 */
export async function unidentifiedLocalRunnerProvenAbsent(input: {
  runId: string; execution: unknown; launchRequestedAt?: number | null;
}): Promise<boolean> {
  let execution: NativeExecutionInput;
  try {
    execution = parseNativeExecutionInput(input.execution);
  } catch {
    return false;
  }
  if (execution.binding.runId !== input.runId) return false;
  if (!(await noLocalRunnerProcessForRun(input.runId))) return false;
  const root = scopedRunnerdStateRoot(execution);
  const candidates = [root];
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  try {
    if (existsSync(quarantine)) {
      for (const name of readdirSync(quarantine)) {
        if (name.startsWith(`${basename(root)}.`)) candidates.push(resolve(quarantine, name));
      }
    }
  } catch {
    return false;
  }
  for (const candidate of candidates) {
    if (!existsSync(resolve(candidate, "control-plane", "control-plane-state.json"))) continue;
    try {
      if (record(readRunnerdControlPlaneState(candidate).identity).runId === input.runId &&
          !runnerStateUnchangedSince(candidate, input.launchRequestedAt)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const COARSE_FILE_TIMESTAMP_MARGIN_MS = 2_000;

function runnerStateUnchangedSince(root: string, requestedAt: number | null | undefined): boolean {
  if (typeof requestedAt !== "number" || !Number.isFinite(requestedAt)) return false;
  const stateFile = resolve(root, "runner", "runner-state.json");
  const lineage = resolve(root, "runner", "process-lineage");
  const paths = [stateFile, ...existsSync(lineage) ? readdirSync(lineage).map(name => resolve(lineage, name)) : []];
  return paths.every(path => {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (path === stateFile && !stats) return true;
    if (!stats?.isFile()) return false;
    const coarseTimestamp = stats.mtimeMs % 1000 === 0;
    return stats.mtimeMs + (coarseTimestamp ? COARSE_FILE_TIMESTAMP_MARGIN_MS : 0) < requestedAt;
  });
}

/** `paperclip-runnerd` is always launched with `--run-id <runId>`. A failed or
 * slow process listing proves nothing, so it keeps the caller blocked. */
export async function noLocalRunnerProcessForRun(runId: string): Promise<boolean> {
  const listing = await new Promise<string | null>(resolve => {
    execFile("ps", ["-axww", "-o", "command="], { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout));
  });
  return listing !== null && !listing.split("\n").some(line => line.includes(`--run-id ${runId}`));
}

export function scopedRunnerdStateRoot(execution: NativeExecutionInput): string {
  // The pending Antigravity candidate owns a fresh per-turn daemon. Its native
  // conversation is stored separately and may load under each new run's grant.
  // A qualified release keeps the ordinary per-session scope.
  const scope = antigravityUsesRunScopedState(execution)
    ? JSON.stringify([nativeSessionScopeKey(execution), execution.binding.runId])
    : nativeSessionScopeKey(execution);
  return resolve(
    runnerdStateBase(),
    createHash("sha256").update(scope).digest("hex"),
  );
}

function scrubRunnerdQuarantineLaunchState(root: string): void {
  const codexHome = resolve(root, "codex-home");
  const codexHomeStats = lstatSync(codexHome, { throwIfNoEntry: false });
  if (!codexHomeStats) return;
  if (!codexHomeStats.isDirectory() || codexHomeStats.isSymbolicLink()) {
    throw new Error("runner_state_directory_unsafe");
  }
  for (const name of CODEX_HOME_NON_PERSISTENT_ENTRIES) {
    const entry = resolve(codexHome, name);
    const stats = lstatSync(entry, { throwIfNoEntry: false });
    if (!stats) continue;
    // Remove symlinks themselves, never their targets. Real temporary
    // directories are safe to remove recursively inside the verified home.
    rmSync(entry, {
      recursive: stats.isDirectory() && !stats.isSymbolicLink(),
      force: true,
    });
  }
}

function retireFailedBeforeTurnSessionRoot(execution: NativeExecutionInput): void {
  const root = scopedRunnerdStateRoot(execution);
  if (existsSync(root)) quarantineRunnerdStateRoot(root, "identity_indeterminate");
}

function quarantineRunnerdStateRoot(
  root: string,
  reason: "identity_indeterminate" | "identity_mismatch" | "bootstrap_retry_retired",
): string {
  const stateBase = resolve(runnerdStateBase());
  const resolvedRoot = resolve(root);
  const stateKey = basename(resolvedRoot);
  // Callers pass only roots derived by this module. Keep that boundary explicit
  // so a future call site cannot turn quarantine into an arbitrary filesystem
  // move, and never follow or move a symlink in place of the state directory.
  if (
    dirname(resolvedRoot) !== stateBase ||
    !/^[a-f0-9]{64}$/.test(stateKey) ||
    !isSafeNativeStateDirectory(resolvedRoot)
  ) {
    throw new Error("runner_state_directory_unsafe");
  }
  // Quarantine retains durable session history for diagnosis and recovery, but
  // launch credentials and transient files are re-materializable and must not
  // survive after this state loses authority.
  scrubRunnerdQuarantineLaunchState(resolvedRoot);
  const quarantineRoot = resolve(stateBase, "quarantine");
  mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
  if (!isSafeNativeStateDirectory(quarantineRoot)) {
    throw new Error("runner_state_directory_unsafe");
  }
  const quarantinedAt = Date.now();
  const destination = resolve(
    quarantineRoot,
    `${stateKey}.${reason}.${quarantinedAt}.${process.pid}.${randomUUID()}`,
  );
  renameSync(resolvedRoot, destination);
  noteNativeRunnerEvidence(quarantinedAt);
  return destination;
}

function legacyCompanyRunnerdStateRoot(
  execution: NativeExecutionInput,
): string {
  return resolve(
    runnerdStateBase(),
    createHash("sha256")
      .update(legacyCompanyNativeSessionScopeKey(execution))
      .digest("hex"),
  );
}

function legacyRunnerdStateRoot(execution: NativeExecutionInput): string {
  return resolve(
    runnerdStateBase(),
    createHash("sha256").update(nativeSessionKey(execution)).digest("hex"),
  );
}

function migrateLegacyRunnerdStateRoot(input: {
  legacy: string;
  scoped: string;
  execution: NativeExecutionInput;
  verifiedPriorRunId?: string;
}): string | null {
  if (!existsSync(input.legacy)) return null;
  if (!isSafeNativeStateDirectory(input.legacy)) {
    throw new Error("runner_state_directory_unsafe");
  }
  const legacyIdentity = readRunnerdDurableIdentity(input.legacy);
  const exactRun = durableIdentityMatchesExecution(
    legacyIdentity,
    input.execution,
  );
  const verifiedSettledPriorRun = Boolean(
    input.verifiedPriorRunId &&
    legacyIdentity?.runId === input.verifiedPriorRunId &&
    durableIdentityMatchesSession(legacyIdentity, input.execution),
  );
  if (!exactRun && !verifiedSettledPriorRun) {
    // A legacy path does not encode the full session scope. A mismatch may be
    // valid live state owned by another agent/workspace, so refusing the claim
    // is safe but moving that ambiguous directory is not.
    throw new Error("runner_state_identity_mismatch: legacy_owner_unverified");
  }
  if (
    exactRun &&
    legacyIdentity &&
    ["absent", "indeterminate"].includes(
      runnerdAuthorityLifecycle(
        input.legacy,
        legacyIdentity as RunnerdDurableIdentity,
      ),
    )
  ) {
    quarantineRunnerdStateRoot(input.legacy, "identity_indeterminate");
    throw new Error("runner_state_identity_mismatch: legacy_authority_indeterminate");
  }
  try {
    renameSync(input.legacy, input.scoped);
  } catch (error) {
    // Another in-process recovery may have won the atomic rename. The scoped
    // directory is authoritative once it exists; otherwise preserve the
    // original migration failure rather than silently starting empty state.
    if (!isSafeNativeStateDirectory(input.scoped)) throw error;
    const scopedIdentity = readRunnerdDurableIdentity(input.scoped);
    const exactScopedRun = durableIdentityMatchesExecution(
      scopedIdentity,
      input.execution,
    );
    const sameVerifiedPriorRun = Boolean(
      input.verifiedPriorRunId &&
      scopedIdentity &&
      scopedIdentity.runId === input.verifiedPriorRunId &&
      scopedIdentity.runnerInstanceId === legacyIdentity?.runnerInstanceId &&
      scopedIdentity.environmentLeaseId ===
        legacyIdentity?.environmentLeaseId &&
      durableIdentityMatchesSession(scopedIdentity, input.execution),
    );
    if (!exactScopedRun && !sameVerifiedPriorRun) {
      throw new Error("runner_state_identity_mismatch: migration_destination_owner_changed");
    }
  }
  return input.scoped;
}

function savePluginRunnerCheckpoint(root: string, state: Record<string, unknown>, identity: Record<string, unknown>) {
  const fields = ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"];
  if (state.schema !== RUNNERD_STATE_SCHEMA || !RUNNERD_STATE_LIFECYCLES.has(String(state.lifecycle))
    || fields.some(key => typeof identity[key] !== "string" || state[key] !== identity[key])) {
    throw new Error("Plugin Runner checkpoint identity mismatch");
  }
  const path = resolve(root, "plugin-runner-state.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  // Keep only the verified lifecycle identity. Provider state stays on the execution host.
  writeFileSync(temporary, JSON.stringify({ schema: state.schema, lifecycle: state.lifecycle,
    ...Object.fromEntries(fields.map(key => [key, state[key]])) }), { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

async function logPostTerminalEvents(root: string, onLog: ((stream: "stdout" | "stderr", chunk: string) => Promise<void> | void) | undefined) {
  let summary: string | null = null;
  try {
    summary = summarizePostTerminalEvents(record(JSON.parse(readBoundedNativeFile(
      resolve(root, "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
      "runner_durable_identity_too_large").toString("utf8"))));
  } catch { /* Recovery reports an unreadable journal itself. */ }
  if (summary) await onLog?.("stdout", `[paperclip-runner] The previous run recorded these events after it finished: ${summary}.\n`);
}

function readPluginRunnerReceiptRunId(root: string): unknown {
  try {
    return record(JSON.parse(readBoundedNativeFile(resolve(root, "plugin-runner-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8"))).runId;
  } catch { return null; }
}

function pluginRunnerdAuthorityLifecycle(
  root: string,
  identity: RunnerdDurableIdentity,
): "absent" | "suspended" | "not_suspended" | "indeterminate" {
  try {
    const state = record(JSON.parse(readBoundedNativeFile(resolve(root, "plugin-runner-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8")));
    if (state.schema !== RUNNERD_STATE_SCHEMA || !RUNNERD_STATE_LIFECYCLES.has(String(state.lifecycle))
      || !Object.entries(identity).every(([key, value]) => state[key] === value)) return "indeterminate";
    return state.lifecycle === "suspended" ? "suspended" : "not_suspended";
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "indeterminate"; }
}

function runnerdAuthorityLifecycle(
  root: string,
  identity: RunnerdDurableIdentity,
): "absent" | "suspended" | "not_suspended" | "indeterminate" {
  const runnerRoot = resolve(root, "runner");
  if (!existsSync(runnerRoot)) return pluginRunnerdAuthorityLifecycle(root, identity);
  if (!isSafeNativeStateDirectory(runnerRoot)) return "indeterminate";
  const statePath = resolve(runnerRoot, "runner-state.json");
  if (!existsSync(statePath)) {
    try {
      // Older remote transports created this controller-side placeholder even
      // though runner state was owned by the sandbox. It carries no authority,
      // so a verified plugin receipt or failover backup may be consulted. Any non-empty direct
      // directory remains indeterminate and therefore blocks fallback.
      return readdirSync(runnerRoot).length === 0 ? pluginRunnerdAuthorityLifecycle(root, identity) : "indeterminate";
    } catch {
      return "indeterminate";
    }
  }
  try {
    const state = record(
      JSON.parse(
        readBoundedNativeFile(
          statePath,
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      state.schema !== RUNNERD_STATE_SCHEMA ||
      typeof state.lifecycle !== "string" ||
      !RUNNERD_STATE_LIFECYCLES.has(state.lifecycle)
    ) {
      return "indeterminate";
    }
    if (
      state.runnerInstanceId === identity.runnerInstanceId &&
      state.environmentLeaseId === identity.environmentLeaseId &&
      state.runId === identity.runId &&
      state.normalizedSessionId === identity.normalizedSessionId
    ) {
      if (state.lifecycle === "suspended") return "suspended";
      return "not_suspended";
    }
    return "indeterminate";
  } catch {
    return "indeterminate";
  }
}

function runnerdAuthorityLifecycleWithVerifiedBackup(input: {
  root: string;
  identity: RunnerdDurableIdentity;
  execution: NativeExecutionInput;
  allowVerifiedBackup: boolean;
}): "suspended" | "not_suspended" | "indeterminate" {
  const direct = runnerdAuthorityLifecycle(input.root, input.identity);
  if (direct !== "absent") return direct;
  if (!input.allowVerifiedBackup) return "indeterminate";
  const backup = verifyNativeHarnessBackup({
    root: input.root,
    execution: input.execution,
    runnerInstanceId: input.identity.runnerInstanceId,
  });
  if (!backup) return "indeterminate";
  const backupLifecycle = runnerdAuthorityLifecycle(
    backup.root,
    input.identity,
  );
  return backupLifecycle === "absent" ? "indeterminate" : backupLifecycle;
}

type PriorRunnerdStateVerification =
  | "verified"
  | "retained_warm_runner"
  | "active"
  | "authority_indeterminate"
  | "scope_mismatch"
  | "terminal_state_indeterminate"
  | "unavailable";

const CLEANUP_CANONICAL_FILES = [
  "control-plane/control-plane-state.json",
  "runner/runner-state.json",
  "runner/codex-provider-state.json",
] as const;
const CLEANUP_ACTIVATION_FILE = "cleanup-activation.json";

function cleanupStateSnapshot(root: string, providerFile = "codex-provider-state.json") {
  if (
    ![root, resolve(root, "runner"), resolve(root, "control-plane")].every(
      isSafeNativeStateDirectory,
    )
  ) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  const files = [...CLEANUP_CANONICAL_FILES.slice(0, 2), `runner/${providerFile}`];
  const bytes = files.map((file) =>
    readBoundedNativeFile(
      resolve(root, file),
      file === "control-plane/control-plane-state.json"
        ? NATIVE_CONTROL_PLANE_STATE_MAX_BYTES
        : NATIVE_RUNNER_STATE_MAX_BYTES,
      "native_cleanup_maintenance_unproven",
    ),
  );
  const [control, runner, provider] = bytes.map((value) =>
    record(JSON.parse(value.toString("utf8"))),
  );
  const fileSha256 = bytes.map((value) =>
    createHash("sha256").update(value).digest("hex"),
  ) as [string, string, string];
  return {
    control: control!,
    runner: runner!,
    provider: provider!,
    fileSha256,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(fileSha256))
      .digest("hex"),
  };
}

function cleanupProcessAbsent(pid: unknown): pid is number {
  if (
    process.platform === "win32" ||
    !Number.isSafeInteger(pid) ||
    Number(pid) <= 0
  )
    return false;
  return [Number(pid), -Number(pid)].every((target) => {
    try {
      process.kill(target, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  });
}

function cleanupCanonicalVacancy(root: string) {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!isSafeNativeStateDirectory(root) || readdirSync(root).length !== 0) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  return {
    device: stat.dev,
    inode: stat.ino,
    mode: stat.mode,
    modifiedAt: stat.mtimeMs,
  };
}

function cleanupArchiveRootIdentity(root: string) {
  if (!isSafeNativeStateDirectory(root))
    throw new Error("native_cleanup_maintenance_unproven");
  const stat = lstatSync(root);
  return { device: stat.dev, inode: stat.ino, mode: stat.mode };
}

/** Raw runner events and normalized driver events are distinct streams. Bind
 * the retained raw journal to the server-accepted result, not a guessed shared
 * event identifier. This is read-only and never interprets a tool as a request. */
export function retainedNativeCleanupJournalMatches(input: {
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    | "id"
    | "companyId"
    | "agentId"
    | "nativeIssueId"
    | "nativeSessionId"
    | "runnerInstanceId"
    | "completionContractId"
    | "completionContractSha256"
  >;
  execution: NativeExecutionInput;
  accepted: Pick<
    typeof nativeRunResults.$inferSelect,
    | "schemaStatus"
    | "resultJson"
    | "turnId"
    | "canonicalSha256"
    | "serverFingerprint"
  >;
  control: Record<string, unknown>;
  providerSessionId: string;
  providerAccountSessionId?: string | null;
  persistedEvents: Array<
    Pick<
      typeof heartbeatRunEvents.$inferSelect,
      | "eventType"
      | "payload"
      | "sourceInstanceId"
      | "sourceEventId"
      | "sourceSeq"
      | "sourcePayloadSha256"
    >
  >;
}): boolean {
  const { run, accepted, control } = input;
  const envelope = record(accepted.resultJson);
  const terminal = record(envelope.terminal);
  if (
    accepted.schemaStatus !== "accepted" ||
    !accepted.turnId ||
    terminal.turnTerminalState !== "completed" ||
    terminal.runTerminalState !== "succeeded" ||
    !Array.isArray(control.committedEvents) ||
    !Array.isArray(control.commands)
  )
    return false;
  const canonical = {
    result: envelope.result,
    terminal: envelope.terminal,
    turnId: accepted.turnId,
  };
  const fingerprint = nativeSha256({
    runId: run.id,
    completionContractSha256: run.completionContractSha256,
    canonicalSha256: accepted.canonicalSha256,
  });
  const validPersisted = input.persistedEvents.filter((row) => {
    const parsed = validatePrpEvent(record(row.payload).prpEvent);
    return (
      parsed.ok &&
      parsed.event.runId === run.id &&
      parsed.event.normalizedSessionId === run.nativeSessionId &&
      parsed.event.sourceInstanceId === row.sourceInstanceId &&
      parsed.event.sourceEventId === row.sourceEventId &&
      parsed.event.sourceSeq === row.sourceSeq &&
      row.sourcePayloadSha256 === nativeSha256(parsed.event)
    );
  });
  const identities = validPersisted.filter(
    (row) =>
      ["session.started", "session.resumed"].includes(row.eventType) &&
      row.sourceInstanceId === run.runnerInstanceId,
  );
  if (identities.length !== 1) return false;
  const identityEvent = record(record(identities[0]!.payload).prpEvent);
  const identityPayload = record(identityEvent.payload);
  if (
    identityPayload.providerSessionId !==
      (input.providerAccountSessionId ?? input.providerSessionId) ||
    identityPayload.driverSessionId !== input.providerSessionId ||
    identityEvent.sourceKind !== "runner" ||
    identityEvent.eventType !== identities[0]!.eventType ||
    identityEvent.sourceEventId !==
      `${run.runnerInstanceId}:${run.id}:${identityEvent.sourceSeq}`
  )
    return false;
  const boundDigest = validPersisted.some((row) => {
    const event = record(record(row.payload).prpEvent);
    return (
      event.sourceKind === "control_plane" &&
      nativeSha256({
        binding: {
          companyId: run.companyId,
          issueId: run.nativeIssueId,
          agentId: run.agentId,
          runId: run.id,
          sessionId: run.nativeSessionId,
          sourceInstanceId: run.runnerInstanceId,
          controlPlaneSourceInstanceId: row.sourceInstanceId,
          completionContractId: run.completionContractId,
          completionContractSha256: run.completionContractSha256,
        },
        ...canonical,
      }) === accepted.canonicalSha256
    );
  });
  if (!(
    (accepted.canonicalSha256 === `sha256:${nativeSha256(canonical)}` &&
      accepted.serverFingerprint === `sha256:${fingerprint}`) ||
    (accepted.serverFingerprint === fingerprint && boundDigest)
  ))
    return false;
  const events = control.committedEvents.map((entry) =>
    record(record(record(entry).envelope).payload),
  );
  const durableIdentity = record(control.identity);
  const boundRaw = (event: Record<string, unknown>) =>
    validatePrpEvent(event).ok &&
    event.runId === run.id &&
    event.sourceInstanceId === run.runnerInstanceId &&
    event.sourceKind === "runner" &&
    event.normalizedSessionId === run.nativeSessionId &&
    event.turnId === durableIdentity.turnId &&
    event.itemId === durableIdentity.itemId;
  const commands = control.commands.map(record);
  const contract = input.execution.completionContract.contract;
  if (
    !commands.some(
      (command) =>
        ["run.prepare", "run.attach"].includes(String(command.type)) &&
        command.status === "completed" &&
        canonicalJson(record(command.payload).completionContract) ===
          canonicalJson({
            revision: contract.revision,
            criterionIds: contract.criteria.map((criterion) => criterion.id),
          }),
    )
  )
    return false;
  if (
    !commands.some(
      (command) =>
        command.type === "turn.start" &&
        command.status === "completed" &&
        record(record(command.result).result).providerTurnId ===
          accepted.turnId,
    )
  )
    return false;
  if (
    !events.some(
      (event) =>
        event.eventType === "turn.accepted" &&
        boundRaw(event) &&
        record(event.payload).providerTurnId === accepted.turnId &&
        record(event.payload).providerSessionId === input.providerSessionId,
    )
  )
    return false;
  const submissions = events.filter(
    (event) =>
      event.eventType === "semantic_tool.input" &&
      record(event.payload).semantic_tool &&
      record(record(event.payload).semantic_tool).operationId ===
        "paperclip_finish",
  );
  if (submissions.length !== 1) return false;
  const event = submissions[0]!;
  const semantic = record(record(event.payload).semantic_tool);
  const correlation = record(semantic.correlation);
  const result = validatePrpStructuredRunResult(semantic.input);
  if (
    !boundRaw(event) ||
    !result.ok ||
    canonicalJson(result.result) !== canonicalJson(envelope.result) ||
    semantic.schema !== "paperclip.prp.semantic_tool.v1" ||
    semantic.schemaVersion !== 1 ||
    semantic.phase !== "input" ||
    typeof semantic.callId !== "string" ||
    !semantic.callId ||
    record(semantic.content).digest !==
      `sha256:${nativeSha256(semantic.input)}` ||
    event.runId !== run.id ||
    event.sourceInstanceId !== run.runnerInstanceId ||
    event.normalizedSessionId !== run.nativeSessionId ||
    correlation.runId !== run.id ||
    correlation.normalizedSessionId !== run.nativeSessionId ||
    correlation.turnId !== event.turnId ||
    correlation.itemId !== event.itemId
  )
    return false;
  return (
    events.some((candidate) => {
      const outcome = record(record(candidate.payload).semantic_tool);
      return (
        candidate.eventType === "semantic_tool.result" &&
        boundRaw(candidate) &&
        candidate.runId === run.id &&
        candidate.sourceInstanceId === run.runnerInstanceId &&
        candidate.normalizedSessionId === run.nativeSessionId &&
        outcome.schema === semantic.schema &&
        outcome.schemaVersion === 1 &&
        outcome.phase === "result" &&
        outcome.operationId === semantic.operationId &&
        outcome.callId === semantic.callId &&
        outcome.outcome === "succeeded" &&
        outcome.code === "semantic_tool_succeeded" &&
        outcome.operationReceiptId === `operation_${semantic.callId}` &&
        canonicalJson(outcome.correlation) ===
          canonicalJson(semantic.correlation)
      );
    }) &&
    commands.some((command) => {
      const payload = record(command.payload);
      return (
        command.type === "semantic_tool.result" &&
        command.status === "completed" &&
        payload.callId === semantic.callId &&
        payload.operationId === semantic.operationId &&
        payload.isError === false &&
        payload.sourceEventId === event.sourceEventId &&
        payload.sourceEventType === event.eventType &&
        // Current receipts retain a digest; older journals retain the input.
        // If both exist, both must bind to the accepted semantic input.
        (payload.inputDigest === undefined
          ? canonicalJson(payload.input) === canonicalJson(semantic.input)
          : payload.inputDigest === nativeSha256(semantic.input) &&
            (payload.input === undefined ||
              canonicalJson(payload.input) === canonicalJson(semantic.input))) &&
        canonicalJson(payload.correlation) ===
          canonicalJson(semantic.correlation) &&
        record(record(command.result).result).callId === semantic.callId
      );
    })
  );
}

/** Durable, content-free evidence for an authenticated maintenance event.
 * Never feed raw cleanup output into the normal driver/progress namespace. */
export async function appendRetainedNativeCleanupEvent(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId: string;
    nativeSessionId: string;
    runnerInstanceId: string;
    requestId: string;
    event: PrpEvent;
  },
): Promise<void> {
  const parsed = validatePrpEvent(input.event);
  if (
    !parsed.ok ||
    parsed.event.runId !== input.runId ||
    parsed.event.normalizedSessionId !== input.nativeSessionId ||
    parsed.event.sourceInstanceId !== input.runnerInstanceId ||
    parsed.event.sourceKind !== "runner" ||
    !input.requestId
  ) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  const event = parsed.event;
  const receipt = {
    schema: "paperclip.native_cleanup_event.v1",
    requestId: input.requestId,
    rawSourceInstanceId: event.sourceInstanceId,
    rawSourceEventId: event.sourceEventId,
    rawSourceSeq: event.sourceSeq,
    rawEventType: event.eventType,
    rawCanonicalSha256: nativeSha256(event),
  };
  await appendHeartbeatRunEvent(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    eventType: "native.cleanup.event",
    stream: "system",
    level: "info",
    payload: { nativeCleanupEvent: receipt },
    nativeSource: {
      sourceInstanceId: `${input.runnerInstanceId}:cleanup:${input.requestId}`,
      sourceEventId: `cleanup:${input.requestId}:${event.sourceEventId}`,
      sourceSeq: event.sourceSeq,
      protocolSchemaVersion: 1,
      canonicalPayload: receipt,
    },
  });
}

function cleanupProviderHomeSnapshot(home: string, content: boolean) {
  const entries: Array<{
    path: string;
    directory: boolean;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    sha256?: string;
  }> = [];
  let bytes = 0;
  const visit = (relative: string, depth: number) => {
    if (depth > 32 || entries.length >= MAX_REMOTE_CHECKPOINT_ENTRIES)
      throw new Error("native_cleanup_maintenance_unproven");
    const path = resolve(home, relative);
    const metadata = lstatSync(path);
    if (
      metadata.isSymbolicLink() ||
      (!metadata.isFile() && !metadata.isDirectory())
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const entry = {
      path: relative,
      directory: metadata.isDirectory(),
      dev: metadata.dev,
      ino: metadata.ino,
      size: metadata.isDirectory() ? 0 : metadata.size,
      mtimeMs: metadata.mtimeMs,
      ctimeMs: metadata.ctimeMs,
    };
    entries.push(entry);
    if (entry.directory) {
      const directory = opendirSync(path);
      const children: string[] = [];
      try {
        for (
          let child = directory.readSync();
          child !== null;
          child = directory.readSync()
        ) {
          if (
            !relative &&
            (CODEX_HOME_NON_PERSISTENT_ENTRIES as readonly string[]).includes(
              child.name,
            )
          )
            continue;
          if (children.length + entries.length >= MAX_REMOTE_CHECKPOINT_ENTRIES)
            throw new Error("native_cleanup_maintenance_unproven");
          children.push(child.name);
        }
      } finally {
        directory.closeSync();
      }
      for (const name of children.sort())
        visit(relative ? `${relative}/${name}` : name, depth + 1);
    } else {
      bytes += metadata.size;
      if (bytes > MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES)
        throw new Error("native_cleanup_maintenance_unproven");
      if (content) {
        const value = readBoundedNativeFile(
          path,
          metadata.size,
          "native_cleanup_maintenance_unproven",
        );
        (entry as (typeof entries)[number]).sha256 = createHash("sha256")
          .update(value)
          .digest("hex");
      }
    }
    const after = lstatSync(path);
    if (
      after.dev !== metadata.dev ||
      after.ino !== metadata.ino ||
      after.mtimeMs !== metadata.mtimeMs ||
      after.ctimeMs !== metadata.ctimeMs ||
      after.size !== metadata.size
    )
      throw new Error("native_cleanup_maintenance_unproven");
  };
  visit("", 0);
  return {
    entries,
    bytes,
    metadataFingerprint: nativeSha256(
      entries.map(({ sha256: _sha, ...entry }) => entry),
    ),
    fingerprint: content
      ? nativeSha256(
          entries.map(({ path, directory, size, sha256 }) => ({
            path,
            directory,
            size,
            ...(sha256 ? { sha256 } : {}),
          })),
        )
      : null,
  };
}

function copyCleanupProviderHome(
  source: string,
  destination: string,
  snapshot: ReturnType<typeof cleanupProviderHomeSnapshot>,
) {
  for (const entry of snapshot.entries) {
    const target = resolve(destination, entry.path);
    if (entry.directory) mkdirSync(target, { mode: 0o700 });
    else {
      const value = readBoundedNativeFile(
        resolve(source, entry.path),
        entry.size,
        "native_cleanup_maintenance_unproven",
      );
      if (createHash("sha256").update(value).digest("hex") !== entry.sha256)
        throw new Error("native_cleanup_maintenance_unproven");
      writeFileSync(target, value, { flag: "wx", mode: 0o600 });
    }
  }
  if (
    cleanupProviderHomeSnapshot(source, false).metadataFingerprint !==
      snapshot.metadataFingerprint ||
    cleanupProviderHomeSnapshot(destination, true).fingerprint !==
      snapshot.fingerprint
  )
    throw new Error("native_cleanup_maintenance_unproven");
}

export function rebaseRetainedNativeCleanupProviderHome(
  home: string,
  canonicalHome: string,
  threadId: string,
  destination: "staging" | "canonical",
) {
  if (resolve(home) === resolve(canonicalHome))
    throw new Error("native_cleanup_maintenance_unproven");
  const snapshot = cleanupProviderHomeSnapshot(home, true);
  const rollouts = snapshot.entries.filter(
    (entry) =>
      !entry.directory &&
      entry.path.startsWith("sessions/") &&
      entry.path.endsWith(`-${threadId}.jsonl`),
  );
  if (rollouts.length !== 1)
    throw new Error("native_cleanup_maintenance_unproven");
  const rollout = rollouts[0]!;
  const bytes = readBoundedNativeFile(
    resolve(home, rollout.path),
    rollout.size,
    "native_cleanup_maintenance_unproven",
  );
  const newline = bytes.indexOf(10);
  if (newline < 0 || newline > 64 * 1024)
    throw new Error("native_cleanup_maintenance_unproven");
  const first = record(JSON.parse(bytes.subarray(0, newline).toString("utf8")));
  if (first.type !== "session_meta" || record(first.payload).id !== threadId)
    throw new Error("native_cleanup_maintenance_unproven");
  // Only open the NEW private copy. Codex 0.153.4 deliberately does not fall
  // back to a filesystem scan for paginated threads: SQLite selects the exact
  // immutable rollout, which can differ after thread/revert. Relocate only
  // that already-proven path, never choose another rollout or change its mode.
  const sqlite = resolve(home, "state_5.sqlite");
  if (
    snapshot.entries.some(
      (entry) =>
        /^state_\d+\.sqlite$/.test(entry.path) &&
        entry.path !== "state_5.sqlite",
    )
  )
    throw new Error("native_cleanup_maintenance_unproven");
  if (!existsSync(sqlite)) return;
  const database = new DatabaseSync(sqlite);
  try {
    database.exec("BEGIN IMMEDIATE");
    // The pinned schema has insert and timestamp-only triggers. None fire
    // for this column-only update; unknown/general update triggers deny it.
    if (
      database
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name COLLATE NOCASE = 'threads'",
        )
        .all()
        .some(
          (trigger) =>
            typeof trigger.sql !== "string" ||
            !/^CREATE\s+TRIGGER\s+[a-z_][a-z0-9_]*\s+AFTER\s+(?:INSERT|UPDATE\s+OF\s+(?:created_at|updated_at))\s+ON\s+threads\s/i.test(
              trigger.sql,
            ),
        )
    )
      throw new Error("native_cleanup_maintenance_unproven");
    // Foreign-key actions can also mutate other tables without an explicit
    // trigger. Unknown cascading topology is not an exact path relocation.
    if (
      database
        .prepare(
          `SELECT 1 FROM sqlite_schema AS s
           JOIN pragma_foreign_key_list(s.name) AS f
           WHERE s.type = 'table' AND f."table" COLLATE NOCASE = 'threads'
             AND f.on_update NOT IN ('NO ACTION', 'RESTRICT') LIMIT 1`,
        )
        .get()
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const row = database
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId);
    if (
      !row ||
      typeof row.rollout_path !== "string" ||
      ![
        resolve(home, rollout.path),
        resolve(canonicalHome, rollout.path),
      ].includes(row.rollout_path) ||
      !["legacy", "paginated"].includes(String(row.history_mode)) ||
      (record(first.payload).history_mode ?? "legacy") !== row.history_mode
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const target = resolve(
      destination === "staging" ? home : canonicalHome,
      rollout.path,
    );
    if (row.rollout_path !== target) {
      const changed = database
        .prepare(
          "UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ? AND history_mode = ?",
        )
        .run(target, threadId, row.rollout_path, row.history_mode);
      if (changed.changes !== 1)
        throw new Error("native_cleanup_maintenance_unproven");
    }
    const after = database
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId);
    if (nativeSha256(after) !== nativeSha256({ ...row, rollout_path: target }))
      throw new Error("native_cleanup_maintenance_unproven");
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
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
function failedStartupRetired(attempt: unknown): boolean {
  if (attempt == null) return true;
  const startup = record(attempt);
  return startup.phase === "initialization_failed" && startup.directChildExitObserved === true &&
    cleanupProcessAbsent(startup.processId) &&
    (startup.processGroupId == null || cleanupProcessAbsent(startup.processGroupId));
}

/** The session's state root, or, when only the fence's quarantine holds it,
 * that one `identity_indeterminate` copy. Several copies are ambiguous. */
function quarantinedOwnerStateRoot(scoped: string): string {
  if (existsSync(scoped)) return scoped;
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  if (!isSafeNativeStateDirectory(quarantine)) return scoped;
  const copies = readdirSync(quarantine).filter(name => name.startsWith(`${basename(scoped)}.identity_indeterminate.`));
  return copies.length === 1 ? resolve(quarantine, copies[0]!) : scoped;
}

export async function verifyStoppedNativeSessionForContinuation(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "runtimeMode" |
    "status" | "finishedAt" | "nativeIssueId" | "nativeSessionId" | "runnerInstanceId" | "runnerProfileJson" |
    "errorCode" | "createdAt" | "processPid" | "processGroupId" | "processStartedAt">,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  try {
    if (run.runtimeMode !== "native" || !["failed", "cancelled", "interrupted", "timed_out"].includes(run.status) ||
        !run.finishedAt || !run.nativeIssueId || !run.nativeSessionId || !run.runnerInstanceId) return null;
    const execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
    if (!(["codex", "acpx"] as string[]).includes(execution.provider.kind) ||
        execution.binding.runId !== run.id || execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId || execution.binding.issueId !== run.nativeIssueId ||
        nativeSessionKey(execution) !== run.nativeSessionId) return null;
    const scope = nativeSessionScopeKey(execution);
    const idle = () => !activeNativeSessions.has(run.id) && !executingRunnerdSessionScopes.has(scope) &&
      !initializingSessionToolAuthorities.has(scope) && !warmNativeSessions.has(scope);
    if (!idle()) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    if (leases.some(lease => lease.provider !== "local" || !lease.releasedAt ||
        lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return null;
    // A run refused at the prior-owner fence moved the owner's state to
    // quarantine before it failed. That single exact copy is the owner's state.
    const root = quarantinedOwnerStateRoot(scopedRunnerdStateRoot(execution));
    const providerFile = runnerProviderStateFilename(execution);
    const snapshot = cleanupStateSnapshot(root, providerFile);
    const identity = record(snapshot.control.identity);
    let owner = run;
    let ownerExecution = execution;
    if (identity.runId !== run.id) {
      // Only a run refused before launch can stand in for the saved state's
      // owner: the cleanup quarantine or the prior-owner runner-state fence.
      const [fenced] = run.errorCode === "native_session_cleanup_quarantined" ? [] : await db.select({ id: heartbeatRunEvents.id })
        .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
          isNull(heartbeatRunEvents.sourceEventId), eq(heartbeatRunEvents.eventType, PRIOR_OWNER_FENCE_REFUSED))).limit(1);
      if ((run.errorCode !== "native_session_cleanup_quarantined" && !fenced) || typeof identity.runId !== "string") return null;
      const [started] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
        inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED,
          "session.started", "session.resumed", "session.reconciled"]))).limit(1);
      if (started) return null;
      const [retainedRow] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, identity.runId),
        eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.nativeIssueId, run.nativeIssueId),
        eq(heartbeatRuns.nativeSessionId, run.nativeSessionId), eq(heartbeatRuns.runnerInstanceId, run.runnerInstanceId),
      )).for("update", { noWait: true }).limit(1);
      const retained = retainedRow ? await withReleasedNativeRunProcess(db, retainedRow) : null;
      if (!retained || retained.runtimeMode !== "native" ||
          !["succeeded", "failed", "cancelled", "interrupted", "timed_out"].includes(retained.status) ||
          !retained.finishedAt || retained.finishedAt > run.createdAt ||
          retained.controllerLeaseExpiresAt && retained.controllerLeaseExpiresAt > new Date() ||
          // A run refused before launch (no launch event, checked above) and
          // with no process record owns no process: only the previous owner's
          // stop evidence below can certify the session. A source that does
          // carry a process identity must still match the owner's exactly.
          (run.processPid || run.processGroupId || run.processStartedAt) &&
            (!retained.processStartedAt || !run.processStartedAt ||
              retained.processStartedAt.getTime() !== run.processStartedAt.getTime() ||
              retained.processPid !== run.processPid || retained.processGroupId !== run.processGroupId)) return null;
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.issueId, run.nativeIssueId),
        eq(nativeRunFinalizations.runId, retained.id),
      )).for("update", { noWait: true }).limit(1);
      if (!coordinator || !["committed", "terminal_failure"].includes(coordinator.phase) || coordinator.leaseOwner ||
          coordinator.nextAttemptAt || coordinator.recoveryState) return null;
      ownerExecution = parseNativeExecutionInput(record(retained.runnerProfileJson).nativeExecutionInput);
      if (ownerExecution.binding.runId !== retained.id || ownerExecution.binding.companyId !== run.companyId ||
          ownerExecution.binding.agentId !== run.agentId || ownerExecution.binding.issueId !== run.nativeIssueId ||
          nativeSessionScopeKey(ownerExecution) !== scope || ownerExecution.workspace.cwd !== execution.workspace.cwd) return null;
      const ownerLeases = await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, retained.id)));
      if (ownerLeases.some(lease => lease.provider !== "local" || !lease.releasedAt ||
          lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return null;
      owner = retained;
    }
    let stop = await readNativeLocalProcessStop(db, owner.companyId, owner.id);
    if (!stop && owner.processPid && owner.processPid > 1 && owner.processGroupId === owner.processPid &&
        await recordedLocalExecutionStopped(db, owner)) {
      stop = { processPid: owner.processPid, processGroupId: owner.processPid,
        ...(owner.processStartedAt ? { processStartedAt: owner.processStartedAt.toISOString() } : {}) };
    }
    const stopped = stop;
    if (!stopped || activeNativeSessions.has(owner.id)) return null;
    if (!durableIdentityMatchesExecution(identity, ownerExecution) || identity.runnerInstanceId !== owner.runnerInstanceId ||
        !["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"].every(key =>
          typeof identity[key] === "string" && identity[key] && snapshot.runner[key] === identity[key]) ||
        !Array.isArray(snapshot.control.committedEvents)) return null;
    // An incomplete provider launch can own a process that never emitted its
    // session identity. It cannot be certified from an earlier owner's receipt.
    if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(snapshot.control.schema)) ||
        snapshot.runner.schema !== RUNNERD_STATE_SCHEMA ||
        snapshot.provider.schema !== (execution.provider.kind === "codex" ? "paperclip.runner.codex-provider-state.v1" : ACPX_PROVIDER_STATE_SCHEMA) ||
        !["turn_active", "prepared", "suspended", "session_open"].includes(String(snapshot.provider.lifecycle)) ||
        !failedStartupRetired(snapshot.provider.startupAttempt)) return null;
    const pending = JSON.stringify([snapshot.runner.outbox, snapshot.provider.pendingEvents, snapshot.provider.queuedEvents]);
    if (/session\.(started|resumed|reconciled)/.test(pending)) return null;
    const events = snapshot.control.committedEvents.map(entry => record(record(record(entry).envelope).payload));
    const providerEvents = events.filter(event => ["session.started", "session.resumed", "session.reconciled"].includes(String(event.eventType)));
    if (!providerEvents.length) return null;
    const receipts = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, owner.id),
      eq(heartbeatRunEvents.sourceInstanceId, owner.runnerInstanceId!),
      inArray(heartbeatRunEvents.eventType, ["session.started", "session.resumed", "session.reconciled", "harness.diagnostic"])));
    const providerReceipts = receipts.filter(row => row.eventType !== "harness.diagnostic")
      .sort((a, b) => Number(a.sourceSeq) - Number(b.sourceSeq));
    if (providerReceipts.length !== providerEvents.length) return null;
    const providerPids = new Set<number>();
    for (const [index, event] of providerEvents.entries()) {
      const provider = record(event.payload);
      if (!validatePrpEvent(event).ok || event.sourceKind !== "runner" || event.sourceInstanceId !== owner.runnerInstanceId ||
          event.runId !== owner.id || event.normalizedSessionId !== run.nativeSessionId ||
          typeof provider.providerSessionId !== "string" || !provider.providerSessionId ||
          !cleanupProcessAbsent(provider.processId) || provider.processId === stopped.processPid) return null;
      if (event.eventType === "session.reconciled" &&
          (!providerPids.has(Number(provider.previousProcessId)) || !cleanupProcessAbsent(provider.previousProcessId))) return null;
      const receipt = providerReceipts[index];
      const durable = record(record(receipt?.payload).prpEvent);
      const durableProvider = record(durable.payload);
      if (!receipt || !validatePrpEvent(durable).ok || durable.sourceInstanceId !== event.sourceInstanceId ||
          durable.runId !== owner.id || durable.normalizedSessionId !== run.nativeSessionId ||
          // Normalized session-open receipts omit turn/item IDs. Those belong
          // to the durable runner identity checked above, not the open event.
          durable.sourceSeq !== receipt.sourceSeq || durable.eventType !== event.eventType ||
          receipt.eventType !== durable.eventType || receipt.sourceInstanceId !== durable.sourceInstanceId ||
          receipt.sourceEventId !== `${owner.runnerInstanceId}:${owner.id}:${durable.sourceSeq}` ||
          durable.sourceEventId !== receipt.sourceEventId ||
          receipt.sourcePayloadSha256 !== nativeSha256(durable) ||
          (durableProvider.processId !== undefined && durableProvider.processId !== provider.processId) ||
          (durableProvider.driverSessionId ?? durableProvider.providerSessionId) !== provider.providerSessionId) return null;
      providerPids.add(provider.processId);
    }
    // ACPX's sidecar is not its agent process. Include separately recorded
    // owners from both the durable journal and the independent DB/checkpoint.
    // Extra evidence can only add a stop requirement, never waive one.
    const owners: Record<string, unknown>[] = [record(record(run.runnerProfileJson?.sessionCheckpoint).process),
      record(record(owner.runnerProfileJson?.sessionCheckpoint).process),
      snapshot.provider, record(snapshot.provider.identity), record(snapshot.provider.descriptor)];
    for (const event of [...events, ...receipts.map(row => record(record(row.payload).prpEvent))]) {
      const payload = record(event.payload);
      if (["session.started", "session.resumed", "session.reconciled"].includes(String(event.eventType))) {
        owners.push(payload, record(payload.providerDescriptor), record(payload.providerIdentity), record(payload.runtimeIdentity));
      } else if (event.eventType === "harness.diagnostic" && payload.providerMethod === "acpx/process") {
        owners.push({ agentPid: payload.pid });
      }
    }
    for (const owner of owners) for (const key of [
      "processId", "process_id", "processGroupId", "providerPid", "codexPid", "sidecarPid", "agentPid", "agentProcessId",
    ]) {
      const pid = owner[key];
      if (pid === null || pid === undefined) continue;
      if (!cleanupProcessAbsent(pid)) return null;
      providerPids.add(pid);
    }
    const startup = record(snapshot.provider.startupAttempt);
    for (const pid of [startup.processId, startup.processGroupId]) if (pid != null) providerPids.add(pid as number);
    const unchanged = () => idle() && !activeNativeSessions.has(owner.id) && cleanupProcessAbsent(stopped.processPid) &&
      [...providerPids].every(cleanupProcessAbsent) && cleanupStateSnapshot(root, providerFile).fingerprint === snapshot.fingerprint;
    return {
      evidence: { schema: "paperclip.stopped_native_conversation.v1", runId: run.id,
        ownerRunId: owner.id,
        executionWorkspaceId: execution.binding.executionWorkspaceId, workspaceCwd: execution.workspace.cwd,
        nativeSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId,
        processPid: stopped.processPid, providerPids: [...providerPids], stateFingerprint: snapshot.fingerprint },
      retire: () => {
        try { return unchanged() && [owner.id, run.id].every(runId => completeTerminatedLocalNativeSessionCleanup({
          companyId: run.companyId, runId, runnerInstanceId: run.runnerInstanceId!,
        })); } catch { return false; }
      },
    };
  } catch { return null; }
}

/** Prove that a crashed local Codex turn ended without external effects. No provider
 * is launched and no retained state is rewritten. The successor must use a fresh
 * normalized session; the old directory remains available for investigation. */
export async function verifyStoppedNativeSessionForReplacement(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  try {
    if (run.runtimeMode !== "native" || run.status !== "failed" || !run.finishedAt ||
        !run.nativeIssueId || !run.nativeSessionId || !run.runnerInstanceId) return null;
    const execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
    if (execution.provider.kind !== "codex" || execution.session.driverKind !== "codex_app_server" ||
        execution.binding.runId !== run.id || execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId || execution.binding.issueId !== run.nativeIssueId ||
        nativeSessionKey(execution) !== run.nativeSessionId ||
        record(run.runnerProfileJson).nativeToolContractFingerprint !== nativeToolContractFingerprintForTarget("local")) return null;
    const scope = nativeSessionScopeKey(execution);
    const idle = () => !activeNativeSessions.has(run.id) && !executingRunnerdSessionScopes.has(scope) &&
      !initializingSessionToolAuthorities.has(scope) && !warmNativeSessions.has(scope);
    if (!idle()) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    if (leases.some(lease => lease.provider !== "local" || !lease.releasedAt)) return null;
    const stopped = await readNativeLocalProcessStop(db, run.companyId, run.id);
    if (!stopped) return null;
    const root = scopedRunnerdStateRoot(execution);
    const snapshot = cleanupStateSnapshot(root);
    const identity = record(snapshot.control.identity);
    if (!durableIdentityMatchesExecution(identity, execution) || identity.runnerInstanceId !== run.runnerInstanceId ||
        !["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"].every(key =>
          typeof identity[key] === "string" && identity[key] && snapshot.runner[key] === identity[key]) ||
        snapshot.runner.lifecycle !== "ready" || snapshot.provider.lifecycle !== "turn_active" ||
        record(snapshot.provider.config).provider !== "codex" || record(snapshot.provider.config).cwd !== execution.workspace.cwd ||
        !Array.isArray(snapshot.control.committedEvents) || !Array.isArray(snapshot.control.commands)) return null;
    const events = snapshot.control.committedEvents.map(entry => record(record(record(entry).envelope).payload));
    const providerEvent = events.filter(event => ["session.started", "session.resumed"].includes(String(event.eventType))).at(-1);
    const provider = record(providerEvent?.payload);
    const bound = (event: Record<string, unknown>) => validatePrpEvent(event).ok && event.sourceKind === "runner" &&
      event.sourceInstanceId === run.runnerInstanceId && event.runId === run.id &&
      event.normalizedSessionId === run.nativeSessionId && event.turnId === identity.turnId && event.itemId === identity.itemId;
    if (!providerEvent || !bound(providerEvent) || !cleanupProcessAbsent(provider.processId) ||
        provider.processId === stopped.processPid || typeof provider.providerSessionId !== "string" ||
        snapshot.provider.threadId !== provider.providerSessionId ||
        typeof snapshot.provider.activeProviderTurnId !== "string") return null;
    const receipts = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      eq(heartbeatRunEvents.sourceInstanceId, run.runnerInstanceId),
      inArray(heartbeatRunEvents.eventType, ["session.started", "session.resumed"]))).limit(2);
    const receipt = receipts.length === 1 ? receipts[0] : undefined;
    const durableEvent = record(record(receipt?.payload).prpEvent);
    // The persisted adapter enriches identity payloads with driverSessionId. Bind
    // the normalized and provider identities explicitly instead of comparing raw JSON.
    const durableProvider = record(durableEvent.payload);
    if (!receipt || !validatePrpEvent(durableEvent).ok || durableEvent.runId !== run.id ||
        durableEvent.sourceInstanceId !== run.runnerInstanceId || durableEvent.normalizedSessionId !== run.nativeSessionId ||
        receipt.sourceEventId !== `${run.runnerInstanceId}:${run.id}:${durableEvent.sourceSeq}` ||
        receipt.sourcePayloadSha256 !== nativeSha256(durableEvent) ||
        (durableProvider.processId !== undefined && durableProvider.processId !== provider.processId) ||
        (durableProvider.driverSessionId ?? durableProvider.providerSessionId) !== provider.providerSessionId) return null;
    const turnId = snapshot.provider.activeProviderTurnId;
    if (!snapshot.control.commands.map(record).some(command => command.type === "turn.start" && command.status === "completed" &&
        record(record(command.result).result).providerTurnId === turnId) ||
        !events.some(event => bound(event) && event.eventType === "turn.accepted" &&
          record(event.payload).providerTurnId === turnId && record(event.payload).providerSessionId === provider.providerSessionId)) return null;
    // Completion bookkeeping may precede the final answer. Its exact accepted
    // receipt is safe to preserve; arbitrary provider tools still prevent replay.
    const completedTaskControlCalls: Array<{ callId: string; input: unknown }> = [];
    for (const event of events.filter(event => event.eventType === "semantic_tool.input")) {
      const semantic = record(record(event.payload).semantic_tool);
      const correlation = record(semantic.correlation);
      if (!bound(event) || semantic.operationId !== "paperclip_finish" || semantic.phase !== "input" ||
          typeof semantic.callId !== "string" || !validatePrpStructuredRunResult(semantic.input).ok ||
          correlation.runId !== run.id || correlation.normalizedSessionId !== run.nativeSessionId ||
          correlation.turnId !== identity.turnId || correlation.itemId !== identity.itemId ||
          record(semantic.content).digest !== `sha256:${nativeSha256(semantic.input)}` ||
          !events.some(resultEvent => {
            const result = record(record(resultEvent.payload).semantic_tool);
            return bound(resultEvent) && resultEvent.eventType === "semantic_tool.result" &&
              result.operationId === semantic.operationId && result.callId === semantic.callId &&
              result.outcome === "succeeded" && result.operationReceiptId === `operation_${semantic.callId}` &&
              canonicalJson(result.correlation) === canonicalJson(semantic.correlation);
          }) || !snapshot.control.commands.map(record).some(command => {
            const payload = record(command.payload);
            return command.type === "semantic_tool.result" && command.status === "completed" &&
              payload.callId === semantic.callId && payload.operationId === semantic.operationId &&
              payload.sourceEventId === event.sourceEventId && payload.isError === false &&
              record(payload.result).success === true && canonicalJson(payload.input) === canonicalJson(semantic.input) &&
              canonicalJson(payload.correlation) === canonicalJson(semantic.correlation);
          })) return null;
      completedTaskControlCalls.push({ callId: semantic.callId, input: semantic.input });
    }
    if (completedTaskControlCalls.length > 1) return null;
    const pendingInventory = JSON.stringify([snapshot.runner.outbox, snapshot.provider.pendingEvents, snapshot.provider.queuedEvents]);
    if (/semantic_tool\.input|mcp_app\.tool_input|runtime\.input\.requested|runtime_request\.created/.test(pendingInventory) ||
        events.some(event => ["mcp_app.tool_input", "runtime.input.requested", "runtime_request.created"].includes(String(event.eventType)))) return null;
    if (snapshot.control.commands.map(record).some(command => command.status === "pending" &&
        !["turn.stop", "runner.drain", "runner.suspend"].includes(String(command.type)))) return null;
    const home = cleanupProviderHomeSnapshot(resolve(root, "codex-home"), false);
    const rollouts = home.entries.filter(entry => !entry.directory && entry.path.startsWith("sessions/") &&
      basename(entry.path).endsWith(`-${provider.providerSessionId}.jsonl`));
    if (rollouts.length !== 1 || rollouts[0]!.size > 32 * 1024 * 1024) return null;
    const rolloutPath = resolve(root, "codex-home", rollouts[0]!.path);
    const bytes = readBoundedNativeFile(rolloutPath, 32 * 1024 * 1024, "native_crash_inventory_unproven");
    // A partial final write is not a closed transcript.
    if (!bytes.toString("utf8").endsWith("\n")) return null;
    const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    if (!stoppedCodexTurnIsTextOnly({ rows, threadId: provider.providerSessionId, turnId, cwd: execution.workspace.cwd ?? "", completedTaskControlCalls })) return null;
    const rolloutSha256 = nativeSha256(bytes.toString("utf8"));
    const evidence = { schema: "paperclip.stopped_text_turn.v1", runId: run.id, nativeSessionId: run.nativeSessionId,
      runnerInstanceId: run.runnerInstanceId, processPid: stopped.processPid, providerPid: provider.processId,
      providerSessionId: provider.providerSessionId, providerTurnId: turnId,
      stateFingerprint: snapshot.fingerprint, rolloutSha256,
      completedTaskControlCallIds: completedTaskControlCalls.map(call => call.callId) };
    return {
      evidence,
      retire: () => idle() && cleanupProcessAbsent(stopped.processPid) && cleanupProcessAbsent(provider.processId) &&
        cleanupStateSnapshot(root).fingerprint === snapshot.fingerprint &&
        nativeSha256(readBoundedNativeFile(rolloutPath, 32 * 1024 * 1024, "native_crash_inventory_unproven").toString("utf8")) === rolloutSha256 &&
        completeTerminatedLocalNativeSessionCleanup({ companyId: run.companyId, runId: run.id, runnerInstanceId: run.runnerInstanceId! }),
    };
  } catch { return null; }
}

export async function verifyStoppedNativeSessionForAutomaticReplacement(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  const replacement = await verifyStoppedNativeSessionForReplacement(db, run);
  if (replacement || run.errorCode !== "native_session_cleanup_quarantined") return replacement;
  return verifyStoppedNativeSessionForContinuation(db, run);
}

const SESSION_OPEN_EVENT_TYPES = ["session.started", "session.resumed", "session.reconciled"] as const;

/** This local run's exact runner process and group are durably recorded as
 * stopped (no later launch), and every provider process it recorded is gone.
 * Remote process IDs belong to another host, so remote runs never qualify. */
export async function provenStoppedOwnNativeSession(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "runtimeMode" | "runnerInstanceId" | "runnerProfileJson"
    | "processPid" | "processGroupId" | "processStartedAt">,
): Promise<{ processPid: number; processGroupId: number; providerPids: number[] } | null> {
  if (run.runtimeMode !== "native" || !run.runnerInstanceId || process.platform === "win32") return null;
  if (activeNativeSessions.has(run.id)) return null;
  const leases = await db.select({ provider: environmentLeases.provider }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
  if (leases.some(lease => lease.provider !== "local")) return null;
  // A finished run whose process fields were never cleared proves its stop
  // from the recorded launch identity instead (the same prover as above).
  const stopped = await readNativeLocalProcessStop(db, run.companyId, run.id)
    ?? (run.processPid && run.processPid > 1 && run.processGroupId === run.processPid
      && await recordedLocalExecutionStopped(db, run) ? { processPid: run.processPid, processGroupId: run.processPid } : null);
  if (!stopped) return null;
  const events = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      inArray(heartbeatRunEvents.eventType, [...SESSION_OPEN_EVENT_TYPES, "harness.diagnostic"])));
  // Every recorded provider process identity, from the durable projection,
  // the saved checkpoint and the run's own raw runner journal. Codex session
  // opens carry the PID only in the raw journal; ACPX reports its sidecar in
  // a diagnostic. Extra identities can only add a stop requirement.
  const providerPids: unknown[] = [];
  const pidKeys = ["processId", "process_id", "pid", "processGroupId", "providerPid", "codexPid", "sidecarPid", "agentPid",
    "agentProcessId", "previousProcessId"];
  const collect = (...owners: unknown[]) => {
    for (const owner of owners) for (const key of pidKeys) {
      const value = record(owner)[key];
      if (value != null) providerPids.push(value);
    }
  };
  const collectSessionOpen = (payload: Record<string, unknown>) =>
    collect(payload, payload.runtimeIdentity, payload.providerDescriptor, payload.providerIdentity, payload.started);
  let sessionOpens = 0;
  for (const event of events) {
    const payload = record(record(record(event.payload).prpEvent).payload);
    if (event.eventType === "harness.diagnostic") {
      if (payload.providerMethod === "acpx/process") providerPids.push(payload.pid);
      if (payload.code === "acpx_process") {
        const details = record(payload.details);
        // A sidecar in its own group may leave its agent behind, which no record names.
        if (details.processGroupId != null) return null;
        providerPids.push(details.pid);
      }
      continue;
    }
    sessionOpens += 1;
    collectSessionOpen(payload);
  }
  const checkpoint = record(record(run.runnerProfileJson).sessionCheckpoint);
  collect(checkpoint.process);
  // Without a parseable execution input there is no raw journal to locate;
  // the projection and checkpoint above remain the evidence.
  let execution: NativeExecutionInput | null = null;
  try {
    execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
  } catch {
    execution = null;
  }
  // An existing journal that cannot be read may name a live provider, so it fails closed.
  try {
    const root = execution ? scopedRunnerdStateRoot(execution) : null;
    if (execution && root && existsSync(root)) {
      const snapshot = cleanupStateSnapshot(root, runnerProviderStateFilename(execution));
      if (record(snapshot.control.identity).runId === run.id) {
        collect(snapshot.provider, record(snapshot.provider).identity, record(snapshot.provider).startupAttempt);
        for (const entry of Array.isArray(snapshot.control.committedEvents) ? snapshot.control.committedEvents : []) {
          const event = record(record(record(entry).envelope).payload);
          if (!(SESSION_OPEN_EVENT_TYPES as readonly string[]).includes(String(event.eventType))) continue;
          sessionOpens += 1;
          collectSessionOpen(record(event.payload));
        }
      }
    }
  } catch {
    return null;
  }
  // A provider that opened a session but left no process identity cannot be proven gone.
  if (sessionOpens > 0 && providerPids.length === 0) return null;
  if (!providerPids.every(cleanupProcessAbsent)) return null;
  return { processPid: stopped.processPid, processGroupId: stopped.processGroupId, providerPids: providerPids as number[] };
}

type CleanupGateOwner = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "runtimeMode"
  | "nativeIssueId" | "runnerInstanceId" | "runnerProfileJson" | "processPid" | "processGroupId" | "processStartedAt">;
// Runs the gate refused before launch also count toward this bound, so it is
// wide enough for a long refused-Retry history behind the owner.
const CLEANUP_GATE_OWNER_SCAN_LIMIT = 50;

/**
 * A local session close can fail without proof that its runner suspended (for
 * example while the server was paused), which leaves an operator-required
 * cleanup gate in this process. It refuses every later session of the task:
 * the run's own same-run recovery, and a follow-up run for a new message.
 * The gate guards process ownership only. When the host proves that the
 * owner's exact runner process and group stopped, and every provider process
 * the owner recorded is gone, nothing can still own that session, so the gate
 * is retired before the next session is admitted.
 *
 * This never authorizes provider work: the caller's own recovery or admission
 * decision, made from durable records, still decides how the task continues.
 * Returns true when no operator-required gate blocks the task afterwards.
 */
export async function retireStoppedSessionCleanupGates(
  db: Db,
  input: { companyId: string; issueId: string; run?: CleanupGateOwner;
    /** Read-only: true when some finished owner of the task is proven stopped. Retires nothing. */
    preview?: boolean },
): Promise<boolean> {
  const blocked = () => nativeSessionCleanupBlock({ companyId: input.companyId, issueId: input.issueId }) === "operator_required";
  if (!blocked()) return true;
  const finished = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.nativeIssueId, input.issueId),
    eq(heartbeatRuns.runtimeMode, "native"), isNotNull(heartbeatRuns.finishedAt), isNotNull(heartbeatRuns.runnerInstanceId),
    inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out", "interrupted"]),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(CLEANUP_GATE_OWNER_SCAN_LIMIT);
  const owners: CleanupGateOwner[] = [...(input.run ? [input.run] : []), ...finished.filter(row => row.id !== input.run?.id)];
  for (const owner of owners) {
    if (!blocked()) break;
    if (!owner.runnerInstanceId || owner.companyId !== input.companyId) continue;
    const stopped = await provenStoppedOwnNativeSession(db, owner);
    if (!stopped) continue;
    if (input.preview) return true;
    let retired = false;
    try {
      retired = completeTerminatedLocalNativeSessionCleanup({
        companyId: owner.companyId, runId: owner.id, runnerInstanceId: owner.runnerInstanceId,
      });
    } catch {
      continue;
    }
    // True also when this owner held no entry; record only a real release.
    if (!retired || blocked()) continue;
    await appendHeartbeatRunEvent(db, {
      companyId: owner.companyId, runId: owner.id, agentId: owner.agentId,
      eventType: "native.session_cleanup_gate_retired", stream: "system", level: "info",
      message: "The run's runner and provider processes are verified stopped, so its session cleanup gate was retired.",
      payload: { processPid: stopped.processPid, processGroupId: stopped.processGroupId, providerPids: stopped.providerPids },
    }).catch(() => undefined);
  }
  return !blocked();
}

/** Exact local cleanup only: the accepted result and original quarantine are
 * never rewritten. A failed/interrupted maintenance attempt is retained for
 * inspection, not retried from an older snapshot with unknown process owners. */
export async function reconcileRetainedNativeSessionCleanup(
  db: Db,
  input: { companyId: string; runId: string },
): Promise<NativeCleanupOutcome> {


  const outcome = await inspectRetainedNativeSessionCleanup(db, input)
    .finally(() => drainRetainedRunnerdMaintenanceOperations());
  if (outcome.status === "deferred" && outcome.waitFor === "maintenance_settlement") {
    releaseRetainedNativeSessionCleanup(db, input);
  }
  return outcome;
}

async function inspectRetainedNativeSessionCleanup(
  db: Db,
  input: { companyId: string; runId: string },
): Promise<NativeCleanupOutcome> {
  const denied = () => new Error("native_cleanup_maintenance_unproven");
  const leaseOwner = `native-cleanup:${randomUUID()}`;
  let reservedScope: string | null = null;
  const releaseScope = () => {
    if (
      reservedScope &&
      executingRunnerdSessionScopes.get(reservedScope) === leaseOwner
    ) {
      executingRunnerdSessionScopes.delete(reservedScope);
    }
  };
  type CleanupClaim = {
    execution: NativeExecutionInput;
    run: typeof heartbeatRuns.$inferSelect;
    quarantine: string;
    root: string;
    emptyRoot: ReturnType<typeof cleanupCanonicalVacancy>;
    source: ReturnType<typeof cleanupStateSnapshot>;
    providerHome: ReturnType<typeof cleanupProviderHomeSnapshot>;
    sourceArchive: {
      intent: Record<string, unknown>;
      fromCanonical: boolean;
      completed: boolean;
    } | null;
    copySource: {
      directory: string;
      snapshot: ReturnType<typeof cleanupStateSnapshot>;
      requestId: string;
    } | null;
    providerPid: number;
    providerSessionId: string;
    identity: {
      runnerInstanceId: string;
      environmentLeaseId: string;
      runId: string;
      normalizedSessionId: string;
      turnId: string;
      itemId: string;
    };
    history: Array<Record<string, unknown>>;
  };
  type DeferredCleanup = Extract<NativeCleanupOutcome, { status: "deferred" }>;
  const defer = (waitFor: Exclude<DeferredCleanup["waitFor"], "lease_expiry">): DeferredCleanup => ({
    runId: input.runId, status: "deferred", waitFor,
  });
  let claim: CleanupClaim | DeferredCleanup | null = null;
  try {
    claim = await db.transaction(async (tx) => {
      const row = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.runId),
            eq(heartbeatRuns.companyId, input.companyId),
          ),
        )
        .for("update", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      const run = row
        ? await withReleasedNativeRunProcess(tx as unknown as Db, row)
        : row;
      if (
        !run ||
        run.runtimeMode !== "native" ||
        !run.nativeIssueId ||
        !run.nativeSessionId ||
        !run.runnerInstanceId ||
        !["succeeded", "failed"].includes(run.status) ||
        !run.finishedAt ||
        process.platform === "win32" ||
        !Number.isSafeInteger(run.processPid) || Number(run.processPid) <= 0 ||
        run.processGroupId !== run.processPid
      )
        return null;
      if (!cleanupProcessAbsent(run.processPid)) return defer("process_exit");
      const execution = parseNativeExecutionInput(
        record(run.runnerProfileJson).nativeExecutionInput,
      );
      const failure = record(record(run.resultJson).recoveredExecutionFailure);
      const errorCode = run.errorCode ?? failure.errorCode;
      const error = run.error ?? failure.error;
      if (
        !["adapter_failed", "provider_transport_failed"].includes(String(errorCode)) ||
        error !==
          "provider_transport_failed: runner did not durably suspend before checkpoint" ||
        execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId ||
        execution.binding.issueId !== run.nativeIssueId ||
        execution.binding.runId !== run.id ||
        nativeSessionKey(execution) !== run.nativeSessionId ||
        execution.provider.kind !== "codex" ||
        execution.session.driverKind !== "codex_app_server" ||
        record(run.runnerProfileJson).nativeToolContractFingerprint !==
          nativeToolContractFingerprintForTarget("local")
      )
        return null;
      const scope = nativeSessionScopeKey(execution);
      if (
        activeNativeSessions.has(run.id) ||
        executingRunnerdSessionScopes.has(scope) ||
        initializingSessionToolAuthorities.has(scope) ||
        warmNativeSessions.has(scope)
      )
        return defer("session_release");
      executingRunnerdSessionScopes.set(scope, leaseOwner);
      reservedScope = scope;
      const coordinator = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, run.id),
            eq(nativeRunFinalizations.companyId, run.companyId),
            eq(nativeRunFinalizations.issueId, run.nativeIssueId),
          ),
        )
        .for("update", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      if (
        !coordinator ||
        coordinator.phase !== "committed" ||
        !coordinator.resultId ||
        !coordinator.assessmentId ||
        !coordinator.decisionId ||
        coordinator.nextAttemptAt ||
        coordinator.recoveryHistory.some(
          (event) => event.kind === "native_cleanup_runner_epoch",
        )
      )
        return null;
      if (coordinator.leaseOwner && coordinator.leaseExpiresAt && coordinator.leaseExpiresAt > new Date()) {
        return { runId: input.runId, status: "deferred" as const, waitFor: "lease_expiry" as const, retryAt: coordinator.leaseExpiresAt };
      }
      const result = await tx
        .select()
        .from(nativeRunResults)
        .where(
          and(
            eq(nativeRunResults.id, coordinator.resultId),
            eq(nativeRunResults.runId, run.id),
            eq(nativeRunResults.companyId, run.companyId),
            eq(nativeRunResults.issueId, run.nativeIssueId),
          ),
        )
        .for("share", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      if (!result || result.schemaStatus !== "accepted") return null;
      const environment = await tx
        .select({ id: environmentLeases.id })
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.companyId, run.companyId),
            eq(environmentLeases.heartbeatRunId, run.id),
            inArray(environmentLeases.status, ["active", "pending_cleanup"]),
          ),
        )
        .limit(1);
      if (environment.length) return defer("environment_release");
      const root = scopedRunnerdStateRoot(execution);
      const maintenanceHistory = coordinator.recoveryHistory.filter(
        (event) => event.kind === "native_cleanup_maintenance",
      );
      const archiveHistory = coordinator.recoveryHistory.filter(
        (event) => event.kind === "native_cleanup_source_archive",
      );
      const parent = resolve(runnerdStateBase(), "quarantine");
      if (existsSync(parent) && !isSafeNativeStateDirectory(parent))
        return null;
      const entries = existsSync(parent) ? readdirSync(parent) : [];
      if (entries.length > 4096) return null;
      const candidates = entries.filter((name) =>
        name.startsWith(`${basename(root)}.identity_indeterminate.`),
      );
      let emptyRoot: ReturnType<typeof cleanupCanonicalVacancy> = null;
      let sourceDirectory: string;
      let quarantine: string;
      let sourceArchive: CleanupClaim["sourceArchive"] = null;
      const rootExists = !!lstatSync(root, { throwIfNoEntry: false });
      if (rootExists && !isSafeNativeStateDirectory(root)) return null;
      if (archiveHistory.length) {
        const prepared = archiveHistory[0]!;
        const archived = archiveHistory[1];
        if (
          maintenanceHistory.length ||
          archiveHistory.length > 2 ||
          prepared.version !== 1 ||
          prepared.phase !== "prepared" ||
          prepared.companyId !== run.companyId ||
          prepared.agentId !== run.agentId ||
          prepared.runId !== run.id ||
          prepared.nativeSessionId !== run.nativeSessionId ||
          prepared.runnerInstanceId !== run.runnerInstanceId ||
          prepared.stateKey !== basename(root) ||
          typeof prepared.requestId !== "string" ||
          !prepared.requestId.startsWith("native-cleanup:") ||
          typeof prepared.archiveName !== "string" ||
          prepared.archiveName.length > 192 ||
          basename(prepared.archiveName) !== prepared.archiveName ||
          !prepared.archiveName.startsWith(
            `${basename(root)}.identity_indeterminate.cleanup.`,
          ) ||
          typeof prepared.sourceFingerprint !== "string" ||
          !/^[0-9a-f]{64}$/.test(prepared.sourceFingerprint) ||
          typeof prepared.providerHomeFingerprint !== "string" ||
          !/^[0-9a-f]{64}$/.test(prepared.providerHomeFingerprint) ||
          (archived &&
            (archived.phase !== "archived" ||
              Object.entries(prepared).some(
                ([key, value]) =>
                  key !== "phase" &&
                  canonicalJson(archived[key]) !== canonicalJson(value),
              )))
        )
          return null;
        quarantine = resolve(parent, prepared.archiveName);
        if (rootExists) {
          if (archived || candidates.length || existsSync(quarantine))
            return null;
          sourceDirectory = root;
        } else {
          if (candidates.length !== 1 || candidates[0] !== prepared.archiveName)
            return null;
          sourceDirectory = quarantine;
        }
        sourceArchive = {
          intent: prepared,
          fromCanonical: rootExists,
          completed: !!archived,
        };
      } else if (rootExists && readdirSync(root).length) {
        if (maintenanceHistory.length || candidates.length) return null;
        sourceDirectory = root;
        quarantine = resolve(
          parent,
          `${basename(root)}.identity_indeterminate.cleanup.${randomUUID()}`,
        );
        sourceArchive = {
          intent: {},
          fromCanonical: true,
          completed: false,
        };
      } else {
        // A refused successor may create only the directory before admission
        // fails. Inventory that exact empty inode, never replace another owner.
        emptyRoot = cleanupCanonicalVacancy(root);
        if (candidates.length !== 1) return null;
        quarantine = resolve(parent, candidates[0]!);
        sourceDirectory = quarantine;
      }
      const archiveRootIdentity = sourceArchive
        ? cleanupArchiveRootIdentity(sourceDirectory)
        : null;
      if (sourceArchive) {
        const scopeEntries = readdirSync(runnerdStateBase());
        if (
          scopeEntries.length > 4096 ||
          scopeEntries.some((name) =>
            name.startsWith(`${basename(root)}.cleanup-`),
          )
        )
          return null;
      }
      const source = cleanupStateSnapshot(sourceDirectory);
      const identity = record(source.control.identity);
      if (
        !durableIdentityMatchesExecution(identity, execution) ||
        identity.runnerInstanceId !== run.runnerInstanceId ||
        ![
          "runnerInstanceId",
          "environmentLeaseId",
          "runId",
          "normalizedSessionId",
          "turnId",
          "itemId",
        ].every(
          (key) =>
            typeof identity[key] === "string" &&
            identity[key] &&
            source.runner[key] === identity[key],
        ) ||
        source.runner.lifecycle !== "ready" ||
        source.provider.lifecycle !== "turn_active" ||
        record(source.provider.config).provider !== "codex" ||
        record(source.provider.config).command !== "codex" ||
        record(source.provider.config).cwd !== execution.workspace.cwd ||
        !Array.isArray(source.control.committedEvents)
      )
        return null;
      const providerEvents = source.control.committedEvents
        .map((entry) => record(record(record(entry).envelope).payload))
        .filter((event) =>
          ["session.started", "session.resumed"].includes(
            String(event.eventType),
          ),
        );
      const providerEvent = providerEvents.at(-1);
      const provider = record(providerEvent?.payload);
      if (
        !providerEvent ||
        !validatePrpEvent(providerEvent).ok ||
        providerEvent.sourceKind !== "runner" ||
        providerEvent.turnId !== identity.turnId ||
        providerEvent.itemId !== identity.itemId ||
        !Number.isSafeInteger(provider.processId) || Number(provider.processId) <= 0 ||
        typeof provider.providerSessionId !== "string" ||
        source.provider.threadId !== provider.providerSessionId ||
        providerEvent.runId !== run.id ||
        providerEvent.sourceInstanceId !== run.runnerInstanceId ||
        providerEvent.normalizedSessionId !== run.nativeSessionId ||
        typeof providerEvent.sourceEventId !== "string"
      )
        return null;
      if (!cleanupProcessAbsent(provider.processId)) return defer("process_exit");
      const persisted = await tx
        .select()
        .from(heartbeatRunEvents)
        .where(
          and(
            eq(heartbeatRunEvents.runId, run.id),
            eq(heartbeatRunEvents.companyId, run.companyId),
            or(
              and(
                eq(heartbeatRunEvents.sourceInstanceId, run.runnerInstanceId),
                inArray(heartbeatRunEvents.eventType, [
                  "session.started",
                  "session.resumed",
                ]),
              ),
              sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'control_plane'`,
            ),
          ),
        )
        .limit(20);
      if (
        persisted.length >= 20 ||
        !retainedNativeCleanupJournalMatches({
          run,
          execution,
          accepted: result,
          control: source.control,
          providerSessionId: provider.providerSessionId,
          providerAccountSessionId:
            typeof provider.providerAccountSessionId === "string"
              ? provider.providerAccountSessionId
              : null,
          persistedEvents: persisted,
        })
      )
        return null;
      let copySource: {
        directory: string;
        snapshot: ReturnType<typeof cleanupStateSnapshot>;
        requestId: string;
      } | null = null;
      const providerHome = cleanupProviderHomeSnapshot(
        resolve(sourceDirectory, "codex-home"),
        true,
      );
      if (sourceArchive) {
        if (archiveHistory.length) {
          if (
            sourceArchive.intent.sourceFingerprint !== source.fingerprint ||
            sourceArchive.intent.providerHomeFingerprint !==
              providerHome.fingerprint ||
            canonicalJson(sourceArchive.intent.rootIdentity) !==
              canonicalJson(archiveRootIdentity)
          )
            return null;
        } else {
          sourceArchive.intent = {
            kind: "native_cleanup_source_archive",
            version: 1,
            phase: "prepared",
            requestId: leaseOwner,
            companyId: run.companyId,
            agentId: run.agentId,
            runId: run.id,
            nativeSessionId: run.nativeSessionId,
            runnerInstanceId: run.runnerInstanceId,
            stateKey: basename(root),
            archiveName: basename(quarantine),
            rootIdentity: archiveRootIdentity,
            sourceFingerprint: source.fingerprint,
            providerHomeFingerprint: providerHome.fingerprint,
          };
        }
      }
      if (maintenanceHistory.length) {
        if (
          maintenanceHistory.length !== 2 ||
          typeof maintenanceHistory[0]?.requestId !== "string"
        )
          return null;
        const priorRequestId = maintenanceHistory[0].requestId;
        const scopeEntries = readdirSync(runnerdStateBase());
        if (scopeEntries.length > 4096) return null;
        const attemptedNames = scopeEntries.filter((name) =>
          name.startsWith(`${basename(root)}.cleanup-`),
        );
        if (attemptedNames.length !== 1) return null;
        const directory = resolve(runnerdStateBase(), attemptedNames[0]!);
        if (lstatSync(resolve(directory, CLEANUP_ACTIVATION_FILE), { throwIfNoEntry: false })) return null;
        if (!retainedRunnerdMaintenanceIsIdle(directory)) return defer("maintenance_settlement");
        const attempted = cleanupStateSnapshot(directory);
        const receipts = await tx
          .select()
          .from(heartbeatRunEvents)
          .where(
            and(
              eq(heartbeatRunEvents.companyId, run.companyId),
              eq(heartbeatRunEvents.runId, run.id),
              eq(heartbeatRunEvents.eventType, "native.cleanup.event"),
              eq(
                heartbeatRunEvents.sourceInstanceId,
                `${run.runnerInstanceId}:cleanup:${priorRequestId}`,
              ),
            ),
          )
          .limit(513);
        if (
          receipts.length > 512 ||
          !verifyRetainedMaintenanceNoLaunch({
            companyId: run.companyId,
            agentId: run.agentId,
            identity: identity as {
              runnerInstanceId: string;
              environmentLeaseId: string;
              runId: string;
              normalizedSessionId: string;
              turnId: string;
              itemId: string;
            },
            original: source,
            attempted,
            requestId: priorRequestId,
            requestHistory: coordinator.recoveryHistory,
            receipts,
            now: new Date(),
          })
        )
          return null;
        copySource = {
          directory,
          snapshot: attempted,
          requestId: priorRequestId,
        };
      }
      const history = [
        ...coordinator.recoveryHistory,
        ...(sourceArchive
          ? archiveHistory.length
            ? []
            : [sourceArchive.intent]
          : [
              {
                kind: "native_cleanup_maintenance",
                version: 1,
                phase: "started",
                requestId: leaseOwner,
                sourceFingerprint:
                  copySource?.snapshot.fingerprint ?? source.fingerprint,
                ...(copySource
                  ? {
                      originalFingerprint: source.fingerprint,
                      copiedFromRequestId: copySource.requestId,
                      copiedFromStagingName: basename(copySource.directory),
                    }
                  : {}),
                startedAt: new Date().toISOString(),
              },
            ]),
      ];
      await notifyNativeTokenLeaseClaimed(tx, { companyId: run.companyId, runId: run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          // This process, bound to the token (shared ownership path).
          leaseHolder: nativeLeaseHolder(leaseOwner),
          recoveryHistory: history,
          updatedAt: new Date(),
        })
        .where(eq(nativeRunFinalizations.runId, run.id));
      return {
        execution,
        run,
        quarantine,
        root,
        emptyRoot,
        source,
        providerHome,
        sourceArchive,
        copySource,
        providerPid: provider.processId,
        providerSessionId: provider.providerSessionId,
        identity: identity as {
          runnerInstanceId: string;
          environmentLeaseId: string;
          runId: string;
          normalizedSessionId: string;
          turnId: string;
          itemId: string;
        },
        history,
      };
    });
  } catch (error) {
    releaseScope();



    const code = record(error).code;
    if (error instanceof SyntaxError || code === "native_execution_input_invalid"
      || code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP"
      || (error instanceof Error && ["native_cleanup_maintenance_unproven", "native_state_file_changed"].includes(error.message))) {
      return { status: "not_eligible", runId: input.runId };
    }
    throw error;
  }
  if (!claim) {
    releaseScope();
    return { status: "not_eligible", runId: input.runId };
  }
  if ("status" in claim) {
    releaseScope();
    return claim;
  }
  const owned = claim;
  let stagingDirectory: string | null = null;
  let maintenanceStarted = !owned.sourceArchive;
  const archiveReference = owned.sourceArchive
    ? { sourceArchiveRequestId: owned.sourceArchive.intent.requestId }
    : {};
  const assertLease = async () => {
    const lease = await db
      .select({ runId: nativeRunFinalizations.runId })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.runId, owned.run.id),
          eq(nativeRunFinalizations.companyId, owned.run.companyId),
          eq(nativeRunFinalizations.phase, "committed"),
          eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
        ),
      )
      .limit(1);
    if (
      !lease.length ||
      !reservedScope ||
      executingRunnerdSessionScopes.get(reservedScope) !== leaseOwner ||
      !cleanupProcessAbsent(owned.run.processPid) ||
      !cleanupProcessAbsent(owned.providerPid)
    )
      throw denied();
  };
  const authorize = async () => {
    await assertLease();
    if (
      cleanupStateSnapshot(owned.quarantine).fingerprint !==
        owned.source.fingerprint ||
      cleanupProviderHomeSnapshot(
        resolve(owned.quarantine, "codex-home"),
        false,
      ).metadataFingerprint !== owned.providerHome.metadataFingerprint ||
      (owned.copySource &&
        (!retainedRunnerdMaintenanceIsIdle(owned.copySource.directory) ||
          cleanupStateSnapshot(owned.copySource.directory).fingerprint !==
            owned.copySource.snapshot.fingerprint ||
          lstatSync(
            resolve(owned.copySource.directory, CLEANUP_ACTIVATION_FILE),
            { throwIfNoEntry: false },
          ))) ||
      canonicalJson(cleanupCanonicalVacancy(owned.root)) !==
        canonicalJson(owned.emptyRoot)
    )
      throw denied();
  };
  const appendMaintenanceHistory = async (entry: Record<string, unknown>) => {
    const history = await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.companyId, owned.run.companyId),
            eq(nativeRunFinalizations.phase, "committed"),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.leaseOwner !== leaseOwner) throw denied();
      const next = [
        ...current.recoveryHistory,
        {
          ...entry,
          ...(entry.kind === "native_cleanup_source_archive"
            ? {}
            : archiveReference),
        },
      ];
      await tx
        .update(nativeRunFinalizations)
        .set({ recoveryHistory: next, updatedAt: new Date() })
        .where(eq(nativeRunFinalizations.runId, owned.run.id));
      return next;
    });
    owned.history = history;
  };
  try {
    if (owned.sourceArchive) {
      const archive = owned.sourceArchive;
      await assertLease();
      const sourceDirectory = archive.fromCanonical
        ? owned.root
        : owned.quarantine;
      if (
        canonicalJson(cleanupArchiveRootIdentity(sourceDirectory)) !==
          canonicalJson(archive.intent.rootIdentity) ||
        cleanupStateSnapshot(sourceDirectory).fingerprint !==
          owned.source.fingerprint ||
        cleanupProviderHomeSnapshot(
          resolve(sourceDirectory, "codex-home"),
          true,
        ).fingerprint !== owned.providerHome.fingerprint ||
        (archive.fromCanonical
          ? existsSync(owned.quarantine)
          : existsSync(owned.root))
      )
        throw denied();
      if (archive.fromCanonical) {
        const parent = dirname(owned.quarantine);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        if (!isSafeNativeStateDirectory(parent)) throw denied();
        // Preserve the original inode and every byte. In particular, do not
        // invoke ordinary quarantine scrubbing on this evidence-only archive.
        renameSync(owned.root, owned.quarantine);
        archive.fromCanonical = false;
      }
      const archivedHome = cleanupProviderHomeSnapshot(
        resolve(owned.quarantine, "codex-home"),
        true,
      );
      if (
        cleanupStateSnapshot(owned.quarantine).fingerprint !==
          owned.source.fingerprint ||
        archivedHome.fingerprint !== owned.providerHome.fingerprint ||
        canonicalJson(cleanupArchiveRootIdentity(owned.quarantine)) !==
          canonicalJson(archive.intent.rootIdentity) ||
        existsSync(owned.root)
      )
        throw denied();
      owned.providerHome = archivedHome;
      if (!archive.completed) {
        await appendMaintenanceHistory({
          ...archive.intent,
          phase: "archived",
        });
        archive.completed = true;
      }
      await authorize();
      await appendMaintenanceHistory({
        kind: "native_cleanup_maintenance",
        version: 1,
        phase: "started",
        requestId: leaseOwner,
        sourceFingerprint: owned.source.fingerprint,
        startedAt: new Date().toISOString(),
      });
      maintenanceStarted = true;
    }
    await authorize();
    const copy = mkdtempSync(
      resolve(runnerdStateBase(), `${basename(owned.root)}.cleanup-`),
    );
    stagingDirectory = copy;
    chmodSync(copy, 0o700);
    for (const folder of ["runner", "control-plane"])
      mkdirSync(resolve(copy, folder), { mode: 0o700 });
    for (const file of CLEANUP_CANONICAL_FILES) {
      copyFileSync(
        resolve(owned.copySource?.directory ?? owned.quarantine, file),
        resolve(copy, file),
        constants.COPYFILE_EXCL,
      );
      chmodSync(resolve(copy, file), 0o600);
    }
    copyCleanupProviderHome(
      resolve(owned.quarantine, "codex-home"),
      resolve(copy, "codex-home"),
      owned.providerHome,
    );
    rebaseRetainedNativeCleanupProviderHome(
      resolve(copy, "codex-home"),
      resolve(owned.root, "codex-home"),
      owned.providerSessionId,
      "staging",
    );
    await authorize();
    await appendMaintenanceHistory({
      kind: "native_cleanup_maintenance",
      version: 1,
      phase: "staged",
      requestId: leaseOwner,
      sourceFingerprint:
        owned.copySource?.snapshot.fingerprint ?? owned.source.fingerprint,
      stagingName: basename(copy),
      providerHomeFingerprint: owned.providerHome.fingerprint,
      providerHomeBytes: owned.providerHome.bytes,
      stagedProviderHomeFingerprint: cleanupProviderHomeSnapshot(
        resolve(copy, "codex-home"),
        true,
      ).fingerprint,
    });
    const proof = await settleRetainedRunnerdSession({
      requestId: leaseOwner,
      binding: {
        companyId: owned.run.companyId,
        issueId: owned.run.nativeIssueId!,
        agentId: owned.run.agentId,
        runId: owned.run.id,
        sessionId: owned.run.nativeSessionId!,
      },
      identity: owned.identity,
      backend: { kind: "runner", name: "codex_app_server" },
      stateDirectory: copy,
      activationDirectory: owned.root,
      sourceFingerprint:
        owned.copySource?.snapshot.fingerprint ?? owned.source.fingerprint,
      providerSessionId: owned.providerSessionId,
      originalRunnerPid: owned.run.processPid!,
      originalProviderPid: owned.providerPid,
      // The control-only provider resume still needs normal host discovery
      // and auth-file lookup. Inherit only the existing host allowlist.
      environment: buildNativeProviderEnvironment(
        {},
        process.env,
        owned.execution.workspace.cwd ?? undefined,
      ),
      authorize,
      recordEpoch: async (receipt) => {
        if (receipt.requestId !== leaseOwner || receipt.stateDirectory !== copy)
          throw denied();
        await appendMaintenanceHistory({
          kind: "native_cleanup_runner_epoch",
          version: 1,
          ...receipt,
        });
      },
      appendEvent: async (event) => {
        await appendRetainedNativeCleanupEvent(db, {
          companyId: owned.run.companyId,
          agentId: owned.run.agentId,
          runId: owned.run.id,
          nativeSessionId: owned.run.nativeSessionId!,
          runnerInstanceId: owned.run.runnerInstanceId!,
          requestId: leaseOwner,
          event,
        });
      },
    });
    // Commit intent before the filesystem handoff. A crash can then be
    // distinguished from an unattempted quarantine; never replay its source.
    if (
      cleanupProviderHomeSnapshot(resolve(owned.quarantine, "codex-home"), true)
        .fingerprint !== owned.providerHome.fingerprint
    )
      throw denied();
    rebaseRetainedNativeCleanupProviderHome(
      resolve(copy, "codex-home"),
      resolve(owned.root, "codex-home"),
      owned.providerSessionId,
      "canonical",
    );
    const settledHome = cleanupProviderHomeSnapshot(
      resolve(copy, "codex-home"),
      true,
    );
    const emptyRootArchive = owned.emptyRoot
      ? `${basename(owned.root)}.empty-before-cleanup.${leaseOwner}`
      : null;
    const preparedHistory = [
      ...owned.history,
      {
        kind: "native_cleanup_maintenance",
        version: 1,
        phase: "activation_prepared",
        ...archiveReference,
        requestId: leaseOwner,
        sourceFingerprint: proof.sourceFingerprint,
        settledFingerprint: proof.settledFingerprint,
        settledProviderHomeFingerprint: settledHome.fingerprint,
        stagingName: basename(copy),
        ...(emptyRootArchive
          ? { emptyRootArchive, emptyRoot: owned.emptyRoot }
          : {}),
        nativeSessionId: owned.run.nativeSessionId,
        runnerInstanceId: owned.run.runnerInstanceId,
        providerSessionId: owned.providerSessionId,
      },
    ];
    writeFileSync(
      resolve(copy, CLEANUP_ACTIVATION_FILE),
      JSON.stringify({
        schema: "paperclip.native_cleanup_activation.v1",
        companyId: owned.run.companyId,
        issueId: owned.run.nativeIssueId,
        runId: owned.run.id,
        requestId: leaseOwner,
        sourceFingerprint: proof.sourceFingerprint,
        settledFingerprint: proof.settledFingerprint,
        settledProviderHomeFingerprint: settledHome.fingerprint,
      }),
      { flag: "wx", mode: 0o600 },
    );
    const prepared = await db
      .update(nativeRunFinalizations)
      .set({ recoveryHistory: preparedHistory, updatedAt: new Date() })
      .where(
        and(
          eq(nativeRunFinalizations.runId, owned.run.id),
          eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
        ),
      )
      .returning({ runId: nativeRunFinalizations.runId });
    if (!prepared.length) throw denied();
    owned.history = preparedHistory;
    await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.phase !== "committed") throw denied();
      await authorize();
      if (
        cleanupProviderHomeSnapshot(resolve(copy, "codex-home"), false)
          .metadataFingerprint !== settledHome.metadataFingerprint
      )
        throw denied();
      if (emptyRootArchive) {
        const archive = resolve(runnerdStateBase(), emptyRootArchive);
        if (lstatSync(archive, { throwIfNoEntry: false })) throw denied();
        // Preserve even an empty predecessor directory as evidence. The
        // scope reservation and durable prepared intent cover this handoff.
        renameSync(owned.root, archive);
      }
      renameSync(copy, owned.root);
      await notifyNativeFinalizationWork(tx, { companyId: owned.run.companyId, runId: owned.run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner: null,
          leaseExpiresAt: null,
          recoveryHistory: [
            ...owned.history,
            {
              kind: "native_cleanup_maintenance",
              version: 1,
              phase: "settled",
              ...archiveReference,
              requestId: leaseOwner,
              sourceFingerprint: proof.sourceFingerprint,
              settledFingerprint: proof.settledFingerprint,
              settledProviderHomeFingerprint: settledHome.fingerprint,
              nativeSessionId: owned.run.nativeSessionId,
              runnerInstanceId: owned.run.runnerInstanceId,
              providerSessionId: owned.providerSessionId,
              settledAt: new Date().toISOString(),
            },
          ],
          updatedAt: new Date(),
        })
        .where(eq(nativeRunFinalizations.runId, owned.run.id));
    });
    if (
      cleanupProviderHomeSnapshot(resolve(owned.root, "codex-home"), true)
        .fingerprint !== settledHome.fingerprint
    )
      throw denied();
    completeRetainedNativeSessionCleanup(proof);
    rmSync(resolve(owned.root, CLEANUP_ACTIVATION_FILE));
    return { status: "settled", runId: input.runId };
  } catch {
    if (stagingDirectory && existsSync(stagingDirectory)) {
      // Keep the failed journal, not transient copied provider credentials.
      try {
        scrubRunnerdQuarantineLaunchState(stagingDirectory);
      } catch {
        /* retain fail-closed ownership */
      }
    }
    await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.leaseOwner !== leaseOwner) return;
      await notifyNativeFinalizationWork(tx, { companyId: owned.run.companyId, runId: owned.run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner: null,
          leaseExpiresAt: null,
          // A timed-out epoch callback may have committed before this lock.
          // Preserve its evidence rather than replacing it from a stale copy.
          recoveryHistory: [
            ...current.recoveryHistory,
            {
              kind: maintenanceStarted
                ? "native_cleanup_maintenance"
                : "native_cleanup_source_archive",
              version: 1,
              phase: "operator_required",
              requestId: leaseOwner,
              ...archiveReference,
              code: "native_cleanup_maintenance_unproven",
            },
          ],
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          ),
        );
    });
    return { status: "operator_required", runId: input.runId };
  } finally {
    releaseScope();
  }
}

/** Read-only scoped admission fence; never grants provider or recovery authority. */
export async function assertRetainedNativeSourceArchiveSettled(
  db: Db,
  input: { companyId: string; issueId: string; stateKey: string },
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(input.stateKey))
    throw new NativeSessionCleanupQuarantinedError();
  const owners = await db
    .select()
    .from(nativeRunFinalizations)
    .where(
      and(
        eq(nativeRunFinalizations.companyId, input.companyId),
        eq(nativeRunFinalizations.issueId, input.issueId),
        sql`exists (
      select 1 from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory}) prepared
      where prepared->>'kind' = 'native_cleanup_source_archive'
        and prepared->>'phase' = 'prepared'
        and jsonb_typeof(prepared->'stateKey') = 'string'
        and prepared->>'stateKey' = ${input.stateKey}
        and not coalesce(${nativeRunFinalizations.phase} = 'committed'
          and (select count(*) from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory}) duplicate
            where duplicate->>'kind' = 'native_cleanup_source_archive'
              and duplicate->>'phase' = 'prepared'
              and duplicate->'stateKey' = prepared->'stateKey') = 1
          and prepared->'version' = '1'::jsonb
          and jsonb_typeof(prepared->'requestId') = 'string'
          and prepared->>'requestId' like 'native-cleanup:%'
          and jsonb_typeof(prepared->'sourceFingerprint') = 'string'
          and prepared->>'sourceFingerprint' ~ '^[a-f0-9]{64}$'
          and (
          select settled.value->>'phase' = 'settled'
            and jsonb_typeof(settled.value->'sourceArchiveRequestId') = 'string'
            and jsonb_typeof(settled.value->'sourceFingerprint') = 'string'
            and settled.value->>'sourceFingerprint' = prepared->>'sourceFingerprint'
          from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory})
            with ordinality as settled(value, position)
          where settled.value->>'kind' = 'native_cleanup_maintenance'
            and settled.value->>'sourceArchiveRequestId' = prepared->>'requestId'
          order by settled.position desc limit 1
        ), false)
    )`,
      ),
    )
    .limit(1);
  for (const owner of owners) {
    const history = Array.isArray(owner.recoveryHistory)
      ? owner.recoveryHistory
      : [];
    const intents = history.filter(
      (entry) =>
        entry.kind === "native_cleanup_source_archive" &&
        entry.phase === "prepared" &&
        entry.stateKey === input.stateKey,
    );
    if (!intents.length) continue;
    const intent = intents[0]!;
    const settlement = history.findLast(
      (entry) =>
        entry.kind === "native_cleanup_maintenance" &&
        entry.sourceArchiveRequestId === intent.requestId,
    );
    if (
      intents.length !== 1 ||
      owner.phase !== "committed" ||
      intent.version !== 1 ||
      typeof intent.requestId !== "string" ||
      !intent.requestId.startsWith("native-cleanup:") ||
      typeof intent.sourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(intent.sourceFingerprint) ||
      settlement?.phase !== "settled" ||
      settlement.sourceFingerprint !== intent.sourceFingerprint
    )
      throw new NativeSessionCleanupQuarantinedError();
  }
}
async function assertCleanupActivationCommitted(
  db: Db,
  root: string,
  execution: NativeExecutionInput,
): Promise<void> {
  const path = resolve(root, CLEANUP_ACTIVATION_FILE);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const marker = record(
    JSON.parse(
      readBoundedNativeFile(
        path,
        4096,
        "native_cleanup_maintenance_unproven",
      ).toString("utf8"),
    ),
  );
  if (
    marker.schema !== "paperclip.native_cleanup_activation.v1" ||
    marker.companyId !== execution.binding.companyId ||
    marker.issueId !== execution.binding.issueId ||
    typeof marker.runId !== "string" ||
    typeof marker.requestId !== "string"
  ) {
    throw new NativeSessionCleanupQuarantinedError();
  }
  const coordinator = await db
    .select()
    .from(nativeRunFinalizations)
    .where(
      and(
        eq(nativeRunFinalizations.runId, marker.runId),
        eq(nativeRunFinalizations.companyId, execution.binding.companyId),
        eq(nativeRunFinalizations.issueId, execution.binding.issueId),
      ),
    )
    .limit(1)
    .then((rows) => rows[0]);
  const receipt = coordinator?.recoveryHistory.findLast(
    (entry) =>
      entry.kind === "native_cleanup_maintenance" &&
      entry.requestId === marker.requestId,
  );
  const snapshot = cleanupStateSnapshot(root);
  if (
    marker.settledProviderHomeFingerprint !== undefined ||
    receipt?.settledProviderHomeFingerprint !== undefined
  ) {
    if (
      typeof marker.settledProviderHomeFingerprint !== "string" ||
      !/^[0-9a-f]{64}$/.test(marker.settledProviderHomeFingerprint) ||
      receipt?.settledProviderHomeFingerprint !==
        marker.settledProviderHomeFingerprint ||
      cleanupProviderHomeSnapshot(resolve(root, "codex-home"), true)
        .fingerprint !== marker.settledProviderHomeFingerprint
    )
      throw new NativeSessionCleanupQuarantinedError();
  }
  if (
    coordinator?.phase !== "committed" ||
    receipt?.phase !== "settled" ||
    receipt.sourceFingerprint !== marker.sourceFingerprint ||
    receipt.settledFingerprint !== marker.settledFingerprint ||
    snapshot.fingerprint !== marker.settledFingerprint ||
    snapshot.runner.runId !== marker.runId ||
    snapshot.runner.lifecycle !== "suspended" ||
    snapshot.provider.lifecycle !== "prepared" ||
    !Array.isArray(snapshot.control.committedEvents)
  )
    throw new NativeSessionCleanupQuarantinedError();
  const owners = snapshot.control.committedEvents
    .map((entry) => record(record(record(entry).envelope).payload))
    .filter((event) =>
      ["session.started", "session.resumed"].includes(String(event.eventType)),
    )
    .map((event) => record(event.payload).processId);
  if (!owners.length || !owners.every(cleanupProcessAbsent))
    throw new NativeSessionCleanupQuarantinedError();
  // A committed receipt survived a crash after rename. Normal admission now
  // applies its existing exact old-owner/session fences; no process is started here.
  rmSync(path);
}

/** Read-only admission evidence for an explicit retry of a terminal failed
 * run. Never migrate/archive state, release an owner, or contact a provider.
 * Normal executor admission independently verifies the state again. */
export function nativeFailedRunRetryStateIsSafe(input: {
  execution: unknown;
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  nativeSessionId: string;
  runnerInstanceId: string;
  providerSessionId: string | null;
  providerBackendSessionId: string | null;
  processPid: number | null;
  processGroupId: number | null;
  recoveryMode: "bootstrap_retry" | "exact_checkpoint_resume";
  allowVerifiedBackup: boolean;
}): boolean {
  try {
    const execution = parseNativeExecutionInput(input.execution);
    if (
      execution.binding.companyId !== input.companyId ||
      execution.binding.issueId !== input.issueId ||
      execution.binding.agentId !== input.agentId ||
      execution.binding.runId !== input.runId ||
      nativeSessionKey(execution) !== input.nativeSessionId ||
      !input.runnerInstanceId
    )
      return false;
    const scope = nativeSessionScopeKey(execution);
    if (
      executingRunnerdSessionScopes.has(scope) ||
      initializingSessionToolAuthorities.has(scope) ||
      warmNativeSessions.has(scope)
    )
      return false;
    for (const [id, group] of [
      [input.processPid, false],
      [input.processGroupId, true],
    ] as const) {
      if (id === null) continue;
      if (!Number.isSafeInteger(id) || id <= 0) return false;
      try {
        process.kill(group ? -id : id, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
      }
    }
    const root = scopedRunnerdStateRoot(execution);
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      if (
        input.recoveryMode !== "bootstrap_retry" ||
        lstatSync(legacyRunnerdStateRoot(execution), {
          throwIfNoEntry: false,
        }) ||
        lstatSync(legacyCompanyRunnerdStateRoot(execution), {
          throwIfNoEntry: false,
        })
      )
        return false;
      // A missing root after quarantine is not proof of a clean bootstrap.
      const quarantine = resolve(runnerdStateBase(), "quarantine");
      if (lstatSync(quarantine, { throwIfNoEntry: false })) {
        if (!isSafeNativeStateDirectory(quarantine)) return false;
        const directory = opendirSync(quarantine);
        try {
          const prefixes = [
            root,
            legacyRunnerdStateRoot(execution),
            legacyCompanyRunnerdStateRoot(execution),
          ].map((path) => `${basename(path)}.`);
          for (let count = 0; ; count++) {
            const entry = directory.readSync();
            if (!entry) break;
            if (
              count >= 4096 ||
              prefixes.some((prefix) => entry.name.startsWith(prefix))
            )
              return false;
          }
        } finally {
          directory.closeSync();
        }
      }
      return true;
    }
    const identity = readRunnerdDurableIdentity(root);
    if (
      !durableIdentityMatchesSession(identity, execution) ||
      !durableIdentityMatchesExecution(identity, execution) ||
      identity.runnerInstanceId !== input.runnerInstanceId
    )
      return false;
    let stateRoot = root;
    const direct = runnerdAuthorityLifecycle(root, identity);
    if (direct === "absent" && input.allowVerifiedBackup) {
      const backup = verifyNativeHarnessBackup({
        root,
        execution,
        runnerInstanceId: input.runnerInstanceId,
      });
      if (!backup) return false;
      stateRoot = backup.root;
    }
    if (runnerdAuthorityLifecycle(stateRoot, identity) !== "suspended")
      return false;
    const runnerState = record(
      JSON.parse(
        readBoundedNativeFile(
          resolve(stateRoot, "runner", "runner-state.json"),
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      runnerState.schema !== RUNNERD_STATE_SCHEMA ||
      runnerState.lifecycle !== "suspended" ||
      runnerState.runId !== identity.runId ||
      runnerState.runnerInstanceId !== identity.runnerInstanceId ||
      runnerState.normalizedSessionId !== identity.normalizedSessionId ||
      runnerState.environmentLeaseId !== identity.environmentLeaseId ||
      !Array.isArray(runnerState.outbox) ||
      runnerState.outbox.length !== 0
    )
      return false;
    const providerFile = resolve(
      stateRoot,
      "runner",
      runnerProviderStateFilename(execution),
    );
    if (input.recoveryMode === "bootstrap_retry") return false;
    const providerState = record(
      JSON.parse(
        readBoundedNativeFile(
          providerFile,
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_provider_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      !Array.isArray(providerState.pendingEvents) ||
      providerState.pendingEvents.length !== 0 ||
      !Array.isArray(providerState.queuedEvents) ||
      providerState.queuedEvents.length !== 0 ||
      Object.keys(record(record(providerState.toolBridge).pending)).length !==
        0 ||
      providerState.activeProviderResultFingerprint != null
    )
      return false;
    const providerIdentity = providerSessionIdentityFromDurableProviderState({
      execution,
      providerState,
    });
    return (
      !!input.providerSessionId &&
      providerIdentity.providerSessionId === input.providerSessionId &&
      providerIdentity.providerBackendSessionId ===
        input.providerBackendSessionId
    );
  } catch {
    return false;
  }
}

/** Physical half of retrying a request rejected before provider admission.
 * The caller separately proves the failed receipt/coordinator has no native
 * events or result and selects exactly one committed cleanup owner. */
export function nativePreProviderRetryAfterCleanupStateIsSafe(input: {
  failedExecution: unknown;
  retiredExecution: unknown;
  companyId: string;
  issueId: string;
  agentId: string;
  failedRunId: string;
  retiredRunId: string;
  nativeSessionId: string;
  runnerInstanceId: string;
  providerSessionId: string;
  providerBackendSessionId: string | null;
  processPid: number;
  processGroupId: number;
  receipt: Record<string, unknown>;
}): boolean {
  try {
    const failed = parseNativeExecutionInput(input.failedExecution);
    const retired = parseNativeExecutionInput(input.retiredExecution);
    if (
      input.failedRunId === input.retiredRunId ||
      failed.binding.runId !== input.failedRunId ||
      retired.binding.runId !== input.retiredRunId ||
      failed.binding.companyId !== input.companyId ||
      failed.binding.issueId !== input.issueId ||
      failed.binding.agentId !== input.agentId ||
      nativeSessionScopeKey(failed) !== nativeSessionScopeKey(retired) ||
      input.receipt.kind !== "native_cleanup_maintenance" ||
      input.receipt.version !== 1 ||
      input.receipt.phase !== "settled" ||
      input.receipt.nativeSessionId !== input.nativeSessionId ||
      input.receipt.runnerInstanceId !== input.runnerInstanceId ||
      input.receipt.providerSessionId !== input.providerSessionId ||
      typeof input.receipt.requestId !== "string" ||
      input.receipt.requestId.length === 0 ||
      typeof input.receipt.sourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.receipt.sourceFingerprint) ||
      typeof input.receipt.settledFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.receipt.settledFingerprint) ||
      !nativeFailedRunRetryStateIsSafe({
        execution: retired,
        companyId: input.companyId,
        issueId: input.issueId,
        agentId: input.agentId,
        runId: input.retiredRunId,
        nativeSessionId: input.nativeSessionId,
        runnerInstanceId: input.runnerInstanceId,
        providerSessionId: input.providerSessionId,
        processPid: input.processPid,
        processGroupId: input.processGroupId,
        providerBackendSessionId: input.providerBackendSessionId,
        recoveryMode: "exact_checkpoint_resume",
        allowVerifiedBackup: false,
      })
    )
      return false;
    const root = scopedRunnerdStateRoot(retired);
    const markerPath = resolve(root, CLEANUP_ACTIVATION_FILE);
    if (lstatSync(markerPath, { throwIfNoEntry: false })) {
      // A crash after receipt commit may leave the activation marker. This
      // read-only proof accepts only that exact committed handoff; normal
      // executor admission independently reconciles the marker before launch.
      const marker = record(
        JSON.parse(
          readBoundedNativeFile(
            markerPath,
            4096,
            "native_cleanup_maintenance_unproven",
          ).toString("utf8"),
        ),
      );
      if (
        marker.schema !== "paperclip.native_cleanup_activation.v1" ||
        marker.companyId !== input.companyId ||
        marker.issueId !== input.issueId ||
        marker.runId !== input.retiredRunId ||
        marker.requestId !== input.receipt.requestId ||
        marker.sourceFingerprint !== input.receipt.sourceFingerprint ||
        marker.settledFingerprint !== input.receipt.settledFingerprint
      )
        return false;
    }
    return (
      cleanupStateSnapshot(root).fingerprint ===
      input.receipt.settledFingerprint
    );
  } catch {
    return false;
  }
}

async function verifyPriorRunnerdStateForSessionScope(input: {
  db: Db;
  root: string;
  identity: RunnerdDurableIdentity;
  execution: NativeExecutionInput;
  allowVerifiedBackup: boolean;
  retainedWarmOwnerRunId?: string;
}): Promise<PriorRunnerdStateVerification> {
  let priorRun: {
    status: string;
    runnerProfileJson: unknown;
  } | null;
  try {
    priorRun = await input.db
      .select({
        status: heartbeatRuns.status,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, input.identity.runId),
          eq(heartbeatRuns.companyId, input.execution.binding.companyId),
          eq(heartbeatRuns.agentId, input.execution.binding.agentId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  } catch {
    return "unavailable";
  }
  if (!priorRun) return "authority_indeterminate";
  if (!TERMINAL_HEARTBEAT_RUN_STATUSES.has(priorRun.status)) {
    return "active";
  }
  const persistedInput = record(
    priorRun.runnerProfileJson,
  ).nativeExecutionInput;
  if (persistedInput === undefined) return "authority_indeterminate";
  try {
    const priorExecution = parseNativeExecutionInput(persistedInput);
    const sameScope =
      priorExecution.binding.runId === input.identity.runId &&
      nativeSessionScopeKey(priorExecution) ===
        nativeSessionScopeKey(input.execution);
    if (!sameScope) return "scope_mismatch";
    const lifecycle = runnerdAuthorityLifecycleWithVerifiedBackup(input);
    if (lifecycle === "suspended") return "verified";
    const directLifecycle = runnerdAuthorityLifecycle(
      input.root,
      input.identity,
    );
    if (
      input.retainedWarmOwnerRunId === input.identity.runId &&
      (lifecycle === "not_suspended" ||
        // A remote runner keeps runner-state.json in the sandbox rather than
        // beside the controller's PRP journal. During a genuinely warm handoff
        // there is intentionally no suspended failover backup yet. The exact
        // idle in-memory session owner is the authority for this one case;
        // after a restart that owner is absent and this remains fail-closed.
        (input.allowVerifiedBackup && directLifecycle === "absent"))
    ) {
      return "retained_warm_runner";
    }
    return "terminal_state_indeterminate";
  } catch {
    return "authority_indeterminate";
  }
}

function hasRetainedWarmTransitionEvidence(root: string): boolean {
  for (const [directory, filename, maximum] of [
    [
      "control-plane",
      "control-plane-state.json",
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
    ],
    ["runner", "runner-state.json", NATIVE_RUNNER_STATE_MAX_BYTES],
  ] as const) {
    const path = resolve(root, directory, filename);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    let bytes: string;
    try {
      bytes = readBoundedNativeFile(
        path,
        maximum,
        "runner_state_too_large",
      ).toString("utf8");
    } catch {
      // The ordinary verifier still owns unreadable legacy state. Inspect the
      // other file before deciding whether this is a forward-protocol fence.
      continue;
    }
    try {
      const state = record(JSON.parse(bytes));
      if (
        Object.prototype.hasOwnProperty.call(state, "warmTransition") ||
        state.schema ===
          "paperclip.runner.durable.control-plane-state.warm-transition.v1" ||
        state.schema === "paperclip.runner.durable.state.warm-transition.v1"
      )
        return true;
    } catch {
      // This is detection only, never admission. A damaged forward receipt
      // must remain available to its owner rather than become legacy state.
      if (
        bytes.includes("warm-transition.v1") ||
        bytes.includes('"warmTransition"')
      )
        return true;
    }
  }
  return false;
}

type VerifiedWarmTransitionBinding = {
  runnerInstanceId: string;
  environmentLeaseId: string;
  transitionId: string;
  stateFingerprint: string;
};

function readWarmTransitionSnapshot(root: string) {
  if (
    ![root, resolve(root, "control-plane"), resolve(root, "runner")].every(
      isSafeNativeStateDirectory,
    )
  ) {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  }
  const core = readBoundedNativeFile(
    resolve(root, "control-plane", "control-plane-state.json"),
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
    "native_runner_warm_transition_recovery_unproven",
  );
  const runner = readBoundedNativeFile(
    resolve(root, "runner", "runner-state.json"),
    NATIVE_RUNNER_STATE_MAX_BYTES,
    "native_runner_warm_transition_recovery_unproven",
  );
  try {
    return {
      controlPlaneState: JSON.parse(core.toString("utf8")) as unknown,
      runnerState: JSON.parse(runner.toString("utf8")) as unknown,
      stateFingerprint: nativeSha256([
        core.toString("base64"),
        runner.toString("base64"),
      ]),
    };
  } catch {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  }
}

/** Forward receipts select a protocol boundary, never a process owner. */
async function verifyWarmTransitionRestart(input: {
  db: Db;
  execution: NativeExecutionInput;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<VerifiedWarmTransitionBinding> {
  const deny = (): never => {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  };
  const claim = input.restartRecovery;
  // A surviving runner needs its own authenticated reattach path. Do not
  // reinterpret that claim, remote evidence, or an incomplete bootstrap as
  // permission to launch another process against a retained transition.
  if (
    claim?.kind !== "resume_dead_runner" ||
    input.runnerExecutionTarget?.kind === "remote" ||
    input.execution.provider.kind !== "codex" ||
    input.execution.session.driverKind !== "codex_app_server" ||
    claim.runId !== input.execution.binding.runId
  )
    return deny();
  const root = scopedRunnerdStateRoot(input.execution);
  const snapshot = readWarmTransitionSnapshot(root);
  const artifact = readRunnerdArtifactBinding(resolvePaperclipRunnerBinary());
  const controller = await currentNativeControllerIdentity();
  const binding = input.execution.binding;
  let finalAuthorityCheck: (() => boolean) | undefined;
  const verified = await input.db.transaction(async (tx) => {
    const current = await tx
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, binding.runId),
          eq(heartbeatRuns.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const coordinator = await tx
      .select()
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.runId, binding.runId),
          eq(nativeRunFinalizations.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const issue = await tx
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.id, binding.issueId),
          eq(issues.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const now = new Date();
    if (
      !current ||
      !coordinator ||
      !issue ||
      issue.executionRunId !== binding.runId ||
      current.agentId !== binding.agentId ||
      current.nativeIssueId !== binding.issueId ||
      current.runtimeMode !== "native" ||
      current.status !== "running" ||
      current.finishedAt !== null ||
      current.nativeSessionId !== nativeSessionKey(input.execution) ||
      !current.runnerInstanceId ||
      isNativeRunnerOwnershipHeld(current) ||
      coordinator.issueId !== binding.issueId ||
      coordinator.phase !== "observed" ||
      coordinator.resultId !== null ||
      coordinator.leaseOwner !== claim.leaseOwner ||
      !coordinator.leaseExpiresAt ||
      coordinator.leaseExpiresAt <= now ||
      coordinator.controllerBootId !== controller.bootId ||
      coordinator.controllerPid !== controller.pid ||
      coordinator.controllerProcessStartedAt?.getTime() !==
        controller.processStartedAt.getTime() ||
      coordinator.controllerGeneration !== claim.controllerGeneration
    )
      return deny();
    const profile = record(current.runnerProfileJson);
    let frozen: NativeExecutionInput;
    try {
      frozen = parseNativeExecutionInput(profile.nativeExecutionInput);
    } catch {
      return deny();
    }
    if (nativeSha256(frozen) !== nativeSha256(input.execution)) return deny();
    const cancellation = record(record(current.resultJson).nativeCancellation);
    if (
      cancellation.scope === "run" &&
      ["pending", "acknowledged"].includes(String(cancellation.dispatchState))
    )
      return deny();
    let expectedEnvironmentLeaseId = binding.executionWorkspaceId;
    if (binding.executionWorkspaceId === binding.runId) {
      // Projectless runs retain the first run's lease while their workspace
      // placeholder changes. The receipt only SELECTS that origin: its frozen
      // DB execution, full scope and terminal ownership independently prove it.
      const selectedLease = record(
        record(record(snapshot.runnerState).warmTransition).receipt,
      ).newIdentity;
      const originId = record(selectedLease).environmentLeaseId;
      if (
        typeof originId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          originId,
        )
      )
        return deny();
      const origin = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, originId),
            eq(heartbeatRuns.companyId, binding.companyId),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (
        !origin ||
        origin.agentId !== binding.agentId ||
        origin.nativeIssueId !== binding.issueId ||
        origin.runtimeMode !== "native" ||
        !["succeeded", "failed", "cancelled", "timed_out"].includes(
          origin.status,
        ) ||
        origin.finishedAt === null ||
        isNativeRunnerOwnershipHeld(origin) ||
        origin.runnerInstanceId !== current.runnerInstanceId ||
        origin.nativeSessionId !== current.nativeSessionId
      )
        return deny();
      let originExecution: NativeExecutionInput;
      try {
        originExecution = parseNativeExecutionInput(
          record(origin.runnerProfileJson).nativeExecutionInput,
        );
      } catch {
        return deny();
      }
      if (
        originExecution.binding.runId !== origin.id ||
        originExecution.binding.executionWorkspaceId !== origin.id ||
        originExecution.binding.companyId !== binding.companyId ||
        originExecution.binding.agentId !== binding.agentId ||
        originExecution.binding.issueId !== binding.issueId ||
        nativeSessionScopeKey(originExecution) !==
          nativeSessionScopeKey(input.execution)
      )
        return deny();
      expectedEnvironmentLeaseId = origin.id;
    }
    const inspectionInput = {
      ...snapshot,
      expectedNewIdentity: {
        runnerInstanceId: current.runnerInstanceId,
        environmentLeaseId: expectedEnvironmentLeaseId,
        runId: binding.runId,
        normalizedSessionId: nativeSessionKey(input.execution),
        turnId: `turn-${binding.runId}`,
        itemId: `item-${binding.runId}`,
      },
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
    };
    const proof = inspectWarmRunTransition({
      ...inspectionInput,
      now: Date.now(),
    });
    if (!proof) return deny();
    const priorRow = await tx
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, proof.receipt.oldIdentity.runId),
          eq(heartbeatRuns.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const prior = priorRow
      ? await withReleasedNativeRunProcess(tx as unknown as Db, priorRow)
      : priorRow;
    if (
      !prior ||
      prior.agentId !== binding.agentId ||
      prior.nativeIssueId !== binding.issueId ||
      prior.runtimeMode !== "native" ||
      !["succeeded", "failed", "cancelled", "timed_out"].includes(
        prior.status,
      ) ||
      prior.finishedAt === null ||
      isNativeRunnerOwnershipHeld(prior) ||
      prior.runnerInstanceId !== current.runnerInstanceId ||
      prior.nativeSessionId !== current.nativeSessionId ||
      proof.receipt.oldIdentity.runnerInstanceId !== prior.runnerInstanceId ||
      proof.receipt.oldIdentity.normalizedSessionId !== prior.nativeSessionId ||
      proof.receipt.oldIdentity.environmentLeaseId !==
        expectedEnvironmentLeaseId ||
      proof.receipt.oldIdentity.turnId !== `turn-${prior.id}` ||
      proof.receipt.oldIdentity.itemId !== `item-${prior.id}`
    )
      return deny();
    let previousExecution: NativeExecutionInput;
    try {
      previousExecution = parseNativeExecutionInput(
        record(prior.runnerProfileJson).nativeExecutionInput,
      );
    } catch {
      return deny();
    }
    if (
      previousExecution.binding.runId !== prior.id ||
      previousExecution.binding.companyId !== binding.companyId ||
      previousExecution.binding.agentId !== binding.agentId ||
      previousExecution.binding.issueId !== binding.issueId ||
      nativeSessionScopeKey(previousExecution) !==
        nativeSessionScopeKey(input.execution)
    )
      return deny();
    const history = coordinator.recoveryHistory.at(-1);
    const checkpoint = record(profile.sessionCheckpoint);
    const checkpointIdentity = record(checkpoint.identity);
    const processEvidence = record(checkpoint.process);
    if (
      !history ||
      history.disposition !== claim.kind ||
      history.controllerBootId !== controller.bootId ||
      history.controllerPid !== controller.pid ||
      history.controllerGeneration !== claim.controllerGeneration ||
      history.recoveryRequestId !== claim.recoveryRequestId ||
      history.providerAttempt !== claim.providerAttempt ||
      history.stateRootAction !== "reuse_exact_root" ||
      history.hasCheckpoint !== true ||
      history.checkpointIdentityMatches !== true ||
      history.hasProviderEvidence !== true ||
      checkpointIdentity.runId !== binding.runId ||
      checkpointIdentity.companyId !== binding.companyId ||
      checkpointIdentity.issueId !== binding.issueId ||
      checkpointIdentity.agentId !== binding.agentId ||
      checkpointIdentity.sessionId !== current.nativeSessionId ||
      history.processPid !== prior.processPid ||
      history.processStartedAt !== prior.processStartedAt?.toISOString() ||
      processEvidence.runnerPid !== prior.processPid ||
      processEvidence.runnerProcessGroupId !== prior.processGroupId ||
      prior.processGroupId !== prior.processPid ||
      !cleanupProcessAbsent(prior.processPid)
    )
      return deny();
    // Recheck every independently retained provider owner, including process
    // groups. These are DB/checkpoint facts, not claims in a copied journal.
    const known = history.knownProviderPids;
    if (
      !Array.isArray(known) ||
      known.length === 0 ||
      known.length > 16 ||
      ![
        history.liveProviderPids,
        history.ambiguousProviderPids,
        history.recycledProviderPids,
      ].every((pids) => Array.isArray(pids) && pids.length === 0)
    )
      return deny();
    const checkpointPids = new Set<number>();
    for (const [pidKey, startedKey] of [
      ["providerPid", "providerProcessStartedAt"],
      ["codexPid", "codexProcessStartedAt"],
      ["sidecarPid", "sidecarProcessStartedAt"],
      ["agentPid", "agentProcessStartedAt"],
    ] as const) {
      const pid = processEvidence[pidKey];
      if (pid === null || pid === undefined) continue;
      if (
        typeof processEvidence[startedKey] !== "string" ||
        !Number.isFinite(Date.parse(processEvidence[startedKey] as string)) ||
        !cleanupProcessAbsent(pid)
      )
        return deny();
      checkpointPids.add(pid);
    }
    if (
      checkpointPids.size === 0 ||
      new Set(known).size !== checkpointPids.size ||
      known.some(
        (pid) =>
          typeof pid !== "number" ||
          !checkpointPids.has(pid) ||
          !cleanupProcessAbsent(pid),
      )
    )
      return deny();
    // These fences remain relevant if maintenance evidence appears after
    // initial construction. Every later registration/launch/auth gate repeats
    // them; no settled receipt or pending transition bypasses quarantine.
    await assertRetainedNativeSourceArchiveSettled(tx as unknown as Db, {
      companyId: binding.companyId,
      issueId: binding.issueId,
      stateKey: basename(root),
    });
    await assertCleanupActivationCommitted(
      tx as unknown as Db,
      root,
      input.execution,
    );
    finalAuthorityCheck = () => {
      if (
        readWarmTransitionSnapshot(root).stateFingerprint !==
        snapshot.stateFingerprint
      )
        return false;
      const selected = readRunnerdArtifactBinding(
        resolvePaperclipRunnerBinary(),
      );
      if (
        selected.version !== artifact.version ||
        selected.digest !== artifact.digest
      )
        return false;
      const finalProof = inspectWarmRunTransition({
        ...inspectionInput,
        now: Date.now(),
      });
      return (
        coordinator.leaseExpiresAt!.getTime() > Date.now() &&
        finalProof?.receipt.transitionId === proof.receipt.transitionId &&
        finalProof.receipt.leaseExpiresAtUnixMs > Date.now()
      );
    };
    if (!finalAuthorityCheck()) return deny();
    return {
      runnerInstanceId: current.runnerInstanceId,
      environmentLeaseId: expectedEnvironmentLeaseId,
      transitionId: proof.receipt.transitionId,
      stateFingerprint: snapshot.stateFingerprint,
    };
  });
  // A lock wait or the transaction completion itself can outlive a lease.
  // Never carry a timestamp sampled before those awaits into admission.
  if (!finalAuthorityCheck?.()) return deny();
  return verified;
}

async function recoverPluginRunnerCheckpoint(input: {
  db: Db;
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}, scoped: string): Promise<{ checkpointUnavailable?: true } | void> {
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
  const control = record(JSON.parse(readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8")));
  if (!isSettledRemoteWarmControlState(control, identity)) return deny("journal_not_settled");
  const resumeFrom = await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
    leaseId: target.leaseId, priorIdentity: identity, inspectCheckpoint: true });
  let checkpoint: ReturnType<typeof environmentTaskResultSchema.parse>;
  try {
    checkpoint = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "read_state", identity, resumeFrom }));
  } catch (error) {
    // When the provider explicitly attests that the prior task stopped and its
    // retained session state is no longer available, allow the caller to retire
    // the settled prior root cleanly into a fresh session instead of failing.
    if (!quarantined && isConfirmedStoppedUnavailablePluginCheckpoint(error)) {
      return { checkpointUnavailable: true };
    }
    throw error;
  }
  if (checkpoint.kind !== "state" || checkpoint.state.lifecycle !== "suspended" ||
      !Array.isArray(checkpoint.state.outbox) || checkpoint.state.outbox.length !== 0 ||
      checkpoint.state.pendingTerminalDelivery != null || checkpoint.state.pendingProviderCleanup != null ||
      checkpoint.state.warmTransition != null) return deny("checkpoint_not_settled");
  savePluginRunnerCheckpoint(root, checkpoint.state, identity);
  if (await verifyPriorRunnerdStateForSessionScope({ ...input, root, identity, allowVerifiedBackup: true }) !== "verified") return deny("checkpoint_unverified");
  if (quarantined) {
    if (existsSync(scoped)) return deny("quarantine_destination_exists");
    renameSync(root, scoped);
  }
}

function moveNativeContinuityState(root: string, archiveRoot: string, extraEntries: readonly string[] = []): void {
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
    if (!(options.remoteRunnerGone && options.parkedGovernedWait) && (control.committedEvents as unknown[]).map(record).some(event =>
      (event.eventType === "semantic_tool.input" || event.eventType === "mcp_app.tool_input") &&
      !answered.has(event.sourceEventId))) return refuse("journal_tool_input_unanswered");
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
async function inspectFinishedPerTurnRunnerdOwner(input: {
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
    if (!["created", "replacement"].includes(target.sandboxLeaseAcquisition?.outcome ?? "")) {
      return refuse(`sandbox_${retirementReasonName("sandboxOutcome", target.sandboxLeaseAcquisition?.outcome)}`);
    }
  }
  const identity: Record<string, string> = {};
  for (const key of ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"]) {
    const value = input.identity[key];
    if (typeof value !== "string" || !value) return refuse("durable_identity_incomplete");
    identity[key] = value;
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
  if (projection.refused !== undefined) return refuse(projection.refused);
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
  const stoppedOwner = confirmedGonePluginTask && prior.run.status === "cancelled"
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

async function inspectPriorRemoteSandboxLeases(db: Db, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<"ended" | "active" | "permanent_refusal"> {
  try {
    const leases = await db.select({
      status: environmentLeases.status,
      releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus,
      providerLeaseId: environmentLeases.providerLeaseId,
    }).from(environmentLeases)
      .where(and(eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId)));
    if (
      leases.length === 0
      || (input.currentProviderLeaseId !== undefined
        && leases.some(lease => lease.providerLeaseId === input.currentProviderLeaseId))
    ) {
      return "permanent_refusal";
    }
    const allEnded = leases.every(lease =>
      (lease.status === "released" || lease.status === "expired"
        || (lease.status === "failed" && lease.cleanupStatus === "success"))
      && lease.cleanupStatus !== "failed"
      && lease.releasedAt !== null
      && lease.providerLeaseId !== input.currentProviderLeaseId);
    return allEnded ? "ended" : "active";
  } catch {
    return "permanent_refusal";
  }
}

async function priorRemoteSandboxLeasesEnded(db: Db, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<boolean> {
  return await inspectPriorRemoteSandboxLeases(db, input) === "ended";
}

async function waitForPriorRemoteSandboxLeasesToEnd(db: Db, input: {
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

function latestSuspendedArchivedEpoch(root: string, matches: (prior: Record<string, unknown>) => boolean): string | null {
  const archives = resolve(root, "authority-epochs");
  if (!isSafeNativeStateDirectory(archives)) return null;
  const candidates = readdirSync(archives).map(name => resolve(archives, name)).filter(epoch => {
    const state = resolve(epoch, "control-plane", "control-plane-state.json");
    return isSafeNativeStateDirectory(epoch) && existsSync(state) && existsSync(resolve(epoch, "runner-state.json"));
  }).sort((left, right) => lstatSync(resolve(right, "control-plane", "control-plane-state.json")).mtimeMs
    - lstatSync(resolve(left, "control-plane", "control-plane-state.json")).mtimeMs);
  const latest = candidates[0];
  if (!latest) return null;
  const prior = record(readRunnerdControlPlaneState(latest).identity);
  const runner = record(JSON.parse(readBoundedNativeFile(resolve(latest, "runner-state.json"),
    NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8")));
  const digest = createHash("sha256").update(JSON.stringify(prior)).digest("hex").slice(0, 24);
  if (basename(latest) !== `epoch-${digest}` || !matches(prior) ||
      runner.schema !== RUNNERD_STATE_SCHEMA || runner.lifecycle !== "suspended" ||
      ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId"].some(key => runner[key] !== prior[key])) return null;
  return latest;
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

async function readAndSavePluginRunnerCheckpoint(
  root: string,
  runnerTask: NonNullable<Extract<AdapterExecutionTarget, { kind: "remote"; transport: "sandbox" }>["runnerTask"]>,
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
  input: Omit<Parameters<typeof migrateRunnerdStateRoot>[0], "onPluginCheckpointRetired">,
): Promise<{ binding?: VerifiedWarmTransitionBinding; pluginCheckpointRetired: boolean }> {
  let pluginCheckpointRetired = false;
  const binding = await migrateRunnerdStateRoot({ ...input, onPluginCheckpointRetired: () => { pluginCheckpointRetired = true; } });
  return { binding, pluginCheckpointRetired };
}

async function migrateRunnerdStateRoot(input: {
  db: Db;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  allowVerifiedBackup: boolean;
  retainedWarmOwnerRunId?: string;
  allowLocalRecovery: boolean;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  bootstrapRetryLeaseOwner?: string;
  pluginCheckpointUnavailableConfirmed?: boolean;
  onPluginCheckpointRetired?: () => void;
}): Promise<VerifiedWarmTransitionBinding | undefined> {
  const scoped = scopedRunnerdStateRoot(input.execution);
  await restoreWarmRunnerdController(input);
  await restorePerTurnRunnerdController(input);
  // A crash can leave a source archive intent before/after its rename. Until
  // that exact maintenance is settled, absence of a canonical root is not
  // permission to bootstrap a replacement provider session.
  await assertRetainedNativeSourceArchiveSettled(input.db, {
    companyId: input.execution.binding.companyId,
    issueId: input.execution.binding.issueId,
    stateKey: basename(scoped),
  });
  let pluginCheckpointUnavailableConfirmed = input.pluginCheckpointUnavailableConfirmed === true;
  if (!input.restartRecovery && !input.retainedWarmOwnerRunId && !pluginCheckpointUnavailableConfirmed) {
    const recovered = await recoverPluginRunnerCheckpoint(input, scoped);
    if (recovered?.checkpointUnavailable) pluginCheckpointUnavailableConfirmed = true;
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
    const identity = readRunnerdDurableIdentity(scoped);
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
      && input.restartRecovery?.kind === "resume_dead_runner") {
      const resumeFrom = taskTarget.sandboxLeaseAcquisition?.outcome === "resumed" ? undefined : await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
        leaseId: taskTarget.leaseId, priorIdentity: identity, inspectCheckpoint: true });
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
        quarantineRunnerdStateRoot(scoped, "identity_indeterminate");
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
        && runnerdAuthorityLifecycle(scoped, identity) === "absent"
        && await admitUnclaimedNativeBootstrapRetry({ db: input.db, execution: input.execution,
          leaseOwner: input.bootstrapRetryLeaseOwner, environmentLeaseId: identity.environmentLeaseId,
          preparedExecutionAdmission: input.preparedExecutionAdmission,
          localStateContents: readBoundedNativeFile(resolve(scoped, "control-plane", "control-plane-state.json"),
            8 * 1024 * 1024, "native_runner_checkpoint_invalid").toString("utf8") })) {
        if (taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId
          && identity.environmentLeaseId !== taskTarget.leaseId) {
          quarantineRunnerdStateRoot(scoped, "bootstrap_retry_retired");
        }
        return;
      }
      if (!input.restartRecovery
        && taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId
        && (identity.environmentLeaseId !== taskTarget.leaseId || runnerdAuthorityLifecycle(scoped, identity) === "absent")) {
        const resumeFrom = identity.environmentLeaseId !== taskTarget.leaseId
          && taskTarget.sandboxLeaseAcquisition?.outcome !== "resumed"
          ? await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
              leaseId: taskTarget.leaseId, priorIdentity: identity, inspectCheckpoint: true })
          : undefined;
        try {
          await readAndSavePluginRunnerCheckpoint(scoped, taskTarget.runnerTask, identity, resumeFrom);
        } catch (error) {
          if (await recoverConfirmedStoppedPluginBootstrap({
            db: input.db,
            execution: input.execution,
            error,
            retainedWarmOwnerRunId: input.retainedWarmOwnerRunId,
            bootstrapRetryLeaseOwner: input.bootstrapRetryLeaseOwner,
            authorityAbsent: runnerdAuthorityLifecycle(scoped, identity) === "absent",
            incompleteBootstrap: runnerdStateProvesIncompleteBootstrap(scoped, { localProcesses: false }),
            runnerInstanceId: identity.runnerInstanceId,
            environmentLeaseId: identity.environmentLeaseId,
            preparedExecutionAdmission: input.preparedExecutionAdmission,
            retireRoot: () => quarantineRunnerdStateRoot(scoped, "bootstrap_retry_retired"),
          }) === "retired") {
            return;
          }
          throw error;
        }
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
          if (pluginCheckpointUnavailableConfirmed) input.onPluginCheckpointRetired?.();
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
        .select({ runnerProfileJson: heartbeatRuns.runnerProfileJson })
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
      if (
        previous.binding.runId !== identity.runId ||
        previous.binding.issueId !== input.execution.binding.issueId ||
        nativeSessionScopeKey(previous) !==
          nativeSessionScopeKey(input.execution) ||
        nativeSessionConfigDigest(previous) !==
          nativeSessionConfigDigest(input.execution) ||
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

function readRunnerdControlPlaneState(root: string): Record<string, unknown> {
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
 * bootstrap retry may start only from an empty root. A local root that proves
 * no turn began (the restart-recovery proof) is quarantined; any other root,
 * and any remote runner, keeps the run fail-closed.
 */
export function prepareNativeSessionOpenTimeoutRetry(execution: NativeExecutionInput, localRunner: boolean): boolean {
  if (!localRunner) return false;
  const root = scopedRunnerdStateRoot(execution);
  if (!lstatSync(root, { throwIfNoEntry: false })) return true;
  if (!isSafeNativeStateDirectory(root)) return false;
  const identity = readRunnerdDurableIdentity(root);
  if (!identity || identity.runId !== execution.binding.runId) return false;
  if (!runnerdStateProvesIncompleteBootstrap(root, { localProcesses: true })) return false;
  quarantineRunnerdStateRoot(root, "identity_indeterminate");
  return true;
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

export function recordRemoteBootstrapRestartProof(runId: string,
  stopped: RemoteBootstrapRestartProofOutcome): boolean {
  provenRemoteBootstrapRestarts.delete(runId);
  remoteBootstrapRestartProofOutcomes.delete(runId);
  remoteBootstrapRestartProofOutcomes.set(runId, stopped);
  if (remoteBootstrapRestartProofOutcomes.size > REMOTE_BOOTSTRAP_RESTART_PROOF_OUTCOME_LIMIT) {
    const oldest = remoteBootstrapRestartProofOutcomes.keys().next().value;
    if (oldest !== undefined) remoteBootstrapRestartProofOutcomes.delete(oldest);
  }
  if (stopped !== "absent_confirmed" && stopped !== "stopped" && stopped !== "killed") return false;
  provenRemoteBootstrapRestarts.set(runId, stopped);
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
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<void> {
  const runId = input.execution.binding.runId;
  claimTimeRemoteBootstrapProofs.delete(runId);
  const target = input.runnerExecutionTarget;
  if (input.restartRecovery?.kind !== "bootstrap_incomplete" || input.restartRecovery.runId !== runId
    || target?.kind !== "remote" || target.transport !== "sandbox" || target.runnerTask) return;
  const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(input.db, input.execution.binding,
    nativeSessionKey(input.execution));
  if (evidence) claimTimeRemoteBootstrapProofs.set(runId, evidence.runnerInstanceId);
}

export function claimTimeRemoteBootstrapProofHolds(runId: string, runnerInstanceId: unknown): boolean {
  return typeof runnerInstanceId === "string" && claimTimeRemoteBootstrapProofs.get(runId) === runnerInstanceId;
}

export function hasRemoteBootstrapRestartProof(runId: string): boolean {
  return provenRemoteBootstrapRestarts.has(runId);
}

export function takeRemoteBootstrapRestartProof(runId: string): boolean {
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
  const runId = input.execution.binding.runId;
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
      !runnerdStateProvesNoRemoteProviderTurn(root)) return error;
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

function runnerdStateProvesUnconnectedBootstrap(root: string): boolean {
  try {
    return runnerdStateIsUnconnectedBootstrap(readRunnerdControlPlaneState(root));
  } catch {
    return false;
  }
}

function isSafeNativeStateDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  const stats = lstatSync(path);
  return stats.isDirectory() && !stats.isSymbolicLink();
}

type RunnerdDurableIdentity = Record<string, unknown> & {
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

function readRunnerdDurableIdentity(
  root: string,
  allowExternal = false,
): Record<string, unknown> | null {
  if (!isSafeNativeStateDirectory(root)) return null;
  const controlPlaneRoot = resolve(root, "control-plane");
  if (!isSafeNativeStateDirectory(controlPlaneRoot)) return null;
  const statePath = resolve(controlPlaneRoot, "control-plane-state.json");
  if (!existsSync(statePath)) return null;
  try {
    const state = record(
      JSON.parse(
        readBoundedNativeFile(
          statePath,
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
          "runner_durable_identity_too_large",
        ).toString("utf8"),
      ),
    );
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
type NativePreparedExecutionAdmission = Readonly<{ admissionSha256: string; preparedSha256: string }>;

async function verifyStagedAttachmentRestart(input: {
  db: Db; execution: NativeExecutionInput; restartRecovery?: NativeRestartRecoveryClaim;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}, expected?: NativeStagedAttachmentRecovery): Promise<NativeStagedAttachmentRecovery | null> {
  const root = scopedRunnerdStateRoot(input.execution);
  const localStage = readStagedRunnerdAttachment(root);
  const staged = expected ?? localStage;
  if (!staged) return null;
  const deny = (): never => { throw new Error("native_runner_staged_attachment_recovery_unproven"); };
  const target = input.runnerExecutionTarget;
  if (input.restartRecovery?.kind !== "reattach_remote_runner" || input.restartRecovery.remote.kind === "plugin_task" ||
      target?.kind !== "remote" || target.transport !== "sandbox" || target.runnerTask ||
      target.sandboxLeaseAcquisition?.outcome === "replacement" ||
      input.restartRecovery.remote.providerLeaseId !== target.sandboxLeaseAcquisition?.providerLeaseId ||
      input.restartRecovery.remote.remoteCwd !== target.remoteCwd) return deny();
  const [current] = await input.db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.execution.binding.runId), eq(heartbeatRuns.companyId, input.execution.binding.companyId),
    eq(heartbeatRuns.agentId, input.execution.binding.agentId), eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId)));
  const header = await loadNativeRunnerCheckpointHeader(input.db, input.execution.binding);
  if (!current || current.status !== "running" || !header) return deny();
  const verified = await resolveNativeStagedAttachmentRecovery({ db: input.db, currentRun: current, header,
    expectedTarget: staged.targetIdentity,
    matchesExecution: (previous, execution) => nativeSessionScopeKey(previous) === nativeSessionScopeKey(execution) &&
      nativeSessionConfigDigest(previous, "remote") === nativeSessionConfigDigest(execution, "remote"),
  });
  const executionSha256 = nativeSha256(input.execution);
  if (!verified || nativeSha256(verified.currentExecution) !== (input.preparedExecutionAdmission?.admissionSha256 ?? executionSha256) ||
      (input.preparedExecutionAdmission && executionSha256 !== input.preparedExecutionAdmission.preparedSha256) ||
      verified.templateDigest !== staged.templateDigest ||
      nativeSha256(verified.sourceIdentity) !== nativeSha256(staged.sourceIdentity) ||
      (localStage && nativeSha256(readStagedRunnerdAttachment(root)) !== nativeSha256(localStage))) return deny();
  return verified;
}

function durableIdentityMatchesExecution(
  identity: Record<string, unknown> | null,
  execution: NativeExecutionInput,
): boolean {
  return Boolean(
    identity &&
    identity.runId === execution.binding.runId &&
    durableIdentityMatchesSession(identity, execution),
  );
}

function durableIdentityMatchesSession(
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

function nativeSessionConfigDigest(
  execution: NativeExecutionInput,
  executionTargetKind: "local" | "remote" = "local",
  legacyProjectlessRunId?: string,
  recordedToolContractFingerprint?: string,
): string {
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
          recordedToolContractFingerprint ?? nativeToolContractFingerprintForTarget(executionTargetKind, execution.provider.kind),
        runtimeContract: nativeRuntimeContractForProvider(execution.provider),
      }),
    )
    .digest("hex")}`;
}

function matchesRemoteWarmExecution(
  previous: NativeExecutionInput,
  current: NativeExecutionInput,
  toolRefreshOnResume?: boolean,
): boolean {
  if (nativeSessionScopeKey(previous) !== nativeSessionScopeKey(current)) return false;
  const currentDigest = nativeSessionConfigDigest(current, "remote");
  if (nativeSessionConfigDigest(previous, "remote") === currentDigest) return true;
  return toolRefreshOnResume === true && "runtimeContext" in previous && "runtimeContext" in current &&
    nativeRuntimeContextsMatch(previous.runtimeContext, current.runtimeContext, toolRefreshOnResume) &&
    nativeSessionConfigDigest({ ...previous, runtimeContext: current.runtimeContext }, "remote") === currentDigest;
}

export function nativeControllerMigrationDescriptor(execution: NativeExecutionInput, recordedToolContractFingerprint: unknown) {
  if (typeof recordedToolContractFingerprint !== "string" || !/^sha256:[a-f0-9]{64}$/.test(recordedToolContractFingerprint)) {
    throw new Error("native_controller_migration_tool_contract_missing");
  }
  return {
    root: scopedRunnerdStateRoot(execution),
    supervisorPath: resolve(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", "sessions",
      `${createHash("sha256").update(nativeSessionScopeKey(execution)).digest("hex")}.json`),
    configDigest: nativeSessionConfigDigest(execution, "remote", undefined, recordedToolContractFingerprint),
  };
}

function idleWarmNativeSessionOwnerRunId(input: {
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): string | undefined {
  if (input.execution.session.lifecyclePolicy.mode !== "warm") return undefined;
  const entry = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
  if (!entry || (entry.busy && entry.instructionPreparationRunId !== input.execution.binding.runId)) return undefined;
  const environmentId = input.runnerExecutionTarget?.environmentId ?? null;
  return entry.companyId === input.execution.binding.companyId && entry.environmentId === environmentId
    ? entry.runId
    : undefined;
}

async function restorePerTurnRunnerdController(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  restartRecovery?: NativeRestartRecoveryClaim;
}): Promise<void> {
  if ((input.restartRecovery && input.restartRecovery.kind !== "bootstrap_incomplete") ||
      input.runnerExecutionTarget?.kind !== "remote" ||
      input.execution.session.lifecyclePolicy.mode !== "per_turn") return;
  const root = scopedRunnerdStateRoot(input.execution);
  if (input.restartRecovery) {
    const prior = readRunnerdDurableIdentity(root) ?? readRunnerdDurableIdentity(root, true);
    if (!prior || prior.runId === input.execution.binding.runId) return;
  }
  await restoreDurableHarnessForExecution(input.db, input.execution, root);
  const identity = readRunnerdDurableIdentity(root);
  const reference = identity ?? readRunnerdDurableIdentity(root, true);
  if (!reference) {
    if (existsSync(resolve(root, "control-plane", "control-plane-state.json"))) return;
    if (!await restoreNativeControllerProjections(input.db, input.execution, root)) return;
  } else {
    if (!durableIdentityMatchesSession(reference, input.execution)) return;
    if (identity?.runId === input.execution.binding.runId) return;
    const referenceBytes = readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
    if (reference.runId === input.execution.binding.runId) {
      const checkpoint = await loadNativeRunnerCheckpoint(input.db, input.execution.binding);
      if (!checkpoint) throw new Error("native_runner_checkpoint_missing");
      const scratch = mkdtempSync(join(tmpdir(), "paperclip-current-controller-"));
      try {
        checkpoint.restoreSessionDirectory(scratch);
        const saved = readRunnerdDurableIdentity(scratch);
        if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
          .some(key => saved?.[key] !== reference[key])) throw new Error("native_runner_checkpoint_binding_mismatch");
        if (readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
          throw new Error("native_runner_checkpoint_projection_held:journal_changed");
        }
        checkpoint.restoreSessionDirectory(root);
      } finally { rmSync(scratch, { recursive: true, force: true }); }
      return;
    }
    const recovered = await resolveNativeControllerRecovery(input.db, {
      ...input.execution.binding, currentRunId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
    });
    if (recovered.kind === "recoverable") {
      await refreshFinishedPerTurnRunnerdProjection(input, root, reference, recovered.checkpoint.runId, !identity, referenceBytes);
    } else {
      if (recovered.kind === "waiting_for_owner") throw new NativeControllerRecoveryWaitingError(recovered.deadline);
      if (recovered.kind !== "unsupported" && recovered.kind !== "no_prior_execution") {
        throw new Error(`native_controller_recovery_${recovered.kind}:${"reason" in recovered ? recovered.reason : "prior_reference"}`);
      }
      const restored = await restoreNativeRunnerCheckpoint(input.db,
        { companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId, runId: reference.runId },
        root, nativeSessionKey(input.execution));
      if (!restored && !identity) throw new Error("native_runner_checkpoint_missing");
    }
  }
  await restoreRemoteSuspendedRunnerCheckpoint(input, root);
}

async function refreshFinishedPerTurnRunnerdProjection(
  input: Parameters<typeof restorePerTurnRunnerdController>[0], root: string, reference: RunnerdDurableIdentity, sourceRunId: string, external: boolean, referenceBytes: string,
): Promise<void> {
  const refuse = (reason: string): never => { throw new Error(`native_runner_checkpoint_projection_held:${reason}`); };
  await input.db.transaction(async tx => {
    await lockSourceRecoveryCoordinators(tx, input.execution.binding.companyId,
      [reference.runId, sourceRunId, input.execution.binding.runId]);
    const recovered = await resolveNativeControllerRecovery(tx as unknown as Db, {
      ...input.execution.binding, currentRunId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
    });
    if (recovered.kind !== "recoverable" || recovered.checkpoint.runId !== sourceRunId) return refuse("source_changed");
    const scratch = mkdtempSync(join(tmpdir(), "paperclip-controller-projection-"));
    const sourceRoot = resolve(scratch, "source"), oldRoot = resolve(scratch, "prior");
    try {
      recovered.checkpoint.restoreSessionDirectory(sourceRoot);
      const sourceIdentity = readRunnerdDurableIdentity(sourceRoot);
      if (!durableIdentityMatchesSession(sourceIdentity, input.execution) || sourceIdentity.runId !== sourceRunId) return refuse("source_identity");
      const statePath = resolve(root, "control-plane", "control-plane-state.json");
      const sourceBytes = readBoundedNativeFile(resolve(sourceRoot, "control-plane", "control-plane-state.json"),
        NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      const originalBytes = readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      if (originalBytes !== referenceBytes) return refuse("journal_changed");
      if (!external && sourceRunId === reference.runId && originalBytes === sourceBytes) return;
      let projectedControlBytes: string | undefined;
      if (external) {
        const marker = record(JSON.parse(originalBytes));
        if (marker.schema !== "paperclip.runner.external-control-plane-state.v1" ||
          ["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
            .some(key => record(marker.identity)[key] !== reference[key])) return refuse("prior_identity");
        if (sourceRunId === reference.runId) {
          if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
            .some(key => sourceIdentity[key] !== reference[key])) return refuse("prior_identity");
          if (readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
            return refuse("journal_changed");
          }
          recovered.checkpoint.restoreSessionDirectory(root);
          return;
        }
        const previous = await loadNativeRunnerCheckpoint(tx as unknown as Db, { ...input.execution.binding, runId: reference.runId });
        if (!previous) return refuse("prior_checkpoint_missing");
        previous.restoreSessionDirectory(oldRoot);
        const previousIdentity = readRunnerdDurableIdentity(oldRoot);
        if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
          .some(key => previousIdentity?.[key] !== reference[key])) return refuse("prior_identity");
        projectedControlBytes = readBoundedNativeFile(resolve(oldRoot, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      }
      const oldProof = await inspectFinishedPerTurnRunnerdOwner({ ...input, db: tx as unknown as Db, root, identity: reference, projectedControlBytes });
      if (!oldProof.finished) return refuse(oldProof.refused);
      const sourceProof = await inspectFinishedPerTurnRunnerdOwner({ ...input, db: tx as unknown as Db, root: sourceRoot, identity: sourceIdentity });
      if (!sourceProof.finished) return refuse(`source_${sourceProof.refused}`);
      if (reference.runId !== sourceRunId && oldProof.run.createdAt >= sourceProof.run.createdAt) return refuse("source_not_newer");
      for (const run of [oldProof.run, sourceProof.run]) {
        let previous: NativeExecutionInput;
        try { previous = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput); }
        catch { return refuse("source_scope"); }
        if (previous.binding.runId !== run.id || nativeSessionScopeKey(previous) !== nativeSessionScopeKey(input.execution)) {
          return refuse("source_scope");
        }
      }
      const sourceChanged = await sourceProof.recheck(), oldChanged = await oldProof.recheck();
      if (sourceChanged || oldChanged) return refuse(sourceChanged ?? oldChanged!);
      if (readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
        return refuse("journal_changed");
      }
      const archiveParent = resolve(root, "continuity-breaks");
      mkdirSync(archiveParent, { recursive: true, mode: 0o700 });
      if (!isSafeNativeStateDirectory(archiveParent)) return refuse("archive_unsafe");
      const archivedAt = Date.now(), archiveRoot = resolve(archiveParent, `${archivedAt}-${randomUUID()}`);
      mkdirSync(archiveRoot, { mode: 0o700 });
      renameSync(resolve(root, "control-plane"), resolve(archiveRoot, "control-plane"));
      recovered.checkpoint.restoreSessionDirectory(root);
      noteNativeRunnerEvidence(archivedAt);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

/** The controller checkpoint and Runner lifecycle have separate authorities.
 * Rehydrate a missing suspension receipt before choosing live warm adoption.
 * Exported for the provider-boundary regression only. */
export async function restoreRemoteSuspendedRunnerCheckpoint(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}, root: string): Promise<void> {
  const target = input.runnerExecutionTarget;
  const prior = readRunnerdDurableIdentity(root);
  // PRP and lifecycle evidence have different owners. A failed remote read can
  // leave a valid PRP projection, so its presence must not suppress this retry.
  // Never overwrite contradictory local Runner evidence with a remote receipt.
  if (target?.kind !== "remote" || target.transport !== "sandbox" || target.sandboxLeaseAcquisition?.outcome !== "resumed"
    || !durableIdentityMatchesSession(prior, input.execution) || prior.runId === input.execution.binding.runId
    || runnerdAuthorityLifecycle(root, prior) !== "absent") return;
  let state: Record<string, unknown>;
  // A Runner left in an abandoned allocation is never adopted live: the new
  // execution restored the last save into its own root of the same sandbox.
  let movedAllocation = false;
  if (target.runnerTask) {
    // The admitted task owner binds this read to the surviving physical task;
    // its suspended identity still belongs to the previous business turn.
    const result = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "read_state", identity: prior }));
    if (result.kind !== "state") throw new Error("Plugin Runner checkpoint unavailable");
    state = result.state;
  } else {
    if (!target.runner) throw new Error("native_controller_recovery_dependency_unavailable:runner_state_reader");
    // The retained Runner wrote under its own lease's directory, which differs
    // from this target when the workspace moved within the same sandbox.
    const retained = await assertNativeRetainedSandboxBinding(input.db, { ...input.execution.binding, runId: prior.runId, target });
    movedAllocation = retained.remoteCwd !== target.remoteCwd;
    state = await readRemoteRunnerState({ runner: target.runner,
      stateDirectory: remoteRunnerStateDirectory(retained.remoteCwd, nativeSessionKey(input.execution)) });
  }
  await reconcileControllerJournalWithRunner({ ...controllerProjectionInput(input, { runId: prior.runId, issueId: input.execution.binding.issueId }), runnerState: state });
  // A running warm source keeps the existing live-adoption identity, idle,
  // controller-fencing and physical-process checks. Only suspension is cached.
  if (!movedAllocation && input.execution.session.lifecyclePolicy.mode === "warm" && state.lifecycle !== "suspended") return;
  if (state.lifecycle !== "suspended" || !Array.isArray(state.outbox) || state.outbox.length !== 0
    || (state.pendingTerminalDelivery != null && !isUndeliveredSuspendReceipt(state, root))
    || state.pendingProviderCleanup != null || state.warmTransition != null) {
    throw new Error("native_controller_recovery_missing_evidence:runner_not_settled");
  }
  savePluginRunnerCheckpoint(root, state, prior);
}

/** The Runner saves `suspended` and a terminal fence for its suspend result
 * before it sends that result. When a restart stops the controller first, the
 * fence stays: the suspension finished, and only its acknowledgement is
 * missing. A later authorized Runner process reconciles that receipt, so it
 * does not hold the suspended state. Any other fence (a turn's terminal, a
 * provider cleanup, unsent events), or a journal that lacks the command,
 * names it differently or holds a later command still refuses. */
function isUndeliveredSuspendReceipt(state: Record<string, unknown>, root: string): boolean {
  const pending = record(state.pendingTerminalDelivery);
  if (pending.commandType !== "runner.suspend" || pending.lifecycle !== "suspended"
    || typeof pending.commandId !== "string" || !pending.commandId
    || !Number.isSafeInteger(pending.controllerSeq) || Number(pending.controllerSeq) <= 0
    || pending.controllerSeq !== state.lastControllerCommandSeq) return false;
  try {
    const control = record(JSON.parse(readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8")));
    const commands = Array.isArray(control.commands) ? control.commands.map(record) : [];
    const matching = commands.filter(command => command.commandId === pending.commandId);
    // The suspend must be journaled exactly once and be the controller's last command.
    return matching.length === 1 && matching[0]!.type === "runner.suspend"
      && matching[0]!.controllerSeq === pending.controllerSeq
      && commands.every(command => !(Number(command.controllerSeq) > Number(pending.controllerSeq)));
  } catch {
    return false;
  }
}

function controllerProjectionInput(input: { db: Db; execution: NativeExecutionInput }, owner: { runId: string; issueId: string }) {
  const root = scopedRunnerdStateRoot(input.execution);
  const statePath = resolve(root, "control-plane", "control-plane-state.json");
  return {
    db: input.db, root, normalizedSessionId: nativeSessionKey(input.execution),
    binding: { companyId: input.execution.binding.companyId, issueId: owner.issueId, runId: owner.runId },
    readControlState: () => existsSync(statePath)
      ? readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8")
      : null,
  };
}

/** Materialize opaque controller state before ordinary warm admission reads it.
 * A retained owner or server checkpoint identifies the last completed run;
 * the original external marker can precede several in-process warm turns. */
async function restoreWarmRunnerdController(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  restartRecovery?: NativeRestartRecoveryClaim;
}): Promise<void> {
  if (input.restartRecovery || input.runnerExecutionTarget?.kind !== "remote" ||
      input.execution.session.lifecyclePolicy.mode !== "warm") return;
  const root = scopedRunnerdStateRoot(input.execution);
  await restoreDurableHarnessForExecution(input.db, input.execution, root);
  const identity = readRunnerdDurableIdentity(root);
  const reference = identity ?? readRunnerdDurableIdentity(root, true);
  if (!idleWarmNativeSessionOwnerRunId(input) && (!reference || !existsSync(nativeSessionCheckpointPath(input.execution)))) {
    if (await restoreNativeControllerProjections(input.db, input.execution, root)) {
      await restoreRemoteSuspendedRunnerCheckpoint(input, root);
      return;
    }
  }
  if (!durableIdentityMatchesSession(reference, input.execution)) return;
  const retainedRunId = idleWarmNativeSessionOwnerRunId(input);
  let runId = retainedRunId ?? reference.runId;
  let issueId = retainedRunId ? warmNativeSessions.get(nativeSessionScopeKey(input.execution))!.issueId
    : input.execution.binding.issueId;
  if (!retainedRunId) {
    const saved = nativeSessionCheckpointPath(input.execution);
    if (existsSync(saved)) {
      const envelope = record(JSON.parse(readBoundedNativeFile(saved,
        NATIVE_WARM_CHECKPOINT_MAX_BYTES, "native_session_supervisor_checkpoint_too_large").toString("utf8")));
      const prior = record(record(envelope.snapshot).identity);
      if (envelope.schema !== "paperclip.native-session-supervisor.v1" ||
          prior.companyId !== input.execution.binding.companyId || prior.agentId !== input.execution.binding.agentId ||
          prior.sessionId !== nativeSessionKey(input.execution) || typeof prior.runId !== "string" || !prior.runId ||
          typeof prior.issueId !== "string" || !prior.issueId) throw new Error("native_session_supervisor_checkpoint_mismatch");
      runId = prior.runId;
      issueId = prior.issueId;
    }
  }
  // A prior admission can leave a full projection before later commits under
  // the same run ID. Without a retained owner, refresh it from its canonical
  // checkpoint; current-run state still belongs to the active controller.
  if (identity?.runId !== runId || (!retainedRunId && runId !== input.execution.binding.runId)) {
    const restored = await restoreNativeRunnerCheckpoint(input.db,
      { companyId: input.execution.binding.companyId, issueId, runId }, root, nativeSessionKey(input.execution));
    // A legacy file-backed root still follows its existing prior-owner checks.
    if (!restored && !identity) throw new Error("native_runner_checkpoint_missing");
  }
  if (!retainedRunId) await restoreRemoteSuspendedRunnerCheckpoint(input, root);
}

async function restoreNativeControllerProjections(db: Db, execution: NativeExecutionInput, root: string): Promise<boolean> {
  const recovered = await resolveNativeControllerRecovery(db, {
    ...execution.binding, currentRunId: execution.binding.runId, normalizedSessionId: nativeSessionKey(execution),
  });
  if (recovered.kind === "no_prior_execution") return false;
  if (recovered.kind === "waiting_for_owner") {
    throw new NativeControllerRecoveryWaitingError(recovered.deadline);
  }
  if (recovered.kind !== "recoverable") throw new Error(`native_controller_recovery_${recovered.kind}:${recovered.reason}`, { cause: recovered.cause });
  recovered.checkpoint.restoreSessionDirectory(root);
  if (execution.session.lifecyclePolicy.mode === "warm") {
    persistWarmNativeCheckpoint(execution, recovered.metadata.configDigest, recovered.snapshot,
      recovered.metadata.processConfigDigest ?? undefined);
  }
  return true;
}

function nativeHarnessEnvironmentFingerprint(
  execution: NativeExecutionInput,
): string {
  return `sha256:${createHash("sha256")
    .update(
      canonicalJson({
        companyId: execution.binding.companyId,
        ...(execution.binding.agentKeyId ? { agentKeyId: execution.binding.agentKeyId } : {}),
        agentId: execution.binding.agentId,
        issueId: execution.binding.issueId,
        normalizedSessionId: nativeSessionKey(execution),
        workspace: {
          cwd: execution.workspace.cwd,
          repoUrl: execution.workspace.repoUrl,
          repoRef: execution.workspace.repoRef,
          branchName: execution.workspace.branchName,
        },
        provider: execution.provider,
        driverKind: execution.session.driverKind,
      }),
    )
    .digest("hex")}`;
}

type NativeProviderKind = NativeExecutionInput["provider"]["kind"];
type NativeDriverKind = NativeExecutionInput["session"]["driverKind"];

export interface NativeHarnessPersistenceDirectory {
  name: "runner" | "codex-home" | "opencode" | "acpx";
  location: "runner" | "filesystem";
  excludeEntries: readonly string[];
}

export interface NativeHarnessPersistenceProfile {
  providerKind: NativeProviderKind;
  driverKind: NativeDriverKind;
  directories: readonly NativeHarnessPersistenceDirectory[];
}

export interface NativeHarnessBackupManifest {
  schema: "paperclip.native-harness-backup.v1";
  normalizedSessionId: string;
  runnerInstanceId: string;
  providerKind: NativeProviderKind;
  driverKind: NativeDriverKind;
  providerSessionIdentity: unknown;
  sourceProviderLeaseId: string;
  environmentFingerprint: string;
  runnerContractVersion: number;
  directories: Array<{
    name: string;
    sha256: string;
    bytes: number;
  }>;
  completedAt: string;
  providerArtifacts?: NativeProviderArtifactReceipt;
}

export function resolveNativeHarnessPersistenceProfile(
  execution: NativeExecutionInput,
): NativeHarnessPersistenceProfile {
  const providerDirectory: NativeHarnessPersistenceDirectory | null =
    execution.provider.kind === "codex"
      ? ("homeMode" in execution && execution.homeMode === "preconfigured" ? null : {
          name: "codex-home",
          location: "filesystem",
          // Codex session history lives below this home, but these files are
          // launch-time material: auth.json is copied from the configured
          // credential source and config.toml can contain the native MCP
          // bearer token. Re-materialize both for a replacement sandbox
          // instead of putting credentials into the disaster-recovery copy.
          excludeEntries: CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES,
        })
      : execution.provider.kind === "opencode"
        ? {
            name: "opencode",
            location: "filesystem",
            excludeEntries: OPENCODE_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES.map(
              (entry) =>
                `${opencodeRuntimeSessionDirectoryName(nativeSessionKey(execution))}/${entry}`,
            ),
          }
        : execution.provider.kind === "acpx"
          ? {
              name: "acpx",
              location: "filesystem",
              // ACPX stores each provider beneath a stable session directory.
              // Codex creates process-local executable aliases in tmp/arg0;
              // they may point outside the runtime tree and are neither safe
              // nor necessary to restore. Credentials and launch-time config
              // are also re-materialized in the replacement sandbox. Grok
              // diagnostics can contain auth fields and are not session state.
              excludeEntries: [
                ...ACPX_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES.map((entry) =>
                  `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/${entry}`),
                ...(execution.provider.agent === "grok"
                  ? ["auth.json", "auth-refresh.json", "auth-refresh.json.tmp", "config.toml", "logs"].map((entry) =>
                    `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/grok-home/${entry}`)
                  : execution.provider.agent === "antigravity"
                  ? ["acp_token.json", "auth-refresh.json", "auth-refresh.json.tmp", "logs"].map((entry) =>
                    `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/antigravity-home/antigravity-acp/${entry}`)
                  : execution.provider.agent === "codex"
                  ? CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES.map(
                      (entry) =>
                        `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/codex-home/${entry}`,
                    )
                  : []),
              ],
            }
          : null;
  return {
    providerKind: execution.provider.kind,
    driverKind: execution.session.driverKind,
    directories: [
      { name: "runner", location: "runner", excludeEntries: [] },
      ...(providerDirectory ? [providerDirectory] : []),
    ],
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function runnerProviderStateFilename(execution: NativeExecutionInput): string {
  switch (execution.provider.kind) {
    case "muse": return "muse-provider-state.json";
    case "grok_bot":
    case "openai_dot":
      return "dot-provider-state.json";
    case "cursor_cloud":
    case "codex":
    case "opencode":
      return "codex-provider-state.json";
    case "acpx":
      return "acpx-provider-state.json";
    case "claude_managed":
    case "aws_agentcore":
      return "managed-provider-state.json";
  }
}

/**
 * The v2 runner owns PRP identity/lifecycle in runner-state.json and keeps
 * provider recovery identity in a sibling provider state file. Never infer a
 * resumable provider from the outer PRP journal alone.
 */
export function providerSessionIdentityFromDurableProviderState(input: {
  execution: NativeExecutionInput;
  providerState: unknown;
}): Record<string, unknown> {
  const state = record(input.providerState);
  const expectedSessionId = nativeSessionKey(input.execution);
  const nonEmptyString = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const sha256 = (value: unknown): value is string =>
    typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
  const emptyIdentity = () => ({
    providerSessionId: null,
    providerBackendSessionId: null,
    providerSessionIdentity: null,
  });
  switch (input.execution.provider.kind) {
    case "muse":
    case "grok_bot":
    case "openai_dot":
      // External checkpoints recover the bridge only; there is no native provider thread.
      return emptyIdentity();
    case "acpx": {
      const descriptor = record(state.descriptor);
      const identity = record(state.identity);
      const expectedModel = input.execution.provider.model;
      const requiredIdentityFields = [
        "kind",
        "normalizedSessionId",
        "acpxRecordId",
        "backendSessionId",
        "agentSessionId",
        "profileDigest",
        "workspaceDigest",
        "requestedModel",
        "effectiveModel",
      ] as const;
      if (
        state.schema !== ACPX_PROVIDER_STATE_SCHEMA ||
        state.lifecycle !== "suspended" ||
        state.providerExitUnconfirmed !== false ||
        state.activeTurnId !== null ||
        descriptor.kind !== "acpx" ||
        descriptor.provider !== "acpx" ||
        descriptor.driver !== "acpx_runtime" ||
        descriptor.agent !== input.execution.provider.agent ||
        descriptor.model !== expectedModel ||
        descriptor.normalizedSessionId !== expectedSessionId ||
        identity.kind !== "acpx" ||
        identity.normalizedSessionId !== expectedSessionId ||
        requiredIdentityFields.some(
          (field) => !nonEmptyString(identity[field]),
        ) ||
        !sha256(identity.profileDigest) ||
        !sha256(identity.workspaceDigest) ||
        identity.profileDigest !== descriptor.commandDigest ||
        identity.requestedModel !== expectedModel ||
        identity.effectiveModel !== expectedModel ||
        identity.permissionMode !== input.execution.provider.permissionMode ||
        !acpxRecoveryModeMatches(input.execution.provider, descriptor.mode, identity.mode) ||
        !acpxRecoveryPiThinkingMatches(input.execution.provider, descriptor.piThinkingLevel, identity.piThinkingLevel) ||
        !acpxRecoveryClaudeEffortMatches(input.execution.provider, descriptor.claudeEffort, identity.claudeEffort) ||
        !acpxRecoveryGrokEffortMatches(input.execution.provider, descriptor.grokEffort, identity.grokEffort) ||
        !acpxRecoveryGrokWebSearchMatches(input.execution.provider, descriptor.grokDisableWebSearch, identity.grokDisableWebSearch) ||
        !["approve-all", "approve-paperclip", "approve-reads", "deny-all"].includes(
          String(identity.permissionMode),
        ) ||
        !Array.isArray(identity.providerLifetimeFenceCandidates) ||
        identity.providerLifetimeFenceCandidates.length !== 3 ||
        new Set(identity.providerLifetimeFenceCandidates).size !== 3 ||
        identity.providerLifetimeFenceCandidates.some(
          (port) =>
            !Number.isInteger(port) ||
            Number(port) < 49_152 ||
            Number(port) > 65_535,
        )
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: identity.acpxRecordId ?? null,
        providerBackendSessionId: identity.backendSessionId ?? null,
        providerSessionIdentity: structuredClone(identity),
      };
    }
    case "cursor_cloud":
    case "codex":
    case "opencode": {
      const config = record(state.config);
      const expectedDriver =
        input.execution.provider.kind === "cursor_cloud" ? "cursor_cloud_api" : input.execution.provider.kind === "codex"
          ? "codex_app_server"
          : "opencode_server";
      if (
        state.schema !== CODEX_PROVIDER_STATE_SCHEMA ||
        !["prepared", "session_open", "provider_exited"].includes(
          String(state.lifecycle),
        ) ||
        !nonEmptyString(state.threadId) ||
        (state.providerSessionId !== null &&
          state.providerSessionId !== undefined &&
          !nonEmptyString(state.providerSessionId)) ||
        state.activeProviderTurnId !== null ||
        state.ambiguousTurnStartPending === true ||
        config.provider !== input.execution.provider.kind ||
        config.driver !== expectedDriver
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: state.threadId ?? null,
        providerBackendSessionId: state.providerSessionId ?? null,
        providerSessionIdentity: null,
      };
    }
    case "claude_managed":
    case "aws_agentcore": {
      const descriptor = record(state.descriptor);
      if (
        state.schema !== MANAGED_PROVIDER_STATE_SCHEMA ||
        state.lifecycle !== "suspended" ||
        state.normalizedSessionId !== expectedSessionId ||
        descriptor.kind !== input.execution.provider.kind ||
        !nonEmptyString(state.providerSessionId) ||
        state.activeTurnId !== null
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: state.providerSessionId ?? null,
        providerBackendSessionId: state.providerSessionId ?? null,
        providerSessionIdentity: null,
      };
    }
  }
}

function providerSessionIdentityIsPresent(value: unknown): boolean {
  const identity = record(value);
  return (
    (identity.providerSessionId !== null &&
      identity.providerSessionId !== undefined) ||
    (identity.providerBackendSessionId !== null &&
      identity.providerBackendSessionId !== undefined) ||
    (identity.providerSessionIdentity !== null &&
      identity.providerSessionIdentity !== undefined)
  );
}

/**
 * The provider session a suspended Runner resumes in place. A turn start
 * whose outcome a transport timeout or a process loss hid leaves the session
 * open with `ambiguousTurnStartPending`. That is turn state, not session
 * identity: the restored Runner settles it from the provider's own history
 * (Codex thread turns, OpenCode stored messages) and starts the turn once, or
 * fails closed when the provider may have run it. Refusing the identity here
 * made that proof unreachable, so every same-run resume failed.
 */
export function remoteResumeProviderSessionIdentity(input: {
  execution: NativeExecutionInput;
  providerState: unknown;
}): Record<string, unknown> {
  const identity = providerSessionIdentityFromDurableProviderState(input);
  const state = record(input.providerState);
  if (providerSessionIdentityIsPresent(identity) || state.ambiguousTurnStartPending !== true
    || !["codex", "opencode"].includes(input.execution.provider.kind)) return identity;
  // Every other condition of a resumable session still applies.
  return providerSessionIdentityFromDurableProviderState({
    execution: input.execution,
    providerState: { ...state, ambiguousTurnStartPending: false },
  });
}

export function remoteProviderStateNeverOpened(execution: NativeExecutionInput, providerState: unknown): boolean {
  const state = record(providerState);
  if (state.lifecycle !== "prepared") return false;
  switch (execution.provider.kind) {
    case "acpx":
      return state.schema === ACPX_PROVIDER_STATE_SCHEMA && (state.identity ?? null) === null
        && (state.activeTurnId ?? null) === null && (state.providerExitUnconfirmed ?? false) === false;
    case "cursor_cloud":
    case "codex":
    case "opencode":
      return state.schema === CODEX_PROVIDER_STATE_SCHEMA && (state.threadId ?? null) === null
        && (state.providerSessionId ?? null) === null && (state.activeProviderTurnId ?? null) === null
        && state.ambiguousTurnStartPending !== true;
    default:
      return false;
  }
}

/** Closed diagnostic categories; durable state may contain private provider data. */
export function durableProviderCheckpointFailureReason(execution: NativeExecutionInput, providerState: unknown): string {
  if (execution.provider.kind !== "acpx") return "identity_binding";
  const state = record(providerState);
  if (state.schema !== ACPX_PROVIDER_STATE_SCHEMA) return "state_schema";
  if (state.lifecycle !== "suspended") return "provider_not_suspended";
  if (state.providerExitUnconfirmed !== false) return "provider_exit_unconfirmed";
  if (state.activeTurnId !== null) return "provider_turn_unsettled";
  if (!acpxRecoveryModeMatches(execution.provider, record(state.descriptor).mode, record(state.identity).mode)) return "mode_binding";
  return "identity_binding";
}

// Recovery consumes observed identities; it must never apply the fresh-config
// default to a missing persisted mode. Provider capability checks belong to admission.
function acpxRecoveryModeMatches(
  provider: NativeExecutionInput["provider"],
  ...observedModes: unknown[]
): boolean {
  const expected = record(provider).mode;
  return (expected === undefined || isProviderMode(expected))
    && observedModes.every(mode => mode === expected);
}

function acpxRecoveryClaudeEffortMatches(provider: unknown, projected: unknown, observed: unknown): boolean {
  const config = record(provider);
  const expected = config.claudeEffort;
  if (config.kind !== "acpx" || config.agent !== "claude") return expected === undefined && projected === undefined && observed === undefined;
  return expected === projected && expected === observed && (expected === undefined || ["low", "medium", "high", "xhigh", "max"].includes(String(expected)));
}

function acpxRecoveryGrokEffortMatches(provider: unknown, projected: unknown, observed: unknown): boolean {
  const config = record(provider);
  const expected = config.grokEffort;
  if (config.kind !== "acpx" || config.agent !== "grok") return expected === undefined && projected === undefined && observed === undefined;
  return expected === projected && expected === observed && (expected === undefined || ["minimal", "low", "medium", "high", "xhigh"].includes(String(expected)));
}

function acpxRecoveryGrokWebSearchMatches(provider: unknown, ...observed: unknown[]): boolean {
  const config = record(provider), expected = config.grokDisableWebSearch;
  return (expected === undefined || (config.kind === "acpx" && config.agent === "grok" && typeof expected === "boolean"))
    && observed.every(value => value === expected);
}

function acpxRecoveryPiThinkingMatches(provider: NativeExecutionInput["provider"], ...observed: unknown[]): boolean {
  const expected = record(provider).piThinkingLevel;
  if (provider.kind === "acpx" && provider.agent === "pi") return ["off", "low", "high", "max"].includes(String(expected)) && observed.every(value => value === expected);
  return expected === undefined && observed.every(value => value === undefined);
}

export function providerSessionIdentityTransitionIsAllowed(input: {
  execution: NativeExecutionInput;
  previous: unknown;
  current: unknown;
}): boolean {
  if (input.execution.provider.kind === "acpx" && !acpxRecoveryModeMatches(
    input.execution.provider,
    record(record(input.previous).providerSessionIdentity).mode,
    record(record(input.current).providerSessionIdentity).mode,
  )) return false;
  if (!acpxRecoveryPiThinkingMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).piThinkingLevel, record(record(input.current).providerSessionIdentity).piThinkingLevel)) return false;
  if (!acpxRecoveryClaudeEffortMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).claudeEffort, record(record(input.current).providerSessionIdentity).claudeEffort)) return false;
  if (!acpxRecoveryGrokEffortMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).grokEffort, record(record(input.current).providerSessionIdentity).grokEffort)) return false;
  if (!acpxRecoveryGrokWebSearchMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).grokDisableWebSearch, record(record(input.current).providerSessionIdentity).grokDisableWebSearch)) return false;
  if (canonicalJson(input.previous) === canonicalJson(input.current)) {
    return true;
  }
  if (
    input.execution.provider.kind !== "acpx" ||
    input.execution.interactionResponses.length === 0
  ) {
    return false;
  }

  const previousOuter = record(input.previous);
  const currentOuter = record(input.current);
  const previous = record(previousOuter.providerSessionIdentity);
  const current = record(currentOuter.providerSessionIdentity);
  if (previous.kind !== "acpx" || current.kind !== "acpx") return false;

  const stableFields = [
    "normalizedSessionId",
    "profileDigest",
    "workspaceDigest",
    "requestedModel",
    "effectiveModel",
    "permissionMode",
  ] as const;
  if (
    current.normalizedSessionId !== nativeSessionKey(input.execution) ||
    stableFields.some(
      (field) =>
        typeof previous[field] !== "string" ||
        previous[field] !== current[field],
    )
  ) {
    return false;
  }

  return (
    typeof previous.acpxRecordId === "string" &&
    typeof previous.backendSessionId === "string" &&
    typeof previous.agentSessionId === "string" &&
    typeof current.acpxRecordId === "string" &&
    typeof current.backendSessionId === "string" &&
    typeof current.agentSessionId === "string" &&
    previousOuter.providerSessionId === previous.acpxRecordId &&
    previousOuter.providerBackendSessionId === previous.backendSessionId &&
    currentOuter.providerSessionId === current.acpxRecordId &&
    currentOuter.providerBackendSessionId === current.backendSessionId
  );
}

function digestBackupDirectory(directory: string): {
  sha256: string;
  bytes: number;
} {
  const hash = createHash("sha256");
  let bytes = 0;
  const visit = (current: string, relative: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    if (entries.length === 0) hash.update(`directory:${relative}\0`);
    for (const entry of entries) {
      const entryPath = resolve(current, entry.name);
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const stats = lstatSync(entryPath);
      if (entry.isDirectory()) {
        hash.update(`directory:${entryRelative}:${stats.mode & 0o777}\0`);
        visit(entryPath, entryRelative);
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink:${entryRelative}:${readlinkSync(entryPath)}\0`);
      } else if (entry.isFile()) {
        const contents = readFileSync(entryPath);
        bytes += contents.byteLength;
        hash.update(
          `file:${entryRelative}:${stats.mode & 0o777}:${contents.byteLength}\0`,
        );
        hash.update(contents);
      } else {
        throw new Error(
          `runner_harness_backup_unsupported_entry:${entryRelative}`,
        );
      }
    }
  };
  visit(directory, "");
  return { sha256: `sha256:${hash.digest("hex")}`, bytes };
}

// `digestBackupDirectory` for run paths: the same digest, streamed. A harness
// backup can hold large provider databases, and hashing it synchronously
// blocked every lease renewal for the whole read.
async function digestBackupDirectoryStreamed(directory: string): Promise<{
  sha256: string;
  bytes: number;
}> {
  let hash = createHash("sha256");
  let bytes = 0;
  const visit = async (current: string, relative: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    if (entries.length === 0) hash.update(`directory:${relative}\0`);
    for (const entry of entries) {
      const entryPath = resolve(current, entry.name);
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const stats = await lstat(entryPath);
      if (entry.isDirectory()) {
        hash.update(`directory:${entryRelative}:${stats.mode & 0o777}\0`);
        await visit(entryPath, entryRelative);
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink:${entryRelative}:${await readlink(entryPath)}\0`);
      } else if (entry.isFile()) {
        // The record names the byte count before the contents. Stream with the
        // size from lstat; if the file changed size meanwhile, hash the bytes
        // actually read, exactly as the synchronous digest would.
        const before = hash.copy();
        const header = (size: number) => `file:${entryRelative}:${stats.mode & 0o777}:${size}\0`;
        hash.update(header(stats.size));
        let fileBytes = 0;
        for await (const chunk of createReadStream(entryPath)) {
          fileBytes += (chunk as Buffer).byteLength;
          hash.update(chunk as Buffer);
        }
        if (fileBytes !== stats.size) {
          const contents = await readFile(entryPath);
          hash = before;
          hash.update(header(contents.byteLength));
          hash.update(contents);
          fileBytes = contents.byteLength;
        }
        bytes += fileBytes;
      } else {
        throw new Error(
          `runner_harness_backup_unsupported_entry:${entryRelative}`,
        );
      }
    }
  };
  await visit(directory, "");
  return { sha256: `sha256:${hash.digest("hex")}`, bytes };
}

function harnessBackupRoot(root: string): string {
  return resolve(root, "failover-backups");
}

async function restoreDurableHarnessForExecution(db: Db, execution: NativeExecutionInput, root: string) {
  const storage = durableNativeHarnessStorage();
  if (!storage) return;
  // Stop or lease loss during startup aborts this source, including before this
  // restore begins. Only a completed startup's signal is not reused.
  const startupSignal = nativeSessionStartups.get(execution.binding.runId)?.providerPackSourceAbort.signal;
  const completed = startupSignal?.aborted && startupSignal.reason instanceof Error
    && startupSignal.reason.message === "native_execution_startup_completed";
  const stop = completed ? undefined : startupSignal;
  await restoreDurableNativeHarnessBackup({ db, storage, companyId: execution.binding.companyId,
    scopeDigest: createHash("sha256").update(nativeSessionScopeKey(execution)).digest("hex"),
    backupRoot: harnessBackupRoot(root), signal: stop,
    downloadIdleTimeoutMs: NATIVE_HARNESS_DOWNLOAD_IDLE_TIMEOUT_MS });
}

async function recordedSessionProviderArtifacts(db: Db, execution: NativeExecutionInput,
  runId: string): Promise<NativeProviderArtifactReceipt | undefined> {
  const [run] = await db.select({ runnerProfileJson: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, execution.binding.companyId),
    eq(heartbeatRuns.agentId, execution.binding.agentId), eq(heartbeatRuns.nativeSessionId, nativeSessionKey(execution)))).limit(1);
  const receipt = run?.runnerProfileJson?.nativeProviderArtifacts as NativeProviderArtifactReceipt | undefined;
  return receipt?.schema === "paperclip.native-provider-artifacts.v1" ? receipt : undefined;
}

function harnessBackupCandidates(root: string): string[] {
  const backupRoot = harnessBackupRoot(root);
  return [resolve(backupRoot, "current"), resolve(backupRoot, "previous")];
}

type VerifiedHarnessBackup = {
  root: string;
  manifest: NativeHarnessBackupManifest;
  bytes: number;
};

export function shouldRestoreNativeHarnessBackupIntoSandbox(input: {
  acquisitionOutcome: "created" | "resumed" | "replacement" | null;
  reusableLeaseConfigured: boolean | null | undefined;
  backupAvailable: boolean;
  migratedSessionContinuation?: boolean;
  retiredSourceContinuation?: boolean;
}): boolean {
  return (
    input.acquisitionOutcome === "created" &&
    (input.reusableLeaseConfigured === false || input.migratedSessionContinuation === true
      || input.retiredSourceContinuation === true) &&
    input.backupAvailable
  );
}

function compatibleNativeHarnessBackupManifests(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): Array<{ root: string; manifest: NativeHarnessBackupManifest }> {
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const expectedNames = profile.directories
    .map((directory) => directory.name)
    .sort();
  const compatible: Array<{
    root: string;
    manifest: NativeHarnessBackupManifest;
  }> = [];
  for (const candidateRoot of harnessBackupCandidates(input.root)) {
    const manifestPath = resolve(candidateRoot, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    let manifest: NativeHarnessBackupManifest;
    try {
      manifest = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ) as NativeHarnessBackupManifest;
    } catch {
      continue;
    }
    if (
      manifest.schema !== "paperclip.native-harness-backup.v1" ||
      manifest.normalizedSessionId !== nativeSessionKey(input.execution) ||
      manifest.runnerInstanceId !== input.runnerInstanceId ||
      manifest.providerKind !== profile.providerKind ||
      manifest.driverKind !== profile.driverKind ||
      manifest.environmentFingerprint !==
        nativeHarnessEnvironmentFingerprint(input.execution) ||
      manifest.runnerContractVersion !== RUNNERD_BINARY_CONTRACT_VERSION ||
      !providerSessionIdentityIsPresent(manifest.providerSessionIdentity) ||
      !Array.isArray(manifest.directories)
    )
      continue;
    const manifestNames = manifest.directories
      .map((directory) => directory.name)
      .sort();
    if (canonicalJson(expectedNames) !== canonicalJson(manifestNames)) continue;
    compatible.push({ root: candidateRoot, manifest });
  }
  return compatible;
}

type NativeHarnessBackupManifestInput = {
  backupRoot: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
  providerSessionIdentity: unknown;
  sourceProviderLeaseId: string;
  completedAt?: string;
};

export function buildNativeHarnessBackupManifest(input: NativeHarnessBackupManifestInput): NativeHarnessBackupManifest {
  if (!providerSessionIdentityIsPresent(input.providerSessionIdentity)) {
    throw new Error("runner_harness_state_mismatch: backup_provider_identity_missing");
  }
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const directories = profile.directories.map((directory) => {
    const path = resolve(input.backupRoot, directory.name);
    if (!existsSync(path)) throw new Error("runner_harness_state_mismatch: backup_directory_missing");
    return { name: directory.name, ...digestBackupDirectory(path) };
  });
  return nativeHarnessBackupManifest(input, profile, directories);
}

/** `buildNativeHarnessBackupManifest` for run paths: the backup is hashed by streaming. */
export async function buildNativeHarnessBackupManifestStreamed(
  input: NativeHarnessBackupManifestInput,
): Promise<NativeHarnessBackupManifest> {
  if (!providerSessionIdentityIsPresent(input.providerSessionIdentity)) {
    throw new Error("runner_harness_state_mismatch: backup_provider_identity_missing");
  }
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const directories: NativeHarnessBackupManifest["directories"] = [];
  for (const directory of profile.directories) {
    const path = resolve(input.backupRoot, directory.name);
    if (!existsSync(path)) throw new Error("runner_harness_state_mismatch: backup_directory_missing");
    directories.push({ name: directory.name, ...await digestBackupDirectoryStreamed(path) });
  }
  return nativeHarnessBackupManifest(input, profile, directories);
}

function nativeHarnessBackupManifest(
  input: NativeHarnessBackupManifestInput,
  profile: ReturnType<typeof resolveNativeHarnessPersistenceProfile>,
  directories: NativeHarnessBackupManifest["directories"],
): NativeHarnessBackupManifest {
  return {
    schema: "paperclip.native-harness-backup.v1",
    normalizedSessionId: nativeSessionKey(input.execution),
    runnerInstanceId: input.runnerInstanceId,
    providerKind: profile.providerKind,
    driverKind: profile.driverKind,
    providerSessionIdentity: input.providerSessionIdentity,
    sourceProviderLeaseId: input.sourceProviderLeaseId,
    environmentFingerprint: nativeHarnessEnvironmentFingerprint(
      input.execution,
    ),
    runnerContractVersion: RUNNERD_BINARY_CONTRACT_VERSION,
    directories,
    completedAt: input.completedAt ?? new Date().toISOString(),
  };
}

/** `verifyNativeHarnessBackup` for run paths: the same checks, streamed. */
export async function verifyNativeHarnessBackupStreamed(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): Promise<VerifiedHarnessBackup | null> {
  for (const {
    root: candidateRoot,
    manifest,
  } of compatibleNativeHarnessBackupManifests(input)) {
    let bytes = 0;
    let valid = true;
    for (const declared of manifest.directories) {
      const directoryPath = resolve(candidateRoot, declared.name);
      if (!existsSync(directoryPath)) {
        valid = false;
        break;
      }
      try {
        const digest = await digestBackupDirectoryStreamed(directoryPath);
        if (
          digest.sha256 !== declared.sha256 ||
          digest.bytes !== declared.bytes
        ) {
          valid = false;
          break;
        }
        bytes += digest.bytes;
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) return { root: candidateRoot, manifest, bytes };
  }
  return null;
}

export function verifyNativeHarnessBackup(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): VerifiedHarnessBackup | null {
  for (const {
    root: candidateRoot,
    manifest,
  } of compatibleNativeHarnessBackupManifests(input)) {
    let bytes = 0;
    let valid = true;
    for (const declared of manifest.directories) {
      const directoryPath = resolve(candidateRoot, declared.name);
      if (!existsSync(directoryPath)) {
        valid = false;
        break;
      }
      try {
        const digest = digestBackupDirectory(directoryPath);
        if (
          digest.sha256 !== declared.sha256 ||
          digest.bytes !== declared.bytes
        ) {
          valid = false;
          break;
        }
        bytes += digest.bytes;
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) return { root: candidateRoot, manifest, bytes };
  }
  return null;
}

export function nativeHarnessBackupCursorConflict(input: {
  backupRoot: string;
  stateRoot: string;
  controllerState?: { schema: string; identity: { runnerInstanceId: string }; ackedSourceSeq: number };
}): string | null {
  const read = (path: string, maxBytes: number) => {
    try {
      return existsSync(path)
        ? record(JSON.parse(readBoundedNativeFile(path, maxBytes, "runner_durable_identity_too_large").toString("utf8")))
        : null;
    } catch {
      return null;
    }
  };
  const control = input.controllerState ?? read(resolve(input.stateRoot, "control-plane", "control-plane-state.json"),
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES);
  if (!control || !RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(control.schema))) return null;
  const runner = read(resolve(input.backupRoot, "runner", "runner-state.json"), NATIVE_RUNNER_STATE_MAX_BYTES);
  if (!runner) return null;
  const acked = control.ackedSourceSeq;
  const next = runner.nextSourceSeq;
  if (!Number.isSafeInteger(acked) || !Number.isSafeInteger(next) || (next as number) < 1 ||
      record(control.identity).runnerInstanceId !== runner.runnerInstanceId) return null;
  const produced = (next as number) - 1;
  return (acked as number) > produced
    ? `native_event_replay_conflict: failover backup is behind the controller cursor (backup produced ${produced}, controller acknowledged ${acked as number})`
    : null;
}

function nativeSessionCheckpointDirectory(): string {
  const directory = resolve(
    resolvePaperclipInstanceRoot(),
    "runtime",
    "paperclip-runner",
    "sessions",
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

function nativeSessionCheckpointPath(execution: NativeExecutionInput): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(nativeSessionScopeKey(execution))
      .digest("hex")}.json`,
  );
}

function legacyCompanyNativeSessionCheckpointPath(
  execution: NativeExecutionInput,
): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(legacyCompanyNativeSessionScopeKey(execution))
      .digest("hex")}.json`,
  );
}

function legacyNativeSessionCheckpointPath(
  execution: NativeExecutionInput,
): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(nativeSessionKey(execution))
      .digest("hex")}.json`,
  );
}

const RELEASED_SOURCE_KEYS = ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"] as const;

function releasedDurableIdentity(identity: Record<string, unknown> | null): DurableRecoveryIdentity | undefined {
  if (!identity || RELEASED_SOURCE_KEYS.some(key => typeof identity[key] !== "string" || !identity[key])) return undefined;
  const field = (key: typeof RELEASED_SOURCE_KEYS[number]) => identity[key] as string;
  return { runnerInstanceId: field("runnerInstanceId"), environmentLeaseId: field("environmentLeaseId"), runId: field("runId"),
    normalizedSessionId: field("normalizedSessionId"), turnId: field("turnId"), itemId: field("itemId") };
}

function releasedWarmSource(input: Parameters<typeof executePaperclipNativeSession>[0], taskId: string | null): DurableRecoveryIdentity {
  const target = input.runnerExecutionTarget;
  const source = releasedDurableIdentity(readRunnerdDurableIdentity(scopedRunnerdStateRoot(input.execution)));
  if (!source || target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask
    || taskId !== target.sandboxLeaseAcquisition?.providerLeaseId) {
    throw new Error("native_session_released_owner_scope_mismatch");
  }
  return source;
}

function writeWarmNativeEnvelope(execution: NativeExecutionInput, envelope: Record<string, unknown>): void {
  const path = nativeSessionCheckpointPath(execution);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function persistWarmNativeCheckpoint(
  execution: NativeExecutionInput,
  configDigest: string,
  snapshot: PersistedNativeSession,
  processConfigDigest?: string,
): void {
  writeWarmNativeEnvelope(execution, {
    schema: "paperclip.native-session-supervisor.v1", configDigest, processConfigDigest,
    updatedAt: new Date().toISOString(), snapshot,
  });
}

function needsCoreGitHubAccess(input: Pick<Parameters<typeof executePaperclipNativeSession>[0], "managedGitHub" | "runnerExecutionTarget">): boolean {
  const target = input.runnerExecutionTarget;
  return Boolean(input.managedGitHub && !(target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask));
}

function pluginTaskConfiguredEnvironment(environment: NodeJS.ProcessEnv | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(configuredEnvironment(environment)).flatMap(([key, value]) =>
    key !== CONFIGURED_ENVIRONMENT_KEYS && typeof value === "string" ? [[key, value]] : []));
}

function nativeProcessReuseKey(input: Parameters<typeof executePaperclipNativeSession>[0]): string | undefined {
  const environment = input.runnerEnvironment;
  if (!input.managedGitHub && environment?.PAPERCLIP_GITHUB_BROKER_TOKEN) return undefined;
  const schema = "paperclip.native-process-reuse.v2";
  const providerCredentials = PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS.flatMap(key => environment?.[key] ? [[key, environment[key]]] : []);
  return nativeSha256({
    schema,
    environment: configuredEnvironment(environment),
    providerCredentials: createHmac("sha256", `${schema}:${nativeSessionScopeKey(input.execution)}`)
      .update(canonicalNativeJson(providerCredentials)).digest("hex"),
    managedAiCredentialIdentity: input.managedAiCredentialIdentity ?? null,
    observabilityCompatibilityKey: input.observability?.compatibilityKey ?? null,
    githubAuthenticationMode: environment?.PAPERCLIP_GITHUB_AUTH_MODE ?? null,
    networkAccess: environment?.PAPERCLIP_RUNNER_NETWORK_ACCESS === "enabled",
    coreGitHubAccess: needsCoreGitHubAccess(input),
    instructionRoot: input.instructionWorkingCopy?.root ?? null,
  });
}

function canReuseNativeProcess(input: Parameters<typeof executePaperclipNativeSession>[0], processConfigDigest: unknown): boolean {
  return input.refreshTools !== true && typeof processConfigDigest === "string" && processConfigDigest === nativeProcessReuseKey(input);
}

function loadWarmNativeCheckpoint(
  execution: NativeExecutionInput,
  configDigest: string,
  executionTargetKind: "local" | "remote" = "local",
): PersistedNativeSession | null {
  const scopedPath = nativeSessionCheckpointPath(execution);
  const path = [
    scopedPath,
    legacyCompanyNativeSessionCheckpointPath(execution),
    legacyNativeSessionCheckpointPath(execution),
  ].find((candidate) => existsSync(candidate));
  if (!path) return null;
  const envelope = JSON.parse(
    readBoundedNativeFile(
      path,
      NATIVE_WARM_CHECKPOINT_MAX_BYTES,
      "native_session_supervisor_checkpoint_too_large",
    ).toString("utf8"),
  ) as {
    schema?: string;
    configDigest?: string;
    snapshot?: PersistedNativeSession;
  };
  if (
    envelope.schema !== "paperclip.native-session-supervisor.v1" ||
    !envelope.snapshot
  ) {
    throw new Error("native_session_supervisor_checkpoint_mismatch");
  }
  const persistedIdentity = record(envelope.snapshot.identity);
  if (
    persistedIdentity.sessionId !== nativeSessionKey(execution) ||
    persistedIdentity.companyId !== execution.binding.companyId ||
    persistedIdentity.agentId !== execution.binding.agentId
  ) {
    throw new Error("native_session_supervisor_checkpoint_mismatch");
  }
  // Upgrade old projectless checkpoints using their validated prior run id.
  // Every provider/model/runtime-context/permission field must still match;
  // only the old per-run workspace placeholder is normalized away.
  const legacyDigest =
    execution.binding.executionWorkspaceId === execution.binding.runId &&
    typeof persistedIdentity.runId === "string"
      ? nativeSessionConfigDigest(
          execution,
          executionTargetKind,
          persistedIdentity.runId,
        )
      : null;
  if (
    envelope.configDigest !== configDigest &&
    envelope.configDigest !== legacyDigest
  ) {
    return null;
  }
  const sameRunRecovery =
    persistedIdentity.runId === execution.binding.runId &&
    persistedIdentity.issueId === execution.binding.issueId;
  const resumed = sameRunRecovery
    ? structuredClone(envelope.snapshot)
    : {
        ...envelope.snapshot,
        identity: {
          runId: execution.binding.runId,
          sessionId: nativeSessionKey(execution),
          companyId: execution.binding.companyId,
          issueId: execution.binding.issueId,
          agentId: execution.binding.agentId,
        },
        // A warm provider can be rebound only after the previous run settled.
        // Its provider identity survives, but run-scoped turn, result, and
        // request authority must not cross into the new heartbeat run.
        semanticResult: null,
        terminal: null,
        activeTurnId: null,
        terminalTurns: [],
        pendingRuntimeRequests: [],
        dispositionOnlyRecoveryConsumed: false,
        dispositionOnlyRecoveryTurnId: null,
        governedWait: undefined,
        ...(envelope.snapshot.codexUsageBaseline
          ? { codexUsageBaseline: codexUsageBaselineForNextRun(envelope.snapshot.codexUsageBaseline) }
          : {}),
      };
  if (path !== scopedPath || envelope.configDigest !== configDigest) {
    // Upgrade the validated checkpoint atomically. When moving from a legacy
    // path, retain that file so an interrupted migration remains replayable.
    persistWarmNativeCheckpoint(execution, configDigest, resumed);
  }
  return resumed;
}

export function providerSessionReplaceableAfterStateLoss(
  checkpoint: Pick<PersistedNativeSession, "goal">,
  execution: Pick<NativeExecutionInput, "provider">,
): boolean {
  if (antigravityForcesSameSessionRecovery(execution.provider)) return false;
  return checkpoint.goal == null || checkpoint.goal.status === "complete";
}

async function releaseWarmNativeSession(
  sessionId: string,
  ownerToken: symbol,
  idleTimeoutMs: number,
  failed: boolean,
): Promise<void> {
  const entry = warmNativeSessions.get(sessionId);
  // A late completion or cleanup callback from an older execution must never
  // release a replacement that has since claimed the same logical session.
  if (!entry || entry.ownerToken !== ownerToken) return;
  entry.busy = false;
  entry.lastActivityAt = new Date().toISOString();
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  if (failed || entry.closeOnReleaseReason !== undefined) {
    const requireCleanClose = entry.closeOnReleaseReason !== undefined;
    entry.closeOnReleaseReason ??= "warm native session failed";
    entry.busy = true;
    try {
      await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
      forgetWarmNativeSession(sessionId, entry);
    } catch (error) {
      if (requireCleanClose) throw error;
    } finally { entry.busy = false; }
    return;
  }
  armWarmNativeSessionIdleTimer(sessionId, entry, warmIdleCloseDelay(idleTimeoutMs));
}

function armWarmNativeSessionIdleTimer(
  sessionId: string,
  entry: WarmNativeSession,
  idleTimeoutMs: number,
): void {
  entry.idleTimer = setTimeout(() => {
    const current = warmNativeSessions.get(sessionId);
    if (current !== entry || current.busy) return;
    if (current.preparingRunId || executingRunnerdSessionScopes.has(sessionId)) {
      // A continuation has reserved this scope and is still preparing. It
      // verifies this idle owner as the prior run's authority; suspending it
      // underneath that check makes the ready state look indeterminate.
      armWarmNativeSessionIdleTimer(sessionId, current, idleTimeoutMs);
      return;
    }
    current.busy = true;
    const released = current.released === true;
    if (!released) current.closeOnReleaseReason = "warm native session idle timeout";
    const closing = (released ? detachReleasedWarmNativeSession(current) : closeWarmNativeSession(current, current.closeOnReleaseReason!))
      .then(() => { forgetWarmNativeSession(sessionId, current); })
      .catch(error => {
        if (released) current.closeOnReleaseReason = "released Runner local detach is unconfirmed";
        if (!released && error instanceof AgentDirectoryOperationBusyError) {
          armWarmNativeSessionIdleTimer(sessionId, current, agentDirectoryBusyRetryDelayMs());
          return;
        }
        logger.warn({ runId: current.runId, issueId: current.issueId, environmentId: current.environmentId,
          providerLeaseId: current.providerLeaseId ?? null, closeFailure: describeWarmCloseFailure(error),
          closeAttempt: (current.idleCloseRetries ?? 0) + 1 },
        released ? "idle warm native session detach failed" : "idle warm native session close failed");
        if (released) return;
        return warmCloseFailureProvesOwnerGone(current, error).then(gone => {
          if (gone) {
            logger.warn({ runId: current.runId, issueId: current.issueId, environmentId: current.environmentId,
              providerLeaseId: current.providerLeaseId ?? null },
            "warm native session's Runner or sandbox is gone; released its owner");
            forgetWarmNativeSession(sessionId, current);
            return;
          }
          armWarmIdleCloseRetry(sessionId, current);
        });
      })
      .finally(() => {
        current.busy = false;
        if (closingWarmNativeSessions.get(sessionId) === closing) closingWarmNativeSessions.delete(sessionId);
        releaseIdleSessionToolAuthority(sessionId);
      });
    // Admission waits for this checkpoint like a restart sweep's close.
    closingWarmNativeSessions.set(sessionId, closing);
  }, idleTimeoutMs);
  entry.idleTimer.unref();
}

export { nativeProviderUsageLimitFromEvent };

/**
 * The run's error text. A refused /swarm carries one plain sentence for the
 * person who asked (its provider failure), so the board and the agent's error
 * reason never show the Runner's command JSON; the raw text stays in the
 * recovery history's stderr tail for diagnostics.
 */
export function nativeStartupFailureMessage(
  sourceFailureCode: string,
  originalMessage: string,
  providerFailure: { message: string } | null,
): string {
  if (sourceFailureCode === ANTIGRAVITY_SWARM_UNAVAILABLE && providerFailure?.message.trim()) return providerFailure.message.trim();
  return runFailureMessage({ errorCode: sourceFailureCode, error: originalMessage })!;
}

export function nativeSessionFailureDisposition(
  attempt: number,
  now = new Date(),
  sourceFailureCode?: ReturnType<typeof nativeSessionFailureSourceCode>,
  options: { freshBootstrap?: boolean } = {},
) {
  const permanentFailure =
    // A same-run retry would meet the same unretired owner on the same sandbox;
    // the next run starts on a fresh one instead.
    sourceFailureCode === NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE ||
    sourceFailureCode === "runner_task_admission_rejected" ||
    sourceFailureCode === "runner_ingress_access_rejected" ||
    sourceFailureCode === "native_provider_runtime_missing" ||
    sourceFailureCode === "native_provider_model_rejected" ||
    sourceFailureCode === "native_provider_approval_required" ||
    sourceFailureCode === "native_event_replay_conflict" ||
    sourceFailureCode === "runner_remote_provider_artifact_incompatible" ||
    sourceFailureCode === "runner_remote_provider_verification_unavailable" && !options.freshBootstrap ||
    sourceFailureCode === "native_provider_terminal_failed" ||
    sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE ||
    sourceFailureCode === NATIVE_PROVIDER_SIDE_EFFECT_PENDING ||
    sourceFailureCode === NATIVE_CURRENT_WAKE_COMMENTS_UNREAD ||
    sourceFailureCode === NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ ||
    sourceFailureCode === "native_session_cleanup_quarantined" ||
    sourceFailureCode === "native_adopted_runner_authentication_timeout" ||
    sourceFailureCode === "native_provider_usage_limit" ||
    sourceFailureCode === NATIVE_PROVIDER_SESSION_CLOSED ||
    sourceFailureCode === NATIVE_PROVIDER_STARTUP_REJECTED ||
    sourceFailureCode === NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER ||
    sourceFailureCode === NATIVE_SANDBOX_DISK_FULL ||
    sourceFailureCode === NATIVE_RUN_PAYLOAD_TOO_LARGE ||
    sourceFailureCode === ANTIGRAVITY_SWARM_UNAVAILABLE;
  const permissionDeclined = sourceFailureCode === "native_permission_declined";
  const exhausted = permanentFailure || permissionDeclined || attempt >= 3;
  return {
    phase: exhausted
      ? ("terminal_failure" as const)
      : ("retryable_failure" as const),
    failureCode: permanentFailure || permissionDeclined || sourceFailureCode === "native_governed_wait_settlement_pending"
      ? sourceFailureCode!
      : exhausted
        ? ("native_session_retry_exhausted" as const)
        : ("native_session_interrupted" as const),
    nextAttemptAt: exhausted ? null : new Date(now.getTime() + 30_000),
  };
}

export function nativeAdmittedProviderAttemptLimit(claim: NativeRestartRecoveryClaim | null | undefined): number {
  return claim?.kind === "reattach_remote_runner" && claim.replaceUnansweredRunner === true
    ? NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1 : NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT;
}

export function nativeUnansweredRunnerReplacementDisposition(
  disposition: ReturnType<typeof nativeSessionFailureDisposition>,
  input: { attempt: number; now: Date; adoptedRunnerUnanswered: boolean; replacing: boolean },
): ReturnType<typeof nativeSessionFailureDisposition> {
  if (!input.adoptedRunnerUnanswered || input.replacing || input.attempt !== NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT
    || disposition.failureCode !== "native_session_retry_exhausted") return disposition;
  return { phase: "retryable_failure", failureCode: "native_session_interrupted",
    nextAttemptAt: new Date(input.now.getTime() + 30_000) };
}

export function nativeSessionRecoveryProjection(input: {
  phase: "retryable_failure" | "terminal_failure";
  failureCode: string;
  agentId: string;
}) {
  const exhausted = input.phase === "terminal_failure";
  return {
    exhausted,
    issueStatus:
      exhausted &&
      input.failureCode !== NATIVE_ADOPTED_RUNNER_AUTHENTICATION_TIMEOUT
        ? ("blocked" as const)
        : null,
    recoveryOwner: exhausted
      ? { kind: "board" as const }
      : { kind: "agent" as const, agentId: input.agentId },
    recoveryActionOwnerType: exhausted
      ? ("board" as const)
      : ("agent" as const),
    recoveryActionOwnerAgentId: exhausted ? null : input.agentId,
    recoveryActionCause: input.failureCode,
    supersedeOnIdentityChange: true as const,
  };
}

/**
 * The Runner closed this run's provider session after a turn start whose prompt
 * may have reached the provider. Every later same-run `turn.start` is refused
 * the same way, and resending could duplicate the prompt, so the run stops and
 * the board offers Retry (a new run with a fresh provider session). A start the
 * Runner proved never dispatched is not classified and still retries.
 */
export const NATIVE_PROVIDER_SESSION_CLOSED = "native_provider_session_closed";
export const NATIVE_PROVIDER_SESSION_CLOSED_ACTION =
  "The provider session closed after a turn start that may have reached the provider, and this run cannot reopen it. Retry starts a new run with a fresh provider conversation and the saved task context.";
const RUNNER_PROVIDER_SESSION_CLOSED = "provider_session_closed";

export const NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER = "native_controller_journal_behind_runner";
export const NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION =
  "The saved controller journal was behind its Runner, so the Runner refused this run's commands and no provider work began. Retry starts a new run, which reconciles the journal from the saved checkpoint before it opens the session, or stops with a precise error if it cannot.";
export const NATIVE_PROVIDER_STARTUP_REJECTED = "native_provider_startup_rejected";
export const NATIVE_PROVIDER_STARTUP_REJECTED_ACTION =
  "The provider refused to start a session, so no provider work began. Read the provider message and fix its cause in the agent's environment or AI connection if needed, then Retry. Retry starts a new run with a fresh provider session.";

function deterministicProviderStartupFailure(error: unknown): boolean {
  const failure = providerFailureFromError(error);
  return failure?.phase === "startup" && (
    isProviderQuotaActionRequired({ resultJson: { providerFailure: failure } })
    || failure.retryability === "requires_action" && ["authentication", "permission", "invalid_request"].includes(failure.category)
  );
}

/** The Runner transport proved the failed runner settled and its process exited. */
export function nativeRunnerExitConfirmed(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (value.runnerExitConfirmed === true) return true;
  return nativeRunnerExitConfirmed(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => nativeRunnerExitConfirmed(item, depth + 1)));
}

function runnerExitBeforeSessionOpenMessage(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (typeof value.message === "string" && /runnerd exited (?:while waiting for session\.open|unexpectedly)/.test(value.message)) return true;
  return runnerExitBeforeSessionOpenMessage(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => runnerExitBeforeSessionOpenMessage(item, depth + 1)));
}

export function nativeRunnerExitedBeforeSessionOpen(error: unknown): boolean {
  return nativeRunnerExitConfirmed(error) && runnerExitBeforeSessionOpenMessage(error);
}

export function nativeRecoveryCommandUnanswered(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  const message = typeof value.message === "string" ? value.message : "";
  if (message.startsWith("native_session_recovery_failed:")
    && /PRP command [\w.]+ timed out|runnerd exited while waiting for [\w.]+/.test(message)
    && !/mismatch|different|identity|authority|integrity|incompatible/i.test(message)) return true;
  if (value.code === "native_provider_recovery_deadline"
    || /^native session provider recovery timed out after \d+ms$/.test(message)) return true;
  return nativeRecoveryCommandUnanswered(value.cause, depth + 1);
}

/** Same provider, category and message (numbers ignored): a retry would meet the same fault. */
export function nativeStartupFailureSignature(failure: unknown): string | null {
  const value = record(failure);
  if (value.phase !== "startup" || typeof value.message !== "string" || !value.message.trim()) return null;
  return JSON.stringify([value.provider ?? null, value.category ?? null, value.message.replace(/\d+/g, "#").trim()]);
}

/**
 * On a remote target, a definite startup rejection retries on the same run
 * only when the Runner proved its failed runner exited (so no second runner
 * can own the sandbox) and the previous attempt did not fail with the same
 * startup error. Otherwise it ends at once with Retry. A deterministic
 * rejection never reaches here: it is already NATIVE_PROVIDER_STARTUP_REJECTED.
 *
 * A rate limit or an allowance with a reported reset can end as a usage-limit
 * hold, which retries the task at the reset like a limit reported on a turn.
 * A quota with no reset is already classified as an action-required refusal.
 */
export function nativeRemoteStartupRejectionCode<Code extends string>(
  sourceFailureCode: Code,
  error: unknown,
  remoteTarget: boolean,
  previousStartupSignature?: string | null,
): Code | typeof NATIVE_PROVIDER_STARTUP_REJECTED | "native_provider_usage_limit" {
  if (!remoteTarget || sourceFailureCode !== "provider_session_open_rejected") return sourceFailureCode;
  const failure = providerFailureFromError(error);
  if (failure?.phase !== "startup") return sourceFailureCode;
  if (nativeRunnerExitConfirmed(error) && !nativeRepeatedStartupFailure(error, previousStartupSignature)) return sourceFailureCode;
  return failure.category === "rate_limit" || failure.category === "quota_exhausted"
    ? "native_provider_usage_limit" : NATIVE_PROVIDER_STARTUP_REJECTED;
}

export function nativeRepeatedStartupFailure(error: unknown, previousStartupSignature: string | null | undefined): boolean {
  const current = nativeStartupFailureSignature(providerFailureFromError(error));
  return current !== null && current === previousStartupSignature;
}

/** The startup failure signature this run's previous failed attempt recorded. The
 * execution claim clears the saved failure, but its history entry remains. */
export function nativePreviousStartupFailureSignature(recoveryHistory: unknown): string | null {
  if (!Array.isArray(recoveryHistory)) return null;
  for (let index = recoveryHistory.length - 1; index >= 0; index -= 1) {
    const entry = record(recoveryHistory[index]);
    if (entry.disposition === "retryable_failure" || entry.disposition === "terminal_failure") {
      return typeof entry.startupFailureSignature === "string" ? entry.startupFailureSignature : null;
    }
  }
  return null;
}

export function nativeRepeatedStartupFailureAction(message: string): string {
  return `Provider startup failed the same way on consecutive attempts, so automatic retries stopped: "${message.slice(0, 500)}". No provider work began. Fix the cause in the agent's environment if needed, then Retry. Retry starts a new run with a fresh provider session.`;
}

/** Reads the Runner's closed class from an authenticated turn.start failure. */
function runnerClosedTurnStartSession(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  const result = record(value.runnerCommandResult);
  if (result.commandType === "turn.start" && record(result.result).classification === RUNNER_PROVIDER_SESSION_CLOSED) {
    return true;
  }
  // The structured result can be lost when the failure is rewrapped; the
  // authenticated command failure text carries the same closed class.
  const message = error instanceof Error ? error.message : "";
  if (/\bPRP command turn\.start failed: \{.*"classification":"provider_session_closed"/.test(message)) return true;
  return runnerClosedTurnStartSession(value.cause, depth + 1);
}

async function readSavedNativeAcceptedOutcome(db: Db, binding: { runId: string; companyId: string; issueId: string }, turnId: string | null) {
  const [row] = await db.select({ resultJson: nativeRunResults.resultJson }).from(nativeRunResults).where(and(
    eq(nativeRunResults.runId, binding.runId), eq(nativeRunResults.companyId, binding.companyId),
    eq(nativeRunResults.issueId, binding.issueId), eq(nativeRunResults.schemaStatus, "accepted"),
    turnId ? eq(nativeRunResults.turnId, turnId) : isNull(nativeRunResults.turnId),
  )).limit(1);
  return readNativeAcceptedOutcome(row?.resultJson);
}

export function nativeSessionFailureSourceCode(error: unknown, runnerSandboxDiskFull = false) {
  return nativeSandboxDiskFullSourceCode(classifyNativeSessionFailure(error), error, runnerSandboxDiskFull);
}

function classifyNativeSessionFailure(
  error: unknown,
):
  | "native_permission_declined"
  | typeof NATIVE_RUN_PAYLOAD_TOO_LARGE
  | "native_provider_terminal_failed"
  | "native_governed_wait_settlement_pending"
  | typeof NATIVE_PROVIDER_STATE_INCOMPATIBLE
  | typeof NATIVE_PROVIDER_SIDE_EFFECT_PENDING
  | "native_provider_approval_required"
  | "native_provider_usage_limit"
  | typeof NATIVE_PROVIDER_SESSION_CLOSED
  | typeof NATIVE_PROVIDER_STARTUP_REJECTED
  | typeof NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER
  | "native_session_cleanup_quarantined"
  | "native_adopted_runner_authentication_timeout"
  | "runner_remote_provider_artifact_incompatible"
  | "runner_remote_provider_launch_unprepared"
  | "runner_remote_provider_verification_unavailable"
  | "provider_process_exited"
  | "provider_stdout_closed"
  | "provider_process_output_closed"
  | "provider_process_status_failed"
  | "provider_initialize_timeout"
  | "provider_initialize_protocol_error"
  | "provider_request_timeout"
  | "provider_request_protocol_error"
  | "provider_frame_too_large"
  | "provider_transport_failed"
  | "native_runner_process_exited"
  | "planning_mode_unsupported"
  | "native_event_replay_conflict"
  | "native_provider_runtime_missing"
  | "native_provider_model_rejected"
  | typeof NATIVE_CURRENT_WAKE_COMMENTS_UNREAD
  | typeof NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ
  | "provider_session_open_rejected"
  | typeof ANTIGRAVITY_SWARM_UNAVAILABLE
  | "provider_session_open_timeout"
  | "runner_task_admission_rejected"
  | "runner_ingress_access_rejected"
  | "runner_ingress_acquisition_failed"
  | "runner_ingress_startup_failed"
  | "local_runtime_api_listener_unavailable"
  | typeof NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE
  | typeof NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE
  | typeof RUNNER_REVISION_MISMATCH_CODE
  | "native_session_interrupted" {
  if (findNativePredecessorRetirementUnproven(error)) return NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE;
  if (findNativeFailedBeforeProviderTurn(error)) return NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE;
  if (isRunnerRevisionMismatch(error)) return RUNNER_REVISION_MISMATCH_CODE;
  if (error instanceof NativePermissionDeclinedError) return "native_permission_declined";
  // A saved connection its target cannot use: no provider work began, and a
  // retry would meet the same configuration.
  if (error instanceof AntigravityConnectionConfigurationError) return NATIVE_PROVIDER_STARTUP_REJECTED;
  if (error instanceof NativeGovernedWaitSettlementPendingError) return "native_governed_wait_settlement_pending";
  if (error instanceof NativeProviderStateIncompatibleError) return NATIVE_PROVIDER_STATE_INCOMPATIBLE;
  if (error instanceof NativeProviderSideEffectPendingError) return NATIVE_PROVIDER_SIDE_EFFECT_PENDING;
  if (error instanceof NativeProviderTerminalFailure) {
    if (error.providerCode === "approval_required") return "native_provider_approval_required";
    // A /swarm turn the swarm route failed by its own closed code (no result,
    // helpers timed out, a blocked escape): each automatic attempt is a full,
    // billed swarm, so the person decides whether to retry it. Interruptions
    // (a lost CLI process) keep their own code and still recover on their own.
    if (/^ANTIGRAVITY_SWARM_[A-Z_]+$/.test(error.providerCode)) return ANTIGRAVITY_SWARM_UNAVAILABLE;
    // Failed terminals retain their security meaning across the provider facade.
    // A stopped process is insufficient evidence to recover an integrity breach.
    if (
      /(?:binding_mismatch|start_mismatch|replay_conflict|digest_mismatch|invalid_semantic_result|conflicting_semantic_result|provider_event_type_invalid)/.test(
        error.providerCode,
      )
    )
      return "native_event_replay_conflict";
    // The runner marks a non-recoverable rejection of the selected model in the
    // terminal message; it needs a model choice, not a generic provider failure.
    if (!error.recoverable && /^native_provider_model_rejected:/.test(error.message))
      return "native_provider_model_rejected";
    // The event stream closed because the runner process itself exited. The
    // runner transport names that cause first in the closed-stream message; it
    // is runner loss, not a provider verdict on its session.
    if (error.providerCode === "notification_transport_failed"
      && /^Notification transport failed closed: native_runner_process_exited: /.test(error.message))
      return "native_runner_process_exited";
    return "native_provider_terminal_failed";
  }
  if (error instanceof NativeSessionProtocolIntegrityError)
    return "native_event_replay_conflict";
  if (error instanceof NativeSessionCleanupQuarantinedError)
    return "native_session_cleanup_quarantined";
  if (error instanceof NativeRunnerIngressAcquisitionError) {
    return error.failure.httpStatus === 401 || error.failure.httpStatus === 403
      ? "runner_ingress_access_rejected" : "runner_ingress_acquisition_failed";
  }
  if (runnerClosedTurnStartSession(error)) return NATIVE_PROVIDER_SESSION_CLOSED;
  const message = error instanceof Error ? error.message : String(error);
  if (/"code":"controller_sequence_mismatch"/.test(message)) return NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER;
  if (isNativeRunPayloadTooLarge(error)) return NATIVE_RUN_PAYLOAD_TOO_LARGE;
  if (/^(?:runner_ingress_unavailable: runnerd exited unexpectedly with code 1: )?runner_task_admission_rejected: (session_state_unavailable|account_binding_mismatch)$/.test(message)) {
    return "runner_task_admission_rejected";
  }
  if (/classification=runtime_package_missing\)/.test(message))
    return "native_provider_runtime_missing";
  if (/native_provider_model_rejected/i.test(message))
    return "native_provider_model_rejected";
  if (/native_adopted_runner_authentication_timeout/i.test(message)) {
    return "native_adopted_runner_authentication_timeout";
  }
  if (/runner_remote_provider_launch_unprepared/i.test(message)) {
    return "runner_remote_provider_launch_unprepared";
  }
  if (/runner_remote_provider_artifact_incompatible/i.test(message)) {
    return "runner_remote_provider_artifact_incompatible";
  }
  if (/runner_remote_provider_verification_unavailable/i.test(message)) {
    return "runner_remote_provider_verification_unavailable";
  }
  if (/provider_process_exited/i.test(message)) {
    return "provider_process_exited";
  }
  if (/provider_stdout_closed/i.test(message)) {
    return "provider_stdout_closed";
  }
  if (/provider_process_output_closed/i.test(message)) {
    return "provider_process_output_closed";
  }
  if (/provider_process_status_failed/i.test(message)) {
    return "provider_process_status_failed";
  }
  if (/provider_initialize_timeout/i.test(message)) {
    return "provider_initialize_timeout";
  }
  if (/provider_initialize_protocol_error/i.test(message)) {
    return "provider_initialize_protocol_error";
  }
  if (/provider_request_timeout/i.test(message)) {
    return "provider_request_timeout";
  }
  if (/provider_request_protocol_error/i.test(message)) {
    return "provider_request_protocol_error";
  }
  if (/provider_frame_too_large|stdout frame exceeded/i.test(message)) {
    return "provider_frame_too_large";
  }
  if (
    /provider_transport_failed|invalid JSON-RPC|provider failed/i.test(message)
  ) {
    return "provider_transport_failed";
  }
  if (/native_event_replay_conflict/i.test(message)) {
    return "native_event_replay_conflict";
  }
  if (
    /native_runner_process_exited|runnerd exited|runner process failed/i.test(
      message,
    )
  ) {
    return "native_runner_process_exited";
  }
  if (/planning_mode_unsupported/i.test(message)) {
    return "planning_mode_unsupported";
  }
  if (message.toLowerCase().includes(NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ.toLowerCase())) {
    return NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ;
  }
  if (message.toLowerCase().includes(NATIVE_CURRENT_WAKE_COMMENTS_UNREAD.toLowerCase())) {
    return NATIVE_CURRENT_WAKE_COMMENTS_UNREAD;
  }
  // A definite run.attach command rejection cannot succeed on a same-run retry:
  // the Runner already refused the saved session/profile or found unsettled
  // prior work and exited. Unsettled work requires reconciliation; profile or
  // session incompatibility stops this run so the next run starts fresh.
  const runAttachRefusal = deterministicRunAttachFailure(message);
  if (runAttachRefusal) return runAttachRefusal;
  // The runner reported a definite session.open outcome. That command runs
  // before any prompt, so provider work cannot have started. An indeterminate
  // outcome stays generic.
  if (/\bPRP command session\.open (?:failed|rejected): /.test(message)) {
    // The sidecar's closed classification says the provider cannot run the
    // selected model. A same-run bootstrap retry would open the same session
    // and fail the same way, so this needs a model choice, not a retry.
    if (/classification=(?:requested_model_unsupported|grok_model_mismatch)\)/.test(message)) {
      return "native_provider_model_rejected";
    }
    // The swarm route refused this /swarm (typed, with its own plain message).
    // Every automatic attempt would refuse the same way, so it waits for the user.
    if (/classification=antigravity_swarm_[a-z_]+\)/.test(message)) return ANTIGRAVITY_SWARM_UNAVAILABLE;
    // The Runner and its provider process disagree on the request contract, or the
    // operator grant does not cover this execution: the same run cannot open again.
    if (/classification=(?:sidecar_request_invalid|candidate_admission_invalid)\)/.test(message)) {
      return NATIVE_PROVIDER_STARTUP_REJECTED;
    }
    if (deterministicProviderStartupFailure(error)) return NATIVE_PROVIDER_STARTUP_REJECTED;
    return "provider_session_open_rejected";
  }
  // The controller stopped waiting for session.open while runner startup was
  // still incomplete: the transport reports its startup failure code only
  // before startup completes, and session.open precedes every prompt. The
  // outcome is unknown, so durable evidence (no provider event, no checkpoint)
  // still decides whether a same-run bootstrap retry is safe.
  if (/^(?:runner_local_connect_failed|runner_direct_wss_failed|runner_ingress_unavailable): PRP command session\.open timed out(?: \([^()]*\))?$/.test(message)) {
    return "provider_session_open_timeout";
  }
  // This process has no HTTP listener (graceful shutdown closes it first), so
  // the control plane cannot hand a runner its callback origin. The lookup runs
  // before any runner or provider process is created.
  if (/\blocal_runtime_api_listener_unavailable\b/.test(message)) {
    return "local_runtime_api_listener_unavailable";
  }
  if (runnerIngressConnectionFailure(error)) return "runner_ingress_startup_failed";
  return "native_session_interrupted";
}

function runnerIngressConnectionFailure(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (value.code === "runner_connection_lease_expired") return false;
  if (typeof value.message === "string"
    && /^runner_ingress_(?:auth_failed|unavailable): (?:Runner ingress did not complete PRP authentication before the deadline|Runner ingress connection failed)\.$/.test(value.message)) return true;
  return runnerIngressConnectionFailure(value.cause, depth + 1);
}

const NATIVE_PROVIDER_SIDE_EFFECT_PENDING_ACTION =
  "The saved provider session has an unfinished provider turn, or a tool call whose result never reached the runner, so Paperclip did not replace the session or retry it. Reconcile the action: check whether it ran and record the outcome. The task then continues in a fresh provider session in the same workspace. The saved session and workspace are unchanged.";

const RUNNER_TASK_ADMISSION_REJECTED_ACTION =
  "The execution provider refused to start this task. Review the admission reason before retrying. Automatic retries are stopped.";

const NATIVE_PROVIDER_STATE_INCOMPATIBLE_ACTION =
  "The current runner cannot restore this task's saved provider session, so retrying this run cannot succeed. Retry the task to continue in a fresh provider session with the same workspace. The earlier provider conversation is not carried over.";

const NATIVE_STARTUP_MODEL_REJECTED_ACTION =
  "The provider could not start the selected model before any provider work began. Choose a supported model for this agent, then retry the task. Automatic retries are stopped.";

// The provider session opened, then the provider refused the selected model on
// the turn. The task needs a model choice, not a reconciliation of session state.
const NATIVE_TURN_MODEL_REJECTED_ACTION =
  "The provider rejected the selected model. Choose a supported model for this agent, then retry the task. Automatic retries are stopped.";

// The cleanup gate needs no person: environment release proves the old
// runner, provider and tools stopped, and the agent continues on its next wake.
const nativeCleanupRefusalAction = (completedTurnCleanup: boolean) => completedTurnCleanup
  ? NATIVE_COMPLETED_TURN_CLEANUP_MESSAGE
  : `${NATIVE_CLEANUP_SETTLING_MESSAGE} Send a message to continue; it starts once the previous session has stopped.`;

const PROVIDER_DURABLE_EVENT_TYPES = NATIVE_PROVIDER_DURABLE_EVENT_TYPES;

type NativeRecoveryMode =
  "bootstrap_retry" | "exact_checkpoint_resume" | "ambiguous_state";

export async function nativeProviderRecoveryEvidence(input: {
  db: Db;
  runId: string;
  sourceFailureCode: ReturnType<typeof nativeSessionFailureSourceCode>;
  bootstrap?: {
    binding: { companyId: string; issueId: string; runId: string };
    identity: DurableRecoveryIdentity;
    transientIngressFailure: boolean;
  };
} & (
  | { executionTargetKind: AdapterExecutionTarget["kind"]; metadataOnly?: never }
  | { metadataOnly: true; executionTargetKind?: never }
)): Promise<{
  recoveryMode: NativeRecoveryMode;
  providerSessionEstablished: boolean;
  providerEventsExist: boolean;
  checkpointExists: boolean;
  unclaimedBootstrap?: { fingerprint: string };
}> {
  const run = await input.db
    .select({ runnerProfileJson: heartbeatRuns.runnerProfileJson, companyId: heartbeatRuns.companyId,
      nativeIssueId: heartbeatRuns.nativeIssueId, nativeSessionId: heartbeatRuns.nativeSessionId,
      runnerInstanceId: heartbeatRuns.runnerInstanceId, id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, input.runId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const checkpoint = record(run?.runnerProfileJson).sessionCheckpoint;
  const checkpointRecord = record(checkpoint);
  const checkpointExists = Object.keys(checkpointRecord).length > 0;
  const providerSessionEstablished =
    (typeof checkpointRecord.providerSessionId === "string" &&
      checkpointRecord.providerSessionId.length > 0) ||
    Object.keys(record(checkpointRecord.providerIdentity)).length > 0;
  const durableEvents = await input.db
    .select({ eventType: heartbeatRunEvents.eventType })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.runId, input.runId),
        inArray(heartbeatRunEvents.eventType, [
          ...PROVIDER_DURABLE_EVENT_TYPES,
        ]),
      ),
    )
    .limit(1);
  const providerEventsExist = durableEvents.some((event) =>
    PROVIDER_DURABLE_EVENT_TYPES.has(event.eventType),
  );
  const unclaimedBootstrap = !checkpointExists && !providerEventsExist && input.bootstrap
    && input.bootstrap.binding.runId === input.runId && run?.companyId === input.bootstrap.binding.companyId
    && run.nativeIssueId === input.bootstrap.binding.issueId && run.nativeSessionId === input.bootstrap.identity.normalizedSessionId
    && run.runnerInstanceId === input.bootstrap.identity.runnerInstanceId
    ? await loadNativeUnclaimedBootstrapCheckpoint(input.db, input.bootstrap.binding, input.bootstrap.identity)
    : null;
  let controllerCheckpointMatches = true;
  let controllerCheckpointAbsent = false;
  if (input.executionTargetKind === "remote" && checkpointRecord.backendKind === "runner"
    && record(run?.runnerProfileJson).nativePreparationFencingVersion === NATIVE_PREPARATION_FENCING_VERSION) {
    controllerCheckpointMatches = false;
    if (run?.nativeIssueId && run.nativeSessionId && run.runnerInstanceId) {
      const header = await loadNativeRunnerCheckpointHeader(input.db, {
        companyId: run.companyId, issueId: run.nativeIssueId, runId: input.runId,
      });
      controllerCheckpointAbsent = !header;
      if (header && Buffer.byteLength(header) <= NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES) {
        const identity = inspectDurablePrpCheckpointHeader(header);
        const staged = inspectStagedRunAttachmentHeader(header);
        const expected = { runId: input.runId, normalizedSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId };
        const matches = (candidate: unknown) => Object.entries(expected).every(([key, value]) => record(candidate)[key] === value);
        controllerCheckpointMatches = matches(identity) || Boolean(staged && matches(staged.attachment.targetIdentity));
      }
    }
  }
  if (
    checkpointExists &&
    providerSessionEstablished &&
    controllerCheckpointMatches &&
    record(checkpointRecord.terminal).runTerminalState !== "failed"
  ) {
    return {
      recoveryMode: "exact_checkpoint_resume",
      providerSessionEstablished: true,
      providerEventsExist,
      checkpointExists,
    };
  }
  const definitelyPreSession = new Set<
    ReturnType<typeof nativeSessionFailureSourceCode>
  >([
    "runner_remote_provider_artifact_incompatible",
    "runner_remote_provider_launch_unprepared",
    "provider_process_exited",
    "provider_stdout_closed",
    "provider_process_output_closed",
    "provider_process_status_failed",
    "provider_initialize_timeout",
    "provider_initialize_protocol_error",
    "provider_request_timeout",
    "provider_request_protocol_error",
    "native_runner_process_exited",
    "provider_session_open_rejected",
    NATIVE_PROVIDER_STARTUP_REJECTED,
    "provider_session_open_timeout",
    "local_runtime_api_listener_unavailable",
  ]).has(input.sourceFailureCode)
    || input.sourceFailureCode === "runner_remote_provider_verification_unavailable" && !!input.bootstrap
    || (input.sourceFailureCode === "runner_ingress_startup_failed"
    && !checkpointExists && !providerEventsExist && !!run?.nativeIssueId && !!run.nativeSessionId && !!run.runnerInstanceId
    && await nativeRunnerNeverAuthenticated(input.db, { companyId: run.companyId, issueId: run.nativeIssueId, runId: run.id },
      { runId: run.id, normalizedSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId }));
  // A closed runtime API listener means this server stopped serving (a
  // graceful drain) before the attempt could reach its remote runner. A
  // follow-up may still carry its settled predecessor's provider session,
  // rebound at admission with no cursor, turn, result or request of its own.
  // With no runner checkpoint and no provider event for this run, that
  // carried session is not this run's provider work: retry its startup on the
  // same run instead of holding the task for a manual Retry.
  const carriedAdmissionCheckpointOnly = checkpointExists && !providerEventsExist
    && input.sourceFailureCode === "local_runtime_api_listener_unavailable"
    && controllerCheckpointAbsent && !!run
    && checkpointRecord.cursor == null && checkpointRecord.activeTurnId == null
    && checkpointRecord.semanticResult == null && checkpointRecord.terminal == null
    && (!Array.isArray(checkpointRecord.terminalTurns) || checkpointRecord.terminalTurns.length === 0)
    && (checkpointRecord.pendingRuntimeRequests == null || (Array.isArray(checkpointRecord.pendingRuntimeRequests)
      && checkpointRecord.pendingRuntimeRequests.length === 0))
    && await carriesSettledPredecessorSession(input.db, run, checkpointRecord.providerSessionId);
  if (carriedAdmissionCheckpointOnly) {
    return {
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    };
  }
  if (!checkpointExists && !providerEventsExist && (definitelyPreSession
    || unclaimedBootstrap && input.bootstrap?.transientIngressFailure)) {
    return {
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: false,
      ...(unclaimedBootstrap ? { unclaimedBootstrap: { fingerprint: unclaimedBootstrap.fingerprint } } : {}),
    };
  }
  return {
    recoveryMode: "ambiguous_state",
    providerSessionEstablished:
      providerSessionEstablished || providerEventsExist,
    providerEventsExist,
    checkpointExists,
    ...(unclaimedBootstrap ? { unclaimedBootstrap: { fingerprint: unclaimedBootstrap.fingerprint } } : {}),
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

type FirstAgentEventKind =
  | "reasoning"
  | "agentMessage"
  | "toolCall"
  | "dynamicToolCall";

/** Returns the first provider activity worth measuring after turn.started. */
export function firstMeaningfulAgentEventKind(
  event: Pick<PrpEvent, "eventType" | "payload">,
): FirstAgentEventKind | null {
  const payload = record(event.payload);
  if (event.eventType === "tool.execution.started") {
    return typeof payload.executionId === "string" &&
      payload.executionId.trim()
      ? "toolCall"
      : null;
  }
  if (
    event.eventType !== "item.started" &&
    event.eventType !== "item.delta" &&
    event.eventType !== "item.completed"
  ) return null;
  const kind = payload.kind;
  if (
    kind !== "reasoning" &&
    kind !== "agentMessage" &&
    kind !== "toolCall" &&
    kind !== "dynamicToolCall"
  ) return null;
  if (event.eventType !== "item.delta") return kind;
  const text = [payload.text, payload.delta, payload.content].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return text ? kind : null;
}

export type NativeSessionSteeringState = {
  disposition: "available" | "unsupported" | "temporarily_unavailable";
  activeTurnId: string | null;
};

export class NativeSessionSteeringError extends Error {
  constructor(
    readonly code:
      | "steering_unsupported"
      | "steering_temporarily_unavailable"
      | "steering_stale_turn"
      | "steering_timeout"
      | "steering_rejected",
    message: string,
  ) {
    super(message);
    this.name = "NativeSessionSteeringError";
  }
}

export class NativeRuntimeRequestResolutionError extends Error {
  constructor(
    readonly code:
      | "native_session_not_active"
      | "runtime_request_resolution_unsupported"
      | "runtime_request_stale_turn"
      | "runtime_request_resolution_conflict",
    message: string,
  ) {
    super(message);
    this.name = "NativeRuntimeRequestResolutionError";
  }
}

/** Resolve a provider runtime request on an in-process native backend. */
export async function resolveNativeRuntimeRequest(input: {
  runId: string;
  requestId: string;
  turnId: string;
  resolution: HarnessRuntimeRequestResolution;
  commandId?: string;
  /**
   * Revalidate the caller's durable lifecycle and authorization immediately
   * before the provider mutation. Capability and snapshot reads above this
   * edge are asynchronous, so route-level checks performed before entering
   * this helper are not sufficient to authorize the eventual dispatch.
   */
  authorizeBeforeDispatch: () => Promise<void>;
}): Promise<{ commandId: string }> {
  const active = activeNativeSessions.get(input.runId);
  if (!active) {
    throw new NativeRuntimeRequestResolutionError(
      "native_session_not_active",
      "The active native session is not attached.",
    );
  }
  const capabilities = await active.session.capabilities();
  if (
    !capabilities.runtimeRequestResolution ||
    active.session.resolveRuntimeRequest === undefined
  ) {
    throw new NativeRuntimeRequestResolutionError(
      "runtime_request_resolution_unsupported",
      "This native session does not resolve runtime requests in-process.",
    );
  }
  const snapshot = await active.session.snapshot();
  if (snapshot.activeTurnId !== input.turnId) {
    throw new NativeRuntimeRequestResolutionError(
      "runtime_request_stale_turn",
      "The runtime request belongs to a turn that is no longer active.",
    );
  }

  const key = `${input.runId}:${input.requestId}`;
  const fingerprint = JSON.stringify({
    turnId: input.turnId,
    resolution: input.resolution,
  });
  const prior = nativeRuntimeRequestResolutions.get(key);
  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      throw new NativeRuntimeRequestResolutionError(
        "runtime_request_resolution_conflict",
        "A different response was already submitted for this runtime request.",
      );
    }
    await prior.pending;
    return { commandId: prior.commandId };
  }

  const commandId = input.commandId ?? `native-runtime-response:${randomUUID()}`;
  // Reserve the request key before yielding to authorization or provider I/O.
  // This makes duplicate retries join one dispatch and makes a conflicting
  // response fail closed even while the first authorization check is pending.
  const pending = Promise.resolve().then(async () => {
    await input.authorizeBeforeDispatch();
    if (activeNativeSessions.get(input.runId) !== active) {
      throw new NativeRuntimeRequestResolutionError(
        "native_session_not_active",
        "The active native session changed before the response was dispatched.",
      );
    }
    await active.session.resolveRuntimeRequest!({
      requestId: input.requestId,
      turnId: input.turnId,
      resolution: input.resolution,
      commandId,
    });
  });
  const resolution: NativeRuntimeRequestResolution = {
    runId: input.runId,
    fingerprint,
    commandId,
    pending,
    completedAt: null,
  };
  nativeRuntimeRequestResolutions.set(key, resolution);
  try {
    await pending;
    resolution.completedAt = Date.now();
    pruneNativeRuntimeRequestResolutionCache();
    return { commandId };
  } catch (error) {
    if (nativeRuntimeRequestResolutions.get(key) === resolution) {
      nativeRuntimeRequestResolutions.delete(key);
    }
    throw error;
  }
}

export async function getNativeSessionSteeringState(
  runId: string,
): Promise<NativeSessionSteeringState> {
  const active = activeNativeSessions.get(runId);
  if (!active)
    return { disposition: "temporarily_unavailable", activeTurnId: null };
  const capabilities = await active.session.capabilities();
  if (!capabilities.steering || !active.session.steer) {
    return { disposition: "unsupported", activeTurnId: null };
  }
  const snapshot = await active.session.snapshot();
  return {
    disposition: snapshot.activeTurnId
      ? "available"
      : "temporarily_unavailable",
    activeTurnId: snapshot.activeTurnId ?? null,
  };
}

// Receipts live as long as this controller process. Durable identity reservations
// hold credential acquisition after a restart until a provider receipt is known.
const steeringDeliveries = new Map<string, Promise<{ turnId: string }>>();
function clearSteeringDeliveries(runId: string) {
  for (const key of steeringDeliveries.keys())
    if (key.startsWith(`${runId}:`)) steeringDeliveries.delete(key);
}

/** Dispatches a true same-turn steering message and resolves only after ack. */
export async function steerNativeSession(input: {
  runId: string;
  message: string;
  correlationId: string;
  timeoutMs?: number;
  onAcknowledged?: () => Promise<void>;
}): Promise<{ turnId: string }> {
  const active = activeNativeSessions.get(input.runId);
  if (!active) {
    throw new NativeSessionSteeringError(
      "steering_temporarily_unavailable",
      "The active native session is not attached.",
    );
  }
  const capabilities = await active.session.capabilities();
  if (!capabilities.steering || !active.session.steer) {
    throw new NativeSessionSteeringError(
      "steering_unsupported",
      "This provider does not support same-turn steering.",
    );
  }
  const snapshot = await active.session.snapshot();
  const turnId = snapshot.activeTurnId ?? null;
  if (!turnId) {
    throw new NativeSessionSteeringError(
      "steering_stale_turn",
      "The target turn is no longer active.",
    );
  }

  const deliveryKey = `${input.runId}:${input.correlationId}`;
  let delivery = steeringDeliveries.get(deliveryKey);
  if (!delivery) {
    delivery = active.session
      .steer({
        turnId,
        message: { role: "user", text: input.message },
        correlationId: input.correlationId,
      })
      .then(() => ({ turnId }));
    steeringDeliveries.set(deliveryKey, delivery);
    void delivery.catch(() => {
      steeringDeliveries.delete(deliveryKey);
    });
  }
  // The route still serializes queue mutations on the task until acknowledgement.
  // Reconciliation can acquire that task lock after success or a timeout; never
  // join it from the provider's acknowledgement path.
  if (input.onAcknowledged)
    void delivery.then(input.onAcknowledged).catch(() => undefined);
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    const acknowledged = await Promise.race([
      delivery,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new NativeSessionSteeringError(
                "steering_timeout",
                "The provider did not acknowledge steering in time.",
              ),
            ),
          input.timeoutMs ?? 10_000,
        );
      }),
    ]);
    return acknowledged;
  } catch (error) {
    if (error instanceof NativeSessionSteeringError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/stale|terminal|active turn/i.test(message)) {
      throw new NativeSessionSteeringError(
        "steering_stale_turn",
        "The target turn is no longer active.",
      );
    }
    if (/unsupported|unavailable|capability/i.test(message)) {
      throw new NativeSessionSteeringError(
        "steering_unsupported",
        "This provider does not support same-turn steering.",
      );
    }
    throw new NativeSessionSteeringError(
      "steering_rejected",
      "The provider rejected the steering message.",
    );
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const nativeCancellationsInFlight = new Map<string, Promise<unknown>>();

export function cancelNativeSession(
  runId: string,
  reason: string,
): Promise<boolean>;
export function cancelNativeSession(
  runId: string,
  reason: string,
  options: {
    db: Db;
    scope?: "turn" | "run" | "issue";
    replacementAccepted?: boolean;
    cancellationRequestId?: string;
    /** Internal: the startup owner fenced this Stop before any provider turn. */
    beforeProviderTurn?: boolean;
    /** Internal: this process's fresh executor for the run exited before
     * dispatch, so no owner exists whose acknowledgement this Stop could await. */
    localExecutorExitedBeforeDispatch?: boolean;
  },
): Promise<{
  dispatched: boolean;
  decision: NativeStatusDecision | null;
  decisionId: string | null;
  auditId: string | null;
}>;
export async function cancelNativeSession(
  runId: string,
  reason: string,
  options?: {
    db: Db;
    scope?: "turn" | "run" | "issue";
    replacementAccepted?: boolean;
    cancellationRequestId?: string;
    /** Internal: the startup owner fenced this Stop before any provider turn. */
    beforeProviderTurn?: boolean;
    /** Internal: this process's fresh executor for the run exited before
     * dispatch, so no owner exists whose acknowledgement this Stop could await. */
    localExecutorExitedBeforeDispatch?: boolean;
  },
): Promise<
  | boolean
  | {
      dispatched: boolean;
      decision: NativeStatusDecision | null;
      decisionId: string | null;
      auditId: string | null;
    }
> {
  // HTTP and the overlap command worker can observe the same durable intent.
  // Join the entire cleanup/ACK lifetime before re-reading that intent, rather
  // than treating cancelRequested as proof that provider cleanup has finished.
  while (nativeCancellationsInFlight.has(runId)) {
    await nativeCancellationsInFlight.get(runId)!.catch(() => undefined);
  }
  const pending = performNativeCancellation(runId, reason, options);
  nativeCancellationsInFlight.set(runId, pending);
  try { return await pending; }
  finally { nativeCancellationsInFlight.delete(runId); }
}

async function performNativeCancellation(
  runId: string,
  reason: string,
  options?: { db: Db; scope?: "turn" | "run" | "issue"; replacementAccepted?: boolean; cancellationRequestId?: string;
    beforeProviderTurn?: boolean; localExecutorExitedBeforeDispatch?: boolean },
) {
  const runStop = (options?.scope ?? "run") === "run";
  let decision: NativeStatusDecision | null = null;
  let decisionContext: {
    companyId: string;
    issueId: string;
    assessmentId: string | null;
    priorStatus: string;
    priorStatusVersion: number;
    priorDecisionId: string | null;
    coordinatorDecisionId: string | null;
    agentId: string;
  } | null = null;
  if (options) {
    const run = await options.db
      .select({
        agentId: heartbeatRuns.agentId,
        companyId: heartbeatRuns.companyId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        runtimeMode: heartbeatRuns.runtimeMode,
        status: heartbeatRuns.status,
        nativePhase: heartbeatRuns.nativePhase,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (run?.runtimeMode === "native") {
      if (isNativeRunnerOwnershipHeld(run))
        throw new NativeRunnerOwnershipUnverifiedError();
      const issueId = run.nativeIssueId;
      if (!issueId) throw new Error("native_cancellation_binding_missing");
      const issue = await options.db
        .select({
          status: issues.status,
          statusVersion: issues.statusVersion,
          lastStatusDecisionId: issues.lastStatusDecisionId,
        })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!issue) throw new Error("native_cancellation_binding_missing");
      const coordinator = await options.db
        .select({
          assessmentId: nativeRunFinalizations.assessmentId,
          decisionId: nativeRunFinalizations.decisionId,
        })
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, runId),
            eq(nativeRunFinalizations.companyId, run.companyId),
            eq(nativeRunFinalizations.issueId, issueId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!coordinator)
        throw new Error("native_cancellation_coordinator_missing");
      decision = resolveNativeCancellationStatus({
        scope: options.scope ?? "run",
        priorIssueStatus: issue.status as NativeAuthoritativeIssueStatus,
        agentId: run.agentId,
        replacementAccepted: options.replacementAccepted,
      });
      decisionContext = {
        companyId: run.companyId,
        issueId,
        assessmentId: coordinator.assessmentId ?? null,
        priorStatus: issue.status,
        priorStatusVersion: Number(issue.statusVersion),
        priorDecisionId: issue.lastStatusDecisionId,
        coordinatorDecisionId: coordinator.decisionId ?? null,
        agentId: run.agentId,
      };
    }
  }
  let decisionId: string | null = null;
  let auditId: string | null = null;
  let cancellationIntentId: string | null = null;
  let recoveringCancellationIntent = false;
  let priorCoordinatorDecisionIdAtIntent: string | null = null;
  if (options && decision && decisionContext) {
    const cancellationDecision = decision;
    const cancellationContext = decisionContext;
    const effects = cancellationDecision.effects.map((effect) => effect.kind);
    let intentPublication: Parameters<typeof publishActivity>[0] | null = null;
    const intent = await options.db.transaction(async (tx) => {
      await notifyNativeCancellation(tx);
      const lockedRun = await tx
        .select({
          agentId: heartbeatRuns.agentId,
          companyId: heartbeatRuns.companyId,
          nativeIssueId: heartbeatRuns.nativeIssueId,
          resultJson: heartbeatRuns.resultJson,
          runtimeMode: heartbeatRuns.runtimeMode,
          status: heartbeatRuns.status,
          nativePhase: heartbeatRuns.nativePhase,
          errorCode: heartbeatRuns.errorCode,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !lockedRun ||
        lockedRun.runtimeMode !== "native" ||
        lockedRun.companyId !== cancellationContext.companyId ||
        lockedRun.agentId !== cancellationContext.agentId ||
        lockedRun.nativeIssueId !== cancellationContext.issueId
      ) {
        throw new Error("native_cancellation_binding_changed");
      }
      if (isNativeRunnerOwnershipHeld(lockedRun))
        throw new NativeRunnerOwnershipUnverifiedError();
      const retryCancellation = lockedRun.status === "failed"
        || record(record(lockedRun.resultJson).startupCancellation).retryCancellation === true;
      const coordinatorQuery = tx
        .select(nativeManualAdmissionOwnerColumns)
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, runId),
            eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
            eq(nativeRunFinalizations.issueId, cancellationContext.issueId),
          ),
        );
      // Recheck after reservation, at the same transaction that records intent
      // and disables the retry. NOWAIT avoids coordinator -> run lock inversion.
      const coordinator = await (retryCancellation
        ? coordinatorQuery.for("update", { noWait: true }) : coordinatorQuery)
        .limit(1).then((rows) => rows[0] ?? null);
      if (!coordinator)
        throw new Error("native_cancellation_coordinator_missing");

      const resultJson = record(lockedRun.resultJson);
      // A default Stop joins an already reserved caller intent; it cannot
      // replace that intent while the originating request is still dispatching.
      const requestedId = options.cancellationRequestId
        ?? cancellationRequestId(record(resultJson.startupCancellation).cancellationRequestId);
      if (requestedId) assertCancellationRequest(resultJson, requestedId);
      if (retryCancellation && !nativeRetryCancellationEligible({
        runId, companyId: cancellationContext.companyId, issueId: cancellationContext.issueId,
        resultJson, requestId: requestedId, scope: options.scope ?? "run",
      }, coordinator)) throw conflict("Native retry is no longer cancellable");
      const fenceManualAdmission = coordinator.failureCode === "native_restart_recovery_blocked" && nativeManualAdmissionHoldMatches({
          companyId: cancellationContext.companyId, runId, issueId: cancellationContext.issueId,
        }, coordinator);
      const fenceRetryCancellation = async () => {
        if (coordinator.phase !== "retryable_failure" && !fenceManualAdmission) return;
        await tx
          .update(nativeRunFinalizations)
          .set({
            phase: "terminal_failure",
            nextAttemptAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            recoveryState: "blocked",
            failureCode: "native_retry_cancelled",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(nativeRunFinalizations.runId, runId),
              eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
              eq(nativeRunFinalizations.phase, coordinator.phase),
            ),
          );
      };
      const existing = record(resultJson.nativeCancellation);
      const existingIntentId =
        typeof existing.intentId === "string" && existing.intentId.length > 0
          ? existing.intentId
          : null;
      if (existingIntentId) {
        const matchingIntent =
          existing.schema === "paperclip.native-cancellation.v1" &&
          existing.companyId === cancellationContext.companyId &&
          existing.runId === runId &&
          existing.issueId === cancellationContext.issueId &&
          existing.scope === (options.scope ?? "run") &&
          existing.reasonCode === cancellationDecision.reasonCode &&
          JSON.stringify(existing.effects) === JSON.stringify(effects);
        if (!matchingIntent)
          throw new Error("native_cancellation_intent_conflict");
        const existingAuditId =
          typeof existing.intentAuditId === "string" &&
          existing.intentAuditId.length > 0
            ? existing.intentAuditId
            : null;
        if (!existingAuditId)
          throw new Error("native_cancellation_intent_audit_missing");
        if (retryCancellation && (coordinator.phase === "retryable_failure" || fenceManualAdmission)) {
          await notifyNativeResultCommit(tx, { companyId: cancellationContext.companyId, runId });
          await fenceRetryCancellation();
        }
        return {
          intentId: existingIntentId,
          auditId: existingAuditId,
          acknowledged: existing.dispatchState === "acknowledged",
          dispatched: existing.dispatched === true,
          decisionId:
            typeof existing.decisionId === "string"
              ? existing.decisionId
              : null,
          priorCoordinatorDecisionId:
            typeof existing.priorCoordinatorDecisionId === "string"
              ? existing.priorCoordinatorDecisionId
              : null,
          existing: true,
        };
      }

      const intentId = requestedId
        ? callerCancellationIntentId(requestedId)
        : `native-cancellation:${randomUUID()}`;
      const activity = await persistActivity(tx as unknown as Db, {
        companyId: cancellationContext.companyId,
        actorType: "system",
        actorId: "native-session-cancellation",
        action: "native.cancellation_intent_recorded",
        entityType: "heartbeat_run",
        entityId: runId,
        agentId: cancellationContext.agentId,
        runId,
        issueId: cancellationContext.issueId,
        details: {
          intentId,
          scope: options.scope ?? "run",
          reasonCode: cancellationDecision.reasonCode,
          effects,
        },
      });
      const intentAuditId = activity.activity?.id ?? null;
      if (!intentAuditId)
        throw new Error("native_cancellation_intent_audit_missing");
      const written = await tx
        .update(heartbeatRuns)
        .set({
          resultJson: {
            ...resultJson,
            nativeCancellation: {
              schema: "paperclip.native-cancellation.v1",
              intentId,
              intentAuditId,
              companyId: cancellationContext.companyId,
              runId,
              issueId: cancellationContext.issueId,
              scope: options.scope ?? "run",
              reasonCode: cancellationDecision.reasonCode,
              effects,
              dispatchState: "pending",
              dispatched: false,
              decisionId: null,
              priorCoordinatorDecisionId:
                cancellationContext.coordinatorDecisionId,
              recordedAt: new Date().toISOString(),
            },
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(heartbeatRuns.id, runId),
            eq(heartbeatRuns.companyId, cancellationContext.companyId),
            eq(heartbeatRuns.agentId, cancellationContext.agentId),
            eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
          ),
        )
        .returning({ id: heartbeatRuns.id })
        .then((rows) => rows[0] ?? null);
      if (!written) throw new Error("native_cancellation_binding_changed");
      // Cancellation is also an authority fence for a durable retry whose
      // preceding provider has already failed. No in-memory session is needed.
      await notifyNativeResultCommit(tx, { companyId: cancellationContext.companyId, runId });
      await fenceRetryCancellation();
      intentPublication = activity.publication;
      return {
        intentId,
        auditId: intentAuditId,
        acknowledged: false,
        dispatched: false,
        decisionId: null,
        priorCoordinatorDecisionId: cancellationContext.coordinatorDecisionId,
        existing: false,
      };
    }).catch(rethrowNativeCancellationLockConflict);
    if (intentPublication) publishActivity(intentPublication);
    cancellationIntentId = intent.intentId;
    auditId = intent.auditId;
    decisionId = intent.decisionId;
    recoveringCancellationIntent = intent.existing;
    priorCoordinatorDecisionIdAtIntent = intent.priorCoordinatorDecisionId;
    // The unsettled owner is another server, or this one after a restart
    // detach. A fresh executor that exited here before dispatch cannot
    // acknowledge itself, and no provider work exists to stop.
    if (!options.localExecutorExitedBeforeDispatch && !activeNativeSessions.has(runId) && !nativeSessionStartups.has(runId)
      && await nativeCancellationHasUnsettledOwner(options.db, runId)) {
      const acknowledged = await waitForNativeCancellation(options.db, {
        companyId: cancellationContext.companyId, runId, intentId: intent.intentId,
      });
      return { ...acknowledged, decision };
    }
    if (intent.acknowledged && (!runStop || intent.dispatched ||
        (!nativeSessionStartups.has(runId) && !activeNativeSessions.has(runId)))) {
      return {
        dispatched: intent.dispatched,
        decision,
        decisionId,
        auditId,
      };
    }
  }
  // Startup already owns a provider lifetime even before publishing its handle.
  // Do not acknowledge a no-op Stop and let that owner submit a turn afterwards.
  const startup = runStop && !activeNativeSessions.has(runId) ? nativeSessionStartups.get(runId) : undefined;
  let settleStartupCancellation: (() => void) | undefined;
  let settleActiveCancellation: (() => void) | undefined;
  // Proof for the acknowledgement: this Stop reached startup before it
  // published a provider handle. Publication then fences that handle, so no
  // provider turn can follow. A reattached provider may already have worked.
  const beforeProviderTurn = runStop && (options?.beforeProviderTurn === true || Boolean(startup
    && startup.sessionPublished !== true && startup.providerWorkMayPrecede !== true));
  if (startup) {
    startup.stopRequested = true;
    startup.providerPackSourceAbort.abort(new NativeCancellationPendingRecoveryError());
    startup.executionContext?.abort(new Error("native_session_cancelled"));
    startup.cancellationSettled = new Promise<void>(resolve => { settleStartupCancellation = resolve; });
  }
  try {
    const active = activeNativeSessions.get(runId) ??
      (startup ? await waitForNativeSessionStartup(runId, () => new NativeCancellationPendingRecoveryError()) : null);
    let dispatched = false;
    if (active) {
      dispatched = true;
      if (!active.cancelRequested) {
        active.cancelRequested = true;
        active.admissionAbort?.abort(new NativeCancellationPendingRecoveryError());
        active.cancellationSettled = new Promise<void>(resolve => { settleActiveCancellation = resolve; });
        try {
          if (active.session.cancel) {
            const cancellationAbort = new AbortController();
            const cleanup = active.session.cancel({
              reason,
              signal: cancellationAbort.signal,
            }).cleanup;
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
            const settled = await Promise.race([
              cleanup.then(
                () => true,
                () => true,
              ),
              new Promise<false>((resolve) => {
                cleanupTimer = setTimeout(
                  () => resolve(false),
                  NATIVE_SESSION_CANCELLATION_CLEANUP_GRACE_MS,
                );
              }),
            ]);
            if (cleanupTimer) clearTimeout(cleanupTimer);
            if (!settled) {
              cancellationAbort.abort(
                new Error("native session cancellation cleanup timed out"),
              );
              void cleanup.catch(() => undefined);
            }
          } else if (active.session.interrupt)
            await active.session.interrupt({ reason });
        } catch (error) {
          active.cancelRequested = false;
          throw error;
        }
      }
    }
    if (!options) return dispatched;

    if (decision && decisionContext) {
      const cancellationDecision = decision;
      const cancellationContext = decisionContext;
      if (!cancellationIntentId || !auditId)
        throw new Error("native_cancellation_intent_audit_missing");
      if (
        recoveringCancellationIntent &&
        cancellationContext.coordinatorDecisionId !==
          priorCoordinatorDecisionIdAtIntent
      ) {
        decisionId ??= cancellationContext.coordinatorDecisionId;
      }
      if (
        cancellationContext.assessmentId &&
        cancellationDecision.reasonCode !== null &&
        !decisionId
      ) {
        const committed = await commitNativeStatusDecision({
          db: options.db,
          companyId: cancellationContext.companyId,
          issueId: cancellationContext.issueId,
          runId,
          assessmentId: cancellationContext.assessmentId,
          priorStatus: cancellationContext.priorStatus,
          priorStatusVersion: cancellationContext.priorStatusVersion,
          priorDecisionId: cancellationContext.priorDecisionId,
          decision: cancellationDecision,
        });
        decisionId = committed.decision.id;
      }
      const acknowledgement = await options.db.transaction(async (tx) => {
        await notifyNativeCancellation(tx);
        const lockedRun = await tx
          .select({
            agentId: heartbeatRuns.agentId,
            companyId: heartbeatRuns.companyId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
            resultJson: heartbeatRuns.resultJson,
            runtimeMode: heartbeatRuns.runtimeMode,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, runId))
          .for("update")
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (
          !lockedRun ||
          lockedRun.runtimeMode !== "native" ||
          lockedRun.companyId !== cancellationContext.companyId ||
          lockedRun.agentId !== cancellationContext.agentId ||
          lockedRun.nativeIssueId !== cancellationContext.issueId
        ) {
          throw new Error("native_cancellation_binding_changed");
        }
        const coordinator = await tx
          .select({ runId: nativeRunFinalizations.runId })
          .from(nativeRunFinalizations)
          .where(
            and(
              eq(nativeRunFinalizations.runId, runId),
              eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
              eq(nativeRunFinalizations.issueId, cancellationContext.issueId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!coordinator)
          throw new Error("native_cancellation_coordinator_missing");

        const resultJson = record(lockedRun.resultJson);
        const intent = record(resultJson.nativeCancellation);
        const matchingIntent =
          intent.schema === "paperclip.native-cancellation.v1" &&
          intent.intentId === cancellationIntentId &&
          intent.intentAuditId === auditId &&
          intent.companyId === cancellationContext.companyId &&
          intent.runId === runId &&
          intent.issueId === cancellationContext.issueId;
        if (!matchingIntent)
          throw new Error("native_cancellation_intent_conflict");
        if (intent.dispatchState === "acknowledged" && (intent.dispatched === true || !dispatched)) {
          return {
            publication: null,
            decisionId:
              typeof intent.decisionId === "string"
                ? intent.decisionId
                : decisionId,
          };
        }

        if (
          options.replacementAccepted &&
          cancellationDecision.effects.some(
            (effect) => effect.kind === "accept_replacement_turn",
          )
        ) {
          await tx
            .update(heartbeatRuns)
            .set({
              status: "running",
              continuationAttempt: sql`${heartbeatRuns.continuationAttempt} + 1`,
              nextAction: "Accept a replacement native turn on the existing run.",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(heartbeatRuns.id, runId),
                eq(heartbeatRuns.companyId, cancellationContext.companyId),
                eq(heartbeatRuns.agentId, cancellationContext.agentId),
                eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
              ),
            );
        }
        const activity = await persistActivity(tx as unknown as Db, {
          companyId: cancellationContext.companyId,
          actorType: "system",
          actorId: "native-session-cancellation",
          action: "native.cancellation_dispatch_acknowledged",
          entityType: "heartbeat_run",
          entityId: runId,
          agentId: cancellationContext.agentId,
          runId,
          issueId: cancellationContext.issueId,
          details: {
            intentId: cancellationIntentId,
            intentAuditId: auditId,
            scope: options.scope ?? "run",
            reasonCode: cancellationDecision.reasonCode,
            effects: cancellationDecision.effects.map((effect) => effect.kind),
            dispatched,
            decisionId,
          },
        });
        const acknowledgementAuditId = activity.activity?.id ?? null;
        if (!acknowledgementAuditId)
          throw new Error("native_cancellation_ack_audit_missing");
        await notifyCancelledWorkspacePreservation(tx, { companyId: cancellationContext.companyId, runId });
        const cancellationWrite = await tx
          .update(heartbeatRuns)
          .set({
            resultJson: {
              ...resultJson,
              nativeCancellation: {
                ...intent,
                dispatchState: "acknowledged",
                dispatched,
                decisionId,
                acknowledgementAuditId,
                acknowledgedAt: new Date().toISOString(),
                ...(beforeProviderTurn ? { beforeProviderTurn: true } : {}),
              },
            },
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(heartbeatRuns.id, runId),
              eq(heartbeatRuns.companyId, cancellationContext.companyId),
              eq(heartbeatRuns.agentId, cancellationContext.agentId),
              eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
            ),
          )
          .returning({ id: heartbeatRuns.id })
          .then((rows) => rows[0] ?? null);
        if (!cancellationWrite)
          throw new Error("native_cancellation_binding_changed");
        return { publication: activity.publication, decisionId };
      });
      decisionId = acknowledgement.decisionId;
      if (acknowledgement.publication)
        publishActivity(acknowledgement.publication);
    }
    return { dispatched, decision, decisionId, auditId };
  } finally {
    settleStartupCancellation?.();
    settleActiveCancellation?.();
  }
}

/** Authenticated cancellation scope projected through the shared arbiter. */
export function resolveNativeCancellationStatus(input: {
  scope: "turn" | "run" | "issue";
  priorIssueStatus: NativeAuthoritativeIssueStatus;
  agentId: string;
  replacementAccepted?: boolean;
}): NativeStatusDecision {
  if (input.scope === "turn") {
    return {
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      statusAction: "preserve",
      toStatus: input.priorIssueStatus,
      reasonCode: input.replacementAccepted ? null : "cancellation_turn_only",
      unblockDescriptor: null,
      effects: [{ kind: "accept_replacement_turn" }],
    };
  }
  if (input.scope === "run") {
    return {
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      statusAction: "preserve",
      toStatus: input.priorIssueStatus,
      reasonCode: "cancellation_run_only",
      unblockDescriptor: null,
      effects: [{ kind: "release_run_resources" }],
    };
  }
  return {
    policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
    statusAction: "cancelled",
    toStatus: "cancelled",
    reasonCode: "cancellation_issue_authorized",
    unblockDescriptor: null,
    effects: [{ kind: "release_checkout" }, { kind: "cancel_continuations" }],
  };
}

export async function executePaperclipNativeSession(input: {
  casesEnabled?: boolean;
  responsibilitiesEnabled?: boolean;
  getFreshSessionHandoff?: () => Promise<string | null>;
  /** Retire a retained transport so recovery can replace provider tool declarations. */
  refreshTools?: boolean;
  toolRefreshOnResume?: boolean;
  db: Db;
  execution: NativeExecutionInput;
  /** Private server preparation proof; never persisted or accepted from a tool. */
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerInstanceId: string;
  /** Trusted task identity from the heartbeat orchestration. */
  conversationMode?: boolean;
  /** Configured total turn bound; zero/unset is unlimited. */
  turnTimeoutMs?: number;
  leaseOwner?: string;
  restartRecovery?: NativeRestartRecoveryClaim;
  /** Release recovery preparation's renewal after execution owns its reference. */
  onExecutionLeaseAcquired?: () => Promise<void>;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  /** Test seam at the provider boundary; production uses a qualified package backend. */
  backend?: NativeSessionBackend;
  useRunnerd?: boolean;
  /** Paperclip adapter identity used to scope the durable goal projection. */
  adapterType?: string;
  /** Internal, run-owned file inspection lifetime; never supplied by tool arguments. */
  chatAttachmentReadScope?: NativeChatAttachmentReadScope;
  bindAttachmentSession?: (session: NativeSession | null) => void;
  prepareAttachmentPrompt?: () => Promise<string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  onPersistedNativeLog?: (cursor: number, chunk: string) => Promise<void>;
  onEvent?: (event: AdapterRuntimeEvent) => Promise<void>;
  /** Only this run's registered private instruction entry.
   * Probe at terminal; persist only after owned shutdown. */
  instructionWorkingCopy?: NativeInstructionWorkingCopy;
  /** Persist task-level continuity before a durable goal can outlive this run. */
  onUsage?: (receipt: AdapterUsageCheckpoint) => Promise<void>;
  onGoalCheckpoint?: (snapshot: PersistedNativeSession) => Promise<void>;
  /** Prepared continuity metadata; published with the accepted terminal checkpoint. */
  taskSessionPublication?: NativeTaskSessionPublicationContext;
  sessionGoalControl?: NativeSessionGoalControl | null;
  resumeSessionGoalHeartbeat?: boolean;
  /** Compact the resumed provider session instead of running a task turn. */
  sessionCompaction?: { requestId: string; contextTokensBefore?: number } | null;
  preparationSpans?: NativeRunHistoricalSpan[];
  /** Use a session-owned GitHub broker, rebound only after run ownership is acquired. */
  managedGitHub?: boolean;
  /** Resolved adapter env; the runner transport applies a provider allowlist before spawn. */
  dotWorkspaceRoot?: string;
  observability?: ProviderObservabilityLaunch;
  runnerEnvironment?: NodeJS.ProcessEnv;
  outputSecrets?: readonly string[];
  /** Private grant materialization; never a user-configured host path. */
  managedAiCredentialHome?: string;
  managedAiCredentialIdentity?: string;
  managedAiAccountIdentity?: string;
  /** The Google account of an Antigravity subscription grant (Runner compares only its digest). */
  managedAiAccountEmail?: string;
  managedAiCredentialWriteback?: ManagedAiCredentialWritebackBinding;
  billingIdentity?: Pick<AdapterExecutionResult, "provider" | "biller" | "billingType">;
  onTaskDispatched?: () => Promise<void> | void;
  pluginTaskDescription?: PluginTaskDescription;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  /** Resolved per-run authorization; not an independent instance setting. */
  runnerIngressAuthorized?: boolean;
  runnerPublicUrl?: string | null;
  runnerCaBundlePath?: string | null;
  runnerRemoteBinaryPath?: string | null;
  runnerRemoteCodexPath?: string | null;
  runnerRemoteCodexNpmSpec?: string | null;
  runnerRemoteProviderPackPath?: string | null;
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
}): Promise<AdapterExecutionResult> {
  const agentKeyId = input.runnerEnvironment?.PAPERCLIP_AGENT_KEY_ID;
  if (agentKeyId) {
    // Recovered pre-upgrade inputs also need the current public identity marker
    // before deciding whether an already-running provider can be reused.
    input = { ...input, execution: { ...input.execution,
      binding: { ...input.execution.binding, agentKeyId },
    } };
  }
  if (input.observability) {
    const preconfiguredCodex = input.observability.kind === "codex" && "homeMode" in input.execution && input.execution.homeMode === "preconfigured";
    if (preconfiguredCodex) {
      await input.onLog?.("stderr", "[paperclip] Company observability is unavailable for a caller-owned Codex home.\n");
      input = { ...input, observability: undefined };
    } else {
      const environment = { ...resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment) };
      applyObservabilityEnvironment(environment, input.observability);
      if (input.execution.provider.kind === "acpx" && input.observability.kind === "codex") environment.PAPERCLIP_OBSERVABILITY_CODEX_CONFIG = JSON.stringify(input.observability.otelConfig);
      input = { ...input, runnerEnvironment: environment };
    }
  }
  const runId = input.execution.binding.runId;
  if (nativeRunsDetachingForRestart.has(runId) && input.restartRecovery?.runId !== runId) {
    throw new NativeControllerDetachedForRestartError();
  }
  if (nativeSessionStartups.has(runId)) {
    throw new Error("native_session_supervisor_busy");
  }
  // Register before the first asynchronous operation on either backend path.
  // A duplicate execution must not replace the original startup handoff.
  let resolveStartup!: (session: ActiveNativeSession | null) => void;
  let settle!: () => void;
  const startup: NativeSessionStartup = {
    providerPackSourceAbort: new AbortController(),
    priorRestartDetach: nativeRunsDetachingForRestart.get(runId),
    providerWorkMayPrecede: Boolean(input.restartRecovery),
    settled: new Promise<void>(resolve => { settle = resolve; }),
    settle: () => settle(),
    promise: new Promise<ActiveNativeSession | null>(resolve => { resolveStartup = resolve; }),
    resolve: session => resolveStartup(session),
  };
  nativeSessionStartups.set(runId, startup);
  setNativeExecutionActive(runId, true);
  const diagnosticLeases: NativeDiagnosticLease[] = [];
  const ownDiagnosticLease = (lease: NativeDiagnosticLease) => { diagnosticLeases.push(lease); };
  let preparedInput: typeof input = input;
  let cleanupStagedAttachments: () => Promise<void> = async () => undefined;
  let sessionScopeId: string | null = null;
  let ownsSessionScope = false;
  let executionFailure: unknown;
  const ownerScope = nativeSessionOwnerScope(
    input.execution,
    input.runnerExecutionTarget?.environmentId ?? null,
  );
  const ownerToken = Symbol("native execution owner");
  const physicalIngress = input.useRunnerd ? nativeWarmIngressIdentity(input.execution, input.runnerExecutionTarget) : undefined;
  const physicalIngressKey = physicalIngress ? nativeWarmIngressAllocation(physicalIngress) : undefined;
  let ownsPhysicalIngress = false;
  try {
    if (physicalIngressKey) {
      const retained = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
      if (retained && retained.issueId !== input.execution.binding.issueId) throw new Error("native_session_supervisor_busy");
      if (executingNativeIngressAllocations.has(physicalIngressKey)) throw new Error("native_session_supervisor_busy");
      executingNativeIngressAllocations.set(physicalIngressKey, ownerToken);
      ownsPhysicalIngress = true;
    }
    // Reserve across session identities before retiring or staging anything.
    if (executingNativeOwnerScopes.has(ownerScope)) {
      throw new Error("native_session_supervisor_busy");
    }
    executingNativeOwnerScopes.set(ownerScope, ownerToken);
    if (!input.useRunnerd) await retireSupersededWarmNativeSessions(
      ownerScope, nativeSessionScopeKey(input.execution), nativeSessionKey(input.execution), runId,
      undefined, input.runnerExecutionTarget,
    );
    if ((input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") && isCloudManagedInstance()
        && (!input.useRunnerd || input.runnerExecutionTarget?.kind !== "remote"
          || input.runnerExecutionTarget.transport !== "sandbox")) {
      throw new Error(input.execution.provider.kind === "muse" ? "muse_cloud_requires_managed_runner" : "dot_cloud_requires_managed_runner");
    }
    if (!input.useRunnerd) {
      return await executePaperclipNativeSessionWithinScope(input, undefined, false, ownDiagnosticLease);
    }
    // The session scope is unaffected by appending server-staged attachment
    // descriptors. Claim it before any workspace scrub/write so a duplicate
    // execution cannot truncate or replace the active turn's staging inode.
    sessionScopeId = nativeSessionScopeKey(input.execution);
    if (executingRunnerdSessionScopes.has(sessionScopeId)) {
      throw new Error("native_session_supervisor_busy");
    }
    executingRunnerdSessionScopes.set(
      sessionScopeId,
      input.execution.binding.runId,
    );
    ownsSessionScope = true;
    // The shutdown sweep can have removed an idle owner while its remote
    // checkpoint is still being saved. The scope reservation also prevents
    // a later sweep from closing an owner this turn is about to acquire.
    await closingWarmNativeSessions.get(sessionScopeId);

    if (input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
      return await executePaperclipNativeSessionWithinScope(input, undefined, false, ownDiagnosticLease);
    }
    if (input.restartRecovery?.kind === "reattach_remote_runner"
      && input.restartRecovery.runId === input.execution.binding.runId
      && input.restartRecovery.leaseOwner === input.leaseOwner) {
      const [stoppedRun] = await input.db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, input.execution.binding.runId), eq(heartbeatRuns.companyId, input.execution.binding.companyId),
        eq(heartbeatRuns.agentId, input.execution.binding.agentId), eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId),
      )).limit(1);
      if (stoppedRun && await readClaimedNativeStopRecovery(input.db, stoppedRun, input.leaseOwner)) {
        return await executePaperclipNativeSessionWithinScope(input, undefined, true, ownDiagnosticLease);
      }
    }
    const workspaceRoot = input.execution.workspace.cwd;
    if (workspaceRoot === null) throw new Error("native_workspace_required");
    const needsWarmRetirement = [...warmNativeSessions].some(([scope, entry]) =>
      scope !== sessionScopeId && (entry.ownerScope === ownerScope || physicalIngress && entry.ingressOwner
        && nativeWarmIngressAllocation(entry.ingressOwner.ingress) === nativeWarmIngressAllocation(physicalIngress)));
    const prepareAttachments = async () => {
      const admissionSha256 = nativeSha256(input.execution);
      const target = input.runnerExecutionTarget;
      const targetKind = target?.kind ?? "local";
      const remoteRunner = target?.kind === "remote"
        ? target.transport === "ssh"
          ? createNativeSshCommandRunner({ spec: target.spec, defaultCwd: target.remoteCwd })
          : target.runnerTask ? undefined : target.runner
        : undefined;
      const stageRemoteAttachment = target?.kind === "remote" && remoteRunner
        ? createRemoteAttachmentStager(target.remoteCwd, remoteRunner)
        : undefined;
      const downloadUrl = targetKind === "remote" ? runnerAttachmentDownloadUrl() : null;
      let attachmentSession: NativeSession | null = null;
      let useCommandFallback = false;
      const downloadRemoteAttachment: NativeRunnerAttachmentDownload | undefined = downloadUrl
        ? async source => {
            if (!attachmentSession?.downloadAttachment || useCommandFallback) return null;
            try {
              const path = await attachmentSession.downloadAttachment(turnId =>
                createRunnerAttachmentGrant(input.execution.binding, source, turnId, downloadUrl));
              if (path) return path;
            } catch {
              // The bound command transport can still stage files without tenant egress.
            }
            useCommandFallback = stageRemoteAttachment !== undefined;
            return null;
          }
        : undefined;
      const chatAttachmentReadScope = new NativeChatAttachmentReadScope({
        db: input.db,
        binding: input.execution.binding,
        workspaceRoot,
        executionTargetKind: targetKind,
        stageRemoteAttachment,
        downloadRemoteAttachment,
      });
      const wakeStages: Promise<NativeRunnerAttachmentStage>[] = [];
      let closed = false;
      const prepareAttachmentPrompt = async () => {
        if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
        const wakeStage = stageNativeRunnerWakeAttachments({
          db: input.db,
          stageRemoteAttachment,
          downloadRemoteAttachment,
          binding: {
            companyId: input.execution.binding.companyId,
            issueId: input.execution.binding.issueId,
            runId: input.execution.binding.runId,
            agentId: input.execution.binding.agentId,
            workspaceRoot,
            executionTargetKind: targetKind,
          },
        });
        wakeStages.push(wakeStage);
        return renderNativeRunnerStagedAttachmentPrompt((await wakeStage).attachments);
      };
      cleanupStagedAttachments = async () => {
        closed = true;
        const cleanupResults = await Promise.allSettled([
          chatAttachmentReadScope.close(),
          ...wakeStages.map(wake => wake.then(stage => stage.cleanup(), () => undefined)),
        ]);
        await stageRemoteAttachment?.close();
        if (cleanupResults.some(result => result.status === "rejected")) {
          throw new Error("paperclip_runner_attachment_staging_cleanup_failed");
        }
      };
      preparedInput = { ...input, chatAttachmentReadScope };
      if (downloadRemoteAttachment) {
        return {
          ...preparedInput,
          bindAttachmentSession: (session: NativeSession | null) => {
            if (session !== attachmentSession) useCommandFallback = false;
            attachmentSession = session;
          },
          prepareAttachmentPrompt,
        };
      }
      const stagedPrompt = await prepareAttachmentPrompt();
      if (nativeSha256(input.execution) !== admissionSha256) throw new Error("native_attachment_admission_changed");
      if (stagedPrompt) {
        const preparedExecution = parseNativeExecutionInput({
          ...input.execution,
          task: { ...input.execution.task, prompt: `${input.execution.task.prompt}\n\n${stagedPrompt}` },
        });
        preparedInput = {
          ...preparedInput,
          execution: preparedExecution,
          preparedExecutionAdmission: { admissionSha256, preparedSha256: nativeSha256(preparedExecution) },
        };
      }
      return preparedInput;
    };
    const stageAttachments = () => createRunPreparationTiming(runId, "native.controller")("attachment_staging", prepareAttachments);
    return needsWarmRetirement
      ? await executePaperclipNativeSessionWithinScope(input, stageAttachments, false, ownDiagnosticLease)
      : await executePaperclipNativeSessionWithinScope(await stageAttachments(), undefined, false, ownDiagnosticLease);
  } catch (error) {
    executionFailure = error;
    if (error instanceof NativeControllerRecoveryWaitingError) {
      await deferNativeControllerRecovery(input.db, { ...input.execution.binding,
        leaseOwner: input.leaseOwner, retryAt: error.retryAt, waitingForOwner: error.owner });
    }
    if (!(error instanceof NativeRunnerOwnershipUnverifiedError) && !(error instanceof NativeStartupCleanupPendingError) && startup.stopRequested && startup.executionContext?.signal.reason instanceof Error &&
        startup.executionContext.signal.reason.message === "native_session_cancelled") {
      throw new NativeCancellationPendingRecoveryError();
    }
    const remoteRunnerRecovery = readRemoteRunnerRecoveryError(error);
    if (remoteRunnerRecovery) {
      await input.onEvent?.({
        eventType: "native.remote_runner_recovery_failed",
        level: "error",
        message: "Could not verify the existing remote runner.",
        payload: { remoteRunnerRecovery },
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    try {
      startup.providerPackSourceAbort.abort(new Error("native_execution_startup_completed"));
      for (const lease of diagnosticLeases) lease.retire();
      let startupUnsettled = false;
      if (startup.executionContext) {
        if (startup.executionContext.active) startup.executionContext.abort(new Error("native_execution_startup_completed"));
        startupUnsettled = !(await startup.executionContext.drain());
        startup.executionContext.finish();
      }
      // Join preparation cleanup before release; keep cancellation reachable
      // until the exact retained owner has finished the handover.
      await startup.executionLeaseRenewal?.stop().catch(() => undefined);
      if (startup.unstartedClaim && !nativeRunsDetachingForRestart.has(runId)) {
        await releaseUnstartedNativeExecutionClaim({ db: input.db, runId, companyId: input.execution.binding.companyId,
          issueId: input.execution.binding.issueId, ...startup.unstartedClaim }).catch(error => {
          logger.warn({ err: error, runId }, "Native preparation claim release failed; the control deadline will settle it");
        });
      }
      let stagedCleanupFailed = false;
      try {
        await cleanupStagedAttachments();
      } catch (cleanupError) {
        stagedCleanupFailed = true;
        // Cleanup is a confidentiality incident, but it occurs after the native
        // provider may already have completed the turn. Reclassifying that turn
        // as failed could replay provider side effects. Emit a private runtime
        // health event while preserving the provider result/error disposition.
        await input
          .onEvent?.({
            eventType: "native.attachment_staging_cleanup_failed",
            level: "error",
            message: "Native inbound attachment staging cleanup failed.",
            payload: {
              runId: input.execution.binding.runId,
              issueId: input.execution.binding.issueId,
              executionAlreadyFailed: executionFailure !== undefined,
            },
          })
          .catch(() => undefined);
      }
      releaseRetainedNativeSessionCleanup(input.db, {
        companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
      }, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
        issueId: input.execution.binding.issueId });
      const pendingRelease = ownsSessionScope && sessionScopeId
        && executingRunnerdSessionScopes.get(sessionScopeId) === runId
        ? warmNativeSessions.get(sessionScopeId) : undefined;
      try {
        if (pendingRelease?.runId === runId && pendingRelease.finishRelease) {
          if (executionFailure !== undefined || startupUnsettled || stagedCleanupFailed) {
            pendingRelease.closeOnReleaseReason = "warm native session final cleanup failed";
          }
          await pendingRelease.finishRelease();
        }
      } finally {
        if (ownsPhysicalIngress && physicalIngressKey && executingNativeIngressAllocations.get(physicalIngressKey) === ownerToken) {
          executingNativeIngressAllocations.delete(physicalIngressKey);
        }
        if (executingNativeOwnerScopes.get(ownerScope) === ownerToken) {
          executingNativeOwnerScopes.delete(ownerScope);
        }
        if (
          ownsSessionScope &&
          sessionScopeId !== null &&
          executingRunnerdSessionScopes.get(sessionScopeId) ===
            input.execution.binding.runId
        ) {
          executingRunnerdSessionScopes.delete(sessionScopeId);
        }
        startup.resolve(null);
        startup.settle();
        if (nativeSessionStartups.get(runId) === startup) {
          nativeSessionStartups.delete(runId);
          setNativeExecutionActive(runId, false);
        }
      }
      if (startupUnsettled) throw new NativeStartupCleanupPendingError(startup.executionContext!.id,
        startup.executionContext!.deadlineAtMs, startup.leaseOwner!, startup.executionContext!.pluginSupported,
        input.runnerExecutionTarget?.kind === "remote" ? input.runnerExecutionTarget.leaseId ?? undefined : undefined);
    } finally {
      // Always hand the settling mark back, even if a cleanup step throws.
      const settledScope = nativeSessionScopeKey(input.execution);
      if (settlingNativeSessionScopes.get(settledScope) === runId) settlingNativeSessionScopes.delete(settledScope);
      releaseIdleSessionToolAuthority(settledScope);
    }
  }
}

async function executePaperclipNativeSessionWithinScope(
  input: Parameters<typeof executePaperclipNativeSession>[0],
  prepareAfterClaim?: () => Promise<Parameters<typeof executePaperclipNativeSession>[0]>,
  cleanupOnly = false,
  ownDiagnosticLease?: (lease: NativeDiagnosticLease) => void,
): Promise<AdapterExecutionResult> {
  // Drop this attempt's restart-recovery flush however it ends (a failure that
  // never finishes its trace included), without touching a newer attempt's.
  const runId = input.execution.binding.runId;
  const priorFlush = nativeRunRecoveryFlushers.get(runId);
  try {
    return await executePaperclipNativeSessionAttempt(input, prepareAfterClaim, cleanupOnly, ownDiagnosticLease);
  } finally {
    const current = nativeRunRecoveryFlushers.get(runId);
    if (current !== undefined && current !== priorFlush) nativeRunRecoveryFlushers.delete(runId);
  }
}

async function executePaperclipNativeSessionAttempt(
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
  const timeController = createRunPreparationTiming(input.execution.binding.runId, "native.controller");
  const target = input.runnerExecutionTarget;
  const portableTarget = target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask ? target : undefined;
  const companyId = input.execution.binding.companyId;
  const portablePreparationLeaseId = input.restartRecovery?.kind === "bootstrap_incomplete"
    ? input.restartRecovery.portablePreparationLeaseId : undefined;
  const targetLease = portableTarget?.leaseId ? (await input.db.select({
    metadata: environmentLeases.metadata, providerLeaseId: environmentLeases.providerLeaseId,
    ...(portablePreparationLeaseId ? { unlaunchedPortable: unlaunchedPortableTaskLease() } : {}),
  }).from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId), eq(environmentLeases.id, portableTarget.leaseId))))[0] : undefined;
  if (portablePreparationLeaseId && (portableTarget?.leaseId !== portablePreparationLeaseId || targetLease?.unlaunchedPortable !== true)) {
    throw remoteRecoveryLeaseMismatch("runner_verification", "plugin_task");
  }
  const replayPortablePreparation = portablePreparationLeaseId !== undefined;
  const canRecoverWarmOwner = !input.restartRecovery || replayPortablePreparation;
  if (input.useRunnerd) await timeController("warm_restore", () => restoreWarmRunnerdController(
    replayPortablePreparation ? { ...input, restartRecovery: undefined } : input));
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
    onFinish: () => {
      if (nativeRunRecoveryFlushers.get(traceRunId) === flushRecovery) nativeRunRecoveryFlushers.delete(traceRunId);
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
  const toolTrace = createNativeToolTrace(trace);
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
    const identity = readRunnerdDurableIdentity(scopedRunnerdStateRoot(input.execution));
    const durable = portableSource ? undefined : releasedDurableIdentity(identity);
    const target = input.runnerExecutionTarget;
    const source = portableSource ?? (durable && cachedReleasedOwner.pluginTaskId
      ? { taskId: cachedReleasedOwner.pluginTaskId, identity: durable } : undefined);
    if (source && target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId
      && (portableSource || target.sandboxLeaseAcquisition?.outcome === "created")
      && source.taskId !== target.sandboxLeaseAcquisition?.providerLeaseId) {
      const ownInstructionPreparation = cachedReleasedOwner.instructionPreparationRunId === input.execution.binding.runId
        && input.instructionWorkingCopy?.runId === input.execution.binding.runId;
      if ((cachedReleasedOwner.busy && !ownInstructionPreparation)
        || cachedReleasedOwner.preparingRunId && cachedReleasedOwner.preparingRunId !== input.execution.binding.runId
        || cachedReleasedOwner.instructionPreparationRunId && !ownInstructionPreparation
        || cachedReleasedOwner.closeOnReleaseReason) throw new Error("native_session_supervisor_busy");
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
          cachedReleasedOwner.closeOnReleaseReason = "released Runner local detach is unconfirmed";
          throw error;
        }
        forgetWarmNativeSession(nativeSessionScopeKey(input.execution), cachedReleasedOwner);
      } finally { cachedReleasedOwner.busy = wasBusy; }
    } else releasedWarmSource(input, cachedReleasedOwner.pluginTaskId ?? null);
  }
  let pluginCheckpointUnavailableConfirmed = false;
  let pluginCheckpointRetired = false;
  if (input.useRunnerd && canRecoverWarmOwner && !input.backend &&
      input.runnerExecutionTarget?.kind === "remote" &&
      input.execution.session.lifecyclePolicy.mode === "warm" &&
      !idleWarmNativeSessionOwnerRunId(input)) {
    const root = scopedRunnerdStateRoot(input.execution);
    const identity = readRunnerdDurableIdentity(root);
    const taskTarget = input.runnerExecutionTarget;
    if (taskTarget.transport === "sandbox" && taskTarget.runnerTask && taskTarget.leaseId &&
        durableIdentityMatchesSession(identity,input.execution) && identity.runId !== input.execution.binding.runId) {
      // Inspection can replace a stopped retained task before deciding between adoption and checkpoint recovery.
      if (!pluginTaskDescription || pluginTaskDescription.taskId !== taskTarget.sandboxLeaseAcquisition?.providerLeaseId) {
        const description = environmentTaskResultSchema.parse(await taskTarget.runnerTask({ kind: "describe" }));
        if (description.kind !== "description") throw new Error("Plugin Runner description unavailable");
        pluginTaskDescription = description;
      }
      if (taskTarget.sandboxLeaseAcquisition?.outcome !== "resumed" && !portableSource) {
        const recovered = await recoverPluginRunnerCheckpoint(input, root);
        if (recovered?.checkpointUnavailable) pluginCheckpointUnavailableConfirmed = true;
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
    if (durableIdentityMatchesSession(identity, input.execution) && identity.runId !== input.execution.binding.runId &&
        runnerdAuthorityLifecycleWithVerifiedBackup({ root, identity, execution: input.execution, allowVerifiedBackup: true }) !== "suspended") {
      remoteWarmRecovery = await inspectRemoteWarmSessionRecovery({
        db: input.db, execution: input.execution, target: input.runnerExecutionTarget, identity,
        portableSourceTaskId: portableSource?.taskId,
        readControlState: () => record(JSON.parse(readBoundedNativeFile(
          resolve(root, "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
          "runner_durable_identity_too_large").toString("utf8"))),
        matchesExecution: previous => matchesRemoteWarmExecution(previous, input.execution, input.toolRefreshOnResume),
        loadCheckpoint: previous => loadWarmNativeCheckpoint(previous, nativeSessionConfigDigest(previous, "remote"), "remote"),
        canReuseProcess: previous => !portableSource && !needsCoreGitHubAccess(input) &&
          nativeSessionConfigDigest(previous, "remote") === nativeSessionConfigDigest(input.execution, "remote") && canReuseNativeProcess(input,
          record(JSON.parse(readBoundedNativeFile(nativeSessionCheckpointPath(previous),
            NATIVE_WARM_CHECKPOINT_MAX_BYTES, "native_session_supervisor_checkpoint_too_large").toString("utf8"))).processConfigDigest),
      }) ?? undefined;
      if (remoteWarmRecovery) {
        const releasedSource = portableSource?.identity
          ?? (pluginTaskDescription?.releaseResumeVersion === 1 ? releasedDurableIdentity(identity) : undefined);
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
    const migration = await timeController("state_migration", () => migrateRunnerdStateRootForExecution({
      db: input.db,
      execution: input.execution,
      preparedExecutionAdmission: input.preparedExecutionAdmission,
      allowVerifiedBackup: input.runnerExecutionTarget?.kind === "remote",
      retainedWarmOwnerRunId: idleWarmNativeSessionOwnerRunId(input) ?? remoteWarmRecovery?.identity.runId,
      allowLocalRecovery: input.runnerExecutionTarget?.kind !== "remote",
      onLog: input.onLog,
      restartRecovery: input.restartRecovery,
      runnerExecutionTarget: input.runnerExecutionTarget,
      bootstrapRetryLeaseOwner: input.leaseOwner,
      pluginCheckpointUnavailableConfirmed,
    }));
    retainedTransition = migration.binding;
    pluginCheckpointRetired = migration.pluginCheckpointRetired;
  }
  const durableRunnerBinding = input.useRunnerd
    ? loadRunnerdDurableBinding(input.execution, retainedTransition)
    : null;
  const effectiveRunnerInstanceId =
    durableRunnerBinding?.runnerInstanceId ?? input.runnerInstanceId;
  if (effectiveRunnerInstanceId !== input.runnerInstanceId) {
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
  const leaseOwner =
    input.leaseOwner ?? `${effectiveRunnerInstanceId}:${randomUUID()}`;
  const controller = await currentNativeControllerIdentity();
  const controllerHostHash = (await currentControllerProcess()).hostHash;
  const executionLeaseTtlMs = input.runnerExecutionTarget?.kind === "remote"
    ? REMOTE_CONTROLLER_LEASE_MS : NATIVE_SESSION_EXECUTION_LEASE_TTL_MS;
  let attempt: number;
  let claimedStopCleanup = false;
  let controllerGeneration = 0;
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
          const coordinator = await tx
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
            .then((rows) => rows[0] ?? null);
          if (!coordinator)
            throw new Error("native_finalization_coordinator_missing");
          // A durable result means provider execution already completed. The
          // recovery/finalization path must reconcile it; never reacquire a
          // provider session and execute the turn a second time.
          if (coordinator.resultId)
            throw new NativeResultPendingFinalizationError();
          const boundRun = await tx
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
            .then((rows) => rows[0] ?? null);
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
          if (canRecoverWarmOwner && target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId &&
              ((retained?.pluginTaskId && idleWarmNativeSessionOwnerRunId(input) !== undefined) || remoteWarmRecovery?.releasedSource) &&
              (input.execution.provider.kind === "codex" || (input.execution.provider.kind === "acpx" && input.execution.provider.agent === "claude"))) {
            claimedStartupContext = new NativeExecutionContext(input.execution, Math.min(executionLeaseTtlMs,
              coldAdmissionTimeoutMs(input.execution.provider.kind, input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined, false)));
            nativeSessionStartups.get(input.execution.binding.runId)!.executionContext = claimedStartupContext;
          }
          const leaseNow = new Date();
          confirmedLeaseDeadline = performance.now() + executionLeaseTtlMs;
          currentControllerProcessStamp();
          const claimed = await tx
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
            .then((rows) => rows[0] ?? null);
          if (!claimed) throw new Error("native_session_lease_lost");
          const providerPackAdmission = prepareNativeProviderPackAdmission(coordinator.runId, boundRun.runnerProfileJson, providerPackAdmissionEpoch);
          providerPackAdmissionSource = providerPackAdmission.source;
          controllerGeneration = nextControllerGeneration;
          claimedStopCleanup = stopRecovery;
          await tx
            .update(heartbeatRuns)
            .set({
              nativePhase: "observed",
              nativePhaseUpdatedAt: leaseNow,
              runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) || ${JSON.stringify({ ...providerPackAdmission.patch,
                ...(claimedStartupContext ? { nativeStartupContext: { schema: "paperclip.native-startup-context.v1",
                  companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId, runId: input.execution.binding.runId,
                  contextId: claimedStartupContext.id, deadlineAtMs: claimedStartupContext.deadlineAtMs, leaseId: target?.kind === "remote" ? target.leaseId : null,
                  leaseOwner, controllerGeneration: nextControllerGeneration, attempt: nextAttempt } } : {}),
              })}::jsonb`,
              updatedAt: leaseNow,
            })
            .where(eq(heartbeatRuns.id, coordinator.runId));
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
    const history = await input.db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, input.execution.binding.companyId), eq(heartbeatRunEvents.runId, input.execution.binding.runId),
      or(sql`${heartbeatRunEvents.payload}->'prpEvent'->'payload'->>'kind' = 'usage'`,
        inArray(heartbeatRunEvents.eventType, ["turn.started", "turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted", "session.resumed"])),
    )).orderBy(heartbeatRunEvents.seq);
    for (const row of history) {
      const event = record(row.payload).prpEvent as PrpEvent;
      if (turnAccounting) turnAccounting.observe(event);
      else observeCursorCloudAccounting(event);
    }
  }
  let fallbackUsageRecorder: ReturnType<typeof createRunUsageRecorder> | undefined;
  const producerOwnsUsage = usesNativeUsageDelivery({ runnerd: input.useRunnerd === true,
    remote: input.runnerExecutionTarget?.kind === "remote", provider: input.execution.provider });
  const producerUsage = producerOwnsUsage ? await createNativeUsageDelivery(input.db, {
    companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
    runnerInstanceId: effectiveRunnerInstanceId, provider: input.execution.provider,
    billing: resolveNativeBilling(input.execution.provider, input.runnerEnvironment, input.billingIdentity),
  }) : undefined;
  const persistAccountingUsage = async (usage: Record<string, unknown> | null, complete: boolean) => {
    if (producerOwnsUsage) return;
    const accountingUsage = input.execution.provider.kind === "cursor_cloud" ? undefined : normalizeNativeUsage(usage, { inputIncludesCacheReads: input.execution.provider.kind === "codex" });
    const accountingCost = accountingUsage ? nativeUsageCostUsd(usage, input.execution.provider) : undefined;
    complete = complete && (cursorCloudAccounting !== null || accountingUsage !== undefined);
    const costStatus = cursorCloudAccounting !== null ? "unpriced" as const : complete && usage?.accountingCostIncomplete !== true
      ? input.execution.provider.kind === "aws_agentcore" ? "estimated" as const : undefined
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
    configDigest: nativeSessionConfigDigest(input.execution, input.runnerExecutionTarget?.kind ?? "local"),
    processConfigDigest: nativeProcessReuseKey(input) ?? null,
  };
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
          await recordNativeProviderPerformanceSpans(trace, parseProviderPerformanceSpans(event.payload, Date.now()));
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
          await emitStartupReuse(input.onEvent, "provider_session", { state: "fresh", reason: "created" });
          trace.setBudgetStart("cold");
          await trace.record({
            name: "runner.session.bootstrap",
            parentName: "runner.session.startup",
            startedAtMs: nativeSessionExecuteStartedAtMs,
            endedAtMs: milestoneAtMs,
          });
        }
        if (event.eventType === "session.resumed") {
          noteRunStartupSessionResumed(input.execution.binding.runId);
          await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
          trace.setBudgetStart("warm");
        }
        if (
          event.eventType === "turn.submitted" &&
          turnSubmittedAtMs === null
        ) {
          turnSubmittedAtMs = milestoneAtMs;
          // A recovered provider session does not emit session.started again. In
          // that case the first durable turn.submitted event is the earliest
          // transport-neutral proof that runnerd reattached to the exact
          // provider session and is ready for work. Keep that startup time out of
          // runner.turn.submit so cold-resume latency is visible as its own span.
          if (sessionStartedAtMs === null) {
            await trace.record({
              name: "runner.session.resume",
              parentName: "runner.session.startup",
              startedAtMs: nativeSessionExecuteStartedAtMs,
              endedAtMs: milestoneAtMs,
              attributes: {
                provider: input.execution.provider.kind,
                strategy: "exact_provider_session",
              },
            });
            sessionStartedAtMs = milestoneAtMs;
            sessionStartupMode = "resume";
          }
          await trace.record({
            name: "runner.turn.submit",
            parentName: "runner.session.startup",
            startedAtMs: sessionStartedAtMs,
            endedAtMs: milestoneAtMs,
          });
          if (runnerSessionStartupScope) {
            trace.annotate(runnerSessionStartupScope, {
              mode: sessionStartupMode ?? "bootstrap",
            });
            await trace.end(runnerSessionStartupScope, {
              endedAtMs: milestoneAtMs,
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
          await trace.record({
            name: "runner.turn.submitted_to_started",
            parentName: "agent.turn",
            startedAtMs: turnSubmittedAtMs ?? milestoneAtMs,
            endedAtMs: milestoneAtMs,
          });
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
  if (warmSessionId !== null && warmConfigDigest !== null && canRecoverWarmOwner) {
    const registered = warmNativeSessions.get(warmSessionId);
    const entry = registered && forgetUnretiredOwnerOnOtherSandbox(warmSessionId, registered, input.runnerExecutionTarget)
      ? undefined : registered;
    const releasedSource = entry?.released ? releasedWarmSource(input, entry.pluginTaskId ?? null) : undefined;
    if (entry || remoteWarmRecovery?.releasedSource) {
      if (input.execution.provider.kind === "codex" ||
          (input.execution.provider.kind === "acpx" && input.execution.provider.agent === "claude")) {
        executionContext = claimedStartupContext ?? new NativeExecutionContext(input.execution,
          Math.floor(Math.min(coldAdmissionTimeoutMs(input.execution.provider.kind, input.execution.provider.kind === "acpx" ? input.execution.provider.agent : undefined, false),
            startupForAdmission!.executionLeaseRenewal!.remainingMs())));
        startupForAdmission!.executionContext = executionContext;
        if (startupForAdmission!.stopRequested) executionContext.abort(new Error("native_session_cancelled"));
      }
      if (entry?.preparingRunId && entry.preparingRunId !== input.execution.binding.runId) throw new Error("native_session_supervisor_busy");
      if (entry) entry.preparingRunId = undefined;
      const taskTarget=input.runnerExecutionTarget;
      if ((entry?.pluginTaskId || remoteWarmRecovery?.releasedSource) && taskTarget?.kind === "remote" && taskTarget.transport === "sandbox" && taskTarget.runnerTask) {
        const priorDescription = pluginTaskDescription?.taskId === taskTarget.sandboxLeaseAcquisition?.providerLeaseId
          ? pluginTaskDescription : undefined;
        const description=priorDescription ?? environmentTaskResultSchema.parse(await (executionContext
          ? executionContext.wait(() => taskTarget.runnerTask!({kind:"describe"}, { executionContext }))
          : taskTarget.runnerTask({kind:"describe"})));
        if(description.kind !== "description") throw new Error("Plugin Runner description unavailable");
        pluginTaskDescription=description;
        if (executionContext && description.executionContextVersion === 1) executionContext.pluginSupported = true;
        else if (executionContext) await finishStartupContextForFallback();
      }
    }
    if (entry) {
      if (
        (entry.pluginTaskId !== undefined && (input.runnerExecutionTarget?.kind !== "remote" || input.runnerExecutionTarget.transport !== "sandbox" ||
          entry.pluginTaskId !== input.runnerExecutionTarget.sandboxLeaseAcquisition?.providerLeaseId)) ||
        entry.closeOnReleaseReason !== undefined ||
        entry.configDigest !== warmConfigDigest ||
        !canReuseNativeProcess(input, entry.processConfigDigest) ||
        (entry.pluginTaskId !== undefined && pluginTaskDescription?.configuredEnvironmentVersion === 1
          && pluginTaskSessionOwners.get(entry.session)?.configuredEnvironmentDelivered() === false
          && Object.keys(pluginTaskConfiguredEnvironment(input.runnerEnvironment)).length > 0) ||
        Boolean(entry.githubAccess) !== needsCoreGitHubAccess(input) ||
        entry.githubAccess?.ready === false ||
        (entry.githubAccess !== undefined && entry.githubAccess.duplexRequested !== adapterExecutionTargetEnablesSandboxDuplexBridge(input.runnerExecutionTarget))
      ) {
        await finishStartupContextForFallback();
        pluginTaskDescription=undefined;
        const preparedCopy = entry.instructionPreparationRunId === input.execution.binding.runId;
        if (entry.busy && !preparedCopy) throw new Error("native_session_supervisor_busy");
        if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
        entry.busy = true;
        entry.closeOnReleaseReason = "warm native session configuration changed";
        try {
          await retireWarmPredecessor(entry, entry.closeOnReleaseReason, { preserveInstructionsForRunId: input.execution.binding.runId });
          forgetWarmNativeSession(warmSessionId, entry);
        } finally { entry.busy = false; }
        if (preparedCopy) throw new Error("native_instruction_preparation_configuration_changed");
        if (input.useRunnerd && input.runnerExecutionTarget?.kind === "remote") {
          await refreshRetiredWarmOwnerProjection(controllerProjectionInput(input, { runId: entry.runId, issueId: entry.issueId }));
        }
        persistedWarmSession = loadWarmNativeCheckpoint(
          input.execution,
          warmConfigDigest,
          input.runnerExecutionTarget?.kind ?? "local",
        );
      } else {
        if (entry.busy && entry.instructionPreparationRunId !== input.execution.binding.runId) throw new Error("native_session_supervisor_busy");
        if (entry.instructionWorkingCopy?.runId && entry.instructionPreparationRunId !== input.execution.binding.runId) {
          throw new Error("native_instruction_materialization_not_claimed");
        }
        if (entry.instructionPreparationRunId !== undefined && await (executionContext
          ? executionContext.wait(() => entry.instructionWorkingCopy!.hasChanges()) : entry.instructionWorkingCopy!.hasChanges())) {
          entry.closeOnReleaseReason = "warm instruction copy changed during preparation";
          try {
            await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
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
        const relaunchOwner = reusingReleasedRunner && pluginTaskDescription?.resumeIdentityVersion === 1
          ? pluginTaskSessionOwners.get(entry.session) : undefined;
        if (relaunchOwner?.driver.releaseResume && releasedSource) {
          try {
            const checkpoint = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, input.runnerExecutionTarget?.kind ?? "local");
            const retired = checkpoint ? await entry.session.retireReleasedController?.() : null;
            if (retired) {
              if (canonicalJson(retired.source) !== canonicalJson(releasedSource)) throw new Error("native_session_released_source_mismatch");
              relaunchReleased = { owner: relaunchOwner, ...retired };
              existingWarmSession = undefined;
              persistedWarmSession = checkpoint;
            }
          } catch (error) {
            if (lifecyclePolicy.mode === "warm") {
              await releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true).catch(() => undefined);
            }
            throw error;
          }
        }
        const emitReuse = async () => {
          await emitStartupReuse(input.onEvent, "runner", relaunchReleased
            ? { state: "fresh", reason: "replacement" } : { state: "reused", reason: "verified_reuse" });
          executionContext?.assertOpen();
          await emitStartupReuse(input.onEvent, "provider_session", { state: "reused", reason: "verified_reuse" });
          trace.setBudgetStart("warm");
        };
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
      persistedWarmSession = loadWarmNativeCheckpoint(
        input.execution,
        warmConfigDigest,
        input.runnerExecutionTarget?.kind ?? "local",
      );
    }
  }
  if ((claimedStartupContext && executionContext !== claimedStartupContext) || (executionContext && !existingWarmSession && !remoteWarmRecovery?.releasedSource)) {
    await finishStartupContextForFallback();
  }
  async function resolvePendingGovernedWait(options: { midTurn?: boolean } = {}) {
    const handoff = await nativeCaseHandoffResult(input.db, { ...input.execution.binding,
      completionContract: input.execution.completionContract.contract });
    if (handoff) return handoff;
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
  const leaseRenewal = nativeSessionStartups.get(input.execution.binding.runId)?.executionLeaseRenewal;
  if (!leaseRenewal) throw new Error("native_session_renewal_owner_missing");
  try {
    const usesPluginTask = input.runnerExecutionTarget?.kind === "remote" && input.runnerExecutionTarget.transport === "sandbox" && !!input.runnerExecutionTarget.runnerTask;
    const prepareRunnerEnvironment = async () => {
      if (needsCoreGitHubAccess(input) && input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8") {
        if (!input.execution.workspace.cwd) throw new Error("native_workspace_required");
        githubAccess ??= await timeController("github_access", () => createNativeGitHubAccess({
          scope: input.execution.binding,
          target: input.runnerExecutionTarget,
          cwd: input.execution.workspace.cwd!,
          env: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment),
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
      && input.runnerExecutionTarget?.kind === "remote"
      && (input.execution.provider.kind === "codex" || input.execution.provider.kind === "opencode")
      && input.execution.schema !== "paperclip.native-execution-input.v6"
      && input.execution.schema !== "paperclip.native-execution-input.v8";
    if (!overlapGitHubPreparation) {
      if (executionContext) await executionContext.wait(prepareRunnerEnvironment); else await prepareRunnerEnvironment();
    }
    const resolveWake = () => timeController("wake_binding", () => resolveCurrentWakeCommentsBinding(input.db, input.execution.binding));
    const expectedCurrentWakeComments = await (executionContext ? executionContext.wait(resolveWake) : resolveWake());
    let remoteWarmRecoveryPending = remoteWarmRecovery !== undefined;
    const beginRetainedRunAttachment = (session: NativeSession) => () => {
      session.beginRunAttachment?.({ identity: { runId: input.execution.binding.runId, sessionId: session.identity().sessionId,
        companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId, agentId: input.execution.binding.agentId } });
    };
    const createExecutionBackend = () => createRunnerdBackend({
      ...input,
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
      // Durable scope and prior-run verification use the controller's
      // canonical workspace identity. createRunnerdBackend separately
      // projects remoteCwd into the provider execution boundary.
      execution: input.execution,
      runnerInstanceId: effectiveRunnerInstanceId,
      pluginTaskDescription,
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
    const releasedRecovery = remoteWarmRecovery;
    if (releasedRecovery?.releasedSource && releasedRecovery.releasedSourceRunner && releasedRecovery.reuseProcess
        && !releasedRecovery.portableSourceTaskId && pluginTaskDescription?.resumeIdentityVersion === 1 && warmConfigDigest !== null) {
      const checkpoint = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, "remote");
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
    let runnerdBackend =
      input.useRunnerd && input.backend === undefined
        ? await timeController("backend_setup", () => executionContext ? executionContext.wait(createExecutionBackend) : createExecutionBackend())
        : null;
    let releasedRecoveryUnavailable: Error | undefined;
    let recovered: Awaited<ReturnType<NonNullable<NonNullable<typeof runnerdBackend>["recoverSession"]>>> | undefined;
    if (remoteWarmRecovery) {
      const recovery = remoteWarmRecovery;
      if (executionContext) await executionContext.wait(() => recovery.revalidate(leaseOwner));
      else await recovery.revalidate(leaseOwner);
      try {
        recovered = await runnerdBackend?.recoverSession?.(remoteWarmRecovery.checkpoint, {
          signal: executionContext?.signal ?? new AbortController().signal,
        });
      } catch (error) {
        if (!recovery.releasedSource || !(error instanceof Error) || error.message !== "native_runner_reuse_unavailable") throw error;
        releasedRecoveryUnavailable = error;
      }
    }
    if (remoteWarmRecovery && !releasedRecoveryUnavailable) {
      if (!recovered?.recovered || !recovered.session) {
        throw new Error(
          "runner_state_identity_mismatch: remote_warm_session_unproven",
          recovered?.cause !== undefined ? { cause: recovered.cause } : undefined,
        );
      }
      const movedSession = remoteWarmRecovery.portableSourceTaskId !== undefined;
      // A portable resume already starts a new Runner. Its run attachment
      // prepares the current tools and runtime on the verified target.
      if (movedSession || remoteWarmRecovery.reuseProcess) {
        existingWarmSession = recovered.session;
        await emitStartupReuse(input.onEvent, "runner", movedSession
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
        const verifiedConfigDigest = nativeSessionConfigDigest(remoteWarmRecovery.previousExecution, "remote");
        persistWarmNativeCheckpoint(remoteWarmRecovery.previousExecution, verifiedConfigDigest, await recovered.session.snapshot());
        persistedWarmSession = loadWarmNativeCheckpoint(input.execution, verifiedConfigDigest, "remote");
        runnerdBackend = await createRunnerdBackend({
          ...input,
          pluginTaskDescription: undefined,
          onDiagnosticLease: ownDiagnosticLease,
          providerPackAdmissionSource,
          recoveryPurpose: claimedStopCleanup ? "stop_cleanup" : "execution",
          onAccountingEvent: producerUsage?.capture,
          runnerInstanceId: effectiveRunnerInstanceId,
          controllerPersistence: input.runnerExecutionTarget?.kind === "remote" ? { bootId: controller.bootId } : undefined,
          durableEnvironmentLeaseId: durableRunnerBinding?.environmentLeaseId,
          trace,
          toolTrace,
        });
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
    let remoteCleanupLease = await readRemoteCleanupLease();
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
      pluginTaskDescription = description;
      await finishStartupContextForFallback();
      persistedWarmSession = loadWarmNativeCheckpoint(input.execution, warmConfigDigest, target.kind);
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
          const stateLossCheckpoint = pluginCheckpointRetired && !existingWarmSession
            ? (persistedWarmSession ?? await controlPlane.loadSessionCheckpoint())
            : null;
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
                opencodeEnvironment: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment),
                acpxEnvironment: resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment),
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
                if (existing) {
                  if (existing.ownerToken !== warmSessionOwnerToken) {
                    throw new Error("native_session_supervisor_busy");
                  }
                  if (existing.session !== session) {
                    existing.sessionCheckpointPersisted = runnerdBackend?.sessionCheckpointPersisted;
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
    // closes HTTP admission before it drains runs. For a local Runner, keep the
    // claim for the drain to suspend: the next controller proves the Runner
    // process identity and adopts the run without spending a failure or a
    // same-run retry. A remote Runner has no process evidence on this host, so
    // it keeps the bootstrap retry below.
    if (nativeRunsDetachingForRestart.has(input.execution.binding.runId)
      || (error instanceof LocalRuntimeApiListenerClosedError && input.runnerExecutionTarget?.kind !== "remote")) {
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
      if (!startupUnsettled && protocolIntegrityFailure === null && error instanceof Error &&
          (stoppedBeforeFirstTurn || error instanceof NativePermissionDeclinedError || error instanceof NativeCancellationPendingRecoveryError || error.message === "native_finalization_missing: session returned no semantic result")) {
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
        // resume continues it (budget-resume-continuation.ts).
        const governancePauseStop = !!stoppedRun && hasAcknowledgedNativeRunStopReceipt(stoppedRun)
          && isGovernancePauseStop({ status: "cancelled", resultJson: stoppedRun.resultJson });
        if (stoppedRun && (pendingStartupStop || hasAcknowledgedNativeStopIntent(stoppedRun) || hasAcknowledgedNativeReassignmentStopIntent(stoppedRun)
          || governancePauseStop || hasAcknowledgedNativeLifecycleStopIntent(stoppedRun)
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
      if (turnStartedAtMs === null && isRunnerRevisionMismatch(error)) {
        // A Runner revision mismatch from plugin describe/prepare/submit happens
        // before any Runner or provider turn starts: settle this exact pre-turn
        // coordinator claim (preserving any existing result or competing owner)
        // so the scheduled runner_revision_wait successor is not held by
        // predecessor_cleanup_pending.
        const [settled] = await writeExecutionControl(input.db, [DELIVERY_QUEUES.executionFinalization, DELIVERY_QUEUES.accounting], tx => tx.update(nativeRunFinalizations).set({
          phase: "terminal_failure",
          failureCode: RUNNER_REVISION_MISMATCH_CODE,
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
        await trace.finish("ok");
        throw error;
      }
      const now = new Date();
      const startupClassifiedFailureCode = nativeSessionFailureSourceCode(error,
        attemptDiagnosticLeases.some(lease => lease.sandboxDiskFullObserved()));
      // A timed-out session.open may still have opened a provider session
      // before its runner stopped. The same-run retry must not reuse it.
      const classifiedFailureCode = startupClassifiedFailureCode === "provider_session_open_timeout" &&
        !prepareNativeSessionOpenTimeoutRetry(input.execution, input.runnerExecutionTarget?.kind !== "remote")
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
      const sourceFailureCode =
        classifiedFailureCode === "native_event_replay_conflict"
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
                environmentLeaseId:
                  (input.runnerExecutionTarget?.kind === "remote"
                    && input.runnerExecutionTarget.transport === "sandbox"
                    && input.runnerExecutionTarget.runnerTask
                    ? input.runnerExecutionTarget.leaseId
                    : undefined)
                  ?? durableRunnerBinding?.environmentLeaseId
                  ?? input.execution.binding.executionWorkspaceId,
                runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
                turnId: `turn-${input.execution.binding.runId}`, itemId: `item-${input.execution.binding.runId}` },
              transientIngressFailure: sourceFailureCode === "runner_ingress_acquisition_failed" && error instanceof NativeRunnerIngressAcquisitionError
                && (error.failure.httpStatus === 429 || error.failure.httpStatus >= 500),
            } : undefined;
      const recoveryEvidence = await nativeProviderRecoveryEvidence({
        db: input.db,
        runId: input.execution.binding.runId,
        executionTargetKind: input.runnerExecutionTarget?.kind ?? "local",
        sourceFailureCode,
        bootstrap,
      });
      const adoptedRunnerUnanswered = input.runnerExecutionTarget?.kind === "remote"
        && input.restartRecovery?.kind === "reattach_remote_runner"
        && input.restartRecovery.remote.kind !== "plugin_task" && nativeRecoveryCommandUnanswered(error);
      const disposition = nativeUnansweredRunnerReplacementDisposition(nativeSessionFailureDisposition(
        attempt,
        now,
        sourceFailureCode,
        { freshBootstrap: bootstrap !== undefined },
      ), {
        attempt, now, adoptedRunnerUnanswered,
        replacing: input.restartRecovery?.kind === "reattach_remote_runner" && input.restartRecovery.replaceUnansweredRunner === true,
      });
      const phase =
        recoveryEvidence.recoveryMode === "ambiguous_state"
          ? ("terminal_failure" as const)
          : disposition.phase;
      const failureCode =
        recoveryEvidence.recoveryMode === "ambiguous_state"
          ? sourceFailureCode
          : disposition.failureCode;
      const providerRefusedResume = sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE && !input.restartRecovery
        && error instanceof Error && runAttachRefusedSavedSession(error.message)
        && await controlPlane.provesNoRunProviderWork({ signal: AbortSignal.timeout(30_000) }).catch(() => false);
      const providerFailure = providerFailureFromError(error);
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
      const message = nativeStartupFailureMessage(sourceFailureCode, originalMessage, providerFailure);
      const sanitizedStderrTail = originalMessage.slice(-4_096);
      const remoteRunnerRecovery = readRemoteRunnerRecoveryError(error);
      const pluginTaskError = readPluginTaskError(error);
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
            sourceFailureCode, bootstrap });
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
          (instructionCopy.checkpointWarm ? !await timeController("instruction_checkpoint", () => instructionCopy.checkpointWarm!()) : await timeController("instruction_changes", () => instructionCopy.hasChanges())));
      } catch (error) {
        await releaseWarmNativeSession(warmSessionId, warmSessionOwnerToken, lifecyclePolicy.idleTimeoutMs, true)
          .catch(() => undefined);
        throw error;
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
      if (collectInstructions && !collectedByOwner) await timeController("instruction_collection", () => instructionCopy!.collectStopped());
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
  const adapterResult: AdapterExecutionResult = {
    exitCode: terminal.runTerminalState === "succeeded" ? 0 : 1,
    signal: null,
    timedOut: false,
    errorMessage:
      terminal.runTerminalState === "succeeded"
        ? null
        : providerFailure?.errorMessage ?? explainNativeTurnFailure(unclassifiedTurnFailure)?.error
          ?? `Native session ${terminal.runTerminalState}`,
    ...(providerFailure ? { errorCode: providerFailure.errorCode } : {}),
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
      ? input.execution.provider.kind === "aws_agentcore" ? "estimated" : undefined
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
  await trace.finish(
    terminal.runTerminalState === "succeeded" ? "ok" : "failed",
  );
  return adapterResult;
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
const RUNNERD_BINARY_CONTRACT_VERSION = 2;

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
      ? await sha256FileStreamed(request.path)
      : await sha256DirectoryTreeStreamed(request.path, unsupportedProviderDistEntry);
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
  requiredMode: "dial_wss" | "listen_ws",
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

export async function stageRemoteRunnerFile(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  sourcePath: string;
  targetPath: string;
  mode: number;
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

export async function stageRemoteRunnerDirectory(input: {
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  runner: CommandManagedRuntimeRunner;
  sourcePath: string;
  targetPath: string;
  mode: number;
  excludeEntries?: readonly string[];
}): Promise<void> {
  const excludeArgs = archiveExcludeArgs(input.excludeEntries ?? []);
  if (input.runner.syncIn) {
    let stagingRoot: string | null = null;
    let sourcePath = input.sourcePath;
    try {
      if (excludeArgs.length > 0) {
        stagingRoot = mkdtempSync(join(tmpdir(), "paperclip-runner-restore-"));
        const archive = await execFileBuffered(
          "tar",
          [...excludeArgs, "--no-xattrs", "-czf", "-", "-C", input.sourcePath, "."],
          {
            maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env, COPYFILE_DISABLE: "1" },
          },
        );
        await execFileBuffered("tar", ["-xzf", "-", "-C", stagingRoot], {
          input: archive,
          maxBuffer: 64 * 1024 * 1024,
        });
        sourcePath = stagingRoot;
      }
      await input.runner.syncIn([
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
      ]);
    } finally {
      if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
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
    const result = await remoteCommandRunner.execute({
      command: "sh",
      args: [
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
        const preinstalledManifest = await measureNativeRunnerSpan(
          input.trace,
          "provider_pack.verify_preinstalled",
          () => verifyRemoteProviderPack(preinstalledProviderPack, true),
        );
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
      },
    }),
    stageAndVerify: async () => {
      if (!configuredProviderPackRoot) {
        throw new Error("runner_remote_provider_artifact_incompatible: install the matching Paperclip package and Daytona image; the image provider pack did not match the bundled release identity");
      }
      if (!remoteCommandRunner.syncIn) {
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
            `tar -xf '${escapedArchive}' -C '${escapedSnapshot}'`,
        ],
        bypassSession: true,
        timeoutMs: 120_000,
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
      }
    }
    try {
      await input.runner.syncOut([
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
      ]);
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
const REMOTE_RUNNER_PROCESS_POLL_MS = 1_000;

// Linux boot identity plus start ticks identifies a process generation across
// PID reuse. exec preserves both the launch shell's PID and its start ticks.
const REMOTE_RUNNER_PROCESS_FINGERPRINT_SCRIPT =
  "process_fingerprint=$(node -e 'const fs=require(\"node:fs\");try{const stat=fs.readFileSync(\"/proc/\"+process.argv[1]+\"/stat\",\"utf8\");const end=stat.lastIndexOf(\") \");const ticks=stat.slice(end+2).trim().split(/\\s+/)[19];const boot=fs.readFileSync(\"/proc/sys/kernel/random/boot_id\",\"utf8\").trim();if(end<0||!/^\\d+$/.test(ticks||\"\")||!/^[-a-fA-F0-9]+$/.test(boot))process.exit(4);process.stdout.write(\"linux:\"+boot+\":\"+ticks)}catch{process.exit(4)}' \"$pid\")";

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
  'started_at=$(date -u +"%Y-%m-%dT%H:%M:%S.%3NZ"); pid=$$; process_fingerprint=""; if ' +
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
    (processStartFingerprint !== undefined && !/^linux:[0-9a-f-]+:[0-9]+$/.test(processStartFingerprint))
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

function remoteRunnerStateDirectory(remoteCwd: string, normalizedSessionId: string) {
  return posix.join(remoteCwd, ".paperclip-runtime", "paperclip-runner", "sessions",
    createHash("sha256").update(normalizedSessionId).digest("hex"), "runner");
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
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) {
    throw remoteRecoveryLeaseMismatch("runner_verification", "target");
  }
  const mismatch = claim.runId !== input.runId ? "run_id" as const
    : identity.runId !== input.runId ? "identity_run_id" as const
    : identity.normalizedSessionId !== input.normalizedSessionId ? "identity_session_id" as const
    : claim.remote.providerLeaseId !== target.sandboxLeaseAcquisition?.providerLeaseId ? "provider_lease_id" as const
    : target.sandboxLeaseAcquisition?.outcome === "replacement" ? "replacement_sandbox" as const
    : claim.remote.remoteCwd !== target.remoteCwd ? "remote_cwd" as const : null;
  if (mismatch) throw remoteRecoveryLeaseMismatch("runner_verification", mismatch);
  const runner = target.runner;
  const probeDeadline = Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY,
    Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS);
  const stall = input.stall ?? remoteRunnerPluginStall(input.recoveryDeadline);
  const stateDirectory = remoteRunnerStateDirectory(target.remoteCwd, input.normalizedSessionId);
  const runnerState = await readRemoteRunnerState({ runner, stateDirectory, recoveryDeadline: probeDeadline, stall });
  if (input.requireIdle && (runnerState.lifecycle !== "ready" ||
      !Array.isArray(runnerState.outbox) || runnerState.outbox.length !== 0 || runnerState.pendingTerminalDelivery !== null)) {
    throw new Error("runner_state_identity_mismatch: remote_warm_session_not_idle");
  }
  for (const field of REMOTE_RUNNER_IDENTITY_FIELDS) {
    if (
      typeof identity[field] !== "string" ||
      !identity[field] ||
      runnerState[field] !== identity[field]
    ) {
      throw new Error("runner_remote_recovery_identity_mismatch");
    }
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
    unansweredRunnerProgress?: UnansweredRunnerProgressProbe; admittedAttemptLimit?: number },
): Promise<Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>> | undefined> {
  const recoveryDeadline = Math.min(input.recoveryDeadline ?? Number.POSITIVE_INFINITY,
    Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS);
  const stall = input.stall ?? remoteRunnerPluginStall(input.recoveryDeadline);
  const target = input.target;
  const replaceUnanswered = input.claim.replaceUnansweredRunner === true
    && input.providerAttempt <= NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1
    && target?.kind === "remote" && target.transport === "sandbox" && Boolean(target.runner);
  let verified: Awaited<ReturnType<typeof verifyRemoteRunnerReattachment>>;
  try {
    verified = await verifyRemoteRunnerReattachment({ ...input, recoveryDeadline, stall });
  } catch (error) {
    const diagnostic = readRemoteRunnerRecoveryError(error);
    const exitedBeforeSessionOpen = input.claim.exitedBeforeSessionOpen === true;
    const freshBootstrap = diagnostic !== null && exitedRunnerRequestedFreshBootstrap(diagnostic);
    const attemptLimit = Math.max(input.admittedAttemptLimit ?? 0, freshBootstrap && input.claim.replaceUnansweredRunner === true
      ? NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1 : NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT);
    if (input.providerAttempt > attemptLimit || diagnostic?.stage !== "process_verification" ||
        diagnostic.reason !== "process_not_running" ||
        (!exitedBeforeSessionOpen && !freshBootstrap &&
          (diagnostic.runnerLifecycle !== "suspended" || diagnostic.runnerSettled !== true)) ||
        target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) throw error;
    const state = await readRemoteRunnerState({ runner: target.runner,
      stateDirectory: remoteRunnerStateDirectory(target.remoteCwd, input.normalizedSessionId), recoveryDeadline, stall });
    if (REMOTE_RUNNER_IDENTITY_FIELDS.some(field => state[field] !== input.identity[field])) throw error;
    if (freshBootstrap ? !runnerStateRequestsFreshBootstrap(state) : exitedBeforeSessionOpen ? !runnerStateAllowsFreshStart(state)
      : state.lifecycle !== "suspended" || !describeExitedRemoteRunner(state).runnerSettled) throw error;
    return undefined;
  }
  if (!replaceUnanswered) return verified;
  if (!input.unansweredRunnerProgress) return undefined;
  const progress = await observeUnansweredRunnerProgress({ runner: target.runner!,
    stateDirectory: remoteRunnerStateDirectory(target.remoteCwd, input.normalizedSessionId), identity: input.identity,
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

function runnerStateAllowsFreshStart(state: Record<string, unknown>): boolean {
  return ["ready", "suspended", "connecting"].includes(String(state.lifecycle))
    && state.pendingTerminalDelivery == null && state.pendingProviderCleanup == null && state.warmTransition == null;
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
    throw new Error("native_runner_staged_attachment_recovery_unproven");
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
  if (state.lifecycle !== "suspended") return verify();
  const settled = (value: Record<string, unknown>) => sameIdentity(value) && value.lifecycle === "suspended" &&
    Array.isArray(value.outbox) && value.outbox.length === 0 && value.pendingTerminalDelivery == null &&
    value.pendingProviderCleanup == null && value.warmTransition == null;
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
}): Promise<{ pid: number; startedAt: string; processStartFingerprint?: string }> {
  let deadline = Date.now() + REMOTE_RUNNER_PROCESS_IDENTITY_WAIT_MS;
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
        timeoutMs: 2_000,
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
            deadline: Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS,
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
  executionContext?: NativeExecutionContext;
  casesEnabled?: boolean;
  responsibilitiesEnabled?: boolean;
  toolRefreshOnResume?: boolean;
  db: Db;
  providerPackAdmissionSource?: NativeProviderPackAdmissionSource;
  controllerPersistence?: { bootId: string; runnerArtifact?: { version: string; digest: string } };
  onAccountingEvent?: (event: PrpEvent) => Promise<void>;
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerInstanceId: string;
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
        onLog: input.onLog,
        restartRecovery: input.restartRecovery,
        runnerExecutionTarget: input.runnerExecutionTarget,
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
  const requiredMode = resolveRemoteRunnerTransportMode({ target, runnerIngressAuthorized: input.runnerIngressAuthorized === true });
  const artifact = input.controllerPersistence?.runnerArtifact ?? readRunnerdArtifactBinding(runnerBinary);
  const prepare = async () => {
    if (input.restartRecovery?.kind === "reattach_remote_runner" && input.controllerPersistence?.runnerArtifact) return;
    if (input.restartRecovery?.kind !== "reattach_remote_runner") {
      if (!input.runnerRemoteBinaryPath?.trim()) {
        const platform = await runner.execute({ command: "sh", args: ["-c", "uname -s; uname -m"], bypassSession: true, timeoutMs: 10000 });
        const [os, arch] = platform.stdout.trim().split(/\r?\n/);
        if (platform.exitCode !== 0 || platform.timedOut || os !== (process.platform === "darwin" ? "Darwin" : "Linux")
          || ![process.arch === "x64" ? "x86_64" : "aarch64", process.arch].includes(arch)) {
          throw new Error("runner_remote_artifact_platform_mismatch: configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH for the sandbox platform");
        }
      }
      await stageRemoteRunnerFile({ target, runner, sourcePath: runnerBinary, targetPath: remoteBinary, mode: 0o700 });
    }
    const metadata = await runner.execute({ command: remoteBinary, args: ["--build-metadata"], bypassSession: true, timeoutMs: 30000 });
    if (metadata.exitCode !== 0 || metadata.timedOut) throw new Error("runner_remote_artifact_verification_failed");
    assertRemoteRunnerBuildMetadata(JSON.parse(metadata.stdout), requiredMode, muse ? "muse_external_v1" : input.execution.provider.kind === "grok_bot" ? "grok_bot_mcp" : "openai_dot_mcp");
    const checksum = await runner.execute({ command: "sh", args: ["-c",
      'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi', "paperclip-dot-artifact", remoteBinary],
      bypassSession: true, timeoutMs: 10000 });
    if (checksum.exitCode !== 0 || checksum.timedOut || `sha256:${checksum.stdout.trim().split(/\s+/)[0]}` !== artifact.digest) {
      throw new Error("runner_remote_artifact_verification_failed");
    }
  };
  const readProviderState = async () => {
    const result = await runner.execute({ command: "sh", args: ["-c",
      'set -eu; if test ! -e "$1" && test ! -L "$1"; then exit 3; fi; test -f "$1" && test ! -L "$1"; test "$(wc -c < "$1")" -le 33554432; base64 < "$1"',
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
    process: { runnerStateDirectory, runnerProcessLauncher, adoptExistingRunner },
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
};

async function createRunnerdBackendWithinSessionClaim(
  input: Parameters<typeof createRunnerdBackend>[0],
  sessionScopeId: string,
  retainedTransition?: VerifiedWarmTransitionBinding,
): Promise<ManagedRunnerdBackend> {
  const timeController = createRunPreparationTiming(input.execution.binding.runId, "native.controller");
  if ("runtimeContext" in input.execution) {
    await rehydratePinnedInstructionAsset(input.db, input.execution.binding, input.execution.runtimeContext).catch(() => undefined);
  }
  let recoveryPending = retainedTransition !== undefined;
  const target = input.runnerExecutionTarget ?? { kind: "local" as const };
  const remoteTarget = target.kind === "remote" ? target : null;
  const cloudArtifactRoot = input.execution.provider.kind === "cursor_cloud" ? join(runnerdStateRoot(input.execution), "cursor-cloud", "artifacts") : undefined;
  if (input.execution.provider.kind === "cursor_cloud" && remoteTarget) throw new Error("cursor_cloud_local_controller_required");
  const rawPluginTask = remoteTarget?.transport === "sandbox" ? remoteTarget.runnerTask : undefined;
  const pluginTask = rawPluginTask && input.executionContext ? (operation: unknown, options?: { expectedTaskId?: string }) => {
    const startupOperation = ["describe", "prepare", "check_project_auth", "connection"].includes(String(record(operation).kind));
    if (startupOperation) input.executionContext?.signal.throwIfAborted();
    return rawPluginTask(operation, { ...options,
      ...(input.executionContext?.active && startupOperation ? { executionContext: input.executionContext } : {}) });
  } : rawPluginTask;
  let runnerControlPlane: DurablePrpControlPlane | undefined;
  if (pluginTask && input.runnerIngressAuthorized !== true) throw new Error("runner_ingress_unavailable");
  if (pluginTask && (input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8")) {
    throw new Error("Plugin Runner tasks require a workspace session");
  }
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
  const currentWakeComments = await timeController("wake_binding", () => resolveCurrentWakeCommentsBinding(
    input.db,
    input.execution.binding,
  ));
  const pinnedSkills = new Set("runtimeContext" in input.execution ? input.execution.runtimeContext.skills.map((skill) => skill.key) : []);
  const connectorAssignments = input.execution.provider.kind !== "muse" ? connectorToolDefinitionsForSkills(pinnedSkills) : [];
  const reviewRun = await input.db.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, input.execution.binding.runId),
      eq(heartbeatRuns.companyId, input.execution.binding.companyId),
    )).limit(1).then((rows) => rows[0]);
  const nativeReview = readNativeReviewAssignmentContext(reviewRun?.contextSnapshot);
  if (nativeReview && !await getNativeReviewAssignment(input.db, {
    ...input.execution.binding, contextSnapshot: nativeReview,
  })) throw new Error("native_review_assignment_no_longer_available");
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
  const earlyPluginTaskOwner = pluginTask && remoteTarget?.transport === "sandbox" && input.beginRetainedRunAttachment
    && input.retainedPluginTaskOwner && !input.remoteWarmRecovery && !input.restartRecovery
    ? pluginTaskOwner = preparePluginTaskOwner().then(prepared => { input.beginRetainedRunAttachment!(); return prepared; })
    : undefined;
  const [preparedEnvironment, preparedAssignedMcp, preparedPluginTaskOwner] = await Promise.allSettled([
    Promise.resolve().then(() => input.prepareRunnerEnvironment?.() ?? input.runnerEnvironment),
    Promise.resolve().then(() => !nativeReview && !firstPartyOnly && !museRuntime && assignedMcpUrl && assignedMcpToken
      ? timeController("assigned_mcp", () => createAssignedMcpTools({
        gateway: getAssignedMcpGateway(input.db),
        gatewayPublicId: assignedGatewayPublicId!,
        bearerToken: assignedMcpToken,
        companyId: input.execution.binding.companyId,
        workMode: input.execution.task.workMode,
        ...(input.execution.provider.kind === "opencode" ? { delivery: "on_demand" as const } : {}),
      }))
      : undefined),
    earlyPluginTaskOwner,
  ]);
  if (preparedEnvironment.status === "rejected") throw preparedEnvironment.reason;
  if (preparedAssignedMcp.status === "rejected") throw preparedAssignedMcp.reason;
  if (preparedPluginTaskOwner.status === "rejected") throw preparedPluginTaskOwner.reason;
  const runnerEnvironment = preparedEnvironment.value;
  const assignedMcpTools = preparedAssignedMcp.value;
  const dotAttachmentActor = input.execution.schema === "paperclip.native-execution-input.v6"
    ? await input.db.select({ config: agents.adapterConfig }).from(agents).where(and(
        eq(agents.id, input.execution.binding.agentId), eq(agents.companyId, input.execution.binding.companyId),
      )).limit(1).then(rows => rows[0]) : undefined;
  input.executionContext?.signal.throwIfAborted();
  const authority = new PaperclipRunnerToolAuthority(input.db, {
    apiUrl: resolveLocalRuntimeApiUrl(),
    runAttachReservedBytes: nativeRunAttachReservedBytes(input.execution),
    casesEnabled: input.casesEnabled === true,
    responsibilitiesEnabled: input.responsibilitiesEnabled === true,
    ...(nativeReview ? { nativeReview } : {}),
    connectorAssignments,
    assignedMcpTools,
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
    externalAuthorizingUserId: input.execution.provider.kind === "muse"
      ? await museRunnerBroker(input.db).authorizingUserIdForBinding(input.execution.provider.binding) : undefined,
    assertBridgeAuthority: input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8" ? (database = input.db) => assertExternalNativeRunAuthority(input.db, input.execution, database) : undefined,
    workspaceRoot: cloudArtifactRoot ?? input.dotWorkspaceRoot ?? remoteTarget?.remoteCwd ?? input.execution.workspace.cwd ?? undefined,
    executionTargetKind: target.kind,
    installRemoteArtifact: !pluginTask && remoteTarget && remoteCommandRunner
      ? createArtifactInstaller(remoteTarget.remoteCwd, remoteCommandRunner) : undefined,
    imageGeneration: nativeReview || pluginTask ? undefined
      : imageGenerationBindingForRun({ providerKind: input.execution.provider.kind, contextSnapshot: reviewRun?.contextSnapshot }),
    readRemoteWorkspaceFile: !pluginTask && remoteTarget && remoteCommandRunner
      ? (file) => readVerifiedRemoteWorkspaceFile({ runner: remoteCommandRunner, workspaceRoot: remoteTarget.remoteCwd, ...file })
      : undefined,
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
  );
  let dynamicTools: Awaited<
    ReturnType<SessionAuthorityEpoch["definitions"]>
  >;
  try {
    dynamicTools = await timeController("tool_authority", () => authorityEpoch.definitions());
    input.executionContext?.signal.throwIfAborted();
  } catch (error) {
    authorityEpoch.revoke();
    throw error;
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
  const recoveryUsage = input.onAccountingEvent && recoveryUsageIdentity
    ? createNativeRecoveryUsageDelivery({
        db: input.db, execution: input.execution, sourceIdentity: { ...recoveryUsageIdentity },
        matchesExecution: previous => input.remoteWarmRecovery
          ? matchesRemoteWarmExecution(previous, input.execution, input.toolRefreshOnResume)
          : nativeSessionScopeKey(previous) === nativeSessionScopeKey(input.execution) &&
            nativeSessionConfigDigest(previous, target.kind) === nativeSessionConfigDigest(input.execution, target.kind),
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
  async function preparePluginTaskOwner() {
    if (!pluginTask || remoteTarget?.transport !== "sandbox" || input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
      throw new Error("Plugin Runner tasks require a workspace session");
    }
    const { root, durableIdentity, durableBinding } = durableState ??= readDurableState();
    const provider = input.execution.provider;
    if (provider.kind !== "codex" && provider.kind !== "opencode" && provider.kind !== "acpx") throw new Error("Plugin Runner tasks require a workspace harness");
    if (input.restartRecovery?.kind === "reattach_remote_runner") {
      await assertPluginTaskReattachmentBinding(input, remoteTarget, durableBinding ? durableIdentity : null);
    }
    let priorDescription = input.pluginTaskDescription?.taskId === remoteTarget.sandboxLeaseAcquisition?.providerLeaseId
      ? input.pluginTaskDescription : undefined;
    if (remoteTarget.sandboxLeaseAcquisition?.outcome === "resumed" && !durableBinding && !input.retainedPluginTaskOwner && !input.remoteWarmRecovery
      && !input.relaunchReleased) {
      // A new logical session (including fresh retries) cannot inherit the old process authority.
      await pluginTask({kind:"stop"});
      const stopped=environmentTaskResultSchema.parse(await pluginTask({kind:"status"}));
      if(stopped.kind!=="status" || stopped.executionStopped!==true) throw new Error("Plugin Runner termination is unconfirmed; reconcile the saved task");
      await pluginTask({kind:"complete"});
      priorDescription = undefined;
    }
    const description = priorDescription ?? environmentTaskResultSchema.parse(await pluginTask({ kind: "describe" }));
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

    const resumeFrom = !retainedOwner && !adopting && !input.relaunchReleased && prior && prior.environmentLeaseId !== remoteTarget.leaseId
      ? await resolvePluginTaskResume(input.db, { companyId: input.execution.binding.companyId,
          leaseId: remoteTarget.leaseId!, priorIdentity: prior }) : undefined;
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
    const harness = provider.kind === "acpx" ? provider.agent : provider.kind;
    const credentials = await preparePluginRunnerCredentials({
      provider: harness,
      identity: input.managedAiCredentialIdentity, accountIdentity: input.managedAiAccountIdentity,
      home: input.managedAiCredentialHome, environment: input.runnerEnvironment ?? {},
    });
    if (credentials.writeback && (!input.managedAiCredentialWriteback
      || Boolean(credentials.writeback.requiresGoogleGeneration) !== Boolean(input.managedAiCredentialWriteback.google))) {
      throw new Error("Plugin Runner credential writeback authority unavailable");
    }
    // Same-lease recovery already has a writeback binding. A portable move creates a new lease.
    if ((!adopting || input.remoteWarmRecovery?.portableSourceTaskId) && input.managedAiCredentialWriteback && credentials.accountIdentity) {
      if (!remoteTarget.leaseId) throw new Error("Plugin Runner credential lease unavailable");
      await registerPluginTaskCredentialHandoff(input.db, { companyId: input.execution.binding.companyId, leaseId: remoteTarget.leaseId },
        credentials.accountIdentity, input.managedAiCredentialWriteback,
        credentials.credential?.type === "auth-file" ? credentials.credential.provider : undefined);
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
      adoptIdentity: adoptionIdentity ?? (adopting && prior ? {
        runnerInstanceId: prior.runnerInstanceId, environmentLeaseId: prior.environmentLeaseId,
        runId: prior.runId, normalizedSessionId: prior.normalizedSessionId,
        turnId: prior.turnId ?? "", itemId: prior.itemId ?? "",
      } : undefined), projectAuthCheckVersion: description.projectAuthCheckVersion, task: pluginTask, projectIds: remoteTarget.runnerTaskProjectIds ?? [],
      harness, resumeFrom, priorIdentity: prior ? {
        runnerInstanceId: prior.runnerInstanceId, environmentLeaseId: prior.environmentLeaseId,
        runId: prior.runId, normalizedSessionId: prior.normalizedSessionId,
        turnId: typeof prior.turnId === "string" ? prior.turnId : "",
        itemId: typeof prior.itemId === "string" ? prior.itemId : "",
      } : undefined,
      credentialIdentity: input.managedAiCredentialIdentity,
      onSessionRetained: async state => {
        await input.db.transaction(async tx => {
          const saved = await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
            runnerTaskSessionRetained: true, runnerTaskIdentity: {
              runnerId: state.runnerInstanceId, leaseId: state.environmentLeaseId,
              runId: state.runId, sessionId: state.normalizedSessionId, turnId: state.turnId, itemId: state.itemId,
            },
          })}::jsonb` })
            .where(and(eq(environmentLeases.id, remoteTarget.leaseId!), eq(environmentLeases.companyId, input.execution.binding.companyId),
              eq(environmentLeases.providerLeaseId, description.taskId))).returning({ id: environmentLeases.id });
          if (saved.length !== 1) throw new Error("Plugin Runner physical task changed");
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
    return { provider, description, prior, adoptionIdentity, adopting, owner };
  }
  if (pluginTask && remoteTarget?.transport === "sandbox" && input.execution.schema !== "paperclip.native-execution-input.v6" && input.execution.schema !== "paperclip.native-execution-input.v8") {
    const { provider, description, prior, adoptionIdentity, adopting, owner } = await (pluginTaskOwner ??= preparePluginTaskOwner());
    if (description.workspaceFileReadVersion === 1) {
      authority.binding.readRemoteApiFile = owner.readWorkspaceFile;
      authority.binding.readRemoteTaskFile = file => owner.readWorkspaceFile(file.contentRef, file.byteSize);
      dynamicTools = await authorityEpoch.definitions();
    }
    const executeTool = (call: Parameters<SessionAuthorityEpoch["execute"]>[0]) => {
      const current = sessionToolAuthorityEpochs.get(sessionScopeId);
      if (!current) throw new Error("native_session_tool_authority_unavailable");
      return current.execute(call);
    };
    const backend = createNativeSessionBackend(input.execution, {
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
        measureOperation: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? measureRunnerOperation : undefined,
        recordTimingReceipt: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? recordRunnerTimingReceipt : undefined,
        ...owner.driver, get authorityRunId() { return owner.driver.authorityRunId; }, runnerArtifact: input.controllerPersistence?.runnerArtifact ?? description.runner,
        onCredentialsUpdated: event => owner.credentialsUpdated(event),
        controlPlaneRegistration: input.controllerPersistence ? async (authority, identity, signal) => {
          await nativeRunnerCheckpointRegistration({
            ...nativeRunnerCheckpointPersistence(input.db, input.controllerPersistence!.bootId,
              () => {
                const current = sessionToolAuthorityEpochs.get(sessionScopeId);
                if (!current) throw new Error("native_session_tool_authority_unavailable");
                return current.runId;
              }, detachNativeSessionsForRestart),
            binding: input.execution.binding,
          })(authority, identity);
          return owner.driver.controlPlaneRegistration!(authority, identity, signal);
        } : owner.driver.controlPlaneRegistration,
        recoverSemanticToolInput: input.controllerPersistence ? call => {
          const current = sessionToolAuthorityEpochs.get(sessionScopeId);
          if (!current || current.runId !== call.correlation.runId) throw new Error("native_tool_authority_epoch_revoked");
          return current.recover({ tool: call.operationId, callId: call.callId, arguments: call.input }, call.admission);
        } : undefined,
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
    input.executionContext?.signal.throwIfAborted();
    sessionToolAuthorityEpochs.get(sessionScopeId)?.revoke();
    sessionToolAuthorityEpochs.set(sessionScopeId, authorityEpoch);
    return { ...backend, descriptor: () => backend.descriptor(), openSession: session => backend.openSession(session),
      recoverSession: (snapshot, options) => backend.recoverSession!(snapshot, options),
      bindManagedSession: (session, options) => {
        if (!options?.releaseResumeOnly || description.releaseResumeVersion === 1) pluginTaskSessionOwners.set(session, owner);
        return session;
      } };
  }
  if (input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
    if (target.kind === "remote" && input.dotWorkspaceRoot) throw new Error("dot_remote_workspace_access_unavailable");
    const remoteDot = target.kind === "remote"
      ? await prepareRemoteExternalRunner({ input, target, runner: remoteCommandRunner!, root,
          identity: { runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
            runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
            turnId: `turn-${input.execution.binding.runId}`, itemId: `item-${input.execution.binding.runId}` } })
      : null;
    const recoveredProcess = input.restartRecovery?.kind === "reattach_existing_runner" ? input.restartRecovery.process : null;
    const externalExecution = input.execution;
    const externalOptions = {
        stateDirectory: root, runnerBinary: remoteDot?.runnerBinary ?? resolvePaperclipRunnerBinary(),
        runnerArtifact: input.controllerPersistence?.runnerArtifact,
        runnerReconnectGraceMs: remoteDot ? REMOTE_RUNNER_RECONNECT_GRACE_MS : undefined,
        recoverSemanticToolInput: (call: { operationId: string; callId: string; input: unknown; admission: SemanticInputAdmission }) =>
          authorityEpoch.recover({ tool: call.operationId, callId: call.callId, arguments: call.input }, call.admission),
        ...(remoteDot ?? {}),
        identity: { runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
          runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
          turnId: `turn-${input.execution.binding.runId}`, itemId: `item-${input.execution.binding.runId}` },
        controlPlaneRegistration: remoteDot?.controlPlaneRegistration ?? createNativeRunnerExecutionDriver({
          target, binding: input.execution.binding, trace: input.trace, onLog: input.onLog,
        }).controlPlaneRegistration,
        adoptExistingRunner: remoteDot?.adoptExistingRunner ?? (recoveredProcess ? { ...recoveredProcess,
          isAlive: () => recoveryProcessMayBeAlive(recoveredProcess),
          signal: (signal: NodeJS.Signals = "SIGTERM") => signalVerifiedRecoveryProcess(recoveredProcess, signal) } : undefined),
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
      recoverSession: (snapshot, options) => backend.recoverSession!(snapshot, options), bindManagedSession: session => session };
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
  const adoptingPersistedRemoteRunner = remoteTarget !== null
    && input.restartRecovery?.kind === "reattach_remote_runner"
    && input.controllerPersistence?.runnerArtifact !== undefined;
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
  const targetMatchedCodexArtifact = remoteTarget !== null && input.execution.provider.kind === "codex";
  // The persisted admission owns a surviving runner's identity. Local release
  // files are launch inputs and may no longer exist on a replacement controller.
  const controllerRunnerBinary = adoptingPersistedRemoteRunner
    ? input.runnerRemoteBinaryPath?.trim() || await resolvePaperclipRunnerBinaryAsync()
    : targetMatchedCodexArtifact
    ? await timeController("runner_binary", () => resolveRemotePaperclipRunnerBinary({ runner: remoteCommandRunner!, remoteCwd: remoteTarget.remoteCwd, configuredPath: input.runnerRemoteBinaryPath }))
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
      { deferUntilStaged: input.restartRecovery?.kind === "reattach_remote_runner" && remoteRunnerFilesystemRoot !== null })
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
  let selectedRemoteMode: "dial_wss" | "listen_ws" | null = null;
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
  const verifyRemoteRunner = async (mode: "dial_wss" | "listen_ws", executable?: string | null) => {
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
    requiredMode: "dial_wss" | "listen_ws",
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

  const prepareRemoteRunner = async (mode: "dial_wss" | "listen_ws") => {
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
  const provenOwnBootstrapRestart = (runId: string | null | undefined) =>
    input.restartRecovery?.kind === "bootstrap_incomplete"
    && runId === input.execution.binding.runId
    && hasRemoteBootstrapRestartProof(input.execution.binding.runId);
  const restartableBootstrapState = (state: { incompleteReason: string | null; notSuspendedRunId?: string | null }) =>
    (state.incompleteReason === "not_suspended" || state.incompleteReason === "provider_unopened")
    && provenOwnBootstrapRestart(state.notSuspendedRunId);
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
        // An archived authority epoch holds a real session's Runner state, so
        // any Runner state or launch marker anywhere under the root fails closed.
        'set -eu; test -d "$1" && test ! -L "$1" || exit 1; for path in "$2" "$3" "$1/authority-epochs"; do if test -e "$path" || test -L "$path"; then exit 1; fi; done; found=$(find "$1" \\( -name runner-state.json -o -name runner-process.identity \\) -print); test -z "$found"',
        "paperclip-runner-unlaunched-bootstrap", remoteSessionRoot,
        posix.join(remoteStateDirectory, "runner-state.json"), posix.join(remoteStateDirectory, "runner-process.identity")],
      bypassSession: true,
      timeoutMs: 10_000,
    }).catch(() => null);
    return probe?.exitCode === 0 && !probe.timedOut;
  };
  const inspectOwnUnpreparedBootstrap = async (): Promise<string | null> => {
    const runId = input.execution.binding.runId;
    if (!remoteCommandRunner || !remoteStateDirectory || archivedRotationRunnerStatePath
      || input.restartRecovery?.kind !== "bootstrap_incomplete" || input.restartRecovery.runId !== runId
      || harnessBackupCandidates(root).some(candidate => existsSync(resolve(candidate, "manifest.json")))) return null;
    const runnerState = await readRemoteRunnerState({ runner: remoteCommandRunner, stateDirectory: remoteStateDirectory })
      .then(record, () => null);
    if (!runnerState && await remoteBootstrapNeverLaunchedRunner()) {
      recordRemoteBootstrapRestartProof(runId, "absent_confirmed");
      await input.onLog?.("stdout", "[paperclip-runner] The interrupted bootstrap never started its runner; restarting the bootstrap.\n");
      return provenOwnBootstrapRestart(runId) ? runId : null;
    }
    if (!runnerState || runnerState.runnerInstanceId !== input.runnerInstanceId || runnerState.runId !== runId
      || runnerState.normalizedSessionId !== nativeSessionKey(input.execution)
      || typeof runnerState.lifecycle !== "string" || runnerState.lifecycle === "suspended") return null;
    if (!hasRemoteBootstrapRestartProof(runId) && !((remoteRunnerStateNeverConnected(runnerState)
      || claimTimeRemoteBootstrapProofHolds(runId, runnerState.runnerInstanceId))
      && recordRemoteBootstrapRestartProof(runId, await stopStaleRemoteRunnerBeforeBootstrap({
        execution: input.execution, runnerExecutionTarget: input.runnerExecutionTarget, identity: runnerState, onLog: input.onLog,
      })))) return null;
    return provenOwnBootstrapRestart(runId) ? runId : null;
  };
  const inspectRemoteHarnessState = async (
    source: "live" | "host_preparation" = "live",
  ): Promise<{
    complete: boolean;
    runnerState: Record<string, unknown> | null;
    providerSessionIdentity: Record<string, unknown> | null;
    incompleteReason: "unavailable" | "not_suspended" | "provider_unopened" | null;
    notSuspendedRunId?: string | null;
  }> => {
    if (!remoteCommandRunner || !remoteStateDirectory) {
      return {
        complete: false,
        runnerState: null,
        providerSessionIdentity: null,
        incompleteReason: "unavailable",
      };
    }
    const archivedRunnerStatePath = source === "host_preparation"
      ? archivedRotationRunnerStatePath : null;
    const runnerStatePath = archivedRunnerStatePath ??
      posix.join(remoteStateDirectory, "runner-state.json");
    const escapedRunnerState = runnerStatePath.replaceAll("'", "'\\''");
    const requirements = persistenceProfile.directories.flatMap((directory) => {
      const path = remotePersistencePath(directory);
      if (!path) return [];
      const escaped = path.replaceAll("'", "'\\''");
      if (directory.name !== "runner") return [`test -d '${escaped}'`];
      return [archivedRunnerStatePath
        ? `test -d '${escaped}' && test -f '${escapedRunnerState}'`
        : `test -f '${escaped}/runner-state.json'`];
    });
    const escapedProviderState = posix
      .join(remoteStateDirectory, runnerProviderStateFilename(input.execution))
      .replaceAll("'", "'\\''");
    const inspected = await remoteCommandRunner.execute({
      command: "sh",
      args: [
        "-c",
        `${requirements.join(" && ")} && test -f '${escapedProviderState}' && base64 < '${escapedRunnerState}'`,
      ],
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (inspected.exitCode !== 0 || inspected.timedOut) {
      const unpreparedBootstrapRunId = source === "host_preparation" ? await inspectOwnUnpreparedBootstrap() : null;
      if (unpreparedBootstrapRunId) {
        return {
          complete: false,
          runnerState: null,
          providerSessionIdentity: null,
          incompleteReason: "not_suspended",
          notSuspendedRunId: unpreparedBootstrapRunId,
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
    if (
      runnerState.runnerInstanceId !== input.runnerInstanceId ||
      runnerState.normalizedSessionId !== nativeSessionKey(input.execution)
    ) {
      throw new Error("runner_harness_state_mismatch: runner_identity");
    }
    if (runnerState.lifecycle !== "suspended") {
      const notSuspendedRunId = typeof runnerState.runId === "string" ? runnerState.runId : null;
      if (source === "host_preparation" && notSuspendedRunId === input.execution.binding.runId) {
        await inspectOwnUnpreparedBootstrap();
      }
      return {
        complete: false,
        runnerState: null,
        providerSessionIdentity: null,
        incompleteReason: "not_suspended",
        notSuspendedRunId,
      };
    }
    let providerState: Record<string, unknown>;
    try {
      providerState = await readRemoteRunnerProviderState({
        runner: remoteCommandRunner,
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
      if (source === "host_preparation" && remoteProviderStateNeverOpened(input.execution, providerState)
        && provenOwnBootstrapRestart(typeof runnerState.runId === "string" ? runnerState.runId : null)) {
        return {
          complete: false,
          runnerState: null,
          providerSessionIdentity: null,
          incompleteReason: "provider_unopened",
          notSuspendedRunId: input.execution.binding.runId,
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
      runnerInstanceId: input.runnerInstanceId,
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
    const runnerState = await readRemoteRunnerState({ runner: remoteCommandRunner, stateDirectory: remoteStateDirectory });
    return runnerStateRequestsFreshBootstrap(runnerState)
      && REMOTE_RUNNER_IDENTITY_FIELDS.every(field => runnerState[field] === durableIdentity[field]);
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
  ) => {
    if (remoteTarget?.transport !== "sandbox" || !remoteTarget.leaseId) {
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
      .where(eq(environmentLeases.id, remoteTarget.leaseId))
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
    const leaseId = remoteTarget.leaseId;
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

  const restoreVerifiedHarnessBackup = async () => {
    if (!remoteTarget || !remoteCommandRunner) {
      throw new Error("runner_harness_backup_unavailable");
    }
    const backup = retiredSourceBackup ?? await verifyNativeHarnessBackupStreamed({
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
        for (const directory of persistenceProfile.directories) {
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
                      const provenRestart = restartableBootstrapState(state) && !backupAvailable
                        && await moveInterruptedBootstrapSessionAside()
                        && takeRemoteBootstrapRestartProof(input.execution.binding.runId);
                      // A resumed allocation that never held this session (for example
                      // the created lease of a run that failed before restoring) takes
                      // the backup under the same retired-or-idle source proof.
                      const restoresRetiredSource = !provenRestart && state.incompleteReason === "unavailable"
                        && backupAvailable && remoteTarget.reusableLeaseConfigured === true
                        && await retiredSourceBackupAuthorized();
                      if (restoresRetiredSource) {
                        await measureNativeRunnerSpan(input.trace, "sandbox.lease.replacement", restoreVerifiedHarnessBackup, {
                          attributes: { provider: remoteTarget.providerKey ?? "sandbox", harness: input.execution.session.driverKind,
                            lifecycleMode: input.execution.session.lifecyclePolicy.mode, outcome: "resumed", reason: "state_absent" },
                        });
                      } else if ((state.incompleteReason !== "unavailable" && !provenRestart) || backupAvailable ||
                          !(await claimUntouchedRemoteSession())) {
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
                      restoreVerifiedHarnessBackup,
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
          await stageRemoteLaunchAssets({
            scope: launchScope,
            root,
            transport: remoteTarget.transport,
            runner: remoteCommandRunner,
            persistenceDirectories: persistenceProfile.directories.map(directory => ({
              name: directory.name,
              location: directory.location,
              targetPath: remotePersistencePath(directory),
            })),
            runtimeContext: remoteRunnerFilesystemRoot && runtimeContextSource && remoteRuntimeContext
              ? { source: await runtimeContextSource.forStaging(), target: remoteRuntimeContext, filesystemRoot: remoteRunnerFilesystemRoot }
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
  let providerStateUnsavedMarked = false;
  // Set once the durable backup is stored. A later local publication, stamp,
  // or cleanup failure leaves that backup restorable, so it is not marked.
  let checkpointBackupStored = false;
  const checkpointRemoteRunner = async (
    settlement: "settled" | "unsettled",
  ) => {
    let saved: boolean;
    checkpointBackupStored = false;
    try {
      saved = await persistRemoteRunnerCheckpoint(settlement);
    } catch (error) {
      if (!checkpointBackupStored && remoteTarget?.transport === "sandbox" && remoteTarget.reusableLeaseConfigured !== true) {
        providerStateUnsavedMarked = await markAcceptedRunProviderStateUnsaved(input.db, input.execution.binding)
          .catch(() => false) || providerStateUnsavedMarked;
        // A log failure cannot replace the checkpoint error.
        if (providerStateUnsavedMarked) await Promise.resolve(input.onLog?.(
          "stderr",
          "[paperclip-runner] provider state was not saved after the accepted result; the next run starts a fresh provider session\n",
        )).catch(() => undefined);
      }
      throw error;
    }
    // A later save of this run's state restores the resume path. If clearing
    // fails, the next run still starts fresh, which is safe.
    if (saved && providerStateUnsavedMarked) {
      await clearRunProviderStateUnsaved(input.db, input.execution.binding).catch(() => undefined);
      providerStateUnsavedMarked = false;
    }
  };
  const persistRemoteRunnerCheckpoint = async (
    settlement: "settled" | "unsettled",
  ): Promise<boolean> => {
    if (
      !remoteCommandRunner ||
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
      () => measureNativeRunnerSpan(input.trace, "harness_state.inspect", () => inspectRemoteHarnessState()),
      (attempt, attempts) => input.onLog?.(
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
      await input.onLog?.(
        "stderr",
        `[paperclip-runner] remote checkpoint ${incompleteFailure ? "failed" : "skipped"}: exact suspended harness state unavailable (process=${settlement} reason=${checkpointable.incompleteReason})\n`,
      );
      if (incompleteFailure) throw incompleteFailure;
      return false;
    }
    const backupSpanAttributes = {
      provider: input.execution.provider.kind,
      harness: input.execution.session.driverKind,
      lifecycleMode: input.execution.session.lifecyclePolicy.mode,
      stateSource: "sandbox_filesystem",
      bytesTransferred: 0,
    };
    try {
      await measureNativeRunnerSpan(
        input.trace,
        "session.checkpoint.persist",
        () =>
          measureNativeRunnerSpan(
            input.trace,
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
                const verified = await measureNativeRunnerSpan(input.trace, "harness_state.inspect", () => inspectRemoteHarnessState());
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
                    runner: remoteCommandRunner,
                    sourcePath,
                    targetPath,
                    mode: 0o700,
                    excludeEntries: directory.excludeEntries,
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
                  (attempt, attempts) => input.onLog?.(
                    "stderr",
                    `[paperclip-runner] remote checkpoint read interrupted (attempt ${attempt} of ${attempts}); reading the settled state again\n`,
                  ),
                );
                const manifest = await buildNativeHarnessBackupManifestStreamed({
                  backupRoot: pendingRoot,
                  execution: input.execution,
                  runnerInstanceId: input.runnerInstanceId,
                  providerSessionIdentity,
                  sourceProviderLeaseId:
                    sandboxLeaseAcquisition?.providerLeaseId ??
                    remoteTarget?.leaseId ??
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
                checkpointBackupStored = true;
                await publishNativeHarnessBackup({
                  db: input.db, companyId: input.execution.binding.companyId,
                  scopeDigest: createHash("sha256").update(sessionScopeId).digest("hex"), backupRoot, pendingRoot,
                  stamp: remoteTarget?.transport === "sandbox" && remoteTarget.leaseId ? async currentRoot => {
                    await recordHarnessBackupStampForCurrentLease({
                      root: currentRoot, manifest, bytes: backupSpanAttributes.bytesTransferred,
                    });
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
      await input.onLog?.(
        "stderr",
        `[paperclip-runner] remote checkpoint failed: ${detail || "unknown failure"}\n`,
      );
      throw error;
    }
    return true;
  };

  const prepareExternalRunnerState =
    remoteTarget && remoteCommandRunner
      ? async () => {
          selectedRemoteMode ??= resolveRemoteRunnerTransportMode({
            target: remoteTarget,
            runnerIngressAuthorized: input.runnerIngressAuthorized === true,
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
          runnerInstanceId: input.runnerInstanceId,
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
      : resolveNativeProviderEnvironment(input.execution.provider, runnerEnvironment)),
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
  const archiveContinuityState = async (previous?: PersistedNativeSession) => {
    if (hasRetainedWarmTransitionEvidence(root)) {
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
  const adoptedProcess =
    stagedRecovery && input.restartRecovery?.kind === "reattach_remote_runner"
      ? await verifyStagedRemoteRunner({ recovery: stagedRecovery, execution: input.execution, target, claim: input.restartRecovery })
      : input.remoteWarmRecovery
      ? await (async () => {
          await input.remoteWarmRecovery!.revalidate();
          return verifyRemoteRunnerReattachment({
            claim: { runId: input.remoteWarmRecovery!.identity.runId, remote: input.remoteWarmRecovery!.remote },
            target, identity: input.remoteWarmRecovery!.identity,
            runId: input.remoteWarmRecovery!.identity.runId,
            normalizedSessionId: nativeSessionKey(input.execution), requireIdle: true,
          });
        })()
      : input.restartRecovery?.kind === "reattach_remote_runner"
      ? await verifyRemoteRunnerOrSettledExit({
          claim: input.restartRecovery,
          target,
          identity: durableIdentity ?? {},
          runId: input.execution.binding.runId,
          normalizedSessionId: nativeSessionKey(input.execution),
          providerAttempt: input.restartRecovery.providerAttempt,
          unansweredRunnerProgress: {
            controllerAckedSourceSeq: readRunnerdControllerAckedSourceSeq(root),
            onReplace: () => { replacesUnansweredLiveRunner = true; },
          },
        })
      : target.kind === "local" && localRecoveryProcess
        ? {
            ...localRecoveryProcess,
            isAlive: () => recoveryProcessMayBeAlive(localRecoveryProcess),
            signal: (signal: NodeJS.Signals) =>
              signalVerifiedRecoveryProcess(localRecoveryProcess, signal),
          }
        : undefined;
  if (input.restartRecovery?.kind === "reattach_remote_runner" && !adoptedProcess && requiresRemoteProviderPack) {
    // Bind the relaunch to the pack this session was admitted with (the saved
    // authority, verified as an exact installed identity), never a newer one.
    relaunchesSettledRemoteRunner = true;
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
  const backend = createNativeSessionBackend(runnerExecution, {
    retainedSystemInstructions,
    runnerInstanceId:
      retainedTransition?.runnerInstanceId ?? input.runnerInstanceId,
    environment: effectiveRunnerEnvironment,
    observability: input.observability,
    workingDirectoryAuthority: remoteTarget
      ? "remote_runner"
      : "local_filesystem",
    onSpawn: input.onSpawn,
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
        measureOperation: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? measureRunnerOperation : undefined,
        recordTimingReceipt: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? recordRunnerTimingReceipt : undefined,
        // Remote launchers record their own stage and launch spans.
        onStartupStep: (step: Parameters<typeof recordNativeRunnerStartupStep>[1]) =>
          recordNativeRunnerStartupStep(input.trace, step, remoteTarget ? "remote" : "local"),
        onSpawn: input.onSpawn,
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
        ...(expectedProviderPackManifest && activeRemoteProviderPackRoot
          ? {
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
          providerNodeCommand: openCodeLaunchArtifacts.paths.nodeCommand,
          providerNodeCommandSha256: expectedProviderPackManifest!.payload.artifacts.nodeCommand.sha256,
          opencodeCommand: openCodeLaunchArtifacts.paths.opencodeExecutable,
          opencodeCommandSha256: expectedProviderPackManifest!.payload.artifacts.opencodeExecutable.sha256,
          opencodeProxyPath: openCodeLaunchArtifacts.paths.opencodeProxy,
          opencodeProxySha256: expectedProviderPackManifest!.payload.artifacts.opencodeProxy.sha256,
          providerPackAuthorityDigest: expectedProviderPackManifest!.digest,
        } : {}),
        stateDirectory: root,
        runnerBinary: controllerRunnerBinary,
        runnerArtifact: input.controllerPersistence?.runnerArtifact ?? providerPackAuthority?.runnerArtifact,
        recoverSemanticToolInput: call => {
          const current = sessionToolAuthorityEpochs.get(sessionScopeId);
          if (!current || current.runId !== call.correlation.runId) throw new Error("native_tool_authority_epoch_revoked");
          return current.recover({ tool: call.operationId, callId: call.callId, arguments: call.input }, call.admission);
        },
        codexCommand: remoteCodexBinary ?? undefined,
        sourceCodexHome: remoteTarget
          ? resolveSourceCodexHome(resolveNativeProviderEnvironment(input.execution.provider, runnerEnvironment))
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
              const current = await verifyStagedAttachmentRestart(input, stagedRecovery);
              if (!current || current.templateDigest !== stagedRecovery.templateDigest) {
                throw new Error("native_runner_staged_attachment_recovery_unproven");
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
                ? () =>
                    readRemoteRunnerState({
                      runner: remoteCommandRunner,
                      stateDirectory: remoteStateDirectory,
                    })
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
              const current = await verifyStagedAttachmentRestart(input, stagedRecovery);
              if (!current || current.templateDigest !== stagedRecovery.templateDigest ||
                  nativeSha256(current.targetIdentity) !== nativeSha256(stagedRecovery.targetIdentity)) {
                throw new Error("native_runner_staged_attachment_recovery_unproven");
              }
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
  return {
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
        const session = await backend.openSession(sessionInput);
        const managed = wrapManagedSession(session);
        await recordAdmittedProviderPack(managed, sessionInput.identity, Boolean(adoptedProcess));
        return managed;
      } catch (error) { cursorCloudRuntime?.unregister(); throw error; }
    },
    recoverSession: async (snapshot, options) => {
      cursorCloudRuntime?.register({ cleanupOnly: true });
      try {
        const result = backend.recoverSession ? await backend.recoverSession(snapshot, options) : { recovered: false, reason: "driver does not support recovery" };
        const session = result.session ? wrapManagedSession(result.session) : undefined;
        if (result.recovered && session) await recordAdmittedProviderPack(session, snapshot.identity, Boolean(adoptedProcess));
        if (!result.recovered || !session) cursorCloudRuntime?.unregister();
        return session ? { ...result, session } : result;
      } catch (error) { cursorCloudRuntime?.unregister(); throw error; }
    },
    openReplacementSession: async (sessionInput, previous) => {
      const reattachClaim = input.restartRecovery?.kind === "reattach_remote_runner" ? input.restartRecovery : null;
      if (!reattachClaim && input.remoteWarmRecovery) {
        throw new Error("native_runner_replacement_requires_fresh_launch");
      }
      if (reattachClaim) {
        const stopped = await stopStaleRemoteRunnerBeforeBootstrap({ execution: input.execution,
          runnerExecutionTarget: input.runnerExecutionTarget, identity: durableIdentity ?? {}, onLog: input.onLog });
        if (stopped === "stop_failed" || stopped === "stop_unproven") {
          throw new Error(`native_runner_replacement_${stopped}`);
        }
      }
      await measureNativeRunnerSpan(
        input.trace,
        "provider.session.archive_before_replacement",
        () => archiveContinuityState(previous),
        { parentName: "native.session.execute" },
      );
      if (reattachClaim) {
        const { remote: _remote, stagedAttachment: _staged, ...claim } = reattachClaim;
        const fresh = await createRunnerdBackendWithinSessionClaim({
          ...input,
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
      } catch (error) { cursorCloudRuntime?.unregister(); throw error; }
    },
  } satisfies ManagedRunnerdBackend;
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
  const verifyRemoteRunner = async (
    requiredMode: "dial_wss" | "listen_ws",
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
      throw new Error("runner_remote_artifact_verification_failed");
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

  const prepare = async (requiredMode: "dial_wss" | "listen_ws") => {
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
            timeoutMs: 10_000,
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
          if (
            platform.exitCode !== 0 ||
            platform.timedOut ||
            remoteOs !== localOs ||
            !archMatches
          ) {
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
      }
      await measureNativeRunnerSpan(input.trace, "runner.artifact.verify", () =>
        verifyRemoteRunner(requiredMode, undefined, true),
      );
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
  return { prepare, verifyRemoteRunner, verifyRemoteCodex, providerPackInventory: () => providerPackInventory };
}
