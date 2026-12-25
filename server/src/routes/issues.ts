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
import { ISSUE_SUMMARIES_MAX_IDS, extractIssueReferenceMatches, issueChatBootstrapQuerySchema, issueSummariesQuerySchema, type IssueSummary } from "@paperclipai/shared";
import {
  createChatBootstrapConcurrencyLimiter,
  readIssueChatBootstrapItems,
  readRecentCommentWindowsWithSidecarsForIssues,
} from "../services/issue-chat-bootstrap.js";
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
import { recordCompletedHandoffRead, recordCompletedHandoffReads } from "../services/chat-completion-delivery.js";
import { recordDeclinedInteractionRead } from "../services/chat-interaction-outcome-report.js";
import { runRetainsIssueIdentity } from "../services/task-repository-acquisition.js";
import {
  getConversationByAgentRefWithReadState,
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
import { deliverConversationComments, heldConversationComments, isConversation } from "../services/agent-conversations.js";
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
import { isDeepStrictEqual } from "node:util";
import { Router, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { ChatChannelService } from "../services/chat-channels.js";
import { ANTIGRAVITY_SWARM_COMMAND, ANTIGRAVITY_SWARM_UNAVAILABLE, antigravitySwarmCommentRefusal, antigravitySwarmRequestFromComment, antigravitySwarmRequestRefusal, applyAntigravitySwarmMarkers, loadAntigravitySwarmCommentMarkers, loadAntigravitySwarmCommentMarkersForIssues, recordAntigravitySwarmRequest, withAntigravitySwarmMarkers } from "../services/antigravity-swarm.js";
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
  promoteQuarantinedSourceTrustForIssues,
} from "../services/low-trust-privacy.js";
import { logActivitiesBatch } from "../services/activity-log.js";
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
  type SchemaBlock,
  type IssueRelationIssueSummary,
  type IssueLockedStub,
  type IssueReviewPolicy,
  type IssueThreadInteractionCanonicalResolverPolicy,
  type IssueComment,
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
import { emitArtifactCreatedAfterCommit } from "../services/product-telemetry.js";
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
  MAX_ATTACHMENT_BYTES,
  normalizeContentType,
  normalizeUploadAttachmentContentType,
  SVG_CONTENT_TYPE,
} from "../attachment-types.js";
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
  buildPromotedSourceTrust,
  isLowTrustQuarantined,
  redactQuarantinedBodyForHigherTrust,
  resolveActorSourceTrustForIssue,
  LOW_TRUST_QUARANTINED_BODY,
  redactQuarantinedActivityRowsForAgent,
  sanitizeQuarantinedCommentForHigherTrust,
  sanitizeQuarantinedDocumentForHigherTrust,
  sanitizeQuarantinedRevisionForHigherTrust,
  sanitizeQuarantinedWorkProductForHigherTrust,
  stripLowTrustExecutionPolicyForPromotion,
} from "../services/source-trust.js";
import {
  LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH,
  resolveCoreTrustPreset,
  type TrustPresetResolution,
} from "../services/trust-preset-resolver.js";
import { externalObjectService } from "../services/external-objects.js";
import { getExternalChannelBindingSummary } from "../services/chat-channel-binding.js";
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
import {
  buildIssueBlockerDiagnosticsResponse,
  buildIssueSubtreeDiagnosticsResponse,
  buildIssueWakeDiagnosticsResponse,
  projectWakeDiagnosticReason,
} from "./issue-diagnostics.js";
import { readNonEmptyString, readObject } from "./issue-route-values.js";
import {
  hasIssueWorkspaceAuditChange,
  emptyWorkspaceNameMaps,
  summarizeIssueWorkspaceForActivity,
  buildIssueWorkspaceChangeActivityDetails,
  hasExecutionParticipant,
  hasScheduledMonitor,
  listSuccessfulRunHandoffStates,
  relationRecoveryActionMap,
  withRecoveryActionsOnRelationSummaries,
} from "./issue-workspace-activity.js";

import {
  ActivityExecutionParticipant,
  ActivityIssueRelationSummary,
  AutoApprovalIssueMissingError,
  ExecutionStageWakeContext,
  NormalizedExecutionPolicy,
  ParsedExecutionState,
  actorMatchesExecutionParticipant,
  buildExecutionStageWakeup,
  buildRequestItemVerdictsWakeIdempotencyKey,
  companySearchRateLimitActor,
  defaultCompanySearchRateLimiter,
  diffExecutionParticipants,
  isApprovalReviewComment,
  isAssigneeSelfCommentOnTerminalIssue,
  isClosedIssueStatus,
  isExplicitResumeCapableStatus,
  queueResolvedInteractionContinuationWakeup,
  readConfirmationResultForWake,
  readNativeCompletionReviewForWake,
  readPlanConfirmationTargetForIssue,
  readToolActionExecutionStatus,
  secretProposalExecutionErrorCode,
  shouldHumanCommentResumeInProgressScheduledRetry,
  shouldImplicitlyMoveCommentedIssueToTodo,
  summarizeIssueReferenceActivityDetails,
  summarizeIssueRelationForActivity,
  withdrawIssueThreadInteractionAndNotify,
} from "./issue-interaction-wakes.js";

export { projectWakeDiagnosticReason };
export { withdrawIssueThreadInteractionAndNotify } from "./issue-interaction-wakes.js";

import {
  assertActorMayWriteIssueScope,
  coordinateIssueListGet,
  estimatedJsonBytes,
  issueListRequestKey,
  logIssueListRequest,
  parseIssueListScopeQueryParam,
  parseIssueListUuidQueryParams,
  requestMatchesEtag,
  serializeCompactIssueList,
  setIssueListPaginationHeaders,
  subscribeIssueListInvalidation,
  type IssueListDiagnostics,
  type IssueListPagination,
  type IssueListPreparedResponse,
} from "./issue-list-cache.js";
import { registerIssueSearchRoutes } from "./issue-search-routes.js";
import { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";
import { registerIssueChatBootstrapRoutes } from "./issue-chat-bootstrap-routes.js";
import { registerIssueInboxRoutes } from "./issue-inbox-routes.js";
import { registerIssueListLabelRoutes } from "./issue-list-label-routes.js";
import { registerIssueContextDiagnosticsRoutes } from "./issue-context-diagnostics-routes.js";
import { registerIssueReadRecoveryRoutes } from "./issue-read-recovery-routes.js";
import { registerIssueRecoveryWorkspaceRoutes } from "./issue-recovery-workspace-routes.js";
import { registerIssueRecoveryResolveRoutes } from "./issue-recovery-resolve-routes.js";
import { registerIssueWorkProductRoutes } from "./issue-work-product-routes.js";
import { registerIssueDocumentReadRoutes } from "./issue-document-read-routes.js";
import { registerIssueAnnotationReactionRoutes } from "./issue-annotation-reaction-routes.js";
import { registerIssueDocumentWriteRoutes } from "./issue-document-write-routes.js";
import { createIssueArtifactReviewDocumentHelpers } from "./issue-artifact-review-document-helpers.js";
import { registerIssueWorkProductCreateRoutes } from "./issue-work-product-create-routes.js";
import { registerIssueWorkProductMutationRoutes } from "./issue-work-product-mutation-routes.js";
import { registerIssueInboxArchiveRoutes } from "./issue-inbox-archive-routes.js";
import { registerIssueApprovalRoutes } from "./issue-approval-routes.js";
import { registerIssueCreateRoutes } from "./issue-create-routes.js";
import { registerIssueChildCreateRoutes } from "./issue-child-create-routes.js";
import { registerIssueAcceptedPlanRoutes } from "./issue-accepted-plan-routes.js";
import { registerIssueMonitorRetryRoutes } from "./issue-monitor-retry-routes.js";
import { registerIssuePrivacyConstraintsRoutes } from "./issue-privacy-constraints-routes.js";
import { registerIssueAccessGrantsRoutes } from "./issue-access-grants-routes.js";
import { registerIssueStalledReviewRoutes } from "./issue-stalled-review-routes.js";
import { registerIssueTitleRoute } from "./issue-title-route.js";
import { createIssueStatusMutationHelpers } from "./issue-status-mutation-helpers.js";
import { registerIssueUpdateRoutes } from "./issue-update-routes.js";
import { registerIssueLifecycleRoutes } from "./issue-lifecycle-routes.js";
import { createIssueRecentCommentsHelper } from "./issue-recent-comments-helper.js";
import { registerIssueCommentsReadRoutes } from "./issue-comments-read-routes.js";
import { createIssueQueuedCommentHelpers } from "./issue-queued-comment-helpers.js";
import { registerIssueQueuedCommentRoutes } from "./issue-queued-comment-routes.js";
import { registerIssueConversationInteractionsRoutes } from "./issue-conversation-interactions-routes.js";
import { registerIssueInteractionAcceptRoutes } from "./issue-interaction-accept-routes.js";
import { registerIssueInteractionResponseRoutes } from "./issue-interaction-response-routes.js";
import { registerIssueInteractionDecisionRoutes } from "./issue-interaction-decision-routes.js";
import { registerIssueCommentMutationRoutes } from "./issue-comment-mutation-routes.js";
import { registerIssueFeedbackChatRoutes } from "./issue-feedback-chat-routes.js";
import { registerIssueCommentCreateRoutes } from "./issue-comment-create-routes.js";
import { registerIssueFeedbackVoteRoutes } from "./issue-feedback-vote-routes.js";
import { registerIssueAttachmentRoutes } from "./issue-attachment-routes.js";
import { registerIssueAttachmentContentRoutes } from "./issue-attachment-content-routes.js";
export {
  ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES,
  __clearIssueListResponseCacheForTests,
  __getIssueListResponseCacheSizeForTests,
} from "./issue-list-cache.js";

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
    targetRunId: z.string().min(1),
  });
const queuedCommentInterruptTargetSchema = queuedCommentMutationTargetSchema.extend({
  targetRunId: z.string().min(1).nullable(),
});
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

const promoteLowTrustOutputSchema = z.object({
  sourceArtifactKind: z.enum(["comment", "document", "work_product", "issue"]),
  sourceArtifactId: z.string().guid(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(8_000),
});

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
    pluginWorkerManager: opts.pluginWorkerManager,
  });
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
  const steerAutomaticGoalComment = createAutomaticGoalCommentSteering({
    readGoal: runnerGoals.projection,
    queueCommand: queueLiveRunnerPrpCommand,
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

  async function sourceTrustForActorWrite(
    issue: {
      id: string;
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
    },
    actor: ReturnType<typeof getActorInfo>,
  ) {
    return resolveActorSourceTrustForIssue({ db, issue, actor });
  }

  async function assertCrossIssueInfluenceWithinRunCap(
    req: Request,
    res: Response,
    issue: { id: string; identifier?: string | null; companyId: string },
    kind: CrossIssueInfluenceKind,
  ) {
    if (req.actor.type !== "agent") return true;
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

  async function shouldRedactLowTrustForHeartbeatContext(
    issue: {
      id: string;
      companyId: string;
      projectId?: string | null;
      executionPolicy?: unknown;
    },
    actor: ReturnType<typeof getActorInfo>,
  ) {
    // Board users are trusted reviewers and intentionally receive raw quarantined output for promotion decisions.
    if (actor.actorType !== "agent") return false;
    // Derive reader trust strictly from the reading agent, active run, and project — never from
    // the target issue's retained executionPolicy (a promoted low-trust issue retains its
    // low_trust_review executionPolicy, which must not exempt standard agents from redaction).
    const resolution = await resolveAgentTrustForIssue(
      {
        agentId: actor.agentId,
        runId: actor.runId,
      },
      issue.companyId,
      {
        companyId: issue.companyId,
        projectId: issue.projectId ?? null,
      },
    );
    if (resolution?.kind === "denied") {
      throw forbidden(resolution.detail);
    }
    if (resolution?.kind === "low_trust_review") return false;
    return true;
  }

  async function lookupLowTrustSourceArtifact(input: {
    issueId: string;
    artifactKind: "comment" | "document" | "work_product" | "issue";
    artifactId: string;
  }): Promise<SourceTrustMetadata | null> {
    if (input.artifactKind === "issue") {
      const row = await db
        .select({
          id: issueRows.id,
          companyId: issueRows.companyId,
          parentId: issueRows.parentId,
          sourceTrust: issueRows.sourceTrust,
        })
        .from(issueRows)
        .where(eq(issueRows.id, input.artifactId))
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      const sourceIssue = await db
        .select({ companyId: issueRows.companyId })
        .from(issueRows)
        .where(eq(issueRows.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue || row.companyId !== sourceIssue.companyId) return null;
      if (row.id !== input.issueId) {
        let cursor = row.parentId;
        let isDescendant = false;
        for (
          let depth = 0;
          cursor && depth < LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH;
          depth += 1
        ) {
          if (cursor === input.issueId) {
            isDescendant = true;
            break;
          }
          const parent = await db
            .select({
              id: issueRows.id,
              companyId: issueRows.companyId,
              parentId: issueRows.parentId,
            })
            .from(issueRows)
            .where(eq(issueRows.id, cursor))
            .then((rows) => rows[0] ?? null);
          if (!parent || parent.companyId !== row.companyId) return null;
          cursor = parent.parentId;
        }
        if (!isDescendant) return null;
      }
      return row?.sourceTrust ?? null;
    }

    if (input.artifactKind === "comment") {
      const row = await db
        .select({ sourceTrust: issueComments.sourceTrust })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.id, input.artifactId),
            eq(issueComments.issueId, input.issueId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      return row?.sourceTrust ?? null;
    }

    if (input.artifactKind === "document") {
      const row = await db
        .select({ sourceTrust: documents.sourceTrust })
        .from(issueDocuments)
        .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
        .where(
          and(
            eq(documents.id, input.artifactId),
            eq(issueDocuments.issueId, input.issueId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      return row?.sourceTrust ?? null;
    }

    const row = await db
      .select({ sourceTrust: issueWorkProducts.sourceTrust })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.id, input.artifactId),
          eq(issueWorkProducts.issueId, input.issueId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    return row?.sourceTrust ?? null;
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
    fileSizeLimit: number,
  ) {
    const upload = multer({
      storage: multer.memoryStorage(),
      // Curl and browser FormData send unlabelled filenames as UTF-8.
      defParamCharset: "utf8",
      limits: { fileSize: fileSizeLimit, files: 1 },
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
  ) {
    return access.decide({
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

  async function canUseIssueBreakGlass(req: Request, issue: { companyId: string }) {
    if (req.actor.type !== "board" || !req.actor.userId) return false;
    return db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, issue.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, req.actor.userId),
        eq(companyMemberships.status, "active"),
        inArray(companyMemberships.membershipRole, ["owner", "admin"]),
      ))
      .limit(1)
      .then((rows) => rows.length > 0);
  }

  async function recordIssueBreakGlassRead(
    req: Request,
    issue: Parameters<typeof decideIssueAccess>[1] & { identifier?: string | null },
  ) {
    const actor = getActorInfo(req);
    const occurredAt = new Date().toISOString();
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await issueService(txDb).addComment(
        issue.id,
        `A company administrator used audited break-glass access to read this private task at ${occurredAt}.`,
        {},
        {
          authorType: "system",
          presentation: {
            kind: "system_notice",
            tone: "warning",
            title: "Break-glass access used",
            detailsDefaultOpen: false,
            density: "compact",
          },
        },
      );
      await logActivity(txDb, {
        companyId: issue.companyId,
        actorType: "user",
        actorId: actor.actorId,
        agentId: null,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.break_glass_read",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          issueId: issue.id,
          occurredAt,
          acknowledgement: "breakGlass=true",
        },
      });
    });
  }

  async function assertIssueReadAllowed(
    req: Request,
    res: Response,
    issue: Parameters<typeof decideIssueAccess>[1] & { identifier?: string | null },
    options: { allowBreakGlass?: boolean; finalForAgents?: boolean } = {},
  ) {
    const decision = await decideIssueAccess(req, issue, "issue:read");
    if (decision.allowed) return true;
    if (
      options.allowBreakGlass === true
      && req.query.breakGlass === "true"
      && decision.reason === "deny_issue_private"
      && await canUseIssueBreakGlass(req, issue)
    ) {
      await recordIssueBreakGlassRead(req, issue);
      return true;
    }
    // Must match the missing-task body on the same route, or the 404 would
    // reveal that a private task exists.
    res.status(404).json(options.finalForAgents ? issueNotFoundBody(req) : { error: "Issue not found" });
    return false;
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
  ) {
    const decision = await access.decide({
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
    options: { allowVisibleIssueWrite?: boolean } = {},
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
    if (issue.status !== "in_progress") {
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
      relations.blockedBy?.map((relation: any) => relation.id) ?? [],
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
    input: { presentation?: unknown; metadata?: unknown },
  ) {
    const hasStructuredFields =
      input.presentation !== undefined || input.metadata !== undefined;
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
  registerIssueSearchRoutes({ access, actorCanReadCompanyScope, db, filterIssuesForActor, getSearchService, isTaskBridgeKeyActor, router, searchRateLimiter });
  const { stripIssueClaimTokenHash, resolveVisibleChannelPathsForIssues, resolveVisibleChannelPathForIssue, readIssueCore } = createIssueCoreReadHelpers({ db, documentsSvc, shouldRedactLowTrustForHeartbeatContext, workProductsSvc });

  const { readRecentComments } = createIssueRecentCommentsHelper({ db, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc });
  const { throwForQueuedCommentMutationError, buildQueuedCommentIssueContext, runQueuedCommentMutation } = createIssueQueuedCommentHelpers({});
  const { withoutGoogleReviewsForSupportSession, readChatBootstrapPayloads, readChatBootstrapPayload, prepareIssueListForActor, handleInboxMineSnapshot } = createIssueChatInboxHelpers({ access, activitySvc, actorCanReadCompanyScope, db, documentsSvc, filterIssuesForActor, heartbeat, issueRunPresence, opts, readIssueCore, readRecentComments, recoveryActionsSvc, redactIssueRelationEdgesOnRows, resolveVisibleChannelPathsForIssues, revalidateActiveSourceRecoveryForRead, runRedactions, shouldRedactLowTrustForHeartbeatContext, stripIssueClaimTokenHash, svc, toCompactIssue, withContentPath, workProductsSvc });

  const getConversationIssue = (req: Request, id: string) => {
    const receiptsSvc = conversationDecisionReceiptsService(db);
    if (typeof receiptsSvc.getConversationAccessContext !== "function") {
      return getIssueById(req, id);
    }
    return req.method === "GET"
      ? memoizeConversationAccessContext(req, id, () => receiptsSvc.getConversationAccessContext(id))
      : receiptsSvc.getConversationAccessContext(id);
  };

  const effectiveChatActor = (req: Request) =>
    req.actor.source === "mcp_oauth"
      ? { ...req.actor, isInstanceAdmin: false, ignoreInstanceAdmin: true }
      : req.actor;
  registerIssueChatBootstrapRoutes({ assertIssueReadAllowed, filterIssuesForActor, getIssueById, isTaskBridgeKeyActor, readChatBootstrapPayload, readChatBootstrapPayloads, router, svc });

  registerIssueInboxRoutes({ db, handleInboxMineSnapshot, router });

  registerIssueListLabelRoutes({ actorCanReadCompanyScope, db, filterIssuesForActor, isTaskBridgeKeyActor, opts, parseOptionalBooleanQuery, prepareIssueListForActor, resolveAgentTrustForIssue, router, svc });
  registerIssueContextDiagnosticsRoutes({ actorCanReadCompanyScope, assertIssueReadAllowed, assertIssueWriteInfluenceAllowed, compactIssueExecutionWorkspace, contextCompaction, db, decideIssueAccess, documentsSvc, executionWorkspacesSvc, filterIssuesForActor, getIssueById, getIssueReadAccessContext, recoveryActionsSvc, redactIssueRelationEdges, resolveIssueProjectAndGoal, resolveVisibleChannelPathForIssue, revalidateActiveSourceRecoveryForRead, router, runRedactions, runnerGoals, shouldRedactLowTrustForHeartbeatContext, svc, visibleIssueProject, withContentPath });

  registerIssueReadRecoveryRoutes({ TASK_RETRY_ANSWER_ADMISSION_WAIT_MS, access, assertAgentIssueMutationAllowed, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, canUseIssueBreakGlass, compactIssueExecutionWorkspace, compactIssueProject, db, decideIssueAccess, documentsSvc, executionWorkspacesSvc, getIssueById, getIssueReadAccessContext, heartbeat, issueReferencesSvc, lockedIssueStub, opts, projectsSvc, queueTaskWatchdogEvaluation, readIssueCore, recordAgentChildTaskRead, recordIssueBreakGlassRead, recoveryActionsSvc, rejectTaskWatchdogConfigMutation, requireAgentRunId, resolveIssueProjectAndGoal, resolveVisibleChannelPathForIssue, resolveVisibleIssueCreationSource, revalidateActiveSourceRecoveryForRead, router, shouldRedactLowTrustForHeartbeatContext, stripIssueClaimTokenHash, svc, taskWatchdogsSvc, workProductsSvc });
  registerIssueRecoveryWorkspaceRoutes({ access, assertIssueReadAllowed, db, decideIssueAccess, environmentRuntime, heartbeat, router, svc });
  const { assertMcpTaskParticipation, assertNativeRunKeepsOwnExecutionLock, nativeRunStatusReportedByFinish, assertAgentStatusChangeKeepsLiveRunBound } = createIssueStatusMutationHelpers({ activeExecutionParticipantAgentId, companiesSvc, db, heartbeat, issueWriteDenialLabels, runnerGoals, svc });
  registerIssueRecoveryResolveRoutes({ access, agentsSvc, assertAgentStatusChangeKeepsLiveRunBound, assertCrossIssueInfluenceWithinRunCap, assertInReviewReviewPath, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, assertNativeRunKeepsOwnExecutionLock, assertSafeRecoveryHandBackGates, db, decideIssueAccess, denyIssueWrite, enqueueRecoveryActionWakeup, flushIssuePostCommitActions, issueWriteDenialCodeForDecision, opts, projectsSvc, recoveryActionsSvc, requireAgentRunId, requireRecoveryActionAuthority, requireRecoverySourceMutationAuthority, router, routinesSvc, svc });

  registerIssueWorkProductRoutes({ assertAgentIssueMutationAllowed, assertIssueReadAllowed, db, externalObjectSummariesSchema, externalObjectsSvc, filterIssuesForActor, getIssueReadAccessContext, isTaskBridgeKeyActor, readableIssueIds, refreshExternalObjectsSchema, router, shouldRedactLowTrustForHeartbeatContext, svc, workProductsSvc });
  registerIssueDocumentReadRoutes({ annotationActorInput, annotationReactionViewer, assertAgentIssueMutationAllowed, assertIssueReadAllowed, db, documentAnnotationsSvc, documentsSvc, getIssueById, getIssueReadAccessContext, issueReferencesSvc, parseBooleanQuery, recordAgentChildTaskRead, router, shouldIncludeDocumentAnnotationComments, shouldIncludeDocumentAnnotations, shouldRedactLowTrustForHeartbeatContext, svc });

  registerIssueAnnotationReactionRoutes({ annotationActorInput, assertAgentIssueMutationAllowed, db, documentAnnotationsSvc, heartbeat, router, svc });

  registerIssueDocumentWriteRoutes({ assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, db, documentAnnotationsSvc, documentsSvc, externalObjectsSvc, getIssueReadAccessContext, issueReferencesSvc, logExpiredRequestConfirmations, queueExpiredInteractionReviewPathRecovery, revalidateActiveSourceRecoveryAfterCommittedWrite, router, shouldRedactLowTrustForHeartbeatContext, sourceTrustForActorWrite, svc });

  const { ensureArtifactReviewDocumentForWorkProduct, materializeArtifactReviewDocumentBestEffort } = createIssueArtifactReviewDocumentHelpers({ artifactReviewDocumentsSvc, db, externalObjectsSvc, issueReferencesSvc, revalidateActiveSourceRecoveryAfterCommittedWrite, svc, workProductsSvc });

  registerIssueWorkProductCreateRoutes({ assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, canonicalizePaperclipArtifactMetadata, db, materializeArtifactReviewDocumentBestEffort, requiresPaperclipAttachmentMetadata, resolveWorkProductCreatedByRunId, revalidateActiveSourceRecoveryAfterCommittedWrite, router, sourceTrustForActorWrite, svc, workProductsSvc });


  registerIssueWorkProductMutationRoutes({ assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, canonicalizePaperclipArtifactMetadata, db, ensureArtifactReviewDocumentForWorkProduct, getIssueReadAccessContext, heartbeat, lookupLowTrustSourceArtifact, materializeArtifactReviewDocumentBestEffort, promoteLowTrustOutputSchema, requiresPaperclipAttachmentMetadata, resolveWorkProductCreatedByRunId, revalidateActiveSourceRecoveryAfterCommittedWrite, router, shouldRedactLowTrustForHeartbeatContext, sourceTrustForActorWrite, svc, workProductsSvc });

  registerIssueInboxArchiveRoutes({ access, db, inboxArchiveBodySchema, router, svc });

  registerIssueApprovalRoutes({ assertAgentIssueMutationAllowed, assertApprovalMutationAllowedByRunContext, assertCanManageIssueApprovalLinks, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, db, getIssueReadAccessContext, issueApprovalsSvc, router, svc });
  registerIssueCreateRoutes({ access, agentsSvc, appendWatchdogDiscoveryContext, applyCreateIssueStatusDefault, assertCanAssignTasks, assertCanReuseCreatedIssue, assertIssueEnvironmentSelection, assertIssueReadAllowed, assertIssueWriteInfluenceAllowed, assertNoAgentDelegationCycle, assertTaskBridgeCreateAllowed, assertTaskWatchdogCreateIssueAllowed, authenticatedActorResponsibleUserId, buildCreateIssueActivityStatusDetails, companiesSvc, db, externalObjectsSvc, hasExplicitIssueWorkspaceCreateSelection, heartbeat, isOnboardingFirstTaskConflict, isSkillTestScopedActor, isTaskBridgeKeyActor, issueReferencesSvc, normalizeIssueAssigneeAgentReference, normalizeWatchdogDiscovery, projectsSvc, queueTaskWatchdogEvaluation, redactIssueReferenceEdges, resolveCreateAssignmentProjectId, resolveCreatedIssueExecutionPolicy, resolveRouteParentPlacement, resolveRunConversationAgentId, resolveRunDelegationParentDefault, resolveRunIssueWorkspaceInheritanceSource, resolveTaskWatchdogProductBugFollowUp, resolveVisibleChannelPathForIssue, router, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, stripIssueClaimTokenHash, svc, taskBridgeOriginForActor });

  registerIssueChildCreateRoutes({ access, applyCreateIssueStatusDefault, assertCanAssignTasks, assertCanReuseCreatedIssue, assertIssueEnvironmentSelection, assertIssueWriteInfluenceAllowed, assertNoAgentDelegationCycle, assertTaskBridgeCreateAllowed, assertTaskWatchdogCreateIssueAllowed, authenticatedActorResponsibleUserId, blockWatchdogParentOnCurrentChild, buildCreateIssueActivityStatusDetails, db, externalObjectsSvc, findCurrentSerializedWatchdogChild, heartbeat, isTaskBridgeKeyActor, mergeIssueBlockerIds, normalizeIssueAssigneeAgentReference, queueTaskWatchdogEvaluation, resolveCreateAssignmentProjectId, resolveCreatedIssueExecutionPolicy, resolveRouteParentPlacement, resolveVisibleChannelPathForIssue, resolveWatchdogFollowUpSerializationContext, router, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, stripIssueClaimTokenHash, svc, taskBridgeOriginForActor });

  registerIssueAcceptedPlanRoutes({ access, assertAgentIssueMutationAllowed, assertCanAssignTasks, assertIssueEnvironmentSelection, assertIssueReadAllowed, authenticatedActorResponsibleUserId, blockWatchdogParentOnCurrentChild, buildCreateIssueActivityStatusDetails, db, findCurrentSerializedWatchdogChild, getIssueReadAccessContext, heartbeat, mergeIssueBlockerIds, normalizeIssueAssigneeAgentReference, queueTaskWatchdogEvaluation, resolveWatchdogFollowUpSerializationContext, router, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, svc });

  registerIssueMonitorRetryRoutes({ access, assertIssueReadAllowed, db, decideIssueAccess, heartbeat, router, svc });

  registerIssuePrivacyConstraintsRoutes({ batchFilterReadableAndManageableIssues, computePublishableDescendants, db, resolveManagedIssueForPrivacy, router, svc });

  registerIssueAccessGrantsRoutes({ assertIssueGrantSubjectExists, assertIssueReadAllowed, batchFilterReadableAndManageableIssues, createIssueAccessGrantSchema, db, enrichIssueAccessGrants, resolveManagedIssueForPrivacy, revokeIssueAccessGrantSchema, router, svc });

  registerIssueStalledReviewRoutes({ db, enqueueStalledReviewDecisionWakeup, externalObjectsSvc, issueReferencesSvc, router, svc });

  registerIssueTitleRoute({ db, decideIssueAccess, denyIssueWrite, externalObjectsSvc, issueWriteDenialCodeForDecision, router, svc });


  registerIssueUpdateRoutes({ access, activeExecutionParticipantAgentId, agentWakeHeldByWorkspace, agentsSvc, assertAgentIssueCommentAllowed, assertAgentIssueMutationAllowed, assertAgentMayLeaveBlocked, assertAgentStatusChangeKeepsLiveRunBound, assertBoardCommentNotPaused, assertCanAssignTasks, assertCrossIssueInfluenceWithinRunCap, assertExplicitResumeIntentAllowed, assertInReviewReviewPath, assertIssueEnvironmentSelection, assertIssueReadAllowed, assertIssueWriteInfluenceAllowed, assertLowTrustControlPlaneDenied, assertMcpTaskParticipation, assertNativeRunKeepsOwnExecutionLock, auditAgentIssueCommentAttributionSpoof, authenticatedActorResponsibleUserId, batchFilterReadableAndManageableIssues, cancelScheduledRetrySupersededByComment, commentWasCreatedByAssigneeRun, companySkillsSvc, computePublishableDescendants, db, denyIssueWrite, destroyReusableSandboxLeasesForTerminalIssue, directParentReportDisabledForIssue, externalObjectsSvc, flushIssuePostCommitActions, getBaseIssueById, getClosedIssueExecutionWorkspace, guardReopenedWorkspaceConsumption, heartbeat, instanceSettings, issueReferencesSvc, issueWriteAuthorizationReason, loadRouteParentChain, logExpiredRequestConfirmations, nativeRunStatusReportedByFinish, normalizeIssueAssigneeAgentReference, operatorInterruptCancelOptions, prefersMinimalIssueUpdateResponse, projectsSvc, queueTaskWatchdogEvaluation, recoveryActionsSvc, redactIssueReferenceEdges, redactIssueRelationEdges, reopenClosedIssueExecutionWorkspaceOrRespond, requireRecoveryActionAuthority, requireRecoverySourceMutationAuthority, resolveActiveIssueRun, resolveAssignmentProjectId, resolveManagedIssueForPrivacy, resolveQueuedOutgoingAssigneeRun, resolveVisibleChannelPathForIssue, revalidateActiveSourceRecoveryAfterCommittedWrite, router, routinesSvc, sourceTrustForActorWrite, steerAutomaticGoalComment, stopRunnerGoalForOwnershipChange, stripIssueClaimTokenHash, svc, updateIssueRouteSchema });

  registerIssueLifecycleRoutes({ assertAgentIssueMutationAllowed, assertAgentMayLeaveBlocked, assertCanAssignTasks, companySkillsSvc, db, getClosedIssueExecutionWorkspace, guardReopenedWorkspaceConsumption, heartbeat, projectsSvc, queueTaskWatchdogEvaluation, reopenClosedIssueExecutionWorkspaceOrRespond, requireAgentRunId, router, storage, stripIssueClaimTokenHash, svc });


  registerIssueCommentsReadRoutes({ MAX_ISSUE_COMMENT_LIMIT, assertIssueReadAllowed, db, getIssueById, getIssueReadAccessContext, readRecentComments, router, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc });


  registerIssueQueuedCommentRoutes({ assertIssueReadAllowed, buildQueuedCommentIssueContext, db, decideIssueAccess, editQueuedCommentSchema, getQueuedCommentsIssueContext, heartbeat, operatorInterruptCancelOptions, queuedCommentDiscardDenial, queuedCommentInterruptTargetSchema, queuedCommentMutationTargetSchema, queuedCommentQueue, queuedCommentSteeringTargetSchema, reorderQueuedCommentsSchema, resolveActiveIssueRun, router, runQueuedCommentMutation, runRedactions, svc });


  registerIssueConversationInteractionsRoutes({ assertAgentIssueMutationAllowed, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, db, getConversationIssue, getIssueReadAccessContext, heartbeat, requireAgentRunId, router, svc, withoutGoogleReviewsForSupportSession });

  registerIssueInteractionAcceptRoutes({ assertSuggestedTaskEffectsAllowed, db, getIssueThreadInteractionResolutionAuthorization, heartbeat, opts, router, secretProposals, svc });

  registerIssueInteractionResponseRoutes({ db, getIssueThreadInteractionResolutionAuthorization, heartbeat, opts, questionResponseDeliveries, router, svc, withoutGoogleReviewsForSupportSession });

  registerIssueInteractionDecisionRoutes({ assertIssueReadAllowed, assertIssueThreadInteractionWithdrawalAllowed, assertPendingReviewInteractionVerdictAllowed, db, getIssueThreadInteractionResolutionAuthorization, heartbeat, router, svc });

  registerIssueCommentMutationRoutes({ assertAgentIssueMutationAllowed, assertIssueReadAllowed, buildQueuedCommentIssueContext, db, decisionTrainingSvc, documentAnnotationsSvc, externalObjectsSvc, getIssueReadAccessContext, isQueuedIssueCommentForActiveRun, issueReferencesSvc, queuedCommentDiscardDenial, queuedCommentQueue, resolveActiveIssueRun, router, runQueuedCommentMutation, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc });

  registerIssueFeedbackChatRoutes({ access, actorCanAccessCompany, actorCanReadCompanyScope, agentsSvc, db, effectiveChatActor, feedback, getIssueReadAccessContext, parseBooleanQuery, parseDateQuery, readChatBootstrapPayload, router, svc });

  registerIssueCommentCreateRoutes({ agentWakeHeldByWorkspace, assertAgentIssueCommentAllowed, assertAgentIssueMutationAllowed, assertAgentMayLeaveBlocked, assertBoardCommentNotPaused, assertCrossIssueInfluenceWithinRunCap, assertExplicitResumeIntentAllowed, assertStructuredCommentFieldsAllowed, auditAgentIssueCommentAttributionSpoof, authenticatedActorResponsibleUserId, cancelScheduledRetrySupersededByComment, commentWasCreatedByAssigneeRun, db, denyIssueWrite, deriveRecoveryCommentPresentation, destroyReusableSandboxLeasesForTerminalIssue, externalObjectsSvc, flushIssuePostCommitActions, getBaseIssueById, getClosedIssueExecutionWorkspace, guardReopenedWorkspaceConsumption, heartbeat, isDefaultOpenIssueWriteDecision, isDirectParentReportDecision, isIssueMentionGrantDecision, issueReferencesSvc, issueWriteAuthorizationReason, logExpiredRequestConfirmations, operatorInterruptCancelOptions, queueTaskWatchdogEvaluation, reopenClosedIssueExecutionWorkspaceOrRespond, resolveActiveIssueRun, revalidateActiveSourceRecoveryAfterCommittedWrite, router, sourceTrustForActorWrite, steerAutomaticGoalComment, svc });

  registerIssueFeedbackVoteRoutes({ db, feedback, instanceSettings, router, svc });

  registerIssueAttachmentRoutes({ assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, db, getIssueReadAccessContext, router, runSingleFileUpload, storage, svc, withContentPath });

  registerIssueAttachmentContentRoutes({ assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, db, parseAttachmentRangeHeader, parseBooleanQuery, resolveAttachmentResponseContentType, router, storage, svc });

  return router;
}
