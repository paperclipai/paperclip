import { documentLiveRooms } from "../services/document-live-rooms.js";
import { MERGED_EDITS_NOTICE } from "../services/document-merge.js";
import { describeAcceptedSuggestions } from "../services/document-suggestions.js";
import { changeCommentReactionSchema, updateChatSettingsSchema } from "@paperclipai/shared";
import { changeCommentReaction, withCommentReactions } from "../services/comment-reactions.js";
import { filterActorReadableAssetIds } from "../services/asset-content-access.js";
import { loadReferencedAttachmentsForComments } from "../services/comment-referenced-attachments.js";
import { readChatSettings, saveChatSettings } from "../services/chat-settings.js";
import { steerChatFollowUp } from "../services/chat-follow-up-steering.js";
import {
  hasPluginAvailabilitySubscription,
  lockSubscription,
  resolvePluginAvailabilityRecipient,
  savePluginAvailabilityNotification,
} from "../services/plugin-availability-subscriptions.js";
import { assertAgentInteraction } from "../services/agent-interaction-policy.js";
import { isStandardTrustRequest } from "./agent-person-authz.js";
import {
  isCloudSupportSession,
  runsHiddenFromSupportSession,
  supportSessionGoogleDataRestricted,
  withoutAgentErrorForSupportSession,
  withoutGoogleActiveRunsForSupportSession,
  withoutGoogleActivityDetailsForSupportSession,
  withoutGoalTextForSupportSession,
  withoutGoogleRunContentForSupportSession,
  withoutHandoffTextForSupportSession,
  withoutRecoveryTextForSupportSession,
} from "../services/cloud-support-session.js";
import { interactionsCarryingGoogleWorkspaceAction } from "../services/tool-access/connections/google-content-retention.js";
import { isAppQuestionCardKey } from "../services/mcp-elicitation.js";
import { listStalledDependencies } from "../services/recovery/blocker-stall-wakeups.js";
import { confirmMcpAttachmentCleanup, recordMcpAttachmentCleanup, type McpAttachmentCleanup } from "../services/public-mcp/upload-cleanup.js";
import { notifyDeferredExecutionWork } from "../services/deferred-execution-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { notifyNativeRecoveryNotices } from "../services/native-recovery-notice-notifications.js";
import { notifyNativeStatusReassessment } from "../services/native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../services/unsafe-workspace-export-notifications.js";
import { notifyChatInboundWakeNotices } from "../services/chat-inbound-wake-notice-notifications.js";
import { completeIssueCommentReceipt } from "../services/issue-comment-receipt.js";
import { readInboxMine } from "../services/inbox-mine-read.js";
import { readPreloadedHeartbeatRunRedactions } from "../services/heartbeat/run-state.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { INBOX_MINE_ISSUE_STATUS_FILTER, latestFailedRunsByAgent } from "@paperclipai/shared";
import { getHeartbeatRunReadDecisions, redactHeartbeatRunListRow } from "../services/heartbeat-run-privacy.js";
import { taskInterruptionPresentation, taskInterruptionPresentations, taskRetryRefusal } from "../services/task-interruption-presentation.js";
import { readTaskClaudeCodeRetryBlock } from "../services/claude-code-version-failure.js";
import { parseObject } from "../adapters/utils.js";
import { prepareRestrictedWorkspaceRetry } from "../services/restricted-workspace-retry.js";
import { ISSUE_SUMMARIES_MAX_IDS, createIssueTimerSchema, extractIssueReferenceMatches, issueChatBootstrapQuerySchema, issueSummariesQuerySchema, updateIssueTimerSchema, type IssueCommentMetadata, type IssueSummary } from "@paperclipai/shared";
import { issueTimerService } from "../services/issue-timers.js";
import {
  createChatBootstrapConcurrencyLimiter,
  readIssueChatBootstrapItems,
  readRecentCommentWindowsWithSidecarsForIssues,
} from "../services/issue-chat-bootstrap.js";
import { createAgentChatReadTiming } from "../services/agent-chat-read-timing.js";
import { createChatBootstrapTiming, type ChatBootstrapTiming } from "../services/chat-bootstrap-timing.js";
import { registerIssueDocumentBatchRoute } from "./issue-document-batch.js";
import { pullRequestWorkProductsQueryError, pullRequestWorkProductsQuerySchema } from "./pull-request-work-product-query.js";
import { issueRunPresenceService } from "../services/issue-run-presence.js";
import { activityService } from "../services/activity.js";
import { redactUnauthorizedRecordActivityRows } from "../services/records/activity-redaction.js";
import { listIssueNavigationState, listIssueReadAuthzRows, listIssueSummaries } from "../services/issue-summaries.js";
import { listIssueStatusBlockerAttention } from "../services/issue-status-presentation.js";
import { assertHandedOffRunTaskOwnership } from "../run-task-ownership.js";
import { recordNativeHumanSelfHandoff } from "../services/native-runtime/native-human-self-handoff.js";
import { recordChildTaskRead, recordChildTaskReads } from "../services/native-runtime/native-child-completion-delivery.js";
import { followTaskFromChat, recordCompletedHandoffRead, recordCompletedHandoffReads } from "../services/chat-completion-delivery.js";
import { recordDeclinedInteractionRead } from "../services/chat-interaction-outcome-report.js";
import { runRetainsIssueIdentity } from "../services/task-repository-acquisition.js";
import {
  getConversationByAgentRefWithReadState,
  listConversationsForPicker,
  listConversationsWithReadState,
  withConversationReadState,
} from "../services/agent-chat-read-state.js";
import { markIssueReadSchema } from "@paperclipai/shared";
import { enqueueFastResponse } from "../services/fast-responses.js";
import { hasRequiredWorkspaceRecovery, LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";
import { hasUnverifiedNativeWorkspaceFinalizationOwner } from "../services/native-runtime/native-workspace-finalization-recovery-state.js";
import { monitorPoliciesEqual, applyActorMonitorScheduledBy, assertCanManageIssueMonitor, summarizeIssueMonitor } from "../services/issue-monitors.js";
import type { IssuePrivacyConstraints, WithdrawIssueThreadInteraction } from "@paperclipai/shared";
import { canActorReadHeartbeatRun } from "../services/heartbeat-run-privacy.js";
import {
  childCreatedByRequest,
  loadCreationSourceAgent,
  loadRunBoundIssue,
  resolveIssueCreationSource,
} from "../services/issue-creation-source.js";
import { activeIssueInteractionCondition, readTaskQuestionContext } from "../services/issue-question-context.js";
import { setIssueTitle } from "../services/issue-title.js";
import { subscribeAllCompanyLiveEvents } from "../services/live-events.js";
import { setIssueTitleSchema } from "@paperclipai/shared";
import { resolveConfirmationFromComment } from "../services/confirmation-comment-resolution.js";
import { createIssueReadTiming } from "../services/issue-read-timing.js";
import {
  createIssueCountTiming,
  createIssueListTiming,
  createIssueSummariesTiming,
  type IssueListHandoffSubphase,
  type IssueListPhaseDurations,
  type IssueListViewDimension,
  type ObservedPhaseAttributes,
  type ObservedSubphaseRunner,
} from "../services/issue-list-timing.js";
import { createInboxMineTiming, type InboxMinePhaseDurations } from "../services/inbox-mine-timing.js";
import {
  parseAttachmentThumbnailSizeQuery,
  tryServeAttachmentThumbnail,
} from "../services/attachment-thumbnail.js";
import { isNativeWorkspaceExportRepairCause } from "@paperclipai/shared";
import { resumeNativeWorkspaceAfterOwnerStop } from "../services/native-runtime/native-workspace-owner-recovery.js";
import { enqueueOwnQuestionDismissalWake } from "../services/native-runtime/own-question-wait.js";
import { confirmNativeControllerStopped, NATIVE_CONTROLLER_HOST_UNVERIFIED } from "../services/native-runtime/native-controller-host-recovery.js";
import { confirmOwnerGone, OWNER_UNPROVABLE_CAUSE } from "../services/recovery/owner-gone-attestation.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { retryNativeWorkspaceExport } from "../services/native-runtime/native-workspace-export-retry.js";
import { deferredWakeJoinsFirstTurn, firstTurnTakesAllQueuedComments, runAcceptsFirstTurnQueuedInput } from "../services/native-runtime/first-turn-queued-input.js";
import { reconstructNativeWorkspace, unreconciledNativeExportPredicate } from "../services/native-runtime/native-workspace-reconstruction.js";
import { reconstructWorkspaceSchema } from "@paperclipai/shared";
import { hasQueuedInteractionResponse } from "../services/queued-interaction-response.js";
import {
  deliverConversationComments,
  heldConversationComments,
  isConversation,
  isConversationReset,
  undeliveredConversationComments,
} from "../services/agent-conversations.js";
import { unadmittedChatWakeupCondition } from "../services/durable-chat-wakeup.js";
import { isPersonalDashboardConversation } from "../services/responsibility-privacy.js";
import { lockAgentMcpMutation } from "../services/public-mcp/agent-mutation-fence.js";
import { assertOnboardingFirstTaskDependenciesAllowed } from "../services/onboarding-first-task-admission.js";
import { resolveChatTaskAssignment } from "../services/chat-task-assignment.js";
import { issueRecoveryActionReadModel } from "../services/issue-recovery-actions.js";
import { inspectWorkspaceSource } from "../services/workspace-source-inspection.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { EXECUTION_RECONCILIATION_CAUSES, requiresExecutionReconciliation } from "@paperclipai/shared";
import {
  validateExecutionReconciliation,
  markExecutionReconciliation,
} from "../services/execution-recovery-resolution.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Router, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { loadTaskGroups } from "../services/task-groups.js";
import type { Db } from "@paperclipai/db";
import type { ChatChannelService } from "../services/chat-channels.js";
import { ANTIGRAVITY_SWARM_COMMAND, ANTIGRAVITY_SWARM_UNAVAILABLE, antigravitySwarmCommentRefusal, antigravitySwarmRequestFromComment, antigravitySwarmRequestRefusal, applyAntigravitySwarmMarkers, loadAntigravitySwarmCommentMarkers, loadAntigravitySwarmCommentMarkersForIssues, recordAntigravitySwarmRequest, withAntigravitySwarmMarkers } from "../services/antigravity-swarm.js";
import { messageUndoService } from "../services/message-undo.js";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  chatConversations,
  chatEndpoints,
  chatPublications,
  channels,
  companies,
  companyMemberships,
  documents,
  executionWorkspaces,
  heartbeatRuns,
  issueApprovals,
  issueAccessGrants,
  issueComments,
  issueDocuments,
  issueExecutionDecisions,
  issueReferenceMentions,
  issueRelations,
  issueRecoveryActions,
  issueThreadInteractions,
  issues as issueRows,
  issueWorkProducts,
  instanceUserRoles,
  projectWorkspaces,
  projectAccessMembers,
  projects,
  teams,
  recordDatabasePermissions,
  recordDatabases,
  recordIssueLinks,
  records as companyRecords,
} from "@paperclipai/db";
import { currentPluginInteractionOrigin } from "../services/plugin-interaction-context.js";
import { dashboardConversationReadable } from "../services/responsibility-privacy.js";
import {
  areAgentsPositivelyLowTrust,
  assertLowTrustTaskCreationAllowed,
  assertLowTrustTaskUpdateAllowed,
  assertLowTrustTaskWriteAllowed,
  autoUnassignLowTrustAssignees,
  findLowTrustAssigneesInSubtree,
  findPrivateDescendantsInSubtree,
  findPrivateSubtreeIssueIdsForRoots,
  isActorLowTrustReview,
  isAgentPositivelyLowTrust,
  teamContainsStandardTrustAgents,
} from "../services/low-trust-privacy.js";
import {
  createActivityDetailsRedactor,
  logActivitiesBatch,
  prepareTransactionalIssueActivityWrite,
} from "../services/activity-log.js";
import {
  evaluateEffectivePermissions,
  resolveRecordServiceActor,
} from "../services/records/common.js";
import {
  addIssueCommentSchema,
  addIssueSwarmCommentSchema,
  acceptIssueThreadInteractionSchema,
  resolveConfirmationFromCommentSchema,
  attachmentArtifactWorkProductMetadataSchema,
  cancelIssueThreadInteractionSchema,
  skipIssueThreadInteractionSchema,
  withdrawIssueThreadInteractionSchema,
  companySearchExtractQuerySchema,
  companySearchQuerySchema,
  createIssueAttachmentMetadataSchema,
  createIssueThreadInteractionSchema,
  createIssueWorkProductSchema,
  createIssueLabelSchema,
  updateIssueLabelSchema,
  createAcceptedPlanDecompositionSchema,
  checkoutIssueSchema,
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  documentAnnotationCommentReactionSchema,
  createChildIssueSchema,
  createIssueSchema,
  resolveCreateIssueStatusDefault,
  resolveIssueRecoveryActionSchema,
  retryWorkspaceExportSchema,
  recoverWorkspaceSchema,
  taskRetrySchema,
  resumeWorkspaceFinalizationSchema,
  confirmNativeControllerStoppedSchema,
  confirmRunStoppedSchema,
  confirmOwnerGoneSchema,
  runnerGoalActionRequestSchema,
  feedbackTargetTypeSchema,
  feedbackTraceStatusSchema,
  feedbackVoteValueSchema,
  upsertIssueFeedbackVoteSchema,
  upsertIssueWatchdogSchema,
  linkIssueApprovalSchema,
  issueDocumentKeySchema,
  ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
  ISSUE_SCOPES,
  ISSUE_WATCHDOG_DISCOVERY_KINDS,
  TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  rejectIssueThreadInteractionSchema,
  restoreIssueDocumentRevisionSchema,
  respondIssueThreadInteractionSchema,
  stalledReviewDecisionSchema,
  submitIssueThreadInteractionVerdictsSchema,
  submitIssueThreadInteractionDecisionSchema,
  updateIssueWorkProductSchema,
  updateDocumentAnnotationThreadSchema,
  upsertIssueDocumentSchema,
  updateIssueSchema,
  isClosedIsolatedExecutionWorkspace,
  isMarkdownArtifactWorkProduct,
  isMarkdownAttachmentContent,
  isUuidLike,
  type IssueCreationSource,
  type IssueParentAdjustment,
  normalizeIssueIdentifier as normalizeIssueReferenceIdentifier,
  type CompactIssue,
  type CompanySearchExtractQuery,
  type CompanySearchExtractResponse,
  type CompanySearchQuery,
  type CompanySearchResponse,
  type ExecutionWorkspace,
  type IssueBlockerDiagnosticFlag,
  type IssueBlockerDiagnosticIssueSummary,
  type IssueBlockerDiagnosticNode,
  type IssueBlockerDiagnosticsReadiness,
  type IssueBlockerDiagnosticsResponse,
  type IssueSubtreeDiagnosticEdge,
  type IssueSubtreeDiagnosticNode,
  type SchemaBlock,
  type IssueSubtreeDiagnosticsResponse,
  type IssueWakeDiagnosticActivityRecord,
  type IssueWakeDiagnosticEvent,
  type IssueWakeDiagnosticWakeFailureClass,
  type IssueWakeDiagnosticWakeRequest,
  type IssueWakeDiagnosticsResponse,
  type IssueRelationIssueSummary,
  type IssueLockedStub,
  type IssueReviewPolicy,
  type IssueThreadInteractionCanonicalResolverPolicy,
  type IssueComment,
  type UndoIssueMessageResult,
  type IssueCommentPresentation,
  type IssueWatchdogDiscoveryKind,
  type ProjectWorkspace,
  type SourceTrustMetadata,
  type SuggestTasksInteraction,
  type SuccessfulRunHandoffState,
  type WorkspaceRuntimeService,
  issueWriteDenialCodeForResponsibleUserDenial,
  issueWriteDenialResponse,
  type IssueWriteDenialCode,
  type IssueWriteDenialContext,
} from "@paperclipai/shared";
import { trackAgentTaskCompleted } from "@paperclipai/shared/telemetry";
import { getTelemetryClient } from "../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../telemetry-company-scope.js";
import {
  emitArtifactCreatedAfterCommit,
  emitChatStartedIfFirstOwnerTurn,
} from "../services/product-telemetry.js";
import { isUniqueViolation } from "../db-errors.js";
import type { StorageService } from "../storage/types.js";
import { validate, validateIssueMutationBody } from "../middleware/validate.js";
import * as serviceIndex from "../services/index.js";
import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import { attentionHandledDetails, attentionHandledFor, type AttentionHandledFor } from "../services/attention-receipts.js";
import {
  accessService,
  agentService,
  budgetService,
  companySkillService,
  companyService,
  companySearchService,
  executionWorkspaceService,
  enrichWorkProductMetadataWithDiff,
  goalService,
  heartbeatService,
  issueApprovalService,
  issueRecoveryActionService,
  issueThreadInteractionService,
  inboxAgentPolicyService,
  ISSUE_LIST_DEFAULT_LIMIT,
  ISSUE_LIST_MAX_LIMIT,
  issueReferenceService,
  issueService,
  type ActivityPublication,
  type IssueFilters,
  type IssueListOptions,
  clampIssueListLimit,
  documentService,
  documentAnnotationService,
  logActivity,
  publishActivity,
  projectService,
  routineService,
  workProductService,
} from "../services/index.js";
import { parseScopeFilter } from "../services/issue-visibility.js";
import {
  findInaccessibleChannelIds,
  resolveHeadlessActor,
} from "../services/headless-common.js";
import { validateSchemaBlocks } from "../services/headless-schemas.js";
import { mergeIssueKvLabelsOrThrow } from "../services/issue-visibility.js";
import {
  applyStructuredIssueCompletionInTransaction,
  assertAgentCannotModifyExistingResultSchemaRef,
  assertAgentResultSchemaSatisfiedOnDone,
  mergeSchemaBlocksBounded,
  parseCanonicalKvLabelFilters,
  prepareCanonicalChannelForWrite,
  prepareValidatedSchemaBlocks,
  resolveCanonicalChannelListFilter,
  resolveStructuredIssueCreateFields,
  resolveValidatedIssueOutputBlock,
  resolveValidatedResultSchemaRef,
  validateIssueKvLabelsOrThrow,
} from "../services/issue-structured-fields.js";
import {
  dedupeSchemaBlocks,
  scanSchemaFences,
} from "../services/schema-fence-scanner.js";
import {
  runnerGoalService,
  RunnerGoalActionError,
  RunnerGoalConflictError,
} from "../services/runner-goals.js";
import { ContextCompactionError, contextCompactionService } from "../services/context-compaction.js";
import { issueContextUsage } from "../services/issue-context-usage.js";
import { queueLiveRunnerPrpCommand } from "../realtime/runner-prp-ws.js";
import { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import { emitAgentTaskRunById, telemetryAdapterType } from "../services/agent-task-run-telemetry.js";
import {
  createAutomaticGoalCommentSteering,
  createQueuedCommentQueue,
  requireQueuedCommentMutationTarget,
  QueuedCommentMutationError,
  QueuedCommentMutationForbiddenError,
  type QueuedCommentIssueContext,
} from "../modules/wake-queue/index.js";
import { artifactReviewDocumentService } from "../services/artifact-review-documents.js";
import { assertCanResolveProposal } from "../services/secret-proposal-authorization.js";
import {
  buildDocumentReviewContext,
  buildPlanReviewContext,
} from "../services/plan-review-context.js";
import {
  decideIssueReviewPathRecovery,
  ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
  isReviewPathRecoveryIdempotencyConflict,
  REVIEW_PATH_RECOVERY_INSTRUCTION,
} from "../services/recovery/review-path-recovery.js";
import {
  hydrateSuccessfulRunHandoffLiveness,
  selectLatestSuccessfulRunHandoffActivityRows,
} from "../services/successful-run-handoff-state.js";
import {
  TASK_WATCHDOG_ORIGIN_KIND,
  resolveTaskWatchdogMutationScope,
  taskWatchdogScopeAllowsIssueMutation,
} from "../services/task-watchdog-scope.js";
import type {
  TaskWatchdogServiceDeps,
  taskWatchdogService,
} from "../services/task-watchdogs.js";
import { logger } from "../middleware/logger.js";
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  unauthorized,
  unprocessable,
} from "../errors.js";
import { privateJsonEtag } from "../middleware/private-json-etag.js";
import { createRequestPromiseMemo } from "../lib/request-promise-memo.js";
import {
  assertAuthenticated,
  assertBoard,
  assertCompanyAccess,
  getAccessibleResource,
  getActorInfo,
  hasCompanyAccess,
  issueNotFoundBody,
  resolveBoardFormalApprovalAuthority,
} from "./authz.js";
import {
  assertNoAgentHostWorkspaceCommandMutation,
  collectIssueWorkspaceCommandPaths,
} from "./workspace-command-authz.js";
import { shouldWakeAssigneeOnCheckout } from "./issues-checkout-wakeup.js";
import {
  formatAttachmentSize,
  GENERIC_ATTACHMENT_CONTENT_TYPES,
  isAllowedContentType,
  isInlineAttachmentContentType,
  isVideoAttachmentContentType,
  MAX_ATTACHMENT_BYTES,
  MAX_SVG_SANITIZATION_BYTES,
  MAX_VIDEO_ATTACHMENT_BYTES,
  normalizeContentType,
  normalizeUploadAttachmentContentType,
  SVG_CONTENT_TYPE,
} from "../attachment-types.js";
import {
  createSpoolStorage,
  type RecordUploadSpoolLease,
  type SpooledUploadedFile,
} from "../services/record-upload-spool-limiter.js";
import { attachmentUploadSpoolLimiter } from "../services/upload-spool.js";
import { sanitizeSvgBuffer } from "./assets.js";
import { retainBacklogHumanAssignment } from "../services/human-directed-work.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { resolveResponsibleUserIdForAssignmentUpdate } from "../services/issue-responsible-user.js";
import {
  getDefaultCloudTrialInferenceController,
  isCloudTrialWorkGateExecutableStatus,
  isCloudTrialWorkGateExemptOriginKind,
} from "../services/cloud-trial-inference.js";
import { shouldWakeAssigneeForIssueComment } from "../services/issue-comment-wakeup.js";
import { agentTaskWorkspaceHoldRefusesStart } from "../services/remote-workspace-writer-hold.js";
import { createSecretProposalsService } from "../services/secret-proposals.js";
import {
  renderOnboardingGreeting,
  ONBOARDING_GREETING_AUTHORIZATION_REASON,
} from "../services/onboarding-greeting.js";
import {
  buildOnboardingFirstTaskBrief,
  buildOnboardingFirstTaskOpeningQuestion,
} from "../services/onboarding-first-task-assets.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeStateKey,
  findExistingIssueBlockersResolvedWakeForReadyState,
  shouldWakeOnRestoredBlockedDependency,
} from "../services/issue-dependency-wakeups.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import {
  executionWorkspaceService as executionWorkspaceServiceDirect,
  STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS,
} from "../services/execution-workspaces.js";
import { decisionTrainingService } from "../services/decision-training.js";
import { feedbackService } from "../services/feedback.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
  ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
  ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
  ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
  readAcceptedPlanConfirmationTarget,
  type IssuePostCommitAction,
} from "../services/issues.js";
import {
  loadParentChainWith,
  placeTaskParent,
  planParentChange,
  type IssueParentDepthPolicy,
  type ParentPlacement,
} from "../services/issue-hierarchy.js";
import {
  authorizationDeniedDetails,
  issueReadSqlCondition,
  resolveBoardIssueReadShape,
  projectReadSqlCondition,
} from "../services/authorization.js";
import { stalledReviewDecisionService } from "../services/stalled-review-decisions.js";
import { environmentService } from "../services/environments.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { ensurePersonalPrivateProject } from "../services/projects.js";
import { redactSensitiveText } from "../redaction.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import {
  deliverNativeQuestionResponse,
  requestNativeQuestionRunCancellation,
  validateNativeQuestionResponseInput,
} from "../services/native-runtime/native-question-bridge.js";
import {
  createCompanySearchRateLimiter,
  type CompanySearchRateLimiter,
} from "../services/company-search-rate-limit.js";
import {
  applyIssueExecutionPolicyTransition,
  assertExpectedExecutionStageMatch,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  redactIssueMonitorExternalRef,
  setIssueExecutionPolicyMonitorScheduledBy,
} from "../services/issue-execution-policy.js";
import { buildExecutionWorkspaceAdapterConfig, parseProjectExecutionWorkspacePolicy, parseIssueExecutionWorkspaceSettings } from "../services/execution-workspace-policy.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH,
  resolveCoreTrustPreset,
  type TrustPresetResolution,
} from "../services/trust-preset-resolver.js";
import { externalObjectService } from "../services/external-objects.js";
import { getExternalChannelBindingSummary } from "../services/chat-channel-binding.js";
import { duetResetMetadata } from "../modules/external-agents/index.js";
import { deliverAgentUnblockNotification } from "../services/routable-blocked.js";
import {
  assertIssueReviewVerdictActorAllowed,
  isIssueReviewVerdictInteraction,
  resolveIssueReviewRequester,
} from "../services/issue-review-policy.js";
import {
  addressedHumanOnlyDenialMessage,
  evaluateIssueThreadInteractionResolverAudience,
  conversationInteractionResponderAllowed,
  issueThreadInteractionAttentionAgentAllowed,
  type IssueThreadInteractionResolverAudienceDecision,
  type IssueThreadInteractionResolverRestriction,
} from "../services/issue-thread-interaction-resolution.js";
import { requireDeletionApproval } from "../services/agent-deletion-approval.js";
import { resolveSelectedSuggestedTasks } from "../services/issue-thread-interactions.js";
import { presentReviewQuestion } from "../services/question-interaction-answers.js";
import {
  crossIssueInfluenceLimitError,
  crossIssueInfluenceRunContextError,
  observeCrossIssueInfluence,
  type CrossIssueInfluenceKind,
} from "../services/cross-issue-influence-limit.js";
import {
  NativeSessionSteeringError,
} from "../services/native-runtime/native-session-executor.js";
import {
  buildQueuedCommentQueueSnapshot,
  queuedCommentIdsFromWakePayload,
  readQueuedCommentsIssueContext,
} from "../services/issue-queued-comment-queue.js";

const MAX_ISSUE_COMMENT_LIMIT = 500;
const updateIssueRouteSchema = updateIssueSchema.extend({
  interrupt: z.boolean().optional(),
});
function queuedCommentDiscardDenial(issue: { identifier?: string | null }, comment: { authorAgentId: string | null }) {
  const identifier = issue.identifier ?? null;
  const prefix = identifier && /^[A-Z][A-Z0-9]*-\d+$/.test(identifier) ? identifier.split("-")[0] : null;
  const where = identifier && prefix ? `[${identifier}](/${prefix}/issues/${identifier})` : "its task";
  if (comment.authorAgentId) {
    return `A board user with access to ${where} can discard this agent-authored queued message from its queue. `
      + "The authoring agent can also cancel its own message. Do not try other agent routes.";
  }
  return `Only the author of a queued comment can discard it, from that queued message's menu on ${where}. `
    + "This denial is final: no user, admin or agent override exists, so do not try other routes. "
    + `Tell the author to discard it there.`;
}

const queuedCommentMutationTargetSchema = z.object({
  queueId: z.string().min(1),
  revision: z.string().min(1),
});
const queuedCommentSteeringTargetSchema =
  queuedCommentMutationTargetSchema.extend({
    targetRunId: z.string().uuid(),
  });
const queuedCommentInterruptTargetSchema = queuedCommentMutationTargetSchema.extend({
  targetRunId: z.string().uuid().nullable(),
});
function requireQueuedCommentIdParam(req: Request): string {
  const commentId = z.string().uuid().safeParse(req.params.commentId);
  if (!commentId.success) throw badRequest("Invalid queued message reference");
  return commentId.data;
}
const editQueuedCommentSchema = queuedCommentMutationTargetSchema.extend({
  body: z
    .string()
    .min(1)
    .max(200_000)
    .refine(
      (value) => value.trim().length > 0,
      "Queued message cannot be empty",
    ),
});
const reorderQueuedCommentsSchema = queuedCommentMutationTargetSchema.extend({
  orderedCommentIds: z.array(z.string().min(1)).max(MAX_ISSUE_COMMENT_LIMIT),
});

function prefersMinimalIssueUpdateResponse(req: Request) {
  return (req.get("Prefer") ?? "")
    .split(",")
    .some((preference) => preference.trim().toLowerCase() === "return=minimal");
}

const refreshExternalObjectsSchema = z
  .object({
    objectIds: z.array(z.string().guid()).max(50).optional(),
  })
  .strict();
const inboxArchiveBodySchema = z
  .object({
    userId: z.string().trim().min(1).optional(),
}).strict().default({});
const externalObjectSummariesSchema = z.object({
  issueIds: z.array(z.string().uuid()).max(1000),
}).strict();
const revokeIssueAccessGrantSchema = z.object({}).strict().default({});
const createIssueAccessGrantSchema = z.object({
  subjectType: z.enum(["user", "agent", "team"]),
  subjectId: z.string().trim().min(1),
  source: z.enum(["explicit", "team"]).optional(),
  includeReferencedIssueIds: z.array(z.string().guid()).max(50).optional(),
}).strict();

type ParsedExecutionState = NonNullable<
  ReturnType<typeof parseIssueExecutionState>
>;
type NormalizedExecutionPolicy = NonNullable<
  ReturnType<typeof normalizeIssueExecutionPolicy>
>;
type IssueRouteSnapshot = typeof issueRows.$inferSelect;
type RecoveryRevalidationTrigger =
  "issue_update" | "comment" | "document" | "work_product" | "read_projection";
type CompanySearchService = {
  extract(
    companyId: string,
    query: CompanySearchExtractQuery,
    options?: { issueReadCondition?: SQL<boolean> },
  ): Promise<CompanySearchExtractResponse>;
  search(
    companyId: string,
    query: CompanySearchQuery,
    options?: { issueReadCondition?: SQL<boolean>; projectReadCondition?: SQL<boolean> },
  ): Promise<CompanySearchResponse>;
};
type ActivityIssueRelationSummary = {
  id: string;
  identifier: string | null;
  title: string;
};
type ActivityExecutionParticipant = Pick<
  NormalizedExecutionPolicy["stages"][number]["participants"][number],
  "type" | "agentId" | "userId"
>;
type ExecutionStageWakeContext = {
  wakeRole: "reviewer" | "approver" | "executor";
  stageId: string | null;
  stageType: ParsedExecutionState["currentStageType"];
  currentParticipant: ParsedExecutionState["currentParticipant"];
  returnAssignee: ParsedExecutionState["returnAssignee"];
  reviewRequest: ParsedExecutionState["reviewRequest"];
  lastDecisionOutcome: ParsedExecutionState["lastDecisionOutcome"];
  allowedActions: string[];
};
type SuccessfulRunHandoffActivityRow = {
  entityId: string;
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};
type TaskWatchdogService = ReturnType<typeof taskWatchdogService>;
type TaskWatchdogServiceFactory = typeof taskWatchdogService;

function applyCreateIssueStatusDefault(
  req: Request,
  res: Response,
  next: () => void,
) {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    next();
    return;
  }

  const rawBody = req.body as Record<string, unknown>;
  res.locals.rawCreateIssueVisibility = rawBody.visibility;
  const resolution = resolveCreateIssueStatusDefault(
    rawBody,
  );
  res.locals.createIssueStatusDefault = resolution;
  if (resolution.defaulted) {
    req.body = {
      ...req.body,
      status: resolution.status,
    };
  }
  next();
}

function noopTaskWatchdogService(): TaskWatchdogService {
  return {
    readIdleSchedule: async () => ({ blocked: true, state: "unavailable", deadlines: [] }),
    getActiveForIssue: async () => null,
    listActiveSummariesForIssues: async () => new Map(),
    upsertForIssue: async () => {
      throw unprocessable("Task watchdog service is unavailable");
    },
    disableForIssue: async () => null,
    reconcileTaskWatchdogs: async () => ({
      checked: 0,
      failed: 0,
      triggered: 0,
      live: 0,
      pendingFirstRun: 0,
      alreadyReviewed: 0,
      incomplete: 0,
      incompleteIssueIds: [],
      skipped: 0,
      watchdogIssueIds: [],
    }),
    reconcileForIssueAndAncestors: async () => ({
      checked: 0,
      failed: 0,
      triggered: 0,
      pendingFirstRun: 0,
      incomplete: 0,
      incompleteIssueIds: [],
      skipped: 0,
      watchdogIssueIds: [],
    }),
    revalidateMutationScope: async () => ({
      allowed: true,
      classification: {
        state: "stopped",
        reason: "Task watchdog service unavailable in this route context.",
        includedIssueIds: [],
        stopFingerprint: "task_watchdog_stop:unavailable",
        stoppedLeaves: [],
        stopSnapshot: {
          version: 2,
          fingerprint: "task_watchdog_stop:unavailable",
          materialLeaves: [],
          waitsByIssueId: {},
        },
        pendingInteractionsByIssueId: {},
      },
    }),
  };
}

function buildAttachmentContentPath(attachmentId: string): string {
  return `/api/attachments/${attachmentId}/content`;
}

const GENERIC_RESPONSE_ATTACHMENT_CONTENT_TYPES = new Set(
  GENERIC_ATTACHMENT_CONTENT_TYPES,
);

function inferVideoContentTypeFromFilename(
  filename: string | null | undefined,
): string | null {
  const lower = (filename ?? "").toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (
    lower.endsWith(".mov") ||
    lower.endsWith(".qt") ||
    lower.endsWith(".quicktime")
  )
    return "video/quicktime";
  return null;
}

function resolveAttachmentResponseContentType(input: {
  storedContentType: string | null | undefined;
  objectContentType?: string | null;
  originalFilename?: string | null;
}) {
  const storedContentType = normalizeContentType(
    input.storedContentType || input.objectContentType,
  );
  if (!GENERIC_RESPONSE_ATTACHMENT_CONTENT_TYPES.has(storedContentType))
    return storedContentType;
  return (
    inferVideoContentTypeFromFilename(input.originalFilename) ??
    storedContentType
  );
}

function requiresPaperclipAttachmentMetadata(
  input: {
    type?: unknown;
    provider?: unknown;
  },
  fallback?: {
    type?: string | null;
    provider?: string | null;
  },
) {
  const type =
    typeof input.type === "string" ? input.type : (fallback?.type ?? null);
  const provider =
    typeof input.provider === "string"
      ? input.provider
      : (fallback?.provider ?? null);
  return type === "artifact" && provider === "paperclip";
}

const attachmentArtifactMetadataInputSchema = z
  .object({
    attachmentId: z.string().guid(),
  })
  .passthrough();

function buildCreateIssueActivityStatusDetails(
  issue: { assigneeAgentId: string | null; assigneeUserId: string | null; status: string },
  res: Response,
) {
  const statusDefault = res.locals.createIssueStatusDefault as
    ReturnType<typeof resolveCreateIssueStatusDefault> | undefined;
  const assignmentWakeSkipped =
    !issue.assigneeAgentId || issue.status === "backlog";
  return {
    assigneeAgentId: issue.assigneeAgentId,
    assigneeUserId: issue.assigneeUserId,
    status: issue.status,
    statusDefaulted: statusDefault?.defaulted ?? false,
    statusDefaultReason: statusDefault?.reason ?? "explicit",
    assignmentWakeSkipped,
    assignmentWakeSkipReason: assignmentWakeSkipped
      ? issue.assigneeAgentId
        ? "assigned_backlog"
        : "no_agent_assignee"
      : null,
  };
}

const ISSUE_WORKSPACE_AUDIT_FIELDS = new Set([
  "projectWorkspaceId",
  "executionWorkspaceId",
  "executionWorkspacePreference",
  "executionWorkspaceSettings",
]);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function readObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasOwn(record: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

async function auditAgentIssueCreateAttributionSpoof(input: {
  db: Db;
  req: Request;
  companyId: string;
  entityId?: string | null;
  surface: string;
  field: "responsibleUserId" | "createdByUserId";
  action: "rejected" | "stripped";
  requestedValue: string | null;
}) {
  const actor = getActorInfo(input.req);
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    action:
      input.action === "rejected"
        ? "issue.attribution_spoof_rejected"
        : "issue.attribution_spoof_stripped",
    entityType: input.entityId ? "issue" : "company",
    entityId: input.entityId ?? input.companyId,
    details: {
      surface: input.surface,
      field: input.field,
      requestedValue: input.requestedValue,
      derivedFrom: "authenticated_actor",
    },
  });
}

async function auditAgentIssueCommentAttributionSpoof(input: {
  db: Db;
  req: Request;
  issue: { id: string; companyId: string; identifier: string | null };
  surface: "issue.comment.create" | "issue.patch.comment";
  requestedValue: string | null;
}) {
  const actor = getActorInfo(input.req);
  await logActivity(input.db, {
    companyId: input.issue.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    responsibleUserIdOverride: authenticatedActorResponsibleUserId(input.req),
    action: "issue.attribution_spoof_rejected",
    entityType: "issue",
    entityId: input.issue.id,
    details: {
      identifier: input.issue.identifier,
      surface: input.surface,
      field: "onBehalfOfUserId",
      requestedValue: input.requestedValue,
      derivedFrom: "authenticated_actor",
    },
  });
}

async function sanitizeIssueCreateAttribution<T extends object>(
  db: Db,
  req: Request,
  res: Response,
  companyId: string,
  input: T,
  options: { surface: string; entityId?: string | null },
) {
  const sanitized = { ...input } as T & Record<string, unknown>;
  if (req.actor.type !== "agent") return sanitized;

  if (
    hasOwn(sanitized, "responsibleUserId") &&
    sanitized.responsibleUserId != null
  ) {
    await auditAgentIssueCreateAttributionSpoof({
      db,
      req,
      companyId,
      entityId: options.entityId,
      surface: options.surface,
      field: "responsibleUserId",
      action: "rejected",
      requestedValue: readNonEmptyString(sanitized.responsibleUserId),
    });
    res
      .status(422)
      .json({ error: "Agent-created issues cannot set responsibleUserId" });
    return null;
  }

  if (
    hasOwn(sanitized, "createdByUserId") &&
    sanitized.createdByUserId != null
  ) {
    await auditAgentIssueCreateAttributionSpoof({
      db,
      req,
      companyId,
      entityId: options.entityId,
      surface: options.surface,
      field: "createdByUserId",
      action: "stripped",
      requestedValue: readNonEmptyString(sanitized.createdByUserId),
    });
    delete sanitized.createdByUserId;
  }

  delete sanitized.responsibleUserId;
  return sanitized;
}

function authenticatedActorResponsibleUserId(req: Request) {
  return req.actor.type === "agent"
    ? (req.actor.onBehalfOfUserId ?? null)
    : undefined;
}

// Matches the partial unique index that guarantees at most one onboarding
// first-task issue per company (packages/db/src/schema/issues.ts).
function isOnboardingFirstTaskConflict(error: unknown): boolean {
  for (
    let current = error, depth = 0;
    current && typeof current === "object" && depth < 5;
    current = (current as { cause?: unknown }).cause, depth += 1
  ) {
    const candidate = current as {
      code?: string;
      constraint?: string;
      message?: string;
    };
    if (
      candidate.code === "23505" &&
      (candidate.constraint === "issues_onboarding_first_task_uq" ||
        (typeof candidate.message === "string" &&
          candidate.message.includes("issues_onboarding_first_task_uq")))
    ) {
      return true;
    }
  }
  return false;
}

function issueWriteAuthorizationReason(
  req: Request,
  decision: true | { reason?: string | null },
) {
  if (decision !== true && decision.reason) return decision.reason;
  return req.actor.type === "agent"
    ? "allow_scoped_agent_write"
    : "allow_board_actor";
}

function readPlanConfirmationTargetForIssue(payload: unknown, issueId: string) {
  const target = readObject(readObject(payload).target);
  if (target.type !== "issue_document" || target.key !== "plan") return null;
  // The interaction contract makes issueId optional; null/omitted means the
  // issue containing this interaction, just as target snapshot validation does.
  const targetIssueId = target.issueId == null ? issueId : readNonEmptyString(target.issueId);
  if (targetIssueId !== issueId) return null;
  return {
    issueId,
    documentId: readNonEmptyString(target.documentId),
    key: "plan",
    revisionId: readNonEmptyString(target.revisionId),
    revisionNumber:
      typeof target.revisionNumber === "number" ? target.revisionNumber : null,
  };
}

function readConfirmationResultForWake(result: unknown) {
  const parsed = readObject(result);
  if (Object.keys(parsed).length === 0) return null;
  return {
    outcome: readNonEmptyString(parsed.outcome),
    reason:
      readNonEmptyString(parsed.reason) ??
      readNonEmptyString(parsed.rejectionReason),
    commentId: readNonEmptyString(parsed.commentId),
  };
}

function readNativeCompletionReviewForWake(input: {
  payload: unknown;
  result: unknown;
  status: string;
}) {
  const target = readObject(readObject(input.payload).target);
  if (target.type !== "custom" || target.key !== "native_completion_review")
    return null;
  const result = readConfirmationResultForWake(input.result);
  return {
    decisionId: readNonEmptyString(target.revisionId),
    outcome: result?.outcome ?? input.status,
    reviewerReason: result?.reason ?? null,
    instruction:
      input.status === "rejected"
        ? "Address only the reviewer rejection for the accepted source run. Use the existing result and evidence; do not redo completed implementation or unrelated work."
        : "The completion review was resolved; preserve the accepted source-run result and disposition lineage.",
  };
}

function hasIssueWorkspaceAuditChange(previous: Record<string, unknown>) {
  return Object.keys(previous).some((key) =>
    ISSUE_WORKSPACE_AUDIT_FIELDS.has(key),
  );
}

function labelIssueWorkspaceMode(mode: string | null) {
  switch (mode) {
    case "shared_workspace":
      return "Project default";
    case "isolated_workspace":
      return "New isolated workspace";
    case "operator_branch":
      return "Operator branch";
    case "reuse_existing":
      return "Reuse existing workspace";
    case "agent_default":
      return "Agent default";
    case "inherit":
      return "Inherited workspace";
    default:
      return "No workspace";
  }
}

type IssueWorkspaceAuditInput = {
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: unknown;
};

type WorkspaceNameMaps = {
  projectWorkspaceNames: Map<string, string>;
  executionWorkspaceNames: Map<string, string>;
};

function emptyWorkspaceNameMaps(): WorkspaceNameMaps {
  return {
    projectWorkspaceNames: new Map(),
    executionWorkspaceNames: new Map(),
  };
}

function summarizeIssueWorkspaceForActivity(
  issue: IssueWorkspaceAuditInput,
  names: WorkspaceNameMaps,
) {
  const settings = parseIssueExecutionWorkspaceSettings(
    issue.executionWorkspaceSettings,
    { includeEnvironmentId: true },
  );
  const mode = settings?.mode ?? issue.executionWorkspacePreference ?? null;
  const executionWorkspaceId = issue.executionWorkspaceId ?? null;
  const projectWorkspaceId = issue.projectWorkspaceId ?? null;

  const label = (() => {
    if (executionWorkspaceId) {
      return (
        names.executionWorkspaceNames.get(executionWorkspaceId) ??
        `Workspace ${executionWorkspaceId.slice(0, 8)}`
      );
    }
    if (projectWorkspaceId) {
      return (
        names.projectWorkspaceNames.get(projectWorkspaceId) ??
        `Workspace ${projectWorkspaceId.slice(0, 8)}`
      );
    }
    return labelIssueWorkspaceMode(mode);
  })();

  return {
    label,
    projectWorkspaceId,
    executionWorkspaceId,
    mode,
  };
}

async function buildIssueWorkspaceChangeActivityDetails(
  db: Db,
  companyId: string,
  previousIssue: IssueWorkspaceAuditInput,
  nextIssue: IssueWorkspaceAuditInput,
) {
  const projectWorkspaceIds = [
    previousIssue.projectWorkspaceId,
    nextIssue.projectWorkspaceId,
  ].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const executionWorkspaceIds = [
    previousIssue.executionWorkspaceId,
    nextIssue.executionWorkspaceId,
  ].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );

  const [projectRows, executionRows] = await Promise.all([
    projectWorkspaceIds.length > 0
      ? db
          .select({ id: projectWorkspaces.id, name: projectWorkspaces.name })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, companyId),
              inArray(projectWorkspaces.id, projectWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
    executionWorkspaceIds.length > 0
      ? db
          .select({
            id: executionWorkspaces.id,
            name: executionWorkspaces.name,
          })
          .from(executionWorkspaces)
          .where(
            and(
              eq(executionWorkspaces.companyId, companyId),
              inArray(executionWorkspaces.id, executionWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
  ]);

  const names: WorkspaceNameMaps = {
    projectWorkspaceNames: new Map(
      projectRows.map((row) => [row.id, row.name]),
    ),
    executionWorkspaceNames: new Map(
      executionRows.map((row) => [row.id, row.name]),
    ),
  };

  return {
    from: summarizeIssueWorkspaceForActivity(previousIssue, names),
    to: summarizeIssueWorkspaceForActivity(nextIssue, names),
  };
}

function hasExecutionParticipant(value: unknown) {
  const state = parseIssueExecutionState(value);
  if (!state || state.status !== "pending") return false;
  const participant = state.currentParticipant;
  if (!participant) return false;
  if (participant.type === "agent") return Boolean(participant.agentId);
  if (participant.type === "user") return Boolean(participant.userId);
  return false;
}

function hasScheduledMonitor(input: {
  existingMonitorNextCheckAt?: Date | null;
  patchMonitorNextCheckAt?: unknown;
  executionPolicy?: unknown;
}) {
  if (
    input.patchMonitorNextCheckAt instanceof Date &&
    !Number.isNaN(input.patchMonitorNextCheckAt.getTime())
  )
    return true;
  if (
    input.patchMonitorNextCheckAt === undefined &&
    input.existingMonitorNextCheckAt
  )
    return true;
  const policy = normalizeIssueExecutionPolicy(input.executionPolicy ?? null);
  return Boolean(policy?.monitor?.nextCheckAt);
}

function successfulRunHandoffStateFromActivity(row: {
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
}): SuccessfulRunHandoffState | null {
  const details = row.details ?? {};
  const state =
    row.action === "issue.successful_run_handoff_required"
      ? "required"
      : row.action === "issue.successful_run_handoff_resolved"
        ? "resolved"
        : row.action === "issue.successful_run_handoff_escalated"
          ? "escalated"
          : null;
  if (!state) return null;

  const detectedProgressSummary =
    readNonEmptyString(details.detectedProgressSummary) ??
    readNonEmptyString(details.detected_progress_summary) ??
    null;

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readNonEmptyString(details.sourceRunId) ??
      readNonEmptyString(details.source_run_id) ??
      readNonEmptyString(details.resumeFromRunId) ??
      row.runId ??
      null,
    correctiveRunId:
      readNonEmptyString(details.correctiveRunId) ??
      readNonEmptyString(details.corrective_run_id) ??
      (state !== "required" ? row.runId : null),
    assigneeAgentId:
      readNonEmptyString(details.assigneeAgentId) ??
      readNonEmptyString(details.agentId) ??
      row.agentId ??
      null,
    detectedProgressSummary: detectedProgressSummary
      ? redactSensitiveText(detectedProgressSummary)
      : null,
    createdAt: row.createdAt,
  };
}

async function listSuccessfulRunHandoffStates(
  db: Db,
  companyId: string,
  issueIds: string[],
  options?: {
    hydrateLiveness?: boolean;
    observePhase?: ObservedSubphaseRunner<IssueListHandoffSubphase>;
  },
): Promise<Map<string, SuccessfulRunHandoffState>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return new Map();
  const observe = <T>(
    phase: IssueListHandoffSubphase,
    read: () => Promise<T>,
    attributes?: ObservedPhaseAttributes,
  ): Promise<T> => (options?.observePhase ? options.observePhase(phase, read, attributes) : read());
  const rows = (await observe(
    "activity",
    () => selectLatestSuccessfulRunHandoffActivityRows(db, companyId, uniqueIssueIds),
    { "paperclip.issue_list.issue_count": uniqueIssueIds.length },
  )) as SuccessfulRunHandoffActivityRow[];

  const states = new Map<string, SuccessfulRunHandoffState>();
  for (const row of rows) {
    if (states.has(row.entityId)) continue;
    const state = successfulRunHandoffStateFromActivity(row);
    if (state) states.set(row.entityId, state);
  }
  if (options?.hydrateLiveness === false) return states;
  const unresolvedCount = [...states.values()].filter(
    (state) => state.state === "required" || state.state === "escalated",
  ).length;
  if (unresolvedCount === 0) return states;
  return observe(
    "liveness",
    () => hydrateSuccessfulRunHandoffLiveness(db, companyId, states),
    { "paperclip.issue_list.issue_count": unresolvedCount },
  );
}

type RecoveryActionsLister = {
  listActiveForIssues: (
    companyId: string,
    sourceIssueIds: string[],
  ) => Promise<
    Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>
  >;
};

async function relationRecoveryActionMap(
  actor: Request["actor"],
  recoveryActionsSvc: RecoveryActionsLister,
  companyId: string,
  relations: {
    blockedBy: IssueRelationIssueSummary[];
    blocks: IssueRelationIssueSummary[];
  },
): Promise<
  Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>
> {
  const candidates: IssueRelationIssueSummary[] = [];
  const visit = (summary: IssueRelationIssueSummary) => {
    candidates.push(summary);
    for (const terminal of summary.terminalBlockers ?? []) {
      visit(terminal);
    }
  };
  for (const blocker of relations.blockedBy) visit(blocker);
  for (const blocking of relations.blocks) visit(blocking);
  if (candidates.length === 0) return new Map();
  const ids = [...new Set(candidates.map((summary) => summary.id))];
  const actions = await recoveryActionsSvc.listActiveForIssues(companyId, ids);
  return new Map([...actions].map(([id, action]) => [id, withoutRecoveryTextForSupportSession(actor, action)]));
}

function withRecoveryActionsOnRelationSummaries(
  relations: {
    blockedBy: IssueRelationIssueSummary[];
    blocks: IssueRelationIssueSummary[];
  },
  recoveryActionByIssueId: Map<
    string,
    NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>
  >,
) {
  const augment = (
    summary: IssueRelationIssueSummary,
  ): IssueRelationIssueSummary => ({
    ...summary,
    activeRecoveryAction:
      recoveryActionByIssueId.get(summary.id) ??
      summary.activeRecoveryAction ??
      null,
    terminalBlockers: summary.terminalBlockers?.map(augment),
  });
  return {
    blockedBy: relations.blockedBy.map(augment),
    blocks: relations.blocks.map(augment),
  };
}

type IssueBlockerDiagnosticReadableIssue = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

type IssueBlockerDiagnosticAuthzIssue = IssueBlockerDiagnosticReadableIssue & {
  companyId: string;
  projectId: string | null;
  parentId: string | null;
};

function toIssueBlockerDiagnosticSummary(
  issue: IssueBlockerDiagnosticReadableIssue,
): IssueBlockerDiagnosticIssueSummary {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status as IssueBlockerDiagnosticIssueSummary["status"],
    priority: issue.priority as IssueBlockerDiagnosticIssueSummary["priority"],
    assigneeAgentId: issue.assigneeAgentId,
    assigneeUserId: issue.assigneeUserId,
  };
}

function blockerDiagnosticLabel(issue: IssueBlockerDiagnosticIssueSummary) {
  return issue.identifier ?? issue.title;
}

function buildIssueBlockerDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  blockers: IssueBlockerDiagnosticAuthzIssue[];
  visibleBlockers: IssueBlockerDiagnosticAuthzIssue[];
  readiness: {
    allBlockersDone: boolean;
    isDependencyReady: boolean;
    unresolvedBlockerIssueIds: string[];
    pendingFinalizeBlockerIssueIds: string[];
  };
  truncated: boolean;
  maxBlockers?: number;
}): IssueBlockerDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const visibleBlockerIds = new Set(
    input.visibleBlockers.map((blocker) => blocker.id),
  );
  const omittedUnauthorizedBlockerCount = input.blockers.filter(
    (blocker) => !visibleBlockerIds.has(blocker.id),
  ).length;
  const completeVisibleSet =
    !input.truncated && omittedUnauthorizedBlockerCount === 0;
  const unresolvedIds = new Set(input.readiness.unresolvedBlockerIssueIds);
  const pendingFinalizeIds = new Set(
    input.readiness.pendingFinalizeBlockerIssueIds,
  );

  const blockers: IssueBlockerDiagnosticNode[] = input.visibleBlockers.map(
    (blockerRow) => {
      const blocker = toIssueBlockerDiagnosticSummary(blockerRow);
      const isPendingFinalize = pendingFinalizeIds.has(blocker.id);
      const isUnresolved = unresolvedIds.has(blocker.id);
      const flags: IssueBlockerDiagnosticFlag[] = [];
      if (issue.status === "blocked" && blocker.status === "done")
        flags.push("done_but_blocking");
      if (blocker.status === "cancelled")
        flags.push("cancelled_blocker_in_set");
      if (isPendingFinalize) flags.push("workspace_finalize_pending");

      return {
        ...blocker,
        isUnresolved,
        isPendingFinalize,
        isDependencyReady: blocker.status === "done" && !isPendingFinalize,
        flags,
      };
    },
  );

  const readiness: IssueBlockerDiagnosticsReadiness | null = completeVisibleSet
    ? {
        allBlockersDone: input.readiness.allBlockersDone,
        isDependencyReady: input.readiness.isDependencyReady,
        unresolvedBlockerCount:
          input.readiness.unresolvedBlockerIssueIds.length,
        pendingFinalizeBlockerCount:
          input.readiness.pendingFinalizeBlockerIssueIds.length,
      }
    : null;
  const reportedOmittedUnauthorizedBlockerCount = input.truncated
    ? null
    : omittedUnauthorizedBlockerCount;

  return {
    issue,
    diagnosis: buildIssueBlockerDiagnosis({
      issue,
      blockers,
      readiness,
      omittedUnauthorizedBlockerCount: reportedOmittedUnauthorizedBlockerCount,
      truncated: input.truncated,
      maxBlockers: input.maxBlockers ?? ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    }),
    readiness,
    blockers,
    omittedUnauthorizedBlockerCount: reportedOmittedUnauthorizedBlockerCount,
    truncated: input.truncated,
    caps: {
      maxBlockers: input.maxBlockers ?? ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    },
  };
}

function buildIssueBlockerDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  blockers: IssueBlockerDiagnosticNode[];
  readiness: IssueBlockerDiagnosticsReadiness | null;
  omittedUnauthorizedBlockerCount: number | null;
  truncated: boolean;
  maxBlockers: number;
}) {
  if (input.truncated) {
    return `Blocker diagnostics for ${blockerDiagnosticLabel(input.issue)} are truncated at ${
      input.maxBlockers
    } blockers, so readiness is not reported.`;
  }
  const omittedUnauthorizedBlockerCount =
    input.omittedUnauthorizedBlockerCount ?? 0;
  if (omittedUnauthorizedBlockerCount > 0) {
    return `One or more blockers for ${blockerDiagnosticLabel(
      input.issue,
    )} are outside this actor's authorization boundary, so this diagnosis only covers visible blockers.`;
  }
  if (input.blockers.length === 0) {
    return input.issue.status === "blocked"
      ? `${blockerDiagnosticLabel(input.issue)} is blocked but has no first-class blocker relations.`
      : null;
  }

  const pendingFinalize = input.blockers.find(
    (blocker) => blocker.isPendingFinalize,
  );
  if (pendingFinalize) {
    return `${blockerDiagnosticLabel(input.issue)} is waiting for ${blockerDiagnosticLabel(
      pendingFinalize,
    )} to finish workspace finalization.`;
  }

  const cancelled = input.blockers.find(
    (blocker) => blocker.status === "cancelled",
  );
  if (cancelled) {
    return `${blockerDiagnosticLabel(input.issue)} is blocked by ${blockerDiagnosticLabel(
      cancelled,
    )}, which is cancelled; cancelled blockers do not resolve until the blocker relation is removed or replaced.`;
  }

  const unresolved = input.blockers.find((blocker) => blocker.isUnresolved);
  if (unresolved) {
    return `${blockerDiagnosticLabel(input.issue)} is blocked by ${blockerDiagnosticLabel(
      unresolved,
    )}, which is ${unresolved.status}.`;
  }

  if (input.readiness?.isDependencyReady && input.issue.status === "blocked") {
    return `All blockers for ${blockerDiagnosticLabel(
      input.issue,
    )} are resolved, but the issue is still blocked; this is likely a stale blocker hold.`;
  }
  if (input.readiness?.isDependencyReady) {
    return `All blockers for ${blockerDiagnosticLabel(input.issue)} are resolved.`;
  }

  return null;
}

const ISSUE_WAKE_DIAGNOSTIC_KNOWN_SOURCES = new Set([
  "timer",
  "assignment",
  "on_demand",
  "automation",
]);

const ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS = new Set([
  "issue_execution_deferred",
  "chat_task_completed",
  "issue_assigned",
  "issue_blockers_resolved",
  "issue_blocker_stalled",
  "issue_commented",
  "issue_comment_mentioned",
  "issue_dependencies_blocked",
  "issue_tree_hold_active",
  "missing_issue_comment",
  "process_lost_retry",
  "run_liveness_continuation",
  "execution_reconciliation_required",
  "heartbeat.disabled",
  "heartbeat.timer.no_actionable_work",
  "heartbeat.wakeOnDemand.disabled",
]);

const ISSUE_WAKE_DIAGNOSTIC_KNOWN_STATUSES = new Set([
  "queued",
  "claimed",
  "coalesced",
  "skipped",
  "completed",
  "failed",
  "cancelled",
  "deferred_issue_execution",
]);

function dateToIso(value: Date | string | null | undefined) {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function projectWakeDiagnosticSource(value: string | null) {
  if (!value) return null;
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_SOURCES.has(value) ? value : "other";
}

export function projectWakeDiagnosticReason(value: string | null) {
  if (!value) return null;
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS.has(value) ? value : "other";
}

function projectWakeDiagnosticStatus(value: string) {
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_STATUSES.has(value) ? value : "other";
}

function wakeFailureClass(
  status: string,
  rawError: string | null,
): IssueWakeDiagnosticWakeFailureClass | null {
  if (status === "failed" || rawError) return "failed";
  if (status === "cancelled") return "cancelled";
  if (status === "skipped") return "skipped";
  return null;
}

function projectIssueWakeRequest(
  row: {
    agentId: string;
    source: string;
    reason: string | null;
    status: string;
    coalescedCount: number;
    runId: string | null;
    requestedAt: Date | string;
    claimedAt: Date | string | null;
    finishedAt: Date | string | null;
    error: string | null;
  },
  options: { includeInternalIds: boolean },
): IssueWakeDiagnosticWakeRequest {
  const status = projectWakeDiagnosticStatus(row.status);
  return {
    kind: "wake_request",
    agentId: options.includeInternalIds ? row.agentId : null,
    source: projectWakeDiagnosticSource(row.source) ?? "other",
    reason: projectWakeDiagnosticReason(row.reason),
    status,
    coalescedCount: row.coalescedCount,
    runId: options.includeInternalIds ? row.runId : null,
    requestedAt: dateToIso(row.requestedAt)!,
    claimedAt: dateToIso(row.claimedAt),
    finishedAt: dateToIso(row.finishedAt),
    failureClass: wakeFailureClass(status, row.error),
  };
}

function wakeDiagnosticActivityAction(action: string) {
  return action === "issue.tree_hold_wakeup_deferred" ? action : "other";
}

function wakeDiagnosticActivityEntityType(entityType: string) {
  return entityType === "issue" || entityType === "agent_wakeup_request"
    ? entityType
    : "other";
}

function projectIssueWakeActivityRecord(
  row: {
    action: string;
    entityType: string;
    entityId: string;
    agentId: string | null;
    runId: string | null;
    details: Record<string, unknown> | null;
    createdAt: Date | string;
  },
  issueId: string,
  options: { includeInternalIds: boolean },
): IssueWakeDiagnosticActivityRecord {
  const details =
    row.details && typeof row.details === "object" ? row.details : {};
  const action = wakeDiagnosticActivityAction(row.action);
  const rootIssueId = readNonEmptyString(details["rootIssueId"]);
  const detailIssueId = readNonEmptyString(details["issueId"]);
  const projectedRootIssueId =
    rootIssueId === issueId ||
    detailIssueId === issueId ||
    (row.entityType === "issue" && row.entityId === issueId)
      ? issueId
      : null;

  return {
    kind: "activity",
    action,
    entityType: wakeDiagnosticActivityEntityType(row.entityType),
    agentId: options.includeInternalIds
      ? (row.agentId ?? readNonEmptyString(details["agentId"]))
      : null,
    runId: options.includeInternalIds ? row.runId : null,
    createdAt: dateToIso(row.createdAt)!,
    source: projectWakeDiagnosticSource(readNonEmptyString(details["source"])),
    requestedReason: projectWakeDiagnosticReason(
      readNonEmptyString(details["requestedReason"]),
    ),
    previousReason: projectWakeDiagnosticReason(
      readNonEmptyString(details["previousReason"]),
    ),
    rootIssueId: projectedRootIssueId,
    holdId: options.includeInternalIds
      ? readNonEmptyString(details["holdId"])
      : null,
    summary:
      action === "issue.tree_hold_wakeup_deferred"
        ? "Wake was deferred because an active issue-tree hold was present."
        : "Wake-related activity was recorded.",
  };
}

function issueWakeDiagnosticEventTimestamp(event: IssueWakeDiagnosticEvent) {
  const timestamp =
    event.kind === "wake_request" ? event.requestedAt : event.createdAt;
  return new Date(timestamp).getTime();
}

function wakeDiagnosticReasonPhrase(reason: string | null) {
  return reason ? ` for ${reason}` : "";
}

function buildIssueWakeDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  events: IssueWakeDiagnosticEvent[];
  blockerDiagnostics: IssueBlockerDiagnosticsResponse;
  truncated: boolean;
  maxWakeRequests: number;
  maxActivityRecords: number;
  lookbackDays: number;
}) {
  if (input.truncated) {
    return `Wake diagnostics for ${blockerDiagnosticLabel(input.issue)} are truncated to ${
      input.maxWakeRequests
    } wake requests and ${input.maxActivityRecords} activity records over ${
      input.lookbackDays
    } days, so the diagnosis only covers returned records.`;
  }

  const latest = input.events[0];
  if (
    latest?.kind === "activity" &&
    latest.action === "issue.tree_hold_wakeup_deferred"
  ) {
    return `The most recent wake-related activity for ${blockerDiagnosticLabel(
      input.issue,
    )} was deferred by an active issue-tree hold.`;
  }
  if (latest?.kind === "wake_request") {
    if (latest.status === "deferred_issue_execution") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} is deferred${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
    if (latest.status === "failed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} failed${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}; raw error text is withheld.`;
    }
    if (
      latest.status === "skipped" ||
      latest.status === "cancelled" ||
      latest.status === "coalesced"
    ) {
      const coalesced =
        latest.coalescedCount > 0
          ? ` and coalesced ${latest.coalescedCount} additional request(s)`
          : "";
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} was ${latest.status}${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}${coalesced}.`;
    }
    if (latest.status === "queued" || latest.status === "claimed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} is currently ${latest.status}${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
    if (latest.status === "completed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} completed${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
  }

  if (input.events.length > 0) return null;

  const blockerDiagnostics = input.blockerDiagnostics;
  if (blockerDiagnostics.truncated) {
    return `No wake rows are visible for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window, and blocker diagnostics are truncated, so no wake cause is inferred.`;
  }
  if ((blockerDiagnostics.omittedUnauthorizedBlockerCount ?? 0) > 0) {
    return `No wake rows are visible for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window, and one or more blockers are outside this actor's authorization boundary.`;
  }
  if (
    input.issue.status !== "blocked" ||
    blockerDiagnostics.blockers.length === 0
  )
    return null;

  const pendingFinalize = blockerDiagnostics.blockers.find(
    (blocker) => blocker.isPendingFinalize,
  );
  if (pendingFinalize) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is waiting for ${blockerDiagnosticLabel(pendingFinalize)} to finish workspace finalization, so issue_blockers_resolved has not fired.`;
  }

  const cancelled = blockerDiagnostics.blockers.find(
    (blocker) => blocker.status === "cancelled",
  );
  if (cancelled) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is blocked by ${blockerDiagnosticLabel(cancelled)}, which is cancelled; cancelled blockers do not fire issue_blockers_resolved.`;
  }

  const unresolved = blockerDiagnostics.blockers.find(
    (blocker) => blocker.isUnresolved,
  );
  if (unresolved) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is blocked by ${blockerDiagnosticLabel(unresolved)}, which is ${unresolved.status}, so issue_blockers_resolved has not fired.`;
  }

  if (blockerDiagnostics.readiness?.isDependencyReady) {
    return `No wake row exists for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window. All visible blockers are resolved, but the issue is still blocked; this is likely a stale blocker hold or an older wake outside the lookback window.`;
  }

  return null;
}

function buildIssueWakeDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  wakeRequests: Array<{
    agentId: string;
    source: string;
    reason: string | null;
    status: string;
    coalescedCount: number;
    runId: string | null;
    requestedAt: Date | string;
    claimedAt: Date | string | null;
    finishedAt: Date | string | null;
    error: string | null;
  }>;
  activityRecords: Array<{
    action: string;
    entityType: string;
    entityId: string;
    agentId: string | null;
    runId: string | null;
    details: Record<string, unknown> | null;
    createdAt: Date | string;
  }>;
  blockerDiagnostics: IssueBlockerDiagnosticsResponse;
  truncatedWakeRequests: boolean;
  truncatedActivityRecords: boolean;
  includeInternalIds: boolean;
  maxWakeRequests?: number;
  maxActivityRecords?: number;
  lookbackDays?: number;
}): IssueWakeDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const events: IssueWakeDiagnosticEvent[] = [
    ...input.wakeRequests.map((record) =>
      projectIssueWakeRequest(record, {
        includeInternalIds: input.includeInternalIds,
      }),
    ),
    ...input.activityRecords.map((record) =>
      projectIssueWakeActivityRecord(record, issue.id, {
        includeInternalIds: input.includeInternalIds,
      }),
    ),
  ].sort(
    (left, right) =>
      issueWakeDiagnosticEventTimestamp(right) -
      issueWakeDiagnosticEventTimestamp(left),
  );
  const truncated =
    input.truncatedWakeRequests || input.truncatedActivityRecords;
  const maxWakeRequests =
    input.maxWakeRequests ?? ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS;
  const maxActivityRecords =
    input.maxActivityRecords ?? ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS;
  const lookbackDays =
    input.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS;
  const diagnosis = buildIssueWakeDiagnosis({
    issue,
    events,
    blockerDiagnostics: input.blockerDiagnostics,
    truncated,
    maxWakeRequests,
    maxActivityRecords,
    lookbackDays,
  });

  return {
    issue,
    diagnosis,
    likelyReason: diagnosis,
    events,
    wakeRequestCount: input.wakeRequests.length,
    activityRecordCount: input.activityRecords.length,
    truncated,
    truncatedSections: {
      wakeRequests: input.truncatedWakeRequests,
      activityRecords: input.truncatedActivityRecords,
    },
    caps: {
      maxWakeRequests,
      maxActivityRecords,
      lookbackDays,
    },
  };
}

type IssueSubtreeDiagnosticAuthzNode = IssueBlockerDiagnosticAuthzIssue & {
  depth: number;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type IssueSubtreeDiagnosticBlockerAuthzRow =
  IssueBlockerDiagnosticAuthzIssue & {
    blockedIssueId: string;
    relationCreatedAt: Date | string;
  };

type IssueSubtreeDiagnosticWakeRequestRow = {
  issueId: string;
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date | string;
  claimedAt: Date | string | null;
  finishedAt: Date | string | null;
  error: string | null;
};

type IssueSubtreeDiagnosticActivityRow = {
  issueId: string;
  action: string;
  entityType: string;
  entityId: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date | string;
};

function groupByIssueId<T extends { issueId: string }>(rows: T[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const issueRows = map.get(row.issueId) ?? [];
    issueRows.push(row);
    map.set(row.issueId, issueRows);
  }
  return map;
}

function groupBlockersByBlockedIssueId(
  rows: IssueSubtreeDiagnosticBlockerAuthzRow[],
) {
  const map = new Map<string, IssueSubtreeDiagnosticBlockerAuthzRow[]>();
  for (const row of rows) {
    const issueRows = map.get(row.blockedIssueId) ?? [];
    issueRows.push(row);
    map.set(row.blockedIssueId, issueRows);
  }
  return map;
}

function issueSubtreeEdgeTimestamp(edge: IssueSubtreeDiagnosticEdge) {
  return edge.timestamp ? new Date(edge.timestamp).getTime() : 0;
}

function buildIssueSubtreeDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  nodes: IssueSubtreeDiagnosticNode[];
  omittedUnauthorizedNodeCount: number | null;
  truncated: boolean;
  caps: IssueSubtreeDiagnosticsResponse["caps"];
}) {
  if (input.truncated) {
    return `Subtree diagnostics for ${blockerDiagnosticLabel(input.issue)} are bounded to depth ${
      input.caps.maxDepth
    } and ${input.caps.maxNodes} nodes, so the diagnosis only covers returned visible nodes.`;
  }
  if ((input.omittedUnauthorizedNodeCount ?? 0) > 0) {
    return `One or more subtree nodes under ${blockerDiagnosticLabel(
      input.issue,
    )} are outside this actor's authorization boundary, so this diagnosis only covers visible nodes.`;
  }

  const blockedNodeWithDiagnosis = input.nodes.find(
    (node) => node.issue.status === "blocked" && node.diagnosis,
  );
  const firstNodeWithDiagnosis =
    blockedNodeWithDiagnosis ?? input.nodes.find((node) => node.diagnosis);
  if (!firstNodeWithDiagnosis?.diagnosis) return null;

  return `${blockerDiagnosticLabel(firstNodeWithDiagnosis.issue)} appears to be the subtree stall point: ${
    firstNodeWithDiagnosis.diagnosis
  }`;
}

function buildIssueSubtreeDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  nodes: IssueSubtreeDiagnosticAuthzNode[];
  visibleNodes: IssueSubtreeDiagnosticAuthzNode[];
  blockersByIssueId: Map<string, IssueSubtreeDiagnosticBlockerAuthzRow[]>;
  visibleBlockers: IssueSubtreeDiagnosticBlockerAuthzRow[];
  readinessByIssueId: Map<
    string,
    {
      allBlockersDone: boolean;
      isDependencyReady: boolean;
      unresolvedBlockerIssueIds: string[];
      pendingFinalizeBlockerIssueIds: string[];
    }
  >;
  wakeRequestsByIssueId: Map<string, IssueSubtreeDiagnosticWakeRequestRow[]>;
  activityRecordsByIssueId: Map<string, IssueSubtreeDiagnosticActivityRow[]>;
  truncatedNodes: boolean;
  truncatedDepth: boolean;
  truncatedBlockerIssueIds: Set<string>;
  truncatedWakeIssueIds: Set<string>;
  truncatedActivityIssueIds: Set<string>;
  includeInternalIds: boolean;
  caps: IssueSubtreeDiagnosticsResponse["caps"];
}): IssueSubtreeDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const visibleNodeIds = new Set(input.visibleNodes.map((node) => node.id));
  const visibleBlockerIdsByIssueId = groupBlockersByBlockedIssueId(
    input.visibleBlockers,
  );
  const omittedUnauthorizedNodeCount =
    input.truncatedNodes || input.truncatedDepth
      ? null
      : input.nodes.filter((node) => !visibleNodeIds.has(node.id)).length;
  const nodeResponses: IssueSubtreeDiagnosticNode[] = [];
  const edges: IssueSubtreeDiagnosticEdge[] = [];

  for (const node of input.visibleNodes) {
    const rawBlockers = input.blockersByIssueId.get(node.id) ?? [];
    const visibleBlockers = visibleBlockerIdsByIssueId.get(node.id) ?? [];
    const blockerResponse = buildIssueBlockerDiagnosticsResponse({
      issue: node,
      blockers: rawBlockers,
      visibleBlockers,
      readiness: input.readinessByIssueId.get(node.id) ?? {
        allBlockersDone: true,
        isDependencyReady: true,
        unresolvedBlockerIssueIds: [],
        pendingFinalizeBlockerIssueIds: [],
      },
      truncated: input.truncatedBlockerIssueIds.has(node.id),
      maxBlockers: input.caps.maxBlockersPerNode,
    });
    const wakeResponse = buildIssueWakeDiagnosticsResponse({
      issue: node,
      wakeRequests: input.wakeRequestsByIssueId.get(node.id) ?? [],
      activityRecords: input.activityRecordsByIssueId.get(node.id) ?? [],
      blockerDiagnostics: blockerResponse,
      truncatedWakeRequests: input.truncatedWakeIssueIds.has(node.id),
      truncatedActivityRecords: input.truncatedActivityIssueIds.has(node.id),
      includeInternalIds: input.includeInternalIds,
      maxWakeRequests: input.caps.maxWakeRequestsPerNode,
      maxActivityRecords: input.caps.maxActivityRecordsPerNode,
      lookbackDays: input.caps.lookbackDays,
    });
    const nodeDiagnosis = wakeResponse.diagnosis ?? blockerResponse.diagnosis;

    if (node.parentId && visibleNodeIds.has(node.parentId)) {
      edges.push({
        kind: "parent",
        fromIssueId: node.parentId,
        toIssueId: node.id,
        timestamp: dateToIso(node.createdAt),
      });
    }
    for (const blocker of visibleBlockers) {
      edges.push({
        kind: "blocks",
        fromIssueId: blocker.id,
        toIssueId: node.id,
        timestamp: dateToIso(blocker.relationCreatedAt),
      });
    }
    for (const event of wakeResponse.events) {
      if (event.kind === "wake_request") {
        edges.push({
          kind: "wake_request",
          issueId: node.id,
          agentId: event.agentId,
          reason: event.reason,
          status: event.status,
          timestamp: event.requestedAt,
        });
      } else {
        edges.push({
          kind: "activity",
          issueId: node.id,
          action: event.action,
          timestamp: event.createdAt,
        });
      }
    }

    nodeResponses.push({
      issue: toIssueBlockerDiagnosticSummary(node),
      parentId:
        node.parentId && visibleNodeIds.has(node.parentId)
          ? node.parentId
          : null,
      depth: node.depth,
      diagnosis: nodeDiagnosis,
      likelyReason: nodeDiagnosis,
      blockers: blockerResponse.blockers,
      blockerReadiness: blockerResponse.readiness,
      omittedUnauthorizedBlockerCount:
        blockerResponse.omittedUnauthorizedBlockerCount,
      wakeEvents: wakeResponse.events,
      wakeRequestCount: wakeResponse.wakeRequestCount,
      activityRecordCount: wakeResponse.activityRecordCount,
      truncated: blockerResponse.truncated || wakeResponse.truncated,
      truncatedSections: {
        blockers: blockerResponse.truncated,
        wakeRequests: wakeResponse.truncatedSections.wakeRequests,
        activityRecords: wakeResponse.truncatedSections.activityRecords,
      },
    });
  }

  edges.sort(
    (left, right) =>
      issueSubtreeEdgeTimestamp(right) - issueSubtreeEdgeTimestamp(left),
  );
  const truncatedSections = {
    nodes: input.truncatedNodes,
    depth: input.truncatedDepth,
    blockers: input.truncatedBlockerIssueIds.size > 0,
    wakeRequests: input.truncatedWakeIssueIds.size > 0,
    activityRecords: input.truncatedActivityIssueIds.size > 0,
  };
  const truncated = Object.values(truncatedSections).some(Boolean);
  const diagnosis = buildIssueSubtreeDiagnosis({
    issue,
    nodes: nodeResponses,
    omittedUnauthorizedNodeCount,
    truncated,
    caps: input.caps,
  });

  return {
    issue,
    diagnosis,
    likelyReason: diagnosis,
    nodes: nodeResponses,
    edges,
    nodeCount: nodeResponses.length,
    omittedUnauthorizedNodeCount,
    truncated,
    truncatedSections,
    caps: input.caps,
  };
}

const ACTIVE_REVIEW_APPROVAL_STATUSES = new Set([
  "pending",
  "revision_requested",
]);

const INVALID_AGENT_IN_REVIEW_DISPOSITION_MESSAGE =
  "invalid_issue_disposition: Agent-authored updates that move an issue to in_review must include a real review path. " +
  "This request would leave the issue in_review without anyone or anything owning the next action. " +
  "Keep working instead of moving to review, create a request_confirmation or ask_user_questions interaction, " +
  "link or request a pending approval, assign a human reviewer with assigneeUserId, set a typed executionState.currentParticipant through an execution policy, " +
  "or schedule an issue monitor for an external review/check. After creating one of those review paths, retry the status update.";

function executionPrincipalsEqual(
  left: ParsedExecutionState["currentParticipant"] | null,
  right: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!left || !right || left.type !== right.type) return false;
  return left.type === "agent"
    ? left.agentId === right.agentId
    : left.userId === right.userId;
}

function actorMatchesExecutionParticipant(
  actor: { actorType: "user" | "agent"; actorId: string },
  participant: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!participant) return false;
  // Require the actor kind to match the participant kind before comparing ids. Without this
  // an agent and a user that happen to share an id value would falsely satisfy participant
  // gating on the auto-approval path.
  if (participant.type !== actor.actorType) return false;
  return participant.type === "agent"
    ? participant.agentId === actor.actorId
    : participant.userId === actor.actorId;
}

// Negation/rejection markers that invalidate an otherwise approval-looking heading.
// Match common phrasings ("NOT APPROVED", "Do not approve", "Not approving", "Changes requested",
// "Rejected", "Denied", "Blocked") so a reviewer comment intending to reject cannot auto-complete
// the issue. We rely on the heading being a single line, so testing the heading text alone is safe.
const APPROVAL_NEGATION_REGEX =
  /\b(?:NOT|REJECT(?:ED|ING|S)?|DENY|DENIED|DENYING|BLOCK(?:ED|ING|S)?|CHANGES?\s+REQUESTED)\b/i;

function isApprovalReviewComment(body: string) {
  const normalized = body.replace(/\r\n?/g, "\n");
  const headingMatch = normalized.match(/(?:^|\n)##\s*Review:\s*([^\n]*)/i);
  if (headingMatch) {
    const headingText = headingMatch[1];
    if (
      /\bAPPROVED\b/i.test(headingText) &&
      !APPROVAL_NEGATION_REGEX.test(headingText)
    ) {
      return true;
    }
  }
  // Require the `kind: review` and `decision: approved` lines to appear on truly consecutive
  // lines (no blank-line separation) so prose like "the previous sprint decision: approved"
  // can't combine with an unrelated `kind: review` line elsewhere in the body to trigger
  // auto-approval. Use `[ \t]*` between the lines so `\s*` does not silently swallow a newline.
  return (
    /^[ \t]*kind[ \t]*:[ \t]*review[ \t]*\n[ \t]*decision[ \t]*:[ \t]*approved[ \t]*$/im.test(
      normalized,
    ) ||
    /^[ \t]*decision[ \t]*:[ \t]*approved[ \t]*\n[ \t]*kind[ \t]*:[ \t]*review[ \t]*$/im.test(
      normalized,
    )
  );
}

function buildExecutionStageWakeContext(input: {
  state: ParsedExecutionState;
  wakeRole: ExecutionStageWakeContext["wakeRole"];
  allowedActions: string[];
}): ExecutionStageWakeContext {
  return {
    wakeRole: input.wakeRole,
    stageId: input.state.currentStageId,
    stageType: input.state.currentStageType,
    currentParticipant: input.state.currentParticipant,
    returnAssignee: input.state.returnAssignee,
    reviewRequest: input.state.reviewRequest ?? null,
    lastDecisionOutcome: input.state.lastDecisionOutcome,
    allowedActions: input.allowedActions,
  };
}

function summarizeIssueRelationForActivity(relation: {
  id: string;
  identifier: string | null;
  title: string;
}): ActivityIssueRelationSummary {
  return {
    id: relation.id,
    identifier: relation.identifier,
    title: relation.title,
  };
}

const defaultCompanySearchRateLimiter = createCompanySearchRateLimiter();

function companySearchRateLimitActor(req: Request, companyId: string) {
  if (req.actor.type === "agent") {
    return {
      companyId,
      actorType: "agent" as const,
      actorId: req.actor.agentId ?? req.actor.keyId ?? "unknown-agent",
    };
  }
  return {
    companyId,
    actorType: "board" as const,
    actorId: req.actor.userId ?? req.actor.source ?? "board",
  };
}

function summarizeIssueReferenceActivityDetails(
  input:
    | {
        addedReferencedIssues: ActivityIssueRelationSummary[];
        removedReferencedIssues: ActivityIssueRelationSummary[];
        currentReferencedIssues: ActivityIssueRelationSummary[];
      }
    | null
    | undefined,
) {
  if (!input) return {};
  return {
    ...(input.addedReferencedIssues.length > 0
      ? { addedReferencedIssues: input.addedReferencedIssues }
      : {}),
    ...(input.removedReferencedIssues.length > 0
      ? { removedReferencedIssues: input.removedReferencedIssues }
      : {}),
    ...(input.currentReferencedIssues.length > 0
      ? { currentReferencedIssues: input.currentReferencedIssues }
      : {}),
  };
}

function activityExecutionParticipantKey(
  participant: ActivityExecutionParticipant,
): string {
  return participant.type === "agent"
    ? `agent:${participant.agentId}`
    : `user:${participant.userId}`;
}

function summarizeExecutionParticipants(
  policy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
): ActivityExecutionParticipant[] {
  const stage = policy?.stages.find(
    (candidate) => candidate.type === stageType,
  );
  return (
    stage?.participants.map((participant) => ({
      type: participant.type,
      agentId: participant.agentId ?? null,
      userId: participant.userId ?? null,
    })) ?? []
  );
}

function isClosedIssueStatus(
  status: string | null | undefined,
): status is "done" | "cancelled" {
  return status === "done" || status === "cancelled";
}

function shouldImplicitlyMoveCommentedIssueToTodo(input: {
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
  actorRunId: string | null | undefined;
  checkoutRunId: string | null | undefined;
  executionRunId: string | null | undefined;
  requestAddsExplicitBlockers?: boolean;
}) {
  // A request that wires a non-empty blockedByIssueIds list is declaring that
  // the issue is waiting on other work. The implicit reopen exists for plain
  // conversational comments ("please continue"), not structured dependency
  // edits — flipping to todo here would contradict the caller's stated intent
  // in the same request.
  if (input.requestAddsExplicitBlockers) return false;
  // Local-CLI agents post comments under user auth, so the actor.type is "user"
  // even though the comment originates from the same heartbeat run that owns
  // the issue lock. Without this guard, an agent that closes its own issue and
  // then posts a follow-up comment in the same run silently reopens it.
  // Suppress the implicit move whenever the comment's source run matches the
  // issue's checkout/execution run.
  if (
    typeof input.actorRunId === "string" &&
    input.actorRunId.length > 0 &&
    (input.actorRunId === input.checkoutRunId ||
      input.actorRunId === input.executionRunId)
  ) {
    return false;
  }
  // Only human comments should implicitly reopen finished work.
  // Agent-authored comments remain communicative unless reopen was explicit.
  if (input.actorType !== "user") return false;
  if (
    !isClosedIssueStatus(input.issueStatus) &&
    input.issueStatus !== "blocked"
  )
    return false;
  if (
    typeof input.assigneeAgentId !== "string" ||
    input.assigneeAgentId.length === 0
  )
    return false;
  return true;
}

function shouldHumanCommentResumeInProgressScheduledRetry(input: {
  hasComment: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
}) {
  if (!input.hasComment) return false;
  if (input.actorType !== "user") return false;
  if (input.issueStatus !== "in_progress") return false;
  return (
    typeof input.assigneeAgentId === "string" &&
    input.assigneeAgentId.length > 0
  );
}

function isExplicitResumeCapableStatus(status: string | null | undefined) {
  return (
    status === "done" ||
    status === "cancelled" ||
    status === "blocked" ||
    status === "todo" ||
    status === "in_progress"
  );
}

// Log-class comment from the assignee agent on a terminal (done/cancelled)
// issue is not a reopen signal. When the caller did not pass `resume: true`,
// this forces the reopen path off even if `reopen: true` was sent.
function isAssigneeSelfCommentOnTerminalIssue(input: {
  hasCommentBody: boolean;
  resumeRequested: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
}) {
  if (!input.hasCommentBody) return false;
  if (input.resumeRequested) return false;
  if (!isClosedIssueStatus(input.issueStatus)) return false;
  if (
    typeof input.assigneeAgentId !== "string" ||
    input.assigneeAgentId.length === 0
  )
    return false;
  if (input.actorType !== "agent") return false;
  return input.actorId === input.assigneeAgentId;
}

function readToolActionExecutionStatus(value: unknown) {
  return value === "approved" ||
    value === "executing" ||
    value === "executed" ||
    value === "failed" ||
    value === "expired"
    ? value
    : null;
}

function secretProposalExecutionErrorCode(error: unknown) {
  if (error instanceof HttpError) {
    const details = readObject(error.details);
    return readNonEmptyString(details.code) ?? `http_${error.status}`;
  }
  return "secret_proposal_execution_failed";
}

function readToolActionContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const toolActionPayload = readObject(payload.toolAction);
  const toolName = readNonEmptyString(toolActionPayload.toolName);
  const actionRequestId = readNonEmptyString(toolActionPayload.actionRequestId);
  if (!toolName || !actionRequestId) return null;

  const result = readObject(interaction.result);
  const toolActionResult = readObject(result.toolAction);
  const declineReason =
    interaction.status === "rejected"
      ? readNonEmptyString(result.reason)
      : null;
  const error = readNonEmptyString(toolActionResult.errorMessage);
  const resultSummary = readNonEmptyString(toolActionResult.resultSummary);

  if (interaction.status === "rejected") {
    return {
      toolName,
      actionRequestId,
      decision: "rejected",
      executionStatus: "rejected",
      ...(declineReason ? { declineReason } : {}),
      instructions: `the action was declined${declineReason ? `: ${declineReason}` : ""}; do not retry the same call — adjust your approach or mark the task blocked/in_review with the decline reason.`,
    };
  }

  if (interaction.status !== "accepted") return null;
  const executionStatus = readToolActionExecutionStatus(
    toolActionResult.status,
  );
  if (!executionStatus) return null;

  if (executionStatus === "executed") {
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(resultSummary ? { resultSummary } : {}),
      instructions: `the approved ${toolName} action already ran — do not call the tool again; continue with this result.`,
    };
  }

  if (executionStatus === "failed") {
    const failureMessage = error ?? "an unknown error";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved action ran and failed with ${failureMessage}; adjust your approach — a fresh call will open a new approval.`,
    };
  }

  if (executionStatus === "expired") {
    const expirationMessage = error ? `: ${error}` : "";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved ${toolName} action expired before execution${expirationMessage}; if the task still requires it, call the tool again to request a fresh approval.`,
    };
  }

  return {
    toolName,
    actionRequestId,
    decision: "accepted",
    executionStatus,
    instructions: `the approved ${toolName} action is ${executionStatus}; do not call the tool again while this approval is being processed.`,
  };
}

function readSecretProposalContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const proposal = readObject(payload.secretProposal);
  const proposalId = readNonEmptyString(proposal.proposalId);
  const configPath = readNonEmptyString(proposal.configPath);
  if (!proposalId || !configPath) return null;
  const result = readObject(interaction.result);
  const execution = readObject(result.secretProposal);
  const executionStatus = readNonEmptyString(execution.status);
  const errorCode = readNonEmptyString(execution.errorCode);
  const sourceSecretLabel = readNonEmptyString(proposal.sourceSecretLabel);

  if (interaction.status === "rejected") {
    return {
      proposalId,
      configPath,
      decision: "rejected",
      executionStatus: "rejected",
      instructions:
        "the secret binding proposal was rejected; do not assume the alias exists.",
    };
  }
  if (
    interaction.status !== "accepted" ||
    (executionStatus !== "executed" && executionStatus !== "failed")
  ) {
    return null;
  }
  if (executionStatus === "executed") {
    return {
      proposalId,
      configPath,
      decision: "accepted",
      executionStatus,
      ...(sourceSecretLabel ? { sourceSecretLabel } : {}),
      instructions: `the binding was created at ${configPath}; verify it with GET /api/agents/me/secrets before using it.`,
    };
  }
  return {
    proposalId,
    configPath,
    decision: "accepted",
    executionStatus,
    ...(errorCode ? { errorCode } : {}),
    instructions:
      "the binding was not created; inspect the failure comment and submit a fresh proposal after fixing the cause.",
  };
}

/**
 * Withdraw a pending interaction and tell the agent: cancel a native question
 * run that waits on it, log `issue.thread_interaction_withdrawn`, and queue the
 * assignee's continuation wake. The issue route and the attention close
 * endpoint (PAP-749 plan §2, Rule 6) share this one path. Callers authorize
 * the actor first.
 */
export async function withdrawIssueThreadInteractionAndNotify(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interactionId: string;
  body: WithdrawIssueThreadInteraction;
  actor: ReturnType<typeof getActorInfo>;
  /** A person may withdraw a card that outlived its closed task. */
  allowClosedIssueForHuman?: boolean;
  /**
   * Who the card was for, read before the withdraw (PAP-749 plan §6). Omitted:
   * read here. `null`: the caller found no other person.
   */
  handledFor?: AttentionHandledFor | null;
}) {
  const { db, heartbeat, issue, actor } = input;
  const handledFor = input.handledFor !== undefined
    ? input.handledFor
    : await attentionHandledFor(
      db,
      issue.companyId,
      { sourceKind: "issue_thread_interaction", sourceId: input.interactionId },
      actor.actorType === "user" ? actor.actorId : null,
    );
  let nativeRunId: string | null = null;
  const interaction = await issueThreadInteractionService(db).withdrawInteraction(
    issue,
    input.interactionId,
    input.body,
    {
      agentId: actor.agentId,
      runId: actor.runId,
      source: actor.actorSource,
      userId: actor.actorType === "user" ? actor.actorId : null,
    },
    {
      allowClosedIssueForHuman: input.allowClosedIssueForHuman,
      afterResolveInTransaction: async (tx, resolved) => {
        if (resolved.kind !== "ask_user_questions") return;
        nativeRunId = await requestNativeQuestionRunCancellation(
          tx,
          resolved,
          {
            kind: "interaction_withdrawn",
            interactionId: resolved.id,
          },
        );
      },
    },
  );
  if (nativeRunId) {
    try {
      await heartbeat.cancelRun(
        nativeRunId,
        "Question withdrawn while waiting for operator input",
        {
          resultJson: {
            withdrawnInteractionId: interaction.id,
            withdrawnByActorType: actor.actorType,
            withdrawnByActorId: actor.actorId,
          },
        },
      );
    } catch (err) {
      logger.warn(
        { err, runId: nativeRunId, interactionId: interaction.id },
        "native question withdrawal cancellation deferred to recovery sweep",
      );
    }
  }
  await logActivity(db, {
    companyId: issue.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    action: "issue.thread_interaction_withdrawn",
    entityType: "issue",
    entityId: issue.id,
    details: {
      interactionId: interaction.id,
      interactionKind: interaction.kind,
      interactionStatus: interaction.status,
      reason:
        interaction.result && "reason" in interaction.result
          ? (interaction.result.reason ?? null)
          : null,
      ...attentionHandledDetails(handledFor, "withdrawn", {
        reason: interaction.result && "reason" in interaction.result ? interaction.result.reason : null,
      }),
    },
  });

  if (actor.agentId !== issue.assigneeAgentId) {
    await queueResolvedInteractionContinuationWakeup({
      db,
      heartbeat,
      issue,
      interaction,
      actor,
      source: "issue.interaction.withdraw",
    });
  }
  return interaction;
}

const REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS = 2_000;

function buildRequestItemVerdictsWakeIdempotencyKey(args: {
  issueId: string;
  interactionId: string;
  at?: Date;
}) {
  const now = args.at ?? new Date();
  const bucket = Math.floor(
    now.getTime() / REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
  );
  return `request_item_verdicts:${args.issueId}:${args.interactionId}:${bucket}`;
}

async function queueResolvedInteractionContinuationWakeup(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    status: string;
  };
  interaction: {
    id: string;
    kind: string;
    status: string;
    continuationPolicy: string;
    sourceCommentId?: string | null;
    sourceRunId?: string | null;
    payload?: unknown;
    result?: unknown;
  };
  actor: { actorType: "user" | "agent"; actorId: string };
  source: string;
  forceFreshSession?: boolean;
  workspaceRefreshReason?: string | null;
  newlyResolvedItemIds?: string[];
  idempotencyKey?: string | null;
}) {
  if (!input.issue.assigneeAgentId || isClosedIssueStatus(input.issue.status))
    return;

  const reviewPathLost =
    input.issue.status === "in_review" &&
    (await issueService(input.db)
      .listReviewAttention(input.issue.companyId, [input.issue])
      .then((attention) => attention.get(input.issue.id)?.state === "stalled")
      .catch((err) => {
        logger.warn(
          { err, issueId: input.issue.id, interactionId: input.interaction.id },
          "failed to classify review path after issue interaction resolution",
        );
        return false;
      }));
  const continuationPolicyAllowsWake =
    input.interaction.continuationPolicy === "wake_assignee" ||
    (input.interaction.continuationPolicy === "wake_assignee_on_accept" &&
      // Question interactions resolve as `answered`, not `accepted`. An
      // authoritative answer is the positive resolution that this policy is
      // waiting for, just as acceptance is for confirmation interactions.
      (input.interaction.status === "accepted" ||
        input.interaction.status === "answered"));
  const rejectedPlanNeedsRevision =
    input.interaction.status === "rejected" &&
    input.interaction.kind === "request_confirmation" &&
    readPlanConfirmationTargetForIssue(
      input.interaction.payload,
      input.issue.id,
    ) !== null;
  // A plan confirmation presents rejection as "Request changes". That action
  // is incomplete unless the plan author receives the requested revisions,
  // even when an adapter/model selected the accept-only continuation policy.
  // Keep this as a resolution-time invariant so existing pending interactions
  // and future providers receive the same behavior.
  if (
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision &&
    !reviewPathLost
  )
    return;
  if (input.interaction.status === "expired" && !reviewPathLost) return;
  // A normal interaction continuation is itself the durable recovery path.
  // Do not contaminate that wake with the fallback "review path lost"
  // instruction merely because the just-consumed interaction now appears
  // stalled before its continuation has had a chance to run.
  const reviewPathContext =
    reviewPathLost &&
    !continuationPolicyAllowsWake &&
    !rejectedPlanNeedsRevision
      ? {
          reviewPathLost: true,
          reviewPathConsumedRef: input.interaction.id,
          reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
        }
      : null;

  const forceFreshSession = input.forceFreshSession === true;
  const workspaceRefreshReason = readNonEmptyString(
    input.workspaceRefreshReason,
  );
  const planTarget = readPlanConfirmationTargetForIssue(
    input.interaction.payload,
    input.issue.id,
  );
  const interactionResult = readConfirmationResultForWake(
    input.interaction.result,
  );
  const nativeCompletionReview = readNativeCompletionReviewForWake({
    payload: input.interaction.payload,
    result: input.interaction.result,
    status: input.interaction.status,
  });
  const checkboxSelection = readCheckboxSelectionForWake(input.interaction);
  const toolAction = readToolActionContinuationContext(input.interaction);
  const secretProposal = readSecretProposalContinuationContext(
    input.interaction,
  );
  const newlyResolvedItemIds =
    input.newlyResolvedItemIds?.filter((value) => value.length > 0) ?? [];
  const itemVerdicts =
    newlyResolvedItemIds.length > 0
      ? {
          newlyResolvedItemIds,
          coalesceWindowMs: REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
        }
      : null;
  const planReviewInteraction =
    planTarget && input.interaction.kind === "request_confirmation"
      ? {
          id: input.interaction.id,
          kind: input.interaction.kind,
          status: input.interaction.status,
          target: planTarget,
          acceptedTargetRevision:
            input.interaction.status === "accepted" ? planTarget : null,
          result: interactionResult,
        }
      : null;
  const genericRejectionReason =
    !planReviewInteraction &&
    !nativeCompletionReview &&
    input.interaction.status === "rejected" &&
    (input.interaction.kind === "request_confirmation" ||
      input.interaction.kind === "request_checkbox_confirmation")
      ? readNonEmptyString(readObject(input.interaction.result).reason)
      : null;
  const rejectionAgentMessage = genericRejectionReason
    ? {
        text: genericRejectionReason,
        source: "interaction_rejection",
        sessionId: input.interaction.id,
      }
    : null;
  const externalPromptPublications = await input.db
    .select({
      endpointId: chatPublications.endpointId,
      idempotencyKey: chatPublications.idempotencyKey,
      payload: chatPublications.payload,
    })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, input.issue.companyId),
        eq(chatPublications.issueId, input.issue.id),
        eq(
          sql<string>`${chatPublications.payload}->>'interactionId'`,
          input.interaction.id,
        ),
      ),
    );
  const hasExternalPromptBinding = externalPromptPublications.some(
    (publication) =>
      publication.idempotencyKey ===
      `interaction:${input.interaction.id}:${publication.endpointId}`,
  );
  await input.heartbeat
    .wakeup(input.issue.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        mutation: "interaction",
      },
      idempotencyKey:
        input.idempotencyKey ??
        `interaction:${input.interaction.id}:${input.interaction.status}`,
      allowRunCoalescing: !hasExternalPromptBinding,
      requestedByActorType: input.actor.actorType,
      requestedByActorId: input.actor.actorId,
      contextSnapshot: {
        issueId: input.issue.id,
        taskId: input.issue.id,
        interactionId: input.interaction.id,
        interactionKind: input.interaction.kind,
        interactionStatus: input.interaction.status,
        sourceCommentId: input.interaction.sourceCommentId ?? null,
        sourceRunId: input.interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        ...(nativeCompletionReview ? { nativeCompletionReview } : {}),
        ...(checkboxSelection ? { checkboxSelection } : {}),
        ...(toolAction ? { toolAction } : {}),
        ...(secretProposal ? { secretProposal } : {}),
        ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
        ...(rejectionAgentMessage
          ? { paperclipAgentMessage: rejectionAgentMessage }
          : {}),
        ...(reviewPathContext ?? {}),
        wakeReason: "issue_commented",
        source: input.source,
        ...(forceFreshSession ? { forceFreshSession: true } : {}),
        ...(workspaceRefreshReason ? { workspaceRefreshReason } : {}),
      },
    })
    .catch((err) =>
      logger.warn(
        {
          err,
          issueId: input.issue.id,
          interactionId: input.interaction.id,
          agentId: input.issue.assigneeAgentId,
        },
        "failed to wake assignee on issue interaction resolution",
      ),
    );
}

function readCheckboxSelectionForWake(input: {
  kind: string;
  payload?: unknown;
  result?: unknown;
}) {
  if (input.kind !== "request_checkbox_confirmation") return null;
  const result = readObject(input.result);
  if (result.outcome !== "accepted") return null;
  const selectedOptionIds = Array.isArray(result.selectedOptionIds)
    ? result.selectedOptionIds.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
  const payload = readObject(input.payload);
  const options = Array.isArray(payload.options)
    ? payload.options
        .map((value) => {
          const option = readObject(value);
          const id = readNonEmptyString(option.id);
          if (!id) return null;
          return {
            id,
            label: readNonEmptyString(option.label) ?? id,
            description: readNonEmptyString(option.description),
          };
        })
        .filter(
          (
            value,
          ): value is {
            id: string;
            label: string;
            description: string | null;
          } => Boolean(value),
        )
    : [];
  const optionById = new Map(options.map((option) => [option.id, option]));

  return {
    prompt: readNonEmptyString(payload.prompt),
    selectedOptionIds,
    selectedOptions: selectedOptionIds.map(
      (id) => optionById.get(id) ?? { id, label: id, description: null },
    ),
  };
}

function diffExecutionParticipants(
  previousPolicy: NormalizedExecutionPolicy | null,
  nextPolicy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
) {
  const previousParticipants = summarizeExecutionParticipants(
    previousPolicy,
    stageType,
  );
  const nextParticipants = summarizeExecutionParticipants(
    nextPolicy,
    stageType,
  );
  const previousByKey = new Map(
    previousParticipants.map((participant) => [
      activityExecutionParticipantKey(participant),
      participant,
    ]),
  );
  const nextByKey = new Map(
    nextParticipants.map((participant) => [
      activityExecutionParticipantKey(participant),
      participant,
    ]),
  );

  return {
    participants: nextParticipants,
    addedParticipants: nextParticipants.filter(
      (participant) =>
        !previousByKey.has(activityExecutionParticipantKey(participant)),
    ),
    removedParticipants: previousParticipants.filter(
      (participant) =>
        !nextByKey.has(activityExecutionParticipantKey(participant)),
    ),
  };
}

function buildExecutionStageWakeup(input: {
  issueId: string;
  previousState: ParsedExecutionState | null;
  nextState: ParsedExecutionState | null;
  interruptedRunId: string | null;
  requestedByActorType: "user" | "agent";
  requestedByActorId: string;
}) {
  const { issueId, previousState, nextState, interruptedRunId } = input;
  if (!nextState) return null;

  if (nextState.status === "pending") {
    const agentId =
      nextState.currentParticipant?.type === "agent"
        ? (nextState.currentParticipant.agentId ?? null)
        : null;
    const stageChanged =
      previousState?.status !== "pending" ||
      previousState?.currentStageId !== nextState.currentStageId ||
      !executionPrincipalsEqual(
        previousState?.currentParticipant ?? null,
        nextState.currentParticipant ?? null,
      );
    if (!agentId || !stageChanged) return null;

    const reason =
      nextState.currentStageType === "approval"
        ? "execution_approval_requested"
        : "execution_review_requested";
    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole:
        nextState.currentStageType === "approval" ? "approver" : "reviewer",
      allowedActions: ["approve", "request_changes"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason,
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: reason,
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  if (nextState.status === "changes_requested") {
    const agentId =
      nextState.returnAssignee?.type === "agent"
        ? (nextState.returnAssignee.agentId ?? null)
        : null;
    const becameChangesRequested =
      previousState?.status !== "changes_requested" ||
      previousState?.lastDecisionId !== nextState.lastDecisionId ||
      !executionPrincipalsEqual(
        previousState?.returnAssignee ?? null,
        nextState.returnAssignee ?? null,
      );
    if (!agentId || !becameChangesRequested) return null;

    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole: "executor",
      allowedActions: ["address_changes", "resubmit"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason: "execution_changes_requested",
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "execution_changes_requested",
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  return null;
}

class AutoApprovalIssueMissingError extends Error {
  constructor() {
    super("Issue not found during auto-approval transaction");
    this.name = "AutoApprovalIssueMissingError";
  }
}

export async function redactIssueRelationEdgesRows<T extends {
  id: string;
  blockedBy?: IssueRelationIssueSummary[];
  blocks?: IssueRelationIssueSummary[];
}>(
  rows: T[],
  resolveReadableIds: (edgeIds: string[]) => Promise<Set<string>>,
): Promise<T[]> {
  const pending: IssueRelationIssueSummary[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.blockedBy && row.blockedBy.length > 0) {
      for (let j = 0; j < row.blockedBy.length; j++) {
        pending.push(row.blockedBy[j]!);
      }
    }
    if (row.blocks && row.blocks.length > 0) {
      for (let j = 0; j < row.blocks.length; j++) {
        pending.push(row.blocks[j]!);
      }
    }
  }
  if (pending.length === 0) return rows;

  const edgeIds = new Set<string>();
  while (pending.length > 0) {
    const issue = pending.pop()!;
    if (edgeIds.has(issue.id)) continue;
    edgeIds.add(issue.id);
    if (issue.terminalBlockers && issue.terminalBlockers.length > 0) {
      for (let j = 0; j < issue.terminalBlockers.length; j++) {
        pending.push(issue.terminalBlockers[j]!);
      }
    }
  }
  const readableIds = await resolveReadableIds([...edgeIds]);
  const redact = (
    issue: IssueRelationIssueSummary,
    ancestors = new Set<string>(),
  ): IssueRelationIssueSummary | IssueLockedStub => {
    if (!readableIds.has(issue.id)) {
      return { id: issue.id, identifier: issue.identifier, locked: true };
    }
    const { terminalBlockers, ...visibleFields } = issue;
    if (ancestors.has(issue.id)) return visibleFields as IssueRelationIssueSummary;
    const nextAncestors = new Set(ancestors).add(issue.id);
    return {
      ...visibleFields,
      ...(terminalBlockers
        ? { terminalBlockers: terminalBlockers.map((child) => redact(child, nextAncestors)) as IssueRelationIssueSummary[] }
        : {}),
    };
  };
  return rows.map((row) => {
    const hasBlockedBy = row.blockedBy !== undefined && row.blockedBy.length > 0;
    const hasBlocks = row.blocks !== undefined && row.blocks.length > 0;
    if (!hasBlockedBy && !hasBlocks) return row;
    return {
      ...row,
      ...(hasBlockedBy ? { blockedBy: row.blockedBy!.map((issue) => redact(issue)) } : {}),
      ...(hasBlocks ? { blocks: row.blocks!.map((issue) => redact(issue)) } : {}),
    };
  }) as T[];
}

function toCompactIssue(
  issue: any,
  overrides?: {
    activeRecoveryAction?: unknown;
    interruption?: unknown;
    successfulRunHandoff?: unknown;
    listProjection?: "index" | "rows";
  },
): CompactIssue {
  return {
    externalConversationState: issue.externalConversationState ?? null,
    ...(issue.externalChannelProvider !== undefined
      ? { externalChannelProvider: issue.externalChannelProvider }
      : {}),
    id: issue.id,
    companyId: issue.companyId,
    projectId: issue.projectId,
    projectWorkspaceId: issue.projectWorkspaceId,
    goalId: issue.goalId,
    parentId: issue.parentId,
    visibility: issue.visibility,
    privacyRootIssueId: issue.privacyRootIssueId,
    title: issue.title,
    description: issue.description,
    status: issue.status,
    ...(issue.scope !== undefined ? { scope: issue.scope } : {}),
    workMode: issue.workMode,
    priority: issue.priority,
    reviewPolicy: issue.reviewPolicy,
    assigneeAgentId: issue.assigneeAgentId,
    assigneeUserId: issue.assigneeUserId,
    checkoutRunId: issue.checkoutRunId,
    executionRunId: issue.executionRunId,
    executionAgentNameKey: issue.executionAgentNameKey,
    executionLockedAt: issue.executionLockedAt,
    createdByAgentId: issue.createdByAgentId,
    createdByUserId: issue.createdByUserId,
    issueNumber: issue.issueNumber,
    identifier: issue.identifier,
    originKind: issue.originKind,
    originId: issue.originId,
    originRunId: issue.originRunId,
    requestDepth: issue.requestDepth,
    billingCode: issue.billingCode,
    executionWorkspaceId: issue.executionWorkspaceId,
    startedAt: issue.startedAt,
    completedAt: issue.completedAt,
    cancelledAt: issue.cancelledAt,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    ...(issue.labelIds ? { labelIds: issue.labelIds } : {}),
    ...(issue.labels ? { labels: issue.labels } : {}),
    ...(issue.blockedBy ? { blockedBy: issue.blockedBy } : {}),
    ...(issue.blockerAttention
      ? { blockerAttention: issue.blockerAttention }
      : {}),
    ...(issue.reviewAttention
      ? { reviewAttention: issue.reviewAttention }
      : {}),
    ...(issue.blockedInboxAttention !== undefined
      ? { blockedInboxAttention: issue.blockedInboxAttention }
      : {}),
    ...(issue.scheduledRetry ? { scheduledRetry: issue.scheduledRetry } : {}),
    ...(issue.liveDescendantCount !== undefined
      ? { liveDescendantCount: issue.liveDescendantCount }
      : {}),
    ...(issue.runningDescendantCount !== undefined
      ? { runningDescendantCount: issue.runningDescendantCount }
      : {}),
    ...(issue.myLastTouchAt !== undefined
      ? { myLastTouchAt: issue.myLastTouchAt }
      : {}),
    ...(issue.lastExternalCommentAt !== undefined
      ? { lastExternalCommentAt: issue.lastExternalCommentAt }
      : {}),
    ...(issue.lastActivityAt !== undefined
      ? { lastActivityAt: issue.lastActivityAt }
      : {}),
    ...(issue.isUnreadForMe !== undefined
      ? { isUnreadForMe: issue.isUnreadForMe }
      : {}),
    ...(issue.isArchivedForMe !== undefined
      ? { isArchivedForMe: issue.isArchivedForMe }
      : {}),
    activeRecoveryAction:
      overrides && "activeRecoveryAction" in overrides
        ? (overrides.activeRecoveryAction ?? null)
        : (issue.activeRecoveryAction ?? null),
    interruption:
      overrides && "interruption" in overrides
        ? (overrides.interruption ?? null)
        : (issue.interruption ?? null),
    successfulRunHandoff:
      overrides && "successfulRunHandoff" in overrides
        ? (overrides.successfulRunHandoff ?? null)
        : (issue.successfulRunHandoff ?? null),
    ...(overrides?.listProjection ? { listProjection: overrides.listProjection } : {}),
  } as CompactIssue;
}

function compactIssueListEtagFromJson(serializedJson: string): string {
  const hash = createHash("sha256")
    .update(serializedJson)
    .digest("base64url");
  return `"compact-issues:${hash}"`;
}

function serializeCompactIssueList(issues: CompactIssue[]): {
  etag: string;
  serializedBody: string;
  bodyBytes: number;
} {
  const serializedBody = JSON.stringify(issues);
  return {
    etag: compactIssueListEtagFromJson(serializedBody),
    serializedBody,
    bodyBytes: Buffer.byteLength(serializedBody, "utf8"),
  };
}

function requestMatchesEtag(
  ifNoneMatchHeader: string | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  return ifNoneMatchHeader
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag || value === `W/${etag}`);
}

const ISSUE_LIST_SERVER_CACHE_TTL_MS = 2_000;
const ISSUE_LIST_SERVER_CACHE_STALE_MS = 5_000;
export const ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES = 256;
const ISSUE_LIST_STORM_WINDOW_MS = 500;
const ISSUE_LIST_STORM_THRESHOLD = 4;
const ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT = 8;

/** Page position of a capped issue-list response, exposed as response headers. */
export type IssueListPagination = {
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  nextAfterId: string | null;
};

export const ISSUE_LIST_HAS_MORE_HEADER = "X-Paperclip-Has-More";
export const ISSUE_LIST_LIMIT_HEADER = "X-Paperclip-Limit";
export const ISSUE_LIST_NEXT_OFFSET_HEADER = "X-Paperclip-Next-Offset";
export const ISSUE_LIST_NEXT_AFTER_ID_HEADER = "X-Paperclip-Next-After-Id";

type IssueListPreparedResponse =
  | { kind: "inbox"; body: unknown; serverTimingPhases?: InboxMinePhaseDurations }
  | {
      kind: "compact";
      body: CompactIssue[];
      etag: string;
      serializedBody?: string;
      bodyBytes?: number;
      cacheControl: string;
      pagination?: IssueListPagination;
      serverTimingPhases?: IssueListPhaseDurations;
    }
  | {
      kind: "full";
      body: unknown[];
      pagination?: IssueListPagination;
      serverTimingPhases?: IssueListPhaseDurations;
    };

function setIssueListPaginationHeaders(res: Response, pagination: IssueListPagination | undefined) {
  if (!pagination) return;
  res.setHeader(ISSUE_LIST_HAS_MORE_HEADER, String(pagination.hasMore));
  res.setHeader(ISSUE_LIST_LIMIT_HEADER, String(pagination.limit));
  if (pagination.nextOffset !== null) res.setHeader(ISSUE_LIST_NEXT_OFFSET_HEADER, String(pagination.nextOffset));
  if (pagination.nextAfterId !== null) res.setHeader(ISSUE_LIST_NEXT_AFTER_ID_HEADER, pagination.nextAfterId);
}

type IssueListCacheStatus = "miss" | "hit" | "coalesced" | "stale" | "retry";

type IssueListStormEvent = {
  event: "request_storm_detected";
  route: string;
  companyId: string;
  actorType: string;
  actorIdentityHash: string;
  clientHash: string;
  cacheKeyHash: string;
  queryKeys: string[];
  identicalInFlightCount: number;
  windowMs: number;
  referer: string | null;
  visibilityHint: string | null;
};

type IssueListDiagnostics = {
  onComputeStart?: (context: {
    companyId: string;
    cacheKeyHash: string;
  }) => void | Promise<void>;
  onStormDetected?: (event: IssueListStormEvent) => void;
};

type IssueListCacheEntry = {
  companyId: string;
  response: IssueListPreparedResponse;
  expiresAt: number;
  staleUntil: number;
};

type IssueListInflightEntry = {
  companyId: string;
  promise: Promise<IssueListPreparedResponse>;
  startedAt: number;
  waiterCount: number;
  stormLogged: boolean;
  invalidated: boolean;
};

const issueListResponseCache = new Map<string, IssueListCacheEntry>();
const issueListInflight = new Map<string, IssueListInflightEntry>();
const issueListActorClientInflight = new Map<string, number>();

export function __getIssueListResponseCacheSizeForTests() {
  return issueListResponseCache.size;
}

export function __clearIssueListResponseCacheForTests() {
  issueListResponseCache.clear();
}

function invalidateCompanyIssueListResponses(companyId: string) {
  for (const [key, entry] of issueListResponseCache) {
    if (entry.companyId === companyId) issueListResponseCache.delete(key);
  }
  for (const [key, entry] of issueListInflight) {
    if (entry.companyId !== companyId) continue;
    entry.invalidated = true;
    issueListInflight.delete(key);
  }
}

let issueListInvalidationSubscribed = false;

function subscribeIssueListInvalidation() {
  if (issueListInvalidationSubscribed) return;
  issueListInvalidationSubscribed = true;
  subscribeAllCompanyLiveEvents((event) => {
    if (event.type === "activity.logged" && event.payload.entityType === "issue") {
      invalidateCompanyIssueListResponses(event.companyId);
    }
  });
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 16);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function normalizeIssueListCacheValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value
      .map(normalizeIssueListCacheValue)
      .sort((a, b) => stableJson(a).localeCompare(stableJson(b)));
  }
  if (typeof value === "object") {
    const normalized: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const next = normalizeIssueListCacheValue(nestedValue);
      if (next !== undefined) normalized[key] = next;
    }
    return normalized;
  }
  return value;
}

function issueListActorIdentity(req: Request, companyId: string) {
  // A support session acts as the owner but sees less, so they never share a read.
  const origin = isCloudSupportSession(req.actor) ? ["support-session"] : [];
  if (req.actor.type === "agent") {
    const onBehalfMembership = req.actor.onBehalfOfUserId
      ? (req.actor.onBehalfOfMemberships?.find(
          (membership) => membership.companyId === companyId,
        ) ?? null)
      : null;
    const key = [
      "agent",
      companyId,
      req.actor.agentId ?? "unknown-agent",
      req.actor.keyId ?? req.actor.source ?? "agent-auth",
      req.actor.onBehalfOfUserId ?? "no-responsible-user",
      onBehalfMembership?.status ?? "no-responsible-user-status",
      onBehalfMembership?.membershipRole ?? "no-responsible-user-role",
      ...origin,
    ].join(":");
    return { actorType: "agent", key, hash: shortHash(key) };
  }

  if (req.actor.type === "board") {
    const sessionPart =
      req.actor.source === "session"
        ? `cookie:${shortHash(String(req.headers.cookie ?? "no-cookie"))}`
        : (req.actor.keyId ?? req.actor.source ?? "board");
    const key = [
      "board",
      companyId,
      req.actor.source ?? "board",
      req.actor.userId ?? "unknown-user",
      sessionPart,
      ...origin,
    ].join(":");
    return { actorType: "board", key, hash: shortHash(key) };
  }

  const key = ["none", companyId, req.actor.source ?? "none"].join(":");
  return { actorType: "none", key, hash: shortHash(key) };
}

function issueListClientIdentity(req: Request) {
  const forwardedFor = Array.isArray(req.headers["x-forwarded-for"])
    ? req.headers["x-forwarded-for"][0]
    : req.headers["x-forwarded-for"];
  const client = [
    String(forwardedFor ?? req.ip ?? "unknown-ip")
      .split(",")[0]
      ?.trim() ?? "unknown-ip",
    req.header("user-agent") ?? "unknown-agent",
  ].join(":");
  return { key: client, hash: shortHash(client) };
}

function safeRefererPath(req: Request): string | null {
  const referer = req.header("referer");
  if (!referer) return null;
  try {
    return new URL(referer).pathname;
  } catch {
    return referer.split("?")[0]?.slice(0, 160) ?? null;
  }
}

function issueListRequestKey(input: {
  req: Request;
  companyId: string;
  normalizedQuery: Record<string, unknown>;
  route?: string;
}) {
  const route = input.route ?? "GET /api/companies/:companyId/issues";
  const actor = issueListActorIdentity(input.req, input.companyId);
  const client = issueListClientIdentity(input.req);
  const normalizedQuery = normalizeIssueListCacheValue(
    input.normalizedQuery,
  ) as Record<string, unknown>;
  const queryKeys = Object.keys(normalizedQuery).sort();
  const key = stableJson({
    actor: actor.key,
    companyId: input.companyId,
    query: normalizedQuery,
    route,
  });
  return {
    actor,
    client,
    key,
    keyHash: shortHash(key),
    queryKeys,
    route,
  };
}

function pruneIssueListResponseCache(now: number) {
  for (const [key, entry] of issueListResponseCache) {
    if (entry.staleUntil <= now) issueListResponseCache.delete(key);
  }
}

function touchIssueListResponseCacheEntry(
  key: string,
  entry: IssueListCacheEntry,
) {
  issueListResponseCache.delete(key);
  issueListResponseCache.set(key, entry);
}

function trimIssueListResponseCache() {
  while (issueListResponseCache.size > ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES) {
    const oldestKey = issueListResponseCache.keys().next().value as
      string | undefined;
    if (oldestKey === undefined) return;
    issueListResponseCache.delete(oldestKey);
  }
}

function setIssueListResponseCacheEntry(
  key: string,
  entry: IssueListCacheEntry,
) {
  touchIssueListResponseCacheEntry(key, entry);
  trimIssueListResponseCache();
}

function decrementIssueListActorClientInflight(actorClientKey: string) {
  const next = (issueListActorClientInflight.get(actorClientKey) ?? 1) - 1;
  if (next <= 0) issueListActorClientInflight.delete(actorClientKey);
  else issueListActorClientInflight.set(actorClientKey, next);
}

const ISSUE_LIST_UUID_QUERY_PARAMS = [
  "participantAgentId",
  "projectId",
  "workspaceId",
  "executionWorkspaceId",
  "parentId",
  "parentIssueId",
  "descendantOf",
  "createdFromIssueId",
  "labelId",
] as const;

type IssueListUuidQueryParam = (typeof ISSUE_LIST_UUID_QUERY_PARAMS)[number];

function parseIssueListUuidQueryParams(
  query: Record<string, unknown>,
):
  | { ok: true; values: Partial<Record<IssueListUuidQueryParam, string>> }
  | { ok: false; error: string } {
  const values: Partial<Record<IssueListUuidQueryParam, string>> = {};
  for (const name of ISSUE_LIST_UUID_QUERY_PARAMS) {
    const raw = query[name];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      return { ok: false, error: `${name} must be a UUID` };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!isUuidLike(trimmed)) {
      return { ok: false, error: `${name} must be a UUID` };
    }
    values[name] = trimmed;
  }
  return { ok: true, values };
}

function parseIssueListScopeQueryParam(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
  if (!entries || entries.some((entry) => typeof entry !== "string")) {
    return { ok: false, error: `scope must be one of ${ISSUE_SCOPES.join(", ")}` };
  }
  try {
    const scopes = parseScopeFilter(entries);
    return { ok: true, value: scopes.length > 0 ? scopes.join(",") : undefined };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `scope must be one of ${ISSUE_SCOPES.join(", ")}`,
    };
  }
}

function assertActorMayWriteIssueScope(
  req: Request,
  requestedScope: unknown,
  existingScope?: string | null,
) {
  if (
    req.actor.type === "agent" &&
    requestedScope === "board" &&
    existingScope !== "board"
  ) {
    throw forbidden(
      existingScope === undefined
        ? "Only board users can create issues with scope 'board'"
        : "Only board users can promote issues to scope 'board'",
    );
  }
}

async function coordinateIssueListGet(input: {
  req: Request;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  allowTtlCache: boolean;
  retireOnCompanyChange?: boolean;
  diagnostics?: IssueListDiagnostics;
  compute: () => Promise<IssueListPreparedResponse>;
}): Promise<{
  response: IssueListPreparedResponse | null;
  cacheStatus: IssueListCacheStatus;
  identicalInFlightCount: number;
  retryAfterSeconds?: number;
}> {
  const now = Date.now();
  pruneIssueListResponseCache(now);

  const cached = input.allowTtlCache
    ? issueListResponseCache.get(input.requestKey.key)
    : undefined;
  if (cached && cached.expiresAt > now) {
    touchIssueListResponseCacheEntry(input.requestKey.key, cached);
    return {
      response: cached.response,
      cacheStatus: "hit",
      identicalInFlightCount: 0,
    };
  }

  const existing = issueListInflight.get(input.requestKey.key);
  if (existing) {
    existing.waiterCount += 1;
    const identicalInFlightCount = existing.waiterCount + 1;
    if (
      !existing.stormLogged &&
      identicalInFlightCount >= ISSUE_LIST_STORM_THRESHOLD &&
      now - existing.startedAt <= ISSUE_LIST_STORM_WINDOW_MS
    ) {
      existing.stormLogged = true;
      const event: IssueListStormEvent = {
        event: "request_storm_detected",
        route: input.requestKey.route,
        companyId: input.companyId,
        actorType: input.requestKey.actor.actorType,
        actorIdentityHash: input.requestKey.actor.hash,
        clientHash: input.requestKey.client.hash,
        cacheKeyHash: input.requestKey.keyHash,
        queryKeys: input.requestKey.queryKeys,
        identicalInFlightCount,
        windowMs: now - existing.startedAt,
        referer: safeRefererPath(input.req),
        visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
      };
      logger.warn(event, "request_storm_detected");
      input.diagnostics?.onStormDetected?.(event);
    }
    const response = await existing.promise;
    return { response, cacheStatus: "coalesced", identicalInFlightCount };
  }

  const actorClientKey = `${input.requestKey.actor.key}:${input.requestKey.client.key}`;
  const actorClientInflight =
    issueListActorClientInflight.get(actorClientKey) ?? 0;
  if (actorClientInflight >= ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT) {
    if (cached && cached.staleUntil > now) {
      touchIssueListResponseCacheEntry(input.requestKey.key, cached);
      return {
        response: cached.response,
        cacheStatus: "stale",
        identicalInFlightCount: 0,
      };
    }
    return {
      response: null,
      cacheStatus: "retry",
      identicalInFlightCount: 0,
      retryAfterSeconds: 1,
    };
  }

  issueListActorClientInflight.set(actorClientKey, actorClientInflight + 1);
  const promise = (async () => {
    await input.diagnostics?.onComputeStart?.({
      companyId: input.companyId,
      cacheKeyHash: input.requestKey.keyHash,
    });
    return input.compute();
  })();
  const inflightEntry: IssueListInflightEntry = {
    companyId: input.companyId,
    promise,
    startedAt: now,
    waiterCount: 0,
    stormLogged: false,
    invalidated: false,
  };
  issueListInflight.set(input.requestKey.key, inflightEntry);
  // Mine reads its primary rows before its optional context has necessarily
  // settled. A mutation must make subsequent GETs read again, while this work
  // and its existing readers keep their original admission until completion.
  const unsubscribe = input.retireOnCompanyChange
    ? subscribeCompanyLiveEvents(input.companyId, (event) => {
      if (event.type !== "activity.logged" && event.type !== "heartbeat.run.queued" && event.type !== "heartbeat.run.status") return;
      if (issueListInflight.get(input.requestKey.key) === inflightEntry) {
        issueListInflight.delete(input.requestKey.key);
      }
    })
    : undefined;

  try {
    const response = await promise;
    if (input.allowTtlCache && !inflightEntry.invalidated) {
      setIssueListResponseCacheEntry(input.requestKey.key, {
        companyId: input.companyId,
        response,
        expiresAt: Date.now() + ISSUE_LIST_SERVER_CACHE_TTL_MS,
        staleUntil: Date.now() + ISSUE_LIST_SERVER_CACHE_STALE_MS,
      });
    }
    return { response, cacheStatus: "miss", identicalInFlightCount: 1 };
  } finally {
    unsubscribe?.();
    if (issueListInflight.get(input.requestKey.key) === inflightEntry) {
      issueListInflight.delete(input.requestKey.key);
    }
    decrementIssueListActorClientInflight(actorClientKey);
  }
}

function estimatedJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function logIssueListRequest(input: {
  req: Request;
  res: Response;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  startedAt: number;
  cacheStatus: IssueListCacheStatus;
  bodyBytes: number;
  etagOutcome: "none" | "fresh" | "not_modified";
  identicalInFlightCount: number;
}) {
  input.res.once("finish", () => {
    const contentEncoding = input.res.getHeader("content-encoding");
    const contentLength = Number(input.res.getHeader("content-length"));
    logger.debug(
      {
        event: "safe_get_request_observed",
        route: input.requestKey.route,
        companyId: input.companyId,
        actorType: input.requestKey.actor.actorType,
        actorIdentityHash: input.requestKey.actor.hash,
        clientHash: input.requestKey.client.hash,
        cacheKeyHash: input.requestKey.keyHash,
        queryKeys: input.requestKey.queryKeys,
        requestCount: input.identicalInFlightCount,
        durationMs: Date.now() - input.startedAt,
        statusCode: input.res.statusCode,
        responseBytes: input.bodyBytes,
        compressedBytes:
          contentEncoding && Number.isFinite(contentLength)
            ? contentLength
            : null,
        contentEncoding: contentEncoding ? String(contentEncoding) : null,
        cacheStatus: input.cacheStatus,
        etagOutcome: input.etagOutcome,
        referer: safeRefererPath(input.req),
        visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
      },
      "safe authenticated GET observed",
    );
  });
}

async function recordAgentChildTaskRead(
  db: Db,
  req: Request,
  issue: {
    id: string;
    companyId: string;
    parentId: string | null;
    status: string;
    updatedAt?: Date | null;
    lastStatusDecisionId?: string | null;
    statusVersion?: number | null;
  },
) {
  if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId || issue.status !== "done" || !(issue.updatedAt instanceof Date)) return;
  const task = { ...issue, updatedAt: issue.updatedAt };
  await recordCompletedHandoffRead(db, { companyId: task.companyId, agentId: req.actor.agentId, runId: req.actor.runId, task })
    .catch(error => logger.warn({ err: error, runId: req.actor.runId }, "could not record the completed handoff a run read"));
  if (!task.parentId) return;
  await recordChildTaskRead(db, { companyId: task.companyId, agentId: req.actor.agentId, runId: req.actor.runId,
    parentIssueId: task.parentId, children: [task] })
    .catch(error => logger.warn({ err: error, runId: req.actor.runId }, "could not record the child task a run read"));
}

async function agentWakeHeldByWorkspace(db: Db, input: {
  actorType: string; companyId: string; issueId: string; assigneeAgentId: string;
}): Promise<boolean> {
  if (input.actorType !== "agent") return false;
  return agentTaskWorkspaceHoldRefusesStart(db, { companyId: input.companyId, issueId: input.issueId, agentId: input.assigneeAgentId })
    .catch(error => {
      logger.warn({ err: error, issueId: input.issueId }, "could not read the task workspace hold before an agent-requested wake");
      return false;
    });
}

/** How long a Retry answer waits for admission before it reports the saved request as accepted. */
const TASK_RETRY_ANSWER_ADMISSION_WAIT_MS = 5_000;

const sharedIssueDetailEtag = privateJsonEtag();

export const issueDetailEtagMiddleware: RequestHandler = (req, res, next) => {
  const path = req.baseUrl.endsWith("/issues") ? `/issues${req.path}` : req.path;
  if (/^\/issues\/[^/]+(?:\/|$)/.test(path) && !/^\/issues\/[^/]+\/chat-bootstrap\/?$/.test(path)) {
    sharedIssueDetailEtag(req, res, next);
    return;
  }
  next();
};

export function issueRoutes(
  db: Db,
  storage: StorageService,
  opts: {
    chatRunRetries?: Pick<
      ChatChannelService,
      "prepareFailedChatRunRetry" | "processFailedChatRunRetry"
    >;
    searchService?: CompanySearchService;
    searchRateLimiter?: CompanySearchRateLimiter;
    pluginWorkerManager?: PluginWorkerManager;
    heartbeatOptions?: Omit<
      NonNullable<Parameters<typeof heartbeatService>[1]>,
      "pluginWorkerManager"
    >;
    taskWatchdogEnqueueWakeup?: TaskWatchdogServiceDeps["enqueueWakeup"] | null;
    recoveryActionEnqueueWakeup?: (
      agentId: string,
      options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1],
    ) => ReturnType<ReturnType<typeof heartbeatService>["wakeup"]>;
    stalledReviewDecisionEnqueueWakeup?: (
      agentId: string,
      options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1],
    ) => ReturnType<ReturnType<typeof heartbeatService>["wakeup"]>;
    issueListDiagnostics?: IssueListDiagnostics;
    declineToolActionRequest?: (input: {
      companyId: string;
      issueId?: string;
      interactionId?: string;
      actionRequestId: string;
      reason?: string;
      actor: {
        agentId?: string | null;
        userId?: string | null;
        canApproveFormalApproval?: boolean;
      };
    }) => Promise<unknown>;
    approveToolActionRequest?: (input: {
      rememberAction?: boolean;
      companyId: string;
      issueId: string;
      interactionId: string;
      actionRequestId: string;
      actor: {
        agentId?: string | null;
        userId?: string | null;
        supportSession?: boolean;
        canApproveFormalApproval?: boolean;
      };
    }) => Promise<unknown>;
    approveSecretProposal?: (input: {
      companyId: string;
      issueId: string;
      interactionId: string;
      proposalId: string;
      actor: { agentId?: string | null; userId?: string | null };
    }) => Promise<unknown>;
  } = {},
) {
  subscribeIssueListInvalidation();
  const router = Router();
  const svc = issueService(db);
  const runRedactions = createRunSecretRedactionRegistry(db);
  const access = accessService(db);
  const secretProposals = createSecretProposalsService(db);
  const heartbeat = heartbeatService(db, {
    ...opts.heartbeatOptions,
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  const supportsTransactionalDirectCommentClaim =
    typeof db?.transaction === "function" &&
    typeof db?.select === "function" &&
    typeof svc.prepareFastLockedBoardUserCommentWrite === "function" &&
    typeof svc.validateExistingBoardUserCommentRetry === "function" &&
    typeof heartbeat.prefetchInteractiveCommentWake === "function" &&
    typeof heartbeat.readInteractiveCommentDirectClaimWaveInTx === "function" &&
    typeof heartbeat.buildInteractiveCommentDirectClaimWriteInTx === "function" &&
    typeof createActivityDetailsRedactor === "function" &&
    typeof prepareTransactionalIssueActivityWrite === "function";
  const commentWasCreatedByAssigneeRun = async (
    comment: { companyId: string; createdByRunId?: string | null },
    assigneeAgentId: string | null | undefined,
  ) => {
    // Legacy adapters can authenticate through the board while still stamping
    // the real source run on the comment. Treat that durable provenance as the
    // author identity for wake routing.
    if (!comment.createdByRunId || !assigneeAgentId) return false;
    const sourceRun = await heartbeat.getRun(comment.createdByRunId);
    return (
      sourceRun?.companyId === comment.companyId &&
      sourceRun.agentId === assigneeAgentId
    );
  };
  const enqueueStalledReviewDecisionWakeup =
    opts.stalledReviewDecisionEnqueueWakeup ?? heartbeat.wakeup;
  const enqueueRecoveryActionWakeup =
    opts.recoveryActionEnqueueWakeup ?? heartbeat.wakeup;
  const feedback = feedbackService(db);
  const companiesSvc = companyService(db);
  let searchSvc = opts.searchService ?? null;
  const getSearchService = () => {
    searchSvc ??= companySearchService(db);
    return searchSvc;
  };
  const searchRateLimiter =
    opts.searchRateLimiter ?? defaultCompanySearchRateLimiter;
  const instanceSettings = instanceSettingsService(db);
  const agentsSvc = agentService(db);
  const projectsSvc = projectService(db);
  const goalsSvc = goalService(db);
  const issueApprovalsSvc = issueApprovalService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const executionWorkspacesSvc = executionWorkspaceServiceDirect(db, { pluginWorkerManager: opts.pluginWorkerManager });
  const workProductsSvc = workProductService(db);
  const activitySvc = activityService(db);
  const issueRunPresence = issueRunPresenceService(db, {
    heartbeat,
    getAgentIdentityById: (id) => agentsSvc.getIdentityById(id),
  });
  const documentsSvc = documentService(db);
  const artifactReviewDocumentsSvc = artifactReviewDocumentService(db, storage);
  const companySkillsSvc = companySkillService(db);
  const documentAnnotationsSvc = documentAnnotationService(db);
  const decisionTrainingSvc = decisionTrainingService(db);
  const issueReferencesSvc = issueReferenceService(db);
  const issueThreadInteractionsSvc = issueThreadInteractionService(db);
  const questionResponseDeliveries = questionResponseDeliveryService(db, {
    heartbeat,
    resolveNativeQuestion: (interaction) =>
      deliverNativeQuestionResponse(db, interaction),
  });
  const contextCompaction = contextCompactionService(db, {
    wakeup: (agentId, options) => heartbeat.wakeup(agentId, options),
  });
  const runnerGoals = runnerGoalService(db, {
    enqueueOfflineControl: async ({ issueId, agentId, requestId, control }) => {
      const run = await heartbeat.wakeup(agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "goal_control",
        payload: { issueId, requestId, intent: "goal_control" },
        idempotencyKey: `goal_control:${requestId}`,
        requestedByActorType: "system",
        contextSnapshot: {
          issueId,
          taskKey: issueId,
          resumeIntent: true,
          goalControlRequestId: requestId,
          runnerGoalControl: control,
          skipIssueComment: true,
        },
      });
      if (!run) {
        throw new RunnerGoalActionError(
          "goal_control_wake_skipped",
          "Goal execution did not start. Check that task execution is enabled for this instance and agent, then retry.",
        );
      }
    },
  });
  const steerAutomaticGoalComment = createAutomaticGoalCommentSteering<ReturnType<typeof getActorInfo>>({
    readGoal: runnerGoals.projection,
    queueCommand: queueLiveRunnerPrpCommand,
    recordDelivery: async ({ companyId, issueId, actor, commentId, runId }) => {
      if (actor.actorType !== "user") return;
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.queued_comment_steered",
        entityType: "issue",
        entityId: issueId,
        details: { commentId, targetRunId: runId, source: "goal", duplicate: false },
      });
    },
    reportRecordFailure: (details) => logger.error(
      details,
      "failed to record a comment delivered to an active session goal",
    ),
    reportCommandFailure: (details) => logger.warn(
      details,
      "failed to steer an active session goal; falling back to a boundary wake",
    ),
  });
  const stopRunnerGoalForOwnershipChange = async (input: {
    companyId: string;
    issueId: string;
    agentId: string;
  }) => {
    const current = await runnerGoals.projection(
      input.companyId,
      input.issueId,
      input.agentId,
    );
    if (current?.pendingAction) {
      throw conflict(
        "The current agent goal has a control action still in progress",
        { code: "runner_goal_action_pending", projection: current },
      );
    }
    if (!current?.goal || current.goal.status === "complete") return null;
    const action = current.capability.actions.includes("pause")
      ? ("pause" as const)
      : current.capability.actions.includes("clear")
        ? ("clear" as const)
        : null;
    if (!action) {
      throw conflict(
        "The current agent goal cannot be stopped safely before reassignment",
        { code: "runner_goal_stop_unsupported", projection: current },
      );
    }
    await runnerGoals.act(input.companyId, input.issueId, {
      requestId: `ownership_${randomUUID()}`,
      agentId: input.agentId,
      expectedRevision: current.revision,
      action,
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const observed = await runnerGoals.projection(
        input.companyId,
        input.issueId,
        input.agentId,
      );
      const stopped =
        action === "pause"
          ? observed?.goal?.status === "paused"
          : observed?.goal === null;
      if (observed && stopped && observed.pendingAction === null) return action;
      if (observed && observed.pendingAction === null && !stopped) {
        throw conflict(
          "The current agent goal failed to stop before reassignment",
          { code: "runner_goal_stop_failed", projection: observed },
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    throw conflict(
      "Timed out stopping the current agent goal before reassignment",
      {
        code: "runner_goal_stop_timeout",
        projection: await runnerGoals.projection(
          input.companyId,
          input.issueId,
          input.agentId,
        ),
      },
    );
  };
  const flushIssuePostCommitActions = async (
    actions: readonly IssuePostCommitAction[],
  ) => {
    if (actions.length === 0) return;
    const { executeIssuePostCommitActions } =
      await import("../services/issues.js");
    await executeIssuePostCommitActions(db, actions);
  };

  const memoizeIssueRead = createRequestPromiseMemo<
    Request,
    Awaited<ReturnType<typeof svc.getById>>
  >({
    shouldCache: (issue) => issue !== null,
  });
  const memoizeIssueReadAccessContext = createRequestPromiseMemo<
    Request,
    Awaited<ReturnType<typeof svc.getReadAccessContextById>>
  >({
    shouldCache: (issue) => issue !== null,
  });
  const memoizeConversationAccessContext = createRequestPromiseMemo<
    Request,
    Awaited<ReturnType<ReturnType<typeof conversationDecisionReceiptsService>["getConversationAccessContext"]>>
  >({
    shouldCache: (issue) => issue !== null,
  });
  const memoizeQueuedCommentsIssueContext = createRequestPromiseMemo<
    Request,
    Awaited<ReturnType<typeof readQueuedCommentsIssueContext>>
  >({
    shouldCache: (issue) => issue !== null,
  });

  function getIssueById(req: Request, id: string) {
    if (req.method !== "GET") return svc.getById(id);
    return memoizeIssueRead(req, id, () => svc.getById(id));
  }

  async function getBaseIssueById(id: string) {
    if (typeof svc.getBaseById === "function") {
      return svc.getBaseById(id);
    }
    return svc.getById(id);
  }

  function getIssueReadAccessContext(req: Request, id: string) {
    if (typeof svc.getReadAccessContextById !== "function") {
      return getIssueById(req, id);
    }
    if (req.method !== "GET" && !(req.method === "POST" && /^\/issues\/[^/]+\/read\/?$/.test(req.path))) {
      return svc.getReadAccessContextById(id);
    }
    return memoizeIssueReadAccessContext(req, id, () => svc.getReadAccessContextById(id));
  }

  function getQueuedCommentsIssueContext(req: Request, id: string) {
    if (typeof (db as { select?: unknown })?.select !== "function") {
      return getIssueById(req, id);
    }
    if (req.method !== "GET") return readQueuedCommentsIssueContext(db, id);
    return memoizeQueuedCommentsIssueContext(req, id, () => readQueuedCommentsIssueContext(db, id));
  }

  router.use(issueDetailEtagMiddleware);

  const taskWatchdogFactory: TaskWatchdogServiceFactory | undefined =
    Object.prototype.hasOwnProperty.call(serviceIndex, "taskWatchdogService")
      ? serviceIndex.taskWatchdogService
      : undefined;
  const taskWatchdogsSvc =
    taskWatchdogFactory?.(db, {
      enqueueWakeup:
        opts.taskWatchdogEnqueueWakeup === undefined
          ? heartbeat.wakeup
          : (opts.taskWatchdogEnqueueWakeup ?? undefined),
    }) ?? noopTaskWatchdogService();
  const externalObjectsSvc = externalObjectService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  const issueTimersSvc = issueTimerService(db);
  const queuedCommentQueue = createQueuedCommentQueue(db, {
    syncCommentReferences: (commentId, tx) => issueReferencesSvc.syncComment(commentId, tx),
    deleteCommentReferenceSource: (commentId, tx) => issueReferencesSvc.deleteCommentSource(commentId, tx),
    syncCommentExternalObjectsSafely: (commentId, tx) => externalObjectsSvc.syncCommentSafely(commentId, tx),
  });
  const routinesSvc = routineService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  const environmentRuntime = environmentRuntimeService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  const issueTreeControlFactory = Object.prototype.hasOwnProperty.call(
    serviceIndex,
    "issueTreeControlService",
  )
    ? serviceIndex.issueTreeControlService
    : undefined;
  const treeControlSvc = issueTreeControlFactory?.(db) ?? {
    getActivePauseHoldGate: async () => null,
  };
  const environmentsSvc = environmentService(db);

  async function queueTaskWatchdogEvaluation(
    issue: { id: string; companyId: string },
    runId?: string | null,
  ) {
    await taskWatchdogsSvc
      .reconcileForIssueAndAncestors(issue.companyId, issue.id, {
        runId: runId ?? null,
      })
      .catch((err) => {
        logger.warn(
          { err, issueId: issue.id },
          "task watchdog evaluation hook failed",
        );
      });
  }

  async function assertCrossIssueInfluenceWithinRunCap(
    req: Request,
    res: Response,
    issue: { id: string; identifier?: string | null; companyId: string },
    kind: CrossIssueInfluenceKind,
  ) {
    if (req.actor.type !== "agent") return true;
    if (
      kind !== "interaction_resolution" && isDirectMcpAgent(req) && req.actor.authorizingUserId && req.actor.mcpMutationReceiptId &&
      !req.actor.runId && !req.actor.keyId && !req.actor.keyScope
    ) return true;
    if (!req.actor.agentId || !req.actor.runId)
      throw crossIssueInfluenceRunContextError();

    // The counter transaction locks and validates the persisted run before it
    // derives the source issue. Never trust the API-key run header by itself.
    const decision = await observeCrossIssueInfluence(db, {
      companyId: issue.companyId,
      runId: req.actor.runId,
      agentId: req.actor.agentId,
      responsibleUserId: req.actor.onBehalfOfUserId ?? null,
      targetIssueId: issue.id,
      targetIssueIdentifier: issue.identifier ?? null,
      kind,
    });
    if (!decision || decision.allowed) return true;

    const labels = await issueWriteDenialLabels(req, {
      identifier: issue.identifier ?? null,
      assigneeAgentId: null,
    });
    res.status(429).json(
      crossIssueInfluenceLimitError(decision, {
        actorLabel: labels.actorLabel,
        issueIdentifier: labels.issueIdentifier,
      }),
    );
    return false;
  }

  function hasExplicitIssueWorkspaceCreateSelection(
    input: Record<string, unknown>,
  ) {
    return (
      input.workspaceSelection !== undefined ||
      input.parentId !== undefined ||
      input.inheritExecutionWorkspaceFromIssueId !== undefined ||
      input.projectWorkspaceId !== undefined ||
      input.executionWorkspaceId !== undefined ||
      input.executionWorkspacePreference !== undefined ||
      input.executionWorkspaceSettings !== undefined
    );
  }

  async function resolveRunConversationAgentId(req: Request, companyId: string): Promise<string | null> {
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId || !isUuidLike(req.actor.runId)) return null;
    const [run] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, req.actor.runId), eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, req.actor.agentId),
    ));
    if (!run) return null;
    const source = await loadRunBoundIssue(db, run);
    return source?.companyId === companyId && isConversation(source)
      && source.conversationAgentId === req.actor.agentId ? source.conversationAgentId : null;
  }

  async function resolveRunIssueWorkspaceInheritanceSource(
    companyId: string,
    actor: ReturnType<typeof getActorInfo>,
  ): Promise<string | null> {
    if (actor.actorType !== "agent" || !actor.agentId || !actor.runId)
      return null;
    const run = await db
      .select({
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, actor.runId),
          eq(heartbeatRuns.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!run || run.agentId !== actor.agentId) return null;
    const context =
      run.contextSnapshot && typeof run.contextSnapshot === "object"
        ? (run.contextSnapshot as Record<string, unknown>)
        : null;
    if (!context || !readNonEmptyString(context.executionWorkspaceId))
      return null;
    const paperclipIssue =
      context.paperclipIssue && typeof context.paperclipIssue === "object"
        ? (context.paperclipIssue as Record<string, unknown>)
        : null;
    return (
      readNonEmptyString(context.issueId) ??
      readNonEmptyString(paperclipIssue?.id)
    );
  }

  /** A requested parent's ancestor chain, read through the issue service (company-scoped). */
  function loadRouteParentChain(companyId: string, parentId: string) {
    return loadParentChainWith(async (id) => {
      const row = await svc.getById(id);
      if (!row || row.companyId !== companyId) return null;
      return {
        id: row.id,
        identifier: row.identifier ?? null,
        parentId: row.parentId ?? null,
        conversationAgentId: row.conversationAgentId ?? null,
        executionPolicy: row.executionPolicy ?? null,
      };
    }, parentId);
  }

  /**
   * Where a new parent edge lands for this actor. Routes authorize this
   * placement and pass it to the service as `expectedParentId`, which rejects
   * the write if the tree changed before the service's locked placement.
   */
  async function resolveRouteParentPlacement(
    companyId: string,
    requestedParentId: string | null | undefined,
    policy: IssueParentDepthPolicy,
  ): Promise<ParentPlacement> {
    if (!requestedParentId || policy === "allow_nested") {
      return { effectiveParentId: requestedParentId ?? null, adjustment: null };
    }
    const chain = await loadRouteParentChain(companyId, requestedParentId);
    if (chain.length === 0) return { effectiveParentId: requestedParentId, adjustment: null };
    return placeTaskParent(chain, policy);
  }

  /**
   * Default structural parent for a delegated follow-up: the task the agent's
   * run is executing. Returns null when the new task should stay standalone:
   * no run-bound task, a conversation (chat handoffs are top-level by design),
   * a task the agent may not mutate, a parent that would create a delegation
   * cycle with the requested assignee, or a parent the agent may not create
   * children under (for example a protected assignment policy without a
   * grant). The default must never turn a previously allowed standalone
   * create into a denial; an explicitly requested parent is still rejected by
   * the ordinary assignment check. Callers only use this when the request
   * omitted `parentId`; an explicit `parentId: null` keeps the task standalone.
   */
  async function resolveRunDelegationParentDefault(
    req: Request,
    companyId: string,
    rawCreateBody: Omit<
      Parameters<typeof resolveCreateAssignmentProjectId>[0],
      "companyId" | "parentId"
    > & { assigneeUserId?: string | null },
    assigneeAgentId: string | null,
  ): Promise<string | null> {
    if (
      req.actor.type !== "agent" ||
      !req.actor.agentId ||
      !req.actor.runId ||
      !isUuidLike(req.actor.runId)
    )
      return null;
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, req.actor.runId),
          eq(heartbeatRuns.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!run || run.agentId !== req.actor.agentId) return null;
    const source = await loadRunBoundIssue(db, run);
    if (!source || isConversation(source)) return null;
    const decision = await decideIssueAccess(req, source, "issue:mutate");
    if (!decision.allowed) return null;
    if (assigneeAgentId && assigneeAgentId !== req.actor.agentId) {
      const ancestor = await svc.findOpenAncestorCreatedByAgent(
        source.id,
        assigneeAgentId,
      );
      if (ancestor) return null;
    }
    // Mirror the assignment check the create path runs with the defaulted
    // parent in scope. A protected parent (or project it supplies) denies
    // child creation without a grant; that must fall back to standalone work
    // rather than fail a request that succeeded before the default existed.
    // Under the agent depth limit a run on a child task delegates beside it.
    // The placed parent must also accept the edge, or the default falls back
    // to standalone work.
    const { effectiveParentId: placedParentId } = await resolveRouteParentPlacement(
      companyId, source.id, "flatten",
    );
    if (!placedParentId) return null;
    if (placedParentId !== source.id) {
      const placedParent = await svc.getById(placedParentId);
      if (!placedParent || isConversation(placedParent)) return null;
      const placedDecision = await decideIssueAccess(req, placedParent, "issue:mutate");
      if (!placedDecision.allowed) return null;
    }
    const assignmentScope: TaskAssignmentAuthorizationScope = {
      projectId: await resolveCreateAssignmentProjectId({
        ...rawCreateBody,
        companyId,
        parentId: source.id,
      }),
      parentIssueId: placedParentId,
      assigneeAgentId,
      assigneeUserId:
        typeof rawCreateBody.assigneeUserId === "string"
          ? rawCreateBody.assigneeUserId
          : null,
    };
    const assignment = await access.decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId,
        issueId: null,
        projectId: assignmentScope.projectId ?? null,
        parentIssueId: placedParentId,
        assigneeAgentId,
        assigneeUserId: assignmentScope.assigneeUserId ?? null,
      },
      scope: assignmentScope,
    });
    if (!assignment.allowed) return null;
    return source.id;
  }

  /**
   * Creation provenance the viewer may see: the source task must be readable
   * and the run must be visible to the actor. Returns null otherwise, so a
   * private or foreign source is indistinguishable from no provenance.
   */
  async function resolveVisibleIssueCreationSource(
    req: Request,
    issue: { id: string; companyId: string; originRunId: string | null; originIssueId?: string | null },
  ): Promise<IssueCreationSource | null> {
    const source = await resolveIssueCreationSource(db, issue);
    if (!source) return null;
    const { run, sourceIssue } = source;
    const readable = await decideIssueAccess(req, sourceIssue, "issue:read");
    if (!readable.allowed) return null;
    // A recorded origin task stands on its own; the run is shown only when visible.
    const runVisible = run ? await canActorReadHeartbeatRun(db, access, req.actor, {
      companyId: run.companyId,
      scopeKind: run.scopeKind,
      issueId: run.issueId ?? run.nativeIssueId ?? sourceIssue.id,
    }) : false;
    if (!runVisible && !issue.originIssueId) return null;
    const visibleRun = run && runVisible ? run : null;
    const agent = visibleRun ? await loadCreationSourceAgent(db, issue.companyId, visibleRun.agentId) : null;
    return {
      issue: {
        id: sourceIssue.id,
        identifier: sourceIssue.identifier,
        title: sourceIssue.title,
        status: sourceIssue.status,
      },
      run: visibleRun ? { id: visibleRun.id, agentId: visibleRun.agentId } : null,
      agent,
    };
  }

  async function resolveAgentTrustForIssue(
    input: {
      agentId: string | null | undefined;
      runId?: string | null;
    },
    companyId: string,
    issue?: {
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
    } | null,
  ): Promise<TrustPresetResolution | null> {
    if (!input.agentId) return null;
    const [agent, run] = await Promise.all([
      agentsSvc.getById(input.agentId),
      input.runId
        ? db
            .select({
              companyId: heartbeatRuns.companyId,
              agentId: heartbeatRuns.agentId,
              contextSnapshot: heartbeatRuns.contextSnapshot,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, input.runId),
                eq(heartbeatRuns.companyId, companyId),
              ),
            )
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);
    if (!agent || agent.companyId !== companyId) return null;
    const runContext =
      run?.agentId === agent.id &&
      run.contextSnapshot &&
      typeof run.contextSnapshot === "object"
        ? (run.contextSnapshot as Record<string, unknown>)
        : null;
    const runExecutionPolicy =
      runContext?.executionPolicy &&
      typeof runContext.executionPolicy === "object"
        ? (runContext.executionPolicy as Record<string, unknown>)
        : null;
    const project = issue?.projectId
      ? await projectsSvc.getById(issue.projectId)
      : null;
    return resolveCoreTrustPreset({
      companyId,
      agent,
      project: project?.companyId === companyId ? project : null,
      issue: issue
        ? {
            companyId: issue.companyId,
            executionPolicy: issue.executionPolicy,
          }
        : null,
      run: runExecutionPolicy
        ? { companyId, executionPolicy: runExecutionPolicy }
        : null,
    });
  }

  async function actorIsLowTrustReview(
    req: Request,
    companyId: string,
    issue?: {
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
    } | null,
  ) {
    if (req.actor.type !== "agent") return false;
    const resolution = await resolveAgentTrustForIssue(
      {
        agentId: req.actor.agentId,
        runId: req.actor.runId,
      },
      companyId,
      issue,
    );
    if (resolution?.kind === "denied") {
      throw forbidden(resolution.detail);
    }
    return resolution?.kind === "low_trust_review";
  }

  async function resolveCreatedIssueExecutionPolicy(
    req: Request,
    companyId: string,
    projectId: string | null,
    requestedPolicy: unknown,
  ) {
    const policy = normalizeIssueExecutionPolicy(requestedPolicy);
    if (req.actor.type !== "agent") return policy;
    const trust = await resolveAgentTrustForIssue(
      { agentId: req.actor.agentId, runId: req.actor.runId },
      companyId,
      { companyId, projectId, executionPolicy: policy },
    );
    if (trust?.kind === "denied") throw forbidden(trust.detail);
    if (trust?.kind !== "low_trust_review") return policy;
    // A new task must retain the creator's effective containment, including
    // run-only restrictions. Client policy can narrow it, never reset it.
    return normalizeIssueExecutionPolicy({
      ...policy,
      authorizationPolicy: {
        ...policy?.authorizationPolicy,
        trustPreset: trust.preset,
        trustBoundary: trust.boundary,
      },
    });
  }

  async function directParentReportDisabledForIssue(issue: {
    companyId: string;
    projectId?: string | null;
    executionPolicy?: unknown;
    assigneeAgentId?: string | null;
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  }) {
    const resolution = issue.assigneeAgentId
      ? await resolveAgentTrustForIssue(
          {
            agentId: issue.assigneeAgentId,
            runId: issue.checkoutRunId ?? issue.executionRunId,
          },
          issue.companyId,
          issue,
        )
      : null;
    if (resolution) return resolution.kind !== "standard";

    const project = issue.projectId
      ? await projectsSvc.getById(issue.projectId)
      : null;
    return (
      resolveCoreTrustPreset({
        companyId: issue.companyId,
        project: project?.companyId === issue.companyId ? project : null,
        issue: {
          companyId: issue.companyId,
          executionPolicy: issue.executionPolicy,
        },
      }).kind !== "standard"
    );
  }

  async function assertLowTrustControlPlaneDenied(
    req: Request,
    res: Response,
    companyId: string,
    issue?: {
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
    } | null,
  ) {
    if (!(await actorIsLowTrustReview(req, companyId, issue))) return false;
    res.status(403).json({
      error: "Low-trust actors cannot use this control-plane surface",
    });
    return true;
  }

  async function cancelScheduledRetrySupersededByComment(input: {
    scheduledRetryRunId: string | null | undefined;
    issue: { id: string; companyId: string };
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const scheduledRetryRunId = readNonEmptyString(input.scheduledRetryRunId);
    if (!scheduledRetryRunId) return null;

    try {
      const cancelled = await heartbeat.cancelRun(
        scheduledRetryRunId,
        "Cancelled because a comment superseded the scheduled retry",
        {
          expectedStatus: "scheduled_retry",
          errorCode: "scheduled_retry_superseded",
          eventMessage: "run cancelled because a comment superseded the scheduled retry",
          eventPayload: { issueId: input.issue.id },
        },
      );
      if (cancelled?.status !== "cancelled") return null;
      const cancelledRunId = cancelled.id;
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        agentId: input.actor.agentId,
        runId: input.actor.runId,
        agentApiKeyId: input.actor.agentApiKeyId,
        action: "heartbeat.cancelled",
        entityType: "heartbeat_run",
        entityId: cancelledRunId,
        issueId: input.issue.id,
        details: {
          source: "issue_comment_scheduled_retry_superseded",
          issueId: input.issue.id,
        },
      });
      return cancelledRunId;
    } catch (err) {
      logger.error(
        { err, issueId: input.issue.id, runId: scheduledRetryRunId },
        "failed to cancel scheduled retry superseded by issue comment",
      );
      throw err;
    }
  }

  async function classifySourceRecoveryRevalidation(input: {
    issue: IssueRouteSnapshot;
    trigger: RecoveryRevalidationTrigger;
    statusChanged?: boolean;
    assigneeChanged?: boolean;
    blockersChanged?: boolean;
    executionPolicyChanged?: boolean;
    monitorChanged?: boolean;
    documentChanged?: boolean;
    workProductChanged?: boolean;
    resumeRequested?: boolean;
    reopened?: boolean;
    blockedToTodoRecovery?: boolean;
  }): Promise<string | null> {
    const { issue } = input;
    if (issue.status === "done" || issue.status === "cancelled") {
      return `Recovery action became stale because the source issue reached ${issue.status}.`;
    }
    if (input.blockedToTodoRecovery === true) {
      return "Recovery action became stale because the source issue was manually moved from blocked to todo.";
    }

    if (input.trigger === "read_projection") return null;
    if (
      input.trigger === "comment" &&
      input.resumeRequested !== true &&
      input.reopened !== true &&
      input.statusChanged !== true
    ) {
      return null;
    }

    const durableSourceChange =
      input.statusChanged === true ||
      input.assigneeChanged === true ||
      input.blockersChanged === true ||
      input.executionPolicyChanged === true ||
      input.monitorChanged === true ||
      input.documentChanged === true ||
      input.workProductChanged === true ||
      input.resumeRequested === true ||
      input.reopened === true;
    if (!durableSourceChange) return null;

    if (issue.status === "blocked") {
      const readiness = await svc.getDependencyReadiness(issue.id);
      if (readiness.unresolvedBlockerCount > 0) {
        return "Recovery action became stale because the source issue now has unresolved first-class blockers.";
      }
      return null;
    }

    if (
      issue.assigneeUserId &&
      issue.status !== "done" &&
      issue.status !== "cancelled"
    ) {
      return "Recovery action became stale because the source issue now has a human owner.";
    }

    if (
      (issue.status === "todo" || issue.status === "in_progress") &&
      issue.assigneeAgentId
    ) {
      return `Recovery action became stale because the source issue is ${issue.status} with an agent owner.`;
    }

    if (issue.status === "in_review") {
      const executionState = parseIssueExecutionState(issue.executionState);
      const participant =
        executionState?.status === "pending"
          ? executionState.currentParticipant
          : null;
      if (
        (participant?.type === "agent" &&
          readNonEmptyString(participant.agentId)) ||
        (participant?.type === "user" && readNonEmptyString(participant.userId))
      ) {
        return "Recovery action became stale because the source issue now has a typed review participant.";
      }

      const interactions = await issueThreadInteractionsSvc.listForIssue(
        issue.id,
      );
      if (
        interactions.some((interaction) => interaction.status === "pending")
      ) {
        return "Recovery action became stale because the source issue now has a pending issue interaction.";
      }

      const approvals = await issueApprovalsSvc.listApprovalsForIssue(issue.id);
      if (
        approvals.some(
          (approval) =>
            approval.status === "pending" ||
            approval.status === "revision_requested",
        )
      ) {
        return "Recovery action became stale because the source issue now has a pending approval.";
      }
    }

    const monitor = summarizeIssueMonitor(
      issue,
      normalizeIssueExecutionPolicy(issue.executionPolicy ?? null),
    );
    if (monitor.nextCheckAt && Date.parse(monitor.nextCheckAt) > Date.now()) {
      return "Recovery action became stale because the source issue now has a scheduled monitor.";
    }

    return null;
  }

  async function revalidateActiveSourceRecovery(input: {
    issue: IssueRouteSnapshot;
    trigger: RecoveryRevalidationTrigger;
    actor?: ReturnType<typeof getActorInfo> | null;
    activeRecoveryAction?: Awaited<
      ReturnType<typeof recoveryActionsSvc.getActiveForIssue>
    > | null;
    statusChanged?: boolean;
    assigneeChanged?: boolean;
    blockersChanged?: boolean;
    executionPolicyChanged?: boolean;
    monitorChanged?: boolean;
    documentChanged?: boolean;
    workProductChanged?: boolean;
    resumeRequested?: boolean;
    reopened?: boolean;
    blockedToTodoRecovery?: boolean;
  }) {
    const activeRecoveryAction =
      input.activeRecoveryAction === undefined
        ? await recoveryActionsSvc.getActiveForIssue(
            input.issue.companyId,
            input.issue.id,
          )
        : input.activeRecoveryAction;
    if (!activeRecoveryAction) return null;

    // Read projections only cancel stale recovery actions after the source task
    // reaches a terminal status. Short-circuit open tasks before querying
    // native finalization ownership.
    if (
      input.trigger === "read_projection" &&
      input.issue.status !== "done" &&
      input.issue.status !== "cancelled" &&
      input.blockedToTodoRecovery !== true
    ) {
      return activeRecoveryAction;
    }

    if (await hasUnverifiedNativeWorkspaceFinalizationOwner(db, activeRecoveryAction)) {
      return activeRecoveryAction;
    }

    const resolutionNote = await classifySourceRecoveryRevalidation(input);
    if (!resolutionNote) return activeRecoveryAction;

    const resolved = await recoveryActionsSvc.resolveActiveForIssue({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      actionId: activeRecoveryAction.id,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote,
    });
    if (!resolved) return activeRecoveryAction;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.actor?.runId ?? null,
      action: "issue.recovery_action_resolved",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        recoveryActionId: resolved.id,
        recoveryActionStatus: resolved.status,
        outcome: resolved.outcome,
        sourceIssueStatus: input.issue.status,
        resolutionNote: resolved.resolutionNote,
        source: "source_revalidation",
        trigger: input.trigger,
      },
    });

    return null;
  }

  async function revalidateActiveSourceRecoveryForRead(
    input: Parameters<typeof revalidateActiveSourceRecovery>[0],
  ) {
    try {
      return await revalidateActiveSourceRecovery(input);
    } catch (err) {
      logger.warn(
        { err, issueId: input.issue.id, trigger: input.trigger },
        "failed to revalidate recovery action during read projection",
      );
      return input.activeRecoveryAction ?? null;
    }
  }

  async function revalidateActiveSourceRecoveryAfterCommittedWrite(
    input: Parameters<typeof revalidateActiveSourceRecovery>[0],
  ) {
    try {
      return await revalidateActiveSourceRecovery(input);
    } catch (err) {
      logger.warn(
        { err, issueId: input.issue.id, trigger: input.trigger },
        "failed to revalidate recovery action after committed issue write",
      );
      return input.activeRecoveryAction ?? null;
    }
  }

  function withContentPath<T extends { id: string }>(attachment: T) {
    const contentPath = `/api/attachments/${attachment.id}/content`;
    return {
      ...attachment,
      contentPath,
      openPath: contentPath,
      downloadPath: `${contentPath}?download=1`,
    };
  }

  type ParsedAttachmentRange =
    | { kind: "none" }
    | { kind: "invalid" }
    | { kind: "range"; start: number; end: number };

  function parseAttachmentRangeHeader(
    raw: string | undefined,
    contentLength: number,
  ): ParsedAttachmentRange {
    if (!raw) return { kind: "none" };
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0)
      return { kind: "invalid" };

    const prefix = "bytes=";
    if (!raw.toLowerCase().startsWith(prefix)) return { kind: "invalid" };
    const spec = raw.slice(prefix.length).trim();
    if (!spec || spec.includes(",")) return { kind: "invalid" };

    const [startRaw, endRaw] = spec.split("-", 2);
    if (endRaw === undefined) return { kind: "invalid" };

    if (startRaw === "") {
      const suffixLength = Number.parseInt(endRaw, 10);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0)
        return { kind: "invalid" };
      const start = Math.max(contentLength - suffixLength, 0);
      return { kind: "range", start, end: contentLength - 1 };
    }

    const start = Number.parseInt(startRaw, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= contentLength)
      return { kind: "invalid" };
    const end = endRaw === "" ? contentLength - 1 : Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" };
    return { kind: "range", start, end: Math.min(end, contentLength - 1) };
  }

  function parseBooleanQuery(value: unknown) {
    return value === true || value === "true" || value === "1";
  }

  function parseOptionalBooleanQuery(value: unknown) {
    if (value === undefined) return undefined;
    if (value === true || value === "true" || value === "1") return true;
    if (value === false || value === "false" || value === "0") return false;
    return null;
  }

  function shouldIncludeDocumentAnnotations(req: Request) {
    if (
      req.query.includeAnnotations === "false" ||
      req.query.includeAnnotations === "0"
    )
      return false;
    return (
      req.actor.type === "agent" ||
      parseBooleanQuery(req.query.includeAnnotations)
    );
  }

  function shouldIncludeDocumentAnnotationComments(req: Request) {
    return parseBooleanQuery(req.query.includeAnnotationComments);
  }

  function annotationActorInput(req: Request) {
    const actor = getActorInfo(req);
    return {
      actor,
      annotationActor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    };
  }

  function annotationReactionViewer(req: Request) {
    const actor = getActorInfo(req);
    return { actorType: actor.actorType, actorId: actor.actorId };
  }

  async function canonicalizePaperclipArtifactMetadata(input: {
    issue: { id: string; companyId: string };
    metadata: Record<string, unknown> | null | undefined;
  }) {
    const parsed = attachmentArtifactMetadataInputSchema.safeParse(
      input.metadata,
    );
    if (!parsed.success) {
      throw unprocessable("Invalid attachment artifact metadata", {
        code: "invalid_attachment_artifact_metadata",
        details: parsed.error.issues,
      });
    }

    const attachment = await svc.getAttachmentById(parsed.data.attachmentId);
    if (
      !attachment ||
      attachment.companyId !== input.issue.companyId ||
      attachment.issueId !== input.issue.id
    ) {
      throw unprocessable(
        "Attachment artifact must reference an attachment on the same issue",
        {
          code: "invalid_attachment_artifact_metadata",
          attachmentId: parsed.data.attachmentId,
        },
      );
    }

    const contentPath = buildAttachmentContentPath(attachment.id);
    return attachmentArtifactWorkProductMetadataSchema.parse({
      attachmentId: attachment.id,
      contentType: normalizeContentType(attachment.contentType),
      byteSize: attachment.byteSize,
      contentPath,
      openPath: contentPath,
      downloadPath: `${contentPath}?download=1`,
      originalFilename: attachment.originalFilename ?? null,
    });
  }

  async function assertIssueEnvironmentSelection(
    companyId: string,
    environmentId: string | null | undefined,
  ) {
    if (environmentId === undefined || environmentId === null) return;
    await assertEnvironmentSelectionForCompany(
      environmentsSvc,
      companyId,
      environmentId,
      { allowedDrivers: ["local", "ssh", "sandbox"] },
    );
  }

  async function assertInReviewReviewPath(input: {
    existing: {
      conversationAgentId?: string | null;
      conversationUserId?: string | null;
      id: string;
      companyId: string;
      status: string;
      assigneeUserId?: string | null;
      assigneeAgentId?: string | null;
      executionState?: unknown;
      monitorNextCheckAt?: Date | null;
    };
    updateFields: Record<string, unknown>;
    actorType: "agent" | "user";
    actorId: string;
    actorAgentId?: string | null;
    actorRunId?: string | null;
    reviewInteractionId?: string;
  }) {
    const nextStatus = typeof input.updateFields.status === "string"
      ? input.updateFields.status
      : input.existing.status;
    // Conversations wait for the next message; successful run finalization owns
    // the waiting state. They do not need an execution-task review assignment.
    if (isConversation(input.existing) && !input.reviewInteractionId) return null;
    if (input.existing.status === "in_review" || nextStatus !== "in_review") return null;
    if (input.actorType !== "agent" && !input.reviewInteractionId) return null;

    const interactions = await issueThreadInteractionService(db).listForIssue(
      input.existing.id,
    );
    const pendingInteractions = interactions.filter(
      (interaction) => interaction.status === "pending",
    );
    // Acceptance can commit just before its continuation wake is persisted.
    // The source run may still be finishing its original review handoff. The
    // resolved card from that exact run is evidence of the in-flight response;
    // an old card from an earlier run is not a new review path.
    const resolvedSourceResponse = input.actorType === "agent" && input.actorRunId
      ? interactions.find(interaction =>
          interaction.sourceRunId === input.actorRunId &&
          interaction.createdByAgentId === input.actorAgentId &&
          (!input.reviewInteractionId || interaction.id === input.reviewInteractionId) &&
          ["accepted", "answered", "rejected"].includes(interaction.status) &&
          (interaction.continuationPolicy === "wake_assignee" ||
            (interaction.continuationPolicy === "wake_assignee_on_accept" &&
              ["accepted", "answered"].includes(interaction.status))))
      : undefined;
    if (resolvedSourceResponse) return null;
    if (input.reviewInteractionId) {
      const designatedReviewConfirmation = pendingInteractions.find(
        (interaction) =>
          interaction.id === input.reviewInteractionId &&
          (interaction.kind === "request_confirmation" ||
            interaction.kind === "request_checkbox_confirmation") &&
          (input.actorType === "agent"
            ? interaction.createdByAgentId === input.actorAgentId &&
              interaction.sourceRunId === input.actorRunId
            : interaction.createdByUserId === input.actorId) &&
          !(
            interaction.kind === "request_confirmation" &&
            interaction.payload &&
            typeof interaction.payload === "object" &&
            (("toolAction" in interaction.payload &&
              interaction.payload.toolAction !== undefined) ||
              ("secretProposal" in interaction.payload &&
                interaction.payload.secretProposal !== undefined))
          ),
      );
      if (!designatedReviewConfirmation) {
        const creatorDescription =
          input.actorType === "agent" ? "this agent run" : "this user";
        throw unprocessable(
          `reviewInteractionId must identify a pending non-tool confirmation created by ${creatorDescription}`,
          {
            code: "invalid_review_interaction",
            reviewInteractionId: input.reviewInteractionId,
          },
        );
      }
      return designatedReviewConfirmation.id;
    }

    if (input.actorType !== "agent") return null;

    const nextAssigneeUserId =
      input.updateFields.assigneeUserId === undefined
        ? input.existing.assigneeUserId
        : input.updateFields.assigneeUserId;
    if (
      typeof nextAssigneeUserId === "string" &&
      nextAssigneeUserId.trim().length > 0
    )
      return null;

    const nextExecutionState =
      input.updateFields.executionState === undefined
        ? input.existing.executionState
        : input.updateFields.executionState;
    if (hasExecutionParticipant(nextExecutionState)) return null;

    const nextExecutionPolicy = input.updateFields.executionPolicy;
    if (
      hasScheduledMonitor({
        existingMonitorNextCheckAt: input.existing.monitorNextCheckAt ?? null,
        patchMonitorNextCheckAt: input.updateFields.monitorNextCheckAt,
        executionPolicy: nextExecutionPolicy,
      })
    )
      return null;

    if (pendingInteractions.length > 0) return null;
    if (await hasQueuedInteractionResponse(db, input.existing.companyId, input.existing.id, input.existing.assigneeAgentId)) return null;

    const approvals = await issueApprovalsSvc.listApprovalsForIssue(
      input.existing.id,
    );
    if (
      approvals.some((approval) =>
        ACTIVE_REVIEW_APPROVAL_STATUSES.has(String(approval.status)),
      )
    )
      return null;

    throw unprocessable(INVALID_AGENT_IN_REVIEW_DISPOSITION_MESSAGE, {
      code: "invalid_issue_disposition",
      missing: "review_path",
      validReviewPaths: [
        "pending_issue_thread_interaction",
        "linked_pending_approval",
        "human_assignee_user_id",
        "typed_execution_state_current_participant",
        "scheduled_issue_monitor",
      ],
    });
  }

  async function logExpiredRequestConfirmations(input: {
    issue: { id: string; companyId: string; identifier?: string | null };
    interactions: Array<{
      id: string;
      kind: string;
      status: string;
      result?: unknown;
    }>;
    actor: ReturnType<typeof getActorInfo>;
    source: string;
  }) {
    for (const interaction of input.interactions) {
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        agentId: input.actor.agentId,
        runId: input.actor.runId,
        agentApiKeyId: input.actor.agentApiKeyId,
        action: "issue.thread_interaction_expired",
        entityType: "issue",
        entityId: input.issue.id,
        details: {
          identifier: input.issue.identifier ?? null,
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          source: input.source,
          result: interaction.result ?? null,
        },
      });
    }
  }

  async function queueExpiredInteractionReviewPathRecovery(input: {
    issue: IssueRouteSnapshot;
    interactions: Array<{ id: string }>;
    actor: ReturnType<typeof getActorInfo>;
    source: string;
  }) {
    if (
      input.interactions.length === 0 ||
      input.issue.status !== "in_review" ||
      !input.issue.assigneeAgentId
    ) {
      return null;
    }

    const reviewAttention = await svc
      .listReviewAttention(input.issue.companyId, [input.issue])
      .then((attention) => attention.get(input.issue.id));
    if (!reviewAttention || reviewAttention.state !== "stalled") return null;

    const interactionIds = [
      ...new Set(input.interactions.map((interaction) => interaction.id)),
    ].sort();
    const consumedPathRef =
      interactionIds.length === 1
        ? interactionIds[0]!
        : `interactions:${interactionIds.join(",")}`;
    const decision = decideIssueReviewPathRecovery({
      issueId: input.issue.id,
      sourceRunId: input.actor.runId,
      assigneeAgentId: input.issue.assigneeAgentId,
      contextSnapshot: {
        source: input.source,
        reviewPathConsumedRef: consumedPathRef,
      },
      reviewAttention,
      existingWake: false,
    });
    if (decision.kind !== "enqueue") return null;

    const recoveryRun = await heartbeat
      .wakeup(input.issue.assigneeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
        idempotencyKey: decision.idempotencyKey,
        payload: decision.payload,
        contextSnapshot: decision.contextSnapshot,
        requestedByActorType: input.actor.actorType,
        requestedByActorId: input.actor.actorId,
      })
      .catch((error: unknown) => {
        if (isReviewPathRecoveryIdempotencyConflict(error)) return null;
        throw error;
      });
    if (!recoveryRun) return null;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "issue_route",
      agentId: input.issue.assigneeAgentId,
      runId: input.actor.runId,
      action: "issue.review_path_recovery_queued",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        source: input.source,
        recoveryRunId: recoveryRun.id,
        consumedPathRef,
        recoveryAttempt: 1,
        maxRecoveryAttempts: 1,
      },
    });
    return recoveryRun;
  }

  function parseDateQuery(value: unknown, field: string) {
    if (typeof value !== "string" || value.trim().length === 0)
      return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new HttpError(400, `Invalid ${field} query value`);
    }
    return parsed;
  }

  async function runSingleFileUpload(
    req: Request,
    res: Response,
    uploadDir: string,
    spoolLease: RecordUploadSpoolLease,
    maxBytesForFile: (file: Express.Multer.File) => number,
    maxFileSizeLimit: number,
  ) {
    const upload = multer({
      storage: createSpoolStorage(uploadDir, spoolLease, { maxBytesForFile }),
      // Curl and browser FormData send unlabelled filenames as UTF-8.
      defParamCharset: "utf8",
      limits: { fileSize: maxFileSizeLimit, files: 1 },
    });
    await new Promise<void>((resolve, reject) => {
      upload.single("file")(req, res, (err: unknown) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async function assertCanManageIssueApprovalLinks(
    req: Request,
    res: Response,
    companyId: string,
  ) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "board") return true;
    if (!req.actor.agentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    const actorAgent = await agentsSvc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.companyId !== companyId) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    if (
      actorAgent.role === "ceo" ||
      Boolean(actorAgent.permissions?.canCreateAgents)
    )
      return true;
    res.status(403).json({ error: "Missing permission to link approvals" });
    return false;
  }

  function actorCanAccessCompany(req: Request, companyId: string) {
    if (req.actor.type === "none") return false;
    if (req.actor.type === "agent") return req.actor.companyId === companyId;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)
      return true;
    return (req.actor.companyIds ?? []).includes(companyId);
  }

  type TaskAssignmentAuthorizationScope = {
    issueId?: string | null;
    projectId?: string | null;
    parentIssueId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
  };

  async function resolveAssignmentProjectId(input: {
    companyId: string;
    projectId: string | null | undefined;
    parentIssueId?: string | null;
  }) {
    if (input.projectId !== undefined) return input.projectId;
    if (!input.parentIssueId) return null;
    const parent = await svc.getById(input.parentIssueId);
    if (!parent || parent.companyId !== input.companyId) return null;
    return parent.projectId ?? null;
  }

  async function resolveCreateAssignmentProjectId(input: {
    companyId: string;
    projectId?: string | null;
    parentId?: string | null;
    inheritExecutionWorkspaceFromIssueId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
    executionWorkspacePreference?: string | null;
    executionWorkspaceSettings?: unknown;
  }) {
    if (input.projectId) return input.projectId;
    const sourceId = input.inheritExecutionWorkspaceFromIssueId ?? input.parentId;
    const source = sourceId ? await svc.getById(sourceId) : null;
    if (sourceId && (!source || source.companyId !== input.companyId)) throw notFound("Workspace inheritance issue not found");
    return source?.projectId ?? null;
  }

  async function assertCanAssignTasks(
    req: Request,
    companyId: string,
    assignmentScope?: TaskAssignmentAuthorizationScope,
  ) {
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId,
        issueId: assignmentScope?.issueId ?? null,
        projectId: assignmentScope?.projectId ?? null,
        parentIssueId: assignmentScope?.parentIssueId ?? null,
        assigneeAgentId: assignmentScope?.assigneeAgentId ?? null,
        assigneeUserId: assignmentScope?.assigneeUserId ?? null,
      },
      scope: assignmentScope ?? null,
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function assertCanReuseCreatedIssue(req: Request, issue: typeof issueRows.$inferSelect) {
    if (req.actor.type !== "agent") return;
    if (isDirectMcpAgent(req)) {
      assertDirectMcpAgentOrdinaryIssue(req, issue);
      const decision = await decideIssueAccess(req, issue, "issue:read");
      if (!decision.allowed) throw notFound("Issue not found");
    }
    await assertCanAssignTasks(req, issue.companyId, {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    });
  }

  function isTaskBridgeKeyActor(req: Request) {
    return (
      req.actor.type === "agent" &&
      req.actor.source === "agent_key" &&
      req.actor.keyScope?.kind === "task_bridge"
    );
  }

  function isSkillTestScopedActor(req: Request) {
    return (
      req.actor.type === "agent" && req.actor.keyScope?.kind === "skill_test"
    );
  }

  function taskBridgeOriginForActor(req: Request) {
    return isTaskBridgeKeyActor(req) && req.actor.keyId
      ? { originKind: "task_bridge", originId: req.actor.keyId }
      : null;
  }

  async function assertTaskBridgeCreateAllowed(
    req: Request,
    companyId: string,
    assignmentScope: TaskAssignmentAuthorizationScope,
  ) {
    if (!isTaskBridgeKeyActor(req)) return;
    await assertCanAssignTasks(req, companyId, assignmentScope);
  }

  async function decideIssueAccess(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      status: string;
      originKind?: string | null;
      originId?: string | null;
      responsibleUserId?: string | null;
    },
    action: "issue:comment" | "issue:read" | "issue:mutate",
    issueAccess = access,
  ) {
    return issueAccess.decide({
      actor: req.actor,
      action,
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        originKind: issue.originKind,
        originId: issue.originId,
        responsibleUserId: issue.responsibleUserId,
        status: issue.status,
      },
      scope: {
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
      },
    });
  }

  async function assertIssueReadAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof decideIssueAccess>[1] & { identifier?: string | null },
    options: { finalForAgents?: boolean } = {},
  ) {
    const decision = await decideIssueAccess(req, issue, "issue:read");
    if (decision.allowed) return true;
    // Must match the missing-task body on the same route, or the 404 would
    // reveal that a private task exists.
    res.status(404).json(options.finalForAgents ? issueNotFoundBody(req) : { error: "Issue not found" });
    return false;
  }

  async function loadReferencedAttachmentsForRequest(
    req: Request | undefined,
    companyId: string,
    comments: ReadonlyArray<{ id: string; body: string }>,
    authorizedIssueIds: ReadonlySet<string>,
  ) {
    return loadReferencedAttachmentsForComments(db, companyId, comments, {
      authorizedIssueIds,
      filterReadableIssues: async (owningIssues) => {
        if (!req || owningIssues.length === 0) return new Set<string>();
        const decisions = await access.decideReads(
          req.actor,
          owningIssues.map((issue) => ({
            type: "issue" as const,
            companyId: issue.companyId,
            issueId: issue.id,
            projectId: issue.projectId,
            parentIssueId: issue.parentId,
            assigneeAgentId: issue.assigneeAgentId,
            assigneeUserId: issue.assigneeUserId,
            originKind: issue.originKind,
            originId: issue.originId,
            responsibleUserId: issue.responsibleUserId,
            status: issue.status,
          })),
        );
        const allowed = new Set<string>();
        for (let i = 0; i < owningIssues.length; i += 1) {
          if (decisions[i]?.allowed) allowed.add(owningIssues[i]!.id);
        }
        return allowed;
      },
      filterReadableAssets: async (candidateAssets) => {
        if (!req || candidateAssets.length === 0) return new Set<string>();
        return filterActorReadableAssetIds(db, req.actor, companyId, candidateAssets);
      },
    });
  }

  /**
   * Map an authorization denial onto the issue-write copy contract (plan §6).
   *
   * The two responsible-user ceiling codes are the most specific signal, so they
   * win. Actor-class walls (low-trust, skill-test, task-bridge scopes) stay shut
   * by design and get their own copy. Everything else reaching a write channel is
   * a visibility denial, because the default-open rule puts `issue:read` structurally
   * upstream of every standard-trust write.
   */
  function issueWriteDenialCodeForDecision(
    decision: Awaited<ReturnType<typeof decideIssueAccess>>,
  ): IssueWriteDenialCode {
    if (decision.interactionDenial) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    if (decision.code === "RESPONSIBLE_USER_UNAUTHORIZED" || decision.code === "RESPONSIBLE_USER_UNAVAILABLE")
      return issueWriteDenialCodeForResponsibleUserDenial(decision.code);
    if (
      decision.reason === "deny_low_trust_boundary" ||
      decision.reason === "deny_policy_restricted"
    ) {
      return "issue_write_actor_class_excluded";
    }
    return "issue_write_not_visible";
  }

  /**
   * Best-effort display names for denial copy. Denials are rare, so one extra
   * query buys an error that names who can act instead of printing raw uuids.
   * Any failure degrades to the copy contract's generic nouns.
   */
  async function issueWriteDenialLabels(
    req: Request,
    issue: { identifier?: string | null; assigneeAgentId: string | null },
  ): Promise<IssueWriteDenialContext> {
    const actorAgentId =
      req.actor.type === "agent" ? (req.actor.agentId ?? null) : null;
    const ids = [actorAgentId, issue.assigneeAgentId].filter(
      (id): id is string => Boolean(id),
    );
    const nameById = new Map<string, string>();
    if (ids.length > 0) {
      try {
        const rows = await db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(inArray(agents.id, ids));
        for (const row of rows) if (row.name) nameById.set(row.id, row.name);
      } catch (err) {
        logger.warn(
          { err },
          "failed to resolve agent names for issue write denial copy",
        );
      }
    }
    return {
      actorLabel: actorAgentId ? (nameById.get(actorAgentId) ?? null) : null,
      assigneeLabel: issue.assigneeAgentId
        ? (nameById.get(issue.assigneeAgentId) ?? null)
        : null,
      issueIdentifier: issue.identifier ?? null,
      responsibleUserName: null,
    };
  }

  /** Respond to a denied issue write with copy that names boundary, who, and path. */
  async function denyIssueWrite(
    req: Request,
    res: Response,
    issue: { identifier?: string | null; assigneeAgentId: string | null },
    code: IssueWriteDenialCode,
    extraDetails: Record<string, unknown> = {},
  ) {
    const labels = await issueWriteDenialLabels(req, issue);
    const { status, body } = issueWriteDenialResponse(code, labels);
    res.status(status).json({
      error: body.error,
      details: { ...body.details, ...extraDetails },
    });
    return false as const;
  }

  async function canActorReadProject(req: Request, project: { id: string; companyId: string }) {
    return access.decide({
      actor: req.actor,
      action: "project:read",
      resource: { type: "project", companyId: project.companyId, projectId: project.id },
    }).then((decision) => decision.allowed);
  }

  async function visibleIssueProject<T extends { id: string; companyId: string }>(
    req: Request,
    project: T | null,
  ): Promise<T | null> {
    if (!project) return null;
    return (await canActorReadProject(req, project)) ? project : null;
  }

  async function canActorManageIssuePrivacy(
    req: Request,
    issue: { companyId: string; responsibleUserId: string | null; createdByUserId: string | null; assigneeUserId: string | null },
  ): Promise<boolean> {
    if (req.actor.type !== "board" || !req.actor.userId) return false;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return true;
    const instanceAdmin = req.actor.source !== "cloud_tenant"
      && !req.actor.ignoreInstanceAdmin
      && req.actor.isInstanceAdmin !== false
      ? await db
          .select({ id: instanceUserRoles.id })
          .from(instanceUserRoles)
          .where(and(
            eq(instanceUserRoles.userId, req.actor.userId),
            eq(instanceUserRoles.role, "instance_admin"),
          ))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : null;
    if (instanceAdmin) return true;
    if (
      issue.responsibleUserId === req.actor.userId
      || issue.createdByUserId === req.actor.userId
      || issue.assigneeUserId === req.actor.userId
    ) return true;
    const membership = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, issue.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, req.actor.userId),
        eq(companyMemberships.status, "active"),
      ))
      .then((rows) => rows[0] ?? null);
    return Boolean(membership && (membership.role === "owner" || membership.role === "admin"));
  }

  async function canActorReadAndManageIssuePrivacy(
    req: Request,
    issue: Parameters<typeof decideIssueAccess>[1] & {
      responsibleUserId: string | null;
      createdByUserId: string | null;
      assigneeUserId: string | null;
    },
  ): Promise<boolean> {
    const decision = await decideIssueAccess(req, issue, "issue:read");
    if (!decision.allowed) return false;
    return canActorManageIssuePrivacy(req, issue);
  }

  /**
   * Batched readability + privacy-management filter: resolves caller's admin/owner
   * role once and calls `filterIssuesForActor` once instead of N per-task checks.
   */
  async function batchFilterReadableAndManageableIssues<
    T extends Parameters<typeof decideIssueAccess>[1] & {
      responsibleUserId: string | null;
      createdByUserId: string | null;
      assigneeUserId: string | null;
    },
  >(req: Request, companyId: string, candidates: T[]): Promise<T[]> {
    if (candidates.length === 0) return [];
    if (req.actor.type !== "board" || !req.actor.userId) return [];
    const userId = req.actor.userId;
    const readable = await filterIssuesForActor(req, candidates);
    if (readable.length === 0) return [];

    let isAdminOrOwner =
      req.actor.source === "local_implicit" ||
      (!req.actor.ignoreInstanceAdmin && Boolean(req.actor.isInstanceAdmin));
    if (
      !isAdminOrOwner &&
      req.actor.source !== "cloud_tenant" &&
      !req.actor.ignoreInstanceAdmin &&
      req.actor.isInstanceAdmin !== false
    ) {
      const instanceAdmin = await db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(
          and(
            eq(instanceUserRoles.userId, userId),
            eq(instanceUserRoles.role, "instance_admin"),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (instanceAdmin) isAdminOrOwner = true;
    }
    if (!isAdminOrOwner) {
      const membership = await db
        .select({ role: companyMemberships.membershipRole })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, userId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (membership && (membership.role === "owner" || membership.role === "admin")) {
        isAdminOrOwner = true;
      }
    }
    if (isAdminOrOwner) return readable;
    return readable.filter(
      (item) =>
        item.responsibleUserId === userId ||
        item.createdByUserId === userId ||
        item.assigneeUserId === userId,
    );
  }

  /**
   * Computes which manageable private descendants can actually be published when
   * `rootIssueId` becomes open: excludes any descendant in a non-personal private
   * project, a private channel, or beneath a blocked/unmanageable private parent.
   */
  async function computePublishableDescendants<
    T extends {
      id: string;
      projectId: string | null;
      channelId: string | null;
      privacyParentIssueId: string | null;
      parentId: string | null;
    },
  >(dbOrTx: Pick<Db, "select">, companyId: string, rootIssueId: string, manageableDescendants: T[]) {
    if (manageableDescendants.length === 0) {
      return {
        publishable: [] as T[],
        publishableIds: new Set<string>(),
        projectById: new Map<string, { id: string; visibility: string; personalOwnerUserId: string | null }>(),
      };
    }
    const descProjectIds = [...new Set(manageableDescendants.flatMap((d) => (d.projectId ? [d.projectId] : [])))];
    const descChannelIds = [...new Set(manageableDescendants.flatMap((d) => (d.channelId ? [d.channelId] : [])))];
    const [descProjects, descChannels] = await Promise.all([
      descProjectIds.length > 0
        ? dbOrTx.select({ id: projects.id, visibility: projects.visibility, personalOwnerUserId: projects.personalOwnerUserId })
            .from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, descProjectIds)))
        : Promise.resolve([]),
      descChannelIds.length > 0
        ? dbOrTx.select({ id: channels.id, visibility: channels.visibility })
            .from(channels).where(and(eq(channels.companyId, companyId), inArray(channels.id, descChannelIds)))
        : Promise.resolve([]),
    ]);
    const projectById = new Map(descProjects.map((p) => [p.id, p]));
    const privateChannelIds = new Set(descChannels.filter((c) => c.visibility === "private").map((c) => c.id));
    const eligibleById = new Map(
      manageableDescendants
        .filter((d) => {
          const proj = d.projectId ? projectById.get(d.projectId) : null;
          if (proj?.visibility === "private" && !proj.personalOwnerUserId) return false;
          if (d.channelId && privateChannelIds.has(d.channelId)) return false;
          return true;
        })
        .map((d) => [d.id, d]),
    );
    const publishedIds = new Set<string>([rootIssueId]);
    let progress = true;
    while (progress) {
      progress = false;
      for (const [descId, desc] of eligibleById.entries()) {
        if (publishedIds.has(descId)) continue;
        const parentRef = desc.privacyParentIssueId ?? desc.parentId;
        if (!parentRef || publishedIds.has(parentRef)) {
          publishedIds.add(descId);
          progress = true;
        }
      }
    }
    publishedIds.delete(rootIssueId);
    const publishable = [...publishedIds].map((descId) => eligibleById.get(descId)!);
    return { publishable, publishableIds: publishedIds, projectById };
  }

  async function assertCanManageIssuePrivacy(
    req: Request,
    res: Response,
    issue: { companyId: string; responsibleUserId: string | null; createdByUserId: string | null; assigneeUserId: string | null },
  ) {
    if (await canActorManageIssuePrivacy(req, issue)) return true;
    res.status(403).json({ error: "Only a responsible user, issue owner, or administrator can manage issue privacy" });
    return false;
  }

  async function resolveManagedIssueForPrivacy(
    req: Request,
    res: Response,
    issue: Parameters<typeof decideIssueAccess>[1] & {
      privacyRootIssueId: string | null;
      responsibleUserId: string | null;
      createdByUserId: string | null;
    },
  ) {
    if (!(await assertIssueReadAllowed(req, res, issue))) return null;
    if (!(await assertCanManageIssuePrivacy(req, res, issue))) return null;
    // Management is scoped to this exact task; an ancestor privacy root is
    // inheritance provenance, never authority to mutate its grants.
    return issue;
  }

  function subjectInitials(displayName: string | null) {
    if (!displayName) return null;
    const parts = displayName.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    return parts.slice(0, 2).map((part) => part[0]!.toUpperCase()).join("");
  }

  function issueGrantAgentVisibility(permissions: unknown): "discoverable" | "private" | null {
    if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return null;
    const authorizationPolicy = (permissions as Record<string, unknown>).authorizationPolicy;
    if (!authorizationPolicy || typeof authorizationPolicy !== "object" || Array.isArray(authorizationPolicy)) return null;
    const agentVisibility = (authorizationPolicy as Record<string, unknown>).agentVisibility;
    if (!agentVisibility || typeof agentVisibility !== "object" || Array.isArray(agentVisibility)) return null;
    const mode = (agentVisibility as Record<string, unknown>).mode;
    return mode === "private" || mode === "discoverable" ? mode : null;
  }

  async function ensureActiveIssueAccessGrant(
    dbOrTx: any,
    input: {
      issueId: string;
      subjectType: "user" | "agent" | "team";
      subjectId: string;
      source: "explicit" | "assignment" | "project" | "team";
      grantedByUserId: string | null;
      grantedByAgentId: string | null;
    },
  ) {
    // No partial unique constraint is required for rollout compatibility. The
    // transaction-scoped lock serializes the active-row check for this tuple,
    // including the first insert where SELECT FOR UPDATE cannot lock a row.
    const lockKey = `issue-access-grant:${input.issueId}:${input.subjectType}:${input.subjectId}`;
    await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const active = await dbOrTx
      .select()
      .from(issueAccessGrants)
      .where(and(
        eq(issueAccessGrants.issueId, input.issueId),
        eq(issueAccessGrants.subjectType, input.subjectType),
        eq(issueAccessGrants.subjectId, input.subjectId),
        isNull(issueAccessGrants.revokedAt),
      ))
      .orderBy(desc(issueAccessGrants.createdAt), desc(issueAccessGrants.id))
      .limit(1)
      .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0] ?? null);
    if (active) return { grant: active, created: false as const };

    const grant = await dbOrTx
      .insert(issueAccessGrants)
      .values(input)
      .returning()
      .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0]!);
    return { grant, created: true as const };
  }

  async function enrichIssueAccessGrants(
    companyId: string,
    grants: Array<typeof issueAccessGrants.$inferSelect>,
  ) {
    const agentIds = [...new Set(grants.filter((grant) => grant.subjectType === "agent").map((grant) => grant.subjectId))];
    const userIds = [...new Set(grants.filter((grant) => grant.subjectType === "user").map((grant) => grant.subjectId))];
    const teamIds = [...new Set(grants.filter((grant) => grant.subjectType === "team").map((grant) => grant.subjectId))];
    const [agentRows, userRows, teamRows] = await Promise.all([
      agentIds.length === 0
        ? Promise.resolve([])
        : db.select({
            id: agents.id,
            name: agents.name,
            permissions: agents.permissions,
          }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds))),
      userIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: authUsers.id, name: authUsers.name, image: authUsers.image })
            .from(authUsers)
            .where(inArray(authUsers.id, userIds)),
      teamIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: teams.id, name: teams.name })
            .from(teams)
            .where(and(eq(teams.companyId, companyId), inArray(teams.id, teamIds))),
    ]);
    const agentsById = new Map(agentRows.map((agent) => [agent.id, agent]));
    const usersById = new Map(userRows.map((user) => [user.id, user]));
    const teamsById = new Map(teamRows.map((team) => [team.id, team]));

    return grants.map((grant) => {
      const agent = grant.subjectType === "agent" ? agentsById.get(grant.subjectId) : null;
      const user = grant.subjectType === "user" ? usersById.get(grant.subjectId) : null;
      const team = grant.subjectType === "team" ? teamsById.get(grant.subjectId) : null;
      const subjectDisplayName = agent?.name ?? user?.name ?? team?.name ?? null;
      return {
        ...grant,
        subjectDisplayName,
        subjectAvatarUrl: user?.image ?? null,
        subjectInitials: subjectInitials(subjectDisplayName),
        agentVisibility: agent ? issueGrantAgentVisibility(agent.permissions) : null,
      };
    });
  }

  async function assertIssueGrantSubjectExists(
    companyId: string,
    subjectType: "user" | "agent" | "team",
    subjectId: string,
  ) {
    if (subjectType === "agent") {
      const agent = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, subjectId)))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!agent) throw unprocessable("Grant subject must be an agent in the issue company");
      return;
    }
    if (subjectType === "team") {
      const team = await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, subjectId), isNull(teams.archivedAt)))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!team) throw unprocessable("Grant subject must be an active team in the issue company");
      return;
    }
    const member = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, subjectId),
        eq(companyMemberships.status, "active"),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!member) throw unprocessable("Grant subject must be an active user in the issue company");
  }

  type IssueEdgeReference = IssueRelationIssueSummary | IssueLockedStub;

  async function readableIssueIds(req: Request, companyId: string, ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return new Set<string>();
    const decisions = await access.decideReads(
      req.actor,
      uniqueIds.map((issueId) => ({
        type: "issue" as const,
        companyId,
        issueId,
      })),
      { requireExistingIssues: true },
    );
    const allowed = new Set<string>();
    for (let index = 0; index < uniqueIds.length; index += 1) {
      if (decisions[index]?.allowed) allowed.add(uniqueIds[index]!);
    }
    return allowed;
  }

  function lockedIssueStub(issue: Pick<IssueRelationIssueSummary, "id" | "identifier">): IssueLockedStub {
    return { id: issue.id, identifier: issue.identifier, locked: true };
  }

  async function redactIssueRelationEdges(
    req: Request,
    companyId: string,
    relations: { blockedBy: IssueRelationIssueSummary[]; blocks: IssueRelationIssueSummary[] },
  ): Promise<{ blockedBy: IssueEdgeReference[]; blocks: IssueEdgeReference[] }> {
    const all = [...relations.blockedBy, ...relations.blocks];
    const edgeIds = new Set<string>();
    const pending = [...all];
    while (pending.length > 0) {
      const issue = pending.pop()!;
      if (edgeIds.has(issue.id)) continue;
      edgeIds.add(issue.id);
      pending.push(...(issue.terminalBlockers ?? []));
    }
    const readableIds = await readableIssueIds(req, companyId, [...edgeIds]);
    const redact = (
    issue: IssueRelationIssueSummary,
    ancestors = new Set<string>(),
  ): IssueRelationIssueSummary | IssueLockedStub => {
      if (!readableIds.has(issue.id)) return lockedIssueStub(issue);
      const { terminalBlockers, ...visibleFields } = issue;
      if (ancestors.has(issue.id)) return visibleFields as IssueRelationIssueSummary;
      const nextAncestors = new Set(ancestors).add(issue.id);
      return {
        ...visibleFields,
        ...(terminalBlockers
          ? { terminalBlockers: terminalBlockers.map((child) => redact(child, nextAncestors)) as IssueRelationIssueSummary[] }
          : {}),
      };
    };
    return {
      blockedBy: relations.blockedBy.map((issue) => redact(issue)),
      blocks: relations.blocks.map((issue) => redact(issue)),
    };
  }

  async function redactIssueReferenceEdges<T extends {
    outbound: Array<{ issue: IssueRelationIssueSummary }>;
    inbound: Array<{ issue: IssueRelationIssueSummary }>;
  }>(req: Request, companyId: string, summary: T) {
    const items = [...summary.outbound, ...summary.inbound];
    const readableIds = await readableIssueIds(req, companyId, items.map((item) => item.issue.id));
    const redactItems = <I extends { issue: IssueRelationIssueSummary }>(rows: I[]) => rows.map((item) => ({
      ...item,
      issue: readableIds.has(item.issue.id) ? item.issue : lockedIssueStub(item.issue),
    }));
    return {
      outbound: redactItems(summary.outbound),
      inbound: redactItems(summary.inbound),
    };
  }

  async function redactIssueRelationEdgesOnRows<T extends {
    id: string;
    blockedBy?: IssueRelationIssueSummary[];
    blocks?: IssueRelationIssueSummary[];
  }>(req: Request, companyId: string, rows: T[]): Promise<T[]> {
    const knownReadableIds = new Set(rows.map((row) => row.id));
    return redactIssueRelationEdgesRows(rows, async (edgeIds) => {
      const unknownEdgeIds = edgeIds.filter((id) => !knownReadableIds.has(id));
      if (unknownEdgeIds.length === 0) return knownReadableIds;
      const resolved = await readableIssueIds(req, companyId, unknownEdgeIds);
      for (const id of knownReadableIds) resolved.add(id);
      return resolved;
    });
  }

  async function assertIssueWriteInfluenceAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof decideIssueAccess>[1],
  ) {
    if (req.actor.type !== "agent") return true;
    // Watchdog child creation keeps its dedicated subtree/revalidation grant;
    // assertTaskWatchdogCreateIssueAllowed performs that check immediately
    // after this generic collaboration gate at both create call sites.
    if ((await resolveTaskWatchdogMutationScope(db, req.actor)).kind !== "none")
      return true;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (decision.allowed) return true;
    return denyIssueWrite(
      req,
      res,
      issue,
      issueWriteDenialCodeForDecision(decision),
    );
  }

  async function assertAgentIssueCommentAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      status: string;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      /** Used only to name the task in denial copy (plan §6). */
      identifier?: string | null;
    },
  ) {
    if (!(await assertIssueReadAllowed(req, res, issue))) return false;
    if (req.actor.type !== "agent") return true;
    await assertLowTrustTaskWriteAllowed(db, issue.companyId, issue, req.actor);
    await assertAgentInteraction(db, { companyId: issue.companyId, actorAgentId: req.actor.agentId,
      operation: "comment", issueId: issue.id,
      texts: [
        typeof req.body?.body === "string" ? req.body.body : "",
        typeof req.body?.comment === "string" ? req.body.comment : "",
        typeof req.body?.summary === "string" ? req.body.summary : "",
      ] });
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    const watchdogScope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (watchdogScope.kind !== "none") {
      const scopeResult = await taskWatchdogScopeAllowsIssueMutation(
        db,
        watchdogScope,
        issue,
      );
      if (scopeResult.kind === "invalid") {
        res.status(403).json({
          error: scopeResult.detail,
          details: {
            issueId: issue.id,
            securityPrinciples: [
              "Least Privilege",
              "Complete Mediation",
              "Fail Securely",
            ],
          },
        });
        return false;
      }
      return assertFreshTaskWatchdogSourceMutation(res, watchdogScope, issue);
    }
    const boundaryDecision = await decideIssueAccess(
      req,
      issue,
      "issue:comment",
    );
    if (!boundaryDecision.allowed) {
      return denyIssueWrite(
        req,
        res,
        issue,
        issueWriteDenialCodeForDecision(boundaryDecision),
      );
    }
    return boundaryDecision;
  }

  function isIssueMentionGrantDecision(
    decision: true | Awaited<ReturnType<typeof decideIssueAccess>>,
  ) {
    return decision !== true && decision.reason === "allow_issue_mention_grant";
  }

  function isDirectParentReportDecision(
    decision: true | Awaited<ReturnType<typeof decideIssueAccess>>,
  ) {
    return (
      decision !== true && decision.reason === "allow_direct_parent_report"
    );
  }

  function isDefaultOpenIssueWriteDecision(
    decision: true | Awaited<ReturnType<typeof decideIssueAccess>>,
  ) {
    return decision !== true && decision.reason === "allow_visible_issue_write";
  }

  /**
   * Keeps the tasks the actor may read. One batched authorization read decides
   * all of them, so the number of statements does not grow with the number of
   * tasks.
   */
  async function filterIssuesForActor<
    T extends Parameters<typeof decideIssueAccess>[1],
  >(req: Request, rows: T[]) {
    const decisions = await access.decideReads(req.actor, rows.map((issue) => ({
      type: "issue" as const,
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      status: issue.status,
    })));
    return rows.filter((_, index) => decisions[index]?.allowed);
  }

  async function actorCanReadCompanyScope(req: Request, companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    return decision.allowed;
  }

  function requireAgentRunId(req: Request, res: Response) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (runId) return runId;
    res.status(401).json({ error: "Agent run id required" });
    return null;
  }

  async function hasActiveCheckoutManagementOverride(
    actorAgentId: string,
    companyId: string,
    assigneeAgentId: string,
    checkoutAccess = access,
  ) {
    const decision = await checkoutAccess.decide({
      actor: { type: "agent", agentId: actorAgentId, companyId },
      action: "tasks:manage_active_checkouts",
      resource: { type: "issue", companyId, assigneeAgentId },
    });
    return decision.allowed;
  }

  async function assertAgentIssueMutationAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      status: string;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      reviewPolicy?: IssueReviewPolicy | null;
      /** Used only to name the task in denial copy (plan §6). */
      identifier?: string | null;
    },
    options: { allowVisibleIssueWrite?: boolean; allowIdleMcpStatusChange?: boolean } = {},
  ) {
    if (!(await assertIssueReadAllowed(req, res, issue))) return false;
    if (req.actor.type !== "agent") return true;
    await assertLowTrustTaskWriteAllowed(db, issue.companyId, issue, req.actor);
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    if (req.actor.source === "agent_jwt" && req.actor.runId &&
        issue.assigneeAgentId === null && issue.assigneeUserId) {
      const run = await heartbeat.getRun(req.actor.runId);
      if (run?.agentId === actorAgentId) assertHandedOffRunTaskOwnership(run, issue);
    }
    // Task-watchdog runs receive a scoped *grant* to mutate issues inside the
    // watched subtree. This must be evaluated before the base assignee-ownership
    // boundary below: that boundary denies an agent mutating an issue owned by a
    // different agent, which is exactly the watchdog's primary job
    // (`doc/TASK-WATCHDOG.md`, "Authority contract" — comment, transition, reassign within the
    // watched subtree). The watchdog scope can only widen access to the watched
    // subtree; downstream status-transition, assignment, recovery, and budget
    // guards in the route handlers still apply.
    const watchdogScope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (watchdogScope.kind !== "none") {
      const scopeResult = await taskWatchdogScopeAllowsIssueMutation(
        db,
        watchdogScope,
        issue,
      );
      if (scopeResult.kind === "invalid") {
        res.status(403).json({
          error: scopeResult.detail,
          details: {
            issueId: issue.id,
            securityPrinciples: [
              "Least Privilege",
              "Complete Mediation",
              "Fail Securely",
            ],
          },
        });
        return false;
      }
      return assertFreshTaskWatchdogSourceMutation(res, watchdogScope, issue);
    }
    const boundaryDecision = await decideIssueAccess(
      req,
      issue,
      "issue:mutate",
    );
    if (!boundaryDecision.allowed) {
      return denyIssueWrite(
        req,
        res,
        issue,
        issueWriteDenialCodeForDecision(boundaryDecision),
      );
    }
    if (issue.assigneeAgentId === null) {
      return boundaryDecision;
    }
    if (issue.assigneeAgentId !== actorAgentId) {
      if (
        await hasActiveCheckoutManagementOverride(
          actorAgentId,
          issue.companyId,
          issue.assigneeAgentId,
        )
      ) {
        return boundaryDecision;
      }
      if (issue.status === "in_progress") {
        // Run/checkout ownership stays assignee-scoped even though writes are
        // open, so this lock clears on its own — the copy routes to comments.
        return denyIssueWrite(
          req,
          res,
          issue,
          "issue_write_assignee_run_lock",
          {
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            actorAgentId,
          },
        );
      }
      // Past the run lock the issue is idle, so only channels that have not
      // adopted the default-open rule still refuse another agent's issue.
      if (!options.allowVisibleIssueWrite) {
        res.status(403).json({
          error: "Agent cannot mutate another agent's issue",
          details: {
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            actorAgentId,
            status: issue.status,
            securityPrinciples: [
              "Least Privilege",
              "Complete Mediation",
              "Fail Securely",
            ],
          },
        });
        return false;
      }
      return boundaryDecision;
    }
    if (issue.status !== "in_progress" || options.allowIdleMcpStatusChange) {
      return boundaryDecision;
    }
    const runId = requireAgentRunId(req, res);
    if (!runId) return false;
    const ownership = await svc.assertCheckoutOwner(
      issue.id,
      actorAgentId,
      runId,
    );
    if (ownership.adoptedFromRunId) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.checkout_lock_adopted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          previousCheckoutRunId: ownership.adoptedFromRunId,
          checkoutRunId: runId,
          reason: "stale_checkout_run",
        },
      });
    }
    return boundaryDecision;
  }

  async function assertFreshTaskWatchdogSourceMutation(
    res: Response,
    scope: Awaited<ReturnType<typeof resolveTaskWatchdogMutationScope>>,
    issue: { id: string },
  ) {
    if (scope.kind !== "watchdog") return true;
    if (scope.watchdogIssueId && issue.id === scope.watchdogIssueId)
      return true;

    const revalidated = await taskWatchdogsSvc.revalidateMutationScope(scope);
    if (revalidated.allowed) return true;
    res.status(409).json({
      error: revalidated.reason,
      details: {
        watchedIssueId: scope.watchedIssueId,
        watchdogId: scope.watchdogId,
        runStopFingerprint: scope.stopFingerprint,
        currentState: revalidated.classification?.state ?? null,
        currentStopFingerprint:
          revalidated.classification &&
          "stopFingerprint" in revalidated.classification
            ? revalidated.classification.stopFingerprint
            : null,
      },
    });
    return false;
  }

  async function rejectTaskWatchdogConfigMutation(req: Request, res: Response) {
    if (req.actor.type !== "agent") return false;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind !== "watchdog") return false;
    res.status(403).json({
      error: "Task-watchdog runs cannot change watchdog configuration.",
      details: {
        watchedIssueId: scope.watchedIssueId,
        watchdogId: scope.watchdogId,
        securityPrinciples: [
          "Least Privilege",
          "Complete Mediation",
          "Fail Securely",
        ],
      },
    });
    return true;
  }

  async function assertTaskWatchdogIssueMutationAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      parentId?: string | null;
    },
    opts: { allowWatchdogIssue?: boolean } = {},
  ) {
    if (req.actor.type !== "agent") return true;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") return true;
    const result = await taskWatchdogScopeAllowsIssueMutation(
      db,
      scope,
      issue,
      opts,
    );
    if (result.kind !== "invalid")
      return assertFreshTaskWatchdogSourceMutation(res, scope, issue);
    res.status(403).json({
      error: result.detail,
      details: {
        issueId: issue.id,
        securityPrinciples: [
          "Least Privilege",
          "Complete Mediation",
          "Fail Securely",
        ],
      },
    });
    return false;
  }

  /** The addressee's display name, so a denial relayed in chat can name who resolves the card. */
  async function addresseeDisplayName(userId: string) {
    try {
      const [row] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, userId)).limit(1);
      return typeof row?.name === "string" && row.name.trim() ? row.name.trim() : null;
    } catch {
      return null;
    }
  }

  function denyIssueThreadInteractionResolution(
    res: Response,
    input: {
      status: number;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    },
  ) {
    res.status(input.status).json({
      error: input.message,
      code: input.code,
      details: { code: input.code, ...(input.details ?? {}) },
    });
    return false as const;
  }

  async function assertAgentInteractionRunAttribution(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
    },
  ) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (!req.actor.agentId || !runId) {
      return denyIssueThreadInteractionResolution(res, {
        status: 422,
        code: "interaction_run_attribution_required",
        message:
          "A valid authenticated agent run is required to resolve this issue-thread interaction",
      });
    }

    const run = await db
      .select({
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        responsibleUserId: heartbeatRuns.responsibleUserId,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, issue.companyId),
          eq(heartbeatRuns.agentId, req.actor.agentId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const actorResponsibleUserId = req.actor.onBehalfOfUserId?.trim() || null;
    if (
      !run ||
      run.companyId !== issue.companyId ||
      run.agentId !== req.actor.agentId ||
      (actorResponsibleUserId !== null &&
        run.responsibleUserId !== undefined &&
        run.responsibleUserId !== actorResponsibleUserId)
    ) {
      return denyIssueThreadInteractionResolution(res, {
        status: 422,
        code: "interaction_run_attribution_required",
        message:
          "The authenticated agent run is not valid for this issue-thread interaction",
      });
    }
    return runId;
  }

  async function assertIssueThreadInteractionContainmentAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof assertAgentIssueMutationAllowed>[2],
  ) {
    if (req.actor.type !== "agent") return true;
    if (await actorIsLowTrustReview(req, issue.companyId, issue)) {
      return denyIssueThreadInteractionResolution(res, {
        status: 403,
        code: "interaction_scope_denied",
        message:
          "This issue-thread interaction is outside the actor's trusted control-plane scope",
      });
    }

    const watchdogScope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (watchdogScope.kind === "invalid") {
      return denyIssueThreadInteractionResolution(res, {
        status: 403,
        code: "interaction_scope_denied",
        message: watchdogScope.detail,
      });
    }
    if (watchdogScope.kind !== "none") {
      const scopeResult = await taskWatchdogScopeAllowsIssueMutation(
        db,
        watchdogScope,
        issue,
      );
      if (scopeResult.kind === "invalid") {
        return denyIssueThreadInteractionResolution(res, {
          status: 403,
          code: "interaction_scope_denied",
          message: scopeResult.detail,
        });
      }
      const revalidated =
        await taskWatchdogsSvc.revalidateMutationScope(watchdogScope);
      if (!revalidated.allowed) {
        return denyIssueThreadInteractionResolution(res, {
          status: 403,
          code: "interaction_scope_denied",
          message:
            "This issue-thread interaction is outside the current watchdog scope",
        });
      }
      return true;
    }

    const boundaryDecision = await decideIssueAccess(
      req,
      issue,
      "issue:mutate",
    );
    if (!boundaryDecision.allowed) {
      return denyIssueThreadInteractionResolution(res, {
        status: 403,
        code: "interaction_scope_denied",
        message:
          "This issue-thread interaction is outside the actor's authorized issue scope",
      });
    }
    return true;
  }

  async function assertIssueThreadInteractionResolutionAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof assertAgentIssueMutationAllowed>[2],
    interaction: {
      id: string;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      sourceRunId?: string | null;
      effectiveResolverPolicy: string;
      resolverPolicyProvenance?: string | null;
      addresseeAgentId?: string | null;
      addresseeUserId?: string | null;
      kind: string;
      status: string;
      payload?: unknown;
    },
    runId: string | null,
    // Candidate only: resolveConfirmationFromComment re-verifies the comment
    // and re-runs this audience under its locks before any mutation.
    relayedHumanUserId?: string | null,
  ) {
    const reviewRestriction = await resolvePendingReviewInteractionRestriction(
      issue,
      interaction,
    );
    const resolverPolicyRestriction = reviewRestriction?.restriction ?? null;
    if (reviewRestriction?.binding === "legacy") {
      await assertPendingReviewInteractionVerdictAllowed(
        req,
        issue,
        interaction,
      );
    }
    const payload =
      interaction.payload && typeof interaction.payload === "object"
        ? (interaction.payload as {
            toolAction?: unknown;
            secretProposal?: unknown;
            projectGitAuthorization?: unknown;
          })
        : null;
    const actor = getActorInfo(req);
    const decision: IssueThreadInteractionResolverAudienceDecision =
      evaluateIssueThreadInteractionResolverAudience({
        actor:
          actor.actorType === "agent"
            ? {
                type: "agent",
                agentId: actor.agentId,
                runId: runId || actor.runId,
                relayedHumanUserId,
              }
            : { type: "user", userId: actor.actorId },
        interaction,
        additionalRestriction: resolverPolicyRestriction,
        governedAction:
          interaction.kind === "request_confirmation" &&
          (payload?.toolAction !== undefined ||
            payload?.secretProposal !== undefined || payload?.projectGitAuthorization !== undefined),
      });
    if (!decision.allowed) {
      const addresseeUserId = decision.code === "interaction_human_only" && typeof decision.details?.addresseeUserId === "string"
        ? decision.details.addresseeUserId
        : null;
      const addresseeName = addresseeUserId ? await addresseeDisplayName(addresseeUserId) : null;
      return denyIssueThreadInteractionResolution(res, {
        status: decision.status,
        code: decision.code,
        message: addresseeName ? addressedHumanOnlyDenialMessage(addresseeName, decision.details?.askerIsNotAddressee === true) : decision.message,
        details: {
          effectiveResolverPolicy: decision.effectiveResolverPolicy,
          ...(decision.details ?? {}),
          ...(addresseeName ? { addresseeName } : {}),
        },
      });
    }
    // Resolving an interaction on another run's issue is a cross-issue mutation
    // like a comment or a PATCH, so it consumes the same per-run budget (see
    // `doc/agent-permission-defaults.md`). This runs last: company/resource
    // access, run attribution, containment, and the audience decision have all
    // already passed, and the
    // terminal interaction mutation plus every child-task, continuation,
    // activity, tool, and wake side effect is still downstream. Same-issue
    // resolutions short-circuit inside the counter transaction and are not
    // charged, matching comment/update semantics.
    if (
      !(await assertCrossIssueInfluenceWithinRunCap(
        req,
        res,
        issue,
        "interaction_resolution",
      ))
    )
      return false;
    return { decision, resolverPolicyRestriction } as const;
  }

  async function getIssueThreadInteractionResolutionAuthorization(
    req: Request,
    res: Response,
    issue: Parameters<typeof assertAgentIssueMutationAllowed>[2] & { conversationAgentId?: string | null; conversationUserId?: string | null },
    interactionId: string,
    relayedHumanUserId?: string | null,
  ) {
    if (req.actor.type === "board" && !conversationInteractionResponderAllowed(issue, req.actor.userId)) {
      throw forbidden("Only the conversation owner can respond to chat interactions");
    }
    // Actor-only gates deliberately precede the interaction lookup. An actor
    // outside the issue's trusted/watchdog scope must not learn whether an
    // interaction id exists on that issue.
    const runId = await assertAgentInteractionRunAttribution(req, res, issue);
    if (runId === false) return false;
    if (
      !(await assertIssueThreadInteractionContainmentAllowed(req, res, issue))
    )
      return false;
    if (req.actor.type !== "agent") assertBoard(req);

    const interactionSvc = issueThreadInteractionService(db);
    const current = await interactionSvc.getForIssue(issue, interactionId);
    const resolutionAuthorization =
      await assertIssueThreadInteractionResolutionAllowed(
        req,
        res,
        issue,
        current,
        runId,
        relayedHumanUserId,
      );
    if (!resolutionAuthorization) return false;
    return { interactionSvc, current, resolutionAuthorization } as const;
  }

  async function assertSuggestedTaskEffectsAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof assertAgentIssueMutationAllowed>[2] & {
      projectId: string | null;
      conversationAgentId?: string | null;
    },
    interaction: SuggestTasksInteraction,
    selectedClientKeys: string[] | undefined,
  ) {
    const { selectedTasks } = resolveSelectedSuggestedTasks({
      interaction,
      selectedClientKeys,
    });
    const taskByClientKey = new Map(selectedTasks.map((task) => [task.clientKey, task]));
    type ProposedScope = {
      parent: Awaited<ReturnType<typeof svc.getById>> | typeof issue;
      projectId: string | null;
    };
    const scopes = new Map<string, ProposedScope>();
    const resolveScope = async (task: (typeof selectedTasks)[number]): Promise<ProposedScope> => {
      const cached = scopes.get(task.clientKey);
      if (cached) return cached;
      if (task.parentClientKey) {
        const parentTask = taskByClientKey.get(task.parentClientKey)!;
        const parentScope = await resolveScope(parentTask);
        // createChild inherits the proposed parent's project after the explicit
        // task and source projects. Check the same project before creating it.
        const scope = {
          parent: parentScope.parent,
          projectId: task.projectId ?? issue.projectId ?? parentScope.projectId,
        };
        scopes.set(task.clientKey, scope);
        return scope;
      }
      const proposedParentIssueId =
        task.parentId ?? interaction.payload.defaultParentId ?? (issue.conversationAgentId ? null : issue.id);
      const explicitParentIssueId = issue.conversationAgentId && proposedParentIssueId === issue.id
        ? null : proposedParentIssueId;
      const parent =
        explicitParentIssueId === null ? null : explicitParentIssueId === issue.id
          ? issue
          : await svc.getById(explicitParentIssueId);
      if (explicitParentIssueId && !parent) {
        throw forbidden("Suggested-task parent is outside the resolver's authorized issue scope");
      }
      const scope = { parent, projectId: task.projectId ?? issue.projectId ?? parent?.projectId ?? null };
      scopes.set(task.clientKey, scope);
      return scope;
    };
    for (const task of selectedTasks) {
      const assignment = resolveChatTaskAssignment(task, issue.conversationAgentId);
      const { parent, projectId } = await resolveScope(task);
      if (parent && parent.companyId !== issue.companyId) {
        return denyIssueThreadInteractionResolution(res, {
          status: 403,
          code: "interaction_governed_action_denied",
          message:
            "Suggested-task creation is outside the resolver's authorized issue scope",
        });
      }
      if (parent && !(await assertIssueReadAllowed(req, res, parent))) return false;
      if (projectId) {
        const project = await projectsSvc.getById(projectId);
        if (!project || project.companyId !== issue.companyId) {
          return denyIssueThreadInteractionResolution(res, {
            status: 403, code: "interaction_governed_action_denied",
            message: "Suggested-task project is outside the resolver's authorized scope",
          });
        }
        const projectAccess = await access.decide({
          actor: req.actor, action: "project:read",
          resource: { type: "project", companyId: issue.companyId, projectId },
        });
        if (!projectAccess.allowed) {
          return denyIssueThreadInteractionResolution(res, {
            status: 403, code: "interaction_governed_action_denied",
            message: "Suggested-task project is outside the resolver's authorized scope",
          });
        }
      }
      try {
        const watchdogScope = req.actor.type === "agent"
          ? await resolveTaskWatchdogMutationScope(db, req.actor)
          : { kind: "none" as const };
        if (watchdogScope.kind === "invalid") {
          return denyIssueThreadInteractionResolution(res, {
            status: 403,
            code: "interaction_governed_action_denied",
            message:
              "Suggested-task creation is outside the current watchdog scope",
          });
        }
        if (watchdogScope.kind !== "none") {
          if (!parent) {
            return denyIssueThreadInteractionResolution(res, {
              status: 403,
              code: "interaction_governed_action_denied",
              message: "Suggested-task creation is outside the current watchdog scope",
            });
          }
          const scopeResult = await taskWatchdogScopeAllowsIssueMutation(
            db,
            watchdogScope,
            parent,
            { allowWatchdogIssue: false },
          );
          if (scopeResult.kind === "invalid") {
            return denyIssueThreadInteractionResolution(res, {
              status: 403,
              code: "interaction_governed_action_denied",
              message:
                "Suggested-task creation is outside the current watchdog scope",
            });
          }
          const revalidated =
            await taskWatchdogsSvc.revalidateMutationScope(watchdogScope);
          if (!revalidated.allowed) {
            return denyIssueThreadInteractionResolution(res, {
              status: 403,
              code: "interaction_governed_action_denied",
              message:
                "Suggested-task creation is outside the current watchdog scope",
            });
          }
        }
        await assertTaskBridgeCreateAllowed(req, issue.companyId, {
          projectId,
          parentIssueId: parent?.id ?? null,
          ...assignment,
        });
        if (req.actor.type === "agent" || assignment.assigneeAgentId || assignment.assigneeUserId) {
          await assertCanAssignTasks(req, issue.companyId, {
            projectId,
            parentIssueId: parent?.id ?? null,
            ...assignment,
          });
        }
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 403) throw error;
        return denyIssueThreadInteractionResolution(res, {
          status: 403,
          code: "interaction_governed_action_denied",
          message:
            "Suggested-task creation requires independent authorization for every selected task",
        });
      }
    }
    return true;
  }

  async function resolvePendingReviewInteractionRestriction(
    issue: {
      id: string;
      companyId: string;
      status: string;
      reviewPolicy?: IssueReviewPolicy | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    },
    interaction: {
      id: string;
      kind: string;
      status: string;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    },
  ): Promise<{
    restriction:
      | IssueThreadInteractionCanonicalResolverPolicy
      | IssueThreadInteractionResolverRestriction;
    binding: "explicit" | "legacy";
  } | null> {
    if (
      issue.status !== "in_review" ||
      interaction.status !== "pending" ||
      (interaction.kind !== "request_confirmation" &&
        interaction.kind !== "request_checkbox_confirmation")
    )
      return null;
    if (!(await isIssueReviewVerdictInteraction(db, { issue, interaction })))
      return null;
    const requester = await resolveIssueReviewRequester(db, issue);
    const binding =
      requester?.reviewInteractionId === interaction.id ? "explicit" : "legacy";
    if (issue.reviewPolicy == null || issue.reviewPolicy === "anyone") {
      return { restriction: "anyone", binding };
    }
    if (issue.reviewPolicy === "human_only") {
      return {
        restriction: { policy: "human_only", source: "issue_review" },
        binding,
      };
    }
    return {
      restriction: {
        policy: "not_creator",
        source: "issue_review",
        excludedActor: requester
          ? { type: requester.type, id: requester.id }
          : null,
      },
      binding,
    };
  }

  async function assertPendingReviewInteractionVerdictAllowed(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      status: string;
      reviewPolicy?: IssueReviewPolicy | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    },
    interaction: {
      id: string;
      kind: string;
      status: string;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
    },
  ) {
    if (
      issue.status !== "in_review" ||
      interaction.status !== "pending" ||
      (interaction.kind !== "request_confirmation" &&
        interaction.kind !== "request_checkbox_confirmation") ||
      issue.reviewPolicy == null ||
      issue.reviewPolicy === "anyone"
    )
      return;
    if (!(await isIssueReviewVerdictInteraction(db, { issue, interaction })))
      return;
    const actor = getActorInfo(req);
    await assertIssueReviewVerdictActorAllowed(db, {
      issue,
      actor: { type: actor.actorType, id: actor.actorId },
    });
  }

  async function assertIssueThreadInteractionWithdrawalAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof assertAgentIssueMutationAllowed>[2],
    interaction: { createdByAgentId?: string | null },
  ) {
    if (req.actor.type !== "agent") {
      assertBoard(req);
      return true;
    }
    const actorAgentId = req.actor.agentId;
    if (
      !actorAgentId ||
      (await assertAgentInteractionRunAttribution(req, res, issue)) === false
    )
      return false;
    if (
      !(await assertIssueThreadInteractionContainmentAllowed(req, res, issue))
    )
      return false;

    const isCreator = interaction.createdByAgentId === actorAgentId;
    const isAssignee = issue.assigneeAgentId === actorAgentId;
    if (!isCreator && !isAssignee) {
      res.status(403).json({
        error:
          "Only the interaction creator, current issue assignee, or a user may withdraw it",
      });
      return false;
    }
    if (isAssignee) return assertAgentIssueMutationAllowed(req, res, issue);
    return true;
  }

  async function assertTaskWatchdogCreateIssueAllowed(
    req: Request,
    res: Response,
    companyId: string,
    parent: {
      id: string;
      companyId: string;
      parentId?: string | null;
    } | null,
  ) {
    if (req.actor.type !== "agent") return true;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") return true;
    if (scope.kind === "invalid") {
      res.status(403).json({
        error: scope.detail,
        details: {
          securityPrinciples: [
            "Least Privilege",
            "Complete Mediation",
            "Fail Securely",
          ],
        },
      });
      return false;
    }
    if (!parent) {
      res.status(403).json({
        error:
          "Task-watchdog runs must create issues inside the watched issue subtree.",
        details: {
          companyId,
          watchedIssueId: scope.watchedIssueId,
          securityPrinciples: [
            "Least Privilege",
            "Complete Mediation",
            "Fail Securely",
          ],
        },
      });
      return false;
    }
    const result = await taskWatchdogScopeAllowsIssueMutation(
      db,
      scope,
      parent,
      { allowWatchdogIssue: false },
    );
    if (result.kind !== "invalid")
      return assertFreshTaskWatchdogSourceMutation(res, scope, parent);
    res.status(403).json({
      error: result.detail,
      details: {
        parentIssueId: parent.id,
        securityPrinciples: [
          "Least Privilege",
          "Complete Mediation",
          "Fail Securely",
        ],
      },
    });
    return false;
  }

  async function resolveWatchdogFollowUpSerializationContext(
    req: Request,
    parent: {
      id: string;
      companyId: string;
      status?: string | null;
      originKind?: string | null;
    },
  ) {
    if (parent.originKind === TASK_WATCHDOG_ORIGIN_KIND) {
      return {
        enabled: true as const,
        watchdogParentIssueId: parent.id,
      };
    }
    if (req.actor.type !== "agent") return null;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind !== "watchdog") return null;
    return {
      enabled: true as const,
      watchdogParentIssueId: scope.watchdogIssueId,
    };
  }

  function mergeIssueBlockerIds(
    existing: unknown,
    blockerIssueId: string | null | undefined,
  ) {
    const current = Array.isArray(existing)
      ? existing.filter(
          (value): value is string =>
            typeof value === "string" && value.trim().length > 0,
        )
      : [];
    return blockerIssueId
      ? [...new Set([...current, blockerIssueId])]
      : [...new Set(current)];
  }

  async function findCurrentSerializedWatchdogChild(parent: {
    id: string;
    companyId: string;
  }) {
    const children = await db
      .select({
        id: issueRows.id,
        status: issueRows.status,
      })
      .from(issueRows)
      .where(
        and(
          eq(issueRows.companyId, parent.companyId),
          eq(issueRows.parentId, parent.id),
          inArray(issueRows.status, [
            "todo",
            "in_progress",
            "in_review",
            "blocked",
          ]),
          isNull(issueRows.hiddenAt),
        ),
      )
      .orderBy(
        asc(issueRows.issueNumber),
        asc(issueRows.createdAt),
        asc(issueRows.id),
      );
    return children[0] ?? null;
  }

  async function blockWatchdogParentOnCurrentChild(input: {
    actor: ReturnType<typeof getActorInfo>;
    watchdogParentIssueId: string | null | undefined;
    currentChildIssueId: string | null | undefined;
  }) {
    if (!input.watchdogParentIssueId || !input.currentChildIssueId) return;
    const watchdogParent = await svc.getById(input.watchdogParentIssueId);
    if (
      !watchdogParent ||
      watchdogParent.originKind !== TASK_WATCHDOG_ORIGIN_KIND
    )
      return;
    if (
      watchdogParent.status !== "in_progress" &&
      watchdogParent.status !== "blocked"
    )
      return;

    const relations = await svc.getRelationSummaries(watchdogParent.id);
    const nextBlockedByIssueIds = mergeIssueBlockerIds(
      relations.blockedBy?.map((relation) => relation.id) ?? [],
      input.currentChildIssueId,
    );
    await svc.update(watchdogParent.id, {
      status: "blocked",
      blockedByIssueIds: nextBlockedByIssueIds,
      actorAgentId: input.actor.agentId,
      actorUserId:
        input.actor.actorType === "user" ? input.actor.actorId : null,
    });
    await logActivity(db, {
      companyId: watchdogParent.companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId,
      runId: input.actor.runId,
      agentApiKeyId: input.actor.agentApiKeyId,
      action: "issue.task_watchdog_followups_serialized",
      entityType: "issue",
      entityId: watchdogParent.id,
      details: {
        watchdogParentIssueId: watchdogParent.id,
        currentChildIssueId: input.currentChildIssueId,
        blockedByIssueIds: nextBlockedByIssueIds,
      },
    });
  }

  function normalizeWatchdogDiscovery(input: unknown): {
    kind: IssueWatchdogDiscoveryKind;
    evidenceMarkdown: string | null;
  } | null {
    if (!input || typeof input !== "object" || Array.isArray(input))
      return null;
    const record = input as Record<string, unknown>;
    const kind =
      typeof record.kind === "string" &&
      (ISSUE_WATCHDOG_DISCOVERY_KINDS as readonly string[]).includes(
        record.kind,
      )
        ? (record.kind as IssueWatchdogDiscoveryKind)
        : null;
    if (!kind) return null;
    const evidenceMarkdown =
      typeof record.evidenceMarkdown === "string" &&
      record.evidenceMarkdown.trim().length > 0
        ? record.evidenceMarkdown.trim()
        : null;
    return { kind, evidenceMarkdown };
  }

  function issueMarkdownLink(issue: {
    id: string;
    identifier?: string | null;
  }) {
    const identifier = issue.identifier?.trim();
    if (!identifier) return `\`${issue.id}\``;
    const prefix = identifier.split("-")[0] || "PAP";
    return `[${identifier}](/${prefix}/issues/${identifier})`;
  }

  function appendWatchdogDiscoveryContext(input: {
    description: string | null | undefined;
    discovery: {
      kind: IssueWatchdogDiscoveryKind;
      evidenceMarkdown: string | null;
    };
    sourceIssue: { id: string; identifier?: string | null };
    watchdogIssue: { id: string; identifier?: string | null } | null;
    stopFingerprint: string | null;
    runId: string | null;
  }) {
    const contextLines = [
      "## Watchdog Discovery",
      "",
      `Kind: \`${input.discovery.kind}\``,
      `Watched source issue: ${issueMarkdownLink(input.sourceIssue)}`,
      input.watchdogIssue
        ? `Watchdog issue: ${issueMarkdownLink(input.watchdogIssue)}`
        : null,
      input.stopFingerprint
        ? `Stopped fingerprint: \`${input.stopFingerprint}\``
        : null,
      input.runId ? `Watchdog run: \`${input.runId}\`` : null,
      input.discovery.evidenceMarkdown ? "" : null,
      input.discovery.evidenceMarkdown ? "Evidence:" : null,
      input.discovery.evidenceMarkdown ?? null,
    ].filter((line): line is string => line != null);
    const existing = input.description?.trim();
    return existing
      ? `${existing}\n\n${contextLines.join("\n")}`
      : contextLines.join("\n");
  }

  async function resolveTaskWatchdogProductBugFollowUp(
    req: Request,
    res: Response,
    companyId: string,
    discovery: {
      kind: IssueWatchdogDiscoveryKind;
      evidenceMarkdown: string | null;
    } | null,
  ) {
    if (!discovery) return null;
    if (req.actor.type !== "agent") {
      res.status(403).json({
        error:
          "Only task-watchdog agent runs can create watchdog-discovered product bug follow-ups",
      });
      return false;
    }
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") {
      res.status(403).json({
        error:
          "Only task-watchdog runs can create watchdog-discovered product bug follow-ups",
      });
      return false;
    }
    if (scope.kind === "invalid") {
      res.status(403).json({
        error: scope.detail,
        details: {
          securityPrinciples: [
            "Least Privilege",
            "Complete Mediation",
            "Fail Securely",
          ],
        },
      });
      return false;
    }
    if (scope.companyId !== companyId) {
      res.status(403).json({
        error:
          "Task-watchdog product bug follow-up target is outside the watchdog company",
      });
      return false;
    }

    const sourceIssue = await svc.getById(scope.watchedIssueId);
    if (!sourceIssue || sourceIssue.companyId !== companyId) {
      res.status(404).json({ error: "Watched source issue not found" });
      return false;
    }
    const watchdogIssue = scope.watchdogIssueId
      ? await svc.getById(scope.watchdogIssueId)
      : null;
    if (watchdogIssue && watchdogIssue.companyId !== companyId) {
      res.status(403).json({
        error:
          "Task-watchdog product bug evidence issue is outside the watchdog company",
      });
      return false;
    }

    return { scope, discovery, sourceIssue, watchdogIssue };
  }

  function isStatusOnlyRecoveryContext(contextSnapshot: unknown) {
    if (
      !contextSnapshot ||
      typeof contextSnapshot !== "object" ||
      Array.isArray(contextSnapshot)
    )
      return false;
    const context = contextSnapshot as Record<string, unknown>;
    return (
      context.recoveryIntent === "status_only" &&
      context.allowDeliverableWork === false &&
      context.allowDocumentUpdates === false &&
      context.resumeRequiresNormalModel === true
    );
  }

  async function loadActorRunContext(req: Request, companyId: string) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (!runId) return null;
    const run = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    if (
      !run ||
      run.companyId !== companyId ||
      run.agentId !== req.actor.agentId
    )
      return null;
    return run;
  }

  function readObject(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  async function deriveRecoveryCommentPresentation(
    req: Request,
    companyId: string,
    body: string,
  ): Promise<IssueCommentPresentation | null> {
    const run = await loadActorRunContext(req, companyId);
    if (!run) return null;

    const context = readObject(run.contextSnapshot);
    const paperclipWake = readObject(context.paperclipWake);
    const recovery = readObject(paperclipWake.recovery);
    const wakeReason =
      typeof context.wakeReason === "string"
        ? context.wakeReason
        : typeof paperclipWake.reason === "string"
          ? paperclipWake.reason
          : null;
    if (wakeReason !== "source_scoped_recovery_action") return null;

    const recoveryCause =
      typeof context.recoveryCause === "string"
        ? context.recoveryCause
        : typeof recovery.cause === "string"
          ? recovery.cause
          : null;
    if (
      recoveryCause === "successful_run_missing_state" ||
      recoveryCause === "successful_run_missing_issue_disposition"
    ) {
      return null;
    }

    const firstLine = body.split(/\r?\n/, 1)[0]?.trim() || "Recovery update";
    const title =
      firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
    return {
      kind: "system_notice",
      tone: "info",
      title,
      detailsDefaultOpen: false,
      density: "compact",
    };
  }

  async function assertDeliverableMutationAllowedByRunContext(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string },
  ) {
    const run = await loadActorRunContext(req, issue.companyId);
    if (!run) return true;
    if (!isStatusOnlyRecoveryContext(run.contextSnapshot)) return true;

    res.status(403).json({
      error:
        "Status-only recovery runs cannot update issue documents, plans, or deliverable artifacts",
      details: {
        issueId: issue.id,
        runId: run.id,
        recoveryIntent: "status_only",
        resumeRequiresNormalModel: true,
      },
    });
    return false;
  }

  async function assertApprovalMutationAllowedByRunContext(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string },
  ) {
    const run = await loadActorRunContext(req, issue.companyId);
    if (!run) return true;
    if (!isStatusOnlyRecoveryContext(run.contextSnapshot)) return true;

    res.status(403).json({
      error: "Status-only recovery runs cannot create or modify approvals",
      details: {
        issueId: issue.id,
        runId: run.id,
        recoveryIntent: "status_only",
        resumeRequiresNormalModel: true,
      },
    });
    return false;
  }

  async function loadWorkProductRunAttribution(runId: string) {
    return await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        agentCompanyId: agents.companyId,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  async function resolveWorkProductCreatedByRunId(
    req: Request,
    res: Response,
    companyId: string,
    input: { createdByRunId?: string | null },
    mode: "create" | "update",
  ): Promise<string | null | undefined> {
    const hasCreatedByRunId = Object.prototype.hasOwnProperty.call(
      input,
      "createdByRunId",
    );
    if (mode === "update" && !hasCreatedByRunId) return undefined;

    const requestedRunId = input.createdByRunId ?? null;
    if (req.actor.type === "agent") {
      const actorRunId = req.actor.runId?.trim() || null;
      if (requestedRunId && requestedRunId !== actorRunId) {
        res.status(403).json({
          error: "createdByRunId must match the authenticated agent run",
        });
        return undefined;
      }
      if (!actorRunId) return requestedRunId;
      const run = await loadWorkProductRunAttribution(actorRunId);
      if (
        !run ||
        run.companyId !== companyId ||
        run.agentCompanyId !== companyId ||
        run.agentId !== req.actor.agentId
      ) {
        res.status(403).json({
          error: "createdByRunId is not valid for this work product actor",
        });
        return undefined;
      }
      return actorRunId;
    }

    if (!requestedRunId) return null;
    const run = await loadWorkProductRunAttribution(requestedRunId);
    if (
      !run ||
      run.companyId !== companyId ||
      run.agentCompanyId !== companyId
    ) {
      res
        .status(403)
        .json({ error: "createdByRunId is not valid for this company" });
      return undefined;
    }
    return requestedRunId;
  }

  function assertStructuredCommentFieldsAllowed(
    req: Request,
    res: Response,
    input: { presentation?: unknown; metadata?: unknown; pageContext?: unknown },
  ) {
    const hasStructuredFields =
      input.presentation !== undefined ||
      input.metadata !== undefined ||
      input.pageContext !== undefined;
    if (!hasStructuredFields) return true;
    if (req.actor.type === "board") return true;
    res.status(403).json({
      error:
        "Only users may set structured comment presentation or metadata",
      details: {
        securityPrinciples: [
          "Least Privilege",
          "Secure Defaults",
          "Complete Mediation",
        ],
      },
    });
    return false;
  }

  function mergeCommentPageContextMetadata(
    metadata: IssueCommentMetadata | null | undefined,
    pageContext: IssueCommentMetadata["pageContext"] | null | undefined,
  ): IssueCommentMetadata | null {
    if (!pageContext) return metadata ?? null;
    return {
      version: 1,
      sections: [],
      ...(metadata ?? {}),
      pageContext,
    };
  }

  async function assertBoardCommentNotPaused(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string },
  ) {
    // Agents may still finish reporting an interrupted run. New operator
    // messages must not enter the paused-conversation triage wake path.
    if (req.actor.type !== "board") return true;
    const hold = await treeControlSvc.getActivePauseHoldGate(issue.companyId, issue.id);
    if (!hold) return true;
    res.status(409).json({
      error: "Task is paused. Resume it before sending a message.",
      details: { issueId: issue.id, holdId: hold.holdId, rootIssueId: hold.rootIssueId },
    });
    return false;
  }

  async function assertAgentMayLeaveBlocked(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string; status: string },
    nextStatus: string,
  ) {
    if (req.actor.type !== "agent" || issue.status !== "blocked" || nextStatus === "blocked" || isClosedIssueStatus(nextStatus)) return true;
    const hold = await getExecutionBlocker(db, issue.companyId, issue.id, { recoveryHoldOnly: true });
    if (!hold?.recoveryActionId) return true;
    res.status(409).json({
      error: `Issue stays blocked until its execution recovery hold is released. ${hold.nextAction}`,
      details: { issueId: issue.id, recoveryActionId: hold.recoveryActionId, cause: hold.cause, nextAction: hold.nextAction },
    });
    return false;
  }

  async function assertExplicitResumeIntentAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof decideIssueAccess>[1],
    options: { resumeIntent?: boolean } = {},
  ) {
    if (
      await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)
    )
      return false;

    // Structured resume intent is the sole comment surface that may revive a
    // cancelled issue. Bare status transitions and `reopen` keep using the
    // dedicated restore-flow guard.
    if (issue.status === "cancelled" && options.resumeIntent !== true) {
      res.status(409).json({
        error:
          "Cancelled issues must be restored through the dedicated restore flow",
        details: {
          issueId: issue.id,
          status: issue.status,
        },
      });
      return false;
    }

    if (!isExplicitResumeCapableStatus(issue.status)) {
      res.status(409).json({
        error: "Issue is not resumable through comment follow-up intent",
        details: { issueId: issue.id, status: issue.status },
      });
      return false;
    }

    const activePauseHold = await treeControlSvc.getActivePauseHoldGate(
      issue.companyId,
      issue.id,
    );
    if (activePauseHold) {
      res.status(409).json({
        error: "Issue follow-up blocked by active subtree pause hold",
        details: {
          issueId: issue.id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
        },
      });
      return false;
    }

    if (issue.status === "blocked") {
      const readiness = await svc.getDependencyReadiness(issue.id);
      if (readiness.unresolvedBlockerCount > 0) {
        res.status(409).json({
          error: "Issue follow-up blocked by unresolved blockers",
          details: {
            issueId: issue.id,
            unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
          },
        });
        return false;
      }
    }

    if (req.actor.type !== "agent") return true;

    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    if (!issue.assigneeAgentId) {
      res.status(409).json({
        error: "Issue follow-up requires an assigned agent",
        details: { issueId: issue.id, actorAgentId },
      });
      return false;
    }
    if (issue.assigneeAgentId === actorAgentId) return true;
    if (
      await hasActiveCheckoutManagementOverride(
        actorAgentId,
        issue.companyId,
        issue.assigneeAgentId,
      )
    ) {
      return true;
    }
    const boundaryDecision = await decideIssueAccess(
      req,
      issue,
      "issue:mutate",
    );
    if (isDefaultOpenIssueWriteDecision(boundaryDecision)) return true;

    res.status(403).json({
      error: "Agent cannot request follow-up for another agent's issue",
      details: {
        issueId: issue.id,
        assigneeAgentId: issue.assigneeAgentId,
        actorAgentId,
      },
    });
    return false;
  }

  async function requireRecoveryActionAuthority(
    req: Request,
    issue: { id: string; companyId: string; assigneeAgentId: string | null },
    activeRecoveryAction: Awaited<
      ReturnType<typeof recoveryActionsSvc.getActiveForIssue>
    >,
    input: { source: "issue_update" | "recovery_action_resolution" },
  ) {
    if (req.actor.type !== "agent") return true;
    if (!activeRecoveryAction) return true;

    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      throw forbidden("Agent authentication required");
    }
    if (issue.assigneeAgentId === actorAgentId) return true;
    if (
      issue.assigneeAgentId &&
      (await hasActiveCheckoutManagementOverride(
        actorAgentId,
        issue.companyId,
        issue.assigneeAgentId,
      ))
    ) {
      return true;
    }
    if (activeRecoveryAction.ownerAgentId === actorAgentId) return true;
    if (
      activeRecoveryAction.ownerAgentId &&
      (await hasActiveCheckoutManagementOverride(
        actorAgentId,
        issue.companyId,
        activeRecoveryAction.ownerAgentId,
      ))
    ) {
      return true;
    }

    throw forbidden("Agent cannot resolve another owner's recovery action", {
      issueId: issue.id,
      recoveryActionId: activeRecoveryAction.id,
      actorAgentId,
      assigneeAgentId: issue.assigneeAgentId,
      recoveryOwnerAgentId: activeRecoveryAction.ownerAgentId,
      source: input.source,
      securityPrinciples: [
        "Least Privilege",
        "Complete Mediation",
        "Secure Defaults",
      ],
    });
  }

  function activeExecutionParticipantAgentId(issue: {
    executionState?: unknown;
  }) {
    const state = parseIssueExecutionState(issue.executionState);
    return state?.status === "pending" &&
      state.currentParticipant?.type === "agent"
      ? state.currentParticipant.agentId
      : null;
  }

  async function requireRecoverySourceMutationAuthority(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      status: string;
      assigneeAgentId: string | null;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
      executionState?: unknown;
    },
  ) {
    if (req.actor.type !== "agent") return;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) throw forbidden("Agent authentication required");

    const isSourceOwner = issue.assigneeAgentId === actorAgentId;
    const isExecutionParticipant =
      activeExecutionParticipantAgentId(issue) === actorAgentId;
    const hasPolicyGrant = Boolean(
      issue.assigneeAgentId &&
      (await hasActiveCheckoutManagementOverride(
        actorAgentId,
        issue.companyId,
        issue.assigneeAgentId,
      )),
    );
    if (!isSourceOwner && !isExecutionParticipant && !hasPolicyGrant) {
      throw forbidden(
        "Recovery ownership does not authorize this source issue mutation",
        {
          code: "recovery_source_authority_required",
          issueId: issue.id,
          actorAgentId,
          assigneeAgentId: issue.assigneeAgentId,
          currentExecutionParticipantAgentId:
            activeExecutionParticipantAgentId(issue),
          remediation:
            "Have the source owner, current execution participant, authorized user, or a policy-authorized agent perform the source mutation.",
          securityPrinciples: [
            "Least Privilege",
            "Complete Mediation",
            "Secure Defaults",
          ],
        },
      );
    }

    const actorRunId = req.actor.runId?.trim() || null;
    const conflictingRunId = [issue.checkoutRunId, issue.executionRunId].find(
      (runId) => runId && runId !== actorRunId,
    );
    if (conflictingRunId && !hasPolicyGrant) {
      throw conflict(
        "Source issue mutation is locked by another active checkout or run",
        {
          code: "recovery_source_run_lock",
          issueId: issue.id,
          actorAgentId,
          actorRunId,
          checkoutRunId: issue.checkoutRunId ?? null,
          executionRunId: issue.executionRunId ?? null,
        },
      );
    }
    if (
      isSourceOwner &&
      issue.status === "in_progress" &&
      !actorRunId &&
      !hasPolicyGrant
    ) {
      throw unauthorized("Agent run id required");
    }
  }

  async function assertSafeRecoveryHandBackGates(input: {
    req: Request;
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      assigneeAgentId: string | null;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
      executionState?: unknown;
    };
    recoveryAction: NonNullable<
      Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>>
    >;
  }) {
    const returnOwnerAgentId = input.recoveryAction.returnOwnerAgentId;
    if (
      !returnOwnerAgentId ||
      input.issue.assigneeAgentId !== returnOwnerAgentId
    ) {
      throw forbidden(
        "Safe recovery hand-back requires the recorded original owner to remain assigned",
        {
          code: "recovery_safe_hand_back_owner_mismatch",
          issueId: input.issue.id,
          assigneeAgentId: input.issue.assigneeAgentId,
          returnOwnerAgentId,
        },
      );
    }
    const actorRunId =
      input.req.actor.type === "agent"
        ? input.req.actor.runId?.trim() || null
        : null;
    const conflictingRunId = [
      input.issue.checkoutRunId,
      input.issue.executionRunId,
    ].find((runId) => runId && runId !== actorRunId);
    if (conflictingRunId) {
      throw conflict(
        "Safe recovery hand-back is locked by another active checkout or run",
        {
          code: "recovery_source_run_lock",
          issueId: input.issue.id,
          actorRunId,
          checkoutRunId: input.issue.checkoutRunId ?? null,
          executionRunId: input.issue.executionRunId ?? null,
        },
      );
    }
    if (
      parseIssueExecutionState(input.issue.executionState)?.status === "pending"
    ) {
      throw conflict(
        "Safe recovery hand-back cannot bypass a pending execution review or approval stage",
        {
          code: "recovery_governed_stage_pending",
          issueId: input.issue.id,
        },
      );
    }

    const activePauseHold = await treeControlSvc.getActivePauseHoldGate(
      input.issue.companyId,
      input.issue.id,
    );
    if (activePauseHold) {
      throw conflict(
        "Safe recovery hand-back blocked by active subtree pause hold",
        {
          issueId: input.issue.id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
        },
      );
    }
    if (input.issue.projectId) {
      const project = await projectsSvc.getById(input.issue.projectId);
      if (project?.pausedAt) {
        throw conflict(
          project.pauseReason === "budget"
            ? "Project is paused because its budget hard-stop was reached"
            : "Project is paused",
        );
      }
    }
    const approvals = await issueApprovalsSvc.listApprovalsForIssue(
      input.issue.id,
    );
    if (
      approvals.some((approval) =>
        ACTIVE_REVIEW_APPROVAL_STATUSES.has(String(approval.status)),
      )
    ) {
      throw conflict(
        "Safe recovery hand-back cannot bypass a pending governed approval",
        {
          code: "recovery_governed_approval_pending",
          issueId: input.issue.id,
        },
      );
    }
    const budgetBlock = await budgetService(db).getInvocationBlock(
      input.issue.companyId,
      returnOwnerAgentId,
      { issueId: input.issue.id, projectId: input.issue.projectId },
    );
    if (budgetBlock) {
      throw conflict(
        "Safe recovery hand-back is blocked by the source owner's budget or pause gate",
        {
          code: "recovery_safe_hand_back_budget_blocked",
          issueId: input.issue.id,
          returnOwnerAgentId,
          budgetBlock,
        },
      );
    }
  }

  async function resolveActiveIssueRun(issue: {
    id: string;
    assigneeAgentId: string | null;
    executionRunId?: string | null;
  }, options?: { queueStateOnly: true }) {
    let runToInterrupt = issue.executionRunId
      ? options?.queueStateOnly
        ? await heartbeat.getRunIssueControl(issue.executionRunId)
        : await heartbeat.getRun(issue.executionRunId)
      : null;

    if (
      (!runToInterrupt || runToInterrupt.status !== "running") &&
      issue.assigneeAgentId
    ) {
      const activeRun = options?.queueStateOnly
        ? await heartbeat.getActiveRunIssueControlForAgent(issue.assigneeAgentId)
        : await heartbeat.getActiveRunForAgent(issue.assigneeAgentId);
      const activeIssueId =
        activeRun &&
        activeRun.contextSnapshot &&
        typeof activeRun.contextSnapshot === "object" &&
        typeof (activeRun.contextSnapshot as Record<string, unknown>)
          .issueId === "string"
          ? ((activeRun.contextSnapshot as Record<string, unknown>)
              .issueId as string)
          : null;
      if (
        activeRun &&
        activeRun.status === "running" &&
        activeIssueId === issue.id
      ) {
        runToInterrupt = activeRun;
      }
    }

    return runToInterrupt?.status === "running" ? runToInterrupt : null;
  }

  async function resolveQueuedOutgoingAssigneeRun(issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    executionRunId?: string | null;
  }) {
    if (!issue.assigneeAgentId) return null;
    const run = issue.executionRunId ? await heartbeat.getRun(issue.executionRunId) : null;
    if (run && run.status === "queued" && run.companyId === issue.companyId && run.agentId === issue.assigneeAgentId) return run;
    if (run && ["queued", "running", "scheduled_retry"].includes(run.status)) return null;
    const assignmentRun = await heartbeat.getQueuedAssignmentRunForIssue({
      companyId: issue.companyId, agentId: issue.assigneeAgentId, issueId: issue.id,
    });
    return assignmentRun ? await heartbeat.getRun(assignmentRun.id) : null;
  }

  type IssueQueueDb = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

  function operatorInterruptCancelOptions(input: { issueId: string; actor: ReturnType<typeof getActorInfo> }) {
    return {
      errorCode: "operator_interrupted",
      resultJson: {
        operatorInterrupted: true,
        interruptionSource: "issue_comment_interrupt",
        interruptedIssueId: input.issueId,
        interruptedByActorType: input.actor.actorType,
        interruptedByActorId: input.actor.actorId,
        ...(input.actor.actorType === "user" ? {
          cancelledByActorType: "user",
          cancelledByUserId: input.actor.actorId,
        } : {}),
      },
      eventMessage: "run interrupted by a user comment",
      eventPayload: {
        issueId: input.issueId,
        source: "issue_comment_interrupt",
        interruptedByActorType: input.actor.actorType,
        interruptedByActorId: input.actor.actorId,
      },
    };
  }

  /**
   * Refuse an agent creating a child issue assigned to the agent that created
   * a still-open ancestor in the same chain. That shape is a delegation cycle
   * (A delegates to B, B delegates the same work back to A): each agent lacks
   * something the other assumed it had, the chain of blocked issues grows,
   * and no one tells the human. Humans are unaffected, and closed ancestors
   * do not count — re-engaging the creator of finished work is normal.
   * Self-assigned decomposition is not delegation back to another agent.
   */
  async function assertNoAgentDelegationCycle(input: {
    actorType: string;
    actorAgentId: string | null | undefined;
    parentIssueId: string | null | undefined;
    assigneeAgentId: string | null | undefined;
  }) {
    if (input.actorType !== "agent") return;
    if (input.assigneeAgentId === input.actorAgentId) return;
    if (!input.parentIssueId || !input.assigneeAgentId) return;
    const ancestor = await svc.findOpenAncestorCreatedByAgent(
      input.parentIssueId,
      input.assigneeAgentId,
    );
    if (!ancestor) return;
    throw conflict(
      `Delegation cycle: ${ancestor.identifier ?? "an ancestor issue"} in this chain was created by the agent this child would be assigned to. ` +
        "Complete the remaining work in your own issue, leave the child unassigned, or escalate to a user — do not delegate the work back to the agent that delegated it to you.",
      {
        code: "delegation_cycle",
        ancestorIssueId: ancestor.id,
        assigneeAgentId: input.assigneeAgentId,
      },
    );
  }

  async function normalizeIssueAssigneeAgentReference(
    companyId: string,
    rawAssigneeAgentId: string | null | undefined,
    options: { actorType?: string } = {},
  ) {
    if (rawAssigneeAgentId === undefined || rawAssigneeAgentId === null) {
      return rawAssigneeAgentId;
    }

    const raw = rawAssigneeAgentId.trim();
    if (raw.length === 0) {
      return rawAssigneeAgentId;
    }

    const resolved = await agentsSvc.resolveByReference(companyId, raw);
    if (resolved.ambiguous) {
      throw conflict(
        "Agent shortname is ambiguous in this company. Use the agent ID.",
      );
    }
    if (!resolved.agent) {
      throw notFound("Agent not found");
    }
    if (resolved.agent.status === "pending_approval") {
      throw conflict("Cannot assign work to pending approval agents");
    }
    if (resolved.agent.status === "terminated") {
      throw conflict("Cannot assign work to terminated agents");
    }
    // Agents must not route work to a paused peer/manager: the assignment is
    // accepted silently, nothing will ever run it, and the issue becomes an
    // invisible dead letter (e.g. escalation issues assigned to a paused
    // manager via the org chart). Humans may still assign to paused agents
    // deliberately — the pause state is visible in the UI and staging work
    // for a later unpause is a legitimate workflow.
    if (options.actorType === "agent" && resolved.agent.status === "paused") {
      throw conflict(
        "Cannot assign work to a paused agent. Assign an invokable agent, leave the issue unassigned, or escalate to a user instead.",
        { assigneeAgentId: resolved.agent.id, assigneeStatus: "paused" },
      );
    }
    if (resolved.agent.orgChainHealth?.status === "invalid_org_chain") {
      throw conflict(
        resolved.agent.orgChainHealth?.repairGuidance ??
          "Cannot assign work to agents with invalid org chains",
      );
    }
    return resolved.agent.id;
  }
  function toValidTimestamp(value: Date | string | null | undefined) {
    if (!value) return null;
    const timestamp =
      value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  function isQueuedIssueCommentForActiveRun(params: {
    comment: {
      authorAgentId?: string | null;
      createdAt?: Date | string | null;
    };
    activeRun: {
      agentId?: string | null;
      startedAt?: Date | string | null;
      createdAt?: Date | string | null;
    };
  }) {
    const activeRunStartedAtMs =
      toValidTimestamp(params.activeRun.startedAt) ??
      toValidTimestamp(params.activeRun.createdAt);
    const commentCreatedAtMs = toValidTimestamp(params.comment.createdAt);

    if (activeRunStartedAtMs === null || commentCreatedAtMs === null)
      return false;
    if (
      params.comment.authorAgentId &&
      params.comment.authorAgentId === params.activeRun.agentId
    )
      return false;
    return commentCreatedAtMs >= activeRunStartedAtMs;
  }
  async function getClosedIssueExecutionWorkspace(issue: {
    companyId: string;
    executionWorkspaceId?: string | null;
  }) {
    if (!issue.executionWorkspaceId) return null;
    const workspace = await executionWorkspacesSvc.getStoredById(
      issue.companyId, issue.executionWorkspaceId,
    );
    if (!workspace || !isClosedIsolatedExecutionWorkspace(workspace))
      return null;
    return workspace;
  }

  // Reopen the closed isolated workspace that a guard found, so the request can
  // continue. The return value tells the caller what happened:
  //   "reopened"    - this request rebuilt the workspace and set the
  //                   reopen-pending flag. The caller must install the
  //                   consumption guard so the flag cannot leak.
  //   "already-open" - a concurrent request already reopened the workspace, so
  //                   this request did not set the flag. The caller continues but
  //                   must not install the guard, or it can clear the flag that
  //                   the other request still owns.
  //   "deferred"   - an authorized cross-task comment/update leaves restoration
  //                   to the target's executor. No workspace flag was changed.
  //   null          - this function sent an error response, so the caller stops.
  // it runs only after the route already authorized the request on the issue.
  async function reopenClosedIssueExecutionWorkspaceOrRespond(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string; projectId?: string | null },
    workspace: Pick<ExecutionWorkspace, "id">,
    options: { deferForOtherTask?: boolean } = {},
  ): Promise<{
    outcome: "reopened" | "already-open" | "deferred";
    generation: number | null;
  } | null> {
    const actor = getActorInfo(req);
    if (options.deferForOtherTask && isDirectMcpAgent(req)) return { outcome: "deferred", generation: null };
    if (options.deferForOtherTask && req.actor.type === "agent" && req.actor.runId) {
      const run = await heartbeat.getRun(req.actor.runId);
      if (run?.status === "running" && run.companyId === issue.companyId && run.agentId === req.actor.agentId
        && !runRetainsIssueIdentity(run, issue.id)) {
        // Task authority permits a scanner's comment or follow-up. Its run
        // cannot restore another task's files. The target's admitted executor
        // restores the workspace with its own run identity when work resumes.
        return { outcome: "deferred", generation: null };
      }
    }
    const result =
      await executionWorkspacesSvc.reopenClosedIsolatedExecutionWorkspaceForIssue(
        {
          workspaceId: workspace.id,
          issue: {
            id: issue.id,
            companyId: issue.companyId,
            projectId: issue.projectId ?? null,
          },
          actor: { agentId: actor.agentId, actorType: actor.actorType },
          authorizationActor: req.actor,
        },
      );
    if (result.ok) {
      return {
        outcome: result.reopened ? "reopened" : "already-open",
        generation: result.generation,
      };
    }
    if (result.code === "not_reopenable") {
      res.status(409).json({
        error:
          "This issue is linked to a closed workspace that cannot be reopened.",
      });
    } else {
      res.status(409).json({ error: result.message, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) });
    }
    return null;
  }

  // The keepalive re-stamps the reopen-pending flag on this interval while a
  // consuming request is in flight. The interval is one fifth of the stale grace
  // period, so several re-stamps land before the reaper could treat the flag as
  // stranded. This keeps a live but slow request's fence against the reaper.
  const REOPEN_PENDING_REFRESH_INTERVAL_MS = Math.floor(
    STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS / 5,
  );

  // Guard a reopen against a caller that never consumes it.
  // `reopenClosedIssueExecutionWorkspaceOrRespond` publishes the rebuilt worktree
  // as active and sets the reopen-pending flag while the source issue is still
  // terminal. The route then moves the issue out of the terminal state, and the
  // terminal reaper clears the flag once it sees the non-terminal issue. If the
  // route mutation returns null, throws, or leaves the issue terminal, the flag
  // stays set and both the reaper and the archive route skip the row forever, so
  // the rebuilt worktree leaks and no path can reclaim it.
  //
  // This guard runs when the response ends, so it covers every exit: a success, a
  // rejected mutation, and a thrown error. It reads the final issue status through
  // a getter. When the issue is null or still terminal, it clears the flag so the
  // reaper can reclaim the worktree. When the issue left the terminal state, it
  // does nothing and the reaper clears the flag. The guard never touches the
  // response, and the underlying clear is idempotent.
  function guardReopenedWorkspaceConsumption(input: {
    req: Request;
    res: Response;
    issue: { id: string; companyId: string };
    workspace: Pick<ExecutionWorkspace, "id"> | null;
    generation: number | null;
    finalIssueStatus: () => string | null | undefined;
  }): void {
    const { req, res, issue, workspace, generation, finalIssueStatus } = input;
    if (!workspace || generation === null) return;
    // Re-stamp the reopen-pending flag while this request is in flight. The
    // request that consumes the rebuilt worktree is an HTTP request, not a
    // heartbeat run, so the terminal reaper cannot see it through
    // `workspaceHasActiveRun`. A request that outruns the stale grace period
    // would let the reaper clear the live fence, and a later sweep would archive
    // and destroy the worktree under the request. The keepalive re-stamps the
    // timestamp on an interval below the grace, so the flag never looks stranded
    // while the request lives. The refresh runs only while the flag is still set
    // and the generation still matches, so it never revives a cleared flag and
    // never refreshes a newer reopen's fence.
    const keepAlive = setInterval(() => {
      void executionWorkspacesSvc
        .refreshReopenPendingConsumption({
          workspaceId: workspace.id,
          expectedGeneration: generation,
        })
        .then((result) => {
          // The fence is no longer ours: a clear removed the flag, or a newer
          // reopen or an archive raised the generation. Stop the keepalive so it
          // does not re-stamp another owner's row.
          if (!result.refreshed) clearInterval(keepAlive);
        })
        .catch((err) => {
          // A transient database error must not stop the keepalive. Keep the
          // interval so the next tick retries before the grace period elapses.
          logger.warn(
            { err, issueId: issue.id, executionWorkspaceId: workspace.id },
            "failed to refresh the reopen-pending flag for an in-flight request",
          );
        });
    }, REOPEN_PENDING_REFRESH_INTERVAL_MS);
    // Do not keep the event loop alive for the keepalive alone.
    keepAlive.unref?.();
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearInterval(keepAlive);
      const status = finalIssueStatus();
      if (typeof status === "string" && !isClosedIssueStatus(status)) return;
      const actor = getActorInfo(req);
      void clearReopenPendingConsumptionWithRetry({
        workspaceId: workspace.id,
        issue: { id: issue.id, companyId: issue.companyId },
        actor: { agentId: actor.agentId, actorType: actor.actorType },
        expectedGeneration: generation,
      });
    };
    res.once("finish", settle);
    res.once("close", settle);
  }

  // Clear the reopen-pending flag with a bounded retry. The response already
  // ended when this runs, so it is a background best-effort. A transient database
  // error must not strand the flag: while the flag stays set, the terminal reaper
  // skips the workspace and the archive route rejects it, so the rebuilt worktree
  // leaks. The clear is idempotent, so a retry after a partial failure is safe.
  // The method returns { cleared: false } without an error when the flag is
  // already clear, so that path does not retry.
  async function clearReopenPendingConsumptionWithRetry(input: {
    workspaceId: string;
    issue: { id: string; companyId: string };
    actor: { agentId: string | null; actorType: string };
    expectedGeneration: number;
  }): Promise<void> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await executionWorkspacesSvc.clearReopenPendingConsumptionForUnconsumedReopen(
          input,
        );
        return;
      } catch (err) {
        if (attempt >= maxAttempts) {
          logger.error(
            {
              err,
              issueId: input.issue.id,
              executionWorkspaceId: input.workspaceId,
              attempts: attempt,
            },
            "failed to clear the reopen-pending flag after an unconsumed reopen; the rebuilt worktree may leak until the flag clears",
          );
          return;
        }
        logger.warn(
          {
            err,
            issueId: input.issue.id,
            executionWorkspaceId: input.workspaceId,
            attempt,
          },
          "retry the clear of the reopen-pending flag after an unconsumed reopen",
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 250));
      }
    }
  }

  async function destroyReusableSandboxLeasesForTerminalIssue(issue: {
    id: string;
    companyId: string;
    status: string;
    executionWorkspaceId?: string | null;
  }) {
    try {
      await environmentRuntime.destroyReusableSandboxLeases({
        companyId: issue.companyId,
        issueId: issue.id,
        executionWorkspaceId: issue.executionWorkspaceId ?? null,
        failureReason: `issue_terminal_${issue.status}`,
      });
    } catch (err) {
      logger.warn(
        {
          err,
          issueId: issue.id,
          executionWorkspaceId: issue.executionWorkspaceId ?? null,
        },
        "failed to destroy reusable sandbox leases for terminal issue",
      );
    }
  }

  const narrowReadContextGetPatterns: readonly RegExp[] = [
    /^\/issues\/[^/]+\/(?:comments|work-products|attachments|interactions|feedback-votes|feedback-traces|runner-goal)\/?$/,
    /^\/issues\/[^/]+\/(?:watchdog|external-objects|external-object-summary|approvals|accepted-plan-decompositions)\/?$/,
    /^\/issues\/[^/]+\/comments\/[^/]+\/?$/,
    /^\/issues\/[^/]+\/documents(?:\/[^/]+(?:\/(?:annotations|revisions(?:\/[^/]+)?))?)?\/?$/,
  ];

  async function resolveIssueRouteId(req: Request, rawId: string): Promise<string> {
    const identifier = normalizeIssueReferenceIdentifier(rawId);
    if (identifier) {
      if (
        (
          (req.method === "GET" && narrowReadContextGetPatterns.some((pattern) => pattern.test(req.path)))
          || (req.method === "POST" && /^\/issues\/[^/]+\/read\/?$/.test(req.path))
        )
        && typeof svc.getReadAccessContextById === "function"
      ) {
        const context = await memoizeIssueReadAccessContext(
          req,
          identifier,
          () => svc.getReadAccessContextById(identifier),
        );
        if (context) {
          void memoizeIssueReadAccessContext(req, context.id, () => Promise.resolve(context));
          return context.id;
        }
        return rawId;
      }
      if (
        req.method === "GET"
        && /^\/issues\/[^/]+\/queued-comments\/?$/.test(req.path)
        && typeof (db as { select?: unknown })?.select === "function"
      ) {
        const context = await memoizeQueuedCommentsIssueContext(
          req,
          identifier,
          () => readQueuedCommentsIssueContext(db, identifier),
        );
        if (context) {
          void memoizeQueuedCommentsIssueContext(req, context.id, () => Promise.resolve(context));
          return context.id;
        }
        return rawId;
      }
      if (
        req.method === "GET"
        && /^\/issues\/[^/]+\/(?:chat-handoffs|pending-questions|decision-receipts)\/?$/.test(req.path)
      ) {
        const receiptsSvc = conversationDecisionReceiptsService(db);
        if (typeof receiptsSvc.getConversationAccessContext === "function") {
          const context = await memoizeConversationAccessContext(
            req,
            identifier,
            () => receiptsSvc.getConversationAccessContext(identifier),
          );
          if (context) {
            void memoizeConversationAccessContext(req, context.id, () => Promise.resolve(context));
            return context.id;
          }
          return rawId;
        }
      }
      const issue = req.method === "GET"
        ? await memoizeIssueRead(req, identifier, () => svc.getByIdentifier(identifier))
        : await svc.getByIdentifier(identifier);
      if (issue) {
        // Seed the per-request memo under the resolved UUID so the route
        // handler's `getIssueById(req, req.params.id)` does not re-read the
        // entire issue, labels, and watchdogs a second time.
        if (req.method === "GET") {
          void memoizeIssueRead(req, issue.id, () => Promise.resolve(issue));
        }
        return issue.id;
      }
    }
    return rawId;
  }

  async function resolveIssueProjectAndGoal(issue: {
    companyId: string;
    projectId: string | null;
    goalId: string | null;
  }, options: { workspaceProvider?: boolean } = {}) {
    const projectPromise = issue.projectId
      ? projectsSvc.getById(issue.projectId, options)
      : Promise.resolve(null);
    const directGoalPromise = issue.goalId
      ? goalsSvc.getById(issue.goalId)
      : Promise.resolve(null);
    const [project, directGoal] = await Promise.all([
      projectPromise,
      directGoalPromise,
    ]);

    if (directGoal && directGoal.companyId === issue.companyId) {
      return { project, goal: directGoal };
    }

    const projectGoalId = project?.goalId ?? project?.goalIds[0] ?? null;
    if (projectGoalId) {
      const projectGoal = await goalsSvc.getById(projectGoalId);
      if (projectGoal && projectGoal.companyId === issue.companyId) {
        return { project, goal: projectGoal };
      }
    }

    if (!issue.projectId) {
      const defaultGoal = await goalsSvc.getDefaultCompanyGoal(issue.companyId);
      return { project, goal: defaultGoal };
    }

    return { project, goal: null };
  }

  function compactIssueProjectWorkspace(
    workspace: ProjectWorkspace | null | undefined,
  ) {
    if (!workspace) return null;
    return {
      id: workspace.id,
      companyId: workspace.companyId,
      projectId: workspace.projectId,
      name: workspace.name,
      sourceType: workspace.sourceType,
      cwd: workspace.cwd,
      repoUrl: workspace.repoUrl,
      repoRef: workspace.repoRef,
      defaultRef: workspace.defaultRef,
      visibility: workspace.visibility,
      setupCommand: workspace.setupCommand,
      cleanupCommand: workspace.cleanupCommand,
      remoteProvider: workspace.remoteProvider,
      remoteWorkspaceRef: workspace.remoteWorkspaceRef,
      sharedWorkspaceKey: workspace.sharedWorkspaceKey,
      runtimeConfig: workspace.runtimeConfig,
      isPrimary: workspace.isPrimary,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  function compactIssueProject(
    project: Awaited<ReturnType<typeof resolveIssueProjectAndGoal>>["project"],
    options?: { redactGoals?: boolean },
  ) {
    if (!project) return null;
    const redactGoals = options?.redactGoals === true;
    return {
      id: project.id,
      companyId: project.companyId,
      urlKey: project.urlKey,
      goalId: redactGoals ? null : project.goalId,
      goalIds: redactGoals ? [] : project.goalIds,
      goals: redactGoals ? [] : project.goals,
      name: project.name,
      description: project.description,
      visibility: project.visibility,
      personalOwnerUserId: project.personalOwnerUserId,
      status: project.status,
      leadAgentId: project.leadAgentId,
      targetDate: project.targetDate,
      color: project.color,
      icon: project.icon,
      env: null,
      pauseReason: project.pauseReason,
      pausedAt: project.pausedAt,
      executionWorkspacePolicy: project.executionWorkspacePolicy,
      codebase: project.codebase,
      workspaces: (project.workspaces ?? []).map(compactIssueProjectWorkspace),
      primaryWorkspace: compactIssueProjectWorkspace(project.primaryWorkspace),
      managedByPlugin: project.managedByPlugin ?? null,
      taskCount: project.taskCount,
      budget: project.budget,
      archivedAt: project.archivedAt,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  function compactIssueRuntimeService(service: WorkspaceRuntimeService) {
    return {
      id: service.id,
      companyId: service.companyId,
      projectId: service.projectId,
      projectWorkspaceId: service.projectWorkspaceId,
      executionWorkspaceId: service.executionWorkspaceId,
      issueId: service.issueId,
      scopeType: service.scopeType,
      scopeId: service.scopeId,
      serviceName: service.serviceName,
      status: service.status,
      lifecycle: service.lifecycle,
      reuseKey: service.reuseKey,
      command: service.command,
      cwd: service.cwd,
      port: service.port,
      url: service.url,
      provider: service.provider,
      providerRef: service.providerRef,
      ownerAgentId: service.ownerAgentId,
      startedByRunId: service.startedByRunId,
      lastUsedAt: service.lastUsedAt,
      startedAt: service.startedAt,
      stoppedAt: service.stoppedAt,
      healthStatus: service.healthStatus,
      exposure: service.exposure ?? null,
      configIndex: service.configIndex ?? null,
    };
  }

  function compactIssueExecutionWorkspace(
    workspace: ExecutionWorkspace | null,
  ) {
    if (!workspace) return null;
    return {
      id: workspace.id,
      companyId: workspace.companyId,
      projectId: workspace.projectId,
      projectWorkspaceId: workspace.projectWorkspaceId,
      sourceIssueId: workspace.sourceIssueId,
      mode: workspace.mode,
      strategyType: workspace.strategyType,
      name: workspace.name,
      status: workspace.status,
      deliveryState: workspace.deliveryState,
      cwd: workspace.cwd,
      repoUrl: workspace.repoUrl,
      baseRef: workspace.baseRef,
      branchName: workspace.branchName,
      providerType: workspace.providerType,
      providerRef: workspace.providerRef,
      derivedFromExecutionWorkspaceId:
        workspace.derivedFromExecutionWorkspaceId,
      lastUsedAt: workspace.lastUsedAt,
      openedAt: workspace.openedAt,
      closedAt: workspace.closedAt,
      cleanupEligibleAt: workspace.cleanupEligibleAt,
      cleanupReason: workspace.cleanupReason,
      config: workspace.config
        ? {
            environmentId: workspace.config.environmentId,
            provisionCommand: workspace.config.provisionCommand,
            runtimeProvisionCommand: workspace.config.runtimeProvisionCommand,
            teardownCommand: workspace.config.teardownCommand,
            cleanupCommand: workspace.config.cleanupCommand,
            workspaceRuntime: workspace.config.workspaceRuntime,
            desiredState: workspace.config.desiredState,
            serviceStates: workspace.config.serviceStates,
          }
        : null,
      metadata: null,
      runtimeServices: (workspace.runtimeServices ?? [])
        .filter(
          (service) =>
            service.status === "provisioning" ||
            service.status === "starting" ||
            service.status === "running",
        )
        .map(compactIssueRuntimeService),
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for all /issues/:id routes
  router.param("id", async (req, res, next, rawId) => {
    try {
      req.params.id = await resolveIssueRouteId(req, rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for company-scoped attachment routes.
  router.param("issueId", async (req, res, next, rawId) => {
    try {
      req.params.issueId = await resolveIssueRouteId(req, rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Common malformed path when companyId is empty in "/api/companies/{companyId}/issues".
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error:
        "Missing companyId in path. Use /api/companies/{companyId}/issues.",
    });
  });

  router.get("/companies/:companyId/search/extract", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({
        error: "Company search is outside this actor's authorization boundary",
      });
      return;
    }
    const parsedQuery = companySearchExtractQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error:
          parsedQuery.error.issues[0]?.message ??
          "Invalid extract search query",
      });
      return;
    }
    const rateLimit = searchRateLimiter.consume(
      companySearchRateLimitActor(req, companyId),
    );
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().extract(companyId, parsedQuery.data, {
      issueReadCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(result);
  });

  router.get("/companies/:companyId/search", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({
        error: "Company search is outside this actor's authorization boundary",
      });
      return;
    }
    const parsedQuery = companySearchQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error: parsedQuery.error.issues[0]?.message ?? "Invalid search query",
      });
      return;
    }
    let query = parsedQuery.data;
    if (query.assigneeUserId === "me") {
      if (req.actor.type !== "board" || !req.actor.userId) {
        res
          .status(403)
          .json({ error: "assigneeUserId=me requires user authentication" });
        return;
      }
      query = { ...query, assigneeUserId: req.actor.userId };
    }
    const rateLimit = searchRateLimiter.consume(
      companySearchRateLimitActor(req, companyId),
    );
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().search(companyId, query, {
      issueReadCondition: await issueReadSqlCondition(db, req.actor),
      projectReadCondition: await projectReadSqlCondition(db, req.actor),
    });
    res.json(result);
  });

  router.get("/companies/:companyId/issues/summaries", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const parsed = issueSummariesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: `ids must contain one to ${ISSUE_SUMMARIES_MAX_IDS} comma-separated UUIDs; navigation=true is the only optional parameter` });
      return;
    }
    if (parsed.data.navigation && req.actor.type !== "board") {
      res.status(403).json({ error: "Navigation summaries require board authentication" });
      return;
    }
    const timing = createIssueSummariesTiming({
      navigation: Boolean(parsed.data.navigation),
      idCount: parsed.data.ids.length,
    });
    const [readCondition, boardShape, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      resolveBoardIssueReadShape(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));
    const readShape = boardShape && req.actor.type === "board" && req.actor.userId
      ? { boardShape, userId: req.actor.userId }
      : null;
    const rows = await timing.time("summaries", () =>
      listIssueSummaries(db, companyId, parsed.data.ids, readCondition, readShape),
    );
    const visible = canReadCompanyScope
      ? rows
      : await timing.time("filter", () => filterIssuesForActor(req, rows));
    const visibleIds = new Set(visible.map((row) => row.id));
    // Blocked rows carry glyph-only blocker state so every task view resolves
    // the same glyph (covered → "in queue") as the task pane. At most ISSUE_SUMMARIES_MAX_IDS IDs.
    const [navigation, blockerAttention] = await Promise.all([
      parsed.data.navigation
        ? timing.time("navigation", () =>
            listIssueNavigationState(
              db,
              companyId,
              visible.map((row) => row.id),
              readCondition,
              getActorInfo(req).actorId,
              readShape,
            ),
          )
        : Promise.resolve(null),
      timing.time("blocker_attention", () =>
        listIssueStatusBlockerAttention(db, companyId, visible, async (ids) => {
          const readable = new Set<string>();
          const remaining: string[] = [];
          for (const id of ids) {
            if (visibleIds.has(id)) readable.add(id);
            else remaining.push(id);
          }
          if (remaining.length > 0) {
            const authzRows = await listIssueReadAuthzRows(db, companyId, remaining, readCondition, readShape);
            const allowedRows = canReadCompanyScope
              ? authzRows
              : await filterIssuesForActor(req, authzRows);
            for (const row of allowedRows) {
              readable.add(row.id);
            }
          }
          return readable;
        }),
      ),
    ]);
    const summaries: IssueSummary[] = visible.map((row) => {
      const attention = blockerAttention.get(row.id);
      return {
        id: row.id,
        companyId: row.companyId,
        title: row.title,
        identifier: row.identifier,
        status: row.status as IssueSummary["status"],
        displayStatus: row.displayStatus,
        updatedAt: row.updatedAt,
        externalConversationState: row.externalConversationState,
        ...(navigation ? { parentId: row.parentId, ...navigation.get(row.id) } : {}),
        ...(attention ? { blockerAttention: attention } : {}),
      };
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Server-Timing", timing.header());
    res.json(summaries);
  });

  function stripIssueClaimTokenHash<T extends Record<string, unknown>>(
    row: T,
  ): Omit<T, "claimTokenHash"> {
    if (!("claimTokenHash" in row)) {
      return row as Omit<T, "claimTokenHash">;
    }
    const { claimTokenHash: _claimTokenHash, ...safe } = row as T & {
      claimTokenHash?: unknown;
    };
    return safe;
  }

  async function resolveVisibleChannelPathsForIssues(
    req: Request,
    companyId: string,
    rows: ReadonlyArray<{ channelId?: string | null }>,
  ): Promise<Map<string, string>> {
    const channelIds = [
      ...new Set(
        rows
          .map((row) => row.channelId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    if (channelIds.length === 0) {
      return new Map();
    }

    const channelRows = await db
      .select({
        id: channels.id,
        companyId: channels.companyId,
        path: channels.path,
        visibility: channels.visibility,
        createdByUserId: channels.createdByUserId,
        createdByAgentId: channels.createdByAgentId,
      })
      .from(channels)
      .where(
        and(eq(channels.companyId, companyId), inArray(channels.id, channelIds)),
      );
    if (channelRows.length === 0) {
      return new Map();
    }

    let headlessActor: Awaited<ReturnType<typeof resolveHeadlessActor>>;
    try {
      headlessActor = await resolveHeadlessActor(db, req, companyId, {
        requiredAction: "read",
      });
    } catch {
      return new Map();
    }

    const inaccessibleIds = new Set(
      await findInaccessibleChannelIds(db, companyId, headlessActor, channelRows),
    );
    const visible = new Map<string, string>();
    for (const channel of channelRows) {
      if (!inaccessibleIds.has(channel.id)) {
        visible.set(channel.id, channel.path);
      }
    }
    return visible;
  }

  async function resolveVisibleChannelPathForIssue(
    req: Request,
    issue: { companyId: string; channelId?: string | null },
  ): Promise<string | null> {
    if (!issue.channelId) return null;
    const paths = await resolveVisibleChannelPathsForIssues(
      req,
      issue.companyId,
      [issue],
    );
    return paths.get(issue.channelId) ?? null;
  }

  /** `GET /issues/:id?view=core`, shared with the chat bootstrap. */
  async function readIssueCore<
    T extends Parameters<typeof documentsSvc.getIssueDocumentPayload>[0] & {
      id: string;
      companyId: string;
      projectId?: string | null;
      channelId?: string | null;
    },
  >(
    req: Request,
    issue: T,
    time: <R>(phase: "documents" | "work_products", read: () => Promise<R>) => Promise<R> = (_phase, read) => read(),
    preloaded?: {
      documentPayload?: Awaited<ReturnType<typeof documentsSvc.getIssueDocumentPayload>>;
      workProducts?: Awaited<ReturnType<typeof workProductsSvc.listForIssue>>;
      channelPath?: string | null;
    },
  ) {
    const [documentPayload, workProducts, channelPath, standardTrust] = await Promise.all([
      preloaded?.documentPayload !== undefined
        ? Promise.resolve(preloaded.documentPayload)
        : time("documents", () => documentsSvc.getIssueDocumentPayload(issue)),
      preloaded?.workProducts !== undefined
        ? Promise.resolve(preloaded.workProducts)
        : time("work_products", () => workProductsSvc.listForIssue(issue.id, { companyId: issue.companyId })),
      preloaded && "channelPath" in preloaded
        ? Promise.resolve(preloaded.channelPath ?? null)
        : resolveVisibleChannelPathForIssue(req, issue),
      isStandardTrustRequest(db, req, issue.companyId),
    ]);
    return {
      ...stripIssueClaimTokenHash(issue),
      ...(standardTrust ? {} : { goalId: null }),
      ...documentPayload,
      workProducts,
      channelPath,
    };
  }

  /**
   * What the task chat reads before its first frame, for up to ten tasks, in
   * the exact shapes of the individual task endpoints. Read-only: no activity,
   * no break-glass. Unreadable tasks are omitted like `/issues/summaries`.
   */
  router.get("/companies/:companyId/issues/chat-bootstrap", async (req, res) => {
    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "batch_issues" });
    await timing.run(async () => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (isTaskBridgeKeyActor(req)) {
        res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
        return;
      }
      const parsed = issueChatBootstrapQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "ids must be the only query parameter and contain one to ten comma-separated task UUIDs or identifiers" });
        return;
      }
      const items = await readIssueChatBootstrapItems({
        companyId,
        refs: parsed.data.ids,
        ...(typeof svc.getByRefsInCompany === "function"
          ? { resolveBatch: (refs) => timing.time("resolve", () => svc.getByRefsInCompany(companyId, refs)) }
          : {
              resolve: (ref) =>
                timing.time("resolve", () => (isUuidLike(ref) ? svc.getById(ref) : svc.getByIdentifier(ref))),
            }),
        filterReadable: (rows) => timing.time("filter", () => filterIssuesForActor(req, rows)),
        readBatch: (readableIssues, concurrency) =>
          timing.time("batch", () => readChatBootstrapPayloads(req, companyId, readableIssues, concurrency)),
      });
      timing.setAttributes({
        "chat_bootstrap.requested_count": parsed.data.ids.length,
        "chat_bootstrap.item_count": items.length,
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", timing.header());
      res.json({ items });
    });
  });

  /**
   * The single-task chat bootstrap, for a hard load of a task URL before the
   * page knows its company. The same item as the batch route; 404 when the
   * task is missing or unreadable. Read-only and without break-glass. The
   * issue-detail ETag middleware skips this path, so it is never a 304.
   */
  // `:ref`, not `:id`: the `id` param hook rewrites identifiers to UUIDs, and
  // the item must echo the caller's reference.
  router.get("/issues/:ref/chat-bootstrap", async (req, res) => {
    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "single_issue" });
    await timing.run(async () => {
      const raw = (req.params.ref as string).trim();
      const ref = isUuidLike(raw) ? raw.toLowerCase() : normalizeIssueReferenceIdentifier(raw);
      if (!ref) {
        res.status(404).json(issueNotFoundBody(req));
        return;
      }
      const issue = await timing.time("resolve", () =>
        getAccessibleResource(req, res, getIssueById(req, ref), "Issue not found", issueNotFoundBody(req)),
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue, { finalForAgents: true }))) return;
      const payload = await readChatBootstrapPayload(req, issue, undefined, timing);
      timing.setAttributes({
        "chat_bootstrap.is_conversation": Boolean(issue.conversationAgentId),
        "chat_bootstrap.comment_count": payload.recentComments.comments.length,
        "chat_bootstrap.activity_count": payload.recentActivity.length,
        "chat_bootstrap.run_count": payload.recentRuns.length,
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", timing.header());
      res.json({ ref, ...payload });
    });
  });

  /**
   * Google Workspace tool reviews carry the owner's Google data in their
   * previews; a Paperclip support session never receives them.
   */
  async function withoutGoogleReviewsForSupportSession<T extends { id: string }>(req: Request, companyId: string, interactions: T[]) {
    if (!isCloudSupportSession(req.actor)) return interactions;
    const google = await interactionsCarryingGoogleWorkspaceAction(db, companyId, interactions.map(interaction => interaction.id));
    return interactions.filter(interaction => !google.has(interaction.id));
  }

  type ChatBootstrapPreloaded = {
    documentPayload?: Awaited<ReturnType<typeof documentsSvc.getIssueDocumentPayload>>;
    workProducts?: Awaited<ReturnType<typeof workProductsSvc.listForIssue>>;
    channelPath?: string | null;
    interactions?: Awaited<ReturnType<ReturnType<typeof issueThreadInteractionService>["listForIssue"]>>;
    attachments?: Array<ReturnType<typeof withContentPath>>;
    presence?: Awaited<ReturnType<typeof issueRunPresence.presenceForIssue>>;
    recentComments?: Awaited<ReturnType<typeof readRecentComments>>;
    commentInputFacts?: Awaited<ReturnType<typeof activitySvc.inputFactsForIssue>>;
    recentActivity?: Awaited<ReturnType<typeof activitySvc.withActorNames<Awaited<ReturnType<typeof activitySvc.forIssue>>[number]>>>;
    recentRuns?: Awaited<ReturnType<typeof activitySvc.runsForIssue>>;
  };

  /**
   * Batch shared per-issue tables (documents, work products, attachments,
   * interactions, live run presence, and channel paths) in one query per table
   * across all readable tasks, then fan out the remaining per-task reads.
   */
  async function readChatBootstrapPayloads(
    req: Request,
    companyId: string,
    readableIssues: Array<NonNullable<Awaited<ReturnType<typeof svc.getById>>>>,
    concurrency: number,
  ) {
    if (readableIssues.length === 0) {
      return new Map<string, Awaited<ReturnType<typeof readChatBootstrapPayload>>>();
    }
    if (readableIssues.length === 1) {
      const only = readableIssues[0]!;
      return new Map([[only.id, await readChatBootstrapPayload(req, only)]]);
    }
    const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
    const issueIds = readableIssues.map((issue) => issue.id);
    const conversationIssueIds = new Set(
      readableIssues.filter((issue) => Boolean(issue.conversationAgentId)).map((issue) => issue.id),
    );
    const interactionsSvc = issueThreadInteractionService(db);

    const readBatchedCommentsAndFacts = async () => {
      const {
        commentWindowsByIssue,
        swarmMarkers: swarmMarkersByIssue,
        redactor: redactForIssueInBatch,
        inputFacts: inputFactsByIssue,
      } = await readRecentCommentWindowsWithSidecarsForIssues(db, companyId, readableIssues, {
        loadSwarmMarkers: (inputs) =>
          loadAntigravitySwarmCommentMarkersForIssues(db, companyId, inputs.swarmCandidateIssueIds, {
            actorIds: inputs.swarmCandidateActorIds,
            minCreatedAt: inputs.minSwarmCandidateCreatedAt,
          }),
        prepareRedactor: (inputs) => runRedactions.prepareRedactorForIssues(companyId, inputs.redactionIssueIds),
        loadInputFacts: (inputs) =>
          activitySvc.inputFactsForIssues(companyId, inputs.commentIdsByIssue, {
            minCreatedAtByIssue: inputs.minCreatedAtByIssue,
          }),
        loadReferencedAttachments: (comments) =>
          loadReferencedAttachmentsForRequest(req, companyId, comments, new Set(issueIds)),
      });

      const emptyMarkers: ReadonlySet<string> = new Set<string>();
      const recentCommentsByIssue = new Map<string, Awaited<ReturnType<typeof readRecentComments>>>();
      for (const issue of readableIssues) {
        const window = commentWindowsByIssue.get(issue.id)!;
        const comments = applyAntigravitySwarmMarkers(
          window.comments,
          swarmMarkersByIssue.get(issue.id) ?? emptyMarkers,
        );
        const payload = window.conversation
          ? {
              comments,
              latestCommentId: window.latestCommentId,
              oldestCommentId: window.oldestCommentId,
              hasMore: window.hasMore,
            }
          : {
              comments,
              latestCommentId: window.latestCommentId,
              hasMore: window.hasMore,
            };
        recentCommentsByIssue.set(issue.id, redactForIssueInBatch(issue.id, payload));
      }
      return { recentCommentsByIssue, inputFactsByIssue };
    };

    const readBatchedRecentActivity = async () => {
      const rawByIssue = await activitySvc.forIssues(companyId, issueIds, 50);
      const flatEntries: Array<{ issueId: string; count: number }> = [];
      const flatRows: Array<Awaited<ReturnType<typeof activitySvc.forIssue>>[number]> = [];
      for (const issueId of issueIds) {
        const rows = rawByIssue.get(issueId) ?? [];
        flatEntries.push({ issueId, count: rows.length });
        for (const row of rows) flatRows.push(row);
      }
      const namedFlat = flatRows.length > 0
        ? await activitySvc.withActorNames(
            await redactUnauthorizedRecordActivityRows(
              db,
              req.actor,
              companyId,
              await withoutGoogleActivityDetailsForSupportSession(db, req.actor, companyId, flatRows),
            ),
          )
        : [];
      const namedByIssue = new Map<string, typeof namedFlat>();
      let offset = 0;
      for (const { issueId, count } of flatEntries) {
        namedByIssue.set(issueId, namedFlat.slice(offset, offset + count));
        offset += count;
      }
      return namedByIssue;
    };

    const limitBatch = createChatBootstrapConcurrencyLimiter(concurrency);
    const presencePromise = limitBatch(() =>
      issueRunPresence.presenceForIssues(companyId, readableIssues),
    );
    const executionProjectionsPromise = presencePromise.then((byIssue) => {
      const merged = new Map<
        string,
        Awaited<ReturnType<typeof issueRunPresence.presenceForIssue>>["executionProjections"] extends Map<string, infer V> ? V : never
      >();
      for (const presence of byIssue.values()) {
        for (const [runId, projection] of presence.executionProjections) {
          merged.set(runId, projection);
        }
      }
      return merged;
    });
    executionProjectionsPromise.catch(() => {});
    const [
      presenceByIssue,
      { recentCommentsByIssue, inputFactsByIssue },
      recentActivityByIssue,
      recentRunsByIssue,
      documentPayloadsByIssue,
      workProductsByIssue,
      attachmentsByIssue,
      rawInteractionsByIssue,
      channelPathsByChannelId,
    ] = await Promise.all([
      presencePromise,
      limitBatch(readBatchedCommentsAndFacts),
      limitBatch(readBatchedRecentActivity),
      limitBatch(() =>
        activitySvc.runsForIssues(companyId, issueIds, viewerUserId, 2, {
          skipLivenessBackfill: true,
          precomputedExecutionProjections: executionProjectionsPromise,
          precomputedExecutionProjectionsLiveOnly: true,
          conversationIssueIds,
        }),
      ),
      limitBatch(() => documentsSvc.getIssueDocumentPayloads(companyId, readableIssues)),
      limitBatch(() => workProductsSvc.listForIssues(companyId, issueIds)),
      limitBatch(() => svc.listAttachmentsForIssues(companyId, issueIds)),
      limitBatch(() => interactionsSvc.listForIssues(companyId, readableIssues)),
      limitBatch(() => resolveVisibleChannelPathsForIssues(req, companyId, readableIssues)),
    ]);
    let googleInteractionIds: Set<string> | null = null;
    if (isCloudSupportSession(req.actor)) {
      const allInteractionIds = [...rawInteractionsByIssue.values()].flatMap((rows) => rows.map((row) => row.id));
      googleInteractionIds = allInteractionIds.length > 0
        ? await interactionsCarryingGoogleWorkspaceAction(db, companyId, allInteractionIds)
        : new Set<string>();
    }
    const payloadEntries = await Promise.all(
      readableIssues.map(async (issue) => {
        const rawInteractions = rawInteractionsByIssue.get(issue.id) ?? [];
        const filteredInteractions = googleInteractionIds
          ? rawInteractions.filter((interaction) => !googleInteractionIds!.has(interaction.id))
          : rawInteractions;
        const payload = await readChatBootstrapPayload(req, issue, {
          documentPayload: documentPayloadsByIssue.get(issue.id),
          workProducts: workProductsByIssue.get(issue.id) ?? [],
          channelPath: issue.channelId ? (channelPathsByChannelId.get(issue.channelId) ?? null) : null,
          interactions: filteredInteractions,
          attachments: (attachmentsByIssue.get(issue.id) ?? []).map(withContentPath),
          presence: presenceByIssue.get(issue.id),
          recentComments: recentCommentsByIssue.get(issue.id),
          commentInputFacts: inputFactsByIssue.get(issue.id) ?? [],
          recentActivity: recentActivityByIssue.get(issue.id) ?? [],
          recentRuns: recentRunsByIssue.get(issue.id) ?? [],
        });
        return [issue.id, payload] as const;
      }),
    );
    return new Map(payloadEntries);
  }

  /**
   * One task's chat bootstrap payload, shared by the batch and single-task
   * routes. Each field is the payload of the named single endpoint; the caller
   * has already resolved the task and authorized the read.
   */
  async function readChatBootstrapPayload<
    TIssue extends {
      id: string;
      companyId: string;
      projectId?: string | null;
      status: string;
      description: string | null;
      channelId?: string | null;
      assigneeAgentId: string | null;
      executionRunId: string | null;
      executionWorkspaceId: string | null;
      conversationAgentId?: string | null;
    },
  >(
    req: Request,
    issue: TIssue,
    preloaded?: ChatBootstrapPreloaded,
    timing?: ChatBootstrapTiming,
  ) {
    const timePhase = <T>(
      phase: Parameters<ChatBootstrapTiming["time"]>[0],
      read: () => Promise<T>,
    ): Promise<T> => (timing ? timing.time(phase, read) : read());
    const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
    const withoutGoogleRuns = <T extends object>(rows: T[], runIdOf: (row: T) => string) =>
      withoutGoogleRunContentForSupportSession(db, req.actor, issue.companyId, rows, runIdOf);
    const presencePromise = preloaded?.presence
      ? Promise.resolve(preloaded.presence)
      : timePhase("presence", () => issueRunPresence.presenceForIssue(issue));
    const readSingleCommentsAndFacts = async () => {
      const {
        commentWindowsByIssue,
        swarmMarkers: swarmMarkersByIssue,
        redactor: redactForIssue,
        inputFacts: inputFactsByIssue,
      } = await readRecentCommentWindowsWithSidecarsForIssues(
        db,
        issue.companyId,
        [issue],
        {
          loadSwarmMarkers: (inputs) =>
            loadAntigravitySwarmCommentMarkersForIssues(db, issue.companyId, inputs.swarmCandidateIssueIds, {
              actorIds: inputs.swarmCandidateActorIds,
              minCreatedAt: inputs.minSwarmCandidateCreatedAt,
            }),
          prepareRedactor: (inputs) => runRedactions.prepareRedactorForIssues(issue.companyId, inputs.redactionIssueIds),
          loadInputFacts: (inputs) =>
            activitySvc.inputFactsForIssues(issue.companyId, inputs.commentIdsByIssue, {
              minCreatedAtByIssue: inputs.minCreatedAtByIssue,
            }),
          loadReferencedAttachments: (comments) =>
            loadReferencedAttachmentsForRequest(req, issue.companyId, comments, new Set([issue.id])),
        },
        timing,
      );
      const window = commentWindowsByIssue.get(issue.id)!;
      const comments = applyAntigravitySwarmMarkers(
        window.comments,
        swarmMarkersByIssue.get(issue.id) ?? new Set<string>(),
      );
      const payload = window.conversation
        ? {
            comments,
            latestCommentId: window.latestCommentId,
            oldestCommentId: window.oldestCommentId,
            hasMore: window.hasMore,
          }
        : {
            comments,
            latestCommentId: window.latestCommentId,
            hasMore: window.hasMore,
          };
      const commentInputFacts = inputFactsByIssue.get(issue.id) ?? [];
      return {
        recentComments: redactForIssue(issue.id, payload),
        commentInputFacts,
      };
    };
    const readSingleRecentActivity = async () => {
      if (typeof activitySvc.forIssueWithActorNames === "function") {
        const rows = await activitySvc.forIssueWithActorNames(issue.companyId, issue.id, 50);
        const filtered = await withoutGoogleActivityDetailsForSupportSession(db, req.actor, issue.companyId, rows);
        return redactUnauthorizedRecordActivityRows(db, req.actor, issue.companyId, filtered);
      }
      const rows = await activitySvc.forIssue(issue.id, 50, issue.companyId);
      const filtered = await withoutGoogleActivityDetailsForSupportSession(db, req.actor, issue.companyId, rows);
      const redacted = await redactUnauthorizedRecordActivityRows(db, req.actor, issue.companyId, filtered);
      return activitySvc.withActorNames(redacted);
    };
    const conversationIssueIds = issue.conversationAgentId ? new Set([issue.id]) : new Set<string>();
    const [issueCore, recentCommentsAndFacts, recentActivity, recentRuns, interactions, attachments, presence] = await Promise.all([
      timePhase("core", () =>
        readIssueCore(
          req,
          issue,
          timing
            ? (phase, read) => timing.timeSpanOnly(phase === "documents" ? "core.documents" : "core.work_products", read)
            : undefined,
          preloaded,
        ),
      ),
      preloaded?.recentComments !== undefined && preloaded?.commentInputFacts !== undefined
        ? Promise.resolve({
            recentComments: preloaded.recentComments,
            commentInputFacts: preloaded.commentInputFacts,
          })
        : timePhase("comments", readSingleCommentsAndFacts),
      preloaded?.recentActivity !== undefined
        ? Promise.resolve(preloaded.recentActivity)
        : timePhase("activity", readSingleRecentActivity),
      timePhase("runs", () =>
        (preloaded?.recentRuns !== undefined
          ? Promise.resolve(preloaded.recentRuns)
          : activitySvc.runsForIssue(issue.companyId, issue.id, viewerUserId, 2, undefined, {
              skipLivenessBackfill: true,
              precomputedExecutionProjections: presencePromise.then((result) => result.executionProjections),
              precomputedExecutionProjectionsLiveOnly: true,
              conversationIssueIds,
            })
        ).then((rows) => withoutGoogleRuns(rows, (run) => run.runId)),
      ),
      preloaded?.interactions !== undefined
        ? Promise.resolve(preloaded.interactions)
        : timePhase("interactions", () =>
            issueThreadInteractionService(db)
              .listForIssue(issue.id, issue)
              .then((rows) => withoutGoogleReviewsForSupportSession(req, issue.companyId, rows)),
          ),
      preloaded?.attachments !== undefined
        ? Promise.resolve(preloaded.attachments)
        : timePhase("attachments", () => svc.listAttachments(issue.id, issue.companyId).then((rows) => rows.map(withContentPath))),
      presencePromise.then(async (result) => ({
        liveRuns: await withoutGoogleRuns<(typeof result.liveRuns)[number]>(result.liveRuns, (run) => run.id),
        activeRun: result.activeRun && (await withoutGoogleRuns([result.activeRun], (run) => run.id))[0]!,
      })),
    ]);
    return {
      issue: issueCore,
      recentComments: recentCommentsAndFacts.recentComments,
      commentInputFacts: recentCommentsAndFacts.commentInputFacts,
      recentActivity,
      recentRuns,
      interactions: interactions.map(presentReviewQuestion),
      attachments,
      liveRuns: presence.liveRuns,
      activeRun: presence.activeRun,
    };
  }

  async function prepareIssueListForActor(
    req: Request,
    companyId: string,
    listFilters: IssueFilters,
    view: string | undefined,
    options: {
      reportPagination?: boolean;
      listOptions?: IssueListOptions;
      canReadCompanyScope?: boolean;
      timing?: ReturnType<typeof createIssueListTiming>;
      skipEtag?: boolean;
      includeTaskGroups?: boolean;
    } = {},
  ): Promise<IssueListPreparedResponse> {
    const timing = options.timing;
    const time = <T>(
      phase: Parameters<ReturnType<typeof createIssueListTiming>["time"]>[0],
      read: () => Promise<T>,
    ): Promise<T> => (timing ? timing.time(phase, read) : read());
    const compactView = view === "compact" || view === "index" || view === "rows";
    const canReadCompanyScope = options.canReadCompanyScope ?? await time("access", () => actorCanReadCompanyScope(req, companyId));
    // Pagination describes the raw query page. An actor whose rows are filtered
    // after the query (for example a low-trust agent) gets no pagination: the
    // raw page's cursor and has-more state would reveal tasks it cannot read.
    const pageLimit = options.reportPagination && canReadCompanyScope && typeof listFilters.limit === "number"
      ? listFilters.limit
      : null;

    type DownstreamEnrichment = {
      interruptions: Awaited<ReturnType<typeof taskInterruptionPresentations>>;
      handoffStates: Awaited<ReturnType<typeof listSuccessfulRunHandoffStates>>;
      recoveryActionByIssue: Awaited<ReturnType<typeof recoveryActionsSvc.listActiveForIssues>>;
      channelPaths: Map<string, string> | null;
    };
    const startDownstreamEnrichment = (
      targetRows: Array<{
        id: string;
        companyId: string;
        status: string;
        assigneeAgentId: string | null;
        projectId: string | null;
        channelId?: string | null;
      }>,
    ): Promise<DownstreamEnrichment> => {
      const targetIds = targetRows.map((issue) => issue.id);
      if (targetIds.length === 0) {
        return Promise.resolve({
          interruptions: new Map(),
          handoffStates: new Map(),
          recoveryActionByIssue: new Map(),
          channelPaths: compactView ? null : new Map(),
        });
      }
      return Promise.all([
        time("interruptions", () =>
          taskInterruptionPresentations(
            db,
            companyId,
            targetRows,
            timing
              ? {
                  observePhase: (phase, read, attrs) =>
                    timing.subphase(`interruptions.${phase}`, read, attrs),
                }
              : undefined,
          ),
        ),
        time("handoff", () =>
          listSuccessfulRunHandoffStates(
            db,
            companyId,
            targetIds,
            timing
              ? {
                  observePhase: (phase, read, attrs) =>
                    timing.subphase(`handoff.${phase}`, read, attrs),
                }
              : undefined,
          ),
        ),
        time("recovery", () => recoveryActionsSvc.listActiveForIssues(companyId, targetIds)),
        compactView
          ? Promise.resolve(null)
          : time("channels", () => resolveVisibleChannelPathsForIssues(req, companyId, targetRows)),
      ]).then(([interruptions, allHandoffStates, recoveryActionByIssue, channelPaths]) => ({
        interruptions,
        handoffStates: withoutHandoffTextForSupportSession(req.actor, allHandoffStates),
        recoveryActionByIssue,
        channelPaths,
      }));
    };

    const overlappedDownstream: { promise: Promise<DownstreamEnrichment> | null } = { promise: null };
    // Probe one row past the page so a capped response can say more exist.
    // Compact projections (`toCompactIssue`) never include `displayStatus`, so skip
    // its correlated subqueries when rendering compact/index/rows views.
    const baseListOptions: IssueListOptions = {
      ...options.listOptions,
      ...(compactView ? { omitDisplayStatus: true } : {}),
      ...(options.listOptions?.timePhase ? {} : timing ? { timePhase: timing.listPhases } : {}),
      // When company scope is already enforced in SQL (`readCondition`), overlap
      // independent Wave 4 reads (interruptions/handoff/recovery/channels) with
      // `svc.list`'s Wave 3 enrichment queries as soon as the page rows arrive.
      ...(canReadCompanyScope && view !== "index"
        ? {
            onPageRows: (probedPageRows) => {
              const targetRows =
                pageLimit !== null && probedPageRows.length > pageLimit
                  ? probedPageRows.slice(0, pageLimit)
                  : probedPageRows;
              const promise = startDownstreamEnrichment(targetRows);
              promise.catch(() => {});
              overlappedDownstream.promise = promise;
            },
          }
        : {}),
    };
    let probedResult: Awaited<ReturnType<typeof svc.list>>;
    try {
      probedResult = await time("list", () =>
        svc.list(
          companyId,
          pageLimit === null ? listFilters : { ...listFilters, limit: pageLimit + 1 },
          baseListOptions,
        ),
      );
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    const hasMore = pageLimit !== null && probedResult.length > pageLimit;
    const rawResult = await withoutGoogleActiveRunsForSupportSession(db, req.actor, companyId,
      hasMore ? probedResult.slice(0, pageLimit!) : probedResult);
    // An id cursor is valid only when the query is ordered by id alone.
    // oneChildPerParent orders by parentId first, so it pages by offset.
    const cursorOrder = listFilters.sortField === "id"
      && listFilters.sortDir === "asc"
      && !listFilters.offset
      && !listFilters.oneChildPerParent;
    const pagination: IssueListPagination | undefined = pageLimit === null ? undefined : {
      limit: pageLimit,
      hasMore,
      nextOffset: hasMore && !listFilters.afterId ? (listFilters.offset ?? 0) + pageLimit : null,
      nextAfterId: hasMore && cursorOrder ? rawResult[rawResult.length - 1]?.id ?? null : null,
    };
    let visibleRows: typeof rawResult;
    try {
      visibleRows = canReadCompanyScope
        ? rawResult
        : await time("filter", () => filterIssuesForActor(req, rawResult));
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    let result: typeof visibleRows;
    let standardTrust: boolean;
    try {
      [result, standardTrust] = await Promise.all([
        time("redact_edges", () => redactIssueRelationEdgesOnRows(req, companyId, visibleRows)),
        isStandardTrustRequest(db, req, companyId),
      ]);
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    if (!standardTrust) {
      result = result.map((row) => ({ ...row, goalId: null }));
    }
    if (view === "index") {
      const body = result.map((issue) =>
        toCompactIssue(issue, { listProjection: "index" }),
      );
      const serialized = options.skipEtag ? null : serializeCompactIssueList(body);
      return {
        kind: "compact",
        body,
        etag: serialized?.etag ?? "",
        ...(serialized ? { serializedBody: serialized.serializedBody, bodyBytes: serialized.bodyBytes } : {}),
        cacheControl: "private, must-revalidate",
        pagination,
        serverTimingPhases: timing?.phases(),
      };
    }
    const {
      interruptions,
      handoffStates,
      recoveryActionByIssue,
      channelPaths,
    } = await (overlappedDownstream.promise ?? startDownstreamEnrichment(result));
    const issuesWithActiveRecovery = result.filter((issue) => recoveryActionByIssue.has(issue.id));
    if (issuesWithActiveRecovery.length > 0) {
      const actor = getActorInfo(req);
      await time("revalidate_recovery", () =>
        Promise.all(
          issuesWithActiveRecovery.map(async (issue) => {
            const activeRecoveryAction = recoveryActionByIssue.get(issue.id) ?? null;
            if (!activeRecoveryAction) return;
            const revalidated = await revalidateActiveSourceRecoveryForRead({
              issue,
              trigger: "read_projection",
              actor,
              activeRecoveryAction,
            });
            if (revalidated) recoveryActionByIssue.set(issue.id, revalidated);
            else recoveryActionByIssue.delete(issue.id);
          }),
        ),
      );
    }
    if (compactView) {
      const compactResult = result.map((issue) =>
        toCompactIssue(issue, {
          activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, recoveryActionByIssue.get(issue.id) ?? null),
          interruption: interruptions.get(issue.id) ?? null,
          successfulRunHandoff: handoffStates.get(issue.id) ?? null,
          ...(view === "rows" ? { listProjection: "rows" as const } : {}),
        }),
      );
      const serialized = options.skipEtag ? null : serializeCompactIssueList(compactResult);
      return {
        kind: "compact",
        body: compactResult,
        etag: serialized?.etag ?? "",
        ...(serialized ? { serializedBody: serialized.serializedBody, bodyBytes: serialized.bodyBytes } : {}),
        cacheControl: "private, must-revalidate",
        pagination,
        serverTimingPhases: timing?.phases(),
      };
    }
    const resolvedChannelPaths = channelPaths ?? new Map<string, string>();
    const taskGroups = options.includeTaskGroups && req.actor.type === "board" && req.actor.userId && result.length > 0
      ? await loadTaskGroups(db, {
          companyId,
          taskIds: result.map((issue) => issue.id),
          viewerUserId: req.actor.userId,
          readable: listFilters.readCondition ?? sql`true`,
        })
      : null;
    return {
      kind: "full",
      body: result.map((issue) => {
        const groupState = taskGroups?.get(issue.id);
        return {
          ...stripIssueClaimTokenHash(issue),
          channelPath: issue.channelId ? (resolvedChannelPaths.get(issue.channelId) ?? null) : null,
          successfulRunHandoff: handoffStates.get(issue.id) ?? null,
          activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, recoveryActionByIssue.get(issue.id) ?? null),
          interruption: interruptions.get(issue.id) ?? null,
          ...(groupState ? { taskGroup: groupState.group, taskGroupReason: groupState.reason } : {}),
        };
      }),
      pagination,
      serverTimingPhases: timing?.phases(),
    };
  }

  async function handleInboxMineSnapshot(req: Request, res: Response, companyId: string) {
    const startedAt = Date.now();
    const timing = createInboxMineTiming();
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    if (Object.keys(req.query).length > 0) {
      res.status(400).json({ error: "The Mine snapshot does not accept query parameters" });
      return;
    }
    const userId = req.actor.userId;
    if (!userId) throw new HttpError(401, "A signed-in user is required");
    const [readCondition, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));
    const listFilters: IssueFilters = {
      readCondition, touchedByUserId: userId, touchedCandidates: "participation", inboxArchivedByUserId: userId,
      status: INBOX_MINE_ISSUE_STATUS_FILTER, listProjection: "index",
      sortField: "updated", sortDir: "desc", limit: 100,
      includeRoutineExecutions: true, includeLiveDescendantSummary: true,
    };
    const readCompact = async (filters: IssueFilters, projection: "index" | "rows", listOptions?: IssueListOptions) => {
      const prepared = await prepareIssueListForActor(req, companyId, filters, projection, {
        listOptions,
        canReadCompanyScope,
        skipEtag: true,
      });
      if (prepared.kind !== "compact") throw new Error("Expected compact inbox rows");
      return prepared.body;
    };
    const requestKey = issueListRequestKey({ req, companyId, normalizedQuery: { view: "mine-snapshot" }, route: "GET /api/companies/:companyId/inbox/mine" });
    const coordinated = await coordinateIssueListGet({
      req, companyId, requestKey, allowTtlCache: false, retireOnCompanyChange: true, diagnostics: opts.issueListDiagnostics,
      compute: async () => {
        const body = { companyId, userId, ...await readInboxMine({
          loadIssues: (issueOpts) => timing.time("issues", () => readCompact(listFilters, "index", {
            timePhase: timing.listPhases,
            ...(canReadCompanyScope && issueOpts?.onPageRows
              ? { onPageRowRefs: issueOpts.onPageRows }
              : {}),
          })),
          loadFailures: (failureOpts) => timing.time("failures", async () => {
            if (!canReadCompanyScope) throw new HttpError(403, "Run telemetry is outside this actor's authorization boundary");
            const runs = latestFailedRunsByAgent(await heartbeat.list(companyId, undefined, 200, { summary: true, latestFailuresOnly: true }));
            if (runs.length === 0) return [];
            const preloadedRegistries = readPreloadedHeartbeatRunRedactions(runs);
            const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
            const redactPromise = runRedactions.prepareRedactorForRuns(
              companyId,
              runs.map((run) => run.id),
              viewerUserId,
              preloadedRegistries ? { preloadedRegistries } : undefined,
            );
            redactPromise.catch(() => {});
            const [decisions, hiddenRuns] = await Promise.all([
              getHeartbeatRunReadDecisions(db, access, req.actor, runs, {
                verifiedCompanyScopeReadId: companyId,
              }),
              runsHiddenFromSupportSession(db, req.actor, companyId, runs.map((run) => run.id)),
            ]);
            const authorizedRuns = runs.map((run, index) =>
              decisions[index] && !hiddenRuns.has(run.id) ? run : redactHeartbeatRunListRow(run),
            );
            failureOpts?.onCandidateRuns?.(authorizedRuns);
            const redact = await redactPromise;
            return redact(authorizedRuns);
          }),
          loadContext: (ids, projection) => timing.time(projection === "index" ? "parents" : "failure_context", () => readCompact({
            readCondition, issueIds: ids, listProjection: projection, sortField: "id", sortDir: "asc", limit: 100, includeRoutineExecutions: true,
          }, projection)),
          sourceError: (error, source) => {
            logger.warn({ err: error, companyId, source }, "inbox source read failed");
            return {
              status: error instanceof HttpError ? error.status : 503,
              message: error instanceof HttpError && error.status < 500 ? error.message
                : source === "failures" ? "Could not load failed runs" : "Could not load task context",
            };
          },
        }) };
        // Requests that coalesce onto this read report its phases too.
        return { kind: "inbox" as const, body, serverTimingPhases: timing.phases() };
      },
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Paperclip-Request-Cache", coordinated.cacheStatus);
    res.setHeader("Server-Timing", timing.header(
      coordinated.response?.kind === "inbox" ? coordinated.response.serverTimingPhases : undefined,
    ));
    if (!coordinated.response) {
      res.setHeader("Retry-After", String(coordinated.retryAfterSeconds ?? 1));
      res.status(429).json({ error: "Too many concurrent issue-list requests for this actor/client", retryAfterSeconds: coordinated.retryAfterSeconds ?? 1 });
      return;
    }
    const serializedBody = JSON.stringify(coordinated.response.body);
    logIssueListRequest({ req, res, companyId, requestKey, startedAt, cacheStatus: coordinated.cacheStatus,
      bodyBytes: Buffer.byteLength(serializedBody, "utf8"), etagOutcome: "none", identicalInFlightCount: coordinated.identicalInFlightCount });
    res.type("application/json").send(serializedBody);
  }

  router.get("/companies/by-prefix/:companyPrefix/inbox/mine", async (req, res) => {
    assertAuthenticated(req);
    assertBoard(req);
    if (!req.actor.userId) throw new HttpError(401, "A signed-in user is required");
    if (Object.keys(req.query).length > 0) {
      res.status(400).json({ error: "The Mine snapshot does not accept query parameters" });
      return;
    }
    const normalizedPrefix = String(req.params.companyPrefix ?? "").trim().toUpperCase();
    if (!normalizedPrefix || normalizedPrefix.length > 32) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const [company] = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.issuePrefix, normalizedPrefix))
      .limit(1);
    if (!company || !hasCompanyAccess(req, company.id)) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    await handleInboxMineSnapshot(req, res, company.id);
  });

  router.get("/companies/:companyId/inbox/mine", async (req, res) => {
    await handleInboxMineSnapshot(req, res, req.params.companyId as string);
  });

  router.get("/companies/:companyId/issues", async (req, res) => {
    const startedAt = Date.now();
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({
        error: "Task bridge keys cannot use company-wide issue list APIs",
      });
      return;
    }
    const assigneeUserFilterRaw = req.query.assigneeUserId as
      string | undefined;
    const touchedByUserFilterRaw = req.query.touchedByUserId as
      string | undefined;
    const inboxArchivedByUserFilterRaw = req.query.inboxArchivedByUserId as
      string | undefined;
    const unreadForUserFilterRaw = req.query.unreadForUserId as
      string | undefined;
    if (req.query.includeReadState !== undefined && !["true", "false"].includes(req.query.includeReadState as string)) {
      res.status(400).json({ error: "includeReadState must be true or false" });
      return;
    }
    const includeReadState = req.query.includeReadState === "true";
    if (includeReadState && req.actor.type !== "board") {
      res.status(403).json({ error: "includeReadState requires board authentication" });
      return;
    }
    const assigneeUserId =
      assigneeUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : assigneeUserFilterRaw;
    const touchedByUserId =
      touchedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : touchedByUserFilterRaw;
    const inboxArchivedByUserId =
      inboxArchivedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : inboxArchivedByUserFilterRaw;
    const unreadForUserId =
      unreadForUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : unreadForUserFilterRaw;
    const rawLimit = req.query.limit as string | undefined;
    const parsedLimit =
      rawLimit !== undefined && /^\d+$/.test(rawLimit)
        ? Number.parseInt(rawLimit, 10)
        : null;
    const limit =
      parsedLimit === null
        ? ISSUE_LIST_DEFAULT_LIMIT
        : clampIssueListLimit(parsedLimit);
    const rawOffset = req.query.offset as string | undefined;
    const parsedOffset =
      rawOffset !== undefined && /^\d+$/.test(rawOffset)
        ? Number.parseInt(rawOffset, 10)
        : null;
    const attention = req.query.attention as string | undefined;
    const sortField = req.query.sortField as string | undefined;
    const sortDir = req.query.sortDir as string | undefined;
    const view = req.query.view as string | undefined;
    const issueIds = typeof req.query.ids === "string" ? [...new Set(req.query.ids.split(","))] : undefined;
    const parentIds = typeof req.query.parentIds === "string" ? [...new Set(req.query.parentIds.split(","))] : undefined;
    const oneChildPerParent = parseOptionalBooleanQuery(req.query.oneChildPerParent);
    if (oneChildPerParent === null || (oneChildPerParent && (view !== "index" || !parentIds))) {
      res.status(400).json({ error: "oneChildPerParent must be a boolean and requires view=index with parentIds" });
      return;
    }
    if (req.query.ids !== undefined && (!issueIds?.length || issueIds.length > 100 || issueIds.some((id) => !z.string().uuid().safeParse(id).success))) {
      res.status(400).json({ error: "ids must contain one to 100 comma-separated UUIDs" });
      return;
    }
    if (req.query.parentIds !== undefined && (!parentIds?.length || parentIds.length > 100 || parentIds.some((id) => !z.string().uuid().safeParse(id).success))) {
      res.status(400).json({ error: "parentIds must contain one to 100 comma-separated UUIDs" });
      return;
    }
    if ((issueIds || parentIds) && (attention || (view !== "index" && view !== "rows"))) {
      res.status(400).json({ error: "ids and parentIds require view=index or view=rows without attention" });
      return;
    }
    const inboxArchive = req.query.inboxArchive;
    if (inboxArchive !== undefined && ((inboxArchive !== "include" && inboxArchive !== "archived") || attention)) {
      res.status(400).json({ error: "inboxArchive must be include or archived and cannot be used with attention" });
      return;
    }
    if (inboxArchive && (req.actor.type !== "board" || !req.actor.userId)) {
      res.status(403).json({ error: "inboxArchive requires board authentication" });
      return;
    }
    const hasPlanDocument = parseOptionalBooleanQuery(
      req.query.hasPlanDocument,
    );
    const includeParticipatedTasks = parseOptionalBooleanQuery(req.query.includeParticipatedTasks);
    if (includeParticipatedTasks === null) {
      res.status(400).json({ error: "includeParticipatedTasks must be true or false when provided" });
      return;
    }
    if (includeParticipatedTasks && (req.actor.type !== "board" || !req.actor.userId)) {
      res.status(403).json({ error: "includeParticipatedTasks requires user authentication" });
      return;
    }
    const includeAgentCreatedTasks = parseOptionalBooleanQuery(req.query.includeAgentCreatedTasks);
    if (includeAgentCreatedTasks === null) {
      res.status(400).json({ error: "includeAgentCreatedTasks must be true or false when provided" });
      return;
    }
    const includeLiveDescendantSummary = parseOptionalBooleanQuery(
      req.query.includeLiveDescendantSummary,
    );
    const assigneeAgentFilterRaw = req.query.assigneeAgentId;
    let assigneeAgentId: string | null | undefined;
    const rawUpdatedSince = req.query.updatedSince as string | undefined;
    const rawUpdatedBefore = req.query.updatedBefore as string | undefined;
    const scopeQuery = parseIssueListScopeQueryParam(req.query.scope);
    if (!scopeQuery.ok) {
      res.status(400).json({ error: scopeQuery.error });
      return;
    }

    if (
      assigneeUserFilterRaw === "me" &&
      (!assigneeUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "assigneeUserId=me requires user authentication" });
      return;
    }
    if (
      touchedByUserFilterRaw === "me" &&
      (!touchedByUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "touchedByUserId=me requires user authentication" });
      return;
    }
    if (
      inboxArchivedByUserFilterRaw === "me" &&
      (!inboxArchivedByUserId || req.actor.type !== "board")
    ) {
      res.status(403).json({
        error: "inboxArchivedByUserId=me requires user authentication",
      });
      return;
    }
    if (
      unreadForUserFilterRaw === "me" &&
      (!unreadForUserId || req.actor.type !== "board")
    ) {
      res
        .status(403)
        .json({ error: "unreadForUserId=me requires user authentication" });
      return;
    }
    if (attention !== undefined && attention !== "blocked") {
      res
        .status(400)
        .json({ error: "attention must be 'blocked' when provided" });
      return;
    }
    if (view !== undefined && !["compact", "index", "rows"].includes(view)) {
      res.status(400).json({ error: "view must be compact, index, or rows when provided" });
      return;
    }
    if (
      rawLimit !== undefined &&
      (parsedLimit === null ||
        !Number.isInteger(parsedLimit) ||
        parsedLimit <= 0)
    ) {
      res.status(400).json({
        error: `limit must be a positive integer up to ${ISSUE_LIST_MAX_LIMIT}`,
      });
      return;
    }
    if (
      rawOffset !== undefined &&
      (parsedOffset === null ||
        !Number.isInteger(parsedOffset) ||
        parsedOffset < 0)
    ) {
      res.status(400).json({ error: "offset must be a non-negative integer" });
      return;
    }
    if (sortField !== undefined && sortField !== "updated" && sortField !== "created" && sortField !== "id") {
      res
        .status(400)
        .json({ error: "sortField must be 'updated', 'created', or 'id' when provided" });
      return;
    }
    if (sortDir !== undefined && sortDir !== "asc" && sortDir !== "desc") {
      res
        .status(400)
        .json({ error: "sortDir must be 'asc' or 'desc' when provided" });
      return;
    }
    if (hasPlanDocument === null) {
      res
        .status(400)
        .json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }
    if (includeLiveDescendantSummary === null) {
      res.status(400).json({
        error:
          "includeLiveDescendantSummary must be true or false when provided",
      });
      return;
    }
    if (assigneeAgentFilterRaw !== undefined) {
      if (typeof assigneeAgentFilterRaw !== "string") {
        res
          .status(422)
          .json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
      const normalizedAssigneeAgentFilter = assigneeAgentFilterRaw.trim();
      if (normalizedAssigneeAgentFilter.length === 0) {
        assigneeAgentId = undefined;
      } else if (normalizedAssigneeAgentFilter.toLowerCase() === "null") {
        assigneeAgentId = null;
      } else if (isUuidLike(normalizedAssigneeAgentFilter)) {
        assigneeAgentId = normalizedAssigneeAgentFilter;
      } else {
        res
          .status(422)
          .json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
    }
    if (
      rawUpdatedSince !== undefined &&
      !Number.isFinite(new Date(rawUpdatedSince).getTime())
    ) {
      res.status(400).json({
        error: "updatedSince must be a valid ISO 8601 timestamp when provided",
      });
      return;
    }
    if (
      rawUpdatedBefore !== undefined &&
      !Number.isFinite(new Date(rawUpdatedBefore).getTime())
    ) {
      res.status(400).json({
        error: "updatedBefore must be a valid ISO 8601 timestamp when provided",
      });
      return;
    }
    const uuidQuery = parseIssueListUuidQueryParams(req.query);
    if (!uuidQuery.ok) {
      res.status(422).json({ error: uuidQuery.error });
      return;
    }
    const uuidFilters = uuidQuery.values;
    const channelIds =
      req.query.channel !== undefined
        ? await resolveCanonicalChannelListFilter(
            db,
            req,
            companyId,
            req.query.channel,
          )
        : undefined;
    const kvLabelFilters =
      req.query.kvLabel !== undefined
        ? parseCanonicalKvLabelFilters(req.query.kvLabel)
        : undefined;
    const offset = parsedOffset ?? 0;
    const viewDimension: IssueListViewDimension =
      view === "index" || view === "rows" || view === "compact" ? view : "full";
    const timing = createIssueListTiming({
      view: viewDimension,
      hasIds: Boolean(issueIds?.length),
    });
    const [readCondition, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));

    const listFilters: IssueFilters = {
      issueIds,
      parentIds,
      channelIds,
      kvLabelFilters,
      oneChildPerParent,
      listProjection: view === "index" || view === "rows" ? view : undefined,
      readCondition,
      attention: attention === "blocked" ? "blocked" : undefined,
      status: req.query.status as string | string[] | undefined,
      displayStatus: req.query.displayStatus as string | string[] | undefined,
      scope: scopeQuery.value,
      assigneeAgentId,
      participantAgentId: uuidFilters.participantAgentId,
      assigneeUserId,
      touchedByUserId,
      inboxArchivedByUserId,
      inboxArchive: inboxArchive && req.actor.type === "board" && req.actor.userId
        ? { mode: inboxArchive, userId: req.actor.userId }
        : undefined,
      unreadForUserId,
      readStateForUserId: includeReadState ? getActorInfo(req).actorId : undefined,
      projectId: uuidFilters.projectId,
      workspaceId: uuidFilters.workspaceId,
      executionWorkspaceId: uuidFilters.executionWorkspaceId,
      parentId: uuidFilters.parentId ?? uuidFilters.parentIssueId,
      descendantOf: uuidFilters.descendantOf,
      createdFromIssueId: uuidFilters.createdFromIssueId,
      labelId: uuidFilters.labelId,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" ||
        req.query.includeRoutineExecutions === "1",
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" ||
        req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" ||
        req.query.includePluginOperations === "1",
      includeBlockedBy:
        req.query.includeBlockedBy === "true" ||
        req.query.includeBlockedBy === "1",
      includeBlockedInboxAttention:
        req.query.includeBlockedInboxAttention === "true" ||
        req.query.includeBlockedInboxAttention === "1",
      includeAgentCreatedTasks,
      creationVisibilityUserId: includeParticipatedTasks === true && req.actor.type === "board" ? req.actor.userId : undefined,
      includeLiveDescendantSummary: includeLiveDescendantSummary === true,
      hasPlanDocument,
      q: req.query.q as string | undefined,
      limit,
      offset,
      sortField: sortField === "updated" || sortField === "created" || sortField === "id" ? sortField : undefined,
      afterId: req.query.afterId as string | undefined,
      sortDir: sortDir === "asc" || sortDir === "desc" ? sortDir : undefined,
      updatedSince: rawUpdatedSince,
      updatedBefore: rawUpdatedBefore,
    };
    // readCondition is a Drizzle SQL object with cyclic internal references;
    // actor identity already scopes the coordinator key, so only serializable
    // request filters belong in its normalized query.
    const includeTaskGroups =
      req.query.includeTaskGroup === "true" ||
      req.query.includeTaskGroup === "1";
    const { readCondition: _readCondition, ...requestKeyFilters } = listFilters;
    const requestKey = issueListRequestKey({
      req,
      companyId,
      normalizedQuery: {
        ...requestKeyFilters,
        includeTaskGroups,
        view,
      },
    });
    const coordinated = await coordinateIssueListGet({
      req,
      companyId,
      requestKey,
      // The new collection projections must reflect read/archive/undo mutations
      // immediately. Keep in-flight coalescing and ETags, without a stale TTL body.
      allowTtlCache: view === "compact" && !inboxArchive,
      diagnostics: opts.issueListDiagnostics,
      compute: async () => {
        return prepareIssueListForActor(req, companyId, listFilters, view, {
          reportPagination: true,
          canReadCompanyScope,
          timing,
          includeTaskGroups,
        });
      },
    });

    res.setHeader("X-Paperclip-Request-Cache", coordinated.cacheStatus);
    res.setHeader(
      "Server-Timing",
      timing.header(
        coordinated.response && coordinated.response.kind !== "inbox"
          ? coordinated.response.serverTimingPhases
          : undefined,
      ),
    );
    if (!coordinated.response) {
      const body = {
        error: "Too many concurrent issue-list requests for this actor/client",
        retryAfterSeconds: coordinated.retryAfterSeconds ?? 1,
      };
      res.setHeader("Retry-After", String(body.retryAfterSeconds));
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: "retry",
        bodyBytes: estimatedJsonBytes(body),
        etagOutcome: "none",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      res.status(429).json(body);
      return;
    }

    if (coordinated.response.kind !== "inbox") {
      setIssueListPaginationHeaders(res, coordinated.response.pagination);
    }
    if (coordinated.response.kind === "compact") {
      res.setHeader("Cache-Control", coordinated.response.cacheControl);
      res.setHeader("ETag", coordinated.response.etag);
      const etagMatched = requestMatchesEtag(
        req.header("if-none-match"),
        coordinated.response.etag,
      );
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: coordinated.cacheStatus,
        bodyBytes: etagMatched
          ? 0
          : (coordinated.response.bodyBytes ?? estimatedJsonBytes(coordinated.response.body)),
        etagOutcome: etagMatched ? "not_modified" : "fresh",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      if (etagMatched) {
        res.status(304).end();
        return;
      }
      if (coordinated.response.serializedBody !== undefined) {
        res.type("application/json").send(coordinated.response.serializedBody);
      } else {
        res.json(coordinated.response.body);
      }
      return;
    }

    logIssueListRequest({
      req,
      res,
      companyId,
      requestKey,
      startedAt,
      cacheStatus: coordinated.cacheStatus,
      bodyBytes: estimatedJsonBytes(coordinated.response.body),
      etagOutcome: "none",
      identicalInFlightCount: coordinated.identicalInFlightCount,
    });
    res.json(coordinated.response.body);
  });

  router.get("/companies/:companyId/issues/count", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({
        error: "Task bridge keys cannot use company-wide issue count APIs",
      });
      return;
    }
    const attention = req.query.attention as string | undefined;
    const hasPlanDocument = parseOptionalBooleanQuery(
      req.query.hasPlanDocument,
    );
    if (attention !== "blocked") {
      res
        .status(400)
        .json({ error: "issues/count currently requires attention=blocked" });
      return;
    }
    if (req.query.limit !== undefined || req.query.offset !== undefined) {
      res
        .status(400)
        .json({ error: "issues/count does not accept limit or offset" });
      return;
    }
    if (hasPlanDocument === null) {
      res
        .status(400)
        .json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }

    const countUuidQuery = parseIssueListUuidQueryParams(req.query);
    if (!countUuidQuery.ok) {
      res.status(422).json({ error: countUuidQuery.error });
      return;
    }
    const countUuidFilters = countUuidQuery.values;
    const countScopeQuery = parseIssueListScopeQueryParam(req.query.scope);
    if (!countScopeQuery.ok) {
      res.status(400).json({ error: countScopeQuery.error });
      return;
    }

    const countTiming = createIssueCountTiming({
      hasSearch: Boolean((req.query.q as string | undefined)?.trim()),
    });
    const [readCondition, canReadCompanyScope] = await countTiming.time("access", () =>
      Promise.all([
        issueReadSqlCondition(db, req.actor),
        actorCanReadCompanyScope(req, companyId),
      ]),
    );

    const blockedCountFilters = {
      readCondition,
      attention: "blocked",
      status: req.query.status as string | string[] | undefined,
      displayStatus: req.query.displayStatus as string | string[] | undefined,
      scope: countScopeQuery.value,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: countUuidFilters.participantAgentId,
      assigneeUserId: req.query.assigneeUserId as string | undefined,
      projectId: countUuidFilters.projectId,
      workspaceId: countUuidFilters.workspaceId,
      executionWorkspaceId: countUuidFilters.executionWorkspaceId,
      parentId: countUuidFilters.parentId ?? countUuidFilters.parentIssueId,
      descendantOf: countUuidFilters.descendantOf,
      createdFromIssueId: countUuidFilters.createdFromIssueId,
      labelId: countUuidFilters.labelId,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" ||
        req.query.includeRoutineExecutions === "1",
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" ||
        req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" ||
        req.query.includePluginOperations === "1",
      includeBlockedBy: true,
      includeBlockedInboxAttention: true,
      hasPlanDocument,
      q: req.query.q as string | undefined,
    } as const;

    if (!canReadCompanyScope) {
      const trustResolution =
        req.actor.type === "agent"
          ? await countTiming.time("access", () =>
              resolveAgentTrustForIssue(
                {
                  agentId: req.actor.agentId,
                  runId: req.actor.runId,
                },
                companyId,
                null,
              ),
            )
          : null;
      if (trustResolution?.kind === "denied") {
        throw forbidden(trustResolution.detail);
      }
      if (trustResolution?.kind === "low_trust_review") {
        const count = await svc.count(
          companyId,
          {
            ...blockedCountFilters,
            lowTrustBoundary: trustResolution.boundary,
          },
          { timePhase: countTiming.time },
        );
        res.setHeader("Server-Timing", countTiming.header());
        res.json({ count });
        return;
      }

      let offset = 0;
      let visibleCount = 0;
      while (true) {
        const rows = await countTiming.time("liveness", () =>
          svc.list(companyId, {
            ...blockedCountFilters,
            limit: ISSUE_LIST_MAX_LIMIT,
            offset,
          }),
        );
        visibleCount += (
          await countTiming.time("filter", () => filterIssuesForActor(req, rows))
        ).length;
        if (rows.length < ISSUE_LIST_MAX_LIMIT) break;
        offset += rows.length;
      }
      res.setHeader("Server-Timing", countTiming.header());
      res.json({ count: visibleCount });
      return;
    }

    const count = await svc.count(companyId, blockedCountFilters, {
      timePhase: countTiming.time,
    });
    res.setHeader("Server-Timing", countTiming.header());
    res.json({ count });
  });

  router.get("/companies/:companyId/labels", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.listLabels(companyId);
    res.json(result);
  });

  router.post(
    "/companies/:companyId/labels",
    validate(createIssueLabelSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const label = await svc.createLabel(companyId, req.body);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "label.created",
        entityType: "label",
        entityId: label.id,
        details: { name: label.name, color: label.color },
      });
      res.status(201).json(label);
    },
  );

  router.patch(
    "/labels/:labelId",
    validate(updateIssueLabelSchema),
    async (req, res) => {
      const labelId = req.params.labelId as string;
      const existing = await getAccessibleResource(
        req,
        res,
        svc.getLabelById(labelId),
        "Label not found",
      );
      if (!existing) return;
      const updated = await svc.updateLabel(labelId, req.body);
      if (!updated) {
        res.status(404).json({ error: "Label not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: updated.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "label.updated",
        entityType: "label",
        entityId: updated.id,
        details: {
          name: updated.name,
          labelKey: updated.labelKey,
          labelValue: updated.labelValue,
          color: updated.color,
        },
      });
      res.json(updated);
    },
  );

  router.delete("/labels/:labelId", async (req, res) => {
    const labelId = req.params.labelId as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getLabelById(labelId),
      "Label not found",
    );
    if (!existing) return;
    await requireDeletionApproval(db, req.actor, {
      companyId: existing.companyId, kind: "label", id: existing.id, name: existing.name,
      details: "The label is removed from every task. You cannot undo a delete.",
    });
    const removed = await svc.deleteLabel(labelId);
    if (!removed) {
      res.status(404).json({ error: "Label not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "label.deleted",
      entityType: "label",
      entityId: removed.id,
      details: { name: removed.name, color: removed.color },
    });
    res.json(removed);
  });

  router.get("/issues/:id/runner-goal", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const requestedAgentId =
      typeof req.query.agentId === "string" && req.query.agentId.trim()
        ? req.query.agentId.trim()
        : null;
    const goal = await runnerGoals.projection(
      issue.companyId,
      issue.id,
      requestedAgentId,
      { knownIssue: issue },
    );
    if (!goal) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    res.json(withoutGoalTextForSupportSession(req.actor, goal));
  });

  router.post(
    "/issues/:id/runner-goal/actions",
    validate(runnerGoalActionRequestSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (
        req.actor.type === "agent" &&
        req.actor.agentId !== req.body.agentId
      ) {
        res.status(403).json({
          error: "Agent can only control its own assigned session goal",
        });
        return;
      }
      if (req.actor.type !== "agent") assertBoard(req);
      if (!(await assertIssueWriteInfluenceAllowed(req, res, issue))) return;
      try {
        const accepted = await runnerGoals.act(
          issue.companyId,
          issue.id,
          req.body,
        );
        res.status(202).json(accepted);
      } catch (error) {
        if (error instanceof RunnerGoalConflictError) {
          res.status(409).json({
            error: error.code,
            current: error.projection,
          });
          return;
        }
        if (error instanceof RunnerGoalActionError) {
          res
            .status(
              error.code === "issue_not_found" ||
                error.code === "agent_not_found"
                ? 404
                : 422,
            )
            .json({
              error: error.message,
              code: error.code,
            });
          return;
        }
        throw error;
      }
    },
  );

  router.post("/issues/:id/context/compact", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, req.params.id as string),
      "Issue not found",
    );
    if (!issue) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    // An Agent Chat run starts only for the conversation's owner.
    if (issue.conversationAgentId) {
      if (req.actor.userId !== issue.conversationUserId)
        throw forbidden("Only the conversation owner can compact a chat agent's context");
    }
    try {
      const reading = await issueContextUsage(db, issue.companyId, issue);
      const accepted = await contextCompaction.request({
        companyId: issue.companyId,
        issue,
        userId: req.actor.userId,
        contextTokensBefore: reading?.usedTokens ?? null,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.context_compaction_requested",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          requestId: accepted.requestId,
          compactionRunId: accepted.runId,
          assigneeAgentId: issue.assigneeAgentId,
        },
      });
      res.status(202).json(accepted);
    } catch (error) {
      if (error instanceof ContextCompactionError) {
        const status = error.code === "agent_busy" || error.code === "already_pending" ? 409 : 422;
        res.status(status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  });

  router.get("/issues/:id/heartbeat-context", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const wakeCommentId =
      typeof req.query.wakeCommentId === "string" &&
      req.query.wakeCommentId.trim().length > 0
        ? req.query.wakeCommentId.trim()
        : null;

    const currentExecutionWorkspacePromise = issue.executionWorkspaceId
      ? executionWorkspacesSvc.getStoredById(issue.companyId, issue.executionWorkspaceId, { includeRuntimeServices: true })
      : Promise.resolve(null);
    const [
      { project, goal },
      ancestors,
      commentCursor,
      wakeComment,
      relations,
      blockerAttention,
      reviewAttention,
      scheduledRetry,
      attachments,
      continuationSummary,
      currentExecutionWorkspace,
      activeRecoveryAction,
      heartbeatChannelPath,
    ] = await Promise.all([
      resolveIssueProjectAndGoal(issue),
      svc.getAncestors(issue.id, { parentId: issue.parentId }),
      svc.getCommentCursor(issue.id),
      wakeCommentId ? svc.getComment(wakeCommentId) : null,
      svc.getRelationSummaries(issue.id),
      svc
        .listBlockerAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null),
      svc
        .listReviewAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null),
      svc.getCurrentScheduledRetry(issue.id),
      svc.listAttachments(issue.id, issue.companyId),
      documentsSvc.getIssueDocumentByKey(
        issue.id,
        ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      ),
      currentExecutionWorkspacePromise,
      recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      resolveVisibleChannelPathForIssue(req, issue),
    ]);
    const [visibleProject, standardTrust] = await Promise.all([
      visibleIssueProject(req, project),
      isStandardTrustRequest(db, req, issue.companyId),
    ]);
    const visibleGoal = standardTrust ? goal : null;
    const recoveryActionsByRelationIssue = await relationRecoveryActionMap(
      req.actor,
      recoveryActionsSvc,
      issue.companyId,
      relations,
    );
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const visibleRelations = await redactIssueRelationEdges(req, issue.companyId, relationsWithRecoveryActions);
    const revalidatedActiveRecoveryAction = await revalidateActiveSourceRecoveryForRead({
        issue,
        trigger: "read_projection",
        actor: getActorInfo(req),
        activeRecoveryAction,
      });
    const safeWakeComment =
      wakeComment && wakeComment.issueId === issue.id
        ? wakeComment
        : null;
    const safeContinuationSummary = continuationSummary;
    const planReviewContext = await buildPlanReviewContext({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      issueWorkMode: issue.workMode,
      includeForIssueComment: wakeCommentId !== null,
    });
    const documentReviewContext = await buildDocumentReviewContext({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      includeForIssueComment: wakeCommentId !== null,
    });

    const response = {
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        titleNeedsGeneration: issue.titleNeedsGeneration,
        description: issue.description,
        status: issue.status,
        workMode: issue.workMode,
        ...(blockerAttention ? { blockerAttention } : {}),
        ...(reviewAttention ? { reviewAttention } : {}),
        scheduledRetry,
        activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, revalidatedActiveRecoveryAction),
        priority: issue.priority,
        projectId: issue.projectId,
        channelId: issue.channelId ?? null,
        channelPath: heartbeatChannelPath,
        kvLabels: issue.kvLabels ?? {},
        resultSchemaRef: issue.resultSchemaRef ?? null,
        schemaBlocks: issue.schemaBlocks ?? [],
        goalId: standardTrust ? (visibleGoal?.id ?? issue.goalId) : null,
        parentId: issue.parentId,
        blockedBy: visibleRelations.blockedBy,
        blocks: visibleRelations.blocks,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        originKind: issue.originKind,
        originId: issue.originId,
        updatedAt: issue.updatedAt,
      },
      ancestors: ancestors.map((ancestor) => ({
        id: ancestor.id,
        identifier: ancestor.identifier,
        title: ancestor.title,
        status: ancestor.status,
        priority: ancestor.priority,
      })),
      project: visibleProject
        ? {
            id: visibleProject.id,
            name: visibleProject.name,
            status: visibleProject.status,
            targetDate: visibleProject.targetDate,
          }
        : null,
      goal: visibleGoal
        ? {
            id: visibleGoal.id,
            title: visibleGoal.title,
            status: visibleGoal.status,
            level: visibleGoal.level,
            parentId: visibleGoal.parentId,
          }
        : null,
      commentCursor,
      wakeComment: safeWakeComment,
      attachments: attachments.map((a) => ({
        id: a.id,
        filename: a.originalFilename,
        contentType: a.contentType,
        byteSize: a.byteSize,
        contentPath: withContentPath(a).contentPath,
        createdAt: a.createdAt,
      })),
      continuationSummary: safeContinuationSummary
        ? {
            key: safeContinuationSummary.key,
            title: safeContinuationSummary.title,
            body: safeContinuationSummary.body ?? "",
            latestRevisionId: safeContinuationSummary.latestRevisionId,
            latestRevisionNumber: safeContinuationSummary.latestRevisionNumber,
            updatedAt: safeContinuationSummary.updatedAt,
            sourceTrust: safeContinuationSummary.sourceTrust ?? null,
          }
        : null,
      planReviewContext,
      documentReviewContext,
      taskQuestionContext: await readTaskQuestionContext(db, {
        companyId: issue.companyId, issueId: issue.id,
        runId: req.actor.type === "agent" ? req.actor.runId : undefined,
        conversationMode: isConversation(issue),
      }),
      currentExecutionWorkspace: compactIssueExecutionWorkspace(
        currentExecutionWorkspace,
      ),
    };
    res.json(
      await runRedactions.redactForIssue(issue.companyId, issue.id, response),
    );
  });

  router.get("/issues/:id/diagnostics/blockers", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const diagnostic = await svc.getBlockerDiagnostics(issue.id);
    const visibleBlockers = await filterIssuesForActor(
      req,
      diagnostic.blockers,
    );
    const response = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: diagnostic.blockers,
      visibleBlockers,
      readiness: diagnostic.readiness,
      truncated: diagnostic.truncated,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        visibleBlockerCount: response.blockers.length,
        omittedUnauthorizedBlockerCount:
          response.omittedUnauthorizedBlockerCount,
        truncated: response.truncated,
      },
      "issue blocker diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/wakes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [wakeDiagnostic, blockerDiagnostic, includeInternalIds] =
      await Promise.all([
        svc.getWakeDiagnostics(issue.id),
        svc.getBlockerDiagnostics(issue.id),
        actorCanReadCompanyScope(req, issue.companyId),
      ]);
    const visibleBlockers = await filterIssuesForActor(
      req,
      blockerDiagnostic.blockers,
    );
    const blockerResponse = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: blockerDiagnostic.blockers,
      visibleBlockers,
      readiness: blockerDiagnostic.readiness,
      truncated: blockerDiagnostic.truncated,
    });
    const response = buildIssueWakeDiagnosticsResponse({
      issue,
      wakeRequests: wakeDiagnostic.wakeRequests,
      activityRecords: wakeDiagnostic.activityRecords,
      blockerDiagnostics: blockerResponse,
      truncatedWakeRequests: wakeDiagnostic.truncatedWakeRequests,
      truncatedActivityRecords: wakeDiagnostic.truncatedActivityRecords,
      includeInternalIds,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        wakeRequestCount: response.wakeRequestCount,
        activityRecordCount: response.activityRecordCount,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
      },
      "issue wake diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/subtree", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [diagnostic, includeInternalIds] = await Promise.all([
      svc.getSubtreeDiagnostics(issue.id),
      actorCanReadCompanyScope(req, issue.companyId),
    ]);
    const allBlockers = [...diagnostic.blockersByIssueId.values()].flat();
    const [visibleNodes, visibleBlockers] = await Promise.all([
      filterIssuesForActor(req, diagnostic.nodes),
      filterIssuesForActor(req, allBlockers),
    ]);
    const response = buildIssueSubtreeDiagnosticsResponse({
      issue,
      nodes: diagnostic.nodes,
      visibleNodes,
      blockersByIssueId: diagnostic.blockersByIssueId,
      visibleBlockers,
      readinessByIssueId: diagnostic.readinessByIssueId,
      wakeRequestsByIssueId: diagnostic.wakeRequestsByIssueId,
      activityRecordsByIssueId: diagnostic.activityRecordsByIssueId,
      truncatedNodes: diagnostic.truncatedNodes,
      truncatedDepth: diagnostic.truncatedDepth,
      truncatedBlockerIssueIds: diagnostic.truncatedBlockerIssueIds,
      truncatedWakeIssueIds: diagnostic.truncatedWakeIssueIds,
      truncatedActivityIssueIds: diagnostic.truncatedActivityIssueIds,
      includeInternalIds,
      caps: diagnostic.caps,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        nodeCount: response.nodeCount,
        omittedUnauthorizedNodeCount: response.omittedUnauthorizedNodeCount,
        edgeCount: response.edges.length,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
      },
      "issue subtree diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id", async (req, res) => {
    const timing = createIssueReadTiming();
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      timing.time("lookup", () => getIssueById(req, id)),
      "Issue not found",
      issueNotFoundBody(req),
    );
    if (!issue) return;
    let issueProjectReadable: boolean | null = null;
    const issueReadAllowed = await timing.time("authorization", async () => {
      if (req.actor.type === "agent" && req.actor.keyScope) {
        return assertIssueReadAllowed(req, res, issue, { finalForAgents: true });
      }
      const authResources: Parameters<typeof access.decideReads>[1] = [
        {
          type: "issue",
          companyId: issue.companyId,
          issueId: issue.id,
          projectId: issue.projectId,
          parentIssueId: issue.parentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          status: issue.status,
        },
        ...(issue.projectId
          ? [{
              type: "project" as const,
              companyId: issue.companyId,
              projectId: issue.projectId,
            }]
          : []),
      ];
      const decisions = await access.decideReads(req.actor, authResources);
      const decision = decisions[0];
      if (issue.projectId) {
        issueProjectReadable = Boolean(decisions[1]?.allowed);
      }
      if (decision?.allowed) return true;
      res.status(404).json(issueNotFoundBody(req));
      return false;
    });
    if (!issueReadAllowed) return;
    const commentCountFields = req.query.includeCommentCount === "true"
      ? timing.time("comment_count", async () => ({
          commentCount: await svc.countPostedComments(issue.companyId, issue.id),
        }))
      : null;
    if (req.query.view === "core") {
      const [core, counts] = await Promise.all([readIssueCore(req, issue, timing.time), commentCountFields]);
      await recordAgentChildTaskRead(db, req, issue);
      res.setHeader("Server-Timing", timing.header());
      res.json(counts ? { ...core, ...counts } : core);
      return;
    }
    const inboxArchiveFieldsPromise =
      req.actor.type === "board" && req.actor.userId
        ? timing.time("inbox", () => svc.getActiveInboxArchiveFields(issue, req.actor.userId!))
        : Promise.resolve({});
    const [
      { project, goal },
      ancestors,
      mentionedProjectIds,
      documentPayload,
      relations,
      blockerAttention,
      reviewAttention,
      referenceSummary,
      successfulRunHandoffStates,
      scheduledRetry,
      activeRecoveryAction,
      inboxArchiveFields,
      { externalChannelBinding, channelPath },
      currentExecutionWorkspace,
      workProducts,
      createdFrom,
      rawStalledDependencies,
      counts,
    ] = await Promise.all([
      timing.time("project_goal", async () =>
        typeof svc.getIssueProjectAndGoal === "function"
          ? await svc.getIssueProjectAndGoal(issue)
          : await resolveIssueProjectAndGoal(issue, { workspaceProvider: false }),
      ),
      timing.time("ancestors", () => svc.getAncestors(issue.id, { parentId: issue.parentId })),
      timing.time("mentions", () => svc.findMentionedProjectIds(issue.id, { includeCommentBodies: false, issue })),
      timing.time("documents", () => documentsSvc.getIssueDocumentPayload(issue)),
      timing.time("relations", () => svc.getRelationSummaries(issue.id, { companyId: issue.companyId })),
      timing.time("blockers", () => svc
        .listBlockerAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null)),
      timing.time("review", () => svc
        .listReviewAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null)),
      timing.time("references", () => issueReferencesSvc.listIssueReferenceSummary(issue.id, undefined, { companyId: issue.companyId })),
      timing.time("handoff", async () => withoutHandoffTextForSupportSession(req.actor, await listSuccessfulRunHandoffStates(db, issue.companyId, [issue.id]))),
      timing.time("retry", () => svc.getCurrentScheduledRetry(issue.id, { companyId: issue.companyId })),
      timing.time("recovery", () => recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id)),
      inboxArchiveFieldsPromise,
      timing.time("channel", async () => {
        const [binding, resolvedPath] = await Promise.all([
          getExternalChannelBindingSummary(db, issue.companyId, issue.id),
          resolveVisibleChannelPathForIssue(req, issue),
        ]);
        return { externalChannelBinding: binding, channelPath: resolvedPath };
      }),
      timing.time("workspace", () => issue.executionWorkspaceId
        ? typeof svc.getIssueExecutionWorkspace === "function"
          ? svc.getIssueExecutionWorkspace(issue.companyId, issue.executionWorkspaceId)
          : executionWorkspacesSvc.getStoredById(issue.companyId, issue.executionWorkspaceId, { includeRuntimeServices: true })
        : Promise.resolve(null)),
      timing.time("work_products", () => workProductsSvc.listForIssue(issue.id, { companyId: issue.companyId })),
      timing.time("created_from", () => resolveVisibleIssueCreationSource(req, issue)),
      timing.time("stalled_dependencies", () =>
        typeof svc.listIssueStalledDependencies === "function"
          ? svc.listIssueStalledDependencies(issue.companyId, issue.id)
          : listStalledDependencies(db, { companyId: issue.companyId, issueId: issue.id }),
      ),
      commentCountFields,
    ]);
    const revalidatePromise = activeRecoveryAction
      ? timing.time("revalidate_recovery", () => revalidateActiveSourceRecoveryForRead({
          issue,
          trigger: "read_projection",
          actor: getActorInfo(req),
          activeRecoveryAction,
        }))
      : Promise.resolve(null);
    const executionBlockerPromise = revalidatePromise.then(() =>
      timing.time("execution_blocker", () =>
        getExecutionBlocker(db, issue.companyId, issue.id, { lockedIssue: issue }),
      ),
    );
    const interruptionPromise = revalidatePromise.then(() =>
      taskInterruptionPresentation(db, issue),
    );

    const edgeIssueIdSet = new Set<string>();
    for (const entry of rawStalledDependencies) edgeIssueIdSet.add(entry.stalledIssueId);
    for (const item of referenceSummary.outbound) edgeIssueIdSet.add(item.issue.id);
    for (const item of referenceSummary.inbound) edgeIssueIdSet.add(item.issue.id);
    const expandedRelationEdgeIds = new Set<string>();
    const pendingRelationEdges = [...relations.blockedBy, ...relations.blocks];
    while (pendingRelationEdges.length > 0) {
      const edge = pendingRelationEdges.pop()!;
      edgeIssueIdSet.add(edge.id);
      if (expandedRelationEdgeIds.has(edge.id)) continue;
      expandedRelationEdgeIds.add(edge.id);
      if (edge.terminalBlockers) pendingRelationEdges.push(...edge.terminalBlockers);
    }
    const edgeIssueIds = [...edgeIssueIdSet];

    const extraProjectIds: string[] = [];
    const seenExtraProjects = new Set<string>();
    const addProjectToAuthorize = (projectId: string) => {
      if (issueProjectReadable !== null && projectId === issue.projectId) return;
      if (seenExtraProjects.has(projectId)) return;
      seenExtraProjects.add(projectId);
      extraProjectIds.push(projectId);
    };
    if (project) addProjectToAuthorize(project.id);
    for (const mentionedProjectId of mentionedProjectIds) {
      addProjectToAuthorize(mentionedProjectId);
    }

    const batchedVisibilityPromise = (async () => {
      const readableIssueIdSet = new Set<string>();
      const readableProjectIdSet = new Set<string>();
      if (issueProjectReadable === true && issue.projectId) {
        readableProjectIdSet.add(issue.projectId);
      }
      if (edgeIssueIds.length === 0 && extraProjectIds.length === 0) {
        return { readableIssueIdSet, readableProjectIdSet };
      }
      const edgeIssueRows = edgeIssueIds.length > 0
        ? await db
            .select({
              id: issueRows.id,
              companyId: issueRows.companyId,
              projectId: issueRows.projectId,
              parentId: issueRows.parentId,
              assigneeAgentId: issueRows.assigneeAgentId,
              assigneeUserId: issueRows.assigneeUserId,
              status: issueRows.status,
            })
            .from(issueRows)
            .where(and(eq(issueRows.companyId, issue.companyId), inArray(issueRows.id, edgeIssueIds)))
        : [];
      const resources: Parameters<typeof access.decideReads>[1] = [
        ...edgeIssueRows.map((row) => ({
          type: "issue" as const,
          companyId: row.companyId,
          issueId: row.id,
          projectId: row.projectId,
          parentIssueId: row.parentId,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
          status: row.status,
        })),
        ...extraProjectIds.map((projectId) => ({
          type: "project" as const,
          companyId: issue.companyId,
          projectId,
        })),
      ];
      if (resources.length === 0) {
        return { readableIssueIdSet, readableProjectIdSet };
      }
      const decisions = await access.decideReads(req.actor, resources);
      for (let index = 0; index < edgeIssueRows.length; index++) {
        if (decisions[index]?.allowed) readableIssueIdSet.add(edgeIssueRows[index]!.id);
      }
      for (let index = 0; index < extraProjectIds.length; index++) {
        if (decisions[edgeIssueRows.length + index]?.allowed) {
          readableProjectIdSet.add(extraProjectIds[index]!);
        }
      }
      return { readableIssueIdSet, readableProjectIdSet };
    })();

    const [
      recoveryActionsByRelationIssue,
      revalidatedActiveRecoveryAction,
      mentionedProjects,
      { readableIssueIdSet, readableProjectIdSet },
      executionBlocker,
      interruption,
    ] = await Promise.all([
      timing.time("relation_recovery", () => relationRecoveryActionMap(req.actor, recoveryActionsSvc, issue.companyId, relations)),
      revalidatePromise,
      timing.time("mentioned_projects", () => mentionedProjectIds.length > 0
        ? projectsSvc.listByIds(issue.companyId, mentionedProjectIds)
        : Promise.resolve([])),
      batchedVisibilityPromise,
      executionBlockerPromise,
      interruptionPromise,
      recordAgentChildTaskRead(db, req, issue),
    ]);
    const stalledDependencies = rawStalledDependencies.filter((entry) =>
      readableIssueIdSet.has(entry.stalledIssueId),
    );
    const visibleReferenceSummary = {
      outbound: referenceSummary.outbound.map((item) => ({
        ...item,
        issue: readableIssueIdSet.has(item.issue.id) ? item.issue : lockedIssueStub(item.issue),
      })),
      inbound: referenceSummary.inbound.map((item) => ({
        ...item,
        issue: readableIssueIdSet.has(item.issue.id) ? item.issue : lockedIssueStub(item.issue),
      })),
    };
    const visibleProject = project && readableProjectIdSet.has(project.id) ? project : null;
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const redactRelationEdge = (
      edge: IssueRelationIssueSummary,
      seen = new Set<string>(),
    ): IssueRelationIssueSummary | IssueLockedStub => {
      if (!readableIssueIdSet.has(edge.id)) return lockedIssueStub(edge);
      const { terminalBlockers, ...visibleFields } = edge;
      if (seen.has(edge.id)) return visibleFields as IssueRelationIssueSummary;
      const nextSeen = new Set(seen).add(edge.id);
      return {
        ...visibleFields,
        ...(terminalBlockers
          ? {
              terminalBlockers: terminalBlockers.map((child) =>
                redactRelationEdge(child, nextSeen),
              ) as IssueRelationIssueSummary[],
            }
          : {}),
      };
    };
    const visibleRelations = {
      blockedBy: relationsWithRecoveryActions.blockedBy.map((edge) => redactRelationEdge(edge)),
      blocks: relationsWithRecoveryActions.blocks.map((edge) => redactRelationEdge(edge)),
    };
    const visibleMentionedProjects = mentionedProjects.filter((mentionedProject) =>
      readableProjectIdSet.has(mentionedProject.id),
    );
    res.setHeader("Server-Timing", timing.header());
    const standardTrust = await isStandardTrustRequest(db, req, issue.companyId);
    const visibleDocumentPayload = documentPayload;
    const visibleWorkProducts = workProducts;
    const visibleGoal = standardTrust ? goal : null;
    const visibleAncestors = standardTrust
      ? ancestors
      : ancestors.map((ancestor) => ({
          ...ancestor,
          goalId: null,
          goal: null,
          project: ancestor.project ? { ...ancestor.project, goalId: null } : null,
        }));
    res.json({
      ...stripIssueClaimTokenHash(issue),
      ...counts,
      ...inboxArchiveFields,
      goalId: standardTrust ? (visibleGoal?.id ?? issue.goalId) : null,
      ancestors: visibleAncestors,
      ...(blockerAttention ? { blockerAttention } : {}),
      ...(reviewAttention ? { reviewAttention } : {}),
      successfulRunHandoff: successfulRunHandoffStates.get(issue.id) ?? null,
      executionBlocker,
      interruption,
      scheduledRetry,
      activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, revalidatedActiveRecoveryAction),
      stalledDependencies,
      blockedBy: visibleRelations.blockedBy,
      blocks: visibleRelations.blocks,
      relatedWork: visibleReferenceSummary,
      referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
      ...visibleDocumentPayload,
      project: compactIssueProject(visibleProject, { redactGoals: !standardTrust }),
      goal: visibleGoal ?? null,
      mentionedProjects: standardTrust
        ? visibleMentionedProjects
        : visibleMentionedProjects.map((mentionedProject) => ({
            ...mentionedProject,
            goalId: null,
            goalIds: [],
            goals: [],
          })),
      currentExecutionWorkspace: compactIssueExecutionWorkspace(currentExecutionWorkspace),
      workProducts: visibleWorkProducts,
      externalChannelBinding,
      channelPath,
      createdFrom,
    });
  });

  async function assertIssueTimerAccess(
    req: Request,
    res: Response,
    issue: NonNullable<Awaited<ReturnType<typeof getIssueReadAccessContext>>>,
    mode: "read" | "write",
  ): Promise<boolean> {
    if (!(await assertIssueReadAllowed(req, res, issue))) return false;
    if (issue.conversationAgentId) {
      if (req.actor.type === "board") {
        if (!req.actor.userId || req.actor.userId !== issue.conversationUserId) {
          throw forbidden("Only the conversation owner can access or manage timers in this chat");
        }
      } else if (
        req.actor.type === "agent" &&
        req.actor.agentId !== issue.conversationAgentId &&
        req.actor.agentId !== issue.assigneeAgentId
      ) {
        throw forbidden("Only the conversation agent can access or manage timers in this chat");
      }
    }
    if (mode === "write") {
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return false;
      const decision = await decideIssueAccess(req, issue, "issue:mutate");
      if (!decision.allowed) {
        throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      }
    }
    return true;
  }

  router.get("/issues/:id/timers", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueTimerAccess(req, res, issue, "read"))) return;
    const includeCompleted = req.query.includeCompleted !== "false";
    res.json(await issueTimersSvc.listForIssue(issue.companyId, issue.id, { includeCompleted }));
  });

  router.post(
    "/issues/:id/timers",
    validate(createIssueTimerSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueTimerAccess(req, res, issue, "write"))) return;
      const actor = getActorInfo(req);
      const result = await issueTimersSvc.schedule(issue.companyId, issue.id, req.body, {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      });
      res.status(result.replayed ? 200 : 201).json(result.timer);
    },
  );

  router.patch(
    "/issues/:id/timers/:timerId",
    validate(updateIssueTimerSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueTimerAccess(req, res, issue, "write"))) return;
      const actor = getActorInfo(req);
      const updated = await issueTimersSvc.reschedule(
        issue.companyId,
        issue.id,
        req.params.timerId as string,
        req.body,
        {
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          runId: actor.runId,
        },
      );
      res.json(updated);
    },
  );

  router.post("/issues/:id/timers/:timerId/cancel", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueTimerAccess(req, res, issue, "write"))) return;
    const actor = getActorInfo(req);
    const result = await issueTimersSvc.cancel(
      issue.companyId,
      issue.id,
      req.params.timerId as string,
      {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    );
    res.json(result.timer);
  });

  router.post("/issues/:id/timers/:timerId/run-now", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueTimerAccess(req, res, issue, "write"))) return;
    const actor = getActorInfo(req);
    const triggered = await issueTimersSvc.triggerNow(
      issue.companyId,
      issue.id,
      req.params.timerId as string,
      {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
      (agentId, wakeupOpts) => heartbeat.wakeup(agentId, wakeupOpts),
    );
    res.json(triggered);
  });

  router.get("/issues/:id/watchdog", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await taskWatchdogsSvc.getActiveForIssue(issue.companyId, issue.id));
  });

  router.put(
    "/issues/:id/watchdog",
    validate(upsertIssueWatchdogSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (await rejectTaskWatchdogConfigMutation(req, res)) return;
      if (
        await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)
      )
        return;

      const actor = getActorInfo(req);
      const existingWatchdog = await taskWatchdogsSvc.getActiveForIssue(
        issue.companyId,
        issue.id,
      );
      const { watchdog, created } = await taskWatchdogsSvc.upsertForIssue(
        issue.companyId,
        issue.id,
        {
          agentId: req.body.agentId,
          instructions: req.body.instructions,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            runId: actor.runId,
          },
        },
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: created ? "issue.watchdog_created" : "issue.watchdog_updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: watchdog.id,
          watchdogAgentId: watchdog.watchdogAgentId,
          instructionsChanged:
            (existingWatchdog?.instructions ?? null) !==
            (watchdog.instructions ?? null),
        },
      });
      await queueTaskWatchdogEvaluation(issue, actor.runId);
      res.json(watchdog);
    },
  );

  router.delete("/issues/:id/watchdog", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (await rejectTaskWatchdogConfigMutation(req, res)) return;
    if (
      await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)
    )
      return;

    const actor = getActorInfo(req);
    const disabled = await taskWatchdogsSvc.disableForIssue(
      issue.companyId,
      issue.id,
      {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    );
    if (disabled) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.watchdog_removed",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: disabled.id,
          watchdogAgentId: disabled.watchdogAgentId,
        },
      });
    }
    await queueTaskWatchdogEvaluation(issue, actor.runId);
    res.json({ ok: true });
  });

  router.get("/issues/:id/recovery-actions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (req.query.inspectSourceRunId !== undefined || req.query.inspectSourceActionId !== undefined) {
      const selected = z.object({ inspectSourceRunId: z.string().uuid(), inspectSourceActionId: z.string().uuid().optional() })
        .safeParse(req.query);
      if (!selected.success) throw badRequest("A valid source run and optional recovery action are required.");
      const { inspectSourceRunId: runId, inspectSourceActionId: actionId } = selected.data;
      const rows = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
        sql`${issueRecoveryActions.evidence}->>'runId' = ${runId}`,
        actionId ? eq(issueRecoveryActions.id, actionId) : undefined,
      )).orderBy(desc(issueRecoveryActions.createdAt)).limit(actionId ? 1 : 20);
      if (actionId && !rows[0]) throw notFound("Recovery source not found.");
      const actions = rows.map((row) => withoutRecoveryTextForSupportSession(req.actor, issueRecoveryActionReadModel(row)));
      const sourceInspection = actionId ? await inspectWorkspaceSource(db, {
        companyId: issue.companyId, issueId: issue.id, runId, actionId,
      }) : undefined;
      res.json({ active: actions.find(action => ["active", "escalated"].includes(action.status)) ?? null,
        actions, ...(sourceInspection ? { sourceInspection } : {}) });
      return;
    }
    const active = await revalidateActiveSourceRecoveryForRead({
      issue,
      trigger: "read_projection",
      actor: getActorInfo(req),
    });
    const retainedHolds = await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
      or(unreconciledNativeExportPredicate(), and(
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`, or(
        sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
        inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
      ))),
    )).orderBy(desc(issueRecoveryActions.createdAt));
    res.json({
      active: withoutRecoveryTextForSupportSession(req.actor, active),
      actions: [...(active ? [active] : []), ...retainedHolds
        .filter(action => action.id !== active?.id).map(issueRecoveryActionReadModel)]
        .map((action) => withoutRecoveryTextForSupportSession(req.actor, action)),
    });
  });

  router.post("/issues/:id/retry", validate(taskRetrySchema), async (req, res) => {
    // An agent holding a board user's tasks:retry grant presses Retry as that
    // person, so the person's gates apply, within a per-task daily cap.
    let agentRetry: { companyId: string; agentId: string; runId: string } | null = null;
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.companyId) {
      const { agentOwnsRun, agentTaskRetryActor } = await import("../services/agent-task-retry.js");
      const grantor = await agentTaskRetryActor(db, { companyId: req.actor.companyId, agentId: req.actor.agentId,
        runId: req.actor.runId });
      if (grantor) {
        // The agent's own limits apply first: scoped keys never use the grant,
        // the run must be the agent's, and the agent's own issue:read and
        // issue:mutate checks (trust boundary, company policy, interaction
        // rules, and responsible-user ceiling) must pass. The grant lifts only
        // the board-only gate and task-assignee ownership rule.
        if (req.actor.keyScope && req.actor.keyScope.kind !== "standard")
          throw forbidden("Scoped credentials cannot use the Retry grant");
        const runId = requireAgentRunId(req, res);
        if (!runId) return;
        if (!(await agentOwnsRun(db, { companyId: req.actor.companyId, agentId: req.actor.agentId, runId })))
          throw forbidden("Run does not belong to this agent");
        const own = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
        if (!own || !(await assertIssueReadAllowed(req, res, own))) return;
        const ownWrite = await decideIssueAccess(req, own, "issue:mutate");
        if (!ownWrite.allowed)
          throw forbidden(ownWrite.explanation, authorizationDeniedDetails(ownWrite));
        agentRetry = { companyId: req.actor.companyId, agentId: req.actor.agentId, runId };
        req.actor = grantor;
      }
    }
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    if (agentRetry && issue.companyId !== agentRetry.companyId) throw notFound("Issue not found");
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    if (agentRetry) {
      if (issue.conversationAgentId) throw forbidden("Only the conversation owner can retry a chat run");
      const { recordAgentTaskRetry } = await import("../services/agent-task-retry.js");
      await recordAgentTaskRetry(db, { issueId: issue.id, ...agentRetry, grantedByUserId: req.actor.userId!,
        idempotencyKey: req.body.idempotencyKey });
    }
    if (issue.conversationAgentId) {
      if (!req.actor.userId || req.actor.userId !== issue.conversationUserId)
        throw forbidden("Only the conversation owner can retry a chat run");
    }
    const { requestTaskRetry } = await import("../services/task-retry.js");
    const receipt = await requestTaskRetry({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId, actorSource: req.actor.source,
      prepareChatRetry: opts.chatRunRetries?.prepareFailedChatRunRetry });
    const actor = getActorInfo(req);
    const scheduledRetryRunId = "scheduledRetryRunId" in receipt ? receipt.scheduledRetryRunId : undefined;
    const scheduledRetry = scheduledRetryRunId
      ? await heartbeat.retryScheduledRetryNow({ issueId: issue.id, actor: { actorType: actor.actorType, actorId: actor.actorId } })
      : null;
    if (scheduledRetry) {
      await logActivity(db, { companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.scheduled_retry_retry_now", entityType: "issue", entityId: issue.id,
        agentId: scheduledRetry.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
        runId: scheduledRetry.scheduledRetry?.runId ?? scheduledRetryRunId ?? null,
        details: { outcome: scheduledRetry.outcome, message: scheduledRetry.message, source: "task_retry" } });
    }
    const chatActionId = "chatActionId" in receipt ? receipt.chatActionId : undefined;
    const finalizeRunId = "finalizeRunId" in receipt ? receipt.finalizeRunId : undefined;
    // Admit a plain Retry before answering, so the answer never reports as
    // accepted a request that admission refused for a reason another click
    // cannot change. The receipt is already committed. Admission that waits
    // (for example on the agent's start lock) keeps running after the answer,
    // which then stays "accepted"; maintenance redelivers it after a crash.
    let refused: { reason: string; message: string } | null = null;
    let admissionSettled: string | null = null;
    if (receipt.accepted && receipt.requestId && !finalizeRunId && !chatActionId) {
      const requestId = receipt.requestId;
      const admitted = heartbeat.resumeTaskRetry(issue.companyId, requestId).then(() => true, err => {
        logger.warn({ err, issueId: issue.id }, "Task Retry remains queued");
        return false;
      });
      let timer: NodeJS.Timeout | undefined;
      const answeredInTime = await Promise.race([admitted, new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), TASK_RETRY_ANSWER_ADMISSION_WAIT_MS);
        timer.unref?.();
      })]);
      if (timer) clearTimeout(timer);
      if (answeredInTime) admissionSettled = requestId;
    }
    const presentation = await taskInterruptionPresentation(db, issue);
    if (admissionSettled) refused = await Promise.resolve()
      .then(() => taskRetryRefusal(db, issue.companyId, admissionSettled!, presentation)).catch(err => {
        logger.warn({ err, issueId: issue.id }, "Task Retry admission state could not be read");
        return null;
      });
    res.status(receipt.accepted && !refused ? 202 : 200).json({ ...receipt,
      ...(refused ? { accepted: false, refused } : {}),
      ...(scheduledRetry ? { scheduledRetry: { outcome: scheduledRetry.outcome, message: scheduledRetry.message } } : {}),
      presentation });
    if (finalizeRunId) {
      // The saved result is applied again; no provider run starts. The
      // result-commit worker repeats this if the process stops first.
      const { refinalizeSavedNativeResult } = await import("../services/native-runtime/exhausted-finalization-retry.js");
      void refinalizeSavedNativeResult(db, { companyId: issue.companyId, runId: finalizeRunId }).catch(err =>
        logger.warn({ err, issueId: issue.id, runId: finalizeRunId }, "Saved result finalization remains queued"));
    } else if (chatActionId) void opts.chatRunRetries?.processFailedChatRunRetry(chatActionId).catch(err =>
      logger.warn({ err, issueId: issue.id }, "Connected task Retry remains queued"));
  });

  router.post("/issues/:id/recovery-actions/recover-workspace", validate(recoverWorkspaceSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const { requestWorkspaceRecovery } = await import("../services/workspace-recovery.js");
    const receipt = await requestWorkspaceRecovery({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/resume-workspace-finalization", validate(resumeWorkspaceFinalizationSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await resumeNativeWorkspaceAfterOwnerStop({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/confirm-run-stopped", validate(confirmRunStoppedSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const { confirmUnidentifiedLocalRunnerStopped, UnidentifiedRunnerStopRefusedError } = await import("../services/native-local-process-stop.js");
    const actor = getActorInfo(req);
    let receipt: Awaited<ReturnType<typeof confirmUnidentifiedLocalRunnerStopped>>;
    try {
      receipt = await confirmUnidentifiedLocalRunnerStopped(db, { companyId: issue.companyId, issueId: issue.id,
        runId: req.body.runId, actorId: actor.actorId });
    } catch (error) {
      if (error instanceof UnidentifiedRunnerStopRefusedError) throw conflict(error.message, { code: error.code });
      throw error;
    }
    await logActivity(db, { companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
      action: "issue.run_stop_confirmed", entityType: "issue", entityId: issue.id, runId: receipt.runId,
      details: { runId: receipt.runId, alreadyStopped: receipt.alreadyStopped, stopEvidence: req.body.stopEvidence } });
    const { promoteDeferredWorkIntents } = await import("../services/work-intent-outbox.js");
    await db.transaction(tx => promoteDeferredWorkIntents(tx, { companyId: issue.companyId, trigger: "lock_released", issueId: issue.id }));
    const parked = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      eq(agentWakeupRequests.reason, "task_retry"), sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`));
    for (const wake of parked) {
      await heartbeat.resumeTaskRetry(issue.companyId, wake.id).catch(err =>
        logger.warn({ err, issueId: issue.id, requestId: wake.id }, "Task Retry remains queued after the stop was confirmed"));
    }
    res.json({ ...receipt, presentation: await taskInterruptionPresentation(db, issue) });
  });

  router.post("/issues/:id/recovery-actions/confirm-controller-stopped", validate(confirmNativeControllerStoppedSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await confirmNativeControllerStopped({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/confirm-owner-gone", validate(confirmOwnerGoneSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await confirmOwnerGone({ db, kinds: OWNABLE_KINDS, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/retry-workspace-export", validate(retryWorkspaceExportSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await retryNativeWorkspaceExport({ db, companyId: issue.companyId, issueId: issue.id,
      actionId: req.body.actionId, runId: req.body.runId, repairNote: req.body.repairNote,
      actorId: getActorInfo(req).actorId, environmentRuntime });
    res.status(202).json(receipt);
  });

  router.post("/issues/:id/recovery-actions/reconstruct-workspace", validate(reconstructWorkspaceSchema), async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: issue.companyId } });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    const receipt = await reconstructNativeWorkspace({ db, companyId: issue.companyId, issueId: issue.id,
      actorId: getActorInfo(req).actorId, request: req.body });
    res.status(202).json(receipt);
  });

  router.post(
    "/issues/:id/recovery-actions/resolve",
    validate(resolveIssueRecoveryActionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const existing = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!existing) return;
      if (!(await assertIssueReadAllowed(req, res, existing))) return;
      if (
        await assertLowTrustControlPlaneDenied(
          req,
          res,
          existing.companyId,
          existing,
        )
      )
        return;
      if (req.actor.type === "agent") {
        const boundaryDecision = await decideIssueAccess(
          req,
          existing,
          "issue:mutate",
        );
        if (!boundaryDecision.allowed) {
          await denyIssueWrite(
            req,
            res,
            existing,
            issueWriteDenialCodeForDecision(boundaryDecision),
          );
          return;
        }
        if (!requireAgentRunId(req, res)) return;
        if (
          !(await assertCrossIssueInfluenceWithinRunCap(
            req,
            res,
            existing,
            "update",
          ))
        )
          return;
      }

      const {
        actionId,
        outcome,
        sourceIssueStatus,
        resolutionNote,
        executionReconciliation,
        workspaceBaseRef,
      } = req.body;
      if (outcome === "false_positive" || outcome === "cancelled") {
        assertBoard(req);
      }

      if (workspaceBaseRef) {
        assertBoard(req);
        const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: existing.companyId } });
        if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      }
      if (executionReconciliation?.controllerStopped !== undefined || executionReconciliation?.controllerAuthorityDigest !== undefined) {
        assertBoard(req);
        const permission = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop",
          resource: { type: "company", companyId: existing.companyId } });
        if (!permission.allowed) throw forbidden(permission.explanation, authorizationDeniedDetails(permission));
      }
      const actor = getActorInfo(req);
      const actionStatus = outcome === "cancelled" ? "cancelled" : "resolved";
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      const result = await db.transaction(async (tx) => {
        const lockedIssue = await tx
          .select()
          .from(issueRows)
          .where(
            and(
              eq(issueRows.companyId, existing.companyId),
              eq(issueRows.id, existing.id),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!lockedIssue) throw notFound("Issue not found");

        // Retained files are a source-scoped obligation, independent of the
        // current task owner/generation and any newer active recovery incident.
        // Repair records evidence only: it must not reopen or replay old work.
        const [workspaceRepairAction] = await tx.select().from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, lockedIssue.companyId),
          eq(issueRecoveryActions.sourceIssueId, lockedIssue.id),
          actionId ? eq(issueRecoveryActions.id, actionId) : inArray(issueRecoveryActions.status, ["active", "escalated"]),
        )).limit(1).for("update");
        if (workspaceRepairAction && hasRequiredWorkspaceRecovery(workspaceRepairAction.evidence)) {
          assertBoard(req);
          await requireRecoveryActionAuthority(req, lockedIssue, issueRecoveryActionReadModel(workspaceRepairAction),
            { source: "recovery_action_resolution" });
          if (outcome !== "restored" || sourceIssueStatus !== lockedIssue.status) {
            throw conflict("Record workspace repair without changing the current task status or requesting a retry.");
          }
          await validateExecutionReconciliation({ db: tx as unknown as Db, telemetryDb: db,
            companyId: lockedIssue.companyId, issueId: lockedIssue.id, agentId: lockedIssue.assigneeAgentId,
            sourceRunId: workspaceRepairAction.evidence.runId, decision: executionReconciliation,
            workspaceRepairOnly: true,
          });
          if (workspaceRepairAction.evidence.executionReconciliation) {
            return { issue: lockedIssue, recoveryAction: workspaceRepairAction, replayed: true, workspaceRepairOnly: true };
          }
          await markExecutionReconciliation(tx as unknown as Db, workspaceRepairAction,
            executionReconciliation!, actor.actorId, undefined, { workspaceRepairOnly: true });
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
          if (lockedIssue.monitorNextCheckAt) {
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          }
          const [recoveryAction] = await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored",
            resolutionNote: resolutionNote ?? null, resolvedAt: new Date(), updatedAt: new Date(),
          }).where(eq(issueRecoveryActions.id, workspaceRepairAction.id)).returning();
          return { issue: lockedIssue, recoveryAction, chatRetry: null, workspaceRepairOnly: true };
        }

        let activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(
          lockedIssue.companyId,
          lockedIssue.id,
          tx,
        );
        if (
          actionId &&
          (!activeRecoveryAction || activeRecoveryAction.id !== actionId)
        ) {
          const [settled] = await tx
            .select()
            .from(issueRecoveryActions)
            .where(
              and(
                eq(issueRecoveryActions.id, actionId),
                eq(issueRecoveryActions.companyId, lockedIssue.companyId),
                eq(issueRecoveryActions.sourceIssueId, lockedIssue.id),
                inArray(issueRecoveryActions.status, ["resolved", "cancelled"]),
              ),
            );
          if (settled) {
            await requireRecoveryActionAuthority(
              req,
              lockedIssue,
              issueRecoveryActionReadModel(settled),
              { source: "recovery_action_resolution" },
            );
            const automatic = settled.evidence.automaticRecovery as
              { replay?: string } | undefined;
            if (automatic?.replay === "blocked" && executionReconciliation) {
              // An automatic no-replay disposition is final until new evidence
              // arrives. Keep the supported evidence API usable without a dialog.
              assertBoard(req);
              if (
                activeRecoveryAction ||
                sourceIssueStatus !== "todo" ||
                outcome !== "restored"
              ) {
                throw conflict(
                  "Verified outcomes must restore this source recovery without replacing another active recovery action.",
                );
              }
              await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
              await notifyNativeRecoveryNotices(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
              const [reopened] = await tx
                .update(issueRecoveryActions)
                .set({ status: "active", outcome: null, resolvedAt: null })
                .where(eq(issueRecoveryActions.id, settled.id))
                .returning();
              activeRecoveryAction = issueRecoveryActionReadModel(reopened!);
            } else {
              return {
                issue: lockedIssue,
                recoveryAction: settled,
                replayed: true,
              };
            }
          }
        }
        if (
          !activeRecoveryAction ||
          (actionId && activeRecoveryAction.id !== actionId)
        ) {
          throw notFound("Active recovery action not found");
        }
        await requireRecoveryActionAuthority(
          req,
          lockedIssue,
          activeRecoveryAction,
          { source: "recovery_action_resolution" },
        );

        if (activeRecoveryAction.kind === "active_run_watchdog" && activeRecoveryAction.ownerType === "board"
          && activeRecoveryAction.cause === "native_restart_recovery_blocked"
          && activeRecoveryAction.evidence.reason === "controller_process_space_unverified"
          && (!executionReconciliation?.controllerStopped || !executionReconciliation.controllerAuthorityDigest))
          throw conflict("Confirm the original controller and provider stopped and review their action outcomes before resolving this hold.");
        const workspaceRetry = outcome === "restored" && sourceIssueStatus === "todo"
          ? await prepareRestrictedWorkspaceRetry(tx as unknown as Db, lockedIssue, activeRecoveryAction)
          : null;
        if (workspaceRetry) assertBoard(req);
        let repairedWorkspaceSettings: Record<string, unknown> | undefined;
        if (workspaceBaseRef) {
          const currentSettings = parseObject(lockedIssue.executionWorkspaceSettings);
          const currentStrategy = parseObject(currentSettings.workspaceStrategy);
          const sourceRunId = activeRecoveryAction.evidence.latestRunId;
          if (typeof sourceRunId !== "string" || !isUuidLike(sourceRunId)) throw conflict("The failed run is unavailable. Refresh the task before repairing its branch.");
          const [failedRun] = await tx.select({ contextSnapshot: heartbeatRuns.contextSnapshot, resultJson: heartbeatRuns.resultJson,
            agentId: heartbeatRuns.agentId, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, lockedIssue.companyId),
              eq(heartbeatRuns.id, sourceRunId),
            ));
          const failure = parseObject(parseObject(failedRun?.resultJson).configurationIncomplete);
          if (lockedIssue.status !== "blocked" || activeRecoveryAction.status !== "active"
            || activeRecoveryAction.cause !== "configuration_incomplete"
            || activeRecoveryAction.returnOwnerAgentId !== lockedIssue.assigneeAgentId
            || !lockedIssue.assigneeAgentId || failedRun?.agentId !== lockedIssue.assigneeAgentId
            || parseObject(failedRun?.contextSnapshot).issueId !== lockedIssue.id
            || (parseObject(failedRun?.contextSnapshot).projectId ?? null) !== (lockedIssue.projectId ?? null)
            || (currentStrategy.type && currentStrategy.type !== "git_worktree")
            || failedRun?.errorCode !== "configuration_incomplete" || failure.reason !== "workspace_base_ref_unresolved"
            || failure.requestedRef !== workspaceBaseRef.requestedRef
            || (typeof currentStrategy.baseRef === "string" && currentStrategy.baseRef.trim() && currentStrategy.baseRef !== workspaceBaseRef.requestedRef)
            || workspaceBaseRef.branch === workspaceBaseRef.requestedRef) {
            throw conflict("This branch repair no longer matches the task. Refresh before retrying.");
          }
          // Materialize the currently effective strategy before adding a task
          // override, so agent defaults retain their setup and workspace layout.
          const repairOwner = await agentsSvc.getById(lockedIssue.assigneeAgentId);
          const repairProject = lockedIssue.projectId ? await projectsSvc.getById(lockedIssue.projectId) : null;
          const effectiveStrategy = parseObject(buildExecutionWorkspaceAdapterConfig({
            agentConfig: parseObject(repairOwner?.adapterConfig),
            projectPolicy: parseProjectExecutionWorkspacePolicy(repairProject?.executionWorkspacePolicy),
            issueSettings: parseIssueExecutionWorkspaceSettings(currentSettings),
            mode: "isolated_workspace", legacyUseProjectWorkspace: null,
          }).workspaceStrategy);
          // This failure is emitted only by Git worktree preparation. With no
          // strategy object, the runtime used its default Git worktree strategy.
          if (!effectiveStrategy.type) effectiveStrategy.type = "git_worktree";
          if (effectiveStrategy.type !== "git_worktree"
            || (typeof effectiveStrategy.baseRef === "string" && effectiveStrategy.baseRef.trim() && effectiveStrategy.baseRef !== workspaceBaseRef.requestedRef)) {
            throw conflict("The workspace configuration changed. Refresh before repairing its branch.");
          }
          repairedWorkspaceSettings = { ...currentSettings, workspaceStrategy: { ...effectiveStrategy, baseRef: workspaceBaseRef.branch } };
        }

        if (outcome === "restored" && activeRecoveryAction.cause === "native_workspace_sync_out_unsafe_archive") {
          throw conflict("Unsafe workspace export recovers automatically without another provider turn.", { code: "workspace_export_automatic_recovery" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === OWNER_UNPROVABLE_CAUSE) {
          throw conflict("Confirm that the previous server stopped to release this resource.", { code: "ownership_owner_stop_required" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === NATIVE_CONTROLLER_HOST_UNVERIFIED) {
          throw conflict("Confirm that the previous server stopped to resume this run.", { code: "native_controller_stop_required" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === "native_workspace_finalization_owner_unverified") {
          throw conflict("Paperclip is still confirming that the previous server stopped. Saving resumes without repeating the agent's work.", { code: "workspace_owner_stop_required" });
        }

        if (outcome === "restored" && isNativeWorkspaceExportRepairCause(activeRecoveryAction.cause)) {
          throw conflict("Repair the retained sandbox, then use Retry workspace export to finish the accepted result without another provider turn.", { code: "workspace_export_retry_required" });
        }

        // Retrying an exhausted disposition repair is an explicit retry of the
        // recorded owner, never permission to reopen a stopped/completed task or
        // silently retry a new assignee from an old notice. All admission gates
        // below still apply, even for a board operator.
        if (
          outcome === "restored" &&
          sourceIssueStatus === "todo" &&
          (activeRecoveryAction.kind === "deliberate_wait_without_target" || workspaceBaseRef || workspaceRetry)
        ) {
          if (
            lockedIssue.status !== "blocked" ||
            activeRecoveryAction.ownerType !== "board" ||
            (!workspaceBaseRef && !workspaceRetry && activeRecoveryAction.wakePolicy?.type !== "board_escalation") ||
            !activeRecoveryAction.returnOwnerAgentId ||
            lockedIssue.assigneeAgentId !== activeRecoveryAction.returnOwnerAgentId
          ) {
            throw conflict(
              "This recovery notice no longer matches the task. Refresh the task before choosing its next step.",
              { code: "disposition_recovery_retry_stale" },
            );
          }
          const sourceOwner = lockedIssue.assigneeAgentId
            ? await agentsSvc.getById(lockedIssue.assigneeAgentId)
            : null;
          if (
            !sourceOwner ||
            sourceOwner.companyId !== lockedIssue.companyId ||
            sourceOwner.status === "paused" ||
            sourceOwner.status === "terminated"
          ) {
            throw conflict(
              "The assigned agent is unavailable. Resume or review the agent before retrying.",
              { code: "disposition_recovery_owner_unavailable" },
            );
          }
          const readiness = await svc.getDependencyReadiness(lockedIssue.id, tx);
          if (readiness.unresolvedBlockerCount > 0) {
            throw conflict("Resolve the task’s blockers before retrying.", { code: "disposition_recovery_retry_blocked" });
          }
          // Interaction creation also locks the source issue. Check the durable
          // wait inside this transaction so retry cannot bypass a newer question
          // or confirmation after the notice was rendered.
          const [pendingInteraction] = await tx
            .select({ id: issueThreadInteractions.id })
            .from(issueThreadInteractions)
            .where(and(
              eq(issueThreadInteractions.companyId, lockedIssue.companyId),
              eq(issueThreadInteractions.issueId, lockedIssue.id),
              eq(issueThreadInteractions.status, "pending"),
              activeIssueInteractionCondition(),
            ))
            .limit(1);
          if (pendingInteraction) {
            throw conflict(
              "Respond to the pending question or confirmation before retrying.",
              { code: "disposition_recovery_interaction_pending" },
            );
          }
        }

        const controllerContainment = executionReconciliation?.controllerStopped === true
          || executionReconciliation?.controllerAuthorityDigest !== undefined;
        if (controllerContainment) {
          assertBoard(req);
          const permission = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop",
            resource: { type: "company", companyId: lockedIssue.companyId } });
          if (!permission.allowed) throw forbidden(permission.explanation, authorizationDeniedDetails(permission));
          if (outcome !== "restored" || sourceIssueStatus !== lockedIssue.status || !actionId
            || activeRecoveryAction.id !== actionId || workspaceBaseRef || workspaceRetry)
            throw conflict("Containment only records the original execution. Keep the task unchanged, then use Retry separately.");
          await validateExecutionReconciliation({ db: tx as unknown as Db, telemetryDb: db, companyId: lockedIssue.companyId,
            issueId: lockedIssue.id, agentId: lockedIssue.assigneeAgentId,
            sourceRunId: activeRecoveryAction.evidence.runId, decision: executionReconciliation,
            controllerContainment: { actionId, actorId: actor.actorId } });
        } else if (
          sourceIssueStatus === "todo" &&
          requiresExecutionReconciliation(activeRecoveryAction.cause)
        ) {
          assertBoard(req);
          await validateExecutionReconciliation({
            db: tx as unknown as Db,
            telemetryDb: db,
            companyId: lockedIssue.companyId,
            issueId: lockedIssue.id,
            agentId: lockedIssue.assigneeAgentId,
            sourceRunId:
              activeRecoveryAction.evidence.runId ??
              activeRecoveryAction.evidence.sourceRunId,
            decision: executionReconciliation,
          });
        } else if (executionReconciliation) {
          throw conflict(
            "An execution reconciliation must target the current execution recovery action and continue the task.",
          );
        }

        let chatRetry: { actionId: string; issueId: string } | null = null;
        if (!controllerContainment && outcome === "restored" && sourceIssueStatus === "todo") {
          const [chatBinding] = await tx
            .select({ id: chatConversations.id })
            .from(chatConversations)
            .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
            .where(
              and(
                eq(chatEndpoints.externalExecutionPolicy, "restricted"),
                eq(chatConversations.companyId, lockedIssue.companyId),
                eq(chatConversations.issueId, lockedIssue.id),
              ),
            )
            .limit(1);
          if (chatBinding) {
            // Admit the exact server-owned recovery evidence before resolving
            // either record. The durable worker, not a best-effort generic wake,
            // owns execution after commit and rechecks current chat access.
            const failedRunId = activeRecoveryAction.evidence?.runId;
            if (
              !opts.chatRunRetries ||
              req.actor.type !== "board" ||
              !req.actor.userId ||
              typeof failedRunId !== "string" ||
              !isUuidLike(failedRunId) ||
              !lockedIssue.assigneeAgentId
            ) {
              throw conflict(
                "Restoring this task needs the exact failed chat request and current access. Send the request again in the current connected conversation; this recovery action has not been resolved.",
                { code: "chat_recovery_requires_authorized_context" },
              );
            }
            chatRetry = await opts.chatRunRetries.prepareFailedChatRunRetry(
              tx,
              {
                companyId: lockedIssue.companyId,
                issueId: lockedIssue.id,
                agentId: lockedIssue.assigneeAgentId,
                failedRunId,
                initiatedByUserId: req.actor.userId,
              },
            );
          }
        }

        if (executionReconciliation) {
          // The authorized chat retry is the sole durable delivery owner.
          // Never also enqueue a generic successor that lacks chat provenance.
          await markExecutionReconciliation(
            tx as unknown as Db,
            activeRecoveryAction,
            executionReconciliation,
            actor.actorId,
            chatRetry
              ? { kind: "chat_failed_run_retry", actionId: chatRetry.actionId }
              : undefined,
            controllerContainment ? { controllerContainmentOnly: true } : undefined,
          );
        }
        let issue = lockedIssue;
        const sourceStatusChanged = sourceIssueStatus !== lockedIssue.status;
        if (outcome === "blocked" && sourceStatusChanged) {
          const unresolvedBlockers = await tx
            .select({ id: issueRows.id })
            .from(issueRelations)
            .innerJoin(issueRows, eq(issueRelations.issueId, issueRows.id))
            .where(
              and(
                eq(issueRelations.companyId, existing.companyId),
                eq(issueRelations.relatedIssueId, existing.id),
                eq(issueRelations.type, "blocks"),
                notInArray(issueRows.status, ["done", "cancelled"]),
              ),
            )
            .limit(1);
          if (unresolvedBlockers.length === 0) {
            throw unprocessable(
              "Blocked recovery resolution requires an unresolved first-class blocker on the source issue",
            );
          }
        }

        if (sourceStatusChanged) {
          await assertNativeRunKeepsOwnExecutionLock(req, lockedIssue, sourceIssueStatus);
          // The source row is locked in this transaction, so the check holds until the write.
          await assertAgentStatusChangeKeepsLiveRunBound(req, lockedIssue, {
            requestedStatus: sourceIssueStatus,
            assigneeWillChange: false,
            stopsGoalOnCompletion: false,
            refreshLock: false,
          });
          const safeHandBack =
            outcome === "restored" &&
            sourceIssueStatus === "todo" &&
            activeRecoveryAction.returnOwnerAgentId != null &&
            lockedIssue.assigneeAgentId ===
              activeRecoveryAction.returnOwnerAgentId;
          if (safeHandBack) {
            await assertSafeRecoveryHandBackGates({
              req,
              issue: lockedIssue,
              recoveryAction: activeRecoveryAction,
            });
          } else {
            await requireRecoverySourceMutationAuthority(req, lockedIssue);
          }

          if (workspaceRetry?.selection) {
            await executionWorkspaceServiceDirect(tx as unknown as Db).selectTaskWorkspace({
              companyId: lockedIssue.companyId, issueId: lockedIssue.id, actor: req.actor,
              selection: workspaceRetry.selection, expectedBindingRevision: lockedIssue.workspaceBindingRevision,
              requestKey: activeRecoveryAction.id, source: "recovery",
            });
          }

          if (
            lockedIssue.status === "in_review" &&
            (sourceIssueStatus === "done" ||
              sourceIssueStatus === "cancelled") &&
            lockedIssue.reviewPolicy != null &&
            lockedIssue.reviewPolicy !== "anyone"
          ) {
            await assertIssueReviewVerdictActorAllowed(tx as unknown as Db, {
              issue: lockedIssue,
              actor: { type: actor.actorType, id: actor.actorId },
            });
          }

          const updateFields: Record<string, unknown> = {
            status: sourceIssueStatus,
            ...(repairedWorkspaceSettings ? { executionWorkspaceSettings: repairedWorkspaceSettings } : {}),
          };
          let workflowControlledAssignment = false;
          if (!safeHandBack) {
            await assertInReviewReviewPath({
              existing: lockedIssue,
              updateFields,
              actorType: actor.actorType,
              actorId: actor.actorId,
              actorAgentId: actor.agentId,
              actorRunId: actor.runId,
            });
            const executionPolicy = normalizeIssueExecutionPolicy(
              lockedIssue.executionPolicy ?? null,
            );
            const transition = applyIssueExecutionPolicyTransition({
              issue: lockedIssue,
              policy: executionPolicy,
              previousPolicy: executionPolicy,
              requestedStatus: sourceIssueStatus,
              requestedAssigneePatch: {},
              actor: {
                agentId: actor.agentId ?? null,
                userId: actor.actorType === "user" ? actor.actorId : null,
              },
              allowBoardOverride: req.actor.type === "board" && req.actor.source !== "mcp_oauth",
              commentBody: resolutionNote ?? null,
            });
            Object.assign(updateFields, transition.patch);
            if (transition.workflowControlledAssignment) {
              workflowControlledAssignment = true;
            }
            if (transition.decision) {
              const decisionId = randomUUID();
              const nextExecutionState = updateFields.executionState;
              if (
                !nextExecutionState ||
                typeof nextExecutionState !== "object"
              ) {
                throw new Error(
                  "Execution policy decision patch is missing executionState",
                );
              }
              updateFields.executionState = {
                ...nextExecutionState,
                lastDecisionId: decisionId,
              };
              await tx.insert(issueExecutionDecisions).values({
                id: decisionId,
                companyId: lockedIssue.companyId,
                issueId: lockedIssue.id,
                stageId: transition.decision.stageId,
                stageType: transition.decision.stageType,
                actorAgentId: actor.agentId ?? null,
                actorUserId: actor.actorType === "user" ? actor.actorId : null,
                outcome: transition.decision.outcome,
                body: transition.decision.body,
                createdByRunId: actor.runId ?? null,
              });
            }
          }

          const issueUpdate = {
            ...updateFields,
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
            ...(workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
          };
          const updatedIssue =
            sourceIssueStatus === "done" || sourceIssueStatus === "cancelled"
              ? await svc.update(
                  id,
                  issueUpdate,
                  tx,
                  postCommitActivityPublications,
                  postCommitIssueActions,
                )
              : await svc.update(
                  id,
                  issueUpdate,
                  tx,
                  postCommitActivityPublications,
                );
          if (!updatedIssue) throw notFound("Issue not found");
          issue = updatedIssue;
        }

        const recordedOutcome = controllerContainment ? "restored" :
          outcome === "restored" &&
          issue.status === "todo" &&
          activeRecoveryAction.returnOwnerAgentId != null &&
          issue.assigneeAgentId === activeRecoveryAction.returnOwnerAgentId
            ? "handed_back"
            : outcome === "restored" && issue.status === "done"
              ? "owner_completed"
              : outcome;

        const recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
          {
            companyId: existing.companyId,
            sourceIssueId: existing.id,
            actionId: activeRecoveryAction.id,
            status: actionStatus,
            outcome: recordedOutcome,
            resolutionNote: resolutionNote ?? null,
          },
          tx,
        );
        if (!recoveryAction) throw notFound("Active recovery action not found");

        return { issue, recoveryAction, chatRetry };
      });
      if (result.replayed) {
        res.json({
          issue: "workspaceRepairOnly" in result
            ? { ...result.issue, activeRecoveryAction: await recoveryActionsSvc.getActiveForIssue(result.issue.companyId, result.issue.id) }
            : result.issue,
          recoveryAction: result.recoveryAction,
        });
        return;
      }
      for (const publication of postCommitActivityPublications)
        publishActivity(publication);
      await flushIssuePostCommitActions(postCommitIssueActions);

      await routinesSvc.syncRunStatusForIssue(result.issue.id);

      if (sourceIssueStatus && existing.status !== result.issue.status) {
        await logActivity(db, {
          companyId: result.issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: result.issue.id,
          details: {
            identifier: result.issue.identifier,
            status: result.issue.status,
            source: "recovery_action_resolution",
            recoveryActionId: result.recoveryAction.id,
            _previous: {
              status: existing.status,
            },
          },
        });
      }

      await logActivity(db, {
        companyId: result.issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.recovery_action_resolved",
        entityType: "issue",
        entityId: result.issue.id,
        details: {
          identifier: result.issue.identifier,
          recoveryActionId: result.recoveryAction.id,
          recoveryActionStatus: result.recoveryAction.status,
          outcome: result.recoveryAction.outcome,
          sourceIssueStatus: sourceIssueStatus ?? null,
          resolutionNote: result.recoveryAction.resolutionNote,
          ...(workspaceBaseRef ? { workspaceBaseRef } : {}),
        },
      });

      if (result.chatRetry) {
        // The intent is committed with recovery resolution. A lost immediate
        // dispatch response cannot erase it; the durable sweep will continue.
        try {
          await opts.chatRunRetries!.processFailedChatRunRetry(
            result.chatRetry.actionId,
          );
        } catch {
          logger.warn(
            { retryActionId: result.chatRetry.actionId },
            "chat recovery retry dispatch deferred to durable worker",
          );
        }
      } else if (
        !executionReconciliation &&
        sourceIssueStatus === "todo" &&
        result.issue.assigneeAgentId &&
        (existing.status !== result.issue.status ||
          existing.assigneeAgentId !== result.issue.assigneeAgentId)
      ) {
        try {
          await enqueueRecoveryActionWakeup(result.issue.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_recovery_action_restored",
            payload: {
              issueId: result.issue.id,
              recoveryActionId: result.recoveryAction.id,
              mutation: "recovery_action_resolution",
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: result.issue.id,
              taskId: result.issue.id,
              wakeReason: "issue_recovery_action_restored",
              source: "issue.recovery_action_resolution",
              recoveryActionId: result.recoveryAction.id,
            },
          });
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: result.issue.id,
              agentId: result.issue.assigneeAgentId,
            },
            "failed to wake agent after recovery action restored issue",
          );
        }
      }

      res.json({
        issue: {
          ...result.issue,
          activeRecoveryAction: "workspaceRepairOnly" in result
            ? await recoveryActionsSvc.getActiveForIssue(result.issue.companyId, result.issue.id)
            : null,
        },
        recoveryAction: result.recoveryAction,
      });
    },
  );

  router.get("/issues/:id/work-products", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const workProducts = await workProductsSvc.listForIssue(issue.id, {
      companyId: issue.companyId,
      refreshPullRequests: req.query.refreshPullRequests === "true",
    });
    res.json(workProducts);
  });

  router.get("/companies/:companyId/issues/pull-request-work-products", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const query = pullRequestWorkProductsQuerySchema.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: pullRequestWorkProductsQueryError });
      return;
    }
    const issueIds = query.data.issueIds.toLowerCase().split(",");
    const readableIds = await readableIssueIds(req, companyId, issueIds);
    const workProducts = await workProductsSvc.listPullRequestsForIssues(companyId, [...readableIds]);
    res.set("Cache-Control", "private, no-store");
    res.json({ workProductsByIssueId: Object.fromEntries(workProducts) });
  });

  router.get("/issues/:id/external-objects", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await externalObjectsSvc.listForIssue(issue.id));
  });

  router.get("/issues/:id/external-object-summary", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await externalObjectsSvc.getIssueSummary(issue.id));
  });

  router.post(
    "/companies/:companyId/issues/external-object-summaries",
    validate(externalObjectSummariesSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const readableIds = await readableIssueIds(req, companyId, req.body.issueIds);
      const summaries = await externalObjectsSvc.getIssueSummaries(
        companyId,
        [...readableIds],
      );
      res.json({ summaries: Object.fromEntries(summaries) });
    },
  );

  router.post(
    "/issues/:id/external-objects/refresh",
    validate(refreshExternalObjectsSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const results = await externalObjectsSvc.refreshIssueObjects(issue.id, {
        companyId: issue.companyId,
        objectIds: req.body.objectIds,
        actor,
      });
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "external_object.refresh_requested",
        entityType: "issue",
        entityId: issue.id,
        details: {
          issueId: issue.id,
          objectIds: results.map((result) => result.object.id),
        },
      });
      res.json({ refreshed: results });
    },
  );

  registerIssueDocumentBatchRoute(router, db, {
    filterReadable: filterIssuesForActor,
    recordReads: async (req, issues) => {
      if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId) return;
      const input = { companyId: req.params.companyId as string, agentId: req.actor.agentId, runId: req.actor.runId };
      await recordCompletedHandoffReads(db, { ...input, tasks: issues })
        .catch(error => logger.warn({ err: error, runId: input.runId }, "could not record the completed handoffs a run read"));
      await recordChildTaskReads(db, { ...input, children: issues })
        .catch(error => logger.warn({ err: error, runId: input.runId }, "could not record the child tasks a run read"));
    },
  });

  router.get("/issues/:id/documents", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const docs = await documentsSvc.listIssueDocuments(issue.id, {
      companyId: issue.companyId,
      includeSystem: req.query.includeSystem === "true",
    });
    await recordAgentChildTaskRead(db, req, issue);
    res.json(docs);
  });

  router.get("/issues/:id/documents/:key", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const doc = await documentsSvc.getIssueDocumentByKey(issue.id, keyParsed.data);
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (!shouldIncludeDocumentAnnotations(req)) {
      await recordAgentChildTaskRead(db, req, issue);
      res.json(doc);
      return;
    }
    const annotations = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status: "open",
      includeComments: shouldIncludeDocumentAnnotationComments(req),
      viewer: annotationReactionViewer(req),
    });
    await recordAgentChildTaskRead(db, req, issue);
    res.json({ ...doc, annotations });
  });

  router.get("/issues/:id/documents/:key/annotations", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const status = req.query.status === "resolved" || req.query.status === "all" ? req.query.status : "open";
    const threads = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status,
      includeComments: parseBooleanQuery(req.query.includeComments),
      viewer: annotationReactionViewer(req),
    });
    res.json(threads);
  });

  router.post(
    "/issues/:id/documents/:key/annotations",
    validate(createDocumentAnnotationThreadSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (
        !(await assertAgentIssueMutationAllowed(req, res, issue, {
          allowVisibleIssueWrite: true,
        }))
      )
        return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const thread = await documentAnnotationsSvc.createThread(
        issue.id,
        keyParsed.data,
        req.body,
        annotationActor,
      );
      const firstComment = thread.comments[0];
      if (firstComment)
        await issueReferencesSvc.syncAnnotationComment(firstComment.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_thread_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          ...(thread.kind === "suggestion" ? { kind: thread.kind } : {}),
          commentId: firstComment?.id ?? null,
          revisionNumber: thread.currentRevisionNumber,
          ...(firstComment?.askedAgentId ? { askedAgentId: firstComment.askedAgentId } : {}),
          quote: thread.selectedText.slice(0, 240),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      res.status(201).json(thread);
    },
  );

  router.get(
    "/issues/:id/documents/:key/annotations/:threadId",
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }
      const thread = await documentAnnotationsSvc.getThreadForIssueDocument(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        annotationReactionViewer(req),
      );
      if (!thread) {
        res.status(404).json({ error: "Annotation thread not found" });
        return;
      }
      res.json(thread);
    },
  );

  router.post(
    "/issues/:id/documents/:key/annotations/:threadId/comments",
    validate(createDocumentAnnotationCommentSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const comment = await documentAnnotationsSvc.addComment(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await issueReferencesSvc.syncAnnotationComment(comment.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: keyParsed.data,
          documentKey: keyParsed.data,
          threadId: comment.threadId,
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          ...(comment.askedAgentId ? { askedAgentId: comment.askedAgentId } : {}),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      res.status(201).json(comment);
    },
  );

  router.patch(
    "/issues/:id/documents/:key/annotations/:threadId",
    validate(updateDocumentAnnotationThreadSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }
      const { actor, annotationActor } = annotationActorInput(req);
      const thread = await documentAnnotationsSvc.updateThread(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          req.body.suggestion
            ? "issue.document_suggestion_updated"
            : thread.status === "resolved"
              ? "issue.document_annotation_thread_resolved"
              : "issue.document_annotation_thread_reopened",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          status: thread.status,
          ...(thread.suggestionOutcome ? { suggestionOutcome: thread.suggestionOutcome } : {}),
        },
      });
      res.json(thread);
    },
  );

  async function setIssueAnnotationCommentReaction(
    req: Request,
    res: Response,
    present: boolean,
  ) {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(
      String(req.params.key ?? "")
        .trim()
        .toLowerCase(),
    );
    if (!keyParsed.success) {
      res.status(400).json({
        error: "Invalid document key",
        details: keyParsed.error.issues,
      });
      return;
    }
    const reactionParsed = documentAnnotationCommentReactionSchema.safeParse(
      req.params.reaction,
    );
    if (!reactionParsed.success) {
      res.status(400).json({
        error: "Invalid reaction",
        details: reactionParsed.error.issues,
      });
      return;
    }

    const { actor, annotationActor } = annotationActorInput(req);
    const result = await documentAnnotationsSvc.setCommentReaction({
      target: { kind: "issue", issueId: issue.id, key: keyParsed.data },
      threadId: req.params.threadId as string,
      commentId: req.params.commentId as string,
      reaction: reactionParsed.data,
      present,
      actor: annotationActor,
    });
    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: present
          ? "issue.document_annotation_comment_reaction_added"
          : "issue.document_annotation_comment_reaction_removed",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: keyParsed.data,
          documentKey: keyParsed.data,
          documentId: result.thread.documentId,
          threadId: result.thread.id,
          commentId: result.comment.id,
          reaction: reactionParsed.data,
        },
      });
    }

    const questionWakeAgentId = result.questionWakeAgentId ?? issue.assigneeAgentId;
    const chatOwnerAllowed =
      !issue.conversationAgentId || issue.conversationUserId === actor.actorId;
    if (
      present &&
      result.firstAdd &&
      !result.questionWakeSuppressed &&
      reactionParsed.data === "question" &&
      actor.actorType === "user" &&
      questionWakeAgentId &&
      chatOwnerAllowed &&
      !isClosedIssueStatus(issue.status)
    ) {
      await heartbeat.wakeup(questionWakeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: {
          issueId: issue.id,
          annotationCommentId: result.comment.id,
          annotationThreadId: result.thread.id,
          annotationReaction: "question",
          mutation: "annotation_reaction",
        },
        allowRunCoalescing: false,
        ...(result.questionWakeRequestId ? { executionWaitRequestId: result.questionWakeRequestId } : {}),
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
        contextSnapshot: {
          issueId: issue.id,
          taskId: issue.id,
          annotationCommentId: result.comment.id,
          annotationThreadId: result.thread.id,
          annotationReaction: "question",
          annotationReactionUserId: actor.actorId,
          source: "issue.document_annotation_reaction",
          wakeReason: "issue_commented",
        },
      }).catch((err: unknown) => {
        logger.warn(
          { err, issueId: issue.id, annotationCommentId: result.comment.id },
          "failed to wake assignee for an annotation question reaction",
        );
      });
    }

    res.json(result.comment);
  }

  router.put(
    "/issues/:id/documents/:key/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setIssueAnnotationCommentReaction(req, res, true),
  );

  router.delete(
    "/issues/:id/documents/:key/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setIssueAnnotationCommentReaction(req, res, false),
  );

  router.put(
    "/issues/:id/documents/:key",
    validate(upsertIssueDocumentSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }

      const actor = getActorInfo(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      let acceptedSuggestions: Awaited<
        ReturnType<typeof documentAnnotationsSvc.acceptSuggestions>
      > = [];
      const { live } = req.body;
      const liveDocument = live && req.actor.type === "board"
        ? await documentsSvc.getIssueDocumentByKey(issue.id, keyParsed.data)
        : null;
      const liveSave = liveDocument
        ? { companyId: issue.companyId, documentId: liveDocument.id, stamp: live }
        : null;
      const contributorUserIds = liveSave ? documentLiveRooms.contributorsOf(liveSave) : [];
      const result = await documentsSvc.upsertIssueDocument({
        issueId: issue.id,
        key: keyParsed.data,
        title: req.body.title ?? null,
        format: req.body.format,
        body: req.body.body,
        changeSummary:
          req.body.changeSummary ??
          describeAcceptedSuggestions(req.body.acceptedSuggestions),
        baseRevisionId: req.body.baseRevisionId ?? null,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        contributorUserIds,
        createdByRunId: actor.runId ?? null,
        lockedDocumentStrategy:
          req.actor.type === "agent" ? "create_new_document" : "conflict",
        mergesIntoOpenDocument: req.actor.type === "agent",
        beforeRevisionWrite: req.body.acceptedSuggestions?.length
          ? async (tx, documentId) => {
              acceptedSuggestions =
                await documentAnnotationsSvc.acceptSuggestions(tx, {
                  issueId: issue.id,
                  documentId,
                  suggestions: req.body.acceptedSuggestions,
                  actor: annotationActorInput(req).annotationActor,
                });
            }
          : undefined,
      });
      const doc = result.document;
      if (liveSave && doc.latestRevisionId) {
        documentLiveRooms.recordSave(liveSave, { id: doc.latestRevisionId, number: doc.latestRevisionNumber, body: doc.body });
      }
      const redirectedFromLockedDocument =
        "redirectedFromLockedDocument" in result
          ? result.redirectedFromLockedDocument
          : null;
      await issueReferencesSvc.syncDocument(doc.id);
      await externalObjectsSvc.syncDocumentSafely(doc.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );
      const remappedAnnotations = result.created
        ? []
        : await documentAnnotationsSvc.remapOpenThreadsForDocument({
            issueId: issue.id,
            key: doc.key,
            documentId: doc.id,
            nextRevisionId: doc.latestRevisionId,
            nextRevisionNumber: doc.latestRevisionNumber,
            nextBody: doc.body,
          });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: result.created
          ? "issue.document_created"
          : "issue.document_updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: doc.key,
          documentId: doc.id,
          title: doc.title,
          format: doc.format,
          revisionId: doc.latestRevisionId,
          revisionNumber: doc.latestRevisionNumber,
          redirectedFromLockedDocument,
          ...(contributorUserIds.length > 0 ? { contributorUserIds } : {}),
          ...(acceptedSuggestions.length > 0
            ? { acceptedSuggestionCount: acceptedSuggestions.length }
            : {}),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      if (acceptedSuggestions.length > 0) {
        await logActivitiesBatch(
          db,
          acceptedSuggestions.map(({ id: threadId }) => ({
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.document_annotation_thread_resolved",
            entityType: "issue",
            entityId: issue.id,
            details: {
              key: doc.key,
              documentKey: doc.key,
              documentId: doc.id,
              threadId,
              status: "resolved",
              suggestionOutcome: "accepted",
              revisionNumber: doc.latestRevisionNumber,
            },
          })),
        );
      }

      for (const remap of remappedAnnotations) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.document_annotation_remapped",
          entityType: "issue",
          entityId: issue.id,
          details: {
            key: doc.key,
            documentId: doc.id,
            threadId: remap.thread.id,
            revisionNumber: doc.latestRevisionNumber,
            anchorState: remap.thread.anchorState,
            anchorConfidence: remap.thread.anchorConfidence,
            snapshotId: remap.snapshot.id,
          },
        });
      }

      if (!result.created) {
        const expiredInteractions = await issueThreadInteractionService(
          db,
        ).expireStaleRequestConfirmationsForIssueDocument(
          issue,
          {
            id: doc.id,
            key: doc.key,
            latestRevisionId: doc.latestRevisionId,
            latestRevisionNumber: doc.latestRevisionNumber,
          },
          {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          },
        );
        await logExpiredRequestConfirmations({
          issue,
          interactions: expiredInteractions,
          actor,
          source: "issue.document_updated",
        });
        await queueExpiredInteractionReviewPathRecovery({
          issue,
          interactions: expiredInteractions,
          actor,
          source: "issue.document_updated",
        });
      }

      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "document",
        actor,
        documentChanged: true,
      });

      res.status(result.created ? 201 : 200).json(
        "hasMergedEdits" in result && result.hasMergedEdits ? { ...doc, notice: MERGED_EDITS_NOTICE } : doc,
      );
    },
  );

  router.post("/issues/:id/documents/:key/lock", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "User authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(
      String(req.params.key ?? "")
        .trim()
        .toLowerCase(),
    );
    if (!keyParsed.success) {
      res.status(400).json({
        error: "Invalid document key",
        details: keyParsed.error.issues,
      });
      return;
    }

    const actor = getActorInfo(req);
    const result = await documentsSvc.lockIssueDocument({
      issueId: issue.id,
      key: keyParsed.data,
      lockedByAgentId: actor.agentId ?? null,
      lockedByUserId: actor.actorType === "user" ? actor.actorId : null,
    });

    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_locked",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
          lockedAt: result.document.lockedAt,
        },
      });
    }

    res.json(result.document);
  });

  router.post("/issues/:id/documents/:key/unlock", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "User authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(
      String(req.params.key ?? "")
        .trim()
        .toLowerCase(),
    );
    if (!keyParsed.success) {
      res.status(400).json({
        error: "Invalid document key",
        details: keyParsed.error.issues,
      });
      return;
    }

    const actor = getActorInfo(req);
    const result = await documentsSvc.unlockIssueDocument(
      issue.id,
      keyParsed.data,
    );

    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_unlocked",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
        },
      });
    }

    res.json(result.document);
  });

  router.get("/issues/:id/documents/:key/revisions/:revisionId", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const key = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    const revisionId = z.string().uuid().safeParse(req.params.revisionId);
    if (!key.success || !revisionId.success) throw badRequest("Invalid document revision reference");
    const revision = await documentsSvc.getIssueDocumentRevision(issue.id, key.data, revisionId.data);
    if (!revision) throw notFound("Document revision not found");
    res.json(revision);
  });

  router.get("/issues/:id/documents/:key/revisions", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const revisions = await documentsSvc.listIssueDocumentRevisions(issue.id, keyParsed.data);
    res.json(revisions);
  });

  router.post(
    "/issues/:id/documents/:key/revisions/:revisionId/restore",
    validate(restoreIssueDocumentRevisionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const revisionId = req.params.revisionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const keyParsed = issueDocumentKeySchema.safeParse(
        String(req.params.key ?? "")
          .trim()
          .toLowerCase(),
      );
      if (!keyParsed.success) {
        res.status(400).json({
          error: "Invalid document key",
          details: keyParsed.error.issues,
        });
        return;
      }

      const actor = getActorInfo(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const result = await documentsSvc.restoreIssueDocumentRevision({
        issueId: issue.id,
        key: keyParsed.data,
        revisionId,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      });
      await issueReferencesSvc.syncDocument(result.document.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      await externalObjectsSvc.syncDocumentSafely(result.document.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );
      const remappedAnnotations =
        await documentAnnotationsSvc.remapOpenThreadsForDocument({
          issueId: issue.id,
          key: result.document.key,
          documentId: result.document.id,
          nextRevisionId: result.document.latestRevisionId,
          nextRevisionNumber: result.document.latestRevisionNumber,
          nextBody: result.document.body,
        });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_restored",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
          format: result.document.format,
          revisionId: result.document.latestRevisionId,
          revisionNumber: result.document.latestRevisionNumber,
          restoredFromRevisionId: result.restoredFromRevisionId,
          restoredFromRevisionNumber: result.restoredFromRevisionNumber,
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      for (const remap of remappedAnnotations) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.document_annotation_remapped",
          entityType: "issue",
          entityId: issue.id,
          details: {
            key: result.document.key,
            documentId: result.document.id,
            threadId: remap.thread.id,
            revisionNumber: result.document.latestRevisionNumber,
            anchorState: remap.thread.anchorState,
            anchorConfidence: remap.thread.anchorConfidence,
            snapshotId: remap.snapshot.id,
          },
        });
      }

      const expiredInteractions = await issueThreadInteractionService(
        db,
      ).expireStaleRequestConfirmationsForIssueDocument(
        issue,
        {
          id: result.document.id,
          key: result.document.key,
          latestRevisionId: result.document.latestRevisionId,
          latestRevisionNumber: result.document.latestRevisionNumber,
        },
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );
      await logExpiredRequestConfirmations({
        issue,
        interactions: expiredInteractions,
        actor,
        source: "issue.document_restored",
      });
      await queueExpiredInteractionReviewPathRecovery({
        issue,
        interactions: expiredInteractions,
        actor,
        source: "issue.document_restored",
      });

      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "document",
        actor,
        documentChanged: true,
      });

      res.json(result.document);
    },
  );

  router.delete("/issues/:id/documents/:key", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "User authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(
      String(req.params.key ?? "")
        .trim()
        .toLowerCase(),
    );
    if (!keyParsed.success) {
      res.status(400).json({
        error: "Invalid document key",
        details: keyParsed.error.issues,
      });
      return;
    }
    const referenceSummaryBefore =
      await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    const removed = await documentsSvc.deleteIssueDocument(
      issue.id,
      keyParsed.data,
    );
    if (!removed) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    await issueReferencesSvc.deleteDocumentSource(removed.id);
    const referenceSummaryAfter =
      await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    if (removed) await externalObjectsSvc.syncDocumentSafely(removed.id);
    const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
      referenceSummaryBefore,
      referenceSummaryAfter,
    );
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.document_deleted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        key: removed.key,
        documentId: removed.id,
        title: removed.title,
        ...summarizeIssueReferenceActivityDetails({
          addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
            summarizeIssueRelationForActivity,
          ),
          removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
            summarizeIssueRelationForActivity,
          ),
          currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
            summarizeIssueRelationForActivity,
          ),
        }),
      },
    });
    const expiredInteractions = await issueThreadInteractionService(
      db,
    ).expireStaleRequestConfirmationsForIssueDocument(
      issue,
      {
        id: removed.id,
        key: removed.key,
        latestRevisionId: null,
        latestRevisionNumber: null,
      },
      {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      },
    );
    await logExpiredRequestConfirmations({
      issue,
      interactions: expiredInteractions,
      actor,
      source: "issue.document_deleted",
    });
    await queueExpiredInteractionReviewPathRecovery({
      issue,
      interactions: expiredInteractions,
      actor,
      source: "issue.document_deleted",
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "document",
      actor,
      documentChanged: true,
    });
    res.json({ ok: true });
  });

  router.post(
    "/issues/:id/work-products",
    validate(createIssueWorkProductSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const actor = getActorInfo(req);
      const createInput = {
        ...req.body,
        projectId: req.body.projectId ?? issue.projectId ?? null,
      };
      const createdByRunId = await resolveWorkProductCreatedByRunId(
        req,
        res,
        issue.companyId,
        req.body,
        "create",
      );
      if (createdByRunId === undefined) return;
      createInput.createdByRunId = createdByRunId;
      if (
        createdByRunId &&
        (createInput.type === "pull_request" || createInput.type === "commit")
      ) {
        const runDiffSummary =
          await workProductsSvc.latestRunDiffSummary(createdByRunId);
        createInput.metadata = enrichWorkProductMetadataWithDiff(
          createInput.metadata,
          runDiffSummary ??
            (createInput.type === "commit"
              ? await workProductsSvc.resolveCommitDiffSummary(
                  issue.companyId,
                  createInput,
                )
              : null),
        );
      }
      if (requiresPaperclipAttachmentMetadata(createInput)) {
        createInput.metadata = await canonicalizePaperclipArtifactMetadata({
          issue,
          metadata: req.body.metadata ?? null,
        });
      }
      const attachmentId =
        createInput.type === "artifact" && createInput.provider === "paperclip"
          ? (createInput.metadata as Record<string, unknown> | null)
              ?.attachmentId
          : null;
      const existingRunAttachmentProduct =
        typeof attachmentId === "string" && createdByRunId
          ? await db
              .select({ id: issueWorkProducts.id })
              .from(issueWorkProducts)
              .where(
                and(
                  eq(issueWorkProducts.companyId, issue.companyId),
                  eq(issueWorkProducts.issueId, issue.id),
                  eq(issueWorkProducts.type, "artifact"),
                  eq(issueWorkProducts.provider, "paperclip"),
                  eq(issueWorkProducts.externalId, attachmentId),
                  eq(issueWorkProducts.createdByRunId, createdByRunId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : null;
      const product = existingRunAttachmentProduct
        ? await workProductsSvc.update(
            existingRunAttachmentProduct.id,
            createInput,
            actor.agentId,
          )
        : await workProductsSvc.createForIssue(
            issue.id,
            issue.companyId,
            createInput,
            actor.agentId,
          );
      if (!product) {
        res.status(422).json({ error: "Invalid work product payload" });
        return;
      }
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.work_product_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          workProductId: product.id,
          type: product.type,
          provider: product.provider,
        },
      });
      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "work_product",
        actor,
        workProductChanged: true,
      });
      await materializeArtifactReviewDocumentBestEffort({
        issue,
        workProduct: product,
        actor,
      });

      res.status(201).json(product);
    },
  );

  async function ensureArtifactReviewDocumentForWorkProduct(input: {
    issue: NonNullable<Awaited<ReturnType<typeof svc.getById>>>;
    workProduct: NonNullable<
      Awaited<ReturnType<typeof workProductsSvc.getById>>
    >;
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const { issue, workProduct, actor } = input;
    const result = await artifactReviewDocumentsSvc.ensureForWorkProduct({
      issue: { id: issue.id, companyId: issue.companyId },
      workProduct,
    });
    if (!result.revisionChanged) return result;
    const doc = result.document;
    await issueReferencesSvc.syncDocument(doc.id);
    await externalObjectsSvc.syncDocumentSafely(doc.id);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: result.created
        ? "issue.document_created"
        : "issue.document_updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        key: doc.key,
        documentId: doc.id,
        title: doc.title,
        format: doc.format,
        revisionId: doc.latestRevisionId,
        revisionNumber: doc.latestRevisionNumber,
        workProductId: workProduct.id,
        artifactReviewDocument: true,
      },
    });
    for (const remap of result.remappedAnnotations) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_remapped",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: doc.key,
          documentId: doc.id,
          threadId: remap.thread.id,
          revisionNumber: doc.latestRevisionNumber,
          anchorState: remap.thread.anchorState,
          anchorConfidence: remap.thread.anchorConfidence,
          snapshotId: remap.snapshot.id,
        },
      });
    }
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "document",
      actor,
      documentChanged: true,
    });
    return result;
  }

  async function materializeArtifactReviewDocumentBestEffort(input: {
    issue: NonNullable<Awaited<ReturnType<typeof svc.getById>>>;
    workProduct: NonNullable<
      Awaited<ReturnType<typeof workProductsSvc.getById>>
    >;
    actor: ReturnType<typeof getActorInfo>;
  }) {
    if (!isMarkdownArtifactWorkProduct(input.workProduct)) return;
    try {
      await ensureArtifactReviewDocumentForWorkProduct(input);
    } catch (error) {
      // Work-product writes stay fail-open: raw open and download remain
      // available, and the explicit review-document endpoint is the retry path.
      logger.warn(
        {
          err: error,
          issueId: input.issue.id,
          workProductId: input.workProduct.id,
        },
        "markdown work product review-document materialization failed",
      );
    }
  }

  router.post(
    "/issues/:id/work-products/:workProductId/review-document",
    async (req, res) => {
      const id = req.params.id as string;
      const workProductId = req.params.workProductId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const workProduct = await workProductsSvc.getById(workProductId);
      if (
        !workProduct ||
        workProduct.issueId !== issue.id ||
        workProduct.companyId !== issue.companyId
      ) {
        res.status(404).json({ error: "Work product not found" });
        return;
      }
      const actor = getActorInfo(req);
      const result = await ensureArtifactReviewDocumentForWorkProduct({
        issue,
        workProduct,
        actor,
      });
      res.status(result.created ? 201 : 200).json(result.document);
    },
  );

  router.patch(
    "/work-products/:id",
    validate(updateIssueWorkProductSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const existing = await getAccessibleResource(
        req,
        res,
        workProductsSvc.getById(id),
        "Work product not found",
      );
      if (!existing) return;
      const issue = await svc.getById(existing.issueId);
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const actor = getActorInfo(req);
      const patch = { ...req.body };
      const createdByRunId = await resolveWorkProductCreatedByRunId(
        req,
        res,
        existing.companyId,
        req.body,
        "update",
      );
      if (
        createdByRunId === undefined &&
        Object.prototype.hasOwnProperty.call(req.body, "createdByRunId")
      )
        return;
      if (createdByRunId !== undefined) patch.createdByRunId = createdByRunId;
      if (requiresPaperclipAttachmentMetadata(patch, existing)) {
        if (patch.metadata !== undefined) {
          patch.metadata = await canonicalizePaperclipArtifactMetadata({
            issue,
            metadata: patch.metadata ?? null,
          });
        } else if (!requiresPaperclipAttachmentMetadata(existing)) {
          res
            .status(422)
            .json({ error: "Attachment-backed artifact metadata is required" });
          return;
        }
      }
      const product = await workProductsSvc.update(id, patch, actor.agentId);
      if (!product) {
        res.status(404).json({ error: "Work product not found" });
        return;
      }
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.work_product_updated",
        entityType: "issue",
        entityId: existing.issueId,
        details: {
          workProductId: product.id,
          changedKeys: Object.keys(req.body).sort(),
        },
      });
      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "work_product",
        actor,
        workProductChanged: true,
      });
      const reviewDocumentInputChanged = [
        "type",
        "provider",
        "metadata",
        "title",
        "createdByRunId",
      ].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
      if (reviewDocumentInputChanged) {
        await materializeArtifactReviewDocumentBestEffort({
          issue,
          workProduct: product,
          actor,
        });
      }
      res.json(product);
    },
  );

  router.delete("/work-products/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      workProductsSvc.getById(id),
      "Work product not found",
    );
    if (!existing) return;
    const issue = await svc.getById(existing.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue)))
      return;
    await requireDeletionApproval(db, req.actor, {
      companyId: existing.companyId, kind: "work product", id: existing.id, name: existing.title,
    });
    const removed = await workProductsSvc.remove(id, req.actor.type === "agent" ? req.actor.agentId : null);
    if (!removed) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.work_product_deleted",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: removed.id, type: removed.type },
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "work_product",
      actor,
      workProductChanged: true,
    });
    res.json(removed);
  });

  router.post("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") { res.status(403).json({ error: "User authentication required" }); return; }
    if (!req.actor.userId) { res.status(403).json({ error: "User context required" }); return; }
    const input = markIssueReadSchema.parse(req.body ?? {});
    let readAt: Date | SQL = new Date();
    if (input.throughCommentId) {
      if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) throw forbidden("Only the chat owner can mark a conversation message read");
      const [comment] = await db.select({ createdAt: sql<string>`${issueComments.createdAt}::text` }).from(issueComments).where(and(
        eq(issueComments.id, input.throughCommentId), eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
        isNull(issueComments.deletedAt),
      ));
      if (!comment) throw notFound("Chat message not found");
      readAt = sql`${comment.createdAt}::timestamptz`;
    }
    const readState = await svc.markRead(issue.companyId, issue.id, req.actor.userId, readAt);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
      runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, action: "issue.read_marked",
      entityType: "issue", entityId: issue.id, details: { userId: req.actor.userId, lastReadAt: readState.lastReadAt },
    });
    res.json(readState);
  });

  router.delete("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "User authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "User context required" });
      return;
    }
    const removed = await svc.markUnread(
      issue.companyId,
      issue.id,
      req.actor.userId,
    );
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.read_unmarked",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId },
    });
    res.json({ id: issue.id, removed });
  });

  async function resolveInboxArchiveTarget(
    req: Request,
    issue: { id: string; companyId: string },
  ) {
    if (req.actor.type === "board") {
      if (!req.actor.userId)
        throw forbidden("User context required", {
          code: "inbox_target_user_unresolved",
        });
      return {
        userId: req.actor.userId,
        targetResolvedFrom: "responsible_user" as const,
        policyMode: null,
      };
    }
    if (req.actor.type !== "agent")
      throw unauthorized("Authentication required");

    const explicitUserId =
      typeof req.body?.userId === "string"
        ? req.body.userId.trim() || null
        : null;
    const responsibleUserId = req.actor.onBehalfOfUserId?.trim() || null;
    const userId = explicitUserId ?? responsibleUserId;
    if (!userId) {
      throw forbidden("Inbox target user could not be resolved", {
        code: "inbox_target_user_unresolved",
      });
    }

    const decision = await access.decide({
      actor: req.actor,
      action: "inbox:manage",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
      },
      scope: { userId },
    });
    if (!decision.allowed) {
      const code =
        decision.reason === "inbox_management_disabled"
          ? "inbox_management_disabled"
          : decision.reason === "inbox_agent_not_allowed" ||
              decision.reason === "deny_low_trust_boundary"
            ? "inbox_agent_not_allowed"
            : decision.reason === "inbox_target_user_unresolved"
              ? "inbox_target_user_unresolved"
              : userId !== responsibleUserId
                ? "inbox_cross_user_grant_required"
                : "inbox_agent_not_allowed";
      throw forbidden(decision.explanation, { code, reason: decision.reason });
    }

    return {
      userId,
      targetResolvedFrom: explicitUserId
        ? ("explicit" as const)
        : ("responsible_user" as const),
      policyMode: decision.inboxPolicyMode ?? "open",
    };
  }

  router.post(
    "/issues/:id/inbox-archive",
    validate(inboxArchiveBodySchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const target = await resolveInboxArchiveTarget(req, issue);
      const actor = getActorInfo(req);
      const archiveState = await svc.archiveInbox(
        issue.companyId,
        issue.id,
        target.userId,
        new Date(),
        {
          archivedByActorType: req.actor.type === "agent" ? "agent" : "user",
          archivedByAgentId: actor.agentId,
          archivedByRunId: actor.runId,
        },
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.inbox_archived",
        entityType: "issue",
        entityId: issue.id,
        details: {
          userId: target.userId,
          archivedAt: archiveState.archivedAt,
          targetResolvedFrom: target.targetResolvedFrom,
          ...(target.policyMode ? { policyMode: target.policyMode } : {}),
        },
      });
      res.json(archiveState);
    },
  );

  router.delete(
    "/issues/:id/inbox-archive",
    validate(inboxArchiveBodySchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const target = await resolveInboxArchiveTarget(req, issue);
      const removed = await svc.unarchiveInbox(
        issue.companyId,
        issue.id,
        target.userId,
      );
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.inbox_unarchived",
        entityType: "issue",
        entityId: issue.id,
        details: {
          userId: target.userId,
          targetResolvedFrom: target.targetResolvedFrom,
          ...(target.policyMode ? { policyMode: target.policyMode } : {}),
        },
      });
      res.json(removed ?? { ok: true, userId: target.userId });
    },
  );

  router.get("/issues/:id/approvals", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue) return;
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await issueApprovalsSvc.listApprovalsForIssue(issue.id));
  });

  router.post(
    "/issues/:id/approvals",
    validate(linkIssueApprovalSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue)))
        return;
      if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId)))
        return;

      const actor = getActorInfo(req);
      await issueApprovalsSvc.link(id, req.body.approvalId, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.approval_linked",
        entityType: "issue",
        entityId: issue.id,
        details: { approvalId: req.body.approvalId },
      });

      const approvals = await issueApprovalsSvc.listApprovalsForIssue(id);
      res.status(201).json(approvals);
    },
  );

  router.delete("/issues/:id/approvals/:approvalId", async (req, res) => {
    const id = req.params.id as string;
    const approvalId = req.params.approvalId as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue)))
      return;
    if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId)))
      return;

    await issueApprovalsSvc.unlink(id, approvalId);

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.approval_unlinked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId },
    });

    res.json({ ok: true });
  });

  router.post(
    "/companies/:companyId/issues",
    applyCreateIssueStatusDefault,
    validateIssueMutationBody(createIssueSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (isSkillTestScopedActor(req)) {
        res.status(403).json({
          error: "Skill-test run tokens cannot create issues.",
          details: {
            scopedIssueId:
              req.actor.keyScope?.kind === "skill_test"
                ? req.actor.keyScope.issueId
                : null,
            securityPrinciples: [
              "Least Privilege",
              "Complete Mediation",
              "Fail Securely",
            ],
          },
        });
        return;
      }
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectIssueWorkspaceCommandPaths(req.body),
      );
      const sanitizedBody = await sanitizeIssueCreateAttribution(
        db,
        req,
        res,
        companyId,
        req.body,
        {
          surface: "issues.create",
        },
      );
      if (!sanitizedBody) return;
      const {
        watchdogDiscovery: rawWatchdogDiscovery,
        onboardingFirstTask: rawOnboardingFirstTask,
        channel: rawChannel,
        pluginAvailabilityNotification,
        ...rawCreateBody
      } = sanitizedBody;
      if (pluginAvailabilityNotification && req.actor.type !== "board") {
        res.status(403).json({ error: "Only a board user can request a plugin availability email" });
        return;
      }
      const notificationRecipient = pluginAvailabilityNotification
        ? await resolvePluginAvailabilityRecipient(db, req.actor.userId) : null;
      const subscription = pluginAvailabilityNotification && notificationRecipient
        ? { pluginName: pluginAvailabilityNotification.pluginName, email: notificationRecipient } : null;
      if (rawChannel != null && rawCreateBody.scope === "chat") {
        throw unprocessable("Conversation issues cannot belong to a channel");
      }
      // The onboarding first-task marker grants privileged, server-owned behavior:
      // it stamps the onboarding origin (which suppresses the seeded description in
      // the UI) and seeds a comment authored *as the assigned agent*. Honor it only
      // when the request is genuinely the onboarding wizard creating a company's
      // very first task, verified server-side so a client marker alone cannot
      // trigger it:
      //   1. the caller is a human board/user session (the wizard never runs as an
      //      agent), and
      //   2. the company has no existing issues yet — i.e. this really is the first
      //      task. An established company creating an ordinary issue can never reach
      //      the greeting/description-suppression path, so no board caller can
      //      fabricate a statement attributed to an assigned agent on a normal task.
      // Fails closed: if it is not verifiably the first task, the flag is ignored
      // and an ordinary issue is created. The zero-count read below is only a
      // fast-path gate — overlapping requests could both observe zero — so the
      // partial unique index issues_onboarding_first_task_uq is what atomically
      // enforces at most one onboarding first task per company; the create call
      // handles losing that race by degrading to an ordinary issue.
      const onboardingFirstTaskRequested =
        rawOnboardingFirstTask === true && req.actor.type === "board";
      let isOnboardingFirstTask = onboardingFirstTaskRequested
        ? (await svc.count(companyId)) === 0
        : false;
      const watchdogDiscovery =
        normalizeWatchdogDiscovery(rawWatchdogDiscovery);
      const watchdogProductBugFollowUp =
        await resolveTaskWatchdogProductBugFollowUp(
          req,
          res,
          companyId,
          watchdogDiscovery,
        );
      if (watchdogProductBugFollowUp === false) return;
      const conversationAgentId = !rawCreateBody.assigneeAgentId && !rawCreateBody.assigneeUserId && rawChannel == null
        ? await resolveRunConversationAgentId(req, companyId) : null;
      const normalizedAssigneeAgentId =
        await normalizeIssueAssigneeAgentReference(
          companyId,
          rawCreateBody.assigneeAgentId ?? conversationAgentId ?? undefined,
          { actorType: req.actor.type },
        );
      // A delegated follow-up from an ordinary execution task keeps that task as
      // its structural parent when the agent omits `parentId`. An explicit
      // `parentId: null` is an intentional standalone task and is honored.
      const runDelegationParentId =
        !watchdogProductBugFollowUp && rawCreateBody.parentId === undefined
          ? await resolveRunDelegationParentDefault(
              req,
              companyId,
              rawCreateBody,
              normalizedAssigneeAgentId ?? null,
            )
          : null;
      const effectiveParentId = watchdogProductBugFollowUp
        ? null
        : (runDelegationParentId ?? rawCreateBody.parentId);
      // Board users nest freely. Agents build at most parent → child trees: a
      // deeper request is placed beside the requester, never rejected. The
      // service applies the same placement; authorization below checks both the
      // requested parent and the parent that is actually written.
      // Watchdog-scoped runs are authorized for the watched subtree, so their
      // tasks keep the requested parent, as on the /children route.
      const parentDepthPolicy: IssueParentDepthPolicy =
        req.actor.type === "board" ||
        (Boolean(effectiveParentId) && (await resolveTaskWatchdogMutationScope(db, req.actor)).kind === "watchdog")
          ? "allow_nested"
          : "flatten";
      const parentPlacement = await resolveRouteParentPlacement(
        companyId,
        effectiveParentId ?? null,
        parentDepthPolicy,
      );
      let createParent: Awaited<ReturnType<typeof svc.getById>> | null = null;
      if (req.actor.type === "agent" && effectiveParentId) {
        createParent = await svc.getById(effectiveParentId);
        if (!createParent || createParent.companyId !== companyId) {
          res.status(404).json({ error: "Parent issue not found" });
          return;
        }
        assertDirectMcpAgentOrdinaryIssue(req, createParent);
        if (
          !isTaskBridgeKeyActor(req) &&
          !(await assertIssueWriteInfluenceAllowed(req, res, createParent))
        )
          return;
        const placedParentId = parentPlacement.effectiveParentId;
        if (placedParentId && placedParentId !== createParent.id) {
          const placedParent = await svc.getById(placedParentId);
          if (placedParent) assertDirectMcpAgentOrdinaryIssue(req, placedParent);
          if (
            !placedParent ||
            (!isTaskBridgeKeyActor(req) &&
              !(await assertIssueWriteInfluenceAllowed(req, res, placedParent)))
          ) {
            if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
            return;
          }
        }
      }
      if (
        !watchdogProductBugFollowUp &&
        !(await assertTaskWatchdogCreateIssueAllowed(
          req,
          res,
          companyId,
          createParent,
        ))
      )
        return;
      await assertNoAgentDelegationCycle({
        actorType: req.actor.type,
        actorAgentId: req.actor.agentId,
        parentIssueId:
          typeof effectiveParentId === "string" ? effectiveParentId : null,
        assigneeAgentId: normalizedAssigneeAgentId ?? null,
      });
      const actor = getActorInfo(req);
      const runWorkspaceInheritanceSourceIssueId =
        hasExplicitIssueWorkspaceCreateSelection(rawCreateBody)
          ? null
          : await resolveRunIssueWorkspaceInheritanceSource(companyId, actor);
      // When this is genuinely the onboarding first task, the server owns the task
      // description: invoke the first-task skill and ignore any client-supplied
      // description. Best-effort: a read failure must not fail issue creation.
      let onboardingFirstTaskDescription: string | null = null;
      if (isOnboardingFirstTask && !watchdogProductBugFollowUp) {
        try {
          onboardingFirstTaskDescription = await buildOnboardingFirstTaskBrief();
        } catch (err) {
          logger.warn(
            { err, companyId },
            "failed to assemble onboarding first-task brief",
          );
        }
      }
      const createBody = {
        ...rawCreateBody,
        parentId: effectiveParentId,
        parentDepthPolicy,
        ...(parentDepthPolicy === "flatten" && effectiveParentId
          ? { expectedParentId: parentPlacement.effectiveParentId }
          : {}),
        ...(normalizedAssigneeAgentId !== undefined
          ? { assigneeAgentId: normalizedAssigneeAgentId }
          : {}),
        ...(runWorkspaceInheritanceSourceIssueId
          ? {
              inheritExecutionWorkspaceFromIssueId:
                runWorkspaceInheritanceSourceIssueId,
            }
          : {}),
        ...(isOnboardingFirstTask && !watchdogProductBugFollowUp
          ? {
              originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND,
              ...(onboardingFirstTaskDescription !== null
                ? { description: onboardingFirstTaskDescription }
                : {}),
            }
          : {}),
        ...(watchdogProductBugFollowUp
          ? {
              description: appendWatchdogDiscoveryContext({
                description: rawCreateBody.description,
                discovery: watchdogProductBugFollowUp.discovery,
                sourceIssue: watchdogProductBugFollowUp.sourceIssue,
                watchdogIssue: watchdogProductBugFollowUp.watchdogIssue,
                stopFingerprint:
                  watchdogProductBugFollowUp.scope.stopFingerprint,
                runId: actor.runId,
              }),
              projectId:
                rawCreateBody.projectId ??
                watchdogProductBugFollowUp.sourceIssue.projectId,
              goalId:
                rawCreateBody.goalId ??
                watchdogProductBugFollowUp.sourceIssue.goalId,
              billingCode:
                rawCreateBody.billingCode ??
                watchdogProductBugFollowUp.sourceIssue.billingCode,
              originKind: TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
              originId: watchdogProductBugFollowUp.sourceIssue.id,
              originRunId: actor.runId,
              originFingerprint: [
                TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
                watchdogProductBugFollowUp.sourceIssue.id,
                actor.runId ?? randomUUID(),
              ].join(":"),
            }
          : {}),
      };
    if (createBody.parentId) {
      const parent = await svc.getById(createBody.parentId);
      if (!parent || parent.companyId !== companyId || !(await assertIssueReadAllowed(req, res, parent))) {
        if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
        return;
      }
    }
    if (createBody.originRunId) {
      const [originRun] = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, createBody.originRunId), eq(heartbeatRuns.companyId, companyId)));
      if (!originRun || !(await canActorReadHeartbeatRun(db, access, req.actor, originRun))) {
        res.status(404).json({ error: "Origin run not found" });
        return;
      }
    }
    if (createBody.projectId) {
      const selectedProject = await projectsSvc.getById(createBody.projectId);
      if (!selectedProject || selectedProject.companyId !== companyId) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
      const projectDecision = await access.decide({
        actor: req.actor,
        action: "project:read",
        resource: { type: "project", companyId, projectId: selectedProject.id },
      });
      if (!projectDecision.allowed) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
    }
      const createAssignmentScope = {
        projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId }),
        parentIssueId: parentPlacement.effectiveParentId ?? null,
        assigneeAgentId: createBody.assigneeAgentId ?? null,
        assigneeUserId: rawCreateBody.assigneeUserId ?? null,
      };
      await assertTaskBridgeCreateAllowed(
        req,
        companyId,
        createAssignmentScope,
      );
      const lowTrustCreation = await assertLowTrustTaskCreationAllowed(
        db,
        companyId,
        {
          rawVisibility: res.locals.rawCreateIssueVisibility,
          assigneeAgentId: createBody.assigneeAgentId ?? null,
          parentId: effectiveParentId ?? null,
          projectId: createAssignmentScope.projectId ?? null,
          executionPolicy: createBody.executionPolicy,
        },
        req.actor,
      );
      if (
        req.actor.type === "agent" ||
        rawCreateBody.assigneeAgentId ||
        rawCreateBody.assigneeUserId
      ) {
        await assertCanAssignTasks(req, companyId, createAssignmentScope);
      }
      await assertIssueEnvironmentSelection(
        companyId,
        createBody.executionWorkspaceSettings?.environmentId,
      );

      const executionPolicy = applyActorMonitorScheduledBy(
        await resolveCreatedIssueExecutionPolicy(
          req,
          companyId,
          createAssignmentScope.projectId,
          createBody.executionPolicy,
        ),
        actor.actorType,
      );
      await assertCanManageIssueMonitor(
        access,
        req,
        companyId,
        createBody.assigneeAgentId ?? null,
        Boolean(executionPolicy?.monitor),
      );
      const issueId = randomUUID();
      let deduplicationReason: "idempotency_key" | "recent_open_title" | null =
        null;
      assertActorMayWriteIssueScope(req, createBody.scope);
      const {
        channelPublications: createChannelPublications,
        patch: structuredCreatePatch,
      } = await resolveStructuredIssueCreateFields(db, req, companyId, {
        rawChannel,
        kvLabels: createBody.kvLabels,
        resultSchemaRef: createBody.resultSchemaRef,
        schemaBlocks: createBody.schemaBlocks,
        description: createBody.description,
      });
      if (structuredCreatePatch.channelId) {
        await assertLowTrustTaskCreationAllowed(
          db,
          companyId,
          {
            rawVisibility: res.locals.rawCreateIssueVisibility,
            channelId: structuredCreatePatch.channelId,
          },
          req.actor,
        );
      }
      const createInput = {
        ...createBody,
        ...structuredCreatePatch,
        ...(lowTrustCreation ? { visibility: lowTrustCreation.visibility } : {}),
        ...(Boolean(rawCreateBody.projectId) ? { projectIdExplicit: true } : {}),
        workspaceSelectionActor: req.actor,
        projectId: createAssignmentScope.projectId,
        ...(taskBridgeOriginForActor(req) ?? {}),
        id: issueId,
        originRunId: createBody.originRunId ?? actor.runId,
        originIdentityContextId: req.actor.identityContextId ?? null,
        executionPolicy,
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId,
        actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
        trustExplicitResponsibleUserId: actor.actorType === "user",
        watchdogActorRunId: actor.runId,
        assertCanReuseIssue: (existing: typeof issueRows.$inferSelect) => assertCanReuseCreatedIssue(req, existing),
        onDeduplicated: (reason: "idempotency_key" | "recent_open_title") => {
          deduplicationReason = reason;
        },
      };
      const createAcceptedIssue = (data: typeof createInput) => {
        if (isDirectMcpAgent(req)) {
          return db.transaction(async tx => {
            await lockAgentMcpMutation(tx, companyId, req.actor, "create_task");
            return svc.create(companyId, data, tx);
          });
        }
        if (!subscription && (actor.actorType !== "user" || isOnboardingFirstTask || !data.assigneeAgentId || ["backlog", "done", "cancelled"].includes(data.status ?? ""))) {
          return svc.create(companyId, data);
        }
        return db.transaction(async tx => {
          // Wait for any in-flight delivery before taking the company issue counter lock.
          const group = subscription
            ? await lockSubscription(tx, companyId, subscription.email, subscription.pluginName)
            : undefined;
          const created = await svc.create(companyId, data, tx);
          if (!deduplicationReason && subscription && group) {
            await savePluginAvailabilityNotification(tx, group, companyId, created.id, subscription.email, subscription.pluginName);
          }
          if (!deduplicationReason && !isOnboardingFirstTask && actor.actorType === "user" && created.assigneeAgentId && !["backlog", "done", "cancelled"].includes(created.status)) {
            await enqueueFastResponse(tx as unknown as Db, { companyId, issueId: created.id, agentId: created.assigneeAgentId,
              responsibleUserId: actor.actorId, sourceKey: `issue:${created.id}`, acceptedAt: new Date(created.createdAt) });
          }
          return created;
        });
      };
      let issue: Awaited<ReturnType<typeof svc.create>>;
      try {
        issue = await createAcceptedIssue(createInput);
      } catch (error) {
        // Concurrent onboarding creates can both pass the zero-count fast path;
        // the issues_onboarding_first_task_uq index rejects the loser here. Fail
        // closed: drop the privileged origin (and with it the agent-attributed
        // greeting) and create an ordinary issue instead.
        if (!(isOnboardingFirstTask && isOnboardingFirstTaskConflict(error)))
          throw error;
        isOnboardingFirstTask = false;
        const { originKind: _onboardingOriginKind, ...ordinaryCreateInput } =
          createInput;
        issue = await createAcceptedIssue(ordinaryCreateInput);
      }
      for (const pub of createChannelPublications) {
        publishActivity(pub);
      }
      let pluginAvailabilitySubscription: "subscribed" | "unavailable" | undefined;
      if (pluginAvailabilityNotification) {
        // A replay reports the original outcome without adding or changing consent.
        const subscribed = deduplicationReason
          ? issue.createdByUserId === actor.actorId && await hasPluginAvailabilitySubscription(db, companyId, issue.id)
          : Boolean(subscription);
        pluginAvailabilitySubscription = subscribed ? "subscribed" : "unavailable";
      }
      if (deduplicationReason) {
      const referenceSummary = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const visibleReferenceSummary = await redactIssueReferenceEdges(req, companyId, referenceSummary);
        res.status(200).json({
          ...stripIssueClaimTokenHash(issue),
          channelPath: await resolveVisibleChannelPathForIssue(req, issue),
          deduplicated: true,
          deduplicationReason,
          pluginAvailabilitySubscription,
        relatedWork: visibleReferenceSummary,
        referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
        });
        return;
      }

      const canStartCreateWakeConcurrently =
        actor.actorType === "user" &&
        !isOnboardingFirstTask &&
        !isClosedIssueStatus(issue.status) &&
        Boolean(issue.assigneeAgentId);
      const runCreatePostCommitFanout = async () => {
        await retainBacklogHumanAssignment(db, issue, actor);
        const [referenceSummary] = await Promise.all([
          issueReferencesSvc
            .syncIssue(issue.id)
            .then(() => issueReferencesSvc.listIssueReferenceSummary(issue.id)),
          externalObjectsSvc.syncIssueSafely(issue.id),
        ]);
        const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
          issueReferencesSvc.emptySummary(),
          referenceSummary,
        );
        await Promise.all([
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.created",
            entityType: "issue",
            entityId: issue.id,
            details: {
              title: issue.title,
              identifier: issue.identifier,
              ...(runDelegationParentId && issue.parentId === runDelegationParentId
                ? { parentId: issue.parentId, parentDefaultedFromRunIssue: true }
                : {}),
              ...(issue.parentAdjusted
                ? {
                    parentId: issue.parentId,
                    parentAdjusted: issue.parentAdjusted,
                    ...(runDelegationParentId ? { parentDefaultedFromRunIssue: true } : {}),
                  }
                : {}),
              ...(watchdogProductBugFollowUp
                ? {
                    watchdogDiscovery: {
                      kind: watchdogProductBugFollowUp.discovery.kind,
                      sourceIssueId: watchdogProductBugFollowUp.sourceIssue.id,
                      sourceIssueIdentifier:
                        watchdogProductBugFollowUp.sourceIssue.identifier,
                      watchdogIssueId:
                        watchdogProductBugFollowUp.watchdogIssue?.id ?? null,
                      watchdogIssueIdentifier:
                        watchdogProductBugFollowUp.watchdogIssue?.identifier ??
                        null,
                      stopFingerprint:
                        watchdogProductBugFollowUp.scope.stopFingerprint,
                    },
                  }
                : {}),
              ...buildCreateIssueActivityStatusDetails(issue, res),
              ...(Array.isArray(req.body.blockedByIssueIds)
                ? { blockedByIssueIds: req.body.blockedByIssueIds }
                : {}),
              ...summarizeIssueReferenceActivityDetails({
                addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
                removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
                currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
              }),
            },
          }),
          executionPolicy?.monitor
            ? logActivity(db, {
                companyId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                runId: actor.runId,
                agentApiKeyId: actor.agentApiKeyId,
                action: "issue.monitor_scheduled",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  identifier: issue.identifier,
                  nextCheckAt: executionPolicy.monitor.nextCheckAt,
                  notes: executionPolicy.monitor.notes,
                  scheduledBy: executionPolicy.monitor.scheduledBy,
                  serviceName: executionPolicy.monitor.serviceName ?? null,
                  timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
                  maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
                  recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
                },
              })
            : Promise.resolve(),
          issue.watchdog
            ? logActivity(db, {
                companyId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                runId: actor.runId,
                agentApiKeyId: actor.agentApiKeyId,
                action: "issue.watchdog_created",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  identifier: issue.identifier,
                  watchdogId: issue.watchdog.id,
                  watchdogAgentId: issue.watchdog.watchdogAgentId,
                  source: "issue.create",
                },
              })
            : Promise.resolve(),
        ]);
        return referenceSummary;
      };
      const createPostCommitPromise = canStartCreateWakeConcurrently
        ? runCreatePostCommitFanout()
        : null;
      createPostCommitPromise?.catch(() => {});
      const referenceSummaryBeforeWake = createPostCommitPromise
        ? null
        : await runCreatePostCommitFanout();

      if (isOnboardingFirstTask && issue.assigneeAgentId) {
        try {
          const [company, assigneeAgent] = await Promise.all([
            companiesSvc.getById(companyId),
            agentsSvc.getById(issue.assigneeAgentId),
          ]);
          const greetingBody = await renderOnboardingGreeting({
            agentName: assigneeAgent?.name ?? null,
            organizationName: company?.name ?? null,
          });
          await svc.addComment(
            issue.id,
            greetingBody,
            { agentId: issue.assigneeAgentId },
            {
              authorType: "agent",
              authorizationReason: ONBOARDING_GREETING_AUTHORIZATION_REASON,
            },
          );
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id, companyId },
            "failed to seed onboarding first-task greeting",
          );
        }

        try {
          await issueThreadInteractionService(db).create(
            issue,
            {
              kind: "ask_user_questions",
              idempotencyKey: `onboarding-first-task:${issue.id}:opening-question`,
              continuationPolicy: "wake_assignee",
              payload: await buildOnboardingFirstTaskOpeningQuestion(),
            },
            { agentId: issue.assigneeAgentId },
          );
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id, companyId },
            "failed to seed onboarding first-task opening question",
          );
        }
      }

      let cloudTrialWorkHeld = false;
      try {
        cloudTrialWorkHeld =
          !isOnboardingFirstTask &&
          !issue.conversationAgentId &&
          isCloudTrialWorkGateExecutableStatus(issue.status) &&
          !isCloudTrialWorkGateExemptOriginKind(issue.originKind)
            ? (
                await getDefaultCloudTrialInferenceController().holdIssueForWorkGate(db, companyId, {
                  id: issue.id,
                  identifier: issue.identifier ?? null,
                  title: issue.title,
                  assigneeAgentId: issue.assigneeAgentId ?? null,
                })
              ).held
            : false;
      } catch (err) {
        if (createPostCommitPromise) await createPostCommitPromise.catch(() => {});
        throw err;
      }

      if (!isOnboardingFirstTask && !isClosedIssueStatus(issue.status) && !cloudTrialWorkHeld) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "create",
          contextSource: "issue.create",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      const [referenceSummary] = await Promise.all([
        createPostCommitPromise ?? Promise.resolve(referenceSummaryBeforeWake!),
        queueTaskWatchdogEvaluation(issue, actor.runId),
      ]);

    const visibleReferenceSummary = await redactIssueReferenceEdges(req, companyId, referenceSummary);
      res.status(201).json({
        ...stripIssueClaimTokenHash(issue),
        pluginAvailabilitySubscription,
        channelPath: await resolveVisibleChannelPathForIssue(req, issue),
      relatedWork: visibleReferenceSummary,
      referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
      });
    },
  );

  router.post(
    "/issues/:id/children",
    applyCreateIssueStatusDefault,
    validateIssueMutationBody(createChildIssueSchema),
    async (req, res) => {
      const parentId = req.params.id as string;
      const parent = await getAccessibleResource(
        req,
        res,
        svc.getById(parentId),
        "Parent issue not found",
      );
      if (!parent) return;
      if (
        !isTaskBridgeKeyActor(req) &&
        !(await assertIssueWriteInfluenceAllowed(req, res, parent))
      )
        return;
      if (
        !(await assertTaskWatchdogCreateIssueAllowed(
          req,
          res,
          parent.companyId,
          parent,
        ))
      )
        return;
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectIssueWorkspaceCommandPaths(req.body),
      );
      const sanitizedBody = await sanitizeIssueCreateAttribution(
        db,
        req,
        res,
        parent.companyId,
        req.body,
        {
          surface: "issues.children.create",
          entityId: parent.id,
        },
      );
      if (!sanitizedBody) return;
      const normalizedAssigneeAgentId =
        await normalizeIssueAssigneeAgentReference(
          parent.companyId,
          sanitizedBody.assigneeAgentId as string | null | undefined,
          { actorType: req.actor.type },
        );
      await assertNoAgentDelegationCycle({
        actorType: req.actor.type,
        actorAgentId: req.actor.agentId,
        parentIssueId: parent.id,
        assigneeAgentId: normalizedAssigneeAgentId ?? null,
      });
      const { channel: rawChildChannel, ...rawChildBody } = sanitizedBody;
      const createBody = {
        ...rawChildBody,
        ...(normalizedAssigneeAgentId !== undefined
          ? { assigneeAgentId: normalizedAssigneeAgentId }
          : {}),
      };
      assertActorMayWriteIssueScope(req, createBody.scope);
      const {
        channelPublications: childChannelPublications,
        patch: structuredChildPatch,
      } = await resolveStructuredIssueCreateFields(db, req, parent.companyId, {
        rawChannel: rawChildChannel,
        kvLabels: createBody.kvLabels,
        resultSchemaRef: createBody.resultSchemaRef,
        schemaBlocks: createBody.schemaBlocks,
        description: createBody.description,
      });
      // Board users nest freely, and watchdog follow-ups are located by parent.
      // Other agents build at most parent → child trees: a child of a child is
      // placed beside it instead (never rejected).
      const childSerializationContext =
        await resolveWatchdogFollowUpSerializationContext(req, parent);
      const childParentDepthPolicy: IssueParentDepthPolicy =
        req.actor.type === "board" ||
        childSerializationContext ||
        (await resolveTaskWatchdogMutationScope(db, req.actor)).kind === "watchdog"
          ? "allow_nested"
          : "flatten";
      const childPlacement = await resolveRouteParentPlacement(
        parent.companyId, parent.id, childParentDepthPolicy,
      );
      if (
        req.actor.type === "agent" &&
        childPlacement.effectiveParentId &&
        childPlacement.effectiveParentId !== parent.id
      ) {
        const placedParent = await svc.getById(childPlacement.effectiveParentId);
        if (
          !placedParent ||
          (!isTaskBridgeKeyActor(req) &&
            !(await assertIssueWriteInfluenceAllowed(req, res, placedParent)))
        ) {
          if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
          return;
        }
      }
      const childAssignmentScope = {
        projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId: parent.companyId, parentId: parent.id }),
        parentIssueId: childPlacement.effectiveParentId,
        assigneeAgentId: createBody.assigneeAgentId ?? null,
        assigneeUserId: createBody.assigneeUserId ?? null,
      };
      await assertTaskBridgeCreateAllowed(
        req,
        parent.companyId,
        childAssignmentScope,
      );
      if (
        req.actor.type === "agent" ||
        sanitizedBody.assigneeAgentId ||
        sanitizedBody.assigneeUserId
      ) {
        await assertCanAssignTasks(req, parent.companyId, childAssignmentScope);
      }
      await assertIssueEnvironmentSelection(
        parent.companyId,
        createBody.executionWorkspaceSettings?.environmentId,
      );

      const actor = getActorInfo(req);
      const serializationContext = childSerializationContext;
      const currentSerializedChild = serializationContext
        ? await findCurrentSerializedWatchdogChild(parent)
        : null;
      const executionPolicy = applyActorMonitorScheduledBy(
        await resolveCreatedIssueExecutionPolicy(
          req,
          parent.companyId,
          childAssignmentScope.projectId,
          createBody.executionPolicy,
        ),
        actor.actorType,
      );
      await assertCanManageIssueMonitor(
        access,
        req,
        parent.companyId,
        createBody.assigneeAgentId ?? null,
        Boolean(executionPolicy?.monitor),
      );
      const issueId = randomUUID();
      const lowTrustChildCreation = await assertLowTrustTaskCreationAllowed(
        db,
        parent.companyId,
        {
          rawVisibility: res.locals.rawCreateIssueVisibility,
          assigneeAgentId: createBody.assigneeAgentId ?? null,
          parentId: childPlacement.effectiveParentId ?? parent.id,
          projectId: childAssignmentScope.projectId ?? null,
          channelId: structuredChildPatch.channelId ?? null,
          executionPolicy: createBody.executionPolicy,
        },
        req.actor,
      );
      const { issue, parentBlockerAdded } = await svc.createChild(parent.id, {
        ...createBody,
        ...structuredChildPatch,
        ...(lowTrustChildCreation ? { visibility: lowTrustChildCreation.visibility } : {}),
        ...(Boolean(createBody.projectId) ? { projectIdExplicit: true } : {}),
        parentDepthPolicy: childParentDepthPolicy,
        ...(childParentDepthPolicy === "flatten" ? { expectedParentId: childPlacement.effectiveParentId } : {}),
        workspaceSelectionActor: req.actor,
        projectId: childAssignmentScope.projectId,
        ...(taskBridgeOriginForActor(req) ?? {}),
        id: issueId,
        executionPolicy,
        ...(currentSerializedChild
          ? {
              status: "blocked",
              blockedByIssueIds: mergeIssueBlockerIds(
                createBody.blockedByIssueIds,
                currentSerializedChild.id,
              ),
            }
          : {}),
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId,
        actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
        trustExplicitResponsibleUserId: actor.actorType === "user",
        actorAgentId: actor.agentId,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        watchdogActorRunId: actor.runId,
        assertCanReuseIssue: (existing) => assertCanReuseCreatedIssue(req, existing),
      });
      for (const pub of childChannelPublications) {
        publishActivity(pub);
      }
      await externalObjectsSvc.syncIssueSafely(issue.id);

      await logActivity(db, {
        companyId: parent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.child_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          parentId: issue.parentId,
          ...(issue.parentAdjusted
            ? { requestedParentId: parent.id, parentAdjusted: issue.parentAdjusted }
            : {}),
          createdByRequest: childCreatedByRequest(issueId, issue.id),
          identifier: issue.identifier,
          title: issue.title,
          ...buildCreateIssueActivityStatusDetails(issue, res),
          inheritedExecutionWorkspaceFromIssueId: parent.id,
          ...(Array.isArray(req.body.blockedByIssueIds)
            ? { blockedByIssueIds: req.body.blockedByIssueIds }
            : {}),
          ...(parentBlockerAdded ? { parentBlockerAdded: true } : {}),
          ...(serializationContext
            ? {
                watchdogFollowUpsSerialized: true,
                serializedBehindIssueId: currentSerializedChild?.id ?? null,
              }
            : {}),
        },
      });

      if (executionPolicy?.monitor) {
        await logActivity(db, {
          companyId: parent.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.monitor_scheduled",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            parentId: parent.id,
            nextCheckAt: executionPolicy.monitor.nextCheckAt,
            notes: executionPolicy.monitor.notes,
            scheduledBy: executionPolicy.monitor.scheduledBy,
            serviceName: executionPolicy.monitor.serviceName ?? null,
            timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
            maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
            recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
          },
        });
      }

      if (issue.watchdog) {
        await logActivity(db, {
          companyId: parent.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.watchdog_created",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            watchdogId: issue.watchdog.id,
            watchdogAgentId: issue.watchdog.watchdogAgentId,
            source: "issue.child_create",
            parentId: parent.id,
          },
        });
      }

      await retainBacklogHumanAssignment(db, issue, actor);
      if (!serializationContext || !currentSerializedChild) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "create",
          contextSource: "issue.child_create",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      await blockWatchdogParentOnCurrentChild({
        actor,
        watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
        currentChildIssueId: currentSerializedChild?.id ?? issue.id,
      });
      await queueTaskWatchdogEvaluation(issue, actor.runId);

      res.status(201).json({
        ...stripIssueClaimTokenHash(issue),
        channelPath: await resolveVisibleChannelPathForIssue(req, issue),
      });
    },
  );

  router.get("/issues/:id/accepted-plan-decompositions", async (req, res) => {
    const sourceIssue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!sourceIssue || !(await assertIssueReadAllowed(req, res, sourceIssue))) return;
    res.json(await svc.listAcceptedPlanDecompositions(sourceIssue.id));
  });

  router.post(
    "/issues/:id/accepted-plan-decompositions",
    validateIssueMutationBody(createAcceptedPlanDecompositionSchema),
    async (req, res) => {
      const sourceIssueId = req.params.id as string;
      const sourceIssue = await getAccessibleResource(
        req,
        res,
        svc.getById(sourceIssueId),
        "Issue not found",
      );
      if (!sourceIssue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, sourceIssue)))
        return;

      const requestedChildren = [];
      for (const child of req.body.children as Array<
        (typeof req.body.children)[number]
      >) {
        const sanitizedChild = await sanitizeIssueCreateAttribution(
          db,
          req,
          res,
          sourceIssue.companyId,
          child,
          {
            surface: "issues.accepted_plan_decomposition",
            entityId: sourceIssue.id,
          },
        );
        if (!sanitizedChild) return;
        const normalizedAssigneeAgentId =
          await normalizeIssueAssigneeAgentReference(
            sourceIssue.companyId,
            sanitizedChild.assigneeAgentId as string | null | undefined,
            { actorType: req.actor.type },
          );
        const childBody = {
          ...sanitizedChild,
          ...(normalizedAssigneeAgentId !== undefined
            ? { assigneeAgentId: normalizedAssigneeAgentId }
            : {}),
        };
        assertActorMayWriteIssueScope(req, childBody.scope);
        requestedChildren.push(childBody);
        assertNoAgentHostWorkspaceCommandMutation(
          req,
          collectIssueWorkspaceCommandPaths(childBody),
        );
        if (childBody.assigneeAgentId || childBody.assigneeUserId) {
          await assertCanAssignTasks(req, sourceIssue.companyId, {
            projectId: childBody.projectId ?? sourceIssue.projectId ?? null,
            parentIssueId: sourceIssue.id,
            assigneeAgentId: childBody.assigneeAgentId ?? null,
            assigneeUserId: childBody.assigneeUserId ?? null,
          });
        }
        await assertIssueEnvironmentSelection(
          sourceIssue.companyId,
          childBody.executionWorkspaceSettings?.environmentId,
        );
      }

      const actor = getActorInfo(req);
      const normalizedChildren = [];
      for (const child of requestedChildren) {
        const executionPolicy = applyActorMonitorScheduledBy(
          normalizeIssueExecutionPolicy(child.executionPolicy),
          actor.actorType,
        );
        await assertCanManageIssueMonitor(
          access,
          req,
          sourceIssue.companyId,
          child.assigneeAgentId ?? null,
          Boolean(executionPolicy?.monitor),
        );
        const childIssueId = randomUUID();
        normalizedChildren.push({
          ...child,
          ...(Boolean(child.projectId) ? { projectIdExplicit: true } : {}),
          workspaceSelectionActor: req.actor,
          id: childIssueId,
          executionPolicy,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          actorRunId: actor.runId,
          actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
          trustExplicitResponsibleUserId: actor.actorType === "user",
          actorAgentId: actor.agentId,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
        });
      }
      const serializationContext =
        await resolveWatchdogFollowUpSerializationContext(req, sourceIssue);
      const existingSerializedChild = serializationContext
        ? await findCurrentSerializedWatchdogChild(sourceIssue)
        : null;
      const serializedBlockedChildIds = new Set<string>();
      if (serializationContext) {
        for (let index = 0; index < normalizedChildren.length; index += 1) {
          const blockerIssueId: string | null =
            index === 0
              ? (existingSerializedChild?.id ?? null)
              : (normalizedChildren[index - 1]?.id ?? null);
          if (!blockerIssueId) continue;
          normalizedChildren[index] = {
            ...normalizedChildren[index],
            status: "blocked",
            blockedByIssueIds: mergeIssueBlockerIds(
              normalizedChildren[index].blockedByIssueIds,
              blockerIssueId,
            ),
          };
          serializedBlockedChildIds.add(normalizedChildren[index].id);
        }
      }

      const result = await svc.decomposeAcceptedPlan(sourceIssue.id, {
        acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
        children: normalizedChildren,
        actorAgentId: actor.agentId,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId ?? null,
      });

      await logActivity(db, {
        companyId: sourceIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.accepted_plan_decomposition_updated",
        entityType: "issue",
        entityId: sourceIssue.id,
        details: {
          identifier: sourceIssue.identifier,
          acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
          decompositionId: result.decomposition.id,
          status: result.decomposition.status,
          requestedChildCount: req.body.children.length,
          childIssueIds: result.childIssueIds,
          newlyCreatedChildIssueIds: result.newlyCreatedIssues.map(
            (issue) => issue.id,
          ),
          ...(serializationContext
            ? {
                watchdogFollowUpsSerialized: true,
                currentSerializedChildIssueId:
                  existingSerializedChild?.id ??
                  result.newlyCreatedIssues[0]?.id ??
                  null,
                serializedBlockedChildIssueIds: [...serializedBlockedChildIds],
              }
            : {}),
        },
      });

      for (const issue of result.newlyCreatedIssues) {
        await logActivity(db, {
          companyId: sourceIssue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.child_created",
          entityType: "issue",
          entityId: issue.id,
          details: {
            parentId: sourceIssue.id,
            createdByRequest: true,
            identifier: issue.identifier,
            title: issue.title,
            inheritedExecutionWorkspaceFromIssueId: sourceIssue.id,
            acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
            ...buildCreateIssueActivityStatusDetails(issue, res),
            ...(serializationContext
              ? {
                  watchdogFollowUpsSerialized: true,
                  serializedBlocked: serializedBlockedChildIds.has(issue.id),
                }
              : {}),
          },
        });

        const executionPolicy = normalizeIssueExecutionPolicy(
          issue.executionPolicy,
        );
        if (executionPolicy?.monitor) {
          await logActivity(db, {
            companyId: sourceIssue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.monitor_scheduled",
            entityType: "issue",
            entityId: issue.id,
            details: {
              identifier: issue.identifier,
              parentId: sourceIssue.id,
              acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
              nextCheckAt: executionPolicy.monitor.nextCheckAt,
              notes: executionPolicy.monitor.notes,
              scheduledBy: executionPolicy.monitor.scheduledBy,
              serviceName: executionPolicy.monitor.serviceName ?? null,
              timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
              maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
              recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
            },
          });
        }

        await retainBacklogHumanAssignment(db, issue, actor);
        if (!serializedBlockedChildIds.has(issue.id)) {
          void queueIssueAssignmentWakeup({
            heartbeat,
            issue,
            reason: "issue_assigned",
            mutation: "accepted_plan_decomposition",
            contextSource: "issue.accepted_plan_decomposition",
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
          });
        }
        await queueTaskWatchdogEvaluation(issue, actor.runId);
      }
      await blockWatchdogParentOnCurrentChild({
        actor,
        watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
        currentChildIssueId:
          existingSerializedChild?.id ?? result.newlyCreatedIssues[0]?.id,
      });

      res.json({
        decomposition: result.decomposition,
        childIssueIds: result.childIssueIds,
        newlyCreatedChildIssueIds: result.newlyCreatedIssues.map(
          (issue) => issue.id,
        ),
      });
    },
  );

  router.post("/issues/:id/monitor/check-now", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    await assertCanManageIssueMonitor(
      access,
      req,
      issue.companyId,
      issue.assigneeAgentId,
      true,
    );

    const actor = getActorInfo(req);
    const waitingRetry = issue.monitorNextCheckAt
      ? null
      : await svc.getCurrentScheduledRetry?.(issue.id, { companyId: issue.companyId });
    if (waitingRetry?.status === "scheduled_retry") {
      // The banner also shows "Check now" for a scheduled retry, such as a
      // usage wait. With no monitor, the check is that retry: it starts now
      // and rechecks availability before any work. It needs the same access
      // as starting that retry directly.
      assertBoard(req);
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const decision = await decideIssueAccess(req, issue, "issue:mutate");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      const retry = await heartbeat.retryScheduledRetryNow({
        issueId: issue.id,
        actor: { actorType: actor.actorType, actorId: actor.actorId },
      });
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.scheduled_retry_retry_now", entityType: "issue", entityId: issue.id,
        agentId: retry.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
        runId: retry.scheduledRetry?.runId ?? null,
        details: { outcome: retry.outcome, message: retry.message, source: "monitor_check_now" },
      });
      if (retry.outcome === "no_scheduled_retry") {
        throw conflict("Nothing is waiting to be checked on this task anymore. Refresh the task to see its current state.",
          { code: "issue_monitor_check_deferred", reason: "no_scheduled_check" });
      }
      if (retry.outcome === "gate_suppressed") {
        throw conflict("The check could not start because the task changed. Refresh the task to see its current state.",
          { code: "issue_monitor_check_deferred", reason: "gate_suppressed" });
      }
      res.json({ ok: true, outcome: retry.outcome, message: retry.message });
      return;
    }
    const result = await heartbeat.triggerIssueMonitor(issue.id, {
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
    });
    if (result.outcome !== "triggered") {
      throw conflict(
        result.reason === "execution_reconciliation_required"
          ? "The previous run is still being recovered. Try again when recovery finishes."
          : result.reason === "monitor_replaced"
          ? "The monitor changed during this check. Review the task's current state before trying again."
          : "The monitor check did not start. Refresh the task to see its current state.",
        { code: "issue_monitor_check_deferred", reason: result.reason },
      );
    }

    res.json({ ok: true });
  });

  router.post("/issues/:id/scheduled-retry/retry-now", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));

    const actor = getActorInfo(req);
    const result = await heartbeat.retryScheduledRetryNow({
      issueId: issue.id,
      actor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
      },
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "issue.scheduled_retry_retry_now",
      entityType: "issue",
      entityId: issue.id,
      agentId: result.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
      runId: result.scheduledRetry?.runId ?? null,
      details: {
        outcome: result.outcome,
        message: result.message,
        scheduledRetry: result.scheduledRetry,
      },
    });

    res.json(result);
  });

  router.get("/issues/:id/privacy-constraints", async (req, res) => {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await resolveManagedIssueForPrivacy(req, res, issue))) return;
    // A task owner need not be able to read its surrounding private scope.
    // Read policy internally and return only action hints, never scope identity.
    const [
      project,
      parent,
      subtreeLowTrustAssignees,
      privateDescendants,
      referencedPrivateCandidates,
      linkedRestrictedDbRows,
    ] = await Promise.all([
      issue.projectId
        ? db.select({ visibility: projects.visibility, personalOwnerUserId: projects.personalOwnerUserId })
            .from(projects).where(and(eq(projects.id, issue.projectId), eq(projects.companyId, issue.companyId)))
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      issue.privacyParentIssueId
        ? db.select({ visibility: issueRows.visibility, projectId: issueRows.projectId })
            .from(issueRows).where(and(eq(issueRows.id, issue.privacyParentIssueId), eq(issueRows.companyId, issue.companyId)))
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      findLowTrustAssigneesInSubtree(db, issue.companyId, issue.id),
      findPrivateDescendantsInSubtree(db, issue.companyId, issue.id),
      db.select({
          id: issueRows.id,
          companyId: issueRows.companyId,
          identifier: issueRows.identifier,
          title: issueRows.title,
          projectId: issueRows.projectId,
          parentId: issueRows.parentId,
          status: issueRows.status,
          assigneeAgentId: issueRows.assigneeAgentId,
          assigneeUserId: issueRows.assigneeUserId,
          responsibleUserId: issueRows.responsibleUserId,
          createdByUserId: issueRows.createdByUserId,
        })
        .from(issueReferenceMentions)
        .innerJoin(
          issueRows,
          and(
            eq(issueRows.id, issueReferenceMentions.targetIssueId),
            eq(issueRows.companyId, issue.companyId),
          ),
        )
        .where(
          and(
            eq(issueReferenceMentions.companyId, issue.companyId),
            eq(issueReferenceMentions.sourceIssueId, issue.id),
            or(eq(issueRows.visibility, "private"), sql`${issueRows.privacyRootIssueId} is not null`),
          ),
        ),
      db.select({
          id: recordDatabases.id,
          path: recordDatabases.path,
          name: recordDatabases.name,
          accessMode: recordDatabases.accessMode,
          createdByUserId: recordDatabases.createdByUserId,
        })
        .from(recordIssueLinks)
        .innerJoin(
          companyRecords,
          and(eq(companyRecords.id, recordIssueLinks.recordId), eq(companyRecords.companyId, issue.companyId)),
        )
        .innerJoin(
          recordDatabases,
          and(
            eq(recordDatabases.id, companyRecords.databaseId),
            eq(recordDatabases.companyId, issue.companyId),
            eq(recordDatabases.accessMode, "restricted"),
            isNull(recordDatabases.archivedAt),
          ),
        )
        .where(
          and(
            eq(recordIssueLinks.companyId, issue.companyId),
            eq(recordIssueLinks.issueId, issue.id),
          ),
        ),
    ]);
    const [parentProject] = parent?.projectId ? await db.select({ visibility: projects.visibility })
      .from(projects).where(and(eq(projects.id, parent.projectId), eq(projects.companyId, issue.companyId))) : [];

    // Filter private descendants to only those the caller can read, manage, and publish
    // (including full parent-chain validation up to `issue.id`).
    const manageableDescendants = await batchFilterReadableAndManageableIssues(
      req,
      issue.companyId,
      privateDescendants.map((desc) => ({
        ...desc,
        companyId: issue.companyId,
      })),
    );
    const { publishableIds: publishableDescendantIds } = await computePublishableDescendants(
      db,
      issue.companyId,
      issue.id,
      manageableDescendants,
    );

    const rootLowTrust = subtreeLowTrustAssignees.find((entry) => entry.isRoot) ?? null;
    const assignedLowTrustAgent = rootLowTrust
      ? { id: rootLowTrust.agentId, name: rootLowTrust.agentName }
      : null;
    const descendantLowTrustAssignees = subtreeLowTrustAssignees
      .filter((entry) => !entry.isRoot && publishableDescendantIds.has(entry.issueId))
      .map((entry) => ({
        issueId: entry.issueId,
        identifier: entry.identifier,
        agentId: entry.agentId,
        agentName: entry.agentName,
      }));
    const shareDescendantLowTrustAgentNames = [
      ...new Set(
        subtreeLowTrustAssignees
          .filter((entry) => !entry.isRoot)
          .map((entry) => entry.agentName),
      ),
    ];

    const uniqueRefMap = new Map<string, (typeof referencedPrivateCandidates)[number]>();
    for (const candidate of referencedPrivateCandidates) {
      if (candidate.id === issue.id || uniqueRefMap.has(candidate.id)) continue;
      uniqueRefMap.set(candidate.id, candidate);
    }
    const manageableReferenced = await batchFilterReadableAndManageableIssues(
      req,
      issue.companyId,
      [...uniqueRefMap.values()],
    );
    const referencedPrivateIssues = manageableReferenced.map((candidate) => ({
      id: candidate.id,
      identifier: candidate.identifier,
      title: candidate.title,
    }));

    const uniqueDbMap = new Map<string, (typeof linkedRestrictedDbRows)[number]>();
    for (const row of linkedRestrictedDbRows) {
      if (!uniqueDbMap.has(row.id)) uniqueDbMap.set(row.id, row);
    }
    const linkedDbIds = [...uniqueDbMap.keys()];
    const allDbPermRows = linkedDbIds.length > 0
      ? await db
          .select({
            databaseId: recordDatabasePermissions.databaseId,
            principalType: recordDatabasePermissions.principalType,
            principalId: recordDatabasePermissions.principalId,
            canRead: recordDatabasePermissions.canRead,
            canCreate: recordDatabasePermissions.canCreate,
            canUpdate: recordDatabasePermissions.canUpdate,
            canDelete: recordDatabasePermissions.canDelete,
            canManageSchema: recordDatabasePermissions.canManageSchema,
          })
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, issue.companyId),
              inArray(recordDatabasePermissions.databaseId, linkedDbIds),
            ),
          )
      : [];
    const permsByDbId = new Map<string, typeof allDbPermRows>();
    for (const row of allDbPermRows) {
      const list = permsByDbId.get(row.databaseId) ?? [];
      list.push(row);
      permsByDbId.set(row.databaseId, list);
    }
    const recordActor = linkedDbIds.length > 0
      ? await resolveRecordServiceActor(db, req, issue.companyId, { allowLowTrustRecordBoundary: true })
      : undefined;
    const readableLinkedDbs = [...uniqueDbMap.values()].filter((dbRow) => {
      const perms = permsByDbId.get(dbRow.id) ?? [];
      return evaluateEffectivePermissions(recordActor, dbRow, perms).read === true;
    });
    const readableDbIds = new Set(readableLinkedDbs.map((row) => row.id));
    const writerPermRows = allDbPermRows.filter(
      (row) =>
        readableDbIds.has(row.databaseId) &&
        row.principalType === "agent" &&
        (row.canCreate || row.canUpdate || row.canDelete),
    );
    const writerAgentIds = writerPermRows.map((row) => row.principalId);
    const lowTrustWriterMap = writerAgentIds.length > 0
      ? await areAgentsPositivelyLowTrust(db, issue.companyId, writerAgentIds)
      : new Map<string, boolean>();
    const dbHasLowTrustWriter = new Set<string>();
    for (const row of writerPermRows) {
      if (lowTrustWriterMap.get(row.principalId) === true) {
        dbHasLowTrustWriter.add(row.databaseId);
      }
    }
    const linkedRestrictedDatabases = readableLinkedDbs.map((entry) => ({
      id: entry.id,
      path: entry.path,
      name: entry.name,
      hasLowTrustWriters: dbHasLowTrustWriter.has(entry.id),
    }));

    res.json({
      publicBlockedBy: project?.visibility === "private" && !project.personalOwnerUserId ? "project"
        : parent?.visibility === "private" || parentProject?.visibility === "private" ? "parent" : null,
      leavesPersonalProject: project?.visibility === "private" && Boolean(project.personalOwnerUserId),
      assignedLowTrustAgent,
      descendantLowTrustAssignees,
      shareDescendantLowTrustAgentNames,
      privateSubtaskCount: publishableDescendantIds.size,
      referencedPrivateIssues,
      linkedRestrictedDatabases,
    } satisfies IssuePrivacyConstraints);
    // Visibility writes still recheck these rules under the privacy-tree lock.
  });

  router.get("/issues/:id/access-grants", async (req, res) => {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
    if (!managedIssue) return;
    const ancestry = await db.select().from(issueRows).where(inArray(issueRows.id, sql`(
      with recursive ancestry as (
        select id, company_id, privacy_parent_issue_id from issues where id = ${issue.id} and company_id = ${issue.companyId}
        union
        select p.id, p.company_id, p.privacy_parent_issue_id from issues p join ancestry c
          on p.id = c.privacy_parent_issue_id and p.company_id = c.company_id
          where p.visibility = 'private' or exists (select 1 from projects pp where pp.id = p.project_id and pp.visibility = 'private')
      ) select id from ancestry)`));
    const grants = await db.select().from(issueAccessGrants)
      .where(inArray(issueAccessGrants.issueId, ancestry.map(task => task.id)))
      .orderBy(desc(issueAccessGrants.createdAt), desc(issueAccessGrants.id));
    const effective: Array<typeof issueAccessGrants.$inferSelect & { inherited: boolean }> =
      grants.map(grant => ({ ...grant, inherited: grant.issueId !== issue.id }));
    const privateProjectIds = ancestry.flatMap(task => task.projectId ? [task.projectId] : []);
    const [members, teamOwnedPrivateProjects] = privateProjectIds.length
      ? await Promise.all([
          db.select({ member: projectAccessMembers }).from(projectAccessMembers)
            .innerJoin(projects, and(eq(projects.id, projectAccessMembers.projectId), eq(projects.companyId, issue.companyId), eq(projects.visibility, "private")))
            .where(inArray(projectAccessMembers.projectId, privateProjectIds)),
          db.select({ id: projects.id, ownerTeamId: projects.ownerTeamId, createdAt: projects.createdAt })
            .from(projects)
            .where(and(
              eq(projects.companyId, issue.companyId),
              eq(projects.visibility, "private"),
              inArray(projects.id, privateProjectIds),
            )),
        ])
      : [[], []];
    for (const { member } of members) effective.push({
      id: `project:${member.id}`, issueId: issue.id, subjectType: member.subjectType, subjectId: member.subjectId,
      source: member.subjectType === "team" ? "team" : "project", grantedByUserId: null, grantedByAgentId: null, createdAt: member.createdAt, revokedAt: null, inherited: true,
    });
    for (const proj of teamOwnedPrivateProjects) {
      if (!proj.ownerTeamId) continue;
      effective.push({
        id: `project-team:${proj.id}:${proj.ownerTeamId}`,
        issueId: issue.id,
        subjectType: "team",
        subjectId: proj.ownerTeamId,
        source: "team",
        grantedByUserId: null,
        grantedByAgentId: null,
        createdAt: proj.createdAt,
        revokedAt: null,
        inherited: true,
      });
    }
    for (const task of ancestry) {
      for (const subjectId of new Set([task.responsibleUserId, task.createdByUserId].filter((id): id is string => Boolean(id)))) {
        effective.push({ id: `owner:${task.id}:${subjectId}`, issueId: task.id, subjectType: "user", subjectId,
          source: "owner", grantedByUserId: null, grantedByAgentId: null, createdAt: task.createdAt, revokedAt: null, inherited: task.id !== issue.id });
      }
    }
    res.json(await enrichIssueAccessGrants(issue.companyId, effective));
  });

  router.post(
    "/issues/:id/access-grants",
    validate(createIssueAccessGrantSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
      const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
      if (!managedIssue) return;
      if (managedIssue.privacyRootIssueId === null) {
        res.status(409).json({ error: "Open issues do not require access grants" });
        return;
      }
      const subjectType = req.body.subjectType as "user" | "agent" | "team";
      const subjectId = req.body.subjectId as string;
      const grantSource = (req.body.source as "explicit" | "team" | undefined)
        ?? (subjectType === "team" ? "team" : "explicit");
      const includeReferencedIssueIds = Array.isArray(req.body.includeReferencedIssueIds)
        ? [...new Set((req.body.includeReferencedIssueIds as string[]).filter((refId) => refId !== managedIssue.id))]
        : [];
      await assertIssueGrantSubjectExists(issue.companyId, subjectType, subjectId);
      if (subjectType === "team") {
        await serviceIndex.teamService(db).assertTeamGrantAllowed({
          companyId: issue.companyId,
          teamId: subjectId,
          actor: req.actor,
          target: { resourceType: "issue", resourceId: managedIssue.id },
        });
      }
      const manageableReferencedIssues: Array<{ id: string }> = [];
      if (includeReferencedIssueIds.length > 0) {
        const refRows = await db
          .select({
            id: issueRows.id,
            companyId: issueRows.companyId,
            projectId: issueRows.projectId,
            parentId: issueRows.parentId,
            status: issueRows.status,
            assigneeAgentId: issueRows.assigneeAgentId,
            assigneeUserId: issueRows.assigneeUserId,
            responsibleUserId: issueRows.responsibleUserId,
            createdByUserId: issueRows.createdByUserId,
            privacyRootIssueId: issueRows.privacyRootIssueId,
          })
          .from(issueRows)
          .where(
            and(
              eq(issueRows.companyId, issue.companyId),
              inArray(issueRows.id, includeReferencedIssueIds),
              sql`${issueRows.privacyRootIssueId} is not null`,
            ),
          );
        const filteredRefs = await batchFilterReadableAndManageableIssues(req, issue.companyId, refRows);
        for (const refRow of filteredRefs) {
          manageableReferencedIssues.push({ id: refRow.id });
        }
      }
      const actor = getActorInfo(req);
      const { primary: result, additionalGrants } = await db.transaction(async (tx) => {
        if (subjectType === "team") {
          // Lock team row FOR UPDATE before checking team membership or locking issues
          // (lock order: agents -> teams -> issues) so concurrent addTeamMember /
          // trust-preset changes serialize cleanly with team issue shares.
          await tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.companyId, issue.companyId), eq(teams.id, subjectId)))
            .for("update");
        }
        const grantingToStandardAgent =
          (subjectType === "agent" && !(await isAgentPositivelyLowTrust(tx, issue.companyId, subjectId))) ||
          (subjectType === "team" && (await teamContainsStandardTrustAgents(tx, issue.companyId, [subjectId])));
        const allRootIssueIds = [managedIssue.id, ...manageableReferencedIssues.map((r) => r.id)];
        const allSubtreeIssueIds = grantingToStandardAgent
          ? await findPrivateSubtreeIssueIdsForRoots(tx, issue.companyId, allRootIssueIds)
          : allRootIssueIds;
        // Lock the target issue(s) and private descendants FOR UPDATE in sorted order
        // so concurrent low-trust writes serialize cleanly against this share grant.
        const lockIssueIds = [...new Set(allSubtreeIssueIds)].sort();
        await tx
          .select({ id: issueRows.id })
          .from(issueRows)
          .where(and(eq(issueRows.companyId, issue.companyId), inArray(issueRows.id, lockIssueIds)))
          .for("update");
        // Grants on an ancestor can restore current chat authority on descendants.
        await notifyChatInboundWakeNotices(tx, { companyId: issue.companyId });
        // Batched active-grant check + insert across primary and manageable referenced issues
        // (we already hold FOR UPDATE row locks on all target issues in sorted order).
        const existingActiveGrants = await tx
          .select()
          .from(issueAccessGrants)
          .where(
            and(
              inArray(issueAccessGrants.issueId, allRootIssueIds),
              eq(issueAccessGrants.subjectType, subjectType),
              eq(issueAccessGrants.subjectId, subjectId),
              isNull(issueAccessGrants.revokedAt),
            ),
          )
          .orderBy(desc(issueAccessGrants.createdAt), desc(issueAccessGrants.id));
        const activeByIssueId = new Map<string, typeof issueAccessGrants.$inferSelect>();
        for (const grant of existingActiveGrants) {
          if (!activeByIssueId.has(grant.issueId)) activeByIssueId.set(grant.issueId, grant);
        }
        const missingIssueIds = allRootIssueIds.filter((targetId) => !activeByIssueId.has(targetId));
        const insertedGrants = missingIssueIds.length > 0
          ? await tx
              .insert(issueAccessGrants)
              .values(
                missingIssueIds.map((targetId) => ({
                  issueId: targetId,
                  subjectType,
                  subjectId,
                  source: grantSource,
                  grantedByUserId: actor.actorType === "user" ? actor.actorId : null,
                  grantedByAgentId: actor.agentId,
                })),
              )
              .returning()
          : [];
        const insertedByIssueId = new Map(insertedGrants.map((grant) => [grant.issueId, grant]));
        const primary = activeByIssueId.has(managedIssue.id)
          ? { grant: activeByIssueId.get(managedIssue.id)!, created: false as const }
          : { grant: insertedByIssueId.get(managedIssue.id)!, created: true as const };
        const additional = manageableReferencedIssues.map((refIssue) =>
          activeByIssueId.has(refIssue.id)
            ? { grant: activeByIssueId.get(refIssue.id)!, created: false as const }
            : { grant: insertedByIssueId.get(refIssue.id)!, created: true as const },
        );
        if (grantingToStandardAgent && lockIssueIds.length > 0) {
          await autoUnassignLowTrustAssignees(
            tx,
            issue.companyId,
            lockIssueIds,
            {
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              reason:
                subjectType === "team"
                  ? "issue_access_grant_standard_team"
                  : "issue_access_grant_standard_agent",
            },
          );
        }
        return { primary, additionalGrants: additional };
      });
      const createdGrants = [result, ...additionalGrants].filter((entry) => entry.created);
      if (createdGrants.length > 0) {
        await logActivitiesBatch(
          db,
          createdGrants.map((createdEntry) => ({
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue_access_grant.created",
            entityType: "issue_access_grant",
            entityId: createdEntry.grant.id,
            details: {
              issueId: createdEntry.grant.issueId,
              subjectType: createdEntry.grant.subjectType,
              subjectId: createdEntry.grant.subjectId,
              source: createdEntry.grant.source,
            },
          })),
        );
      }
      const [enriched] = await enrichIssueAccessGrants(issue.companyId, [result.grant]);
      res.status(result.created ? 201 : 200).json(enriched);
    },
  );

  router.post(
    "/issues/:id/access-grants/:grantId/revoke",
    validate(revokeIssueAccessGrantSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
      const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
      if (!managedIssue) return;
      const [grant] = await db
        .update(issueAccessGrants)
        .set({ revokedAt: new Date() })
        .where(and(
          eq(issueAccessGrants.id, req.params.grantId as string),
          eq(issueAccessGrants.issueId, managedIssue.id),
          isNull(issueAccessGrants.revokedAt),
        ))
        .returning();
      if (!grant) {
        res.status(404).json({ error: "Issue access grant not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue_access_grant.revoked",
        entityType: "issue_access_grant",
        entityId: grant.id,
        details: { issueId: grant.issueId, subjectType: grant.subjectType, subjectId: grant.subjectId },
      });
      res.json(grant);
    },
  );

  router.post(
    "/issues/:id/stalled-review-decision",
    validate(stalledReviewDecisionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      assertBoard(req);

      if (req.actor.source !== "local_implicit") {
        const userId = req.actor.userId?.trim();
        const membership = userId
          ? await db
              .select({ membershipRole: companyMemberships.membershipRole })
              .from(companyMemberships)
              .where(
                and(
                  eq(companyMemberships.companyId, issue.companyId),
                  eq(companyMemberships.principalType, "user"),
                  eq(companyMemberships.principalId, userId),
                  eq(companyMemberships.status, "active"),
                ),
              )
              .then((rows) => rows[0] ?? null)
          : null;
        if (
          !membership?.membershipRole ||
          membership.membershipRole === "viewer"
        ) {
          throw forbidden("Active non-viewer company membership required");
        }
      }

      const actor = getActorInfo(req);
      const result = await stalledReviewDecisionService(db).decide({
        issueId: issue.id,
        companyId: issue.companyId,
        action: req.body.action,
        note: req.body.note,
        actor: {
          userId: actor.actorId,
          runId: actor.runId,
        },
      });

      // The decision transaction has already committed the status change. The
      // remaining side effects (comment sync, resume wake) are best-effort: a
      // transient failure must not fail the request, because the decision
      // cannot be retried once the issue has left `in_review`, which would
      // permanently strand the resume signal. This mirrors the issue-update
      // wake dispatch, and the issue lands durably in `todo`/`done` regardless.
      //
      // Reviewed and accepted as best-effort rather than transactional (PAP-16101):
      // `enqueueWakeup` writes a durable `agent_wakeup_requests` row, so the wake
      // is scheduler-driven the moment that insert lands, and the catch below only
      // covers a transient insert failure. In that narrow window the issue is in
      // `todo` *still assigned* — an active status the normal liveness sweep picks
      // up — so the worst case is a delayed resume, not the invisible
      // `in_review`-with-zero-paths zombie this contract exists to kill. Making
      // only this path transactional would also diverge from every other route's
      // post-commit dispatch. `wakeQueued` is returned so callers can see the
      // difference.
      if (result.comment) {
        try {
          await issueReferencesSvc.syncComment(result.comment.id);
          await externalObjectsSvc.syncCommentSafely(result.comment.id);
        } catch (err) {
          logger.warn(
            { err, issueId: result.issue.id, commentId: result.comment.id },
            "failed to sync stalled-review decision comment",
          );
        }
      }

      let wakeQueued = false;
      if (req.body.action !== "approve" && result.issue.assigneeAgentId) {
        const userAuthoredNote = result.comment
          ? { commentId: result.comment.id, authorUserId: actor.actorId }
          : undefined;
        try {
          const wake = await enqueueStalledReviewDecisionWakeup(
            result.issue.assigneeAgentId,
            {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_status_changed",
              idempotencyKey: `stalled-review-decision:${result.issue.id}:${req.body.action}`,
              requestedByActorType: "user",
              requestedByActorId: actor.actorId,
              payload: {
                issueId: result.issue.id,
                mutation: "stalled_review_decision",
                reviewDecision: req.body.action,
                resumeIntent: true,
                ...(userAuthoredNote ? { userAuthoredNote } : {}),
              },
              contextSnapshot: {
                issueId: result.issue.id,
                taskId: result.issue.id,
                source: "issue.stalled_review_decision",
                wakeReason: "issue_status_changed",
                reviewDecision: req.body.action,
                resumeIntent: true,
                ...(userAuthoredNote ? { userAuthoredNote } : {}),
              },
            },
          );
          wakeQueued = wake !== null;
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: result.issue.id,
              agentId: result.issue.assigneeAgentId,
            },
            "failed to enqueue stalled-review decision resume wake",
          );
        }
      }

      res.json({
        issue: result.issue,
        action: req.body.action,
        comment: result.comment,
        wakeQueued,
      });
    },
  );

  router.put("/issues/:id/title", validateIssueMutationBody(setIssueTitleSchema), async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!existing) return;
    if (req.actor.type === "agent") {
      const decision = await decideIssueAccess(req, existing, "issue:mutate");
      if (!decision.allowed) {
        await denyIssueWrite(req, res, existing, issueWriteDenialCodeForDecision(decision));
        return;
      }
    }
    const actor = getActorInfo(req);
    const { result, publication } = await db.transaction(async (tx) => {
      await assertLowTrustTaskWriteAllowed(tx, existing.companyId, existing, req.actor, { lockForUpdate: true });
      return setIssueTitle(
        tx as unknown as Db, existing.companyId, existing.id, req.body, actor,
      );
    });
    if (publication) publishActivity(publication);
    await externalObjectsSvc.syncIssueSafely(existing.id);
    res.json(result);
  });

  function isDirectMcpAgent(req: Request) {
    return req.actor.type === "agent" && req.actor.source === "mcp_oauth";
  }

  function assertDirectMcpAgentOrdinaryIssue(req: Request, issue: Pick<typeof issueRows.$inferSelect, "scope" | "originKind" | "conversationAgentId" | "conversationUserId">) {
    if (isDirectMcpAgent(req) && (issue.scope === "chat" || issue.conversationAgentId || issue.conversationUserId || isPersonalDashboardConversation(issue.originKind))) {
      throw notFound("Issue not found");
    }
  }

  async function assertDirectMcpAgentApprovalGates(query: IssueQueueDb, issue: { id: string; companyId: string }, requestedStatus: unknown) {
    const [pendingApproval] = await query.select({ id: approvals.id })
      .from(issueApprovals)
      .innerJoin(approvals, and(eq(issueApprovals.approvalId, approvals.id), eq(issueApprovals.companyId, approvals.companyId)))
      .where(and(eq(issueApprovals.companyId, issue.companyId), eq(issueApprovals.issueId, issue.id),
        inArray(approvals.status, [...ACTIVE_REVIEW_APPROVAL_STATUSES])))
      .limit(1);
    if (pendingApproval) throw forbidden("Review decisions must be made in Paperclip", { code: "MCP_REVIEW_REQUIRED" });

    if (requestedStatus !== "done" && requestedStatus !== "cancelled") return;
    const [pendingDecision] = await query.select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(and(eq(issueThreadInteractions.companyId, issue.companyId), eq(issueThreadInteractions.issueId, issue.id),
        eq(issueThreadInteractions.status, "pending"), inArray(issueThreadInteractions.kind, [
          "request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "request_decision_view", "connection_intent",
        ])))
      .limit(1);
    if (pendingDecision) throw forbidden("Review decisions must be made in Paperclip", { code: "MCP_REVIEW_REQUIRED" });
  }

  function assertMcpTaskReviewAllowsChange(issue: { status: string; executionState?: unknown }) {
    if (issue.status === "in_review" || parseObject(issue.executionState).status === "pending") {
      throw forbidden("Review decisions must be made in Paperclip", { code: "MCP_REVIEW_REQUIRED" });
    }
  }

  async function assertMcpTaskParticipation(query: IssueQueueDb, issue: { id: string; companyId: string; checkoutRunId?: string | null; executionRunId?: string | null; status: string; executionState?: { status?: string } | null }) {
    assertMcpTaskReviewAllowsChange(issue);
    const [active] = await query.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      sql`(${heartbeatRuns.id} = ${issue.checkoutRunId ?? null}::uuid or ${heartbeatRuns.id} = ${issue.executionRunId ?? null}::uuid or ${heartbeatRuns.nativeIssueId} = ${issue.id}::uuid or ${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id})`,
    )).limit(1);
    if (active) throw conflict("An agent currently owns execution. Wait for it to finish, or manage execution in Paperclip.", { code: "MCP_ACTIVE_EXECUTION" });
  }

  async function assertLockedDirectMcpTaskUpdate(query: IssueQueueDb, req: Request, issue: typeof issueRows.$inferSelect,
    participationChange: boolean) {
    if (req.actor.type !== "agent" || req.actor.source !== "mcp_oauth") return;
    const lockedAccess = accessService(query as Db);
    const decision = await decideIssueAccess(req, issue, "issue:mutate", lockedAccess);
    if (!decision.allowed) throw forbidden("Task edit permission changed before the update.");
    // Participation changes already passed the stricter execution and review gates under this lock.
    if (participationChange) return;
    assertMcpTaskReviewAllowsChange(issue);
    await assertDirectMcpAgentApprovalGates(query, issue, undefined);
    const assignee = issue.assigneeAgentId;
    if (!issue.checkoutRunId && !issue.executionRunId && !(issue.status === "in_progress" && assignee)) return;
    const actorAgentId = req.actor.agentId;
    if (actorAgentId && assignee && actorAgentId !== assignee &&
      await hasActiveCheckoutManagementOverride(actorAgentId, issue.companyId, assignee, lockedAccess)) return;
    throw conflict("An agent currently owns execution. Wait for it to finish, or manage execution in Paperclip.", { code: "MCP_ACTIVE_EXECUTION" });
  }

  /**
   * A native run reports its outcome through paperclip_finish/paperclip_block,
   * and the status arbiter applies the task status. A status change sent here
   * by that same run (for example through call_api) releases the run's own
   * execution lock. Every runner tool after that, paperclip_finish included,
   * is unauthorized, so the run can never settle and recovery blocks the task.
   * Reject the change before it commits, so the run can correct it in the same
   * turn. Handoffs and reassignments are a different path and are unaffected.
   *
   * Conversation tasks are excluded: a conversation turn settles from its final
   * reply (nativeConversationReplyResult), not from a runner tool, so a reply
   * that moves the conversation to review still settles without the lock.
   *
   * The one status-shaped request a run must be able to send is the active
   * review/approval participant's approval (`status: "done"` with its decision
   * comment): no runner tool records a stage decision, so refusing it leaves
   * the stage pending forever. With `allowStageApproval` the guard returns
   * "defer_final_status" for that request instead of refusing it. The caller
   * records the decision and keeps the task (and the run's lock) in review;
   * the run's own paperclip_finish report then sets the final status.
   */
  async function assertNativeRunKeepsOwnExecutionLock(
    req: Request,
    issue: { companyId: string; status: string; parentId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null; checkoutRunId: string | null; executionRunId: string | null; conversationAgentId?: string | null; conversationUserId?: string | null; executionState?: unknown },
    requestedStatus: unknown = req.body.status,
    options: { allowStageApproval?: boolean } = {},
  ): Promise<"defer_final_status" | undefined> {
    const runId = req.actor.type === "agent" ? req.actor.runId : null;
    if (!runId || !req.actor.agentId || req.actor.agentId !== issue.assigneeAgentId) return;
    if (runId !== issue.executionRunId && runId !== issue.checkoutRunId) return;
    if (requestedStatus === undefined || requestedStatus === issue.status) return;
    if (isConversation(issue)) return;
    const keepsAssignment =
      (req.body.assigneeAgentId === undefined || req.body.assigneeAgentId === issue.assigneeAgentId) &&
      (req.body.assigneeUserId === undefined || req.body.assigneeUserId === issue.assigneeUserId);
    if (!keepsAssignment) return;
    const run = await heartbeat.getRun(runId);
    if (!run || run.runtimeMode !== "native" || run.status !== "running"
      || run.agentId !== req.actor.agentId || run.companyId !== issue.companyId) return;
    if (options.allowStageApproval && requestedStatus === "done" && issue.status === "in_review" &&
        activeExecutionParticipantAgentId(issue) === req.actor.agentId) {
      return "defer_final_status";
    }
    // A blocker that the dependency rules reject anyway keeps its specific
    // error; otherwise the run reports the block with paperclip_block.
    if (Array.isArray(req.body.blockedByIssueIds) && req.body.blockedByIssueIds.length > 0) {
      await assertOnboardingFirstTaskDependenciesAllowed(db, {
        companyId: issue.companyId, actorAgentId: req.actor.agentId, actorRunId: runId,
        blockedByIssueIds: req.body.blockedByIssueIds, parentIssueId: issue.parentId,
      });
    }
    throw nativeRunStatusReportedByFinish(requestedStatus);
  }

  function nativeRunStatusReportedByFinish(requestedStatus: unknown) {
    return conflict(
      "This run owns the task's execution, so it cannot change the task status directly; doing so would end its access to the task before it reports. " +
        "Report the outcome with paperclip_finish instead: reportedWorkDisposition \"needs_review\" for review, \"done\" when complete, or \"yielded\" with continuation.kind \"monitor\" to wait on a scheduled monitor. " +
        "Use paperclip_block for a blocker. Paperclip sets the task status from that report.",
      { code: "native_run_status_reported_by_finish", requestedStatus },
    );
  }

  /**
   * A status change releases the execution lock without stopping the run that
   * holds it (the service clears the lock for any status other than
   * `in_progress`, even when the status is unchanged). When an agent other than
   * the lock-holding run asks for it, the run keeps going but is no longer
   * bound to its task: the effect of interrupting another agent's run, which
   * agents are not allowed to do (run cancel and tree pause are board-only).
   * Refuse it before any side effect, with a final denial that sends the person
   * to the controls that really stop or hold the work.
   *
   * Paths that stop the run themselves stay open: cancelling the task,
   * reassigning it, and (only where the caller pauses the goal first, which the
   * PATCH route does) completing a task whose Runner goal is active.
   *
   * Returns the lock the decision was based on, so the caller can make the
   * write conditional on it (`expectedExecutionLock`); null when the change
   * does not release a lock under this rule.
   */
  async function assertAgentStatusChangeKeepsLiveRunBound(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      identifier?: string | null;
      status: string;
      assigneeAgentId: string | null;
      checkoutRunId: string | null;
      executionRunId: string | null;
    },
    change: {
      requestedStatus: unknown;
      assigneeWillChange: boolean;
      /** The caller pauses an active Runner goal (and stops its run) before completing the task. */
      stopsGoalOnCompletion: boolean;
      /** Re-read the lock instead of trusting a snapshot taken earlier in the request. */
      refreshLock: boolean;
    },
  ): Promise<{ executionRunId: string | null; checkoutRunId: string | null } | null> {
    if (req.actor.type !== "agent") return null;
    const { requestedStatus } = change;
    if (typeof requestedStatus !== "string") return null;
    if (requestedStatus === "in_progress" || requestedStatus === "cancelled") return null;
    if (change.assigneeWillChange) return null;
    const current = change.refreshLock ? (await svc.getById(issue.id)) ?? issue : issue;
    const lock = {
      executionRunId: current.executionRunId ?? null,
      checkoutRunId: current.checkoutRunId ?? null,
    };
    const actorRunId = req.actor.runId?.trim() || null;
    const lockRunIds = [...new Set([lock.executionRunId, lock.checkoutRunId])]
      .filter((runId): runId is string => Boolean(runId) && runId !== actorRunId);
    for (const runId of lockRunIds) {
      const run = await heartbeat.getRun(runId);
      if (!run || run.companyId !== issue.companyId || run.id === actorRunId) continue;
      if (run.status !== "running" && run.status !== "queued") continue;
      if (change.stopsGoalOnCompletion && requestedStatus === "done" && issue.assigneeAgentId) {
        const goal = await runnerGoals.projection(issue.companyId, issue.id, issue.assigneeAgentId);
        // Terminalization pauses the goal and stops this run before the write.
        if (goal?.goal && goal.goal.status !== "complete") return null;
      }
      const company = await companiesSvc.getById(issue.companyId).catch(() => null);
      const identifier = issue.identifier?.trim() || null;
      const issuePath = company?.issuePrefix && identifier
        ? `/${company.issuePrefix}/issues/${identifier}`
        : null;
      const labels = await issueWriteDenialLabels(req, issue);
      const { body } = issueWriteDenialResponse("issue_status_change_live_run", { ...labels, issuePath });
      throw conflict(body.error, {
        ...body.details,
        issueId: issue.id,
        runId: run.id,
        requestedStatus,
        issuePath,
      });
    }
    return lock;
  }

  router.patch(
    "/issues/:id",
    (req, _res, next) => {
      if (req.body?.expectedStatusVersion !== undefined && (
        req.body.status !== "todo" ||
        Object.keys(req.body).some(key => key !== "status" && key !== "expectedStatusVersion")
      )) {
        throw unprocessable("expectedStatusVersion requires a status-only backlog-to-todo promotion");
      }
      next();
    },
    validateIssueMutationBody(updateIssueRouteSchema),
    async (req, res) => {
      // Snapshot-guarded writes are policy-only. Do not admit task-control
      // actions that can stop execution before the service takes its row lock.
      if (req.body.expectedExecutionPolicy !== undefined && (
        req.body.executionPolicy === undefined ||
        Object.keys(req.body).some((key) => key !== "executionPolicy" && key !== "expectedExecutionPolicy")
      )) {
        throw unprocessable("expectedExecutionPolicy requires a policy-only update");
      }
      const id = req.params.id as string;
      const existing = await getAccessibleResource(
        req,
        res,
        getBaseIssueById(id),
        "Issue not found",
      );
      if (!existing) return;
      assertDirectMcpAgentOrdinaryIssue(req, existing);
      if (!(await assertIssueReadAllowed(req, res, existing))) return;
      const nativeStageApproval = await assertNativeRunKeepsOwnExecutionLock(req, existing, req.body.status, { allowStageApproval: true });
      if (req.body.expectedStatusVersion !== undefined && (
        existing.statusVersion !== req.body.expectedStatusVersion || existing.status !== "backlog"
      )) {
        throw conflict("The task status or assignment changed. Read the task again before starting work.", {
          code: "issue_status_version_changed",
        });
      }
      if (req.body.parentId) {
        const parent = await getBaseIssueById(req.body.parentId);
        if (!parent || parent.companyId !== existing.companyId || !(await assertIssueReadAllowed(req, res, parent))) {
          if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
          return;
        }
      }
      // An authorized agent may restrict a task; widening access remains an owner/admin action.
      if (req.body.visibility !== undefined && !(req.actor.type === "agent" && req.body.visibility === "private")
        && !(await resolveManagedIssueForPrivacy(req, res, existing))) return;
      await assertLowTrustTaskUpdateAllowed(
        db,
        existing.companyId,
        existing,
        {
          visibility: req.body.visibility,
          assigneeAgentId: req.body.assigneeAgentId,
          parentId: req.body.parentId,
          projectId: req.body.projectId,
        },
        req.actor,
      );
      assertActorMayWriteIssueScope(req, req.body.scope, existing.scope);
      // MCP task changes cannot stop a run or implicitly decide a pending review.
      const mcpParticipationChange = req.actor.source === "mcp_oauth" &&
        ["status", "assigneeAgentId", "assigneeUserId", "blockedByIssueIds", "parentId", "projectId"].some(key => req.body[key] !== undefined);
      if (mcpParticipationChange) await assertMcpTaskParticipation(db, existing);
      // Stop can leave an in-progress task with no execution owner. A direct
      // status change by its assignee still goes through the locked MCP gates.
      const allowIdleMcpStatusChange = isDirectMcpAgent(req) && req.body.status !== undefined &&
        existing.status === "in_progress" && existing.assigneeAgentId === req.actor.agentId &&
        !existing.checkoutRunId && !existing.executionRunId;

      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectIssueWorkspaceCommandPaths(req.body),
      );

      if (req.actor.type === "agent" && req.body.onBehalfOfUserId != null) {
        await auditAgentIssueCommentAttributionSpoof({
          db,
          req,
          issue: existing,
          surface: "issue.patch.comment",
          requestedValue: readNonEmptyString(req.body.onBehalfOfUserId),
        });
        await denyIssueWrite(
          req,
          res,
          existing,
          "issue_write_attribution_spoof_rejected",
        );
        return;
      }
      const commentOnlyUpdate = Boolean(req.body.comment || req.body.summary) && Object.keys(req.body).every(key =>
        ["comment", "summary", "commentClientRequestId", "replyToCommentId", "commentKvLabels", "commentSchemaBlocks", "attachmentIds", "onBehalfOfUserId"].includes(key));
      const issueMutationAccess = commentOnlyUpdate ? await assertAgentIssueCommentAllowed(req, res, existing) : await assertAgentIssueMutationAllowed(
        req,
        res,
        existing,
        { allowVisibleIssueWrite: true, allowIdleMcpStatusChange },
      );
      if (!issueMutationAccess) return;
      if ((req.body.comment || req.body.summary) && !(await assertBoardCommentNotPaused(req, res, existing))) return;
      const issueMutationAuthorizationReason = issueWriteAuthorizationReason(
        req,
        issueMutationAccess,
      );

      const actor = getActorInfo(req);
      const isClosed = isClosedIssueStatus(existing.status);
      const isBlocked = existing.status === "blocked";
      const normalizedAssigneeAgentId =
        await normalizeIssueAssigneeAgentReference(
          existing.companyId,
          req.body.assigneeAgentId as string | null | undefined,
          { actorType: req.actor.type },
        );
      const titleOrDescriptionChanged =
        req.body.title !== undefined || req.body.description !== undefined;
      const existingRelations = Array.isArray(req.body.blockedByIssueIds)
        ? await svc.getRelationSummaries(existing.id)
        : null;
      const {
        comment: rawCommentBody,
        summary: rawSummaryBody,
        output: rawOutputBody,
        commentClientRequestId,
        replyToCommentId: commentReplyToId,
        commentKvLabels: rawCommentKvLabels,
        commentSchemaBlocks: rawCommentSchemaBlocks,
        attachmentIds: commentAttachmentIds,
        channel: rawChannelPatch,
        kvLabels: rawKvLabelsPatch,
        reviewInteractionId: requestedReviewInteractionId,
        reviewRequest,
        reopen: reopenRequested,
        resume: resumeRequested,
        interrupt: interruptRequested,
        deferWakeForGoal,
        hiddenAt: hiddenAtRaw,
        expectedExecutionPolicy,
        expectedExecutionStageId,
        expectedExecutionStageAttemptId,
        expectedStatusVersion,
        cascadePrivateSubtasks: cascadePrivateSubtasksRequested,
        onBehalfOfUserId: _requestedOnBehalfOfUserId,
        ...updateFields
      } = req.body;
      if (
        rawCommentBody !== undefined &&
        rawSummaryBody !== undefined &&
        rawCommentBody.trim() !== rawSummaryBody.trim()
      ) {
        throw unprocessable(
          "Provide either comment or summary, or pass matching text for both",
          { code: "validation_error" },
        );
      }
      const commentBody = rawCommentBody ?? rawSummaryBody;
      if (expectedExecutionStageAttemptId !== undefined && expectedExecutionStageId === undefined) {
        throw unprocessable("expectedExecutionStageAttemptId requires expectedExecutionStageId");
      }
      if (expectedExecutionStageId !== undefined) {
        assertExpectedExecutionStageMatch({
          executionState: existing.executionState,
          expectedStageId: expectedExecutionStageId,
          expectedStageAttemptId: expectedExecutionStageAttemptId,
          actor: {
            agentId: actor.agentId ?? null,
            userId: actor.actorType === "user" ? actor.actorId : null,
          },
        });
      }
      if (
        (rawCommentKvLabels !== undefined || rawCommentSchemaBlocks !== undefined) &&
        !commentBody
      ) {
        res.status(400).json({
          error: "commentKvLabels and commentSchemaBlocks require a comment",
        });
        return;
      }
      if (req.actor.type === "agent") {
        assertAgentCannotModifyExistingResultSchemaRef(
          existing.resultSchemaRef,
          updateFields.resultSchemaRef,
        );
      }
      if (rawKvLabelsPatch !== undefined) {
        mergeIssueKvLabelsOrThrow(existing.kvLabels ?? {}, rawKvLabelsPatch);
      }
      if (updateFields.resultSchemaRef !== undefined) {
        updateFields.resultSchemaRef = await resolveValidatedResultSchemaRef(
          db,
          existing.companyId,
          updateFields.resultSchemaRef,
        );
        if (req.actor.type === "agent") {
          assertAgentCannotModifyExistingResultSchemaRef(
            existing.resultSchemaRef,
            updateFields.resultSchemaRef,
          );
        }
      }
      const preLockOutputBlock =
        rawOutputBody !== undefined
          ? await resolveValidatedIssueOutputBlock(db, {
              companyId: existing.companyId,
              resultSchemaRef:
                updateFields.resultSchemaRef !== undefined
                  ? updateFields.resultSchemaRef
                  : existing.resultSchemaRef,
              output: rawOutputBody as Record<string, unknown>,
            })
          : null;
      const explicitIssueSchemaBlocks =
        updateFields.schemaBlocks !== undefined
          ? dedupeSchemaBlocks([
              ...updateFields.schemaBlocks,
              ...(updateFields.description !== undefined
                ? scanSchemaFences(updateFields.description, { strict: true })
                : []),
            ])
          : undefined;
      const descriptionOnlyFenceBlocks =
        updateFields.schemaBlocks === undefined &&
        updateFields.description !== undefined
          ? scanSchemaFences(updateFields.description, { strict: true })
          : [];
      const preLockExplicitIssueSchemaBlocks =
        explicitIssueSchemaBlocks !== undefined
          ? explicitIssueSchemaBlocks
          : descriptionOnlyFenceBlocks.length > 0
            ? descriptionOnlyFenceBlocks
            : undefined;
      const validatedPatchCommentKvLabels =
        rawCommentKvLabels !== undefined
          ? validateIssueKvLabelsOrThrow(rawCommentKvLabels)
          : undefined;
      const baseCandidateCommentSchemaBlocks = commentBody
        ? dedupeSchemaBlocks([
            ...(rawCommentSchemaBlocks ?? []),
            ...scanSchemaFences(commentBody, { strict: true }),
          ])
        : [];
      if (
        typeof rawChannelPatch === "string" &&
        (existing.conversationAgentId || req.body.scope === "chat")
      ) {
        throw unprocessable("Conversation issues cannot belong to a channel");
      }
      const preparedPatchChannel =
        typeof rawChannelPatch === "string"
          ? await prepareCanonicalChannelForWrite(
              db,
              req,
              existing.companyId,
              rawChannelPatch,
            )
          : null;
      if (commentBody && req.actor.type === "agent") {
        await assertAgentInteraction(db, { companyId: existing.companyId, actorAgentId: req.actor.agentId,
          operation: "comment", issueId: existing.id, texts: [commentBody] });
      }
      await assertAgentInteraction(db, { companyId: existing.companyId,
        actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null, operation: "mention", issueId: existing.id,
        texts: [
          ...(updateFields.title !== undefined && updateFields.title !== existing.title ? [updateFields.title] : []),
          ...(updateFields.description !== undefined && updateFields.description !== existing.description ? [updateFields.description ?? ""] : []),
        ],
      });
      // Board users move tasks to any depth. An agent move into a child is
      // placed beside it, and an agent move of a task with children is skipped,
      // both with a notice instead of an error.
      // The service places the move again and rejects it if the tree changed
      // after this check (`expectedParentId`); it also keeps the requested
      // parent as the privacy source when the move is placed beside it.
      const parentDepthPolicy: IssueParentDepthPolicy = req.actor.type === "board" ? "allow_nested" : "flatten";
      let parentAdjusted: IssueParentAdjustment | null = null;
      let expectedParentId: string | null | undefined;
      if (
        parentDepthPolicy === "flatten" &&
        typeof updateFields.parentId === "string" &&
        updateFields.parentId !== existing.parentId
      ) {
        const requestedParentId = updateFields.parentId;
        const [existingChild] = await db
          .select({ id: issueRows.id })
          .from(issueRows)
          .where(and(eq(issueRows.companyId, existing.companyId), eq(issueRows.parentId, existing.id)))
          .limit(1);
        const currentParent = existingChild && existing.parentId ? await getBaseIssueById(existing.parentId) : null;
        const parentPlan = planParentChange(
          existing,
          await loadRouteParentChain(existing.companyId, requestedParentId),
          requestedParentId,
          Boolean(existingChild),
          currentParent ? { id: currentParent.id, identifier: currentParent.identifier ?? null } : null,
          parentDepthPolicy,
        );
        parentAdjusted = parentPlan.adjustment;
        // `undefined` means the move is skipped; `null` is a valid top-level placement.
        expectedParentId = parentPlan.parentId === undefined ? existing.parentId : parentPlan.parentId;
        if (
          req.actor.type === "agent" &&
          parentPlan.parentId &&
          parentPlan.parentId !== requestedParentId
        ) {
          const placedParent = await getBaseIssueById(parentPlan.parentId);
          if (!placedParent || !(await assertIssueWriteInfluenceAllowed(req, res, placedParent))) {
            if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
            return;
          }
        }
      }
      /** The parent this update will actually write, for checks that depend on it. */
      const plannedParentId = expectedParentId !== undefined ? expectedParentId : updateFields.parentId;
      // Activity records the parent actually written and why it differs from the request.
      const parentAdjustedActivityDetails = parentAdjusted
        ? { parentId: plannedParentId ?? null, requestedParentId: parentAdjusted.requestedParent?.id ?? null, parentAdjusted }
        : {};
    const validateSelectedProject = async (projectId: string) => {
      const selectedProject = await projectsSvc.getById(projectId);
      if (!selectedProject || selectedProject.companyId !== existing.companyId) {
        res.status(404).json({ error: "Project not found" });
        return false;
      }
      const projectDecision = await access.decide({
        actor: req.actor,
        action: "project:read",
        resource: { type: "project", companyId: existing.companyId, projectId: selectedProject.id },
      });
      if (!projectDecision.allowed) {
        res.status(404).json({ error: "Project not found" });
        return false;
      }
      return true;
    };
    if (updateFields.projectId) {
      if (!(await validateSelectedProject(updateFields.projectId as string))) {
        return;
      }
    }
      if (existing.conversationAgentId && req.actor.type === "board" && commentBody) {
        throw unprocessable("Send conversation messages through the comments endpoint with a clientRequestId");
      }
      if (
        deferWakeForGoal === true &&
        (!normalizedAssigneeAgentId ||
          Object.keys(req.body).some(
            (key) =>
              ![
                "assigneeAgentId",
                "assigneeUserId",
                "deferWakeForGoal",
              ].includes(key),
          ))
      ) {
        res.status(400).json({
          error:
            "Deferring the goal wake requires an assignment-only agent handoff",
        });
        return;
      }
      if (commentAttachmentIds !== undefined && !commentBody) {
        res.status(400).json({ error: "Attachment ids require a comment" });
        return;
      }
      if (commentReplyToId && !commentBody) {
        res.status(400).json({ error: "A reply target requires a comment" });
        return;
      }
      const reviewPolicyChangeRequested =
        req.body.reviewPolicy !== undefined &&
        req.body.reviewPolicy !== existing.reviewPolicy;
      const reviewVerdictRequested =
        existing.status === "in_review" &&
        (updateFields.status === "done" || updateFields.status === "cancelled");
      const mcpReviewSensitiveMutation = mcpParticipationChange;
      const reviewPolicySensitiveMutationRequested =
        mcpReviewSensitiveMutation || req.body.reviewPolicy !== undefined ||
        updateFields.status === "done" ||
        updateFields.status === "cancelled";
      if (
        (reviewVerdictRequested || reviewPolicyChangeRequested) &&
        existing.reviewPolicy != null &&
        existing.reviewPolicy !== "anyone"
      ) {
        await assertIssueReviewVerdictActorAllowed(db, {
          issue: existing,
          actor: { type: actor.actorType, id: actor.actorId },
          reviewPolicy: existing.reviewPolicy,
        });
      }
      const shouldCancelActiveRunForCancelledStatus =
        req.actor.source !== "mcp_oauth" && existing.status !== "cancelled" && updateFields.status === "cancelled";
      if (resumeRequested === true && !commentBody) {
        res.status(400).json({ error: "Follow-up intent requires a comment" });
        return;
      }
      if (
        (reopenRequested === true ||
          resumeRequested === true ||
          Array.isArray(req.body.blockedByIssueIds)) &&
        (await assertLowTrustControlPlaneDenied(
          req,
          res,
          existing.companyId,
          existing,
        ))
      ) {
        return;
      }
      if (
        resumeRequested === true &&
        !(await assertExplicitResumeIntentAllowed(req, res, existing, {
          resumeIntent: true,
        }))
      )
        return;
      const agentStatusTransitionRequiresResumeAuthority =
        req.actor.type === "agent" &&
        typeof updateFields.status === "string" &&
        updateFields.status !== existing.status &&
        (isBlocked || (isClosed && !isClosedIssueStatus(updateFields.status)));
      if (
        resumeRequested !== true &&
        req.actor.type === "agent" &&
        reopenRequested === true
      ) {
        if (!(await assertExplicitResumeIntentAllowed(req, res, existing)))
          return;
      }
      await assertIssueEnvironmentSelection(
        existing.companyId,
        updateFields.executionWorkspaceSettings?.environmentId,
      );
      const requestedAssigneeAgentId =
        normalizedAssigneeAgentId === undefined
          ? existing.assigneeAgentId
          : normalizedAssigneeAgentId;
      const explicitMoveToTodoRequested =
        reopenRequested || resumeRequested === true;
      const recoveryRelevantSourceMutationRequested =
        req.body.status !== undefined ||
        normalizedAssigneeAgentId !== undefined ||
        req.body.assigneeUserId !== undefined ||
        Array.isArray(req.body.blockedByIssueIds) ||
        req.body.executionPolicy !== undefined ||
        explicitMoveToTodoRequested;
      const activeRecoveryActionBeforeUpdate =
        recoveryRelevantSourceMutationRequested
          ? await recoveryActionsSvc.getActiveForIssue(
              existing.companyId,
              existing.id,
            )
          : null;
      if (recoveryRelevantSourceMutationRequested) {
        await requireRecoveryActionAuthority(
          req,
          existing,
          activeRecoveryActionBeforeUpdate,
          { source: "issue_update" },
        );
        const recoveryRestrictedSourceMutationRequested =
          activeRecoveryActionBeforeUpdate != null &&
          (updateFields.status === "done" ||
            updateFields.status === "cancelled" ||
            normalizedAssigneeAgentId !== undefined ||
            req.body.assigneeUserId !== undefined ||
            (activeExecutionParticipantAgentId(existing) != null &&
              typeof updateFields.status === "string" &&
              updateFields.status !== existing.status));
        if (recoveryRestrictedSourceMutationRequested) {
          await requireRecoverySourceMutationAuthority(req, existing);
        }
      }
      if (
        resumeRequested !== true &&
        agentStatusTransitionRequiresResumeAuthority &&
        !(await assertExplicitResumeIntentAllowed(req, res, existing))
      ) {
        return;
      }
      const scheduledRetryForHumanComment =
        shouldHumanCommentResumeInProgressScheduledRetry({
          hasComment: !!commentBody,
          issueStatus: existing.status,
          assigneeAgentId: requestedAssigneeAgentId,
          actorType: actor.actorType,
        })
          ? await svc.getCurrentScheduledRetry(existing.id)
          : null;
      let shouldResumeInProgressScheduledRetry =
        scheduledRetryForHumanComment?.status === "scheduled_retry" &&
        scheduledRetryForHumanComment.agentId === requestedAssigneeAgentId;
      const assigneeSelfCommentOnTerminal =
        isAssigneeSelfCommentOnTerminalIssue({
          hasCommentBody: !!commentBody,
          resumeRequested: resumeRequested === true,
          issueStatus: existing.status,
          assigneeAgentId: existing.assigneeAgentId,
          actorType: actor.actorType,
          actorId: actor.actorId,
        });
      const claudeCodeBlocksCommentWake = isBlocked && !!commentBody && requestedAssigneeAgentId === existing.assigneeAgentId &&
        Boolean(await readTaskClaudeCodeRetryBlock(db, existing, updateFields.assigneeAdapterOverrides));
      const effectiveMoveToTodoRequested =
        !assigneeSelfCommentOnTerminal &&
        !claudeCodeBlocksCommentWake &&
        !(isBlocked && !!commentBody && (await getExecutionBlocker(db, existing.companyId, existing.id))?.workspaceRepairRequired) &&
        (explicitMoveToTodoRequested ||
          (!!commentBody &&
            shouldImplicitlyMoveCommentedIssueToTodo({
              issueStatus: existing.status,
              assigneeAgentId: requestedAssigneeAgentId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              actorRunId: actor.runId,
              checkoutRunId: existing.checkoutRunId,
              executionRunId: existing.executionRunId,
              requestAddsExplicitBlockers:
                Array.isArray(req.body.blockedByIssueIds) &&
                req.body.blockedByIssueIds.length > 0,
            })) ||
          shouldResumeInProgressScheduledRetry);
      const updateReferenceSummaryBefore = titleOrDescriptionChanged
        ? await issueReferencesSvc.listIssueReferenceSummary(existing.id)
        : null;
      const hasUnresolvedFirstClassBlockers =
        isBlocked && effectiveMoveToTodoRequested
          ? (await svc.getDependencyReadiness(existing.id))
              .unresolvedBlockerCount > 0
          : false;
      if (
        resumeRequested === true &&
        isBlocked &&
        hasUnresolvedFirstClassBlockers
      ) {
        res
          .status(409)
          .json({ error: "Issue follow-up blocked by unresolved blockers" });
        return;
      }
      let interruptedRunId: string | null = null;
      const closedExecutionWorkspace =
        await getClosedIssueExecutionWorkspace(existing);
      const isAgentWorkUpdate =
        req.actor.type === "agent" &&
        (Object.keys(updateFields).length > 0 ||
          rawOutputBody !== undefined ||
          rawChannelPatch !== undefined ||
          rawKvLabelsPatch !== undefined ||
          reviewRequest !== undefined ||
          hiddenAtRaw !== undefined);

      if (
        isAgentWorkUpdate &&
        !(await assertCrossIssueInfluenceWithinRunCap(
          req,
          res,
          existing,
          "update",
        ))
      )
        return;
      if (
        commentBody &&
        !(await assertCrossIssueInfluenceWithinRunCap(
          req,
          res,
          existing,
          "comment",
        ))
      )
        return;

      if (interruptRequested) {
        if (!commentBody) {
          res.status(400).json({
            error: "Interrupt is only supported when posting a comment",
          });
          return;
        }
        if (req.actor.type !== "board") {
          res.status(403).json({
            error:
              "Only users can interrupt active runs from issue comments",
          });
          return;
        }

        const runToInterrupt = await resolveActiveIssueRun(existing);
        if (runToInterrupt) {
          const cancelled = await heartbeat.cancelRun(
            runToInterrupt.id,
            "Interrupted by a user comment",
            operatorInterruptCancelOptions({ issueId: existing.id, actor }),
          );
          if (cancelled) {
            interruptedRunId = cancelled.id;
            await logActivity(db, {
              companyId: cancelled.companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "heartbeat.cancelled",
              entityType: "heartbeat_run",
              entityId: cancelled.id,
              issueId: existing.id,
              details: {
                agentId: cancelled.agentId,
                source: "issue_comment_interrupt",
                issueId: existing.id,
                cancellationKind: "operator_interrupted",
                operatorInterrupted: true,
              },
            });
          }
        }
      }

      const runToCancelForCancelledStatus =
        shouldCancelActiveRunForCancelledStatus
          ? await resolveActiveIssueRun(existing)
          : null;

      if (hiddenAtRaw !== undefined) {
        updateFields.hiddenAt = hiddenAtRaw ? new Date(hiddenAtRaw) : null;
      }
      if (
        commentBody &&
        effectiveMoveToTodoRequested &&
        (isClosed ||
          (isBlocked && !hasUnresolvedFirstClassBlockers) ||
          shouldResumeInProgressScheduledRetry) &&
        updateFields.status === undefined
      ) {
        updateFields.status = "todo";
      }
      let cancelledScheduledRetryRunId: string | null = null;
      if (
        commentBody &&
        shouldResumeInProgressScheduledRetry &&
        updateFields.status === "todo"
      ) {
        cancelledScheduledRetryRunId =
          await cancelScheduledRetrySupersededByComment({
            scheduledRetryRunId: scheduledRetryForHumanComment?.runId,
            issue: existing,
            actor,
          });
        if (!cancelledScheduledRetryRunId) {
          shouldResumeInProgressScheduledRetry = false;
          if (!explicitMoveToTodoRequested && req.body.status === undefined) {
            delete updateFields.status;
          }
        }
      }
      if (req.body.executionPolicy !== undefined) {
        updateFields.executionPolicy = applyActorMonitorScheduledBy(
          normalizeIssueExecutionPolicy(req.body.executionPolicy),
          actor.actorType,
        );
      }
      const previousExecutionPolicy = normalizeIssueExecutionPolicy(
        existing.executionPolicy ?? null,
      );
      const nextExecutionPolicy =
        updateFields.executionPolicy !== undefined
          ? (updateFields.executionPolicy as NormalizedExecutionPolicy | null)
          : previousExecutionPolicy;
      if (
        req.body.executionPolicy !== undefined &&
        req.actor.type !== "board" &&
        previousExecutionPolicy?.stages.some(
          (stage) => !nextExecutionPolicy?.stages.some((nextStage) => nextStage.id === stage.id),
        )
      ) {
        res.status(403).json({
          error: "Only the board can remove execution policy stages. To change the monitor, send every current stage with its id.",
          code: "execution_stage_removal_locked",
        });
        return;
      }
      if (normalizedAssigneeAgentId !== undefined) {
        updateFields.assigneeAgentId = normalizedAssigneeAgentId;
      }
      const monitorChanged =
        monitorPoliciesEqual(previousExecutionPolicy, nextExecutionPolicy) ===
        false;
      const monitorPresentInBody =
        req.body.executionPolicy !== undefined &&
        normalizeIssueExecutionPolicy(req.body.executionPolicy)?.monitor != null;
      await assertCanManageIssueMonitor(
        access,
        req,
        existing.companyId,
        existing.assigneeAgentId,
        req.body.executionPolicy !== undefined && monitorChanged,
      );

      const transition: ReturnType<typeof applyIssueExecutionPolicyTransition> = expectedStatusVersion !== undefined
        ? { patch: {} }
        : applyIssueExecutionPolicyTransition({
        issue: existing,
        policy: nextExecutionPolicy,
        previousPolicy: previousExecutionPolicy,
        requestedStatus:
          typeof updateFields.status === "string"
            ? updateFields.status
            : undefined,
        requestedAssigneePatch: {
          assigneeAgentId: normalizedAssigneeAgentId,
          assigneeUserId:
            req.body.assigneeUserId === undefined
              ? undefined
              : (req.body.assigneeUserId as string | null),
        },
        actor: {
          agentId: actor.agentId ?? null,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
        allowBoardOverride: req.actor.type === "board" && req.actor.source !== "mcp_oauth",
        commentBody,
        reviewRequest: reviewRequest === undefined ? undefined : reviewRequest,
        monitorExplicitlyUpdated: monitorPresentInBody || monitorChanged,
      });
      const decisionId = transition.decision ? randomUUID() : null;
      if (decisionId) {
        const nextExecutionState = transition.patch.executionState;
        if (!nextExecutionState || typeof nextExecutionState !== "object") {
          throw new Error(
            "Execution policy decision patch is missing executionState",
          );
        }
        transition.patch.executionState = {
          ...nextExecutionState,
          lastDecisionId: decisionId,
        };
      }
      if (expectedExecutionPolicy !== undefined && (
        (transition.patch.status !== undefined && transition.patch.status !== existing.status) ||
        (transition.patch.assigneeAgentId !== undefined && transition.patch.assigneeAgentId !== existing.assigneeAgentId) ||
        (transition.patch.assigneeUserId !== undefined && transition.patch.assigneeUserId !== existing.assigneeUserId)
      )) {
        throw unprocessable("Snapshot-guarded policy updates cannot change task status or ownership");
      }
      Object.assign(updateFields, transition.patch);
      let deferredNativeStageApproval = false;
      if (nativeStageApproval === "defer_final_status") {
        // Only the final stage's approval is deferred. Anything else this
        // request would do (an intermediate approval that hands the task to the
        // next participant, or no decision at all) keeps the ordinary refusal.
        const finalApproval = transition.decision?.outcome === "approved" && updateFields.status === "done" &&
          (transition.patch.assigneeAgentId === undefined || transition.patch.assigneeAgentId === existing.assigneeAgentId) &&
          transition.patch.assigneeUserId === undefined;
        if (!finalApproval) throw nativeRunStatusReportedByFinish(req.body.status);
        delete updateFields.status;
        deferredNativeStageApproval = true;
      }

      const nextStatus = updateFields.status ?? existing.status;
      if (!(await assertAgentMayLeaveBlocked(req, res, existing, nextStatus))) return;
      const completesTaskOrFinalStage =
        (updateFields.status === "done" && existing.status !== "done") ||
        deferredNativeStageApproval;
      if (req.actor.type === "agent" && completesTaskOrFinalStage) {
        await assertAgentResultSchemaSatisfiedOnDone(db, {
          companyId: existing.companyId,
          issue: existing,
          nextResultSchemaRef: updateFields.resultSchemaRef,
          nextDescription: updateFields.description,
          nextIssueSchemaBlocks: preLockExplicitIssueSchemaBlocks,
          nextOutputBlock: preLockOutputBlock,
          incomingCommentBody: commentBody,
          incomingCommentSchemaBlocks: baseCandidateCommentSchemaBlocks,
        });
      }
      const validatedExplicitIssueSchemaBlocks =
        explicitIssueSchemaBlocks !== undefined
          ? await validateSchemaBlocks(
              db,
              existing.companyId,
              explicitIssueSchemaBlocks,
            )
          : undefined;
      if (validatedExplicitIssueSchemaBlocks !== undefined) {
        updateFields.schemaBlocks = validatedExplicitIssueSchemaBlocks;
      }
      const validatedDescriptionOnlyFenceBlocks =
        descriptionOnlyFenceBlocks.length > 0
          ? await validateSchemaBlocks(
              db,
              existing.companyId,
              descriptionOnlyFenceBlocks,
            )
          : [];
      const validatedBaseCommentSchemaBlocks =
        baseCandidateCommentSchemaBlocks.length > 0
          ? await validateSchemaBlocks(
              db,
              existing.companyId,
              baseCandidateCommentSchemaBlocks,
            )
          : [];
      if (updateFields.unblockDescriptor && nextStatus !== "blocked") {
        throw unprocessable("unblockDescriptor requires blocked status");
      }
      const descriptor = updateFields.unblockDescriptor ?? null;
      if (descriptor && typeof descriptor === "object") {
        const owner = descriptor.owner;
        if (
          req.actor.type === "agent" &&
          (owner === "board" || "userId" in owner)
        ) {
          throw forbidden(
            "Agents may only name themselves as an unblock owner",
          );
        }
        if (owner !== "board" && "agentId" in owner) {
          const target = await db
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, owner.agentId),
                eq(agents.companyId, existing.companyId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (!target)
            throw unprocessable(
              "Unblock owner agent must belong to the issue company",
            );
          if (
            req.actor.type === "agent" &&
            req.actor.agentId !== owner.agentId
          ) {
            throw forbidden(
              "Agents may only name themselves as an unblock owner",
            );
          }
        } else if (owner !== "board" && "userId" in owner) {
          const member = await db
            .select({ id: companyMemberships.id })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, existing.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, owner.userId),
                eq(companyMemberships.status, "active"),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (!member)
            throw unprocessable(
              "Unblock owner user must be an active company member",
            );
        }
      }
      const enteringBlocked =
        existing.status !== "blocked" && updateFields.status === "blocked";
      if (enteringBlocked) {
        const requestedBlockerIds = Array.isArray(req.body.blockedByIssueIds)
          ? [...new Set(req.body.blockedByIssueIds as string[])]
          : null;
        const hasUnresolvedBlocker = requestedBlockerIds
          ? requestedBlockerIds.length > 0 &&
            (await db
              .select({ id: issueRows.id })
              .from(issueRows)
              .where(
                and(
                  eq(issueRows.companyId, existing.companyId),
                  inArray(issueRows.id, requestedBlockerIds),
                  notInArray(issueRows.status, ["done", "cancelled"]),
                ),
              )
              .limit(1)
              .then((rows) => rows.length > 0))
          : (await svc.getDependencyReadiness(existing.id))
              .unresolvedBlockerCount > 0;
        const [pendingInteraction, pendingApproval] = await Promise.all([
          db
            .select({ id: issueThreadInteractions.id })
            .from(issueThreadInteractions)
            .where(
              and(
                eq(issueThreadInteractions.companyId, existing.companyId),
                eq(issueThreadInteractions.issueId, existing.id),
                eq(issueThreadInteractions.status, "pending"),
                activeIssueInteractionCondition(),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null),
          db
            .select({ id: approvals.id })
            .from(issueApprovals)
            .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
            .where(
              and(
                eq(issueApprovals.companyId, existing.companyId),
                eq(issueApprovals.issueId, existing.id),
                eq(approvals.status, "pending"),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null),
        ]);
        if (
          !hasUnresolvedBlocker &&
          !pendingInteraction &&
          !pendingApproval &&
          !descriptor
        ) {
          res.status(422).json({
            error:
              "Entering blocked requires unresolved blockers, a pending interaction/approval, or unblockDescriptor",
          });
          return;
        }
      }
      if (
        reviewRequest !== undefined &&
        transition.patch.executionState === undefined
      ) {
        const existingExecutionState = parseIssueExecutionState(
          existing.executionState,
        );
        if (
          !existingExecutionState ||
          existingExecutionState.status !== "pending"
        ) {
          if (reviewRequest !== null) {
            res.status(422).json({
              error:
                "reviewRequest requires an active review or approval stage",
            });
            return;
          }
        } else {
          updateFields.executionState = {
            ...existingExecutionState,
            reviewRequest,
          };
        }
      }

      const reviewInteractionId = await assertInReviewReviewPath({
        existing,
        updateFields,
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorAgentId: actor.agentId,
        actorRunId: actor.runId,
        reviewInteractionId: requestedReviewInteractionId,
      });
      const enteringReviewRequested =
        existing.status !== "in_review" && updateFields.status === "in_review";
      const persistReviewActivityTransactionally =
        enteringReviewRequested || Boolean(reviewInteractionId);

      const nextAssigneeAgentId =
        updateFields.assigneeAgentId === undefined
          ? existing.assigneeAgentId
          : (updateFields.assigneeAgentId as string | null);
      const nextAssigneeUserId =
        updateFields.assigneeUserId === undefined
          ? existing.assigneeUserId
          : (updateFields.assigneeUserId as string | null);
      let expectedPersonalProjectResponsibleUserId: string | undefined;
      if (req.body.visibility === "private" && !existing.projectId && updateFields.projectId === undefined) {
        const claimedResponsibleUserId = resolveResponsibleUserIdForAssignmentUpdate({
          previousAssigneeAgentId: existing.assigneeAgentId,
          previousAssigneeUserId: existing.assigneeUserId,
          nextAssigneeAgentId,
          nextAssigneeUserId,
          nextStatus,
          previousResponsibleUserId: existing.responsibleUserId,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
          actorAgentId: actor.agentId ?? null,
          conversationAgentId: existing.conversationAgentId,
          originKind: existing.originKind,
          workflowControlledAssignment: transition.workflowControlledAssignment === true,
        });
        const responsibleUserId = claimedResponsibleUserId ?? existing.responsibleUserId ?? (req.actor.type === "board"
          ? req.actor.userId ?? null
          : req.actor.onBehalfOfUserId ?? null);
        if (!responsibleUserId) {
          res.status(422).json({ error: "Private tasks require a responsible user" });
          return;
        }
        const personalProject = await db.transaction((tx) =>
          ensurePersonalPrivateProject(tx, existing.companyId, responsibleUserId));
        updateFields.projectId = personalProject.id;
        expectedPersonalProjectResponsibleUserId = responsibleUserId;
        if (!(await validateSelectedProject(personalProject.id))) {
          return;
        }
      }
      const assigneeWillChange =
        nextAssigneeAgentId !== existing.assigneeAgentId ||
        nextAssigneeUserId !== existing.assigneeUserId;
      const checkedExecutionLock = await assertAgentStatusChangeKeepsLiveRunBound(req, existing, {
        requestedStatus: updateFields.status,
        assigneeWillChange,
        stopsGoalOnCompletion: true,
        refreshLock: true,
      });
      const isAgentReturningIssueToCreator =
        req.actor.type === "agent" &&
        !!req.actor.agentId &&
        existing.assigneeAgentId === req.actor.agentId &&
        nextAssigneeAgentId === null &&
        typeof nextAssigneeUserId === "string" &&
        !!existing.createdByUserId &&
        nextAssigneeUserId === existing.createdByUserId;

      if (assigneeWillChange && actor.actorType === "agent" &&
          existing.assigneeAgentId === actor.agentId && updateFields.status === "in_review" &&
          await hasQueuedInteractionResponse(db, existing.companyId, existing.id, existing.assigneeAgentId)) {
        throw conflict(
          transition.decision
            ? "The user already responded to you. This stage decision was not saved. Read the queued response in your next run on this issue, then submit the decision again."
            : "The user already responded. Keep the current assignee so the queued response can continue after this run.",
          { code: "interaction_response_queued" },
        );
      }
      if (assigneeWillChange && !transition.workflowControlledAssignment) {
        if (!isAgentReturningIssueToCreator) {
          await assertCanAssignTasks(req, existing.companyId, {
            issueId: existing.id,
            projectId: await resolveAssignmentProjectId({
              companyId: existing.companyId,
              projectId:
                updateFields.projectId === undefined
                  ? existing.projectId
                  : (updateFields.projectId as string | null | undefined),
              parentIssueId: (plannedParentId === undefined
                ? existing.parentId
                : plannedParentId) as string | null | undefined,
            }),
            parentIssueId: (plannedParentId === undefined
              ? existing.parentId
              : plannedParentId) as string | null | undefined,
            assigneeAgentId: nextAssigneeAgentId,
            assigneeUserId: nextAssigneeUserId,
          });
        }
      }

      if (nextAssigneeAgentId && nextAssigneeUserId) throw unprocessable("Issue can only have one assignee");

      if (
        svc.assertReassignmentStorageCompatible &&
        req.actor.type === "agent" &&
        nextAssigneeAgentId &&
        (nextAssigneeAgentId !== existing.assigneeAgentId ||
          (updateFields.projectId !== undefined && updateFields.projectId !== existing.projectId) ||
          updateFields.projectWorkspaceId !== undefined ||
          updateFields.executionWorkspaceId !== undefined)
      ) {
        const isolatedWorkspacesEnabled =
          (await instanceSettings.get()).experimental.enableIsolatedWorkspaces === true;
        const effectiveNextProjectWorkspaceId =
          updateFields.projectWorkspaceId === undefined
            ? existing.projectWorkspaceId
            : (updateFields.projectWorkspaceId as string | null);
        const effectiveNextExecutionWorkspaceId =
          !isolatedWorkspacesEnabled || updateFields.executionWorkspaceId === undefined
            ? existing.executionWorkspaceId
            : (updateFields.executionWorkspaceId as string | null);
        const effectiveNextExecutionWorkspacePreference =
          !isolatedWorkspacesEnabled || updateFields.executionWorkspacePreference === undefined
            ? existing.executionWorkspacePreference
            : (updateFields.executionWorkspacePreference as string | null);
        const explicitWorkspaceFieldsChanged =
          updateFields.projectWorkspaceId !== undefined ||
          (isolatedWorkspacesEnabled &&
            (updateFields.executionWorkspaceId !== undefined ||
              updateFields.executionWorkspacePreference !== undefined ||
              updateFields.executionWorkspaceSettings !== undefined));
        const parsedNextWorkspaceSettings =
          isolatedWorkspacesEnabled && updateFields.executionWorkspaceSettings !== undefined
            ? parseIssueExecutionWorkspaceSettings(updateFields.executionWorkspaceSettings)
            : null;
        const normalizedNextWorkspaceSettings =
          !isolatedWorkspacesEnabled || updateFields.executionWorkspaceSettings === undefined
            ? existing.executionWorkspaceSettings
            : (parsedNextWorkspaceSettings ? { ...parsedNextWorkspaceSettings } : null);
        const workspaceBindingValueChanged =
          effectiveNextProjectWorkspaceId !== existing.projectWorkspaceId ||
          effectiveNextExecutionWorkspaceId !== existing.executionWorkspaceId ||
          effectiveNextExecutionWorkspacePreference !== existing.executionWorkspacePreference ||
          !isDeepStrictEqual(
            normalizedNextWorkspaceSettings,
            existing.executionWorkspaceSettings,
          );
        await svc.assertReassignmentStorageCompatible({
          companyId: existing.companyId,
          target: {
            ...existing,
            projectId:
              updateFields.projectId === undefined
                ? existing.projectId
                : (updateFields.projectId as string | null),
            projectWorkspaceId: effectiveNextProjectWorkspaceId,
            executionWorkspaceId: effectiveNextExecutionWorkspaceId,
            ...(workspaceBindingValueChanged
              ? {
                  workspacePendingSelection: null,
                  workspaceSelection: null,
                }
              : {}),
            executionPolicy: nextExecutionPolicy,
            executionWorkspaceSettings: normalizedNextWorkspaceSettings,
          },
          previousProjectId: existing.projectId,
          explicitWorkspaceFieldsChanged,
          assigneeWillChange,
          assigneeAgentId: nextAssigneeAgentId,
        });
      }

      // Only this request may finish a mutation that intentionally stops its
      // own run (for example handing work to a signoff reviewer).
      const issueMutationStopId = randomUUID();
      if (req.actor.source !== "mcp_oauth" && assigneeWillChange && existing.assigneeAgentId) {
        await stopRunnerGoalForOwnershipChange({
          companyId: existing.companyId,
          issueId: existing.id,
          agentId: existing.assigneeAgentId,
        });
        const runToStopForReassignment = await resolveActiveIssueRun(existing) ??
          await resolveQueuedOutgoingAssigneeRun(existing);
        // The run handing its own task to a person finishes its turn instead of
        // cancelling itself. Native and legacy alike: the reassignment clears
        // the execution lock, the native tool binding and finalizer stop acting
        // for a task the run no longer owns, and later REST mutations from the
        // outgoing run are rejected (assertHandedOffRunTaskOwnership).
        const isHumanSelfHandoff =
          req.actor.type === "agent" &&
          req.actor.source === "agent_jwt" &&
          nextAssigneeAgentId === null &&
          typeof nextAssigneeUserId === "string" &&
          req.actor.agentId === existing.assigneeAgentId &&
          (runToStopForReassignment?.runtimeMode === "legacy" || runToStopForReassignment?.runtimeMode === "native") &&
          runToStopForReassignment.id === req.actor.runId &&
          runToStopForReassignment.agentId === req.actor.agentId &&
          runToStopForReassignment.companyId === existing.companyId &&
          runToStopForReassignment.contextSnapshot?.issueId === existing.id;
        // Record the native hand-off on the run before the task changes, so the
        // run's terminal fence accepts the task it gave away. A failed update
        // leaves the record unused: the fence also requires the person to own it.
        if (isHumanSelfHandoff && runToStopForReassignment.runtimeMode === "native" &&
            !await recordNativeHumanSelfHandoff(db, { companyId: existing.companyId, runId: runToStopForReassignment.id,
              agentId: runToStopForReassignment.agentId, issueId: existing.id, assigneeUserId: nextAssigneeUserId as string })) {
          // The run is no longer the running native run of this task: do not
          // save an assignment its own terminal fence would then refuse.
          throw conflict("The run handing off this task is no longer running it. Read the task again and retry.", {
            code: "native_self_handoff_run_changed",
            runId: runToStopForReassignment.id,
          });
        }
        if (runToStopForReassignment && !isHumanSelfHandoff) {
          let cancelled: Awaited<ReturnType<typeof heartbeat.cancelRun>> = null;
          try {
            cancelled = await heartbeat.cancelRun(
              runToStopForReassignment.id,
              "Cancelled before issue reassignment",
              {
                errorCode: "issue_reassigned",
                suppressImmediateRecovery: true,
                resultJson: { reassignmentStopConfirmed: true, issueMutationStopId },
                eventMessage: "run cancelled before issue reassignment",
                eventPayload: { issueId: existing.id },
              },
            );
          } catch (error) {
            // The durable Stop intent is committed; only its remote owner's
            // acknowledgement is outstanding. Settle below like any pending Stop.
            if (!(error instanceof HttpError && parseObject(error.details).code === "native_stop_pending")) throw error;
          }
          if (!cancelled || cancelled.status !== "cancelled") {
            // A native Stop can outlast this request. Once its durable fence is
            // committed the stop will complete, so apply the reassignment now:
            // the new assignee's wake defers behind the stopping run and is
            // promoted when it releases the issue. Refusing here would stop the
            // work but drop the reassignment. A run that already finished on its
            // own needs no stop. A failed native run may still own a same-run
            // retry, so it keeps requiring a confirmed stop.
            // Read the server-owned Stop fence through the bounded evidence projection,
            // which is available even where the presentation projection hides resultJson.
            const current = await heartbeat.getRun(runToStopForReassignment.id, { includeExecutionEvidence: true });
            const finishedWithoutRetry = Boolean(current) && (
              ["succeeded", "cancelled", "timed_out", "interrupted"].includes(current!.status) ||
              (current!.status === "failed" && current!.runtimeMode !== "native"));
            const stopDurablyRequested = current?.runtimeMode === "native" &&
              ["running", "queued"].includes(current.status) &&
              parseObject(current.resultJson).reassignmentStopRequested === true;
            if (!finishedWithoutRetry && !stopDurablyRequested) {
              throw conflict(
                "The active agent run could not be stopped before reassignment",
                {
                  code: "runner_goal_reassignment_stop_unconfirmed",
                  runId: runToStopForReassignment.id,
                },
              );
            }
          }
          interruptedRunId = runToStopForReassignment.id;
        }
      }

      const terminalizingIssue =
        typeof updateFields.status === "string" &&
        updateFields.status !== existing.status &&
        isClosedIssueStatus(updateFields.status);
      if (
        req.actor.source !== "mcp_oauth" && !assigneeWillChange &&
        terminalizingIssue &&
        existing.assigneeAgentId
      ) {
        const goalStopAction = await stopRunnerGoalForOwnershipChange({
          companyId: existing.companyId,
          issueId: existing.id,
          agentId: existing.assigneeAgentId,
        });
        const runToStopForTerminalization = goalStopAction ||
          (req.actor.type === "board" && existing.executionRunId)
          ? await resolveActiveIssueRun(existing)
          : null;
        // Closing a native task revokes its tool binding. Retire the board's
        // active executor before releasing that binding, even without a goal.
        const mustStopNativeRun = req.actor.type === "board" &&
          runToStopForTerminalization?.runtimeMode === "native";
        if (runToStopForTerminalization && (goalStopAction || mustStopNativeRun)) {
          const cancelled = await heartbeat.cancelRun(
            runToStopForTerminalization.id,
            "Cancelled before issue terminalization",
            {
              errorCode: "issue_terminalized",
              resultJson: {
                terminalizationStopConfirmed: true,
                issueMutationStopId,
                ...(actor.actorType === "user" ? {
                  cancelledByActorType: "user",
                  cancelledByUserId: actor.actorId,
                } : {}),
              },
              eventMessage: "run cancelled before issue terminalization",
              eventPayload: {
                issueId: existing.id,
                status: updateFields.status,
              },
            },
          );
          if (!cancelled || cancelled.status !== "cancelled") {
            throw conflict(
              "The active agent run could not be stopped before terminalizing the issue",
              {
                code: "runner_goal_terminalization_stop_unconfirmed",
                runId: runToStopForTerminalization.id,
              },
            );
          }
          interruptedRunId = cancelled.id;
        }
      }

      const leavingExecutionStatus =
        typeof updateFields.status === "string" &&
        updateFields.status !== existing.status &&
        !isClosedIssueStatus(updateFields.status) &&
        updateFields.status !== "in_progress";
      if (
        req.actor.type === "board" &&
        req.actor.source !== "mcp_oauth" &&
        !assigneeWillChange &&
        leavingExecutionStatus &&
        existing.executionRunId
      ) {
        const runToStopForStatusChange = await resolveActiveIssueRun(existing);
        if (
          runToStopForStatusChange &&
          runToStopForStatusChange.id !== interruptedRunId &&
          runToStopForStatusChange.runtimeMode === "native"
        ) {
          if (existing.assigneeAgentId) {
            await stopRunnerGoalForOwnershipChange({
              companyId: existing.companyId,
              issueId: existing.id,
              agentId: existing.assigneeAgentId,
            });
          }
          // Leaving in_progress clears executionRunId and revokes the active
          // native run's tool/attachment binding; retire the run first.
          const cancelled = await heartbeat.cancelRun(
            runToStopForStatusChange.id,
            "Cancelled before issue status change",
            {
              errorCode: "operator_cancelled",
              resultJson: {
                statusChangeStopConfirmed: true,
                issueMutationStopId,
                ...(actor.actorType === "user"
                  ? {
                      cancelledByActorType: "user",
                      cancelledByUserId: actor.actorId,
                    }
                  : {}),
              },
              eventMessage: "run cancelled before issue status change",
              eventPayload: {
                issueId: existing.id,
                status: updateFields.status,
              },
            },
          );
          if (!cancelled || cancelled.status !== "cancelled") {
            throw conflict(
              "The active agent run could not be stopped before changing the issue status",
              {
                code: "runner_status_change_stop_unconfirmed",
                runId: runToStopForStatusChange.id,
              },
            );
          }
          interruptedRunId = cancelled.id;
        }
      }

      const nextParentId =
        plannedParentId === undefined
          ? existing.parentId
          : (plannedParentId as string | null);
      const shouldRelayStop =
        Boolean(nextParentId) &&
        existing.status !== updateFields.status &&
        (updateFields.status === "blocked" ||
          updateFields.status === "cancelled") &&
        (await directParentReportDisabledForIssue({
          companyId: existing.companyId,
          projectId:
            updateFields.projectId === undefined
              ? existing.projectId
              : (updateFields.projectId as string | null),
          executionPolicy:
            updateFields.executionPolicy === undefined
              ? existing.executionPolicy
              : updateFields.executionPolicy,
          assigneeAgentId: nextAssigneeAgentId,
          checkoutRunId: existing.checkoutRunId,
          executionRunId: existing.executionRunId,
        }));
      const stopRelayResult: {
        value: Awaited<ReturnType<typeof svc.addStopRelayCommentIfNeeded>>;
      } = { value: null };
      const patchChannelPublications: ActivityPublication[] = [];
      if (rawChannelPatch === null) {
        updateFields.channelId = null;
        if (req.body.scope === undefined && existing.scope === "channel") {
          updateFields.scope = req.actor.type === "agent" ? "agent" : "board";
        }
      } else if (preparedPatchChannel) {
        const resolvedPatchChannel = await preparedPatchChannel.materialize({
          publications: patchChannelPublications,
        });
        updateFields.channelId = resolvedPatchChannel.id;
        await assertLowTrustTaskUpdateAllowed(
          db,
          existing.companyId,
          existing,
          { channelId: resolvedPatchChannel.id },
          req.actor,
        );
        if (req.body.scope === undefined && existing.scope !== "chat") {
          updateFields.scope = "channel";
        }
      }
      assertActorMayWriteIssueScope(req, updateFields.scope, existing.scope);
      const postCommitActivityPublications: ActivityPublication[] = [
        ...patchChannelPublications,
      ];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      const needsAgentResultSchemaLockGuard =
        req.actor.type === "agent" &&
        (updateFields.resultSchemaRef !== undefined ||
          updateFields.status === "done" ||
          deferredNativeStageApproval);
      const lowTrustAgentWrite =
        req.actor.type === "agent" &&
        (await isActorLowTrustReview(db, existing.companyId, req.actor, { issue: existing }));
      const needsLockedIssueHook =
        needsAgentResultSchemaLockGuard ||
        rawOutputBody !== undefined ||
        completesTaskOrFinalStage ||
        validatedExplicitIssueSchemaBlocks !== undefined ||
        validatedDescriptionOnlyFenceBlocks.length > 0 ||
        lowTrustAgentWrite || isDirectMcpAgent(req);
      let resolvedLockedOutputBlock: SchemaBlock | null = null;
      const issueUpdateData = {
        ...updateFields,
        ...(rawKvLabelsPatch !== undefined ? { kvLabelsPatch: rawKvLabelsPatch } : {}),
        ...(needsLockedIssueHook
          ? {
              beforeLockedUpdate: async (
                tx: Parameters<typeof applyStructuredIssueCompletionInTransaction>[0],
                lockedIssue: typeof issueRows.$inferSelect,
                lockedPatch: Partial<typeof issueRows.$inferInsert>,
              ) => {
                assertDirectMcpAgentOrdinaryIssue(req, lockedIssue);
                await lockAgentMcpMutation(tx, lockedIssue.companyId, req.actor, "update_task");
                await assertLockedDirectMcpTaskUpdate(tx, req, lockedIssue, mcpParticipationChange);
                if (allowIdleMcpStatusChange &&
                  (lockedIssue.assigneeAgentId !== actor.agentId || lockedIssue.checkoutRunId || lockedIssue.executionRunId)) {
                  throw conflict("The task's assignment or execution changed before the status update.");
                }
                if (lowTrustAgentWrite) {
                  await assertLowTrustTaskWriteAllowed(tx, existing.companyId, lockedIssue, req.actor);
                }
                const completion = await applyStructuredIssueCompletionInTransaction(tx, {
                  actor,
                  isAgent: req.actor.type === "agent",
                  lockedIssue,
                  lockedPatch,
                  guardAgentResultSchema: needsAgentResultSchemaLockGuard,
                  deferredNativeStageApproval,
                  nextResultSchemaRef: updateFields.resultSchemaRef,
                  nextDescription: updateFields.description,
                  explicitIssueSchemaBlocks: validatedExplicitIssueSchemaBlocks,
                  validatedDescriptionOnlyFenceBlocks,
                  rawOutputBody:
                    rawOutputBody !== undefined
                      ? (rawOutputBody as Record<string, unknown>)
                      : undefined,
                  commentBody,
                  rawCandidateCommentSchemaBlocks: baseCandidateCommentSchemaBlocks,
                  validatedPatchCommentSchemaBlocks: validatedBaseCommentSchemaBlocks,
                });
                resolvedLockedOutputBlock = completion.lockedOutputBlock;
              },
            }
          : {}),
        ...(updateFields.parentId !== undefined ? { parentDepthPolicy } : {}),
        ...(expectedParentId !== undefined ? { expectedParentId } : {}),
        workspaceSelectionActor: req.actor,
        expectedExecutionPolicy:
          expectedExecutionPolicy === undefined && req.body.executionPolicy !== undefined && req.actor.type !== "board"
            ? existing.executionPolicy ?? null
            : expectedExecutionPolicy,
        expectedExecutionStageId,
        expectedExecutionStageAttemptId,
        expectedStatusVersion,
        ...(checkedExecutionLock ? { expectedExecutionLock: checkedExecutionLock } : {}),
        actorAgentId: actor.agentId ?? null,
        actorRunId: actor.agentId ? actor.runId : null,
        actorRunStopId: actor.agentId && interruptedRunId === actor.runId ? issueMutationStopId : null,
        ...(req.actor.type === "agent" && req.actor.source ? { actorAuthSource: req.actor.source } : {}),
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        ...(transition.workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
        ...(expectedPersonalProjectResponsibleUserId !== undefined
          ? { expectedPersonalProjectResponsibleUserId }
          : {}),
      };
      const shouldCollectCompletionPublication =
        actor.actorType === "user" &&
        existing.status !== "done" &&
        updateFields.status === "done";
      const shouldCollectTerminalIssueActions =
        updateFields.status === "done" || updateFields.status === "cancelled";
      const minimalIssueUpdateResponse = prefersMinimalIssueUpdateResponse(req);
      const updateIssue = (tx?: Parameters<typeof svc.update>[2]) => {
        resolvedLockedOutputBlock = null;
        const publications = shouldCollectCompletionPublication
          ? postCommitActivityPublications
          : undefined;
        const actions = shouldCollectTerminalIssueActions
          ? postCommitIssueActions
          : undefined;
        if (minimalIssueUpdateResponse && typeof svc.updateBase === "function") {
          return svc.updateBase(id, issueUpdateData, {
            dbOrTx: tx ?? db,
            postCommitActivityPublications: publications,
            postCommitActions: actions,
          });
        }
        if (tx) {
          if (shouldCollectCompletionPublication) {
            return svc.update(
              id,
              issueUpdateData,
              tx,
              postCommitActivityPublications,
              postCommitIssueActions,
            );
          }
          return shouldCollectTerminalIssueActions
            ? svc.update(
                id,
                issueUpdateData,
                tx,
                undefined,
                postCommitIssueActions,
              )
            : svc.update(id, issueUpdateData, tx);
        }
        return shouldCollectCompletionPublication
          ? svc.update(id, issueUpdateData, db, postCommitActivityPublications)
          : svc.update(id, issueUpdateData);
      };
      const assertLockedReviewPolicyAllowsMutation = async (
        tx: Parameters<typeof svc.update>[2],
      ) => {
        const lockedExisting = await svc.getByIdForUpdate(id, tx);
        if (!lockedExisting) return false;
        if (mcpReviewSensitiveMutation) {
          await assertMcpTaskParticipation(tx ?? db, lockedExisting);
          if (isDirectMcpAgent(req)) await assertDirectMcpAgentApprovalGates(tx ?? db, lockedExisting, updateFields.status);
        }
        const lockedPolicyChangeRequested =
          req.body.reviewPolicy !== undefined &&
          req.body.reviewPolicy !== lockedExisting.reviewPolicy;
        // A deferred native approval is still a review verdict even though
        // its status write is left to the run's finish report.
        const lockedReviewVerdictRequested =
          lockedExisting.status === "in_review" &&
          (updateFields.status === "done" ||
            updateFields.status === "cancelled" ||
            deferredNativeStageApproval);
        if (
          (lockedReviewVerdictRequested || lockedPolicyChangeRequested) &&
          lockedExisting.reviewPolicy != null &&
          lockedExisting.reviewPolicy !== "anyone"
        ) {
          await assertIssueReviewVerdictActorAllowed(tx as unknown as Db, {
            issue: lockedExisting,
            actor: { type: actor.actorType, id: actor.actorId },
            reviewPolicy: lockedExisting.reviewPolicy,
          });
        }
        return true;
      };
      const persistReviewTransitionActivity = async (
        tx: Parameters<typeof svc.update>[2],
        updated: NonNullable<Awaited<ReturnType<typeof updateIssue>>>,
      ) => {
        if (!persistReviewActivityTransactionally) return;
        const changes = updated.changes ?? {};
        const previous = Object.fromEntries(
          Object.entries(changes).map(([key, change]) => [key, change.from]),
        );
        await logActivity(
          tx as unknown as Db,
          {
            companyId: updated.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            responsibleUserIdOverride: authenticatedActorResponsibleUserId(req),
            action: "issue.updated",
            entityType: "issue",
            entityId: updated.id,
            details: {
              ...updateFields,
              ...parentAdjustedActivityDetails,
              identifier: updated.identifier,
              authorizationReason: issueMutationAuthorizationReason,
              changes,
              ...(reviewInteractionId ? { reviewInteractionId } : {}),
              ...(commentBody ? { source: "comment" } : {}),
              ...(resumeRequested === true
                ? { resumeIntent: true, followUpRequested: true }
                : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
              _previous: Object.keys(changes).length > 0 ? previous : undefined,
            },
          },
          postCommitActivityPublications,
        );
      };
      // Reopen the closed isolated workspace only after every access, validation,
      // and policy gate passes, and just before the update persists. A rejected
      // update must not rebuild and republish the workspace as active, because the
      // issue stays terminal and the reaper then skips the leaked workspace.
      let reopenedWorkspace: Pick<ExecutionWorkspace, "id"> | null = null;
      let reopenedGeneration: number | null = null;
      if (closedExecutionWorkspace && (commentBody || isAgentWorkUpdate)) {
        const reopenOutcome =
          await reopenClosedIssueExecutionWorkspaceOrRespond(
            req,
            res,
            existing,
            closedExecutionWorkspace,
            { deferForOtherTask: true },
          );
        if (reopenOutcome === null) {
          return;
        }
        // Install the guard only when this request set the reopen-pending flag. A
        // concurrent request that found the workspace already open must not clear
        // the flag that the actual reopener still owns.
        if (reopenOutcome.outcome === "reopened") {
          reopenedWorkspace = closedExecutionWorkspace;
          reopenedGeneration = reopenOutcome.generation;
        }
      }
      let issue: Awaited<ReturnType<typeof updateIssue>>;
      // Clear the reopen-pending flag if this update leaves the issue terminal, so
      // the rebuilt worktree does not leak. The guard reads `issue` when the
      // response ends, so it also covers a null return and a thrown error. It clears
      // only the fence this request installed, keyed by its generation.
      guardReopenedWorkspaceConsumption({
        req,
        res,
        issue: existing,
        workspace: reopenedWorkspace,
        generation: reopenedGeneration,
        finalIssueStatus: () => issue?.status,
      });
      const decision =
        transition.decision && decisionId ? transition.decision : null;
      let transactionalComment: Awaited<ReturnType<typeof svc.addComment>> | null =
        null;
      const commentWithAdapterOverrides = Boolean(
        commentBody && updateFields.assigneeAdapterOverrides !== undefined,
      );
      const resolveCommentSchemaBlocksForCommit = () => {
        const outputBlock = resolvedLockedOutputBlock ?? preLockOutputBlock;
        return commentBody && outputBlock
          ? mergeSchemaBlocksBounded(validatedBaseCommentSchemaBlocks, [outputBlock])
          : validatedBaseCommentSchemaBlocks;
      };
      const commentWithStructuredPayload = Boolean(
        commentBody &&
          (validatedBaseCommentSchemaBlocks.length > 0 ||
            rawCommentSchemaBlocks !== undefined ||
            rawOutputBody !== undefined ||
            validatedPatchCommentKvLabels !== undefined),
      );
      const agentCommentUpdate = Boolean(commentBody && actor.actorType === "agent");
      const isOpenWork = (status: unknown) => status === "todo" || status === "in_progress";
      const agentStartsWork = actor.actorType === "agent" && !existing.conversationAgentId &&
        (resumeRequested === true || (isOpenWork(updateFields.status) && !isOpenWork(existing.status)));
      const publishingPrivateIssue =
        (existing.visibility === "private" || existing.privacyRootIssueId !== null) &&
        updateFields.visibility === "open";
      const shouldUseTransactionalIssueUpdate =
        Boolean(commentAttachmentIds?.length || commentReplyToId) ||
        agentCommentUpdate ||
        agentStartsWork ||
        commentWithAdapterOverrides ||
        commentWithStructuredPayload ||
        Boolean(decision) ||
        Boolean(expectedExecutionStageId) ||
        shouldRelayStop ||
        persistReviewActivityTransactionally ||
        reviewPolicySensitiveMutationRequested ||
        publishingPrivateIssue ||
        lowTrustAgentWrite;
      try {
        if (shouldUseTransactionalIssueUpdate) {
          issue = await db.transaction(async (tx) => {
            if (agentCommentUpdate && existing.conversationAgentId && existing.conversationAgentId !== actor.agentId) {
              // Acquire the company privacy-tree lock before assertAgentInteraction
              // locks the destination conversation row so concurrent peer PATCH and
              // POST comment requests follow the same global lock order.
              await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${existing.companyId}`}, 0))`);
            }
            if (agentCommentUpdate) await assertAgentInteraction(tx, {
              companyId: existing.companyId, actorAgentId: actor.agentId,
              operation: "comment", issueId: id, texts: [commentBody], lock: true,
            });
            if (
              reviewPolicySensitiveMutationRequested &&
              !(await assertLockedReviewPolicyAllowsMutation(tx))
            )
              return null;
            const updated = await updateIssue(tx);
            if (!updated) return null;
            if (publishingPrivateIssue) {
              const idsToAutoUnassign = new Set<string>([updated.id]);
              if (cascadePrivateSubtasksRequested === true) {
                const privateDescendants = await findPrivateDescendantsInSubtree(tx, existing.companyId, existing.id);
                const manageableDescendants = await batchFilterReadableAndManageableIssues(
                  req,
                  existing.companyId,
                  privateDescendants.map((desc) => ({
                    ...desc,
                    companyId: existing.companyId,
                  })),
                );
                if (manageableDescendants.length > 0) {
                  const candidateIds = manageableDescendants.map((d) => d.id).sort();
                  await tx
                    .select({ id: issueRows.id })
                    .from(issueRows)
                    .where(and(eq(issueRows.companyId, existing.companyId), inArray(issueRows.id, candidateIds)))
                    .for("update");
                  const { publishable: publishableList, projectById } = await computePublishableDescendants(
                    tx,
                    existing.companyId,
                    existing.id,
                    manageableDescendants,
                  );
                  if (publishableList.length > 0) {
                    const now = new Date();
                    const leavingPersonalIds = publishableList
                      .filter((d) => {
                        const proj = d.projectId ? projectById.get(d.projectId) : null;
                        return proj?.visibility === "private" && Boolean(proj.personalOwnerUserId);
                      })
                      .map((d) => d.id);
                    const keepingProjectIds = publishableList
                      .filter((d) => !leavingPersonalIds.includes(d.id))
                      .map((d) => d.id);
                    if (keepingProjectIds.length > 0) {
                      await tx
                        .update(issueRows)
                        .set({
                          visibility: "open",
                          privacyRootIssueId: null,
                          statusVersion: sql`${issueRows.statusVersion} + 1`,
                          updatedAt: now,
                        })
                        .where(and(eq(issueRows.companyId, existing.companyId), inArray(issueRows.id, keepingProjectIds)));
                    }
                    if (leavingPersonalIds.length > 0) {
                      await tx
                        .update(issueRows)
                        .set({
                          visibility: "open",
                          privacyRootIssueId: null,
                          projectId: null,
                          statusVersion: sql`${issueRows.statusVersion} + 1`,
                          updatedAt: now,
                        })
                        .where(and(eq(issueRows.companyId, existing.companyId), inArray(issueRows.id, leavingPersonalIds)));
                    }
                    await logActivitiesBatch(
                      tx as unknown as Db,
                      publishableList.map((desc) => ({
                        companyId: existing.companyId,
                        actorType: actor.actorType,
                        actorId: actor.actorId,
                        agentId: actor.agentId ?? null,
                        runId: actor.runId ?? null,
                        agentApiKeyId: actor.agentApiKeyId ?? null,
                        action: "issue.updated",
                        entityType: "issue",
                        entityId: desc.id,
                        issueId: desc.id,
                        details: {
                          visibility: "open",
                          cascadedFromIssueId: existing.id,
                          changes: { visibility: { from: "private", to: "open" } },
                        },
                      })),
                      postCommitActivityPublications,
                    );
                    for (const desc of publishableList) {
                      idsToAutoUnassign.add(desc.id);
                    }
                  }
                }
              }
              const unassigned = await autoUnassignLowTrustAssignees(
                tx,
                existing.companyId,
                [...idsToAutoUnassign],
                {
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  agentId: actor.agentId,
                  runId: actor.runId,
                  agentApiKeyId: actor.agentApiKeyId,
                  reason: "issue_published_open",
                },
              );
              if (unassigned.some((entry) => entry.issueId === updated.id)) {
                updated.assigneeAgentId = null;
                if (updated.status === "in_progress") updated.status = "todo";
                updated.statusVersion = (updated.statusVersion ?? 0) + 1;
              }
            }
            if (commentAttachmentIds?.length || commentReplyToId || commentWithAdapterOverrides || commentWithStructuredPayload || agentCommentUpdate) {
              // Adapter settings, reassignment, comment and upload binding commit together.
              // A failed comment or invalid receipt rolls back the issue update.
              const commentSchemaBlocksForCommit = resolveCommentSchemaBlocksForCommit();
              transactionalComment = await svc.addComment(
                id,
                commentBody,
                {
                  agentId: actor.agentId ?? undefined,
                  userId:
                    actor.actorType === "user" ? actor.actorId : undefined,
                  runId: actor.runId,
                  onBehalfOfUserId: authenticatedActorResponsibleUserId(req),
                },
                {
                  attachmentIds: commentAttachmentIds,
                  replyToCommentId: commentReplyToId,
                  ...(validatedPatchCommentKvLabels !== undefined
                    ? { kvLabels: validatedPatchCommentKvLabels }
                    : {}),
                  ...(commentSchemaBlocksForCommit.length > 0 ||
                  rawCommentSchemaBlocks !== undefined
                    ? { schemaBlocks: commentSchemaBlocksForCommit }
                    : {}),
                  clientRequestId: actor.actorType === "user" ? commentClientRequestId : undefined,
                  mirrorToSlack: actor.actorType === "user",
                  authorizationReason: issueMutationAuthorizationReason,
                },
                tx,
              );
              if (actor.actorType === "user" && updated.assigneeAgentId && !["backlog", "done", "cancelled"].includes(updated.status)) await enqueueFastResponse(tx as unknown as Db, {
                companyId: updated.companyId, issueId: updated.id, agentId: updated.assigneeAgentId, responsibleUserId: actor.actorId,
                sourceCommentId: transactionalComment.id, sourceKey: `comment:${transactionalComment.id}`, acceptedAt: new Date(transactionalComment.createdAt),
              });
            }

            if (agentStartsWork) await followTaskFromChat(tx, updated, actor);

            if (decision && decisionId) {
              await tx.insert(issueExecutionDecisions).values({
                id: decisionId,
                companyId: updated.companyId,
                issueId: updated.id,
                stageId: decision.stageId,
                stageType: decision.stageType,
                actorAgentId: actor.agentId ?? null,
                actorUserId: actor.actorType === "user" ? actor.actorId : null,
                outcome: decision.outcome,
                body: decision.body,
                createdByRunId: actor.runId ?? null,
              });
            }

            if (shouldRelayStop) {
              stopRelayResult.value = await svc.addStopRelayCommentIfNeeded(
                updated,
                tx,
              );
            }

            await persistReviewTransitionActivity(tx, updated);

            return updated;
          });
        } else {
          issue = await updateIssue();
        }
      } catch (err) {
        if (err instanceof HttpError && err.status === 422) {
          logger.warn(
            {
              issueId: id,
              companyId: existing.companyId,
              assigneePatch: {
                assigneeAgentId:
                  normalizedAssigneeAgentId === undefined
                    ? "__omitted__"
                    : normalizedAssigneeAgentId,
                assigneeUserId:
                  req.body.assigneeUserId === undefined
                    ? "__omitted__"
                    : req.body.assigneeUserId,
              },
              currentAssignee: {
                assigneeAgentId: existing.assigneeAgentId,
                assigneeUserId: existing.assigneeUserId,
              },
              error: err.message,
              details: err.details,
            },
            "issue update rejected with 422",
          );
        }
        throw err;
      }
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      for (const publication of postCommitActivityPublications)
        publishActivity(publication);
      await flushIssuePostCommitActions(postCommitIssueActions);

      if (enteringBlocked) {
        const blockedIssue = issue;
        let ownerNotifiedAt: Date | null = null;
        await deliverAgentUnblockNotification({
          issue: blockedIssue,
          wakeup: heartbeat.wakeup,
          markNotified: async (blockedOwnerNotifiedAt) => {
            await db
              .update(issueRows)
              .set({ blockedOwnerNotifiedAt })
              .where(
                and(
                  eq(issueRows.id, blockedIssue.id),
                  eq(issueRows.companyId, blockedIssue.companyId),
                ),
              );
            ownerNotifiedAt = blockedOwnerNotifiedAt;
          },
          onError: async (err) => {
            logger.warn(
              {
                err,
                issueId: blockedIssue.id,
                unblockOwner: blockedIssue.unblockDescriptor?.owner ?? null,
              },
              "failed to deliver agent unblock notification after issue update",
            );
          },
        });
        if (ownerNotifiedAt) {
          issue = { ...blockedIssue, blockedOwnerNotifiedAt: ownerNotifiedAt };
        }
      }

      let cancelledStatusRunId: string | null = null;
      if (
        runToCancelForCancelledStatus &&
        runToCancelForCancelledStatus.id !== interruptedRunId
      ) {
        try {
          const cancelled = await heartbeat.cancelRun(
            runToCancelForCancelledStatus.id,
            "Cancelled because the issue was set to cancelled",
            {
              errorCode: "issue_cancelled",
              eventMessage: "run cancelled because the issue was set to cancelled",
              eventPayload: { issueId: existing.id },
            },
          );
          if (cancelled) {
            cancelledStatusRunId = cancelled.id;
            await logActivity(db, {
              companyId: cancelled.companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "heartbeat.cancelled",
              entityType: "heartbeat_run",
              entityId: cancelled.id,
              issueId: existing.id,
              details: {
                agentId: cancelled.agentId,
                source: "issue_status_cancelled",
                issueId: existing.id,
              },
            });
          }
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: existing.id,
              runId: runToCancelForCancelledStatus.id,
            },
            "failed to cancel run for cancelled issue",
          );
          await logActivity(db, {
            companyId: existing.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "heartbeat.cancel_failed",
            entityType: "heartbeat_run",
            entityId: runToCancelForCancelledStatus.id,
            issueId: existing.id,
            details: { source: "issue_status_cancelled", issueId: existing.id },
          });
        }
      }

      if (req.body.assigneeAgentId !== undefined) {
        await retainBacklogHumanAssignment(db, issue, actor);
      }

      if (titleOrDescriptionChanged) {
        await issueReferencesSvc.syncIssue(issue.id);
        await externalObjectsSvc.syncIssueSafely(issue.id);
      }
      const updateReferenceSummaryAfter = titleOrDescriptionChanged
        ? await issueReferencesSvc.listIssueReferenceSummary(issue.id)
        : null;
      const updateReferenceDiff =
        updateReferenceSummaryBefore && updateReferenceSummaryAfter
          ? issueReferencesSvc.diffIssueReferenceSummary(
              updateReferenceSummaryBefore,
              updateReferenceSummaryAfter,
            )
          : null;
      let issueResponse: typeof issue & {
        blockedBy?: unknown;
        blocks?: unknown;
        activeRecoveryAction?: unknown;
      relatedWork?: unknown;
        referencedIssueIdentifiers?: string[];
      } = issue;
      let updatedRelations: Awaited<
        ReturnType<typeof svc.getRelationSummaries>
      > | null = null;
      if (issue && Array.isArray(req.body.blockedByIssueIds)) {
        updatedRelations = await svc.getRelationSummaries(issue.id);
      const visibleUpdatedRelations = await redactIssueRelationEdges(req, issue.companyId, updatedRelations);
        issueResponse = {
          ...issue,
          blockedByIssueIds:
          issue.blockedByIssueIds ?? [...new Set(req.body.blockedByIssueIds as string[])].sort(),
        blockedBy: visibleUpdatedRelations.blockedBy,
        blocks: visibleUpdatedRelations.blocks,
        };
      }
      await routinesSvc.syncRunStatusForIssue(issue.id);

      if (actor.runId) {
        await heartbeat
          .reportRunActivity(actor.runId)
          .catch((err) =>
            logger.warn(
              { err, runId: actor.runId },
              "failed to clear detached run warning after issue activity",
            ),
          );
      }

      // Use the service's row-lock-backed receipt as the activity source of truth.
      // Requested fields alone miss server-side effects such as cleared run locks,
      // status timestamps, goal fallback, and normalized relation arrays.
      const issueChanges = issue.changes ?? {};
      const previous: Record<string, unknown> = Object.fromEntries(
        Object.entries(issueChanges).map(([key, change]) => [key, change.from]),
      );
      const hasFieldChanges = Object.keys(issueChanges).length > 0;
      let workspaceChange = null;
      if (hasIssueWorkspaceAuditChange(previous)) {
        try {
          workspaceChange = await buildIssueWorkspaceChangeActivityDetails(
            db,
            issue.companyId,
            existing,
            issue,
          );
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id },
            "failed to enrich issue workspace change activity details",
          );
          const fallbackNames = emptyWorkspaceNameMaps();
          workspaceChange = {
            from: summarizeIssueWorkspaceForActivity(existing, fallbackNames),
            to: summarizeIssueWorkspaceForActivity(issue, fallbackNames),
          };
        }
      }
      const reopened =
        commentBody &&
        effectiveMoveToTodoRequested &&
        (isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers)) &&
        previous.status !== undefined &&
        issue.status === "todo";
      const reopenFromStatus = reopened ? existing.status : null;
      const scheduledRetrySupersededByComment =
        shouldResumeInProgressScheduledRetry &&
        previous.status !== undefined &&
        existing.status === "in_progress" &&
        issue.status === "todo";
      const statusChangedFromBlockedToTodo =
        existing.status === "blocked" &&
        issue.status === "todo" &&
        (req.body.status !== undefined || reopened);
      const revalidatedRecoveryAction =
        await revalidateActiveSourceRecoveryAfterCommittedWrite({
          issue,
          trigger: "issue_update",
          actor,
          activeRecoveryAction: activeRecoveryActionBeforeUpdate ?? undefined,
          statusChanged: existing.status !== issue.status,
          assigneeChanged:
            existing.assigneeAgentId !== issue.assigneeAgentId ||
            existing.assigneeUserId !== issue.assigneeUserId,
          blockersChanged: Array.isArray(req.body.blockedByIssueIds),
          executionPolicyChanged: req.body.executionPolicy !== undefined,
          monitorChanged,
          resumeRequested: resumeRequested === true,
          reopened,
          blockedToTodoRecovery: statusChangedFromBlockedToTodo,
        });
      if (activeRecoveryActionBeforeUpdate && !revalidatedRecoveryAction) {
        issueResponse = {
          ...issueResponse,
          activeRecoveryAction: null,
        };
      }
      if (!persistReviewActivityTransactionally)
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          responsibleUserIdOverride: authenticatedActorResponsibleUserId(req),
          action: "issue.updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            ...updateFields,
            ...parentAdjustedActivityDetails,
            identifier: issue.identifier,
            authorizationReason: issueMutationAuthorizationReason,
            changes: issueChanges,
            ...(reviewInteractionId ? { reviewInteractionId } : {}),
            ...(commentBody ? { source: "comment" } : {}),
            ...(resumeRequested === true
              ? { resumeIntent: true, followUpRequested: true }
              : {}),
            ...(reopened
              ? { reopened: true, reopenedFrom: reopenFromStatus }
              : {}),
            ...(scheduledRetrySupersededByComment
              ? {
                  scheduledRetrySupersededByComment: true,
                  scheduledRetryRunId:
                    scheduledRetryForHumanComment?.runId ?? null,
                  ...(cancelledScheduledRetryRunId
                    ? { cancelledScheduledRetryRunId }
                    : {}),
                }
              : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
            ...(cancelledStatusRunId ? { cancelledStatusRunId } : {}),
            ...(workspaceChange ? { workspaceChange } : {}),
            _previous: hasFieldChanges ? previous : undefined,
            ...summarizeIssueReferenceActivityDetails(
              updateReferenceDiff
                ? {
                    addedReferencedIssues:
                      updateReferenceDiff.addedReferencedIssues.map(
                        summarizeIssueRelationForActivity,
                      ),
                    removedReferencedIssues:
                      updateReferenceDiff.removedReferencedIssues.map(
                        summarizeIssueRelationForActivity,
                      ),
                    currentReferencedIssues:
                      updateReferenceDiff.currentReferencedIssues.map(
                        summarizeIssueRelationForActivity,
                      ),
                  }
                : null,
            ),
          },
        });

      if (
        existing.status === "in_progress" &&
        issue.status !== existing.status &&
        issue.status !== "in_progress"
      ) {
        await listSuccessfulRunHandoffStates(db, issue.companyId, [issue.id], {
          hydrateLiveness: false,
        })
          .then(async (handoffStates) => {
            const handoff = handoffStates.get(issue.id);
            if (handoff?.state !== "required") return;
            await logActivity(db, {
              companyId: issue.companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "issue.successful_run_handoff_resolved",
              entityType: "issue",
              entityId: issue.id,
              details: {
                identifier: issue.identifier,
                sourceRunId: handoff.sourceRunId,
                correctiveRunId: handoff.correctiveRunId,
                resolvedByStatus: issue.status,
              },
            });
          })
          .catch((err) => {
            logger.warn(
              { err, issueId: issue.id },
              "failed to log successful run handoff resolution",
            );
          });
      }

      if (Array.isArray(req.body.blockedByIssueIds)) {
        const previousBlockedByIds = new Set(
          (existingRelations?.blockedBy ?? []).map((relation) => relation.id),
        );
        const nextBlockedByIds = new Set(
          req.body.blockedByIssueIds as string[],
        );
        const addedBlockedByIssueIds = [...nextBlockedByIds].filter(
          (candidate) => !previousBlockedByIds.has(candidate),
        );
        const removedBlockedByIssueIds = [...previousBlockedByIds].filter(
          (candidate) => !nextBlockedByIds.has(candidate),
        );
        const nextBlockedByRelations = updatedRelations?.blockedBy ?? [];
        const previousBlockedByRelations = existingRelations?.blockedBy ?? [];
        if (
          addedBlockedByIssueIds.length > 0 ||
          removedBlockedByIssueIds.length > 0
        ) {
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.blockers_updated",
            entityType: "issue",
            entityId: issue.id,
            details: {
              identifier: issue.identifier,
              blockedByIssueIds: req.body.blockedByIssueIds,
              addedBlockedByIssueIds,
              removedBlockedByIssueIds,
              blockedByIssues: nextBlockedByRelations.map(
                summarizeIssueRelationForActivity,
              ),
              addedBlockedByIssues: nextBlockedByRelations
                .filter((relation) =>
                  addedBlockedByIssueIds.includes(relation.id),
                )
                .map(summarizeIssueRelationForActivity),
              removedBlockedByIssues: previousBlockedByRelations
                .filter((relation) =>
                  removedBlockedByIssueIds.includes(relation.id),
                )
                .map(summarizeIssueRelationForActivity),
            },
          });
        }
      }

      const reviewerChanges = diffExecutionParticipants(
        previousExecutionPolicy,
        nextExecutionPolicy,
        "review",
      );
      if (
        reviewerChanges.addedParticipants.length > 0 ||
        reviewerChanges.removedParticipants.length > 0
      ) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.reviewers_updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            participants: reviewerChanges.participants,
            addedParticipants: reviewerChanges.addedParticipants,
            removedParticipants: reviewerChanges.removedParticipants,
          },
        });
      }

      const approverChanges = diffExecutionParticipants(
        previousExecutionPolicy,
        nextExecutionPolicy,
        "approval",
      );
      if (
        approverChanges.addedParticipants.length > 0 ||
        approverChanges.removedParticipants.length > 0
      ) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.approvers_updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            participants: approverChanges.participants,
            addedParticipants: approverChanges.addedParticipants,
            removedParticipants: approverChanges.removedParticipants,
          },
        });
      }

      const nextStoredExecutionPolicy = normalizeIssueExecutionPolicy(
        issue.executionPolicy ?? null,
      );
      const previousMonitor = summarizeIssueMonitor(
        existing,
        previousExecutionPolicy,
      );
      const nextMonitor = summarizeIssueMonitor(
        issue,
        nextStoredExecutionPolicy,
      );
      const monitorScheduledChanged =
        previousMonitor.nextCheckAt !== nextMonitor.nextCheckAt;
      if (
        nextMonitor.nextCheckAt &&
        (monitorScheduledChanged || previousMonitor.notes !== nextMonitor.notes)
      ) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.monitor_scheduled",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            nextCheckAt: nextMonitor.nextCheckAt,
            previousNextCheckAt: previousMonitor.nextCheckAt,
            notes: nextMonitor.notes,
            scheduledBy: nextMonitor.scheduledBy,
            serviceName: nextMonitor.serviceName,
            timeoutAt: nextMonitor.timeoutAt,
            maxAttempts: nextMonitor.maxAttempts,
            recoveryPolicy: nextMonitor.recoveryPolicy,
          },
        });
      } else if (!nextMonitor.nextCheckAt && previousMonitor.nextCheckAt) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.monitor_cleared",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            previousNextCheckAt: previousMonitor.nextCheckAt,
            reason: nextMonitor.clearReason ?? "manual",
            notes: previousMonitor.notes,
          },
        });
      }

      if (issue.status === "done" && existing.status !== "done") {
        const tc = getTelemetryClient();
        if (tc && actor.agentId) {
          const actorAgent = await agentsSvc.getById(actor.agentId);
          if (actorAgent) {
            const model =
              typeof actorAgent.adapterConfig?.model === "string"
                ? actorAgent.adapterConfig.model
                : undefined;
            const person = resolveTelemetryPerson({
              taskCreatedByUserId: issue.createdByUserId,
              taskAssignedByUserId: issue.responsibleUserId,
              runOwnerUserId: req.actor.type === "agent" ? req.actor.onBehalfOfUserId : null,
            });
            withTelemetryActor({ companyId: issue.companyId, person }, () => trackAgentTaskCompleted(tc, {
              agentRole: actorAgent.role,
              agentId: actorAgent.id,
              adapterType: telemetryAdapterType(actorAgent),
              model,
              taskId: issue.id,
            }));
          }
        }
      }

      if (
        issue.harnessKind === "skill_test" &&
        existing.status !== issue.status &&
        (issue.status === "done" || issue.status === "cancelled")
      ) {
        const completedRun = await companySkillsSvc.completeTestRunForIssue({
          companyId: issue.companyId,
          issueId: issue.id,
          outcome: issue.status === "done" ? "succeeded" : "cancelled",
          error:
            issue.status === "cancelled" ? "Harness issue was cancelled" : null,
        });
        if (completedRun) {
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "company.skill_test_run_completed",
            entityType: "company_skill_test_run",
            entityId: completedRun.id,
            issueId: issue.id,
            details: {
              issueId: issue.id,
              status: completedRun.status,
              outputDocumentKey: completedRun.outputDocumentKey,
            },
          });
        }
      }

      let comment: Awaited<ReturnType<typeof svc.addComment>> | null =
        transactionalComment;
      let goalCommentSteered = false;
      let lostReviewPathRef: string | null = null;
      if (commentBody) {
        const hasPatchCommentReferences = extractIssueReferenceMatches(commentBody).length > 0;
        const shouldLoadPatchReferenceSummary =
          hasPatchCommentReferences || !minimalIssueUpdateResponse;
        const commentReferenceSummaryBefore =
          updateReferenceSummaryAfter ??
          (shouldLoadPatchReferenceSummary
            ? await issueReferencesSvc.listIssueReferenceSummary(issue.id)
            : { outbound: [], inbound: [] });
        const addCommentAndReceipt = async (tx: Db) => {
          const commentSchemaBlocksForCommit = resolveCommentSchemaBlocksForCommit();
          const saved = await svc.addComment(
          id,
          commentBody,
          {
            agentId: actor.agentId ?? undefined,
            userId: actor.actorType === "user" ? actor.actorId : undefined,
            runId: actor.runId,
            onBehalfOfUserId: authenticatedActorResponsibleUserId(req),
          },
          {
            authorizationReason: issueMutationAuthorizationReason,
            ...(validatedPatchCommentKvLabels !== undefined
              ? { kvLabels: validatedPatchCommentKvLabels }
              : {}),
            ...(commentSchemaBlocksForCommit.length > 0 ||
            rawCommentSchemaBlocks !== undefined
              ? { schemaBlocks: commentSchemaBlocksForCommit }
              : {}),
            clientRequestId: actor.actorType === "user" ? commentClientRequestId : undefined,
            mirrorToSlack: actor.actorType === "user",
          },
          tx as unknown as Db,
        );
          if (actor.actorType === "user" && issue.assigneeAgentId && !["backlog", "done", "cancelled"].includes(issue.status)) await enqueueFastResponse(tx as unknown as Db, {
            companyId: issue.companyId, issueId: issue.id, agentId: issue.assigneeAgentId, responsibleUserId: actor.actorId,
            sourceCommentId: saved.id, sourceKey: `comment:${saved.id}`, acceptedAt: new Date(saved.createdAt),
          });
          return saved;
        };
        comment ??= actor.actorType === "user" && issue.assigneeAgentId && !["backlog", "done", "cancelled"].includes(issue.status)
          ? await db.transaction(tx => addCommentAndReceipt(tx as unknown as Db))
          : await addCommentAndReceipt(db);
        if (!hasPatchCommentReferences) {
          issueReferencesSvc.noteNewPlainComment?.(comment.id);
        }
        await issueReferencesSvc.syncComment(comment.id);
        await externalObjectsSvc.syncCommentSafely(comment.id);
        goalCommentSteered = await steerAutomaticGoalComment(issue, actor, comment);
        const commentReferenceSummaryAfter = hasPatchCommentReferences
          ? await issueReferencesSvc.listIssueReferenceSummary(issue.id)
          : commentReferenceSummaryBefore;
        const commentReferenceDiff =
          issueReferencesSvc.diffIssueReferenceSummary(
            commentReferenceSummaryBefore,
            commentReferenceSummaryAfter,
          );
        if (shouldLoadPatchReferenceSummary) {
          const visibleCommentReferenceSummary = await redactIssueReferenceEdges(
            req,
            issue.companyId,
            commentReferenceSummaryAfter,
          );
          issueResponse = {
            ...issueResponse,
            relatedWork: visibleCommentReferenceSummary,
            referencedIssueIdentifiers: visibleCommentReferenceSummary.outbound.map(
              (item) => item.issue.identifier ?? item.issue.id,
            ),
          };
        }

        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          responsibleUserIdOverride: authenticatedActorResponsibleUserId(req),
          action: "issue.comment_added",
          entityType: "issue",
          entityId: issue.id,
          details: {
            commentId: comment.id,
            bodySnippet: comment.body.slice(0, 120),
            identifier: issue.identifier,
            issueTitle: issue.title,
            authorizationReason: issueMutationAuthorizationReason,
            ...(resumeRequested === true
              ? { resumeIntent: true, followUpRequested: true }
              : {}),
            ...(reopened
              ? {
                  reopened: true,
                  reopenedFrom: reopenFromStatus,
                  source: "comment",
                }
              : {}),
            ...(scheduledRetrySupersededByComment
              ? {
                  scheduledRetrySupersededByComment: true,
                  scheduledRetryRunId:
                    scheduledRetryForHumanComment?.runId ?? null,
                  ...(cancelledScheduledRetryRunId
                    ? { cancelledScheduledRetryRunId }
                    : {}),
                }
              : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
            ...(hasFieldChanges ? { updated: true, changes: issueChanges } : {}),
            ...summarizeIssueReferenceActivityDetails({
              addedReferencedIssues:
                commentReferenceDiff.addedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
              removedReferencedIssues:
                commentReferenceDiff.removedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
              currentReferencedIssues:
                commentReferenceDiff.currentReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
            }),
          },
        });

        const expiredInteractions = await issueThreadInteractionService(
          db,
        ).expireRequestConfirmationsSupersededByComment(issue, comment, {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        });
        await logExpiredRequestConfirmations({
          issue,
          interactions: expiredInteractions,
          actor,
          source: "issue.comment",
        });
        if (issue.status === "in_review" && expiredInteractions.length > 0) {
          const reviewAttention = await svc
            .listReviewAttention(issue.companyId, [issue])
            .then((map) => map.get(issue.id));
          if (reviewAttention?.state === "stalled") {
            const expiredInteractionIds = expiredInteractions
              .map((interaction) => interaction.id)
              .sort();
            lostReviewPathRef =
              expiredInteractionIds.length === 1
                ? expiredInteractionIds[0]!
                : `interactions:${expiredInteractionIds.join(",")}`;
          }
        }
      } else if (updateReferenceSummaryAfter) {
      const visibleUpdateReferenceSummary = await redactIssueReferenceEdges(req, issue.companyId, updateReferenceSummaryAfter);
        issueResponse = {
          ...issueResponse,
        relatedWork: visibleUpdateReferenceSummary,
        referencedIssueIdentifiers: visibleUpdateReferenceSummary.outbound.map(
            (item) => item.issue.identifier ?? item.issue.id,
          ),
        };
      }

      const commentIsFromAssigneeRun = comment
        ? await commentWasCreatedByAssigneeRun(comment, issue.assigneeAgentId)
        : false;

      const assigneeChanged =
        issue.assigneeAgentId !== existing.assigneeAgentId ||
        issue.assigneeUserId !== existing.assigneeUserId;
      const statusChangedFromBacklog =
        existing.status === "backlog" &&
        issue.status !== "backlog" &&
        req.body.status !== undefined;
      const statusChangedFromClosedToTodo =
        isClosedIssueStatus(existing.status) &&
        issue.status === "todo" &&
        req.body.status !== undefined;
      const userResumedFromReviewToTodo =
        actor.actorType === "user" &&
        existing.status === "in_review" &&
        issue.status === "todo" &&
        req.body.status !== undefined;
      const previousExecutionState = parseIssueExecutionState(
        existing.executionState,
      );
      const nextExecutionState = parseIssueExecutionState(issue.executionState);
      const executionStageWakeup = buildExecutionStageWakeup({
        issueId: issue.id,
        previousState: previousExecutionState,
        nextState: nextExecutionState,
        interruptedRunId,
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
      });

      // Merge all wakeups from this update into one enqueue per agent to avoid duplicate runs.
      void (async () => {
        type WakeupRequest = NonNullable<
          Parameters<typeof heartbeat.wakeup>[1]
        >;
        type DependencyReadinessProvider = {
          getDependencyReadiness?: typeof svc.getDependencyReadiness;
        };
        const dependencyReadinessSvc = svc as DependencyReadinessProvider;
        const wakeups = new Map<
          string,
          { agentId: string; wakeup: WakeupRequest }
        >();
        const addWakeup = (agentId: string, wakeup: WakeupRequest) => {
          const wakeIssueId =
            wakeup.payload &&
            typeof wakeup.payload === "object" &&
            typeof wakeup.payload.issueId === "string"
              ? wakeup.payload.issueId
              : issue.id;
          // Provider turns use the task identifier as their session key. Board
          // messages must resume that same session instead of creating a UUID-keyed fork.
          if (wakeIssueId === issue.id && (issue as { externalConversationState?: unknown }).externalConversationState && issue.identifier) {
            wakeup.contextSnapshot = { ...wakeup.contextSnapshot, taskKey: issue.identifier };
          }
          wakeups.set(`${agentId}:${wakeIssueId}`, { agentId, wakeup });
        };
        const addDependencyResolvedWakeup = async (input: {
          agentId: string;
          dependentIssueId: string;
          resolvedBlockerIssueId: string;
          blockerIssueIds: string[];
          blockedTransitionAt?: Date | string | null;
          source: string;
          mutation: string;
        }) => {
          const idempotencyKey = buildIssueBlockersResolvedWakeStateKey({
            dependentIssueId: input.dependentIssueId,
            blockerIssueIds: input.blockerIssueIds,
            blockedTransitionAt: input.blockedTransitionAt,
          });
          try {
            const existingWake =
              await findExistingIssueBlockersResolvedWakeForReadyState(db, {
                companyId: issue.companyId,
                dependentIssueId: input.dependentIssueId,
                blockerIssueIds: input.blockerIssueIds,
                blockedTransitionAt: input.blockedTransitionAt,
              });
            if (existingWake) return;
          } catch (err) {
            logger.warn(
              { err, issueId: input.dependentIssueId, idempotencyKey },
              "failed to check existing dependency wake before issue update wake",
            );
          }
          addWakeup(input.agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: input.dependentIssueId,
              resolvedBlockerIssueId: input.resolvedBlockerIssueId,
              blockerIssueIds: input.blockerIssueIds,
              mutation: input.mutation,
            },
            idempotencyKey,
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: input.dependentIssueId,
              taskId: input.dependentIssueId,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source: input.source,
              resolvedBlockerIssueId: input.resolvedBlockerIssueId,
              blockerIssueIds: input.blockerIssueIds,
            },
          });
        };

        if (executionStageWakeup && deferWakeForGoal !== true) {
          addWakeup(executionStageWakeup.agentId, executionStageWakeup.wakeup);
        } else if (
          assigneeChanged &&
          issue.assigneeAgentId &&
          issue.status !== "backlog" &&
          // Restoring an assignee on completed work is not a reopen request.
          // Explicit reopen/resume transitions are already reflected in issue.status.
          !isClosedIssueStatus(issue.status) &&
          deferWakeForGoal !== true
        ) {
          addWakeup(issue.assigneeAgentId, {
            source: "assignment",
            triggerDetail: "system",
            reason: "issue_assigned",
            payload: {
              issueId: issue.id,
              ...(comment ? { commentId: comment.id } : {}),
              mutation: "update",
              ...(resumeRequested === true
                ? { resumeIntent: true, followUpRequested: true }
                : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: issue.id,
              ...(comment
                ? {
                    taskId: issue.id,
                    commentId: comment.id,
                    wakeCommentId: comment.id,
                  }
                : {}),
              source: "issue.update",
              ...(resumeRequested === true
                ? { resumeIntent: true, followUpRequested: true }
                : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }

        let assigneeWakeHeld: Promise<boolean> | null = null;
        const assigneeWakeHeldByWorkspace = (assigneeAgentId: string) =>
          (assigneeWakeHeld ??= agentWakeHeldByWorkspace(db, {
            actorType: actor.actorType,
            companyId: issue.companyId,
            issueId: issue.id,
            assigneeAgentId,
          }));

        if (
          !assigneeChanged &&
          (statusChangedFromBacklog ||
            statusChangedFromBlockedToTodo ||
            statusChangedFromClosedToTodo ||
            userResumedFromReviewToTodo) &&
          issue.assigneeAgentId &&
          !(await assigneeWakeHeldByWorkspace(issue.assigneeAgentId))
        ) {
          addWakeup(issue.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_status_changed",
            payload: {
              issueId: issue.id,
              mutation: "update",
              ...(resumeRequested === true
                ? { resumeIntent: true, followUpRequested: true }
                : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: issue.id,
              source: "issue.status_change",
              ...(resumeRequested === true
                ? { resumeIntent: true, followUpRequested: true }
                : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }

        if (commentBody && comment) {
          const assigneeId = issue.assigneeAgentId;
          const actorIsAgent = actor.actorType === "agent";
          const selfComment =
            (actorIsAgent && actor.actorId === assigneeId) ||
            commentIsFromAssigneeRun;
          // Re-derive closed-ness from the post-update issue so a status change
          // like in_progress -> done with a closure comment does not enqueue a
          // stale issue_commented wake for an already-completed issue.
          // A completed prior run may explicitly resume, but the run that still
          // owns this issue is already executing the comment's work.
          const shouldWakeAssigneeForComment =
            shouldWakeAssigneeForIssueComment({
              selfComment,
              resumeRequested: resumeRequested === true,
              commentCreatedByRunId: comment.createdByRunId,
              issueAtCommentStart: existing,
              reopened,
              currentStatus: issue.status,
            });

          if (
            assigneeId &&
            !assigneeChanged &&
            !goalCommentSteered &&
            !claudeCodeBlocksCommentWake &&
            shouldWakeAssigneeForComment &&
            !(await assigneeWakeHeldByWorkspace(assigneeId))
          ) {
            addWakeup(assigneeId, {
              source: "automation",
              triggerDetail: "system",
              reason: reopened
                ? "issue_reopened_via_comment"
                : "issue_commented",
              payload: {
                issueId: id,
                commentId: comment.id,
                mutation: "comment",
                ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
                ...(lostReviewPathRef
                  ? {
                      reviewPathLost: true,
                      reviewPathConsumedRef: lostReviewPathRef,
                      reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
                    }
                  : {}),
              },
              requestedByActorType: actor.actorType,
              requestedByActorId: actor.actorId,
              contextSnapshot: {
                issueId: id,
                taskId: id,
                commentId: comment.id,
                wakeCommentId: comment.id,
                source: reopened ? "issue.comment.reopen" : "issue.comment",
                wakeReason: reopened
                  ? "issue_reopened_via_comment"
                  : "issue_commented",
                ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
                ...(lostReviewPathRef
                  ? {
                      reviewPathLost: true,
                      reviewPathConsumedRef: lostReviewPathRef,
                      reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
                    }
                  : {}),
              },
            });
          }
        }

        const becameDone =
          existing.status !== "done" && issue.status === "done";
        if (becameDone) {
          const dependents = await svc.listWakeableBlockedDependents(issue.id);
          for (const dependent of dependents) {
            await addDependencyResolvedWakeup({
              agentId: dependent.assigneeAgentId,
              dependentIssueId: dependent.id,
              resolvedBlockerIssueId: issue.id,
              blockerIssueIds: dependent.blockerIssueIds,
              blockedTransitionAt: dependent.blockedTransitionAt,
              source: "issue.blockers_resolved",
              mutation: "blocker_done",
            });
          }
        }

        const restoredBlockedReadyDependency = shouldWakeOnRestoredBlockedDependency({
          previousStatus: existing.status,
          nextStatus: issue.status,
          previousAssigneeAgentId: existing.assigneeAgentId ?? null,
          nextAssigneeAgentId: issue.assigneeAgentId ?? null,
          blockerSetEdited: Array.isArray(req.body.blockedByIssueIds),
          actorType: actor.actorType,
          actorAgentId: actor.agentId ?? null,
        });
        if (
          restoredBlockedReadyDependency &&
          typeof dependencyReadinessSvc.getDependencyReadiness === "function"
        ) {
          const readiness = await dependencyReadinessSvc.getDependencyReadiness(
            issue.id,
          );
          const resolvedBlockerIssueId = readiness.blockerIssueIds[0] ?? null;
          if (
            resolvedBlockerIssueId &&
            readiness.isDependencyReady &&
            readiness.blockerIssueIds.length > 0
          ) {
            await addDependencyResolvedWakeup({
              agentId: issue.assigneeAgentId!,
              dependentIssueId: issue.id,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
              blockedTransitionAt: issue.blockedTransitionAt,
              source: "issue.blockers_restored",
              mutation: "blocked_dependency_restored",
            });
          }
        }

        const stopRelay = stopRelayResult.value;
        if (stopRelay) {
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: "system",
            actorId: "issue_stop_relay",
            agentId: null,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.comment_added",
            entityType: "issue",
            entityId: stopRelay.parent.id,
            details: {
              commentId: stopRelay.comment.id,
              source: "child_stop_relay",
              childIssueId: issue.id,
              childIdentifier: issue.identifier,
              childStatus: issue.status,
            },
          });
          if (
            stopRelay.parent.assigneeAgentId &&
            !isClosedIssueStatus(stopRelay.parent.status)
          ) {
            addWakeup(stopRelay.parent.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              payload: {
                issueId: stopRelay.parent.id,
                commentId: stopRelay.comment.id,
                mutation: "comment",
              },
              requestedByActorType: "system",
              requestedByActorId: "issue_stop_relay",
              contextSnapshot: {
                issueId: stopRelay.parent.id,
                taskId: stopRelay.parent.id,
                commentId: stopRelay.comment.id,
                wakeCommentId: stopRelay.comment.id,
                source: "issue.stop_relay",
                wakeReason: "issue_commented",
                childIssueId: issue.id,
                childStatus: issue.status,
              },
            });
          }
        }

        const becameTerminal =
          !["done", "cancelled"].includes(existing.status) &&
          ["done", "cancelled"].includes(issue.status);
        if (becameTerminal) {
          const expiredInteractions = await issueThreadInteractionService(
            db,
          ).expirePendingInteractionsForTerminalIssue(issue, {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          });
          await logExpiredRequestConfirmations({
            issue,
            interactions: expiredInteractions,
            actor,
            source: "issue.status_transition.issue_closed",
          });
          await destroyReusableSandboxLeasesForTerminalIssue(issue);
        }
        if (becameTerminal && issue.parentId) {
          const parent = await svc.getWakeableParentAfterChildCompletion(
            issue.parentId,
          );
          if (parent) {
            addWakeup(parent.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_children_completed",
              payload: {
                issueId: parent.id,
                completedChildIssueId: issue.id,
                childIssueIds: parent.childIssueIds,
                childIssueSummaries: parent.childIssueSummaries,
                onboardingCompletion: parent.onboardingCompletion,
                childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
              },
              requestedByActorType: actor.actorType,
              requestedByActorId: actor.actorId,
              contextSnapshot: {
                issueId: parent.id,
                taskId: parent.id,
                wakeReason: "issue_children_completed",
                source: "issue.children_completed",
                completedChildIssueId: issue.id,
                childIssueIds: parent.childIssueIds,
                childIssueSummaries: parent.childIssueSummaries,
                onboardingCompletion: parent.onboardingCompletion,
                childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
              },
            });
          }
        }

        for (const { agentId, wakeup } of wakeups.values()) {
          heartbeat
            .wakeup(agentId, wakeup)
            .then((wakeRun) => {
              if (wakeup.reason !== ISSUE_BLOCKERS_RESOLVED_WAKE_REASON || !wakeRun) return;
              const payload =
                wakeup.payload && typeof wakeup.payload === "object"
                  ? wakeup.payload
                  : {};
              const dependentIssueId =
                typeof payload.issueId === "string"
                  ? payload.issueId
                  : issue.id;
              return logActivity(db, {
                companyId: issue.companyId,
                actorType: "system",
                actorId: "issue_update",
                agentId,
                runId: wakeRun.id,
                action: "issue.blockers_resolved_wake_emitted",
                entityType: "issue",
                entityId: dependentIssueId,
                details: {
                  source: wakeup.contextSnapshot?.source ?? "issue.update",
                  wakeupRunId: wakeRun.id,
                  ...(actor.runId ? { triggerRunId: actor.runId } : {}),
                  idempotencyKey: wakeup.idempotencyKey ?? null,
                  resolvedBlockerIssueId:
                    typeof payload.resolvedBlockerIssueId === "string"
                      ? payload.resolvedBlockerIssueId
                      : null,
                  blockerIssueIds: Array.isArray(payload.blockerIssueIds)
                    ? payload.blockerIssueIds
                    : [],
                },
              });
            })
            .catch((err) =>
              logger.warn(
                { err, issueId: issue.id, agentId },
                "failed to wake agent on issue update",
              ),
            );
        }
      })();

      await queueTaskWatchdogEvaluation(issue, actor.runId);
      const changes = issueResponse.changes ?? {};
      if (prefersMinimalIssueUpdateResponse(req)) {
        res.setHeader("Preference-Applied", "return=minimal");
        res.json({
          id: issueResponse.id,
          identifier: issueResponse.identifier,
          updatedAt: issueResponse.updatedAt,
          changes,
          comment,
          ...(parentAdjusted ? { parentAdjusted } : {}),
        });
        return;
      }
      const updatedChannelPath = await resolveVisibleChannelPathForIssue(req, issue);
      res.json({
        ...stripIssueClaimTokenHash(issueResponse),
        channelPath: updatedChannelPath,
        changes,
        comment,
        ...(parentAdjusted ? { parentAdjusted } : {}),
      });
    },
  );

  router.delete("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, existing))) return;
    const confirmationInteractionId = await requireDeletionApproval(db, req.actor, {
      companyId: existing.companyId, kind: "task", id: existing.id,
      name: existing.identifier ? `${existing.identifier}: ${existing.title}` : existing.title,
      details: "The task, its messages, documents and files are deleted. You cannot undo a delete; cancelling a task keeps them.",
    });
    const attachments = await svc.listAttachments(id, existing.companyId);

    const issue = await svc.remove(id, req.actor.type === "agent" ? req.actor.agentId : null);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    for (const attachment of attachments) {
      try {
        await storage.deleteObject(attachment.companyId, attachment.objectKey);
        await recordMcpAttachmentCleanup(db, await confirmMcpAttachmentCleanup(db, storage, attachment));
      } catch (err) {
        logger.warn(
          { err, issueId: id, attachmentId: attachment.id },
          "failed to delete attachment object during issue delete",
        );
      }
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.deleted",
      entityType: "issue",
      entityId: issue.id,
      details: { parentId: issue.parentId, ...(confirmationInteractionId ? { confirmationInteractionId } : {}) },
    });

    // The removed child can no longer pass live read authorization. Notify
    // its parent separately; delivery authorizes that parent and exposes no
    // deleted-child identity or content to people who can only read the parent.
    if (issue.parentId) await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.child_deleted",
      entityType: "issue",
      entityId: issue.parentId,
    });

    await queueTaskWatchdogEvaluation(existing, actor.runId);
    res.json(stripIssueClaimTokenHash(issue));
  });

  router.post(
    "/issues/:id/checkout",
    validate(checkoutIssueSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;

      if (issue.projectId) {
        const project = await projectsSvc.getById(issue.projectId);
        if (project?.pausedAt) {
          res.status(409).json({
            error:
              project.pauseReason === "budget"
                ? "Project is paused because its budget hard-stop was reached"
                : "Project is paused",
          });
          return;
        }
      }

      if (
        req.actor.type === "agent" &&
        req.actor.agentId !== req.body.agentId
      ) {
        res.status(403).json({ error: "Agent can only checkout as itself" });
        return;
      }

      if (issue.assigneeAgentId !== req.body.agentId) {
        await assertCanAssignTasks(req, issue.companyId, {
          issueId: issue.id,
          projectId: issue.projectId ?? null,
          parentIssueId: issue.parentId ?? null,
          assigneeAgentId: req.body.agentId,
          assigneeUserId: null,
        });
      }

      const closedExecutionWorkspace =
        await getClosedIssueExecutionWorkspace(issue);

      const checkoutRunId = requireAgentRunId(req, res);
      if (req.actor.type === "agent" && !checkoutRunId) return;
      await assertLowTrustTaskWriteAllowed(db, issue.companyId, issue, req.actor);
      if (req.body.expectedStatuses.includes("blocked") && !(await assertAgentMayLeaveBlocked(req, res, issue, "in_progress"))) return;

      // Reopen the closed isolated workspace only after the run-id gate passes. A
      // rejected checkout must not rebuild and republish the workspace as active.
      let reopenedWorkspace: Pick<ExecutionWorkspace, "id"> | null = null;
      let reopenedGeneration: number | null = null;
      if (closedExecutionWorkspace) {
        const reopenOutcome =
          await reopenClosedIssueExecutionWorkspaceOrRespond(
            req,
            res,
            issue,
            closedExecutionWorkspace,
          );
        if (reopenOutcome === null) {
          return;
        }
        // Install the guard only when this request set the reopen-pending flag. A
        // concurrent request that found the workspace already open must not clear
        // the flag that the actual reopener still owns.
        if (reopenOutcome.outcome === "reopened") {
          reopenedWorkspace = closedExecutionWorkspace;
          reopenedGeneration = reopenOutcome.generation;
        }
      }
      let updated: Awaited<ReturnType<typeof svc.checkout>> | undefined;
      // Clear the reopen-pending flag if the checkout leaves the issue terminal, so
      // the rebuilt worktree does not leak. The guard reads `updated` when the
      // response ends, so it covers a null return and a thrown error. It clears only
      // the fence this request installed, keyed by its generation.
      guardReopenedWorkspaceConsumption({
        req,
        res,
        issue,
        workspace: reopenedWorkspace,
        generation: reopenedGeneration,
        finalIssueStatus: () => updated?.status,
      });
      const actor = getActorInfo(req);
      try {
        updated = actor.actorType === "user"
          ? await svc.checkout(
              id,
              req.body.agentId,
              req.body.expectedStatuses,
              checkoutRunId,
              { actorUserId: actor.actorId },
            )
          : await svc.checkout(
              id,
              req.body.agentId,
              req.body.expectedStatuses,
              checkoutRunId,
            );
      } catch (error) {
        if (isUniqueViolation(error, "issues_open_routine_execution_uq")) {
          res.status(409).json({
            error: "Another execution for this routine is already in progress",
          });
          return;
        }
        throw error;
      }
      if (updated?.harnessKind === "skill_test") {
        await companySkillsSvc.markTestRunRunning(
          updated.companyId,
          updated.id,
        );
      }

      const checkoutResponsibleUserChange =
        updated?.checkoutChanges?.responsibleUserId ?? null;
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issue.id,
        details: {
          agentId: req.body.agentId,
          status: updated?.status,
          ...(checkoutResponsibleUserChange
            ? {
                responsibleUserId: checkoutResponsibleUserChange.to,
                changes: {
                  responsibleUserId: checkoutResponsibleUserChange,
                },
              }
            : {}),
          _previous: {
            status: issue.status,
            ...(checkoutResponsibleUserChange
              ? { responsibleUserId: checkoutResponsibleUserChange.from }
              : {}),
          },
        },
      });

      if (
        shouldWakeAssigneeOnCheckout({
          actorType: req.actor.type,
          actorAgentId:
            req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
          checkoutAgentId: req.body.agentId,
          checkoutRunId,
        })
      ) {
        void heartbeat
          .wakeup(req.body.agentId, {
            source: "assignment",
            triggerDetail: "system",
            reason: "issue_checked_out",
            payload: { issueId: issue.id, mutation: "checkout" },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: { issueId: issue.id, source: "issue.checkout" },
          })
          .catch((err) =>
            logger.warn(
              { err, issueId: issue.id },
              "failed to wake assignee on issue checkout",
            ),
          );
      }

      const checkoutResponse = updated
        ? (() => {
            const { checkoutChanges: _checkoutChanges, ...issueResponse } = updated;
            return stripIssueClaimTokenHash(issueResponse);
          })()
        : updated;
      res.json(checkoutResponse);
    },
  );

  router.post("/issues/:id/release", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, existing))) return;
    const actorRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !actorRunId) return;

    const released = await svc.release(
      id,
      req.actor.type === "agent" ? req.actor.agentId : undefined,
      actorRunId,
    );
    if (!released) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: released.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.released",
      entityType: "issue",
      entityId: released.id,
      details: { status: released.status, _previous: { status: existing.status } },
    });

    res.json(stripIssueClaimTokenHash(released));
  });

  router.post("/issues/:id/admin/force-release", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) {
      throw forbidden("User context required");
    }

    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;

    const clearAssignee = req.query.clearAssignee === "true";
    const result = await svc.adminForceRelease(id, { clearAssignee });
    if (!result) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: result.issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.admin_force_release",
      entityType: "issue",
      entityId: result.issue.id,
      details: {
        issueId: result.issue.id,
        actorUserId: req.actor.userId,
        prevCheckoutRunId: result.previous.checkoutRunId,
        prevExecutionRunId: result.previous.executionRunId,
        clearAssignee,
      },
    });

    res.json({ ...result, issue: stripIssueClaimTokenHash(result.issue) });
  });

  /** `GET /issues/:id/recent-comments`, shared with the chat bootstrap. */
  async function readRecentComments(
    issue: {
      id: string;
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
      description?: string | null;
      conversationAgentId?: string | null;
    },
    req?: Request,
  ) {
    const window = await svc.listRecentCommentWindow(issue);
    const hasSwarmCandidate = window.comments.some((comment) => Boolean(comment.authorUserId && !comment.authorAgentId));
    // Keep secret redaction lookup after the comment window read so a secret
    // registered before a newly written comment is always seen and masked.
    const [withReactions, referencedAttachments, swarmMarkers, redactForIssue] = await Promise.all([
      withCommentReactions(db, issue.companyId, window.comments),
      loadReferencedAttachmentsForRequest(req, issue.companyId, window.comments, new Set([issue.id])),
      hasSwarmCandidate
        ? loadAntigravitySwarmCommentMarkers(db, issue.companyId, issue.id)
        : Promise.resolve(new Set<string>() as ReadonlySet<string>),
      runRedactions.prepareRedactorForIssues(
        issue.companyId,
        window.comments.length > 0 ? [issue.id] : [],
      ),
    ]);
    const withAttachments = referencedAttachments.size > 0
      ? withReactions.map((comment) => {
          const entries = referencedAttachments.get(comment.id);
          return entries ? { ...comment, referencedAttachments: entries } : comment;
        })
      : withReactions;
    const comments = applyAntigravitySwarmMarkers(withAttachments, swarmMarkers);
    const payload = window.conversation
      ? {
          comments,
          latestCommentId: window.latestCommentId,
          oldestCommentId: window.oldestCommentId,
          hasMore: window.hasMore,
        }
      : {
          comments,
          latestCommentId: window.latestCommentId,
          hasMore: window.hasMore,
        };
    return redactForIssue(issue.id, payload);
  }

  router.get("/issues/:id/recent-comments", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueById(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await readRecentComments(issue, req));
  });

  router.get("/issues/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const afterCommentId =
      typeof req.query.after === "string" && req.query.after.trim().length > 0
        ? req.query.after.trim()
        : typeof req.query.afterCommentId === "string" &&
            req.query.afterCommentId.trim().length > 0
          ? req.query.afterCommentId.trim()
          : null;
    const order =
      typeof req.query.order === "string" &&
      req.query.order.trim().toLowerCase() === "asc"
        ? "asc"
        : "desc";
    const limitRaw =
      typeof req.query.limit === "string" && req.query.limit.trim().length > 0
        ? Number(req.query.limit)
        : null;
    const limit =
      limitRaw && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), MAX_ISSUE_COMMENT_LIMIT)
        : null;
    const [comments, swarmMarkers] = await Promise.all([
      svc.listComments(issue.id, {
        companyId: issue.companyId,
        afterCommentId,
        order,
        limit,
      }),
      loadAntigravitySwarmCommentMarkers(db, issue.companyId, issue.id),
    ]);
    const [withReactions, referencedAttachments] = await Promise.all([
      withCommentReactions(db, issue.companyId, comments),
      loadReferencedAttachmentsForRequest(req, issue.companyId, comments, new Set([issue.id])),
    ]);
    const enrichedComments = referencedAttachments.size > 0
      ? withReactions.map((comment) => {
          const entries = referencedAttachments.get(comment.id);
          return entries ? { ...comment, referencedAttachments: entries } : comment;
        })
      : withReactions;
    res.json(
      await runRedactions.redactForIssue(
        issue.companyId,
        issue.id,
        applyAntigravitySwarmMarkers(enrichedComments, swarmMarkers),
      ),
    );
  });

  /** Maps a wake-queue queued-comment mutation error onto the same HTTP error the route threw before this mutation moved into the module. */
  function throwForQueuedCommentMutationError(error: unknown): never {
    if (error instanceof QueuedCommentMutationError) {
      if (error.code === "queued_comment_issue_not_found") throw notFound(error.message);
      throw conflict(error.message, { code: error.code });
    }
    if (error instanceof QueuedCommentMutationForbiddenError) {
      throw forbidden(error.message);
    }
    if (error instanceof NativeSessionSteeringError) {
      throw conflict(error.message, { code: error.code, retryable: true });
    }
    throw error;
  }

  /** Builds the four-field issue context every queued-comment queue mutation call site passes, from the route's already-loaded issue. */
  function buildQueuedCommentIssueContext(issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    executionRunId: string | null | undefined;
  }): QueuedCommentIssueContext {
    return {
      id: issue.id,
      companyId: issue.companyId,
      assigneeAgentId: issue.assigneeAgentId,
      executionRunId: issue.executionRunId ?? null,
    };
  }

  /** Runs a queued-comment queue mutation and maps its error onto the route's HTTP error, so each call site is a `const`. */
  async function runQueuedCommentMutation<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throwForQueuedCommentMutationError(error);
    }
  }

  router.get("/issues/:id/queued-comments", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getQueuedCommentsIssueContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const actor = getActorInfo(req);
    let [queue, held] = await Promise.all([
      queuedCommentQueue.readBoardQueue({
        executor: db,
        issue,
        resolveActiveRun: () => resolveActiveIssueRun(issue, { queueStateOnly: true }),
        actor,
      }),
      // A chat message held by the agent's daily limit has no wake receipt yet:
      // show it as saved and waiting, with the reason, instead of as sent.
      issue.conversationAgentId ? heldConversationComments(db, issue) : Promise.resolve(null),
    ]);
    if (held && (queue.state !== null || queue.entries.length > 0)) {
      // Earlier queued work keeps its controls; held messages join it read-only.
      const queuedIds = new Set(queue.entries.map(entry => entry.comment.id));
      const extra = held.comments.filter(comment => !queuedIds.has(comment.id));
      const snapshot = buildQueuedCommentQueueSnapshot({
        issueId: issue.id, queueId: null, state: "deferred", activeRunId: null,
        protocol: queue.protocol, steeringDisposition: "unsupported", comments: extra,
        actorType: actor.actorType, actorId: actor.actorId,
      });
      queue = { ...queue, executionWait: queue.executionWait ?? { reason: held.hold.reason, message: held.hold.message },
        entries: [...queue.entries, ...snapshot.entries.map((entry, index) => ({
          ...entry, position: queue.entries.length + index, canEdit: false, canDiscard: false }))] };
    } else if (held) {
      const snapshot = buildQueuedCommentQueueSnapshot({
        issueId: issue.id, queueId: null, state: "deferred", activeRunId: null,
        protocol: queue.protocol, steeringDisposition: "unsupported", comments: held.comments,
        executionWait: { reason: held.hold.reason, message: held.hold.message },
        actorType: actor.actorType, actorId: actor.actorId,
      });
      // The outbox owns delivery; there is no queue to edit, send or discard.
      queue = { ...snapshot, entries: snapshot.entries.map(entry => ({ ...entry, canEdit: false, canDiscard: false })) };
    }
    res.json(
      queue.entries.length === 0 && !queue.executionWait
        ? queue
        : await runRedactions.redactForIssue(issue.companyId, issue.id, queue),
    );
  });

  router.patch(
    "/issues/:id/queued-comments/:commentId",
    validate(editQueuedCommentSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = requireQueuedCommentIdParam(req);
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const actor = getActorInfo(req);
      const { queue, activityPublication } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.editQueuedComment({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          commentId,
          queueId: req.body.queueId,
          revision: req.body.revision,
          body: req.body.body,
          now: new Date(),
        }),
      );
      publishActivity(activityPublication as ActivityPublication);
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.put(
    "/issues/:id/queued-comments/order",
    validate(reorderQueuedCommentsSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const actor = getActorInfo(req);
      const { queue, activityPublication } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.reorderQueuedComments({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          queueId: req.body.queueId,
          revision: req.body.revision,
          orderedCommentIds: req.body.orderedCommentIds as string[],
          now: new Date(),
        }),
      );
      publishActivity(activityPublication as ActivityPublication);
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.post(
    "/issues/:id/queued-comments/interrupt",
    validate(queuedCommentInterruptTargetSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      const decision = await decideIssueAccess(req, issue, "issue:comment");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      if (issue.conversationAgentId) {
        if (req.actor.userId !== issue.conversationUserId) {
          throw forbidden("Only the conversation owner can interrupt a chat to send queued messages");
        }
      }
      const actor = getActorInfo(req);
      const interruptPlan = await runQueuedCommentMutation(() => db.transaction(async (tx): Promise<{ firstTurnRunId: string } | { runToInterrupt: string | null }> => {
        const locked = await queuedCommentQueue.lockBoardQueue({
          tx, issue, actor, queueId: req.body.queueId, targetRunId: req.body.targetRunId ?? undefined,
          allowStoppedTarget: true,
        });
        requireQueuedCommentMutationTarget(locked.queue, req.body.queueId, req.body.revision);
        // Explicit Interrupt is also the fallback when a native turn cannot
        // accept steering. Cancellation and ordinary admission still own Stop
        // confirmation, cleanup, and delivery; this click only records intent.
        if (locked.state !== "deferred" ||
            !locked.queue.entries.length ||
            (locked.activeRun && locked.activeRun.agentId !== locked.wake.agentId)) {
          throw conflict("This queue does not support interruption");
        }
        if (locked.activeRun?.status === "running" && locked.activeRun.id !== req.body.targetRunId) {
          throw conflict("The queued message targets a stale run", { code: "queued_comment_stale_target" });
        }
        // A run that has not started its first provider turn takes these
        // messages into that turn. Stopping it would only discard its setup.
        if (locked.activeRun && !issue.conversationAgentId && issue.executionRunId === locked.activeRun.id &&
            deferredWakeJoinsFirstTurn(locked.wake, locked.activeRun) &&
            await firstTurnTakesAllQueuedComments(tx, { companyId: issue.companyId, issueId: issue.id,
              responsibleUserId: locked.activeRun.responsibleUserId,
              commentIds: queuedCommentIdsFromWakePayload(locked.wake.payload) }) &&
            await runAcceptsFirstTurnQueuedInput(tx, locked.activeRun)) {
          return { firstTurnRunId: locked.activeRun.id };
        }
        // The click is durable fresh user intent, including when the message
        // predates a failed run's stop. Keep its content and original attribution.
        await notifyDeferredExecutionWork(tx, { companyId: issue.companyId, requestId: locked.wake.id });
        await tx.update(agentWakeupRequests).set({
          payload: { ...readObject(locked.wake.payload), queuedCommentInterrupt: {
            actorId: actor.actorId, requestedAt: new Date().toISOString(),
            ...(locked.queue.protocol === "paperclip_runner_v1" && locked.activeRun?.status === "running"
              ? { targetRunId: locked.activeRun.id } : {}),
          } },
          updatedAt: new Date(),
        }).where(eq(agentWakeupRequests.id, locked.wake.id));
        return { runToInterrupt: locked.activeRun?.status === "running" ? locked.activeRun.id : null };
      }));
      const firstTurnRunId = "firstTurnRunId" in interruptPlan ? interruptPlan.firstTurnRunId : null;
      const runToInterrupt = "runToInterrupt" in interruptPlan ? interruptPlan.runToInterrupt : null;
      // Never hold the issue lock while joining the adapter. Queue edits and
      // discards stay authoritative until the dispatcher claims the successor.
      const options = operatorInterruptCancelOptions({ issueId: issue.id, actor });
      if (runToInterrupt) await heartbeat.cancelRun(runToInterrupt, "Interrupted to send queued messages", {
        ...options,
        suppressImmediateRecovery: true,
        resultJson: { ...options.resultJson, queuedCommentInterruptQueueId: req.body.queueId },
      });
      if (!firstTurnRunId) await heartbeat.resumeQueuedCommentInterrupt(issue.companyId, req.body.queueId, { retryCleanup: true });
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        agentId: actor.agentId, runId: actor.runId, agentApiKeyId: actor.agentApiKeyId,
        action: "issue.queued_comments_interrupted", entityType: "issue", entityId: issue.id,
        details: { queueId: req.body.queueId, targetRunId: req.body.targetRunId,
          ...(firstTurnRunId ? { deliveredWithFirstTurnOfRunId: firstTurnRunId } : {}) },
      });
      const currentIssue = await svc.getById(issue.id);
      const queue = await queuedCommentQueue.readBoardQueue({
        executor: db, issue: currentIssue ?? issue,
        activeRun: await resolveActiveIssueRun(currentIssue ?? issue), actor,
      });
      if (firstTurnRunId && queue.state === "deferred" && queue.entries.length > 0) {
        queue.executionWait = { reason: "first_turn_pending",
          message: "The agent is still starting. These messages will be included in its first turn." };
      }
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.post(
    "/issues/:id/queued-comments/:commentId/steer",
    validate(queuedCommentSteeringTargetSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = requireQueuedCommentIdParam(req);
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (issue.conversationAgentId && issue.conversationUserId !== req.actor.userId) {
        throw forbidden("Only the conversation owner can send messages");
      }
      const decision = await decideIssueAccess(req, issue, "issue:comment");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      const actor = getActorInfo(req);
      const { queue, turnId, duplicate } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.steerQueuedComment({
          issue, actor, commentId, queueId: req.body.queueId, revision: req.body.revision, targetRunId: req.body.targetRunId,
        }),
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.queued_comment_steered",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId,
          targetRunId: req.body.targetRunId,
          turnId,
          duplicate,
        },
      });
      res.json(
        await runRedactions.redactForIssue(issue.companyId, issue.id, queue),
      );
    },
  );

  router.delete(
    "/issues/:id/queued-comments/:commentId",
    validate(queuedCommentMutationTargetSchema),
    async (req, res) => {
      if (req.actor.type === "agent") {
        // Agents never use this board route. Check visibility first so a denial
        // never confirms a task the agent cannot read.
        const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
        if (!issue) return;
        if (!(await assertIssueReadAllowed(req, res, issue))) return;
        const comment = await svc.getComment(req.params.commentId as string);
        if (!comment || comment.issueId !== issue.id) {
          res.status(404).json({ error: "Comment not found" });
          return;
        }
        if (comment.authorAgentId && comment.authorAgentId === req.actor.agentId) {
          throw forbidden(
            "Agents discard their own queued comments with "
              + `DELETE /api/issues/${issue.id}/comments/${comment.id}?mode=cancel, not this user route.`,
          );
        }
        throw forbidden(queuedCommentDiscardDenial(issue, comment));
      }
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = requireQueuedCommentIdParam(req);
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const result = await runQueuedCommentMutation(() =>
        queuedCommentQueue.discardQueuedComment({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          commentId,
          queueId: req.body.queueId,
          revision: req.body.revision,
          now: new Date(),
          logActivity: true,
        }),
      );
      publishActivity(result.activityPublication as ActivityPublication);
      // Telemetry is best-effort background work; it must not delay the
      // response with a slow lookup, so fire it and do not await it.
      if (result.cancelledRun) {
        void emitAgentTaskRunById(db, { runId: result.cancelledRun.id, companyId: issue.companyId });
      }
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, result.queue));
    },
  );

  const getConversationIssue = (req: Request, id: string) => {
    const receiptsSvc = conversationDecisionReceiptsService(db);
    if (typeof receiptsSvc.getConversationAccessContext !== "function") {
      return getIssueById(req, id);
    }
    return req.method === "GET"
      ? memoizeConversationAccessContext(req, id, () => receiptsSvc.getConversationAccessContext(id))
      : receiptsSvc.getConversationAccessContext(id);
  };

  router.get("/issues/:id/chat-handoffs", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) throw notFound("Conversation not found");
    const query = z.object({
      cursor: z.string().max(1000).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) throw badRequest("Invalid chat handoff filters");
    res.json(await conversationDecisionReceiptsService(db).listCreatedTasks(issue.companyId, issue.id, {
      ...query.data, actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/pending-questions", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) {
      throw notFound("Conversation not found");
    }
    if (!z.object({}).strict().safeParse(req.query).success) throw badRequest("Invalid pending question filters");
    res.json(await conversationDecisionReceiptsService(db).listPendingQuestions(issue.companyId, issue.id, {
      actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/decision-receipts", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) {
      throw notFound("Conversation not found");
    }
    const query = z.object({
      cursor: z.string().max(1000).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) throw badRequest("Invalid decision receipt filters");
    res.json(await conversationDecisionReceiptsService(db).list(issue.companyId, issue.id, {
      ...query.data, actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/interactions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const interactions =
      await issueThreadInteractionService(db).listForIssue(issue.id, issue);
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.runId) {
      await recordDeclinedInteractionRead(db, { companyId: issue.companyId, agentId: req.actor.agentId, runId: req.actor.runId,
        issue, interactions: interactions as Parameters<typeof recordDeclinedInteractionRead>[1]["interactions"] })
        .catch(error => logger.warn({ err: error, runId: req.actor.runId }, "could not record the declined actions a run read"));
    }
    if (isCloudSupportSession(req.actor)) {
      res.json((await withoutGoogleReviewsForSupportSession(req, issue.companyId, interactions)).map(presentReviewQuestion));
      return;
    }
    res.json(req.actor.type === "agent" ? interactions : interactions.map(presentReviewQuestion));
  });

  router.post(
    "/issues/:id/interactions",
    validate(createIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type === "agent") {
        if (
          !(await assertAgentIssueMutationAllowed(req, res, issue, {
            allowVisibleIssueWrite: true,
          }))
        )
          return;
        const isLowTrustAllowedHumanInteraction =
          (req.body.kind === "suggest_tasks" ||
            req.body.kind === "ask_user_questions" ||
            req.body.kind === "request_confirmation" ||
            req.body.kind === "request_checkbox_confirmation" ||
            req.body.kind === "request_item_verdicts" ||
            req.body.kind === "request_decision_view") &&
          !req.body.addresseeAgentId;
        if (
          !isLowTrustAllowedHumanInteraction &&
          (await assertLowTrustControlPlaneDenied(
            req,
            res,
            issue.companyId,
            issue,
          ))
        )
          return;
      } else {
        assertBoard(req);
      }

      const actor = getActorInfo(req);
      const agentSourceRunId =
        req.actor.type === "agent" ? requireAgentRunId(req, res) : null;
      if (req.actor.type === "agent" && !agentSourceRunId) return;
      if (
        req.body.kind === "request_confirmation" &&
        req.body.addresseeAgentId &&
        req.body.payload?.toolAction !== undefined
      ) {
        throw badRequest(
          "Tool-action confirmations cannot be addressed to agents",
        );
      }
      if (
        req.body.kind === "request_confirmation" &&
        req.body.payload?.toolAction !== undefined
      ) {
        throw unprocessable(
          "payload.toolAction is server-owned metadata and cannot be supplied when creating an interaction",
        );
      }
      if (
        req.body.kind === "request_confirmation" &&
        req.body.payload?.secretProposal !== undefined
      ) {
        throw unprocessable(
          "payload.secretProposal is server-owned metadata and cannot be supplied when creating an interaction",
        );
      }

      // Plan-document confirmation targets are validated authoritatively inside
      // issueThreadInteractionService.create, which re-reads the plan document's
      // latest revision and rejects a stale/missing target under the same insert
      // transaction (see assertRequestConfirmationTargetIsCurrent). We deliberately
      // do not pre-check the revision here: a separate route-level read would be
      // non-atomic with the insert and only duplicate the service gate.
      const interaction = await issueThreadInteractionService(db).create(
        issue,
        {
          ...req.body,
          sourceRunId:
            req.actor.type === "agent"
              ? agentSourceRunId
              : (req.body.sourceRunId ?? null),
        },
        {
          authorizationActor: req.actor,
          identityContextId: req.actor.identityContextId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          continuationPolicy: interaction.continuationPolicy,
          addresseeAgentId: interaction.addresseeAgentId ?? null,
          addresseeUserId: interaction.addresseeUserId ?? null,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
        },
      });

      if (
        interaction.addresseeAgentId &&
        issueThreadInteractionAttentionAgentAllowed({
          agentId: interaction.addresseeAgentId,
          interaction,
          governedAction:
            interaction.kind === "request_confirmation" &&
            typeof interaction.payload === "object" &&
            interaction.payload !== null &&
            "toolAction" in interaction.payload &&
            interaction.payload.toolAction !== undefined,
        })
      ) {
        void heartbeat
          .wakeup(interaction.addresseeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "interaction_pending",
            payload: {
              issueId: issue.id,
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              sourceCommentId: interaction.sourceCommentId ?? null,
              sourceRunId: interaction.sourceRunId ?? null,
              mutation: "interaction",
            },
            idempotencyKey: `interaction-pending:${interaction.id}`,
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: issue.id,
              taskId: issue.id,
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              sourceCommentId: interaction.sourceCommentId ?? null,
              sourceRunId: interaction.sourceRunId ?? null,
              wakeReason: "interaction_pending",
              source: "issue.interaction.created",
            },
          })
          .catch((err) =>
            logger.warn(
              {
                err,
                issueId: issue.id,
                interactionId: interaction.id,
                agentId: interaction.addresseeAgentId,
              },
              "failed to wake addressee on issue interaction creation",
            ),
          );
      }

      res.status(201).json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/resolve-from-comment",
    validate(resolveConfirmationFromCommentSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      if (req.actor.type !== "agent") throw forbidden("Conversational resolution requires the responding agent run");
      const [replyComment] = await db.select({ authorUserId: issueComments.authorUserId }).from(issueComments).where(and(
        eq(issueComments.id, req.body.commentId), eq(issueComments.companyId, issue.companyId),
        eq(issueComments.issueId, issue.id), eq(issueComments.authorType, "user"),
      ));
      const authorization = await getIssueThreadInteractionResolutionAuthorization(
        req, res, issue, req.params.interactionId as string, replyComment?.authorUserId ?? null,
      );
      if (!authorization) return;
      const actor = getActorInfo(req);
      const result = await resolveConfirmationFromComment(db, {
        companyId: issue.companyId, issueId: issue.id,
        interactionId: req.params.interactionId as string,
        input: req.body,
        actor: { agentId: actor.agentId!, runId: actor.runId!, source: actor.actorSource,
          resolverPolicyRestriction: authorization.resolutionAuthorization.resolverPolicyRestriction },
      });
      // The authenticated responding run already owns this turn. Do not enqueue
      // another self-wake or restart its session after it records the answer.
      res.json(result);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/accept",
    validate(acceptIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, current, resolutionAuthorization } =
        authorizedResolution;
      if (current.kind === "connection_intent") {
        throw unprocessable(
          "Connection intents must be resolved through the connection intent endpoints",
        );
      }
      const suggestedTaskEffectsAuthorized =
        current.kind === "suggest_tasks"
          ? await assertSuggestedTaskEffectsAllowed(
              req,
              res,
              issue,
              current,
              req.body.selectedClientKeys,
            )
          : true;
      if (!suggestedTaskEffectsAuthorized) return;

      const actor = getActorInfo(req);
      if (
        current.kind === "request_confirmation" &&
        current.payload.toolAction
      ) {
        if (!opts.approveToolActionRequest)
          throw unprocessable("Tool review resolution is unavailable");
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        await opts.approveToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: current.id,
          actionRequestId: current.payload.toolAction.actionRequestId,
          rememberAction: req.body.rememberAction === true,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(isCloudSupportSession(req.actor) ? { supportSession: true } : {}),
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        res.json(await interactionSvc.getById(current.id));
        return;
      }
      if (req.body.rememberAction)
        throw unprocessable(
          "Remembered permission is only supported for tool reviews",
        );
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const { interaction, createdIssues, continuationIssue } =
        await interactionSvc.acceptInteraction(issue, interactionId, req.body, {
          authorizationActor: req.actor,
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
          suggestedTaskEffectsAuthorized,
        });
      const toolAction =
        interaction.payload && typeof interaction.payload === "object"
          ? (
              interaction.payload as {
                toolAction?: { actionRequestId?: unknown };
              }
            ).toolAction
          : null;
      const secretProposal =
        interaction.payload && typeof interaction.payload === "object"
          ? (
              interaction.payload as {
                secretProposal?: { proposalId?: unknown; configPath?: unknown };
              }
            ).secretProposal
          : null;
      let continuationInteraction = interaction;
      if (
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        typeof toolAction?.actionRequestId === "string" &&
        opts.approveToolActionRequest
      ) {
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        const approvalResult = await opts.approveToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: interaction.id,
          actionRequestId: toolAction.actionRequestId,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(isCloudSupportSession(req.actor) ? { supportSession: true } : {}),
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        const approval = readObject(approvalResult);
        const executionStatus = readToolActionExecutionStatus(approval.status);
        if (executionStatus) {
          const currentResult = readObject(interaction.result);
          continuationInteraction = {
            ...interaction,
            result: {
              ...currentResult,
              toolAction: {
                version: 1,
                status: executionStatus,
                errorMessage: readNonEmptyString(approval.error),
                resultSummary: readNonEmptyString(approval.resultSummary),
                updatedAt: new Date().toISOString(),
              },
            } as typeof interaction.result,
          };
        }
      }
      if (
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        typeof secretProposal?.proposalId === "string"
      ) {
        const resolvedByUserId =
          actor.actorType === "user" ? actor.actorId : "board";
        try {
          if (opts.approveSecretProposal) {
            await opts.approveSecretProposal({
              companyId: issue.companyId,
              issueId: issue.id,
              interactionId: interaction.id,
              proposalId: secretProposal.proposalId,
              actor: {
                agentId: actor.agentId,
                userId: actor.actorType === "user" ? actor.actorId : null,
              },
            });
          } else {
            const proposal = await secretProposals.getById(
              issue.companyId,
              secretProposal.proposalId,
            );
            if (
              !proposal ||
              proposal.kind !== "binding" ||
              proposal.originIssueId !== issue.id ||
              proposal.interactionId !== interaction.id
            ) {
              throw notFound("Secret proposal not found");
            }
            await secretProposals.approve(issue.companyId, proposal.id, {
              resolvedByUserId,
              assertCanResolve: (lockedProposal, txDb) =>
                assertCanResolveProposal({
                  db: txDb,
                  actor: req.actor,
                  companyId: issue.companyId,
                  proposal: lockedProposal,
                }),
            });
          }
          continuationInteraction =
            await interactionSvc.recordSecretProposalExecutionResult(
              issue,
              interaction.id,
              secretProposal.proposalId,
              { status: "executed" },
            );
        } catch (error) {
          const errorCode = secretProposalExecutionErrorCode(error);
          continuationInteraction =
            await interactionSvc.recordSecretProposalExecutionResult(
              issue,
              interaction.id,
              secretProposal.proposalId,
              { status: "failed", errorCode },
            );
          const recordedResult = readObject(continuationInteraction.result);
          const recordedSecretProposal = readObject(
            recordedResult.secretProposal,
          );
          if (recordedSecretProposal.status !== "executed") {
            const configPath =
              typeof secretProposal.configPath === "string"
                ? secretProposal.configPath
                : "unknown";
            try {
              await svc.addComment(
                issue.id,
                `Secret binding execution failed\n\n- Config path: \`${configPath}\`\n- Error code: \`${errorCode}\`\n- Binding created: **no**`,
                { userId: resolvedByUserId },
              );
            } catch (commentError) {
              logger.warn(
                {
                  err: commentError,
                  issueId: issue.id,
                  interactionId: interaction.id,
                  errorCode,
                },
                "failed to post secret proposal execution failure comment",
              );
            }
          }
        }
      }
      const continuationWakeIssue = continuationIssue ?? issue;

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          interaction.status === "expired"
            ? "issue.thread_interaction_expired"
            : "issue.thread_interaction_accepted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          createdTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.createdTasks?.length ?? 0)
              : 0,
          skippedTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.skippedClientKeys?.length ?? 0)
              : 0,
          // The receipt uses the history verb: an accepted card reads
          // "Approved by @x", an answered one "Answered by @x" (PAP-767).
          ...(interaction.status === "expired" ? {} : attentionHandledDetails(handledFor, interaction.status === "answered" ? "answered" : "approved")),
        },
      });

      if (continuationIssue) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            status: continuationIssue.status,
            ...(continuationIssue.workMode
              ? { workMode: continuationIssue.workMode }
              : {}),
            assigneeAgentId: continuationIssue.assigneeAgentId ?? null,
            assigneeUserId: continuationIssue.assigneeUserId ?? null,
            source: "request_confirmation_accept",
            interactionId: interaction.id,
            _previous: {
              status: issue.status,
              workMode: issue.workMode,
              assigneeAgentId: issue.assigneeAgentId ?? null,
              assigneeUserId: issue.assigneeUserId ?? null,
            },
          },
        });
      }

      for (const createdIssue of createdIssues) {
        const heldByTrialGate = isCloudTrialWorkGateExecutableStatus(createdIssue.status)
          ? (
              await getDefaultCloudTrialInferenceController().holdIssueForWorkGate(
                db,
                issue.companyId,
                {
                  id: createdIssue.id,
                  identifier: null,
                  title: "Suggested task",
                  assigneeAgentId: createdIssue.assigneeAgentId ?? null,
                },
              )
            ).held
          : false;
        if (heldByTrialGate) continue;
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue: createdIssue,
          reason: "issue_assigned",
          mutation: "interaction_accept",
          contextSource: "issue.interaction.accept",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }

      const acceptedPlanTarget =
        interaction.kind === "request_confirmation"
          ? readAcceptedPlanConfirmationTarget(interaction.payload, issue.id)
          : null;
      const acceptedPlanConfirmation =
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        acceptedPlanTarget?.issueId === issue.id &&
        acceptedPlanTarget.key === "plan";
      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue: { ...continuationWakeIssue, companyId: issue.companyId },
        interaction: continuationInteraction,
        actor,
        source: "issue.interaction.accept",
        forceFreshSession: acceptedPlanConfirmation,
        workspaceRefreshReason: acceptedPlanConfirmation
          ? "accepted_plan_confirmation"
          : null,
      });

      res.json(continuationInteraction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/reject",
    validate(rejectIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, current, resolutionAuthorization } =
        authorizedResolution;
      if (current.kind === "connection_intent") {
        throw unprocessable(
          "Connection intents must be resolved through the connection intent endpoints",
        );
      }

      const actor = getActorInfo(req);
      if (
        current.kind === "request_confirmation" &&
        current.payload.toolAction
      ) {
        if (!opts.declineToolActionRequest)
          throw unprocessable("Tool review resolution is unavailable");
        if ((await withoutGoogleReviewsForSupportSession(req, issue.companyId, [current])).length === 0) {
          throw supportSessionGoogleDataRestricted();
        }
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        await opts.declineToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: current.id,
          actionRequestId: current.payload.toolAction.actionRequestId,
          reason: req.body.reason,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        res.json(await interactionSvc.getById(current.id));
        return;
      }
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.rejectInteraction(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          interaction.status === "expired"
            ? "issue.thread_interaction_expired"
            : "issue.thread_interaction_rejected",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          rejectionReason:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.rejectionReason ?? null)
              : interaction.kind === "request_confirmation" ||
                  interaction.kind === "request_checkbox_confirmation"
                ? (interaction.result?.reason ?? null)
                : null,
          // Reject and Revise… both record "Changes requested" (PAP-767).
          ...(interaction.status === "expired" ? {} : attentionHandledDetails(handledFor, "changes_requested")),
        },
      });

      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.reject",
      });

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/respond",
    validate(respondIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, current, resolutionAuthorization } =
        authorizedResolution;

      const actor = getActorInfo(req);
      if (current.kind === "ask_user_questions") {
        await validateNativeQuestionResponseInput(current, req.body);
      }
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.answerQuestions(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_answered",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          answeredQuestionCount:
            interaction.kind === "ask_user_questions"
              ? (interaction.result?.answers?.length ?? 0)
              : 0,
          ...(interaction.status === "answered" ? attentionHandledDetails(handledFor, "answered") : {}),
        },
      });

      await questionResponseDeliveries.deliver(interaction.id).catch((err) => {
        logger.warn(
          {
            err,
            companyId: issue.companyId,
            issueId: issue.id,
            interactionId: interaction.id,
          },
          "synchronous question response delivery failed; durable outbox will retry",
        );
      });

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/verdicts",
    validate(submitIssueThreadInteractionVerdictsSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, resolutionAuthorization } = authorizedResolution;

      const actor = getActorInfo(req);
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const { interaction, newlyResolvedItemIds } =
        await interactionSvc.submitItemVerdicts(
          issue,
          interactionId,
          req.body,
          {
            agentId: actor.agentId,
            runId: actor.runId,
            source: actor.actorSource,
            userId: actor.actorType === "user" ? actor.actorId : null,
            resolverPolicyRestriction:
              resolutionAuthorization.resolverPolicyRestriction,
          },
        );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          interaction.status === "expired"
            ? "issue.thread_interaction_expired"
            : "issue.thread_interaction_item_verdicts_submitted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          submittedVerdictCount: Array.isArray(req.body?.verdicts)
            ? req.body.verdicts.length
            : 0,
          newlyResolvedItemCount: newlyResolvedItemIds.length,
          newlyResolvedItemIds,
          complete:
            interaction.kind === "request_item_verdicts"
              ? (interaction.result?.complete ?? false)
              : false,
          // Only the verdict that completes the review closes the card.
          ...(interaction.status === "answered" ? attentionHandledDetails(handledFor, "answered") : {}),
        },
      });

      if (newlyResolvedItemIds.length > 0) {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.verdicts",
          newlyResolvedItemIds,
          idempotencyKey: buildRequestItemVerdictsWakeIdempotencyKey({
            issueId: issue.id,
            interactionId: interaction.id,
          }),
        });
      }

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/decision",
    validate(submitIssueThreadInteractionDecisionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, resolutionAuthorization } = authorizedResolution;

      const actor = getActorInfo(req);
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.submitDecisionView(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          interaction.status === "expired"
            ? "issue.thread_interaction_expired"
            : "issue.thread_interaction_decision_submitted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          summary: interaction.result?.summary ?? null,
          ...(interaction.status === "answered"
            ? attentionHandledDetails(handledFor, "answered")
            : {}),
        },
      });

      if (interaction.status === "answered") {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.decision",
          idempotencyKey: `interaction:${interaction.id}:${interaction.status}`,
        });
      }

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/withdraw",
    validate(withdrawIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;

      const interactionSvc = issueThreadInteractionService(db);
      const current = await interactionSvc.getForIssue(issue, interactionId);
      if (
        !(await assertIssueThreadInteractionWithdrawalAllowed(
          req,
          res,
          issue,
          current,
        ))
      )
        return;
      await assertPendingReviewInteractionVerdictAllowed(req, issue, current);

      const interaction = await withdrawIssueThreadInteractionAndNotify({
        db,
        heartbeat,
        issue,
        interactionId,
        body: req.body,
        actor: getActorInfo(req),
      });
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/dismiss",
    async (req, res) => {
      assertBoard(req);
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).dismissInteraction(
        issue, req.params.interactionId as string,
        { userId: actor.actorType === "user" ? actor.actorId : null },
        async (tx) => {
          await enqueueOwnQuestionDismissalWake(tx, {
            companyId: issue.companyId, issueId: issue.id, interactionId: req.params.interactionId as string,
          });
        },
      );
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.thread_interaction_dismissed", entityType: "issue", entityId: issue.id,
        details: { interactionId: interaction.id, interactionKind: interaction.kind },
      });
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/skip",
    validate(skipIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type === "agent") {
        res.status(403).json({
          error:
            "Agent actors cannot skip issue-thread interactions through this user-only route",
        });
        return;
      }
      assertBoard(req);

      const actor = getActorInfo(req);
      // Who the card was for, read before the skip (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await issueThreadInteractionService(
        db,
      ).skipInteraction(issue, interactionId, req.body, {
        agentId: actor.agentId,
        runId: actor.runId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_skipped",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          reason:
            interaction.result && "reason" in interaction.result
              ? (interaction.result.reason ?? null)
              : null,
          ...attentionHandledDetails(handledFor, "skipped", {
            reason: interaction.result && "reason" in interaction.result ? interaction.result.reason : null,
          }),
        },
      });

      // Skip intentionally does not enqueue an interaction continuation. A
      // subsequent ordinary message uses the existing comment steering path.
      // An app's question is the exception: skipping is the person's "no",
      // which only reaches the app on the agent's next call, so wake it.
      if (isAppQuestionCardKey(interaction.idempotencyKey)) {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.skip",
        });
      }
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/cancel",
    validate(cancelIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type === "agent") {
        res.status(403).json({
          error:
            "Agent actors cannot cancel issue-thread interactions through this user-only route",
        });
        return;
      }
      assertBoard(req);

      const actor = getActorInfo(req);
      // Who the card was for, read before the cancel (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      let nativeRunId: string | null = null;
      const interaction = await issueThreadInteractionService(
        db,
      ).cancelQuestions(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
        {
          afterResolveInTransaction: async (tx, resolved) => {
            if (resolved.kind !== "ask_user_questions") return;
            nativeRunId = await requestNativeQuestionRunCancellation(
              tx,
              resolved,
              {
                kind: "interaction_cancelled",
                interactionId: resolved.id,
              },
            );
          },
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          cancellationReason:
            interaction.kind === "ask_user_questions"
              ? (interaction.result?.cancellationReason ?? null)
              : null,
          ...attentionHandledDetails(handledFor, "withdrawn", {
            reason: interaction.kind === "ask_user_questions" ? interaction.result?.cancellationReason : null,
          }),
        },
      });

      if (nativeRunId) {
        try {
          await heartbeat.cancelRun(
            nativeRunId,
            "Cancelled while waiting for operator input",
            {
              resultJson: {
                cancelledByActorType: "user",
                cancelledByUserId: req.actor.userId ?? null,
                cancelledInteractionId: interaction.id,
              },
            },
          );
        } catch (err) {
          logger.warn(
            { err, runId: nativeRunId, interactionId: interaction.id },
            "native question board cancellation deferred to recovery sweep",
          );
        }
      }

      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.cancel",
      });

      res.json(interaction);
    },
  );

  router.get("/issues/:id/comments/:commentId", async (req, res) => {
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== issue.id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }
    const [[marked], referencedAttachments] = await Promise.all([
      withAntigravitySwarmMarkers(db, issue.companyId, issue.id, [comment]),
      loadReferencedAttachmentsForRequest(req, issue.companyId, [comment], new Set([issue.id])),
    ]);
    const referenced = referencedAttachments.get(comment.id);
    const enriched = referenced ? { ...marked, referencedAttachments: referenced } : marked;
    res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, enriched));
  });

  async function cleanUpAfterCommentTombstone(
    issue: { id: string; companyId: string },
    deletedComment: IssueComment,
    actor: ReturnType<typeof getActorInfo>,
    tx: any,
  ) {
    await issueReferencesSvc.syncComment(deletedComment.id, tx);
    await externalObjectsSvc.syncCommentSafely(deletedComment.id, tx);
    const annotationCleanup =
      await documentAnnotationsSvc.cleanupForIssueCommentDeletion(
        issue.id,
        deletedComment.id,
        {
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          runId: actor.runId,
        },
        tx,
      );
    await Promise.all(
      annotationCleanup.deletedCommentIds.map((annotationCommentId) =>
        Promise.all([
          issueReferencesSvc.deleteCommentSource(annotationCommentId, tx),
          externalObjectsSvc.syncCommentSafely(annotationCommentId, tx),
        ]),
      ),
    );
    await decisionTrainingSvc.scrubDeletedComments(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        commentIds: [
          deletedComment.id,
          ...annotationCleanup.deletedCommentIds,
        ],
        deletedAt: deletedComment.deletedAt ?? new Date(),
      },
      tx,
    );
    return annotationCleanup;
  }

  async function cleanUpAfterMessageUndo(
    issue: { id: string; companyId: string },
    commentIds: string[],
    undoneAt: Date,
    actor: ReturnType<typeof getActorInfo>,
    tx: any,
  ) {
    const annotationCleanup =
      await documentAnnotationsSvc.cleanupForIssueCommentDeletion(
        issue.id,
        commentIds,
        {
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          runId: actor.runId,
        },
        tx,
        { onlyByCommentAuthor: true },
      );
    const deletedSourceIds = [...commentIds, ...annotationCleanup.deletedCommentIds];
    await issueReferencesSvc.deleteCommentSources(deletedSourceIds, tx);
    await externalObjectsSvc.deleteCommentSources(issue.companyId, deletedSourceIds, tx);
    await decisionTrainingSvc.scrubDeletedComments(
      { companyId: issue.companyId, issueId: issue.id, commentIds: deletedSourceIds, deletedAt: undoneAt },
      tx,
    );
  }

  router.delete("/issues/:id/comments/:commentId", async (req, res) => {
    const id = req.params.id as string;
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;

    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    const actor = getActorInfo(req);
    const actorOwnsComment =
      actor.actorType === "agent"
        ? comment.authorAgentId === actor.agentId
        : comment.authorUserId === actor.actorId;
    const deleteMode = req.query.mode === "cancel" ? "cancel" : "delete";

    const authoritativeQueueWake = issue.assigneeAgentId
      ? await db
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, issue.companyId),
              eq(agentWakeupRequests.agentId, issue.assigneeAgentId),
              inArray(agentWakeupRequests.status, [
                "deferred_issue_execution",
                "queued",
                "claimed",
                "succeeded",
                "failed",
              ]),
            ),
          )
          .orderBy(desc(agentWakeupRequests.requestedAt))
          .then(
            (rows) =>
              rows.find(
                (wake) =>
                  readObject(wake.payload).issueId === issue.id &&
                  queuedCommentIdsFromWakePayload(wake.payload).includes(
                    commentId,
                  ),
              ) ?? null,
          )
      : null;
    const activeRun = await resolveActiveIssueRun(issue);
    const pendingQueueWake =
      authoritativeQueueWake &&
      ["deferred_issue_execution", "queued"].includes(
        authoritativeQueueWake.status,
      )
        ? authoritativeQueueWake
        : null;
    const isLegacyQueuedComment = activeRun
      ? isQueuedIssueCommentForActiveRun({ comment, activeRun })
      : false;
    if (deleteMode === "cancel" || pendingQueueWake || isLegacyQueuedComment) {
      if (!actorOwnsComment) {
        if (!(await assertIssueReadAllowed(req, res, issue))) return;
        res.status(403).json({
          error: queuedCommentDiscardDenial(issue, comment),
        });
        return;
      }

      const queueWakeForCancellation = deleteMode === "cancel"
        ? authoritativeQueueWake
        : pendingQueueWake;
      let removed: IssueComment | null;
      if (queueWakeForCancellation) {
        removed = (
          await runQueuedCommentMutation(() =>
            queuedCommentQueue.discardQueuedComment({
              issue: buildQueuedCommentIssueContext(issue),
              actor,
              commentId,
              queueId: queueWakeForCancellation.id,
              now: new Date(),
            }),
          )
        ).deleted;
      } else {
        removed = activeRun && isLegacyQueuedComment ? await svc.removeComment(commentId) : null;
      }
      if (!removed) {
        res.status(409).json({
          error: activeRun
            ? "Only queued comments can be canceled"
            : "Queued comment can no longer be canceled",
        });
        return;
      }
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.comment_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: removed.id,
          bodySnippet: removed.body.slice(0, 120),
          identifier: issue.identifier,
          issueTitle: issue.title,
          source: "queue_cancel",
          queueId: queueWakeForCancellation?.id ?? null,
          queueTargetRunId:
            activeRun?.id ?? queueWakeForCancellation?.runId ?? null,
        },
      });

      res.json(removed);
      return;
    }

    if (!actorOwnsComment) {
      res
        .status(403)
        .json({ error: "Only the comment author can delete comments" });
      return;
    }

    if (comment.deletedAt) {
      res.json(comment);
      return;
    }

    let annotationCleanup = {
      deletedCommentIds: [] as string[],
      resolvedThreadIds: [] as string[],
    };
    const deleted = await svc.tombstoneComment(
      commentId,
      {
        actorType: actor.actorType,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
      {
        afterTombstone: async (deletedComment, tx) => {
          annotationCleanup = await cleanUpAfterCommentTombstone(issue, deletedComment, actor, tx);
        },
      },
    );
    if (!deleted) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.comment_deleted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        commentId: deleted.id,
        identifier: issue.identifier,
        issueTitle: issue.title,
        source: "author_delete",
        deletedByType: actor.actorType,
        deletedByAgentId: actor.actorType === "agent" ? actor.agentId : null,
        deletedByUserId: actor.actorType === "user" ? actor.actorId : null,
        deletedByRunId: actor.runId,
        deletedAt: deleted.deletedAt,
        deletedAnnotationCommentIds: annotationCleanup.deletedCommentIds,
        resolvedAnnotationThreadIds: annotationCleanup.resolvedThreadIds,
      },
    });

    res.json(deleted);
  });

  router.post("/issues/:id/comment-reactions", validate(changeCommentReactionSchema), async (req, res) => {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertAgentIssueCommentAllowed(req, res, issue))) return;
    if (issue.conversationAgentId && req.actor.type === "board" && req.actor.userId !== issue.conversationUserId) {
      throw forbidden("Only the conversation owner can react to messages");
    }
    const actor = getActorInfo(req);
    if (actor.actorType === "agent" && !actor.runId) throw forbidden("Agent reactions require an authenticated run");
    if (actor.actorType === "user" && !req.body.commentId) throw badRequest("Choose the message to react to");
    if (!(await assertCrossIssueInfluenceWithinRunCap(req, res, issue, "comment"))) return;
    const { changed, ...result } = await changeCommentReaction(db, {
      companyId: issue.companyId, issueId: issue.id, commentId: req.body.commentId, emoji: req.body.emoji, remove: req.body.remove,
      actor: actor.actorType === "agent" ? { agentId: actor.agentId!, runId: actor.runId! } : { userId: actor.actorId },
    });
    if (changed) {
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId, runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId, entityType: "issue", entityId: issue.id,
        action: req.body.remove ? "issue.comment_reaction_removed" : "issue.comment_reaction_added",
        details: { commentId: result.commentId, emoji: req.body.emoji, identifier: issue.identifier },
      });
    }
    res.json(result);
  });

  async function chatSettingsConversation(req: Request, res: Response) {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Conversation not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return null;
    const allowed = req.actor.type === "agent" ? req.actor.agentId === issue.conversationAgentId : req.actor.userId === issue.conversationUserId;
    if (!issue.conversationAgentId || !allowed) throw notFound("Conversation not found");
    return issue;
  }

  router.get("/issues/:id/chat-settings", async (req, res) => {
    const issue = await chatSettingsConversation(req, res);
    if (issue) res.json(await readChatSettings(db, issue));
  });

  router.put("/issues/:id/chat-settings", validate(updateChatSettingsSchema), async (req, res) => {
    const issue = await chatSettingsConversation(req, res);
    if (!issue) return;
    const actor = getActorInfo(req);
    if (actor.actorType === "agent") {
      const [run] = actor.runId ? await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.companyId, issue.companyId))) : [];
      if ((run?.nativeIssueId ?? run?.contextSnapshot?.issueId) !== issue.id) {
        throw forbidden("Only a turn in this chat can change its update setting");
      }
    }
    const settings = await saveChatSettings(db, issue, req.body, actor.actorType);
    await logActivity(db, {
      companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId, runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId, action: "issue.chat_settings_updated", entityType: "issue", entityId: issue.id,
      details: { updateLevel: settings.updateLevel },
    });
    res.json(settings);
  });

  router.post("/issues/:id/comments/:commentId/undo", async (req, res) => {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const commentId = req.params.commentId as string;
    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== issue.id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }
    const actor = getActorInfo(req);
    const [marked] = await withAntigravitySwarmMarkers(db, issue.companyId, issue.id, [comment]);
    const publications: ActivityPublication[] = [];
    const undone = await messageUndoService(db, {
      tombstone: async (tx, removed) => {
        await svc.tombstoneUndoneMessage(
          { companyId: issue.companyId, issueId: issue.id, userId: actor.actorId, runId: actor.runId, ...removed },
          tx,
        );
        await cleanUpAfterMessageUndo(issue, [removed.messageId, ...removed.replyIds], removed.undoneAt, actor, tx);
      },
      withdrawInteractions: async (tx, interactionIds) => {
        const expired = await issueThreadInteractionService(tx as unknown as Db)
          .expirePendingInteractionsForUndoneMessage(issue, interactionIds, { userId: actor.actorId });
        return expired.map((interaction) => interaction.id);
      },
      recordUndo: async (tx, result) => {
        await logActivity(tx as unknown as Db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.message_undone",
          entityType: "issue",
          entityId: issue.id,
          details: {
            commentId: result.commentId,
            bodySnippet: result.body.slice(0, 120),
            identifier: issue.identifier,
            issueTitle: issue.title,
            undoneAt: result.undoneAt,
            undoneReplyIds: result.undoneReplyIds,
            undoneRunIds: result.undoneRunIds,
            withdrawnInteractionIds: result.withdrawnInteractionIds,
            attachmentIds: result.attachmentIds,
          },
        }, publications);
      },
    }).undoLastMessage({ companyId: issue.companyId, issueId: issue.id, commentId, userId: actor.actorId });
    for (const publication of publications) publishActivity(publication);

    const returnedIds = new Set(undone.attachmentIds);
    const attachments = returnedIds.size
      ? (await svc.listAttachments(issue.id, issue.companyId)).filter((attachment) => returnedIds.has(attachment.id))
      : [];
    res.json({
      commentId: undone.commentId,
      undoneAt: undone.undoneAt,
      body: undone.body,
      attachments: attachments.map(withContentPath),
      undoneReplyIds: undone.undoneReplyIds,
      ...(marked?.nativeCommand && !undone.alreadyUndone ? { nativeCommand: marked.nativeCommand } : {}),
    } satisfies UndoIssueMessageResult);
  });

  router.get("/issues/:id/feedback-votes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback votes" });
      return;
    }

    const votes = await feedback.listIssueVotesForUser(
      id,
      req.actor.userId ?? "local-board",
    );
    res.json(votes);
  });

  router.get("/issues/:id/feedback-traces", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback traces" });
      return;
    }

    const targetTypeRaw =
      typeof req.query.targetType === "string"
        ? req.query.targetType
        : undefined;
    const voteRaw =
      typeof req.query.vote === "string" ? req.query.vote : undefined;
    const statusRaw =
      typeof req.query.status === "string" ? req.query.status : undefined;
    const targetType = targetTypeRaw
      ? feedbackTargetTypeSchema.parse(targetTypeRaw)
      : undefined;
    const vote = voteRaw ? feedbackVoteValueSchema.parse(voteRaw) : undefined;
    const status = statusRaw
      ? feedbackTraceStatusSchema.parse(statusRaw)
      : undefined;

    const traces = await feedback.listFeedbackTraces({
      companyId: issue.companyId,
      issueId: issue.id,
      targetType,
      vote,
      status,
      from: parseDateQuery(req.query.from, "from"),
      to: parseDateQuery(req.query.to, "to"),
      sharedOnly: parseBooleanQuery(req.query.sharedOnly),
      includePayload: parseBooleanQuery(req.query.includePayload) && !isCloudSupportSession(req.actor),
    });
    res.json(traces);
  });

  router.get("/feedback-traces/:traceId", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback traces" });
      return;
    }
    // The payload packages the transcript of a run.
    const includePayload =
      !isCloudSupportSession(req.actor) &&
      (parseBooleanQuery(req.query.includePayload) ||
        req.query.includePayload === undefined);
    const trace = await feedback.getFeedbackTraceById(traceId, includePayload);
    if (!trace || !actorCanAccessCompany(req, trace.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    res.json(trace);
  });

  router.get("/feedback-traces/:traceId/bundle", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res
        .status(403)
        .json({ error: "Only users can view feedback trace bundles" });
      return;
    }
    const bundle = await feedback.getFeedbackTraceBundle(traceId);
    if (!bundle || !actorCanAccessCompany(req, bundle.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    if (isCloudSupportSession(req.actor)) throw supportSessionGoogleDataRestricted();
    res.json(bundle);
  });

  const effectiveChatActor = (req: Request) =>
    req.actor.source === "mcp_oauth"
      ? { ...req.actor, isInstanceAdmin: false, ignoreInstanceAdmin: true }
      : req.actor;

  router.get("/companies/:companyId/chats", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
    const view = typeof req.query.view === "string" ? req.query.view : undefined;
    if (view !== undefined && view !== "picker") {
      res.status(400).json({ error: "view must be 'picker' when provided" });
      return;
    }
    const timing = createAgentChatReadTiming({
      "agent_chat.kind": view === "picker" ? "picker" : "list",
    });
    await timing.run(async () => {
      const [canReadCompany, readCondition] = await timing.time("scope", () =>
        Promise.all([
          actorCanReadCompanyScope(req, companyId),
          issueReadSqlCondition(db, effectiveChatActor(req)),
        ]),
      );
      if (view === "picker") {
        if (!canReadCompany) {
          timing.setAttributes({ "agent_chat.item_count": 0 });
          res.setHeader("Server-Timing", timing.header());
          res.json({ items: [], hasMore: false });
          return;
        }
        const rawLimit = typeof req.query.limit === "string" && /^\d+$/.test(req.query.limit)
          ? Number.parseInt(req.query.limit, 10)
          : 50;
        const rawOffset = typeof req.query.offset === "string" && /^\d+$/.test(req.query.offset)
          ? Number.parseInt(req.query.offset, 10)
          : 0;
        const q = typeof req.query.q === "string" ? req.query.q : undefined;
        const page = await timing.time("list", () =>
          listConversationsForPicker(db, {
            companyId,
            userId: req.actor.userId!,
            readCondition,
            q,
            limit: rawLimit,
            offset: rawOffset,
          }),
        );
        timing.setAttributes({ "agent_chat.item_count": page.items.length });
        res.setHeader("Server-Timing", timing.header());
        res.json(page);
        return;
      }
      if (!canReadCompany) {
        timing.setAttributes({ "agent_chat.item_count": 0 });
        res.setHeader("Server-Timing", timing.header());
        res.json([]);
        return;
      }
      const items = await timing.time("list", () =>
        listConversationsWithReadState(db, {
          companyId,
          userId: req.actor.userId!,
          readCondition,
        }),
      );
      timing.setAttributes({ "agent_chat.item_count": items.length });
      res.setHeader("Server-Timing", timing.header());
      res.json(items);
    });
  });

  /**
   * Read-only early bootstrap for a hard load of `/:companyPrefix/chats/:agentRef`.
   * Resolves the company by URL prefix, the agent, the user's conversation issue
   * (if any), and its chat-bootstrap payload in one round trip so the page does
   * not wait on a serial companies -> agents/session -> chat -> chat-bootstrap
   * waterfall.
   */
  router.get("/companies/by-prefix/:companyPrefix/chats/:agentRef/bootstrap", async (req, res) => {
    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "prefix_chat" });
    await timing.run(async () => {
      assertAuthenticated(req);
      assertBoard(req);
      if (!req.actor.userId) throw new HttpError(401, "A signed-in user is required");
      if (Object.keys(req.query).length > 0) {
        res.status(400).json({ error: "The chat bootstrap does not accept query parameters" });
        return;
      }
      const normalizedPrefix = String(req.params.companyPrefix ?? "").trim().toUpperCase();
      if (!normalizedPrefix || normalizedPrefix.length > 32) {
        res.status(404).json({ error: "Company not found" });
        return;
      }
      const [[company], readCondition] = await timing.time("company", () =>
        Promise.all([
          db
            .select({ id: companies.id })
            .from(companies)
            .where(eq(companies.issuePrefix, normalizedPrefix))
            .limit(1),
          issueReadSqlCondition(db, effectiveChatActor(req)),
        ]),
      );
      if (!company || !hasCompanyAccess(req, company.id)) {
        res.status(404).json({ error: "Company not found" });
        return;
      }
      assertCompanyAccess(req, company.id);
      const agentRef = String(req.params.agentRef ?? "");
      const [canReadCompany, agentReadDecision, resolved] = await timing.time("resolve", () =>
        Promise.all([
          actorCanReadCompanyScope(req, company.id),
          access.decide({
            actor: req.actor,
            action: "agent:read",
            resource: { type: "company", companyId: company.id },
          }),
          getConversationByAgentRefWithReadState(db, {
            companyId: company.id,
            userId: req.actor.userId!,
            agentRef,
            readCondition,
            includeIssueProjections: true,
          }),
        ]),
      );
      if (!agentReadDecision.allowed) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      if (resolved.status === "ambiguous") throw conflict("Agent reference is ambiguous");
      if (resolved.status === "not_found") throw notFound("Agent not found");
      const { agent: matchedAgent, conversation, projectedIssue, readable } = resolved;
      if (conversation && (!canReadCompany || !readable)) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      const [fullAgent, labeledIssue, bootstrapPayload] = await Promise.all([
        timing.time("agent", () =>
          typeof agentsSvc.getRestrictedById === "function"
            ? agentsSvc.getRestrictedById(matchedAgent.id)
            : agentsSvc.getById(matchedAgent.id),
        ),
        conversation && projectedIssue
          ? timing.time("labels", () => svc.enrichIssueWithLabels(projectedIssue))
          : Promise.resolve(null),
        conversation && projectedIssue
          ? readChatBootstrapPayload(req, projectedIssue, undefined, timing)
          : Promise.resolve(null),
      ]);
      if (!fullAgent || fullAgent.companyId !== company.id) {
        throw notFound("Agent not found");
      }
      const {
        harnessVerifiedDigest: _digest,
        harnessVerifiedAt: _verifiedAt,
        ...publicAgent
      } = withoutAgentErrorForSupportSession(req.actor, fullAgent) as Record<string, unknown>;
      const restrictedAgent = {
        ...publicAgent,
        adapterConfig: {},
        runtimeConfig: {},
      };
      const bootstrap =
        conversation && bootstrapPayload && labeledIssue
          ? {
              ref: conversation.id,
              ...bootstrapPayload,
              issue: {
                ...bootstrapPayload.issue,
                kvLabels: labeledIssue.kvLabels,
                labels: labeledIssue.labels,
                labelIds: labeledIssue.labelIds,
                watchdog: labeledIssue.watchdog,
              },
            }
          : null;
      timing.setAttributes({
        "chat_bootstrap.has_conversation": Boolean(conversation),
        "chat_bootstrap.is_conversation": Boolean(conversation),
        ...(bootstrap
          ? {
              "chat_bootstrap.comment_count": bootstrap.recentComments.comments.length,
              "chat_bootstrap.activity_count": bootstrap.recentActivity.length,
              "chat_bootstrap.run_count": bootstrap.recentRuns.length,
            }
          : {}),
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", timing.header());
      res.json({
        companyId: company.id,
        userId: req.actor.userId,
        agentRef,
        agent: restrictedAgent,
        chat: conversation,
        bootstrap,
      });
    });
  });

  for (const method of ["get", "post"] as const) {
    router[method]("/companies/:companyId/chats/:agentRef", async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
      const timing = createAgentChatReadTiming({
        "agent_chat.kind": method === "get" ? "get_by_ref" : "ensure_by_ref",
      });
      await timing.run(async () => {
        const [canReadCompany, readCondition] = await timing.time("scope", () =>
          Promise.all([
            actorCanReadCompanyScope(req, companyId),
            issueReadSqlCondition(db, effectiveChatActor(req)),
          ]),
        );
        const resolved = await timing.time("resolve", () =>
          getConversationByAgentRefWithReadState(db, {
            companyId,
            userId: req.actor.userId!,
            agentRef: req.params.agentRef as string,
            readCondition,
          }),
        );
        if (resolved.status === "ambiguous") throw conflict("Agent reference is ambiguous");
        if (resolved.status === "not_found") throw notFound("Agent not found");
        const { agent, conversation, readable } = resolved;
        if (conversation && (!canReadCompany || !readable)) {
          res.status(404).json({ error: "Issue not found" });
          return;
        }
        if (conversation || method === "get") {
          timing.setAttributes({
            "agent_chat.created": false,
            "agent_chat.item_count": conversation ? 1 : 0,
          });
          res.setHeader("Server-Timing", timing.header());
          res.json(conversation);
          return;
        }
        const issue = await timing.time("create", async () => {
          const created = await svc.create(companyId, {
            title: `Chat with ${agent.name}`, generateConversationTitle: true, assigneeAgentId: agent.id,
            conversationAgentId: agent.id, conversationUserId: req.actor.userId,
            conversationState: "waiting", status: "in_review", createdByUserId: req.actor.userId,
          });
          await logActivity(db, { companyId, actorType: "user", actorId: req.actor.userId!,
            action: "issue.conversation_opened", entityType: "issue", entityId: created.id,
            details: { agentId: agent.id } });
          return created;
        });
        const [hydrated] = await timing.time("read_state", () =>
          withConversationReadState(db, companyId, req.actor.userId!, [issue]),
        );
        timing.setAttributes({
          "agent_chat.created": true,
          "agent_chat.item_count": hydrated ? 1 : 0,
        });
        res.setHeader("Server-Timing", timing.header());
        res.json(hydrated);
      });
    });
  }

  router.post(
    "/issues/:id/comments",
    // A /swarm request without a request text gets the route's documented refusal, not a validation error.
    (req, res, next) => validate(req.body?.nativeCommand === ANTIGRAVITY_SWARM_COMMAND ? addIssueSwarmCommentSchema : addIssueCommentSchema)(req, res, next),
    async (req, res) => {
      const id = req.params.id as string;
      const swarmRequested = req.body.nativeCommand === ANTIGRAVITY_SWARM_COMMAND;
      const canPreflightWarmBoardChat =
        supportsTransactionalDirectCommentClaim &&
        typeof heartbeat.readWarmBoardChatPreflight === "function" &&
        typeof heartbeat.tryDirectClaimWarmBoardChatComment === "function" &&
        !swarmRequested &&
        req.actor.type === "board" &&
        Boolean(req.actor.userId) &&
        isUuidLike(id) &&
        Boolean(req.body.clientRequestId) &&
        !isConversationReset(req.body.body) &&
        (req.body.attachmentIds?.length ?? 0) === 0 &&
        !req.body.replyToCommentId &&
        !req.body.pageContext?.documentCommentId &&
        (req.body.schemaBlocks?.length ?? 0) === 0 &&
        scanSchemaFences(String(req.body.body ?? "")).length === 0;

      let preloadedGeneralSettings: Awaited<ReturnType<typeof instanceSettings.getGeneral>> | null = null;
      let preloadedExperimentalSettings: Awaited<ReturnType<typeof instanceSettings.getExperimental>> | null = null;
      let preloadedSchedulingSuppression: { suppressed: boolean } | null = null;
      let preloadedWarmChatPreflight: Awaited<ReturnType<NonNullable<typeof heartbeat.readWarmBoardChatPreflight>>> | null = null;
      let baseIssue: Awaited<ReturnType<typeof getBaseIssueById>>;
      if (canPreflightWarmBoardChat) {
        const shouldCheckInstanceAdmin =
          !req.actor.ignoreInstanceAdmin &&
          req.actor.source !== "local_implicit" &&
          req.actor.source !== "mcp_oauth" &&
          req.actor.source !== "cloud_tenant" &&
          !req.actor.isInstanceAdmin;
        const [
          baseIssueRes,
          generalSettingsRes,
          experimentalSettingsRes,
          schedulingSuppressionRes,
          preflightRes,
        ] = await Promise.allSettled([
          getBaseIssueById(id),
          instanceSettings.getGeneral(),
          instanceSettings.getExperimental(),
          typeof heartbeat.resolveSchedulingSuppression === "function"
            ? heartbeat.resolveSchedulingSuppression()
            : Promise.resolve({ suppressed: false }),
          heartbeat.readWarmBoardChatPreflight!({
            issueId: id,
            userId: req.actor.userId!,
            checkInstanceAdmin: shouldCheckInstanceAdmin,
          }),
        ]);
        if (baseIssueRes.status === "rejected") throw baseIssueRes.reason;
        baseIssue = baseIssueRes.value;
        if (generalSettingsRes.status === "fulfilled") {
          preloadedGeneralSettings = generalSettingsRes.value;
        }
        if (experimentalSettingsRes.status === "fulfilled") {
          preloadedExperimentalSettings = experimentalSettingsRes.value;
        }
        if (schedulingSuppressionRes.status === "fulfilled") {
          preloadedSchedulingSuppression = schedulingSuppressionRes.value;
        }
        if (preflightRes.status === "fulfilled") {
          preloadedWarmChatPreflight = preflightRes.value;
        }
      } else {
        baseIssue = await getBaseIssueById(id);
      }

      const issue = await getAccessibleResource(
        req,
        res,
        baseIssue,
        "Issue not found",
      );
      if (!issue) return;
      assertDirectMcpAgentOrdinaryIssue(req, issue);
      const targetTrialAgentId = issue.conversationAgentId ?? issue.assigneeAgentId;
      const trialBlockCheckPromise =
        req.actor.type === "board" && targetTrialAgentId
          ? getDefaultCloudTrialInferenceController().assertTrialLlmNotBlocked(
              db,
              issue.companyId,
              targetTrialAgentId,
            )
          : Promise.resolve();
      trialBlockCheckPromise.catch(() => {});
      // Trusted /swarm: the composer sends it as a structured field; comment text is never read as a command.
      if (swarmRequested) {
        await trialBlockCheckPromise;
        if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Only a signed-in user can start a swarm");
        // A resend of an already accepted request returns its original receipt below; availability
        // applies only to new requests (the setting may have changed since the first send).
        const [accepted] = req.body.clientRequestId ? await db.select({ id: issueComments.id }).from(issueComments).where(and(
          eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
          eq(issueComments.authorUserId, req.actor.userId), eq(issueComments.clientRequestId, req.body.clientRequestId),
        )) : [];
        const refusal = accepted ? null : issue.conversationAgentId
          ? "Swarm works in task comments, not in chats."
          : await antigravitySwarmCommentRefusal(db, issue)
            ?? antigravitySwarmRequestRefusal(antigravitySwarmRequestFromComment(String(req.body.body ?? "")));
        if (refusal) {
          res.status(422).json({ error: refusal, code: ANTIGRAVITY_SWARM_UNAVAILABLE });
          return;
        }
      }
      const validatedCommentKvLabels =
        req.body.kvLabels !== undefined
          ? validateIssueKvLabelsOrThrow(req.body.kvLabels)
          : undefined;
      const validatedCommentSchemaBlocks = await prepareValidatedSchemaBlocks(
        db,
        issue.companyId,
        req.body.schemaBlocks,
        req.body.body,
      );
      if (issue.conversationAgentId && req.actor.type === "board") {
        if (!req.actor.userId) {
          await trialBlockCheckPromise;
          throw forbidden("User access required");
        }
        if (req.actor.userId !== issue.conversationUserId) {
          await trialBlockCheckPromise;
          throw forbidden("Only the conversation owner can send messages or start a new session");
        }
        if (!req.body.clientRequestId) {
          await trialBlockCheckPromise;
          throw unprocessable("Chat messages require a clientRequestId for safe retries");
        }
        const isChatReset = isConversationReset(req.body.body);
        if (!supportsTransactionalDirectCommentClaim) {
          await trialBlockCheckPromise;
          if (!(await assertAgentIssueCommentAllowed(req, res, issue))) return;
          if (!isChatReset && !(await assertBoardCommentNotPaused(req, res, issue))) return;
          const actor = getActorInfo(req);
          const userId = req.actor.userId;
          const publications: ActivityPublication[] = [];
          const chatCommentMetadata = mergeCommentPageContextMetadata(
            undefined,
            req.body.pageContext,
          );
          const comment =
            typeof db?.transaction === "function"
              ? await db.transaction(async (tx) => {
                  const saved = await svc.addComment(
                    issue.id,
                    req.body.body,
                    { userId },
                    {
                      clientRequestId: req.body.clientRequestId,
                      authorType: "user",
                      attachmentIds: req.body.attachmentIds,
                      replyToCommentId: req.body.replyToCommentId,
                      ...(chatCommentMetadata ? { metadata: chatCommentMetadata } : {}),
                      ...(validatedCommentKvLabels !== undefined
                        ? { kvLabels: validatedCommentKvLabels }
                        : {}),
                      ...(validatedCommentSchemaBlocks.length > 0 ||
                      req.body.schemaBlocks !== undefined
                        ? { schemaBlocks: validatedCommentSchemaBlocks }
                        : {}),
                    },
                    tx,
                  );
                  await logActivity(
                    tx as unknown as Db,
                    {
                      companyId: issue.companyId,
                      actorType: actor.actorType,
                      actorId: actor.actorId,
                      action: "issue.comment_added",
                      entityType: "issue",
                      entityId: issue.id,
                      details: { commentId: saved.id, identifier: issue.identifier },
                    },
                    publications,
                  );
                  return saved;
                })
              : await svc.addComment(
                  issue.id,
                  req.body.body,
                  { userId },
                  {
                    clientRequestId: req.body.clientRequestId,
                    authorType: "user",
                    attachmentIds: req.body.attachmentIds,
                    replyToCommentId: req.body.replyToCommentId,
                    ...(chatCommentMetadata ? { metadata: chatCommentMetadata } : {}),
                    ...(validatedCommentKvLabels !== undefined
                      ? { kvLabels: validatedCommentKvLabels }
                      : {}),
                    ...(validatedCommentSchemaBlocks.length > 0 ||
                    req.body.schemaBlocks !== undefined
                      ? { schemaBlocks: validatedCommentSchemaBlocks }
                      : {}),
                  },
                );
          for (const publication of publications) publishActivity(publication);
          const chatPostCommitResults = await Promise.allSettled([
            issueReferencesSvc.syncComment(comment.id),
            deliverConversationComments(db, issue, heartbeat.wakeup),
          ]);
          for (const result of chatPostCommitResults) {
            if (result.status === "rejected") throw result.reason;
          }
          res.status(201).json(comment);
          return;
        }
        const hasChatAttachments = (req.body.attachmentIds?.length ?? 0) > 0;
        const hasChatReplyTarget = Boolean(req.body.replyToCommentId || req.body.pageContext?.documentCommentId);
        const actor = getActorInfo(req);
        const userId = req.actor.userId;

        if (
          canPreflightWarmBoardChat &&
          preloadedWarmChatPreflight &&
          preloadedGeneralSettings &&
          validatedCommentSchemaBlocks.length === 0 &&
          req.body.schemaBlocks === undefined &&
          typeof heartbeat.tryDirectClaimWarmBoardChatComment === "function"
        ) {
          await trialBlockCheckPromise;
          const preflight = preloadedWarmChatPreflight;
          const boardDirectOwnerReadable =
            !req.actor.authorizingUserId &&
            !req.actor.onBehalfOfUserId &&
            !currentPluginInteractionOrigin()?.agentId &&
            dashboardConversationReadable(req.actor, issue) &&
            issue.channelId === null &&
            (req.actor.source === "local_implicit" ||
              ((Boolean(req.actor.isInstanceAdmin) ||
                preflight.isInstanceAdmin ||
                preflight.hasActiveMembership) &&
                (issue.createdByUserId === userId ||
                  issue.responsibleUserId === userId ||
                  issue.assigneeUserId === userId)));

          if (boardDirectOwnerReadable) {
            const [experimentalSettings, schedulingSuppression] =
              preloadedExperimentalSettings !== null && preloadedSchedulingSuppression !== null
                ? [preloadedExperimentalSettings, preloadedSchedulingSuppression]
                : await Promise.all([
                    preloadedExperimentalSettings ?? instanceSettings.getExperimental(),
                    preloadedSchedulingSuppression ??
                      (typeof heartbeat.resolveSchedulingSuppression === "function"
                        ? heartbeat.resolveSchedulingSuppression()
                        : Promise.resolve({ suppressed: false })),
                  ]);
            const fastOutcome = await heartbeat.tryDirectClaimWarmBoardChatComment({
              preflight,
              issue,
              userId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              body: req.body.body,
              clientRequestId: req.body.clientRequestId,
              metadata: mergeCommentPageContextMetadata(undefined, req.body.pageContext),
              ...(validatedCommentKvLabels !== undefined
                ? { kvLabels: validatedCommentKvLabels }
                : {}),
              censorUsernameInLogs: preloadedGeneralSettings.censorUsernameInLogs,
              experimentalSettings,
              schedulingSuppression,
            });
            if (fastOutcome) {
              for (const publication of fastOutcome.publications) {
                publishActivity(publication);
              }
              const hasChatBodyIssueReferences =
                extractIssueReferenceMatches(req.body.body).length > 0;
              if (!hasChatBodyIssueReferences) {
                issueReferencesSvc.noteNewPlainComment?.(fastOutcome.comment.id);
              }
              const dispatchPromise = fastOutcome.dispatchAfterCommit();
              const syncPromise = hasChatBodyIssueReferences
                ? issueReferencesSvc.syncComment(fastOutcome.comment.id)
                : Promise.resolve();
              const [, syncRes] = await Promise.allSettled([dispatchPromise, syncPromise]);
              if (syncRes.status === "rejected") throw syncRes.reason;
              res.status(201).json(fastOutcome.comment);
              return;
            }
          }
        }

        const [
          trialBlockResult,
          readDecisionResult,
          pauseHoldResult,
          generalSettingsResult,
          activityRedactorResult,
          chatWakePrefetchResult,
        ] = await Promise.allSettled([
          trialBlockCheckPromise,
          decideIssueAccess(req, issue, "issue:read"),
          !isChatReset
            ? treeControlSvc.getActivePauseHoldGate(issue.companyId, issue.id)
            : Promise.resolve(null),
          instanceSettings.getGeneral(),
          createActivityDetailsRedactor(db),
          !isChatReset && !hasChatAttachments && !hasChatReplyTarget
            ? heartbeat.prefetchInteractiveCommentWake({
                agentId: issue.conversationAgentId,
                companyId: issue.companyId,
                issueId: issue.id,
                projectId: issue.projectId,
                projectWorkspaceId: issue.projectWorkspaceId,
                executionWorkspaceSettings: issue.executionWorkspaceSettings,
                actorUserId: userId,
              })
            : db
                .select()
                .from(agents)
                .where(
                  and(
                    eq(agents.id, issue.conversationAgentId),
                    eq(agents.companyId, issue.companyId),
                  ),
                )
                .then(([agent]) => ({
                  eligible: false as const,
                  agent: agent ?? null,
                })),
        ]);
        if (trialBlockResult.status === "rejected") throw trialBlockResult.reason;
        if (readDecisionResult.status === "rejected") throw readDecisionResult.reason;
        if (!readDecisionResult.value.allowed) {
          res.status(404).json({ error: "Issue not found" });
          return;
        }
        if (pauseHoldResult.status === "rejected") throw pauseHoldResult.reason;
        if (generalSettingsResult.status === "rejected") throw generalSettingsResult.reason;
        if (activityRedactorResult.status === "rejected") throw activityRedactorResult.reason;
        if (chatWakePrefetchResult.status === "rejected") throw chatWakePrefetchResult.reason;
        const pauseHold = pauseHoldResult.value;
        const generalSettings = generalSettingsResult.value;
        const activityRedactor = activityRedactorResult.value;
        const chatWakePrefetch = chatWakePrefetchResult.value;
        if (pauseHold) {
          res.status(409).json({
            error: "Task is paused. Resume it before sending a message.",
            details: {
              issueId: issue.id,
              holdId: pauseHold.holdId,
              rootIssueId: pauseHold.rootIssueId,
            },
          });
          return;
        }
        const publications: ActivityPublication[] = [];
        const chatCommentMetadata = mergeCommentPageContextMetadata(
          isChatReset && (req.actor.source === "session" || req.actor.source === "cloud_tenant" || req.actor.source === "local_implicit") &&
            !req.actor.supportSession && !req.actor.runId && !hasChatAttachments && !hasChatReplyTarget && !req.body.metadata && !req.body.nativeCommand &&
            !req.body.presentation && !req.actor.authorizingUserId && !req.actor.onBehalfOfUserId && !currentPluginInteractionOrigin()?.agentId
            ? await duetResetMetadata(db, chatWakePrefetch.agent, userId) : undefined,
          req.body.pageContext,
        );
        const pregeneratedChatCommentId = randomUUID();
        const chatTxOutcome = await db.transaction(async (tx) => {
          const txDb = tx as unknown as Db;
          // Dispatch `issues FOR UPDATE` onto `tx` synchronously BEFORE starting
          // `readInteractiveCommentDirectClaimWaveInTx` (which acquires the per-agent
          // advisory lock), preserving the canonical `issue lock -> agent lock` order.
          const lockedRowsPromise = tx
            .select({
              id: issueRows.id,
              companyId: issueRows.companyId,
              status: issueRows.status,
              assigneeAgentId: issueRows.assigneeAgentId,
              conversationAgentId: issueRows.conversationAgentId,
              conversationUserId: issueRows.conversationUserId,
              executionRunId: issueRows.executionRunId,
              workspacePendingSelection: issueRows.workspacePendingSelection,
              originKind: issueRows.originKind,
              projectId: issueRows.projectId,
              projectWorkspaceId: issueRows.projectWorkspaceId,
              executionWorkspaceSettings: issueRows.executionWorkspaceSettings,
              hasUnadmittedChatWakeup: sql<boolean>`(${unadmittedChatWakeupCondition(
                issueRows.id,
                issueRows.companyId,
              )})`,
              hasExternalChatConversation: sql<boolean>`exists (
                select 1 from ${chatConversations} cc
                where cc.company_id = ${issueRows.companyId}
                  and cc.issue_id = ${issueRows.id}
              )`,
              hasPendingThreadInteraction: sql<boolean>`exists (
                select 1 from ${issueThreadInteractions} pending_ti
                where pending_ti.company_id = ${issueRows.companyId}
                  and pending_ti.issue_id = ${issueRows.id}
                  and pending_ti.status = 'pending'
              )`,
              hasPriorChatOwnerTurn: sql<boolean>`(
                exists (
                  select 1 from ${issueComments} prior_c
                  where prior_c.company_id = ${issueRows.companyId}
                    and prior_c.issue_id = ${issueRows.id}
                    and prior_c.author_type = 'user'
                    and prior_c.author_user_id = ${userId}
                    and not exists (
                      select 1 from ${issueThreadInteractions} skipped
                      where skipped.company_id = ${issueRows.companyId}
                        and skipped.issue_id = ${issueRows.id}
                        and skipped.kind = 'ask_user_questions'
                        and skipped.status = 'rejected'
                        and skipped.result->>'commentId' = prior_c.id::text
                    )
                )
                or exists (
                  select 1 from ${issueThreadInteractions} prior_i
                  where prior_i.company_id = ${issueRows.companyId}
                    and prior_i.issue_id = ${issueRows.id}
                    and prior_i.status = 'answered'
                    and prior_i.resolved_by_user_id = ${userId}
                )
              )`,
            })
            .from(issueRows)
            .where(
              and(
                eq(issueRows.id, issue.id),
                eq(issueRows.companyId, issue.companyId),
              ),
            )
            .for("update")
            .execute();
          const existingRowsPromise = tx
            .select()
            .from(issueComments)
            .where(
              and(
                eq(issueComments.issueId, issue.id),
                eq(issueComments.authorUserId, userId),
                eq(issueComments.clientRequestId, req.body.clientRequestId),
              ),
            )
            .execute();
          const deliveryLockRowsPromise =
            !isChatReset && chatWakePrefetch.eligible
              ? tx.execute(
                  sql`select pg_try_advisory_xact_lock(hashtextextended(${"conversation-delivery:" + issue.id}, 0)) as acquired`,
                )
              : Promise.resolve([] as Array<{ acquired?: boolean }>);
          const undeliveredRowsPromise =
            !isChatReset && chatWakePrefetch.eligible
              ? undeliveredConversationComments(txDb, issue.companyId, issue.id)
              : Promise.resolve([] as Array<{ id: string }>);
          const directWavePromise =
            !isChatReset && chatWakePrefetch.eligible
              ? heartbeat.readInteractiveCommentDirectClaimWaveInTx(
                  txDb,
                  chatWakePrefetch,
                  {
                    issueId: issue.id,
                    taskKey: issue.id,
                    isConversation: true,
                  },
                )
              : Promise.resolve(null);
          const [
            lockedRows,
            existingRows,
            deliveryLockRows,
            undeliveredRows,
            directWave,
          ] = await Promise.all([
            lockedRowsPromise,
            existingRowsPromise,
            deliveryLockRowsPromise,
            undeliveredRowsPromise,
            directWavePromise,
          ]);
          const lockedChat = lockedRows[0] ?? null;
          if (!lockedChat) throw notFound("Issue not found");
          const existing = existingRows[0] ?? null;
          if (existing) {
            const validatedExisting = svc.validateExistingBoardUserCommentRetry(
              existing,
              req.body.body,
              generalSettings.censorUsernameInLogs,
            );
            return {
              comment: validatedExisting,
              wasExisting: true,
              firstOwnerTurn: false,
              directClaimResult: null as {
                dispatchAfterCommit: () => Promise<void>;
              } | null,
            };
          }

          const canUseFastChatInsert =
            !hasChatAttachments &&
            !hasChatReplyTarget &&
            !lockedChat.hasExternalChatConversation &&
            !lockedChat.hasPendingThreadInteraction;
          if (!canUseFastChatInsert) {
            const saved = await svc.addComment(
              issue.id,
              req.body.body,
              { userId },
              {
                clientRequestId: req.body.clientRequestId,
                authorType: "user",
                attachmentIds: req.body.attachmentIds,
                replyToCommentId: req.body.replyToCommentId,
                ...(chatCommentMetadata ? { metadata: chatCommentMetadata } : {}),
                ...(validatedCommentKvLabels !== undefined
                  ? { kvLabels: validatedCommentKvLabels }
                  : {}),
                ...(validatedCommentSchemaBlocks.length > 0 ||
                req.body.schemaBlocks !== undefined
                  ? { schemaBlocks: validatedCommentSchemaBlocks }
                  : {}),
              },
              tx,
            );
            await logActivity(
              txDb,
              {
                companyId: issue.companyId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                action: "issue.comment_added",
                entityType: "issue",
                entityId: issue.id,
                details: { commentId: saved.id, identifier: issue.identifier },
              },
              publications,
              { redactor: activityRedactor },
            );
            return {
              comment: saved,
              wasExisting: false,
              firstOwnerTurn: false,
              directClaimResult: null,
            };
          }

          const canDirectClaimInChatTx =
            !isChatReset &&
            chatWakePrefetch.eligible &&
            Boolean(deliveryLockRows[0]?.acquired) &&
            undeliveredRows.length === 0;
          const directClaimPlan = canDirectClaimInChatTx
            ? heartbeat.buildInteractiveCommentDirectClaimWriteInTx(
                txDb,
                chatWakePrefetch,
                directWave,
                lockedChat,
                {
                  commentId: pregeneratedChatCommentId,
                  actorUserId: userId,
                  isConversation: true,
                  source: "on_demand",
                  triggerDetail: "manual",
                  reason: "issue_commented",
                  idempotencyKey: `conversation-comment:${pregeneratedChatCommentId}`,
                  payload: {
                    issueId: issue.id,
                    commentId: pregeneratedChatCommentId,
                  },
                  contextSnapshot: {
                    issueId: issue.id,
                    ...(lockedChat.projectId
                      ? { projectId: lockedChat.projectId }
                      : {}),
                    taskKey: issue.id,
                    commentId: pregeneratedChatCommentId,
                    wakeCommentId: pregeneratedChatCommentId,
                    wakeCommentIds: [pregeneratedChatCommentId],
                    source: "issue.comment",
                  },
                },
              )
            : null;

          // On warm follow-up turns (`hasPriorChatOwnerTurn === true`), a prior owner
          // turn was already committed before this statement began, so skip the
          // post-lock first-turn check completely (0 queries). When `false` (cold
          // first turn or concurrent racing first turns), re-verify under a fresh
          // post-lock snapshot via `emitChatStartedIfFirstOwnerTurn` so concurrent
          // first messages never double-count `chat.started`.
          if (!lockedChat.hasPriorChatOwnerTurn) {
            await emitChatStartedIfFirstOwnerTurn(tx, {
              issueId: issue.id,
              actor: { userId },
              commentIds: [pregeneratedChatCommentId],
            });
          }

          const [preparedChatComment, preparedChatActivity] = await Promise.all([
            svc.prepareFastLockedBoardUserCommentWrite(txDb, {
              id: pregeneratedChatCommentId,
              companyId: issue.companyId,
              issueId: issue.id,
              userId,
              body: req.body.body,
              censorUsernameInLogs: generalSettings.censorUsernameInLogs,
              clientRequestId: req.body.clientRequestId,
              metadata: chatCommentMetadata,
              ...(validatedCommentKvLabels !== undefined
                ? { kvLabels: validatedCommentKvLabels }
                : {}),
              ...(validatedCommentSchemaBlocks.length > 0 ||
              req.body.schemaBlocks !== undefined
                ? { schemaBlocks: validatedCommentSchemaBlocks }
                : {}),
              isConversation: true,
              updateIssueRecency: directClaimPlan === null,
            }),
            prepareTransactionalIssueActivityWrite(
              txDb,
              {
                companyId: issue.companyId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                action: "issue.comment_added",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  commentId: pregeneratedChatCommentId,
                  identifier: issue.identifier,
                },
              },
              publications,
              { redactor: activityRedactor },
            ),
            directClaimPlan
              ? directClaimPlan.prepareNotifications()
              : Promise.resolve(),
          ]);
          const [saved, , directClaimResult] = await Promise.all([
            preparedChatComment.executeInsert(),
            preparedChatActivity.executeInsert(),
            directClaimPlan
              ? directClaimPlan.executeWriteWave()
              : Promise.resolve(null),
          ]);
          return {
            comment: saved,
            wasExisting: false,
            firstOwnerTurn: false,
            directClaimResult,
          };
        });
        for (const publication of publications) publishActivity(publication);
        const comment = chatTxOutcome.comment;
        const hasChatBodyIssueReferences =
          extractIssueReferenceMatches(req.body.body).length > 0;
        if (!hasChatBodyIssueReferences) {
          issueReferencesSvc.noteNewPlainComment?.(comment.id);
        }
        if (chatTxOutcome.directClaimResult) {
          const dispatchPromise = chatTxOutcome.directClaimResult.dispatchAfterCommit();
          const syncPromise = hasChatBodyIssueReferences
            ? issueReferencesSvc.syncComment(comment.id)
            : Promise.resolve();
          const [, syncRes] = await Promise.allSettled([
            dispatchPromise,
            syncPromise,
          ]);
          if (syncRes.status === "rejected") throw syncRes.reason;
        } else {
          const chatPostCommitResults = await Promise.allSettled([
            issueReferencesSvc.syncComment(comment.id),
            deliverConversationComments(db, issue, heartbeat.wakeup),
          ]);
          for (const result of chatPostCommitResults) {
            if (result.status === "rejected") throw result.reason;
          }
        }
        res.status(201).json(comment);
        return;
      }
      await trialBlockCheckPromise;
      if (req.actor.type === "agent" && req.body.onBehalfOfUserId != null) {
        await auditAgentIssueCommentAttributionSpoof({
          db,
          req,
          issue,
          surface: "issue.comment.create",
          requestedValue: readNonEmptyString(req.body.onBehalfOfUserId),
        });
        await denyIssueWrite(
          req,
          res,
          issue,
          "issue_write_attribution_spoof_rejected",
        );
        return;
      }
      const commentAccessDecision = await assertAgentIssueCommentAllowed(
        req,
        res,
        issue,
      );
      if (!commentAccessDecision) return;
      const commentAuthorizationReason = issueWriteAuthorizationReason(
        req,
        commentAccessDecision,
      );
      if (
        !assertStructuredCommentFieldsAllowed(req, res, {
          presentation: req.body.presentation,
          metadata: req.body.metadata,
          pageContext: req.body.pageContext,
        })
      )
        return;
      if (req.actor.type === "board" && req.actor.userId && req.body.clientRequestId) {
        const [accepted] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
          eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
          eq(issueComments.authorUserId, req.actor.userId), eq(issueComments.clientRequestId, req.body.clientRequestId),
        ));
        if (accepted) {
          const receipt = await svc.addComment(issue.id, req.body.body, { userId: req.actor.userId }, {
            clientRequestId: req.body.clientRequestId, attachmentIds: req.body.attachmentIds,
            authorType: "user",
          });
          const userId = req.actor.userId;
          await completeIssueCommentReceipt(db, issueReferencesSvc, {
            companyId: issue.companyId, issueId: issue.id, commentId: receipt.id,
            activity: diff => ({
              companyId: issue.companyId, actorType: "user", actorId: userId,
              runId: receipt.createdByRunId,
              responsibleUserIdOverride: receipt.onBehalfOfUserId ?? userId,
              action: "issue.comment_added", entityType: "issue", entityId: issue.id,
              details: {
                commentId: receipt.id, bodySnippet: receipt.body.slice(0, 120),
                identifier: issue.identifier, issueTitle: issue.title,
                authorizationReason: commentAuthorizationReason, source: "comment_receipt_recovery",
                ...summarizeIssueReferenceActivityDetails({
                  addedReferencedIssues: diff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
                  removedReferencedIssues: diff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
                  currentReferencedIssues: diff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
                }),
              },
            }),
          });
          await externalObjectsSvc.syncCommentSafely(receipt.id);
          // A resent /swarm request answers with the same marker as its first send.
          const [marked] = await withAntigravitySwarmMarkers(db, issue.companyId, issue.id, [receipt]);
          res.status(201).json(marked);
          return;
        }
      }
      if (!(await assertBoardCommentNotPaused(req, res, issue))) return;
      const actor = getActorInfo(req);
      const keyedComment = req.actor.type === "board" && Boolean(req.actor.userId && req.body.clientRequestId);
      const hasBodyIssueReferences = extractIssueReferenceMatches(req.body.body).length > 0;
      const [closedExecutionWorkspace, commentPresentation, commentReferenceSummaryBefore] = await Promise.all([
        getClosedIssueExecutionWorkspace(issue),
        req.body.presentation !== undefined
          ? Promise.resolve(req.body.presentation)
          : deriveRecoveryCommentPresentation(
              req,
              issue.companyId,
              req.body.body,
            ),
        hasBodyIssueReferences || keyedComment
          ? issueReferencesSvc.listIssueReferenceSummary(issue.id)
          : Promise.resolve({ outbound: [], inbound: [] }),
      ]);
      const reopenRequested = req.body.reopen === true && !isConversation(issue);
      const resumeRequested = req.body.resume === true && !isConversation(issue);
      const interruptRequested = req.body.interrupt === true;
      const isClosed = isClosedIssueStatus(issue.status);
      const isBlocked = issue.status === "blocked";
      const crossIssueCommentOnlyGrant =
        isClosed &&
        (isDirectParentReportDecision(commentAccessDecision) ||
          (req.actor.type === "agent" &&
            issue.assigneeAgentId !== null &&
            issue.assigneeAgentId !== req.actor.agentId &&
            !reopenRequested &&
            !resumeRequested &&
            (isIssueMentionGrantDecision(commentAccessDecision) ||
              isDefaultOpenIssueWriteDecision(commentAccessDecision))));
      const effectiveReopenRequested = crossIssueCommentOnlyGrant
        ? false
        : reopenRequested;
      const effectiveResumeRequested = crossIssueCommentOnlyGrant
        ? false
        : resumeRequested;
      if (
        isClosed &&
        req.actor.type === "agent" &&
        issue.assigneeAgentId !== null &&
        issue.assigneeAgentId !== req.actor.agentId &&
        !crossIssueCommentOnlyGrant
      ) {
        if (
          !(await assertAgentIssueMutationAllowed(req, res, issue, {
            allowVisibleIssueWrite: true,
          }))
        )
          return;
      }
      if (
        effectiveResumeRequested === true &&
        !(await assertExplicitResumeIntentAllowed(req, res, issue, {
          resumeIntent: true,
        }))
      )
        return;
      if (
        effectiveResumeRequested !== true &&
        effectiveReopenRequested === true &&
        req.actor.type === "agent"
      ) {
        if (!(await assertExplicitResumeIntentAllowed(req, res, issue))) return;
      }
      const explicitMoveToTodoRequested =
        effectiveReopenRequested || effectiveResumeRequested === true;
      const scheduledRetryForHumanComment =
        shouldHumanCommentResumeInProgressScheduledRetry({
          hasComment: true,
          issueStatus: issue.status,
          assigneeAgentId: issue.assigneeAgentId,
          actorType: actor.actorType,
        })
          ? await svc.getCurrentScheduledRetry(issue.id)
          : null;
      let shouldResumeInProgressScheduledRetry =
        scheduledRetryForHumanComment?.status === "scheduled_retry" &&
        scheduledRetryForHumanComment.agentId === issue.assigneeAgentId;
      const assigneeSelfCommentOnTerminal =
        isAssigneeSelfCommentOnTerminalIssue({
          hasCommentBody: true,
          resumeRequested: resumeRequested === true,
          issueStatus: issue.status,
          assigneeAgentId: issue.assigneeAgentId,
          actorType: actor.actorType,
          actorId: actor.actorId,
        });
      const [claudeCodeRetryBlock, executionBlocker] = isBlocked
        ? await Promise.all([
            readTaskClaudeCodeRetryBlock(db, issue),
            getExecutionBlocker(db, issue.companyId, issue.id),
          ])
        : [null, null];
      const claudeCodeBlocksCommentWake = Boolean(claudeCodeRetryBlock);
      const effectiveMoveToTodoRequested =
        !assigneeSelfCommentOnTerminal &&
        !claudeCodeBlocksCommentWake &&
        !executionBlocker?.workspaceRepairRequired &&
        (explicitMoveToTodoRequested ||
          shouldImplicitlyMoveCommentedIssueToTodo({
            issueStatus: issue.status,
            assigneeAgentId: issue.assigneeAgentId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            actorRunId: actor.runId,
            checkoutRunId: issue.checkoutRunId,
            executionRunId: issue.executionRunId,
          }) ||
          shouldResumeInProgressScheduledRetry);
      const hasUnresolvedFirstClassBlockers =
        isBlocked && effectiveMoveToTodoRequested
          ? (await svc.getDependencyReadiness(issue.id))
              .unresolvedBlockerCount > 0
          : false;
      if (
        resumeRequested === true &&
        isBlocked &&
        hasUnresolvedFirstClassBlockers
      ) {
        res
          .status(409)
          .json({ error: "Issue follow-up blocked by unresolved blockers" });
        return;
      }
      if (
        effectiveMoveToTodoRequested &&
        !hasUnresolvedFirstClassBlockers &&
        !(await assertAgentMayLeaveBlocked(req, res, issue, "todo"))
      )
        return;
      if (
        !(await assertCrossIssueInfluenceWithinRunCap(
          req,
          res,
          issue,
          "comment",
        ))
      )
        return;
      // Reopen the closed isolated workspace only after every access, resume-intent,
      // blocker, and run-cap gate passes. A rejected comment must not rebuild and
      // republish the workspace as active, because the issue stays terminal and the
      // reaper then skips the leaked workspace.
      let reopenedWorkspace: Pick<ExecutionWorkspace, "id"> | null = null;
      let reopenedGeneration: number | null = null;
      if (closedExecutionWorkspace) {
        const reopenOutcome =
          await reopenClosedIssueExecutionWorkspaceOrRespond(
            req,
            res,
            issue,
            closedExecutionWorkspace,
            { deferForOtherTask: true },
          );
        if (reopenOutcome === null) {
          return;
        }
        // Install the guard only when this request set the reopen-pending flag. A
        // concurrent request that found the workspace already open must not clear
        // the flag that the actual reopener still owns.
        if (reopenOutcome.outcome === "reopened") {
          reopenedWorkspace = closedExecutionWorkspace;
          reopenedGeneration = reopenOutcome.generation;
        }
      }
      let reopened = false;
      let reopenFromStatus: string | null = null;
      let interruptedRunId: string | null = null;
      let currentIssue = issue;
      // Clear the reopen-pending flag if this comment leaves the issue terminal, so
      // the rebuilt worktree does not leak. A comment reopens the workspace but only
      // moves the issue out of the terminal state when it resumes the work. The
      // guard reads `currentIssue` when the response ends, so it covers a rejected
      // move, a thrown error, and a comment that keeps the issue terminal. It clears
      // only the fence this request installed, keyed by its generation.
      guardReopenedWorkspaceConsumption({
        req,
        res,
        issue,
        workspace: reopenedWorkspace,
        generation: reopenedGeneration,
        finalIssueStatus: () => currentIssue.status,
      });
      let issueBeforeCommentDecision = issue;
      let commentDecisionStageWakeup: ReturnType<
        typeof buildExecutionStageWakeup
      > | null = null;

      let scheduledRetrySupersededByComment = false;
      let cancelledScheduledRetryRunId: string | null = null;
      if (effectiveMoveToTodoRequested && shouldResumeInProgressScheduledRetry) {
        cancelledScheduledRetryRunId = await cancelScheduledRetrySupersededByComment({
          scheduledRetryRunId: scheduledRetryForHumanComment?.runId,
          issue,
          actor,
        });
        shouldResumeInProgressScheduledRetry = cancelledScheduledRetryRunId !== null;
      }
      if (
        effectiveMoveToTodoRequested &&
        (isClosed ||
          (isBlocked && !hasUnresolvedFirstClassBlockers) ||
          shouldResumeInProgressScheduledRetry)
      ) {
        scheduledRetrySupersededByComment =
          shouldResumeInProgressScheduledRetry &&
          issue.status === "in_progress";
        const reopenedIssue =
          typeof svc.updateBase === "function"
            ? await svc.updateBase(id, { status: "todo" })
            : await svc.update(id, { status: "todo" });
        if (!reopenedIssue) {
          res.status(404).json({ error: "Issue not found" });
          return;
        }
        reopened = isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers);
        reopenFromStatus = reopened ? issue.status : null;
        currentIssue = reopenedIssue;

        await logActivity(db, {
          companyId: currentIssue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: currentIssue.id,
          details: {
            status: "todo",
            ...(reopened
              ? { reopened: true, reopenedFrom: reopenFromStatus }
              : {}),
            ...(scheduledRetrySupersededByComment
              ? {
                  scheduledRetrySupersededByComment: true,
                  scheduledRetryRunId:
                    scheduledRetryForHumanComment?.runId ?? null,
                  ...(cancelledScheduledRetryRunId
                    ? { cancelledScheduledRetryRunId }
                    : {}),
                }
              : {}),
            source: "comment",
            ...(resumeRequested === true
              ? { resumeIntent: true, followUpRequested: true }
              : {}),
            identifier: currentIssue.identifier,
          },
        });
      }

      if (interruptRequested) {
        if (req.actor.type !== "board") {
          res.status(403).json({
            error:
              "Only users can interrupt active runs from issue comments",
          });
          return;
        }

        const runToInterrupt = await resolveActiveIssueRun(currentIssue);
        if (runToInterrupt) {
          const cancelled = await heartbeat.cancelRun(
            runToInterrupt.id,
            "Interrupted by a user comment",
            operatorInterruptCancelOptions({ issueId: currentIssue.id, actor }),
          );
          if (cancelled) {
            interruptedRunId = cancelled.id;
            await logActivity(db, {
              companyId: cancelled.companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "heartbeat.cancelled",
              entityType: "heartbeat_run",
              entityId: cancelled.id,
              issueId: currentIssue.id,
              details: {
                agentId: cancelled.agentId,
                source: "issue_comment_interrupt",
                issueId: currentIssue.id,
                cancellationKind: "operator_interrupted",
                operatorInterrupted: true,
              },
            });
          }
        }
      }

      const currentExecutionState = parseIssueExecutionState(
        currentIssue.executionState,
      );
      const currentExecutionPolicy = normalizeIssueExecutionPolicy(
        currentIssue.executionPolicy ?? null,
      );
      const shouldAutoApproveReviewComment =
        !isDirectMcpAgent(req) &&
        currentIssue.status === "in_review" &&
        currentExecutionState?.status === "pending" &&
        actorMatchesExecutionParticipant(
          actor,
          currentExecutionState.currentParticipant ?? null,
        ) &&
        isApprovalReviewComment(req.body.body);

      // Persist the comment and the auto-approval state transition atomically when both apply.
      // Without a single transaction, a 422 (or any error) thrown by the status update after the
      // comment is inserted would leave an orphan comment without the corresponding state change.
      let comment: Awaited<ReturnType<typeof svc.addComment>>;
      let fastResponseEnqueued = false;
      if (shouldAutoApproveReviewComment) {
        const transition = applyIssueExecutionPolicyTransition({
          issue: currentIssue,
          policy: currentExecutionPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: {
            agentId: actor.agentId ?? null,
            userId: actor.actorType === "user" ? actor.actorId : null,
          },
          commentBody: req.body.body,
        });
        const decisionId = transition.decision ? randomUUID() : null;
        if (decisionId) {
          const nextExecutionState = transition.patch.executionState;
          if (!nextExecutionState || typeof nextExecutionState !== "object") {
            throw new Error(
              "Execution policy decision patch is missing executionState",
            );
          }
          transition.patch.executionState = {
            ...nextExecutionState,
            lastDecisionId: decisionId,
          };
        }

        issueBeforeCommentDecision = currentIssue;
        const updatePatch = {
          ...transition.patch,
          status:
            typeof transition.patch.status === "string"
              ? transition.patch.status
              : "done",
          actorAgentId: actor.agentId ?? null,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
          ...(transition.workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
        };

        const commentOptions = {
          authorType:
            req.body.authorType ??
            (actor.actorType === "agent" ? "agent" : "user"),
          presentation: commentPresentation,
          metadata: mergeCommentPageContextMetadata(req.body.metadata, req.body.pageContext),
          attachmentIds: req.body.attachmentIds,
          ...(validatedCommentKvLabels !== undefined
            ? { kvLabels: validatedCommentKvLabels }
            : {}),
          ...(validatedCommentSchemaBlocks.length > 0 ||
          req.body.schemaBlocks !== undefined
            ? { schemaBlocks: validatedCommentSchemaBlocks }
            : {}),
          clientRequestId: actor.actorType === "user" ? req.body.clientRequestId : undefined,
          replyToCommentId: req.body.replyToCommentId,
          mirrorToSlack: actor.actorType === "user",
        };
        let txResult: {
          comment: Awaited<ReturnType<typeof svc.addComment>>;
          issue: NonNullable<Awaited<ReturnType<typeof svc.update>>>;
        };
        const postCommitActivityPublications: ActivityPublication[] = [];
        const postCommitIssueActions: IssuePostCommitAction[] = [];
        try {
          txResult = await db.transaction(async (tx) => {
            if (actor.actorType === "agent") {
              await assertLowTrustTaskWriteAllowed(
                tx,
                currentIssue.companyId,
                currentIssue,
                req.actor,
                { lockForUpdate: true },
              );
            }
            const insertedComment = await svc.addComment(
              id,
              req.body.body,
              {
                agentId: actor.agentId ?? undefined,
                userId: actor.actorType === "user" ? actor.actorId : undefined,
                runId: actor.runId,
                onBehalfOfUserId: authenticatedActorResponsibleUserId(req),
              },
              {
                ...commentOptions,
                authorizationReason: commentAuthorizationReason,
              },
              tx,
            );
            // The swarm request commits with its comment or not at all.
            if (swarmRequested && actor.actorType === "user") {
              await recordAntigravitySwarmRequest(tx as unknown as Db, {
                companyId: currentIssue.companyId, issueId: currentIssue.id, commentId: insertedComment.id, userId: actor.actorId,
              });
            }
            const updated =
              actor.actorType === "user" && currentIssue.status !== "done"
                ? await svc.update(
                    id,
                    updatePatch,
                    tx,
                    postCommitActivityPublications,
                    postCommitIssueActions,
                  )
                : await svc.update(
                    id,
                    updatePatch,
                    tx,
                    undefined,
                    postCommitIssueActions,
                  );
            // Throw (not return null) so drizzle rolls back the inserted comment when the issue
            // has been concurrently deleted between the initial fetch and the in-transaction update.
            if (!updated) throw new AutoApprovalIssueMissingError();

            if (transition.decision && decisionId) {
              await tx.insert(issueExecutionDecisions).values({
                id: decisionId,
                companyId: updated.companyId,
                issueId: updated.id,
                stageId: transition.decision.stageId,
                stageType: transition.decision.stageType,
                actorAgentId: actor.agentId ?? null,
                actorUserId: actor.actorType === "user" ? actor.actorId : null,
                outcome: transition.decision.outcome,
                body: transition.decision.body,
                createdByRunId: actor.runId ?? null,
              });
            }

            return { comment: insertedComment, issue: updated };
          });
        } catch (err) {
          if (err instanceof AutoApprovalIssueMissingError) {
            res.status(404).json({ error: "Issue not found" });
            return;
          }
          throw err;
        }
        for (const publication of postCommitActivityPublications)
          publishActivity(publication);
        await flushIssuePostCommitActions(postCommitIssueActions);
        comment = txResult.comment;
        currentIssue = txResult.issue;
        // Mirror the normal status-change audit trail: every other in_review -> done path
        // emits an `issue.updated` activity, so emit one here too for the auto-approval path.
        if (issueBeforeCommentDecision.status !== currentIssue.status) {
          await logActivity(db, {
            companyId: currentIssue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.updated",
            entityType: "issue",
            entityId: currentIssue.id,
            details: {
              status: currentIssue.status,
              identifier: currentIssue.identifier,
              source: "auto_approval_comment",
              _previous: { status: issueBeforeCommentDecision.status },
            },
          });
        }
        commentDecisionStageWakeup = buildExecutionStageWakeup({
          issueId: currentIssue.id,
          previousState: currentExecutionState,
          nextState: parseIssueExecutionState(currentIssue.executionState),
          interruptedRunId,
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      } else {
        const commentOptions = {
          authorType:
            req.body.authorType ??
            (actor.actorType === "agent" ? "agent" : "user"),
          presentation: commentPresentation,
          metadata: mergeCommentPageContextMetadata(req.body.metadata, req.body.pageContext),
          attachmentIds: req.body.attachmentIds,
          ...(validatedCommentKvLabels !== undefined
            ? { kvLabels: validatedCommentKvLabels }
            : {}),
          ...(validatedCommentSchemaBlocks.length > 0 ||
          req.body.schemaBlocks !== undefined
            ? { schemaBlocks: validatedCommentSchemaBlocks }
            : {}),
          clientRequestId: actor.actorType === "user" ? req.body.clientRequestId : undefined,
          replyToCommentId: req.body.replyToCommentId,
          mirrorToSlack: actor.actorType === "user",
          authorizationReason: commentAuthorizationReason,
        };
        const lowTrustAgentComment =
          actor.actorType === "agent" &&
          (await isActorLowTrustReview(db, currentIssue.companyId, req.actor, { issue: currentIssue }));
        const add = (dbOrTx: Db = db) =>
          svc.addComment(
            id,
            req.body.body,
            {
              agentId: actor.agentId ?? undefined,
              userId: actor.actorType === "user" ? actor.actorId : undefined,
              runId: actor.runId,
              onBehalfOfUserId: authenticatedActorResponsibleUserId(req),
            },
            {
              ...commentOptions,
              ...(lowTrustAgentComment || isDirectMcpAgent(req)
                ? {
                    beforeLockedWrite: async (tx: Db) => {
                      await lockAgentMcpMutation(tx, currentIssue.companyId, req.actor, "comment_task");
                      if (lowTrustAgentComment) await assertLowTrustTaskWriteAllowed(tx, currentIssue.companyId, currentIssue, req.actor);
                    },
                  }
                : {}),
            },
            dbOrTx,
          );
        const needsFastResponse = actor.actorType === "user" && currentIssue.assigneeAgentId && !["done", "cancelled", "backlog"].includes(currentIssue.status);
        const followsTask = resumeRequested && actor.actorType === "agent";
        const canTryFastBoardTaskDirectClaim = Boolean(
          supportsTransactionalDirectCommentClaim &&
          req.actor.type === "board" &&
          actor.actorType === "user" &&
          actor.actorId &&
          (req.body.authorType === undefined || req.body.authorType === "user") &&
          !isConversation(currentIssue) &&
          currentIssue.assigneeAgentId &&
          (currentIssue.status === "todo" || currentIssue.status === "in_progress") &&
          !swarmRequested &&
          !followsTask &&
          !claudeCodeBlocksCommentWake &&
          !scheduledRetrySupersededByComment &&
          !interruptedRunId &&
          !keyedComment &&
          !hasBodyIssueReferences &&
          !commentDecisionStageWakeup &&
          (req.body.attachmentIds?.length ?? 0) === 0 &&
          !req.body.replyToCommentId &&
          req.body.presentation === undefined &&
          commentPresentation == null,
        );
        let fastBoardTaskFallbackComment: Awaited<ReturnType<typeof add>> | null = null;
        if (canTryFastBoardTaskDirectClaim) {
          const targetAssigneeId = currentIssue.assigneeAgentId!;
          const precheckedExternalConversationStatePromise =
            (currentIssue as { externalConversationState?: "active" | "waiting" | null })
              .externalConversationState !== undefined
              ? Promise.resolve(
                  (currentIssue as { externalConversationState?: "active" | "waiting" | null })
                    .externalConversationState ?? null,
                )
              : typeof svc.getExternalConversationStateById === "function"
                ? svc.getExternalConversationStateById(currentIssue.id)
                : Promise.resolve(null);
          const [
            taskWakePrefetchResult,
            generalSettingsResult,
            activityRedactorResult,
            precheckedExternalStateAndGoalResult,
          ] = await Promise.allSettled([
            heartbeat.prefetchInteractiveCommentWake({
              agentId: targetAssigneeId,
              companyId: currentIssue.companyId,
              issueId: currentIssue.id,
              projectId: currentIssue.projectId,
              projectWorkspaceId: currentIssue.projectWorkspaceId,
              executionWorkspaceSettings: currentIssue.executionWorkspaceSettings,
              actorUserId: actor.actorId,
            }),
            instanceSettings.getGeneral(),
            createActivityDetailsRedactor(db),
            precheckedExternalConversationStatePromise.then(async (extState) => {
              if (extState) {
                return { externalConversationState: extState, hasSteerableGoal: false };
              }
              const goalProjection =
                typeof runnerGoals?.projection === "function"
                  ? await runnerGoals.projection(
                      currentIssue.companyId,
                      currentIssue.id,
                      targetAssigneeId,
                    )
                  : null;
              return {
                externalConversationState: extState,
                hasSteerableGoal: Boolean(
                  goalProjection?.goal && goalProjection.goal.status !== "complete",
                ),
              };
            }),
          ]);
          if (precheckedExternalStateAndGoalResult.status === "rejected") {
            throw precheckedExternalStateAndGoalResult.reason;
          }
          if (taskWakePrefetchResult.status === "rejected") throw taskWakePrefetchResult.reason;
          if (generalSettingsResult.status === "rejected") throw generalSettingsResult.reason;
          if (activityRedactorResult.status === "rejected") throw activityRedactorResult.reason;
          const taskWakePrefetch = taskWakePrefetchResult.value;
          const generalSettings = generalSettingsResult.value;
          const activityRedactor = activityRedactorResult.value;
          const precheckedExternalStateAndGoal = precheckedExternalStateAndGoalResult.value;
          (
            currentIssue as { externalConversationState?: "active" | "waiting" | null }
          ).externalConversationState =
            precheckedExternalStateAndGoal.externalConversationState;
          if (
            !precheckedExternalStateAndGoal.externalConversationState &&
            !precheckedExternalStateAndGoal.hasSteerableGoal
          ) {
            const taskDirectPublications: ActivityPublication[] = [];
            const pregeneratedTaskCommentId = randomUUID();
            const taskTxOutcome = await db.transaction(async (tx) => {
              const txDb = tx as unknown as Db;
              // Dispatch `issues FOR UPDATE` onto `tx` synchronously BEFORE starting
              // `readInteractiveCommentDirectClaimWaveInTx` (which acquires the per-agent
              // advisory lock), preserving the canonical `issue lock -> agent lock` order.
              const lockedRowsPromise = tx
                .select({
                  id: issueRows.id,
                  companyId: issueRows.companyId,
                  status: issueRows.status,
                  assigneeAgentId: issueRows.assigneeAgentId,
                  conversationAgentId: issueRows.conversationAgentId,
                  conversationUserId: issueRows.conversationUserId,
                  executionRunId: issueRows.executionRunId,
                  workspacePendingSelection: issueRows.workspacePendingSelection,
                  originKind: issueRows.originKind,
                  projectId: issueRows.projectId,
                  projectWorkspaceId: issueRows.projectWorkspaceId,
                  executionWorkspaceSettings: issueRows.executionWorkspaceSettings,
                  hasUnadmittedChatWakeup: sql<boolean>`(${unadmittedChatWakeupCondition(
                    issueRows.id,
                    issueRows.companyId,
                  )})`,
                  hasExternalChatConversation: sql<boolean>`exists (
                    select 1 from ${chatConversations} cc
                    where cc.company_id = ${issueRows.companyId}
                      and cc.issue_id = ${issueRows.id}
                  )`,
                  hasPendingThreadInteraction: sql<boolean>`exists (
                    select 1 from ${issueThreadInteractions} pending_ti
                    where pending_ti.company_id = ${issueRows.companyId}
                      and pending_ti.issue_id = ${issueRows.id}
                    and pending_ti.status = 'pending'
                  )`,
                })
                .from(issueRows)
                .where(
                  and(
                    eq(issueRows.id, currentIssue.id),
                    eq(issueRows.companyId, currentIssue.companyId),
                  ),
                )
                .for("update")
                .execute();
              const directWavePromise = heartbeat.readInteractiveCommentDirectClaimWaveInTx(
                txDb,
                taskWakePrefetch,
                {
                  issueId: currentIssue.id,
                  taskKey: currentIssue.id,
                  isConversation: false,
                },
              );
              const [lockedRows, directWave] = await Promise.all([
                lockedRowsPromise,
                directWavePromise,
              ]);
              const lockedTask = lockedRows[0] ?? null;
              if (
                !lockedTask ||
                lockedTask.hasExternalChatConversation ||
                lockedTask.hasPendingThreadInteraction
              ) {
                const saved = await add(txDb);
                if (
                  needsFastResponse &&
                  actor.actorType === "user" &&
                  currentIssue.assigneeAgentId &&
                  !["done", "cancelled", "backlog"].includes(currentIssue.status)
                ) {
                  await enqueueFastResponse(txDb, {
                    companyId: currentIssue.companyId,
                    issueId: currentIssue.id,
                    agentId: currentIssue.assigneeAgentId,
                    responsibleUserId: actor.actorId,
                    sourceCommentId: saved.id,
                    sourceKey: `comment:${saved.id}`,
                    acceptedAt: new Date(saved.createdAt),
                  });
                  fastResponseEnqueued = true;
                }
                return { comment: saved, directClaimResult: null };
              }

              const wakeProjectContext = lockedTask.projectId
                ? { projectId: lockedTask.projectId }
                : {};
              const wakeReason = reopened
                ? ("issue_reopened_via_comment" as const)
                : ("issue_commented" as const);
              const directClaimPlan =
                heartbeat.buildInteractiveCommentDirectClaimWriteInTx(
                  txDb,
                  taskWakePrefetch,
                  directWave,
                  lockedTask,
                  {
                    commentId: pregeneratedTaskCommentId,
                    actorUserId: actor.actorId,
                    isConversation: false,
                    source: "automation",
                    triggerDetail: "system",
                    reason: wakeReason,
                    payload: {
                      issueId: currentIssue.id,
                      commentId: pregeneratedTaskCommentId,
                      ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
                      mutation: "comment",
                      ...(resumeRequested === true
                        ? { resumeIntent: true, followUpRequested: true }
                        : {}),
                    },
                    contextSnapshot: {
                      issueId: currentIssue.id,
                      ...wakeProjectContext,
                      taskId: currentIssue.id,
                      commentId: pregeneratedTaskCommentId,
                      wakeCommentId: pregeneratedTaskCommentId,
                      source: reopened ? "issue.comment.reopen" : "issue.comment",
                      wakeReason,
                      ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
                      ...(resumeRequested === true
                        ? { resumeIntent: true, followUpRequested: true }
                        : {}),
                    },
                  },
                );
              if (!directClaimPlan) {
                const saved = await add(txDb);
                if (
                  needsFastResponse &&
                  actor.actorType === "user" &&
                  currentIssue.assigneeAgentId &&
                  !["done", "cancelled", "backlog"].includes(currentIssue.status)
                ) {
                  await enqueueFastResponse(txDb, {
                    companyId: currentIssue.companyId,
                    issueId: currentIssue.id,
                    agentId: currentIssue.assigneeAgentId,
                    responsibleUserId: actor.actorId,
                    sourceCommentId: saved.id,
                    sourceKey: `comment:${saved.id}`,
                    acceptedAt: new Date(saved.createdAt),
                  });
                  fastResponseEnqueued = true;
                }
                return { comment: saved, directClaimResult: null };
              }

              const [
                preparedTaskComment,
                preparedTaskActivity,
              ] = await Promise.all([
                svc.prepareFastLockedBoardUserCommentWrite(txDb, {
                  id: pregeneratedTaskCommentId,
                  companyId: currentIssue.companyId,
                  issueId: currentIssue.id,
                  userId: actor.actorId,
                  body: req.body.body,
                  censorUsernameInLogs: generalSettings.censorUsernameInLogs,
                  metadata: commentOptions.metadata,
                  ...(validatedCommentKvLabels !== undefined
                    ? { kvLabels: validatedCommentKvLabels }
                    : {}),
                  ...(validatedCommentSchemaBlocks.length > 0 ||
                  req.body.schemaBlocks !== undefined
                    ? { schemaBlocks: validatedCommentSchemaBlocks }
                    : {}),
                  isConversation: false,
                  updateIssueRecency: false,
                }),
                prepareTransactionalIssueActivityWrite(
                  txDb,
                  {
                    companyId: currentIssue.companyId,
                    actorType: actor.actorType,
                    actorId: actor.actorId,
                    agentId: actor.agentId,
                    runId: actor.runId,
                    agentApiKeyId: actor.agentApiKeyId,
                    responsibleUserIdOverride:
                      authenticatedActorResponsibleUserId(req),
                    action: "issue.comment_added",
                    entityType: "issue",
                    entityId: currentIssue.id,
                    details: {
                      commentId: pregeneratedTaskCommentId,
                      bodySnippet: String(req.body.body ?? "").slice(0, 120),
                      identifier: currentIssue.identifier,
                      issueTitle: currentIssue.title,
                      authorizationReason: commentAuthorizationReason,
                      ...(resumeRequested === true
                        ? { resumeIntent: true, followUpRequested: true }
                        : {}),
                      ...(reopened
                        ? {
                            reopened: true,
                            reopenedFrom: reopenFromStatus,
                            source: "comment",
                          }
                        : {}),
                      ...summarizeIssueReferenceActivityDetails({
                        addedReferencedIssues: [],
                        removedReferencedIssues: [],
                        currentReferencedIssues: [],
                      }),
                    },
                  },
                  taskDirectPublications,
                  { redactor: activityRedactor },
                ),
                directClaimPlan.prepareNotifications(),
              ]);
              const [saved, , directClaimResult] = await Promise.all([
                preparedTaskComment.executeInsert(),
                preparedTaskActivity.executeInsert(),
                directClaimPlan.executeWriteWave(),
              ]);
              return { comment: saved, directClaimResult };
            });
            if (taskTxOutcome.directClaimResult) {
              const directComment = taskTxOutcome.comment;
              for (const publication of taskDirectPublications) {
                publishActivity(publication);
              }
              issueReferencesSvc.noteNewPlainComment?.(directComment.id);
              const postDirectResults = await Promise.allSettled([
                taskTxOutcome.directClaimResult.dispatchAfterCommit(),
                needsFastResponse
                  ? db
                      .transaction((tx) =>
                        enqueueFastResponse(tx as unknown as Db, {
                          companyId: currentIssue.companyId,
                          issueId: currentIssue.id,
                          agentId: targetAssigneeId,
                          responsibleUserId: actor.actorId,
                          sourceCommentId: directComment.id,
                          sourceKey: `comment:${directComment.id}`,
                          acceptedAt: new Date(directComment.createdAt),
                        }),
                      )
                      .catch(() =>
                        logger.warn(
                          { issueId: currentIssue.id },
                          "fast response admission unavailable",
                        ),
                      )
                  : Promise.resolve(),
                issueReferencesSvc.syncComment(directComment.id),
                externalObjectsSvc.syncCommentSafely(directComment.id),
                queueTaskWatchdogEvaluation(currentIssue, actor.runId),
              ]);
              for (const result of postDirectResults) {
                if (result.status === "rejected") throw result.reason;
              }
              res.status(201).json(directComment);
              return;
            }
            fastBoardTaskFallbackComment = taskTxOutcome.comment;
          }
        }
        comment =
          fastBoardTaskFallbackComment ??
          (needsFastResponse || swarmRequested || followsTask ? await db.transaction(async tx => {
            const saved = await add(tx as unknown as Db);
            if (followsTask) await followTaskFromChat(tx, currentIssue, actor);
            // The swarm request commits with its comment or not at all.
            if (swarmRequested && actor.actorType === "user") {
              await recordAntigravitySwarmRequest(tx as unknown as Db, {
                companyId: currentIssue.companyId, issueId: currentIssue.id, commentId: saved.id, userId: actor.actorId,
              });
            }
            if (needsFastResponse && actor.actorType === "user" && currentIssue.assigneeAgentId && !["done", "cancelled", "backlog"].includes(currentIssue.status)) {
              await enqueueFastResponse(tx as unknown as Db, { companyId: currentIssue.companyId, issueId: currentIssue.id, agentId: currentIssue.assigneeAgentId,
                responsibleUserId: actor.actorId, sourceCommentId: saved.id, sourceKey: `comment:${saved.id}`, acceptedAt: new Date(saved.createdAt) });
              fastResponseEnqueued = true;
            }
            return saved;
          }) : await add());
      }

      if (!fastResponseEnqueued && actor.actorType === "user" && currentIssue.assigneeAgentId && !["done", "cancelled", "backlog"].includes(currentIssue.status)) {
        await db.transaction(tx => enqueueFastResponse(tx as unknown as Db, { companyId: currentIssue.companyId, issueId: currentIssue.id, agentId: currentIssue.assigneeAgentId,
          responsibleUserId: actor.actorId, sourceCommentId: comment.id, sourceKey: `comment:${comment.id}`, acceptedAt: new Date(comment.createdAt) }))
          .catch(() => logger.warn({ issueId: currentIssue.id }, "fast response admission unavailable"));
      }

      const buildCommentActivity = (commentReferenceDiff: ReturnType<typeof issueReferencesSvc.diffIssueReferenceSummary>) => ({
        companyId: currentIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        responsibleUserIdOverride: authenticatedActorResponsibleUserId(req),
        action: "issue.comment_added",
        entityType: "issue",
        entityId: currentIssue.id,
        details: {
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          identifier: currentIssue.identifier,
          issueTitle: currentIssue.title,
          authorizationReason: commentAuthorizationReason,
          ...(isDirectParentReportDecision(commentAccessDecision)
            ? { directParentReportGrant: true }
            : {}),
          ...(resumeRequested === true
            ? { resumeIntent: true, followUpRequested: true }
            : {}),
          ...(reopened
            ? {
                reopened: true,
                reopenedFrom: reopenFromStatus,
                source: "comment",
              }
            : {}),
          ...(scheduledRetrySupersededByComment
            ? {
                scheduledRetrySupersededByComment: true,
                scheduledRetryRunId:
                  scheduledRetryForHumanComment?.runId ?? null,
                ...(cancelledScheduledRetryRunId
                  ? { cancelledScheduledRetryRunId }
                  : {}),
              }
            : {}),
          ...(interruptedRunId ? { interruptedRunId } : {}),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues:
              commentReferenceDiff.addedReferencedIssues.map(
                summarizeIssueRelationForActivity,
              ),
            removedReferencedIssues:
              commentReferenceDiff.removedReferencedIssues.map(
                summarizeIssueRelationForActivity,
              ),
            currentReferencedIssues:
              commentReferenceDiff.currentReferencedIssues.map(
                summarizeIssueRelationForActivity,
              ),
          }),
        },
      });
      const referenceAndActivityPromise = keyedComment
        ? completeIssueCommentReceipt(db, issueReferencesSvc, {
            companyId: currentIssue.companyId,
            issueId: currentIssue.id,
            commentId: comment.id,
            referenceSummaryBefore: commentReferenceSummaryBefore,
            activity: buildCommentActivity,
          })
        : hasBodyIssueReferences
          ? issueReferencesSvc
              .syncComment(comment.id)
              .then(() => issueReferencesSvc.listIssueReferenceSummary(currentIssue.id))
              .then((commentReferenceSummaryAfter) => {
                const commentReferenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
                  commentReferenceSummaryBefore,
                  commentReferenceSummaryAfter,
                );
                return logActivity(db, buildCommentActivity(commentReferenceDiff));
              })
          : (() => {
              issueReferencesSvc.noteNewPlainComment?.(comment.id);
              return issueReferencesSvc
                .syncComment(comment.id)
                .then(() =>
                  logActivity(
                    db,
                    buildCommentActivity({
                      addedReferencedIssues: [],
                      removedReferencedIssues: [],
                      currentReferencedIssues: [],
                    }),
                  ),
                );
            })();
      const externalSyncPromise = externalObjectsSvc.syncCommentSafely(comment.id);
      const runActivityPromise = actor.runId
        ? heartbeat
            .reportRunActivity(actor.runId)
            .catch((err) =>
              logger.warn(
                { err, runId: actor.runId },
                "failed to clear detached run warning after issue comment",
              ),
            )
        : Promise.resolve();
      const swarmMarkersPromise = swarmRequested
        ? withAntigravitySwarmMarkers(db, currentIssue.companyId, currentIssue.id, [comment])
        : Promise.resolve([comment]);
      const postCommitFanoutPromises: Promise<unknown>[] = [
        referenceAndActivityPromise,
        externalSyncPromise,
        runActivityPromise,
        swarmMarkersPromise,
      ];
      for (const promise of postCommitFanoutPromises) {
        void promise.catch(() => {});
      }

      let goalCommentSteered: boolean;
      let expiredInteractions: Awaited<
        ReturnType<ReturnType<typeof issueThreadInteractionService>["expireRequestConfirmationsSupersededByComment"]>
      >;
      let commentIsFromAssigneeRun: boolean;
      let lostReviewPathRef: string | null = null;
      const inHandAssigneeIdForWake = currentIssue.assigneeAgentId;
      const prefetchedWakeHeldByWorkspacePromise =
        inHandAssigneeIdForWake && !claudeCodeBlocksCommentWake
          ? agentWakeHeldByWorkspace(db, {
              actorType: actor.actorType,
              companyId: currentIssue.companyId,
              issueId: currentIssue.id,
              assigneeAgentId: inHandAssigneeIdForWake,
            }).catch((err) => {
              logger.warn(
                { err, issueId: currentIssue.id, assigneeAgentId: inHandAssigneeIdForWake },
                "failed to prefetch workspace wake hold for comment wake decision",
              );
              return undefined;
            })
          : Promise.resolve(undefined);
      const canAttemptGoalSteering =
        Boolean(currentIssue.assigneeAgentId) &&
        !(actor.actorType === "agent" && actor.actorId === currentIssue.assigneeAgentId);
      const knownExternalConversationState =
        (currentIssue as { externalConversationState?: "active" | "waiting" | null }).externalConversationState !== undefined
          ? (currentIssue as { externalConversationState?: "active" | "waiting" | null }).externalConversationState ?? null
          : currentIssue === issue &&
              (issue as { externalConversationState?: "active" | "waiting" | null }).externalConversationState !== undefined
            ? (issue as { externalConversationState?: "active" | "waiting" | null }).externalConversationState ?? null
            : typeof svc.getExternalConversationStateById !== "function"
              ? ((issue as { externalConversationState?: "active" | "waiting" | null }).externalConversationState ?? null)
              : undefined;
      const externalConversationStatePromise =
        knownExternalConversationState !== undefined
          ? Promise.resolve(knownExternalConversationState)
          : canAttemptGoalSteering && typeof svc.getExternalConversationStateById === "function"
            ? svc.getExternalConversationStateById(currentIssue.id)
            : Promise.resolve(undefined);
      try {
        const [
          goalSteeredResult,
          expiredInteractionsResult,
          assigneeRunResult,
          revalidateRecoveryResult,
        ] = await Promise.allSettled([
          externalConversationStatePromise.then((externalConversationState) =>
            steerAutomaticGoalComment(
              externalConversationState !== undefined
                ? { ...currentIssue, externalConversationState }
                : currentIssue,
              actor,
              comment,
            ),
          ),
          issueThreadInteractionService(
            db,
          ).expireRequestConfirmationsSupersededByComment(currentIssue, comment, {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          }),
          commentWasCreatedByAssigneeRun(comment, currentIssue.assigneeAgentId),
          revalidateActiveSourceRecoveryAfterCommittedWrite({
            issue: currentIssue,
            trigger: "comment",
            actor,
            statusChanged: reopened || scheduledRetrySupersededByComment,
            resumeRequested: resumeRequested === true,
            reopened,
            blockedToTodoRecovery:
              reopened &&
              reopenFromStatus === "blocked" &&
              currentIssue.status === "todo",
          }),
        ]);
        // Always record activity for committed interaction expirations before checking
        // sibling rejections so a sibling failure cannot drop mutation audit entries.
        if (expiredInteractionsResult.status === "fulfilled") {
          const expiredLogPromise = logExpiredRequestConfirmations({
            issue: currentIssue,
            interactions: expiredInteractionsResult.value,
            actor,
            source: "issue.comment",
          });
          void expiredLogPromise.catch(() => {});
          postCommitFanoutPromises.push(expiredLogPromise);
        }
        if (goalSteeredResult.status === "rejected") throw goalSteeredResult.reason;
        if (expiredInteractionsResult.status === "rejected") throw expiredInteractionsResult.reason;
        if (assigneeRunResult.status === "rejected") throw assigneeRunResult.reason;
        if (revalidateRecoveryResult.status === "rejected") throw revalidateRecoveryResult.reason;
        goalCommentSteered = goalSteeredResult.value;
        expiredInteractions = expiredInteractionsResult.value;
        commentIsFromAssigneeRun = assigneeRunResult.value;
        if (
          currentIssue.status === "in_review" &&
          expiredInteractions.length > 0
        ) {
          const reviewAttention = await svc
            .listReviewAttention(currentIssue.companyId, [currentIssue])
            .then((map) => map.get(currentIssue.id));
          if (reviewAttention?.state === "stalled") {
            const expiredInteractionIds = expiredInteractions
              .map((interaction) => interaction.id)
              .sort();
            lostReviewPathRef =
              expiredInteractionIds.length === 1
                ? expiredInteractionIds[0]!
                : `interactions:${expiredInteractionIds.join(",")}`;
          }
        }
      } catch (err) {
        await Promise.allSettled(postCommitFanoutPromises);
        throw err;
      }

      const swarmWakeContext = swarmRequested ? { antigravitySwarmCommentId: comment.id } : {};

      // Merge all wakeups from this comment into one enqueue per agent to avoid duplicate runs.
      void (async () => {
        type WakeupRequest = NonNullable<
          Parameters<typeof heartbeat.wakeup>[1]
        >;
        const wakeups = new Map<
          string,
          { agentId: string; wakeup: WakeupRequest }
        >();
        const addWakeup = (agentId: string, wakeup: WakeupRequest) => {
          const wakeIssueId =
            wakeup.payload &&
            typeof wakeup.payload === "object" &&
            typeof wakeup.payload.issueId === "string"
              ? wakeup.payload.issueId
              : currentIssue.id;
          const key = `${agentId}:${wakeIssueId}`;
          if (wakeups.has(key)) return;
          wakeups.set(key, { agentId, wakeup });
        };
        const addDependencyResolvedWakeup = async (input: {
          agentId: string;
          dependentIssueId: string;
          resolvedBlockerIssueId: string;
          blockerIssueIds: string[];
          blockedTransitionAt?: Date | string | null;
        }) => {
          const idempotencyKey = buildIssueBlockersResolvedWakeStateKey({
            dependentIssueId: input.dependentIssueId,
            blockerIssueIds: input.blockerIssueIds,
            blockedTransitionAt: input.blockedTransitionAt,
          });
          try {
            const existingWake =
              await findExistingIssueBlockersResolvedWakeForReadyState(db, {
                companyId: currentIssue.companyId,
                dependentIssueId: input.dependentIssueId,
                blockerIssueIds: input.blockerIssueIds,
                blockedTransitionAt: input.blockedTransitionAt,
              });
            if (existingWake) return;
          } catch (err) {
            logger.warn(
              { err, issueId: input.dependentIssueId, idempotencyKey },
              "failed to check existing dependency wake before issue comment wake",
            );
          }
          addWakeup(input.agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: input.dependentIssueId,
              resolvedBlockerIssueId: input.resolvedBlockerIssueId,
              blockerIssueIds: input.blockerIssueIds,
              mutation: "comment",
            },
            idempotencyKey,
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: input.dependentIssueId,
              taskId: input.dependentIssueId,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source: "issue.blockers_resolved",
              resolvedBlockerIssueId: input.resolvedBlockerIssueId,
              blockerIssueIds: input.blockerIssueIds,
            },
          });
        };

        if (commentDecisionStageWakeup) {
          addWakeup(
            commentDecisionStageWakeup.agentId,
            commentDecisionStageWakeup.wakeup,
          );
        }

        // Re-fetch immediately before deciding whether to wake anyone: outside
        // the reopen/auto-approval branches above, `currentIssue` is still the
        // snapshot read before the comment was inserted, so a concurrent
        // close/unassign/reassign landing in that window would otherwise wake
        // the wrong (or no-longer-relevant) agent off stale state. The comment
        // is already committed, so a failed re-fetch is logged and falls back to
        // the in-hand snapshot rather than aborting this best-effort wake block.
        const inHandAssigneeId = currentIssue.assigneeAgentId;
        const [refetchedWakeIssue, prefetchedWakeHeldByWorkspace] = await Promise.all([
          getBaseIssueById(currentIssue.id).catch((err) => {
            logger.warn(
              { err, issueId: currentIssue.id },
              "failed to re-fetch issue for comment wake decision; falling back to in-hand snapshot",
            );
            return null;
          }),
          inHandAssigneeId && !goalCommentSteered && !claudeCodeBlocksCommentWake
            ? inHandAssigneeId === inHandAssigneeIdForWake
              ? prefetchedWakeHeldByWorkspacePromise
              : agentWakeHeldByWorkspace(db, {
                  actorType: actor.actorType,
                  companyId: currentIssue.companyId,
                  issueId: currentIssue.id,
                  assigneeAgentId: inHandAssigneeId,
                })
            : Promise.resolve(undefined),
        ]);
        const wakeIssueSnapshot = refetchedWakeIssue ?? currentIssue;
        const assigneeId = wakeIssueSnapshot.assigneeAgentId;
        const actorIsAgent = actor.actorType === "agent";
        const selfComment =
          (actorIsAgent && actor.actorId === assigneeId) ||
          commentIsFromAssigneeRun;
        // Re-derive closed-ness from the post-mutation issue so the auto-approval
        // transition (in_review -> done) suppresses a stale `issue_commented` wake
        // to the returnAssignee for an already-completed issue.
        // An explicit resume from the run that still owns this issue is redundant;
        // explicit resume from a completed prior run remains a valid new turn.
        const shouldWakeAssigneeForComment = shouldWakeAssigneeForIssueComment({
          selfComment,
          resumeRequested: resumeRequested === true,
          commentCreatedByRunId: comment.createdByRunId,
          issueAtCommentStart: issue,
          reopened,
          currentStatus: wakeIssueSnapshot.status,
        });
        const wakeHeldByWorkspace =
          assigneeId &&
          !goalCommentSteered &&
          !claudeCodeBlocksCommentWake &&
          shouldWakeAssigneeForComment
            ? prefetchedWakeHeldByWorkspace !== undefined && assigneeId === inHandAssigneeId
              ? prefetchedWakeHeldByWorkspace
              : await agentWakeHeldByWorkspace(db, {
                  actorType: actor.actorType,
                  companyId: currentIssue.companyId,
                  issueId: currentIssue.id,
                  assigneeAgentId: assigneeId,
                })
            : true;
        const wakeProjectContext = wakeIssueSnapshot.projectId
          ? { projectId: wakeIssueSnapshot.projectId }
          : {};
        if (
          assigneeId &&
          !goalCommentSteered &&
          !claudeCodeBlocksCommentWake &&
          shouldWakeAssigneeForComment &&
          !wakeHeldByWorkspace
        ) {
          if (reopened) {
            addWakeup(assigneeId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_reopened_via_comment",
              payload: {
                issueId: currentIssue.id,
                commentId: comment.id,
                reopenedFrom: reopenFromStatus,
                mutation: "comment",
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
              },
              requestedByActorType: actor.actorType,
              requestedByActorId: actor.actorId,
              contextSnapshot: {
                issueId: currentIssue.id,
                ...wakeProjectContext,
                taskId: currentIssue.id,
                commentId: comment.id,
                wakeCommentId: comment.id,
                ...swarmWakeContext,
                source: "issue.comment.reopen",
                wakeReason: "issue_reopened_via_comment",
                reopenedFrom: reopenFromStatus,
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
              },
            });
          } else {
            addWakeup(assigneeId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              payload: {
                issueId: currentIssue.id,
                commentId: comment.id,
                mutation: "comment",
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
                ...(lostReviewPathRef
                  ? {
                      reviewPathLost: true,
                      reviewPathConsumedRef: lostReviewPathRef,
                      reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
                    }
                  : {}),
              },
              requestedByActorType: actor.actorType,
              requestedByActorId: actor.actorId,
              contextSnapshot: {
                issueId: currentIssue.id,
                ...wakeProjectContext,
                taskId: currentIssue.id,
                commentId: comment.id,
                wakeCommentId: comment.id,
                ...swarmWakeContext,
                source: "issue.comment",
                wakeReason: "issue_commented",
                ...(resumeRequested === true
                  ? { resumeIntent: true, followUpRequested: true }
                  : {}),
                ...(interruptedRunId ? { interruptedRunId } : {}),
                ...(lostReviewPathRef
                  ? {
                      reviewPathLost: true,
                      reviewPathConsumedRef: lostReviewPathRef,
                      reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
                    }
                  : {}),
              },
            });
          }
        }

        const becameDone =
          issueBeforeCommentDecision.status !== "done" &&
          currentIssue.status === "done";
        if (becameDone) {
          const dependents = await svc.listWakeableBlockedDependents(
            currentIssue.id,
          );
          for (const dependent of dependents) {
            await addDependencyResolvedWakeup({
              agentId: dependent.assigneeAgentId,
              dependentIssueId: dependent.id,
              resolvedBlockerIssueId: currentIssue.id,
              blockerIssueIds: dependent.blockerIssueIds,
              blockedTransitionAt: dependent.blockedTransitionAt,
            });
          }
        }

        const becameTerminal =
          !["done", "cancelled"].includes(issueBeforeCommentDecision.status) &&
          ["done", "cancelled"].includes(currentIssue.status);
        if (becameTerminal) {
          const expiredInteractions = await issueThreadInteractionService(
            db,
          ).expirePendingInteractionsForTerminalIssue(currentIssue, {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          });
          await logExpiredRequestConfirmations({
            issue: currentIssue,
            interactions: expiredInteractions,
            actor,
            source: "issue.status_transition.issue_closed",
          });
          await destroyReusableSandboxLeasesForTerminalIssue(currentIssue);
        }
        if (becameTerminal && currentIssue.parentId) {
          const parent = await svc.getWakeableParentAfterChildCompletion(
            currentIssue.parentId,
          );
          if (parent) {
            addWakeup(parent.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_children_completed",
              payload: {
                issueId: parent.id,
                completedChildIssueId: currentIssue.id,
                childIssueIds: parent.childIssueIds,
                childIssueSummaries: parent.childIssueSummaries,
                onboardingCompletion: parent.onboardingCompletion,
                childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
              },
              requestedByActorType: actor.actorType,
              requestedByActorId: actor.actorId,
              contextSnapshot: {
                issueId: parent.id,
                taskId: parent.id,
                wakeReason: "issue_children_completed",
                source: "issue.children_completed",
                completedChildIssueId: currentIssue.id,
                childIssueIds: parent.childIssueIds,
                childIssueSummaries: parent.childIssueSummaries,
                onboardingCompletion: parent.onboardingCompletion,
                childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
              },
            });
          }
        }

        let hasExternalConversationState: boolean | null =
          await externalConversationStatePromise.then((state) =>
            state !== undefined ? Boolean(state) : null,
          );
        if (
          hasExternalConversationState === null &&
          currentIssue.identifier &&
          wakeups.size > 0 &&
          typeof svc.getExternalConversationStateById === "function"
        ) {
          const hasCurrentIssueWakeup = [...wakeups.values()].some(({ wakeup }) => {
            const wakeIssueId =
              wakeup.payload &&
              typeof wakeup.payload === "object" &&
              typeof wakeup.payload.issueId === "string"
                ? wakeup.payload.issueId
                : currentIssue.id;
            return wakeIssueId === currentIssue.id;
          });
          if (hasCurrentIssueWakeup) {
            try {
              hasExternalConversationState = Boolean(
                await svc.getExternalConversationStateById(currentIssue.id),
              );
            } catch (err) {
              logger.warn(
                { err, issueId: currentIssue.id },
                "failed to resolve external conversation state before issue comment wake",
              );
              for (const [wakeKey, entry] of wakeups.entries()) {
                const wakeIssueId =
                  entry.wakeup.payload &&
                  typeof entry.wakeup.payload === "object" &&
                  typeof entry.wakeup.payload.issueId === "string"
                    ? entry.wakeup.payload.issueId
                    : currentIssue.id;
                if (wakeIssueId === currentIssue.id) {
                  wakeups.delete(wakeKey);
                }
              }
            }
          }
        }
        for (const { agentId, wakeup } of wakeups.values()) {
          const wakeIssueId =
            wakeup.payload &&
            typeof wakeup.payload === "object" &&
            typeof wakeup.payload.issueId === "string"
              ? wakeup.payload.issueId
              : currentIssue.id;
          if (wakeIssueId === currentIssue.id && hasExternalConversationState && currentIssue.identifier) {
            wakeup.contextSnapshot = { ...wakeup.contextSnapshot, taskKey: currentIssue.identifier };
          }
          heartbeat
            .wakeup(agentId, wakeup)
            .then((wakeRun) => {
              if (actor.actorType === "agent" && wakeIssueId === currentIssue.id && wakeup.payload?.commentId === comment.id) {
                void steerChatFollowUp(db, queuedCommentQueue, { companyId: currentIssue.companyId, taskId: currentIssue.id,
                  commentId: comment.id, sourceRunId: comment.createdByRunId ?? null, actor })
                  .catch((err) => logger.warn({ err, issueId: currentIssue.id }, "failed to pass a chat follow-up into the running turn"));
              }
              if (wakeup.reason !== ISSUE_BLOCKERS_RESOLVED_WAKE_REASON || !wakeRun) return;
              const payload =
                wakeup.payload && typeof wakeup.payload === "object"
                  ? wakeup.payload
                  : {};
              const dependentIssueId =
                typeof payload.issueId === "string"
                  ? payload.issueId
                  : currentIssue.id;
              return logActivity(db, {
                companyId: currentIssue.companyId,
                actorType: "system",
                actorId: "issue_comment",
                agentId,
                runId: wakeRun.id,
                action: "issue.blockers_resolved_wake_emitted",
                entityType: "issue",
                entityId: dependentIssueId,
                details: {
                  source: wakeup.contextSnapshot?.source ?? "issue.comment",
                  wakeupRunId: wakeRun.id,
                  ...(actor.runId ? { triggerRunId: actor.runId } : {}),
                  idempotencyKey: wakeup.idempotencyKey ?? null,
                  resolvedBlockerIssueId:
                    typeof payload.resolvedBlockerIssueId === "string"
                      ? payload.resolvedBlockerIssueId
                      : null,
                  blockerIssueIds: Array.isArray(payload.blockerIssueIds)
                    ? payload.blockerIssueIds
                    : [],
                },
              });
            })
            .catch((err) =>
              logger.warn(
                { err, issueId: currentIssue.id, agentId },
                "failed to wake agent on issue comment",
              ),
            );
        }
      })();


      const watchdogPromise = queueTaskWatchdogEvaluation(currentIssue, actor.runId);
      void watchdogPromise.catch(() => {});
      postCommitFanoutPromises.push(watchdogPromise);
      const postCommitFanoutResults = await Promise.allSettled(postCommitFanoutPromises);
      for (const result of postCommitFanoutResults) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
      // The swarm marker comes from the request record committed with the comment.
      const [response] = await swarmMarkersPromise;
      res.status(201).json(response);
    },
  );

  router.post(
    "/issues/:id/feedback-votes",
    validate(upsertIssueFeedbackVoteSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type !== "board") {
        res
          .status(403)
          .json({ error: "Only users can vote on AI feedback" });
        return;
      }

      const actor = getActorInfo(req);
      const result = await feedback.saveIssueVote({
        issueId: id,
        targetType: req.body.targetType,
        targetId: req.body.targetId,
        vote: req.body.vote,
        reason: req.body.reason,
        authorUserId: req.actor.userId ?? "local-board",
        allowSharing: req.body.allowSharing === true,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.feedback_vote_saved",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          targetType: result.vote.targetType,
          targetId: result.vote.targetId,
          vote: result.vote.vote,
          hasReason: Boolean(result.vote.reason),
          sharingEnabled: result.sharingEnabled,
        },
      });

      if (result.consentEnabledNow) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "company.feedback_data_sharing_updated",
          entityType: "company",
          entityId: issue.companyId,
          details: {
            feedbackDataSharingEnabled: true,
            source: "issue_feedback_vote",
          },
        });
      }

      if (result.persistedSharingPreference) {
        const settings = await instanceSettings.get();
        const companyIds = await instanceSettings.listCompanyIds();
        await Promise.all(
          companyIds.map((companyId) =>
            logActivity(db, {
              companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "instance.settings.general_updated",
              entityType: "instance_settings",
              entityId: settings.id,
              details: {
                general: settings.general,
                changedKeys: ["feedbackDataSharingPreference"],
                source: "issue_feedback_vote",
              },
            }),
          ),
        );
      }

      // saveIssueVote has committed the export and notified its worker.
      // Return the saved vote without waiting for an upload or backlog.
      res.status(201).json(result.vote);
    },
  );

  router.get("/issues/:id/attachments", async (req, res) => {
    const issueId = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, issueId),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const attachments = await svc.listAttachments(issueId, issue.companyId);
    res.json(attachments.map(withContentPath));
  });

  router.post(
    "/companies/:companyId/issues/:issueId/attachments",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const issueId = req.params.issueId as string;
      assertCompanyAccess(req, companyId);
      const issue = await svc.getById(issueId);
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      if (issue.companyId !== companyId) {
        res.status(422).json({ error: "Issue does not belong to company" });
        return;
      }
      if (issue.conversationAgentId && req.actor.type === "board" && req.actor.userId !== issue.conversationUserId) {
        throw forbidden("Only the conversation owner can upload attachments");
      }
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;

      let spoolLease: RecordUploadSpoolLease;
      try {
        spoolLease = attachmentUploadSpoolLimiter.acquire(
          companyId,
          req.header("x-paperclip-spool-lease"),
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          res.setHeader("Retry-After", "5");
          res.status(429).json({
            error: err.message,
            code: "upload_spool_busy",
          });
          return;
        }
        throw err;
      }

      let tempDir: string | null = null;
      try {
        tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-issue-upload-"));
        let activeFileSizeLimit = MAX_ATTACHMENT_BYTES;
        const maxFileSizeLimit = Math.max(MAX_ATTACHMENT_BYTES, MAX_VIDEO_ATTACHMENT_BYTES);
        try {
          await runSingleFileUpload(
            req,
            res,
            tempDir,
            spoolLease,
            (incomingFile) => {
              const candidateContentType = normalizeUploadAttachmentContentType({
                contentType: incomingFile.mimetype,
                originalFilename: incomingFile.originalname,
                inferCommonExtensions: true,
                isAllowedContentType: (candidate) =>
                  candidate === SVG_CONTENT_TYPE || isAllowedContentType(candidate),
              });
              activeFileSizeLimit = isVideoAttachmentContentType(candidateContentType)
                ? MAX_VIDEO_ATTACHMENT_BYTES
                : MAX_ATTACHMENT_BYTES;
              return activeFileSizeLimit;
            },
            maxFileSizeLimit,
          );
        } catch (err) {
          if (err instanceof HttpError && err.status === 429) {
            res.setHeader("Retry-After", "5");
            res.status(429).json({
              error: err.message,
              code: "upload_spool_busy",
            });
            return;
          }
          if (err instanceof multer.MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
              res.status(422).json({
                error: `Attachment is larger than the ${formatAttachmentSize(activeFileSizeLimit)} limit`,
              });
              return;
            }
            res.status(400).json({ error: err.message });
            return;
          }
          throw err;
        }

        const file = (
          req as Request & {
            file?: SpooledUploadedFile;
          }
        ).file;
        if (!file) {
          res.status(400).json({ error: "Missing file field 'file'" });
          return;
        }
        const contentType = normalizeUploadAttachmentContentType({
          contentType: file.mimetype,
          originalFilename: file.originalname,
          inferCommonExtensions: true,
          isAllowedContentType: (candidate) =>
            candidate === SVG_CONTENT_TYPE || isAllowedContentType(candidate),
        });
        if (contentType !== SVG_CONTENT_TYPE && !isAllowedContentType(contentType)) {
          res.status(422).json({
            error: `Unsupported file type: ${contentType || "unknown"}`,
          });
          return;
        }
        if (file.size <= 0) {
          res.status(422).json({ error: "Attachment is empty" });
          return;
        }
        let sanitizedSvgBody: Buffer | null = null;
        if (contentType === SVG_CONTENT_TYPE) {
          if (file.size > MAX_SVG_SANITIZATION_BYTES) {
            res.status(422).json({
              error: `SVG file is larger than the ${formatAttachmentSize(MAX_SVG_SANITIZATION_BYTES)} sanitization limit`,
            });
            return;
          }
          const rawSvg = await readFile(file.path);
          const sanitized = sanitizeSvgBuffer(rawSvg);
          if (!sanitized || sanitized.length <= 0) {
            res.status(422).json({ error: "SVG could not be sanitized" });
            return;
          }
          sanitizedSvgBody = sanitized;
        }
        const parsedMeta = createIssueAttachmentMetadataSchema.safeParse(
          req.body ?? {},
        );
        if (!parsedMeta.success) {
          res.status(400).json({
            error: "Invalid attachment metadata",
            details: parsedMeta.error.issues,
          });
          return;
        }

        const actor = getActorInfo(req);
        const stored = sanitizedSvgBody
          ? await storage.putFile({
              companyId,
              namespace: `issues/${issueId}`,
              originalFilename: file.originalname || null,
              contentType,
              body: sanitizedSvgBody,
            })
          : await storage.putFile({
              companyId,
              namespace: `issues/${issueId}`,
              originalFilename: file.originalname || null,
              contentType,
              body: createReadStream(file.path),
              byteSize: file.size,
              sha256: file.sha256!,
              sourceFile: file.path,
            });

        let attachment: Awaited<ReturnType<typeof svc.createAttachment>>;
        try {
          attachment = await svc.createAttachment({
            issueId,
            issueCommentId: parsedMeta.data.issueCommentId ?? null,
            issueLevel: parsedMeta.data.issueLevel === true,
            provider: stored.provider,
            objectKey: stored.objectKey,
            contentType: stored.contentType,
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            originalFilename: stored.originalFilename,
            createdByAgentId: actor.agentId,
            createdByUserId: actor.actorType === "user" ? actor.actorId : null,
            createdByRunId: actor.runId,
          });
        } catch (err) {
          // A known 4xx means the registration transaction definitely rejected
          // the request, so the just-written object is orphaned and safe to
          // remove. An unexpected/database error is ambiguous: COMMIT may have
          // succeeded even if the response was lost, and deleting the object in
          // that case would corrupt a durable attachment row.
          if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
            try {
              await storage.deleteObject(companyId, stored.objectKey);
            } catch (cleanupErr) {
              logger.warn(
                { cleanupErr, companyId, issueId },
                "failed to remove stored object after attachment registration was rejected",
              );
            }
          }
          throw err;
        }

        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.attachment_added",
          entityType: "issue",
          entityId: issueId,
          details: {
            attachmentId: attachment.id,
            originalFilename: attachment.originalFilename,
            contentType: attachment.contentType,
            byteSize: attachment.byteSize,
          },
        });

        if (attachment.artifactWorkProductId) {
          await logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.work_product_created",
            entityType: "issue",
            entityId: issueId,
            details: {
              workProductId: attachment.artifactWorkProductId,
              type: "artifact",
              provider: "paperclip",
              source: "run_attachment_upload",
            },
          });
        }

        const {
          artifactWorkProductId: _artifactWorkProductId,
          ...attachmentResponse
        } = attachment;
        res.status(201).json(withContentPath(attachmentResponse));
      } finally {
        if (tempDir) {
          await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
        spoolLease.release();
      }
    },
  );

  router.get("/attachments/:attachmentId/content", async (req, res, next) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(
      req,
      res,
      svc.getAttachmentById(attachmentId),
      "Attachment not found",
    );
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const parsedThumbnailSize = parseAttachmentThumbnailSizeQuery(req.query.size);
    if (!parsedThumbnailSize.ok) {
      res.status(400).json({ error: "Invalid size query parameter" });
      return;
    }

    const forceDownload = parseBooleanQuery(req.query.download);
    const thumbnailOutcome = await tryServeAttachmentThumbnail({
      req,
      res,
      next,
      storage,
      attachment,
      requestedSize: parsedThumbnailSize.size,
      forceDownload,
      resolveResponseContentType: (objectContentType) =>
        resolveAttachmentResponseContentType({
          storedContentType: attachment.contentType,
          objectContentType,
          originalFilename: attachment.originalFilename,
        }),
    });
    if (thumbnailOutcome === "handled") return;

    const contentLength = attachment.byteSize;
    const range = parseAttachmentRangeHeader(
      typeof req.headers.range === "string" ? req.headers.range : undefined,
      contentLength,
    );
    res.setHeader("Accept-Ranges", "bytes");
    if (range.kind === "invalid") {
      res.setHeader("Content-Range", `bytes */${contentLength}`);
      res.status(416).end();
      return;
    }

    const object = await storage.getObject(
      attachment.companyId,
      attachment.objectKey,
      range.kind === "range"
        ? { range: { start: range.start, end: range.end } }
        : undefined,
    );
    const responseContentType = resolveAttachmentResponseContentType({
      storedContentType: attachment.contentType,
      objectContentType: object.contentType,
      originalFilename: attachment.originalFilename,
    });
    // Markdown bodies are stored as UTF-8; declare the charset so inline
    // (raw) views do not mojibake. SVG/inline checks below stay on the bare type.
    const isMarkdownResponse = isMarkdownAttachmentContent({
      contentType: responseContentType,
      originalFilename: attachment.originalFilename,
    });
    // Express formats filenames with an encoded Unicode parameter when needed.
    res.attachment(attachment.originalFilename ?? "attachment");
    res.setHeader(
      "Content-Type",
      isMarkdownResponse
        ? `${responseContentType}; charset=utf-8`
        : responseContentType,
    );
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const inlineSafe = isInlineAttachmentContentType(responseContentType);
    if (!inlineSafe) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    }
    const disposition = forceDownload || !inlineSafe ? "attachment" : "inline";
    res.setHeader(
      "Content-Disposition",
      String(res.getHeader("Content-Disposition")).replace(/^attachment;/, `${disposition};`),
    );

    object.stream.on("error", (err) => {
      next(err);
    });
    if (range.kind === "range") {
      const rangeLength = range.end - range.start + 1;
      res.status(206);
      res.setHeader("Content-Length", String(rangeLength));
      res.setHeader(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${contentLength}`,
      );
      object.stream.pipe(res);
      return;
    }

    res.setHeader(
      "Content-Length",
      String(contentLength || object.contentLength || 0),
    );
    object.stream.pipe(res);
  });

  router.delete("/attachments/:attachmentId", async (req, res) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(
      req,
      res,
      svc.getAttachmentById(attachmentId),
      "Attachment not found",
    );
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue)))
      return;

    await requireDeletionApproval(db, req.actor, {
      companyId: attachment.companyId, kind: "file", id: attachment.id, name: attachment.originalFilename,
    });

    let mcpCleanup: McpAttachmentCleanup | null = null;
    try {
      await storage.deleteObject(attachment.companyId, attachment.objectKey);
      mcpCleanup = await confirmMcpAttachmentCleanup(db, storage, attachment);
    } catch (err) {
      logger.warn(
        { err, attachmentId },
        "storage delete failed while removing attachment",
      );
    }

    const removed = await svc.removeAttachment(attachmentId, { mcpCleanup, actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null });
    if (!removed) {
      res.status(404).json({ error: "Attachment not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.attachment_removed",
      entityType: "issue",
      entityId: removed.issueId,
      details: {
        attachmentId: removed.id,
      },
    });

    res.json({ ok: true });
  });

  return router;
}
