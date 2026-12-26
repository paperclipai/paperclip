import { recordMcpAttachmentCleanup, type McpAttachmentCleanup } from "./public-mcp/upload-cleanup.js";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { instancePublicOrigin, mayContainInventedHostLink, relativizeInventedHostLinks } from "./agent-invented-host-links.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import type { IssueDisplayStatus, IssueInboxArchiveFilter } from "@paperclipai/shared";
import { issueDisplayStatusSql } from "./issue-display-status.js";
import { notifyStrandedAgentStatus, notifyActiveRunSilence } from "./live-run-recovery-notifications.js";
import { finishedIdleWake } from "./idle-work-proof.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyIssueGraphRecovery } from "./issue-recovery-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { notifyMergeConfirmationWork } from "./merged-pr-confirmation-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyNativeHarnessBackupExpiration } from "./native-harness-backup-expiration-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyNativeRecoveryNotices } from "./native-recovery-notice-notifications.js";
import { notifyNativeRunProjection } from "./native-run-projection-notifications.js";
import { notifyNativeResultCommit } from "./native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization } from "./native-workspace-finalization-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyChatResponseAvailability } from "./chat-response-availability.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyDecisionTargetWork, notifyDecisionTargetIssueRemoval } from "./decision-targets.js";
import { assertOnboardingFirstTaskCreationAllowed, assertOnboardingFirstTaskDependenciesAllowed } from "./onboarding-first-task-admission.js";
import { readPersistedConfirmationDecision } from "./confirmation-decision.js";
import { resolveConnectionIntentContinuationSource, resolveItemVerdictContinuationWake } from "./chat-interaction-continuation.js";
import { insertIssueComment } from "./issue-comment-writes.js";
import { retryDeadlockVictim, retryTransientLockContention } from "./transient-lock-contention.js";
import { measureRunTransaction } from "./execution-transaction-timing.js";
import { readNativeMonitorSource } from "./native-runtime/native-monitor-delivery.js";
import { readNativeContinuationSource } from "./native-runtime/native-continuation-delivery.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { automaticReadRecoveryCleanupCondition, directHumanCommentCondition, humanCreatedIssueCondition, pendingUserRequestCondition, pendingUserRequestRowCondition, touchedByUserCondition, userParticipationActivityCondition } from "./issue-participation.js";
import { ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS, inboxArchiveReactivatedCondition } from "./issue-participation-candidates.js";
import { selectIssueListCandidatePage } from "./issue-list-candidates.js";
import {
  ISSUE_BATCH_CHUNK_CONCURRENCY,
  mapWithConcurrency,
  parseSqlTimestamp,
  readUserCommentStatsForIssues,
} from "./issue-comment-stats.js";
import { resolveConfiguredProjectDefaultWorkspaceId } from "./project-default-workspace.js";
import { deriveProjectDefaultWorkspaceBinding } from "./project-move-workspace-reconciliation.js";
import {
  assertTaskReassignmentStorageCompatible,
  evaluateAssigneeProjectStorageCompatibility,
  resolveEffectiveStorageProjectId,
} from "./task-assignee-storage-compatibility.js";
import { type AuthorizationActor, canActorReadIssuePrivacy, executionWorkspaceReadSqlCondition, issueReadSqlCondition, projectReadSqlCondition } from "./authorization.js";
import { LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH } from "./trust-preset-resolver.js";
import { assertExecutionWorkspaceRecordAccess, assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";
import { type TaskWorkspaceSelection, type TaskWorkspaceIntent } from "@paperclipai/shared";
import {
  executionWorkspaceService,
  selectEffectiveRuntimeServicesForExecutionWorkspace,
  toExecutionWorkspace,
  toExecutionWorkspaceRuntimeService,
} from "./execution-workspaces.js";
import { deriveProjectCodebase, toProjectWorkspace } from "./projects.js";
import { selectCurrentRuntimeServiceRows } from "./workspace-runtime-read-model.js";
import { notifyChatPublicationWork } from "./chat-work-notifications.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { requestRestorePointDeletion } from "./git-restore-point-ledger.js";
import { requestIssueConnectionContentDeletion } from "./tool-access/connections/issue-content-deletion.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { recordChatHandoff, recordAcceptedChatHandoff, lockAcceptedChatHandoffSource, recordChatCompletion, existingChatCompletionReply, acknowledgeChatCompletionReply } from "./chat-completion-delivery.js";
import { mirrorSlackBoardComment, slackBoardReplyBindings } from "./slack-board-messages.js";
import { compileSqlTemplate, executeUnsafeSql, getUnsafeSqlClient, preparedStatement, preparedStatements, type CompiledSqlTemplate } from "./prepared-statements.js";
import { agentRunWritesRevoked, assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { assertHandedOffRunTaskOwnership } from "../run-task-ownership.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { isDatabaseTransaction } from "./membership-read-cache.js";
import { externalConversationStateSql, nonIdleSlackIssueCondition, resumeSlackConversation } from "./slack-conversation-state.js";
import { documentService } from "./documents.js";
import { emitArtifactCreatedAfterCommit, emitTaskCreatedAfterCommit, emitTaskStatusTransitionAfterCommit, emitChatStartedIfFirstOwnerTurn } from "./product-telemetry.js";
import { resolveResponsibleUserIdForAssignmentUpdate } from "./issue-responsible-user.js";
import { hasUnfinishedBlockers } from "./issue-dependency-wakeups.js";
import {
  activeBlockerRunStatusCondition,
  blockerAttentionActiveWakeStatusCondition,
  explicitBlockerCandidateCondition,
  openChildBlockerCondition,
  probeBlockedRootsFastPath,
} from "./issue-blocker-attention-probe.js";
import { parseTaskSearch, taskSearchCtes, taskSearchScore } from "./task-search.js";
import {
  assertValidCreatedFromIssueId,
  createdFromIssueCondition,
} from "./issue-creation-origin.js";
import { loadRunBoundIssue } from "./issue-creation-source.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import type { ExecutionProjection } from "@paperclipai/shared";
import type { IssueParentAdjustment } from "@paperclipai/shared";
import {
  confirmPlacement,
  planIssueParentChange,
  resolveNewTaskParent,
  withParentAdjustment,
  type IssueParentDepthPolicy,
} from "./issue-hierarchy.js";
import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { isExplicitContinuationRetryClaim } from "./explicit-continuation-retry-claim.js";
import { nativeManualAdmissionHoldsExecution } from "./native-runtime/native-runner-ownership.js";
import { markdownToPlainText, parseMarkdown } from "chat";
import { createExternalReviewWaitReader, type ExternalReviewWaitReader } from "./native-runtime/external-review-wait.js";
import { reconcileDependentsForEntityInTx } from "./coordination/evaluation.js";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatMessageLinks,
  chatPublications,
  chatVoiceSessions,
  agentWakeupRequests,
  agents,
  authUsers,
  approvals,
  assets,
  channels,
  companies,
  companyMemberships,
  documentRevisions,
  documents,
  issueRequirementLinks,
  recordRequirements,
  records as companyRecords,
  requirements as coordinationRequirements,
  goals,
  heartbeatRuns,
  routineRuns,
  executionWorkspaces,
  externalObjectMentions,
  issueApprovals,
  issueAccessGrants,
  issueAttachments,
  issueCreateIdempotencyKeys,
  issueInboxArchives,
  issueLabels,
  issueWatchdogs,
  issuePlanDecompositions,
  issueRecoveryActions,
  issueRelations,
  issueComments,
  issueDocuments,
  issueQuestionResponseDeliveries,
  issueWorkProducts,
  issueReadStates,
  issueThreadInteractions,
  toolActionRequests,
  toolActionDeliveries,
  toolInvocations,
  issues,
  labels,
  pluginManagedResources,
  plugins,
  projectGoals,
  projectWorkspaces,
  projects,
  toolConnections,
  workspaceOperations,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import type {
  AcceptedPlanDecomposition,
  ExecutionWorkspace,
  IssueBlockerStalledWakeContext,
  IssueComment,
  IssueCommentAuthorType,
  IssueCommentMetadata,
  IssueCommentPresentation,
  IssueBlockerAttention,
  IssueReviewAttention,
  IssueBlockedInboxAttention,
  IssueBlockedInboxIssueRef,
  IssueRelationIssueSummary,
  IssueScope,
  IssueWatchdogSummary,
  LabelFilterExpr,
  LowTrustBoundary,
  ProjectExecutionWorkspacePolicy,
  ProjectGoalRef,
  ProjectManagedByPlugin,
  ProjectWorkspace,
  SchemaBlock,
  SuccessfulRunHandoffState,
  CreateIssueLabel,
  UpdateIssueLabel,
  WorkspaceRuntimeService,
} from "@paperclipai/shared";
import {
  clampIssueRequestDepth,
  deriveDefaultIssueScope,
  deriveProjectUrlKey,
  effectiveLabelCatalogKey,
  extractAgentMentionIds,
  extractProjectMentionIds,
  isReservedKvLabelKey,
  issueCommentAuthorTypeSchema,
  issueCommentMetadataSchema,
  issueCommentPresentationSchema,
  isAgentCreatedIssue,
  isUuidLike,
  mergeLegacyLabelsIntoKvLabels,
  normalizeIssueIdentifier as normalizeIssueReferenceIdentifier,
  normalizeLabelNameToKvKey,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { isAgentPositivelyLowTrust, teamContainsStandardTrustAgents } from "./low-trust-privacy.js";
import { isForeignKeyViolation, isUniqueViolation } from "../db-errors.js";
import { logger } from "../middleware/logger.js";
import { parseObject } from "../adapters/utils.js";
import {
  activeWakeupRequestStatusCondition,
  hydrateSuccessfulRunHandoffLiveness,
} from "./successful-run-handoff-state.js";
import {
  defaultIssueExecutionWorkspaceSettingsForProject,
  gateProjectExecutionWorkspacePolicy,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  isUnrunnableWorktreeCombo,
  parseIssueExecutionWorkspaceSettings,
  parseProjectExecutionWorkspacePolicy,
  resolvePinnedIssueWorkspaceStrategyType,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
  type ParsedExecutionWorkspaceMode,
} from "./execution-workspace-policy.js";
import { mergeExecutionWorkspaceConfig } from "./execution-workspaces.js";
import {
  buildIndependentTaskWorkspaceSettings,
  isAncestorExecutionWorkspace,
  loadAncestorIssueIds,
  mergeExplicitWorkspaceSettings,
} from "./task-workspace-lineage.js";
import { hasChatRunOwnedProviderInteraction } from "./chat-interaction-arbitration.js";
import { readChatControlChronology } from "./chat-control-chronology.js";
import { authorizeChatConversationForBoundRun } from "./native-runtime/chat-attachment-reuse.js";
import {
  assertDurableChatWakeupReceipt,
  createDurableChatWakeupRequest,
} from "./durable-chat-wakeup.js";
import {
  authorizeNativeChatReviewPresentation,
  retryNativeChatReviewPresentation,
} from "./native-runtime/native-chat-review-presentation.js";
import {
  applyIssueExecutionPolicyTransition,
  assertExpectedExecutionStageMatch,
  buildInitialIssueMonitorFields,
  normalizeIssueExecutionPolicy,
} from "./issue-execution-policy.js";
import { assertQualityReviewPolicyMutation, assertQualityReviewPolicyReuse, assertRequiredQualityReviewComplete, requiredQualityReview } from "./required-quality-review.js";
import { instanceSettingsService } from "./instance-settings.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { redactSensitiveText } from "../redaction.js";
import {
  resolveIssueGoalId,
  resolveNextIssueGoalId,
} from "./issue-goal-fallback.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import {
  CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON,
  isExternalChatPresentationContext,
} from "./heartbeat-run-summary.js";
import {
  deriveIssueCommentRunLogAttribution,
  enrichIssueCommentsWithDb,
  readIssueCommentRunLogText,
  redactIssueComment,
} from "./issue-comment-enrichment.js";
import { conversationCommentLimit, recentReplyWindow, taskCommentLimit } from "./recent-comment-window.js";
export { deriveIssueCommentRunLogAttribution, readIssueCommentRunLogText };
import {
  DEFAULT_INSERT_CHUNK_ROWS,
  insertRowsInChunks,
} from "./batch-insert.js";
import type {
  ImportIssueRow,
  ImportIssueCommentRow,
  ImportIssueAttachmentRow,
} from "./import-write-types.js";
import {
  summarizeIssueWatchdog,
  upsertIssueWatchdogForIssue,
} from "./task-watchdogs.js";
import {
  isVerifiedIssueTreeControlInteractionWake,
  issueTreeControlService,
  type ActiveIssueTreePauseHoldGate,
} from "./issue-tree-control.js";
import {
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_ORIGIN_KINDS,
} from "./recovery/origins.js";
import {
  classifyIssueGraphLiveness,
  type IssueGraphLivenessInput,
  type IssueLivenessFinding,
} from "./recovery/issue-graph-liveness.js";
import {
  issueKvLabelFilterCondition,
  mergeIssueKvLabelsOrThrow,
  nonChatAndChannelIssueCondition,
  nonChatAndPassiveChannelCondition,
  parseScopeFilter,
  surfaceScopeCondition,
  visibleIssueCondition,
} from "./issue-visibility.js";
export { parseScopeFilter };
import {
  logActivity,
  persistActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import { buildIssueChanges } from "./issue-change-receipt.js";
import { ensurePersonalPrivateProject } from "./projects.js";
import { projectSafeChatPublication } from "./chat-publication-projection.js";
import {
  listIssueReviewAttentionMap,
  reviewAttentionNone,
  type IssueReviewAttentionInput,
  type ListReviewAttentionOptions,
} from "./issue-review-attention.js";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";
import { secretSafeTaskTitle } from "./task-title-secrets.js";
import {
  BLOCKER_ATTENTION_MAX_NODES,
  ensureAssignmentIssueAccessGrant,
  blockerAttentionRootSelect,
  activeRunMapForIssues,
  liveDescendantCountMapForIssues,
  summarizeIssueRelationRow,
  attachOwnedDraftImages,
  ensurePreviousResponsibleUserAccessGrant,
  terminalExplicitBlockersByRoot,
  listIssueBlockerAttentionMap,
  readIssueBlockerAttentionBatch,
  type IssueBlockerAttentionRoot,
  type ListBlockerAttentionOptions,
  type IssueBlockerAttentionInputNode,
  type LiveDescendantCounts,
} from "./issue-blocker-attention.js";
export {
  BLOCKER_ATTENTION_MAX_DEPTH,
  BLOCKER_ATTENTION_MAX_NODES,
  ensureAssignmentIssueAccessGrant,
  preloadBlockerAttentionGraph,
  type IssueBlockerAttentionRoot,
  type PreloadedBlockerAttentionFacts,
  type PreloadedBlockerAttentionGraph,
  type ListBlockerAttentionOptions,
} from "./issue-blocker-attention.js";
import {
  ISSUE_LIST_DESCRIPTION_MAX_BYTES,
  ISSUE_LIST_DESCRIPTION_MAX_CHARS,
  issueListSelect,
  nativeSearchTaskSelect,
  userCommentStatsForIssues,
  lastActivityStatsForIssues,
  blockedByMapForIssues,
  hasPlanDocumentCondition,
  listIssueBlockedInboxAttentionMap,
  parseIssueAssigneeAgentFilter,
  assertValidAssigneeAgentFilter,
  creationVisibilityCondition,
  issueListVisibilityConditions,
  listBlockedInboxIssues,
  countBlockedInboxIssues,
} from "./issue-blocked-inbox.js";
import { createIssueListServiceMethods } from "./issue-service-list-methods.js";
import { createIssueReferenceServiceMethods } from "./issue-service-reference-methods.js";
import { createIssueAttachmentServiceMethods } from "./issue-service-attachment-methods.js";
import { createIssueCommentServiceMethods } from "./issue-service-comment-methods.js";
import { createIssueLabelServiceMethods } from "./issue-service-label-methods.js";
import { createIssueReleaseServiceMethods } from "./issue-service-release-methods.js";
import { createIssueCheckoutServiceMethods } from "./issue-service-checkout-methods.js";
import { createIssueUpdateServiceMethods } from "./issue-service-update-methods.js";
import { createIssueImportServiceMethods } from "./issue-service-import-methods.js";
import { createIssueCreateServiceMethods } from "./issue-service-create-methods.js";
import { createIssueAcceptedPlanServiceMethods } from "./issue-service-accepted-plan-methods.js";
import { createIssuePlanDecomposeServiceMethods } from "./issue-service-plan-decompose-methods.js";
import { createIssueChildCreateServiceMethods } from "./issue-service-child-create-methods.js";
import { createIssueWakeableServiceMethods } from "./issue-service-wakeable-methods.js";
import { createIssueDiagnosticsServiceMethods } from "./issue-service-diagnostics-methods.js";
import { createIssueInboxLookupServiceMethods } from "./issue-service-inbox-lookup-methods.js";
export {
  blockedInboxReviewWaitIssueIds,
  BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE,
  resolveBlockedInboxBlockerAttention,
} from "./issue-blocked-inbox.js";

export const ALL_ISSUE_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "cancelled",
];
const MAX_ISSUE_COMMENT_PAGE_LIMIT = 500;
const MAX_CHAT_PRESENTATION_ATTACHMENTS = 20;
export const ISSUE_LIST_DEFAULT_LIMIT = 500;
export const ISSUE_LIST_MAX_LIMIT = 1000;
export const ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS = 100;
export const ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS = 50;
export const ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS = 50;
export const ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS = 14;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH = 8;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES = 100;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE = 20;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE = 5;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE = 5;
export const ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE = 500;
export const MAX_CHILD_ISSUES_CREATED_BY_HELPER = 25;
const MAX_CHILD_COMPLETION_SUMMARIES = 20;
const CHILD_COMPLETION_SUMMARY_BODY_MAX_CHARS = 500;
export const ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS = 7;
const ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS =
  ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE = 500;
const DELETED_ISSUE_COMMENT_BODY = "";
const ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS = [
  "issue.tree_hold_wakeup_deferred",
] as const;

export type IssuePostCommitAction =
  | {
      type: "cancel_native_question_run";
      runId: string;
      issueId: string;
      issueStatus: string;
    }
  | {
      type: "wake_coordination_dependents";
      companyId: string;
      satisfiedRecordRequirementIds: string[];
    };

/** Execute side effects that must never run before the issue transaction commits. */
export async function executeIssuePostCommitActions(
  db: Db,
  actions: readonly IssuePostCommitAction[],
): Promise<void> {
  if (actions.length === 0) return;
  const { heartbeatService } = await import("./heartbeat.js");
  const heartbeat = heartbeatService(db);
  const cancelledRunIds = new Set<string>();
  for (const action of actions) {
    if (action.type === "wake_coordination_dependents") {
      const { flushCoordinationUnblocksAfterRecordTx } = await import("./coordination/index.js");
      await flushCoordinationUnblocksAfterRecordTx({
        db,
        companyId: action.companyId,
        newlySatisfiedRecordRequirementIds: action.satisfiedRecordRequirementIds,
        heartbeat,
      });
      continue;
    }
    if (cancelledRunIds.has(action.runId)) continue;
    cancelledRunIds.add(action.runId);
    try {
      await heartbeat.cancelRun(
        action.runId,
        "Task closed while waiting for operator input",
        {
          resultJson: {
            cancelledByIssueStatus: action.issueStatus,
            cancelledIssueId: action.issueId,
          },
        },
      );
    } catch (err) {
      // The durable marker written by the issue transaction remains available
      // to startup and periodic recovery. Do not report a post-commit failure
      // as though the already-committed issue transition had rolled back.
      logger.warn(
        { err, runId: action.runId, issueId: action.issueId },
        "native question cancellation deferred to recovery sweep",
      );
    }
  }
}

function wakeRequestTargetsIssue(issueId: string) {
  return sql`(
    ${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}
    or ${agentWakeupRequests.payload} ->> 'taskId' = ${issueId}
    or ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId' = ${issueId}
    or ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId' = ${issueId}
  )`;
}

function wakeDiagnosticActivityTargetsIssue(issueId: string) {
  return sql`(
    (${activityLog.entityType} = 'issue' and ${activityLog.entityId} = ${issueId})
    or ${activityLog.details} ->> 'issueId' = ${issueId}
    or ${activityLog.details} ->> 'rootIssueId' = ${issueId}
  )`;
}

function assertTransition(from: string, to: string) {
  if (from === to) return;
  if (!ALL_ISSUE_STATUSES.includes(to)) {
    throw conflict(`Unknown issue status: ${to}`);
  }
}

function applyStatusSideEffects(
  status: string | undefined,
  patch: Partial<typeof issues.$inferInsert>,
): Partial<typeof issues.$inferInsert> {
  if (!status) return patch;

  if (status === "in_progress" && !patch.startedAt) {
    patch.startedAt = new Date();
  }
  if (status === "done") {
    patch.completedAt = new Date();
  }
  if (status === "cancelled") {
    patch.cancelledAt = new Date();
  }
  return patch;
}

function workspaceWorktreeRequiresProjectDetails() {
  return {
    code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
    remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
  };
}

function assertExplicitPinnedWorktreeIssueRunnable(input: {
  projectId: string | null | undefined;
  projectWorkspaceId: string | null | undefined;
  executionWorkspaceId: string | null | undefined;
  executionWorkspacePreference: string | null | undefined;
  executionWorkspaceSettings: unknown;
}) {
  const settings = parseIssueExecutionWorkspaceSettings(
    input.executionWorkspaceSettings,
  );
  const mode = settings?.mode;
  if (mode !== "isolated_workspace" && mode !== "operator_branch") return;

  const resolvedMode = mode as ParsedExecutionWorkspaceMode;
  if (
    isUnrunnableWorktreeCombo({
      issue: {
        projectId: input.projectId ?? null,
        projectWorkspaceId: input.projectWorkspaceId ?? null,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        executionWorkspacePreference:
          input.executionWorkspacePreference ?? null,
      },
      resolvedMode,
      resolvedStrategy: resolvePinnedIssueWorkspaceStrategyType({
        mode: resolvedMode,
        issueSettings: settings,
      }),
      hasResolvablePriorSessionWorkspace: false,
    })
  ) {
    throw unprocessable(
      WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      workspaceWorktreeRequiresProjectDetails(),
    );
  }
}

export function readStringFromRecord(record: unknown, key: string) {
  if (!record || typeof record !== "object") return null;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

async function resolveResponsibleUserIdForIssueCreate(
  reader: DbReader,
  companyId: string,
  input: {
    explicitResponsibleUserId?: string | null;
    createdByUserId?: string | null;
    parentId?: string | null;
    originKind?: string | null;
    originRunId?: string | null;
    actorRunId?: string | null;
    actorResponsibleUserId?: string | null;
    trustExplicitResponsibleUserId?: boolean;
  },
) {
  const explicitResponsibleUserId = readStringFromRecord(
    input,
    "explicitResponsibleUserId",
  );
  if (
    explicitResponsibleUserId &&
    input.trustExplicitResponsibleUserId === true
  )
    return explicitResponsibleUserId;

  if (input.originKind === "routine_execution" && input.originRunId) {
    const routineRun = await reader
      .select({ responsibleUserId: routineRuns.responsibleUserId })
      .from(routineRuns)
      .where(
        and(
          eq(routineRuns.companyId, companyId),
          eq(routineRuns.id, input.originRunId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (routineRun?.responsibleUserId) return routineRun.responsibleUserId;
  }

  const actorResponsibleUserId = readStringFromRecord(
    input,
    "actorResponsibleUserId",
  );
  if (actorResponsibleUserId) return actorResponsibleUserId;

  if (input.actorRunId) {
    const actorRun = await reader
      .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, input.actorRunId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (actorRun?.responsibleUserId) return actorRun.responsibleUserId;
  }

  if (input.parentId) {
    const parent = await reader
      .select({
        responsibleUserId: issues.responsibleUserId,
        createdByUserId: issues.createdByUserId,
      })
      .from(issues)
      .where(
        and(eq(issues.companyId, companyId), eq(issues.id, input.parentId)),
      )
      .then((rows) => rows[0] ?? null);
    if (parent?.responsibleUserId) return parent.responsibleUserId;
    if (parent?.createdByUserId) return parent.createdByUserId;
  }

  return input.createdByUserId ?? null;
}

function buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(
  settings: ReturnType<typeof parseIssueExecutionWorkspaceSettings>,
) {
  return {
    environmentId: settings?.environmentId ?? null,
    provisionCommand: settings?.workspaceStrategy?.provisionCommand ?? null,
    runtimeProvisionCommand:
      settings?.workspaceStrategy?.runtimeProvisionCommand ?? null,
    teardownCommand: settings?.workspaceStrategy?.teardownCommand ?? null,
    workspaceRuntime: settings?.workspaceRuntime ?? null,
  };
}

const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve a `created_by_run_id` safe for the heartbeat_runs FK; returns null for
 * missing/invalid ids so an unknown run id never 500s a comment insert.
 */
async function resolveCommentCreatedByRun(
  dbOrTx: any,
  companyId: string,
  runId: string | null | undefined,
): Promise<{ id: string; contextSnapshot: unknown } | null> {
  const normalized = typeof runId === "string" ? runId.trim() : "";
  if (!normalized || !isUuidLike(normalized)) return null;
  const existing = await dbOrTx
    .select({
      id: heartbeatRuns.id,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, normalized),
        eq(heartbeatRuns.companyId, companyId),
      ),
    )
    .then(
      (rows: Array<{ id: string; contextSnapshot: unknown }>) =>
        rows[0] ?? null,
    );
  return existing;
}

export type ChatPublicationBinding = {
  companyId: string;
  conversationId: string;
  endpointId: string;
};

async function resolvePublishedInteractionPromptBindings(
  dbOrTx: any,
  companyId: string,
  issueId: string,
  interactionId: string,
  agentId: string,
): Promise<ChatPublicationBinding[]> {
  const [publications, processedActions] = (await Promise.all([
    dbOrTx
      .select({
        companyId: chatConversations.companyId,
        conversationId: chatConversations.id,
        endpointId: chatConversations.endpointId,
        idempotencyKey: chatPublications.idempotencyKey,
        payload: chatPublications.payload,
      })
      .from(chatPublications)
      .innerJoin(
        chatConversations,
        and(
          eq(chatConversations.companyId, chatPublications.companyId),
          eq(chatConversations.endpointId, chatPublications.endpointId),
          eq(chatConversations.id, chatPublications.conversationId),
        ),
      )
      .innerJoin(
        chatEndpoints,
        and(
          eq(chatEndpoints.companyId, chatConversations.companyId),
          eq(chatEndpoints.id, chatConversations.endpointId),
        ),
      )
      .where(
        and(
          eq(chatPublications.companyId, companyId),
          eq(chatPublications.issueId, issueId),
          eq(chatPublications.state, "published"),
          eq(chatConversations.issueId, issueId),
          eq(chatEndpoints.assignedAgentId, agentId),
          eq(
            sql<string>`${chatPublications.payload}->>'interactionId'`,
            interactionId,
          ),
          notExists(
            dbOrTx
              .select({ id: chatPublications.id })
              .from(chatPublications)
              .where(
                and(
                  eq(chatPublications.conversationId, chatConversations.id),
                  eq(chatPublications.state, "published"),
                  or(
                    like(chatPublications.idempotencyKey, "control:new:%"),
                    like(chatPublications.idempotencyKey, "control:close:%"),
                  ),
                ),
              ),
          ),
        ),
      ),
    dbOrTx
      .select({
        conversationId: chatActions.conversationId,
        kind: chatActions.kind,
        result: chatActions.result,
      })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, companyId),
          eq(chatActions.status, "processed"),
          or(
            inArray(chatActions.kind, [
              "question_answer",
              "question_form_submit",
            ]),
            and(
              eq(chatActions.kind, "confirmation_response"),
              eq(
                sql<string>`${chatActions.result}->>'code'`,
                "confirmation_resolution_committed_by_provider",
              ),
            ),
          ),
          eq(
            sql<string>`${chatActions.payload}->>'interactionId'`,
            interactionId,
          ),
        ),
      ),
  ])) as [
    Array<
      ChatPublicationBinding & {
        idempotencyKey: string;
        payload: { card?: { actions?: Array<{ type: string }> } };
      }
    >,
    Array<{ conversationId: string }>,
  ];
  const providerWinnerConversationIds = new Set(
    processedActions.map(
      (action: { conversationId: string }) => action.conversationId,
    ),
  );
  const exactProviderWinner = providerWinnerConversationIds.size > 0;
  const bindings = publications
    .filter(
      (publication) =>
        publication.idempotencyKey ===
          `interaction:${interactionId}:${publication.endpointId}` &&
        (!exactProviderWinner ||
          providerWinnerConversationIds.has(publication.conversationId)),
    )
    .map((publication) => ({
      companyId: publication.companyId,
      conversationId: publication.conversationId,
      endpointId: publication.endpointId,
    }));
  return [
    ...new Map(
      bindings.map((binding) => [binding.conversationId, binding]),
    ).values(),
  ];
}

function readChatWakeCommentIds(
  contextSnapshot: Record<string, unknown>,
): string[] {
  const ids: string[] = [];
  const append = (value: unknown) => {
    if (typeof value !== "string") return;
    const normalized = value.trim();
    if (!normalized || !isUuidLike(normalized) || ids.includes(normalized)) {
      return;
    }
    ids.push(normalized);
  };

  const batched = contextSnapshot.wakeCommentIds;
  if (Array.isArray(batched)) {
    for (const value of batched) append(value);
  }
  append(contextSnapshot.wakeCommentId);
  append(contextSnapshot.commentId);
  return ids;
}

/** A close retires its admitted sources, not every future source in a reusable
 * provider thread. This exception requires a complete, independently admitted
 * fresh batch; active state or copied run context alone never crosses a close.
 * It grants presentation only. Provider dispatch retains its own current gate. */
async function freshChatSourceAfterPublishedControl(
  dbOrTx: any,
  companyId: string,
  issueId: string,
  runId: string,
  binding: ChatPublicationBinding,
): Promise<boolean> {
  const [run] = (await dbOrTx
    .select()
    .from(heartbeatRuns)
    .where(
      and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)),
    )
    .limit(1)) as Array<typeof heartbeatRuns.$inferSelect>;
  const context = run?.contextSnapshot ?? {};
  const commentIds = readChatWakeCommentIds(context);
  if (
    !run?.wakeupRequestId ||
    !run.startedAt ||
    !commentIds.length ||
    commentIds.length > 50 ||
    (run.nativeIssueId !== null && run.nativeIssueId !== issueId) ||
    (context.issueId ?? context.taskId) !== issueId
  )
    return false;
  const [owner] = (await dbOrTx
    .select()
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.id, run.wakeupRequestId),
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, run.agentId),
        eq(agentWakeupRequests.runId, run.id),
      ),
    )
    .limit(1)) as Array<typeof agentWakeupRequests.$inferSelect>;
  if (!owner || ["skipped", "cancelled"].includes(owner.status)) return false;
  const admitted = (await dbOrTx
    .select({ commentId: sql<string>`${chatActions.payload}->>'commentId'` })
    .from(chatActions)
    .innerJoin(
      agentWakeupRequests,
      and(
        eq(agentWakeupRequests.id, chatActions.id),
        eq(agentWakeupRequests.companyId, chatActions.companyId),
      ),
    )
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.kind, "inbound_wakeup"),
        or(
          eq(agentWakeupRequests.runId, run.id),
          eq(agentWakeupRequests.id, owner.id),
          sql`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId' = ${owner.id}`,
        ),
      ),
    )
    .limit(51)) as Array<{ commentId: string }>;
  if (
    admitted.length !== commentIds.length ||
    admitted.some((row) => !commentIds.includes(row.commentId))
  )
    return false;
  const [latestControl] = (await dbOrTx
    .select({ publishedAt: chatPublications.publishedAt })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, companyId),
        eq(chatPublications.endpointId, binding.endpointId),
        eq(chatPublications.conversationId, binding.conversationId),
        eq(chatPublications.state, "published"),
        or(
          like(chatPublications.idempotencyKey, "control:new:%"),
          like(chatPublications.idempotencyKey, "control:close:%"),
        ),
      ),
    )
    .orderBy(desc(chatPublications.publishedAt))
    .limit(1)) as Array<{ publishedAt: Date | null }>;
  if (!latestControl?.publishedAt) return false;
  const rows = (await dbOrTx
    .select({
      action: chatActions,
      receipt: agentWakeupRequests,
      link: chatMessageLinks,
      delivery: chatDeliveries,
      comment: issueComments,
      conversation: chatConversations,
      endpoint: chatEndpoints,
      connection: toolConnections,
    })
    .from(chatActions)
    .innerJoin(
      agentWakeupRequests,
      and(
        eq(agentWakeupRequests.id, chatActions.id),
        eq(agentWakeupRequests.companyId, chatActions.companyId),
      ),
    )
    .innerJoin(
      chatMessageLinks,
      and(
        eq(chatMessageLinks.companyId, chatActions.companyId),
        eq(chatMessageLinks.endpointId, chatActions.endpointId),
        eq(chatMessageLinks.conversationId, chatActions.conversationId),
        eq(chatMessageLinks.deliveryId, chatActions.deliveryId),
        sql`${chatMessageLinks.commentId}::text = ${chatActions.payload}->>'commentId'`,
        eq(chatMessageLinks.direction, "inbound"),
      ),
    )
    .innerJoin(
      chatDeliveries,
      and(
        eq(chatDeliveries.id, chatActions.deliveryId),
        eq(chatDeliveries.companyId, chatActions.companyId),
        eq(chatDeliveries.endpointId, chatActions.endpointId),
        eq(chatDeliveries.conversationId, chatActions.conversationId),
        eq(chatDeliveries.principalId, chatActions.principalId),
      ),
    )
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.id, chatMessageLinks.commentId),
        eq(issueComments.companyId, companyId),
        eq(issueComments.issueId, issueId),
      ),
    )
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.id, binding.conversationId),
        eq(chatConversations.id, chatActions.conversationId),
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.issueId, issueId),
        eq(chatConversations.endpointId, binding.endpointId),
      ),
    )
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.assignedAgentId, run.agentId),
      ),
    )
    .innerJoin(
      issues,
      and(
        eq(issues.id, issueId),
        eq(issues.companyId, companyId),
        eq(issues.assigneeAgentId, run.agentId),
        isNull(issues.hiddenAt),
      ),
    )
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, companyId),
      ),
    )
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.kind, "inbound_wakeup"),
        or(
          eq(agentWakeupRequests.runId, run.id),
          eq(agentWakeupRequests.id, owner.id),
          sql`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId' = ${owner.id}`,
        ),
        isNull(issueComments.deletedAt),
        sql`${issueComments.updatedAt} = ${issueComments.createdAt}`,
        sql`${issueComments.createdAt} <= (select started_at from heartbeat_runs where id = ${run.id})`,
        // Compare in SQL, retaining microseconds. A delayed pre-close source or
        // a source preceding any later close remains internal after reopening.
        notExists(
          dbOrTx
            .select({ id: chatPublications.id })
            .from(chatPublications)
            .where(
              and(
                eq(chatPublications.companyId, companyId),
                eq(chatPublications.endpointId, binding.endpointId),
                eq(chatPublications.conversationId, binding.conversationId),
                eq(chatPublications.state, "published"),
                or(
                  like(chatPublications.idempotencyKey, "control:new:%"),
                  like(chatPublications.idempotencyKey, "control:close:%"),
                ),
                or(
                  isNull(chatPublications.publishedAt),
                  gte(chatPublications.publishedAt, chatDeliveries.receivedAt),
                ),
              ),
            ),
        ),
      ),
    )
    .limit(51)) as Array<{
    action: typeof chatActions.$inferSelect;
    receipt: typeof agentWakeupRequests.$inferSelect;
    link: typeof chatMessageLinks.$inferSelect;
    delivery: typeof chatDeliveries.$inferSelect;
    comment: typeof issueComments.$inferSelect;
    conversation: typeof chatConversations.$inferSelect;
    endpoint: typeof chatEndpoints.$inferSelect;
    connection: typeof toolConnections.$inferSelect;
  }>;
  if (
    rows.length !== commentIds.length ||
    new Set(rows.map((row) => row.comment.id)).size !== commentIds.length ||
    rows.some((row) => !commentIds.includes(row.comment.id))
  )
    return false;
  for (const row of rows) {
    const {
      action,
      receipt,
      delivery,
      comment,
      conversation,
      endpoint,
      connection,
    } = row;
    const payload = action.payload;
    const event = parseObject(delivery.normalizedEvent);
    const fence = parseObject(event.runtimeContext);
    const sourceConversation = parseObject(event.conversation);
    const message = parseObject(event.message);
    const sentAt =
      typeof message.providerSentAt === "string" &&
      message.providerSentAt.length <= 64
        ? Date.parse(message.providerSentAt)
        : Number.NaN;
    const refs = connection.credentialSecretRefs
      .map((ref) => ({
        configPath: ref.configPath,
        secretId: ref.secretId,
        versionSelector: ref.versionSelector ?? "latest",
      }))
      .sort((left, right) =>
        `${left.configPath}:${left.secretId}:${left.versionSelector}`.localeCompare(
          `${right.configPath}:${right.secretId}:${right.versionSelector}`,
        ),
      );
    if (
      action.status !== "processed" ||
      action.providerActionId !== `inbound_wakeup:${delivery.id}` ||
      payload.version !== 1 ||
      !action.principalId ||
      payload.issueId !== issueId ||
      payload.agentId !== run.agentId ||
      payload.commentId !== comment.id ||
      payload.sessionGeneration !== conversation.sessionGeneration ||
      delivery.state !== "processed" ||
      // Receipt time alone cannot make a delayed old provider message fresh.
      // Missing or future provider time denies. The shared control reader below
      // proves chronology against the actual command, not its later receipt.
      !Number.isFinite(sentAt) ||
      // Historical SDK display clocks were sometimes server-local fallbacks.
      // They cannot be retrospectively promoted to post-control chronology.
      (endpoint.provider === "microsoft-teams" &&
        message.providerSentAtSource !== "teams_activity_timestamp") ||
      (endpoint.provider === "telegram" &&
        message.providerSentAtSource !== "telegram_message_date") ||
      sentAt > delivery.receivedAt.getTime() ||
      !delivery.processedAt ||
      !connection.enabled ||
      connection.status !== "active" ||
      fence.generation !==
        Number(parseObject(endpoint.setup).runtimeGeneration ?? 0) ||
      fence.credentialFingerprint !==
        createHash("sha256").update(JSON.stringify(refs)).digest("hex") ||
      sourceConversation.externalConversationId !==
        conversation.externalConversationId ||
      sourceConversation.externalThreadId !== conversation.externalThreadId ||
      message.providerMessageId !== row.link.providerMessageId ||
      !["user", "system"].includes(String(payload.requestedByActorType)) ||
      typeof payload.requestedByActorId !== "string" ||
      receipt.payload?.issueId !== issueId ||
      receipt.payload?.wakeCommentId !== comment.id ||
      (receipt.id !== owner.id &&
        (receipt.status !== "coalesced" ||
          receipt.payload?.coalescedIntoWakeupRequestId !== owner.id)) ||
      (payload.requestedByActorType === "user"
        ? comment.authorUserId !== payload.requestedByActorId
        : comment.authorUserId !== null ||
          payload.requestedByActorId !== action.principalId)
    )
      return false;
    // The SQL above independently requires admission after every published
    // control. A provider source after the command but before its confirmation
    // can qualify only with complete exact proof for this published-control set.
    if (
      (await readChatControlChronology(
        dbOrTx,
        endpoint,
        {
          id: conversation.externalThreadId,
          channelId: conversation.externalConversationId,
        },
        delivery,
        {
          requirePublishedControlProofForConversationId: binding.conversationId,
        },
      )) !== "after_all_proven_controls"
    )
      return false;
    try {
      assertDurableChatWakeupReceipt(
        createDurableChatWakeupRequest({
          id: action.id,
          companyId,
          agentId: run.agentId,
          issueId,
          commentId: comment.id,
          requestedByActorType: payload.requestedByActorType as
            "user" | "system",
          requestedByActorId: payload.requestedByActorId,
          requestedAt: action.createdAt,
          authorize: async () => {},
        }),
        receipt,
      );
    } catch {
      return false;
    }
    const [lifecycle] = await freshChatSourceLifecycleStatement(dbOrTx).execute({
      companyId,
      endpointId: binding.endpointId,
      runtimeContextJson: JSON.stringify(fence),
      targetProviderEventId: delivery.providerEventId,
    });
    if (lifecycle) return false;
  }
  try {
    const current = await authorizeChatConversationForBoundRun(
      dbOrTx,
      { companyId, issueId, runId, agentId: run.agentId },
      context,
      "read",
    );
    return (
      current.conversationId === binding.conversationId &&
      current.endpointId === binding.endpointId
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /^paperclip_runner_chat_attachment_(binding|destination|principal)_denied$/.test(
        error.message,
      )
    )
      return false;
    throw error;
  }
}

const freshChatSourceLifecycleStatement = preparedStatement<
  any,
  Db
>((db) =>
  db
    .select({ id: chatDeliveries.id })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, sql.placeholder("companyId")),
        eq(chatDeliveries.endpointId, sql.placeholder("endpointId")),
        ne(chatDeliveries.state, "filtered"),
        inArray(chatDeliveries.eventKind, [
          "message_updated",
          "message_deleted",
          "message_restored",
        ]),
        sql`${chatDeliveries.normalizedEvent}->'runtimeContext' = ${sql.placeholder("runtimeContextJson")}::jsonb`,
        sql`${chatDeliveries.normalizedEvent}->'message'->>'targetProviderEventId' = ${sql.placeholder("targetProviderEventId")}`,
      ),
    )
    .limit(1)
    .prepare("chat_origin_fresh_source_lifecycle"),
);

const explicitEmailEndpointStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: chatEndpoints.id })
    .from(chatEndpoints)
    .innerJoin(
      chatConversations,
      eq(chatConversations.endpointId, chatEndpoints.id),
    )
    .where(
      and(
        eq(chatConversations.companyId, sql.placeholder("companyId")),
        eq(chatConversations.issueId, sql.placeholder("issueId")),
        eq(chatEndpoints.publicationMode, "explicit"),
      ),
    )
    .limit(1)
    .prepare("chat_origin_explicit_email_endpoint"),
);

const chatOriginRunLineageStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      agentId: heartbeatRuns.agentId,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      contextSnapshot: sql<Record<string, unknown> | null>`
        case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object' then
          (select coalesce(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
           from jsonb_each(${heartbeatRuns.contextSnapshot}) as entry
           where entry.key in ('issueId', 'taskId', 'wakeCommentIds', 'wakeCommentId',
                               'commentId', 'source', 'sourceRunId', 'interactionId', 'endpointId'))
        else ${heartbeatRuns.contextSnapshot} end`,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, sql.placeholder("runId")),
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      ),
    )
    .prepare("chat_origin_run_lineage"),
);

const inFlightNativeInteractionsStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      interactionId: issueQuestionResponseDeliveries.interactionId,
    })
    .from(issueQuestionResponseDeliveries)
    .innerJoin(
      issueThreadInteractions,
      and(
        eq(
          issueThreadInteractions.companyId,
          issueQuestionResponseDeliveries.companyId,
        ),
        eq(
          issueThreadInteractions.issueId,
          issueQuestionResponseDeliveries.issueId,
        ),
        eq(
          issueThreadInteractions.id,
          issueQuestionResponseDeliveries.interactionId,
        ),
      ),
    )
    .where(
      and(
        eq(
          issueQuestionResponseDeliveries.companyId,
          sql.placeholder("companyId"),
        ),
        eq(
          issueQuestionResponseDeliveries.issueId,
          sql.placeholder("issueId"),
        ),
        eq(
          issueQuestionResponseDeliveries.sourceRunId,
          sql.placeholder("sourceRunId"),
        ),
        eq(issueQuestionResponseDeliveries.status, "delivering"),
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        eq(issueThreadInteractions.status, "answered"),
      ),
    )
    .prepare("chat_origin_in_flight_native_interactions"),
);

const steeredQuestionParentsStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      interactionId: issueQuestionResponseDeliveries.interactionId,
      sourceRunId: issueQuestionResponseDeliveries.sourceRunId,
    })
    .from(issueQuestionResponseDeliveries)
    .innerJoin(
      issueThreadInteractions,
      and(
        eq(
          issueThreadInteractions.companyId,
          issueQuestionResponseDeliveries.companyId,
        ),
        eq(
          issueThreadInteractions.issueId,
          issueQuestionResponseDeliveries.issueId,
        ),
        eq(
          issueThreadInteractions.id,
          issueQuestionResponseDeliveries.interactionId,
        ),
        eq(
          issueThreadInteractions.sourceRunId,
          issueQuestionResponseDeliveries.sourceRunId,
        ),
      ),
    )
    .where(
      and(
        eq(
          issueQuestionResponseDeliveries.companyId,
          sql.placeholder("companyId"),
        ),
        eq(
          issueQuestionResponseDeliveries.issueId,
          sql.placeholder("issueId"),
        ),
        eq(
          issueQuestionResponseDeliveries.targetRunId,
          sql.placeholder("targetRunId"),
        ),
        inArray(issueQuestionResponseDeliveries.status, [
          "delivered",
          "fallback_queued",
        ]),
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        eq(issueThreadInteractions.status, "answered"),
      ),
    )
    .prepare("chat_origin_steered_question_parents"),
);

const chatOriginSingleCommentBindingsStatement = preparedStatements<
  "single" | "single_endpoint",
  any,
  Db
>((db, shape) =>
  db
    .select({
      companyId: chatConversations.companyId,
      conversationId: chatConversations.id,
      endpointId: chatConversations.endpointId,
      hasControl: sql<boolean>`exists (select 1 from chat_publications control where control.company_id = ${chatConversations.companyId} and control.endpoint_id = ${chatConversations.endpointId} and control.conversation_id = ${chatConversations.id} and control.state = 'published' and (control.idempotency_key like 'control:new:%' or control.idempotency_key like 'control:close:%'))`,
    })
    .from(chatMessageLinks)
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.companyId, chatMessageLinks.companyId),
        eq(chatConversations.endpointId, chatMessageLinks.endpointId),
        eq(chatConversations.id, chatMessageLinks.conversationId),
      ),
    )
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.companyId, chatConversations.companyId),
        eq(chatEndpoints.id, chatConversations.endpointId),
      ),
    )
    .where(
      and(
        eq(chatMessageLinks.companyId, sql.placeholder("companyId")),
        eq(chatMessageLinks.direction, "inbound"),
        eq(chatMessageLinks.commentId, sql.placeholder("commentId")),
        eq(chatConversations.issueId, sql.placeholder("issueId")),
        eq(chatEndpoints.assignedAgentId, sql.placeholder("agentId")),
        ...(shape === "single_endpoint"
          ? [eq(chatConversations.endpointId, sql.placeholder("endpointId"))]
          : []),
      ),
    )
    .prepare(`chat_origin_publication_bindings_${shape}`),
);

export async function resolveChatOriginPublicationBindings(
  dbOrTx: any,
  companyId: string,
  issueId: string,
  runId: string | null,
): Promise<ChatPublicationBinding[]> {
  if (!runId) return [];
  const explicitEmail = await explicitEmailEndpointStatement(dbOrTx).execute({
    companyId,
    issueId,
  });
  if (explicitEmail.length) return [];

  let originRunId = runId;
  let contextSnapshot: Record<string, unknown> | null = null;
  let lineageAgentId: string | null = null;
  const visitedRunIds = new Set<string>();
  // Every hop needs its own durable authorization receipt. A task may continue
  // many times; an arbitrary hop limit must not silently discard its replies.
  // The visited set rejects cycles while keeping valid long lineages readable.
  while (true) {
    if (visitedRunIds.has(originRunId)) return [];
    visitedRunIds.add(originRunId);
    const run = await chatOriginRunLineageStatement(dbOrTx)
      .execute({
        runId: originRunId,
        companyId,
      })
      .then(
        (
          rows: Array<{
            agentId: string;
            responsibleUserId: string | null;
            contextSnapshot: Record<string, unknown> | null;
          }>,
        ) => rows[0] ?? null,
      );
    if (!run?.agentId) return [];
    if (lineageAgentId === null) lineageAgentId = run.agentId;
    else if (run.agentId !== lineageAgentId) return [];
    const snapshot = run?.contextSnapshot;
    if (!snapshot) return [];
    const snapshotIssueId =
      readStringFromRecord(snapshot, "issueId") ??
      readStringFromRecord(snapshot, "taskId");
    if (snapshotIssueId && snapshotIssueId !== issueId) return [];

    const boardBindings = await slackBoardReplyBindings(dbOrTx, {
      companyId, issueId, agentId: lineageAgentId!,
      commentIds: readChatWakeCommentIds(snapshot), userId: run.responsibleUserId,
    });
    if (boardBindings.length) return boardBindings;

    // A native runner can emit its continuation immediately after the durable
    // `request.resolve` command is queued, before the delivery worker records
    // its terminal receipt. The source run plus the already-published native
    // prompt is a stronger causal edge than that tiny receipt-commit window.
    const inFlightNativeInteractions: Array<{ interactionId: string }> =
      await inFlightNativeInteractionsStatement(dbOrTx).execute({
        companyId,
        issueId,
        sourceRunId: originRunId,
      });
    for (const candidate of inFlightNativeInteractions) {
      const promptBindings = await resolvePublishedInteractionPromptBindings(
        dbOrTx,
        companyId,
        issueId,
        candidate.interactionId,
        lineageAgentId!,
      );
      if (promptBindings.length > 0) return promptBindings;
    }

    // A question response can be delivered directly into an already-running
    // successor without rewriting that run's pre-existing context snapshot.
    // The durable delivery receipt is the authoritative causal edge and must
    // win even when the target run already has a different `chat:*` source;
    // otherwise a Slack answer steered into a Telegram-origin run on the same
    // issue could publish the result to the wrong provider identity.
    const steeredQuestionParents: Array<{
      interactionId: string;
      sourceRunId: string | null;
    }> = await steeredQuestionParentsStatement(dbOrTx).execute({
      companyId,
      issueId,
      targetRunId: originRunId,
    });
    if (steeredQuestionParents.length > 0) {
      const parentRunIds = [
        ...new Set(
          steeredQuestionParents
            .map((candidate) => candidate.sourceRunId)
            .filter((candidate): candidate is string => Boolean(candidate)),
        ),
      ];
      // Multiple responses may coalesce into one target only when they share
      // the same verified origin. Incompatible origins are intentionally
      // internal rather than guessing a provider destination.
      if (parentRunIds.length !== 1 || !isUuidLike(parentRunIds[0])) return [];
      const promptBindings = (
        await Promise.all(
          [
            ...new Set(
              steeredQuestionParents.map(
                (candidate) => candidate.interactionId,
              ),
            ),
          ].map((interactionId) =>
            resolvePublishedInteractionPromptBindings(
              dbOrTx,
              companyId,
              issueId,
              interactionId,
              lineageAgentId!,
            ),
          ),
        )
      ).flat();
      if (promptBindings.length > 0) {
        return [
          ...new Map(
            promptBindings.map((binding) => [binding.conversationId, binding]),
          ).values(),
        ];
      }
      // Native delivery resumes the source run in place and records that same
      // run as its target. That is already the chat root, not a lineage hop.
      if (parentRunIds[0] !== originRunId) {
        originRunId = parentRunIds[0];
        continue;
      }
    }

    const contextSource = readStringFromRecord(snapshot, "source");
    if (contextSource === "tool_action_review") {
      // Review results use their own durable wake, not the ordinary interaction
      // response key. Attest the entire batch before following its origin; the
      // model's context/sourceRunId alone never grants publication authority.
      const [wake] = await dbOrTx.select({ payload: agentWakeupRequests.payload,
        idempotencyKey: agentWakeupRequests.idempotencyKey })
        .from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, lineageAgentId!),
          eq(agentWakeupRequests.runId, originRunId),
          like(agentWakeupRequests.idempotencyKey, "tool-action-response:%"),
        )).limit(1);
      const requestIds = wake?.payload?.toolActionRequestIds;
      const sourceRunId = readStringFromRecord(snapshot, "sourceRunId");
      if (!Array.isArray(requestIds) || requestIds.length === 0 ||
        requestIds.some((id: unknown) => typeof id !== "string" || !isUuidLike(id)) ||
        !sourceRunId || !isUuidLike(sourceRunId) || sourceRunId !== wake.payload.sourceRunId ||
        wake.idempotencyKey !== `tool-action-response:${requestIds[0]}` ||
        snapshot.interactionId !== wake.payload.interactionId) return [];
      const receipts = await dbOrTx.select({ id: toolActionRequests.id })
        .from(toolActionRequests)
        .innerJoin(toolInvocations, and(
          eq(toolInvocations.id, toolActionRequests.invocationId),
          eq(toolInvocations.companyId, companyId),
          eq(toolInvocations.issueId, issueId),
          eq(toolInvocations.agentId, lineageAgentId!),
          eq(toolInvocations.runId, sourceRunId),
        ))
        .innerJoin(toolActionDeliveries, and(
          eq(toolActionDeliveries.actionRequestId, toolActionRequests.id),
          eq(toolActionDeliveries.companyId, companyId),
          eq(toolActionDeliveries.issueId, issueId),
          eq(toolActionDeliveries.interactionId, toolActionRequests.interactionId),
        ))
        .where(and(
          eq(toolActionRequests.companyId, companyId),
          eq(toolActionRequests.issueId, issueId),
          eq(toolActionRequests.requestedByAgentId, lineageAgentId!),
          inArray(toolActionRequests.id, requestIds),
          inArray(toolActionRequests.status, ["executed", "failed", "rejected", "expired", "cancelled"]),
        ));
      if (receipts.length !== requestIds.length) return [];
      originRunId = sourceRunId;
      continue;
    }
    if (contextSource?.startsWith("chat:")) {
      contextSnapshot = snapshot;
      break;
    }
    if (contextSource === "connection_intent.resolved") {
      const interactionId = readStringFromRecord(snapshot, "interactionId");
      if (!interactionId || !isUuidLike(interactionId)) return [];
      const sourceRunId = await resolveConnectionIntentContinuationSource(dbOrTx, {
        companyId, issueId, interactionId, runId: originRunId, agentId: lineageAgentId!,
      });
      if (!sourceRunId) return [];
      // An automation can request access on an already-linked Slack task.
      // Its validated receipt and published prompt preserve that conversation.
      const promptBindings = await resolvePublishedInteractionPromptBindings(
        dbOrTx, companyId, issueId, interactionId, lineageAgentId!,
      );
      if (promptBindings.length > 0) return promptBindings;
      originRunId = sourceRunId;
      continue;
    }
    if (contextSource === "issue.monitor") {
      const sourceRunId = await readNativeMonitorSource(dbOrTx, { companyId, issueId, runId: originRunId });
      if (!sourceRunId) return [];
      originRunId = sourceRunId;
      continue;
    }
    if (contextSource === "native_status_decision") {
      const sourceRunId = await readNativeContinuationSource(dbOrTx, { companyId, issueId, runId: originRunId });
      if (!sourceRunId) return [];
      originRunId = sourceRunId;
      continue;
    }
    if (
      contextSource !== "issue.interaction.respond" &&
      contextSource !== "issue.interaction.accept" &&
      contextSource !== "issue.interaction.reject" &&
      contextSource !== "issue.interaction.verdicts" &&
      contextSource !== "issue.interaction.decision" &&
      contextSource !== "issue.interaction.cancel" &&
      contextSource !== "issue.interaction.withdraw" &&
      contextSource !== "external_chat.interaction.resolve"
    )
      return [];

    const interactionId = readStringFromRecord(snapshot, "interactionId");
    const sourceRunId = readStringFromRecord(snapshot, "sourceRunId");
    if (
      !interactionId ||
      !isUuidLike(interactionId) ||
      !sourceRunId ||
      !isUuidLike(sourceRunId)
    )
      return [];
    const interaction = await dbOrTx
      .select({
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        result: issueThreadInteractions.result,
        sourceRunId: issueThreadInteractions.sourceRunId,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
          eq(issueThreadInteractions.sourceRunId, sourceRunId),
        ),
      )
      .then(
        (
          rows: Array<{
            kind: string;
            status: string;
            result: unknown;
            sourceRunId: string | null;
          }>,
        ) => rows[0] ?? null,
      );
    if (!interaction?.sourceRunId) return [];
    const isAnsweredQuestion =
      interaction.kind === "ask_user_questions" &&
      interaction.status === "answered";
    const isResolvedConfirmation =
      ["request_confirmation", "request_checkbox_confirmation", "suggest_tasks"].includes(interaction.kind) &&
      (interaction.status === "accepted" || interaction.status === "rejected");
    const isCancelledSupportedInteraction =
      interaction.status === "cancelled" &&
      ["ask_user_questions", "request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "request_decision_view", "suggest_tasks"].includes(interaction.kind);
    const isDecisionViewResponse =
      interaction.kind === "request_decision_view" &&
      interaction.status === "answered" &&
      contextSource === "issue.interaction.decision";
    const isItemVerdictResponse = interaction.kind === "request_item_verdicts" &&
      (interaction.status === "answered" || interaction.status === "pending") &&
      contextSource === "issue.interaction.verdicts";
    if (
      !isDecisionViewResponse &&
      !isItemVerdictResponse &&
      !isAnsweredQuestion &&
      !isResolvedConfirmation &&
      !isCancelledSupportedInteraction
    )
      return [];
    const responseDelivery = isAnsweredQuestion
      ? await dbOrTx
          .select({
            status: issueQuestionResponseDeliveries.status,
            targetRunId: issueQuestionResponseDeliveries.targetRunId,
          })
          .from(issueQuestionResponseDeliveries)
          .where(
            and(
              eq(issueQuestionResponseDeliveries.companyId, companyId),
              eq(issueQuestionResponseDeliveries.issueId, issueId),
              eq(issueQuestionResponseDeliveries.interactionId, interactionId),
              eq(issueQuestionResponseDeliveries.sourceRunId, sourceRunId),
            ),
          )
          .then(
            (rows: Array<{ status: string; targetRunId: string | null }>) =>
              rows[0] ?? null,
          )
      : null;
    const recordedTarget =
      isAnsweredQuestion &&
      responseDelivery &&
      (responseDelivery.status === "delivered" ||
        responseDelivery.status === "fallback_queued")
        ? responseDelivery.targetRunId
        : null;
    if (recordedTarget && recordedTarget !== originRunId) return [];
    const continuationIdempotencyKey = isAnsweredQuestion
      ? `question-response:${interactionId}`
      : `interaction:${interactionId}:${interaction.status}`;
    const itemVerdictWake = isItemVerdictResponse
      ? await resolveItemVerdictContinuationWake(dbOrTx, {
          companyId, issueId, interactionId, sourceRunId, runId: originRunId,
          agentId: lineageAgentId!, result: interaction.result,
        })
      : null;
    const durableWakeTarget = isItemVerdictResponse ? itemVerdictWake : recordedTarget
      ? null
      : await dbOrTx
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              eq(
                agentWakeupRequests.idempotencyKey,
                continuationIdempotencyKey,
              ),
              eq(agentWakeupRequests.agentId, lineageAgentId!),
              eq(agentWakeupRequests.runId, originRunId),
              inArray(agentWakeupRequests.status, [
                "queued",
                "claimed",
                "running",
                "succeeded",
                "completed",
                "failed",
                "cancelled",
                "coalesced",
                "deferred_issue_execution",
                "retrying",
                "scheduled_retry",
              ]),
            ),
          )
          .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (recordedTarget !== originRunId && !durableWakeTarget) return [];
    const promptBindings = await resolvePublishedInteractionPromptBindings(
      dbOrTx,
      companyId,
      issueId,
      interactionId,
      lineageAgentId!,
    );
    if (promptBindings.length > 0) return promptBindings;
    originRunId = interaction.sourceRunId;
  }
  if (!contextSnapshot || !lineageAgentId) return [];

  const wakeCommentIds = readChatWakeCommentIds(contextSnapshot);
  if (wakeCommentIds.length === 0) return [];
  const originEndpointId = readStringFromRecord(contextSnapshot, "endpointId");

  const bindings: Array<ChatPublicationBinding & { hasControl: boolean }> =
    wakeCommentIds.length === 1
      ? await (originEndpointId
          ? chatOriginSingleCommentBindingsStatement(
              dbOrTx,
              "single_endpoint",
            ).execute({
              companyId,
              commentId: wakeCommentIds[0]!,
              issueId,
              agentId: lineageAgentId,
              endpointId: originEndpointId,
            })
          : chatOriginSingleCommentBindingsStatement(dbOrTx, "single").execute({
              companyId,
              commentId: wakeCommentIds[0]!,
              issueId,
              agentId: lineageAgentId,
            }))
      : await dbOrTx
          .select({
            companyId: chatConversations.companyId,
            conversationId: chatConversations.id,
            endpointId: chatConversations.endpointId,
            hasControl: sql<boolean>`exists (select 1 from chat_publications control where control.company_id = ${chatConversations.companyId} and control.endpoint_id = ${chatConversations.endpointId} and control.conversation_id = ${chatConversations.id} and control.state = 'published' and (control.idempotency_key like 'control:new:%' or control.idempotency_key like 'control:close:%'))`,
          })
          .from(chatMessageLinks)
          .innerJoin(
            chatConversations,
            and(
              eq(chatConversations.companyId, chatMessageLinks.companyId),
              eq(chatConversations.endpointId, chatMessageLinks.endpointId),
              eq(chatConversations.id, chatMessageLinks.conversationId),
            ),
          )
          .innerJoin(
            chatEndpoints,
            and(
              eq(chatEndpoints.companyId, chatConversations.companyId),
              eq(chatEndpoints.id, chatConversations.endpointId),
            ),
          )
          .where(
            and(
              eq(chatMessageLinks.companyId, companyId),
              eq(chatMessageLinks.direction, "inbound"),
              inArray(chatMessageLinks.commentId, wakeCommentIds),
              eq(chatConversations.issueId, issueId),
              eq(chatEndpoints.assignedAgentId, lineageAgentId),
              ...(originEndpointId
                ? [eq(chatConversations.endpointId, originEndpointId)]
                : []),
            ),
          );
  const authorized: ChatPublicationBinding[] = [];
  // A coalesced batch has one inbound link per comment. Prove each destination
  // once, not once per link (the proof itself still checks the complete batch).
  const candidates = new Map(
    bindings.map((binding) => [binding.conversationId, binding]),
  );
  for (const { hasControl, ...binding } of candidates.values()) {
    if (
      !hasControl ||
      (await freshChatSourceAfterPublishedControl(
        dbOrTx,
        companyId,
        issueId,
        originRunId,
        binding,
      ))
    )
      authorized.push(binding);
  }
  return authorized;
}

async function resolveCommentResponsibleUserId(
  dbOrTx: any,
  companyId: string,
  createdByRunId: string | null,
  actorResponsibleUserId: string | null | undefined,
): Promise<string | null> {
  const actorValue = actorResponsibleUserId?.trim() || null;
  if (actorValue) return actorValue;
  if (!createdByRunId) return null;
  return dbOrTx
    .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, createdByRunId),
        eq(heartbeatRuns.companyId, companyId),
      ),
    )
    .then(
      (rows: Array<{ responsibleUserId: string | null }>) =>
        rows[0]?.responsibleUserId?.trim() || null,
    );
}

function withAgentCommentAuthorizationMetadata(
  metadata: IssueCommentMetadata | null,
  authorizationReason: string | null | undefined,
): IssueCommentMetadata {
  const reason = authorizationReason?.trim() || "internal_agent_write";
  return {
    version: 1,
    ...(metadata?.chatMessage ? { chatMessage: metadata.chatMessage } : {}),
    ...(metadata?.attachmentPreparation ? { attachmentPreparation: metadata.attachmentPreparation } : {}),
    ...(metadata?.sourceRunId !== undefined
      ? { sourceRunId: metadata.sourceRunId }
      : {}),
    authorizationReason: reason,
    sections: metadata?.sections.length
      ? metadata.sections
      : [
          {
            title: "Authorization",
            rows: [{ type: "key_value", label: "Reason", value: reason }],
          },
        ],
  };
}

/**
 * Chat-origin runs may create internal presentation and bookkeeping comments.
 * Only comments produced through an explicit agent write surface are authored
 * for the external conversation and therefore eligible for auto-publication.
 */
export function isExplicitExternalAgentComment(
  metadata: IssueCommentMetadata | null | undefined,
): boolean {
  const reason = metadata?.authorizationReason?.trim() ?? "";
  return reason === "paperclip_runner_protocol" || reason.startsWith("allow_");
}

type SelectedChatPresentationAttachment = {
  id: string;
  commentId: string;
  commentMetadata: IssueCommentMetadata | null;
  originalFilename: string | null;
};

async function listSelectedChatPresentationAttachments(
  dbOrTx: any,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    runId: string;
  },
): Promise<SelectedChatPresentationAttachment[]> {
  const rows = await dbOrTx
    .select({
      id: issueAttachments.id,
      commentId: issueComments.id,
      commentMetadata: issueComments.metadata,
      originalFilename: assets.originalFilename,
    })
    .from(issueAttachments)
    .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
    .innerJoin(
      issueComments,
      eq(issueAttachments.issueCommentId, issueComments.id),
    )
    .where(
      and(
        eq(issueAttachments.companyId, input.companyId),
        eq(issueAttachments.issueId, input.issueId),
        eq(issueAttachments.originatingRunId, input.runId),
        eq(assets.companyId, input.companyId),
        eq(assets.createdByAgentId, input.agentId),
        eq(issueComments.companyId, input.companyId),
        eq(issueComments.issueId, input.issueId),
        eq(issueComments.createdByRunId, input.runId),
        eq(issueComments.authorType, "agent"),
        eq(issueComments.authorAgentId, input.agentId),
        isNull(issueComments.deletedAt),
        sql<boolean>`(
          coalesce(${issueComments.metadata}->>'authorizationReason', '') = 'paperclip_runner_protocol'
          or left(coalesce(${issueComments.metadata}->>'authorizationReason', ''), 6) = 'allow_'
        )`,
      ),
    )
    .orderBy(
      asc(issueComments.createdAt),
      asc(issueComments.id),
      asc(issueAttachments.createdAt),
      asc(issueAttachments.id),
    );
  return (rows as SelectedChatPresentationAttachment[]).filter((row) =>
    isExplicitExternalAgentComment(row.commentMetadata),
  );
}

// Express's default `qs` parser binds repeated query keys to a `string[]`,
// so a request like `?status=todo&status=in_progress` arrives here as an
// array. Single-key + comma-separated forms remain valid too; normalize the
// supported shapes once so the service contract matches runtime reality.
export function parseStatusFilter(
  input: string | readonly string[] | undefined,
): string[] {
  if (input === undefined || input === null) return [];
  const entries = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? [input]
      : [];
  return entries
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
    .map((status) => status.trim())
    .filter(Boolean);
}

/** Closed, content-free phases of `issueService.list`, for response timing headers and OTel spans. */
export type IssueListPhase =
  | "candidates" | "query" | "labels" | "active_runs" | "user_stats" | "read_stats" | "last_activity"
  | "archives" | "active_archives" | "blocked_by" | "live_descendants" | "attention"
  | "blocker_attention" | "review_attention" | "blocked_inbox_attention";

export interface IssueListOptions {
  /** Wraps each internal read so callers can report per-phase timing. */
  timePhase?: <T>(phase: IssueListPhase, read: () => Promise<T>) => Promise<T>;
  /** Internal to `listBlockerAttentionRoots`: return `IssueBlockerAttentionRoot` rows. */
  rows?: "blocker_attention_roots";
  /**
   * Skip the correlated `displayStatus` subqueries when the caller drops `displayStatus`
   * from its output (such as `toCompactIssue`). Callers that read `displayStatus` must
   * leave this unset, because rows return `issues.status` as a placeholder.
   */
  omitDisplayStatus?: boolean;
  /**
   * Invoked once the base page rows are fetched and ordered, before Wave 3
   * enrichment queries start. Lets company-scoped route callers overlap
   * independent downstream reads (e.g. interruptions/handoff/recovery) with
   * list enrichment.
   */
  onPageRows?: (rows: IssueListInputRow[]) => void;
  /**
   * Invoked as soon as the ordered page `{ id, parentId }` references are
   * known (either immediately after Phase 1 candidate selection or once base
   * page rows arrive), allowing callers that only need parent IDs (such as
   * Mine inbox parent captions) to overlap with Wave 2 + Wave 3.
   */
  onPageRowRefs?: (rows: ReadonlyArray<Pick<IssueRow, "id" | "parentId">>) => void;
}

const untimedIssueListPhase = <T>(_phase: IssueListPhase, read: () => Promise<T>) => read();

export interface IssueFilters {
  attention?: "blocked";
  status?: string | readonly string[];
  displayStatus?: string | readonly string[];
  scope?: IssueScope | string | readonly IssueScope[];
  /**
   * Filter by assignee agent ID.
   * - `string` (UUID): match issues assigned to that agent.
   * - `null`: match unassigned issues (IS NULL).
   * - The literal string `"null"` is also accepted as a sentinel for `null`
   *   so that query-string callers can pass `?assigneeAgentId=null` directly.
   *   The route layer normalises it before calling the service, but the service
   *   also normalises it for direct callers.
   */
  assigneeAgentId?: string | null;
  participantAgentId?: string;
  issueIds?: string[];
  listProjection?: "index" | "rows";
  parentIds?: string[];
  oneChildPerParent?: boolean;
  assigneeUserId?: string;
  touchedByUserId?: string;
  /**
   * `participation` ranks touched issues from the indexed participation
   * UNION (see `mineParticipationIssueIds`) and loads full rows only for the
   * selected page, instead of scanning every status-matching issue with the
   * five-way `touchedByUserCondition`. Same rows and order. Requires
   * `touchedByUserId`; ignored with search or `oneChildPerParent`.
   */
  touchedCandidates?: "participation" | "scan";
  inboxArchivedByUserId?: string;
  inboxArchive?: { userId: string; mode: IssueInboxArchiveFilter };
  unreadForUserId?: string;
  /** Read projection only; never filters the result set by participation. */
  readStateForUserId?: string;
  projectId?: string;
  workspaceId?: string;
  executionWorkspaceId?: string;
  parentId?: string;
  descendantOf?: string;
  createdFromIssueId?: string;
  labelId?: string;
  channelIds?: string[];
  kvLabelFilters?: readonly LabelFilterExpr[];
  originKind?: string;
  originKindPrefix?: string;
  originId?: string;
  includeAgentCreatedTasks?: boolean;
  /** Authenticated inbox discovery can retain existing participation. */
  creationVisibilityUserId?: string;
  includeRoutineExecutions?: boolean;
  excludeRoutineExecutions?: boolean;
  includePluginOperations?: boolean;
  includeBlockedBy?: boolean;
  includeBlockedInboxAttention?: boolean;
  includeLiveDescendantSummary?: boolean;
  hasPlanDocument?: boolean;
  lowTrustBoundary?: LowTrustBoundary & { companyId: string };
  readCondition?: SQL<boolean>;
  q?: string;
  limit?: number;
  offset?: number;
  sortField?: "updated" | "created" | "id";
  afterId?: string;
  sortDir?: "asc" | "desc";
  /** ISO 8601 timestamp — only return issues with updatedAt strictly after this value. */
  updatedSince?: string;
  /** ISO 8601 timestamp — only return issues with updatedAt strictly before this value. */
  updatedBefore?: string;
}

export type IssueRow = typeof issues.$inferSelect & { displayStatus?: IssueDisplayStatus; externalConversationState?: "active" | "waiting" | null };
export type IssueLabelRow = typeof labels.$inferSelect;
type IssuePlanDecompositionRow = typeof issuePlanDecompositions.$inferSelect;
export type IssueActiveRunRow = {
  execution?: ExecutionProjection;
  id: string;
  status: string;
  agentId: string;
  invocationSource: string;
  triggerDetail: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};
type IssueScheduledRetryRow = {
  runId: string;
  status: "scheduled_retry" | "queued" | "running" | "cancelled";
  agentId: string;
  agentName: string | null;
  retryOfRunId: string | null;
  scheduledRetryAt: Date | null;
  scheduledRetryAttempt: number;
  scheduledRetryReason: string | null;
  retryExhaustedReason?: string | null;
  error?: string | null;
  errorCode?: string | null;
};
export type IssueWithLabels = IssueRow & {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};
export type IssueWithLabelsAndRun = IssueWithLabels & {
  activeRun: IssueActiveRunRow | null;
};
export type IssueUserCommentStats = {
  issueId: string;
  isUnreadForMe: boolean;
  myLastCommentAt: Date | null;
  myLastReadAt: Date | null;
  lastExternalCommentAt: Date | null;
};
export type IssueReadStat = {
  issueId: string;
  myLastReadAt: Date | null;
};
export type IssueLastActivityStat = {
  issueId: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function serializeAcceptedPlanDecomposition(
  decomposition: IssuePlanDecompositionRow,
): AcceptedPlanDecomposition {
  return {
    id: decomposition.id,
    companyId: decomposition.companyId,
    sourceIssueId: decomposition.sourceIssueId,
    acceptedPlanRevisionId: decomposition.acceptedPlanRevisionId,
    acceptedInteractionId: decomposition.acceptedInteractionId,
    status: decomposition.status as AcceptedPlanDecomposition["status"],
    requestFingerprint: decomposition.requestFingerprint,
    // Intentionally omit requestedChildren here; the API only needs stable counts
    // and child ids, while the durable table keeps the full child draft payload.
    requestedChildCount: decomposition.requestedChildCount,
    childIssueIds: normalizeIssuePlanDecompositionChildIds(
      decomposition.childIssueIds,
    ),
    ownerAgentId: decomposition.ownerAgentId,
    ownerUserId: decomposition.ownerUserId,
    ownerRunId: decomposition.ownerRunId,
    completedAt: decomposition.completedAt,
    createdAt: decomposition.createdAt,
    updatedAt: decomposition.updatedAt,
  };
}
type IssueUserContextInput = {
  createdByAgentId?: string | null;
  originKind?: string | null;
  createdByUserId: string | null;
  assigneeUserId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};
type ProjectGoalReader = Pick<Db, "select">;
export type DbReader = Pick<Db, "select">;
/**
 * A new or moved parent edge must point at an issue in the same company. The
 * foreign key alone checks only existence, so a parent deleted or moved after
 * a route's check could otherwise land as a cross-company edge.
 */
async function assertParentInCompany(db: Pick<Db, "select">, companyId: string, parentId: string | null | undefined) {
  if (!parentId) return;
  const [parent] = await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, parentId), eq(issues.companyId, companyId)));
  if (!parent) throw notFound("Parent issue not found");
}

/** Conversation containers cannot acquire new child edges, even with the experiment disabled. */
async function assertExecutionTaskParent(db: Db, companyId: string, parentId?: string | null) {
  if (!parentId) return;
  const [parent] = await db.select({ conversationAgentId: issues.conversationAgentId })
    .from(issues).where(and(eq(issues.id, parentId), eq(issues.companyId, companyId)));
  if (parent?.conversationAgentId) throw unprocessable("Conversations cannot have new subtasks; create a task in a project instead");
}

export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
// `originIssueId` is server-derived provenance; callers cannot supply it.
type IssueCreateInput = Omit<typeof issues.$inferInsert, "companyId" | "title" | "titleNeedsGeneration" | "workspaceSelection" | "originIssueId"> & {
  /** Defaults to `flatten` (agent/automation limit). Board-user routes pass `allow_nested`. */
  parentDepthPolicy?: IssueParentDepthPolicy;
  /**
   * The placed parent the caller authorized. If the tree changed and placement
   * under the privacy-tree lock differs, the create is rejected, not written.
   */
  expectedParentId?: string | null;
  workspaceSelection?: TaskWorkspaceSelection;
  workspaceSelectionSource?: "explicit" | "channel" | "task_default";
  workspaceSelectionActor?: AuthorizationActor;
  /** True when the caller explicitly requested `projectId` rather than inheriting it. */
  projectIdExplicit?: boolean;
  /** True when `createChild` already evaluated assignee storage compatibility. */
  storageCompatibilityChecked?: boolean;
  title?: string;
  generateConversationTitle?: boolean;
  initialPlan?: string | null;
  /** Internal, server-derived provenance for an accepted in-app chat suggestion. */
  conversationHandoff?: { conversationId: string; sessionGeneration: number };
  /** True for explicit chat-to-board handoffs that should default to scope 'board'. */
  isExplicitBoardHandoff?: boolean;
  labelIds?: string[];
  blockedByIssueIds?: string[];
  inheritExecutionWorkspaceFromIssueId?: string | null;
  skipExecutionWorkspaceInheritance?: boolean;
  watchdog?: { agentId: string; instructions?: string | null } | null;
  watchdogActorRunId?: string | null;
  actorRunId?: string | null;
  actorResponsibleUserId?: string | null;
  trustExplicitResponsibleUserId?: boolean;
  idempotencyKey?: string | null;
  allowDuplicate?: boolean;
  assertCanReuseIssue?: (issue: typeof issues.$inferSelect) => Promise<void>;
  onDeduplicated?: (reason: "idempotency_key" | "recent_open_title") => void;
};
type IssueChildCreateInput = IssueCreateInput & {
  acceptanceCriteria?: string[];
  blockParentUntilDone?: boolean;
  executionWorkspaceInheritanceMode?: "linkage" | "strategy_only";
  actorAgentId?: string | null;
  actorUserId?: string | null;
};
type AcceptedPlanDecompositionInput = {
  acceptedPlanRevisionId: string;
  children: IssueChildCreateInput[];
  actorAgentId?: string | null;
  actorUserId?: string | null;
  actorRunId?: string | null;
};
type AcceptedPlanDocumentInteraction = {
  id: string;
};
type IssueRelationSummaryMap = {
  blockedBy: IssueRelationIssueSummary[];
  blocks: IssueRelationIssueSummary[];
};
type IssueBlockerDiagnosticsIssueRow = {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: (typeof ALL_ISSUE_STATUSES)[number];
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};
type IssueWakeDiagnosticsWakeRequestRow = {
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date;
  claimedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
};
type IssueWakeDiagnosticsActivityRow = {
  action: string;
  entityType: string;
  entityId: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};
type IssueSubtreeDiagnosticsIssueRow = IssueBlockerDiagnosticsIssueRow & {
  depth: number;
  createdAt: Date;
  updatedAt: Date;
};
type IssueSubtreeDiagnosticsBlockerRow = IssueBlockerDiagnosticsIssueRow & {
  blockedIssueId: string;
  relationCreatedAt: Date;
};
type IssueSubtreeDiagnosticsWakeRequestRow =
  IssueWakeDiagnosticsWakeRequestRow & {
    issueId: string;
  };
type IssueSubtreeDiagnosticsActivityRow = IssueWakeDiagnosticsActivityRow & {
  issueId: string;
};
type IssueSubtreeDiagnosticsBlockerResultRow =
  IssueSubtreeDiagnosticsBlockerRow & {
    rowNumber: number | string;
  };
type IssueSubtreeDiagnosticsWakeRequestResultRow =
  IssueSubtreeDiagnosticsWakeRequestRow & {
    rowNumber: number | string;
  };
type IssueSubtreeDiagnosticsActivityResultRow =
  IssueSubtreeDiagnosticsActivityRow & {
    rowNumber: number | string;
  };
export type IssueDependencyReadiness = {
  issueId: string;
  blockerIssueIds: string[];
  unresolvedBlockerIssueIds: string[];
  unresolvedBlockerCount: number;
  /** Blockers whose status is `done` but whose execution workspace has not yet finalized. */
  pendingFinalizeBlockerIssueIds: string[];
  allBlockersDone: boolean;
  isDependencyReady: boolean;
};
export type ChildIssueCompletionSummary = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: Date;
  summary: string | null;
};

function sameRunLock(checkoutRunId: string | null, actorRunId: string | null) {
  if (actorRunId) return checkoutRunId === actorRunId;
  return checkoutRunId == null;
}

export const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
]);


export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function originKindPrefixCondition(prefix: string) {
  return like(issues.originKind, `${escapeLikePattern(String(prefix))}%`);
}

export function clampIssueListLimit(limit: number): number {
  return Math.min(ISSUE_LIST_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

export function chunkList<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function truncateInlineSummary(
  value: string | null | undefined,
  maxChars = CHILD_COMPLETION_SUMMARY_BODY_MAX_CHARS,
) {
  const normalized = value?.trim();
  if (!normalized) return null;
  return normalized.length > maxChars
    ? `${normalized.slice(0, Math.max(0, maxChars - 15)).trimEnd()} [truncated]`
    : normalized;
}

function truncateByCodePoint(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  let codePoints = 0;
  let index = 0;
  const len = value.length;
  while (index < len && codePoints < maxChars) {
    const code = value.charCodeAt(index);
    index +=
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < len &&
      (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1;
    codePoints += 1;
  }
  return index >= len ? value : value.slice(0, index);
}

export function decodeDatabaseTextPreview(
  value: string | null | undefined,
  maxChars: number,
): string | null {
  if (value == null) return null;
  return truncateByCodePoint(
    Buffer.from(value, "base64").toString("utf8"),
    maxChars,
  );
}

function appendAcceptanceCriteriaToDescription(
  description: string | null | undefined,
  acceptanceCriteria: string[] | undefined,
) {
  const criteria = (acceptanceCriteria ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  if (criteria.length === 0) return description ?? null;
  const base = description?.trim() ?? "";
  const criteriaMarkdown = [
    "## Acceptance Criteria",
    "",
    ...criteria.map((item) => `- ${item}`),
  ].join("\n");
  return base ? `${base}\n\n${criteriaMarkdown}` : criteriaMarkdown;
}

function normalizeAcceptedPlanDecompositionFingerprintValue(
  value: unknown,
): unknown {
  if (value === undefined) return null;
  if (
    value == null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) =>
      normalizeAcceptedPlanDecompositionFingerprintValue(item),
    );
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [
          key,
          normalizeAcceptedPlanDecompositionFingerprintValue(record[key]),
        ]),
    );
  }
  return String(value);
}

const ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS = new Set([
  "id",
  "companyId",
  "parentId",
  "identifier",
  "checkoutRunId",
  "executionRunId",
  "executionLockedAt",
  "startedAt",
  "completedAt",
  "cancelledAt",
  "hiddenAt",
  "createdAt",
  "updatedAt",
  "createdByAgentId",
  "createdByUserId",
  "updatedByAgentId",
  "updatedByUserId",
  "actorAgentId",
  "actorUserId",
  "executionWorkspaceInheritanceMode",
  "skipExecutionWorkspaceInheritance",
]);

function normalizeAcceptedPlanDecompositionFingerprintChild(
  child: IssueChildCreateInput,
) {
  return Object.fromEntries(
    Object.entries(child).filter(
      ([key]) =>
        !ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS.has(key),
    ),
  );
}

function createAcceptedPlanDecompositionRequestFingerprint(input: {
  acceptedPlanRevisionId: string;
  children: IssueChildCreateInput[];
}) {
  const canonical = JSON.stringify(
    normalizeAcceptedPlanDecompositionFingerprintValue({
      acceptedPlanRevisionId: input.acceptedPlanRevisionId,
      children: input.children.map(
        normalizeAcceptedPlanDecompositionFingerprintChild,
      ),
    }),
  );
  return createHash("sha256").update(canonical).digest("hex");
}

function normalizeIssuePlanDecompositionChildIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

export function readAcceptedPlanConfirmationTarget(
  payload: unknown,
  fallbackIssueId?: string,
): {
  revisionId: string;
  key: string;
  issueId: string;
} | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const target = (payload as Record<string, unknown>).target;
  if (!target || typeof target !== "object" || Array.isArray(target))
    return null;
  const record = target as Record<string, unknown>;
  if (record.type !== "issue_document") return null;
  const revisionId = readStringFromRecord(record, "revisionId");
  const key = readStringFromRecord(record, "key");
  const issueId = readStringFromRecord(record, "issueId") ?? fallbackIssueId;
  if (!revisionId || !key || !issueId) return null;
  return { revisionId, key, issueId };
}

async function resolveAcceptedPlanClaimOwner(input: {
  dbOrTx: Pick<Db, "select">;
  claim: Pick<
    typeof issuePlanDecompositions.$inferSelect,
    "ownerAgentId" | "ownerUserId" | "ownerRunId"
  >;
  actorAgentId?: string | null;
  actorUserId?: string | null;
  actorRunId?: string | null;
}) {
  const nextOwner = {
    ownerAgentId: input.actorAgentId ?? null,
    ownerUserId: input.actorUserId ?? null,
    ownerRunId: input.actorRunId ?? null,
  };
  if (
    input.claim.ownerAgentId === nextOwner.ownerAgentId &&
    input.claim.ownerUserId === nextOwner.ownerUserId &&
    input.claim.ownerRunId === nextOwner.ownerRunId
  ) {
    return nextOwner;
  }

  if (!input.claim.ownerRunId) {
    return nextOwner;
  }

  const existingOwnerRun = await input.dbOrTx
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, input.claim.ownerRunId))
    .then((rows) => rows[0] ?? null);
  if (
    existingOwnerRun &&
    !TERMINAL_HEARTBEAT_RUN_STATUSES.has(existingOwnerRun.status)
  ) {
    return {
      ownerAgentId: input.claim.ownerAgentId,
      ownerUserId: input.claim.ownerUserId,
      ownerRunId: input.claim.ownerRunId,
    };
  }

  return nextOwner;
}

async function findAcceptedPlanDocumentInteraction(
  dbOrTx: Pick<Db, "select">,
  input: {
    companyId: string;
    sourceIssueId: string;
    acceptedPlanRevisionId: string;
  },
): Promise<AcceptedPlanDocumentInteraction | null> {
  const rows = await dbOrTx
    .select({
      id: issueThreadInteractions.id,
      payload: issueThreadInteractions.payload,
      kind: issueThreadInteractions.kind,
      status: issueThreadInteractions.status,
      result: issueThreadInteractions.result,
      resolvedAt: issueThreadInteractions.resolvedAt,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.sourceIssueId),
        inArray(issueThreadInteractions.kind, ["request_confirmation", "request_checkbox_confirmation"]),
        eq(issueThreadInteractions.status, "accepted"),
      ),
    )
    .orderBy(
      desc(issueThreadInteractions.resolvedAt),
      desc(issueThreadInteractions.createdAt),
    );

  for (const row of rows) {
    if (!readPersistedConfirmationDecision(row)) continue;
    const target = readAcceptedPlanConfirmationTarget(
      row.payload,
      input.sourceIssueId,
    );
    if (
      target?.issueId === input.sourceIssueId &&
      target.key === "plan" &&
      target.revisionId === input.acceptedPlanRevisionId
    ) {
      return { id: row.id };
    }
  }
  return null;
}

function createIssueDependencyReadiness(
  issueId: string,
): IssueDependencyReadiness {
  return {
    issueId,
    blockerIssueIds: [],
    unresolvedBlockerIssueIds: [],
    unresolvedBlockerCount: 0,
    pendingFinalizeBlockerIssueIds: [],
    allBlockersDone: true,
    isDependencyReady: true,
  };
}

/**
 * Returns the set of execution-workspace ids whose most recent workspace operation
 * is NOT a successful `workspace_finalize`. These workspaces have either an in-flight
 * run, a failed finalize, or never reached the finalize barrier — dependents that
 * read this workspace must wait until finalize succeeds.
 *
 * Workspaces with no recorded operations are considered finalized (nothing has
 * touched them since they were realized).
 */
export async function listUnfinalizedExecutionWorkspaceIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceIds: string[],
): Promise<Set<string>> {
  const unfinalized = new Set<string>();
  if (executionWorkspaceIds.length === 0) return unfinalized;

  // Pull every workspace op for the candidate workspaces and pick the latest per
  // workspace in memory. Per-workspace LATERAL queries would be tighter, but the
  // candidate set is tiny in practice (one workspace per blocker per readiness call).
  const rows = await dbOrTx
    .select({
      executionWorkspaceId: workspaceOperations.executionWorkspaceId,
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        inArray(
          workspaceOperations.executionWorkspaceId,
          executionWorkspaceIds,
        ),
      ),
    )
    .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt), asc(workspaceOperations.id));

  const latestByWorkspace = new Map<
    string,
    { phase: string; status: string }
  >();
  for (const row of rows) {
    if (!row.executionWorkspaceId) continue;
    latestByWorkspace.set(row.executionWorkspaceId, {
      phase: row.phase,
      status: row.status,
    });
  }

  for (const workspaceId of executionWorkspaceIds) {
    const latest = latestByWorkspace.get(workspaceId);
    if (!latest) continue; // no ops recorded → treat as finalized
    if (latest.phase === "workspace_finalize" && latest.status === "succeeded")
      continue;
    unfinalized.add(workspaceId);
  }

  return unfinalized;
}

/** Workspace-wide facts are shared by blockers, rather than rereading retained
 * operation history for every issue pointing at the same workspace. The ordered
 * OFFSET boundary keeps the rare finalize filter from turning into a company
 * history scan; the existing workspace/started-at index can stream candidates. */
function blockerWorkspaceFacts(companyId: string, workspaceScope: SQL) {
  return sql`(
    with candidate_workspaces as materialized (
      select distinct workspace_id from (${workspaceScope}) scoped_workspaces(workspace_id)
    ), workspace_facts as materialized (
      select candidate.workspace_id, finalized.started_at as finalized_at,
        finalized.created_at as finalized_created_at,
        legacy.phase, legacy.status, legacy.started_at, legacy.created_at
      from candidate_workspaces candidate
      left join lateral (
        select started_at, created_at from (
          select id, phase, status, started_at, created_at from workspace_operations
          where company_id = ${companyId}::uuid
            and execution_workspace_id = candidate.workspace_id
          order by started_at desc offset 0
        ) workspace_history
        where phase = 'workspace_finalize' and status = 'succeeded'
        order by started_at desc, created_at desc, id desc limit 1
      ) finalized on true
      left join lateral (
        select phase, status, started_at, created_at from workspace_operations
        where company_id = ${companyId}::uuid
          and execution_workspace_id = candidate.workspace_id and issue_id is null
        order by started_at desc, created_at desc, id desc limit 1
      ) legacy on true
    ) select * from workspace_facts
  ) as blocker_workspace_facts`;
}

/** An issue's own operation takes precedence over the legacy NULL fallback.
 * A later successful finalize clears either barrier. A successful operation
 * enclosed by its owning finalize is also saved, although it started later. */
export function pendingFinalizeBlockerCondition(companyId: string, issueId: SQL, workspaceId: SQL) {
  return sql`${workspaceId} is not null and exists (
    select 1 from (values (1)) seed(value)
    left join lateral (
      select phase, status, started_at, created_at, finished_at, heartbeat_run_id from workspace_operations blocker_operation
      where blocker_operation.company_id = ${companyId}::uuid
        and blocker_operation.execution_workspace_id = ${workspaceId}
        and blocker_operation.issue_id = ${issueId}
      order by blocker_operation.started_at desc, blocker_operation.created_at desc, blocker_operation.id desc limit 1
    ) latest_blocker_operation on true
    where coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at) is not null
      and not (coalesce(latest_blocker_operation.phase, blocker_workspace_facts.phase) = 'workspace_finalize'
        and coalesce(latest_blocker_operation.status, blocker_workspace_facts.status) = 'succeeded')
      and (blocker_workspace_facts.finalized_at is null
        or (blocker_workspace_facts.finalized_at, blocker_workspace_facts.finalized_created_at)
          <= (coalesce(latest_blocker_operation.started_at, blocker_workspace_facts.started_at),
            coalesce(latest_blocker_operation.created_at, blocker_workspace_facts.created_at)))
      and not (
        latest_blocker_operation.status = 'succeeded'
        and latest_blocker_operation.finished_at is not null
        and exists (
          select 1 from workspace_operations owning_finalize
          where owning_finalize.company_id = ${companyId}::uuid
            and owning_finalize.execution_workspace_id = ${workspaceId}
            and owning_finalize.issue_id = ${issueId}
            and owning_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and owning_finalize.phase = 'workspace_finalize' and owning_finalize.status = 'succeeded'
            and owning_finalize.started_at <= latest_blocker_operation.started_at
            and owning_finalize.finished_at >= latest_blocker_operation.finished_at
        )
      )
      and not (
        latest_blocker_operation.status in ('succeeded', 'failed', 'skipped')
        and exists (
          select 1 from workspace_operations recovery_finalize
          where recovery_finalize.company_id = ${companyId}::uuid
            and recovery_finalize.issue_id = ${issueId}
            and recovery_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and recovery_finalize.phase = 'workspace_finalize' and recovery_finalize.status = 'succeeded'
            and recovery_finalize.metadata->>'owningService' = 'workspace_recovery'
            and (recovery_finalize.execution_workspace_id is null
              or recovery_finalize.execution_workspace_id = ${workspaceId})
            and recovery_finalize.started_at >= coalesce(latest_blocker_operation.finished_at, latest_blocker_operation.started_at)
        )
      )
      and not (
        latest_blocker_operation.status in ('succeeded', 'failed', 'skipped')
        and exists (
          select 1 from heartbeat_runs settled_owner_run
          where settled_owner_run.company_id = ${companyId}::uuid
            and settled_owner_run.id = latest_blocker_operation.heartbeat_run_id
            and settled_owner_run.status in (${sql.join([...TERMINAL_HEARTBEAT_RUN_STATUSES].map(status => sql`${status}`), sql`, `)})
        )
        and exists (
          select 1 from workspace_operations settled_run_finalize
          where settled_run_finalize.company_id = ${companyId}::uuid
            and settled_run_finalize.issue_id = ${issueId}
            and settled_run_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and settled_run_finalize.phase = 'workspace_finalize' and settled_run_finalize.status = 'succeeded'
            and (settled_run_finalize.execution_workspace_id is null
              or settled_run_finalize.execution_workspace_id = ${workspaceId})
        )
      )
  )`;
}

export function isDoneBlockerPendingFinalizeSql(companyId: string, issueId: SQL, workspaceId: SQL) {
  return sql`${workspaceId} is not null and exists (
    select 1
    from (values (${workspaceId})) candidate(workspace_id)
    left join lateral (
      select started_at, created_at from (
        select id, phase, status, started_at, created_at from workspace_operations
        where company_id = ${companyId}::uuid
          and execution_workspace_id = candidate.workspace_id
        order by started_at desc offset 0
      ) workspace_history
      where phase = 'workspace_finalize' and status = 'succeeded'
      order by started_at desc, created_at desc, id desc limit 1
    ) finalized on true
    left join lateral (
      select phase, status, started_at, created_at from workspace_operations
      where company_id = ${companyId}::uuid
        and execution_workspace_id = candidate.workspace_id and issue_id is null
      order by started_at desc, created_at desc, id desc limit 1
    ) legacy on true
    cross join lateral (
      select
        finalized.started_at as finalized_at,
        finalized.created_at as finalized_created_at,
        legacy.phase,
        legacy.status,
        legacy.started_at,
        legacy.created_at
    ) blocker_workspace_facts
    where ${pendingFinalizeBlockerCondition(companyId, issueId, workspaceId)}
  )`;
}

export async function listPendingFinalizeBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }>,
  lockSources = false,
): Promise<Set<string>> {
  const pending = new Set<string>();
  const pairs = [...new Map(blockerWorkspacePairs.map(pair => [`${pair.blockerIssueId}:${pair.executionWorkspaceId}`, pair])).values()];
  if (lockSources) {
    const workspaceIds = [...new Set(pairs.map(pair => pair.executionWorkspaceId))];
    for (const chunk of chunkList(workspaceIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      await dbOrTx.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, chunk)))
        .for("update", { noWait: true });
      await dbOrTx.select({ id: workspaceOperations.id }).from(workspaceOperations)
        .where(and(eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.executionWorkspaceId, chunk)))
        .for("share", { noWait: true });
    }
  }
  // Each pair occurs in both the source and the workspace scope.
  for (const chunk of chunkList(pairs, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2)) {
    const values = sql.join(chunk.map(pair => sql`(${pair.blockerIssueId}::uuid, ${pair.executionWorkspaceId}::uuid)`), sql`, `);
    const rows = await dbOrTx.select({ id: sql<string>`blocker_source.issue_id` })
      .from(sql`(values ${values}) as blocker_source(issue_id, workspace_id)`)
      .leftJoin(blockerWorkspaceFacts(companyId, sql`select workspace_id from (values ${values}) workspace_scope(issue_id, workspace_id)`),
        sql`blocker_workspace_facts.workspace_id = blocker_source.workspace_id`)
      .where(pendingFinalizeBlockerCondition(companyId, sql`blocker_source.issue_id`, sql`blocker_source.workspace_id`));
    for (const row of rows) pending.add(row.id);
  }
  return pending;
}

/**
 * Whether a heartbeat run has reached a terminal state or no longer exists.
 * A terminal/missing run can make no further progress on its execution
 * workspace, so callers must not wait on it to advance an in-flight operation.
 */
export async function heartbeatRunIsTerminalOrMissing(
  dbOrTx: Pick<Db, "select">,
  runId: string,
): Promise<boolean> {
  const run = await dbOrTx
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .then((rows: Array<{ status: string }>) => rows[0] ?? null);
  if (!run) return true;
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status);
}

/**
 * Returns whether a specific run's sync-back on a specific execution workspace
 * has settled — i.e. the accept/review gates that guard against a still-in-flight
 * worktree sync no longer need to block on this run.
 *
 * Semantics:
 * - No operations recorded → settled. The run never touched the workspace state
 *   the gates protect.
 * - Earlier phases recorded but no `workspace_finalize` yet → NOT settled. The
 *   sync-back hasn't been attempted; the gate should wait for it.
 * - Latest `workspace_finalize` reached a terminal status (`succeeded`, `failed`,
 *   or `skipped`) → settled. A finalize that ran and finished is done even if it
 *   failed: it will not retry within this run, so continuing to block would wedge
 *   the gate forever — a failed sync-back must not permanently block a
 *   confirmation accept behind a misleading "still syncing" error.
 * - Latest `workspace_finalize` is still `running` → in flight, so NOT settled —
 *   unless the owning run has itself ended, in which case the `running` record is
 *   stale (the process died mid-finalize) and we treat it as settled rather than
 *   wait on a run that can never make progress.
 */
export async function runWorkspaceIsFinalized(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  executionWorkspaceId: string,
  runId: string,
): Promise<boolean> {
  const rows = await dbOrTx
    .select({
      phase: workspaceOperations.phase,
      status: workspaceOperations.status,
    })
    .from(workspaceOperations)
    .where(
      and(
        eq(workspaceOperations.companyId, companyId),
        eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId),
        eq(workspaceOperations.heartbeatRunId, runId),
      ),
    )
    .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt), asc(workspaceOperations.id));

  if (rows.length === 0) return true;

  let latestFinalize: { status: string } | null = null;
  for (const row of rows) {
    if (row.phase === "workspace_finalize") latestFinalize = row;
  }

  // The run touched the workspace but hasn't reached the sync-back phase yet.
  if (!latestFinalize) return false;

  // A finalize that reached any terminal status is settled — including `failed`
  // and `skipped`. It will not retry within this run, so gates must stop waiting.
  if (latestFinalize.status !== "running") return true;

  // Finalize is still marked `running`. It is only genuinely in flight while the
  // owning run is alive; a `running` record left behind by an ended run is stale.
  return heartbeatRunIsTerminalOrMissing(dbOrTx, runId);
}

export async function listIssueDependencyReadinessMap(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueIds: string[],
  lockSources = false,
) {
  const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
  const readinessMap = new Map<string, IssueDependencyReadiness>();
  for (const issueId of uniqueIssueIds) {
    readinessMap.set(issueId, createIssueDependencyReadiness(issueId));
  }
  if (uniqueIssueIds.length === 0) return readinessMap;

  type CombinedBlockerRow = {
    kind: string;
    issueId: string;
    blockerIssueId: string | null;
    blockerStatus: string | null;
    blockerExecutionWorkspaceId: string | null;
  };

  let combinedRows: CombinedBlockerRow[];
  if (!lockSources) {
    const issueBranch = dbOrTx
      .select({
        kind: sql<string>`'issue'`.as("kind"),
        issueId: issueRelations.relatedIssueId,
        blockerIssueId: sql<string | null>`${issueRelations.issueId}::text`.as("blocker_issue_id"),
        blockerStatus: sql<string | null>`${issues.status}`.as("blocker_status"),
        blockerExecutionWorkspaceId: sql<string | null>`${issues.executionWorkspaceId}::text`.as(
          "blocker_execution_workspace_id",
        ),
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, uniqueIssueIds),
        ),
      );
    const reqBranch = dbOrTx
      .select({
        kind: sql<string>`'requirement'`.as("kind"),
        issueId: issueRequirementLinks.issueId,
        blockerIssueId: sql<string | null>`null::text`.as("blocker_issue_id"),
        blockerStatus: sql<string | null>`null::text`.as("blocker_status"),
        blockerExecutionWorkspaceId: sql<string | null>`null::text`.as(
          "blocker_execution_workspace_id",
        ),
      })
      .from(issueRequirementLinks)
      .innerJoin(
        recordRequirements,
        and(
          eq(recordRequirements.id, issueRequirementLinks.recordRequirementId),
          eq(recordRequirements.cachedOutcome, "unmet"),
        ),
      )
      .innerJoin(
        coordinationRequirements,
        and(
          eq(coordinationRequirements.id, recordRequirements.requirementId),
          isNull(coordinationRequirements.archivedAt),
        ),
      )
      .innerJoin(
        companyRecords,
        and(
          eq(companyRecords.id, recordRequirements.recordId),
          isNull(companyRecords.archivedAt),
        ),
      )
      .where(
        and(
          eq(issueRequirementLinks.companyId, companyId),
          eq(issueRequirementLinks.role, "blocked_by"),
          inArray(issueRequirementLinks.issueId, uniqueIssueIds),
        ),
      );
    combinedRows = await issueBranch.unionAll(reqBranch);
  } else {
    const lockedIssueRows = await dbOrTx
      .select({
        issueId: issueRelations.relatedIssueId,
        blockerIssueId: issueRelations.issueId,
        blockerStatus: issues.status,
        blockerExecutionWorkspaceId: issues.executionWorkspaceId,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, uniqueIssueIds),
        ),
      )
      .for("update", { noWait: true });
    const lockedReqRows = await dbOrTx
      .select({
        issueId: issueRequirementLinks.issueId,
        outcome: recordRequirements.cachedOutcome,
      })
      .from(issueRequirementLinks)
      .innerJoin(
        recordRequirements,
        eq(recordRequirements.id, issueRequirementLinks.recordRequirementId),
      )
      .innerJoin(
        coordinationRequirements,
        and(
          eq(coordinationRequirements.id, recordRequirements.requirementId),
          isNull(coordinationRequirements.archivedAt),
        ),
      )
      .innerJoin(
        companyRecords,
        and(
          eq(companyRecords.id, recordRequirements.recordId),
          isNull(companyRecords.archivedAt),
        ),
      )
      .where(
        and(
          eq(issueRequirementLinks.companyId, companyId),
          eq(issueRequirementLinks.role, "blocked_by"),
          inArray(issueRequirementLinks.issueId, uniqueIssueIds),
        ),
      )
      .for("update", { noWait: true });
    combinedRows = [
      ...lockedIssueRows.map((r) => ({
        kind: "issue",
        issueId: r.issueId,
        blockerIssueId: r.blockerIssueId,
        blockerStatus: r.blockerStatus,
        blockerExecutionWorkspaceId: r.blockerExecutionWorkspaceId,
      })),
      ...lockedReqRows
        .filter((r) => r.outcome === "unmet")
        .map((r) => ({
          kind: "requirement",
          issueId: r.issueId,
          blockerIssueId: null,
          blockerStatus: null,
          blockerExecutionWorkspaceId: null,
        })),
    ];
  }

  const blockerRows = combinedRows.filter(
    (r): r is CombinedBlockerRow & { blockerIssueId: string; blockerStatus: string } =>
      r.kind === "issue" && r.blockerIssueId !== null && r.blockerStatus !== null,
  );
  const unmetReqRows = combinedRows.filter((r) => r.kind === "requirement");

  // Collect issue/workspace pairs of "done" blockers — these are the only ones
  // subject to the workspace-finalize barrier. Blockers that aren't done already
  // mark the dependent as not-ready and don't need a finalize check.
  const doneBlockerWorkspacePairs: Array<{
    blockerIssueId: string;
    executionWorkspaceId: string;
  }> = [];
  for (const row of blockerRows) {
    if (row.blockerStatus === "done" && row.blockerExecutionWorkspaceId) {
      doneBlockerWorkspacePairs.push({
        blockerIssueId: row.blockerIssueId,
        executionWorkspaceId: row.blockerExecutionWorkspaceId,
      });
    }
  }
  const pendingFinalizeBlockerIssueIds =
    await listPendingFinalizeBlockerIssueIds(
      dbOrTx,
      companyId,
      doneBlockerWorkspacePairs,
      lockSources,
    );

  for (const row of blockerRows) {
    const current =
      readinessMap.get(row.issueId) ??
      createIssueDependencyReadiness(row.issueId);
    current.blockerIssueIds.push(row.blockerIssueId);
    if (row.blockerStatus !== "done") {
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    } else if (
      row.blockerExecutionWorkspaceId &&
      pendingFinalizeBlockerIssueIds.has(row.blockerIssueId)
    ) {
      current.unresolvedBlockerIssueIds.push(row.blockerIssueId);
      current.unresolvedBlockerCount += 1;
      current.pendingFinalizeBlockerIssueIds.push(row.blockerIssueId);
      current.allBlockersDone = false;
      current.isDependencyReady = false;
    }
    readinessMap.set(row.issueId, current);
  }

  for (const row of unmetReqRows) {
    const current =
      readinessMap.get(row.issueId) ?? createIssueDependencyReadiness(row.issueId);
    current.unresolvedBlockerCount += 1;
    current.allBlockersDone = false;
    current.isDependencyReady = false;
    readinessMap.set(row.issueId, current);
  }

  return readinessMap;
}

async function listUnresolvedBlockerDetails(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  unresolvedBlockerIssueIds: string[],
  pendingFinalizeBlockerIssueIds: string[] = [],
) {
  if (unresolvedBlockerIssueIds.length === 0) return [];
  const pendingFinalizeIds = new Set(pendingFinalizeBlockerIssueIds);
  const rows = await dbOrTx
    .select({
      issueId: issues.id,
      identifier: issues.identifier,
      title: issues.title,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.id, unresolvedBlockerIssueIds),
      ),
    );
  const rowsById = new Map(rows.map((row) => [row.issueId, row]));
  return unresolvedBlockerIssueIds.map((issueId) => {
    const row = rowsById.get(issueId);
    return {
      issueId,
      identifier: row?.identifier ?? null,
      title: row?.title ?? null,
      reason: pendingFinalizeIds.has(issueId)
        ? ("pending_finalize" as const)
        : ("not_done" as const),
    };
  });
}

async function listUnresolvedBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerIssueIds: string[],
) {
  const uniqueBlockerIssueIds = [...new Set(blockerIssueIds.filter(Boolean))];
  if (uniqueBlockerIssueIds.length === 0) return [];
  return dbOrTx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.id, uniqueBlockerIssueIds),
        // Cancelled blockers intentionally remain unresolved until the relation changes.
        ne(issues.status, "done"),
      ),
    )
    .then((rows) => rows.map((row) => row.id));
}
async function getProjectDefaultGoalId(
  db: ProjectGoalReader,
  companyId: string,
  projectId: string | null | undefined,
) {
  if (!projectId) return null;
  const row = await db
    .select({ goalId: projects.goalId })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  return row?.goalId ?? null;
}

async function getWorkspaceInheritanceIssue(
  db: DbReader,
  companyId: string,
  issueId: string,
) {
  const issue = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
      projectWorkspaceId: issues.projectWorkspaceId,
      executionWorkspaceId: issues.executionWorkspaceId,
      executionWorkspaceSettings: issues.executionWorkspaceSettings,
    })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  if (!issue) {
    throw notFound("Workspace inheritance issue not found");
  }
  return issue;
}

export function participatedByAgentCondition(companyId: string, agentId: string) {
  return sql<boolean>`(
    ${issues.assigneeAgentId} = ${agentId}
    OR (${issues.createdByAgentId} = ${agentId} AND ${issues.createdByAgentId} IS NOT NULL)
    OR EXISTS (
      SELECT 1
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorAgentId} = ${agentId}
        AND ${issueComments.authorAgentId} IS NOT NULL
        AND ${issueComments.issueId} = ${issues.id}
    )
    OR EXISTS (
      SELECT 1
      FROM ${activityLog}
      WHERE ${activityLog.companyId} = ${companyId}
        AND ${activityLog.entityType} = 'issue'
        AND ${activityLog.agentId} = ${agentId}
        AND ${activityLog.agentId} IS NOT NULL
        AND ${activityLog.entityId} = ${issues.id}::text
    )
  )`;
}

function myLastCommentAtExpr(companyId: string, userId: string) {
  return sql<Date | null>`
    (
      SELECT MAX(${issueComments.createdAt})
      FROM ${issueComments}
      WHERE ${issueComments.issueId} = ${issues.id}
        AND ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorUserId} = ${userId}
        AND ${directHumanCommentCondition()}
    )
  `;
}

function myLastReadAtExpr(companyId: string, userId: string) {
  return sql<Date | null>`
    (
      SELECT MAX(${issueReadStates.lastReadAt})
      FROM ${issueReadStates}
      WHERE ${issueReadStates.issueId} = ${issues.id}
        AND ${issueReadStates.companyId} = ${companyId}
        AND ${issueReadStates.userId} = ${userId}
    )
  `;
}

function myLastTouchAtExpr(companyId: string, userId: string, facts?: UnreadCommentFacts) {
  const myLastCommentAt = facts?.lastCommentAt ?? myLastCommentAtExpr(companyId, userId);
  const myLastReadAt = facts?.lastReadAt ?? myLastReadAtExpr(companyId, userId);
  return sql<Date | null>`
    GREATEST(
      COALESCE(${myLastCommentAt}, to_timestamp(0)),
      COALESCE(${myLastReadAt}, to_timestamp(0)),
      COALESCE(CASE WHEN ${issues.createdByUserId} = ${userId} AND ${humanCreatedIssueCondition()} THEN ${issues.createdAt} ELSE NULL END, to_timestamp(0)),
      COALESCE(CASE WHEN ${issues.assigneeUserId} = ${userId} THEN ${issues.createdAt} ELSE NULL END, to_timestamp(0))
    )
  `;
}

function issueLatestCommentAtExpr(companyId: string) {
  return sql<Date | null>`
    (
      SELECT MAX(${issueComments.createdAt})
      FROM ${issueComments}
      WHERE ${issueComments.issueId} = ${issues.id}
        AND ${issueComments.companyId} = ${companyId}
    )
  `;
}

function issueLatestLogAtExpr(companyId: string, issueIdExpr: SQL = sql`${issues.id}`) {
  return sql<Date | null>`
    (
      SELECT MAX(${activityLog.createdAt})
      FROM ${activityLog}
      WHERE ${activityLog.companyId} = ${companyId}
        AND ${activityLog.entityType} = 'issue'
        AND ${activityLog.entityId} = ${issueIdExpr}::text
        AND NOT ${automaticReadRecoveryCleanupCondition()}
        AND ${activityLog.action} NOT IN (${sql.join(
          ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
          sql`, `,
        )})
    )
  `;
}

function issueCanonicalLastActivityAtExpr(
  companyId: string,
  options?: { issueId?: SQL; updatedAt?: SQL; latestCommentAt?: SQL },
) {
  const issueIdExpr = options?.issueId ?? sql`${issues.id}`;
  const updatedAtExpr = options?.updatedAt ?? sql`${issues.updatedAt}`;
  const latestCommentAt = options?.latestCommentAt ?? issueLatestCommentAtExpr(companyId);
  const latestLogAt = issueLatestLogAtExpr(companyId, issueIdExpr);
  return sql<Date>`
    GREATEST(
      ${updatedAtExpr},
      COALESCE(${latestCommentAt}, to_timestamp(0)),
      COALESCE(${latestLogAt}, to_timestamp(0))
    )
  `;
}

type UnreadCommentFacts = { lastCommentAt: SQL; lastReadAt: SQL; lastExternalCommentAt: SQL };

/** Batch callers can supply the same facts once; the unread rules stay here. */
export function unreadForUserCondition(
  companyId: string,
  userId: string,
  facts?: UnreadCommentFacts,
  options?: { scopedIssueIds?: readonly string[]; alreadyTouched?: boolean },
) {
  const touchedCondition = options?.alreadyTouched
    ? null
    : touchedByUserCondition(
        companyId,
        userId,
        facts ? sql<boolean>`${facts.lastCommentAt} is not null` : undefined,
        options,
      );
  const myLastTouchAt = myLastTouchAtExpr(companyId, userId, facts);
  const myLastRequestReadAt = sql`GREATEST(
    COALESCE(${facts?.lastCommentAt ?? myLastCommentAtExpr(companyId, userId)}, to_timestamp(0)),
    COALESCE(${facts?.lastReadAt ?? myLastReadAtExpr(companyId, userId)}, to_timestamp(0))
  )`;
  const unreadActivityCondition = sql<boolean>`(${facts ? sql`${facts.lastExternalCommentAt} > ${myLastTouchAt}` : sql`EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.deletedAt} IS NULL
          AND (
            ${issueComments.authorUserId} IS NULL
            OR ${issueComments.authorUserId} <> ${userId}
          )
          AND ${issueComments.createdAt} > ${myLastTouchAt}
      )`} OR ${pendingUserRequestCondition(companyId, userId, myLastRequestReadAt)}
      OR ${withdrawnForUserCondition(companyId, userId, myLastRequestReadAt)})`;
  if (!touchedCondition) return unreadActivityCondition;
  return sql<boolean>`(
      ${touchedCondition}
      AND ${unreadActivityCondition}
    )`;
}

/**
 * Ids of every issue the user participated in, built from indexed sources.
 * Each UNION member is one branch of `touchedByUserCondition`, so membership
 * equals that condition. The result is aliased `mine_participants` (`id`).
 */
export function mineParticipationIssueIds(db: Db, companyId: string, userId: string) {
  const directlyParticipated = or(
    and(eq(issues.createdByUserId, userId), humanCreatedIssueCondition()),
    eq(issues.assigneeUserId, userId),
  );
  const participationSources = unionAll(
    db.select({ id: sql<string | null>`${issues.id}`.as("id") }).from(issues).where(and(
      eq(issues.companyId, companyId),
      directlyParticipated,
    )),
    db.select({ id: sql<string | null>`case when length(${activityLog.entityId}) = 36 and ${activityLog.entityId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then ${activityLog.entityId}::uuid end`.as("id") }).from(activityLog).where(
      userParticipationActivityCondition(companyId, userId),
    ),
    db.select({ id: sql<string | null>`${issueComments.issueId}`.as("id") }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), eq(issueComments.authorUserId, userId), directHumanCommentCondition(),
    )),
    db.select({ id: sql<string | null>`${issues.id}`.as("id") }).from(issueThreadInteractions)
      .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, companyId)))
      .where(pendingUserRequestRowCondition(companyId, userId)),
  ).as("mine_participation_sources");
  return db.selectDistinct({ id: participationSources.id }).from(participationSources).as("mine_participants");
}

/**
 * A different person withdrew a request on this task that was for this user
 * after they last read it (PAP-749 plan §6, Rule 12): the task shows unread in
 * their Mine list. Reads the receipt on the activity entry; no extra state.
 */
function withdrawnForUserCondition(companyId: string, userId: string, readAt: SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM ${activityLog}
    WHERE ${activityLog.companyId} = ${companyId}
      AND (${activityLog.details} ->> 'handledForUserId') = ${userId}
      AND ${activityLog.details} -> 'receipt' ->> 'outcome' = 'withdrawn'
      AND ${activityLog.details} -> 'receipt' ->> 'issueId' = ${issues.id}::text
      AND ${activityLog.createdAt} > ${readAt}
  )`;
}

export function inboxVisibleForUserCondition(companyId: string, userId: string) {
  return sql<boolean>`
    NOT EXISTS (
      SELECT 1
      FROM ${issueInboxArchives}
      WHERE ${issueInboxArchives.issueId} = ${issues.id}
        AND ${issueInboxArchives.companyId} = ${companyId}
        AND ${issueInboxArchives.userId} = ${userId}
        AND NOT ${inboxArchiveReactivatedCondition(companyId, userId, {
          issueId: sql`${issues.id}`,
          status: sql`${issues.status}`,
          completedAt: sql`${issues.completedAt}`,
          archivedAt: sql`${issueInboxArchives.archivedAt}`,
        })}
    )
  `;
}

const LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS = [
  "plugin:paperclipai.content-machine:case",
  "plugin:paperclipai.content-machine:evaluation",
  "plugin:paperclipai.content-machine:source-sync",
] as const;

export function nonPluginOperationIssueCondition() {
  return sql<boolean>`NOT (
    ${issues.originKind} LIKE 'plugin:%:operation'
    OR ${issues.originKind} LIKE 'plugin:%:operation:%'
    OR ${inArray(issues.originKind, LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS)}
  )`;
}

export function shouldIncludePluginOperationIssues(filters: IssueFilters | undefined) {
  return Boolean(
    filters?.includePluginOperations ||
    filters?.originKind ||
    filters?.originKindPrefix ||
    filters?.originId ||
    filters?.projectId,
  );
}

function normalizeOptionalDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function maxValidDate(
  a: Date | null,
  b: Date | null,
  c: Date | null,
  d: Date | null,
): Date | null {
  let latest: Date | null = null;
  let latestTime = -Infinity;
  if (a !== null) {
    latest = a;
    latestTime = a.getTime();
  }
  if (b !== null) {
    const t = b.getTime();
    if (t > latestTime) {
      latest = b;
      latestTime = t;
    }
  }
  if (c !== null) {
    const t = c.getTime();
    if (t > latestTime) {
      latest = c;
      latestTime = t;
    }
  }
  if (d !== null) {
    const t = d.getTime();
    if (t > latestTime) {
      latest = d;
    }
  }
  return latest;
}

export function deriveIssueUserContext(
  issue: IssueUserContextInput,
  userId: string,
  stats:
    | {
        isUnreadForMe?: boolean;
        myLastCommentAt: Date | string | null;
        myLastReadAt: Date | string | null;
        lastExternalCommentAt: Date | string | null;
      }
    | null
    | undefined,
) {
  const myLastCommentAt = normalizeOptionalDate(stats?.myLastCommentAt);
  const myLastReadAt = normalizeOptionalDate(stats?.myLastReadAt);
  const createdTouchAt =
    issue.createdByUserId === userId && !isAgentCreatedIssue(issue)
      ? normalizeOptionalDate(issue.createdAt)
      : null;
  const assignedTouchAt =
    issue.assigneeUserId === userId ? normalizeOptionalDate(issue.createdAt) : null;
  const myLastTouchAt = maxValidDate(
    myLastCommentAt,
    myLastReadAt,
    createdTouchAt,
    assignedTouchAt,
  );
  const lastExternalCommentAt = normalizeOptionalDate(stats?.lastExternalCommentAt);
  const isUnreadForMe = stats?.isUnreadForMe ?? Boolean(
    myLastTouchAt &&
    lastExternalCommentAt &&
    lastExternalCommentAt.getTime() > myLastTouchAt.getTime(),
  );

  return {
    myLastTouchAt,
    lastExternalCommentAt,
    isUnreadForMe,
  };
}

export function latestIssueActivityAt(
  ...values: Array<Date | string | null | undefined>
): Date | null {
  let latest: Date | null = null;
  let latestTime = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const normalized = normalizeOptionalDate(values[i]);
    if (normalized === null) continue;
    const t = normalized.getTime();
    if (t > latestTime) {
      latest = normalized;
      latestTime = t;
    }
  }
  return latest;
}

type InboxArchiveAttributionRow = {
  issueId: string;
  archivedAt: Date;
  archivedByActorType: "user" | "agent";
  archivedByAgentId: string | null;
  archivedByRunId: string | null;
};

async function inboxArchiveRowsForIssues(
  dbOrTx: Db,
  companyId: string,
  userId: string,
  issueIds: string[],
): Promise<InboxArchiveAttributionRow[]> {
  if (issueIds.length === 0) return [];
  return dbOrTx
    .select({
      issueId: issueInboxArchives.issueId,
      archivedAt: issueInboxArchives.archivedAt,
      archivedByActorType: issueInboxArchives.archivedByActorType,
      archivedByAgentId: issueInboxArchives.archivedByAgentId,
      archivedByRunId: issueInboxArchives.archivedByRunId,
    })
    .from(issueInboxArchives)
    .where(
      and(
        eq(issueInboxArchives.companyId, companyId),
        eq(issueInboxArchives.userId, userId),
        inArray(issueInboxArchives.issueId, issueIds),
      ),
    );
}

function activeInboxArchiveFields(
  archive: InboxArchiveAttributionRow | undefined,
  lastActivityAt: Date,
) {
  if (!archive || archive.archivedAt.getTime() < lastActivityAt.getTime())
    return {};
  return {
    archivedAt: archive.archivedAt,
    archivedByActorType: archive.archivedByActorType,
    archivedByAgentId: archive.archivedByAgentId,
    archivedByRunId: archive.archivedByRunId,
  };
}

function issueListOrderBy(
  companyId: string,
  {
    hasSearch,
    priorityOrder,
    searchOrder,
    sortField,
    sortDir,
  }: {
    hasSearch: boolean;
    priorityOrder: SQL;
    searchOrder: SQL;
    sortField?: IssueFilters["sortField"];
    sortDir?: IssueFilters["sortDir"];
  },
) {
  if (sortField === "id") return [sortDir === "desc" ? desc(issues.id) : asc(issues.id)];
  if (sortField === "created") {
    return sortDir === "asc"
      ? [asc(issues.createdAt), asc(issues.id)]
      : [desc(issues.createdAt), desc(issues.id)];
  }
  const canonicalLastActivityAt = issueCanonicalLastActivityAtExpr(companyId);
  if (sortField === "updated") {
    const activityOrder =
      sortDir === "asc"
        ? asc(canonicalLastActivityAt)
        : desc(canonicalLastActivityAt);
    const updatedOrder =
      sortDir === "asc" ? asc(issues.updatedAt) : desc(issues.updatedAt);
    const idOrder = sortDir === "asc" ? asc(issues.id) : desc(issues.id);
    return hasSearch
      ? [asc(searchOrder), activityOrder, updatedOrder, idOrder]
      : [activityOrder, updatedOrder, idOrder];
  }

  return [
    hasSearch ? asc(searchOrder) : asc(priorityOrder),
    asc(priorityOrder),
    desc(canonicalLastActivityAt),
    desc(issues.updatedAt),
    desc(issues.id),
  ];
}

async function labelMapForIssues(
  dbOrTx: any,
  issueIds: string[],
): Promise<Map<string, IssueLabelRow[]>> {
  const map = new Map<string, IssueLabelRow[]>();
  if (issueIds.length === 0) return map;
  const chunkResults = await mapWithConcurrency<string[], Array<{ issueId: string; label: IssueLabelRow }>>(
    chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE),
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async (issueIdChunk) =>
      dbOrTx
        .select({
          issueId: issueLabels.issueId,
          label: labels,
        })
        .from(issueLabels)
        .innerJoin(labels, eq(issueLabels.labelId, labels.id))
        .where(
          issueIdChunk.length === 1
            ? eq(issueLabels.issueId, issueIdChunk[0]!)
            : sql`${issueLabels.issueId} = ANY(${sql.param(issueIdChunk)}::uuid[])`,
        )
        .orderBy(asc(labels.name), asc(labels.id)),
  );
  for (const rows of chunkResults) {
    for (const row of rows) {
      const existing = map.get(row.issueId);
      if (existing) existing.push(row.label);
      else map.set(row.issueId, [row.label]);
    }
  }
  return map;
}

async function labelAndCatalogForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<[Map<string, IssueLabelRow[]>, Map<string, IssueLabelRow[]>]> {
  const labelsByIssueId = new Map<string, IssueLabelRow[]>();
  const catalogByCompanyId = new Map<string, IssueLabelRow[]>();
  if (issueIds.length === 0) return [labelsByIssueId, catalogByCompanyId];
  if (issueIds.length > ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE) {
    return Promise.all([
      labelMapForIssues(dbOrTx, issueIds),
      companyLabelCatalogMap(dbOrTx, [companyId]),
    ]);
  }
  const rawRows = await dbOrTx.execute(sql<{
    issueId: string | null;
    id: string;
    companyId: string;
    name: string;
    labelKey: string | null;
    labelValue: string | null;
    color: string;
    createdAt: Date | string;
    updatedAt: Date | string;
  }>`
    SELECT
      ${issueLabels.issueId}::text AS "issueId",
      ${labels.id}::text AS "id",
      ${labels.companyId}::text AS "companyId",
      ${labels.name} AS "name",
      ${labels.labelKey} AS "labelKey",
      ${labels.labelValue} AS "labelValue",
      ${labels.color} AS "color",
      ${labels.createdAt} AS "createdAt",
      ${labels.updatedAt} AS "updatedAt"
    FROM ${issueLabels}
    INNER JOIN ${labels} ON ${issueLabels.labelId} = ${labels.id}
    WHERE ${issueLabels.issueId} = ANY(${sql.param(issueIds)}::uuid[])
    UNION ALL
    SELECT
      NULL::text AS "issueId",
      ${labels.id}::text AS "id",
      ${labels.companyId}::text AS "companyId",
      ${labels.name} AS "name",
      ${labels.labelKey} AS "labelKey",
      ${labels.labelValue} AS "labelValue",
      ${labels.color} AS "color",
      ${labels.createdAt} AS "createdAt",
      ${labels.updatedAt} AS "updatedAt"
    FROM ${labels}
    WHERE ${labels.companyId} = ${companyId}
    ORDER BY "name" ASC, "id" ASC
  `);
  const rows = (Array.isArray(rawRows) ? rawRows : Array.from(rawRows as Iterable<unknown>)) as Array<{
    issueId: string | null;
    id: string;
    companyId: string;
    name: string;
    labelKey: string | null;
    labelValue: string | null;
    color: string;
    createdAt: Date | string;
    updatedAt: Date | string;
  }>;
  for (const row of rows) {
    const label: IssueLabelRow = {
      id: row.id,
      companyId: row.companyId,
      name: row.name,
      labelKey: row.labelKey ?? null,
      labelValue: row.labelValue ?? null,
      color: row.color,
      createdAt: parseSqlTimestamp(row.createdAt) ?? new Date(0),
      updatedAt: parseSqlTimestamp(row.updatedAt) ?? new Date(0),
    };
    if (row.issueId === null) {
      const existing = catalogByCompanyId.get(label.companyId);
      if (existing) existing.push(label);
      else catalogByCompanyId.set(label.companyId, [label]);
    } else {
      const existing = labelsByIssueId.get(row.issueId);
      if (existing) existing.push(label);
      else labelsByIssueId.set(row.issueId, [label]);
    }
  }
  return [labelsByIssueId, catalogByCompanyId];
}

async function externalConversationStateMapForIssueIds(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, "active" | "waiting" | null>> {
  const map = new Map<string, "active" | "waiting" | null>();
  if (issueIds.length === 0) return map;
  const rows = await dbOrTx
    .select({
      id: issues.id,
      externalConversationState: externalConversationStateSql(),
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = ANY(${sql.param(issueIds)}::uuid[])`,
      ),
    );
  for (const row of rows as Array<{ id: string; externalConversationState: "active" | "waiting" | null }>) {
    if (row.externalConversationState !== null) {
      map.set(row.id, row.externalConversationState);
    }
  }
  return map;
}

async function companyLabelCatalogMap(
  dbOrTx: any,
  companyIds: string[],
): Promise<Map<string, IssueLabelRow[]>> {
  const uniqueCompanyIds = [...new Set(companyIds.filter(Boolean))];
  const map = new Map<string, IssueLabelRow[]>();
  if (uniqueCompanyIds.length === 0) return map;
  const rows: IssueLabelRow[] = await dbOrTx
    .select()
    .from(labels)
    .where(inArray(labels.companyId, uniqueCompanyIds))
    .orderBy(asc(labels.name), asc(labels.id));
  for (const row of rows) {
    const existing = map.get(row.companyId);
    if (existing) existing.push(row);
    else map.set(row.companyId, [row]);
  }
  return map;
}

function hasEmptyKvLabelValue(
  kvLabels: Record<string, string> | null | undefined,
): boolean {
  if (!kvLabels) return false;
  for (const key in kvLabels) {
    if (Object.prototype.hasOwnProperty.call(kvLabels, key) && kvLabels[key] === "") {
      return true;
    }
  }
  return false;
}

function buildCatalogTagIndexByCompany(
  catalogByCompanyId?: Map<string, IssueLabelRow[]>,
): Map<string, Map<string, IssueLabelRow>> | undefined {
  if (!catalogByCompanyId || catalogByCompanyId.size === 0) return undefined;
  const indexByCompany = new Map<string, Map<string, IssueLabelRow>>();
  for (const [companyId, entries] of catalogByCompanyId) {
    const tagByKey = new Map<string, IssueLabelRow>();
    for (const entry of entries) {
      if (entry.labelValue != null && entry.labelValue !== "") continue;
      const key = effectiveLabelCatalogKey(entry);
      if (!tagByKey.has(key)) {
        tagByKey.set(key, entry);
      }
    }
    indexByCompany.set(companyId, tagByKey);
  }
  return indexByCompany;
}

function resolveIssueLabelsForRow(
  row: Pick<IssueRow, "id" | "companyId" | "kvLabels">,
  labelsByIssueId: Map<string, IssueLabelRow[]>,
  catalogTagIndexByCompany?: Map<string, Map<string, IssueLabelRow>>,
): {
  kvLabels: Record<string, string>;
  labels: IssueLabelRow[];
  labelIds: string[];
} {
  const legacyIssueLabels = labelsByIssueId.get(row.id);
  const rawKvLabels = row.kvLabels;
  if (!legacyIssueLabels || legacyIssueLabels.length === 0) {
    const unifiedKvLabels = rawKvLabels ? { ...rawKvLabels } : {};
    const companyCatalogTags = catalogTagIndexByCompany?.get(row.companyId);
    if (!companyCatalogTags || companyCatalogTags.size === 0 || !rawKvLabels) {
      return { kvLabels: unifiedKvLabels, labels: [], labelIds: [] };
    }
    let projectedLabels: IssueLabelRow[] | null = null;
    let labelIds: string[] | null = null;
    let seenIds: Set<string> | null = null;
    for (const key in unifiedKvLabels) {
      if (!Object.prototype.hasOwnProperty.call(unifiedKvLabels, key)) continue;
      if (unifiedKvLabels[key] !== "" || isReservedKvLabelKey(key)) continue;
      const match = companyCatalogTags.get(key);
      if (!match) continue;
      if (!projectedLabels) {
        projectedLabels = [match];
        labelIds = [match.id];
      } else {
        if (!seenIds) {
          seenIds = new Set(labelIds!);
        }
        if (!seenIds.has(match.id)) {
          seenIds.add(match.id);
          projectedLabels.push(match);
          labelIds!.push(match.id);
        }
      }
    }
    return {
      kvLabels: unifiedKvLabels,
      labels: projectedLabels ?? [],
      labelIds: labelIds ?? [],
    };
  }

  const unifiedKvLabels = mergeLegacyLabelsIntoKvLabels(
    rawKvLabels ?? {},
    legacyIssueLabels,
  );
  const companyCatalogTags = catalogTagIndexByCompany?.get(row.companyId);
  const byId = new Map<string, IssueLabelRow>();
  for (const legacy of legacyIssueLabels) {
    if (legacy.labelValue != null && legacy.labelValue !== "") continue;
    const key = effectiveLabelCatalogKey(legacy);
    if (unifiedKvLabels[key] === "") {
      byId.set(legacy.id, legacy);
    }
  }
  if (companyCatalogTags) {
    for (const key in unifiedKvLabels) {
      if (!Object.prototype.hasOwnProperty.call(unifiedKvLabels, key)) continue;
      if (unifiedKvLabels[key] !== "" || isReservedKvLabelKey(key)) continue;
      const match = companyCatalogTags.get(key);
      if (match && !byId.has(match.id)) {
        byId.set(match.id, match);
      }
    }
  }
  const projectedLabels: IssueLabelRow[] = [];
  const labelIds: string[] = [];
  for (const label of byId.values()) {
    projectedLabels.push(label);
    labelIds.push(label.id);
  }
  return { kvLabels: unifiedKvLabels, labels: projectedLabels, labelIds };
}

export type IssueListInputRow = Omit<IssueRow, "claimTokenHash"> & {
  claimTokenHash?: unknown;
};

function cloneRowWithoutClaimTokenHash<T extends Record<string, unknown>>(
  row: T,
): Omit<T, "claimTokenHash"> {
  const { claimTokenHash: _claimTokenHash, ...safeRow } = row as T & {
    claimTokenHash?: unknown;
  };
  return safeRow;
}

function copyIssueListRow(row: Record<string, unknown>): Record<string, unknown> {
  const prototype = Object.getPrototypeOf(row);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.prototype.hasOwnProperty.call(row, "__proto__") ||
    Object.getOwnPropertySymbols(row).length > 0
  ) {
    return "claimTokenHash" in row ? cloneRowWithoutClaimTokenHash(row) : { ...row };
  }
  const out: Record<string, unknown> = {};
  const keys = Object.keys(row);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key !== "claimTokenHash") out[key] = row[key];
  }
  return out;
}

export function attachIssueLabels(
  rows: IssueListInputRow[],
  labelsByIssueId: Map<string, IssueLabelRow[]>,
  watchdogByIssueId?: Map<string, IssueWatchdogSummary>,
  catalogByCompanyId?: Map<string, IssueLabelRow[]>,
): IssueWithLabels[] {
  const catalogTagIndexByCompany = buildCatalogTagIndexByCompany(catalogByCompanyId);
  return rows.map((row) => {
    const { kvLabels, labels, labelIds } = resolveIssueLabelsForRow(
      row,
      labelsByIssueId,
      catalogTagIndexByCompany,
    );
    const out = copyIssueListRow(row);
    out.kvLabels = kvLabels;
    out.labels = labels;
    out.labelIds = labelIds;
    out.watchdog = watchdogByIssueId?.get(row.id) ?? null;
    return out as unknown as IssueWithLabels;
  });
}

type LoadedIssueLabelData = {
  labelsByIssueId: Map<string, IssueLabelRow[]>;
  catalogByCompanyId: Map<string, IssueLabelRow[]>;
  watchdogByIssueId?: Map<string, IssueWatchdogSummary>;
};

async function loadIssueLabelData(
  dbOrTx: any,
  rows: IssueListInputRow[],
  options?: { omitWatchdog?: boolean },
): Promise<LoadedIssueLabelData> {
  if (rows.length === 0) {
    return {
      labelsByIssueId: new Map(),
      catalogByCompanyId: new Map(),
      watchdogByIssueId: new Map(),
    };
  }
  const issueIds = rows.map((row) => row.id);
  const companyIdsNeedingCatalog: string[] = [];
  for (const row of rows) {
    if (hasEmptyKvLabelValue(row.kvLabels)) {
      companyIdsNeedingCatalog.push(row.companyId);
    }
  }
  const [labelsByIssueId, catalogByCompanyId, watchdogByIssueId] = await Promise.all([
    labelMapForIssues(dbOrTx, issueIds),
    companyIdsNeedingCatalog.length > 0
      ? companyLabelCatalogMap(dbOrTx, companyIdsNeedingCatalog)
      : Promise.resolve(new Map<string, IssueLabelRow[]>()),
    options?.omitWatchdog
      ? Promise.resolve(new Map<string, IssueWatchdogSummary>())
      : watchdogMapForIssues(dbOrTx, rows),
  ]);
  return { labelsByIssueId, catalogByCompanyId, watchdogByIssueId };
}

export async function withIssueLabels(
  dbOrTx: any,
  rows: IssueListInputRow[],
  options?: { omitWatchdog?: boolean },
): Promise<IssueWithLabels[]> {
  if (rows.length === 0) return [];
  const { labelsByIssueId, catalogByCompanyId, watchdogByIssueId } =
    await loadIssueLabelData(dbOrTx, rows, options);
  return attachIssueLabels(rows, labelsByIssueId, watchdogByIssueId, catalogByCompanyId);
}

export type AssembleIssueListRowsInput = {
  pageRows: IssueListInputRow[];
  labelsByIssueId: Map<string, IssueLabelRow[]>;
  catalogByCompanyId?: Map<string, IssueLabelRow[]>;
  watchdogByIssueId?: Map<string, IssueWatchdogSummary>;
  runMap: Map<string, IssueActiveRunRow>;
  statsByIssueId: Map<
    string,
    {
      issueId: string;
      isUnreadForMe?: boolean;
      myLastCommentAt: Date | string | null;
      myLastReadAt: Date | string | null;
      lastExternalCommentAt: Date | string | null;
    }
  >;
  lastActivityByIssueId: Map<
    string,
    {
      issueId: string;
      latestCommentAt: Date | string | null;
      latestLogAt: Date | string | null;
    }
  >;
  archiveByIssueId: Map<string, InboxArchiveAttributionRow>;
  activeArchiveIds: Set<string> | null;
  inboxArchive?: { userId: string; mode: "exclude" | "include" | "archived" };
  includeBlockedBy: boolean;
  blockedByMap: Map<string, IssueRelationIssueSummary[]>;
  blockerAttentionByIssueId: Map<string, IssueBlockerAttention>;
  reviewAttentionByIssueId: Map<string, IssueReviewAttention>;
  includeBlockedInboxAttention: boolean;
  blockedInboxAttentionByIssueId: Map<string, IssueBlockedInboxAttention>;
  includeLiveDescendantSummary: boolean;
  liveDescendantCountByIssueId: Map<string, LiveDescendantCounts>;
  contextUserId?: string;
  descriptionsDecoded?: boolean;
};

export function assembleIssueListRows(
  input: AssembleIssueListRowsInput,
): IssueWithLabelsAndRun[] {
  const {
    pageRows,
    labelsByIssueId,
    catalogByCompanyId,
    watchdogByIssueId,
    runMap,
    statsByIssueId,
    lastActivityByIssueId,
    archiveByIssueId,
    activeArchiveIds,
    inboxArchive,
    includeBlockedBy,
    blockedByMap,
    blockerAttentionByIssueId,
    reviewAttentionByIssueId,
    includeBlockedInboxAttention,
    blockedInboxAttentionByIssueId,
    includeLiveDescendantSummary,
    liveDescendantCountByIssueId,
    contextUserId,
    descriptionsDecoded = false,
  } = input;
  const catalogTagIndexByCompany = buildCatalogTagIndexByCompany(catalogByCompanyId);
  const result = new Array<IssueWithLabelsAndRun>(pageRows.length);

  for (let i = 0; i < pageRows.length; i++) {
    const row = pageRows[i]!;
    const description = descriptionsDecoded
      ? (row.description ?? null)
      : decodeDatabaseTextPreview(
          row.description,
          ISSUE_LIST_DESCRIPTION_MAX_CHARS,
        );
    const { kvLabels, labels, labelIds } = resolveIssueLabelsForRow(
      row,
      labelsByIssueId,
      catalogTagIndexByCompany,
    );
    const watchdog = watchdogByIssueId?.get(row.id) ?? null;
    const activeRun = row.executionRunId
      ? (runMap.get(row.executionRunId) ?? null)
      : null;

    const activity = lastActivityByIssueId.get(row.id);
    const lastActivityAt =
      latestIssueActivityAt(
        row.updatedAt,
        activity?.latestCommentAt ?? null,
        activity?.latestLogAt ?? null,
      ) ?? row.updatedAt;
    const reviewAttention =
      reviewAttentionByIssueId.get(row.id) ?? reviewAttentionNone();

    let out: Record<string, unknown>;
    if (contextUserId) {
      const userStats = statsByIssueId.get(row.id);
      const userContext = deriveIssueUserContext(row, contextUserId, {
        isUnreadForMe: userStats?.isUnreadForMe ?? false,
        myLastCommentAt: userStats?.myLastCommentAt ?? null,
        myLastReadAt: userStats?.myLastReadAt ?? null,
        lastExternalCommentAt: userStats?.lastExternalCommentAt ?? null,
      });
      out = copyIssueListRow(row);
      out.description = description;
      out.kvLabels = kvLabels;
      out.labels = labels;
      out.labelIds = labelIds;
      out.watchdog = watchdog;
      out.activeRun = activeRun;
      out.lastActivityAt = lastActivityAt;
      out.reviewAttention = reviewAttention;
      out.myLastTouchAt = userContext.myLastTouchAt;
      out.lastExternalCommentAt = userContext.lastExternalCommentAt;
      out.isUnreadForMe = userContext.isUnreadForMe;
      const archive = archiveByIssueId.get(row.id);
      if (archive && archive.archivedAt.getTime() >= lastActivityAt.getTime()) {
        out.archivedAt = archive.archivedAt;
        out.archivedByActorType = archive.archivedByActorType;
        out.archivedByAgentId = archive.archivedByAgentId;
        out.archivedByRunId = archive.archivedByRunId;
      }
    } else {
      out = copyIssueListRow(row);
      out.description = description;
      out.kvLabels = kvLabels;
      out.labels = labels;
      out.labelIds = labelIds;
      out.watchdog = watchdog;
      out.activeRun = activeRun;
      out.lastActivityAt = lastActivityAt;
      out.reviewAttention = reviewAttention;
    }

    if (inboxArchive) {
      out.isArchivedForMe =
        inboxArchive.mode === "archived" || activeArchiveIds?.has(row.id) === true;
    }

    if (includeBlockedBy) {
      out.blockedBy = blockedByMap.get(row.id) ?? [];
    }

    if (blockerAttentionByIssueId.has(row.id)) {
      out.blockerAttention = blockerAttentionByIssueId.get(row.id);
    }

    if (includeBlockedInboxAttention) {
      out.blockedInboxAttention =
        blockedInboxAttentionByIssueId.get(row.id) ?? null;
    }

    if (includeLiveDescendantSummary) {
      const counts = liveDescendantCountByIssueId.get(row.id);
      out.liveDescendantCount = counts?.live ?? 0;
      out.runningDescendantCount = counts?.running ?? 0;
    }

    result[i] = out as unknown as IssueWithLabelsAndRun;
  }

  return result;
}

async function watchdogMapForIssues(
  dbOrTx: any,
  rows: Pick<IssueRow, "id" | "companyId">[],
): Promise<Map<string, IssueWatchdogSummary>> {
  const map = new Map<string, IssueWatchdogSummary>();
  if (rows.length === 0) return map;
  const byCompany = new Map<string, string[]>();
  for (const row of rows) {
    const ids = byCompany.get(row.companyId) ?? [];
    ids.push(row.id);
    byCompany.set(row.companyId, ids);
  }
  const watchdogWork = [...byCompany.entries()].flatMap(([companyId, issueIds]) =>
    chunkList([...new Set(issueIds)], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE).map((issueIdChunk) => ({
      companyId,
      issueIdChunk,
    })),
  );
  await mapWithConcurrency(
    watchdogWork,
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async ({ companyId, issueIdChunk }) => {
      const watchdogRows = await dbOrTx
        .select()
        .from(issueWatchdogs)
        .where(
          and(
            eq(issueWatchdogs.companyId, companyId),
            inArray(issueWatchdogs.issueId, issueIdChunk),
            eq(issueWatchdogs.status, "active"),
          ),
        );
      for (const row of watchdogRows) {
        map.set(row.issueId, summarizeIssueWatchdog(row));
      }
    },
  );
  return map;
}

export const ACTIVE_RUN_STATUSES = ["queued", "running"];
const BLOCKER_ATTENTION_ACTIVE_RUN_STATUSES = ["queued", "running"];
// Literal SQL subset of the `agent_wakeup_requests` active-wake partial index
// predicate so PostgreSQL can prove index eligibility under generic prepared plans.
const BLOCKER_ATTENTION_PENDING_INTERACTION_STATUSES = ["pending"];
const BLOCKER_ATTENTION_PENDING_APPROVAL_STATUSES = [
  "pending",
  "revision_requested",
];
const BLOCKER_ATTENTION_OPEN_RECOVERY_ORIGIN_KIND =
  "harness_liveness_escalation";
const BLOCKER_ATTENTION_CHILD_TERMINAL_STATUSES = ["done", "cancelled"];
export function lowTrustBoundaryIssueCondition(
  companyId: string,
  boundary: (LowTrustBoundary & { companyId: string }) | null | undefined,
) {
  if (!boundary || boundary.companyId !== companyId) return null;
  const clauses: SQL[] = [];
  const issueIds = [...new Set(boundary.issueIds ?? [])];
  const projectIds = [...new Set(boundary.projectIds ?? [])];
  if (issueIds.length > 0) {
    clauses.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id, depth) AS (
          SELECT ${issues.id}, 0
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.id} = ANY(${sql.param(issueIds)}::uuid[])
          UNION ALL
          SELECT child.id, descendants.depth + 1
          FROM issues child
          JOIN descendants
            ON COALESCE(child.privacy_parent_issue_id, child.parent_id) = descendants.id
          WHERE child.company_id = ${companyId}
            AND (child.visibility = 'private' OR child.privacy_root_issue_id IS NOT NULL)
            AND descendants.depth < ${LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH - 1}
        )
        SELECT id FROM descendants
      )
    `);
  }
  if (projectIds.length > 0)
    clauses.push(inArray(issues.projectId, projectIds));
  if (boundary.rootIssueId) {
    clauses.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ${issues.id}
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.id} = ${boundary.rootIssueId}
          UNION
          SELECT ${issues.id}
          FROM ${issues}
          JOIN descendants ON ${issues.parentId} = descendants.id
          WHERE ${issues.companyId} = ${companyId}
        )
        SELECT id FROM descendants
      )
    `);
  }
  if (clauses.length === 0) return sql<boolean>`false`;
  return or(...clauses);
}


async function lockIssueForCommentMutation(tx: DbTransaction, commentId: string) {
  const [comment] = await tx.select({ issueId: issueComments.issueId, companyId: issueComments.companyId })
    .from(issueComments).where(eq(issueComments.id, commentId));
  if (!comment) return false;
  const [issue] = await tx.select({ id: issues.id }).from(issues).where(and(
    eq(issues.id, comment.issueId), eq(issues.companyId, comment.companyId),
  )).for("no key update");
  return Boolean(issue);
}

export function issueStalledDependenciesQuery(companyId: string, issueId: string): SQL {
  return sql`
    with dep_children as (
      select i.id as issue_id
      from ${issues} i
      where i.company_id = ${companyId}::uuid
        and i.parent_id = ${issueId}::uuid
        and i.hidden_at is null
    ),
    dep_blockers as (
      select distinct r.issue_id as issue_id
      from ${issueRelations} r
      where r.company_id = ${companyId}::uuid
        and r.type = 'blocks'
        and r.related_issue_id = ${issueId}::uuid
    ),
    deps as (
      select issue_id, 'child'::text as relation from dep_children
      union all
      select b.issue_id, 'blocker'::text as relation
      from dep_blockers b
      where not exists (select 1 from dep_children c where c.issue_id = b.issue_id)
    )
    select
      ira.id as action_id,
      ira.kind,
      ira.cause,
      ira.status,
      ira.owner_type,
      ira.next_action,
      i.id as issue_id,
      i.identifier,
      i.title,
      i.status as issue_status,
      deps.relation
    from deps
    inner join ${issueRecoveryActions} ira
      on ira.company_id = ${companyId}::uuid
      and ira.source_issue_id = deps.issue_id
    inner join ${issues} i
      on i.id = ira.source_issue_id
      and i.company_id = ira.company_id
    where i.status not in ('done', 'cancelled')
      and (
        (ira.status in ('active', 'escalated') and (ira.owner_type = 'board' or ira.status = 'escalated'))
        or (ira.status = 'resolved' and ira.outcome = 'blocked' and ira.owner_type = 'board' and i.status = 'blocked')
      )
      and not exists (
        select 1 from ${issueRecoveryActions} newer
        where newer.company_id = ira.company_id
          and newer.source_issue_id = ira.source_issue_id
          and newer.created_at > ira.created_at
      )
    order by ira.id
    limit 50
  `;
}

const issueParentIdStatement = preparedStatement((db: Db) =>
  db
    .select({ parentId: issues.parentId })
    .from(issues)
    .where(eq(issues.id, sql.placeholder("issueId")))
    .prepare("issue_parent_id_by_id"),
);

export interface IssueServiceOptions {
  /** Optional lifecycle hook invoked after checkout adoption locks are acquired and before updating the issue row. */
  onBeforeAdoptUnownedCheckoutUpdate?: () => Promise<void> | void;
}

export function issueService(db: Db, options?: IssueServiceOptions) {
  const instanceSettings = instanceSettingsService(db);
  const treeControlSvc = issueTreeControlService(db);

  function provisionalTitleFromDescription(description: string) {
    const simpleTitle = description.trim().replace(/\s+/g, " ").slice(0, 120);
    try {
      type MarkdownNode = {
        type: string;
        alt?: string | null;
        children?: MarkdownNode[];
        position?: { start: { offset?: number }; end: { offset?: number } };
      };
      const imageRanges: Array<{ start: number; end: number }> = [];
      const imageAlts: string[] = [];
      const visit = (node: MarkdownNode) => {
        if (node.type === "image" || node.type === "imageReference") {
          const start = node.position?.start.offset;
          const end = node.position?.end.offset;
          if (start !== undefined && end !== undefined) imageRanges.push({ start, end });
          if (node.alt?.trim()) imageAlts.push(node.alt.trim());
        }
        node.children?.forEach(visit);
      };
      visit(parseMarkdown(description) as MarkdownNode);
      const withoutImages = imageRanges
        .sort((a, b) => b.start - a.start)
        .reduce((text, range) => `${text.slice(0, range.start)} ${text.slice(range.end)}`, description);
      const plainText = markdownToPlainText(withoutImages).trim().replace(/\s+/g, " ");
      const fallback = imageRanges.length > 0
        ? imageAlts.join(" ") || "Image"
        : simpleTitle;
      return (plainText || fallback).slice(0, 120);
    } catch {
      return simpleTitle;
    }
  }

  function normalizeCreateIssueTitle(title: string) {
    return title.trim().replace(/\s+/g, " ").toLowerCase();
  }

  const { claimTokenHash: _claimTokenHashColumn, ...publicIssueColumns } = getTableColumns(issues);

  async function getIssueByUuid(id: string) {
    const row = await retryIdempotentDatabaseOperation(() => db
      .select({
        ...publicIssueColumns,
        claimTokenHash: sql<null>`null`,
        displayStatus: issueDisplayStatusSql(),
        externalConversationState: externalConversationStateSql(),
      })
      .from(issues)
      .where(eq(issues.id, id))
      .then((rows) => rows[0] ?? null));
    if (!row) return null;
    const [enriched] = await withIssueLabels(db, [row]);
    return enriched;
  }

  async function getIssueByIdentifier(identifier: string) {
    const row = await retryIdempotentDatabaseOperation(() => db
      .select({
        ...publicIssueColumns,
        claimTokenHash: sql<null>`null`,
        displayStatus: issueDisplayStatusSql(),
        externalConversationState: externalConversationStateSql(),
      })
      .from(issues)
      .where(eq(issues.identifier, identifier.toUpperCase()))
      .then((rows) => rows[0] ?? null));
    if (!row) return null;
    const [enriched] = await withIssueLabels(db, [row]);
    return enriched;
  }

  async function getBaseIssueByUuid(id: string) {
    return retryIdempotentDatabaseOperation(() => db
      .select({
        ...publicIssueColumns,
        claimTokenHash: sql<string | null>`null`,
      })
      .from(issues)
      .where(eq(issues.id, id))
      .then((rows) => rows[0] ?? null));
  }

  async function getBaseIssueByIdentifier(identifier: string) {
    return retryIdempotentDatabaseOperation(() => db
      .select({
        ...publicIssueColumns,
        claimTokenHash: sql<string | null>`null`,
      })
      .from(issues)
      .where(eq(issues.identifier, identifier.toUpperCase()))
      .then((rows) => rows[0] ?? null));
  }

  const issueReadAccessContextColumns = {
    id: issues.id,
    companyId: issues.companyId,
    identifier: issues.identifier,
    projectId: issues.projectId,
    parentId: issues.parentId,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    status: issues.status,
    updatedAt: issues.updatedAt,
    lastStatusDecisionId: issues.lastStatusDecisionId,
    statusVersion: issues.statusVersion,
    originKind: issues.originKind,
    originId: issues.originId,
    responsibleUserId: issues.responsibleUserId,
    executionPolicy: issues.executionPolicy,
    executionWorkspaceId: issues.executionWorkspaceId,
    conversationAgentId: issues.conversationAgentId,
    conversationUserId: issues.conversationUserId,
  };

  async function getIssueReadAccessContextByUuid(id: string) {
    return retryIdempotentDatabaseOperation(() => db
      .select(issueReadAccessContextColumns)
      .from(issues)
      .where(eq(issues.id, id))
      .then((rows) => rows[0] ?? null));
  }

  async function getIssueReadAccessContextByIdentifier(identifier: string) {
    return retryIdempotentDatabaseOperation(() => db
      .select(issueReadAccessContextColumns)
      .from(issues)
      .where(eq(issues.identifier, identifier.toUpperCase()))
      .then((rows) => rows[0] ?? null));
  }

  async function getIssueRunPresenceContextByRef(raw: string) {
    const id = raw.trim();
    const identifier = normalizeIssueReferenceIdentifier(id);
    if (!identifier && !isUuidLike(id)) {
      return null;
    }
    return retryIdempotentDatabaseOperation(() => db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        executionRunId: issues.executionRunId,
        originKind: issues.originKind,
        originId: issues.originId,
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(identifier ? eq(issues.identifier, identifier.toUpperCase()) : eq(issues.id, id))
      .then((rows) => rows[0] ?? null));
  }

  async function getIssuesByRefsInCompany(companyId: string, refs: readonly string[]) {
    const uuids: string[] = [];
    const identifiers: string[] = [];
    const seenUuids = new Set<string>();
    const seenIdentifiers = new Set<string>();
    for (const raw of refs) {
      const trimmed = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(trimmed);
      if (identifier) {
        const upper = identifier.toUpperCase();
        if (!seenIdentifiers.has(upper)) {
          seenIdentifiers.add(upper);
          identifiers.push(upper);
        }
      } else if (isUuidLike(trimmed)) {
        const lower = trimmed.toLowerCase();
        if (!seenUuids.has(lower)) {
          seenUuids.add(lower);
          uuids.push(lower);
        }
      }
    }
    if (uuids.length === 0 && identifiers.length === 0) {
      return new Map<string, Awaited<ReturnType<typeof withIssueLabels>>[number]>();
    }
    const matchClauses = [
      ...(uuids.length > 0 ? [inArray(issues.id, uuids)] : []),
      ...(identifiers.length > 0 ? [inArray(issues.identifier, identifiers)] : []),
    ];
    const rows = await retryIdempotentDatabaseOperation(() => db
      .select({
        ...publicIssueColumns,
        claimTokenHash: sql<null>`null`,
        displayStatus: issueDisplayStatusSql(),
        externalConversationState: externalConversationStateSql(),
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        matchClauses.length === 1 ? matchClauses[0]! : or(...matchClauses),
      )));
    if (rows.length === 0) {
      return new Map<string, Awaited<ReturnType<typeof withIssueLabels>>[number]>();
    }
    const enriched = await withIssueLabels(db, rows);
    const byId = new Map<string, (typeof enriched)[number]>();
    const byIdentifier = new Map<string, (typeof enriched)[number]>();
    for (const item of enriched) {
      byId.set(item.id.toLowerCase(), item);
      if (item.identifier) {
        byIdentifier.set(item.identifier.toUpperCase(), item);
      }
    }
    const byRef = new Map<string, (typeof enriched)[number]>();
    for (const raw of refs) {
      const trimmed = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(trimmed);
      const matched = identifier
        ? byIdentifier.get(identifier.toUpperCase())
        : isUuidLike(trimmed)
          ? byId.get(trimmed.toLowerCase())
          : undefined;
      if (matched) {
        byRef.set(raw, matched);
      }
    }
    return byRef;
  }

  function enrichIssueComments(
    rows: Array<typeof issueComments.$inferSelect>,
    options?: { knownGenuineUserIds?: ReadonlySet<string> },
  ) {
    return enrichIssueCommentsWithDb(db, rows, {
      instanceSettings,
      knownGenuineUserIds: options?.knownGenuineUserIds,
    });
  }

  async function getCurrentScheduledRetriesForIssues(
    issueIds: string[],
    companyId: string,
    dbOrTx: DbReader = db,
  ): Promise<Map<string, IssueScheduledRetryRow>> {
    const uniqueIssueIds = [...new Set(issueIds)];
    if (uniqueIssueIds.length === 0) return new Map();

    const contextIssueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const rows = await dbOrTx
      .select({
        issueId: contextIssueId,
        runId: heartbeatRuns.id,
        status: heartbeatRuns.status,
        agentId: heartbeatRuns.agentId,
        agentName: agents.name,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        wakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, [
            "scheduled_retry",
            "queued",
            "running",
          ]),
          isNotNull(heartbeatRuns.scheduledRetryReason),
          inArray(contextIssueId, uniqueIssueIds),
        ),
      )
      .orderBy(
        sql`case ${heartbeatRuns.status}
          when 'running' then 0
          when 'queued' then 1
          else 2
        end`,
        asc(heartbeatRuns.scheduledRetryAt),
        asc(heartbeatRuns.createdAt),
        asc(heartbeatRuns.id),
      );

    const currentByIssueId = new Map<string, IssueScheduledRetryRow>();
    for (const row of rows) {
      if (currentByIssueId.has(row.issueId)) continue;
      const status = row.status;
      if (
        status !== "scheduled_retry" &&
        status !== "queued" &&
        status !== "running"
      )
        continue;
      const { wakeReason, ...rest } = row;
      const scheduledRetryReason =
        row.scheduledRetryReason === "ai_connection_pool_wait" &&
        wakeReason === "provider_limit_retry"
          ? "provider_limit_wait"
          : row.scheduledRetryReason;
      currentByIssueId.set(row.issueId, { ...rest, scheduledRetryReason, status });
    }
    return currentByIssueId;
  }

  async function getCurrentScheduledRetryForIssue(
    issueId: string,
    companyId: string,
  ): Promise<IssueScheduledRetryRow | null> {
    const currentByIssueId = await getCurrentScheduledRetriesForIssues(
      [issueId],
      companyId,
    );
    return currentByIssueId.get(issueId) ?? null;
  }

  function assertIssueCommentAuthorTypeAllowed(
    actor: { agentId?: string | null; userId?: string | null },
    authorType: IssueCommentAuthorType,
  ) {
    if (actor.agentId && authorType !== "agent") {
      throw unprocessable("Comment authorType must match authenticated actor");
    }
    if (actor.userId && authorType !== "user") {
      throw unprocessable("Comment authorType must match authenticated actor");
    }
    if (!actor.agentId && !actor.userId && authorType !== "system") {
      throw unprocessable(
        "System comments cannot use user or agent authorType without an author id",
      );
    }
  }

  async function isTreeHoldInteractionCheckoutAllowed(
    companyId: string,
    checkoutRunId: string | null,
    _gate: ActiveIssueTreePauseHoldGate,
  ) {
    if (!checkoutRunId) return false;
    const run = await db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, checkoutRunId),
          eq(heartbeatRuns.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const issueId = readStringFromRecord(run?.contextSnapshot, "issueId");
    if (!run || !issueId) return false;
    return isVerifiedIssueTreeControlInteractionWake(db, {
      companyId,
      issueId,
      agentId: run.agentId,
      runId: run.id,
      wakeupRequestId: run.wakeupRequestId,
      contextSnapshot: run.contextSnapshot as
        Record<string, unknown> | null | undefined,
    });
  }

  async function assertAssignableUser(
    companyId: string,
    userId: string,
    dbOrTx: DbReader = db,
  ) {
    const membership = await dbOrTx
      .select({ id: companyMemberships.id })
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
    if (!membership) {
      throw notFound("Assignee user not found");
    }
  }

  async function assertValidProjectWorkspace(
    companyId: string,
    projectId: string | null | undefined,
    projectWorkspaceId: string,
    dbOrTx: DbReader = db,
  ) {
    const workspace = await dbOrTx
      .select({
        id: projectWorkspaces.id,
        companyId: projectWorkspaces.companyId,
        projectId: projectWorkspaces.projectId,
      })
      .from(projectWorkspaces)
      .where(eq(projectWorkspaces.id, projectWorkspaceId))
      .then((rows) => rows[0] ?? null);
    if (!workspace) throw notFound("Project workspace not found");
    if (workspace.companyId !== companyId)
      throw unprocessable("Project workspace must belong to same company");
    if (projectId && workspace.projectId !== projectId) {
      throw unprocessable(
        "Project workspace must belong to the selected project",
      );
    }
    return workspace;
  }

  async function assertValidExecutionWorkspace(
    companyId: string,
    projectId: string | null | undefined,
    executionWorkspaceId: string,
    dbOrTx: DbReader = db,
  ) {
    const workspace = await dbOrTx
      .select({
        id: executionWorkspaces.id,
        companyId: executionWorkspaces.companyId,
        projectId: executionWorkspaces.projectId,
        projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId))
      .then((rows) => rows[0] ?? null);
    if (!workspace) throw notFound("Execution workspace not found");
    if (workspace.companyId !== companyId)
      throw unprocessable("Execution workspace must belong to same company");
    return workspace;
  }

  async function assertValidLabelIds(
    companyId: string,
    labelIds: string[],
    dbOrTx: any = db,
  ): Promise<IssueLabelRow[]> {
    if (labelIds.length === 0) return [];
    const existing: IssueLabelRow[] = await dbOrTx
      .select()
      .from(labels)
      .where(
        and(eq(labels.companyId, companyId), inArray(labels.id, labelIds)),
      );
    if (existing.length !== new Set(labelIds).size) {
      throw unprocessable("One or more labels are invalid for this company");
    }
    return existing;
  }

  async function syncIssueLabels(
    issueId: string,
    companyId: string,
    labelIds: string[],
    dbOrTx: any = db,
    options?: {
      currentKvLabels?: Record<string, string> | null;
      preserveExistingEmptyTags?: boolean;
      preserveTagKeys?: ReadonlySet<string>;
    },
  ): Promise<Record<string, string>> {
    const deduped = [...new Set(labelIds)];
    const selectedLabels = await assertValidLabelIds(companyId, deduped, dbOrTx);

    let baseKv = options?.currentKvLabels;
    if (!baseKv) {
      const [row] = await dbOrTx
        .select({ kvLabels: issues.kvLabels })
        .from(issues)
        .where(eq(issues.id, issueId));
      baseKv = (row?.kvLabels ?? {}) as Record<string, string>;
    }

    const nextKv: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseKv)) {
      if (
        isReservedKvLabelKey(k) ||
        v !== "" ||
        options?.preserveExistingEmptyTags ||
        options?.preserveTagKeys?.has(k)
      ) {
        nextKv[k] = v;
      }
    }
    for (const label of selectedLabels) {
      if (label.labelValue != null && label.labelValue !== "") {
        nextKv[effectiveLabelCatalogKey(label)] = label.labelValue;
      } else {
        const key = effectiveLabelCatalogKey(label);
        if (!Object.prototype.hasOwnProperty.call(nextKv, key)) {
          nextKv[key] = "";
        }
      }
    }

    await dbOrTx
      .update(issues)
      .set({ kvLabels: nextKv })
      .where(eq(issues.id, issueId));

    await dbOrTx.delete(issueLabels).where(eq(issueLabels.issueId, issueId));
    const tagOnlyIds = selectedLabels
      .filter((l) => l.labelValue == null || l.labelValue === "")
      .map((l) => l.id);
    if (tagOnlyIds.length > 0) {
      await dbOrTx.insert(issueLabels).values(
        tagOnlyIds.map((labelId) => ({
          issueId,
          labelId,
          companyId,
        })),
      );
    }
    return nextKv;
  }

  async function syncLegacyIssueLabelsFromKv(
    issueId: string,
    companyId: string,
    kvLabels: Record<string, string>,
    dbOrTx: any = db,
  ) {
    const companyCatalog: IssueLabelRow[] = await dbOrTx
      .select()
      .from(labels)
      .where(eq(labels.companyId, companyId));
    const tagKeys = new Set(
      Object.entries(kvLabels)
        .filter(([k, v]) => !isReservedKvLabelKey(k) && v === "")
        .map(([k]) => k),
    );
    const matchedTagLabelIds: string[] = [];
    for (const row of companyCatalog) {
      if (row.labelValue != null && row.labelValue !== "") continue;
      if (tagKeys.has(effectiveLabelCatalogKey(row))) {
        matchedTagLabelIds.push(row.id);
      }
    }
    await dbOrTx.delete(issueLabels).where(eq(issueLabels.issueId, issueId));
    if (matchedTagLabelIds.length > 0) {
      await dbOrTx.insert(issueLabels).values(
        matchedTagLabelIds.map((labelId) => ({
          issueId,
          labelId,
          companyId,
        })),
      );
    }
  }

  async function getIssueRelationSummaryMap(
    companyId: string,
    issueIds: string[],
    dbOrTx: DbReader = db,
  ): Promise<Map<string, IssueRelationSummaryMap>> {
    const uniqueIssueIds = [...new Set(issueIds)];
    const empty = new Map<string, IssueRelationSummaryMap>();
    for (const issueId of uniqueIssueIds) {
      empty.set(issueId, { blockedBy: [], blocks: [] });
    }
    if (uniqueIssueIds.length === 0) return empty;

    const relationRows = await unionAll(
      dbOrTx
        .select({
          direction: sql<"blockedBy" | "blocks">`'blockedBy'`,
          currentIssueId: issueRelations.relatedIssueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          displayStatus: issueDisplayStatusSql(),
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, uniqueIssueIds),
          ),
        ),
      dbOrTx
        .select({
          direction: sql<"blockedBy" | "blocks">`'blocks'`,
          currentIssueId: issueRelations.issueId,
          relatedId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          displayStatus: issueDisplayStatusSql(),
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.issueId, uniqueIssueIds),
          ),
        ),
    );

    for (const row of relationRows) {
      const target = empty.get(row.currentIssueId);
      if (!target) continue;
      if (row.direction === "blockedBy") {
        target.blockedBy.push(summarizeIssueRelationRow(row));
      } else {
        target.blocks.push(summarizeIssueRelationRow(row));
      }
    }

    const terminalByRoot = await terminalExplicitBlockersByRoot(
      companyId,
      [...empty.values()].flatMap((relations) => relations.blockedBy),
      dbOrTx,
    );

    for (const relations of empty.values()) {
      relations.blockedBy.sort((a, b) => a.title.localeCompare(b.title));
      for (const blocker of relations.blockedBy) {
        const terminalBlockers = terminalByRoot.get(blocker.id);
        if (terminalBlockers && terminalBlockers.length > 0) {
          blocker.terminalBlockers = terminalBlockers;
        }
      }
      relations.blocks.sort((a, b) => a.title.localeCompare(b.title));
    }

    const relationSummaries: IssueRelationIssueSummary[] = [];
    const collectRelationSummary = (summary: IssueRelationIssueSummary) => {
      relationSummaries.push(summary);
      for (const terminal of summary.terminalBlockers ?? [])
        collectRelationSummary(terminal);
    };
    for (const relations of empty.values()) {
      for (const blocker of relations.blockedBy)
        collectRelationSummary(blocker);
      for (const blocking of relations.blocks) collectRelationSummary(blocking);
    }
    const scheduledRetryByIssueId = await getCurrentScheduledRetriesForIssues(
      relationSummaries.map((summary) => summary.id),
      companyId,
      dbOrTx,
    );
    for (const summary of relationSummaries) {
      summary.scheduledRetry = scheduledRetryByIssueId.get(summary.id) ?? null;
    }

    return empty;
  }

  async function withIssueRelationSummaries<T extends { id: string }>(
    companyId: string,
    rows: T[],
    dbOrTx: DbReader = db,
  ): Promise<Array<T & IssueRelationSummaryMap>> {
    if (rows.length === 0) return [];
    const relationMap = await getIssueRelationSummaryMap(
      companyId,
      rows.map((row) => row.id),
      dbOrTx,
    );
    return rows.map((row) => ({
      ...row,
      ...(relationMap.get(row.id) ?? { blockedBy: [], blocks: [] }),
    }));
  }

  async function assertNoBlockingCycles(
    companyId: string,
    issueId: string,
    blockerIssueIds: string[],
    dbOrTx: DbReader = db,
  ) {
    if (blockerIssueIds.length === 0) return;

    const rows = await dbOrTx
      .select({
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
        ),
      );

    const adjacency = new Map<string, string[]>();
    for (const row of rows) {
      const list = adjacency.get(row.blockerIssueId) ?? [];
      list.push(row.blockedIssueId);
      adjacency.set(row.blockerIssueId, list);
    }

    for (const blockerIssueId of blockerIssueIds) {
      // Breadth-first search from the issue being updated along existing
      // "blocks" edges, remembering how each issue was reached so the
      // denial can name the existing chain that the new edge would close.
      const previous = new Map<string, string>();
      const queue = [issueId];
      const visited = new Set<string>([issueId]);
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const next of adjacency.get(current) ?? []) {
          if (visited.has(next)) continue;
          visited.add(next);
          previous.set(next, current);
          if (next === blockerIssueId) {
            const chain = [next];
            while (chain[0] !== issueId) chain.unshift(previous.get(chain[0])!);
            throw await blockingCycleError(companyId, chain, dbOrTx);
          }
          queue.push(next);
        }
      }
    }
  }

  /**
   * Builds the 422 for a dependency that would close a blocking cycle.
   * `chain` runs from the issue being updated to the requested blocker along
   * existing "blocks" edges. The message names the existing order, says that
   * nothing changed, and says the existing order must not be dropped or
   * reversed without the requester's choice: a bare "cycle" denial left
   * agents to guess, and they swapped the existing dependency.
   *
   * The chain can pass through issues the caller cannot read, and this
   * service has no request to decide read access. It therefore names issues
   * by identifier only, the same fields a locked relation stub exposes, and
   * never by title.
   */
  async function blockingCycleError(companyId: string, chain: string[], dbOrTx: DbReader) {
    const rows = await dbOrTx
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, chain)));
    const identifierById = new Map(rows.map((row) => [row.id, row.identifier]));
    const label = (id: string) => identifierById.get(id) ?? id;
    const issueLabel = label(chain[0]!);
    const blockerLabel = label(chain[chain.length - 1]!);
    // Each issue in the chain already waits for the one before it.
    const existingOrder = chain
      .slice(1)
      .map((id, index) => `${label(id)} waits for ${label(chain[index]!)}`)
      .join(", and ");
    return unprocessable(
      `Blocking relations cannot contain cycles: ${existingOrder}, so ${issueLabel} cannot also wait for ${blockerLabel}. ` +
        "No dependencies were changed and the existing ones are kept. " +
        "Do not remove or reverse an existing dependency to make this fit; ask whoever requested the change which order they want and change dependencies only after they choose.",
      {
        code: "blocking_cycle",
        issueId: chain[0],
        requestedBlockerIssueId: chain[chain.length - 1],
        existingChain: chain.map((id) => ({ id, identifier: identifierById.get(id) ?? null })),
      },
    );
  }

  async function syncBlockedByIssueIds(
    issueId: string,
    companyId: string,
    blockedByIssueIds: string[],
    actor: { agentId?: string | null; userId?: string | null } = {},
    dbOrTx: any,
  ) {
    const deduped = [...new Set(blockedByIssueIds)];
    if (deduped.some((candidate) => candidate === issueId)) {
      throw unprocessable("Issue cannot be blocked by itself");
    }

    if (deduped.length > 0) {
      const lockedIssueIds = [issueId, ...deduped].sort();
      await dbOrTx.execute(
        sql`SELECT ${issues.id} FROM ${issues}
            WHERE ${and(eq(issues.companyId, companyId), inArray(issues.id, lockedIssueIds))}
            ORDER BY ${issues.id}
            FOR UPDATE`,
      );
      const relatedIssues = await dbOrTx
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(eq(issues.companyId, companyId), inArray(issues.id, deduped)),
        );
      if (relatedIssues.length !== deduped.length) {
        throw unprocessable(
          "Blocked-by issues must belong to the same company",
        );
      }
      await assertNoBlockingCycles(companyId, issueId, deduped, dbOrTx);
    }

    await notifyIssueAttentionRetentionWork(dbOrTx, { companyId, issueId });
    await notifyIssueGraphRecovery(dbOrTx, { companyId, issueId });
    await notifyDeferredExecutionEligibility(dbOrTx, { companyId });
    await dbOrTx
      .delete(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      );

    if (deduped.length === 0) return;

    await dbOrTx.insert(issueRelations).values(
      deduped.map((blockerIssueId) => ({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: issueId,
        type: "blocks",
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
      })),
    );
  }

  async function isTerminalOrMissingHeartbeatRun(
    runId: string,
    dbOrTx: DbReader = db,
  ) {
    return heartbeatRunIsTerminalOrMissing(dbOrTx, runId);
  }

  // Adopting a checkout also binds the execution run, which puts a routine
  // execution task into issues_open_routine_execution_uq. When a sibling task of
  // the same routine already holds that slot, the write is an ordinary conflict
  // (the same one the run-claim paths raise), not a server error. Throwing
  // rolls back the adoption transaction.
  function rethrowRoutineExecutionSlotConflict(error: unknown): never {
    if (isUniqueViolation(error, "issues_open_routine_execution_uq")) {
      throw conflict("Another execution for this routine is already in progress");
    }
    throw error;
  }

  function rethrowMissingCheckoutRun(error: unknown, runId: string | null): never {
    if (
      runId &&
      (isForeignKeyViolation(error, "issues_checkout_run_id_heartbeat_runs_id_fk") ||
        isForeignKeyViolation(error, "issues_execution_run_id_heartbeat_runs_id_fk"))
    ) {
      throw conflict("Checkout run no longer exists", { code: "checkout_run_not_found", runId });
    }
    throw error;
  }

  async function adoptStaleCheckoutRun(input: {
    issueId: string;
    actorAgentId: string;
    actorRunId: string;
    expectedCheckoutRunId: string;
  }) {
    return db.transaction(async (tx) => {
      const lockedIssue = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .for("no key update")
        .then((rows) => rows[0] ?? null);
      if (!lockedIssue) {
        return { adopted: null, latest: null };
      }

      if (
        lockedIssue.status !== "in_progress" ||
        lockedIssue.assigneeAgentId !== input.actorAgentId ||
        lockedIssue.checkoutRunId !== input.expectedCheckoutRunId
      ) {
        return { adopted: null, latest: lockedIssue };
      }

      await Promise.all([
        tx.execute(
          sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.id} = ${input.expectedCheckoutRunId} for no key update`,
        ),
        tx.execute(
          sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.id} = ${input.actorRunId} for no key update`,
        ),
      ]);
      const [existingRun, actorRun] = await Promise.all([
        tx
          .select()
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, input.expectedCheckoutRunId))
          .then((rows) => rows[0] ?? null),
        tx
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, input.actorRunId))
          .then((rows) => rows[0] ?? null),
      ]);
      const stale =
        !existingRun || TERMINAL_HEARTBEAT_RUN_STATUSES.has(existingRun.status);
      if (isExplicitContinuationRetryClaim(lockedIssue, existingRun) || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
        { companyId: lockedIssue.companyId, runId: input.expectedCheckoutRunId, issueId: input.issueId })) {
        return { adopted: null, latest: lockedIssue };
      }
      if (lockedIssue.executionRunId && lockedIssue.executionRunId !== input.expectedCheckoutRunId) {
        const executionRun = await tx.select().from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, lockedIssue.executionRunId)).for("no key update")
          .then(rows => rows[0] ?? null);
        if (isExplicitContinuationRetryClaim(lockedIssue, executionRun) || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
          { companyId: lockedIssue.companyId, runId: lockedIssue.executionRunId, issueId: input.issueId })) {
          return { adopted: null, latest: lockedIssue };
        }
      }
      const actorLive =
        actorRun && !TERMINAL_HEARTBEAT_RUN_STATUSES.has(actorRun.status);
      if (!stale || !actorLive) {
        return { adopted: null, latest: lockedIssue };
      }

      const now = new Date();
      const adopted = await tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.id, input.issueId),
            eq(issues.status, "in_progress"),
            eq(issues.assigneeAgentId, input.actorAgentId),
            eq(issues.checkoutRunId, input.expectedCheckoutRunId),
          ),
        )
        .returning({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null)
        .catch(rethrowRoutineExecutionSlotConflict);
      if (adopted) {
        return { adopted, latest: adopted };
      }

      const latest = await tx
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      return { adopted: null, latest };
    });
  }

  async function adoptUnownedCheckoutRun(input: {
    issueId: string;
    actorAgentId: string;
    actorRunId: string;
  }) {
    return db.transaction(async (tx) => {
      // Lock the issue before the run, like the terminal-lock clears and stale
      // adoption. Locking the run first deadlocks with a concurrent ownership
      // check that holds this issue and waits for this run.
      // The checkout paths here lock with FOR NO KEY UPDATE, which still
      // serializes them with each other and with row updates. FOR UPDATE also
      // blocks foreign-key checks, so a write that references the run and then
      // the issue (activity, comments) would deadlock with these locks.
      await tx.execute(
        sql`select ${issues.id} from ${issues} where ${issues.id} = ${input.issueId} for no key update`,
      );
      await tx.execute(
        sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.id} = ${input.actorRunId} for no key update`,
      );
      const actorRun = await tx
        .select({ status: heartbeatRuns.status, companyId: heartbeatRuns.companyId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, input.actorRunId))
        .then((rows) => rows[0] ?? null);
      if (!actorRun || TERMINAL_HEARTBEAT_RUN_STATUSES.has(actorRun.status))
        return null;

      await options?.onBeforeAdoptUnownedCheckoutUpdate?.();

      const now = new Date();
      const adopted = await tx
        .update(issues)
        .set({
          checkoutRunId: input.actorRunId,
          executionRunId: input.actorRunId,
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.id, input.issueId),
            eq(issues.status, "in_progress"),
            eq(issues.assigneeAgentId, input.actorAgentId),
            isNull(issues.checkoutRunId),
            or(
              isNull(issues.executionRunId),
              eq(issues.executionRunId, input.actorRunId),
            ),
          ),
        )
        .returning({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .then((rows) => rows[0] ?? null)
        .catch(rethrowRoutineExecutionSlotConflict);

      return adopted;
    });
  }

  const heartbeatRunLockSummaryColumns = {
    id: heartbeatRuns.id,
    companyId: heartbeatRuns.companyId,
    runtimeMode: heartbeatRuns.runtimeMode,
    status: heartbeatRuns.status,
    contextSnapshot: heartbeatRuns.contextSnapshot,
  };

  async function clearExecutionRunIfTerminal(
    issueId: string,
    expectedCompanyId?: string,
  ): Promise<boolean> {
    return db.transaction(async (tx) => {
      const issue = await tx
        .select({ id: issues.id, companyId: issues.companyId, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .for("no key update")
        .then((rows) => rows[0] ?? null);
      if (!issue?.executionRunId || (expectedCompanyId && issue.companyId !== expectedCompanyId)) return false;

      const run = await tx
        .select(heartbeatRunLockSummaryColumns)
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, issue.executionRunId))
        .for("no key update")
        .then((rows) => rows[0] ?? null);
      if (run && !TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return false;
      if (isExplicitContinuationRetryClaim(issue, run) || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
        { companyId: issue.companyId, runId: issue.executionRunId, issueId })) return false;

      await Promise.all([
        notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId }),
        notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId }),
      ]);
      const updated = await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issues.id, issueId),
            eq(issues.executionRunId, issue.executionRunId),
          ),
        )
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);

      return Boolean(updated);
    });
  }

  // Symmetric to clearExecutionRunIfTerminal. Clears checkoutRunId (and the
  // bundled execution lock cols) when the row's checkoutRunId points at a
  // heartbeat run that is terminal or no longer exists. No assignee/status
  // precondition. Explicit retry claims remain owned by queue-first settlement.
  async function clearCheckoutRunIfTerminal(
    issueId: string,
    expectedCompanyId?: string,
  ): Promise<boolean> {
    return db.transaction(async (tx) => {
      const issue = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .for("no key update")
        .then((rows) => rows[0] ?? null);
      if (!issue?.checkoutRunId || (expectedCompanyId && issue.companyId !== expectedCompanyId)) return false;

      const distinctRunIds = [
        ...new Set(
          [issue.checkoutRunId, issue.executionRunId].filter((value): value is string => Boolean(value)),
        ),
      ].sort();
      const lockedRuns = await tx
        .select(heartbeatRunLockSummaryColumns)
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, distinctRunIds))
        .for("no key update");
      const runById = new Map(lockedRuns.map((row) => [row.id, row]));

      const run = runById.get(issue.checkoutRunId) ?? null;
      if (run && !TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return false;
      if (isExplicitContinuationRetryClaim(issue, run) || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
        { companyId: issue.companyId, runId: issue.checkoutRunId, issueId })) return false;

      if (
        issue.executionRunId &&
        issue.executionRunId !== issue.checkoutRunId
      ) {
        const executionRun = runById.get(issue.executionRunId) ?? null;
        if (
          executionRun &&
          !TERMINAL_HEARTBEAT_RUN_STATUSES.has(executionRun.status)
        )
          return false;
        if (isExplicitContinuationRetryClaim(issue, executionRun) || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
          { companyId: issue.companyId, runId: issue.executionRunId, issueId })) return false;
      }

      await Promise.all([
        notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId }),
        notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId }),
      ]);
      const updated = await tx
        .update(issues)
        .set({
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issues.id, issueId),
            eq(issues.checkoutRunId, issue.checkoutRunId),
            issue.executionRunId
              ? eq(issues.executionRunId, issue.executionRunId)
              : isNull(issues.executionRunId),
          ),
        )
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);

      return Boolean(updated);
    });
  }

  async function clearStaleRunLocksIfTerminal(
    issueId: string,
    expectedCompanyId?: string,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const issue = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .for("no key update")
        .then((rows) => rows[0] ?? null);
      if (
        !issue ||
        (expectedCompanyId && issue.companyId !== expectedCompanyId) ||
        (!issue.executionRunId && !issue.checkoutRunId)
      ) {
        return;
      }

      const distinctRunIds = [
        ...new Set(
          [issue.executionRunId, issue.checkoutRunId].filter((value): value is string => Boolean(value)),
        ),
      ].sort();
      const lockedRuns = await tx
        .select(heartbeatRunLockSummaryColumns)
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, distinctRunIds))
        .for("no key update");
      const runById = new Map(lockedRuns.map((row) => [row.id, row]));

      const canClearRun = async (runId: string) => {
        const run = runById.get(runId) ?? null;
        if (run && !TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return false;
        if (
          isExplicitContinuationRetryClaim(issue, run) ||
          await nativeManualAdmissionHoldsExecution(tx as unknown as Db, {
            companyId: issue.companyId,
            runId,
            issueId,
          })
        ) {
          return false;
        }
        return true;
      };

      const clearExecution = issue.executionRunId ? await canClearRun(issue.executionRunId) : false;
      let clearCheckout = false;
      if (issue.checkoutRunId) {
        const checkoutClearable =
          issue.checkoutRunId === issue.executionRunId
            ? clearExecution
            : await canClearRun(issue.checkoutRunId);
        const executionAllowsCheckoutClear =
          !issue.executionRunId ||
          issue.executionRunId === issue.checkoutRunId ||
          clearExecution;
        clearCheckout = checkoutClearable && executionAllowsCheckoutClear;
      }

      if (!clearExecution && !clearCheckout) return;

      await Promise.all([
        notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId }),
        notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId }),
      ]);
      const clearExecutionFields = clearExecution || clearCheckout;
      await tx
        .update(issues)
        .set({
          ...(clearCheckout ? { checkoutRunId: null } : {}),
          ...(clearExecutionFields
            ? {
                executionRunId: null,
                executionAgentNameKey: null,
                executionLockedAt: null,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issues.id, issueId),
            issue.executionRunId
              ? eq(issues.executionRunId, issue.executionRunId)
              : isNull(issues.executionRunId),
            issue.checkoutRunId
              ? eq(issues.checkoutRunId, issue.checkoutRunId)
              : isNull(issues.checkoutRunId),
          ),
        );
    });
  }

  async function addStopRelayCommentIfNeeded(
    child: typeof issues.$inferSelect,
    dbOrTx: any = db,
  ) {
    if (
      !child.parentId ||
      (child.status !== "blocked" && child.status !== "cancelled")
    )
      return null;

    const relayKey = `issue-stop-relay:${child.id}:${child.status}`;
    await dbOrTx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${relayKey}, 0))`,
    );

    const childIdentifier = child.identifier?.trim() || child.id;
    const childPrefix = childIdentifier.split("-")[0] || "PAP";
    const body = `System relay: [${childIdentifier}](/${childPrefix}/issues/${childIdentifier}) transitioned to \`${child.status}\`.`;
    const existingRelay = await dbOrTx
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, child.companyId),
          eq(issueComments.issueId, child.parentId),
          eq(issueComments.authorType, "system"),
          eq(issueComments.body, body),
        ),
      )
      .limit(1)
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (existingRelay) return null;

    const parent = await dbOrTx
      .select({
        id: issues.id,
        companyId: issues.companyId,
        assigneeAgentId: issues.assigneeAgentId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.id, child.parentId),
          eq(issues.companyId, child.companyId),
        ),
      )
      .then(
        (
          rows: Array<{
            id: string;
            companyId: string;
            assigneeAgentId: string | null;
            status: string;
          }>,
        ) => rows[0] ?? null,
      );
    if (!parent) return null;

    const [comment] = await insertIssueComment(dbOrTx, {
      companyId: child.companyId,
      issueId: parent.id,
      authorType: "system",
      body,
    });
    await dbOrTx
      .update(issues)
      .set({ updatedAt: new Date() })
      .where(eq(issues.id, parent.id));

    return { comment, parent };
  }

  async function archiveInbox(
    companyId: string,
    issueId: string,
    userId: string,
    archivedAt: Date = new Date(),
    attribution?: {
      archivedByActorType: "user" | "agent";
      archivedByAgentId?: string | null;
      archivedByRunId?: string | null;
    },
    dbOrTx: any = db,
  ) {
    const runArchive = async (tx: typeof dbOrTx) => {
      // Completion locks the issue before archiving. Take the FK's parent lock
      // first too, or an insert can hold the archive key while waiting on that
      // issue and deadlock with completion's archive UPSERT. SHARE also holds
      // companyId stable; different users can still archive concurrently.
      const [issue] = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .for("share");
      if (!issue) throw notFound("Issue not found");

      const now = new Date();
      const [row] = await tx
        .insert(issueInboxArchives)
        .values({
          companyId,
          issueId,
          userId,
          archivedByActorType: attribution?.archivedByActorType ?? "user",
          archivedByAgentId: attribution?.archivedByAgentId ?? null,
          archivedByRunId: attribution?.archivedByRunId ?? null,
          archivedAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            issueInboxArchives.companyId,
            issueInboxArchives.issueId,
            issueInboxArchives.userId,
          ],
          set: {
            archivedAt,
            archivedByActorType: attribution?.archivedByActorType ?? "user",
            archivedByAgentId: attribution?.archivedByAgentId ?? null,
            archivedByRunId: attribution?.archivedByRunId ?? null,
            updatedAt: now,
          },
          // A request that waited behind completion must not replace the newer
          // archive with its earlier request time and resurface the done task.
          setWhere: lte(issueInboxArchives.archivedAt, archivedAt),
        })
        .returning();
      if (row) return row;
      // ON CONFLICT holds this row lock even when setWhere skips the update.
      // Return the newer state, including its matching actor attribution.
      const [existing] = await tx
        .select()
        .from(issueInboxArchives)
        .where(and(
          eq(issueInboxArchives.companyId, companyId),
          eq(issueInboxArchives.issueId, issueId),
          eq(issueInboxArchives.userId, userId),
        ));
      if (!existing) throw new Error("Inbox archive conflict row missing");
      return existing;
    };
    return dbOrTx === db ? db.transaction(runArchive) : runArchive(dbOrTx);
  }

  const baseIssueUpdateOptions = new WeakSet<object>();

  const service = {
    clearExecutionRunIfTerminal,
    clearCheckoutRunIfTerminal,
    addStopRelayCommentIfNeeded,

    ...createIssueListServiceMethods({ ...{ assembleIssueListRows, db, decodeDatabaseTextPreview, externalConversationStateMapForIssueIds, inboxArchiveRowsForIssues, inboxVisibleForUserCondition, issueCanonicalLastActivityAtExpr, issueListOrderBy, labelAndCatalogForIssues, loadIssueLabelData, mineParticipationIssueIds, nonPluginOperationIssueCondition, options, originKindPrefixCondition, parseStatusFilter, participatedByAgentCondition, shouldIncludePluginOperationIssues, unreadForUserCondition, untimedIssueListPhase } }),

    ...createIssueInboxLookupServiceMethods({ ...{ activeInboxArchiveFields, archiveInbox, db, getBaseIssueByIdentifier, getBaseIssueByUuid, getCurrentScheduledRetryForIssue, getIssueByIdentifier, getIssueByUuid, getIssueReadAccessContextByIdentifier, getIssueReadAccessContextByUuid, getIssueRelationSummaryMap, getIssueRunPresenceContextByRef, getIssuesByRefsInCompany, inboxArchiveRowsForIssues, latestIssueActivityAt, nonPluginOperationIssueCondition, parseStatusFilter, unreadForUserCondition, withIssueLabels } }),

    ...createIssueDiagnosticsServiceMethods({ ...{ ALL_ISSUE_STATUSES, ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS, ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE, ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE, ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH, ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES, ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE, ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS, ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS, ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS, ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS, createIssueDependencyReadiness, db, list: (companyId: string, filters: { status: string; readCondition?: SQL<boolean> }, options: { rows: "blocker_attention_roots" }): Promise<IssueBlockerAttentionRoot[]> => service.list(companyId, filters, options) as Promise<IssueBlockerAttentionRoot[]>, listIssueDependencyReadinessMap, options, wakeDiagnosticActivityTargetsIssue, wakeRequestTargetsIssue } }),

    ...createIssueWakeableServiceMethods({ ...{ MAX_CHILD_COMPLETION_SUMMARIES, createIssueDependencyReadiness, db, listIssueDependencyReadinessMap, truncateInlineSummary } }),

    ...createIssueChildCreateServiceMethods({ ...{ MAX_CHILD_ISSUES_CREATED_BY_HELPER, appendAcceptanceCriteriaToDescription, assertExecutionTaskParent, db, instanceSettings, issueService, syncBlockedByIssueIds, withIssueLabels, withIssueRelationSummaries } }),

    ...createIssuePlanDecomposeServiceMethods({ ...{ createAcceptedPlanDecompositionRequestFingerprint, db, findAcceptedPlanDocumentInteraction, issueService, normalizeIssuePlanDecompositionChildIds, resolveAcceptedPlanClaimOwner, serializeAcceptedPlanDecomposition } }),

    ...createIssueAcceptedPlanServiceMethods({ ...{ db, normalizeIssuePlanDecompositionChildIds, serializeAcceptedPlanDecomposition } }),

    listConversations: async (companyId: string, userId: string) => db.select().from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.conversationUserId, userId), isNotNull(issues.conversationAgentId),
    )).orderBy(desc(issues.updatedAt), asc(issues.id)),

    getConversation: async (companyId: string, agentId: string, userId: string) => db.select().from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.conversationAgentId, agentId), eq(issues.conversationUserId, userId),
    )).then((rows) => rows[0] ?? null),

    ...createIssueCreateServiceMethods({ ...{ ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE, ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS, assertAssignableUser, assertExecutionTaskParent, assertExplicitPinnedWorktreeIssueRunnable, assertParentInCompany, assertValidExecutionWorkspace, assertValidProjectWorkspace, db, getProjectDefaultGoalId, getWorkspaceInheritanceIssue, instanceSettings, normalizeCreateIssueTitle, provisionalTitleFromDescription, resolveResponsibleUserIdForIssueCreate, syncBlockedByIssueIds, syncIssueLabels, withIssueLabels, withIssueRelationSummaries } }),

    ...createIssueImportServiceMethods({ ...{ assertExecutionTaskParent, assertValidProjectWorkspace, db, instanceSettings } }),

    ...createIssueUpdateServiceMethods({ ...{ applyStatusSideEffects, archiveInbox, assertAssignableUser, assertExecutionTaskParent, assertExplicitPinnedWorktreeIssueRunnable, assertParentInCompany, assertTransition, assertValidExecutionWorkspace, assertValidProjectWorkspace, baseIssueUpdateOptions, buildReusedExecutionWorkspaceConfigPatchFromIssueSettings, db, executeIssuePostCommitActions, getIssueRelationSummaryMap, getProjectDefaultGoalId, instanceSettings, labelMapForIssues, listIssueDependencyReadinessMap, listUnresolvedBlockerDetails, listUnresolvedBlockerIssueIds, options, syncBlockedByIssueIds, syncIssueLabels, syncLegacyIssueLabelsFromKv, withIssueLabels } }),

    ...createIssueCheckoutServiceMethods({ ...{ TERMINAL_HEARTBEAT_RUN_STATUSES, adoptStaleCheckoutRun, adoptUnownedCheckoutRun, clearCheckoutRunIfTerminal, clearExecutionRunIfTerminal, clearStaleRunLocksIfTerminal, db, isTreeHoldInteractionCheckoutAllowed, listIssueDependencyReadinessMap, listUnresolvedBlockerDetails, options, rethrowMissingCheckoutRun, sameRunLock, treeControlSvc, withIssueLabels } }),

    ...createIssueReleaseServiceMethods({ ...{ db, executeIssuePostCommitActions, isTerminalOrMissingHeartbeatRun, options, sameRunLock, withIssueLabels } }),

    ...createIssueLabelServiceMethods({ ...{ db } }),

    ...createIssueCommentServiceMethods({ ...{ CANONICAL_UUID_PATTERN, DELETED_ISSUE_COMMENT_BODY, MAX_CHAT_PRESENTATION_ATTACHMENTS, MAX_ISSUE_COMMENT_PAGE_LIMIT, assertIssueCommentAuthorTypeAllowed, db, enrichIssueComments, instanceSettings, isExplicitExternalAgentComment, listSelectedChatPresentationAttachments, lockIssueForCommentMutation, options, readStringFromRecord, resolveChatOriginPublicationBindings, resolveCommentCreatedByRun, resolveCommentResponsibleUserId, withAgentCommentAuthorizationMetadata } }),
    ...createIssueAttachmentServiceMethods({ ...{ MAX_CHAT_PRESENTATION_ATTACHMENTS, db, isExplicitExternalAgentComment, listSelectedChatPresentationAttachments, options, resolveChatOriginPublicationBindings } }),

    ...createIssueReferenceServiceMethods({ ...{ db, issueParentIdStatement, issueStalledDependenciesQuery } }),
  };

  type IssueUpdateResult = NonNullable<Awaited<ReturnType<typeof service.update>>>;
  type IssueBaseUpdateResult = Omit<IssueUpdateResult, "labels" | "labelIds" | "watchdog">;

  type IssueServiceApi = typeof service & {
    updateBase: (
      id: string,
      data: Parameters<typeof service.update>[1],
      options?: {
        dbOrTx?: any;
        postCommitActivityPublications?: ActivityPublication[];
        postCommitActions?: IssuePostCommitAction[];
        bindRuntimeSharedWorkspace?: boolean;
      },
    ) => Promise<IssueBaseUpdateResult | null>;
    updateForCompany: (
      id: string,
      companyId: string,
      data: Parameters<typeof service.update>[1],
      dbOrTx?: any,
      postCommitActivityPublications?: ActivityPublication[],
      postCommitActions?: IssuePostCommitAction[],
    ) => ReturnType<typeof service.update>;
  };
  const serviceApi = service as IssueServiceApi;

  serviceApi.updateBase = async (id, data, updateOptions = {}) => {
    const internalOptions = {
      bindRuntimeSharedWorkspace: updateOptions.bindRuntimeSharedWorkspace,
    };
    baseIssueUpdateOptions.add(internalOptions);
    return (await service.update(
      id,
      data,
      updateOptions.dbOrTx ?? db,
      updateOptions.postCommitActivityPublications,
      updateOptions.postCommitActions,
      internalOptions,
    )) as unknown as IssueBaseUpdateResult | null;
  };

  // A company-scoped wrapper around `update`. It passes the company as a
  // guard on every read, lock, and write predicate, so a caller with only
  // a company id and an issue id cannot update an issue in another company.
  serviceApi.updateForCompany = async (
    id,
    companyId,
    data,
    dbOrTx = db,
    postCommitActivityPublications,
    postCommitActions,
  ) => {
    return service.update(
      id,
      { ...data, companyGuard: companyId },
      dbOrTx,
      postCommitActivityPublications,
      postCommitActions,
    );
  };

  return serviceApi;
}
