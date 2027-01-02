import { recordMcpAttachmentCleanup, type McpAttachmentCleanup } from "./public-mcp/upload-cleanup.js";
import { assertAgentBatchEditInteraction, assertAgentInteraction } from "./agent-interaction-policy.js";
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
import { agentReplyTarget, requireReplyTarget } from "./comment-replies.js";
import { answerDocumentQuestions, linkDocumentQuestion } from "./document-questions.js";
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
import { automaticReadRecoveryCleanupCondition, buildUnreadActivityFromWatermarksCondition, buildUserTouchWatermarkExprs, directHumanCommentCondition, humanCreatedIssueCondition, pendingUserRequestCondition, pendingUserRequestRowCondition, touchedByUserCondition, userParticipationActivityCondition } from "./issue-participation.js";
import { ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS, inboxArchiveReactivatedCondition } from "./issue-participation-candidates.js";
import { selectIssueListCandidatePage } from "./issue-list-candidates.js";
import { countUnreadParticipationCandidates } from "./issue-unread-participation-ctes.js";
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
import { type ChatProvider, type TaskWorkspaceSelection, type TaskWorkspaceIntent } from "@paperclipai/shared";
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
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import { searchWords } from "./search-words.js";
import { recordChatHandoff, recordAcceptedChatHandoff, lockAcceptedChatHandoffSource, recordChatCompletion, existingChatCompletionReply, acknowledgeChatCompletionReply } from "./chat-completion-delivery.js";
import { mirrorSlackBoardComment, slackBoardReplyBindings } from "./slack-board-messages.js";
import { compileSqlTemplate, executeUnsafeSql, getUnsafeSqlClient, preparedStatement, preparedStatements, type CompiledSqlTemplate } from "./prepared-statements.js";
import { agentRunWritesRevoked, assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { assertHandedOffRunTaskOwnership } from "../run-task-ownership.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { isDatabaseTransaction } from "./membership-read-cache.js";
import { loadIdleExternalChatIssueIds, scopedNonIdleSlackIssueCondition } from "./attention-feed-presentation.js";
import { externalConversationStateSql, nonIdleSlackIssueCondition, resumeSlackConversation } from "./slack-conversation-state.js";
import { documentService } from "./documents.js";
import { emitArtifactCreatedAfterCommit, emitTaskCreatedAfterCommit, emitTaskStatusTransitionAfterCommit, emitChatStartedIfFirstOwnerTurn } from "./product-telemetry.js";
import { resolveResponsibleUserIdForAssignmentUpdate } from "./issue-responsible-user.js";
import { hasUnfinishedBlockers } from "./issue-dependency-wakeups.js";
import {
  activeBlockerRunStatusCondition,
  BLOCKER_ATTENTION_MAX_DEPTH,
  BLOCKER_ATTENTION_MAX_NODES,
  blockerAttentionActiveWakeStatusCondition,
  collectReachableDoneWorkspaceBlockerPairs,
  collectReachableMissingExplicitBlockerIds,
  computeBlockerGraphCaps,
  createPreloadedBlockerGraphBuilder,
  explicitBlockerCandidateCondition,
  openChildBlockerCondition,
  probeBlockedRootsFastPath,
  validateBlockerGraphEdgesWithinCaps,
  type BlockerAttentionGraphNode,
  type BlockerAttentionResolvedNode,
  type PreloadedBlockerAttentionGraph,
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
import { inUuidArray } from "../database-id-filter.js";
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
  agentApiKeys,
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
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";
import {
  blockedInboxGraphIssueSelection,
  buildBlockedInboxCountIssueSelection,
  loadBlockedExternalWaitDescriptionPreviews,
  loadBlockedInboxActiveWakes,
  loadBlockedInboxCompanyLivenessFacts,
  loadCoveredBlockedExternalWaitDescriptions,
  loadMissingExplicitBlockerCandidatesById,
  type BlockedInboxCandidateIssueRow,
} from "./blocked-inbox-liveness-queries.js";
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
  logActivitiesBatch,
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

const ALL_ISSUE_STATUSES = [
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
const ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE = 500;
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

function readStringFromRecord(record: unknown, key: string) {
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
                               'commentId', 'source', 'sourceRunId', 'interactionId', 'endpointId',
                               'wakeReason', 'chatConversationId', 'completedChildIssueId'))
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
    if (contextSource === "issue.children_completed" ||
        (contextSource === "native_status_decision" &&
          readStringFromRecord(snapshot, "wakeReason") === "issue_children_completed")) {
      // The children-completed wake carries the parent issue's active
      // automatic chat conversation (#27570). Validate that exact
      // conversation against the issue, agent and endpoint before it
      // grants publication authority; copied context alone is not proof.
      if (readStringFromRecord(snapshot, "wakeReason") !== "issue_children_completed") return [];
      const conversationId = readStringFromRecord(snapshot, "chatConversationId");
      if (!conversationId || !isUuidLike(conversationId)) return [];
      const completedChildIssueId = readStringFromRecord(snapshot, "completedChildIssueId");
      if (!completedChildIssueId || !isUuidLike(completedChildIssueId)) return [];
      // Durable receipt: a real children-completed wake for this run must
      // carry the same conversation and completed child. Copied snapshot
      // strings alone never grant publication authority.
      const [wakeReceipt] = await dbOrTx.select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, lineageAgentId!),
          eq(agentWakeupRequests.runId, originRunId),
          // A wake deferred behind an active parent run is saved as
          // issue_execution_deferred, with the original reason only in the
          // wake context; promotion links it to this run unchanged.
          or(
            eq(agentWakeupRequests.reason, "issue_children_completed"),
            and(
              eq(agentWakeupRequests.reason, "issue_execution_deferred"),
              sql`(${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'wakeReason' = 'issue_children_completed'
                or ${agentWakeupRequests.payload}->'_paperclipWakeContext'->'wakeReasons' @> '["issue_children_completed"]'::jsonb)`,
            ),
          ),
          sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'issueId') = ${issueId}`,
          sql`coalesce(${agentWakeupRequests.payload}->>'completedChildIssueId', ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'completedChildIssueId') = ${completedChildIssueId}`,
          sql`coalesce(${agentWakeupRequests.payload}->>'chatConversationId', ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'chatConversationId') = ${conversationId}`,
        )).limit(1);
      if (!wakeReceipt) return [];
      const bindings = await dbOrTx
        .select({
          companyId: chatConversations.companyId,
          conversationId: chatConversations.id,
          endpointId: chatConversations.endpointId,
        })
        .from(chatConversations)
        .innerJoin(
          chatEndpoints,
          and(
            eq(chatEndpoints.companyId, chatConversations.companyId),
            eq(chatEndpoints.id, chatConversations.endpointId),
            eq(chatEndpoints.publicationMode, "automatic"),
            eq(chatEndpoints.assignedAgentId, lineageAgentId!),
            inArray(chatEndpoints.status, ["active", "verifying"]),
          ),
        )
        .where(
          and(
            eq(chatConversations.companyId, companyId),
            eq(chatConversations.id, conversationId),
            eq(chatConversations.issueId, issueId),
            inArray(chatConversations.state, ["active", "waiting"]),
          ),
        )
        .limit(1);
      return bindings;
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
  | "blocker_attention" | "review_attention" | "blocked_inbox_attention"
  | "external_channel_providers";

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

export type IssueCountServicePhase =
  | "candidates"
  | "liveness"
  | "blocker_attention"
  | "search";

export interface IssueCountOptions {
  timePhase?: <T>(phase: IssueCountServicePhase, read: () => Promise<T>) => Promise<T>;
}

const untimedIssueCountPhase = <T>(_phase: IssueCountServicePhase, read: () => Promise<T>) => read();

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

type IssueRow = typeof issues.$inferSelect & { displayStatus?: IssueDisplayStatus; externalConversationState?: "active" | "waiting" | null };
type IssueLabelRow = typeof labels.$inferSelect;
type IssuePlanDecompositionRow = typeof issuePlanDecompositions.$inferSelect;
type IssueActiveRunRow = {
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
type IssueWithLabels = IssueRow & {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};
type IssueWithLabelsAndRun = IssueWithLabels & {
  activeRun: IssueActiveRunRow | null;
};
type IssueUserCommentStats = {
  issueId: string;
  isUnreadForMe: boolean;
  myLastCommentAt: Date | null;
  myLastReadAt: Date | null;
  lastExternalCommentAt: Date | null;
};
type IssueLastActivityStat = {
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
type DbReader = Pick<Db, "select">;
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

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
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
  /** When true, marks the supplied title as provisional so the agent replaces it with a concise generated title. */
  titleNeedsGeneration?: boolean;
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
const ISSUE_LIST_DESCRIPTION_MAX_CHARS = 1200;
const ISSUE_LIST_DESCRIPTION_MAX_BYTES = ISSUE_LIST_DESCRIPTION_MAX_CHARS * 4;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function originKindPrefixCondition(prefix: string) {
  return like(issues.originKind, `${escapeLikePattern(String(prefix))}%`);
}

export function clampIssueListLimit(limit: number): number {
  return Math.min(ISSUE_LIST_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function chunkList<T>(values: T[], size: number): T[][] {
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

function decodeDatabaseTextPreview(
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

const terminalHeartbeatRunStatusesLiteralSql = sql.raw(
  [...TERMINAL_HEARTBEAT_RUN_STATUSES]
    .map((status) => {
      if (!/^[a-z_]+$/.test(status)) {
        throw new Error(`Unexpected terminal heartbeat run status literal: ${status}`);
      }
      return `'${status}'`;
    })
    .join(", "),
);

/** An issue's own operation takes precedence over the legacy NULL fallback.
 * A later successful finalize clears either barrier. A successful operation
 * enclosed by its owning finalize is also saved, although it started later. */
function pendingFinalizeBlockerCondition(companyId: string | SQL, issueId: SQL, workspaceId: SQL) {
  const companyIdExpr = typeof companyId === "string" ? sql`${companyId}::uuid` : companyId;
  return sql`${workspaceId} is not null and exists (
    select 1 from (values (1)) seed(value)
    left join lateral (
      select phase, status, started_at, created_at, finished_at, heartbeat_run_id from workspace_operations blocker_operation
      where blocker_operation.company_id = ${companyIdExpr}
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
          where owning_finalize.company_id = ${companyIdExpr}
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
          where recovery_finalize.company_id = ${companyIdExpr}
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
          where settled_owner_run.company_id = ${companyIdExpr}
            and settled_owner_run.id = latest_blocker_operation.heartbeat_run_id
            and settled_owner_run.status in (${terminalHeartbeatRunStatusesLiteralSql})
        )
        and exists (
          select 1 from workspace_operations settled_run_finalize
          where settled_run_finalize.company_id = ${companyIdExpr}
            and settled_run_finalize.issue_id = ${issueId}
            and settled_run_finalize.heartbeat_run_id = latest_blocker_operation.heartbeat_run_id
            and settled_run_finalize.phase = 'workspace_finalize' and settled_run_finalize.status = 'succeeded'
            and (settled_run_finalize.execution_workspace_id is null
              or settled_run_finalize.execution_workspace_id = ${workspaceId})
        )
      )
  )`;
}

function isDoneBlockerPendingFinalizeSql(companyId: string, issueId: SQL, workspaceId: SQL) {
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

async function listPendingFinalizeBlockerIssueIds(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  blockerWorkspacePairs: Array<{ blockerIssueId: string; executionWorkspaceId: string }>,
  lockSources = false,
): Promise<Set<string>> {
  const pending = new Set<string>();
  const pairs = [...new Map(blockerWorkspacePairs.map(pair => [`${pair.blockerIssueId}:${pair.executionWorkspaceId}`, pair])).values()];
  if (pairs.length === 0) return pending;
  const workspaceIds = [...new Set(pairs.map(pair => pair.executionWorkspaceId))];
  if (lockSources) {
    for (const chunk of chunkList(workspaceIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
      await dbOrTx.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, chunk)))
        .for("update", { noWait: true });
      await dbOrTx.select({ id: workspaceOperations.id }).from(workspaceOperations)
        .where(and(eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.executionWorkspaceId, chunk)))
        .for("share", { noWait: true });
    }
  }
  const blockerIds = pairs.map((pair) => pair.blockerIssueId);
  const pairWorkspaceIds = pairs.map((pair) => pair.executionWorkspaceId);
  const rows = await dbOrTx
    .select({ id: sql<string>`blocker_source.issue_id` })
    .from(
      sql`(
        select
          ${companyId}::uuid as company_id,
          u.issue_id,
          u.workspace_id
        from unnest(
          ${sql.param(blockerIds)}::uuid[],
          ${sql.param(pairWorkspaceIds)}::uuid[]
        ) as u(issue_id, workspace_id)
      ) as blocker_source`,
    )
    .leftJoin(
      blockerWorkspaceFacts(
        companyId,
        sql`select unnest(${sql.param(workspaceIds)}::uuid[]) as workspace_id`,
      ),
      sql`blocker_workspace_facts.workspace_id = blocker_source.workspace_id`,
    )
    .where(
      pendingFinalizeBlockerCondition(
        sql`blocker_source.company_id`,
        sql`blocker_source.issue_id`,
        sql`blocker_source.workspace_id`,
      ),
    );
  for (const row of rows) pending.add(row.id);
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

function participatedByAgentCondition(companyId: string, agentId: string) {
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
  const { myLastTouchAt, myLastRequestReadAt } = buildUserTouchWatermarkExprs({
    userId,
    lastCommentAt: facts?.lastCommentAt ?? myLastCommentAtExpr(companyId, userId),
    lastReadAt: facts?.lastReadAt ?? myLastReadAtExpr(companyId, userId),
  });
  const unreadActivityCondition = buildUnreadActivityFromWatermarksCondition({
    companyId,
    userId,
    myLastTouchAt,
    myLastRequestReadAt,
    lastExternalCommentAt: facts?.lastExternalCommentAt,
  });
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

function nonPluginOperationIssueCondition() {
  return sql<boolean>`NOT (
    ${issues.originKind} LIKE 'plugin:%:operation'
    OR ${issues.originKind} LIKE 'plugin:%:operation:%'
    OR ${inArray(issues.originKind, LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS)}
  )`;
}

function shouldIncludePluginOperationIssues(filters: IssueFilters | undefined) {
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

function latestIssueActivityAt(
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

const ORIGIN_ENDPOINT_UUID_RE =
  /^(?:email:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|$)/i;

function extractOriginEndpointId(originId: string | null | undefined): string | null {
  if (!originId) return null;
  const match = ORIGIN_ENDPOINT_UUID_RE.exec(originId.trim());
  return match?.[1] ?? null;
}

async function externalChannelProviderMapForIssueIds(
  dbOrTx: any,
  companyId: string,
  chatChannelRows: Array<{ id: string; originId?: string | null }>,
): Promise<Map<string, ChatProvider>> {
  const map = new Map<string, ChatProvider>();
  if (chatChannelRows.length === 0) return map;

  const originEndpointIdByIssueId = new Map<string, string>();
  const uniqueEndpointIds = new Set<string>();
  for (const row of chatChannelRows) {
    const endpointId = extractOriginEndpointId(row.originId);
    if (endpointId) {
      originEndpointIdByIssueId.set(row.id, endpointId);
      uniqueEndpointIds.add(endpointId);
    }
  }

  if (uniqueEndpointIds.size > 0) {
    const endpointRows = await dbOrTx
      .select({
        id: chatEndpoints.id,
        provider: chatEndpoints.provider,
      })
      .from(chatEndpoints)
      .where(
        and(
          eq(chatEndpoints.companyId, companyId),
          sql`${chatEndpoints.id} = ANY(${sql.param([...uniqueEndpointIds])}::uuid[])`,
        ),
      );
    const providerByEndpointId = new Map<string, ChatProvider>();
    for (const row of endpointRows as Array<{ id: string; provider: ChatProvider }>) {
      providerByEndpointId.set(row.id, row.provider);
    }
    for (const [issueId, endpointId] of originEndpointIdByIssueId) {
      const provider = providerByEndpointId.get(endpointId);
      if (provider) map.set(issueId, provider);
    }
  }

  const fallbackIssueIds = chatChannelRows
    .filter((row) => !map.has(row.id))
    .map((row) => row.id);
  if (fallbackIssueIds.length > 0) {
    const rows = await dbOrTx
      .selectDistinctOn([chatConversations.issueId], {
        issueId: chatConversations.issueId,
        provider: chatEndpoints.provider,
      })
      .from(chatConversations)
      .innerJoin(
        chatEndpoints,
        and(
          eq(chatEndpoints.companyId, chatConversations.companyId),
          eq(chatEndpoints.id, chatConversations.endpointId),
        ),
      )
      .where(
        and(
          eq(chatConversations.companyId, companyId),
          sql`${chatConversations.issueId} = ANY(${sql.param(fallbackIssueIds)}::uuid[])`,
        ),
      )
      .orderBy(
        chatConversations.issueId,
        asc(chatConversations.createdAt),
        asc(chatConversations.id),
      );
    for (const row of rows as Array<{ issueId: string; provider: ChatProvider }>) {
      map.set(row.issueId, row.provider);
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

type IssueListInputRow = Omit<IssueRow, "claimTokenHash"> & {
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

async function withIssueLabels(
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
  externalChannelProviderByIssueId?: Map<string, ChatProvider>;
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
    externalChannelProviderByIssueId,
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

    const externalChannelProvider = externalChannelProviderByIssueId?.get(row.id);
    if (externalChannelProvider) {
      out.externalChannelProvider = externalChannelProvider;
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
            issueIdChunk.length === 1
              ? eq(issueWatchdogs.issueId, issueIdChunk[0]!)
              : sql`${issueWatchdogs.issueId} = any(${sql.param(issueIdChunk)}::uuid[])`,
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

const ACTIVE_RUN_STATUSES = ["queued", "running"];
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
function lowTrustBoundaryIssueCondition(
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

const BLOCKER_ATTENTION_OPEN_RECOVERY_TERMINAL_STATUSES = ["done", "cancelled"];
export { BLOCKER_ATTENTION_MAX_DEPTH, BLOCKER_ATTENTION_MAX_NODES };
const BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES = new Set([
  "active",
  "idle",
  "running",
  "error",
]);

type IssueBlockerAttentionNode = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};
type IssueBlockerAttentionInputNode = Pick<
  IssueBlockerAttentionNode,
  | "id"
  | "companyId"
  | "parentId"
  | "identifier"
  | "title"
  | "status"
  | "assigneeAgentId"
  | "assigneeUserId"
> & { executionRunId?: string | null };

const blockerAttentionRootSelect = {
  id: issues.id,
  companyId: issues.companyId,
  parentId: issues.parentId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  priority: issues.priority,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  executionRunId: issues.executionRunId,
  unblockDescriptor: issues.unblockDescriptor,
  blockedTransitionAt: issues.blockedTransitionAt,
  createdAt: issues.createdAt,
  updatedAt: issues.updatedAt,
};
export type IssueBlockerAttentionRoot = Pick<IssueRow, keyof typeof blockerAttentionRootSelect>;

type IssueBlockerAttentionEdge = {
  issueId: string;
  blockerIssueId: string;
};
type IssueBlockerAttentionQueryRow = IssueBlockerAttentionNode & {
  executionWorkspaceId?: string | null;
  issueId: string | null;
  blockerIssueId: string;
};
type IssueBlockerAttentionActivePathRow = {
  issueId: string | null;
};
type IssueBlockerAttentionAgentRow = {
  id: string;
  companyId: string;
  status: string;
};

export type PreloadedBlockerAttentionFacts = {
  activeRuns?: readonly {
    id: string;
    companyId: string;
    status: string;
    recoveryActionId?: string | null;
  }[];
  activeWakes?: readonly {
    companyId: string;
    status: string;
    runId: string | null;
    payloadIssueId?: string | null;
    recoveryActionId?: string | null;
  }[];
  pendingInteractions?: readonly {
    companyId: string;
    issueId: string;
    status: string;
    continuationPolicy?: string;
  }[];
  pendingOrRevisionApprovals?: readonly {
    companyId: string;
    issueId: string;
    status: string;
  }[];
  livenessEscalationIssues?: readonly {
    id: string;
    companyId: string;
    originKind: string | null;
    originId: string | null;
    status: string;
  }[];
  activeRecoveryActions?: readonly {
    id: string;
    companyId: string;
    sourceIssueId: string;
    status: string;
    ownerType: string;
    ownerAgentId: string | null;
    ownerUserId: string | null;
  }[];
  agents?: readonly IssueBlockerAttentionAgentRow[];
};

export type { PreloadedBlockerAttentionGraph };

export type ListBlockerAttentionOptions = {
  preloaded?: PreloadedBlockerAttentionFacts;
  /** Optional single-query recursive graph result already preloaded for `roots` in the same read pass. */
  preloadedGraph?: PreloadedBlockerAttentionGraph;
  /** Escape hatch to go straight to the canonical depth-by-depth BFS loop (e.g. after cap fallback or in parity tests). */
  disableRecursiveFastPath?: boolean;
};

function literalPositiveIntLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`Expected positive integer SQL limit, received ${value}`);
  }
  return sql.raw(String(value)) as unknown as number;
}

async function activeRunMapForIssues(
  dbOrTx: any,
  issueRows: Array<Pick<IssueRow, "companyId" | "executionRunId">>,
): Promise<Map<string, IssueActiveRunRow>> {
  const map = new Map<string, IssueActiveRunRow>();
  const runIds = issueRows
    .map((row) => row.executionRunId)
    .filter((id): id is string => id != null);
  if (runIds.length === 0) return map;

  for (const runIdChunk of chunkList(
    [...new Set(runIds)],
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        agentId: heartbeatRuns.agentId,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          inArray(heartbeatRuns.id, runIdChunk),
          inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
        ),
      );

    for (const row of rows) {
      map.set(row.id, row);
    }
  }
  for (const companyId of new Set(issueRows.map(row => row.companyId))) {
    const scopedIds = issueRows.filter(row => row.companyId === companyId).flatMap(row => row.executionRunId && map.has(row.executionRunId) ? [row.executionRunId] : []);
    const projections = await executionProjectionsForRuns(dbOrTx, companyId, scopedIds);
    for (const [runId, execution] of projections) {
      const row = map.get(runId);
      if (row) row.execution = execution;
    }
  }
  return map;
}

/**
 * `live` counts descendants with a queued or running run: work that covers a
 * blocked parent. `running` counts only descendants whose run started; a run
 * still waiting for its agent's slot is not running below.
 */
type LiveDescendantCounts = { live: number; running: number };

async function liveDescendantCountMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, LiveDescendantCounts>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const map = new Map<string, LiveDescendantCounts>();
  if (uniqueIssueIds.length === 0) return map;

  for (const issueIdChunk of chunkList(
    uniqueIssueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx.execute(sql<{
      issueId: string;
      liveDescendantCount: number;
    }>`
      WITH RECURSIVE
        target_issues(issue_id) AS (
          SELECT unnest(${sql.param(issueIdChunk)}::uuid[])
        ),
        live_runs AS MATERIALIZED (
          SELECT
            id,
            (status = 'running' OR started_at IS NOT NULL) AS started,
            COALESCE(
              native_issue_id,
              issue_id,
              CASE
                WHEN length(context_snapshot ->> 'issueId') = 36
                  AND (context_snapshot ->> 'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN (context_snapshot ->> 'issueId')::uuid
              END
            ) AS ctx_issue_id
          FROM heartbeat_runs
          WHERE company_id = ${companyId}
            AND status IN ('queued', 'running')
        ),
        live_issues(live_issue_id, parent_id, started) AS MATERIALIZED (
          SELECT DISTINCT live_issue.id, live_issue.parent_id, live_run.started
          FROM live_runs live_run
          JOIN issues live_issue ON live_issue.execution_run_id = live_run.id
          WHERE EXISTS (SELECT 1 FROM live_runs)
            AND live_issue.company_id = ${companyId}
            AND live_issue.execution_run_id IS NOT NULL
            AND live_issue.parent_id IS NOT NULL
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
          UNION
          SELECT DISTINCT live_issue.id, live_issue.parent_id, live_run.started
          FROM live_runs live_run
          JOIN issues live_issue ON live_issue.id = live_run.ctx_issue_id
          WHERE live_run.ctx_issue_id IS NOT NULL
            AND live_issue.company_id = ${companyId}
            AND live_issue.parent_id IS NOT NULL
            AND live_issue.hidden_at IS NULL
            AND live_issue.harness_kind IS NULL
        ),
        live_ancestors(live_issue_id, started, ancestor_id, next_parent_id, visited_issue_ids) AS (
          SELECT live_issues.live_issue_id, live_issues.started, parent.id, parent.parent_id, ARRAY[live_issues.live_issue_id, parent.id]
          FROM live_issues
          CROSS JOIN LATERAL (
            SELECT p.id, p.parent_id
            FROM issues p
            WHERE p.id = live_issues.parent_id
              AND p.company_id = ${companyId}
              AND p.hidden_at IS NULL
              AND p.harness_kind IS NULL
            LIMIT 1
          ) parent
          UNION ALL
          SELECT
            live_ancestors.live_issue_id,
            live_ancestors.started,
            parent.id,
            parent.parent_id,
            live_ancestors.visited_issue_ids || parent.id
          FROM live_ancestors
          CROSS JOIN LATERAL (
            SELECT p.id, p.parent_id
            FROM issues p
            WHERE p.id = live_ancestors.next_parent_id
              AND p.company_id = ${companyId}
              AND p.hidden_at IS NULL
              AND p.harness_kind IS NULL
            LIMIT 1
          ) parent
          WHERE NOT parent.id = ANY(live_ancestors.visited_issue_ids)
        )
      SELECT
        live_ancestors.ancestor_id::text AS "issueId",
        count(DISTINCT live_ancestors.live_issue_id)::int AS "liveDescendantCount",
        count(DISTINCT live_ancestors.live_issue_id) FILTER (WHERE live_ancestors.started)::int AS "runningDescendantCount"
      FROM live_ancestors
      JOIN target_issues ON target_issues.issue_id = live_ancestors.ancestor_id
      WHERE live_ancestors.ancestor_id <> live_ancestors.live_issue_id
      GROUP BY live_ancestors.ancestor_id
    `);

    const resultRows = Array.isArray(rows)
      ? rows
      : Array.from(rows as Iterable<unknown>);
    for (const row of resultRows) {
      if (typeof row !== "object" || row === null) continue;
      const issueId = (row as { issueId?: unknown }).issueId;
      if (typeof issueId !== "string") continue;
      const live = Number((row as { liveDescendantCount?: unknown }).liveDescendantCount);
      const running = Number((row as { runningDescendantCount?: unknown }).runningDescendantCount);
      if (Number.isFinite(live)) map.set(issueId, { live, running: Number.isFinite(running) ? running : 0 });
    }
  }

  return map;
}

function createIssueBlockerAttention(
  input: Partial<IssueBlockerAttention> = {},
): IssueBlockerAttention {
  return {
    state: input.state ?? "none",
    reason: input.reason ?? null,
    unresolvedBlockerCount: input.unresolvedBlockerCount ?? 0,
    coveredBlockerCount: input.coveredBlockerCount ?? 0,
    stalledBlockerCount: input.stalledBlockerCount ?? 0,
    attentionBlockerCount: input.attentionBlockerCount ?? 0,
    pendingFinalizeBlockerIssueIds: input.pendingFinalizeBlockerIssueIds ?? [],
    sampleBlockerIdentifier: input.sampleBlockerIdentifier ?? null,
    sampleStalledBlockerIdentifier:
      input.sampleStalledBlockerIdentifier ?? null,
    blockingTreeLive: input.blockingTreeLive ?? false,
    directBlockerIssueId: input.directBlockerIssueId ?? null,
    terminalBlockerIssueId: input.terminalBlockerIssueId ?? null,
    terminalBlocker: input.terminalBlocker ?? null,
  };
}

function blockerSampleIdentifier(
  node: IssueBlockerAttentionNode | null | undefined,
) {
  return node?.identifier ?? node?.id ?? null;
}

function appendBlockerAttentionEdges(
  edgesByIssueId: Map<string, IssueBlockerAttentionEdge[]>,
  rows: IssueBlockerAttentionEdge[],
) {
  for (const row of rows) {
    const existing = edgesByIssueId.get(row.issueId) ?? [];
    if (!existing.some((edge) => edge.blockerIssueId === row.blockerIssueId)) {
      existing.push(row);
      edgesByIssueId.set(row.issueId, existing);
    }
  }
}

type IssueRelationSummaryRow = {
  displayStatus?: IssueDisplayStatus;
  relatedId: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

function summarizeIssueRelationRow(
  row: IssueRelationSummaryRow,
): IssueRelationIssueSummary {
  return {
    id: row.relatedId,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueRelationIssueSummary["status"],
    displayStatus: row.displayStatus,
    priority: row.priority as IssueRelationIssueSummary["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
  };
}

/** Inline draft images become task attachments in the same transaction as publication. */
async function attachOwnedDraftImages(tx: DbTransaction, issue: typeof issues.$inferSelect, body: string | null | undefined,
  actor: { userId?: string | null; agentId?: string | null }) {
  const ids = [...new Set(Array.from((body ?? "").matchAll(/\/api\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content/gi), match => match[1]!))];
  if (!ids.length || (!actor.userId && !actor.agentId)) return;
  const owned = await tx.select().from(assets).where(and(eq(assets.companyId, issue.companyId), inArray(assets.id, ids),
    actor.userId ? eq(assets.createdByUserId, actor.userId) : eq(assets.createdByAgentId, actor.agentId!)));
  for (const asset of owned) {
    if (!asset.objectKey.startsWith(`${issue.companyId}/assets/issues/drafts/`)) continue;
    await tx.insert(issueAttachments).values({ companyId: issue.companyId, issueId: issue.id, assetId: asset.id, issueLevel: true })
      .onConflictDoNothing();
  }
}

export async function ensureAssignmentIssueAccessGrant(
  dbOrTx: any,
  issue: typeof issues.$inferSelect,
  previous: Pick<typeof issues.$inferSelect, "assigneeAgentId" | "assigneeUserId" | "visibility"> | null,
  actor: { agentId?: string | null; userId?: string | null },
) {
  if (issue.visibility !== "private") return null;
  const subject = issue.assigneeAgentId
    ? { subjectType: "agent" as const, subjectId: issue.assigneeAgentId }
    : issue.assigneeUserId
      ? { subjectType: "user" as const, subjectId: issue.assigneeUserId }
      : null;
  if (!subject) return null;
  if (
    previous
    && previous.visibility === "private"
    && previous.assigneeAgentId === issue.assigneeAgentId
    && previous.assigneeUserId === issue.assigneeUserId
  ) return null;

  const grantIssueId = issue.id;
  const lockKey = `issue-access-grant:${grantIssueId}:${subject.subjectType}:${subject.subjectId}`;
  await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const active = await dbOrTx
    .select({ id: issueAccessGrants.id })
    .from(issueAccessGrants)
    .where(and(
      eq(issueAccessGrants.issueId, grantIssueId),
      eq(issueAccessGrants.subjectType, subject.subjectType),
      eq(issueAccessGrants.subjectId, subject.subjectId),
      isNull(issueAccessGrants.revokedAt),
    ))
    .limit(1)
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (active) return null;

  const grant = await dbOrTx
    .insert(issueAccessGrants)
    .values({
      issueId: grantIssueId,
      ...subject,
      source: "assignment",
      grantedByUserId: actor.userId ?? null,
      grantedByAgentId: actor.agentId ?? null,
    })
    .returning()
    .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0]!);
  await logActivity(dbOrTx as Db, {
    companyId: issue.companyId,
    actorType: actor.agentId ? "agent" : actor.userId ? "user" : "system",
    actorId: actor.agentId ?? actor.userId ?? "issue_service",
    agentId: actor.agentId ?? null,
    action: "issue_access_grant.created",
    entityType: "issue_access_grant",
    entityId: grant.id,
    details: {
      issueId: grant.issueId,
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      source: grant.source,
    },
  });
  return grant;
}

async function ensureAssignmentIssueAccessGrantsBatch(
  tx: any,
  companyId: string,
  entries: ReadonlyArray<{
    issue: Pick<
      typeof issues.$inferSelect,
      "id" | "companyId" | "visibility" | "assigneeAgentId" | "assigneeUserId"
    >;
    previous: Pick<
      typeof issues.$inferSelect,
      "visibility" | "assigneeAgentId" | "assigneeUserId"
    > | null;
  }>,
  actor: { agentId?: string | null; userId?: string | null; responsibleUserId?: string | null },
  postCommitPublications?: ActivityPublication[],
) {
  const candidates: Array<{
    issueId: string;
    subjectType: "agent" | "user";
    subjectId: string;
    lockKey: string;
  }> = [];
  const seenLockKeys = new Set<string>();
  for (const { issue, previous } of entries) {
    if (issue.visibility !== "private") continue;
    const subject = issue.assigneeAgentId
      ? { subjectType: "agent" as const, subjectId: issue.assigneeAgentId }
      : issue.assigneeUserId
        ? { subjectType: "user" as const, subjectId: issue.assigneeUserId }
        : null;
    if (!subject) continue;
    if (
      previous &&
      previous.visibility === "private" &&
      previous.assigneeAgentId === issue.assigneeAgentId &&
      previous.assigneeUserId === issue.assigneeUserId
    ) {
      continue;
    }
    const lockKey = `issue-access-grant:${issue.id}:${subject.subjectType}:${subject.subjectId}`;
    if (seenLockKeys.has(lockKey)) continue;
    seenLockKeys.add(lockKey);
    candidates.push({
      issueId: issue.id,
      subjectType: subject.subjectType,
      subjectId: subject.subjectId,
      lockKey,
    });
  }
  if (candidates.length === 0) return [];

  const sortedLockKeys = candidates.map((c) => c.lockKey).sort();
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(lock_key, 0))
    from unnest(${sql.param(sortedLockKeys)}::text[]) as lock_key
  `);

  const issueIds = [...new Set(candidates.map((c) => c.issueId))];
  const existingGrants = await tx
    .select({
      issueId: issueAccessGrants.issueId,
      subjectType: issueAccessGrants.subjectType,
      subjectId: issueAccessGrants.subjectId,
    })
    .from(issueAccessGrants)
    .where(and(inUuidArray(issueAccessGrants.issueId, issueIds), isNull(issueAccessGrants.revokedAt)));
  const existingKeys = new Set(
    existingGrants.map(
      (g: { issueId: string; subjectType: string; subjectId: string }) =>
        `${g.issueId}:${g.subjectType}:${g.subjectId}`,
    ),
  );

  const missing = candidates.filter(
    (c) => !existingKeys.has(`${c.issueId}:${c.subjectType}:${c.subjectId}`),
  );
  if (missing.length === 0) return [];

  const inserted: Array<typeof issueAccessGrants.$inferSelect> = await tx
    .insert(issueAccessGrants)
    .values(
      missing.map((c) => ({
        issueId: c.issueId,
        subjectType: c.subjectType,
        subjectId: c.subjectId,
        source: "assignment" as const,
        grantedByUserId: actor.userId ?? null,
        grantedByAgentId: actor.agentId ?? null,
      })),
    )
    .returning();

  await logActivitiesBatch(
    tx as Db,
    inserted.map((grant) => ({
      companyId,
      actorType: actor.agentId ? ("agent" as const) : actor.userId ? ("user" as const) : ("system" as const),
      actorId: actor.agentId ?? actor.userId ?? "issue_service",
      agentId: actor.agentId ?? null,
      responsibleUserIdOverride: actor.responsibleUserId,
      action: "issue_access_grant.created",
      entityType: "issue_access_grant",
      entityId: grant.id,
      details: {
        issueId: grant.issueId,
        subjectType: grant.subjectType,
        subjectId: grant.subjectId,
        source: grant.source,
      },
    })),
    postCommitPublications,
  );
  return inserted;
}

async function ensurePreviousResponsibleUserAccessGrant(
  dbOrTx: any,
  issue: typeof issues.$inferSelect,
  previous: Pick<typeof issues.$inferSelect, "responsibleUserId" | "createdByUserId"> | null,
  actor: { agentId?: string | null; userId?: string | null },
) {
  if (
    issue.visibility !== "private" ||
    !previous?.responsibleUserId ||
    previous.responsibleUserId === issue.responsibleUserId ||
    issue.createdByUserId === previous.responsibleUserId
  ) {
    return null;
  }

  const grantIssueId = issue.id;
  const subjectId = previous.responsibleUserId;
  const lockKey = `issue-access-grant:${grantIssueId}:user:${subjectId}`;
  await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const active = await dbOrTx
    .select({ id: issueAccessGrants.id })
    .from(issueAccessGrants)
    .where(and(
      eq(issueAccessGrants.issueId, grantIssueId),
      eq(issueAccessGrants.subjectType, "user"),
      eq(issueAccessGrants.subjectId, subjectId),
      isNull(issueAccessGrants.revokedAt),
    ))
    .limit(1)
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (active) return null;

  const grant = await dbOrTx
    .insert(issueAccessGrants)
    .values({
      issueId: grantIssueId,
      subjectType: "user",
      subjectId,
      source: "explicit",
      grantedByUserId: actor.userId ?? null,
      grantedByAgentId: actor.agentId ?? null,
    })
    .returning()
    .then((rows: Array<typeof issueAccessGrants.$inferSelect>) => rows[0]!);
  await logActivity(dbOrTx as Db, {
    companyId: issue.companyId,
    actorType: actor.agentId ? "agent" : actor.userId ? "user" : "system",
    actorId: actor.agentId ?? actor.userId ?? "issue_service",
    agentId: actor.agentId ?? null,
    action: "issue_access_grant.created",
    entityType: "issue_access_grant",
    entityId: grant.id,
    details: {
      issueId: grant.issueId,
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      source: grant.source,
    },
  });
  return grant;
}

async function terminalExplicitBlockersByRoot(
  companyId: string,
  roots: IssueRelationIssueSummary[],
  dbOrTx: DbReader,
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const rootIds = [...new Set(roots.map((root) => root.id))];
  const terminalByRoot = new Map<string, IssueRelationIssueSummary[]>();
  if (rootIds.length === 0) return terminalByRoot;

  const nodesById = new Map<string, IssueRelationIssueSummary>();
  const edgesByIssueId = new Map<string, string[]>();
  for (const root of roots) nodesById.set(root.id, root);

  let frontier = rootIds;
  for (
    let depth = 0;
    frontier.length > 0 && depth < BLOCKER_ATTENTION_MAX_DEPTH;
    depth += 1
  ) {
    const nextFrontier = new Set<string>();
    for (const chunk of chunkList(
      [...new Set(frontier)],
      ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    )) {
      const rows = await dbOrTx
        .select({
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
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            ne(issues.status, "done"),
          ),
        );

      for (const row of rows) {
        const existingEdges = edgesByIssueId.get(row.currentIssueId) ?? [];
        if (!existingEdges.includes(row.relatedId)) {
          existingEdges.push(row.relatedId);
          edgesByIssueId.set(row.currentIssueId, existingEdges);
        }
        if (!nodesById.has(row.relatedId)) {
          nodesById.set(row.relatedId, summarizeIssueRelationRow(row));
          nextFrontier.add(row.relatedId);
        }
      }
    }

    if (nodesById.size > BLOCKER_ATTENTION_MAX_NODES) break;
    frontier = [...nextFrontier];
  }

  const collectTerminal = (
    issueId: string,
    seen: Set<string>,
  ): IssueRelationIssueSummary[] => {
    if (seen.has(issueId)) return [];
    const node = nodesById.get(issueId);
    if (!node || node.status === "done") return [];
    const nextSeen = new Set(seen);
    nextSeen.add(issueId);
    const downstreamIds = edgesByIssueId.get(issueId) ?? [];
    if (downstreamIds.length === 0) return [node];
    return downstreamIds.flatMap((downstreamId) =>
      collectTerminal(downstreamId, nextSeen),
    );
  };

  for (const rootId of rootIds) {
    const deduped = new Map<string, IssueRelationIssueSummary>();
    for (const blocker of collectTerminal(rootId, new Set())) {
      if (blocker.id !== rootId) deduped.set(blocker.id, blocker);
    }
    if (deduped.size > 0) {
      terminalByRoot.set(
        rootId,
        [...deduped.values()].sort((a, b) => a.title.localeCompare(b.title)),
      );
    }
  }

  return terminalByRoot;
}

async function listIssueBlockerAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueBlockerAttentionInputNode[],
  options?: ListBlockerAttentionOptions,
) {
  return (await readIssueBlockerAttentionBatch(dbOrTx, companyId, issueRows, options)).attention;
}

type RecursiveBlockerGraphEdgeRow = IssueBlockerAttentionQueryRow & {
  pendingFinalize: boolean;
  capped: boolean;
};

/**
 * Single-round-trip `WITH RECURSIVE` traversal of the bounded blocker graph
 * (explicit `blocks` relations + open non-hidden child tasks up to
 * `BLOCKER_ATTENTION_MAX_DEPTH`), evaluating `pendingFinalizeBlockerCondition`
 * in Postgres for `done` workspace blockers so already-finalized blockers are
 * never sent over the wire or expanded.
 *
 * Bounds both `bounded_walk` (to `remainingNodeBudget + 1`, never > 2,001 rows)
 * and `raw_edges` (to `maxEdges + 1` = 4,001 rows) BEFORE deduplication/sorting,
 * short-circuiting edge expansion and sorting to zero work whenever the walk
 * caps out. Returns `null` when capped so callers fall back to the canonical
 * depth-by-depth BFS loop with exact per-root truncation order.
 */
type BlockerGraphBindCtx = {
  companyId: string;
  rootIds: string[];
};

const BLOCKER_GRAPH_COMPANY_SENTINEL = "00000000-0000-4000-8000-000000000001";
const BLOCKER_GRAPH_ROOTS_SENTINEL = ["00000000-0000-4000-8000-000000000002"];
const MAX_BLOCKER_GRAPH_TEMPLATES = 64;
const blockerGraphTemplates = new Map<number, CompiledSqlTemplate<BlockerGraphBindCtx>>();

function buildBlockerGraphDrizzleSql(
  companyId: string,
  rootIds: string[],
  walkRowCap: number,
  maxEdges: number,
): SQL {
  return sql`
    with recursive
    admitted_roots(id) as (
      select unnest(${sql.param(rootIds)}::uuid[])
    ),
    walk(node_id, depth) as (
      select id, 0 as depth from admitted_roots
      union
      select next_edge.blocker_id, w.depth + 1
      from walk w
      cross join lateral (
        select blocker_id
        from (
          (
            select bi.id as blocker_id
            from ${issueRelations} ir
            inner join ${issues} bi
              on bi.id = ir.issue_id
              and bi.company_id = ${companyId}::uuid
            where ir.company_id = ${companyId}::uuid
              and ir.type = 'blocks'
              and ir.related_issue_id = w.node_id
              and bi.id <> w.node_id
              and bi.status <> 'done'
            limit ${sql.raw(String(walkRowCap))}
          )
          union all
          (
            select child.id as blocker_id
            from ${issues} child
            where child.company_id = ${companyId}::uuid
              and child.parent_id = w.node_id
              and child.id <> w.node_id
              and ${openChildBlockerCondition("child")}
              and not exists (
                select 1
                from ${issueRelations} ir_dup
                where ir_dup.company_id = ${companyId}::uuid
                  and ir_dup.type = 'blocks'
                  and ir_dup.related_issue_id = w.node_id
                  and ir_dup.issue_id = child.id
              )
            limit ${sql.raw(String(walkRowCap))}
          )
          union all
          (
            select bi.id as blocker_id
            from ${issueRelations} ir
            inner join ${issues} bi
              on bi.id = ir.issue_id
              and bi.company_id = ${companyId}::uuid
            where ir.company_id = ${companyId}::uuid
              and ir.type = 'blocks'
              and ir.related_issue_id = w.node_id
              and bi.id <> w.node_id
              and bi.status = 'done'
              and ${isDoneBlockerPendingFinalizeSql(companyId, sql`bi.id`, sql`bi.execution_workspace_id`)}
            limit ${sql.raw(String(walkRowCap))}
          )
        ) step_edges
        limit ${sql.raw(String(walkRowCap))}
      ) next_edge
      where w.depth < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
    ),
    bounded_walk as materialized (
      select node_id, depth
      from walk
      limit ${sql.raw(String(walkRowCap))}
    ),
    walk_status as materialized (
      select (count(*) >= ${sql.raw(String(walkRowCap))}) as capped
      from bounded_walk
    ),
    reachable_nodes as materialized (
      select distinct bw.node_id
      from bounded_walk bw
      where not (select capped from walk_status)
    ),
    expandable_nodes as materialized (
      select distinct bw.node_id
      from bounded_walk bw
      where bw.depth < ${sql.raw(String(BLOCKER_ATTENTION_MAX_DEPTH))}
        and not (select capped from walk_status)
    ),
    bounded_raw_edges as materialized (
      select *
      from (
        select
          ir.related_issue_id as "issueId",
          bi.id as "blockerIssueId",
          bi.id as "id",
          bi.company_id as "companyId",
          bi.parent_id as "parentId",
          bi.identifier as "identifier",
          bi.title as "title",
          bi.status as "status",
          bi.execution_run_id as "executionRunId",
          bi.execution_workspace_id as "executionWorkspaceId",
          bi.assignee_agent_id as "assigneeAgentId",
          bi.assignee_user_id as "assigneeUserId",
          (bi.status = 'done') as "pendingFinalize",
          0 as "edgeKind"
        from expandable_nodes en
        inner join ${issueRelations} ir
          on ir.company_id = ${companyId}::uuid
          and ir.type = 'blocks'
          and ir.related_issue_id = en.node_id
        inner join ${issues} bi
          on bi.id = ir.issue_id
          and bi.company_id = ${companyId}::uuid
        inner join reachable_nodes rn
          on rn.node_id = bi.id
        where bi.status <> 'done'
          or bi.execution_workspace_id is not null
        union all
        select
          child.parent_id as "issueId",
          child.id as "blockerIssueId",
          child.id as "id",
          child.company_id as "companyId",
          child.parent_id as "parentId",
          child.identifier as "identifier",
          child.title as "title",
          child.status as "status",
          child.execution_run_id as "executionRunId",
          child.execution_workspace_id as "executionWorkspaceId",
          child.assignee_agent_id as "assigneeAgentId",
          child.assignee_user_id as "assigneeUserId",
          false as "pendingFinalize",
          1 as "edgeKind"
        from expandable_nodes en
        inner join ${issues} child
          on child.company_id = ${companyId}::uuid
          and child.parent_id = en.node_id
          and ${openChildBlockerCondition("child")}
      ) raw_edges
      limit ${sql.raw(String(maxEdges + 1))}
    ),
    edge_status as materialized (
      select ((select capped from walk_status) or count(*) > ${sql.raw(String(maxEdges))}) as capped
      from bounded_raw_edges
    ),
    deduped_edges as (
      select distinct on ("issueId", "blockerIssueId")
        "issueId",
        "blockerIssueId",
        "id",
        "companyId",
        "parentId",
        "identifier",
        "title",
        "status",
        "executionRunId",
        "executionWorkspaceId",
        "assigneeAgentId",
        "assigneeUserId",
        "pendingFinalize",
        "edgeKind"
      from bounded_raw_edges
      where not (select capped from edge_status)
      order by "issueId", "blockerIssueId", "edgeKind" asc
    )
    (
      select
        e."issueId",
        e."blockerIssueId",
        e."id",
        e."companyId",
        e."parentId",
        e."identifier",
        e."title",
        e."status",
        e."executionRunId",
        e."executionWorkspaceId",
        e."assigneeAgentId",
        e."assigneeUserId",
        e."pendingFinalize",
        false as "capped"
      from deduped_edges e
      order by e."edgeKind" asc, case when e."status" <> 'done' then 0 else 1 end, e."blockerIssueId" asc, e."issueId" asc
    )
    union all
    (
      select
        null::uuid as "issueId",
        null::uuid as "blockerIssueId",
        null::uuid as "id",
        null::uuid as "companyId",
        null::uuid as "parentId",
        null::text as "identifier",
        null::text as "title",
        null::text as "status",
        null::uuid as "executionRunId",
        null::uuid as "executionWorkspaceId",
        null::uuid as "assigneeAgentId",
        null::text as "assigneeUserId",
        false as "pendingFinalize",
        true as "capped"
      where (select capped from edge_status)
    )
  `;
}

function getCompiledBlockerGraphTemplate(walkRowCap: number, maxEdges: number): CompiledSqlTemplate<BlockerGraphBindCtx> {
  let template = blockerGraphTemplates.get(walkRowCap);
  if (!template) {
    template = compileSqlTemplate<BlockerGraphBindCtx>(
      buildBlockerGraphDrizzleSql(BLOCKER_GRAPH_COMPANY_SENTINEL, BLOCKER_GRAPH_ROOTS_SENTINEL, walkRowCap, maxEdges),
      (param) => {
        if (param === BLOCKER_GRAPH_COMPANY_SENTINEL) return (ctx) => ctx.companyId;
        if (param === BLOCKER_GRAPH_ROOTS_SENTINEL) return (ctx) => ctx.rootIds;
        return null;
      },
    );
    if (blockerGraphTemplates.size >= MAX_BLOCKER_GRAPH_TEMPLATES) {
      const oldest = blockerGraphTemplates.keys().next().value;
      if (oldest !== undefined) blockerGraphTemplates.delete(oldest);
    }
    blockerGraphTemplates.set(walkRowCap, template);
  }
  return template;
}

async function readBlockerGraphSingleQuery(
  dbOrTx: { execute: <T>(query: ReturnType<typeof sql>) => Promise<T[]> },
  companyId: string,
  rootIds: string[],
  existingNodeIds?: ReadonlySet<string>,
): Promise<Array<IssueBlockerAttentionQueryRow & { pendingFinalize: boolean }> | null> {
  const baseNodeCount = existingNodeIds ? existingNodeIds.size : rootIds.length;
  const caps = computeBlockerGraphCaps(rootIds.length, baseNodeCount);
  if (!caps) return null;
  const { maxEdges, walkRowCap } = caps;
  const unsafeClient = getUnsafeSqlClient(dbOrTx);
  const rows = unsafeClient
    ? await executeUnsafeSql<RecursiveBlockerGraphEdgeRow>(
        unsafeClient,
        getCompiledBlockerGraphTemplate(walkRowCap, maxEdges).sql,
        getCompiledBlockerGraphTemplate(walkRowCap, maxEdges).bind({ companyId, rootIds }),
      )
    : await dbOrTx.execute<RecursiveBlockerGraphEdgeRow>(
        buildBlockerGraphDrizzleSql(companyId, rootIds, walkRowCap, maxEdges),
      );
  if (rows.some((row) => row.capped) || !validateBlockerGraphEdgesWithinCaps(rows, rootIds, existingNodeIds)) {
    return null;
  }
  return rows;
}

export async function preloadBlockerAttentionGraph(
  dbOrTx: unknown,
  companyId: string,
  roots: ReadonlyArray<Pick<IssueBlockerAttentionInputNode, "id" | "companyId" | "status">>,
): Promise<PreloadedBlockerAttentionGraph | undefined> {
  if (!dbOrTx || typeof (dbOrTx as { execute?: unknown }).execute !== "function") return undefined;
  const blockedRootIds = roots
    .filter((row) => row.companyId === companyId && row.status === "blocked")
    .map((row) => row.id);
  if (blockedRootIds.length === 0) return { status: "loaded", edges: [] };
  if (blockedRootIds.length >= BLOCKER_ATTENTION_MAX_NODES) return { status: "capped" };
  const edges = await readBlockerGraphSingleQuery(
    dbOrTx as { execute: <T>(query: ReturnType<typeof sql>) => Promise<T[]> },
    companyId,
    blockedRootIds,
  );
  return edges === null ? { status: "capped" } : { status: "loaded", edges };
}

async function readIssueBlockerAttentionBatch(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueBlockerAttentionInputNode[],
  options?: ListBlockerAttentionOptions,
) {
  const roots = issueRows.filter(
    (row) => row.companyId === companyId && row.status === "blocked",
  );
  const attentionMap = new Map<string, IssueBlockerAttention>();
  for (const row of issueRows) {
    if (row.status !== "blocked") {
      attentionMap.set(row.id, createIssueBlockerAttention());
    }
  }
  const deferredRootIds = new Set<string>(roots.slice(BLOCKER_ATTENTION_MAX_NODES).map(root => root.id));
  let edgeCount = 0, fetchedRows = 0;
  const result = () => ({ attention: attentionMap, deferredRootIds, nodeCount: nodesById.size, edgeCount, fetchedRows });
  if (roots.length === 0) return { attention: attentionMap, deferredRootIds, nodeCount: 0, edgeCount, fetchedRows };

  const nodesById = new Map<string, IssueBlockerAttentionNode>();
  const edgesByIssueId = new Map<string, IssueBlockerAttentionEdge[]>();
  // Returned rows are already bounded by the residual fetch budget. Keep their
  // positive live-work evidence even when they cannot enter the traversal graph.
  const observedNodes = new Map<string, IssueBlockerAttentionNode>();
  const observedChildrenByParent = new Map<string, Set<string>>();
  const admittedRoots = roots.slice(0, BLOCKER_ATTENTION_MAX_NODES);
  for (const root of admittedRoots) nodesById.set(root.id, { ...root });

  let graphRoots = admittedRoots;
  if (!options?.preloaded && admittedRoots.length > 0) {
    const probeById = await probeBlockedRootsFastPath(dbOrTx, companyId, admittedRoots);
    const remainingGraphRoots: IssueBlockerAttentionInputNode[] = [];
    for (const root of admittedRoots) {
      const probe = probeById.get(root.id);
      if (probe && !probe.has_blocker_edge) {
        attentionMap.set(
          root.id,
          probe.has_active_work
            ? createIssueBlockerAttention({ state: "covered", blockingTreeLive: true })
            : createIssueBlockerAttention({
                state: "needs_attention",
                reason: "attention_required",
                terminalBlockerIssueId: root.id,
              }),
        );
        continue;
      }
      remainingGraphRoots.push(root);
    }
    graphRoots = remainingGraphRoots;
    if (graphRoots.length === 0 && deferredRootIds.size === 0) {
      return result();
    }
  }

  type Traversal = { rootId: string; nodes: Set<string>; expanded: Set<string>; frontier: string[]; truncated: boolean };
  const traversals = new Map<string, Traversal>(graphRoots.map(root => [root.id, {
    rootId: root.id, nodes: new Set([root.id]), expanded: new Set<string>(), frontier: [root.id], truncated: false,
  }]));
  const expanded = new Set<string>();
  const queried = new Set<string>();
  const pendingFinalizeBlockerIssueIds = new Set<string>();
  const checkedDoneBlockerIds = new Set<string>();
  const recursiveFastEdges =
    !options?.disableRecursiveFastPath && graphRoots.length > 0
      ? options?.preloadedGraph !== undefined
        ? options.preloadedGraph.status === "loaded"
          ? options.preloadedGraph.edges
          : null
        : typeof dbOrTx.execute === "function"
          ? await readBlockerGraphSingleQuery(
              dbOrTx,
              companyId,
              graphRoots.map((root) => root.id),
              new Set(nodesById.keys()),
            )
          : null
      : null;
  if (recursiveFastEdges !== null) {
    fetchedRows = recursiveFastEdges.length;
    for (const row of recursiveFastEdges) {
      if (!row.issueId) continue;
      if (row.pendingFinalize) pendingFinalizeBlockerIssueIds.add(row.blockerIssueId);
      observedNodes.set(row.blockerIssueId, row);
      const observed = observedChildrenByParent.get(row.issueId) ?? new Set<string>();
      observed.add(row.blockerIssueId);
      observedChildrenByParent.set(row.issueId, observed);
      if (!nodesById.has(row.blockerIssueId)) {
        nodesById.set(row.blockerIssueId, {
          id: row.blockerIssueId,
          companyId: row.companyId,
          parentId: row.parentId,
          identifier: row.identifier,
          title: row.title,
          status: row.status,
          executionRunId: row.executionRunId,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
        });
      }
      const edges = edgesByIssueId.get(row.issueId) ?? [];
      if (edges.some((edge) => edge.blockerIssueId === row.blockerIssueId)) continue;
      edges.push({ issueId: row.issueId, blockerIssueId: row.blockerIssueId });
      edgesByIssueId.set(row.issueId, edges);
      edgeCount += 1;
    }
    for (let depth = 0; depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
      let anyActive = false;
      for (const traversal of traversals.values()) {
        if (traversal.truncated || traversal.frontier.length === 0) continue;
        anyActive = true;
        const nextFrontier = new Set<string>();
        for (const id of traversal.frontier) {
          traversal.expanded.add(id);
          for (const edge of edgesByIssueId.get(id) ?? []) {
            if (traversal.nodes.has(edge.blockerIssueId) || !nodesById.has(edge.blockerIssueId)) continue;
            traversal.nodes.add(edge.blockerIssueId);
            nextFrontier.add(edge.blockerIssueId);
          }
        }
        traversal.truncated = traversal.nodes.size > BLOCKER_ATTENTION_MAX_NODES;
        traversal.frontier = traversal.truncated ? [] : [...nextFrontier];
      }
      if (!anyActive) break;
    }
  } else {
  const checkPendingFinalizeRows = async (rows: IssueBlockerAttentionQueryRow[]) => {
    const uncheckedPairs = rows.flatMap((row) => {
      if (row.status !== "done" || !row.executionWorkspaceId || checkedDoneBlockerIds.has(row.blockerIssueId)) {
        return [];
      }
      checkedDoneBlockerIds.add(row.blockerIssueId);
      return [{ blockerIssueId: row.blockerIssueId, executionWorkspaceId: row.executionWorkspaceId }];
    });
    if (uncheckedPairs.length > 0) {
      const pendingFinalize = await listPendingFinalizeBlockerIssueIds(dbOrTx, companyId, uncheckedPairs);
      for (const id of pendingFinalize) pendingFinalizeBlockerIssueIds.add(id);
    }
  };
  for (let depth = 0; depth < BLOCKER_ATTENTION_MAX_DEPTH; depth += 1) {
    const active = [...traversals.values()].filter(traversal => !traversal.truncated && traversal.frontier.length > 0);
    if (active.length === 0) break;
    const unread = new Set<string>();
    for (const traversal of active) for (const id of traversal.frontier) if (!expanded.has(id)) unread.add(id);
    const frontier = [...unread];

    for (const chunk of chunkList(
      frontier,
      ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    )) {
      const remaining = Math.min(BLOCKER_ATTENTION_MAX_NODES - nodesById.size,
        BLOCKER_ATTENTION_MAX_NODES * 2 - edgeCount);
      if (remaining <= 0) break;
      const rowLimit = remaining + 1;
      const explicitFetchLimit = Math.max(rowLimit, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE);
      const explicitSelectFields = {
        issueId: issueRelations.relatedIssueId,
        blockerIssueId: issues.id,
        id: issues.id,
        companyId: issues.companyId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        executionRunId: issues.executionRunId,
        executionWorkspaceId: issues.executionWorkspaceId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      };
      const explicitBlockerRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select(explicitSelectFields)
        .from(issueRelations)
        .innerJoin(issues, eq(issues.id, issueRelations.issueId))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            sql`${issueRelations.type} = 'blocks'`,
            inArray(issueRelations.relatedIssueId, chunk),
            eq(issues.companyId, companyId),
            explicitBlockerCandidateCondition(),
          ),
        )
        .orderBy(
          sql`case when ${issues.status} <> 'done' then 0 else 1 end`,
          asc(issues.id),
          asc(issueRelations.relatedIssueId),
        )
        .limit(literalPositiveIntLimit(explicitFetchLimit));
      const selectDoneWorkspaceBlockersPage = (
        cursor: { blockerIssueId: string; issueId: string | null } | null,
        pageLimit: number,
      ): Promise<IssueBlockerAttentionQueryRow[]> =>
        dbOrTx
          .select(explicitSelectFields)
          .from(issueRelations)
          .innerJoin(issues, eq(issues.id, issueRelations.issueId))
          .where(
            and(
              eq(issueRelations.companyId, companyId),
              sql`${issueRelations.type} = 'blocks'`,
              inArray(issueRelations.relatedIssueId, chunk),
              eq(issues.companyId, companyId),
              sql`(${issues.status} = 'done' and ${issues.executionWorkspaceId} is not null)`,
              cursor?.issueId
                ? sql`(${issues.id}, ${issueRelations.relatedIssueId}) > (${cursor.blockerIssueId}::uuid, ${cursor.issueId}::uuid)`
                : undefined,
            ),
          )
          .orderBy(asc(issues.id), asc(issueRelations.relatedIssueId))
          .limit(literalPositiveIntLimit(pageLimit));
      const childRowsPromise: Promise<IssueBlockerAttentionQueryRow[]> = dbOrTx
        .select({
          issueId: issues.parentId,
          blockerIssueId: issues.id,
          id: issues.id,
          companyId: issues.companyId,
          parentId: issues.parentId,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          executionRunId: issues.executionRunId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.parentId, chunk),
            openChildBlockerCondition(),
          ),
        )
        .limit(literalPositiveIntLimit(rowLimit));
      const [explicitBlockerRows, childRows] = await Promise.all([
        explicitBlockerRowsPromise,
        childRowsPromise,
      ]);

      for (const id of chunk) queried.add(id);
      const allUnresolvedExplicitRows = explicitBlockerRows.filter((row) => row.status !== "done");
      const initialDoneWorkspaceRows = explicitBlockerRows.filter(
        (row) => row.status === "done" && Boolean(row.executionWorkspaceId),
      );
      const appendPendingFinalizeRows = async (rows: IssueBlockerAttentionQueryRow[]) => {
        for (const candidateChunk of chunkList(rows, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2)) {
          if (allUnresolvedExplicitRows.length >= rowLimit) break;
          await checkPendingFinalizeRows(candidateChunk);
          for (const row of candidateChunk) {
            if (pendingFinalizeBlockerIssueIds.has(row.blockerIssueId)) {
              allUnresolvedExplicitRows.push(row);
            }
          }
        }
      };
      const hitExplicitFetchCap = explicitBlockerRows.length >= explicitFetchLimit;
      if (allUnresolvedExplicitRows.length < rowLimit && initialDoneWorkspaceRows.length > 0) {
        await appendPendingFinalizeRows(initialDoneWorkspaceRows);
      }
      let exhaustedDonePages = !hitExplicitFetchCap;
      if (hitExplicitFetchCap && allUnresolvedExplicitRows.length < rowLimit) {
        const maxDoneRowsToScan = BLOCKER_ATTENTION_MAX_NODES * 4;
        let scannedDoneRows = initialDoneWorkspaceRows.length;
        let cursor = initialDoneWorkspaceRows.at(-1) ?? null;
        while (
          allUnresolvedExplicitRows.length < rowLimit &&
          scannedDoneRows < maxDoneRowsToScan
        ) {
          const pageLimit = Math.min(
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE / 2,
            maxDoneRowsToScan - scannedDoneRows,
          );
          const donePage = await selectDoneWorkspaceBlockersPage(cursor, pageLimit);
          scannedDoneRows += donePage.length;
          if (donePage.length > 0) {
            await appendPendingFinalizeRows(donePage);
            cursor = donePage.at(-1) ?? cursor;
          }
          if (donePage.length < pageLimit) {
            exhaustedDonePages = true;
            break;
          }
        }
      }
      const explicitComplete =
        exhaustedDonePages && allUnresolvedExplicitRows.length < rowLimit;
      const unresolvedExplicitBlockerRows = allUnresolvedExplicitRows.slice(0, rowLimit);
      fetchedRows += unresolvedExplicitBlockerRows.length + childRows.length;
      let complete = explicitComplete && childRows.length < rowLimit;
      for (const row of [...unresolvedExplicitBlockerRows, ...childRows]) {
        if (!row.issueId) continue;
        observedNodes.set(row.blockerIssueId, row);
        const observed = observedChildrenByParent.get(row.issueId) ?? new Set<string>();
        observed.add(row.blockerIssueId);
        observedChildrenByParent.set(row.issueId, observed);
        if (!nodesById.has(row.blockerIssueId)) {
          if (nodesById.size >= BLOCKER_ATTENTION_MAX_NODES) { complete = false; continue; }
          nodesById.set(row.blockerIssueId, {
            id: row.blockerIssueId, companyId: row.companyId, parentId: row.parentId, identifier: row.identifier,
            title: row.title, status: row.status, executionRunId: row.executionRunId,
            assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId,
          });
        }
        const edges = edgesByIssueId.get(row.issueId) ?? [];
        if (edges.some(edge => edge.blockerIssueId === row.blockerIssueId)) continue;
        if (edgeCount >= BLOCKER_ATTENTION_MAX_NODES * 2) { complete = false; continue; }
        edges.push({ issueId: row.issueId, blockerIssueId: row.blockerIssueId });
        edgesByIssueId.set(row.issueId, edges);
        edgeCount++;
      }
      if (complete) for (const id of chunk) expanded.add(id);

    }

    for (const traversal of active) {
      if (traversal.frontier.some(id => !expanded.has(id))) {
        for (const id of traversal.frontier) if (queried.has(id)) {
          traversal.expanded.add(id);
          for (const edge of edgesByIssueId.get(id) ?? []) if (nodesById.has(edge.blockerIssueId)) traversal.nodes.add(edge.blockerIssueId);
        }
        traversal.truncated = true;
        traversal.frontier = [];
        deferredRootIds.add(traversal.rootId);
        continue;
      }
      const nextFrontier = new Set<string>();
      for (const id of traversal.frontier) {
        traversal.expanded.add(id);
        for (const edge of edgesByIssueId.get(id) ?? []) {
          if (traversal.nodes.has(edge.blockerIssueId) || !nodesById.has(edge.blockerIssueId)) continue;
          traversal.nodes.add(edge.blockerIssueId);
          nextFrontier.add(edge.blockerIssueId);
        }
      }
      traversal.truncated = traversal.nodes.size > BLOCKER_ATTENTION_MAX_NODES;
      traversal.frontier = traversal.truncated ? [] : [...nextFrontier];
    }
  }
  }
  for (const traversal of traversals.values()) {
    if (traversal.frontier.length > 0) traversal.truncated = true;
  }

  const evidenceNodes = new Map<string, IssueBlockerAttentionNode>();
  for (const root of graphRoots) evidenceNodes.set(root.id, nodesById.get(root.id) ?? root);
  for (const [id, node] of observedNodes) evidenceNodes.set(id, node);
  const nodeIds = [...evidenceNodes.keys()];
  const activeIssueIds = new Set<string>();
  const agentIds = new Set<string>();
  const issueIdByExecutionRunId = new Map<string, string>();
  for (const node of evidenceNodes.values()) {
    if (node.executionRunId)
      issueIdByExecutionRunId.set(node.executionRunId, node.id);
  }
  for (const node of observedNodes.values()) {
    if (node.assigneeAgentId) agentIds.add(node.assigneeAgentId);
  }

  // `classifyPath` and `pathHasLiveWork` only inspect downstream blocker/child
  // nodes (`observedNodes`). When `edgeCount === 0` (`observedNodes.size === 0`),
  // roots only check `activeIssueIds`, so all wait/recovery/agent queries skip.
  const explicitWaitCandidateIds = [...observedNodes.values()]
    .filter((node) => node.status !== "done")
    .map((node) => node.id);
  const explicitWaitingIssueIds = new Set<string>();

  const preloaded = options?.preloaded;
  const nodeIdSet = new Set(nodeIds);
  const explicitWaitCandidateIdSet = new Set(explicitWaitCandidateIds);
  const preloadedCompanyActiveRuns =
    preloaded?.activeRuns !== undefined
      ? preloaded.activeRuns.filter(
          (row) =>
            row.companyId === companyId &&
            (row.status === "queued" || row.status === "running"),
        )
      : undefined;
  const preloadedLiveRunIdSet =
    preloadedCompanyActiveRuns !== undefined
      ? new Set(preloadedCompanyActiveRuns.map((row) => row.id))
      : undefined;

  const [
    activeRunRows,
    activeWakeRows,
    explicitInteractionRows,
    explicitApprovalRows,
    recoveryRows,
    recoveryActionRows,
    agentRows,
  ] = await Promise.all([
    preloadedCompanyActiveRuns !== undefined
      ? Promise.resolve(
          preloadedCompanyActiveRuns
            .filter((row) => issueIdByExecutionRunId.has(row.id))
            .map((row) => ({ id: row.id })),
        )
      : (async () => {
          const out: Array<{ id: string }> = [];
          for (const chunk of chunkList(
            [...issueIdByExecutionRunId.keys()],
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({ id: heartbeatRuns.id })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, companyId),
                    activeBlockerRunStatusCondition(),
                    inArray(heartbeatRuns.id, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.activeWakes !== undefined && preloadedLiveRunIdSet !== undefined
      ? Promise.resolve(
          preloaded.activeWakes.flatMap((row) => {
            if (row.companyId !== companyId) return [];
            if (row.status !== "queued" && row.status !== "deferred_issue_execution") return [];
            if (row.runId !== null && !preloadedLiveRunIdSet.has(row.runId)) return [];
            const payloadIssueId = row.payloadIssueId ?? null;
            if (!payloadIssueId || !nodeIdSet.has(payloadIssueId)) return [];
            return [{ issueId: payloadIssueId }];
          }),
        )
      : (async () => {
          const out: IssueBlockerAttentionActivePathRow[] = [];
          for (const chunk of chunkList(nodeIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
            out.push(
              ...(await dbOrTx
                .select({
                  issueId: sql<
                    string | null
                  >`${agentWakeupRequests.payload} ->> 'issueId'`,
                })
                .from(agentWakeupRequests)
                .leftJoin(
                  heartbeatRuns,
                  and(
                    eq(heartbeatRuns.id, agentWakeupRequests.runId),
                    eq(heartbeatRuns.companyId, companyId),
                  ),
                )
                .where(
                  and(
                    eq(agentWakeupRequests.companyId, companyId),
                    blockerAttentionActiveWakeStatusCondition(),
                    or(
                      sql`${agentWakeupRequests.runId} is null`,
                      activeBlockerRunStatusCondition(),
                    ),
                    inArray(
                      sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`,
                      chunk,
                    ),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.pendingInteractions !== undefined
      ? Promise.resolve(
          preloaded.pendingInteractions
            .filter(
              (row) =>
                row.companyId === companyId &&
                row.status === "pending" &&
                explicitWaitCandidateIdSet.has(row.issueId),
            )
            .map((row) => ({
              issueId: row.issueId,
              continuationPolicy: row.continuationPolicy ?? "wake_assignee",
            })),
        )
      : (async () => {
          const out: Array<{ issueId: string; continuationPolicy: string }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({
                  issueId: issueThreadInteractions.issueId,
                  continuationPolicy: issueThreadInteractions.continuationPolicy,
                })
                .from(issueThreadInteractions)
                .where(
                  and(
                    eq(issueThreadInteractions.companyId, companyId),
                    sql`${issueThreadInteractions.status} = 'pending'`,
                    inArray(issueThreadInteractions.issueId, chunk),
                    reviewCoverageInteractionCondition(),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.pendingOrRevisionApprovals !== undefined
      ? Promise.resolve(
          preloaded.pendingOrRevisionApprovals
            .filter(
              (row) =>
                row.companyId === companyId &&
                (row.status === "pending" || row.status === "revision_requested") &&
                explicitWaitCandidateIdSet.has(row.issueId),
            )
            .map((row) => ({ issueId: row.issueId })),
        )
      : (async () => {
          const out: Array<{ issueId: string }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({ issueId: issueApprovals.issueId })
                .from(issueApprovals)
                .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
                .where(
                  and(
                    eq(issueApprovals.companyId, companyId),
                    sql`${approvals.status} in ('pending', 'revision_requested')`,
                    inArray(issueApprovals.issueId, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    // Recovery rows are intentionally company-wide: a liveness escalation for
    // the same leaf blocker represents an active waiting path even when that
    // blocker is reached through another blocked graph. Keep all partial-index
    // predicates as SQL literals so `force_generic_plan` uses
    // `issues_active_liveness_recovery_incident_uq` instead of scanning closed rows.
    explicitWaitCandidateIds.length === 0
      ? Promise.resolve([] as Array<{ id: string; originId: string | null }>)
      : preloaded?.livenessEscalationIssues !== undefined
        ? Promise.resolve(
            preloaded.livenessEscalationIssues
              .filter(
                (row) =>
                  row.companyId === companyId &&
                  row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation &&
                  row.originId !== null &&
                  row.status !== "done" &&
                  row.status !== "cancelled",
              )
              .map((row) => ({ id: row.id, originId: row.originId })),
          )
        : (dbOrTx
            .select({ id: issues.id, originId: issues.originId })
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                sql`${issues.originKind} = 'harness_liveness_escalation'`,
                isNotNull(issues.originId),
                visibleIssueCondition(),
                sql`${issues.status} not in ('done', 'cancelled')`,
              ),
            ) as Promise<Array<{ id: string; originId: string | null }>>),
    preloaded?.activeRecoveryActions !== undefined
      ? Promise.resolve(
          preloaded.activeRecoveryActions.filter(
            (row) =>
              row.companyId === companyId &&
              (row.status === "active" || row.status === "escalated") &&
              explicitWaitCandidateIdSet.has(row.sourceIssueId),
          ),
        )
      : (async () => {
          const out: Array<{
            id: string;
            sourceIssueId: string;
            status: string;
            ownerType: string;
            ownerAgentId: string | null;
            ownerUserId: string | null;
          }> = [];
          for (const chunk of chunkList(
            explicitWaitCandidateIds,
            ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
          )) {
            out.push(
              ...(await dbOrTx
                .select({
                  id: issueRecoveryActions.id,
                  sourceIssueId: issueRecoveryActions.sourceIssueId,
                  status: issueRecoveryActions.status,
                  ownerType: issueRecoveryActions.ownerType,
                  ownerAgentId: issueRecoveryActions.ownerAgentId,
                  ownerUserId: issueRecoveryActions.ownerUserId,
                })
                .from(issueRecoveryActions)
                .where(
                  and(
                    eq(issueRecoveryActions.companyId, companyId),
                    sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
                    inArray(issueRecoveryActions.sourceIssueId, chunk),
                  ),
                )),
            );
          }
          return out;
        })(),
    preloaded?.agents !== undefined
      ? Promise.resolve(
          preloaded.agents.filter(
            (row) => row.companyId === companyId && agentIds.has(row.id),
          ),
        )
      : (async () => {
          const out: IssueBlockerAttentionAgentRow[] = [];
          for (const chunk of chunkList([...agentIds], ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE)) {
            out.push(
              ...(await dbOrTx
                .select({ id: agents.id, companyId: agents.companyId, status: agents.status })
                .from(agents)
                .where(and(eq(agents.companyId, companyId), inArray(agents.id, chunk)))),
            );
          }
          return out;
        })(),
  ]);

  for (const row of activeRunRows) {
    const issueId = issueIdByExecutionRunId.get(row.id);
    if (issueId) activeIssueIds.add(issueId);
  }
  for (const row of activeWakeRows) {
    if (row.issueId) activeIssueIds.add(row.issueId);
  }
  for (const row of explicitInteractionRows) {
    const interactionHost = evidenceNodes.get(row.issueId);
    const policyCanWake =
      row.continuationPolicy === "wake_assignee" ||
      row.continuationPolicy === "wake_assignee_on_accept";
    if (
      policyCanWake &&
      interactionHost?.assigneeAgentId &&
      interactionHost.status !== "done" &&
      interactionHost.status !== "cancelled"
    ) {
      explicitWaitingIssueIds.add(row.issueId);
    }
  }
  for (const row of explicitApprovalRows) explicitWaitingIssueIds.add(row.issueId);
  for (const row of recoveryRows) {
    const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
    if (!parsed || parsed.companyId !== companyId) continue;
    explicitWaitingIssueIds.add(row.id);
    explicitWaitingIssueIds.add(parsed.issueId);
    explicitWaitingIssueIds.add(parsed.leafIssueId);
  }

  if (recoveryActionRows.length > 0) {
    const agentOwnedRecoveryActionIds = recoveryActionRows
      .filter(
        (row) =>
          !(row.status === "escalated" && row.ownerType === "board") &&
          !row.ownerUserId &&
          Boolean(row.ownerAgentId),
      )
      .map((row) => row.id);
    const liveRecoveryActionIds = new Set<string>();
    if (agentOwnedRecoveryActionIds.length > 0) {
      if (preloadedCompanyActiveRuns !== undefined && preloaded?.activeWakes !== undefined) {
        const agentOwnedSet = new Set(agentOwnedRecoveryActionIds);
        for (const runRow of preloadedCompanyActiveRuns) {
          if (runRow.recoveryActionId && agentOwnedSet.has(runRow.recoveryActionId)) {
            liveRecoveryActionIds.add(runRow.recoveryActionId);
          }
        }
        for (const wakeRow of preloaded.activeWakes) {
          if (
            wakeRow.companyId === companyId &&
            (wakeRow.status === "queued" || wakeRow.status === "deferred_issue_execution") &&
            wakeRow.recoveryActionId &&
            agentOwnedSet.has(wakeRow.recoveryActionId)
          ) {
            liveRecoveryActionIds.add(wakeRow.recoveryActionId);
          }
        }
      } else {
        for (const chunk of chunkList(
          agentOwnedRecoveryActionIds,
          ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
        )) {
          const [runRows, wakeRows] = await Promise.all([
            dbOrTx
              .select({
                recoveryActionId: sql<
                  string | null
                >`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, companyId),
                  sql`${heartbeatRuns.status} in ('queued', 'running')`,
                  inArray(
                    sql<string>`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`,
                    chunk,
                  ),
                ),
              ),
            dbOrTx
              .select({
                recoveryActionId: sql<
                  string | null
                >`${agentWakeupRequests.payload} ->> 'recoveryActionId'`,
              })
              .from(agentWakeupRequests)
              .where(
                and(
                  eq(agentWakeupRequests.companyId, companyId),
                  blockerAttentionActiveWakeStatusCondition(),
                  sql`(${agentWakeupRequests.payload} ->> 'recoveryActionId') IS NOT NULL`,
                  inArray(
                    sql<string>`${agentWakeupRequests.payload} ->> 'recoveryActionId'`,
                    chunk,
                  ),
                ),
              ),
          ]);
          for (const row of [...runRows, ...wakeRows]) {
            if (row.recoveryActionId)
              liveRecoveryActionIds.add(row.recoveryActionId);
          }
        }
      }
    }
    for (const row of recoveryActionRows) {
      const healthy =
        (row.status === "escalated" && row.ownerType === "board") ||
        Boolean(row.ownerUserId) ||
        (Boolean(row.ownerAgentId) && liveRecoveryActionIds.has(row.id));
      if (healthy) explicitWaitingIssueIds.add(row.sourceIssueId);
    }
  }

  const agentsById = new Map(agentRows.map((agent) => [agent.id, agent]));

  type PathClassification = {
    covered: boolean;
    stalled: boolean;
    sampleBlockerIdentifier: string | null;
    sampleStalledBlockerIdentifier: string | null;
    terminalBlockerIssueId?: string | null;
  };
  const classifyPath = (
    nodeId: string,
    seen: Set<string>,
    truncated: boolean,
  ): PathClassification => {
    const sample = blockerSampleIdentifier(nodesById.get(nodeId));
    if (truncated || seen.has(nodeId)) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: sample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    const node = nodesById.get(nodeId);
    if (!node || node.companyId !== companyId) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeId,
        sampleStalledBlockerIdentifier: null,
      };
    }
    const nodeSample = blockerSampleIdentifier(node);
    if (
      node.status === "done" &&
      !pendingFinalizeBlockerIssueIds.has(node.id)
    ) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (explicitWaitingIssueIds.has(node.id)) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.assigneeUserId && node.status !== "cancelled") {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.status === "in_review") {
      const hasWaitingPath =
        activeIssueIds.has(node.id) || Boolean(node.assigneeUserId);
      if (hasWaitingPath) {
        return {
          covered: true,
          stalled: false,
          sampleBlockerIdentifier: nodeSample,
          sampleStalledBlockerIdentifier: null,
        };
      }
      return {
        covered: false,
        stalled: true,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: nodeSample,
        terminalBlockerIssueId: node.id,
      };
    }
    if (activeIssueIds.has(node.id)) {
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }
    if (node.status === "cancelled") {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
        terminalBlockerIssueId: node.id,
      };
    }
    if (node.status === "backlog" && node.assigneeAgentId) {
      return {
        covered: false,
        stalled: false,
        sampleBlockerIdentifier: nodeSample,
        sampleStalledBlockerIdentifier: null,
        terminalBlockerIssueId: node.id,
      };
    }

    const downstream = (edgesByIssueId.get(node.id) ?? []).filter((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      return (
        blocker?.status !== "done" ||
        pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      );
    });
    if (downstream.length > 0) {
      const nextSeen = new Set(seen);
      nextSeen.add(nodeId);
      const classified = downstream.map((edge) =>
        classifyPath(edge.blockerIssueId, nextSeen, truncated),
      );
      const stalledChild = classified.find(
        (result) => result.stalled || result.sampleStalledBlockerIdentifier,
      );
      const sampleStalled =
        stalledChild?.sampleStalledBlockerIdentifier ?? null;
      const hardAttention =
        classified.find(
          (result) =>
            !result.covered && !result.stalled && result.terminalBlockerIssueId,
        ) ?? classified.find((result) => !result.covered && !result.stalled);
      if (hardAttention) {
        return {
          covered: false,
          stalled: false,
          sampleBlockerIdentifier: hardAttention.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
          terminalBlockerIssueId: hardAttention.terminalBlockerIssueId ?? null,
        };
      }
      const stalledEntry = classified.find((result) => result.stalled);
      if (stalledEntry) {
        return {
          covered: false,
          stalled: true,
          sampleBlockerIdentifier: stalledEntry.sampleBlockerIdentifier,
          sampleStalledBlockerIdentifier: sampleStalled,
          terminalBlockerIssueId: stalledEntry.terminalBlockerIssueId ?? null,
        };
      }
      return {
        covered: true,
        stalled: false,
        sampleBlockerIdentifier:
          classified[0]?.sampleBlockerIdentifier ?? nodeSample,
        sampleStalledBlockerIdentifier: null,
      };
    }

    if (node.assigneeAgentId) {
      const assignee = agentsById.get(node.assigneeAgentId);
      if (
        !assignee ||
        assignee.companyId !== companyId ||
        !BLOCKER_ATTENTION_INVOKABLE_AGENT_STATUSES.has(assignee.status)
      ) {
        return {
          covered: false,
          stalled: false,
          sampleBlockerIdentifier: nodeSample,
          sampleStalledBlockerIdentifier: null,
          terminalBlockerIssueId: node.id,
        };
      }
    }

    return {
      covered: false,
      stalled: false,
      sampleBlockerIdentifier: nodeSample,
      sampleStalledBlockerIdentifier: null,
      terminalBlockerIssueId: node.id,
    };
  };

  const nodeHasLiveWork = (node: IssueBlockerAttentionNode) =>
    node.status === "in_progress" || activeIssueIds.has(node.id) ||
    explicitWaitingIssueIds.has(node.id) || Boolean(node.assigneeUserId);
  const observedChildHasLiveWork = (parentId: string) =>
    [...observedChildrenByParent.get(parentId) ?? []].some(id => {
      const node = observedNodes.get(id);
      return node?.companyId === companyId && nodeHasLiveWork(node);
    });
  const pathHasLiveWork = (nodeId: string, seen: Set<string>, traversal: Traversal): boolean => {
    if (seen.has(nodeId) || !traversal.nodes.has(nodeId)) return false;
    const node = nodesById.get(nodeId);
    if (!node || node.companyId !== companyId) return false;
    if (nodeHasLiveWork(node)) return true;

    if (!traversal.expanded.has(nodeId)) return false;
    if (observedChildHasLiveWork(nodeId)) return true;
    const nextSeen = new Set(seen);
    nextSeen.add(nodeId);
    return (edgesByIssueId.get(node.id) ?? []).some((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      if (
        blocker?.status === "done" &&
        !pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      )
        return false;
      return pathHasLiveWork(edge.blockerIssueId, nextSeen, traversal);
    });
  };

  const issueIdForSample = (sample: string | null | undefined) => {
    if (!sample) return null;
    for (const node of nodesById.values()) {
      if (node.id === sample || node.identifier === sample) return node.id;
    }
    return null;
  };

  for (const root of roots) {
    if (attentionMap.has(root.id)) continue;
    const traversal = traversals.get(root.id)!;
    const topLevelEdges = (edgesByIssueId.get(root.id) ?? []).filter((edge) => {
      const blocker = nodesById.get(edge.blockerIssueId);
      return (
        blocker?.status !== "done" ||
        pendingFinalizeBlockerIssueIds.has(edge.blockerIssueId)
      );
    });
    if (topLevelEdges.length === 0) {
      if (activeIssueIds.has(root.id)) {
        attentionMap.set(
          root.id,
          createIssueBlockerAttention({ state: "covered", blockingTreeLive: true }),
        );
        continue;
      }
      attentionMap.set(
        root.id,
        createIssueBlockerAttention({
          state: "needs_attention",
          reason: "attention_required",
          terminalBlockerIssueId: root.id,
        }),
      );
      continue;
    }

    const classified = topLevelEdges.map((edge) => ({
      edge,
      result: classifyPath(edge.blockerIssueId, new Set([root.id]), traversal.truncated),
    }));
    const coveredBlockerCount = classified.filter(
      (entry) => entry.result.covered,
    ).length;
    const stalledBlockerCount = classified.filter(
      (entry) => entry.result.stalled,
    ).length;
    const attentionBlockerCount =
      classified.length - coveredBlockerCount - stalledBlockerCount;
    const hardAttentionEntry =
      classified.find(
        (entry) =>
          !entry.result.covered &&
          !entry.result.stalled &&
          entry.result.terminalBlockerIssueId,
      ) ??
      classified.find(
        (entry) => !entry.result.covered && !entry.result.stalled,
      );
    const stalledEntry =
      classified.find(
        (entry) => entry.result.stalled && entry.result.terminalBlockerIssueId,
      ) ?? classified.find((entry) => entry.result.stalled);
    const sampleEntry =
      hardAttentionEntry ?? stalledEntry ?? classified[0] ?? null;
    const sampleNode = sampleEntry
      ? nodesById.get(sampleEntry.edge.blockerIssueId)
      : null;
    const sampleStalledFromChain = classified
      .map((entry) => entry.result.sampleStalledBlockerIdentifier)
      .find((value) => value);
    const sampledTerminalIdentifier = sampleEntry?.result.stalled
      ? (sampleEntry.result.sampleStalledBlockerIdentifier ??
        sampleEntry.result.sampleBlockerIdentifier)
      : (sampleEntry?.result.sampleBlockerIdentifier ??
        blockerSampleIdentifier(sampleNode));
    const terminalBlockerIssueId =
      sampleEntry?.result.terminalBlockerIssueId ??
      issueIdForSample(sampledTerminalIdentifier);
    const terminalBlockerNode = terminalBlockerIssueId
      ? (nodesById.get(terminalBlockerIssueId) ?? null)
      : null;

    let state: IssueBlockerAttention["state"];
    let reason: IssueBlockerAttention["reason"];
    if (attentionBlockerCount > 0) {
      state = "needs_attention";
      reason = "attention_required";
    } else if (stalledBlockerCount > 0) {
      state = "stalled";
      reason = "stalled_review";
    } else {
      state = "covered";
      reason = topLevelEdges.every(
        (edge) => nodesById.get(edge.blockerIssueId)?.parentId === root.id,
      )
        ? "active_child"
        : "active_dependency";
    }

    attentionMap.set(
      root.id,
      createIssueBlockerAttention({
        state,
        reason,
        unresolvedBlockerCount: topLevelEdges.length,
        coveredBlockerCount,
        stalledBlockerCount,
        attentionBlockerCount,
        pendingFinalizeBlockerIssueIds: topLevelEdges
          .map((edge) => edge.blockerIssueId)
          .filter((blockerIssueId) =>
            pendingFinalizeBlockerIssueIds.has(blockerIssueId),
          ),
        sampleBlockerIdentifier:
          sampleEntry?.result.sampleBlockerIdentifier ??
          blockerSampleIdentifier(sampleNode),
        sampleStalledBlockerIdentifier:
          stalledEntry?.result.sampleStalledBlockerIdentifier ??
          sampleStalledFromChain ??
          null,
        blockingTreeLive: observedChildHasLiveWork(root.id) || topLevelEdges.some((edge) =>
          pathHasLiveWork(edge.blockerIssueId, new Set([root.id]), traversal),
        ),
        directBlockerIssueId: sampleEntry?.edge.blockerIssueId ?? null,
        terminalBlockerIssueId,
        terminalBlocker: terminalBlockerNode
          ? {
              id: terminalBlockerNode.id,
              identifier: terminalBlockerNode.identifier,
              title: terminalBlockerNode.title,
            }
          : null,
      }),
    );
  }

  return result();
}

const issueListSelect = {
  externalConversationState: externalConversationStateSql(),
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationProjectId: issues.conversationProjectId,
  conversationState: issues.conversationState,
  conversationSessionGeneration: issues.conversationSessionGeneration,
  conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
  id: issues.id,
  companyId: issues.companyId,
  projectId: issues.projectId,
  channelId: issues.channelId,
  projectWorkspaceId: issues.projectWorkspaceId,
  goalId: issues.goalId,
  parentId: issues.parentId,
  visibility: issues.visibility,
  privacyRootIssueId: issues.privacyRootIssueId,
  privacyParentIssueId: issues.privacyParentIssueId,
  title: issues.title,
  titleNeedsGeneration: issues.titleNeedsGeneration,
  description: sql<string | null>`
    CASE
      WHEN ${issues.description} IS NULL THEN NULL
      ELSE encode(
        substring(
          convert_to(${issues.description}, current_setting('server_encoding'))
          FROM 1 FOR ${ISSUE_LIST_DESCRIPTION_MAX_BYTES}
        ),
        'base64'
      )
    END
  `,
  descriptionTruncated: sql<boolean>`
    CASE
      WHEN ${issues.description} IS NULL THEN false
      ELSE length(${issues.description}) > ${ISSUE_LIST_DESCRIPTION_MAX_CHARS}
    END
  `,
  status: issues.status,
  scope: issues.scope,
  displayStatus: issueDisplayStatusSql(),
  statusVersion: issues.statusVersion,
  lastStatusDecisionId: issues.lastStatusDecisionId,
  workMode: issues.workMode,
  harnessKind: issues.harnessKind,
  priority: issues.priority,
  reviewPolicy: issues.reviewPolicy,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  checkoutRunId: issues.checkoutRunId,
  executionRunId: issues.executionRunId,
  executionAgentNameKey: issues.executionAgentNameKey,
  executionLockedAt: issues.executionLockedAt,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  createdByProfile: issues.createdByProfile,
  responsibleUserId: issues.responsibleUserId,
  kvLabels: issues.kvLabels,
  schemaBlocks: issues.schemaBlocks,
  resultSchemaRef: issues.resultSchemaRef,
  claimEpoch: issues.claimEpoch,
  claimHolderAgentId: issues.claimHolderAgentId,
  claimHolderUserId: issues.claimHolderUserId,
  claimHolderProfile: issues.claimHolderProfile,
  claimLeasedAt: issues.claimLeasedAt,
  claimLeaseExpiresAt: issues.claimLeaseExpiresAt,
  claimAttemptCount: issues.claimAttemptCount,
  issueNumber: issues.issueNumber,
  identifier: issues.identifier,
  originKind: issues.originKind,
  originId: issues.originId,
  originRunId: issues.originRunId,
  originIssueId: issues.originIssueId,
  originIdentityContextId: issues.originIdentityContextId,
  continuationIdentityContextId: issues.continuationIdentityContextId,
  originFingerprint: issues.originFingerprint,
  requestDepth: issues.requestDepth,
  billingCode: issues.billingCode,
  assigneeAdapterOverrides: issues.assigneeAdapterOverrides,
  executionPolicy: sql<null>`null`,
  executionState: sql<null>`null`,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
  monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  monitorNotes: issues.monitorNotes,
  monitorScheduledBy: issues.monitorScheduledBy,
  executionWorkspaceId: issues.executionWorkspaceId,
  executionWorkspacePreference: issues.executionWorkspacePreference,
  executionWorkspaceSettings: sql<null>`null`,
  workspaceSelection: sql<null>`null`,
  workspacePendingSelection: sql<null>`null`,
  workspaceBindingRevision: issues.workspaceBindingRevision,
  sourceTrust: issues.sourceTrust,
  unblockDescriptor: issues.unblockDescriptor,
  blockedTransitionAt: issues.blockedTransitionAt,
  blockedOwnerNotifiedAt: issues.blockedOwnerNotifiedAt,
  startedAt: issues.startedAt,
  completedAt: issues.completedAt,
  cancelledAt: issues.cancelledAt,
  hiddenAt: issues.hiddenAt,
  createdAt: issues.createdAt,
  updatedAt: issues.updatedAt,
};

function withActiveRuns(
  issueRows: IssueWithLabels[],
  runMap: Map<string, IssueActiveRunRow>,
): IssueWithLabelsAndRun[] {
  return issueRows.map((row) => ({
    ...row,
    activeRun: row.executionRunId
      ? (runMap.get(row.executionRunId) ?? null)
      : null,
  }));
}

const nativeSearchTaskSelect = {
  id: issueListSelect.id,
  companyId: issueListSelect.companyId,
  identifier: issueListSelect.identifier,
  title: issueListSelect.title,
  titleNeedsGeneration: issueListSelect.titleNeedsGeneration,
  description: issueListSelect.description,
  status: issueListSelect.status,
  statusVersion: issueListSelect.statusVersion,
  priority: issueListSelect.priority,
  workMode: issueListSelect.workMode,
  assigneeAgentId: issueListSelect.assigneeAgentId,
  assigneeUserId: issueListSelect.assigneeUserId,
  executionRunId: issueListSelect.executionRunId,
  monitorNextCheckAt: issueListSelect.monitorNextCheckAt,
  monitorLastTriggeredAt: issueListSelect.monitorLastTriggeredAt,
  monitorAttemptCount: issueListSelect.monitorAttemptCount,
  monitorNotes: issueListSelect.monitorNotes,
  monitorScheduledBy: issueListSelect.monitorScheduledBy,
  executionPolicy: issueListSelect.executionPolicy,
  executionState: issueListSelect.executionState,
  parentId: issueListSelect.parentId,
  projectId: issueListSelect.projectId,
  goalId: issueListSelect.goalId,
  channelId: issueListSelect.channelId,
  kvLabels: issueListSelect.kvLabels,
  resultSchemaRef: issueListSelect.resultSchemaRef,
  schemaBlocks: issueListSelect.schemaBlocks,
};

async function userCommentStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: string[],
  options?: { alreadyTouched?: boolean },
): Promise<IssueUserCommentStats[]> {
  return readUserCommentStatsForIssues(
    dbOrTx,
    companyId,
    userId,
    issueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    (facts, unreadOptions) => unreadForUserCondition(companyId, userId, facts, unreadOptions),
    options,
  );
}

async function lastActivityStatsForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<IssueLastActivityStat[]> {
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return [];
  const byIssueId = new Map<string, IssueLastActivityStat>();
  await mapWithConcurrency(
    chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE),
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async (issueIdChunk) => {
      const result = await dbOrTx.execute(sql<{
        issueId: string;
        latestCommentAt: Date | string | null;
        latestLogAt: Date | string | null;
      }>`
        SELECT
          target.issue_id::text AS "issueId",
          lc.created_at AS "latestCommentAt",
          ll.created_at AS "latestLogAt"
        FROM unnest(${sql.param(issueIdChunk)}::uuid[]) AS target(issue_id)
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = target.issue_id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE ${activityLog.companyId} = ${companyId}
            AND ${activityLog.entityType} = 'issue'
            AND ${activityLog.entityId} = target.issue_id::text
            AND NOT ${automaticReadRecoveryCleanupCondition()}
            AND ${activityLog.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      `);
      const rows = (Array.isArray(result)
        ? result
        : Array.from(result as Iterable<unknown>)) as Array<{
        issueId: string;
        latestCommentAt: Date | string | null;
        latestLogAt: Date | string | null;
      }>;
      for (const row of rows) {
        const latestCommentAt = parseSqlTimestamp(row.latestCommentAt);
        const latestLogAt = parseSqlTimestamp(row.latestLogAt);
        if (latestCommentAt !== null || latestLogAt !== null) {
          byIssueId.set(row.issueId, {
            issueId: row.issueId,
            latestCommentAt,
            latestLogAt,
          });
        }
      }
    },
  );
  return [...byIssueId.values()];
}

async function blockedByMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const map = new Map<string, IssueRelationIssueSummary[]>();
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return map;

  for (const issueId of uniqueIssueIds) {
    map.set(issueId, []);
  }

  for (const issueIdChunk of chunkList(
    uniqueIssueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx
      .select({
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
          issueIdChunk.length === 1
            ? eq(issueRelations.relatedIssueId, issueIdChunk[0]!)
            : sql`${issueRelations.relatedIssueId} = any(${sql.param(issueIdChunk)}::uuid[])`,
        ),
      );

    for (const row of rows) {
      const blockedBy = map.get(row.currentIssueId);
      if (!blockedBy) continue;
      blockedBy.push({
        id: row.relatedId,
        identifier: row.identifier,
        title: row.title,
        status: row.status as IssueRelationIssueSummary["status"],
        displayStatus: row.displayStatus,
        priority: row.priority as IssueRelationIssueSummary["priority"],
        assigneeAgentId: row.assigneeAgentId,
        assigneeUserId: row.assigneeUserId,
      });
    }
  }

  for (const blockedBy of map.values()) {
    blockedBy.sort((a, b) => a.title.localeCompare(b.title));
  }

  return map;
}

const BLOCKED_INBOX_TERMINAL_STATUSES = ["done", "cancelled"] as const;
const BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS = [
  "harness_liveness_escalation",
  "stranded_issue_recovery",
] as const;

type BlockedInboxIssueRow = IssueListInputRow & {
  labels?: IssueLabelRow[];
  labelIds?: string[];
};
type BlockedInboxInteractionRow = {
  id: string;
  issueId: string;
  kind: string;
  continuationPolicy?: string;
  createdAt: Date;
};
type BlockedInboxApprovalRow = {
  approvalId: string;
  issueId: string;
  status?: string;
  createdAt: Date;
};

function issueRef(
  row:
    | Pick<
        IssueRow,
        | "id"
        | "identifier"
        | "title"
        | "status"
        | "priority"
        | "assigneeAgentId"
        | "assigneeUserId"
      >
    | null
    | undefined,
): IssueBlockedInboxIssueRef | null {
  if (!row) return null;
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueBlockedInboxIssueRef["status"],
    priority: row.priority as IssueBlockedInboxIssueRef["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
  };
}

function hasPlanDocumentCondition(
  companyId: string,
  hasPlanDocument: boolean,
): SQL {
  const existsPlanDocument = sql<boolean>`
    EXISTS (
      SELECT 1
      FROM ${issueDocuments}
      WHERE ${issueDocuments.companyId} = ${companyId}
        AND ${issueDocuments.issueId} = ${issues.id}
        AND ${issueDocuments.key} = 'plan'
    )
  `;
  return hasPlanDocument
    ? existsPlanDocument
    : sql<boolean>`NOT ${existsPlanDocument}`;
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function attentionBase(input: {
  state: IssueBlockedInboxAttention["state"];
  reason: IssueBlockedInboxAttention["reason"];
  severity: IssueBlockedInboxAttention["severity"];
  stoppedSinceAt: Date | string | null | undefined;
  owner: IssueBlockedInboxAttention["owner"];
  action: IssueBlockedInboxAttention["action"];
  sourceIssue: IssueBlockedInboxIssueRef | null;
  leafIssue?: IssueBlockedInboxIssueRef | null;
  recoveryIssue?: IssueBlockedInboxIssueRef | null;
  approvalId?: string | null;
  interactionId?: string | null;
  sampleIssueIdentifier?: string | null;
  externalDetailsRedacted?: boolean;
}): IssueBlockedInboxAttention {
  return {
    kind: "blocked",
    state: input.state,
    reason: input.reason,
    severity: input.severity,
    stoppedSinceAt: isoDate(input.stoppedSinceAt),
    owner: input.owner,
    action: input.action,
    sourceIssue: input.sourceIssue,
    leafIssue: input.leafIssue ?? null,
    recoveryIssue: input.recoveryIssue ?? null,
    approvalId: input.approvalId ?? null,
    interactionId: input.interactionId ?? null,
    sampleIssueIdentifier:
      input.sampleIssueIdentifier ??
      input.leafIssue?.identifier ??
      input.recoveryIssue?.identifier ??
      input.sourceIssue?.identifier ??
      null,
    redaction: {
      externalDetailsRedacted: input.externalDetailsRedacted ?? false,
      secretFieldsOmitted: true,
    },
  };
}

function externalWaitFromDescription(
  description: string | null,
): { owner: string; action: string } | null {
  if (!description) return null;
  const owner = description
    .match(/^\s*external owner\s*:\s*(.+)$/im)?.[1]
    ?.trim();
  const action = description
    .match(/^\s*external action\s*:\s*(.+)$/im)?.[1]
    ?.trim();
  if (!owner || !action) return null;
  return {
    owner: owner.slice(0, 120),
    action: action.slice(0, 240),
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactExternalWaitDescription(
  description: string | null | undefined,
  external: { owner: string; action: string } | null,
) {
  if (!description) return null;
  let redacted = description
    .split(/\r?\n/)
    .filter((line) => !/^\s*external\s+(?:owner|action)\s*:/i.test(line))
    .join("\n");

  for (const value of [external?.owner, external?.action]) {
    if (!value) continue;
    redacted = redacted.replace(
      new RegExp(escapeRegExp(value), "gi"),
      "[redacted external wait detail]",
    );
  }

  redacted = redacted.replace(/\n{3,}/g, "\n\n").trim();
  return redacted.length > 0 ? redacted : null;
}

function blockedInboxResponseDescription(
  attention: IssueBlockedInboxAttention,
  row: Pick<BlockedInboxCandidateIssueRow, "description">,
) {
  if (!attention.redaction.externalDetailsRedacted) return row.description;
  return redactExternalWaitDescription(
    row.description,
    externalWaitFromDescription(row.description),
  );
}

function blockedInboxSearchText(
  attention: IssueBlockedInboxAttention,
  row: Pick<BlockedInboxCandidateIssueRow, "identifier" | "title" | "description">,
) {
  return [
    row.identifier,
    row.title,
    blockedInboxResponseDescription(attention, row),
    attention.sourceIssue?.identifier,
    attention.sourceIssue?.title,
    attention.leafIssue?.identifier,
    attention.leafIssue?.title,
    attention.recoveryIssue?.identifier,
    attention.recoveryIssue?.title,
    attention.action.label,
    attention.action.detail,
  ]
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .join(" ")
    .toLowerCase();
}

function blockedInboxSeverityRank(
  severity: IssueBlockedInboxAttention["severity"],
) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
  }
}

function issuePriorityRank(priority: string) {
  switch (priority) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

function compareBlockedInboxRows(
  left: Pick<BlockedInboxCandidateIssueRow, "id" | "priority" | "updatedAt"> & {
    blockedInboxAttention: IssueBlockedInboxAttention;
    lastActivityAt?: Date | null;
  },
  right: Pick<BlockedInboxCandidateIssueRow, "id" | "priority" | "updatedAt"> & {
    blockedInboxAttention: IssueBlockedInboxAttention;
    lastActivityAt?: Date | null;
  },
) {
  const leftAttention = left.blockedInboxAttention;
  const rightAttention = right.blockedInboxAttention;
  const severity =
    blockedInboxSeverityRank(leftAttention.severity) -
    blockedInboxSeverityRank(rightAttention.severity);
  if (severity !== 0) return severity;

  const leftStopped = leftAttention.stoppedSinceAt
    ? new Date(leftAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  const rightStopped = rightAttention.stoppedSinceAt
    ? new Date(rightAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  if (leftStopped !== rightStopped) return leftStopped - rightStopped;

  const priority =
    issuePriorityRank(left.priority) - issuePriorityRank(right.priority);
  if (priority !== 0) return priority;

  const leftActivity = left.lastActivityAt
    ? new Date(left.lastActivityAt).getTime()
    : new Date(left.updatedAt).getTime();
  const rightActivity = right.lastActivityAt
    ? new Date(right.lastActivityAt).getTime()
    : new Date(right.updatedAt).getTime();
  if (leftActivity !== rightActivity) return rightActivity - leftActivity;

  return right.id.localeCompare(left.id);
}

/**
 * The in-review issues whose external response waits can change a finding
 * for the given rows. The caller reads only the rows' findings, and the
 * liveness classifier reads a wait only for a row, or for a blocker that it
 * reaches from a row through blocker relations. This returns every in-review
 * issue in that blocker closure, which includes all of those issues.
 */
export function blockedInboxReviewWaitIssueIds(
  rowIssueIds: readonly string[],
  graphIssues: ReadonlyArray<{ id: string; status: string }>,
  graphRelations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>,
): string[] {
  const statusById = new Map(graphIssues.map((issue) => [issue.id, issue.status]));
  const blockersByBlockedId = new Map<string, string[]>();
  for (const relation of graphRelations) {
    const blockers = blockersByBlockedId.get(relation.blockedIssueId) ?? [];
    blockers.push(relation.blockerIssueId);
    blockersByBlockedId.set(relation.blockedIssueId, blockers);
  }
  const reached = new Set<string>();
  const pending = [...rowIssueIds];
  while (pending.length > 0) {
    const issueId = pending.pop()!;
    if (reached.has(issueId)) continue;
    reached.add(issueId);
    for (const blockerId of blockersByBlockedId.get(issueId) ?? []) {
      if (!reached.has(blockerId)) pending.push(blockerId);
    }
  }
  return [...reached].filter((issueId) => statusById.get(issueId) === "in_review");
}

type BlockedInboxGraphIssueRow = Pick<
  IssueRow,
  keyof typeof blockedInboxGraphIssueSelection
>;

export const BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE = Math.max(
  1,
  Math.floor(BLOCKER_ATTENTION_MAX_NODES / 4),
);

export async function resolveBlockedInboxBlockerAttention<TRow extends { id: string }>(
  remainingBlockedRows: readonly TRow[],
  readBatch: (
    rows: TRow[],
  ) => Promise<{
    attention: Map<string, IssueBlockerAttention>;
    deferredRootIds: Set<string>;
  }>,
): Promise<Map<string, IssueBlockerAttention>> {
  if (remainingBlockedRows.length === 0) return new Map();
  const blockerAttention = new Map<string, IssueBlockerAttention>();
  for (const chunk of chunkList(
    [...remainingBlockedRows],
    BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE,
  )) {
    const batch = await readBatch(chunk);
    for (const [issueId, state] of batch.attention) {
      if (!batch.deferredRootIds.has(issueId)) {
        blockerAttention.set(issueId, state);
      }
    }
    if (batch.deferredRootIds.size > 0) {
      for (const row of chunk) {
        if (!batch.deferredRootIds.has(row.id)) continue;
        const single = await readBatch([row]);
        const singleState = single.attention.get(row.id);
        if (singleState) blockerAttention.set(row.id, singleState);
      }
    }
  }
  return blockerAttention;
}

type BlockedInboxResolvedAttentionFacts = {
  attentionByIssueId: Map<string, IssueBlockedInboxAttention>;
  precomputedBlockerAttention: Map<string, IssueBlockerAttention>;
  hasBlockerGraphEdge: (issueId: string) => boolean;
  getPreloadedBlockerFacts: (requestedRootIds?: readonly string[]) => Promise<{
    preloaded: PreloadedBlockerAttentionFacts;
    liveBlockerRunIdSet: Set<string>;
    activeBlockerWakeIssueIds: Set<string>;
    buildPreloadedBlockerGraph: (
      roots: ReadonlyArray<Pick<IssueBlockerAttentionInputNode, "id" | "companyId" | "status">>,
    ) => PreloadedBlockerAttentionGraph;
  }>;
};

async function listIssueBlockedInboxAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: BlockedInboxCandidateIssueRow[],
  readExternalReviewWaits: ExternalReviewWaitReader = createExternalReviewWaitReader(dbOrTx, companyId),
  timeCountPhase: <T>(phase: "liveness" | "blocker_attention", read: () => Promise<T>) => Promise<T> = (_phase, read) => read(),
  options?: {
    deferCoveredExternalWaitDescriptions?: boolean;
    deferAllExternalWaitDescriptions?: boolean;
  },
): Promise<Map<string, IssueBlockedInboxAttention>> {
  const resolved = await listIssueBlockedInboxAttentionWithFacts(
    dbOrTx,
    companyId,
    issueRows,
    readExternalReviewWaits,
    timeCountPhase,
    options,
  );
  return resolved.attentionByIssueId;
}

async function listIssueBlockedInboxAttentionWithFacts(
  dbOrTx: any,
  companyId: string,
  issueRows: BlockedInboxCandidateIssueRow[],
  readExternalReviewWaits: ExternalReviewWaitReader = createExternalReviewWaitReader(dbOrTx, companyId),
  timeCountPhase: <T>(phase: "liveness" | "blocker_attention", read: () => Promise<T>) => Promise<T> = (_phase, read) => read(),
  options?: {
    deferCoveredExternalWaitDescriptions?: boolean;
    deferAllExternalWaitDescriptions?: boolean;
  },
): Promise<BlockedInboxResolvedAttentionFacts> {
  const rowIssueIds = [...new Set(issueRows.map((row) => row.id))];
  const result = new Map<string, IssueBlockedInboxAttention>();
  const precomputedBlockerAttention = new Map<string, IssueBlockerAttention>();
  if (rowIssueIds.length === 0) {
    return {
      attentionByIssueId: result,
      precomputedBlockerAttention,
      hasBlockerGraphEdge: () => false,
      getPreloadedBlockerFacts: async () => ({
        preloaded: {
          activeRuns: [],
          activeWakes: [],
          pendingInteractions: [],
          pendingOrRevisionApprovals: [],
          livenessEscalationIssues: [],
          activeRecoveryActions: [],
          agents: [],
        },
        liveBlockerRunIdSet: new Set<string>(),
        activeBlockerWakeIssueIds: new Set<string>(),
        buildPreloadedBlockerGraph: () => ({ status: "loaded" as const, edges: [] }),
      }),
    };
  }

  const {
    graphIssues,
    issuesById,
    graphRelations,
    companyAgents,
    livenessFacts,
    externalResponseWaits,
    activeRunRows,
    wakeRows,
    scheduledRetryRows,
    interactionRows,
    approvalRows,
    handoffMap,
  } = await timeCountPhase("liveness", async () => {
    const [graphIssueRows, graphRelationRows, companyAgentRows] =
      await Promise.all([
        dbOrTx
          .select(blockedInboxGraphIssueSelection)
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              ne(issues.status, "done"),
            ),
          ),
        dbOrTx
          .select({
            companyId: issueRelations.companyId,
            blockerIssueId: issueRelations.issueId,
            blockedIssueId: issueRelations.relatedIssueId,
          })
          .from(issueRelations)
          .where(
            and(
              eq(issueRelations.companyId, companyId),
              eq(issueRelations.type, "blocks"),
            ),
          ),
        dbOrTx
          .select({
            id: agents.id,
            companyId: agents.companyId,
            name: agents.name,
            role: agents.role,
            title: agents.title,
            status: agents.status,
            reportsTo: agents.reportsTo,
          })
          .from(agents)
          .where(eq(agents.companyId, companyId)),
      ]);

    const loadedGraphIssues: BlockedInboxGraphIssueRow[] = graphIssueRows;
    const loadedGraphRelations = graphRelationRows as Array<{
      companyId: string;
      blockerIssueId: string;
      blockedIssueId: string;
    }>;
    const loadedCompanyAgents = companyAgentRows as Array<{
      id: string;
      companyId: string;
      name: string;
      role: string;
      title: string | null;
      status: string;
      reportsTo: string | null;
    }>;
    const loadedIssuesById = new Map<string, BlockedInboxGraphIssueRow>(
      loadedGraphIssues.map((issue) => [issue.id, issue]),
    );
    const candidateBlockedRootIds = issueRows
      .filter((row) => row.companyId === companyId && row.status === "blocked")
      .map((row) => row.id);
    const missingExplicitBlockerIds = collectReachableMissingExplicitBlockerIds({
      rootIds: candidateBlockedRootIds,
      knownIssuesById: loadedIssuesById,
      relations: loadedGraphRelations,
    });
    const candidateWakeIdSet = new Set<string>(loadedGraphIssues.map((issue) => issue.id));
    for (const id of missingExplicitBlockerIds) {
      candidateWakeIdSet.add(id);
    }
    const sortedCandidateWakeIssueIds = [...candidateWakeIdSet].sort();

    const [loadedFacts, loadedExternalWaits] = await Promise.all([
      loadBlockedInboxCompanyLivenessFacts(
        dbOrTx,
        companyId,
        sortedCandidateWakeIssueIds,
        rowIssueIds,
        {
          missingExplicitBlockerIds,
        },
      ),
      readExternalReviewWaits(
        blockedInboxReviewWaitIssueIds(rowIssueIds, loadedGraphIssues, loadedGraphRelations),
      ),
    ]);

    return {
      graphIssues: loadedGraphIssues,
      issuesById: loadedIssuesById,
      graphRelations: loadedGraphRelations,
      companyAgents: loadedCompanyAgents,
      livenessFacts: loadedFacts,
      externalResponseWaits: loadedExternalWaits,
      activeRunRows: loadedFacts.activeRunRows.filter(
        (row) => row.issueId !== null && loadedIssuesById.has(row.issueId),
      ),
      wakeRows: loadedFacts.wakeRows.filter(
        (row) => row.issueId !== null && loadedIssuesById.has(row.issueId),
      ),
      scheduledRetryRows: loadedFacts.scheduledRetryRows.filter(
        (row) => row.issueId !== null && loadedIssuesById.has(row.issueId),
      ),
      interactionRows: loadedFacts.interactionRows.filter((row) =>
        loadedIssuesById.has(row.issueId),
      ),
      approvalRows: loadedFacts.approvalRows.filter((row) =>
        loadedIssuesById.has(row.issueId),
      ),
      handoffMap: loadedFacts.handoffMap,
    };
  });

  const pendingInteractions = (
    interactionRows as BlockedInboxInteractionRow[]
  ).map((row) => ({
    companyId,
    issueId: row.issueId,
    status: "pending",
  }));
  const pendingApprovals = (approvalRows as BlockedInboxApprovalRow[]).map(
    (row) => ({
      companyId,
      issueId: row.issueId,
      status: "pending",
    }),
  );

  const openRecoveryIssues = graphIssues
    .filter((issue) =>
      BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(
        issue.originKind as (typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS)[number],
      ),
    )
    .filter(
      (issue) =>
        !BLOCKED_INBOX_TERMINAL_STATUSES.includes(
          issue.status as (typeof BLOCKED_INBOX_TERMINAL_STATUSES)[number],
        ),
    )
    .flatMap((issue) => {
      const entries = [{ companyId, issueId: issue.id, status: issue.status }];
      if (issue.originKind === "harness_liveness_escalation") {
        const parsed = parseIssueGraphLivenessIncidentKey(issue.originId);
        if (parsed?.companyId === companyId) {
          entries.push({
            companyId,
            issueId: parsed.issueId,
            status: issue.status,
          });
          entries.push({
            companyId,
            issueId: parsed.leafIssueId,
            status: issue.status,
          });
        }
      } else if (
        issue.originKind === "stranded_issue_recovery" &&
        issue.originId
      ) {
        entries.push({
          companyId,
          issueId: issue.originId,
          status: issue.status,
        });
      }
      return entries;
    });

  const findings = classifyIssueGraphLiveness({
    externalResponseWaits,
    issues: graphIssues.map((issue) => ({
      id: issue.id,
      companyId: issue.companyId,
      identifier: issue.identifier,
      title: issue.title,
      status: issue.status,
      projectId: issue.projectId,
      goalId: issue.goalId,
      parentId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      createdByAgentId: issue.createdByAgentId,
      createdByUserId: issue.createdByUserId,
      conversationAgentId: issue.conversationAgentId,
      conversationUserId: issue.conversationUserId,
      conversationState: issue.conversationState,
      executionPolicy: issue.executionPolicy,
      executionState: issue.executionState,
      monitorNextCheckAt: issue.monitorNextCheckAt,
      monitorAttemptCount: issue.monitorAttemptCount,
    })),
    relations: graphRelations,
    agents: companyAgents,
    activeRuns: (
      activeRunRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>
    ).flatMap((row) =>
      row.issueId
        ? [
            {
              companyId: row.companyId,
              issueId: row.issueId,
              agentId: row.agentId,
              status: row.status,
            },
          ]
        : [],
    ),
    queuedWakeRequests: [
      ...(wakeRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>),
      ...(scheduledRetryRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>),
    ].flatMap((row) =>
      row.issueId
        ? [
            {
              companyId: row.companyId,
              issueId: row.issueId,
              agentId: row.agentId,
              status: row.status,
            },
          ]
        : [],
    ),
    pendingInteractions,
    pendingApprovals,
    openRecoveryIssues,
    now: new Date(),
  });
  const findingByIssueId = new Map<string, IssueLivenessFinding>();
  for (const finding of findings) {
    if (!findingByIssueId.has(finding.issueId))
      findingByIssueId.set(finding.issueId, finding);
  }

  const interactionByIssueId = new Map<string, BlockedInboxInteractionRow>();
  for (const row of interactionRows as BlockedInboxInteractionRow[]) {
    if (!interactionByIssueId.has(row.issueId))
      interactionByIssueId.set(row.issueId, row);
  }
  const approvalByIssueId = new Map<string, BlockedInboxApprovalRow>();
  for (const row of approvalRows as BlockedInboxApprovalRow[]) {
    if (!approvalByIssueId.has(row.issueId))
      approvalByIssueId.set(row.issueId, row);
  }
  const liveHandoffRunIssueIds = new Set(
    [
      ...(activeRunRows as Array<{ issueId: string | null }>),
      ...(scheduledRetryRows as Array<{ issueId: string | null }>),
    ].flatMap((row) => (row.issueId ? [row.issueId] : [])),
  );
  const liveHandoffWakeIssueIds = new Set(
    (wakeRows as Array<{ issueId: string | null }>).flatMap((row) =>
      row.issueId ? [row.issueId] : [],
    ),
  );

  const remainingBlockedRows: BlockedInboxCandidateIssueRow[] = [];

  for (const row of issueRows) {
    if (
      row.companyId !== companyId ||
      BLOCKED_INBOX_TERMINAL_STATUSES.includes(
        row.status as (typeof BLOCKED_INBOX_TERMINAL_STATUSES)[number],
      ) ||
      row.hiddenAt
    ) {
      continue;
    }
    const source = issueRef(row);
    const handoff = handoffMap.get(row.id);
    const hasLiveHandoffContinuation = Boolean(
      (handoff?.state === "required" || handoff?.state === "escalated") &&
      (liveHandoffRunIssueIds.has(row.id) ||
        liveHandoffWakeIssueIds.has(row.id)),
    );
    if (
      handoff &&
      !hasLiveHandoffContinuation &&
      (handoff.required || handoff.state === "escalated")
    ) {
      result.set(
        row.id,
        attentionBase({
          state: "missing_disposition",
          reason: "missing_successful_run_disposition",
          severity: "high",
          stoppedSinceAt: handoff.createdAt ?? row.updatedAt,
          owner: {
            type: row.assigneeAgentId
              ? "agent"
              : row.assigneeUserId
                ? "user"
                : "unknown",
            agentId: row.assigneeAgentId,
            userId: row.assigneeUserId,
            label: null,
          },
          action: {
            label: "Choose disposition",
            detail:
              "Choose exactly one final disposition: done, cancelled, review/input, blocked with owner, delegated follow-up, or queued continuation.",
          },
          sourceIssue: source,
        }),
      );
      continue;
    }

    if (
      BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(
        row.originKind as (typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS)[number],
      )
    ) {
      let sourceIssue: IssueBlockedInboxIssueRef | null = null;
      let leafIssue: IssueBlockedInboxIssueRef | null = null;
      if (row.originKind === "harness_liveness_escalation") {
        const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
        if (parsed?.companyId === companyId) {
          sourceIssue = issueRef(issuesById.get(parsed.issueId));
          leafIssue = issueRef(issuesById.get(parsed.leafIssueId));
        }
      } else if (row.originKind === "stranded_issue_recovery" && row.originId) {
        sourceIssue = issueRef(issuesById.get(row.originId));
      }
      result.set(
        row.id,
        attentionBase({
          state: "recovery_open",
          reason: "open_recovery_issue",
          severity: "high",
          stoppedSinceAt: row.createdAt,
          owner: {
            type: row.assigneeAgentId
              ? "agent"
              : row.assigneeUserId
                ? "user"
                : "unknown",
            agentId: row.assigneeAgentId,
            userId: row.assigneeUserId,
            label: null,
          },
          action: {
            label: "Resolve recovery",
            detail:
              "Restore a live path for the source work or record why this recovery issue is a false positive.",
          },
          sourceIssue: sourceIssue ?? source,
          leafIssue,
          recoveryIssue: source,
        }),
      );
      continue;
    }

    const interaction = interactionByIssueId.get(row.id);
    if (interaction) {
      const isUserQuestion =
        interaction.kind === "ask_user_questions" &&
        Boolean(row.assigneeUserId);
      result.set(
        row.id,
        attentionBase({
          state: "awaiting_decision",
          reason: isUserQuestion
            ? "pending_user_decision"
            : "pending_board_decision",
          severity: "medium",
          stoppedSinceAt: interaction.createdAt,
          owner: isUserQuestion
            ? {
                type: "user",
                agentId: null,
                userId: row.assigneeUserId,
                label: null,
              }
            : { type: "board", agentId: null, userId: null, label: "User input" },
          action: {
            label: isUserQuestion ? "Answer question" : "Answer confirmation",
            detail:
              "Respond to the pending issue-thread interaction so the assignee has a live next action.",
          },
          sourceIssue: source,
          interactionId: interaction.id,
        }),
      );
      continue;
    }

    const approval = approvalByIssueId.get(row.id);
    if (approval) {
      result.set(
        row.id,
        attentionBase({
          state: "awaiting_decision",
          reason: "pending_board_decision",
          severity: "medium",
          stoppedSinceAt: approval.createdAt,
          owner: { type: "board", agentId: null, userId: null, label: "User input" },
          action: {
            label: "Decide approval",
            detail:
              "Approve, reject, or request revision on the linked approval.",
          },
          sourceIssue: source,
          approvalId: approval.approvalId,
        }),
      );
      continue;
    }

    const finding = findingByIssueId.get(row.id);
    if (finding) {
      const leaf =
        finding.dependencyPath.length > 1
          ? issuesById.get(
              finding.dependencyPath[finding.dependencyPath.length - 1]!
                .issueId,
            )
          : issuesById.get(finding.recoveryIssueId);
      const ownerAgentId =
        finding.state === "blocked_by_unassigned_issue"
          ? null
          : (finding.recommendedOwnerAgentId ??
            row.assigneeAgentId ??
            leaf?.assigneeAgentId ??
            null);
      result.set(
        row.id,
        attentionBase({
          state: "needs_attention",
          reason: finding.state as IssueBlockedInboxAttention["reason"],
          severity:
            finding.state === "blocked_by_assigned_backlog_issue" ||
            finding.state === "in_review_without_action_path"
              ? "high"
              : finding.severity === "critical"
                ? "critical"
                : "high",
          stoppedSinceAt: leaf?.updatedAt ?? row.updatedAt,
          owner: {
            type: ownerAgentId
              ? "agent"
              : leaf?.assigneeUserId
                ? "user"
                : "unknown",
            agentId: ownerAgentId,
            userId: leaf?.assigneeUserId ?? null,
            label: null,
          },
          action: {
            label: (() => {
              switch (finding.state) {
                case "blocked_by_unassigned_issue":
                  return "Assign blocker";
                case "blocked_by_assigned_backlog_issue":
                  return "Resume parked blocker";
                case "blocked_by_uninvokable_assignee":
                  return "Assign active owner";
                case "blocked_by_cancelled_issue":
                  return "Replace blocker";
                case "invalid_review_participant":
                  return "Repair review participant";
                case "in_review_without_action_path":
                  return "Choose review path";
              }
            })(),
            detail: finding.recommendedAction,
          },
          sourceIssue: source,
          leafIssue: issueRef(leaf),
          recoveryIssue: issueRef(issuesById.get(finding.recoveryIssueId)),
          sampleIssueIdentifier: leaf?.identifier ?? finding.identifier,
        }),
      );
      continue;
    }

    const hasMonitor = Boolean(
      row.monitorNextCheckAt && row.monitorNextCheckAt.getTime() > Date.now(),
    );
    const external =
      row.status === "blocked" && !hasMonitor
        ? externalWaitFromDescription(row.description)
        : null;
    if (external) {
      result.set(
        row.id,
        attentionBase({
          state: "external_wait",
          reason: "external_owner_action",
          severity: "medium",
          stoppedSinceAt: row.updatedAt,
          owner: { type: "external", agentId: null, userId: null, label: null },
          action: {
            label: "External owner action",
            detail: null,
          },
          sourceIssue: source,
          externalDetailsRedacted: true,
        }),
      );
      continue;
    }

    if (row.status === "blocked") {
      remainingBlockedRows.push(row);
    }
  }

  const blockedIdsWithRelationEdge = new Set(
    graphRelations.map((relation) => relation.blockedIssueId),
  );
  const parentIdsWithOpenChild = new Set<string>();
  for (const issue of graphIssues) {
    if (issue.parentId && issue.status !== "cancelled") {
      parentIdsWithOpenChild.add(issue.parentId);
    }
  }
  for (const child of livenessFacts.openHarnessChildrenRows) {
    if (child.parentId) parentIdsWithOpenChild.add(child.parentId);
  }
  const hasBlockerGraphEdge = (issueId: string) =>
    blockedIdsWithRelationEdge.has(issueId) || parentIdsWithOpenChild.has(issueId);

  const baseLiveBlockerRunIdSet = new Set(
    livenessFacts.activeRunRows.map((row) => row.id),
  );
  const baseActiveBlockerWakeIssueIds = new Set<string>();
  for (const row of livenessFacts.wakeRows) {
    if (row.companyId !== companyId) continue;
    if (row.status !== "queued" && row.status !== "deferred_issue_execution") continue;
    if (row.runId !== null && !baseLiveBlockerRunIdSet.has(row.runId)) continue;
    if (row.payloadIssueId) baseActiveBlockerWakeIssueIds.add(row.payloadIssueId);
  }

  const queriedWakeCandidateIds = new Set<string>(issuesById.keys());
  for (const row of livenessFacts.extraExplicitBlockerCandidateRows) {
    queriedWakeCandidateIds.add(row.id);
  }
  const accumulatedWakeById = new Map(
    livenessFacts.wakeRows.map((row) => [row.id, row]),
  );
  const extraCandidateById = new Map<string, BlockerAttentionGraphNode>(
    livenessFacts.extraExplicitBlockerCandidateRows.map((row) => [row.id, row]),
  );
  const checkedDoneWorkspaceBlockerIds = new Set<string>();
  const pendingFinalizeDoneIds = new Set<string>();

  const getPreloadedBlockerFacts = async (requestedRootIds: readonly string[] = []) => {
    // Synchronously compute both harness-child wake targets and any missing explicit
    // blockers newly reachable through open harness children so both DB reads start
    // together inside a single `Promise.all` (zero floating unawaited promises) and
    // newly discovered explicit blockers have their active wakes loaded too.
    let newlyReachableMissingIds: string[] = [];
    if (requestedRootIds.length > 0 && livenessFacts.openHarnessChildrenRows.length > 0) {
      const knownAndExtraById = new Map<string, { id: string; parentId: string | null; status: string }>();
      for (const [id, issue] of issuesById) knownAndExtraById.set(id, issue);
      for (const [id, extra] of extraCandidateById) knownAndExtraById.set(id, extra);
      newlyReachableMissingIds = collectReachableMissingExplicitBlockerIds({
        rootIds: requestedRootIds,
        knownIssuesById: knownAndExtraById,
        additionalOpenChildren: livenessFacts.openHarnessChildrenRows,
        relations: graphRelations,
      });
    }

    const additionalWakeIds = [
      ...new Set(
        [
          ...livenessFacts.openHarnessChildrenRows.map((row) => row.id),
          ...newlyReachableMissingIds,
        ].filter((id) => !queriedWakeCandidateIds.has(id)),
      ),
    ].sort();

    if (additionalWakeIds.length > 0 || newlyReachableMissingIds.length > 0) {
      const [additionalWakes, fetchedExtras] = await Promise.all([
        additionalWakeIds.length > 0
          ? loadBlockedInboxActiveWakes(dbOrTx, companyId, additionalWakeIds)
          : Promise.resolve([]),
        newlyReachableMissingIds.length > 0
          ? loadMissingExplicitBlockerCandidatesById(dbOrTx, companyId, newlyReachableMissingIds)
          : Promise.resolve([]),
      ]);
      for (const id of additionalWakeIds) queriedWakeCandidateIds.add(id);
      for (const wake of additionalWakes) accumulatedWakeById.set(wake.id, wake);
      for (const extra of fetchedExtras) extraCandidateById.set(extra.id, extra);
    }

    const reachableDonePairs = collectReachableDoneWorkspaceBlockerPairs({
      rootIds: requestedRootIds,
      graphIssues,
      openHarnessChildrenRows: livenessFacts.openHarnessChildrenRows,
      extraExplicitBlockerCandidateRows: [...extraCandidateById.values()],
      graphRelations,
    }).filter((pair) => !checkedDoneWorkspaceBlockerIds.has(pair.blockerIssueId));

    if (reachableDonePairs.length > 0) {
      const newlyPendingDoneIds = await listPendingFinalizeBlockerIssueIds(
        dbOrTx,
        companyId,
        reachableDonePairs,
      );
      for (const pair of reachableDonePairs) {
        checkedDoneWorkspaceBlockerIds.add(pair.blockerIssueId);
      }
      for (const id of newlyPendingDoneIds) {
        pendingFinalizeDoneIds.add(id);
      }
    }

    const allPreloadedWakes = [...accumulatedWakeById.values()];
    const activeBlockerWakeIssueIds = new Set(baseActiveBlockerWakeIssueIds);
    for (const row of allPreloadedWakes) {
      if (row.companyId !== companyId) continue;
      if (row.status !== "queued" && row.status !== "deferred_issue_execution") continue;
      if (row.runId !== null && !baseLiveBlockerRunIdSet.has(row.runId)) continue;
      if (row.payloadIssueId) activeBlockerWakeIssueIds.add(row.payloadIssueId);
    }

    const extraExplicitBlockerRows: BlockerAttentionResolvedNode[] = [
      ...extraCandidateById.values(),
    ].flatMap((row): BlockerAttentionResolvedNode[] => {
      if (row.status !== "done") {
        return [{ ...row, pendingFinalize: false }];
      }
      if (pendingFinalizeDoneIds.has(row.id)) {
        return [{ ...row, pendingFinalize: true }];
      }
      return [];
    });

    const preloaded: PreloadedBlockerAttentionFacts = {
      activeRuns: livenessFacts.activeRunRows,
      activeWakes: allPreloadedWakes,
      pendingInteractions: livenessFacts.interactionRows.map((row) => ({
        companyId,
        issueId: row.issueId,
        status: "pending",
        continuationPolicy: row.continuationPolicy,
      })),
      pendingOrRevisionApprovals: livenessFacts.approvalRows.map((row) => ({
        companyId,
        issueId: row.issueId,
        status: row.status,
      })),
      livenessEscalationIssues: graphIssues.filter(
        (issue) =>
          issue.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation &&
          issue.originId !== null &&
          issue.status !== "cancelled",
      ),
      activeRecoveryActions: livenessFacts.activeRecoveryActionRows,
      agents: companyAgents,
    };
    const buildPreloadedBlockerGraph = createPreloadedBlockerGraphBuilder({
      companyId,
      graphIssues,
      openHarnessChildrenRows: livenessFacts.openHarnessChildrenRows,
      extraExplicitBlockerRows,
      graphRelations,
    });
    return {
      preloaded,
      liveBlockerRunIdSet: baseLiveBlockerRunIdSet,
      activeBlockerWakeIssueIds,
      buildPreloadedBlockerGraph,
    };
  };

  if (remainingBlockedRows.length > 0) {
    await timeCountPhase("blocker_attention", async () => {
      let unresolvedBlockedRows = remainingBlockedRows;
      if (options?.deferAllExternalWaitDescriptions) {
        const nowMs = Date.now();
        const unmonitoredRows = remainingBlockedRows.filter(
          (row) => !(row.monitorNextCheckAt && row.monitorNextCheckAt.getTime() > nowMs),
        );
        if (unmonitoredRows.length > 0) {
          const unmonitoredById = new Map(unmonitoredRows.map((row) => [row.id, row]));
          const candidateExternalRows =
            await loadBlockedExternalWaitDescriptionPreviews(
              dbOrTx,
              companyId,
              [...unmonitoredById.keys()],
              ISSUE_LIST_DESCRIPTION_MAX_CHARS,
            );
          for (const candidate of candidateExternalRows) {
            if (!externalWaitFromDescription(candidate.description)) continue;
            const row = unmonitoredById.get(candidate.id);
            if (!row) continue;
            result.set(
              row.id,
              attentionBase({
                state: "external_wait",
                reason: "external_owner_action",
                severity: "medium",
                stoppedSinceAt: row.updatedAt,
                owner: { type: "external", agentId: null, userId: null, label: null },
                action: {
                  label: "External owner action",
                  detail: null,
                },
                sourceIssue: issueRef(row),
                externalDetailsRedacted: true,
              }),
            );
          }
          if (result.size > 0) {
            unresolvedBlockedRows = remainingBlockedRows.filter((row) => !result.has(row.id));
          }
        }
      }

      if (unresolvedBlockedRows.length > 0) {
        const graphEdgeBlockedRows: BlockedInboxCandidateIssueRow[] = [];
        for (const row of unresolvedBlockedRows) {
          if (!hasBlockerGraphEdge(row.id)) {
            const hasActiveWork = Boolean(
              (row.executionRunId && baseLiveBlockerRunIdSet.has(row.executionRunId)) ||
                baseActiveBlockerWakeIssueIds.has(row.id),
            );
            precomputedBlockerAttention.set(
              row.id,
              hasActiveWork
                ? createIssueBlockerAttention({ state: "covered", blockingTreeLive: true })
                : createIssueBlockerAttention({
                    state: "needs_attention",
                    reason: "attention_required",
                    terminalBlockerIssueId: row.id,
                  }),
            );
            if (!hasActiveWork) {
              result.set(
                row.id,
                attentionBase({
                  state: "needs_attention",
                  reason: "blocked_chain_stalled",
                  severity: "high",
                  stoppedSinceAt: row.updatedAt,
                  owner: { type: "unknown", agentId: null, userId: null, label: null },
                  action: {
                    label: "Inspect blocker chain",
                    detail:
                      "Inspect the stalled blocker or review leaf and make the next owner/action explicit.",
                  },
                  sourceIssue: issueRef(row),
                }),
              );
            }
            continue;
          }
          graphEdgeBlockedRows.push(row);
        }

        if (graphEdgeBlockedRows.length > 0) {
          const { preloaded, buildPreloadedBlockerGraph } = await getPreloadedBlockerFacts(
            graphEdgeBlockedRows.map((row) => row.id),
          );
          const blockerAttention = await resolveBlockedInboxBlockerAttention(
            graphEdgeBlockedRows,
            (batchRows) =>
              readIssueBlockerAttentionBatch(dbOrTx, companyId, batchRows, {
                preloaded,
                preloadedGraph: buildPreloadedBlockerGraph(batchRows),
              }),
          );
          for (const [issueId, state] of blockerAttention) {
            precomputedBlockerAttention.set(issueId, state);
          }
          for (const row of graphEdgeBlockedRows) {
            const blockerState = blockerAttention.get(row.id);
            if (
              blockerState?.state === "needs_attention" ||
              blockerState?.state === "stalled"
            ) {
              result.set(
                row.id,
                attentionBase({
                  state: "needs_attention",
                  reason: "blocked_chain_stalled",
                  severity: "high",
                  stoppedSinceAt: row.updatedAt,
                  owner: { type: "unknown", agentId: null, userId: null, label: null },
                  action: {
                    label: "Inspect blocker chain",
                    detail:
                      "Inspect the stalled blocker or review leaf and make the next owner/action explicit.",
                  },
                  sourceIssue: issueRef(row),
                  sampleIssueIdentifier:
                    blockerState.sampleStalledBlockerIdentifier ??
                    blockerState.sampleBlockerIdentifier,
                }),
              );
            }
          }
        }
      }

      if (
        options?.deferCoveredExternalWaitDescriptions &&
        !options?.deferAllExternalWaitDescriptions
      ) {
        const nowMs = Date.now();
        const coveredUnmonitoredRows = remainingBlockedRows.filter(
          (row) =>
            !result.has(row.id) &&
            !(row.monitorNextCheckAt && row.monitorNextCheckAt.getTime() > nowMs),
        );
        if (coveredUnmonitoredRows.length > 0) {
          const coveredRowById = new Map(
            coveredUnmonitoredRows.map((row) => [row.id, row]),
          );
          const candidateExternalRows =
            await loadCoveredBlockedExternalWaitDescriptions(
              dbOrTx,
              companyId,
              [...coveredRowById.keys()],
            );
          for (const candidate of candidateExternalRows) {
            if (!externalWaitFromDescription(candidate.description)) continue;
            const row = coveredRowById.get(candidate.id);
            if (!row) continue;
            result.set(
              row.id,
              attentionBase({
                state: "external_wait",
                reason: "external_owner_action",
                severity: "medium",
                stoppedSinceAt: row.updatedAt,
                owner: { type: "external", agentId: null, userId: null, label: null },
                action: {
                  label: "External owner action",
                  detail: null,
                },
                sourceIssue: issueRef(row),
                externalDetailsRedacted: true,
              }),
            );
          }
        }
      }
    });
  }

  return {
    attentionByIssueId: result,
    precomputedBlockerAttention,
    hasBlockerGraphEdge,
    getPreloadedBlockerFacts,
  };
}

function parseIssueAssigneeAgentFilter(
  assigneeAgentId: IssueFilters["assigneeAgentId"],
): string | null | undefined {
  const normalizedRaw =
    typeof assigneeAgentId === "string"
      ? assigneeAgentId.trim()
      : assigneeAgentId;
  const normalized = normalizedRaw === "" ? undefined : normalizedRaw;
  if (typeof normalized !== "string") return normalized;
  return normalized.toLowerCase() === "null" ? null : normalized;
}

function assertValidAssigneeAgentFilter(
  assigneeAgentFilter: string | null | undefined,
) {
  if (
    typeof assigneeAgentFilter === "string" &&
    !isUuidLike(assigneeAgentFilter)
  ) {
    throw unprocessable("assigneeAgentId must be a UUID or 'null'");
  }
}

function creationVisibilityCondition(companyId: string, filters?: IssueFilters) {
  if (filters?.includeAgentCreatedTasks !== false) return undefined;
  if (parseScopeFilter(filters?.scope).length > 0) return undefined;
  const boardScopeCondition = eq(issues.scope, "board");
  return filters.creationVisibilityUserId
    ? or(boardScopeCondition, touchedByUserCondition(companyId, filters.creationVisibilityUserId))!
    : boardScopeCondition;
}

function shouldOmitAmbientIdleSlackIssues(
  filters: IssueFilters | undefined,
  scopes: readonly string[],
  statuses = parseStatusFilter(filters?.status),
  assigneeAgentFilter?: string | null,
): boolean {
  if (assigneeAgentFilter === null) return false;
  if (statuses.length > 0 && !statuses.includes("in_review")) return false;
  return (
    !filters?.q?.trim() &&
    !filters?.issueIds &&
    filters?.channelIds === undefined &&
    !scopes.includes("channel") &&
    !scopes.includes("chat") &&
    !filters?.parentId &&
    !filters?.parentIds &&
    !filters?.descendantOf &&
    !filters?.touchedByUserId &&
    !filters?.unreadForUserId &&
    !filters?.inboxArchivedByUserId &&
    filters?.inboxArchive?.mode !== "archived"
  );
}

function buildIdleSlackScalarPreFilter(
  filters: IssueFilters | undefined,
  assigneeAgentFilter: string | null | undefined,
): SQL | undefined {
  const parts: SQL[] = [];
  if (assigneeAgentFilter) parts.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
  if (filters?.assigneeUserId) parts.push(eq(issues.assigneeUserId, filters.assigneeUserId));
  if (filters?.projectId) parts.push(eq(issues.projectId, filters.projectId));
  if (filters?.workspaceId) {
    parts.push(
      or(
        eq(issues.executionWorkspaceId, filters.workspaceId),
        eq(issues.projectWorkspaceId, filters.workspaceId),
      )!,
    );
  }
  if (filters?.executionWorkspaceId) {
    parts.push(eq(issues.executionWorkspaceId, filters.executionWorkspaceId));
  }
  if (filters?.originKind) parts.push(eq(issues.originKind, filters.originKind));
  if (filters?.originId) parts.push(eq(issues.originId, filters.originId));
  return parts.length > 0 ? and(...parts) : undefined;
}

function issueListVisibilityConditions(
  companyId: string,
  filters?: IssueFilters,
  options?: { deferAmbientIdleSlackFilter?: boolean },
): SQL[] {
  const { scopes, condition: scopeCondition } = surfaceScopeCondition({ ...filters, companyId });
  const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
  if (scopeCondition) conditions.push(scopeCondition);
  // Explicit child navigation includes waiting chat tasks, just like
  // readable-child counts. Ambient lists still omit idle conversations.
  if (!options?.deferAmbientIdleSlackFilter && shouldOmitAmbientIdleSlackIssues(filters, scopes)) {
    conditions.push(nonIdleSlackIssueCondition());
  }
  if (filters?.afterId) conditions.push(gt(issues.id, filters.afterId));
  if (filters?.readCondition) conditions.push(filters.readCondition);
  const creationCondition = creationVisibilityCondition(companyId, filters);
  if (creationCondition) conditions.push(creationCondition);
  const lowTrustCondition = lowTrustBoundaryIssueCondition(companyId, filters?.lowTrustBoundary);
  if (lowTrustCondition) conditions.push(lowTrustCondition);
  if (!shouldIncludePluginOperationIssues(filters)) conditions.push(nonPluginOperationIssueCondition());
  return conditions;
}

async function blockedInboxIssueConditions(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
) {
  const conditions = [
    eq(issues.companyId, companyId),
    visibleIssueCondition(),
    notInArray(issues.status, [...BLOCKED_INBOX_TERMINAL_STATUSES]),
  ];
  const { condition: scopeCondition } = surfaceScopeCondition(filters);
  if (scopeCondition) conditions.push(scopeCondition);
  if (filters?.readCondition) conditions.push(filters.readCondition);
  const creationCondition = creationVisibilityCondition(companyId, filters);
  if (creationCondition) conditions.push(creationCondition);
  const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
  const inboxArchivedByUserId =
    filters?.inboxArchivedByUserId?.trim() || undefined;
  const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
  const contextUserId =
    unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId ?? filters?.readStateForUserId;

  if (filters?.createdFromIssueId) {
    conditions.push(createdFromIssueCondition(companyId, filters.createdFromIssueId));
  }
  if (filters?.descendantOf) {
    conditions.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ${issues.id}
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.parentId} = ${filters.descendantOf}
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
  const lowTrustCondition = lowTrustBoundaryIssueCondition(
    companyId,
    filters?.lowTrustBoundary,
  );
  if (lowTrustCondition) conditions.push(lowTrustCondition);
  const displayStatuses = parseStatusFilter(filters?.displayStatus);
  if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
  const statuses = parseStatusFilter(filters?.status);
  if (statuses.length > 0) {
    conditions.push(
      statuses.length === 1
        ? eq(issues.status, statuses[0]!)
        : inArray(issues.status, statuses),
    );
  }
  const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
    filters?.assigneeAgentId,
  );
  assertValidAssigneeAgentFilter(assigneeAgentFilter);
  if (assigneeAgentFilter === null) {
    conditions.push(isNull(issues.assigneeAgentId));
  } else if (assigneeAgentFilter) {
    conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
  }
  if (filters?.participantAgentId)
    conditions.push(
      participatedByAgentCondition(companyId, filters.participantAgentId),
    );
  if (filters?.assigneeUserId)
    conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
  if (touchedByUserId)
    conditions.push(touchedByUserCondition(companyId, touchedByUserId));
  if (inboxArchivedByUserId)
    conditions.push(
      inboxVisibleForUserCondition(companyId, inboxArchivedByUserId),
    );
  if (unreadForUserId)
    conditions.push(unreadForUserCondition(companyId, unreadForUserId));
  if (filters?.projectId)
    conditions.push(eq(issues.projectId, filters.projectId));
  if (filters?.workspaceId) {
    conditions.push(
      or(
        eq(issues.executionWorkspaceId, filters.workspaceId),
        eq(issues.projectWorkspaceId, filters.workspaceId),
      )!,
    );
  }
  if (filters?.executionWorkspaceId)
    conditions.push(
      eq(issues.executionWorkspaceId, filters.executionWorkspaceId),
    );
  if (filters?.parentId) conditions.push(eq(issues.parentId, filters.parentId));
  if (filters?.originKind)
    conditions.push(eq(issues.originKind, filters.originKind));
  if (filters?.originKindPrefix)
    conditions.push(originKindPrefixCondition(filters.originKindPrefix));
  if (filters?.originId) conditions.push(eq(issues.originId, filters.originId));
  if (filters?.hasPlanDocument !== undefined) {
    conditions.push(
      hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
    );
  }
  if (!shouldIncludePluginOperationIssues(filters))
    conditions.push(nonPluginOperationIssueCondition());
  if (filters?.labelId) {
    const [targetLabel] = await dbOrTx
      .select()
      .from(labels)
      .where(
        and(eq(labels.companyId, companyId), eq(labels.id, filters.labelId)),
      );
    if (!targetLabel) {
      return { conditions: [sql<boolean>`false`], contextUserId };
    }
    const key = effectiveLabelCatalogKey(targetLabel);
    if (targetLabel.labelValue != null && targetLabel.labelValue !== "") {
      conditions.push(
        sql<boolean>`${issues.kvLabels}->>${key} = ${targetLabel.labelValue}`,
      );
    } else {
      conditions.push(
        sql<boolean>`(jsonb_exists(${issues.kvLabels}, ${key}) OR EXISTS (
          SELECT 1
          FROM ${issueLabels} il
          WHERE il.issue_id = ${issues.id}
            AND il.company_id = ${companyId}
            AND il.label_id = ${filters.labelId}
        ))`,
      );
    }
  }
  if (filters?.updatedSince) {
    const since = new Date(filters.updatedSince);
    if (Number.isFinite(since.getTime())) {
      conditions.push(gt(issues.updatedAt, since));
    }
  }
  if (filters?.updatedBefore) {
    const before = new Date(filters.updatedBefore);
    if (Number.isFinite(before.getTime())) {
      conditions.push(lt(issues.updatedAt, before));
    }
  }
  if (
    filters?.excludeRoutineExecutions &&
    !filters?.originKind &&
    !filters?.originId
  ) {
    conditions.push(ne(issues.originKind, "routine_execution"));
  }

  return { conditions, contextUserId };
}

async function blockedInboxCommentSearchIssueIds(
  dbOrTx: any,
  companyId: string,
  issueIds: readonly string[],
  rawSearchInput: string,
): Promise<Set<string>> {
  const matchedIssueIds = new Set<string>();
  if (!rawSearchInput || issueIds.length === 0) return matchedIssueIds;
  const containsPattern = `%${escapeLikePattern(rawSearchInput)}%`;
  for (const issueIdChunk of chunkList(
    [...issueIds],
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const commentRows = await dbOrTx
      .select({ issueId: issueComments.issueId })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, issueIdChunk),
          isNull(issueComments.deletedAt),
          sql<boolean>`${issueComments.body} ILIKE ${containsPattern} ESCAPE '\\'`,
        ),
      );
    for (const row of commentRows as Array<{ issueId: string }>) {
      matchedIssueIds.add(row.issueId);
    }
  }
  return matchedIssueIds;
}

function sameBlockedInboxPrimaryRank(
  left: { priority: string; blockedInboxAttention: IssueBlockedInboxAttention },
  right: { priority: string; blockedInboxAttention: IssueBlockedInboxAttention },
) {
  if (left.blockedInboxAttention.severity !== right.blockedInboxAttention.severity) {
    return false;
  }
  const leftStopped = left.blockedInboxAttention.stoppedSinceAt
    ? new Date(left.blockedInboxAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  const rightStopped = right.blockedInboxAttention.stoppedSinceAt
    ? new Date(right.blockedInboxAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  if (leftStopped !== rightStopped) return false;
  return issuePriorityRank(left.priority) === issuePriorityRank(right.priority);
}

async function listBlockedInboxIssues(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
  options?: IssueListOptions,
): Promise<
  Array<
    IssueWithLabelsAndRun & {
      blockedBy?: IssueRelationIssueSummary[];
      blockerAttention?: IssueBlockerAttention;
      reviewAttention?: IssueReviewAttention;
      blockedInboxAttention: IssueBlockedInboxAttention;
      liveDescendantCount?: number;
      lastActivityAt: Date;
      myLastTouchAt?: Date | null;
      lastExternalCommentAt?: Date | null;
      isUnreadForMe?: boolean;
    }
  >
> {
  const timePhase = options?.timePhase ?? untimedIssueListPhase;
  const rawSearchInput = filters?.q?.trim() ?? "";
  const includeFullCandidateDescription = Boolean(rawSearchInput);

  const { candidateRows, contextUserId } = await timePhase("candidates", async () => {
    const { conditions, contextUserId: resolvedUserId } = await blockedInboxIssueConditions(
      dbOrTx,
      companyId,
      filters,
    );
    const rawRows = (await dbOrTx
      .select(buildBlockedInboxCountIssueSelection(includeFullCandidateDescription))
      .from(issues)
      .where(and(...conditions))
      .orderBy(desc(issues.updatedAt), desc(issues.id))) as BlockedInboxCandidateIssueRow[];
    const rows = includeFullCandidateDescription
      ? rawRows.map((row) => ({
          ...row,
          description:
            row.description == null
              ? null
              : truncateByCodePoint(row.description, ISSUE_LIST_DESCRIPTION_MAX_CHARS),
        }))
      : rawRows;
    return { candidateRows: rows, contextUserId: resolvedUserId };
  });
  if (candidateRows.length === 0) return [];

  const readExternalReviewWaits = createExternalReviewWaitReader(dbOrTx, companyId);
  const {
    attentionByIssueId: blockedInboxAttentionByIssueId,
    precomputedBlockerAttention,
    hasBlockerGraphEdge,
    getPreloadedBlockerFacts,
  } = await timePhase("blocked_inbox_attention", () =>
    listIssueBlockedInboxAttentionWithFacts(
      dbOrTx,
      companyId,
      candidateRows,
      readExternalReviewWaits,
      undefined,
      { deferAllExternalWaitDescriptions: !includeFullCandidateDescription },
    ),
  );
  const blockedRows = candidateRows.filter((row) =>
    blockedInboxAttentionByIssueId.has(row.id),
  );
  if (blockedRows.length === 0) return [];

  let matchedRows = blockedRows;
  if (rawSearchInput) {
    const rawSearch = rawSearchInput.toLowerCase();
    const textMatchedIds = new Set<string>();
    const commentSearchCandidateIds: string[] = [];
    for (const row of blockedRows) {
      const blockedInboxAttention = blockedInboxAttentionByIssueId.get(row.id)!;
      if (blockedInboxSearchText(blockedInboxAttention, row).includes(rawSearch)) {
        textMatchedIds.add(row.id);
      } else {
        commentSearchCandidateIds.push(row.id);
      }
    }
    const commentSearchMatchIssueIds = await blockedInboxCommentSearchIssueIds(
      dbOrTx,
      companyId,
      commentSearchCandidateIds,
      rawSearchInput,
    );
    matchedRows = blockedRows.filter(
      (row) => textMatchedIds.has(row.id) || commentSearchMatchIssueIds.has(row.id),
    );
    if (matchedRows.length === 0) return [];
  }

  const offset =
    typeof filters?.offset === "number" && Number.isFinite(filters.offset)
      ? Math.max(0, Math.floor(filters.offset))
      : 0;
  const limit =
    typeof filters?.limit === "number" && Number.isFinite(filters.limit)
      ? Math.max(1, Math.floor(filters.limit))
      : undefined;

  const rankedEntries = matchedRows
    .map((row) => ({
      row,
      id: row.id,
      priority: row.priority,
      updatedAt: row.updatedAt,
      blockedInboxAttention: blockedInboxAttentionByIssueId.get(row.id)!,
      lastActivityAt: undefined as Date | undefined,
    }))
    .sort(compareBlockedInboxRows);
  if (offset >= rankedEntries.length) return [];

  const windowEnd =
    limit === undefined
      ? rankedEntries.length
      : Math.min(rankedEntries.length, offset + limit);

  const overlappingTieGroups: Array<{ start: number; end: number }> = [];
  const tieGroupIssueIds: string[] = [];
  for (let groupStart = 0; groupStart < rankedEntries.length; ) {
    let groupEnd = groupStart + 1;
    while (
      groupEnd < rankedEntries.length &&
      sameBlockedInboxPrimaryRank(rankedEntries[groupStart]!, rankedEntries[groupEnd]!)
    ) {
      groupEnd += 1;
    }
    if (groupEnd - groupStart > 1 && groupEnd > offset && groupStart < windowEnd) {
      overlappingTieGroups.push({ start: groupStart, end: groupEnd });
      for (let i = groupStart; i < groupEnd; i += 1) {
        tieGroupIssueIds.push(rankedEntries[i]!.id);
      }
    }
    groupStart = groupEnd;
  }

  const preloadedActivityIdSet = new Set<string>();
  const lastActivityByIssueId = new Map<string, IssueLastActivityStat>();
  if (tieGroupIssueIds.length > 0) {
    for (const id of tieGroupIssueIds) preloadedActivityIdSet.add(id);
    const tieActivityRows = await timePhase("last_activity", () =>
      lastActivityStatsForIssues(dbOrTx, companyId, tieGroupIssueIds),
    );
    for (const stat of tieActivityRows) {
      lastActivityByIssueId.set(stat.issueId, stat);
    }
    for (const { start, end } of overlappingTieGroups) {
      for (let i = start; i < end; i += 1) {
        const entry = rankedEntries[i]!;
        const stat = lastActivityByIssueId.get(entry.id);
        entry.lastActivityAt =
          latestIssueActivityAt(
            entry.updatedAt,
            stat?.latestCommentAt ?? null,
            stat?.latestLogAt ?? null,
          ) ?? entry.updatedAt;
      }
      const sortedGroup = rankedEntries
        .slice(start, end)
        .sort(compareBlockedInboxRows);
      for (let i = 0; i < sortedGroup.length; i += 1) {
        rankedEntries[start + i] = sortedGroup[i]!;
      }
    }
  }

  const pageEntries = rankedEntries.slice(offset, windowEnd);
  if (pageEntries.length === 0) return [];
  const pageIds = pageEntries.map((entry) => entry.id);
  options?.onPageRowRefs?.(
    pageEntries.map(({ row }) => ({ id: row.id, parentId: row.parentId })),
  );

  const isCompactProjection = filters?.listProjection !== undefined;
  const selectedFields = {
    ...issueListSelect,
    description: isCompactProjection ? sql<string | null>`NULL` : issueListSelect.description,
    descriptionTruncated: isCompactProjection ? sql<boolean>`false` : issueListSelect.descriptionTruncated,
    schemaBlocks: isCompactProjection ? sql<IssueRow["schemaBlocks"]>`'[]'::jsonb` : issueListSelect.schemaBlocks,
    resultSchemaRef: isCompactProjection ? sql<IssueRow["resultSchemaRef"]>`null` : issueListSelect.resultSchemaRef,
    assigneeAdapterOverrides: isCompactProjection ? sql<IssueRow["assigneeAdapterOverrides"]>`null` : issueListSelect.assigneeAdapterOverrides,
    originFingerprint: isCompactProjection ? sql<IssueRow["originFingerprint"]>`''` : issueListSelect.originFingerprint,
    monitorNotes: isCompactProjection ? sql<IssueRow["monitorNotes"]>`null` : issueListSelect.monitorNotes,
    unblockDescriptor: isCompactProjection ? sql<IssueRow["unblockDescriptor"]>`null` : issueListSelect.unblockDescriptor,
    displayStatus: options?.omitDisplayStatus
      ? sql<IssueDisplayStatus>`${issues.status}`
      : issueListSelect.displayStatus,
  };

  const pageOrderById = new Map(pageIds.map((id, index) => [id, index]));
  const pageRows = (
    await timePhase("query", async () =>
      dbOrTx
        .select(selectedFields)
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            sql`${issues.id} = any(${sql.param(pageIds)}::uuid[])`,
          ),
        )
        .orderBy(desc(issues.updatedAt), desc(issues.id)),
    )
  )
    .map((row: any) => ({
      ...row,
      description: decodeDatabaseTextPreview(
        row.description,
        ISSUE_LIST_DESCRIPTION_MAX_CHARS,
      ),
    }))
    .sort(
      (left: IssueListInputRow, right: IssueListInputRow) =>
        (pageOrderById.get(left.id) ?? 0) - (pageOrderById.get(right.id) ?? 0),
    ) as IssueListInputRow[];
  if (pageRows.length === 0) return [];
  options?.onPageRows?.(pageRows);

  const hydratedPageIds = pageRows.map((row) => row.id);
  const missingActivityPageIds = hydratedPageIds.filter(
    (id) => !preloadedActivityIdSet.has(id),
  );
  const chatChannelRows = pageRows
    .filter((row) => row.originKind === "chat_channel")
    .map((row) => ({ id: row.id, originId: row.originId }));
  const includeLiveDescendantSummary =
    filters?.includeLiveDescendantSummary === true;

  const [
    withLabels,
    runMap,
    statsRows,
    remainingLastActivityRows,
    blockedByMap,
    blockerAttentionByIssueId,
    reviewAttentionByIssueId,
    liveDescendantCountByIssueId,
    externalChannelProviderByIssueId,
  ] = await Promise.all([
    timePhase("labels", () => withIssueLabels(dbOrTx, pageRows, { omitWatchdog: isCompactProjection })),
    timePhase("active_runs", () => activeRunMapForIssues(dbOrTx, pageRows)),
    contextUserId
      ? timePhase("user_stats", () =>
          userCommentStatsForIssues(dbOrTx, companyId, contextUserId, hydratedPageIds),
        )
      : Promise.resolve([]),
    missingActivityPageIds.length > 0
      ? timePhase("last_activity", () =>
          lastActivityStatsForIssues(dbOrTx, companyId, missingActivityPageIds),
        )
      : Promise.resolve([]),
    timePhase("blocked_by", () => blockedByMapForIssues(dbOrTx, companyId, hydratedPageIds)),
    timePhase("blocker_attention", async () => {
      const resolvedBlockerMap = new Map<string, IssueBlockerAttention>();
      const uncachedBlockedPageRows: IssueListInputRow[] = [];
      for (const row of pageRows) {
        if (row.status !== "blocked") {
          resolvedBlockerMap.set(row.id, createIssueBlockerAttention());
          continue;
        }
        const precomputed = precomputedBlockerAttention.get(row.id);
        if (precomputed) {
          resolvedBlockerMap.set(row.id, precomputed);
          continue;
        }
        uncachedBlockedPageRows.push(row);
      }
      if (uncachedBlockedPageRows.length === 0) return resolvedBlockerMap;

      const {
        preloaded,
        liveBlockerRunIdSet,
        activeBlockerWakeIssueIds,
        buildPreloadedBlockerGraph,
      } = await getPreloadedBlockerFacts(
        uncachedBlockedPageRows
          .filter((row) => hasBlockerGraphEdge(row.id))
          .map((row) => row.id),
      );
      const graphPageRows: IssueListInputRow[] = [];
      for (const row of uncachedBlockedPageRows) {
        if (!hasBlockerGraphEdge(row.id)) {
          const hasActiveWork = Boolean(
            (row.executionRunId && liveBlockerRunIdSet.has(row.executionRunId)) ||
              activeBlockerWakeIssueIds.has(row.id),
          );
          resolvedBlockerMap.set(
            row.id,
            hasActiveWork
              ? createIssueBlockerAttention({ state: "covered", blockingTreeLive: true })
              : createIssueBlockerAttention({
                  state: "needs_attention",
                  reason: "attention_required",
                  terminalBlockerIssueId: row.id,
                }),
          );
          continue;
        }
        graphPageRows.push(row);
      }
      if (graphPageRows.length > 0) {
        const fetched = await resolveBlockedInboxBlockerAttention(
          graphPageRows,
          (batchRows) =>
            readIssueBlockerAttentionBatch(dbOrTx, companyId, batchRows, {
              preloaded,
              preloadedGraph: buildPreloadedBlockerGraph(batchRows),
            }),
        );
        for (const [issueId, state] of fetched) {
          resolvedBlockerMap.set(issueId, state);
        }
      }
      return resolvedBlockerMap;
    }),
    pageRows.some((row) => row.status === "in_review")
      ? timePhase("review_attention", () =>
          listIssueReviewAttentionMap(dbOrTx, companyId, pageRows, readExternalReviewWaits),
        )
      : Promise.resolve(new Map<string, IssueReviewAttention>()),
    includeLiveDescendantSummary
      ? timePhase("live_descendants", () =>
          liveDescendantCountMapForIssues(dbOrTx, companyId, hydratedPageIds),
        )
      : Promise.resolve(new Map<string, LiveDescendantCounts>()),
    chatChannelRows.length > 0
      ? timePhase("external_channel_providers", () =>
          externalChannelProviderMapForIssueIds(dbOrTx, companyId, chatChannelRows),
        )
      : Promise.resolve(new Map<string, ChatProvider>()),
  ]);

  const withRuns = withActiveRuns(withLabels, runMap);
  const statsByIssueId = new Map(statsRows.map((row) => [row.issueId, row]));
  for (const stat of remainingLastActivityRows) {
    lastActivityByIssueId.set(stat.issueId, stat);
  }

  return withRuns.flatMap((row) => {
    const blockedInboxAttention = blockedInboxAttentionByIssueId.get(row.id);
    if (!blockedInboxAttention) return [];

    const activity = lastActivityByIssueId.get(row.id);
    const lastActivityAt =
      latestIssueActivityAt(
        row.updatedAt,
        activity?.latestCommentAt ?? null,
        activity?.latestLogAt ?? null,
      ) ?? row.updatedAt;
    return [
      {
        ...row,
        description: blockedInboxResponseDescription(
          blockedInboxAttention,
          row,
        ),
        blockedBy: blockedByMap.get(row.id) ?? [],
        lastActivityAt,
        ...(blockerAttentionByIssueId.has(row.id)
          ? { blockerAttention: blockerAttentionByIssueId.get(row.id) }
          : {}),
        ...(externalChannelProviderByIssueId.has(row.id)
          ? { externalChannelProvider: externalChannelProviderByIssueId.get(row.id) }
          : {}),
        reviewAttention:
          reviewAttentionByIssueId.get(row.id) ?? reviewAttentionNone(),
        blockedInboxAttention,
        ...(includeLiveDescendantSummary
          ? {
              liveDescendantCount:
                liveDescendantCountByIssueId.get(row.id)?.live ?? 0,
              runningDescendantCount:
                liveDescendantCountByIssueId.get(row.id)?.running ?? 0,
            }
          : {}),
        ...(contextUserId
          ? deriveIssueUserContext(row, contextUserId, {
              isUnreadForMe: statsByIssueId.get(row.id)?.isUnreadForMe ?? false,
              myLastCommentAt:
                statsByIssueId.get(row.id)?.myLastCommentAt ?? null,
              myLastReadAt: statsByIssueId.get(row.id)?.myLastReadAt ?? null,
              lastExternalCommentAt:
                statsByIssueId.get(row.id)?.lastExternalCommentAt ?? null,
            })
          : {}),
      },
    ];
  });
}

async function countBlockedInboxIssues(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
  options?: IssueCountOptions,
): Promise<number> {
  const timePhase = options?.timePhase ?? untimedIssueCountPhase;
  const rawSearchInput = filters?.q?.trim() ?? "";
  const rows = await timePhase("candidates", async () => {
    const { conditions } = await blockedInboxIssueConditions(
      dbOrTx,
      companyId,
      filters,
    );
    return (await dbOrTx
      .select(buildBlockedInboxCountIssueSelection(Boolean(rawSearchInput)))
      .from(issues)
      .where(and(...conditions))) as BlockedInboxCandidateIssueRow[];
  });
  if (rows.length === 0) return 0;

  const blockedInboxAttentionByIssueId =
    await listIssueBlockedInboxAttentionMap(
      dbOrTx,
      companyId,
      rows,
      createExternalReviewWaitReader(dbOrTx, companyId),
      timePhase,
      { deferCoveredExternalWaitDescriptions: !rawSearchInput },
    );
  const blockedRows = rows.filter((row) =>
    blockedInboxAttentionByIssueId.has(row.id),
  );
  if (blockedRows.length === 0) return 0;
  if (!rawSearchInput) return blockedRows.length;

  return timePhase("search", async () => {
    const rawSearch = rawSearchInput.toLowerCase();
    let matchedCount = 0;
    const commentSearchCandidateIds: string[] = [];
    for (const row of blockedRows) {
      const attention = blockedInboxAttentionByIssueId.get(row.id)!;
      if (blockedInboxSearchText(attention, row).includes(rawSearch)) {
        matchedCount += 1;
      } else {
        commentSearchCandidateIds.push(row.id);
      }
    }
    if (commentSearchCandidateIds.length === 0) return matchedCount;

    const commentSearchMatchIssueIds = await blockedInboxCommentSearchIssueIds(
      dbOrTx,
      companyId,
      commentSearchCandidateIds,
      rawSearchInput,
    );
    return matchedCount + commentSearchMatchIssueIds.size;
  });
}

/** Share task-before-comment lock order with receipt completion and task deletion. */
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

    resolveNativeSearchIdleExternalChatIssueIds: async (
      companyId: string,
      filters: { includeChannelScope: boolean; statuses: string[] },
    ): Promise<readonly string[] | undefined> => {
      const scope = filters.includeChannelScope ? ["board", "agent", "channel"] as const : undefined;
      const visibilityFilters: IssueFilters = { scope };
      const { scopes } = surfaceScopeCondition({ ...visibilityFilters, companyId });
      if (!shouldOmitAmbientIdleSlackIssues(visibilityFilters, scopes, filters.statuses)) {
        return [];
      }
      return typeof (db as { execute?: unknown }).execute === "function"
        ? await loadIdleExternalChatIssueIds(db, companyId)
        : undefined;
    },

    listNativeSearchBatch: async (companyId: string, filters: {
      readCondition: SQL<boolean>;
      includeChannelScope: boolean;
      statuses: string[];
      afterId: string | null;
      query: string;
      limit: number;
      idleExternalChatIssueIds?: readonly string[];
    }) => {
      const scope = filters.includeChannelScope ? ["board", "agent", "channel"] as const : undefined;
      const visibilityFilters: IssueFilters = {
        scope,
        afterId: filters.afterId ?? undefined,
        readCondition: filters.readCondition,
      };
      const { scopes } = surfaceScopeCondition({ ...visibilityFilters, companyId });
      const conditions = issueListVisibilityConditions(companyId, visibilityFilters, {
        deferAmbientIdleSlackFilter: true,
      });
      if (shouldOmitAmbientIdleSlackIssues(visibilityFilters, scopes, filters.statuses)) {
        const resolvedIdleIds =
          filters.idleExternalChatIssueIds !== undefined
            ? filters.idleExternalChatIssueIds
            : typeof (db as { execute?: unknown }).execute === "function"
              ? await loadIdleExternalChatIssueIds(db, companyId)
              : undefined;
        const nonIdleCondition =
          resolvedIdleIds !== undefined
            ? scopedNonIdleSlackIssueCondition(resolvedIdleIds)
            : nonIdleSlackIssueCondition();
        if (nonIdleCondition) conditions.push(nonIdleCondition);
      }
      // PostgreSQL's C collation can fold ASCII. Keep non-ASCII rows as
      // candidates so the caller can apply the existing JavaScript case fold.
      const words = searchWords(filters.query).slice(0, 20);
      const asciiQuery = words.length > 0 && /^[\x01-\x7f]+$/.test(filters.query);
      const text = sql`(coalesce(${issues.identifier}, 'null') || ' ' || ${issues.title} || ' ' ||
        coalesce(left(${issues.description}, ${ISSUE_LIST_DESCRIPTION_MAX_CHARS}), ''))`;
      const rows = await db.select(nativeSearchTaskSelect).from(issues).where(and(
        ...conditions,
        // Native status inputs are exact values. List query strings support commas and trimming.
        filters.statuses.length ? inArray(issues.status, filters.statuses) : undefined,
        asciiQuery ? sql`(octet_length(convert_to(${text}, 'UTF8')) <> char_length(${text})
          OR (${sql.join(words.map(word => sql`strpos(lower(${text} COLLATE "C"), ${word}) > 0`), sql` AND `)}))` : undefined,
      )).orderBy(asc(issues.id)).limit(filters.limit);
      return rows.map(row => ({
        ...row,
        description: decodeDatabaseTextPreview(row.description, ISSUE_LIST_DESCRIPTION_MAX_CHARS),
      }));
    },

    unreadInboxIssueIds: async (companyId: string, userId: string, readCondition: SQL<boolean>) => {
      const participated = mineParticipationIssueIds(db, companyId, userId);
      const eligible = db.$with("eligible").as(
        db.select({ id: issues.id, updatedAt: issues.updatedAt })
          .from(participated)
          .innerJoin(issues, eq(issues.id, sql`"mine_participants"."id"`))
          .where(and(
            eq(issues.companyId, companyId),
            visibleIssueCondition(),
            nonChatAndPassiveChannelCondition(companyId, userId),
            nonPluginOperationIssueCondition(),
            ne(issues.status, "cancelled"),
            inboxVisibleForUserCondition(companyId, userId),
            readCondition,
          )),
      );
      const latestComments = db.$with("latest_comments").as(
        db.select({
          issueId: issueComments.issueId,
          latestCommentAt: sql<Date | null>`max(${issueComments.createdAt})`.as("latest_comment_at"),
        })
          .from(issueComments)
          .where(and(
            eq(issueComments.companyId, companyId),
            sql`${issueComments.issueId} in (select id from "eligible")`,
          ))
          .groupBy(issueComments.issueId),
      );
      const topMine = db.$with("top_mine").as(
        db.select({ id: eligible.id })
          .from(eligible)
          .leftJoin(latestComments, eq(latestComments.issueId, eligible.id))
          .orderBy(
            desc(issueCanonicalLastActivityAtExpr(companyId, {
              issueId: sql`${eligible.id}`,
              updatedAt: sql`${eligible.updatedAt}`,
              latestCommentAt: sql`${latestComments.latestCommentAt}`,
            })),
            desc(eligible.updatedAt),
            desc(eligible.id),
          )
          .limit(100),
      );
      return db.with(eligible, latestComments, topMine)
        .select({ id: issues.id })
        .from(topMine)
        .innerJoin(issues, and(eq(issues.id, topMine.id), eq(issues.companyId, companyId)))
        .where(unreadForUserCondition(companyId, userId, undefined, { alreadyTouched: true }))
        .then((unread) => unread.map((row) => row.id));
    },

    list: async (companyId: string, filters?: IssueFilters, options?: IssueListOptions) => {
      const timePhase = options?.timePhase ?? untimedIssueListPhase;
      if (filters?.sortField === "id" && filters.attention) {
        throw unprocessable("ID ordering is not supported for blocked attention lists");
      }
      if (filters?.sortField === "created" && filters.attention) {
        throw unprocessable("Creation-time ordering is not supported for blocked attention lists");
      }
      if (filters?.afterId !== undefined && (
        !isUuidLike(filters.afterId) || filters.sortField !== "id" ||
        filters.sortDir !== "asc" || (filters.offset ?? 0) !== 0
      )) {
        throw unprocessable("afterId requires a UUID, ascending ID order and no offset");
      }
      if (filters?.attention === "blocked") {
        return listBlockedInboxIssues(
          db,
          companyId,
          {
            ...filters,
            includeBlockedBy: true,
            includeBlockedInboxAttention: true,
          },
          options,
        );
      }

      const conditions = issueListVisibilityConditions(companyId, filters, {
        deferAmbientIdleSlackFilter: true,
      });
      if (filters?.issueIds) {
        if (filters.issueIds.length === 0) return [];
        conditions.push(inArray(issues.id, filters.issueIds));
      }
      if (filters?.parentIds) {
        if (filters.parentIds.length === 0) return [];
        conditions.push(inArray(issues.parentId, filters.parentIds));
      }
      if (filters?.channelIds !== undefined) {
        if (filters.channelIds.length === 0) return [];
        conditions.push(
          filters.channelIds.length === 1
            ? eq(issues.channelId, filters.channelIds[0]!)
            : inArray(issues.channelId, filters.channelIds),
        );
      }
      if (filters?.kvLabelFilters?.length) {
        for (const expr of filters.kvLabelFilters) {
          conditions.push(issueKvLabelFilterCondition(expr));
        }
      }
      const inboxArchive = filters?.inboxArchive;
      const archivedCondition = inboxArchive
        ? sql<boolean>`NOT (${inboxVisibleForUserCondition(companyId, inboxArchive.userId)})`
        : undefined;
      if (inboxArchive?.mode === "archived" && archivedCondition) conditions.push(archivedCondition);
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
        filters?.assigneeAgentId,
      );
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      const limit =
        typeof filters?.limit === "number" && Number.isFinite(filters.limit)
          ? Math.max(1, Math.floor(filters.limit))
          : undefined;
      const offset =
        typeof filters?.offset === "number" && Number.isFinite(filters.offset)
          ? Math.max(0, Math.floor(filters.offset))
          : 0;
      const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
      const inboxArchivedByUserId =
        filters?.inboxArchivedByUserId?.trim() || undefined;
      const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
      const contextUserId =
        unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId ?? filters?.readStateForUserId;
      const includeBlockedBy = filters?.includeBlockedBy === true;
      const includeBlockedInboxAttention =
        filters?.includeBlockedInboxAttention === true;
      const includeLiveDescendantSummary =
        filters?.includeLiveDescendantSummary === true;
      const rawSearch = filters?.q?.trim() ?? "";
      const hasSearch = rawSearch.length > 0;
      const taskSearch = parseTaskSearch(rawSearch);
      const participationUserId = touchedByUserId ?? unreadForUserId;
      const participationCandidates = filters?.touchedCandidates !== "scan"
        && participationUserId !== undefined
        && !hasSearch
        && !filters?.oneChildPerParent
        && (!filters?.issueIds || filters?.touchedCandidates === "participation")
        && options?.rows !== "blocker_attention_roots";
      const agentParticipationCandidates = Boolean(filters?.participantAgentId)
        && !participationCandidates && !hasSearch && !filters?.oneChildPerParent
        && !filters?.issueIds && options?.rows !== "blocker_attention_roots";
      const createdFromCandidates = Boolean(filters?.createdFromIssueId)
        && !participationCandidates && !agentParticipationCandidates && !hasSearch
        && !filters?.oneChildPerParent && options?.rows !== "blocker_attention_roots";
      if (filters?.createdFromIssueId) {
        if (createdFromCandidates) {
          assertValidCreatedFromIssueId(filters.createdFromIssueId);
        } else {
          conditions.push(createdFromIssueCondition(companyId, filters.createdFromIssueId));
        }
      }
      if (filters?.descendantOf) {
        conditions.push(sql<boolean>`
          ${issues.id} IN (
            WITH RECURSIVE descendants(id) AS (
              SELECT ${issues.id}
              FROM ${issues}
              WHERE ${issues.companyId} = ${companyId}
                AND ${issues.parentId} = ${filters.descendantOf}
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
      const displayStatuses = parseStatusFilter(filters?.displayStatus);
      if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
      const statuses = parseStatusFilter(filters?.status);
      if (statuses.length === 1) {
        conditions.push(eq(issues.status, statuses[0]));
      } else if (statuses.length > 1) {
        conditions.push(inArray(issues.status, statuses));
      }
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.participantAgentId && !agentParticipationCandidates) {
        conditions.push(
          participatedByAgentCondition(companyId, filters.participantAgentId),
        );
      }
      if (filters?.assigneeUserId) {
        conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
      }
      if (touchedByUserId && !(participationCandidates && participationUserId === touchedByUserId)) {
        conditions.push(touchedByUserCondition(companyId, touchedByUserId));
      }
      if (inboxArchivedByUserId && !participationCandidates) {
        conditions.push(
          inboxVisibleForUserCondition(companyId, inboxArchivedByUserId),
        );
      }
      const participationUnreadOnly = Boolean(
        participationCandidates && unreadForUserId && participationUserId === unreadForUserId,
      );
      if (unreadForUserId && !participationUnreadOnly) {
        conditions.push(unreadForUserCondition(companyId, unreadForUserId));
      }
      if (filters?.projectId)
        conditions.push(eq(issues.projectId, filters.projectId));
      if (filters?.workspaceId) {
        conditions.push(
          or(
            eq(issues.executionWorkspaceId, filters.workspaceId),
            eq(issues.projectWorkspaceId, filters.workspaceId),
          )!,
        );
      }
      if (filters?.executionWorkspaceId) {
        conditions.push(
          eq(issues.executionWorkspaceId, filters.executionWorkspaceId),
        );
      }
      if (filters?.parentId)
        conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind)
        conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix)
        conditions.push(originKindPrefixCondition(filters.originKindPrefix));
      if (filters?.originId)
        conditions.push(eq(issues.originId, filters.originId));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(
          hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
        );
      }
      if (filters?.labelId) {
        const [targetLabel] = await db
          .select()
          .from(labels)
          .where(
            and(
              eq(labels.companyId, companyId),
              eq(labels.id, filters.labelId),
            ),
          );
        if (!targetLabel) return [];
        const key = effectiveLabelCatalogKey(targetLabel);
        if (targetLabel.labelValue != null && targetLabel.labelValue !== "") {
          conditions.push(
            sql<boolean>`${issues.kvLabels}->>${key} = ${targetLabel.labelValue}`,
          );
        } else {
          conditions.push(
            sql<boolean>`(jsonb_exists(${issues.kvLabels}, ${key}) OR EXISTS (
              SELECT 1
              FROM ${issueLabels} il
              WHERE il.issue_id = ${issues.id}
                AND il.company_id = ${companyId}
                AND il.label_id = ${filters.labelId}
            ))`,
          );
        }
      }
      if (filters?.updatedSince) {
        const since = new Date(filters.updatedSince);
        if (Number.isFinite(since.getTime())) {
          conditions.push(gt(issues.updatedAt, since));
        }
      }
      if (filters?.updatedBefore) {
        const before = new Date(filters.updatedBefore);
        if (Number.isFinite(before.getTime())) {
          conditions.push(lt(issues.updatedAt, before));
        }
      }
      if (
        filters?.excludeRoutineExecutions &&
        !filters?.originKind &&
        !filters?.originId
      ) {
        conditions.push(ne(issues.originKind, "routine_execution"));
      }
      const priorityOrder = sql`CASE ${issues.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
      const searchOrder = sql<number>`-task_search.score`;
      const isCompactProjection = filters?.listProjection !== undefined;
      const selectedFields = {
        ...issueListSelect,
        description: isCompactProjection ? sql<string | null>`NULL` : issueListSelect.description,
        descriptionTruncated: isCompactProjection ? sql<boolean>`false` : issueListSelect.descriptionTruncated,
        kvLabels: issueListSelect.kvLabels,
        schemaBlocks: isCompactProjection ? sql<IssueRow["schemaBlocks"]>`'[]'::jsonb` : issueListSelect.schemaBlocks,
        resultSchemaRef: isCompactProjection ? sql<IssueRow["resultSchemaRef"]>`null` : issueListSelect.resultSchemaRef,
        assigneeAdapterOverrides: isCompactProjection ? sql<IssueRow["assigneeAdapterOverrides"]>`null` : issueListSelect.assigneeAdapterOverrides,
        originFingerprint: isCompactProjection ? sql<IssueRow["originFingerprint"]>`''` : issueListSelect.originFingerprint,
        monitorNotes: isCompactProjection ? sql<IssueRow["monitorNotes"]>`null` : issueListSelect.monitorNotes,
        unblockDescriptor: isCompactProjection ? sql<IssueRow["unblockDescriptor"]>`null` : issueListSelect.unblockDescriptor,
        displayStatus: options?.omitDisplayStatus
          ? sql<IssueDisplayStatus>`${issues.status}`
          : issueListSelect.displayStatus,
      };
      const orderBy = [
        ...(filters?.oneChildPerParent ? [asc(issues.parentId)] : []),
        ...issueListOrderBy(companyId, {
          hasSearch,
          priorityOrder,
          searchOrder,
          sortField: filters?.sortField,
          sortDir: filters?.sortDir,
        }),
      ];
      const { scopes: listScopes } = surfaceScopeCondition({ ...filters, companyId });
      if (shouldOmitAmbientIdleSlackIssues(filters, listScopes, statuses, assigneeAgentFilter)) {
        const shouldPreResolveIdleSlack =
          typeof (db as { execute?: unknown }).execute === "function" &&
          !participationCandidates &&
          !agentParticipationCandidates &&
          !createdFromCandidates &&
          !hasSearch &&
          !(filters?.projectId && filters?.sortField === "updated" && filters?.sortDir !== "asc");
        if (shouldPreResolveIdleSlack) {
          const issueCondition = buildIdleSlackScalarPreFilter(filters, assigneeAgentFilter);
          const nonIdleCondition = scopedNonIdleSlackIssueCondition(
            await timePhase("candidates", () =>
              loadIdleExternalChatIssueIds(db, companyId, { issueCondition }),
            ),
          );
          if (nonIdleCondition) conditions.push(nonIdleCondition);
        } else {
          conditions.push(nonIdleSlackIssueCondition());
        }
      }
      const paginate = <Q extends { limit(limit: number): Q; offset(offset: number): Q }>(query: Q) =>
        offset > 0
          ? limit === undefined ? query.offset(offset) : query.limit(limit).offset(offset)
          : limit === undefined ? query : query.limit(limit);
      if (options?.rows === "blocker_attention_roots") {
        // The tasks and the order of the full rows below. Only
        // `listBlockerAttentionRoots` asks for this page, and it states the type.
        return paginate(
          db.select(blockerAttentionRootSelect).from(issues).where(and(...conditions)).orderBy(...orderBy).$dynamic(),
        ) as never;
      }
      // Phase 1 of two-phase candidate paths: rank page ids first (with exact
      // canonical last-activity timestamps when computed), so the select-list
      // subqueries below run only for the returned page instead of every row.
      const candidateSelection = await selectIssueListCandidatePage(db, {
        companyId,
        filters,
        participationCandidates,
        agentParticipationCandidates,
        createdFromCandidates,
        participantAgentId: filters?.participantAgentId,
        createdFromIssueId: filters?.createdFromIssueId,
        touchedByUserId: participationUserId,
        unreadOnly: participationUnreadOnly,
        inboxArchivedByUserId,
        hasSearch,
        taskSearch,
        baseConditions: conditions,
        priorityOrder,
        limit,
        offset,
        measure: (fn) => timePhase("candidates", fn),
      });
      const pageIds = candidateSelection?.ids ?? null;
      const precomputedLastActivity = candidateSelection?.lastActivityByIssueId ?? null;
      if (pageIds?.length === 0) return [];
      const normalizedFilterIssueIds = filters?.issueIds?.length
        ? [...new Set(filters.issueIds.map((id) => id.trim().toLowerCase()).filter(Boolean))]
        : null;
      const overlapTargetIds =
        pageIds !== null
          ? pageIds
          : normalizedFilterIssueIds &&
              normalizedFilterIssueIds.length > 0 &&
              offset === 0 &&
              (limit === undefined || normalizedFilterIssueIds.length <= limit)
            ? normalizedFilterIssueIds
            : null;
      const overlapPageQueryWithWave3 =
        overlapTargetIds !== null &&
        isCompactProjection &&
        !includeBlockedInboxAttention;
      const useFastExternalConversationCheck =
        isCompactProjection && !includeBlockedInboxAttention;
      const hasExternalConversationSql = sql<boolean>`CASE WHEN "issues"."assignee_agent_id" IS NULL THEN false ELSE EXISTS (
        SELECT 1
        FROM ${chatConversations} c
        INNER JOIN ${chatEndpoints} e
          ON e.id = c.endpoint_id
          AND e.company_id = c.company_id
        WHERE c.company_id = "issues"."company_id"
          AND c.issue_id = "issues"."id"
          AND (e.provider IN ('slack', 'microsoft-teams', 'discord') OR (e.provider = 'speko' AND e.id::text = "issues"."origin_id"))
          AND e.assigned_agent_id = "issues"."assignee_agent_id"
          AND e.status IN ('active', 'verifying')
          AND c.state IN ('active', 'waiting')
      ) END`;
      const pageSelectedFields = useFastExternalConversationCheck
        ? {
            ...selectedFields,
            externalConversationState: sql<"active" | "waiting" | null>`null`,
            hasExternalConversation: hasExternalConversationSql,
          }
        : selectedFields;
      const issueSource = (filters?.oneChildPerParent
        ? db.selectDistinctOn([issues.parentId], pageSelectedFields)
        : db.select(pageSelectedFields)).from(issues);
      const searchedSource = hasSearch && !pageIds
        ? issueSource.innerJoin(sql`(
            ${taskSearchCtes(companyId, taskSearch, true, and(...conditions), undefined, {
              includeDisplayStatus: false,
              scopeFilter: and(...conditions),
            })}
            SELECT m.id, ${taskSearchScore(taskSearch)} AS score FROM matched m
          ) task_search`, sql`task_search.id = ${issues.id}`)
        : issueSource;
      const pageQuery = pageIds
        ? searchedSource.where(and(
          eq(issues.companyId, companyId),
          sql`${issues.id} = ANY(${sql.param(pageIds)}::uuid[])`,
          visibleIssueCondition(),
          filters?.readCondition,
        ))
        : paginate(searchedSource.where(and(...conditions)).orderBy(...orderBy).$dynamic());

      const precomputedArchiveRows =
        contextUserId &&
        candidateSelection?.archiveRowsByIssueId != null &&
        contextUserId === inboxArchivedByUserId
          ? candidateSelection.archiveRowsByIssueId
          : null;

      const createConcurrencyLimiter = (maxConcurrent: number) => {
        let active = 0;
        const waiting: Array<() => void> = [];
        return async <T>(fn: () => Promise<T>): Promise<T> => {
          if (active >= maxConcurrent) {
            await new Promise<void>((resolve) => waiting.push(resolve));
          }
          active++;
          try {
            return await fn();
          } finally {
            active--;
            waiting.shift()?.();
          }
        };
      };

      const createStatementLimitedDb = (
        baseDb: Db,
        runLimited: <T>(fn: () => Promise<T>) => Promise<T>,
      ): Db => {
        const rawSession = (baseDb as unknown as {
          session?: {
            prepareQuery?: (...args: unknown[]) => {
              execute?: (...execArgs: unknown[]) => Promise<unknown>;
              all?: (...execArgs: unknown[]) => Promise<unknown>;
            };
          };
        }).session;
        if (!rawSession || typeof rawSession.prepareQuery !== "function") {
          return baseDb;
        }
        const limitedSession = new Proxy(rawSession, {
          get(target, prop, receiver) {
            if (prop === "prepareQuery") {
              return (...args: unknown[]) => {
                const prepared = target.prepareQuery!(...args);
                if (!prepared || typeof prepared !== "object") return prepared;
                return new Proxy(prepared, {
                  get(prepTarget, prepProp, prepReceiver) {
                    if (prepProp === "execute" && typeof prepTarget.execute === "function") {
                      return (...execArgs: unknown[]) =>
                        runLimited(() => prepTarget.execute!(...execArgs));
                    }
                    if (prepProp === "all" && typeof prepTarget.all === "function") {
                      return (...execArgs: unknown[]) =>
                        runLimited(() => prepTarget.all!(...execArgs));
                    }
                    return Reflect.get(prepTarget, prepProp, prepReceiver);
                  },
                });
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return new Proxy(baseDb, {
          get(target, prop, receiver) {
            if (prop === "session") return limitedSession;
            return Reflect.get(target, prop, receiver);
          },
        });
      };

      const startIdOnlyWave3 = (targetIds: string[], sideDb: Db = db) => {
        const archivesPromise = contextUserId
          ? precomputedArchiveRows
            ? timePhase("archives", async () => [...precomputedArchiveRows.values()])
            : (() => {
                const archiveTargetIds =
                  candidateSelection?.archivedIssueIds != null &&
                  contextUserId === inboxArchivedByUserId
                    ? candidateSelection.archivedIssueIds
                    : targetIds;
                if (archiveTargetIds.length === 0) {
                  return timePhase("archives", async () => [] as InboxArchiveAttributionRow[]);
                }
                return timePhase("archives", () =>
                  inboxArchiveRowsForIssues(sideDb, companyId, contextUserId, archiveTargetIds),
                );
              })()
          : Promise.resolve([] as InboxArchiveAttributionRow[]);

        const queryActiveArchivesForIds = async (archivedIds: string[]) => {
          const archived = await sideDb
            .select({ id: issues.id })
            .from(issueInboxArchives)
            .innerJoin(
              issues,
              and(
                eq(issues.companyId, issueInboxArchives.companyId),
                eq(issues.id, issueInboxArchives.issueId),
              ),
            )
            .where(
              and(
                eq(issueInboxArchives.companyId, companyId),
                eq(issueInboxArchives.userId, inboxArchive!.userId),
                sql`${issueInboxArchives.issueId} = ANY(${sql.param(archivedIds)}::uuid[])`,
                eq(issues.companyId, companyId),
                sql`${issues.id} = ANY(${sql.param(archivedIds)}::uuid[])`,
                sql<boolean>`NOT ${inboxArchiveReactivatedCondition(companyId, inboxArchive!.userId, {
                  issueId: sql`${issues.id}`,
                  status: sql`${issues.status}`,
                  completedAt: sql`${issues.completedAt}`,
                  archivedAt: sql`${issueInboxArchives.archivedAt}`,
                })}`,
              ),
            );
          return new Set(archived.map((row) => row.id));
        };

        const activeArchivesPromise = inboxArchive?.mode === "include"
          ? targetIds.length === 0
            ? timePhase("active_archives", async () => new Set<string>())
            : contextUserId === inboxArchive.userId
              ? (async () => {
                  const archivedRows = await archivesPromise;
                  const archivedIds = archivedRows.map((row) => row.issueId);
                  if (archivedIds.length === 0) {
                    return timePhase("active_archives", async () => new Set<string>());
                  }
                  return timePhase("active_archives", () => queryActiveArchivesForIds(archivedIds));
                })()
              : timePhase("active_archives", async () => {
                  const archivedRows = await sideDb
                    .select({ issueId: issueInboxArchives.issueId })
                    .from(issueInboxArchives)
                    .where(
                      and(
                        eq(issueInboxArchives.companyId, companyId),
                        eq(issueInboxArchives.userId, inboxArchive.userId),
                        sql`${issueInboxArchives.issueId} = ANY(${sql.param(targetIds)}::uuid[])`,
                      ),
                    );
                  if (archivedRows.length === 0) {
                    return new Set<string>();
                  }
                  return queryActiveArchivesForIds(archivedRows.map((row) => row.issueId));
                })
          : Promise.resolve(null);

        return Promise.all([
          contextUserId
            ? timePhase("user_stats", () =>
                userCommentStatsForIssues(sideDb, companyId, contextUserId, targetIds, {
                  alreadyTouched: participationCandidates && contextUserId === participationUserId,
                }),
              )
            : Promise.resolve([]),
          contextUserId
            ? timePhase("read_stats", async () => undefined)
            : Promise.resolve(undefined),
          precomputedLastActivity
            ? timePhase("last_activity", async () =>
                targetIds.map((issueId) => ({
                  issueId,
                  latestCommentAt: precomputedLastActivity.get(issueId)?.latestCommentAt ?? null,
                  latestLogAt: precomputedLastActivity.get(issueId)?.latestLogAt ?? null,
                })),
              )
            : timePhase("last_activity", () => lastActivityStatsForIssues(sideDb, companyId, targetIds)),
          archivesPromise,
          activeArchivesPromise,
          includeBlockedBy
            ? timePhase("blocked_by", () => blockedByMapForIssues(sideDb, companyId, targetIds))
            : Promise.resolve(new Map<string, IssueRelationIssueSummary[]>()),
          includeLiveDescendantSummary
            ? timePhase("live_descendants", () => liveDescendantCountMapForIssues(sideDb, companyId, targetIds))
            : Promise.resolve(new Map<string, LiveDescendantCounts>()),
        ] as const);
      };

      if (overlapPageQueryWithWave3 && pageIds && candidateSelection?.parentIdByIssueId) {
        options?.onPageRowRefs?.(
          pageIds.map((id) => ({
            id,
            parentId: candidateSelection.parentIdByIssueId!.get(id) ?? null,
          })),
        );
      }

      // Cap overlapped side-query SQL statements to 2 concurrent executions
      // alongside `pageQuery` (max 3 concurrent DB statements total, including
      // chunked helpers on >500-issue pages) to avoid pool contention on 2-4
      // connection web containers while keeping labels and Wave 3 overlapped.
      const overlappedSideDb = overlapPageQueryWithWave3
        ? createStatementLimitedDb(db, createConcurrencyLimiter(2))
        : null;
      const overlappedLabelsPromise = overlapPageQueryWithWave3
        ? timePhase("labels", () => labelAndCatalogForIssues(overlappedSideDb!, companyId, overlapTargetIds!))
        : null;
      const overlappedWave3Promise = overlapPageQueryWithWave3
        ? startIdOnlyWave3(overlapTargetIds!, overlappedSideDb!)
        : null;
      overlappedLabelsPromise?.catch(() => {});
      overlappedWave3Promise?.catch(() => {});

      // The page query is a pure read, so a transient connection failure (for
      // example a TCP connect timeout to every database address) can replay it.
      // A transaction handle cannot recover its connection, so it does not.
      const readPage = async () => pageQuery;
      const pageRows = await timePhase("query", () =>
        isDatabaseTransaction(db) ? readPage() : retryIdempotentDatabaseOperation(readPage));
      if (pageIds) {
        const position = new Map(pageIds.map((id, index) => [id, index]));
        pageRows.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
      }
      if (pageRows.length === 0) {
        await Promise.allSettled([
          overlappedLabelsPromise ?? Promise.resolve(),
          overlappedWave3Promise ?? Promise.resolve(),
        ]);
        return [] as IssueWithLabelsAndRun[];
      }
      const extConvCandidateIds: string[] = [];
      for (let i = 0; i < pageRows.length; i++) {
        const row = pageRows[i] as (typeof pageRows)[number] & { hasExternalConversation?: boolean };
        row.description = decodeDatabaseTextPreview(
          row.description,
          ISSUE_LIST_DESCRIPTION_MAX_CHARS,
        );
        if (useFastExternalConversationCheck) {
          if (row.hasExternalConversation === true) {
            extConvCandidateIds.push(row.id);
          }
          delete row.hasExternalConversation;
        }
      }
      const applyExternalConversationStates =
        extConvCandidateIds.length > 0
          ? async () => {
              const statesByIssueId = await externalConversationStateMapForIssueIds(
                db,
                companyId,
                extConvCandidateIds,
              );
              if (statesByIssueId.size === 0) return;
              for (let i = 0; i < pageRows.length; i++) {
                const state = statesByIssueId.get(pageRows[i]!.id);
                if (state !== undefined) {
                  pageRows[i]!.externalConversationState = state;
                }
              }
            }
          : null;
      // Non-index projections run `listIssueReviewAttentionMap`, which reads
      // `row.externalConversationState === "waiting"`.
      const resolveExtConvBeforeAttention =
        applyExternalConversationStates !== null && filters?.listProjection !== "index";
      if (resolveExtConvBeforeAttention) {
        await applyExternalConversationStates!();
      }
      options?.onPageRows?.(pageRows);
      if (!(overlapPageQueryWithWave3 && pageIds && candidateSelection?.parentIdByIssueId)) {
        options?.onPageRowRefs?.(pageRows);
      }

      const issueIds = pageRows.map((row) => row.id);
      const chatChannelRows = pageRows
        .filter((row) => row.originKind === "chat_channel")
        .map((row) => ({ id: row.id, originId: row.originId }));
      const readExternalReviewWaits = createExternalReviewWaitReader(db, companyId);
      const [
        labelData,
        runMap,
        [
          statsRows,
          _readStatsPlaceholder,
          lastActivityRows,
          archiveRows,
          activeArchiveIds,
          blockedByMap,
          liveDescendantCountByIssueId,
        ],
        [
          blockerAttentionByIssueId,
          reviewAttentionByIssueId,
          blockedInboxAttentionByIssueId,
        ],
        _appliedExternalConversationStates,
        externalChannelProviderByIssueId,
      ] = await Promise.all([
        overlappedLabelsPromise
          ? overlappedLabelsPromise.then(([labelsByIssueId, catalogByCompanyId]): LoadedIssueLabelData => ({
              labelsByIssueId,
              catalogByCompanyId,
              watchdogByIssueId: undefined,
            }))
          : timePhase("labels", () => loadIssueLabelData(db, pageRows, { omitWatchdog: isCompactProjection })),
        filters?.listProjection === "index"
          ? Promise.resolve(new Map<string, IssueActiveRunRow>())
          : timePhase("active_runs", () => activeRunMapForIssues(db, pageRows)),
        overlappedWave3Promise ?? startIdOnlyWave3(issueIds),
        filters?.listProjection === "index" && !includeBlockedInboxAttention
          ? Promise.resolve([
              new Map<string, IssueBlockerAttention>(),
              new Map<string, IssueReviewAttention>(),
              new Map<string, IssueBlockedInboxAttention>(),
            ] as const)
          : timePhase("attention", () => Promise.all([
              filters?.listProjection === "index"
                ? Promise.resolve(new Map<string, IssueBlockerAttention>())
                : timePhase("blocker_attention", () => listIssueBlockerAttentionMap(db, companyId, pageRows)),
              filters?.listProjection === "index"
                ? Promise.resolve(new Map<string, IssueReviewAttention>())
                : timePhase("review_attention", () => listIssueReviewAttentionMap(db, companyId, pageRows, readExternalReviewWaits)),
              includeBlockedInboxAttention
                ? timePhase("blocked_inbox_attention", () => listIssueBlockedInboxAttentionMap(db, companyId, pageRows, readExternalReviewWaits))
                : Promise.resolve(new Map<string, IssueBlockedInboxAttention>()),
            ] as const)),
        applyExternalConversationStates && !resolveExtConvBeforeAttention
          ? applyExternalConversationStates()
          : Promise.resolve(),
        chatChannelRows.length > 0
          ? timePhase("external_channel_providers", () =>
              externalChannelProviderMapForIssueIds(db, companyId, chatChannelRows),
            )
          : Promise.resolve(new Map<string, ChatProvider>()),
      ]);
      const statsByIssueId = new Map(
        statsRows.map((row) => [row.issueId, row]),
      );
      const lastActivityByIssueId = new Map(
        lastActivityRows.map((row) => [row.issueId, row]),
      );
      const archiveByIssueId = new Map(
        archiveRows.map((row) => [row.issueId, row]),
      );

      return assembleIssueListRows({
        pageRows,
        labelsByIssueId: labelData.labelsByIssueId,
        catalogByCompanyId: labelData.catalogByCompanyId,
        watchdogByIssueId: labelData.watchdogByIssueId,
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
        externalChannelProviderByIssueId,
        contextUserId,
        descriptionsDecoded: true,
      });
    },

    count: async (companyId: string, filters?: IssueFilters, options?: IssueCountOptions) => {
      if (filters?.attention === "blocked") {
        return countBlockedInboxIssues(db, companyId, filters, options);
      }

      const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
      if (filters?.channelIds !== undefined) {
        if (filters.channelIds.length === 0) return 0;
        conditions.push(
          filters.channelIds.length === 1
            ? eq(issues.channelId, filters.channelIds[0]!)
            : inArray(issues.channelId, filters.channelIds),
        );
      }
      if (filters?.kvLabelFilters?.length) {
        for (const expr of filters.kvLabelFilters) {
          conditions.push(issueKvLabelFilterCondition(expr));
        }
      }
      if (filters?.readCondition) conditions.push(filters.readCondition);
      const creationCondition = creationVisibilityCondition(companyId, filters);
      if (creationCondition) conditions.push(creationCondition);
      const { scopes, condition: scopeCondition } = surfaceScopeCondition({ ...filters, companyId });
      if (scopeCondition) conditions.push(scopeCondition);
      const ambientIdleSlackFilter =
        !filters?.q?.trim() &&
        !filters?.issueIds &&
        filters?.channelIds === undefined &&
        !scopes.includes("channel") &&
        !scopes.includes("chat") &&
        !filters?.parentId &&
        !filters?.parentIds &&
        !filters?.touchedByUserId &&
        !filters?.unreadForUserId &&
        !filters?.inboxArchivedByUserId;
      const displayStatuses = parseStatusFilter(filters?.displayStatus);
      if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
      const statuses = parseStatusFilter(filters?.status);
      if (statuses.length === 1)
        conditions.push(eq(issues.status, statuses[0]!));
      else if (statuses.length > 1)
        conditions.push(inArray(issues.status, statuses));
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
        filters?.assigneeAgentId,
      );
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      if (
        ambientIdleSlackFilter &&
        assigneeAgentFilter !== null &&
        (statuses.length === 0 || statuses.includes("in_review"))
      ) {
        const issueCondition = buildIdleSlackScalarPreFilter(filters, assigneeAgentFilter);
        const nonIdleCondition =
          typeof (db as { execute?: unknown }).execute === "function"
            ? scopedNonIdleSlackIssueCondition(
                await loadIdleExternalChatIssueIds(db, companyId, { issueCondition }),
              )
            : nonIdleSlackIssueCondition();
        if (nonIdleCondition) conditions.push(nonIdleCondition);
      }
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.assigneeUserId)
        conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
      if (filters?.projectId)
        conditions.push(eq(issues.projectId, filters.projectId));
      if (filters?.workspaceId) {
        conditions.push(
          or(
            eq(issues.executionWorkspaceId, filters.workspaceId),
            eq(issues.projectWorkspaceId, filters.workspaceId),
          )!,
        );
      }
      if (filters?.executionWorkspaceId)
        conditions.push(
          eq(issues.executionWorkspaceId, filters.executionWorkspaceId),
        );
      if (filters?.parentId)
        conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind)
        conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix)
        conditions.push(originKindPrefixCondition(filters.originKindPrefix));
      if (filters?.originId)
        conditions.push(eq(issues.originId, filters.originId));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(
          hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
        );
      }
      if (!shouldIncludePluginOperationIssues(filters))
        conditions.push(nonPluginOperationIssueCondition());
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(issues)
        .where(and(...conditions));
      return Number(row?.count ?? 0);
    },

    countUnreadTouchedByUser: async (
      companyId: string,
      userId: string,
      status?: string | readonly string[],
    ) => {
      const conditions: SQL[] = [
        eq(issues.companyId, companyId),
        visibleIssueCondition(),
        nonPluginOperationIssueCondition(),
      ];
      const statuses = parseStatusFilter(status);
      if (statuses.length === 1) {
        conditions.push(eq(issues.status, statuses[0]!));
      } else if (statuses.length > 1) {
        conditions.push(inArray(issues.status, statuses));
      }
      return countUnreadParticipationCandidates(db, {
        companyId,
        touchedByUserId: userId,
        baseConditions: conditions,
      });
    },

    markRead: async (
      companyId: string,
      issueId: string,
      userId: string,
      readAt: Date | SQL = new Date(),
    ) => {
      const now = new Date();
      const [row] = await db
        .insert(issueReadStates)
        .values({
          companyId,
          issueId,
          userId,
          lastReadAt: readAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            issueReadStates.companyId,
            issueReadStates.issueId,
            issueReadStates.userId,
          ],
          set: {
            lastReadAt: sql`greatest(${issueReadStates.lastReadAt}, excluded.last_read_at)`,
            updatedAt: now,
          },
        })
        .returning();
      return row;
    },

    markUnread: async (companyId: string, issueId: string, userId: string) => {
      const deleted = await db
        .delete(issueReadStates)
        .where(
          and(
            eq(issueReadStates.companyId, companyId),
            eq(issueReadStates.issueId, issueId),
            eq(issueReadStates.userId, userId),
          ),
        )
        .returning();
      return deleted.length > 0;
    },

    archiveInbox,

    /**
     * Seed inbox archives for a batch of freshly imported issues so a company
     * import does not flood the importing user's inbox. Imported issues are
     * historical work, not new inbox items, but the inbox "mine" query surfaces
     * every touched-and-not-archived issue; a 1000-task import would otherwise
     * bury the inbox. Seeding a per-user inbox archive keeps them hidden via
     * `inboxVisibleForUserCondition`, while genuine new activity on an imported
     * issue still resurfaces it. This runs only on import (mirroring how
     * `pauseAutomations` threads an import-only suppression) and never touches
     * normal issue creation. Rows carry the same "user"-attributed shape a
     * manual inbox archive writes, batched to stay under Postgres bind limits.
     */
    archiveImportedInbox: async (
      companyId: string,
      issueIds: string[],
      userId: string,
      archivedAt: Date = new Date(),
    ): Promise<void> => {
      if (issueIds.length === 0) return;
      const now = new Date();
      const rows = issueIds.map((issueId) => ({
        companyId,
        issueId,
        userId,
        archivedByActorType: "user" as const,
        archivedByAgentId: null,
        archivedByRunId: null,
        archivedAt,
        createdAt: now,
        updatedAt: now,
      }));
      await insertRowsInChunks(db, issueInboxArchives, rows);
    },

    unarchiveInbox: async (
      companyId: string,
      issueId: string,
      userId: string,
    ) => {
      const [row] = await db
        .delete(issueInboxArchives)
        .where(
          and(
            eq(issueInboxArchives.companyId, companyId),
            eq(issueInboxArchives.issueId, issueId),
            eq(issueInboxArchives.userId, userId),
          ),
        )
        .returning();
      return row ?? null;
    },

    getActiveInboxArchiveFields: async (
      issue: Pick<IssueRow, "id" | "companyId" | "updatedAt">,
      userId: string,
    ) => {
      const [archive] = await inboxArchiveRowsForIssues(db, issue.companyId, userId, [issue.id]);
      if (!archive) return activeInboxArchiveFields(archive, issue.updatedAt);
      const [activity] = await lastActivityStatsForIssues(db, issue.companyId, [issue.id]);
      const lastActivityAt =
        latestIssueActivityAt(
          issue.updatedAt,
          activity?.latestCommentAt ?? null,
          activity?.latestLogAt ?? null,
        ) ?? issue.updatedAt;
      return activeInboxArchiveFields(archive, lastActivityAt);
    },

    /**
     * Walk the full parent chain from `parentIssueId` (inclusive) looking for
     * a still-open ancestor created by `agentId`. Used to refuse agent
     * delegation cycles: an agent assigning a new child to the agent that
     * created an open ancestor is handing the same work back to its own
     * delegator. The supplied company ID, when present, scopes the anchor.
     * The recursive query stays in that anchor's company at every depth.
     * `UNION` deduplicates revisited rows so corrupted parent loops terminate.
     */
    findOpenAncestorCreatedByAgent: async (
      parentIssueId: string,
      agentId: string,
      companyId?: string,
    ): Promise<{
      id: string;
      identifier: string | null;
      parentId: string | null;
      createdByAgentId: string | null;
      status: string;
    } | null> => {
      const rows = await db.execute(sql`
        WITH RECURSIVE ancestors(id, parent_id, company_id) AS (
          SELECT id, parent_id, company_id FROM issues
          WHERE id = ${parentIssueId}
            ${companyId === undefined ? sql.empty() : sql`AND company_id = ${companyId}`}
          UNION
          SELECT parent.id, parent.parent_id, parent.company_id
          FROM issues parent
          JOIN ancestors ON parent.id = ancestors.parent_id AND parent.company_id = ancestors.company_id
        )
        SELECT i.id, i.identifier, i.parent_id, i.created_by_agent_id, i.status
        FROM issues i
        JOIN ancestors a ON a.id = i.id AND a.company_id = i.company_id
        WHERE i.created_by_agent_id = ${agentId}
          AND i.status NOT IN ('done', 'cancelled')
        LIMIT 1
      `);
      const first = (Array.isArray(rows) ? rows[0] : null) as Record<
        string,
        unknown
      > | null;
      if (!first) return null;
      return {
        id: String(first.id),
        identifier:
          typeof first.identifier === "string" ? first.identifier : null,
        parentId: typeof first.parent_id === "string" ? first.parent_id : null,
        createdByAgentId:
          typeof first.created_by_agent_id === "string"
            ? first.created_by_agent_id
            : null,
        status: String(first.status),
      };
    },

    getById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getIssueByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getIssueByUuid(id);
    },

    getBaseById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getBaseIssueByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getBaseIssueByUuid(id);
    },

    getExternalConversationStateById: async (id: string) =>
      retryIdempotentDatabaseOperation(() => db
        .select({
          externalConversationState: externalConversationStateSql(),
        })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0]?.externalConversationState ?? null)),

    getReadAccessContextById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getIssueReadAccessContextByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getIssueReadAccessContextByUuid(id);
    },

    getRunPresenceContextByRef: async (raw: string) => getIssueRunPresenceContextByRef(raw),

    getByRefsInCompany: async (companyId: string, refs: readonly string[]) =>
      getIssuesByRefsInCompany(companyId, refs),

    enrichIssueWithLabels: async <T extends IssueListInputRow>(row: T) => {
      const [enriched] = await withIssueLabels(db, [row]);
      return enriched as T & Pick<IssueWithLabels, "kvLabels" | "labels" | "labelIds" | "watchdog">;
    },

    getByIdForUpdate: async (id: string, dbOrTx: any) => {
      return dbOrTx
        .select()
        .from(issues)
        .where(eq(issues.id, id))
        .for("update")
        .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
    },

    getByIdentifier: async (identifier: string) => {
      return getIssueByIdentifier(identifier);
    },

    getCurrentScheduledRetry: async (issueId: string, known?: { companyId: string }) => {
      const issue = known ? { id: issueId, companyId: known.companyId } : await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      return getCurrentScheduledRetryForIssue(issue.id, issue.companyId);
    },

    getRelationSummaries: async (issueId: string, known?: { companyId: string }) => {
      const issue = known ? { id: issueId, companyId: known.companyId } : await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      const relations = await getIssueRelationSummaryMap(
        issue.companyId,
        [issueId],
        db,
      );
      return relations.get(issueId) ?? { blockedBy: [], blocks: [] };
    },

    getBlockerDiagnostics: async (
      issueId: string,
      maxBlockers = ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const cappedMax = Math.max(
        0,
        Math.min(maxBlockers, ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS),
      );
      const blockerRows = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          parentId: issues.parentId,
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
            eq(issueRelations.companyId, issue.companyId),
            eq(issueRelations.type, "blocks"),
            eq(issueRelations.relatedIssueId, issue.id),
            eq(issues.companyId, issue.companyId),
          ),
        )
        .orderBy(asc(issues.title), asc(issues.id))
        .limit(cappedMax + 1);

      const readiness = await listIssueDependencyReadinessMap(
        db,
        issue.companyId,
        [issue.id],
      );

      return {
        blockers: blockerRows.slice(
          0,
          cappedMax,
        ) as IssueBlockerDiagnosticsIssueRow[],
        readiness:
          readiness.get(issue.id) ?? createIssueDependencyReadiness(issue.id),
        truncated: blockerRows.length > cappedMax,
      };
    },

    getWakeDiagnostics: async (
      issueId: string,
      opts?: {
        maxWakeRequests?: number;
        maxActivityRecords?: number;
        lookbackDays?: number;
      },
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const maxWakeRequests = Math.max(
        0,
        Math.min(
          opts?.maxWakeRequests ?? ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
          ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
        ),
      );
      const maxActivityRecords = Math.max(
        0,
        Math.min(
          opts?.maxActivityRecords ??
            ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
          ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
        ),
      );
      const lookbackDays = Math.max(
        1,
        Math.min(
          opts?.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
          ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
        ),
      );
      const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

      const wakeRows = await db
        .select({
          agentId: agentWakeupRequests.agentId,
          source: agentWakeupRequests.source,
          reason: agentWakeupRequests.reason,
          status: agentWakeupRequests.status,
          coalescedCount: agentWakeupRequests.coalescedCount,
          runId: agentWakeupRequests.runId,
          requestedAt: agentWakeupRequests.requestedAt,
          claimedAt: agentWakeupRequests.claimedAt,
          finishedAt: agentWakeupRequests.finishedAt,
          error: agentWakeupRequests.error,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, issue.companyId),
            gte(agentWakeupRequests.requestedAt, since),
            wakeRequestTargetsIssue(issue.id),
          ),
        )
        .orderBy(
          desc(agentWakeupRequests.requestedAt),
          desc(agentWakeupRequests.createdAt),
        )
        .limit(maxWakeRequests + 1);

      const activityRows = await db
        .select({
          action: activityLog.action,
          entityType: activityLog.entityType,
          entityId: activityLog.entityId,
          agentId: activityLog.agentId,
          runId: activityLog.runId,
          details: activityLog.details,
          createdAt: activityLog.createdAt,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, issue.companyId),
            gte(activityLog.createdAt, since),
            inArray(activityLog.action, [
              ...ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS,
            ]),
            wakeDiagnosticActivityTargetsIssue(issue.id),
          ),
        )
        .orderBy(desc(activityLog.createdAt))
        .limit(maxActivityRecords + 1);

      return {
        wakeRequests: wakeRows.slice(
          0,
          maxWakeRequests,
        ) as IssueWakeDiagnosticsWakeRequestRow[],
        activityRecords: activityRows.slice(
          0,
          maxActivityRecords,
        ) as IssueWakeDiagnosticsActivityRow[],
        truncatedWakeRequests: wakeRows.length > maxWakeRequests,
        truncatedActivityRecords: activityRows.length > maxActivityRecords,
        caps: {
          maxWakeRequests: ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
          maxActivityRecords: ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
          lookbackDays: ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
        },
      };
    },

    getSubtreeDiagnostics: async (
      issueId: string,
      opts?: {
        maxDepth?: number;
        maxNodes?: number;
        maxBlockersPerNode?: number;
        maxWakeRequestsPerNode?: number;
        maxActivityRecordsPerNode?: number;
        lookbackDays?: number;
      },
    ) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      const maxDepth = Math.max(
        0,
        Math.min(
          opts?.maxDepth ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH,
        ),
      );
      const maxNodes = Math.max(
        1,
        Math.min(
          opts?.maxNodes ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES,
        ),
      );
      const maxBlockersPerNode = Math.max(
        0,
        Math.min(
          opts?.maxBlockersPerNode ??
            ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
        ),
      );
      const maxWakeRequestsPerNode = Math.max(
        0,
        Math.min(
          opts?.maxWakeRequestsPerNode ??
            ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
        ),
      );
      const maxActivityRecordsPerNode = Math.max(
        0,
        Math.min(
          opts?.maxActivityRecordsPerNode ??
            ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
          ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
        ),
      );
      const lookbackDays = Math.max(
        1,
        Math.min(
          opts?.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
          ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
        ),
      );
      const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
      const sinceIso = since.toISOString();

      const rawSubtreeRows =
        await db.execute(sql<IssueSubtreeDiagnosticsIssueRow>`
        WITH RECURSIVE issue_tree AS (
          SELECT
            id,
            company_id,
            project_id,
            parent_id,
            identifier,
            title,
            status,
            priority,
            assignee_agent_id,
            assignee_user_id,
            created_at,
            updated_at,
            0 AS depth,
            ARRAY[id] AS path
          FROM issues
          WHERE company_id = ${issue.companyId}
            AND id = ${issue.id}
            AND hidden_at IS NULL
            AND harness_kind IS NULL
          UNION ALL
          SELECT
            child.id,
            child.company_id,
            child.project_id,
            child.parent_id,
            child.identifier,
            child.title,
            child.status,
            child.priority,
            child.assignee_agent_id,
            child.assignee_user_id,
            child.created_at,
            child.updated_at,
            issue_tree.depth + 1,
            issue_tree.path || child.id
          FROM issues child
          JOIN issue_tree ON child.parent_id = issue_tree.id
          WHERE child.company_id = ${issue.companyId}
            AND child.hidden_at IS NULL
            AND child.harness_kind IS NULL
            AND issue_tree.depth < ${maxDepth + 1}
            AND NOT child.id = ANY(issue_tree.path)
        )
        SELECT
          id,
          company_id AS "companyId",
          project_id AS "projectId",
          parent_id AS "parentId",
          identifier,
          title,
          status,
          priority,
          assignee_agent_id AS "assigneeAgentId",
          assignee_user_id AS "assigneeUserId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          depth::int AS depth
        FROM issue_tree
        ORDER BY depth ASC, created_at ASC, id ASC
        LIMIT ${maxNodes + 1}
      `);
      const subtreeRows = Array.from(rawSubtreeRows).map((row) => ({
        ...row,
        depth: Number(row.depth),
      }));
      const rowsWithinDepth = subtreeRows.filter(
        (row) => row.depth <= maxDepth,
      );
      const nodes = rowsWithinDepth.slice(
        0,
        maxNodes,
      ) as IssueSubtreeDiagnosticsIssueRow[];
      const truncatedNodes = rowsWithinDepth.length > maxNodes;
      const truncatedDepth =
        truncatedNodes || subtreeRows.some((row) => row.depth > maxDepth);
      const nodeIds = nodes.map((node) => node.id);

      const readiness =
        nodeIds.length > 0
          ? await listIssueDependencyReadinessMap(db, issue.companyId, nodeIds)
          : new Map<string, IssueDependencyReadiness>();
      const blockersByIssueId = new Map<
        string,
        IssueSubtreeDiagnosticsBlockerRow[]
      >();
      const wakeRequestsByIssueId = new Map<
        string,
        IssueSubtreeDiagnosticsWakeRequestRow[]
      >();
      const activityRecordsByIssueId = new Map<
        string,
        IssueSubtreeDiagnosticsActivityRow[]
      >();
      const truncatedBlockerIssueIds = new Set<string>();
      const truncatedWakeIssueIds = new Set<string>();
      const truncatedActivityIssueIds = new Set<string>();

      if (nodeIds.length > 0) {
        const nodeIdValues = sql.join(
          nodeIds.map((id) => sql`${id}`),
          sql`, `,
        );
        const rawBlockerRows = Array.from(
          await db.execute(sql`
          WITH blocker_rows AS (
            SELECT
              blocker.id,
              blocker.company_id AS "companyId",
              blocker.project_id AS "projectId",
              blocker.parent_id AS "parentId",
              blocker.identifier,
              blocker.title,
              blocker.status,
              blocker.priority,
              blocker.assignee_agent_id AS "assigneeAgentId",
              blocker.assignee_user_id AS "assigneeUserId",
              relation.related_issue_id AS "blockedIssueId",
              relation.created_at AS "relationCreatedAt",
              row_number() OVER (
                PARTITION BY relation.related_issue_id
                ORDER BY blocker.title ASC, blocker.id ASC
              )::int AS "rowNumber"
            FROM issue_relations relation
            INNER JOIN issues blocker ON blocker.id = relation.issue_id
            WHERE relation.company_id = ${issue.companyId}
              AND relation.type = 'blocks'
              AND blocker.company_id = ${issue.companyId}
              AND blocker.hidden_at IS NULL
              AND blocker.harness_kind IS NULL
              AND relation.related_issue_id::text IN (${nodeIdValues})
          )
          SELECT *
          FROM blocker_rows
          WHERE "rowNumber" <= ${maxBlockersPerNode + 1}
          ORDER BY "blockedIssueId" ASC, "rowNumber" ASC
        `),
        ) as IssueSubtreeDiagnosticsBlockerResultRow[];
        for (const row of rawBlockerRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxBlockersPerNode) {
            truncatedBlockerIssueIds.add(normalized.blockedIssueId);
            continue;
          }
          const rows = blockersByIssueId.get(normalized.blockedIssueId) ?? [];
          rows.push(normalized);
          blockersByIssueId.set(normalized.blockedIssueId, rows);
        }

        const wakeTargetIssueIdSql = sql<string>`
          coalesce(
            wake.payload ->> 'issueId',
            wake.payload ->> 'taskId',
            wake.payload -> '_paperclipWakeContext' ->> 'issueId',
            wake.payload -> '_paperclipWakeContext' ->> 'taskId'
          )
        `;
        const rawWakeRows = Array.from(
          await db.execute(sql`
          WITH wake_rows AS (
            SELECT
              ${wakeTargetIssueIdSql} AS "issueId",
              wake.agent_id AS "agentId",
              wake.source,
              wake.reason,
              wake.status,
              wake.coalesced_count AS "coalescedCount",
              wake.run_id AS "runId",
              wake.requested_at AS "requestedAt",
              wake.claimed_at AS "claimedAt",
              wake.finished_at AS "finishedAt",
              wake.error,
              row_number() OVER (
                PARTITION BY ${wakeTargetIssueIdSql}
                ORDER BY wake.requested_at DESC, wake.created_at DESC
              )::int AS "rowNumber"
            FROM agent_wakeup_requests wake
            WHERE wake.company_id = ${issue.companyId}
              AND wake.requested_at >= ${sinceIso}::timestamptz
              AND ${wakeTargetIssueIdSql} IN (${nodeIdValues})
          )
          SELECT *
          FROM wake_rows
          WHERE "rowNumber" <= ${maxWakeRequestsPerNode + 1}
          ORDER BY "issueId" ASC, "requestedAt" DESC
        `),
        ) as IssueSubtreeDiagnosticsWakeRequestResultRow[];
        for (const row of rawWakeRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxWakeRequestsPerNode) {
            truncatedWakeIssueIds.add(normalized.issueId);
            continue;
          }
          const rows = wakeRequestsByIssueId.get(normalized.issueId) ?? [];
          rows.push(normalized);
          wakeRequestsByIssueId.set(normalized.issueId, rows);
        }

        const activityTargetIssueIdSql = sql<string>`
          coalesce(
            CASE WHEN activity.entity_type = 'issue' THEN activity.entity_id ELSE NULL END,
            activity.details ->> 'issueId',
            activity.details ->> 'rootIssueId'
          )
        `;
        const activityActionValues = sql.join(
          ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS.map(
            (action) => sql`${action}`,
          ),
          sql`, `,
        );
        const rawActivityRows = Array.from(
          await db.execute(sql`
          WITH activity_rows AS (
            SELECT
              ${activityTargetIssueIdSql} AS "issueId",
              activity.action,
              activity.entity_type AS "entityType",
              activity.entity_id AS "entityId",
              activity.agent_id AS "agentId",
              activity.run_id AS "runId",
              activity.details,
              activity.created_at AS "createdAt",
              row_number() OVER (
                PARTITION BY ${activityTargetIssueIdSql}
                ORDER BY activity.created_at DESC, activity.id DESC
              )::int AS "rowNumber"
            FROM activity_log activity
            WHERE activity.company_id = ${issue.companyId}
              AND activity.created_at >= ${sinceIso}::timestamptz
              AND activity.action IN (${activityActionValues})
              AND ${activityTargetIssueIdSql} IN (${nodeIdValues})
          )
          SELECT *
          FROM activity_rows
          WHERE "rowNumber" <= ${maxActivityRecordsPerNode + 1}
          ORDER BY "issueId" ASC, "createdAt" DESC
        `),
        ) as IssueSubtreeDiagnosticsActivityResultRow[];
        for (const row of rawActivityRows) {
          const normalized = { ...row, rowNumber: Number(row.rowNumber) };
          if (normalized.rowNumber > maxActivityRecordsPerNode) {
            truncatedActivityIssueIds.add(normalized.issueId);
            continue;
          }
          const rows = activityRecordsByIssueId.get(normalized.issueId) ?? [];
          rows.push(normalized);
          activityRecordsByIssueId.set(normalized.issueId, rows);
        }
      }

      return {
        nodes,
        blockersByIssueId,
        readinessByIssueId: readiness,
        wakeRequestsByIssueId,
        activityRecordsByIssueId,
        truncatedNodes,
        truncatedDepth,
        truncatedBlockerIssueIds,
        truncatedWakeIssueIds,
        truncatedActivityIssueIds,
        caps: {
          maxDepth,
          maxNodes,
          maxBlockersPerNode,
          maxWakeRequestsPerNode,
          maxActivityRecordsPerNode,
          lookbackDays,
        },
      };
    },



    getDependencyReadiness: async (
      issueId: string,
      dbOrTx: any = db,
      options: { lockSources?: boolean } = {},
    ) => {
      const issue = await dbOrTx
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then(
          (rows: Array<{ id: string; companyId: string }>) => rows[0] ?? null,
        );
      if (!issue) throw notFound("Issue not found");
      const readiness = await listIssueDependencyReadinessMap(
        dbOrTx,
        issue.companyId,
        [issueId],
        options.lockSources,
      );
      return readiness.get(issueId) ?? createIssueDependencyReadiness(issueId);
    },

    listDependencyReadiness: async (
      companyId: string,
      issueIds: string[],
      dbOrTx: any = db,
    ) => {
      return listIssueDependencyReadinessMap(dbOrTx, companyId, issueIds);
    },

    listBlockerAttentionBatch: async (
      companyId: string,
      issueRows: IssueBlockerAttentionInputNode[],
      dbOrTx: any = db,
      options?: ListBlockerAttentionOptions,
    ) => readIssueBlockerAttentionBatch(dbOrTx, companyId, issueRows, options),

    listBlockerAttention: async (
      companyId: string,
      issueRows: IssueBlockerAttentionInputNode[],
      dbOrTx: any = db,
      options?: ListBlockerAttentionOptions,
    ) => {
      return listIssueBlockerAttentionMap(dbOrTx, companyId, issueRows, options);
    },

    /**
     * The tasks that `list` returns for a status, in the order of `list`, as
     * the rows that `listBlockerAttention` and the attention feed read. A
     * count of blocked work uses it: it must classify the same tasks in the
     * same order as the task list, and it has no use for their descriptions,
     * labels, runs, activity or review attention.
     */
    listBlockerAttentionRoots: async (
      companyId: string,
      filters: { status: string; readCondition?: SQL<boolean> },
    ): Promise<IssueBlockerAttentionRoot[]> => {
      const roots: unknown = await service.list(companyId, filters, { rows: "blocker_attention_roots" });
      return roots as IssueBlockerAttentionRoot[];
    },

    listReviewAttention: async (
      companyId: string,
      issueRows: IssueReviewAttentionInput[],
      dbOrTx: any = db,
      options?: ListReviewAttentionOptions,
    ) => {
      return listIssueReviewAttentionMap(dbOrTx, companyId, issueRows, options);
    },

    listWakeableBlockedDependents: async (blockerIssueId: string) => {
      const blockerIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, blockerIssueId))
        .then((rows) => rows[0] ?? null);
      if (!blockerIssue) return [];

      const coordSatisfied = await reconcileDependentsForEntityInTx({
        tx: db,
        companyId: blockerIssue.companyId,
        issueId: blockerIssueId,
      });

      const directCandidates = await db
        .select({
          id: issues.id,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
          blockedTransitionAt: issues.blockedTransitionAt,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, blockerIssue.companyId),
            eq(issueRelations.type, "blocks"),
            eq(issueRelations.issueId, blockerIssueId),
            isNull(issues.conversationAgentId),
          ),
        );

      const reqCandidates =
        coordSatisfied.newlySatisfiedRecordRequirementIds.length > 0
          ? await db
              .select({
                id: issues.id,
                assigneeAgentId: issues.assigneeAgentId,
                status: issues.status,
                blockedTransitionAt: issues.blockedTransitionAt,
              })
              .from(issueRequirementLinks)
              .innerJoin(issues, eq(issueRequirementLinks.issueId, issues.id))
              .where(
                and(
                  eq(issueRequirementLinks.companyId, blockerIssue.companyId),
                  eq(issueRequirementLinks.role, "blocked_by"),
                  inArray(
                    issueRequirementLinks.recordRequirementId,
                    coordSatisfied.newlySatisfiedRecordRequirementIds,
                  ),
                  isNull(issues.conversationAgentId),
                ),
              )
          : [];

      const reqTriggeredIds = new Set(reqCandidates.map((c) => c.id));
      const candidateById = new Map<string, (typeof directCandidates)[number]>();
      for (const c of [...directCandidates, ...reqCandidates]) {
        candidateById.set(c.id, c);
      }
      const candidates = [...candidateById.values()];
      if (candidates.length === 0) return [];

      const wakeableCandidates = candidates.filter(
        (candidate) =>
          candidate.assigneeAgentId &&
          !["backlog", "done", "cancelled"].includes(candidate.status),
      );
      if (wakeableCandidates.length === 0) return [];

      // Defer to the unified readiness check so that a dependent only fires when
      // (a) every blocker is done AND (b) every done blocker's workspace has
      // recorded a successful workspace_finalize. The finalize hook also calls
      // this function on completion, so a wake initially gated by an in-flight
      // sync-back will re-fire once the restore lands locally.
      const readinessMap = await listIssueDependencyReadinessMap(
        db,
        blockerIssue.companyId,
        wakeableCandidates.map((candidate) => candidate.id),
      );

      return wakeableCandidates
        .map((candidate) => {
          const readiness =
            readinessMap.get(candidate.id) ??
            createIssueDependencyReadiness(candidate.id);
          return { candidate, readiness };
        })
        .filter(
          ({ candidate, readiness }) =>
            readiness.isDependencyReady &&
            (readiness.blockerIssueIds.length > 0 || reqTriggeredIds.has(candidate.id)),
        )
        .map(({ candidate, readiness }) => ({
          id: candidate.id,
          assigneeAgentId: candidate.assigneeAgentId!,
          blockerIssueIds:
            readiness.blockerIssueIds.length > 0
              ? readiness.blockerIssueIds
              : [blockerIssueId],
          blockedTransitionAt: candidate.blockedTransitionAt,
        }));
    },

    getWakeableParentAfterChildCompletion: async (
      parentIssueId: string,
      completedChildResult?: {
        issueId: string;
        summary: string | null;
      } | null,
    ) => {
      const parent = await db
        .select({
          id: issues.id,
          conversationAgentId: issues.conversationAgentId,
          originKind: issues.originKind,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
          companyId: issues.companyId,
        })
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent || parent.conversationAgentId || !parent.assigneeAgentId || ["backlog", "cancelled"].includes(parent.status) ||
          (parent.status === "done" && parent.originKind !== "onboarding_first_task")) {
        return null;
      }

      const parentAssigneeReadCondition = await issueReadSqlCondition(db, {
        type: "agent",
        agentId: parent.assigneeAgentId,
        companyId: parent.companyId,
      });

      const children = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          displayStatus: issueDisplayStatusSql(),
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, parent.companyId),
            eq(issues.parentId, parentIssueId),
            parentAssigneeReadCondition,
          ),
        )
        .orderBy(asc(issues.issueNumber), asc(issues.createdAt));
      if (children.length === 0) return null;
      if (
        completedChildResult?.issueId &&
        !children.some((child) => child.id === completedChildResult.issueId)
      ) {
        return null;
      }
      if (
        !children.every(
          (child) => child.status === "done" || child.status === "cancelled",
        )
      ) {
        return null;
      }

      const summarizedChildren = children.slice(0, MAX_CHILD_COMPLETION_SUMMARIES);
      const childIdsForSummaries = summarizedChildren.map((child) => child.id);
      const commentRows =
        childIdsForSummaries.length > 0
          ? await db
              .select({
                issueId: issueComments.issueId,
                body: issueComments.body,
                createdAt: issueComments.createdAt,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.companyId, parent.companyId),
                  inArray(issueComments.issueId, childIdsForSummaries),
                  isNull(issueComments.deletedAt),
                ),
              )
              .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          : [];
      const latestCommentByIssueId = new Map<string, string>();
      for (const comment of commentRows) {
        if (!latestCommentByIssueId.has(comment.issueId)) {
          latestCommentByIssueId.set(comment.issueId, comment.body);
        }
      }

      const childIssueSummaries: ChildIssueCompletionSummary[] = summarizedChildren.map((child) => {
        const latestComment = latestCommentByIssueId.get(child.id);
        const usesCompletedResult =
          child.id === completedChildResult?.issueId && completedChildResult.summary != null;
        const rawSummary = usesCompletedResult
          ? completedChildResult.summary
          : latestComment;
        return {
          id: child.id,
          identifier: child.identifier,
          title: child.title,
          status: child.status,
          displayStatus: child.displayStatus,
          priority: child.priority,
          assigneeAgentId: child.assigneeAgentId,
          assigneeUserId: child.assigneeUserId,
          updatedAt: child.updatedAt,
          summary: truncateInlineSummary(rawSummary),
        };
      });

      // Preserve the external chat lineage across the children-completed
      // wake. Without it the woken run has no chatConversationId, so its
      // final summary is saved on the issue but never published back to
      // the originating Slack/Discord thread (#27570). Only an active
      // automatic-publication conversation bound to this parent and
      // assigned to the parent's agent qualifies.
      const chatConversationsFound = await db
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .innerJoin(
          chatEndpoints,
          and(
            eq(chatEndpoints.companyId, chatConversations.companyId),
            eq(chatEndpoints.id, chatConversations.endpointId),
            eq(chatEndpoints.publicationMode, "automatic"),
            eq(chatEndpoints.assignedAgentId, parent.assigneeAgentId),
            inArray(chatEndpoints.status, ["active", "verifying"]),
          ),
        )
        .where(
          and(
            eq(chatConversations.companyId, parent.companyId),
            eq(chatConversations.issueId, parent.id),
            inArray(chatConversations.state, ["active", "waiting"]),
          ),
        )
        .limit(2);
      // Fail closed when more than one conversation qualifies: guessing by
      // recency could publish to the wrong external audience.
      const chatConversation = chatConversationsFound.length === 1 ? chatConversationsFound[0] : null;

      return {
        onboardingCompletion: parent.originKind === "onboarding_first_task",
        id: parent.id,
        assigneeAgentId: parent.assigneeAgentId,
        chatConversationId: chatConversation?.id ?? null,
        childIssueIds: children.map((child) => child.id),
        childIssueSummaries,
        childIssueSummaryTruncated:
          children.length > childIssueSummaries.length,
      };
    },

    createChild: async (parentIssueId: string, data: IssueChildCreateInput) => db.transaction(async childTx => {
      const childDb = childTx as unknown as Db;
      const parent = await childDb
        .select()
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent) throw notFound("Parent issue not found");
      await assertExecutionTaskParent(childDb, parent.companyId, parent.id);

      const idempotencyKey = data.idempotencyKey?.trim();
      if (idempotencyKey) {
        const existingChild = await childDb
          .select({ issue: issues })
          .from(issueCreateIdempotencyKeys)
          .innerJoin(issues, eq(issueCreateIdempotencyKeys.issueId, issues.id))
          .where(
            and(
              eq(issueCreateIdempotencyKeys.companyId, parent.companyId),
              eq(issueCreateIdempotencyKeys.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1)
          .then((rows) => rows[0]?.issue ?? null);
        if (existingChild) {
          // A placed child keeps the requester as its privacy parent.
          if (existingChild.parentId !== parent.id && existingChild.privacyParentIssueId !== parent.id) {
            throw conflict(
              "Child creation idempotency key belongs to another parent issue",
            );
          }
          await data.assertCanReuseIssue?.(existingChild);
          assertQualityReviewPolicyReuse(data.executionPolicy, existingChild.executionPolicy);
          data.onDeduplicated?.("idempotency_key");
          const [enriched] = await withIssueLabels(childDb, [existingChild]);
          const [withRelations] = await withIssueRelationSummaries(
            parent.companyId,
            [enriched],
            childDb,
          );
          return {
            issue: withParentAdjustment(withRelations, null),
            parentBlockerAdded: false,
          };
        }
      }

      // Under the agent depth limit a child of a child lands beside it; count
      // the requester's own fan-out either way.
      const { effectiveParentId } = confirmPlacement(
        await resolveNewTaskParent(childDb, parent.companyId, parent.id, data.parentDepthPolicy ?? "flatten"),
        data.expectedParentId,
      );
      const [{ childCount }] = await childDb
        .select({ childCount: sql<number>`count(*)::int` })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, parent.companyId),
            effectiveParentId === parent.id
              ? eq(issues.parentId, parent.id)
              : and(
                  effectiveParentId ? eq(issues.parentId, effectiveParentId) : isNull(issues.parentId),
                  eq(issues.privacyParentIssueId, parent.id),
                ),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        );
      if (childCount >= MAX_CHILD_ISSUES_CREATED_BY_HELPER) {
        throw unprocessable(
          `Parent issue already has the maximum ${MAX_CHILD_ISSUES_CREATED_BY_HELPER} active child issues for this helper`,
        );
      }

      const {
        acceptanceCriteria,
        blockParentUntilDone,
        // Deprecated and ignored: a child never reuses its parent's realized
        // workspace, so every mode behaves like the old "strategy_only".
        executionWorkspaceInheritanceMode: _deprecatedInheritanceMode,
        actorAgentId,
        actorUserId,
        ...issueData
      } = data;

      // A child may target another project. Parent workspace identity is only
      // valid inside the parent's project, so do not forward it across that
      // boundary; create() then resolves the target project's own workspaces.
      const childProjectId = issueData.projectId ?? parent.projectId;
      const childInheritsParentProject = childProjectId === parent.projectId;
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental()
      ).enableIsolatedWorkspaces;
      const inheritedProjectWorkspaceId =
        issueData.projectWorkspaceId === undefined && childInheritsParentProject
          ? (parent.projectWorkspaceId ?? null)
          : null;
      const hasExplicitStorageWorkspaceOverride =
        issueData.workspaceSelection !== undefined ||
        issueData.projectWorkspaceId != null ||
        (isolatedWorkspacesEnabled && issueData.executionWorkspaceId != null);
      const hasExplicitExecutionWorkspaceOverride =
        issueData.workspaceSelection !== undefined ||
        issueData.projectWorkspaceId !== undefined ||
        (isolatedWorkspacesEnabled &&
          (issueData.executionWorkspaceId !== undefined ||
            issueData.executionWorkspacePreference !== undefined ||
            issueData.executionWorkspaceSettings !== undefined));
      let detachIncompatibleInheritedProjectWorkspace = false;
      let storageCompatibilityChecked = false;
      if (
        issueData.workspaceSelectionActor?.type === "agent" &&
        !hasExplicitStorageWorkspaceOverride &&
        (childProjectId || inheritedProjectWorkspaceId) &&
        issueData.assigneeAgentId
      ) {
        storageCompatibilityChecked = true;
        const storageProjectId = await resolveEffectiveStorageProjectId(childDb, {
          companyId: parent.companyId,
          projectId: childProjectId,
          inheritedProjectWorkspaceId,
        });
        const storageCompatibility = await evaluateAssigneeProjectStorageCompatibility(childDb, {
          companyId: parent.companyId,
          projectId: storageProjectId,
          assigneeAgentId: issueData.assigneeAgentId,
          executionPolicy: issueData.executionPolicy,
          executionWorkspaceSettings: isolatedWorkspacesEnabled
            ? issueData.executionWorkspaceSettings
            : null,
        });
        if (!storageCompatibility.compatible) {
          if (issueData.projectIdExplicit) {
            throw storageCompatibility.error;
          }
          detachIncompatibleInheritedProjectWorkspace = true;
        }
      }
      // The child keeps the parent's workspace strategy, never its files. The
      // strategy belongs to the parent's project, so it stays behind when the
      // child targets another project.
      // Only a parent realized from a project workspace has a strategy that
      // applies to the project base; a parent in its own task files does not.
      const parentStrategy =
        !detachIncompatibleInheritedProjectWorkspace &&
        childInheritsParentProject &&
        parent.projectWorkspaceId
          ? buildIndependentTaskWorkspaceSettings(parent.executionWorkspaceSettings)
          : null;
      const inheritedPreRealizationWorkspaceSettings =
        detachIncompatibleInheritedProjectWorkspace
          ? null
          : !hasExplicitExecutionWorkspaceOverride
            ? parentStrategy
            : issueData.executionWorkspaceId === undefined && issueData.executionWorkspaceSettings
              ? mergeExplicitWorkspaceSettings(
                  parentStrategy,
                  issueData.executionWorkspaceSettings as Record<string, unknown>,
                )
              : null;
      let child = await issueService(childDb).create(parent.companyId, {
        ...issueData,
        ...(storageCompatibilityChecked ? { storageCompatibilityChecked: true } : {}),
        ...(detachIncompatibleInheritedProjectWorkspace
          ? {
              workspaceSelection: { kind: "task_directory" as const },
              workspaceSelectionSource: "task_default" as const,
              executionWorkspaceSettings: undefined,
            }
          : {}),
        createdByAgentId: issueData.createdByAgentId ?? actorAgentId,
        parentId: parent.id,
        projectId: childProjectId,
        projectWorkspaceId:
          detachIncompatibleInheritedProjectWorkspace
            ? null
            : issueData.projectWorkspaceId !== undefined
              ? issueData.projectWorkspaceId
              : (childInheritsParentProject
                  ? parent.projectWorkspaceId
                  : undefined),
        goalId: issueData.goalId ?? parent.goalId,
        actorResponsibleUserId: issueData.actorResponsibleUserId ?? null,
        trustExplicitResponsibleUserId:
          issueData.trustExplicitResponsibleUserId === true,
        requestDepth: clampIssueRequestDepth(
          Math.max(
            clampIssueRequestDepth(parent.requestDepth) + 1,
            issueData.requestDepth ?? 0,
          ),
        ),
        description: appendAcceptanceCriteriaToDescription(
          issueData.description,
          acceptanceCriteria,
        ),
        ...(inheritedPreRealizationWorkspaceSettings
          ? {
              executionWorkspaceSettings:
                inheritedPreRealizationWorkspaceSettings,
            }
          : {}),
        skipExecutionWorkspaceInheritance: true,
      });

      if (blockParentUntilDone) {
        await childDb.transaction(async tx => {
          await tx.select({ id: issues.id }).from(issues).where(and(
            eq(issues.companyId, parent.companyId), eq(issues.id, parent.id))).for("update");
          await assertAgentInteraction(tx, { companyId: parent.companyId, actorAgentId: actorAgentId ?? issueData.createdByAgentId,
            operation: "edit", issueId: parent.id, lock: true });
          const existingBlockers = await tx
            .select({ blockerIssueId: issueRelations.issueId })
            .from(issueRelations)
            .where(
              and(
                eq(issueRelations.companyId, parent.companyId),
                eq(issueRelations.relatedIssueId, parent.id),
                eq(issueRelations.type, "blocks"),
              ),
            );
          await syncBlockedByIssueIds(
            parent.id,
            parent.companyId,
            [
              ...new Set([
                ...existingBlockers.map((row) => row.blockerIssueId),
                child.id,
              ]),
            ],
            { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
            tx,
          );
        });
        const parentAdjusted = child.parentAdjusted;
        [child] = await withIssueRelationSummaries(
          parent.companyId,
          [child],
          childDb,
        );
        child = withParentAdjustment(child, parentAdjusted ?? null);
      }

      return {
        issue: child,
        parentBlockerAdded: Boolean(blockParentUntilDone),
      };
    }),

    decomposeAcceptedPlan: async (
      sourceIssueId: string,
      data: AcceptedPlanDecompositionInput,
    ) => {
      const sourceIssue = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          goalId: issues.goalId,
        })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) throw notFound("Source issue not found");

      const requestFingerprint =
        createAcceptedPlanDecompositionRequestFingerprint({
          acceptedPlanRevisionId: data.acceptedPlanRevisionId,
          children: data.children,
        });

      const initialClaim = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${sourceIssue.id} for update`,
        );

        const belongsToPlanDocument = await tx
          .select({ revisionId: documentRevisions.id })
          .from(issueDocuments)
          .innerJoin(
            documentRevisions,
            eq(issueDocuments.documentId, documentRevisions.documentId),
          )
          .where(
            and(
              eq(issueDocuments.companyId, sourceIssue.companyId),
              eq(issueDocuments.issueId, sourceIssue.id),
              eq(issueDocuments.key, "plan"),
              eq(documentRevisions.id, data.acceptedPlanRevisionId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!belongsToPlanDocument) {
          throw unprocessable(
            "acceptedPlanRevisionId must belong to the source issue's plan document",
          );
        }

        const acceptedInteraction = await findAcceptedPlanDocumentInteraction(
          tx,
          {
            companyId: sourceIssue.companyId,
            sourceIssueId: sourceIssue.id,
            acceptedPlanRevisionId: data.acceptedPlanRevisionId,
          },
        );
        if (!acceptedInteraction) {
          throw unprocessable(
            "acceptedPlanRevisionId must have an accepted plan confirmation",
          );
        }

        const existing = await tx
          .select()
          .from(issuePlanDecompositions)
          .where(
            and(
              eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
              eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
              eq(
                issuePlanDecompositions.acceptedPlanRevisionId,
                data.acceptedPlanRevisionId,
              ),
            ),
          )
          .then((rows) => rows[0] ?? null);

        const now = new Date();
        if (!existing) {
          const [created] = await tx
            .insert(issuePlanDecompositions)
            .values({
              companyId: sourceIssue.companyId,
              sourceIssueId: sourceIssue.id,
              acceptedPlanRevisionId: data.acceptedPlanRevisionId,
              acceptedInteractionId: acceptedInteraction.id,
              status: "in_flight",
              requestFingerprint,
              requestedChildCount: data.children.length,
              requestedChildren: data.children as unknown as Record<
                string,
                unknown
              >[],
              childIssueIds: [],
              ownerAgentId: data.actorAgentId ?? null,
              ownerUserId: data.actorUserId ?? null,
              ownerRunId: data.actorRunId ?? null,
              updatedAt: now,
            })
            .returning();
          if (!created)
            throw new Error(
              "Failed to create accepted-plan decomposition claim",
            );
          return created;
        }

        if (existing.requestFingerprint !== requestFingerprint) {
          throw conflict(
            "Accepted-plan decomposition already exists for this revision with a different child set",
          );
        }

        return existing;
      });

      let currentClaim = initialClaim;
      const newlyCreatedIssues: Array<typeof issues.$inferSelect> = [];

      while (true) {
        const step = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select ${issuePlanDecompositions.id}
                from ${issuePlanDecompositions}
                where ${issuePlanDecompositions.id} = ${currentClaim.id}
                for update`,
          );

          const claim = await tx
            .select()
            .from(issuePlanDecompositions)
            .where(eq(issuePlanDecompositions.id, currentClaim.id))
            .then((rows) => rows[0] ?? null);
          if (!claim)
            throw notFound("Accepted-plan decomposition claim not found");
          if (claim.requestFingerprint !== requestFingerprint) {
            throw conflict(
              "Accepted-plan decomposition already exists for this revision with a different child set",
            );
          }

          const existingChildIssueIds = normalizeIssuePlanDecompositionChildIds(
            claim.childIssueIds,
          );
          if (
            claim.status === "completed" ||
            existingChildIssueIds.length >= data.children.length
          ) {
            const nextIds = existingChildIssueIds.slice(
              0,
              data.children.length,
            );
            if (
              claim.status === "completed" &&
              nextIds.length === data.children.length
            ) {
              return {
                claim,
                createdIssue: null,
              };
            }

            const completedAt = claim.completedAt ?? new Date();
            const ownerPatch = await resolveAcceptedPlanClaimOwner({
              dbOrTx: tx,
              claim,
              actorAgentId: data.actorAgentId,
              actorUserId: data.actorUserId,
              actorRunId: data.actorRunId,
            });
            const [completed] = await tx
              .update(issuePlanDecompositions)
              .set({
                status: "completed",
                childIssueIds: nextIds,
                completedAt,
                ...ownerPatch,
                updatedAt: completedAt,
              })
              .where(eq(issuePlanDecompositions.id, claim.id))
              .returning();
            if (!completed)
              throw new Error(
                "Failed to complete accepted-plan decomposition claim",
              );
            return {
              claim: completed,
              createdIssue: null,
            };
          }

          const nextChildInput = data.children[existingChildIssueIds.length];
          if (!nextChildInput) {
            throw new Error(
              "Accepted-plan decomposition child cursor moved past the requested children",
            );
          }

          let childReused = false;
          const createdChild = await issueService(
            tx as unknown as Db,
          ).createChild(sourceIssue.id, {
            ...nextChildInput,
            onDeduplicated: reason => {
              childReused = true;
              nextChildInput.onDeduplicated?.(reason);
            },
          });
          const nextIds = [...existingChildIssueIds, createdChild.issue.id];
          const now = new Date();
          const nextStatus =
            nextIds.length === data.children.length ? "completed" : "in_flight";
          const ownerPatch = await resolveAcceptedPlanClaimOwner({
            dbOrTx: tx,
            claim,
            actorAgentId: data.actorAgentId,
            actorUserId: data.actorUserId,
            actorRunId: data.actorRunId,
          });
          const [updatedClaim] = await tx
            .update(issuePlanDecompositions)
            .set({
              status: nextStatus,
              childIssueIds: nextIds,
              completedAt: nextStatus === "completed" ? now : null,
              ...ownerPatch,
              updatedAt: now,
            })
            .where(eq(issuePlanDecompositions.id, claim.id))
            .returning();
          if (!updatedClaim)
            throw new Error(
              "Failed to persist accepted-plan decomposition progress",
            );
          return {
            claim: updatedClaim,
            createdIssue: childReused ? null : createdChild.issue,
          };
        });

        currentClaim = step.claim;
        if (step.createdIssue) {
          newlyCreatedIssues.push(step.createdIssue);
        }
        if (step.claim.status === "completed") break;
      }

      const childIssueIds = normalizeIssuePlanDecompositionChildIds(
        currentClaim.childIssueIds,
      );
      const childIssueRows =
        childIssueIds.length > 0
          ? await db
              .select()
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, sourceIssue.companyId),
                  inArray(issues.id, childIssueIds),
                ),
              )
          : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));
      const orderedChildIssues = childIssueIds
        .map((childIssueId) => childIssueMap.get(childIssueId))
        .filter((row): row is typeof issues.$inferSelect => Boolean(row));

      const decomposition = serializeAcceptedPlanDecomposition(currentClaim);

      return {
        decomposition,
        childIssueIds: decomposition.childIssueIds,
        childIssues: orderedChildIssues,
        newlyCreatedIssues,
      };
    },

    listAcceptedPlanDecompositions: async (sourceIssueId: string) => {
      const sourceIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) return [];

      const rows = await db
        .select({
          decomposition: issuePlanDecompositions,
          revisionNumber: documentRevisions.revisionNumber,
        })
        .from(issuePlanDecompositions)
        .leftJoin(
          documentRevisions,
          eq(
            documentRevisions.id,
            issuePlanDecompositions.acceptedPlanRevisionId,
          ),
        )
        .where(
          and(
            eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
            eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
          ),
        )
        .orderBy(desc(issuePlanDecompositions.createdAt));

      if (rows.length === 0) return [];

      const allChildIds = new Set<string>();
      for (const row of rows) {
        for (const childId of normalizeIssuePlanDecompositionChildIds(
          row.decomposition.childIssueIds,
        )) {
          allChildIds.add(childId);
        }
      }

      const childIssueRows =
        allChildIds.size > 0
          ? await db
              .select({
                id: issues.id,
                identifier: issues.identifier,
                title: issues.title,
                status: issues.status,
                priority: issues.priority,
                assigneeAgentId: issues.assigneeAgentId,
                assigneeUserId: issues.assigneeUserId,
              })
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, sourceIssue.companyId),
                  inArray(issues.id, Array.from(allChildIds)),
                ),
              )
          : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));

      return rows.map((row) => {
        const decomposition = serializeAcceptedPlanDecomposition(
          row.decomposition,
        );
        const childIds = decomposition.childIssueIds;
        return {
          ...decomposition,
          acceptedPlanRevisionNumber: row.revisionNumber ?? null,
          childIssues: childIds
            .map((childId) => childIssueMap.get(childId) ?? null)
            .filter(
              (entry): entry is NonNullable<typeof entry> => entry !== null,
            ),
        };
      });
    },

    listConversations: async (companyId: string, userId: string) => db.select().from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.conversationUserId, userId), isNotNull(issues.conversationAgentId),
      isNull(issues.conversationProjectId),
    )).orderBy(desc(issues.updatedAt), asc(issues.id)),

    getConversation: async (companyId: string, agentId: string, userId: string, projectId: string | null = null) => db.select().from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.conversationAgentId, agentId), eq(issues.conversationUserId, userId),
      projectId ? eq(issues.conversationProjectId, projectId) : isNull(issues.conversationProjectId),
    )).then((rows) => rows[0] ?? null),

    create: async (
      companyId: string,
      data: IssueCreateInput,
      dbOrTx: Db | DbTransaction = db,
    ) => {
      const pluginOrigin = currentPluginInteractionOrigin();
      if (pluginOrigin) data = { ...data, createdByAgentId: pluginOrigin.agentId,
        createdByUserId: null, actorRunId: pluginOrigin.runId ?? data.actorRunId };
      const {
        workspaceSelection: rawWorkspaceSelection,
        workspaceSelectionSource: rawWorkspaceSelectionSource = "explicit",
        workspaceSelectionActor,
        projectIdExplicit,
        storageCompatibilityChecked,
        initialPlan,
        conversationHandoff,
        isExplicitBoardHandoff,
        generateConversationTitle,
        labelIds: inputLabelIds,
        blockedByIssueIds,
        inheritExecutionWorkspaceFromIssueId,
        skipExecutionWorkspaceInheritance,
        watchdog,
        watchdogActorRunId,
        actorRunId,
        actorResponsibleUserId,
        trustExplicitResponsibleUserId,
        idempotencyKey: rawIdempotencyKey,
        allowDuplicate,
        assertCanReuseIssue,
        onDeduplicated,
        parentDepthPolicy = "flatten",
        expectedParentId,
        titleNeedsGeneration: explicitTitleNeedsGeneration,
        ...issueData
      } = data;
      // The parent the caller asked for. It still drives provenance, privacy and
      // workspace inheritance when the depth policy places the task elsewhere.
      const requestedParentId = issueData.parentId ?? null;
      let parentAdjustment: IssueParentAdjustment | null = null;
      const explicitTitle = issueData.title?.trim();
      const provisionalTitle = issueData.description
        ? provisionalTitleFromDescription(issueData.description)
        : undefined;
      let resolvedTitle = explicitTitle || provisionalTitle || "";
      if (!resolvedTitle) throw unprocessable("Provide a title or task description");
      const titleNeedsGeneration = explicitTitleNeedsGeneration ?? !explicitTitle;
      // A prompt prefix is not a task identity: distinct requests can share it.
      const deduplicateByTitle = allowDuplicate === false && !titleNeedsGeneration;
      resolvedTitle = await secretSafeTaskTitle(dbOrTx as Db, {
        companyId, title: resolvedTitle, issueId: requestedParentId,
        runIds: [actorRunId, issueData.originRunId],
      });
      issueData.title = resolvedTitle;
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental({ db: dbOrTx })
      ).enableIsolatedWorkspaces;
      if (!isolatedWorkspacesEnabled) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }
      if (data.assigneeAgentId && data.assigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (issueData.conversationProjectId && (!issueData.conversationAgentId || !issueData.conversationUserId
        || issueData.projectId !== issueData.conversationProjectId)) {
        throw unprocessable("A project conversation needs an agent, a person and the same project");
      }
      if (issueData.conversationAgentId != null && issueData.scope !== undefined && issueData.scope !== null && issueData.scope !== "chat") {
        throw unprocessable("Conversation issues must have scope 'chat'");
      }
      if (issueData.conversationAgentId == null && issueData.scope === "chat") {
        throw unprocessable("Non-conversation issues cannot have scope 'chat'");
      }
      if (data.assigneeAgentId) {
        await assertAssignableAgent(dbOrTx as Db, companyId, data.assigneeAgentId, {
          kind: "work",
        });
      }
      if (data.assigneeUserId) {
        await assertAssignableUser(companyId, data.assigneeUserId, dbOrTx);
      }
      if (
        data.status === "in_progress" &&
        !data.assigneeAgentId &&
        !data.assigneeUserId
      ) {
        throw unprocessable("in_progress issues require an assignee");
      }
      const persist = async (tx: DbTransaction) => {
        await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
        if (generateConversationTitle) {
          if (!issueData.conversationAgentId || !issueData.conversationUserId) throw unprocessable("Generated chat titles require a conversation");
          const [conversationAgent] = await tx.select({ name: agents.name }).from(agents).where(and(
            eq(agents.companyId, companyId), eq(agents.id, issueData.conversationAgentId),
          ));
          if (!conversationAgent) throw notFound("Conversation agent not found");
          resolvedTitle = `Chat with ${conversationAgent.name}`;
          issueData.title = resolvedTitle;
        }
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0))`);
        await assertAgentInteraction(tx as unknown as Db, {
          companyId, actorAgentId: issueData.createdByAgentId,
          operation: "assign", targetAgentId: issueData.assigneeAgentId,
          assigneeUserId: issueData.assigneeUserId, parentIssueId: requestedParentId,
          texts: [resolvedTitle, issueData.description ?? "", initialPlan ?? ""], lock: true,
        });
        const parentResolution = confirmPlacement(
          await resolveNewTaskParent(tx, companyId, requestedParentId, parentDepthPolicy),
          expectedParentId,
        );
        if (expectedParentId !== undefined && parentResolution.effectiveParentId !== expectedParentId) {
          throw conflict("The task tree changed while this task was checked. Read the tasks again and retry.", {
            code: "issue_parent_placement_changed",
          });
        }
        parentAdjustment = parentResolution.adjustment;
        issueData.parentId = parentResolution.effectiveParentId;
        if (issueData.parentId && issueData.parentId !== requestedParentId) {
          await assertAgentInteraction(tx, { companyId, actorAgentId: issueData.createdByAgentId,
            operation: "edit", issueId: issueData.parentId, lock: true });
        }
        await assertParentInCompany(tx, companyId, issueData.parentId);
        await assertExecutionTaskParent(tx as unknown as Db, companyId, issueData.parentId);
        if (issueData.conversationAgentId && issueData.conversationUserId) {
          const conversationProjectId = issueData.conversationProjectId ?? null;
          const identity = `conversation:${companyId}:${issueData.conversationAgentId}:${issueData.conversationUserId}${conversationProjectId ? `:${conversationProjectId}` : ""}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`);
          const [existing] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId),
            eq(issues.conversationAgentId, issueData.conversationAgentId), eq(issues.conversationUserId, issueData.conversationUserId),
            conversationProjectId ? eq(issues.conversationProjectId, conversationProjectId) : isNull(issues.conversationProjectId)));
          if (existing) {
            const [enriched] = await withIssueLabels(tx, [existing]);
            const [withRelations] = await withIssueRelationSummaries(companyId, [enriched], tx);
            return withRelations;
          }
        }
        const idempotencyKey = rawIdempotencyKey?.trim() || null;
        const normalizedTitle = normalizeCreateIssueTitle(resolvedTitle);
        if (deduplicateByTitle) {
          // A task placed beside its requester dedupes within that requester's
          // follow-ups, not across every requester under the same root.
          const titleScope = parentAdjustment?.applied ? `origin:${requestedParentId}` : (issueData.parentId ?? "root");
          const titleGuardKey = `issue-create:title:${companyId}:${titleScope}:${normalizedTitle}`;
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${titleGuardKey}, 0))`,
          );
        }
        if (idempotencyKey) {
          const idempotencyGuardKey = `issue-create:idempotency:${companyId}:${idempotencyKey}`;
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyGuardKey}, 0))`,
          );
        }

        let existingIssue: typeof issues.$inferSelect | undefined;
        let deduplicationReason:
          "idempotency_key" | "recent_open_title" | null = null;
        if (idempotencyKey) {
          const idempotencyKeyRetentionCutoff = new Date(
            Date.now() - ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS,
          );
          await tx.execute(sql`
            delete from ${issueCreateIdempotencyKeys}
            where ${issueCreateIdempotencyKeys.id} in (
              select ${issueCreateIdempotencyKeys.id}
              from ${issueCreateIdempotencyKeys}
              where ${issueCreateIdempotencyKeys.companyId} = ${companyId}
                and ${issueCreateIdempotencyKeys.createdAt} < ${idempotencyKeyRetentionCutoff.toISOString()}::timestamptz
              order by ${issueCreateIdempotencyKeys.createdAt} asc, ${issueCreateIdempotencyKeys.id} asc
              limit ${ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE}
            )
          `);

          [existingIssue] = await tx
            .select()
            .from(issueCreateIdempotencyKeys)
            .innerJoin(
              issues,
              eq(issueCreateIdempotencyKeys.issueId, issues.id),
            )
            .where(
              and(
                eq(issueCreateIdempotencyKeys.companyId, companyId),
                eq(issueCreateIdempotencyKeys.idempotencyKey, idempotencyKey),
              ),
            )
            .limit(1)
            .then((rows) => rows.map((row) => row.issues));
          if (existingIssue) deduplicationReason = "idempotency_key";
        }
        if (!existingIssue && deduplicateByTitle) {
          [existingIssue] = await tx
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                issueData.parentId
                  ? eq(issues.parentId, issueData.parentId)
                  : isNull(issues.parentId),
                ...(parentAdjustment?.applied && requestedParentId
                  ? [eq(issues.privacyParentIssueId, requestedParentId)]
                  : []),
                isNull(issues.hiddenAt),
                notInArray(issues.status, ["done", "cancelled"]),
                gte(
                  issues.createdAt,
                  new Date(Date.now() - 48 * 60 * 60 * 1000),
                ),
                sql`lower(regexp_replace(btrim(${issues.title}), '\\s+', ' ', 'g')) = ${normalizedTitle}`,
              ),
            )
            .orderBy(asc(issues.createdAt), asc(issues.id))
            .limit(1);
          if (existingIssue) deduplicationReason = "recent_open_title";
        }
        if (existingIssue) {
          // A duplicate may have a different scope or assignee than the proposed task.
          await assertCanReuseIssue?.(existingIssue);
          assertQualityReviewPolicyReuse(issueData.executionPolicy, existingIssue.executionPolicy);
          if (idempotencyKey) {
            await tx
              .insert(issueCreateIdempotencyKeys)
              .values({ companyId, idempotencyKey, issueId: existingIssue.id })
              .onConflictDoNothing();
          }
          if (deduplicationReason) onDeduplicated?.(deduplicationReason);
          const [enriched] = await withIssueLabels(tx, [existingIssue]);
          const [withRelations] = await withIssueRelationSummaries(
            companyId,
            [enriched],
            tx,
          );
          return withRelations;
        }

        if (issueData.status === "done" && requiredQualityReview(issueData.executionPolicy)) {
          throw unprocessable("A new task with required quality review cannot start completed", { code: "required_quality_review_incomplete" });
        }
        await assertOnboardingFirstTaskCreationAllowed(tx as unknown as Db, {
          companyId,
          actorAgentId: issueData.createdByAgentId,
          actorRunId,
          blockedByIssueIds,
        });

        let workspaceSelection = rawWorkspaceSelection;
        let workspaceSelectionSource = rawWorkspaceSelectionSource;
        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, companyId);
        let projectWorkspaceId = issueData.projectWorkspaceId ?? null;
        let executionWorkspaceId = issueData.executionWorkspaceId ?? null;
        let executionWorkspacePreference =
          issueData.executionWorkspacePreference ?? null;
        let executionWorkspaceSettings =
          (issueData.executionWorkspaceSettings as
            Record<string, unknown> | null | undefined) ?? null;
        let inheritedWorkspaceSelection = false;
        const workspaceInheritanceIssueId = skipExecutionWorkspaceInheritance
          ? null
          : (inheritExecutionWorkspaceFromIssueId ??
            requestedParentId ??
            null);
        const hasExplicitStorageWorkspaceOverride =
          (workspaceSelection !== undefined && workspaceSelectionSource === "explicit") ||
          issueData.projectWorkspaceId != null ||
          issueData.executionWorkspaceId != null;
        const hasExplicitExecutionWorkspaceOverride =
          (workspaceSelection !== undefined && workspaceSelectionSource === "explicit") ||
          issueData.projectWorkspaceId !== undefined ||
          issueData.executionWorkspaceId !== undefined ||
          issueData.executionWorkspacePreference !== undefined ||
          issueData.executionWorkspaceSettings !== undefined;
        let inheritedIndependentSettings: Record<string, unknown> | null = null;
        if (workspaceInheritanceIssueId) {
          const workspaceSource = await getWorkspaceInheritanceIssue(
            tx,
            companyId,
            workspaceInheritanceIssueId,
          );
          if (issueData.projectId == null && workspaceSource.projectId) {
            issueData.projectId = workspaceSource.projectId;
          }
          // Workspace linkage is only inheritable inside the source project. A
          // cross-project child (for example, a Paperclip ID issue created from
          // a Paperclip App parent) must fall through to its own project's
          // default workspaces, otherwise the inherited ids fail the
          // project-match assertions below and the create is impossible without
          // the caller naming the target workspaces explicitly.
          const inheritsSourceProject =
            issueData.projectId == null ||
            issueData.projectId === workspaceSource.projectId;
          if (
            inheritsSourceProject &&
            issueData.projectWorkspaceId === undefined &&
            projectWorkspaceId == null &&
            workspaceSource.projectWorkspaceId
          ) {
            projectWorkspaceId = workspaceSource.projectWorkspaceId;
            inheritedWorkspaceSelection = true;
          }
          // The source's realized workspace (its checkout, branch, saved
          // snapshot and unmerged changes) is never shared. A parent and its
          // child, or a source task and its follow-up, can run at the same
          // time, and two writers in one folder lose each other's files. The
          // new task keeps only the source's workspace strategy and realizes
          // its own workspace from the project base on its first run.
          // The source's strategy describes how to realize work from its
          // project workspace. A source without one worked in its own task
          // files, so the new task takes the project's defaults, exactly as a
          // top-level task in that project would.
          if (inheritsSourceProject && workspaceSource.projectWorkspaceId) {
            inheritedIndependentSettings = buildIndependentTaskWorkspaceSettings(
              workspaceSource.executionWorkspaceSettings,
            );
          }
          if (!hasExplicitExecutionWorkspaceOverride && executionWorkspaceSettings == null) {
            executionWorkspaceSettings = inheritedIndependentSettings;
          } else if (
            issueData.executionWorkspaceId === undefined &&
            issueData.executionWorkspaceSettings &&
            !(workspaceSelection !== undefined && workspaceSelectionSource === "explicit")
          ) {
            // A caller that names only a mode keeps the inherited base ref,
            // branch template, commands and runtime for that mode.
            executionWorkspaceSettings = mergeExplicitWorkspaceSettings(
              inheritedIndependentSettings,
              executionWorkspaceSettings,
            );
          }
        }
        if (
          !storageCompatibilityChecked &&
          workspaceSelectionActor?.type === "agent" &&
          !hasExplicitStorageWorkspaceOverride &&
          workspaceSelection === undefined &&
          (issueData.projectId || projectWorkspaceId) &&
          issueData.assigneeAgentId
        ) {
          const storageProjectId = await resolveEffectiveStorageProjectId(tx, {
            companyId,
            projectId: issueData.projectId,
            inheritedProjectWorkspaceId: inheritedWorkspaceSelection ? projectWorkspaceId : null,
          });
          const storageCompatibility = await evaluateAssigneeProjectStorageCompatibility(tx, {
            companyId,
            projectId: storageProjectId,
            assigneeAgentId: issueData.assigneeAgentId,
            executionPolicy: issueData.executionPolicy,
            executionWorkspaceSettings,
          });
          if (!storageCompatibility.compatible) {
            if (projectIdExplicit) {
              throw storageCompatibility.error;
            }
            workspaceSelection = { kind: "task_directory" };
            workspaceSelectionSource = "task_default";
            inheritedWorkspaceSelection = false;
            projectWorkspaceId = null;
            inheritedIndependentSettings = null;
            executionWorkspaceSettings = null;
          }
        }
        const workspaceActor: AuthorizationActor = workspaceSelectionActor ?? (issueData.createdByUserId
          ? { type: "board", userId: issueData.createdByUserId, companyIds: [companyId] }
          : { type: "agent", agentId: issueData.createdByAgentId ?? issueData.assigneeAgentId, companyId });
        let workspaceIntent: TaskWorkspaceIntent | null = null;
        if (workspaceSelection && (workspaceSelectionSource === "explicit" || !inheritedWorkspaceSelection)) {
          const projection = await executionWorkspaceService(tx as unknown as Db).validateSelection({ companyId,
            actor: workspaceActor,
            selection: workspaceSelection, parentIssueId: issueData.parentId,
            taskCreation: { parentIssueId: issueData.parentId, projectId: issueData.projectId,
              assigneeAgentId: issueData.assigneeAgentId, executionPolicy: issueData.executionPolicy },
            assigneeAgentId: issueData.assigneeAgentId, assigneeUserId: issueData.assigneeUserId, assigneeAdapterOverrides: issueData.assigneeAdapterOverrides, projectId: issueData.projectId, executionPolicy: issueData.executionPolicy }, tx);
          projectWorkspaceId = projection.projectWorkspaceId;
          executionWorkspaceId = projection.executionWorkspaceId;
          executionWorkspacePreference = projection.executionWorkspacePreference;
          executionWorkspaceSettings = projection.executionWorkspaceSettings;
          workspaceIntent = { version: 1, selection: workspaceSelection, source: workspaceSelectionSource };
        }
        // No route may bind a new subtask to an ancestor's workspace, including
        // an explicit id copied from the parent (older clients and skills did
        // this). Drop it and keep only the ancestor's strategy, so the subtask
        // realizes its own workspace from the project base.
        if (executionWorkspaceId && (requestedParentId || issueData.parentId)) {
          const ancestorIssueIds = [...new Set([
            ...(await loadAncestorIssueIds(tx, companyId, requestedParentId)),
            ...(await loadAncestorIssueIds(tx, companyId, issueData.parentId)),
          ])];
          if (await isAncestorExecutionWorkspace(tx, { companyId, executionWorkspaceId, ancestorIssueIds })) {
            executionWorkspaceId = null;
            executionWorkspacePreference = null;
            executionWorkspaceSettings = mergeExplicitWorkspaceSettings(
              inheritedIndependentSettings,
              buildIndependentTaskWorkspaceSettings(executionWorkspaceSettings),
            );
            if (workspaceIntent?.selection.kind === "existing") workspaceIntent = null;
          }
        }
        if (executionWorkspaceId) {
          const workspace = await assertValidExecutionWorkspace(companyId, null, executionWorkspaceId, tx);
          projectWorkspaceId = workspace.projectWorkspaceId;
        }
        const projectGoalId = await getProjectDefaultGoalId(
          tx,
          companyId,
          issueData.projectId,
        );
        // Cache the project policy lookup for this insert so the default
        // workspace-settings block does not re-query the project row.
        let projectPolicyCached: ReturnType<
          typeof parseProjectExecutionWorkspacePolicy
        > | null = null;
        let projectPolicyLoaded = false;
        const loadProjectPolicyOnce = async () => {
          if (projectPolicyLoaded) return projectPolicyCached;
          projectPolicyLoaded = true;
          if (!issueData.projectId) return null;
          const projectRow = await tx
            .select({
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(
              and(
                eq(projects.id, issueData.projectId),
                eq(projects.companyId, companyId),
              ),
            )
            .then((rows) => rows[0] ?? null);
          projectPolicyCached = parseProjectExecutionWorkspacePolicy(
            projectRow?.executionWorkspacePolicy,
          );
          return projectPolicyCached;
        };

        if (issueData.conversationProjectId) {
          executionWorkspaceSettings = { mode: "agent_default" };
        }
        if (
          executionWorkspaceSettings == null &&
          executionWorkspaceId == null &&
          issueData.projectId
        ) {
          executionWorkspaceSettings =
            defaultIssueExecutionWorkspaceSettingsForProject(
              gateProjectExecutionWorkspacePolicy(
                await loadProjectPolicyOnce(),
                isolatedWorkspacesEnabled,
              ),
            ) as Record<string, unknown> | null;
        }
        if (!issueData.conversationProjectId && !executionWorkspaceId && !projectWorkspaceId && issueData.projectId && workspaceIntent?.selection.kind !== "task_directory") {
          const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
            companyId,
            projectId: issueData.projectId,
            assigneeAgentId: issueData.assigneeAgentId,
            assigneeAdapterOverrides: issueData.assigneeAdapterOverrides,
            executionPolicy: issueData.executionPolicy,
            isolatedWorkspacesEnabled,
            existingExecutionWorkspaceSettings: executionWorkspaceSettings,
            resolveSourceWorkspaceStrategy: (input, reader) =>
              executionWorkspaceService(tx as unknown as Db).resolveSourceWorkspaceStrategy(input, reader),
          });
          projectWorkspaceId = derived.projectWorkspaceId;
          if (derived.workspaceSelection) workspaceIntent = derived.workspaceSelection;
        }
        if (projectWorkspaceId && workspaceSelectionActor) {
          const [readableSource] = await tx.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
            .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
            .where(and(eq(projectWorkspaces.id, projectWorkspaceId), eq(projectWorkspaces.companyId, companyId), await projectReadSqlCondition(tx, workspaceActor)));
          if (!readableSource) throw notFound("Workspace source is unavailable or inaccessible");
          await executionWorkspaceService(tx as unknown as Db).resolveSourceWorkspaceStrategy({ companyId,
            assigneeAgentId: issueData.assigneeAgentId, assigneeAdapterOverrides: issueData.assigneeAdapterOverrides,
            executionWorkspaceSettings, executionWorkspacePolicy: readableSource.executionWorkspacePolicy, sourceWorkspaceId: projectWorkspaceId,
            typedSelection: Boolean(workspaceIntent), projectId: issueData.projectId, executionPolicy: issueData.executionPolicy }, tx);
          await assertTaskWorkspaceSourceProjectAccess(tx, workspaceActor, companyId, readableSource.projectId);
        }
        if (executionWorkspaceId && workspaceSelectionActor) {
          const [readableWorkspace] = await tx.select({ id: executionWorkspaces.id, projectId: executionWorkspaces.projectId }).from(executionWorkspaces)
            .where(and(eq(executionWorkspaces.id, executionWorkspaceId), eq(executionWorkspaces.companyId, companyId), await executionWorkspaceReadSqlCondition(tx, workspaceActor)));
          if (!readableWorkspace) throw notFound("Workspace is unavailable or inaccessible");
          await assertExecutionWorkspaceRecordAccess(tx, workspaceActor, companyId, readableWorkspace.id);
        }
        if (projectWorkspaceId) {
          await assertValidProjectWorkspace(
            companyId,
            null,
            projectWorkspaceId,
            tx,
          );
        }
        if (
          isolatedWorkspacesEnabled &&
          issueData.executionWorkspaceSettings !== undefined &&
          workspaceIntent?.selection.kind !== "task_directory"
        ) {
          assertExplicitPinnedWorktreeIssueRunnable({
            projectId: issueData.projectId ?? null,
            projectWorkspaceId,
            executionWorkspaceId,
            executionWorkspacePreference,
            executionWorkspaceSettings: issueData.executionWorkspaceSettings,
          });
        }
        // Standing chats use UUIDs and do not consume execution task numbers.
        let issueNumber: number | null = null;
        let identifier: string | null = null;
        if (!issueData.conversationAgentId) {
          // Self-correcting counter: use MAX(issue_number) + 1 if the counter
          // has drifted below the actual max, preventing identifier collisions.
          const [maxRow] = await tx
            .select({
              maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
            })
            .from(issues)
            .where(eq(issues.companyId, companyId));
          const currentMax = maxRow?.maxNum ?? 0;

          const [company] = await tx
            .update(companies)
            .set({
              issueCounter: sql`greatest(${companies.issueCounter}, ${currentMax}) + 1`,
            })
            .where(eq(companies.id, companyId))
            .returning({
              issueCounter: companies.issueCounter,
              issuePrefix: companies.issuePrefix,
            });

          issueNumber = company.issueCounter;
          identifier = `${company.issuePrefix}-${issueNumber}`;
        }
        const responsibleUserId = await resolveResponsibleUserIdForIssueCreate(
          tx,
          companyId,
          {
            explicitResponsibleUserId: issueData.responsibleUserId ?? null,
            createdByUserId: issueData.createdByUserId ?? null,
            parentId: issueData.parentId ?? null,
            originKind: issueData.originKind ?? "manual",
            originRunId: issueData.originRunId ?? null,
            actorRunId: actorRunId ?? null,
            actorResponsibleUserId: actorResponsibleUserId ?? null,
            trustExplicitResponsibleUserId:
              trustExplicitResponsibleUserId === true,
          },
        );

        let visibility = issueData.visibility ?? "open";
        let privacyRootIssueId: string | null = null;
        // Provenance survives standalone chat handoffs. This is an access edge,
        // independent of the product's structural parent/child relationship.
        const handoffSource = conversationHandoff ? await lockAcceptedChatHandoffSource(tx, {
          companyId, ...conversationHandoff,
          userId: issueData.createdByUserId, agentId: issueData.createdByAgentId,
        }) : null;
        // The task the creating run was bound to, when a run created this task.
        let runSourceIssueId: string | null = null;
        let runSourceIssueIsConversation = false;
        const sourceRunId = issueData.originRunId ?? actorRunId;
        if (sourceRunId && isUuidLike(sourceRunId)) {
          const [sourceRun] = await tx.select().from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, companyId)));
          // Same binding rules as creation-source reads: native identity, issue
          // scope, then legacy task context (including identifiers), company-scoped.
          if (sourceRun) {
            const runBoundIssue = await loadRunBoundIssue(tx as unknown as Db, sourceRun);
            runSourceIssueId = runBoundIssue?.id ?? null;
            runSourceIssueIsConversation = Boolean(runBoundIssue?.conversationAgentId);
          }
        }
        // Privacy follows structure: the requested parent (even when placed
        // beside it), the chat that handed this off, or the run's task.
        let privacyParentIssueId = requestedParentId ?? handoffSource?.id ?? runSourceIssueId;
        let inheritedPrivateSubtree = false;
        if (privacyParentIssueId) {
          const [source] = await tx.select().from(issues)
            .where(and(eq(issues.id, privacyParentIssueId), eq(issues.companyId, companyId)));
          if (!source) privacyParentIssueId = null;
          else if (
            source.visibility === "private" ||
            (source.projectId && await tx.select({ id: projects.id }).from(projects)
              .where(and(eq(projects.id, source.projectId), eq(projects.visibility, "private"))).limit(1).then(rows => rows.length > 0)) ||
            (source.channelId && await tx.select({ id: channels.id }).from(channels)
              .where(and(eq(channels.id, source.channelId), eq(channels.companyId, companyId), eq(channels.visibility, "private"))).limit(1).then(rows => rows.length > 0))
          ) {
            visibility = "private";
            privacyRootIssueId = source.privacyRootIssueId ?? source.id;
            inheritedPrivateSubtree = true;
          }
        }
        if (visibility === "private" && !privacyRootIssueId) {
          issueData.id ??= randomUUID();
          privacyRootIssueId = issueData.id;
        }

        if (issueData.projectId) {
          const selectedProject = await tx
            .select({ visibility: projects.visibility })
            .from(projects)
            .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          if (!selectedProject) throw notFound("Project not found");
          if (selectedProject.visibility === "private") {
            visibility = "private";
            if (!privacyRootIssueId) {
              issueData.id ??= randomUUID();
              privacyRootIssueId = issueData.id;
            }
          }
        }

        let inPrivateChannel = false;
        if (issueData.channelId) {
          const selectedChannel = await tx
            .select({ visibility: channels.visibility })
            .from(channels)
            .where(and(eq(channels.id, issueData.channelId), eq(channels.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          if (!selectedChannel) throw notFound("Channel not found");
          if (selectedChannel.visibility === "private") {
            inPrivateChannel = true;
            visibility = "private";
            if (!privacyRootIssueId) {
              issueData.id ??= randomUUID();
              privacyRootIssueId = issueData.id;
            }
          }
        }

        if (visibility === "private" && !issueData.projectId && !inheritedPrivateSubtree && !inPrivateChannel) {
          // Private welcome chats and external chat-channel tasks without an
          // explicit project stay unbound rather than hijacking a user's personal project.
          if (
            !(issueData.originKind === "onboarding_chat" && issueData.conversationAgentId && issueData.conversationUserId) &&
            issueData.originKind !== "chat_channel"
          ) {
            if (!responsibleUserId) {
              throw unprocessable("Private tasks require a responsible user");
            }
            const personalProject = await ensurePersonalPrivateProject(tx, companyId, responsibleUserId);
            issueData.projectId = personalProject.id;
          }
        }

        // origin_issue_id is returned with the task, so record it only when it
        // reveals nothing new: the task's own parent or privacy parent (already
        // exposed on the task), or a fully public origin (open, outside private
        // projects and subtrees, not hidden). Otherwise leave it null; createdFrom
        // then resolves the source through the run, which checks access on read.
        let originIssueId: string | null = runSourceIssueId ?? handoffSource?.id ?? privacyParentIssueId;
        if (originIssueId && originIssueId !== issueData.parentId && originIssueId !== privacyParentIssueId) {
          const [origin] = await tx.select({
            visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
            projectId: issues.projectId, hiddenAt: issues.hiddenAt,
          }).from(issues).where(and(eq(issues.id, originIssueId), eq(issues.companyId, companyId)));
          const originPublic = Boolean(origin) && origin!.visibility !== "private" && !origin!.privacyRootIssueId &&
            !origin!.hiddenAt && !(origin!.projectId && await tx.select({ id: projects.id }).from(projects)
              .where(and(eq(projects.id, origin!.projectId), eq(projects.visibility, "private"))).limit(1)
              .then((rows) => rows.length > 0));
          if (!originPublic) originIssueId = null;
        }
        const trustedBoardHandoff =
          isExplicitBoardHandoff ??
          Boolean(handoffSource || (runSourceIssueIsConversation && !issueData.parentId));
        if (
          issueData.scope === "board" &&
          issueData.createdByAgentId != null &&
          issueData.createdByUserId == null &&
          !trustedBoardHandoff
        ) {
          throw forbidden("Only board users or chat handoffs can create issues with scope 'board'");
        }
        const derivedScope = deriveDefaultIssueScope({
          scope: issueData.scope ?? null,
          conversationAgentId: issueData.conversationAgentId ?? null,
          channelId: issueData.channelId ?? null,
          createdByAgentId: issueData.createdByAgentId ?? null,
          createdByUserId: issueData.createdByUserId ?? null,
          originKind: issueData.originKind ?? "manual",
          isExplicitBoardHandoff: trustedBoardHandoff,
        });
        if (typeof issueData.goalId === "string" && issueData.goalId.trim().length > 0) {
          const [ownedGoal] = await tx
            .select({ id: goals.id })
            .from(goals)
            .where(and(eq(goals.id, issueData.goalId), eq(goals.companyId, companyId)))
            .limit(1);
          if (!ownedGoal) {
            throw unprocessable("Goal must belong to this company");
          }
        }
        const values = {
          ...issueData,
          scope: derivedScope,
          workspaceSelection: workspaceIntent,
          visibility,
          privacyRootIssueId,
          privacyParentIssueId,
          // Audit-only provenance; never read for hierarchy or authorization.
          // Audit-only provenance: the task whose work created this one. A run
          // working on task A that files work under task B originates from A.
          originIssueId,
          titleNeedsGeneration,
          originRunId: issueData.originRunId ?? actorRunId ?? null,
          responsibleUserId,
          requestDepth: clampIssueRequestDepth(issueData.requestDepth),
          originKind: issueData.originKind ?? "manual",
          goalId: resolveIssueGoalId({
            projectId: issueData.projectId,
            goalId: issueData.goalId,
            projectGoalId,
            defaultGoalId: defaultCompanyGoal?.id ?? null,
          }),
          projectWorkspaceId,
          executionWorkspaceId,
          executionWorkspacePreference,
          executionWorkspaceSettings,
          companyId,
          issueNumber,
          identifier,
        } as typeof issues.$inferInsert;
        if (values.status === "in_progress" && !values.startedAt) {
          values.startedAt = new Date();
        }
        if (values.status === "done") {
          values.completedAt = new Date();
        }
        if (values.status === "cancelled") {
          values.cancelledAt = new Date();
        }
        Object.assign(
          values,
          buildInitialIssueMonitorFields({
            policy: normalizeIssueExecutionPolicy(
              issueData.executionPolicy ?? null,
            ),
            status: values.status ?? "backlog",
            assigneeAgentId: values.assigneeAgentId ?? null,
            assigneeUserId: values.assigneeUserId ?? null,
          }),
        );

        if (values.parentId || values.executionWorkspaceId || values.status === "done" || values.status === "cancelled") {
          await notifyTerminalWorkspaceWork(tx, values.executionWorkspaceId ? `workspace:${values.executionWorkspaceId}`
            : values.parentId ? `issue:${values.parentId}` : undefined);
        }
        if (values.monitorNextCheckAt) await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: values.companyId });
        await notifyDeferredExecutionEligibility(tx, { companyId: values.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        values.id ??= randomUUID();
        await notifyIssueAttentionRetentionWork(tx, { companyId, newIssueId: values.id, parentId: values.parentId, originKind: values.originKind, originId: values.originId });
        if (values.originKind === "routine_execution") await notifyRoutineExecutionStatus(tx, values.id, companyId);
        const [issue] = await tx.insert(issues).values(values).returning();
        emitTaskCreatedAfterCommit(issue);
        await attachOwnedDraftImages(tx, issue, issue.description, { userId: issueData.createdByUserId, agentId: issueData.createdByAgentId });
        if (issue.visibility === "private" && !inheritedPrivateSubtree && issueData.createdByAgentId) {
          await tx.insert(issueAccessGrants).values({
            issueId: issue.id,
            subjectType: "agent",
            subjectId: issueData.createdByAgentId,
            source: "explicit",
            grantedByAgentId: issueData.createdByAgentId,
          }).onConflictDoNothing();
          // Auto-grant a low-trust agent's single active team on newly created private tasks
          // when the team has zero standard-trust agents so human reviewers and peer low-trust
          // teammates immediately see the task (even in open projects).
          if (await isAgentPositivelyLowTrust(tx, companyId, issueData.createdByAgentId)) {
            const activeTeamIds = await getActorTeamIds(tx, companyId, "agent", issueData.createdByAgentId);
            if (activeTeamIds.length === 1) {
              const teamId = activeTeamIds[0]!;
              if (!(await teamContainsStandardTrustAgents(tx, companyId, [teamId]))) {
                await tx.insert(issueAccessGrants).values({
                  issueId: issue.id,
                  subjectType: "team",
                  subjectId: teamId,
                  source: "team",
                  grantedByAgentId: issueData.createdByAgentId,
                }).onConflictDoNothing();
              }
            }
          }
        }
        await ensureAssignmentIssueAccessGrant(tx, issue, null, {
          agentId: issueData.createdByAgentId ?? null,
          userId: issueData.createdByUserId ?? null,
        });
        await recordChatHandoff(tx, issue, actorRunId);
        if (handoffSource) await recordAcceptedChatHandoff(tx, issue, handoffSource);
        if (idempotencyKey) {
          await tx.insert(issueCreateIdempotencyKeys).values({
            companyId,
            idempotencyKey,
            issueId: issue.id,
          });
        }
        if (watchdog) {
          await upsertIssueWatchdogForIssue(tx, companyId, issue.id, {
            agentId: watchdog.agentId,
            instructions: watchdog.instructions,
            actor: {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
              runId: watchdogActorRunId ?? null,
            },
          });
        }
        if (inputLabelIds) {
          issue.kvLabels = await syncIssueLabels(
            issue.id,
            companyId,
            inputLabelIds,
            tx,
            {
              currentKvLabels: issue.kvLabels ?? {},
              preserveExistingEmptyTags: true,
            },
          );
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            issue.id,
            companyId,
            blockedByIssueIds,
            {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
            },
            tx,
          );
        }
        if (initialPlan?.trim()) {
          await documentService(tx as unknown as Db).upsertIssueDocument({
            issueId: issue.id, key: "plan", title: "Plan", format: "markdown", body: initialPlan,
            createdByAgentId: issueData.createdByAgentId, createdByUserId: issueData.createdByUserId,
            createdByRunId: actorRunId,
            sourceTrust: issue.sourceTrust,
          }, { initialTaskCreation: true });
        }
        const [enriched] = await withIssueLabels(tx, [issue]);
        const [withRelations] = await withIssueRelationSummaries(
          companyId,
          [enriched],
          tx,
        );
        insertedNewIssue = true;
        return withRelations;
      };
      let insertedNewIssue = false;
      const created = dbOrTx === db
        ? await db.transaction(persist)
        : await persist(dbOrTx as DbTransaction);
      // Deduplicated returns are existing rows; only a fresh insert reports an adjustment.
      return withParentAdjustment(created, insertedNewIssue ? parentAdjustment : null);
    },

    /**
     * Batched issue insert for company import.
     *
     * Company import used to call {@link create} once per issue — each call a
     * separate network round-trip that inserted the issue, then serialized the
     * issue's comments/documents behind the returned id. This inserts a whole
     * bundle of pre-resolved issues (ids already generated by the caller) in
     * chunked multi-row statements, so a thousand-issue import issues a handful
     * of statements instead of thousands.
     *
     * The per-issue derivations {@link create} performs are reproduced for the
     * import subset: a single contiguous identifier range is allocated from the
     * company counter, per-project goal/workspace/policy defaults are computed
     * once and cached, assignable-agent and workspace validation run per
     * distinct id, and monitor notes land un-armed on the row. Dedup,
     * idempotency, watchdogs, workspace inheritance and blocked-by wiring — none
     * of which import uses — are intentionally omitted.
     */
    importIssues: async (
      companyId: string,
      rows: ImportIssueRow[],
      actorAgentId?: string | null,
      actorCompanyId?: string | null,
    ): Promise<void> => {
      if (rows.length === 0) return;
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental()
      ).enableIsolatedWorkspaces;
      await db.transaction(async (tx) => {
        await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
        const newIssueIds = new Set(rows.map(row => row.id));
        for (const row of rows) await assertAgentInteraction(tx, {
          companyId, actorAgentId, actorCompanyId: actorCompanyId ?? undefined, operation: "assign", targetAgentId: row.assigneeAgentId,
          parentIssueId: row.parentId && !newIssueIds.has(row.parentId) ? row.parentId : undefined,
          texts: [row.title, row.description ?? "", row.monitorNotes ?? ""], lock: true,
        });
        // Self-correcting counter: seed from max(issue_number) so a drifted
        // company counter cannot mint colliding identifiers, then reserve the
        // whole range in one bump instead of one-per-issue.
        const [maxRow] = await tx
          .select({
            maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
          })
          .from(issues)
          .where(eq(issues.companyId, companyId));
        const currentMax = maxRow?.maxNum ?? 0;
        const [company] = await tx
          .select({
            issueCounter: companies.issueCounter,
            issuePrefix: companies.issuePrefix,
          })
          .from(companies)
          .where(eq(companies.id, companyId));
        if (!company) throw notFound("Target company not found");
        const base = Math.max(company.issueCounter ?? 0, currentMax);
        await tx
          .update(companies)
          .set({ issueCounter: base + rows.length })
          .where(eq(companies.id, companyId));

        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, companyId);
        const defaultGoalId = defaultCompanyGoal?.id ?? null;

        // Project-scoped derivations depend only on the project, so resolve each
        // distinct project once and reuse it across that project's issues.
        const projectDerivedCache = new Map<
          string,
          {
            goalId: string | null;
            defaultProjectWorkspaceId: string | null;
            defaultExecutionWorkspaceSettings: Record<string, unknown> | null;
          }
        >();
        const loadProjectDerived = async (projectId: string) => {
          const cached = projectDerivedCache.get(projectId);
          if (cached) return cached;
          const projectRow = await tx
            .select({
              goalId: projects.goalId,
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(
              and(
                eq(projects.id, projectId),
                eq(projects.companyId, companyId),
              ),
            )
            .then((r) => r[0] ?? null);
          const policy = parseProjectExecutionWorkspacePolicy(
            projectRow?.executionWorkspacePolicy,
          );
          const defaultProjectWorkspaceId = await resolveConfiguredProjectDefaultWorkspaceId(tx, {
            companyId, projectId,
          });
          const defaultExecutionWorkspaceSettings =
            defaultIssueExecutionWorkspaceSettingsForProject(
              gateProjectExecutionWorkspacePolicy(
                policy,
                isolatedWorkspacesEnabled,
              ),
            ) as Record<string, unknown> | null;
          const derived = {
            goalId: projectRow?.goalId ?? null,
            defaultProjectWorkspaceId,
            defaultExecutionWorkspaceSettings,
          };
          projectDerivedCache.set(projectId, derived);
          return derived;
        };

        const validatedAgentIds = new Set<string>();
        const validatedWorkspaceKeys = new Set<string>();
        const issueRows: Array<Record<string, unknown>> = [];
        const labelRows: Array<{
          issueId: string;
          labelId: string;
          companyId: string;
        }> = [];

        let counter = base;
        for (const row of rows) {
          await assertExecutionTaskParent(tx as unknown as Db, companyId, row.parentId);
          counter += 1;
          const issueNumber = counter;
          const identifier = `${company.issuePrefix}-${issueNumber}`;

          if (row.assigneeAgentId) {
            if (!validatedAgentIds.has(row.assigneeAgentId)) {
              await assertAssignableAgent(
                tx as unknown as Db,
                companyId,
                row.assigneeAgentId,
                { kind: "work" },
              );
              validatedAgentIds.add(row.assigneeAgentId);
            }
          }
          if (row.status === "in_progress" && !row.assigneeAgentId) {
            throw unprocessable("in_progress issues require an assignee");
          }

          const projectId = row.projectId ?? null;
          let projectWorkspaceId = row.projectWorkspaceId ?? null;
          // Isolated-workspace fields are gated the same way create() gates them:
          // when the experiment is off the imported settings are dropped.
          let executionWorkspaceSettings = isolatedWorkspacesEnabled
            ? (row.executionWorkspaceSettings ?? null)
            : null;
          let projectGoalId: string | null = null;
          if (projectId) {
            const derived = await loadProjectDerived(projectId);
            projectGoalId = derived.goalId;
            if (!projectWorkspaceId)
              projectWorkspaceId = derived.defaultProjectWorkspaceId;
            if (executionWorkspaceSettings == null) {
              executionWorkspaceSettings =
                derived.defaultExecutionWorkspaceSettings;
            }
          }
          if (projectWorkspaceId) {
            const workspaceKey = `${projectId ?? ""}:${projectWorkspaceId}`;
            if (!validatedWorkspaceKeys.has(workspaceKey)) {
              await assertValidProjectWorkspace(
                companyId,
                projectId,
                projectWorkspaceId,
                tx,
              );
              validatedWorkspaceKeys.add(workspaceKey);
            }
          }

          const goalId = resolveIssueGoalId({
            projectId,
            goalId: null,
            projectGoalId,
            defaultGoalId,
          });

          issueRows.push({
            id: row.id,
            companyId,
            issueNumber,
            identifier,
            title: row.title,
            description: row.description ?? null,
            assigneeAgentId: row.assigneeAgentId ?? null,
            status: row.status,
            priority: row.priority,
            billingCode: row.billingCode ?? null,
            assigneeAdapterOverrides: row.assigneeAdapterOverrides ?? null,
            projectId,
            projectWorkspaceId,
            executionWorkspaceSettings,
            goalId,
            responsibleUserId: null,
            requestDepth: clampIssueRequestDepth(undefined),
            originKind: "manual",
            scope: deriveDefaultIssueScope({
              createdByAgentId: null,
              createdByUserId: null,
              originKind: "manual",
            }),
            // The caller resolves parentId against ids in this same batch, so a
            // parent always lands in the same insert (rows arrive parents-first).
            parentId: row.parentId ?? null,
            // Preserved bundle timestamps win; without them createdAt/updatedAt
            // fall back to the insert time (the old defaultNow() behavior).
            createdAt: row.createdAt ?? new Date(),
            updatedAt: row.updatedAt ?? new Date(),
            // Imported in-progress work did not start at import time; fabricating
            // startedAt here would misrepresent its active episode.
            // Only a bundle-carried startedAt is written.
            startedAt: row.startedAt ?? null,
            completedAt:
              row.completedAt ?? (row.status === "done" ? new Date() : null),
            cancelledAt:
              row.cancelledAt ??
              (row.status === "cancelled" ? new Date() : null),
            monitorNotes: row.monitorNotes ?? null,
            monitorScheduledBy: row.monitorScheduledBy ?? null,
          });
          for (const labelId of new Set(row.labelIds ?? [])) {
            labelRows.push({ issueId: row.id, labelId, companyId });
          }
        }

        await insertRowsInChunks(tx, issues, issueRows);
        await insertRowsInChunks(tx, issueLabels, labelRows);
      });
    },

    /**
     * Batched comment insert for company import. Comment ids are pre-generated
     * by the caller so attachments can reference them without a round-trip.
     */
    addImportedComments: async (
      rows: ImportIssueCommentRow[],
      actorAgentId?: string | null,
      actorCompanyId?: string | null,
    ): Promise<void> => {
      if (rows.length === 0) return;
      const censorUsernameInLogs = (await instanceSettings.getGeneral())
        .censorUsernameInLogs;
      await db.transaction(async (tx) => {
        for (const row of rows) await assertAgentInteraction(tx, { companyId: row.companyId, actorAgentId, actorCompanyId: actorCompanyId ?? undefined,
          operation: "mention", issueId: row.issueId, texts: [row.body], lock: true });
        const commentRows = rows.map((row) => {
          const createdAt = row.createdAt ? new Date(row.createdAt) : null;
          return {
            id: row.id,
            companyId: row.companyId,
            issueId: row.issueId,
            authorAgentId: row.authorAgentId ?? null,
            authorUserId: row.authorUserId ?? null,
            authorType: row.authorType,
            createdByRunId: null,
            body: redactCurrentUserText(row.body, {
              enabled: censorUsernameInLogs,
            }),
            presentation: row.presentation ?? null,
            metadata: row.metadata ?? null,
            sourceTrust: null,
            createdAt:
              createdAt && !Number.isNaN(createdAt.getTime())
                ? createdAt
                : new Date(),
          };
        });
        await insertRowsInChunks(tx, issueComments, commentRows);
        // Mirror addComment's recency bump, once per affected issue — but never
        // backwards. An issue imported with a preserved updatedAt keeps it
        // unless a newer imported comment outdates it; issues without preserved
        // timestamps carry an insert-time updatedAt, so GREATEST reproduces the
        // old "bump to now" behavior for them.
        const bumpAtByIssueId = new Map<string, Date>();
        for (const row of commentRows) {
          const existing = bumpAtByIssueId.get(row.issueId);
          if (!existing || row.createdAt > existing)
            bumpAtByIssueId.set(row.issueId, row.createdAt);
        }
        const bumpEntries = [...bumpAtByIssueId.entries()];
        for (
          let start = 0;
          start < bumpEntries.length;
          start += DEFAULT_INSERT_CHUNK_ROWS
        ) {
          const chunk = bumpEntries.slice(
            start,
            start + DEFAULT_INSERT_CHUNK_ROWS,
          );
          await tx.execute(sql`
            update ${issues}
            set updated_at = greatest(${issues.updatedAt}, bumps.bump_at)
            from (values ${sql.join(
              chunk.map(
                ([issueId, bumpAt]) =>
                  sql`(${issueId}::uuid, ${bumpAt.toISOString()}::timestamptz)`,
              ),
              sql`, `,
            )}) as bumps(issue_id, bump_at)
            where ${issues.id} = bumps.issue_id
          `);
        }
      });
    },

    /**
     * Batched attachment insert for company import: each row mints an asset and
     * links it to its issue (and optionally comment) in two chunked statements.
     */
    addImportedAttachments: async (
      rows: ImportIssueAttachmentRow[],
    ): Promise<void> => {
      if (rows.length === 0) return;
      await db.transaction(async (tx) => {
        const assetRows: Array<Record<string, unknown>> = [];
        const attachmentRows: Array<Record<string, unknown>> = [];
        for (const row of rows) {
          const assetId = randomUUID();
          assetRows.push({
            id: assetId,
            companyId: row.companyId,
            provider: row.provider,
            objectKey: row.objectKey,
            contentType: row.contentType,
            byteSize: row.byteSize,
            sha256: row.sha256,
            originalFilename: row.originalFilename ?? null,
            createdByAgentId: row.createdByAgentId ?? null,
            createdByUserId: row.createdByUserId ?? null,
          });
          attachmentRows.push({
            companyId: row.companyId,
            issueId: row.issueId,
            assetId,
            issueCommentId: row.issueCommentId ?? null,
          });
        }
        await insertRowsInChunks(tx, assets, assetRows);
        await insertRowsInChunks(tx, issueAttachments, attachmentRows);
      });
    },

    update: async (
      id: string,
      data: Partial<typeof issues.$inferInsert> & {
        labelIds?: string[];
        kvLabelsPatch?: Record<string, string | null>;
        beforeLockedUpdate?: (
          tx: any,
          lockedIssue: typeof issues.$inferSelect,
          lockedPatch: Partial<typeof issues.$inferInsert>,
        ) => Promise<void>;
        blockedByIssueIds?: string[];
        actorAgentId?: string | null;
        actorRunId?: string | null;
        actorRunStopId?: string | null;
        actorAuthSource?: string | null;
        actorUserId?: string | null;
        workflowControlledAssignment?: boolean;
        expectedPersonalProjectResponsibleUserId?: string;
        companyGuard?: string;
        workspaceSelectionActor?: AuthorizationActor;
        expectedExecutionPolicy?: typeof issues.$inferInsert.executionPolicy;
        expectedExecutionStageId?: string;
        expectedExecutionStageAttemptId?: string | null;
        expectedStatusVersion?: number;
        /**
         * The execution lock the caller checked before allowing a status change
         * that releases it. A run holding the lock under the row lock that the
         * caller did not check (for example a checkout that landed after the
         * check) is rejected instead of released; a lock released meanwhile is fine.
         */
        expectedExecutionLock?: { executionRunId: string | null; checkoutRunId: string | null };
        /** Defaults to `flatten` for parent changes. Board-user routes pass `allow_nested`. */
        parentDepthPolicy?: IssueParentDepthPolicy;
        /**
         * The placed parent the caller authorized. A different placement (the
         * tree changed since that check) is rejected instead of written.
         */
        expectedParentId?: string | null;
      },
      dbOrTx: any = db,
      postCommitActivityPublications?: ActivityPublication[],
      postCommitActions?: IssuePostCommitAction[],
      options: { bindRuntimeSharedWorkspace?: boolean } = {},
    ) => {
      const omitLabelsAndWatchdog = baseIssueUpdateOptions.has(options);
      const ownedActivityPublications: ActivityPublication[] = [];
      const activityPublications =
        postCommitActivityPublications ?? ownedActivityPublications;
      const ownedPostCommitActions: IssuePostCommitAction[] = [];
      const queuedPostCommitActions =
        postCommitActions ?? ownedPostCommitActions;
      // A caller that supplies `companyGuard` gets the company added to
      // every read, lock, and write predicate below. A check before this
      // call is not a boundary: `issues.company_id` can change between
      // that check and this write, so the predicate must carry the
      // company itself.
      const idPredicate =
        data.companyGuard !== undefined
          ? and(eq(issues.id, id), eq(issues.companyId, data.companyGuard))
          : eq(issues.id, id);
      const existing = await dbOrTx
        .select()
        .from(issues)
        .where(idPredicate)
        .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
      if (!existing) return null;
      let parentAdjustment: IssueParentAdjustment | null = null;
      // A move placed beside its requested parent still inherits that parent's privacy.
      let privacySourceParentId: string | null = null;
      // Re-checked under the privacy-tree lock: a concurrent child create can
      // change whether this move is allowed after the unlocked plan.
      let lockedParentPlan: { requestedParentId: string; policy: IssueParentDepthPolicy; plannedParentId: string | null } | null = null;
      if (data.parentId && data.parentId !== existing.parentId) {
        // A skipped move drops only `parentId`; the rest of the patch applies.
        const requestedParentId = data.parentId;
        let plan = await planIssueParentChange(dbOrTx, existing, requestedParentId, data.parentDepthPolicy ?? "flatten");
        // A placement above the requested parent needs the caller's confirmed
        // authorization (expectedParentId); otherwise only the move is skipped.
        if (plan.adjustment?.applied && plan.parentId !== null && data.expectedParentId === undefined) {
          // The task keeps its current parent; report that one.
          const [currentParent] = existing.parentId ? await dbOrTx
            .select({ id: issues.id, identifier: issues.identifier })
            .from(issues)
            .where(and(eq(issues.companyId, existing.companyId), eq(issues.id, existing.parentId))) : [];
          plan = { parentId: undefined, adjustment: { ...plan.adjustment, applied: false, effectiveParent: currentParent ?? null } };
        }
        const plannedParentId = plan.parentId === undefined ? existing.parentId : plan.parentId;
        if (data.expectedParentId !== undefined && plannedParentId !== data.expectedParentId) {
          throw conflict("The task tree changed while this move was checked. Read the tasks again and retry.", {
            code: "issue_parent_placement_changed",
          });
        }
        parentAdjustment = plan.adjustment;
        if (plan.adjustment?.applied) privacySourceParentId = requestedParentId;
        lockedParentPlan = { requestedParentId, policy: data.parentDepthPolicy ?? "flatten", plannedParentId };
        const { parentId: _requestedParentId, ...rest } = data;
        data = plan.parentId === undefined || plan.parentId === existing.parentId
          ? rest
          : { ...rest, parentId: plan.parentId };
      }
      if (data.parentId !== undefined && data.parentId !== existing.parentId) {
        await assertExecutionTaskParent(dbOrTx, existing.companyId, data.parentId);
      }
      if (existing.conversationAgentId) {
        if (data.scope !== undefined && data.scope !== "chat") {
          throw unprocessable("Conversation issues must keep scope 'chat'");
        }
        if ((data.assigneeAgentId !== undefined && data.assigneeAgentId !== existing.conversationAgentId)
          || data.assigneeUserId || data.conversationAgentId !== undefined || data.conversationUserId !== undefined
          || data.conversationProjectId !== undefined
          || (existing.conversationProjectId && data.projectId !== undefined && data.projectId !== existing.conversationProjectId)
          || data.conversationState !== undefined || data.conversationSessionGeneration !== undefined
          || data.conversationBoundaryCommentId !== undefined || data.status === "done" || data.status === "cancelled") {
          throw unprocessable("Conversation identity is fixed; finish the reply instead of completing or reassigning the conversation");
        }
      } else if (data.scope === "chat") {
        throw unprocessable("Non-conversation issues cannot have scope 'chat'");
      }

      const {
        labelIds: nextLabelIds,
        kvLabelsPatch,
        beforeLockedUpdate,
        blockedByIssueIds,
        actorAgentId,
        actorRunId,
        actorRunStopId,
        actorAuthSource,
        actorUserId,
        workflowControlledAssignment,
        expectedPersonalProjectResponsibleUserId,
        companyGuard,
        workspaceSelectionActor,
        expectedExecutionPolicy,
        expectedExecutionStageId,
        expectedExecutionStageAttemptId,
        expectedStatusVersion,
        expectedExecutionLock,
        parentDepthPolicy: _parentDepthPolicy,
        expectedParentId: _expectedParentId,
        // Creation provenance never changes after create.
        originIssueId: _originIssueId,
        ...issueData
      } = data;
      if (expectedExecutionStageAttemptId !== undefined && expectedExecutionStageId === undefined) {
        throw unprocessable("expectedExecutionStageAttemptId requires expectedExecutionStageId");
      }
      if (expectedStatusVersion !== undefined && (
        issueData.status !== "todo" || Object.keys(issueData).some(key => key !== "status") ||
        nextLabelIds !== undefined || kvLabelsPatch !== undefined || blockedByIssueIds !== undefined || expectedExecutionPolicy !== undefined || expectedExecutionStageId !== undefined || expectedExecutionStageAttemptId !== undefined
      )) {
        throw unprocessable("expectedStatusVersion requires a status-only backlog-to-todo promotion");
      }
      // An explicit edit claims the title, even if it keeps the same text.
      if (issueData.title !== undefined) issueData.titleNeedsGeneration = false;
      if (typeof issueData.title === "string" && issueData.title !== existing.title) {
        issueData.title = await secretSafeTaskTitle(dbOrTx as Db, {
          companyId: existing.companyId, title: issueData.title, issueId: existing.id,
          runIds: [actorRunId],
        });
      }
      if (
        issueData.assigneeAgentId !== undefined &&
        issueData.assigneeAgentId !== existing.assigneeAgentId
      ) {
        const externalBinding = await dbOrTx
          .select({ id: chatConversations.id })
          .from(chatConversations)
          .where(
            and(
              eq(chatConversations.companyId, existing.companyId),
              eq(chatConversations.issueId, existing.id),
            ),
          )
          .limit(1)
          .then((rows: Array<{ id: string }>) => rows[0] ?? null);
        if (externalBinding) {
          throw conflict(
            "Agent assignment cannot change while this task is bound to an external channel",
            {
              code: "chat_binding_agent_locked",
              conversationId: externalBinding.id,
            },
          );
        }
      }
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental({ db: dbOrTx })
      ).enableIsolatedWorkspaces;
      if (options.bindRuntimeSharedWorkspace) {
        const workspaceId = issueData.executionWorkspaceId ?? existing.executionWorkspaceId;
        if (!workspaceId) {
          throw unprocessable("Runtime workspace binding requires an existing shared workspace");
        }
        const [workspace] = await dbOrTx
          .select({ mode: executionWorkspaces.mode })
          .from(executionWorkspaces)
          .where(and(
            eq(executionWorkspaces.id, workspaceId),
            eq(executionWorkspaces.companyId, existing.companyId),
          ));
        if (
          workspace?.mode !== "shared_workspace" ||
          (issueData.executionWorkspacePreference ?? existing.executionWorkspacePreference) !== "reuse_existing" ||
          (issueData.executionWorkspaceSettings ?? existing.executionWorkspaceSettings)?.mode !== "shared_workspace"
        ) {
          throw unprocessable("Runtime workspace binding requires an existing shared workspace");
        }
      }
      // Warm sandbox continuity is runtime bookkeeping, independent of the
      // opt-in UI for creating isolated worktrees. Public updates still obey
      // the feature gate; only the internal shared-workspace binding bypasses it.
      if (!isolatedWorkspacesEnabled && !options.bindRuntimeSharedWorkspace) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }

      if (issueData.status) {
        assertTransition(existing.status, issueData.status);
      }

      const patch: Partial<typeof issues.$inferInsert> = {
        ...issueData,
        updatedAt: new Date(),
      };
      if (issueData.visibility === "private") {
        patch.privacyRootIssueId = existing.privacyRootIssueId ?? existing.id;
      } else if (issueData.visibility === "open") {
        patch.privacyRootIssueId = null;
      }
      if (issueData.projectId) {
        const selectedProject = await dbOrTx
          .select({ visibility: projects.visibility })
          .from(projects)
          .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, existing.companyId)))
          .then((rows: Array<{ visibility: string }>) => rows[0] ?? null);
        if (!selectedProject) throw notFound("Project not found");
        if (selectedProject.visibility === "private") {
          patch.visibility = "private";
          patch.privacyRootIssueId = existing.privacyRootIssueId ?? existing.id;
        }
      }
      if (existing.status !== "blocked" && issueData.status === "blocked") {
        patch.blockedTransitionAt = patch.updatedAt;
        patch.blockedOwnerNotifiedAt = null;
      } else if (
        existing.status === "blocked" &&
        issueData.status &&
        issueData.status !== "blocked"
      ) {
        patch.unblockDescriptor = null;
        patch.blockedTransitionAt = null;
        patch.blockedOwnerNotifiedAt = null;
      }
      if (issueData.requestDepth !== undefined) {
        patch.requestDepth = clampIssueRequestDepth(issueData.requestDepth);
      }

      const nextAssigneeAgentId =
        issueData.assigneeAgentId !== undefined
          ? issueData.assigneeAgentId
          : existing.assigneeAgentId;
      const nextAssigneeUserId =
        issueData.assigneeUserId !== undefined
          ? issueData.assigneeUserId
          : existing.assigneeUserId;

      if (nextAssigneeAgentId && nextAssigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (
        patch.status === "in_progress" &&
        !nextAssigneeAgentId &&
        !nextAssigneeUserId
      ) {
        throw unprocessable("in_progress issues require an assignee");
      }
      if (patch.status === "in_progress") {
        const dependencyReadiness =
          blockedByIssueIds === undefined
            ? (
                await listIssueDependencyReadinessMap(
                  dbOrTx,
                  existing.companyId,
                  [id],
                )
              ).get(id)
            : null;
        const unresolvedBlockerIssueIds =
          blockedByIssueIds !== undefined
            ? await listUnresolvedBlockerIssueIds(
                dbOrTx,
                existing.companyId,
                blockedByIssueIds,
              )
            : (dependencyReadiness?.unresolvedBlockerIssueIds ?? []);
        if (unresolvedBlockerIssueIds.length > 0) {
          const unresolvedBlockers = await listUnresolvedBlockerDetails(
            dbOrTx,
            existing.companyId,
            unresolvedBlockerIssueIds,
            dependencyReadiness?.pendingFinalizeBlockerIssueIds,
          );
          throw unprocessable("Issue is blocked by unresolved blockers", {
            unresolvedBlockerIssueIds,
            unresolvedBlockers,
          });
        }
      }
      const shouldValidateNextAssignee =
        Boolean(nextAssigneeAgentId) &&
        (issueData.assigneeAgentId !== undefined ||
          patch.status === "in_progress");
      if (shouldValidateNextAssignee) {
        await assertAssignableAgent(
          dbOrTx as Db,
          existing.companyId,
          nextAssigneeAgentId,
          { kind: "work" },
        );
      }
      if (issueData.assigneeUserId) {
        await assertAssignableUser(
          existing.companyId,
          issueData.assigneeUserId,
          dbOrTx,
        );
      }
      let nextProjectId =
        issueData.projectId !== undefined
          ? issueData.projectId
          : existing.projectId;
      const nextProjectWorkspaceId =
        issueData.projectWorkspaceId !== undefined
          ? issueData.projectWorkspaceId
          : existing.projectWorkspaceId;
      const nextExecutionWorkspaceId =
        issueData.executionWorkspaceId !== undefined
          ? issueData.executionWorkspaceId
          : existing.executionWorkspaceId;
      const nextExecutionWorkspacePreference =
        issueData.executionWorkspacePreference !== undefined
          ? issueData.executionWorkspacePreference
          : existing.executionWorkspacePreference;
      const nextExecutionWorkspaceSettings =
        issueData.executionWorkspaceSettings !== undefined
          ? parseIssueExecutionWorkspaceSettings(
              issueData.executionWorkspaceSettings,
            )
          : parseIssueExecutionWorkspaceSettings(
              existing.executionWorkspaceSettings,
            );
      if (issueData.executionWorkspaceSettings !== undefined) {
        patch.executionWorkspaceSettings = nextExecutionWorkspaceSettings
          ? { ...nextExecutionWorkspaceSettings }
          : null;
      }
      if (nextProjectWorkspaceId) await assertValidProjectWorkspace(existing.companyId, null, nextProjectWorkspaceId, dbOrTx);
      if (nextExecutionWorkspaceId) await assertValidExecutionWorkspace(existing.companyId, null, nextExecutionWorkspaceId, dbOrTx);
      if (
        isolatedWorkspacesEnabled &&
        issueData.executionWorkspaceSettings !== undefined
      ) {
        assertExplicitPinnedWorktreeIssueRunnable({
          projectId: nextProjectId ?? null,
          projectWorkspaceId: nextProjectWorkspaceId ?? null,
          executionWorkspaceId: nextExecutionWorkspaceId ?? null,
          executionWorkspacePreference:
            nextExecutionWorkspacePreference ?? null,
          executionWorkspaceSettings: issueData.executionWorkspaceSettings,
        });
      }

      applyStatusSideEffects(issueData.status, patch);
      if (issueData.status && issueData.status !== "done") {
        patch.completedAt = null;
      }
      if (issueData.status && issueData.status !== "cancelled") {
        patch.cancelledAt = null;
      }
      if (issueData.status && issueData.status !== "in_progress") {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }
      if (
        (issueData.assigneeAgentId !== undefined &&
          issueData.assigneeAgentId !== existing.assigneeAgentId) ||
        (issueData.assigneeUserId !== undefined &&
          issueData.assigneeUserId !== existing.assigneeUserId)
      ) {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }

      const runUpdate = async (tx: any) => {
        const changesPrivacy = issueData.visibility !== undefined || issueData.parentId !== undefined || issueData.projectId !== undefined || issueData.channelId !== undefined;
        if (changesPrivacy) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${existing.companyId}`}, 0))`);
        if (issueData.parentId) await assertParentInCompany(tx, existing.companyId, issueData.parentId);
        if (lockedParentPlan && issueData.parentId !== undefined) {
          const relocked = await planIssueParentChange(tx, existing, lockedParentPlan.requestedParentId, lockedParentPlan.policy);
          const relockedParentId = relocked.parentId === undefined ? existing.parentId : relocked.parentId;
          if (relockedParentId !== lockedParentPlan.plannedParentId) {
            throw conflict("The task tree changed while this move was checked. Read the tasks again and retry.", {
              code: "issue_parent_placement_changed",
            });
          }
        }
        // The receipt baseline must be read under the same row lock as the
        // write. Otherwise a concurrent update can be mistaken for a change
        // made by this request.
        const receiptExisting = await tx
          .select()
          .from(issues)
          .where(idPredicate)
          .for("update")
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!receiptExisting) return null;
        if (Object.keys(issueData).length || nextLabelIds !== undefined || blockedByIssueIds !== undefined) await assertAgentInteraction(tx as unknown as Db, {
          companyId: receiptExisting.companyId, actorAgentId, operation: "edit", issueId: id,
          texts: [
            ...(issueData.title !== undefined && issueData.title !== receiptExisting.title ? [issueData.title] : []),
            ...(issueData.description !== undefined && issueData.description !== receiptExisting.description ? [issueData.description ?? ""] : []),
          ], lock: true,
        });
        if (patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined) {
          await assertAgentInteraction(tx as unknown as Db, {
            companyId: receiptExisting.companyId, actorAgentId, operation: "assign", issueId: id,
            targetAgentId: patch.assigneeAgentId === undefined ? receiptExisting.assigneeAgentId : patch.assigneeAgentId,
            assigneeUserId: patch.assigneeUserId === undefined ? receiptExisting.assigneeUserId : patch.assigneeUserId,
            lock: true,
          });
        }
        if (issueData.executionState !== undefined) {
          const previousParticipant = parseObject(parseObject(receiptExisting.executionState).currentParticipant);
          const nextParticipant = parseObject(parseObject(issueData.executionState).currentParticipant);
          if ((nextParticipant.agentId || nextParticipant.userId)
            && (nextParticipant.agentId !== previousParticipant.agentId || nextParticipant.userId !== previousParticipant.userId
              || parseObject(issueData.executionState).status !== parseObject(receiptExisting.executionState).status)) {
            await assertAgentInteraction(tx, { companyId: receiptExisting.companyId, actorAgentId, operation: "assign",
              targetAgentId: typeof nextParticipant.agentId === "string" ? nextParticipant.agentId : null,
              assigneeUserId: typeof nextParticipant.userId === "string" ? nextParticipant.userId : null, lock: true });
          }
        }
        if (issueData.parentId !== undefined && issueData.parentId !== receiptExisting.parentId) {
          for (const parentId of new Set([receiptExisting.parentId, issueData.parentId, privacySourceParentId])) {
            if (parentId) await assertAgentInteraction(tx as unknown as Db, {
              companyId: receiptExisting.companyId, actorAgentId, operation: "edit", issueId: parentId, lock: true,
            });
          }
        }
        // Only a run the caller did not check is protected. A lock released in
        // between (for example by the route's own confirmed Stop) is fine.
        if (expectedExecutionLock && (
          (receiptExisting.executionRunId && receiptExisting.executionRunId !== expectedExecutionLock.executionRunId) ||
          (receiptExisting.checkoutRunId && receiptExisting.checkoutRunId !== expectedExecutionLock.checkoutRunId)
        )) {
          throw conflict("The task's execution changed while this status change was checked. Read the task again and retry.", {
            code: "issue_execution_lock_changed",
          });
        }
        if (kvLabelsPatch !== undefined) {
          const existingLegacyMap = await labelMapForIssues(tx, [id]);
          const mergedBase = mergeLegacyLabelsIntoKvLabels(
            receiptExisting.kvLabels ?? {},
            existingLegacyMap.get(id) ?? [],
          );
          patch.kvLabels = mergeIssueKvLabelsOrThrow(
            mergedBase,
            kvLabelsPatch,
          );
        }
        if (beforeLockedUpdate) {
          await beforeLockedUpdate(tx, receiptExisting, patch);
        }
        if (issueData.executionPolicy !== undefined) assertQualityReviewPolicyMutation({ previousPolicy: receiptExisting.executionPolicy, nextPolicy: issueData.executionPolicy, actorAgentId, actorUserId });
        if ((patch.status ?? receiptExisting.status) === "done" &&
            (receiptExisting.status !== "done" || issueData.executionPolicy !== undefined)) {
          await assertRequiredQualityReviewComplete(tx as Db, { ...receiptExisting, executionPolicy: issueData.executionPolicy === undefined ? receiptExisting.executionPolicy : issueData.executionPolicy }, true);
        }
        if (expectedStatusVersion !== undefined && (
          receiptExisting.statusVersion !== expectedStatusVersion || receiptExisting.status !== "backlog"
        )) {
          throw conflict("The task status or assignment changed. Read the task again before starting work.", {
            code: "issue_status_version_changed",
          });
        }
        if (expectedStatusVersion !== undefined) {
          const policy = normalizeIssueExecutionPolicy(receiptExisting.executionPolicy ?? null);
          const transition = applyIssueExecutionPolicyTransition({
            issue: receiptExisting,
            policy,
            previousPolicy: policy,
            requestedStatus: "todo",
            requestedAssigneePatch: {},
            actor: { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
            allowBoardOverride: workspaceSelectionActor?.type === "board" && workspaceSelectionActor.source !== "mcp_oauth",
          });
          if (transition.decision ||
            (transition.patch.status !== undefined && transition.patch.status !== "todo") ||
            (transition.patch.assigneeAgentId !== undefined && transition.patch.assigneeAgentId !== receiptExisting.assigneeAgentId) ||
            (transition.patch.assigneeUserId !== undefined && transition.patch.assigneeUserId !== receiptExisting.assigneeUserId)) {
            throw unprocessable("expectedStatusVersion requires a status-only backlog-to-todo promotion");
          }
          Object.assign(patch, transition.patch);
        }
        const explicitWorkspaceFieldsChanged =
          issueData.executionWorkspaceId !== undefined ||
          issueData.projectWorkspaceId !== undefined ||
          issueData.executionWorkspacePreference !== undefined ||
          issueData.executionWorkspaceSettings !== undefined;
        if (explicitWorkspaceFieldsChanged) {
          Object.assign(patch, await executionWorkspaceService(tx as unknown as Db).prepareTaskWorkspaceUpdate({
            companyId: receiptExisting.companyId, issueId: receiptExisting.id, patch,
          }, tx));
        }
        if (expectedExecutionPolicy !== undefined && !isDeepStrictEqual(
          receiptExisting.executionPolicy ?? null,
          expectedExecutionPolicy,
        )) {
          throw conflict("The task execution settings changed. Try cancelling the monitor again.", {
            code: "execution_policy_changed",
          });
        }
        if (expectedExecutionStageId !== undefined) {
          assertExpectedExecutionStageMatch({
            executionState: receiptExisting.executionState,
            expectedStageId: expectedExecutionStageId,
            expectedStageAttemptId: expectedExecutionStageAttemptId,
            actor: { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
          });
        }
        if (changesPrivacy) {
          // Privacy inherited through task ancestry can authorize saved notices
          // on descendants as well as this task.
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId });
          const nextProjectId = issueData.projectId !== undefined ? issueData.projectId : receiptExisting.projectId;
          const [privacyProject] = nextProjectId ? await tx.select().from(projects)
            .where(and(eq(projects.id, nextProjectId), eq(projects.companyId, existing.companyId))) : [];
          if (privacyProject?.visibility === "private") {
            if (issueData.visibility === "open") {
              if (!privacyProject.personalOwnerUserId) throw unprocessable("Move this task out of its private project before making it public");
              patch.projectId = null;
            } else {
              patch.visibility = "private";
              patch.privacyRootIssueId = receiptExisting.privacyRootIssueId ?? receiptExisting.id;
            }
          }
          const nextChannelId = issueData.channelId !== undefined ? issueData.channelId : receiptExisting.channelId;
          const [privacyChannel] = nextChannelId ? await tx.select({ visibility: channels.visibility }).from(channels)
            .where(and(eq(channels.id, nextChannelId), eq(channels.companyId, existing.companyId))) : [];
          if (issueData.channelId && !privacyChannel) throw notFound("Channel not found");
          if (privacyChannel?.visibility === "private") {
            if (issueData.visibility === "open") {
              throw unprocessable("Move this task out of its private channel before making it public");
            }
            patch.visibility = "private";
            patch.privacyRootIssueId = receiptExisting.privacyRootIssueId ?? receiptExisting.id;
          }
          const privacyParentId = privacySourceParentId
            ?? (issueData.parentId !== undefined ? issueData.parentId : receiptExisting.privacyParentIssueId);
          const [privacyParent] = privacyParentId ? await tx.select().from(issues)
            .where(and(eq(issues.id, privacyParentId), eq(issues.companyId, existing.companyId))) : [];
          patch.privacyParentIssueId = privacyParent?.id ?? null;
          if (
            privacyParent &&
            (privacyParent.visibility === "private" ||
              (privacyParent.projectId &&
                await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(and(eq(projects.id, privacyParent.projectId), eq(projects.visibility, "private")))
                  .limit(1)
                  .then((rows: Array<{ id: string }>) => rows.length > 0)) ||
              (privacyParent.channelId &&
                await tx
                  .select({ id: channels.id })
                  .from(channels)
                  .where(
                    and(
                      eq(channels.id, privacyParent.channelId),
                      eq(channels.companyId, existing.companyId),
                      eq(channels.visibility, "private"),
                    ),
                  )
                  .limit(1)
                  .then((rows: Array<{ id: string }>) => rows.length > 0)))
          ) {
            if (issueData.visibility === "open") throw unprocessable("A task cannot be made public while it inherits private access");
            patch.visibility = "private";
            patch.privacyRootIssueId = privacyParent.privacyRootIssueId ?? privacyParent.id;
          } else if (issueData.visibility === "private" && !patch.privacyRootIssueId) {
            patch.privacyRootIssueId = receiptExisting.id;
          }
        }
        const effectiveNextProjectId = patch.projectId !== undefined ? patch.projectId : receiptExisting.projectId;
        if (effectiveNextProjectId !== receiptExisting.projectId && !explicitWorkspaceFieldsChanged) {
          Object.assign(
            patch,
            await executionWorkspaceService(tx as unknown as Db).reconcileProjectWorkspaceForProjectMove(
              {
                companyId: receiptExisting.companyId,
                task: receiptExisting,
                nextProjectId: effectiveNextProjectId ?? null,
                assigneeAgentId: nextAssigneeAgentId,
                assigneeAdapterOverrides:
                  issueData.assigneeAdapterOverrides !== undefined
                    ? issueData.assigneeAdapterOverrides
                    : receiptExisting.assigneeAdapterOverrides,
                executionPolicy:
                  issueData.executionPolicy !== undefined
                    ? issueData.executionPolicy
                    : receiptExisting.executionPolicy,
                isolatedWorkspacesEnabled,
              },
              tx,
            ),
          );
        }
        if (actorAgentId && actorRunId) {
          // Recheck under a run lock: a request admitted before Stop must not
          // commit a late Done after cancellation revoked its credentials.
          const actorRun = await assertAgentRunWriteAllowed(tx, receiptExisting.companyId, {
            agentId: actorAgentId, runId: actorRunId, stopId: actorRunStopId, source: actorAuthSource,
          });
          assertHandedOffRunTaskOwnership(actorRun, receiptExisting);
        }
        if (blockedByIssueIds !== undefined) {
          await assertOnboardingFirstTaskDependenciesAllowed(tx as Db, {
            companyId: receiptExisting.companyId,
            actorAgentId,
            actorRunId,
            blockedByIssueIds,
            parentIssueId: receiptExisting.parentId,
          });
        }
        if (actorAgentId && patch.status === "done") {
          const [review] = await tx.select({ id: toolActionRequests.id }).from(toolActionRequests).where(and(eq(toolActionRequests.companyId, existing.companyId), eq(toolActionRequests.issueId, id), inArray(toolActionRequests.status, ["pending", "approved", "executing"]))).limit(1);
          if (review) throw conflict("This task is waiting for a connection review. Finish unrelated work, then yield in_review without retrying the governed call.", { code: "tool_review_pending", actionRequestId: review.id });
        }

        const [previousEnrichedForLabels, previousRelationSummaries] = await Promise.all([
          nextLabelIds !== undefined
            ? withIssueLabels(tx, [receiptExisting], { omitWatchdog: true })
            : Promise.resolve([] as IssueWithLabels[]),
          blockedByIssueIds !== undefined
            ? getIssueRelationSummaryMap(existing.companyId, [id], tx)
            : Promise.resolve(new Map<string, IssueRelationSummaryMap>()),
        ]);
        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, existing.companyId);
        const [currentProjectGoalId, nextProjectGoalId] = await Promise.all([
          getProjectDefaultGoalId(tx, existing.companyId, existing.projectId),
          getProjectDefaultGoalId(
            tx,
            existing.companyId,
            issueData.projectId !== undefined
              ? issueData.projectId
              : existing.projectId,
          ),
        ]);

        if (typeof issueData.goalId === "string" && issueData.goalId.trim().length > 0) {
          const [ownedGoal] = await tx
            .select({ id: goals.id })
            .from(goals)
            .where(and(eq(goals.id, issueData.goalId), eq(goals.companyId, existing.companyId)))
            .limit(1);
          if (!ownedGoal) {
            throw unprocessable("Goal must belong to this company");
          }
        }

        patch.goalId = resolveNextIssueGoalId({
          currentProjectId: existing.projectId,
          currentGoalId: existing.goalId,
          currentProjectGoalId,
          projectId: issueData.projectId,
          goalId: issueData.goalId,
          projectGoalId: nextProjectGoalId,
          defaultGoalId: defaultCompanyGoal?.id ?? null,
        });
        const lockedNextAssigneeAgentId =
          patch.assigneeAgentId !== undefined
            ? patch.assigneeAgentId
            : receiptExisting.assigneeAgentId;
        const lockedNextAssigneeUserId =
          patch.assigneeUserId !== undefined
            ? patch.assigneeUserId
            : receiptExisting.assigneeUserId;
        const lockedNextStatus = patch.status ?? receiptExisting.status;
        const claimedResponsibleUserId = resolveResponsibleUserIdForAssignmentUpdate({
          previousAssigneeAgentId: receiptExisting.assigneeAgentId,
          previousAssigneeUserId: receiptExisting.assigneeUserId,
          nextAssigneeAgentId: lockedNextAssigneeAgentId ?? null,
          nextAssigneeUserId: lockedNextAssigneeUserId ?? null,
          nextStatus: lockedNextStatus,
          previousResponsibleUserId: receiptExisting.responsibleUserId,
          explicitResponsibleUserId: issueData.responsibleUserId,
          actorUserId,
          actorAgentId,
          conversationAgentId: receiptExisting.conversationAgentId,
          originKind: receiptExisting.originKind,
          workflowControlledAssignment,
        });
        if (claimedResponsibleUserId !== undefined) {
          patch.responsibleUserId = claimedResponsibleUserId;
        }
        if (expectedPersonalProjectResponsibleUserId !== undefined) {
          const lockedResponsibleUserId =
            claimedResponsibleUserId !== undefined
              ? claimedResponsibleUserId
              : (issueData.responsibleUserId !== undefined
                  ? issueData.responsibleUserId
                  : receiptExisting.responsibleUserId);
          if (
            receiptExisting.projectId !== null ||
            (lockedResponsibleUserId !== null &&
              lockedResponsibleUserId !== expectedPersonalProjectResponsibleUserId)
          ) {
            throw conflict(
              "Task assignment or project changed while resolving personal private project",
            );
          }
        }
        if ((issueData.assigneeAgentId !== undefined && issueData.assigneeAgentId !== receiptExisting.assigneeAgentId)
          || (issueData.assigneeUserId !== undefined && issueData.assigneeUserId !== receiptExisting.assigneeUserId)) {
          patch.statusVersion = sql`${issues.statusVersion} + 1` as unknown as number;
          // Invalidate human direction at the common assignment boundary, including
          // plugin/service writes that do not go through HTTP run cancellation.
          // Keep the requester attribution for audit; cancellation revokes its use.
          const affectedWakes = await tx.select({ agentId: agentWakeupRequests.agentId }).from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, receiptExisting.companyId), eq(agentWakeupRequests.requestedByActorType, "user"),
            sql`(${sql.raw(finishedIdleWake("agent_wakeup_requests"))}) IS NOT TRUE`,
            sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->>'taskId',
              ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'issueId',
              ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'taskId') = ${id}`,
          )).for("update");
          for (const agentId of new Set<string>(affectedWakes.map((wake: { agentId: string }) => wake.agentId)))
            await notifyStrandedAgentStatus(tx, { companyId: receiptExisting.companyId, agentId });
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId });
          await tx.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
            .where(and(eq(agentWakeupRequests.companyId, receiptExisting.companyId),
              eq(agentWakeupRequests.requestedByActorType, "user"),
              sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->>'taskId',
                ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'issueId',
                ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'taskId') = ${id}`));
        }
        // Reasserting Blocked or changing its blockers is a fresh decision even
        // when the status string stays the same. Invalidate recovery's prior
        // status receipt without treating comment recency as blocking intent.
        if (receiptExisting.status === "blocked" &&
            (issueData.status === "blocked" ||
              (issueData.status === undefined &&
                (blockedByIssueIds !== undefined || issueData.unblockDescriptor !== undefined)))) {
          patch.statusVersion = sql`${issues.statusVersion} + 1` as unknown as number;
        }
        if (patch.status !== undefined || patch.completedAt !== undefined || patch.cancelledAt !== undefined) {
          await notifyNativeHarnessBackupExpiration(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status)
          || patch.completedAt !== undefined || patch.cancelledAt !== undefined
          || issueData.parentId !== undefined || issueData.executionWorkspaceId !== undefined) {
          await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
          if (issueData.parentId !== undefined && receiptExisting.parentId && receiptExisting.parentId !== issueData.parentId) {
            await notifyTerminalWorkspaceWork(tx, `issue:${receiptExisting.parentId}`);
          }
        }
        await notifyIssueAttentionRetentionWork(tx, { companyId: receiptExisting.companyId, issueId: id, parentId: patch.parentId, originKind: patch.originKind, originId: patch.originId });
        if (patch.status !== undefined || patch.hiddenAt !== undefined) {
          await notifyMergeConfirmationWork(tx, { companyId: receiptExisting.companyId, issueId: id });
          const prevTerminal = receiptExisting.status === "done" || receiptExisting.status === "cancelled";
          const nextStatus = typeof patch.status === "string" ? patch.status : receiptExisting.status;
          const nextTerminal = nextStatus === "done" || nextStatus === "cancelled";
          if (prevTerminal !== nextTerminal || patch.hiddenAt !== undefined) {
            const mentionedObjects = await tx.selectDistinct({ objectId: externalObjectMentions.objectId })
              .from(externalObjectMentions)
              .where(and(
                eq(externalObjectMentions.companyId, receiptExisting.companyId),
                eq(externalObjectMentions.sourceIssueId, id),
                isNotNull(externalObjectMentions.objectId),
              ));
            for (const mention of mentionedObjects) {
              await notifyExternalObjectRefresh(tx, receiptExisting.companyId, mention.objectId!);
            }
          }
        }
        if (patch.status !== undefined || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined
          || patch.hiddenAt !== undefined || patch.conversationAgentId !== undefined || patch.parentId !== undefined
          || patch.executionState !== undefined || patch.executionRunId !== undefined || patch.checkoutRunId !== undefined
          || blockedByIssueIds !== undefined) {
          // A moved task can unblock its old parent, whose rows do not change.
          await notifyRunDispatch(tx, patch.parentId !== undefined && patch.parentId !== receiptExisting.parentId
            ? { companyId: receiptExisting.companyId, everyTask: true } : { companyId: receiptExisting.companyId, issueId: id });
          await notifyDeferredExecutionEligibility(tx, { companyId: receiptExisting.companyId });
          await notifyActiveRunSilence(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyRoutineExecutionStatus(tx, id);
        }
        if (patch.monitorNextCheckAt !== undefined || (receiptExisting.monitorNextCheckAt &&
          (patch.status !== undefined || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined))) {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        }
        if (patch.status !== undefined || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined) {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
        }
        if (patch.status === "done" || patch.status === "cancelled") {
          await notifyDecisionTargetWork(tx, `issue:${id}`);
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status) ||
            (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== receiptExisting.assigneeAgentId) ||
            (patch.executionState !== undefined && parseObject(receiptExisting.executionState).status === "pending" &&
              parseObject(patch.executionState).status !== "pending")) {
          await notifyChatResponseAvailability(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.status !== undefined && patch.status !== receiptExisting.status) {
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.hiddenAt === null && receiptExisting.hiddenAt !== null) {
          await notifyChatRunMilestones(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.hiddenAt !== undefined || patch.harnessKind !== undefined || patch.conversationAgentId !== undefined) {
          await notifyApprovalWork(tx, receiptExisting.companyId);
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status)
          || (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== receiptExisting.assigneeAgentId)
          || (patch.executionRunId !== undefined && patch.executionRunId !== receiptExisting.executionRunId)
          || (patch.checkoutRunId !== undefined && patch.checkoutRunId !== receiptExisting.checkoutRunId)) {
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.status !== undefined || patch.executionState !== undefined || patch.executionRunId !== undefined
          || patch.monitorNextCheckAt !== undefined || patch.hiddenAt !== undefined || patch.originKind !== undefined
          || patch.originId !== undefined || patch.conversationAgentId !== undefined || patch.assigneeAgentId !== undefined
          || patch.assigneeUserId !== undefined || blockedByIssueIds !== undefined) {

          const affectsDependents = patch.status !== undefined && patch.status !== receiptExisting.status
            && (patch.status === "done" || receiptExisting.status === "done");
          await notifyExternalConversationSettlement(tx, { companyId: receiptExisting.companyId,
            issueId: affectsDependents ? undefined : id });
        }
        if (patch.status !== undefined || patch.statusVersion !== undefined || patch.executionState !== undefined
          || patch.executionRunId !== undefined || patch.checkoutRunId !== undefined
          || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined || blockedByIssueIds !== undefined) {
          await notifyNativeRecoveryNotices(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeRunProjection(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeResultCommit(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeWorkspaceFinalization(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeStatusReassessment(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.originKind !== undefined || patch.originRunId !== undefined || patch.originId !== undefined) {
          await notifyRoutineExecutionStatus(tx, id);
        }
        const updated = await tx
          .update(issues)
          .set(patch)
          .where(idPredicate)
          .returning()
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!updated) return null;
        if (explicitWorkspaceFieldsChanged && workspaceSelectionActor && updated.workspaceBindingRevision !== receiptExisting.workspaceBindingRevision) {
          await executionWorkspaceService(tx as unknown as Db).assertTaskWorkspaceUpdateAccess({
            task: updated, actor: workspaceSelectionActor,
          }, tx);
        }
        if (issueData.description !== undefined) await attachOwnedDraftImages(tx, updated, updated.description,
          { userId: actorUserId, agentId: actorAgentId });
        if (changesPrivacy && updated.visibility === "private") {
          // Creation and tree changes hold the same company lock. No child can
          // slip into the tree between discovering descendants and protecting them.
          const protectedRows = await tx.execute(sql`with recursive descendants as (
            select i.id, i.parent_id, i.privacy_parent_issue_id from issues i
              where i.id = ${updated.id} and i.company_id = ${updated.companyId}
            union
            select i.id, i.parent_id, i.privacy_parent_issue_id from issues i join descendants p
              on i.parent_id = p.id or i.privacy_parent_issue_id = p.id
              where i.company_id = ${updated.companyId}
          ) update issues i set visibility = 'private',
              privacy_root_issue_id = ${updated.privacyRootIssueId ?? updated.id},
              privacy_parent_issue_id = coalesce(i.privacy_parent_issue_id, i.parent_id), updated_at = now()
            from descendants d where i.id = d.id and i.id <> ${updated.id} returning i.id`);
          if (protectedRows.length) {
            const descendants = await tx.select().from(issues).where(inArray(issues.id, protectedRows.map((row: { id: string }) => row.id)));
            for (const descendant of descendants) await ensureAssignmentIssueAccessGrant(tx, descendant, null, {
              agentId: actorAgentId ?? null, userId: actorUserId ?? null,
            });
          }
        }
        await ensureAssignmentIssueAccessGrant(tx, updated, receiptExisting, {
          agentId: actorAgentId ?? null,
          userId: actorUserId ?? null,
        });
        await ensurePreviousResponsibleUserAccessGrant(tx, updated, receiptExisting, {
          agentId: actorAgentId ?? null,
          userId: actorUserId ?? null,
        });
        await recordChatCompletion(tx, receiptExisting, updated, { userId: actorUserId, runId: actorRunId });
        // An operator explicitly choosing a disposition owns that decision,
        // including choosing In Review while the conversation is Idle.
        if (actorUserId && issueData.status !== undefined) {
          await tx.update(chatConversations).set({ state: "active", updatedAt: new Date() })
            .where(and(eq(chatConversations.companyId, updated.companyId), eq(chatConversations.issueId, updated.id),
              eq(chatConversations.state, "waiting"), sql`exists (select 1 from chat_endpoints e
                where e.id = ${chatConversations.endpointId} and e.company_id = ${chatConversations.companyId} and e.provider = 'slack')`));
        }
        if (updated.assigneeAgentId !== existing.assigneeAgentId || updated.assigneeUserId !== existing.assigneeUserId) {
          const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
          await issueThreadInteractionService(tx).expireConnectionIntentsForOwnershipChange(updated);
        }
        if (existing.status !== updated.status) {
          if (
            (existing.status === "done" || existing.status === "cancelled") &&
            updated.status !== "done" &&
            updated.status !== "cancelled"
          ) {
            const terminalWorkspaces = await tx
              .select({ id: executionWorkspaces.id })
              .from(executionWorkspaces)
              .where(
                and(
                  eq(executionWorkspaces.companyId, updated.companyId),
                  eq(executionWorkspaces.sourceIssueId, updated.id),
                  eq(executionWorkspaces.status, "archived"),
                  like(executionWorkspaces.cleanupReason, "issue_terminal%"),
                ),
              );
            for (const workspace of terminalWorkspaces) {
              await logActivity(tx as unknown as Db, {
                companyId: updated.companyId,
                actorType: actorAgentId
                  ? "agent"
                  : actorUserId
                    ? "user"
                    : "system",
                actorId: actorAgentId ?? actorUserId ?? "issue_service",
                agentId: actorAgentId ?? null,
                action: "execution_workspace.source_issue_reopened",
                entityType: "execution_workspace",
                entityId: workspace.id,
                details: {
                  sourceIssueId: updated.id,
                  previousIssueStatus: existing.status,
                  nextIssueStatus: updated.status,
                  workspaceAction: "left_archived",
                },
              });
            }
          }
          if (updated.status === "done" || updated.status === "cancelled") {
            // Every terminal transition funnels through here, including direct
            // service callers (tree control, recovery)
            // that never touch the HTTP routes. Governed cards expire; ordinary
            // historical questions remain answerable after completion.
            // Dynamic import breaks the module
            // cycle (issue-thread-interactions.js imports issueService).
            const { issueThreadInteractionService } =
              await import("./issue-thread-interactions.js");
            // Stop live question requests independently of card expiry. A
            // historical question retained in the feed must not keep its
            // source run waiting after the task closes.
            const pendingQuestions = await tx
              .select()
              .from(issueThreadInteractions)
              .where(and(
                eq(issueThreadInteractions.companyId, updated.companyId),
                eq(issueThreadInteractions.issueId, updated.id),
                eq(issueThreadInteractions.kind, "ask_user_questions"),
                eq(issueThreadInteractions.status, "pending"),
              ));
            const expiredInteractions = await issueThreadInteractionService(
              tx,
            ).expirePendingInteractionsForTerminalIssue(updated, {
              agentId: actorAgentId ?? null,
              userId: actorUserId ?? null,
            });
            const {
              nativeQuestionCancellationIdentity,
              requestNativeQuestionRunCancellation,
            } = await import("./native-runtime/native-question-bridge.js");
            for (const interaction of pendingQuestions) {
              const nativeQuestion =
                nativeQuestionCancellationIdentity(interaction);
              if (nativeQuestion) {
                if (dbOrTx !== db && !postCommitActions) {
                  throw new Error(
                    "Terminal native question updates in an external transaction require a post-commit action queue",
                  );
                }
                const runId = await requestNativeQuestionRunCancellation(
                  tx,
                  nativeQuestion,
                  { kind: "issue_terminal", issueStatus: updated.status },
                );
                if (runId) {
                  queuedPostCommitActions.push({
                    type: "cancel_native_question_run",
                    runId,
                    issueId: updated.id,
                    issueStatus: updated.status,
                  });
                }
              }
            }
            for (const interaction of expiredInteractions) {
              await logActivity(tx as unknown as Db, {
                companyId: updated.companyId,
                actorType: actorAgentId
                  ? "agent"
                  : actorUserId
                    ? "user"
                    : "system",
                actorId: actorAgentId ?? actorUserId ?? "issue_service",
                agentId: actorAgentId ?? null,
                action: "issue.thread_interaction_expired",
                entityType: "issue",
                entityId: updated.id,
                details: {
                  identifier: updated.identifier ?? null,
                  interactionId: interaction.id,
                  interactionKind: interaction.kind,
                  interactionStatus: interaction.status,
                  source: "issue.status_transition.issue_closed",
                  result: interaction.result ?? null,
                },
              });
            }
          }
        }
        if (nextLabelIds !== undefined) {
          const explicitTagKeys = kvLabelsPatch
            ? new Set(
                Object.entries(kvLabelsPatch)
                  .filter(([, value]) => value === "")
                  .map(([key]) => key),
              )
            : undefined;
          updated.kvLabels = await syncIssueLabels(
            updated.id,
            existing.companyId,
            nextLabelIds,
            tx,
            {
              currentKvLabels: updated.kvLabels ?? {},
              preserveTagKeys: explicitTagKeys,
            },
          );
          if (explicitTagKeys && explicitTagKeys.size > 0) {
            await syncLegacyIssueLabelsFromKv(
              updated.id,
              existing.companyId,
              updated.kvLabels ?? {},
              tx,
            );
          }
        } else if (kvLabelsPatch !== undefined) {
          await syncLegacyIssueLabelsFromKv(
            updated.id,
            existing.companyId,
            updated.kvLabels ?? {},
            tx,
          );
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            updated.id,
            existing.companyId,
            blockedByIssueIds,
            {
              agentId: actorAgentId ?? null,
              userId: actorUserId ?? null,
            },
            tx,
          );
        }
        const enteredBlocked = updated.status === "blocked" && receiptExisting.status !== "blocked";
        emitTaskStatusTransitionAfterCommit({
          companyId: updated.companyId,
          taskId: updated.id,
          previousStatus: receiptExisting.status,
          nextStatus: updated.status,
          parentId: updated.parentId,
          conversationAgentId: updated.conversationAgentId,
          actorAgentId,
          actorUserId,
          unblockDescriptor: updated.unblockDescriptor,
          taskCreatedByUserId: updated.createdByUserId,
          taskResponsibleUserId: updated.responsibleUserId,
          runOwnerUserId: actorUserId,
          hasOpenBlockers: enteredBlocked && await hasUnfinishedBlockers(tx, updated),
        });
        if (
          issueData.executionWorkspaceSettings !== undefined &&
          nextExecutionWorkspaceId &&
          nextExecutionWorkspacePreference === "reuse_existing"
        ) {
          const workspace = await tx
            .select({
              id: executionWorkspaces.id,
              metadata: executionWorkspaces.metadata,
            })
            .from(executionWorkspaces)
            .where(
              and(
                eq(executionWorkspaces.id, nextExecutionWorkspaceId),
                eq(executionWorkspaces.companyId, existing.companyId),
              ),
            )
            .then(
              (rows: Array<{ id: string; metadata: unknown }>) =>
                rows[0] ?? null,
            );
          if (workspace) {
            await tx
              .update(executionWorkspaces)
              .set({
                metadata: mergeExecutionWorkspaceConfig(
                  (workspace.metadata as Record<string, unknown> | null) ??
                    null,
                  buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(
                    nextExecutionWorkspaceSettings,
                  ),
                ),
                updatedAt: new Date(),
              })
              .where(eq(executionWorkspaces.id, workspace.id));
          }
        }
        const [enriched] =
          omitLabelsAndWatchdog && nextLabelIds === undefined
            ? [
                (({ claimTokenHash: _omittedClaimTokenHash, ...rest }) => ({
                  ...rest,
                  kvLabels: updated.kvLabels ?? {},
                }))(updated) as unknown as IssueWithLabels,
              ]
            : await withIssueLabels(tx, [updated], {
                omitWatchdog: omitLabelsAndWatchdog,
              });
        if (
          !updated.conversationAgentId &&
          (receiptExisting.status !== updated.status ||
            receiptExisting.priority !== updated.priority ||
            receiptExisting.assigneeAgentId !== updated.assigneeAgentId ||
            receiptExisting.assigneeUserId !== updated.assigneeUserId ||
            receiptExisting.title !== updated.title)
        ) {
          const coordIssueRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordIssueRes.newlySatisfiedRecordRequirementIds.length > 0) {
            queuedPostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordIssueRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        const nextBlockedByIssueIds =
          blockedByIssueIds === undefined
            ? undefined
            : [...new Set(blockedByIssueIds)].sort();
        const changes = buildIssueChanges(
          receiptExisting as unknown as Record<string, unknown>,
          updated as unknown as Record<string, unknown>,
          {
            ...(nextLabelIds !== undefined
              ? {
                  labelIds: {
                    from: previousEnrichedForLabels[0]?.labelIds ?? [],
                    to: enriched.labelIds,
                  },
                }
              : {}),
            ...(nextBlockedByIssueIds !== undefined
              ? {
                  blockedByIssueIds: {
                    from: (
                      previousRelationSummaries.get(id)?.blockedBy ?? []
                    ).map((relation) => relation.id),
                    to: nextBlockedByIssueIds,
                  },
                }
              : {}),
          },
        );
        if (
          (issueData.status === "done" || issueData.status === "cancelled") &&
          existing.status !== issueData.status &&
          existing.originKind ===
            RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation
        ) {
          const parsedIncident = parseIssueGraphLivenessIncidentKey(
            existing.originId,
          );
          if (
            parsedIncident?.issueId &&
            parsedIncident.companyId === existing.companyId
          ) {
            await notifyExternalConversationSettlement(tx, { companyId: existing.companyId, issueId: parsedIncident.issueId });
            await tx
              .delete(issueRelations)
              .where(
                and(
                  eq(issueRelations.companyId, existing.companyId),
                  eq(issueRelations.issueId, existing.id),
                  eq(issueRelations.relatedIssueId, parsedIncident.issueId),
                  eq(issueRelations.type, "blocks"),
                ),
              );
          }
        }
        if (
          actorUserId &&
          receiptExisting.status !== "done" &&
          updated.status === "done"
        ) {
          if (dbOrTx !== db && !postCommitActivityPublications) {
            throw new Error(
              "Human completion in an external transaction requires a post-commit activity queue",
            );
          }
          const now = new Date();
          const archiveState = await archiveInbox(
            updated.companyId,
            updated.id,
            actorUserId,
            now,
            undefined,
            tx,
          );
          const { publication } = await persistActivity(tx as unknown as Db, {
            companyId: updated.companyId,
            actorType: "user",
            actorId: actorUserId,
            action: "issue.inbox_archived",
            entityType: "issue",
            entityId: updated.id,
            details: {
              userId: actorUserId,
              archivedAt: archiveState.archivedAt,
              targetResolvedFrom: "responsible_user",
              source: "issue_status_done",
            },
          });
          activityPublications.push(publication);
        }
        const responseBase = omitLabelsAndWatchdog
          ? (({ labels: _labels, labelIds: _labelIds, watchdog: _watchdog, ...rest }) => rest)(enriched)
          : enriched;
        return {
          ...responseBase,
          ...(nextBlockedByIssueIds !== undefined
            ? { blockedByIssueIds: nextBlockedByIssueIds }
            : {}),
          changes,
        };
      };

      // The update locks the task row and then the actor's run row. Run-side
      // writers can hold the run row and wait on the task, so PostgreSQL may
      // pick this transaction as a deadlock victim. It rolled back entirely,
      // so run it again from the request's own state.
      const patchBeforeUpdate = { ...patch };
      const queuedPublicationCount = activityPublications.length;
      const queuedPostCommitActionCount = queuedPostCommitActions.length;
      const result = await (dbOrTx === db
        ? retryDeadlockVictim((attempt) => {
          if (attempt > 1) {
            for (const key of Object.keys(patch)) delete patch[key as keyof typeof patch];
            Object.assign(patch, patchBeforeUpdate);
            activityPublications.length = queuedPublicationCount;
            queuedPostCommitActions.length = queuedPostCommitActionCount;
          }
          return db.transaction(runUpdate);
        })
        : runUpdate(dbOrTx));
      if (dbOrTx === db && !postCommitActivityPublications) {
        for (const publication of ownedActivityPublications)
          publishActivity(publication);
      }
      if (dbOrTx === db && !postCommitActions) {
        await executeIssuePostCommitActions(db, ownedPostCommitActions);
      }
      return result ? withParentAdjustment(result, parentAdjustment) : result;
    },

    clearExecutionWorkspaceEnvironmentSelection: async (
      companyId: string,
      environmentId: string,
    ) => {
      const rows = await db
        .select({
          id: issues.id,
          executionWorkspaceSettings: issues.executionWorkspaceSettings,
        })
        .from(issues)
        .where(eq(issues.companyId, companyId));

      let cleared = 0;
      for (const row of rows) {
        const settings = parseIssueExecutionWorkspaceSettings(
          row.executionWorkspaceSettings,
          { includeEnvironmentId: true },
        );
        if (settings?.environmentId !== environmentId) continue;

        await db.transaction(async tx => {
          await tx
          .update(issues)
          .set({
            executionWorkspaceSettings: {
              ...settings,
              environmentId: null,
            },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, row.id));
        });
        cleared += 1;
      }

      return cleared;
    },

    remove: (id: string, actorAgentId?: string | null) =>
      db.transaction(async (tx) => {
        const [task] = await tx.select({ companyId: issues.companyId, parentId: issues.parentId,
          executionWorkspaceId: issues.executionWorkspaceId }).from(issues).where(eq(issues.id, id)).for("update");
        if (task) await assertAgentInteraction(tx, { companyId: task.companyId, actorAgentId,
          operation: "edit", issueId: id, lock: true });
        const attachmentAssetIds = await tx
          .select({ assetId: issueAttachments.assetId })
          .from(issueAttachments)
          .where(eq(issueAttachments.issueId, id));
        const issueDocumentIds = await tx
          .select({ documentId: issueDocuments.documentId })
          .from(issueDocuments)
          .where(eq(issueDocuments.issueId, id));

        let removedIssue;
        try {
          await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
          if (task?.parentId) await notifyTerminalWorkspaceWork(tx, `issue:${task.parentId}`);
          if (task?.executionWorkspaceId) await notifyTerminalWorkspaceWork(tx, `workspace:${task.executionWorkspaceId}`);
          await requestRestorePointDeletion(tx, { sourceIssueId: id });
          const [owner] = await tx.select({ companyId: issues.companyId }).from(issues).where(eq(issues.id, id));
          if (owner) {
            await notifyIssueAttentionRetentionWork(tx, { companyId: owner.companyId, issueId: id });
            await notifyExternalConversationSettlement(tx, { companyId: owner.companyId });
            const mentionedObjects = await tx.selectDistinct({ objectId: externalObjectMentions.objectId })
              .from(externalObjectMentions)
              .where(and(
                eq(externalObjectMentions.companyId, owner.companyId),
                eq(externalObjectMentions.sourceIssueId, id),
                isNotNull(externalObjectMentions.objectId),
              ));
            for (const mention of mentionedObjects) await notifyExternalObjectRefresh(tx, owner.companyId, mention.objectId!);
            await notifyApprovalWork(tx, owner.companyId);
          }
          await notifyDecisionTargetIssueRemoval(tx, id);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueTimers);
          // A deleted task releases its dependents and parent without changing their rows.
          await notifyRunDispatch(tx, owner ? { companyId: owner.companyId, everyTask: true } : undefined);
          if (owner) {
            await notifyDeferredExecutionEligibility(tx, owner);
            await notifyActiveRunSilence(tx, { companyId: owner.companyId, issueId: id });
          }
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyRoutineExecutionStatus(tx, id);
          if (owner) {
            await requestIssueConnectionContentDeletion(tx as unknown as Db, { companyId: owner.companyId, issueId: id, actorAgentId });
          }
          removedIssue = await tx
            .delete(issues)
            .where(eq(issues.id, id))
            .returning()
            .then((rows) => rows[0] ?? null);
        } catch (err) {
          // A foreign key to issues.id without a delete policy blocks the delete
          // and raises SQLSTATE 23503. Map it to a clear 409 instead of a bare
          // 500. This also covers the decisions table, whose NOT NULL references
          // to issues.id stay restricted on purpose.
          if (isForeignKeyViolation(err)) {
            throw conflict(
              "Issue cannot be deleted because another record still references it.",
            );
          }
          throw err;
        }

        if (removedIssue && attachmentAssetIds.length > 0) {
          await tx.delete(assets).where(
            inArray(
              assets.id,
              attachmentAssetIds.map((row) => row.assetId),
            ),
          );
        }

        if (removedIssue && issueDocumentIds.length > 0) {
          await tx.delete(documents).where(
            inArray(
              documents.id,
              issueDocumentIds.map((row) => row.documentId),
            ),
          );
        }

        if (!removedIssue) return null;
        const [enriched] = await withIssueLabels(tx, [removedIssue]);
        return enriched;
      }),

    checkout: async (
      id: string,
      agentId: string,
      expectedStatuses: string[],
      checkoutRunId: string | null,
      options: {
        blockedState?: { lastStatusDecisionId: string; statusVersion: number };
        actorUserId?: string | null;
        companyId?: string;
        includeLabels?: boolean;
      } = {},
    ): Promise<
      Awaited<ReturnType<typeof withIssueLabels>>[number] & {
        checkoutChanges?: {
          responsibleUserId: { from: string | null; to: string | null };
        };
      }
    > => {
      const companyId =
        options.companyId ??
        (
          await db
            .select({ companyId: issues.companyId })
            .from(issues)
            .where(eq(issues.id, id))
            .then((rows) => rows[0] ?? null)
        )?.companyId;
      if (!companyId) throw notFound("Issue not found");
      const now = new Date();
      const [, activePauseHold, dependencyReadiness] = await Promise.all([
        assertAssignableAgent(db, companyId, agentId, {
          kind: "work",
        }),
        treeControlSvc.getActivePauseHoldGate(companyId, id),
        listIssueDependencyReadinessMap(db, companyId, [id]),
      ]);
      if (
        activePauseHold &&
        !(await isTreeHoldInteractionCheckoutAllowed(
          companyId,
          checkoutRunId,
          activePauseHold,
        ))
      ) {
        throw conflict("Issue checkout blocked by active subtree pause hold", {
          issueId: id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
          securityPrinciples: [
            "Complete Mediation",
            "Fail Securely",
            "Secure Defaults",
          ],
        });
      }

      await clearStaleRunLocksIfTerminal(id, companyId);

      const readiness = dependencyReadiness.get(id);
      const unresolvedBlockerIssueIds =
        readiness?.unresolvedBlockerIssueIds ?? [];
      if (unresolvedBlockerIssueIds.length > 0) {
        const unresolvedBlockers = await listUnresolvedBlockerDetails(
          db,
          companyId,
          unresolvedBlockerIssueIds,
          readiness?.pendingFinalizeBlockerIssueIds,
        );
        throw unprocessable("Issue is blocked by unresolved blockers", {
          unresolvedBlockerIssueIds,
          unresolvedBlockers,
        });
      }

      const sameRunAssigneeCondition = checkoutRunId
        ? and(
            eq(issues.assigneeAgentId, agentId),
            or(
              isNull(issues.checkoutRunId),
              eq(issues.checkoutRunId, checkoutRunId),
            ),
          )
        : and(
            eq(issues.assigneeAgentId, agentId),
            isNull(issues.checkoutRunId),
          );
      const executionLockCondition = checkoutRunId
        ? or(
            isNull(issues.executionRunId),
            eq(issues.executionRunId, checkoutRunId),
          )
        : isNull(issues.executionRunId);
      const checkoutResult = await db.transaction(async tx => {
        await assertAgentInteraction(tx as unknown as Db, {
          companyId, actorAgentId: agentId, operation: "assign",
          issueId: id, targetAgentId: agentId, lock: true,
        });
        const checkoutPrevious = options.actorUserId
          ? await tx
              .select({
                assigneeAgentId: issues.assigneeAgentId,
                assigneeUserId: issues.assigneeUserId,
                responsibleUserId: issues.responsibleUserId,
                createdByUserId: issues.createdByUserId,
                conversationAgentId: issues.conversationAgentId,
                originKind: issues.originKind,
              })
              .from(issues)
              .where(and(eq(issues.id, id), eq(issues.companyId, companyId)))
              .for("update")
              .then((rows) => rows[0] ?? null)
          : null;
        const claimedResponsibleUserId = checkoutPrevious
          ? resolveResponsibleUserIdForAssignmentUpdate({
              previousAssigneeAgentId: checkoutPrevious.assigneeAgentId,
              previousAssigneeUserId: checkoutPrevious.assigneeUserId,
              nextAssigneeAgentId: agentId,
              nextAssigneeUserId: null,
              nextStatus: "in_progress",
              previousResponsibleUserId: checkoutPrevious.responsibleUserId,
              actorUserId: options.actorUserId,
              conversationAgentId: checkoutPrevious.conversationAgentId,
              originKind: checkoutPrevious.originKind,
            })
          : undefined;
        await Promise.all([
          notifyIssueAttentionRetentionWork(tx, { companyId, issueId: id }),
          notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors),
          notifyRunDispatch(tx, { companyId, issueId: id }),
          notifyDeferredExecutionEligibility(tx, { companyId }),
          notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers),
          notifyRoutineExecutionStatus(tx, id),
        ]);
        const row = await tx
          .update(issues)
          .set({
            assigneeAgentId: agentId,
            assigneeUserId: null,
            checkoutRunId,
            executionRunId: checkoutRunId,
            status: "in_progress",
            startedAt: now,
            updatedAt: now,
            ...(claimedResponsibleUserId !== undefined ? { responsibleUserId: claimedResponsibleUserId } : {}),
            ...(expectedStatuses.includes("blocked") ? {
              unblockDescriptor: sql`case when ${issues.status} = 'blocked' then null else ${issues.unblockDescriptor} end`,
              blockedTransitionAt: sql`case when ${issues.status} = 'blocked' then null else ${issues.blockedTransitionAt} end`,
              blockedOwnerNotifiedAt: sql`case when ${issues.status} = 'blocked' then null else ${issues.blockedOwnerNotifiedAt} end`,
            } : {}),
          })
          .where(
            and(
              eq(issues.id, id),
              eq(issues.companyId, companyId),
              inArray(issues.status, expectedStatuses),
              options.blockedState ? or(
                ne(issues.status, "blocked"),
                and(eq(issues.lastStatusDecisionId, options.blockedState.lastStatusDecisionId),
                  eq(issues.statusVersion, options.blockedState.statusVersion)),
              ) : undefined,
              or(isNull(issues.assigneeAgentId), sameRunAssigneeCondition),
              executionLockCondition,
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null);
        if (row && claimedResponsibleUserId !== undefined) {
          await ensurePreviousResponsibleUserAccessGrant(tx, row, checkoutPrevious, {
            userId: options.actorUserId ?? null,
          });
        }
        const responsibleUserChange =
          row &&
          claimedResponsibleUserId !== undefined &&
          checkoutPrevious != null &&
          row.responsibleUserId !== checkoutPrevious.responsibleUserId
            ? {
                from: checkoutPrevious.responsibleUserId,
                to: row.responsibleUserId,
              }
            : null;
        return { row, responsibleUserChange };
      }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));

      const formatCheckedOutIssue = async (row: typeof issues.$inferSelect) =>
        options.includeLabels === false
          ? {
              ...row,
              labelIds: [] as string[],
              labels: [] as Awaited<ReturnType<typeof withIssueLabels>>[number]["labels"],
            }
          : (await withIssueLabels(db, [row]))[0]!;

      if (checkoutResult.row) {
        const enriched = await formatCheckedOutIssue(checkoutResult.row);
        if (checkoutResult.responsibleUserChange) {
          return {
            ...enriched,
            checkoutChanges: {
              responsibleUserId: checkoutResult.responsibleUserChange,
            },
          };
        }
        return enriched;
      }

      const current = await db
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(and(eq(issues.id, id), eq(issues.companyId, companyId)))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Issue not found");

      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId == null &&
        (current.executionRunId == null ||
          current.executionRunId === checkoutRunId) &&
        checkoutRunId
      ) {
        const adopted = await db.transaction(async tx => {
          return tx
          .update(issues)
          .set({
            checkoutRunId,
            executionRunId: checkoutRunId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(issues.id, id),
              eq(issues.companyId, companyId),
              eq(issues.status, "in_progress"),
              eq(issues.assigneeAgentId, agentId),
              isNull(issues.checkoutRunId),
              or(
                isNull(issues.executionRunId),
                eq(issues.executionRunId, checkoutRunId),
              ),
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null);
        }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));
        if (adopted) {
          return formatCheckedOutIssue(adopted);
        }
      }

      if (
        checkoutRunId &&
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId &&
        current.checkoutRunId !== checkoutRunId
      ) {
        const staleAdoption = await adoptStaleCheckoutRun({
          issueId: id,
          actorAgentId: agentId,
          actorRunId: checkoutRunId,
          expectedCheckoutRunId: current.checkoutRunId,
        });
        if (staleAdoption.adopted) {
          const row = await db
            .select()
            .from(issues)
            .where(eq(issues.id, id))
            .then((rows) => rows[0] ?? null);
          if (!row) throw notFound("Issue not found");
          return formatCheckedOutIssue(row);
        }
      }

      // Adopt stale executionRunId — if the execution lock points to a terminal/missing run, clear it and proceed.
      // Only adopts when the caller's expectedStatuses guard still holds; preserves any existing assigneeUserId
      // and preserves the original startedAt when the issue is already in_progress.
      if (
        checkoutRunId &&
        current.executionRunId &&
        current.executionRunId !== checkoutRunId &&
        (current.assigneeAgentId === agentId || current.assigneeAgentId == null)
      ) {
        const executionRun = await db.select().from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, current.executionRunId)).then(rows => rows[0] ?? null);
        const stale = !executionRun || TERMINAL_HEARTBEAT_RUN_STATUSES.has(executionRun.status);
        if (stale && !isExplicitContinuationRetryClaim({ ...current, companyId }, executionRun)) {
          const now = new Date();
          const adoptionSet: Record<string, unknown> = {
            assigneeAgentId: agentId,
            checkoutRunId,
            executionRunId: checkoutRunId,
            executionAgentNameKey: null,
            executionLockedAt: now,
            status: "in_progress",
            updatedAt: now,
          };
          if (current.status !== "in_progress") {
            adoptionSet.startedAt = now;
          }
          const staleExecutionRunId = current.executionRunId;
          const adopted = await db.transaction(async tx => {
            await tx.execute(sql`select ${issues.id} from ${issues} where ${issues.id} = ${id}
              and ${issues.companyId} = ${companyId} for update`);
            if (await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
              { companyId, runId: staleExecutionRunId, issueId: id })) return null;
            await Promise.all([
              notifyIssueAttentionRetentionWork(tx, { companyId, issueId: id }),
              notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors),
              notifyRunDispatch(tx, { companyId }),
              notifyDeferredExecutionEligibility(tx, { companyId }),
              notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers),
              notifyRoutineExecutionStatus(tx, id),
            ]);
            return tx
              .update(issues)
              .set(adoptionSet)
              .where(
                and(
                  eq(issues.id, id),
                  eq(issues.companyId, companyId),
                  inArray(issues.status, expectedStatuses),
                  eq(issues.executionRunId, staleExecutionRunId),
                  or(
                    isNull(issues.assigneeAgentId),
                    eq(issues.assigneeAgentId, agentId),
                  ),
                ),
              )
              .returning()
              .then((rows) => rows[0] ?? null);
          }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));
          if (adopted) {
            return formatCheckedOutIssue(adopted);
          }
        }
      }

      // If this run already owns it and it's in_progress, return it (no self-409)
      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        sameRunLock(current.checkoutRunId, checkoutRunId)
      ) {
        const row = await db
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!row) throw notFound("Issue not found");
        return formatCheckedOutIssue(row);
      }

      throw conflict("Issue checkout conflict", {
        issueId: current.id,
        status: current.status,
        assigneeAgentId: current.assigneeAgentId,
        checkoutRunId: current.checkoutRunId,
        executionRunId: current.executionRunId,
      });
    },

    assertCheckoutOwner: async (
      id: string,
      actorAgentId: string,
      actorRunId: string | null,
    ) => {
      await clearExecutionRunIfTerminal(id);
      await clearCheckoutRunIfTerminal(id);
      const loadCurrent = () =>
        db
          .select({
            id: issues.id,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
      const current = await loadCurrent();

      if (!current) throw notFound("Issue not found");

      const resolveSameRunOwnership = (candidate: {
        id: string;
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => {
        if (
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          sameRunLock(candidate.checkoutRunId, actorRunId)
        ) {
          return { ...candidate, adoptedFromRunId: null as string | null };
        }
        return null;
      };

      const canAdoptUnownedCheckout = (candidate: {
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) =>
        actorRunId &&
        candidate.status === "in_progress" &&
        candidate.assigneeAgentId === actorAgentId &&
        candidate.checkoutRunId == null &&
        (candidate.executionRunId == null ||
          candidate.executionRunId === actorRunId);

      const resolveOwnership = async (candidate: {
        id: string;
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => {
        const sameRunOwnership = resolveSameRunOwnership(candidate);
        if (sameRunOwnership)
          return { ownership: sameRunOwnership, latest: null };

        if (canAdoptUnownedCheckout(candidate)) {
          const adopted = await adoptUnownedCheckoutRun({
            issueId: id,
            actorAgentId,
            actorRunId: actorRunId!,
          });

          if (adopted) {
            return {
              ownership: {
                ...adopted,
                adoptedFromRunId: null as string | null,
              },
              latest: null,
            };
          }
        }

        if (
          actorRunId &&
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          candidate.checkoutRunId &&
          candidate.checkoutRunId !== actorRunId
        ) {
          const previousCheckoutRunId = candidate.checkoutRunId;
          const staleAdoption = await adoptStaleCheckoutRun({
            issueId: id,
            actorAgentId,
            actorRunId,
            expectedCheckoutRunId: previousCheckoutRunId,
          });

          if (staleAdoption.adopted) {
            return {
              ownership: {
                ...staleAdoption.adopted,
                adoptedFromRunId: previousCheckoutRunId,
              },
              latest: null,
            };
          }

          if (staleAdoption.latest) {
            const latestOwnership = resolveSameRunOwnership(
              staleAdoption.latest,
            );
            if (latestOwnership)
              return {
                ownership: latestOwnership,
                latest: staleAdoption.latest,
              };
            return { ownership: null, latest: staleAdoption.latest };
          }
        }

        return { ownership: null, latest: null };
      };

      const resolved = await resolveOwnership(current);
      if (resolved.ownership) return resolved.ownership;

      const latest = resolved.latest ?? (await loadCurrent());
      if (!latest) throw notFound("Issue not found");
      const resolvedLatest = await resolveOwnership(latest);
      if (resolvedLatest.ownership) return resolvedLatest.ownership;
      if (resolvedLatest.latest) {
        throw conflict("Issue run ownership conflict", {
          issueId: resolvedLatest.latest.id,
          status: resolvedLatest.latest.status,
          assigneeAgentId: resolvedLatest.latest.assigneeAgentId,
          checkoutRunId: resolvedLatest.latest.checkoutRunId,
          executionRunId: resolvedLatest.latest.executionRunId,
          actorAgentId,
          actorRunId,
        });
      }

      throw conflict("Issue run ownership conflict", {
        issueId: latest.id,
        status: latest.status,
        assigneeAgentId: latest.assigneeAgentId,
        checkoutRunId: latest.checkoutRunId,
        executionRunId: latest.executionRunId,
        actorAgentId,
        actorRunId,
      });
    },

    release: async (
      id: string,
      actorAgentId?: string,
      actorRunId?: string | null,
    ) => {
      const releasePostCommitActions: IssuePostCommitAction[] = [];
      const released = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);

        if (!existing) return null;
        if (
          actorAgentId &&
          existing.assigneeAgentId &&
          existing.assigneeAgentId !== actorAgentId
        ) {
          throw conflict("Only assignee can release issue");
        }
        if (
          actorAgentId &&
          existing.status === "in_progress" &&
          existing.assigneeAgentId === actorAgentId &&
          existing.checkoutRunId &&
          !sameRunLock(existing.checkoutRunId, actorRunId ?? null)
        ) {
          const stale = await isTerminalOrMissingHeartbeatRun(
            existing.checkoutRunId,
            tx,
          );
          if (!stale || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
            { companyId: existing.companyId, runId: existing.checkoutRunId, issueId: id })) {
            throw conflict("Only checkout run can release issue", {
              issueId: existing.id,
              assigneeAgentId: existing.assigneeAgentId,
              checkoutRunId: existing.checkoutRunId,
              actorRunId: actorRunId ?? null,
            });
          }
        }

        // Terminal assignment records who owned the work, not a live execution
        // claim. Cleanup must preserve it; unfinished release still relinquishes it.
        const isTerminal = existing.status === "done" || existing.status === "cancelled";
        const releaseStatus =
          existing.status === "in_progress" ? "todo" : existing.status;
        await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
        await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: id });
        await notifyIssueAttentionRetentionWork(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeferredExecutionEligibility(tx, { companyId: existing.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        await notifyRoutineExecutionStatus(tx, id);
        const updated = await tx
          .update(issues)
          .set({
            status: releaseStatus,
            assigneeAgentId: isTerminal ? existing.assigneeAgentId : null,
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;
        const [enriched] = await withIssueLabels(tx, [updated]);
        if (
          !updated.conversationAgentId &&
          (existing.status !== updated.status ||
            existing.assigneeAgentId !== updated.assigneeAgentId)
        ) {
          const coordRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordRes.newlySatisfiedRecordRequirementIds.length > 0) {
            releasePostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        return enriched;
      });
      await executeIssuePostCommitActions(db, releasePostCommitActions);
      return released;
    },

    adminForceRelease: async (
      id: string,
      options: { clearAssignee?: boolean } = {},
    ) => {
      const forceReleasePostCommitActions: IssuePostCommitAction[] = [];
      const forceReleased = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        const patch: Partial<typeof issues.$inferInsert> = {
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        };
        if (options.clearAssignee) {
          patch.assigneeAgentId = null;
        }

        await notifyIssueAttentionRetentionWork(tx, { companyId: existing.companyId, issueId: id });
        await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
        if (existing.checkoutRunId || existing.executionRunId || options.clearAssignee) {
          await notifyExternalConversationSettlement(tx, { companyId: existing.companyId, issueId: id });
          await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: id });
        }
        if (existing.checkoutRunId || existing.executionRunId) {
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: existing.companyId, issueId: id });
        }
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeferredExecutionEligibility(tx, { companyId: existing.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        await notifyRoutineExecutionStatus(tx, id);
        const updated = await tx
          .update(issues)
          .set(patch)
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;

        const [enriched] = await withIssueLabels(tx, [updated]);
        if (options.clearAssignee && !updated.conversationAgentId) {
          const coordRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordRes.newlySatisfiedRecordRequirementIds.length > 0) {
            forceReleasePostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        return {
          issue: enriched,
          previous: {
            checkoutRunId: existing.checkoutRunId,
            executionRunId: existing.executionRunId,
          },
        };
      });
      await executeIssuePostCommitActions(db, forceReleasePostCommitActions);
      return forceReleased;
    },

    listLabels: (companyId: string) =>
      db
        .select()
        .from(labels)
        .where(eq(labels.companyId, companyId))
        .orderBy(asc(labels.name), asc(labels.id)),

    getLabelById: (id: string) =>
      db
        .select()
        .from(labels)
        .where(eq(labels.id, id))
        .then((rows) => rows[0] ?? null),

    createLabel: async (
      companyId: string,
      data: CreateIssueLabel,
    ) =>
      db.transaction(async (tx) => {
        const labelValue =
          data.labelValue !== undefined &&
          data.labelValue !== null &&
          data.labelValue.length > 0
            ? data.labelValue
            : null;
        const labelKey =
          data.labelKey ?? normalizeLabelNameToKvKey(data.name ?? "label");
        const name =
          data.name?.trim() ||
          (labelValue ? `${labelKey}=${labelValue}` : labelKey);

        const existingRows = await tx
          .select()
          .from(labels)
          .where(eq(labels.companyId, companyId));

        const matchingKeyVal = existingRows.find((row) => {
          const rowVal =
            row.labelValue && row.labelValue.length > 0 ? row.labelValue : null;
          return (
            effectiveLabelCatalogKey(row) === labelKey && rowVal === labelValue
          );
        });

        const conflictingByName = existingRows.find(
          (row) => row.name === name && row.id !== matchingKeyVal?.id,
        );
        if (conflictingByName) {
          throw conflict(
            `A label named "${name}" already exists for a different key or value`,
          );
        }

        if (matchingKeyVal) {
          const [updated] = await tx
            .update(labels)
            .set({
              name,
              labelKey,
              labelValue,
              color: data.color,
              updatedAt: new Date(),
            })
            .where(eq(labels.id, matchingKeyVal.id))
            .returning();
          return updated;
        }

        const [created] = await tx
          .insert(labels)
          .values({
            companyId,
            name,
            labelKey,
            labelValue,
            color: data.color,
          })
          .returning();
        return created;
      }),

    updateLabel: async (id: string, data: UpdateIssueLabel) =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(labels)
          .where(eq(labels.id, id));
        if (!existing) return null;
        const patch: Partial<typeof labels.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (data.name !== undefined) patch.name = data.name.trim();
        if (data.color !== undefined) patch.color = data.color;
        if (!existing.labelKey) {
          patch.labelKey = effectiveLabelCatalogKey(existing);
        }
        const [updated] = await tx
          .update(labels)
          .set(patch)
          .where(eq(labels.id, id))
          .returning();
        return updated ?? null;
      }),

    deleteLabel: async (id: string) => db.transaction(async tx => {
      const [label] = await tx.select().from(labels).where(eq(labels.id, id));
      if (!label) return null;
      if (!label.labelValue || label.labelValue === "") {
        const tagKey = effectiveLabelCatalogKey(label);
        await tx
          .update(issues)
          .set({ kvLabels: sql`${issues.kvLabels} - ${tagKey}` })
          .where(
            and(
              eq(issues.companyId, label.companyId),
              sql`jsonb_exists(${issues.kvLabels}, ${tagKey})`,
              sql`${issues.kvLabels}->>${tagKey} = ''`,
            ),
          );
      }
      return tx.delete(labels).where(eq(labels.id, id)).returning().then(rows => rows[0] ?? null);
    }),

    listComments: async (
      issueId: string,
      opts?: {
        sessionStartsOnly?: boolean;
        afterCommentId?: string | null;
        order?: "asc" | "desc";
        limit?: number | null;
        humanOnly?: boolean;
        companyId?: string;
      },
    ) => {
      const order = opts?.order === "asc" ? "asc" : "desc";
      const afterCommentId = opts?.afterCommentId?.trim() || null;
      const requestedLimit =
        opts?.limit && opts.limit > 0
          ? Math.min(Math.floor(opts.limit), MAX_ISSUE_COMMENT_PAGE_LIMIT)
          : null;
      const limit = opts?.sessionStartsOnly ? Math.max(1, Math.min(requestedLimit ?? 50, 50)) : requestedLimit;

      if (afterCommentId && !isUuidLike(afterCommentId)) return [];

      const conditions = [eq(issueComments.issueId, issueId)];
      if (opts?.companyId) conditions.push(eq(issueComments.companyId, opts.companyId));
      if (opts?.sessionStartsOnly) {
        if (!afterCommentId || !opts.companyId || order !== "desc") return [];
        conditions.push(gt(issueComments.conversationSessionGeneration, 0), eq(issueComments.origin, "comment"), isNull(issueComments.deletedAt));
      }
      if (opts?.humanOnly) conditions.push(or(
        eq(issueComments.authorType, "user"),
        and(isNull(issueComments.authorType), isNotNull(issueComments.authorUserId)),
      )!);

      const selection = {
        comment: issueComments,
        authorUserExists: sql<boolean>`${authUsers.id} is not null`,
      };

      let rows: Array<{
        comment: typeof issueComments.$inferSelect;
        authorUserExists: boolean;
      }>;

      if (afterCommentId) {
        const anchorCte = db.$with("comment_anchor").as(
          db
            .select({
              anchorId: issueComments.id,
              anchorCreatedAt: issueComments.createdAt,
            })
            .from(issueComments)
            .where(
              and(
                eq(issueComments.id, afterCommentId),
                eq(issueComments.issueId, issueId),
                opts?.sessionStartsOnly ? gt(issueComments.conversationSessionGeneration, 1) : undefined,
                ...(opts?.companyId ? [eq(issueComments.companyId, opts.companyId)] : []),
              ),
            ),
        );
        const joinCondition = order === "asc"
          ? or(
              gt(issueComments.createdAt, anchorCte.anchorCreatedAt),
              and(
                eq(issueComments.createdAt, anchorCte.anchorCreatedAt),
                gt(issueComments.id, anchorCte.anchorId),
              ),
            )!
          : or(
              lt(issueComments.createdAt, anchorCte.anchorCreatedAt),
              and(
                eq(issueComments.createdAt, anchorCte.anchorCreatedAt),
                lt(issueComments.id, anchorCte.anchorId),
              ),
            )!;
        const query = db
          .with(anchorCte)
          .select(selection)
          .from(issueComments)
          .innerJoin(anchorCte, joinCondition)
          .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
          .where(and(...conditions))
          .orderBy(
            order === "asc"
              ? asc(issueComments.createdAt)
              : desc(issueComments.createdAt),
            order === "asc" ? asc(issueComments.id) : desc(issueComments.id),
          );
        rows = limit ? await query.limit(limit) : await query;
      } else {
        const query = db
          .select(selection)
          .from(issueComments)
          .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
          .where(and(...conditions))
          .orderBy(
            order === "asc"
              ? asc(issueComments.createdAt)
              : desc(issueComments.createdAt),
            order === "asc" ? asc(issueComments.id) : desc(issueComments.id),
          );
        rows = limit ? await query.limit(limit) : await query;
      }

      if (rows.length === 0) return [];
      const knownGenuineUserIds = new Set<string>();
      const comments = rows.map((row) => {
        if (row.authorUserExists && row.comment.authorUserId) {
          knownGenuineUserIds.add(row.comment.authorUserId);
        }
        return row.comment;
      });
      return enrichIssueComments(comments, { knownGenuineUserIds });
    },

    /**
     * Fetch the bounded recent-comment window for `/recent-comments` and
     * `/chat-bootstrap`, running comment enrichment and redaction once on the
     * deduplicated set instead of repeating them for each slice.
     */
    listRecentCommentWindow: async (issue: {
      id: string;
      companyId: string;
      description?: string | null;
      conversationAgentId?: string | null;
    }) => {
      const baseCondition = and(
        eq(issueComments.issueId, issue.id),
        eq(issueComments.companyId, issue.companyId),
      );
      if (issue.conversationAgentId) {
        const recent = await db
          .select()
          .from(issueComments)
          .where(baseCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(conversationCommentLimit);
        const comments = await enrichIssueComments(recentReplyWindow(recent, true));
        return {
          conversation: true as const,
          comments,
          latestCommentId: comments[0]?.id ?? null,
          oldestCommentId: comments.at(-1)?.id ?? null,
          hasMore: recent.length > comments.length,
        };
      }

      const humanCondition = and(
        baseCondition,
        or(
          eq(issueComments.authorType, "user"),
          and(isNull(issueComments.authorType), isNotNull(issueComments.authorUserId)),
        )!,
      );
      const [recent, human, firstInstruction] = await Promise.all([
        db
          .select()
          .from(issueComments)
          .where(baseCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(taskCommentLimit),
        db
          .select()
          .from(issueComments)
          .where(humanCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(1),
        issue.description?.trim()
          ? Promise.resolve([] as Array<typeof issueComments.$inferSelect>)
          : db
              .select()
              .from(issueComments)
              .where(humanCondition)
              .orderBy(asc(issueComments.createdAt), asc(issueComments.id))
              .limit(1),
      ]);
      const dedupedRaw = [
        ...new Map(
          [...firstInstruction, ...human, ...recentReplyWindow(recent, false)].map((comment) => [comment.id, comment]),
        ).values(),
      ];
      const comments = await enrichIssueComments(dedupedRaw);
      const included = new Set(comments.map((comment) => comment.id));
      return {
        conversation: false as const,
        comments,
        latestCommentId: recent[0]?.id ?? null,
        hasMore: recent.some((comment) => !included.has(comment.id)),
      };
    },

    countPostedComments: async (companyId: string, issueId: string) => {
      const [row] = await db.select({ count: sql<number>`count(*)::int` })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, companyId),
          eq(issueComments.issueId, issueId),
          isNull(issueComments.deletedAt),
        ));
      return row!.count;
    },

    getCommentCursor: async (issueId: string) => {
      const [latest, countRow] = await Promise.all([
        db
          .select({
            latestCommentId: issueComments.id,
            latestCommentAt: issueComments.createdAt,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db
          .select({
            totalComments: sql<number>`count(*)::int`,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .then((rows) => rows[0] ?? null),
      ]);

      return {
        totalComments: Number(countRow?.totalComments ?? 0),
        latestCommentId: latest?.latestCommentId ?? null,
        latestCommentAt: latest?.latestCommentAt ?? null,
      };
    },

    getComment: async (commentId: string) => {
      if (!CANONICAL_UUID_PATTERN.test(commentId)) return null;
      const comment = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.id, commentId))
        .then((rows) => rows[0] ?? null);
      if (!comment) return null;
      const [enriched] = await enrichIssueComments([comment]);
      return enriched ?? null;
    },

    removeComment: async (commentId: string, actorAgentId?: string | null) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        if (!(await lockIssueForCommentMutation(tx, commentId))) return null;
        const [source] = await tx.select({ companyId: issueComments.companyId, issueId: issueComments.issueId })
          .from(issueComments).where(eq(issueComments.id, commentId));
        if (!source) return null;
        await assertAgentInteraction(tx as unknown as Db, { ...source, actorAgentId, operation: "comment", lock: true });
        await notifyExternalConversationSettlement(tx, source);
        const [comment] = await tx
          .delete(issueComments)
          .where(eq(issueComments.id, commentId))
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: new Date() })
          .where(eq(issues.id, comment.issueId));

        return redactIssueComment(comment, currentUserRedactionOptions.enabled);
      });
    },

    tombstoneComment: async (
      commentId: string,
      actor: {
        actorType: "agent" | "user";
        agentId?: string | null;
        userId?: string | null;
        runId?: string | null;
      },
      options?: {
        afterTombstone?: (comment: IssueComment, tx: any) => Promise<void>;
      },
    ) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        if (!(await lockIssueForCommentMutation(tx, commentId))) return null;
        const [source] = await tx.select({ companyId: issueComments.companyId, issueId: issueComments.issueId })
          .from(issueComments).where(and(eq(issueComments.id, commentId), isNull(issueComments.deletedAt)))
          .for("update");
        if (!source) return null;
        await assertAgentInteraction(tx as unknown as Db, {
          ...source, actorAgentId: actor.actorType === "agent" ? actor.agentId : null, operation: "comment", lock: true,
        });
        await notifyExternalConversationSettlement(tx, source);
        await notifyChatInboundWakeNotices(tx, source);
        const now = new Date();
        const [comment] = await tx
          .update(issueComments)
          .set({
            body: DELETED_ISSUE_COMMENT_BODY,
            presentation: null,
            metadata: null,
            kvLabels: {},
            schemaBlocks: [],
            deletedAt: now,
            deletedByType: actor.actorType,
            deletedByAgentId:
              actor.actorType === "agent" ? (actor.agentId ?? null) : null,
            deletedByUserId:
              actor.actorType === "user" ? (actor.userId ?? null) : null,
            deletedByRunId: actor.runId ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueComments.id, commentId),
              isNull(issueComments.deletedAt),
            ),
          )
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: now })
          .where(eq(issues.id, comment.issueId));

        const redacted = redactIssueComment(
          comment,
          currentUserRedactionOptions.enabled,
        );
        await options?.afterTombstone?.(redacted, tx);

        return redacted;
      });
    },

    tombstoneUndoneMessage: async (
      input: {
        companyId: string;
        issueId: string;
        messageId: string;
        replyIds: string[];
        joinedRunId: string | null;
        undoneAt: Date;
        userId: string;
        runId?: string | null;
      },
      tx: DbTransaction,
    ) => {
      const { companyId, issueId, messageId, joinedRunId, undoneAt } = input;
      await notifyExternalConversationSettlement(tx, { companyId, issueId });
      await notifyChatInboundWakeNotices(tx, { companyId, issueId });
      await tx.update(issueComments).set({
        body: DELETED_ISSUE_COMMENT_BODY,
        presentation: null,
        metadata: null,
        kvLabels: {},
        schemaBlocks: [],
        deletedAt: undoneAt,
        deletedByType: "user",
        deletedByAgentId: null,
        deletedByUserId: input.userId,
        deletedByRunId: input.runId ?? null,
        undoneAt,
        undoneRunId: sql`case when ${issueComments.id} = ${messageId}::uuid then ${joinedRunId}::uuid end`,
        updatedAt: undoneAt,
      }).where(and(
        eq(issueComments.companyId, companyId),
        eq(issueComments.issueId, issueId),
        inUuidArray(issueComments.id, [messageId, ...input.replyIds]),
        isNull(issueComments.deletedAt),
      ));
      await tx.update(issues).set({ updatedAt: undoneAt })
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    },

    addComment: async function addComment(
      issueId: string,
      body: string,
      actor: {
        agentId?: string;
        userId?: string;
        runId?: string | null;
        onBehalfOfUserId?: string | null;
      },
      options?: {
        authorType?: IssueCommentAuthorType | null;
        presentation?: IssueCommentPresentation | null;
        metadata?: IssueCommentMetadata | null;
        attachmentIds?: string[];
        kvLabels?: Record<string, string>;
        schemaBlocks?: SchemaBlock[];
        authorizationReason?: string | null;
        /** Server-only final assistant response, never a tool/progress comment. */
        completionReply?: boolean;
        sourceTrust?: typeof issueComments.$inferInsert.sourceTrust;
        createdAt?: Date | string | null;
        clientRequestId?: string;
        replyToCommentId?: string | null;
        proactiveChatMessage?: { sourceTaskId: string; userId: string };
        /** Server-only: authenticated Paperclip messages also belong in the Slack thread. */
        mirrorToSlack?: boolean;
        /** Optional check invoked inside the comment transaction right after locking the issue row FOR UPDATE. */
        beforeLockedWrite?: (tx: Db) => Promise<void>;
      },
      dbOrTx: any = db,
    ): Promise<IssueComment> {
      const pluginOrigin = currentPluginInteractionOrigin();
      if (pluginOrigin) {
        actor = { ...actor, agentId: pluginOrigin.agentId, runId: pluginOrigin.runId ?? undefined, userId: undefined };
      }
      const lockPeerChatPrivacyTree = async (txOrDb: any) => {
        if (!actor.agentId) return;
        const [target] = await txOrDb
          .select({ companyId: issues.companyId, conversationAgentId: issues.conversationAgentId })
          .from(issues)
          .where(eq(issues.id, issueId));
        if (target?.conversationAgentId && target.conversationAgentId !== actor.agentId) {
          await txOrDb.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${target.companyId}`}, 0))`);
        }
      };
      if (dbOrTx === db) {
        const append = () =>
          measureRunTransaction(db, "response", async (tx) => {
            // Acquire the company privacy-tree lock before locking any issue row
            // so peer-chat source privacy checks stay in the same lock order as
            // issue/project privacy mutations and sendAgentChatMessage.
            await lockPeerChatPrivacyTree(tx);
            // Serialize run-authored comments on the issue so a provider retry
            // cannot publish the same visible result twice. This needs no schema
            // change: the issue row is the transaction fence, and the recursive
            // call below performs the lookup and insert while holding it.
            await measureRunPhase("response.row_lock", () => tx
              .select({ id: issues.id })
              .from(issues)
              .where(eq(issues.id, issueId))
              .for("update"));
            return addComment(issueId, body, actor, options, tx);
          });
        return options?.authorizationReason ===
          CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
          ? retryNativeChatReviewPresentation(append)
          : actor.agentId && actor.runId && !actor.userId
            ? retryTransientLockContention(append)
            : append();
      }
      // For caller-owned transactions that have not locked the issue row yet,
      // acquire the privacy-tree lock before issueQuery.for("update") so all
      // peer-chat writes preserve the global lock order.
      await lockPeerChatPrivacyTree(dbOrTx);
      // The query below locks human comments on caller-owned transactions too,
      // sharing the fence with both question creation and Slack settlement.
      const issueQuery = dbOrTx
        .select({
          companyId: issues.companyId,
          projectId: issues.projectId,
          executionPolicy: issues.executionPolicy,
          conversationAgentId: issues.conversationAgentId,
        })
        .from(issues)
        .where(eq(issues.id, issueId));
      // Caller-owned transactions (including chat, review, and locked low-trust comments) must
      // serialize against concurrent mutations before inserting the comment.
      const issue = await (
        actor.userId || options?.beforeLockedWrite || (actor.runId && dbOrTx !== db)
          ? issueQuery.for("update")
          : issueQuery
      )
        .then((rows: Array<{
          companyId: string;
          projectId: string | null;
          executionPolicy: unknown;
          conversationAgentId: string | null;
        }>) => rows[0] ?? null);

      if (!issue) throw notFound("Issue not found");
      if (options?.beforeLockedWrite) {
        await options.beforeLockedWrite(dbOrTx as unknown as Db);
      }

      await assertAgentInteraction(dbOrTx, {
        companyId: issue.companyId, actorAgentId: actor.agentId, operation: "comment",
        issueId, texts: [body], lock: true,
      });
      const currentUserRedactionOptions = {
        // Keep every read on the caller's transaction connection. Re-entering
        // the outer pool here can deadlock when concurrent transactions fill
        // the pool while waiting on the same issue or delivery row.
        enabled: (await instanceSettings.getGeneral({ db: dbOrTx }))
          .censorUsernameInLogs,
      };
      // An agent's link on a made-up host (https://paperclip.local/...) does
      // not open; its board or API route does. The run-presentation check above
      // still compares the text the agent wrote.
      const linkedBody = actor.agentId && mayContainInventedHostLink(body)
        ? relativizeInventedHostLinks(body, {
          companyPrefix: await dbOrTx.select({ issuePrefix: companies.issuePrefix }).from(companies)
            .where(eq(companies.id, issue.companyId)).then((rows: Array<{ issuePrefix: string }>) => rows[0]?.issuePrefix ?? null),
          ownOrigin: instancePublicOrigin(),
        })
        : body;
      const redactedBody = redactCurrentUserText(linkedBody, currentUserRedactionOptions);
      if (actor.userId && options?.clientRequestId) {
        const [existing] = await dbOrTx.select().from(issueComments).where(and(eq(issueComments.issueId, issueId),
          eq(issueComments.authorUserId, actor.userId), eq(issueComments.clientRequestId, options.clientRequestId)));
        if (existing) {
          if (existing.body !== redactedBody) throw conflict("Message request ID was already used for different content");
          return existing;
        }
      }
      if (options?.metadata?.chatMessage && !options.proactiveChatMessage) {
        throw forbidden("Chat message provenance is server-owned");
      }
      const peerChatMessage = Boolean(issue.conversationAgentId && actor.agentId && issue.conversationAgentId !== actor.agentId);
      if (issue.conversationAgentId && actor.agentId && !actor.runId) {
        throw forbidden("Agent chat messages require an authenticated run");
      }
      if (issue.conversationAgentId && actor.runId) {
        const [run] = await dbOrTx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, actor.runId));
        const [current] = await dbOrTx.select().from(issues).where(eq(issues.id, issueId));
        if (agentRunWritesRevoked(run)) {
          throw conflict(peerChatMessage
            ? "This run was cancelled; it cannot post in another agent's chat"
            : "This conversation turn was cancelled; it cannot post a reply");
        }
        const runTaskId = run?.nativeIssueId ?? run?.issueId ?? run?.contextSnapshot?.issueId ?? run?.contextSnapshot?.taskId;
        if (peerChatMessage) {
          if (options?.proactiveChatMessage) throw forbidden("Invalid background chat message authority");
          if (run?.status !== "running" || run.agentId !== actor.agentId || run.companyId !== issue.companyId) {
            throw forbidden("An agent can post in another agent's chat only from its own running run");
          }
          if (!run.responsibleUserId || run.responsibleUserId !== current.conversationUserId
            || (actor.onBehalfOfUserId !== undefined && actor.onBehalfOfUserId !== current.conversationUserId)) {
            throw forbidden("An agent can post in another agent's chat only while it acts for the person who owns that chat");
          }
          await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${issue.companyId}`}, 0))`);
          const [source] = typeof runTaskId === "string" && isUuidLike(runTaskId)
            ? await dbOrTx.select().from(issues).where(and(eq(issues.id, runTaskId), eq(issues.companyId, issue.companyId)))
            : [];
          if (!source) throw forbidden("An agent can post in another agent's chat only from a task-bound run");
          if (!(await canActorReadIssuePrivacy(dbOrTx, { type: "none" }, source))) {
            throw forbidden("Restricted task content cannot be sent to a company-visible chat");
          }
        } else if (options?.proactiveChatMessage) {
          if (run?.status !== "running" || run.agentId !== actor.agentId || run.companyId !== issue.companyId
            || runTaskId !== options.proactiveChatMessage.sourceTaskId || runTaskId === issueId
            || current.conversationUserId !== options.proactiveChatMessage.userId
            || run.responsibleUserId !== current.conversationUserId) {
            throw forbidden("Invalid background chat message authority");
          }
        } else if (runTaskId !== issueId || run?.contextSnapshot?.conversationSessionGeneration !== current.conversationSessionGeneration) {
          throw conflict("Conversation session changed; this reply belongs to an earlier session");
        }
      }
      if (options?.completionReply && actor.agentId && actor.runId) {
        const delivered = await existingChatCompletionReply(dbOrTx, actor.runId, issueId);
        if (delivered) return redactIssueComment(delivered, currentUserRedactionOptions.enabled);
      }
      const authorType = issueCommentAuthorTypeSchema.parse(
        options?.authorType ??
          (actor.agentId ? "agent" : actor.userId ? "user" : "system"),
      );
      assertIssueCommentAuthorTypeAllowed(actor, authorType);
      const presentation = issueCommentPresentationSchema
        .nullable()
        .parse(options?.presentation ?? null);
      const createdAt = options?.createdAt ? new Date(options.createdAt) : null;
      const validCreatedAt =
        createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null;
      // Use one statement timestamp for both columns when the caller did not
      // supply a valid historical timestamp. This keeps the comment's
      // recency fields equal even when the surrounding transaction started
      // earlier, while preserving imported timestamps and the normal default
      // updatedAt behavior for those historical rows.
      const currentInsertTimestamp = validCreatedAt
        ? null
        : sql`statement_timestamp()`;
      // Invalid/stale run ids must not 500 the insert — null out unknowns.
      const createdByRun = await resolveCommentCreatedByRun(
        dbOrTx,
        issue.companyId,
        actor.runId,
      );
      const createdByRunId = createdByRun?.id ?? null;
      if (
        createdByRunId &&
        options?.authorizationReason === CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
      ) {
        const [presentationRun] = await dbOrTx
          .select({ resultJson: heartbeatRuns.resultJson })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, createdByRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
            ),
          )
          .limit(1);
        if (
          presentationRun?.resultJson?.finalizationReasonCode ===
            "governed_response_waiting" &&
          (parseObject(presentationRun.resultJson.nativeResult).summary !== body ||
            !(await authorizeNativeChatReviewPresentation(
              dbOrTx,
              {
                companyId: issue.companyId,
                issueId,
                runId: createdByRunId,
                resultJson: presentationRun.resultJson,
              },
              "nonblocking",
            )))
        ) {
          throw conflict(
            "This chat response is no longer authorized for external presentation",
            { code: "chat_review_response_presentation_denied" },
          );
        }
      }
      if (actor.runId && !createdByRunId) {
        logger.warn(
          { issueId, companyId: issue.companyId, runId: actor.runId },
          "dropping invalid createdByRunId for issue comment insert",
        );
      }
      const attachmentIds = [...new Set(options?.attachmentIds ?? [])];
      if (actor.agentId && attachmentIds.length > 0) {
        if (!createdByRunId) {
          throw unprocessable(
            "Agent comment attachments require the current registered run",
          );
        }
        // Routes commonly supply an existing transaction for attachment
        // comments, so the outer addComment wrapper is not always responsible
        // for serialization. Lock both stable parents here before selecting or
        // binding files. Concurrent helper calls for the same run then observe
        // one another's committed selection count instead of both admitting a
        // twenty-first attachment.
        const [lockedIssue] = await dbOrTx
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.id, issueId),
              eq(issues.companyId, issue.companyId),
            ),
          )
          .for("update");
        if (!lockedIssue) throw notFound("Issue not found");
        const [lockedRun] = await dbOrTx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, createdByRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, actor.agentId),
            ),
          )
          .for("update");
        if (!lockedRun) {
          throw unprocessable(
            "Agent comment attachments require the current registered run",
          );
        }
      }
      const onBehalfOfUserId = actor.agentId
        ? await resolveCommentResponsibleUserId(
            dbOrTx,
            issue.companyId,
            createdByRunId,
            actor.onBehalfOfUserId,
          )
        : null;
      const metadata = issueCommentMetadataSchema
        .nullable()
        .parse(
          actor.agentId
            ? withAgentCommentAuthorizationMetadata(
                options?.metadata ?? null,
                options?.authorizationReason,
              )
            : (options?.metadata ?? null),
        );
      let comment: typeof issueComments.$inferSelect | null = null;
      if (createdByRunId && !options?.proactiveChatMessage && !(actor.userId && options?.clientRequestId)) {
        const existing = await dbOrTx
          .select()
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, issue.companyId),
              eq(issueComments.issueId, issueId),
              eq(issueComments.createdByRunId, createdByRunId),
              eq(issueComments.authorType, authorType),
              actor.agentId
                ? eq(issueComments.authorAgentId, actor.agentId)
                : isNull(issueComments.authorAgentId),
              eq(issueComments.body, redactedBody),
              isNull(issueComments.deletedAt),
            ),
          )
          .orderBy(issueComments.createdAt, issueComments.id)
          .limit(1)
          .then(
            (rows: Array<typeof issueComments.$inferSelect>) => rows[0] ?? null,
          );
        if (existing) {
          // Heartbeat's presentation resolver can intentionally select the
          // exact same prose that the agent already wrote while handling an
          // external-chat continuation. The first write is kept internal so
          // lifecycle/tool chatter cannot escape; the later, narrowly
          // authorized presentation must upgrade that one durable comment
          // instead of returning early and letting the generic completion
          // milestone win the provider reply slot.
          const shouldUpgradeExternalAuthorization =
            authorType === "agent" &&
            metadata?.authorizationReason ===
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON &&
            existing.metadata?.authorizationReason !==
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON;
          const shouldBindAttachments =
            (options?.attachmentIds?.length ?? 0) > 0;
          const shouldUpgradeAttachmentAuthorization =
            shouldBindAttachments &&
            isExplicitExternalAgentComment(metadata) &&
            !isExplicitExternalAgentComment(existing.metadata);
          if (
            !shouldUpgradeExternalAuthorization &&
            !shouldUpgradeAttachmentAuthorization &&
            !shouldBindAttachments
          ) {
            if (options?.completionReply && actor.agentId && createdByRunId) {
              await acknowledgeChatCompletionReply(dbOrTx, createdByRunId, existing.id);
              await answerDocumentQuestions(dbOrTx, { ...existing, agentId: actor.agentId, runId: createdByRunId });
            }
            return redactIssueComment(
              existing,
              currentUserRedactionOptions.enabled,
            );
          }
          comment =
            shouldUpgradeExternalAuthorization ||
            shouldUpgradeAttachmentAuthorization
              ? await dbOrTx
                  .update(issueComments)
                  .set({
                    // Preserve any structured provenance the provisional comment
                    // carried; the presentation pass only elevates its narrowly
                    // resolved external-publication authorization.
                    metadata: {
                      ...(existing.metadata ?? {}),
                      ...(metadata ?? {}),
                    },
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(issueComments.id, existing.id),
                      eq(issueComments.companyId, issue.companyId),
                    ),
                  )
                  .returning()
                  .then(
                    (rows: Array<typeof issueComments.$inferSelect>) =>
                      rows[0] ?? null,
                  )
              : existing;
        }
      }
      const insertedNewComment = !comment;
      if (!comment) {
        const replyScope = { companyId: issue.companyId, issueId };
        const replyToCommentId = options?.replyToCommentId
          ? await requireReplyTarget(dbOrTx, replyScope, options.replyToCommentId)
          : actor.agentId && createdByRunId && actor.agentId === issue.conversationAgentId && !options?.proactiveChatMessage
            ? await agentReplyTarget(dbOrTx, replyScope, createdByRunId)
            : null;
        [comment] = await measureRunPhase("response.write", () => insertIssueComment(dbOrTx, {
          replyToCommentId,
          companyId: issue.companyId,
          issueId,
          authorAgentId: actor.agentId ?? null,
          authorUserId: actor.userId ?? null,
          onBehalfOfUserId,
          authorType,
          createdByRunId,
          body: redactedBody,
          clientRequestId: options?.clientRequestId ?? null,
          presentation,
          metadata,
          ...(options?.kvLabels !== undefined ? { kvLabels: options.kvLabels } : {}),
          ...(options?.schemaBlocks !== undefined ? { schemaBlocks: options.schemaBlocks } : {}),
          sourceTrust: null,
          createdAt: validCreatedAt ?? currentInsertTimestamp!,
          ...(currentInsertTimestamp
            ? { updatedAt: currentInsertTimestamp }
            : {}),
        }));
      }
      if (!comment) throw new Error("Failed to create issue comment");
      if (insertedNewComment && authorType === "user" && issue.conversationAgentId) {
        await emitChatStartedIfFirstOwnerTurn(dbOrTx, { issueId, actor, commentIds: [comment.id] });
      }
      if (insertedNewComment && authorType === "user" && actor.userId && issue.conversationAgentId) {
        await linkDocumentQuestion(dbOrTx, { companyId: issue.companyId, agentId: issue.conversationAgentId, userId: actor.userId }, comment);
      }
      if (options?.completionReply && actor.agentId && createdByRunId) {
        await acknowledgeChatCompletionReply(dbOrTx, createdByRunId, comment.id);
        await answerDocumentQuestions(dbOrTx, { ...comment, agentId: actor.agentId, runId: createdByRunId });
      }

      const boundAttachments: Array<{
        id: string;
        commentId: string;
        originalFilename: string | null;
      }> = [];
      if (attachmentIds.length > 0) {
        const attachmentRows = await dbOrTx
          .select({
            id: issueAttachments.id,
            issueCommentId: issueAttachments.issueCommentId,
            originatingRunId: issueAttachments.originatingRunId,
            createdByAgentId: assets.createdByAgentId,
            originalFilename: assets.originalFilename,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(
            and(
              eq(issueAttachments.companyId, issue.companyId),
              eq(issueAttachments.issueId, issueId),
              inArray(issueAttachments.id, attachmentIds),
            ),
          )
          .for("update");
        type CommentAttachmentRow = {
          id: string;
          issueCommentId: string | null;
          originatingRunId: string | null;
          createdByAgentId: string | null;
          originalFilename: string | null;
        };
        const attachmentById = new Map<string, CommentAttachmentRow>(
          attachmentRows.map(
            (
              attachment: CommentAttachmentRow,
            ): [string, CommentAttachmentRow] => [attachment.id, attachment],
          ),
        );
        if (attachmentById.size !== attachmentIds.length) {
          throw unprocessable(
            "Comment attachments must belong to the same task and company",
          );
        }
        if (
          attachmentRows.some(
            (attachment: { issueCommentId: string | null }) =>
              attachment.issueCommentId !== null &&
              attachment.issueCommentId !== comment.id,
          )
        ) {
          throw conflict(
            "Comment attachments are already bound to another comment",
            {
              code: "issue_comment_attachments_already_bound",
              companyId: issue.companyId,
              issueId,
              attachmentIds: attachmentRows
                .filter(
                  (attachment: CommentAttachmentRow) =>
                    attachment.issueCommentId !== null &&
                    attachment.issueCommentId !== comment.id,
                )
                .map((attachment: CommentAttachmentRow) => attachment.id),
            },
          );
        }
        if (actor.agentId && createdByRunId) {
          if (
            attachmentRows.some(
              (attachment: CommentAttachmentRow) =>
                attachment.createdByAgentId !== actor.agentId ||
                attachment.originatingRunId !== createdByRunId,
            )
          ) {
            throw unprocessable(
              "Agent comment attachments must originate from the same agent and current run",
              { code: "issue_attachment_run_origin_mismatch" },
            );
          }
          const chatBindings = await resolveChatOriginPublicationBindings(
            dbOrTx,
            issue.companyId,
            issueId,
            createdByRunId,
          );
          if (chatBindings.length > 0) {
            const alreadySelected =
              await listSelectedChatPresentationAttachments(dbOrTx, {
                companyId: issue.companyId,
                issueId,
                agentId: actor.agentId,
                runId: createdByRunId,
              });
            const selectedIds = new Set(
              alreadySelected.map((attachment) => attachment.id),
            );
            for (const attachmentId of attachmentIds) {
              selectedIds.add(attachmentId);
            }
            if (selectedIds.size > MAX_CHAT_PRESENTATION_ATTACHMENTS) {
              throw unprocessable(
                `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
                {
                  code: "chat_attachment_selection_limit_exceeded",
                  limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
                  selectedCount: selectedIds.size,
                },
              );
            }
          }
        }
        const unboundAttachmentIds = attachmentRows.flatMap(
          (attachment: CommentAttachmentRow) =>
            attachment.issueCommentId === null ? [attachment.id] : [],
        );
        const attached = unboundAttachmentIds.length
          ? await dbOrTx
              .update(issueAttachments)
              .set({ issueCommentId: comment.id, updatedAt: new Date() })
              .where(
                and(
                  eq(issueAttachments.companyId, issue.companyId),
                  eq(issueAttachments.issueId, issueId),
                  inArray(issueAttachments.id, unboundAttachmentIds),
                  isNull(issueAttachments.issueCommentId),
                ),
              )
              .returning({ id: issueAttachments.id })
          : [];
        if (attached.length !== unboundAttachmentIds.length) {
          throw conflict(
            "Comment attachments changed before they could be bound",
          );
        }
        for (const attachmentId of attachmentIds) {
          const attachment = attachmentById.get(attachmentId)!;
          boundAttachments.push({
            id: attachment.id,
            commentId: comment.id,
            originalFilename: attachment.originalFilename,
          });
        }
      }

      // A chat-origin run binds only the files it explicitly selects to an
      // ordinary agent comment while it is still running. That comment stays
      // internal until heartbeat chooses the final provider presentation. At
      // that point, carry those already-authorized same-agent/same-run files
      // forward without inferring any unbound artifact from the run.
      if (
        authorType === "agent" &&
        actor.agentId &&
        createdByRunId &&
        metadata?.authorizationReason ===
          CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
      ) {
        const priorRows = await listSelectedChatPresentationAttachments(
          dbOrTx,
          {
            companyId: issue.companyId,
            issueId,
            agentId: actor.agentId,
            runId: createdByRunId,
          },
        );
        const selectedIds = new Set(
          boundAttachments.map((attachment) => attachment.id),
        );
        for (const attachment of priorRows) {
          if (
            selectedIds.has(attachment.id) ||
            !isExplicitExternalAgentComment(attachment.commentMetadata)
          ) {
            continue;
          }
          selectedIds.add(attachment.id);
          boundAttachments.push({
            id: attachment.id,
            commentId: attachment.commentId,
            originalFilename: attachment.originalFilename,
          });
        }
        if (boundAttachments.length > MAX_CHAT_PRESENTATION_ATTACHMENTS) {
          throw unprocessable(
            `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
            {
              code: "chat_attachment_selection_limit_exceeded",
              limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
              selectedCount: boundAttachments.length,
            },
          );
        }
      }

      if (issue.conversationAgentId && actor.userId) {
        await dbOrTx.update(issues).set({ conversationState: "active" }).where(eq(issues.id, issueId));
      }
      if (options?.mirrorToSlack && actor.userId && authorType === "user") {
        await mirrorSlackBoardComment(dbOrTx, comment, { attachmentIds: options.attachmentIds });
      }
      if (authorType === "user" || actor.userId) {
        await resumeSlackConversation(dbOrTx, issue.companyId, issueId);
      }
      // Update issue's updatedAt so comment activity is reflected in recency sorting
      await dbOrTx
        .update(issues)
        .set({ updatedAt: new Date() })
        .where(eq(issues.id, issueId));

      // Only an explicitly authored comment from the run causally woken by an
      // inbound chat message is automatically publishable. Presentation,
      // recovery, automation, and ordinary internal agent comments stay in
      // Paperclip even while a bound conversation is active.
      if (authorType === "agent" && isExplicitExternalAgentComment(metadata)) {
        // An external-chat run may perform ordinary Paperclip lifecycle or
        // bookkeeping writes before its adapter result is finalized. Those
        // writes remain internal: only heartbeat's selected final presentation
        // may consume this provider response slot. Explicit board "Send to
        // channel" publications use the separate publication path.
        const chatFinalOwnsProviderReply =
          createdByRun !== null &&
          isExternalChatPresentationContext(
            createdByRun.contextSnapshot,
            // Verified origin proof for the proof-requiring sources whose
            // bindings this run can hold, so mid-run progress stays internal
            // and only the selected final reply publishes.
            (readStringFromRecord(createdByRun.contextSnapshot, "source") === "tool_action_review" ||
              readStringFromRecord(createdByRun.contextSnapshot, "source") === "issue.children_completed" ||
              (readStringFromRecord(createdByRun.contextSnapshot, "source") === "native_status_decision" &&
                readStringFromRecord(createdByRun.contextSnapshot, "wakeReason") ===
                  "issue_children_completed")) &&
              (await resolveChatOriginPublicationBindings(
                dbOrTx, issue.companyId, issueId, createdByRunId,
              )).length > 0,
          ) &&
          metadata?.authorizationReason !==
            CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON;
        const interactionOwnsProviderReply = createdByRunId
          ? await hasChatRunOwnedProviderInteraction(dbOrTx, {
              companyId: issue.companyId,
              issueId,
              runId: createdByRunId,
            })
          : false;
        let bindings: ChatPublicationBinding[] = [];
        if (!interactionOwnsProviderReply) {
          if (!chatFinalOwnsProviderReply) {
            bindings = await resolveChatOriginPublicationBindings(
              dbOrTx,
              issue.companyId,
              issueId,
              createdByRunId,
            );
          } else if (
            metadata?.authorizationReason === "paperclip_runner_protocol" &&
            !metadata.attachmentPreparation
          ) {
            // During an active live Speko voice call, agents are instructed to
            // call report_progress every 10-20 seconds so the caller hears
            // spoken progress instead of dead air. Allow those mid-run updates
            // to publish ONLY to bindings backed by an active live Speko voice
            // session; file-preparation comments (metadata.attachmentPreparation),
            // non-Speko chat bindings, and ended calls keep
            // chatFinalOwnsProviderReply enforced.
            const candidateBindings = await resolveChatOriginPublicationBindings(
              dbOrTx,
              issue.companyId,
              issueId,
              createdByRunId,
            );
            if (candidateBindings.length > 0) {
              const activeVoiceSessions: Array<{
                endpointId: string;
                conversationId: string;
              }> = await dbOrTx
                .select({
                  endpointId: chatVoiceSessions.endpointId,
                  conversationId: chatVoiceSessions.conversationId,
                })
                .from(chatVoiceSessions)
                .innerJoin(
                  chatEndpoints,
                  and(
                    eq(chatEndpoints.id, chatVoiceSessions.endpointId),
                    eq(chatEndpoints.companyId, chatVoiceSessions.companyId),
                  ),
                )
                .where(
                  and(
                    eq(chatVoiceSessions.companyId, issue.companyId),
                    eq(chatVoiceSessions.issueId, issueId),
                    eq(chatEndpoints.provider, "speko"),
                    inArray(
                      chatVoiceSessions.endpointId,
                      candidateBindings.map((b) => b.endpointId),
                    ),
                    inArray(
                      chatVoiceSessions.conversationId,
                      candidateBindings.map((b) => b.conversationId),
                    ),
                    inArray(chatVoiceSessions.state, ["connecting", "active"]),
                    isNull(chatVoiceSessions.endedAt),
                    gt(chatVoiceSessions.expiresAt, new Date()),
                  ),
                );
              const liveVoiceKeys = new Set(
                activeVoiceSessions.map((s) => `${s.endpointId}:${s.conversationId}`),
              );
              bindings = candidateBindings.filter((b) =>
                liveVoiceKeys.has(`${b.endpointId}:${b.conversationId}`),
              );
            }
          }
        }
        const publicationCreatedAt = new Date();
        for (const binding of bindings) {
          await measureRunPhase("response.publish", () => dbOrTx.transaction(async (tx: DbTransaction) => {
            await notifyChatPublicationWork(tx);
            return tx
              .insert(chatPublications)
              .values({
                companyId: binding.companyId,
                endpointId: binding.endpointId,
                conversationId: binding.conversationId,
                issueId,
                commentId: comment.id,
                idempotencyKey: `comment:${comment.id}:${binding.endpointId}`,
                payload: projectSafeChatPublication({
                  classification: "external",
                  source: "agent_comment",
                  text: redactedBody,
                }),
                state: "pending",
                createdAt: publicationCreatedAt,
                updatedAt: publicationCreatedAt,
              })
              .onConflictDoNothing();
          }));
          for (const [index, attachment] of boundAttachments.entries()) {
            const attachmentCreatedAt = new Date(
              publicationCreatedAt.getTime() + index + 1,
            );
            await measureRunPhase("response.publish", () => dbOrTx.transaction(async (tx: DbTransaction) => {
              await notifyChatPublicationWork(tx);
              return tx
                .insert(chatPublications)
                .values({
                  companyId: binding.companyId,
                  endpointId: binding.endpointId,
                  conversationId: binding.conversationId,
                  issueId,
                  commentId: attachment.commentId,
                  idempotencyKey: `attachment:${attachment.id}:${binding.endpointId}`,
                  payload: projectSafeChatPublication({
                    classification: "external",
                    source: "agent_comment",
                    text: `Shared ${attachment.originalFilename ?? "a file"}.`,
                    attachmentIds: [attachment.id],
                  }),
                  state: "pending",
                  createdAt: attachmentCreatedAt,
                  updatedAt: attachmentCreatedAt,
                })
                .onConflictDoNothing();
            }));
          }
        }
      }

      if (
        authorType === "user" &&
        actor.userId &&
        actor.userId !== "board-concierge" &&
        !createdByRunId
      ) {
        const { issueThreadInteractionService } =
          await import("./issue-thread-interactions.js");
        const expiredInteractions = await issueThreadInteractionService(
          dbOrTx,
        ).expireRequestConfirmationsSupersededByComment(
          { id: issueId, companyId: issue.companyId },
          comment,
          { agentId: actor.agentId, userId: actor.userId },
        );
        for (const interaction of expiredInteractions) {
          await logActivity(dbOrTx, {
            companyId: issue.companyId,
            actorType: "user",
            actorId: actor.userId,
            agentId: actor.agentId ?? null,
            runId: createdByRunId,
            action: "issue.thread_interaction_expired",
            entityType: "issue",
            entityId: issueId,
            details: {
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              interactionStatus: interaction.status,
              source: "issue.comment.service",
              result: interaction.result ?? null,
            },
          });
        }
      }

      return redactIssueComment(comment, currentUserRedactionOptions.enabled);
    },

    validateExistingBoardUserCommentRetry: (
      existing: typeof issueComments.$inferSelect,
      body: string,
      censorUsernameInLogs: boolean,
    ) => {
      const redactedBody = redactCurrentUserText(body, {
        enabled: censorUsernameInLogs,
      });
      if (existing.body !== redactedBody) {
        throw conflict("Message request ID was already used for different content");
      }
      return redactIssueComment(existing, censorUsernameInLogs);
    },

    prepareFastLockedBoardUserCommentWrite: async (
      tx: Db,
      input: {
        id: string;
        companyId: string;
        issueId: string;
        userId: string;
        body: string;
        censorUsernameInLogs: boolean;
        clientRequestId?: string | null;
        presentation?: unknown;
        metadata?: unknown;
        kvLabels?: Record<string, string>;
        schemaBlocks?: SchemaBlock[];
        isConversation: boolean;
        updateIssueRecency: boolean;
      },
    ) => {
      if ((input.metadata as Record<string, unknown> | null | undefined)?.chatMessage) {
        throw forbidden("Chat message provenance is server-owned");
      }
      const redactedBody = redactCurrentUserText(input.body, {
        enabled: input.censorUsernameInLogs,
      });
      const presentation = issueCommentPresentationSchema
        .nullable()
        .parse(input.presentation ?? null);
      const metadata = issueCommentMetadataSchema
        .nullable()
        .parse(input.metadata ?? null);
      await notifyIssueRecovery(tx, {
        companyId: input.companyId,
        issueId: input.issueId,
      });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `company:${input.companyId}`);
      const nowSql = sql`statement_timestamp()`;
      return {
        executeInsert: () => {
          const insertPromise = tx
            .insert(issueComments)
            .values({
              id: input.id,
              replyToCommentId: null,
              companyId: input.companyId,
              issueId: input.issueId,
              authorAgentId: null,
              authorUserId: input.userId,
              onBehalfOfUserId: null,
              authorType: "user",
              createdByRunId: null,
              body: redactedBody,
              clientRequestId: input.clientRequestId ?? null,
              presentation,
              metadata,
              ...(input.kvLabels !== undefined ? { kvLabels: input.kvLabels } : {}),
              ...(input.schemaBlocks !== undefined ? { schemaBlocks: input.schemaBlocks } : {}),
              sourceTrust: null,
              createdAt: nowSql,
              updatedAt: nowSql,
            })
            .returning()
            .execute();
          const recencyPromise = input.updateIssueRecency
            ? tx
                .update(issues)
                .set({
                  updatedAt: nowSql,
                  ...(input.isConversation ? { conversationState: "active" } : {}),
                })
                .where(eq(issues.id, input.issueId))
                .execute()
            : Promise.resolve();
          return Promise.all([insertPromise, recencyPromise]).then(([[comment]]) => {
            if (!comment) throw new Error("Failed to create issue comment");
            return redactIssueComment(comment, input.censorUsernameInLogs);
          });
        },
      };
    },

    createAttachment: async (input: {
      issueId: string;
      issueCommentId?: string | null;
      issueLevel?: boolean;
      provider: string;
      objectKey: string;
      contentType: string;
      byteSize: number;
      sha256: string;
      originalFilename?: string | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      createdByRunId?: string | null;
    }) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId, createdByUserId: issues.createdByUserId, responsibleUserId: issues.responsibleUserId })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      return db.transaction(async (tx) => {
        if (input.createdByAgentId && input.issueCommentId) {
          const [lockedIssue] = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.id, issue.id),
                eq(issues.companyId, issue.companyId),
              ),
            )
            .for("update");
          if (!lockedIssue) throw notFound("Issue not found");
        }
        await assertAgentInteraction(tx as unknown as Db, {
          companyId: issue.companyId, actorAgentId: input.createdByAgentId,
          operation: "edit", issueId: issue.id, lock: true,
        });
        const registeredRun =
          input.createdByRunId && isUuidLike(input.createdByRunId)
            ? await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.id, input.createdByRunId),
                    eq(heartbeatRuns.companyId, issue.companyId),
                    ...(input.createdByAgentId
                      ? [eq(heartbeatRuns.agentId, input.createdByAgentId)]
                      : []),
                  ),
                )
                .for("update")
                .then((rows) => rows[0] ?? null)
            : null;
        const registeredRunId = registeredRun?.id ?? null;
        const parentComment = input.issueCommentId
          ? await tx
              .select({
                id: issueComments.id,
                companyId: issueComments.companyId,
                issueId: issueComments.issueId,
                authorType: issueComments.authorType,
                authorAgentId: issueComments.authorAgentId,
                createdByRunId: issueComments.createdByRunId,
                metadata: issueComments.metadata,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.id, input.issueCommentId),
                  isNull(issueComments.deletedAt),
                ),
              )
              .for("update")
              .then((rows) => rows[0] ?? null)
          : null;
        if (input.issueCommentId && !parentComment) {
          throw notFound("Issue comment not found");
        }
        if (
          parentComment &&
          (parentComment.companyId !== issue.companyId ||
            parentComment.issueId !== issue.id)
        ) {
          throw unprocessable(
            "Attachment comment must belong to same issue and company",
          );
        }
        if (input.createdByAgentId && parentComment) {
          if (
            !registeredRunId ||
            parentComment.authorType !== "agent" ||
            parentComment.authorAgentId !== input.createdByAgentId ||
            parentComment.createdByRunId !== registeredRunId
          ) {
            throw unprocessable(
              "Agent attachment comments must belong to the same agent and current run",
              { code: "issue_attachment_parent_run_mismatch" },
            );
          }
          const chatBindings = isExplicitExternalAgentComment(
            parentComment.metadata,
          )
            ? await resolveChatOriginPublicationBindings(
                tx,
                issue.companyId,
                issue.id,
                registeredRunId,
              )
            : [];
          if (chatBindings.length > 0) {
            const alreadySelected =
              await listSelectedChatPresentationAttachments(tx, {
                companyId: issue.companyId,
                issueId: issue.id,
                agentId: input.createdByAgentId,
                runId: registeredRunId,
              });
            if (alreadySelected.length >= MAX_CHAT_PRESENTATION_ATTACHMENTS) {
              throw unprocessable(
                `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
                {
                  code: "chat_attachment_selection_limit_exceeded",
                  limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
                  selectedCount: alreadySelected.length + 1,
                },
              );
            }
          }
        }
        await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
        const [asset] = await tx
          .insert(assets)
          .values({
            companyId: issue.companyId,
            provider: input.provider,
            objectKey: input.objectKey,
            contentType: input.contentType,
            byteSize: input.byteSize,
            sha256: input.sha256,
            originalFilename: input.originalFilename ?? null,
            createdByAgentId: input.createdByAgentId ?? null,
            createdByUserId: input.createdByUserId ?? null,
          })
          .returning();

        const [attachment] = await tx
          .insert(issueAttachments)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            assetId: asset.id,
            issueCommentId: input.issueCommentId ?? null,
            issueLevel: input.issueLevel === true && !input.issueCommentId,
            originatingRunId: registeredRunId,
          })
          .returning();
        const contentPath = `/api/attachments/${attachment.id}/content`;
        const [artifactWorkProduct] = registeredRunId
          ? await tx
              .insert(issueWorkProducts)
              .values({
                companyId: issue.companyId,
                issueId: issue.id,
                type: "artifact",
                provider: "paperclip",
                externalId: attachment.id,
                title: asset.originalFilename ?? "Attachment",
                status: "active",
                reviewState: "none",
                isPrimary: false,
                healthStatus: "unknown",
                metadata: {
                  attachmentId: attachment.id,
                  contentType: asset.contentType,
                  byteSize: asset.byteSize,
                  contentPath,
                  openPath: contentPath,
                  downloadPath: `${contentPath}?download=1`,
                  originalFilename: asset.originalFilename,
                },
                createdByRunId: registeredRunId,
              })
              .returning({ id: issueWorkProducts.id })
          : [];
        if (artifactWorkProduct) {
          emitArtifactCreatedAfterCommit({ companyId: issue.companyId, type: "artifact", provider: "paperclip", creationFlow: "run_deliverable",
            taskId: issue.id, task: issue, runOwnerUserId: input.createdByUserId });
        }

        if (
          input.createdByAgentId &&
          registeredRunId &&
          parentComment?.authorType === "agent" &&
          parentComment.authorAgentId === input.createdByAgentId &&
          parentComment.createdByRunId === registeredRunId &&
          parentComment.metadata?.authorizationReason ===
            CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
        ) {
          const bindings = await resolveChatOriginPublicationBindings(
            tx,
            issue.companyId,
            issue.id,
            registeredRunId,
          );
          for (const binding of bindings) {
            await notifyChatPublicationWork(tx);
            await tx
              .insert(chatPublications)
              .values({
                companyId: issue.companyId,
                endpointId: binding.endpointId,
                conversationId: binding.conversationId,
                issueId: issue.id,
                commentId: parentComment.id,
                idempotencyKey: `attachment:${attachment.id}:${binding.endpointId}`,
                payload: projectSafeChatPublication({
                  classification: "external",
                  source: "agent_comment",
                  text: `Shared ${asset.originalFilename ?? "a file"}.`,
                  attachmentIds: [attachment.id],
                }),
                state: "pending",
              })
              .onConflictDoNothing();
          }
        }

        return {
          id: attachment.id,
          companyId: attachment.companyId,
          issueId: attachment.issueId,
          issueCommentId: attachment.issueCommentId,
          originatingRunId: attachment.originatingRunId,
          assetId: attachment.assetId,
          provider: asset.provider,
          objectKey: asset.objectKey,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          originalFilename: asset.originalFilename,
          createdByAgentId: asset.createdByAgentId,
          createdByUserId: asset.createdByUserId,
          createdAt: attachment.createdAt,
          updatedAt: attachment.updatedAt,
          artifactWorkProductId: artifactWorkProduct?.id ?? null,
        };
      });
    },

    listAttachments: async (issueId: string, companyId?: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(companyId
          ? and(eq(issueAttachments.companyId, companyId), eq(issueAttachments.issueId, issueId))
          : eq(issueAttachments.issueId, issueId))
        .orderBy(desc(issueAttachments.createdAt)),

    listAttachmentsForIssues: async (companyId: string, issueIds: readonly string[]) => {
      const uniqueIds = [...new Set(issueIds)];
      const byIssue = new Map<string, Array<{
        id: string;
        companyId: string;
        issueId: string;
        issueCommentId: string | null;
        originatingRunId: string | null;
        assetId: string;
        provider: string;
        objectKey: string;
        contentType: string;
        byteSize: number;
        sha256: string;
        originalFilename: string | null;
        createdByAgentId: string | null;
        createdByUserId: string | null;
        createdAt: Date;
        updatedAt: Date;
      }>>(uniqueIds.map((id) => [id, []]));
      if (uniqueIds.length === 0) return byIssue;
      const rows = await db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(and(
          eq(issueAttachments.companyId, companyId),
          inArray(issueAttachments.issueId, uniqueIds),
        ))
        .orderBy(desc(issueAttachments.createdAt));
      for (const row of rows) {
        byIssue.get(row.issueId)?.push(row);
      }
      return byIssue;
    },

    getAttachmentById: async (id: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(eq(issueAttachments.id, id))
        .then((rows) => rows[0] ?? null),

    removeAttachment: async (id: string, options?: { mcpCleanup?: McpAttachmentCleanup | null; actorAgentId?: string | null }) =>
      db.transaction(async (tx) => {
        const existing = await tx
          .select({
            id: issueAttachments.id,
            companyId: issueAttachments.companyId,
            issueId: issueAttachments.issueId,
            issueCommentId: issueAttachments.issueCommentId,
            originatingRunId: issueAttachments.originatingRunId,
            assetId: issueAttachments.assetId,
            provider: assets.provider,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            sha256: assets.sha256,
            originalFilename: assets.originalFilename,
            createdByAgentId: assets.createdByAgentId,
            createdByUserId: assets.createdByUserId,
            createdAt: issueAttachments.createdAt,
            updatedAt: issueAttachments.updatedAt,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(eq(issueAttachments.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        await assertAgentInteraction(tx, { companyId: existing.companyId, actorAgentId: options?.actorAgentId,
          operation: "edit", issueId: existing.issueId, lock: true });
        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        await tx.delete(issueAttachments).where(eq(issueAttachments.id, id));
        await tx.delete(assets).where(eq(assets.id, existing.assetId));
        if (options?.mcpCleanup?.id === existing.id && options.mcpCleanup.companyId === existing.companyId
          && options.mcpCleanup.issueId === existing.issueId && options.mcpCleanup.provider === existing.provider
          && options.mcpCleanup.objectKey === existing.objectKey) {
          await recordMcpAttachmentCleanup(tx, options.mcpCleanup);
        }
        return existing;
      }),

    findMentionedAgents: async (companyId: string, body: string) => {
      const explicitAgentMentionIds = extractAgentMentionIds(body);
      if (explicitAgentMentionIds.length === 0) return [];

      const rows = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.companyId, companyId));
      const companyAgentIds = new Set(rows.map((agent) => agent.id));
      return explicitAgentMentionIds.filter((agentId) =>
        companyAgentIds.has(agentId),
      );
    },

    findMentionedProjectIds: async (
      issueId: string,
      opts?: {
        includeCommentBodies?: boolean;
        issue?: { companyId: string; title: string; description: string | null };
      },
    ) => {
      const issue = opts?.issue ?? await db
        .select({
          companyId: issues.companyId,
          title: issues.title,
          description: issues.description,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) return [];

      const mentionedIds = new Set<string>();
      for (const source of [issue.title, issue.description ?? ""]) {
        for (const projectId of extractProjectMentionIds(source)) {
          mentionedIds.add(projectId);
        }
      }

      if (opts?.includeCommentBodies !== false) {
        const comments = await db
          .select({ body: issueComments.body })
          .from(issueComments)
          .where(
            and(
              eq(issueComments.issueId, issueId),
              isNull(issueComments.deletedAt),
            ),
          );

        for (const comment of comments) {
          for (const projectId of extractProjectMentionIds(comment.body)) {
            mentionedIds.add(projectId);
          }
        }
      }

      if (mentionedIds.size === 0) return [];

      const rows = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, issue.companyId),
            inArray(projects.id, [...mentionedIds]),
          ),
        );
      const valid = new Set(rows.map((row) => row.id));
      return [...mentionedIds].filter((projectId) => valid.has(projectId));
    },

    getAncestors: async (issueId: string, known?: { parentId: string | null }) => {
      const raw: Array<{
        id: string;
        companyId: string;
        identifier: string | null;
        title: string;
        description: string | null;
        status: string;
        priority: string;
        assigneeAgentId: string | null;
        projectId: string | null;
        goalId: string | null;
      }> = [];
      const firstParentId = known
        ? known.parentId
        : await issueParentIdStatement(db)
          .execute({ issueId })
          .then((r) => r[0]?.parentId ?? null);
      if (firstParentId && firstParentId !== issueId) {
        const chain = await db.execute<{
          id: string;
          company_id: string;
          identifier: string | null;
          title: string;
          description: string | null;
          status: string;
          priority: string;
          assignee_agent_id: string | null;
          project_id: string | null;
          goal_id: string | null;
        }>(sql`
          with recursive chain as (
            select i.id, i.company_id, i.identifier, i.title, i.description, i.status, i.priority,
              i.assignee_agent_id, i.project_id, i.goal_id, i.parent_id,
              1 as depth, array[${issueId}::uuid, i.id] as path
            from ${issues} i
            where i.id = ${firstParentId}::uuid
            union all
            select p.id, p.company_id, p.identifier, p.title, p.description, p.status, p.priority,
              p.assignee_agent_id, p.project_id, p.goal_id, p.parent_id,
              chain.depth + 1, chain.path || p.id
            from chain
            join ${issues} p on p.id = chain.parent_id
            where chain.depth < 50 and not (p.id = any(chain.path))
          )
          select id, company_id, identifier, title, description, status, priority, assignee_agent_id, project_id, goal_id
          from chain
          order by depth
        `);
        for (const parent of chain) {
          raw.push({
            id: parent.id,
            companyId: parent.company_id,
            identifier: parent.identifier ?? null,
            title: parent.title,
            description: parent.description ?? null,
            status: parent.status,
            priority: parent.priority,
            assigneeAgentId: parent.assignee_agent_id ?? null,
            projectId: parent.project_id ?? null,
            goalId: parent.goal_id ?? null,
          });
        }
      }

      // Batch-fetch referenced projects and goals
      const projectIds = [
        ...new Set(
          raw.map((a) => a.projectId).filter((id): id is string => id != null),
        ),
      ];
      const goalIds = [
        ...new Set(
          raw.map((a) => a.goalId).filter((id): id is string => id != null),
        ),
      ];

      const projectMap = new Map<
        string,
        {
          id: string;
          name: string;
          description: string | null;
          status: string;
          goalId: string | null;
          workspaces: Array<{
            id: string;
            companyId: string;
            projectId: string;
            name: string;
            cwd: string | null;
            repoUrl: string | null;
            repoRef: string | null;
            metadata: Record<string, unknown> | null;
            isPrimary: boolean;
            createdAt: Date;
            updatedAt: Date;
          }>;
          primaryWorkspace: {
            id: string;
            companyId: string;
            projectId: string;
            name: string;
            cwd: string | null;
            repoUrl: string | null;
            repoRef: string | null;
            metadata: Record<string, unknown> | null;
            isPrimary: boolean;
            createdAt: Date;
            updatedAt: Date;
          } | null;
        }
      >();
      const goalMap = new Map<
        string,
        {
          id: string;
          title: string;
          description: string | null;
          level: string;
          status: string;
        }
      >();

      if (projectIds.length > 0) {
        const workspaceRows = await db
          .select()
          .from(projectWorkspaces)
          .where(inArray(projectWorkspaces.projectId, projectIds))
          .orderBy(
            desc(projectWorkspaces.isPrimary),
            asc(projectWorkspaces.createdAt),
            asc(projectWorkspaces.id),
          );
        const workspaceMap = new Map<
          string,
          Array<(typeof workspaceRows)[number]>
        >();
        for (const workspace of workspaceRows) {
          const existing = workspaceMap.get(workspace.projectId);
          if (existing) existing.push(workspace);
          else workspaceMap.set(workspace.projectId, [workspace]);
        }

        const rows = await db
          .select({
            id: projects.id,
            name: projects.name,
            description: projects.description,
            status: projects.status,
            goalId: projects.goalId,
          })
          .from(projects)
          .where(inArray(projects.id, projectIds));
        for (const r of rows) {
          const projectWorkspaceRows = workspaceMap.get(r.id) ?? [];
          const workspaces = projectWorkspaceRows.map((workspace) => ({
            id: workspace.id,
            companyId: workspace.companyId,
            projectId: workspace.projectId,
            name: workspace.name,
            cwd: workspace.cwd,
            repoUrl: workspace.repoUrl ?? null,
            repoRef: workspace.repoRef ?? null,
            metadata:
              (workspace.metadata as Record<string, unknown> | null) ?? null,
            isPrimary: workspace.isPrimary,
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          }));
          const primaryWorkspace =
            workspaces.find((workspace) => workspace.isPrimary) ??
            workspaces[0] ??
            null;
          projectMap.set(r.id, {
            ...r,
            workspaces,
            primaryWorkspace,
          });
          // Also collect goalIds from projects
          if (r.goalId && !goalIds.includes(r.goalId)) goalIds.push(r.goalId);
        }
      }

      if (goalIds.length > 0) {
        const rows = await db
          .select({
            id: goals.id,
            companyId: goals.companyId,
            title: goals.title,
            description: goals.description,
            level: goals.level,
            status: goals.status,
          })
          .from(goals)
          .where(inArray(goals.id, goalIds));
        for (const r of rows) goalMap.set(`${r.companyId}:${r.id}`, r);
      }

      return raw.map(({ companyId: ancestorCompanyId, ...a }) => ({
        ...a,
        project: a.projectId ? (projectMap.get(a.projectId) ?? null) : null,
        goal: a.goalId ? (goalMap.get(`${ancestorCompanyId}:${a.goalId}`) ?? null) : null,
      }));
    },

    getIssueProjectAndGoal: async (issue: {
      companyId: string;
      projectId: string | null;
      goalId: string | null;
    }) => {
      const toDate = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
      const toNullableDate = (value: string | Date | null | undefined): Date | null =>
        value == null ? null : toDate(value);
      type GoalJsonRow = {
        id: string;
        company_id: string;
        title: string;
        description: string | null;
        level: string;
        status: string;
        parent_id: string | null;
        owner_agent_id: string | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      const mapGoal = (row: GoalJsonRow | null | undefined): typeof goals.$inferSelect | null => {
        if (!row) return null;
        return {
          id: row.id,
          companyId: row.company_id,
          title: row.title,
          description: row.description ?? null,
          level: row.level,
          status: row.status,
          parentId: row.parent_id ?? null,
          ownerAgentId: row.owner_agent_id ?? null,
          createdAt: toDate(row.created_at),
          updatedAt: toDate(row.updated_at),
        };
      };

      if (!issue.projectId) {
        const goalRows = await db.execute<{ goal_row: GoalJsonRow | null }>(
          issue.goalId
            ? sql`
                with resolved_goal as (
                  select row_to_json(g) as goal_row, 0 as prio
                  from ${goals} g
                  where g.id = ${issue.goalId}::uuid
                    and g.company_id = ${issue.companyId}::uuid
                  union all
                  select row_to_json(g) as goal_row, 1 as prio
                  from (
                    select g.*
                    from ${goals} g
                    where g.company_id = ${issue.companyId}::uuid
                      and g.level = 'company'
                    order by
                      case
                        when g.status = 'active' and g.parent_id is null then 0
                        when g.parent_id is null then 1
                        else 2
                      end asc,
                      g.created_at asc
                    limit 1
                  ) g
                )
                select goal_row from resolved_goal order by prio asc limit 1
              `
            : sql`
                select row_to_json(g) as goal_row
                from (
                  select g.*
                  from ${goals} g
                  where g.company_id = ${issue.companyId}::uuid
                    and g.level = 'company'
                  order by
                    case
                      when g.status = 'active' and g.parent_id is null then 0
                      when g.parent_id is null then 1
                      else 2
                    end asc,
                    g.created_at asc
                  limit 1
                ) g
              `,
        );
        return { project: null, goal: mapGoal(goalRows[0]?.goal_row) };
      }

      type ProjectJsonRow = {
        id: string;
        company_id: string;
        goal_id: string | null;
        name: string;
        description: string | null;
        visibility: string;
        owner_team_id: string | null;
        privacy_owner_user_id: string | null;
        personal_owner_user_id: string | null;
        status: string;
        lead_agent_id: string | null;
        decision_owner_user_id: string | null;
        target_date: string | null;
        color: string | null;
        icon: string | null;
        env: typeof projects.$inferSelect["env"];
        git_authorization_grant_id: string | null;
        git_authorized_by_user_id: string | null;
        pause_reason: string | null;
        paused_at: string | Date | null;
        execution_workspace_policy: Record<string, unknown> | null;
        archived_at: string | Date | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type ProjectWorkspaceJsonRow = {
        id: string;
        company_id: string;
        project_id: string;
        name: string;
        source_type: string;
        cwd: string | null;
        repo_url: string | null;
        repo_ref: string | null;
        default_ref: string | null;
        visibility: string;
        setup_command: string | null;
        cleanup_command: string | null;
        remote_provider: string | null;
        remote_workspace_ref: string | null;
        shared_workspace_key: string | null;
        metadata: Record<string, unknown> | null;
        is_primary: boolean;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type ManagedPluginJsonRow = {
        id: string;
        plugin_id: string;
        plugin_key: string;
        plugin_display_name: string | null;
        resource_kind: string;
        resource_key: string;
        defaults_json: Record<string, unknown> | null;
        created_at: string | Date;
        updated_at: string | Date;
      };

      const rows = await db.execute<{
        project_row: ProjectJsonRow | null;
        project_goals: ProjectGoalRef[] | null;
        project_workspaces: ProjectWorkspaceJsonRow[] | null;
        managed_by_plugin: ManagedPluginJsonRow | null;
        goal_row: GoalJsonRow | null;
      }>(sql`
        with proj as (
          select * from ${projects} where id = ${issue.projectId}::uuid
        ),
        proj_goals as (
          select pg.goal_id as id, g.title
          from ${projectGoals} pg
          inner join ${goals} g on g.id = pg.goal_id and g.company_id = ${issue.companyId}::uuid
          where pg.project_id = ${issue.projectId}::uuid
        ),
        proj_workspaces as (
          select *
          from ${projectWorkspaces}
          where project_id = ${issue.projectId}::uuid
          order by is_primary desc, created_at asc, id asc
        ),
        proj_managed as (
          select
            pmr.id,
            pmr.plugin_id,
            pmr.plugin_key,
            p.manifest_json->>'displayName' as plugin_display_name,
            pmr.resource_kind,
            pmr.resource_key,
            pmr.defaults_json,
            pmr.created_at,
            pmr.updated_at
          from ${pluginManagedResources} pmr
          inner join ${plugins} p on p.id = pmr.plugin_id
          where pmr.resource_kind = 'project'
            and pmr.resource_id = ${issue.projectId}::uuid
          limit 1
        ),
        resolved_goal as (
          select goal_row from (
            ${issue.goalId ? sql`
              select row_to_json(g) as goal_row, 1 as prio
              from ${goals} g
              where g.id = ${issue.goalId}::uuid
                and g.company_id = ${issue.companyId}::uuid
              union all
            ` : sql``}
            select row_to_json(g) as goal_row, 2 as prio
            from ${goals} g
            where g.id = coalesce((select goal_id from proj), (select id from proj_goals limit 1))
              and g.company_id = ${issue.companyId}::uuid
          ) candidates
          order by prio asc
          limit 1
        )
        select
          (select row_to_json(proj) from proj) as project_row,
          coalesce((select json_agg(row_to_json(proj_goals)) from proj_goals), '[]'::json) as project_goals,
          coalesce((select json_agg(row_to_json(proj_workspaces)) from proj_workspaces), '[]'::json) as project_workspaces,
          (select row_to_json(proj_managed) from proj_managed) as managed_by_plugin,
          (select goal_row from resolved_goal) as goal_row
      `);

      const record = rows[0];
      const goal = mapGoal(record?.goal_row);
      const proj = record?.project_row;
      if (!proj) {
        return { project: null, goal };
      }

      const projectGoalRefs: ProjectGoalRef[] = Array.isArray(record?.project_goals) ? record.project_goals : [];
      const workspaceRows = Array.isArray(record?.project_workspaces) ? record.project_workspaces : [];
      const workspaces: ProjectWorkspace[] = workspaceRows.map((ws) =>
        toProjectWorkspace({
          id: ws.id,
          companyId: ws.company_id,
          projectId: ws.project_id,
          name: ws.name,
          sourceType: ws.source_type,
          cwd: ws.cwd,
          repoUrl: ws.repo_url,
          repoRef: ws.repo_ref,
          defaultRef: ws.default_ref,
          visibility: ws.visibility,
          setupCommand: ws.setup_command,
          cleanupCommand: ws.cleanup_command,
          remoteProvider: ws.remote_provider,
          remoteWorkspaceRef: ws.remote_workspace_ref,
          sharedWorkspaceKey: ws.shared_workspace_key,
          metadata: ws.metadata,
          isPrimary: ws.is_primary,
          createdAt: toDate(ws.created_at),
          updatedAt: toDate(ws.updated_at),
        }),
      );
      const primaryWorkspace = workspaces.find((ws) => ws.isPrimary) ?? workspaces[0] ?? null;
      const codebase = deriveProjectCodebase({
        companyId: proj.company_id,
        projectId: proj.id,
        primaryWorkspace,
        fallbackWorkspaces: workspaces,
      });
      const managedRow = record?.managed_by_plugin ?? null;
      const managedByPlugin: ProjectManagedByPlugin | null = managedRow
        ? {
            id: managedRow.id,
            pluginId: managedRow.plugin_id,
            pluginKey: managedRow.plugin_key,
            pluginDisplayName: managedRow.plugin_display_name ?? managedRow.plugin_key,
            resourceKind: "project",
            resourceKey: managedRow.resource_key,
            defaultsJson: managedRow.defaults_json ?? {},
            createdAt: toDate(managedRow.created_at),
            updatedAt: toDate(managedRow.updated_at),
          }
        : null;

      return {
        project: {
          id: proj.id,
          companyId: proj.company_id,
          urlKey: deriveProjectUrlKey(proj.name, proj.id),
          goalId: proj.goal_id ?? null,
          goalIds: projectGoalRefs.map((entry) => entry.id),
          goals: projectGoalRefs,
          name: proj.name,
          description: proj.description ?? null,
          visibility: proj.visibility,
          ownerTeamId: proj.owner_team_id ?? null,
          privacyOwnerUserId: proj.privacy_owner_user_id ?? null,
          personalOwnerUserId: proj.personal_owner_user_id ?? null,
          status: proj.status,
          leadAgentId: proj.lead_agent_id ?? null,
          decisionOwnerUserId: proj.decision_owner_user_id ?? null,
          targetDate: proj.target_date ?? null,
          color: proj.color ?? null,
          icon: proj.icon ?? null,
          env: proj.env ?? null,
          gitAuthorizationGrantId: proj.git_authorization_grant_id ?? null,
          gitAuthorizedByUserId: proj.git_authorized_by_user_id ?? null,
          pauseReason: proj.pause_reason ?? null,
          pausedAt: toNullableDate(proj.paused_at),
          executionWorkspacePolicy: parseProjectExecutionWorkspacePolicy(proj.execution_workspace_policy) as ProjectExecutionWorkspacePolicy | null,
          codebase,
          workspaces,
          primaryWorkspace,
          managedByPlugin,
          taskCount: undefined as number | undefined,
          budget: undefined as null | undefined,
          archivedAt: toNullableDate(proj.archived_at),
          createdAt: toDate(proj.created_at),
          updatedAt: toDate(proj.updated_at),
        },
        goal,
      };
    },

    listIssueStalledDependencies: async (
      companyId: string,
      issueId: string,
    ): Promise<IssueBlockerStalledWakeContext[]> => {
      const rows = await db.execute<{
        action_id: string;
        kind: string;
        cause: string;
        status: string;
        owner_type: string;
        next_action: string | null;
        issue_id: string;
        identifier: string | null;
        title: string;
        issue_status: string;
        relation: "child" | "blocker";
      }>(issueStalledDependenciesQuery(companyId, issueId));
      return rows.map((row) => ({
        stalledIssueId: row.issue_id,
        stalledIssueIdentifier: row.identifier ?? null,
        stalledIssueTitle: row.title,
        stalledIssueStatus: row.issue_status,
        relation: row.relation,
        recoveryAction: {
          id: row.action_id,
          kind: row.kind,
          cause: row.cause,
          status: row.status,
          ownerType: row.owner_type,
          nextAction: row.next_action ?? "",
        },
      }));
    },

    getIssueExecutionWorkspace: async (
      companyId: string,
      executionWorkspaceId: string,
    ): Promise<ExecutionWorkspace | null> => {
      const toDate = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
      const toNullableDate = (value: string | Date | null | undefined): Date | null =>
        value == null ? null : toDate(value);

      type ExecutionWorkspaceJsonRow = {
        id: string;
        company_id: string;
        project_id: string | null;
        project_workspace_id: string | null;
        source_issue_id: string | null;
        mode: string;
        strategy_type: string;
        name: string;
        status: string;
        cwd: string | null;
        repo_url: string | null;
        base_ref: string | null;
        branch_name: string | null;
        provider_type: string;
        provider_ref: string | null;
        derived_from_execution_workspace_id: string | null;
        last_used_at: string | Date;
        opened_at: string | Date;
        closed_at: string | Date | null;
        cleanup_eligible_at: string | Date | null;
        cleanup_reason: string | null;
        metadata: Record<string, unknown> | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type RuntimeServiceJsonRow = {
        id: string;
        company_id: string;
        project_id: string | null;
        project_workspace_id: string | null;
        execution_workspace_id: string | null;
        issue_id: string | null;
        scope_type: string;
        scope_id: string | null;
        service_name: string;
        status: string;
        lifecycle: string;
        reuse_key: string | null;
        command: string | null;
        cwd: string | null;
        port: number | null;
        url: string | null;
        provider: string;
        provider_ref: string | null;
        owner_agent_id: string | null;
        started_by_run_id: string | null;
        last_used_at: string | Date;
        started_at: string | Date;
        stopped_at: string | Date | null;
        stop_policy: Record<string, unknown> | null;
        exposure: WorkspaceRuntimeService["exposure"] | null;
        exposure_handle: string | null;
        backend_url: string | null;
        health_status: string;
        created_at: string | Date;
        updated_at: string | Date;
      };

      const rows = await db.execute<{
        workspace_row: ExecutionWorkspaceJsonRow | null;
        project_workspace_metadata: Record<string, unknown> | null;
        exec_runtime_services: RuntimeServiceJsonRow[] | null;
        proj_runtime_services: RuntimeServiceJsonRow[] | null;
      }>(sql`
        with ew as (
          select * from ${executionWorkspaces} where id = ${executionWorkspaceId}::uuid
        ),
        pw as (
          select pw.id, pw.metadata
          from ${projectWorkspaces} pw
          inner join ew on ew.project_workspace_id = pw.id
          where pw.company_id = ${companyId}::uuid
            and ew.company_id = ${companyId}::uuid
            and ew.mode = 'shared_workspace'
        ),
        exec_rs as (
          select wrs.*
          from ${workspaceRuntimeServices} wrs
          inner join ew on wrs.execution_workspace_id = ew.id
          where wrs.company_id = ${companyId}::uuid
            and ew.company_id = ${companyId}::uuid
          order by wrs.updated_at desc, wrs.created_at desc
        ),
        proj_rs as (
          select wrs.*
          from ${workspaceRuntimeServices} wrs
          inner join pw on wrs.project_workspace_id = pw.id
          where wrs.company_id = ${companyId}::uuid
            and wrs.scope_type = 'project_workspace'
          order by wrs.updated_at desc, wrs.created_at desc
        )
        select
          (select row_to_json(ew) from ew) as workspace_row,
          (select pw.metadata from pw limit 1) as project_workspace_metadata,
          coalesce((select json_agg(row_to_json(exec_rs)) from exec_rs), '[]'::json) as exec_runtime_services,
          coalesce((select json_agg(row_to_json(proj_rs)) from proj_rs), '[]'::json) as proj_runtime_services
      `);

      const record = rows[0];
      const ew = record?.workspace_row;
      if (!ew) return null;
      if (ew.company_id !== companyId) {
        throw forbidden("Task workspace access is no longer available");
      }

      const mapRuntimeRow = (row: RuntimeServiceJsonRow): typeof workspaceRuntimeServices.$inferSelect => ({
        id: row.id,
        companyId: row.company_id,
        projectId: row.project_id ?? null,
        projectWorkspaceId: row.project_workspace_id ?? null,
        executionWorkspaceId: row.execution_workspace_id ?? null,
        issueId: row.issue_id ?? null,
        scopeType: row.scope_type,
        scopeId: row.scope_id ?? null,
        serviceName: row.service_name,
        status: row.status,
        lifecycle: row.lifecycle,
        reuseKey: row.reuse_key ?? null,
        command: row.command ?? null,
        cwd: row.cwd ?? null,
        port: row.port ?? null,
        url: row.url ?? null,
        provider: row.provider,
        providerRef: row.provider_ref ?? null,
        ownerAgentId: row.owner_agent_id ?? null,
        startedByRunId: row.started_by_run_id ?? null,
        lastUsedAt: toDate(row.last_used_at),
        startedAt: toDate(row.started_at),
        stoppedAt: toNullableDate(row.stopped_at),
        stopPolicy: row.stop_policy ?? null,
        exposure: row.exposure ?? null,
        exposureHandle: row.exposure_handle ?? null,
        backendUrl: row.backend_url ?? null,
        healthStatus: row.health_status,
        createdAt: toDate(row.created_at),
        updatedAt: toDate(row.updated_at),
      });

      const workspaceRow: typeof executionWorkspaces.$inferSelect = {
        id: ew.id,
        companyId: ew.company_id,
        projectId: ew.project_id ?? null,
        projectWorkspaceId: ew.project_workspace_id ?? null,
        sourceIssueId: ew.source_issue_id ?? null,
        mode: ew.mode,
        strategyType: ew.strategy_type,
        name: ew.name,
        status: ew.status,
        cwd: ew.cwd ?? null,
        repoUrl: ew.repo_url ?? null,
        baseRef: ew.base_ref ?? null,
        branchName: ew.branch_name ?? null,
        providerType: ew.provider_type,
        providerRef: ew.provider_ref ?? null,
        derivedFromExecutionWorkspaceId: ew.derived_from_execution_workspace_id ?? null,
        lastUsedAt: toDate(ew.last_used_at),
        openedAt: toDate(ew.opened_at),
        closedAt: toNullableDate(ew.closed_at),
        cleanupEligibleAt: toNullableDate(ew.cleanup_eligible_at),
        cleanupReason: ew.cleanup_reason ?? null,
        metadata: ew.metadata ?? null,
        createdAt: toDate(ew.created_at),
        updatedAt: toDate(ew.updated_at),
      };

      const execRows = selectCurrentRuntimeServiceRows(
        (Array.isArray(record?.exec_runtime_services) ? record.exec_runtime_services : []).map(mapRuntimeRow),
      );
      const projRows = selectCurrentRuntimeServiceRows(
        (Array.isArray(record?.proj_runtime_services) ? record.proj_runtime_services : []).map(mapRuntimeRow),
      );
      const effectiveRows = selectEffectiveRuntimeServicesForExecutionWorkspace(
        workspaceRow,
        execRows,
        projRows,
        record?.project_workspace_metadata ?? null,
      );
      return toExecutionWorkspace(
        workspaceRow,
        effectiveRows.map(toExecutionWorkspaceRuntimeService),
      );
    },

    assertReassignmentStorageCompatible: (
      input: Parameters<typeof assertTaskReassignmentStorageCompatible>[1],
    ) => assertTaskReassignmentStorageCompatible(db, input),

    assignUnassignedBoardIssuesToProject: async (
      input: {
        companyId: string;
        projectId: string;
        issueIds: readonly string[];
        actor: {
          actorType: "user" | "agent";
          actorId: string;
          userId?: string | null;
          agentId?: string | null;
          runId?: string | null;
          runStopId?: string | null;
          authSource?: string | null;
          agentApiKeyId?: string | null;
        };
        activitySource?: string;
      },
      dbOrTx: any = db,
      postCommitActivityPublications?: ActivityPublication[],
    ): Promise<Array<{ id: string; identifier: string | null; projectId: string | null; goalId: string | null }>> => {
      const sortedIds = [...new Set(input.issueIds)].sort();
      if (sortedIds.length === 0) return [];

      const ownedActivityPublications: ActivityPublication[] = [];
      const activityPublications = postCommitActivityPublications ?? ownedActivityPublications;

      const runBatch = async (tx: any) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${input.companyId}`}, 0))`,
        );

        const [projectRow, defaultCompanyGoal, experimental, lockedRows] = await Promise.all([
          tx
            .select({
              id: projects.id,
              visibility: projects.visibility,
              goalId: projects.goalId,
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
            .then(
              (
                rows: Array<{
                  id: string;
                  visibility: string;
                  goalId: string | null;
                  executionWorkspacePolicy: unknown;
                }>,
              ) => rows[0] ?? null,
            ),
          getDefaultCompanyGoal(tx, input.companyId),
          instanceSettings.getExperimental({ db: tx }),
          tx
            .select()
            .from(issues)
            .where(and(eq(issues.companyId, input.companyId), inUuidArray(issues.id, sortedIds)))
            .orderBy(asc(issues.id))
            .for("no key update") as Promise<Array<typeof issues.$inferSelect>>,
        ]);

        if (!projectRow) {
          throw notFound("Project not found");
        }

        // Skip any task already assigned to a project under the row lock (for example by a
        // concurrent attach) before any privacy, workspace, goal, row-write, or activity logic.
        const eligibleRows = lockedRows.filter(
          (row) => row.scope === "board" && row.projectId === null && !row.conversationAgentId,
        );
        if (eligibleRows.length === 0) return [];

        const actorAgentId = input.actor.agentId ?? null;
        const actorUserId = input.actor.userId ?? null;
        const actorRunId = input.actor.runId ?? null;

        if (actorAgentId && actorRunId) {
          const actorRun = await assertAgentRunWriteAllowed(tx, input.companyId, {
            agentId: actorAgentId,
            runId: actorRunId,
            stopId: input.actor.runStopId,
            source: input.actor.authSource,
          });
          for (const row of eligibleRows) {
            assertHandedOffRunTaskOwnership(actorRun, row);
          }
        }

        await assertAgentBatchEditInteraction(tx as unknown as Db, {
          companyId: input.companyId,
          actorAgentId,
          issues: eligibleRows,
          lock: true,
        });

        await notifyChatInboundWakeNotices(tx, { companyId: input.companyId });

        const workspacePatches = await executionWorkspaceService(
          tx as unknown as Db,
        ).reconcileProjectWorkspacesForProjectMoveBatch(
          {
            companyId: input.companyId,
            tasks: eligibleRows,
            nextProjectId: input.projectId,
            nextProjectExecutionWorkspacePolicy: projectRow.executionWorkspacePolicy,
            isolatedWorkspacesEnabled: experimental.enableIsolatedWorkspaces,
            enableIsolatedWorkspacesByDefault: experimental.enableIsolatedWorkspacesByDefault,
          },
          tx,
        );

        const isPrivateDestination = projectRow.visibility === "private";
        const previousById = new Map(eligibleRows.map((row) => [row.id, row]));

        const updatePayloads = eligibleRows.map((row) => {
          const nextGoalId = resolveNextIssueGoalId({
            currentProjectId: null,
            currentGoalId: row.goalId,
            currentProjectGoalId: null,
            projectId: input.projectId,
            goalId: undefined,
            projectGoalId: projectRow.goalId,
            defaultGoalId: defaultCompanyGoal?.id ?? null,
          });
          const nextVisibility = isPrivateDestination ? "private" : row.visibility;
          const nextPrivacyRootIssueId = isPrivateDestination
            ? (row.privacyRootIssueId ?? row.id)
            : row.privacyRootIssueId;
          const wsPatch = workspacePatches.get(row.id);

          return {
            id: row.id,
            goal_id: nextGoalId,
            visibility: nextVisibility,
            privacy_root_issue_id: nextPrivacyRootIssueId,
            project_workspace_id: wsPatch ? wsPatch.projectWorkspaceId : row.projectWorkspaceId,
            workspace_selection: wsPatch ? wsPatch.workspaceSelection : row.workspaceSelection,
            execution_workspace_settings: wsPatch
              ? wsPatch.executionWorkspaceSettings
              : row.executionWorkspaceSettings,
            workspace_binding_revision: wsPatch
              ? wsPatch.workspaceBindingRevision
              : row.workspaceBindingRevision,
          };
        });

        const updatedRows = (await tx.execute(sql`
          update issues as i
          set
            project_id = ${input.projectId}::uuid,
            goal_id = v.goal_id,
            visibility = v.visibility,
            privacy_root_issue_id = v.privacy_root_issue_id,
            project_workspace_id = v.project_workspace_id,
            workspace_selection = v.workspace_selection,
            execution_workspace_settings = v.execution_workspace_settings,
            workspace_binding_revision = v.workspace_binding_revision,
            updated_at = now()
          from jsonb_to_recordset(${JSON.stringify(updatePayloads)}::text::jsonb) as v(
            id uuid,
            goal_id uuid,
            visibility text,
            privacy_root_issue_id uuid,
            project_workspace_id uuid,
            workspace_selection jsonb,
            execution_workspace_settings jsonb,
            workspace_binding_revision integer
          )
          where i.company_id = ${input.companyId}::uuid
            and i.id = v.id
          returning
            i.id,
            i.company_id as "companyId",
            i.identifier,
            i.project_id as "projectId",
            i.goal_id as "goalId",
            i.visibility,
            i.privacy_root_issue_id as "privacyRootIssueId",
            i.assignee_agent_id as "assigneeAgentId",
            i.assignee_user_id as "assigneeUserId",
            i.responsible_user_id as "responsibleUserId",
            i.created_by_user_id as "createdByUserId"
        `)) as unknown as Array<{
          id: string;
          companyId: string;
          identifier: string | null;
          projectId: string | null;
          goalId: string | null;
          visibility: string;
          privacyRootIssueId: string | null;
          assigneeAgentId: string | null;
          assigneeUserId: string | null;
          responsibleUserId: string | null;
          createdByUserId: string | null;
        }>;

        if (updatedRows.length === 0) return [];

        let fallbackRunResponsibleUserId: string | null = null;
        let fallbackApiKeyResponsibleUserId: string | null = null;
        let fallbackCompanyResponsibleUserId: string | null = null;
        if (input.actor.actorType !== "user") {
          const [runRow, apiKeyRow, companyRow] = await Promise.all([
            actorRunId
              ? tx
                  .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
                  .from(heartbeatRuns)
                  .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, actorRunId)))
                  .limit(1)
                  .then((rows: Array<{ responsibleUserId: string | null }>) => rows[0] ?? null)
              : Promise.resolve(null),
            input.actor.agentApiKeyId
              ? tx
                  .select({ responsibleUserId: agentApiKeys.responsibleUserId })
                  .from(agentApiKeys)
                  .where(
                    and(
                      eq(agentApiKeys.companyId, input.companyId),
                      eq(agentApiKeys.id, input.actor.agentApiKeyId),
                      ...(actorAgentId ? [eq(agentApiKeys.agentId, actorAgentId)] : []),
                    ),
                  )
                  .limit(1)
                  .then((rows: Array<{ responsibleUserId: string | null }>) => rows[0] ?? null)
              : Promise.resolve(null),
            tx
              .select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
              .from(companies)
              .where(eq(companies.id, input.companyId))
              .limit(1)
              .then((rows: Array<{ defaultResponsibleUserId: string | null }>) => rows[0] ?? null),
          ]);
          fallbackRunResponsibleUserId = runRow?.responsibleUserId ?? null;
          fallbackApiKeyResponsibleUserId = apiKeyRow?.responsibleUserId ?? null;
          fallbackCompanyResponsibleUserId = companyRow?.defaultResponsibleUserId ?? null;
        }
        const resolveRowResponsibleUserId = (row: {
          responsibleUserId: string | null;
          createdByUserId: string | null;
        }) =>
          input.actor.actorType === "user"
            ? input.actor.actorId
            : (fallbackRunResponsibleUserId ??
              row.responsibleUserId ??
              row.createdByUserId ??
              fallbackApiKeyResponsibleUserId ??
              fallbackCompanyResponsibleUserId ??
              null);

        if (isPrivateDestination) {
          const privateSeeds = updatedRows
            .filter((row) => row.visibility === "private")
            .map((row) => ({
              id: row.id,
              root_id: row.privacyRootIssueId ?? row.id,
            }));
          const protectedDescendants =
            privateSeeds.length > 0
              ? ((await tx.execute(sql`
                  with recursive seeds as (
                    select s.id, s.root_id
                    from jsonb_to_recordset(${JSON.stringify(privateSeeds)}::text::jsonb) as s(
                      id uuid,
                      root_id uuid
                    )
                  ),
                  descendants as (
                    select i.id, i.parent_id, i.privacy_parent_issue_id, s.root_id, true as is_seed
                    from issues i
                    inner join seeds s on s.id = i.id
                    where i.company_id = ${input.companyId}::uuid
                    union
                    select i.id, i.parent_id, i.privacy_parent_issue_id, d.root_id, false as is_seed
                    from issues i
                    inner join descendants d
                      on i.parent_id = d.id or i.privacy_parent_issue_id = d.id
                    where i.company_id = ${input.companyId}::uuid
                  ),
                  distinct_descendants as (
                    select distinct on (id) id, root_id
                    from descendants
                    where not is_seed
                    order by id, root_id
                  )
                  update issues as i
                  set
                    visibility = 'private',
                    privacy_root_issue_id = d.root_id,
                    privacy_parent_issue_id = coalesce(i.privacy_parent_issue_id, i.parent_id),
                    updated_at = now()
                  from distinct_descendants d
                  where i.company_id = ${input.companyId}::uuid
                    and i.id = d.id
                  returning
                    i.id,
                    i.company_id as "companyId",
                    i.visibility,
                    i.assignee_agent_id as "assigneeAgentId",
                    i.assignee_user_id as "assigneeUserId"
                `)) as unknown as Array<{
                  id: string;
                  companyId: string;
                  visibility: string;
                  assigneeAgentId: string | null;
                  assigneeUserId: string | null;
                }>)
              : [];

          const grantEntries = [
            ...updatedRows.map((row) => ({
              issue: row,
              previous: previousById.get(row.id) ?? null,
            })),
            ...protectedDescendants.map((descendant) => ({
              issue: descendant,
              previous: null,
            })),
          ];
          await ensureAssignmentIssueAccessGrantsBatch(
            tx,
            input.companyId,
            grantEntries,
            {
              agentId: actorAgentId,
              userId: actorUserId,
              responsibleUserId:
                input.actor.actorType === "user"
                  ? input.actor.actorId
                  : (fallbackRunResponsibleUserId ??
                    fallbackApiKeyResponsibleUserId ??
                    fallbackCompanyResponsibleUserId ??
                    null),
            },
            activityPublications,
          );
        }

        await notifyIssueAttentionRetentionWork(tx, {
          companyId: input.companyId,
          issueIds: updatedRows.map((row) => row.id),
        });

        await logActivitiesBatch(
          tx as Db,
          updatedRows.map((updated) => {
            const previous = previousById.get(updated.id)!;
            return {
              companyId: input.companyId,
              actorType: input.actor.actorType,
              actorId: input.actor.actorId,
              agentId: actorAgentId,
              runId: actorRunId,
              agentApiKeyId: input.actor.agentApiKeyId ?? null,
              responsibleUserIdOverride: resolveRowResponsibleUserId(updated),
              action: "issue.updated",
              entityType: "issue",
              entityId: updated.id,
              details: {
                projectId: updated.projectId,
                ...(updated.goalId !== previous.goalId ? { goalId: updated.goalId } : {}),
                identifier: updated.identifier,
                ...(input.activitySource ? { source: input.activitySource } : {}),
                _previous: {
                  projectId: previous.projectId,
                  ...(updated.goalId !== previous.goalId ? { goalId: previous.goalId } : {}),
                },
              },
            };
          }),
          activityPublications,
        );

        return updatedRows.map((row) => ({
          id: row.id,
          identifier: row.identifier,
          projectId: row.projectId,
          goalId: row.goalId,
        }));
      };

      const result = await (dbOrTx === db ? db.transaction(runBatch) : runBatch(dbOrTx));
      if (dbOrTx === db && !postCommitActivityPublications) {
        for (const publication of ownedActivityPublications) {
          publishActivity(publication);
        }
      }
      return result;
    },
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
