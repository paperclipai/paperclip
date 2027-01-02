import { projectGitAuthorizationService } from "../../../services/project-git-authorization.js";
import { notifyStrandedAgentStatus } from "../../../services/live-run-recovery-notifications.js";
import { notifyDeferredExecutionWork } from "../../../services/deferred-execution-notifications.js";
import { writeDeferredExecutionWait } from "../../../services/deferred-execution-wait.js";
import { recordExecutionWait } from "../../../services/execution-wait.js";
import type { ActivityPublication } from "../../../services/activity-log.js";
import { notifyQueuedRunDispatch, notifyRunDispatch } from "../../../services/run-dispatch-notifications.js";
import { notifyExternalConversationSettlement } from "../../../services/external-conversation-settlement-notifications.js";
import { notifyNativeStatusReassessment } from "../../../services/native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../../../services/unsafe-workspace-export-notifications.js";
import { notifyChatInboundWakeNotices } from "../../../services/chat-inbound-wake-notice-notifications.js";
import { notifyChatRunMilestones } from "../../../services/chat-run-milestone-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { isAcknowledgedNativeReassignmentStop, isAcknowledgedNativeStop } from "../../../services/acknowledged-native-stop.js";
import { hasAcknowledgedExternalReplyDecline } from "../../external-agents/index.js";
import { isVerifiedPreDispatchTaskWaitRun } from "../../../services/heartbeat/run-failure-cause.js";
import { readRunCancellation } from "../../../services/run-cancellation.js";
import { readRefusedTaskChatRetry, readTaskRetryIntent } from "../../../services/task-retry.js";
import { withRunRedactionHistory } from "../../../services/run-secret-redaction.js";
import { CHAT_COMPLETION_WAKE_REASON, isCompletedOnboardingHandoffWake, settleReportedChatCompletions } from "../../../services/chat-completion-delivery.js";
import { isAuthorizedIssueTimerWake } from "../../../services/issue-timers.js";
import { earlierDeclinedOutcomeReply } from "../../../services/chat-interaction-outcome-report.js";
import { currentConversationCommentCondition, isConversation, isConversationReset } from "../../../services/agent-conversations.js";
import { getExecutionBlocker, getExecutionOwnershipBlocker, hasPendingRunCleanup, listExecutionBlockersForIssues } from "../../../services/execution-blocker.js";
import { preserveTaskRemoteWorkspaceWriter } from "../../../services/native-runtime/native-failed-workspace-recovery.js";
import type { WakeRecoveryAdmissionStore } from "../application/recovery-admission.js";
import { createWakeRecoveryDeferral } from "../application/recovery-deferral.js";
import { nativeManualAdmissionHoldsExecution } from "../../../services/native-runtime/native-runner-ownership.js";
import { hasActiveAcceptedNativeSuccessResult } from "../../../services/native-runtime/native-workspace-finalization-state.js";
import { and, asc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { inTextArray, inUuidArray } from "../../../database-id-filter.js";
import { readReleaseRun, type ReleaseRun } from "./release-run-read.js";
import { isGovernancePauseStop } from "../../../services/governance-pause-stop.js";
import { agentRunSupersededByFreshContinuation } from "../../../agent-run-cancellation.js";
import { freshContinuationIsolatesRun } from "../../../services/fresh-continuation-fallback.js";
import type { Db } from "@paperclipai/db";
import { deliveredQueuedCommentIds, EXTERNAL_CHAT_MESSAGE_WAKE_MUTATION, EXTERNAL_CHAT_MESSAGE_WAKE_REASON, undeliveredLegacyUserCommentIds } from "../../../services/queued-comment-delivery.js";
import { extractIssueReferenceIdentifiers, isUuidLike } from "@paperclipai/shared";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  chatActions,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { hasConversationContinuationPolicy } from "../../../services/conversation-continuation.js";
import { readQueuedInteractionResponse } from "../../../services/queued-interaction-response.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../../../services/legacy-execution-recovery.js";
import {
  authorizeFailedChatRunRetryWake,
  FailedChatRunRetryAuthorizationError,
  withDurableChatAdmission,
  type DurableChatWakeupRequest,
} from "../../../services/durable-chat-wakeup.js";
import { isExternalChatWaitAuthorizationContention } from "../../../services/native-runtime/chat-attachment-reuse.js";
import { isRetiredExternalChatQuestionSource } from "../../../services/question-response-delivery.js";
import { HttpError } from "../../../errors.js";
import { evaluateAgentInvokabilityFromDb } from "../../../services/agent-invokability.js";
import { issueTreeControlService, isVerifiedIssueTreeControlInteractionWake } from "../../../services/issue-tree-control.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "../../../services/recovery/pause-hold-guard.js";
import { classifyContinuationFailure, hasPendingWakeInteraction } from "../../../services/recovery/service.js";
import { executionRetryAccounting } from "../../../services/execution-recovery-attempt.js";
import { issueService } from "../../../services/issues.js";
import { issueRecoveryActionService } from "../../../services/issue-recovery-actions.js";
import { readContinuationAttempt } from "../../../services/recovery/run-liveness-continuations.js";
import { admitExplicitNativeContinuation } from "../../../services/explicit-native-continuation.js";
import { withRecoveryContext } from "../../../services/recovery/status-only-context.js";
import { attentionNeutralWakeupUpdate } from "../../../services/attention-live-invalidation.js";
import { parseIssueExecutionState } from "../../../services/issue-execution-policy.js";
import {
  DEFERRED_WAKE_CONTEXT_KEY,
  queuedCommentIdsFromRunContext,
  queuedCommentIdsFromWakePayload,
  withQueuedCommentIdsInWakePayload,
} from "../../../lib/queued-comment-context.js";
import { CHAT_CONVERSATION_ID_KEY, extractWakeCommentIds, readWakeChatConversationId } from "../../run-dispatch/index.js";
import { deferredWakeHoldsNoOtherConversation, otherConversationCommentIds, splitOtherConversationMessages } from "./chat-conversation-batch.js";
import { hasInteractionContinuationWakeContext } from "../domain/context.js";
import { decidePreDrain, type PreDrainFacts } from "../domain/policy.js";
import {
  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
  isConfigurationIncompleteFailedRun,
  isWorkspaceValidationFailedRun,
  parseObject,
  readNonEmptyString,
} from "../domain/values.js";
import type {
  DeferredWakeCandidate,
  InvokableAgentSnapshot,
  IssueLockWriter,
  IssueSnapshot,
  LockedIssueExecution,
  ReleaseTransactionResult,
  RunSnapshot,
  WakeAdmissionReader,
  WakeAdmissionWriter,
  WakeQueueHost,
  WakeQueueTransaction,
} from "../application/ports.js";
import type { FreshIssueRunStore } from "../application/fresh-issue-run.js";
import type { IssueWakeAdmissionOutcome } from "../application/issue-wake-admission.js";
import type { RunSummary } from "../application/types.js";

const DEFERRED_WAKE_STATUS = "deferred_issue_execution";
/** Wake outcome for a deferred chat wake whose news an earlier reply already gave. */
export const ALREADY_REPORTED_WAKE_REASON = "Already reported by an earlier reply in this conversation";
const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type IssueRow = typeof issues.$inferSelect;
export type IssueAdmissionDbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type IssueAdmissionTarget = {
  companyId: string;
  issueId: string;
  durableChatRequest?: DurableChatWakeupRequest;
};

function normalizeAgentNameKey(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function toRequestedByActorType(value: string | null): "user" | "agent" | "system" | null {
  // The database column is free text; map any value outside the union to
  // null instead of widening the type back to string.
  return value === "user" || value === "agent" || value === "system" ? value : null;
}

function toRunSnapshot(row: ReleaseRun): RunSnapshot {
  const configurationIncompletePayload = parseObject(parseObject(row.resultJson).configurationIncomplete);
  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    status: row.status,
    runtimeMode: row.runtimeMode,
    conversationContinuation: row.runtimeMode === "legacy" && hasConversationContinuationPolicy(row.resultJson),
    errorCode: row.errorCode,
    responsibleUserId: row.responsibleUserId,
    contextSnapshot: parseObject(row.contextSnapshot),
    configurationIncompletePayload: Object.keys(configurationIncompletePayload).length > 0 ? configurationIncompletePayload : null,
    operatorStopped: isOperatorStoppedRunRow(row),
    retryableBeforeProviderWork: isRetryableBeforeProviderWorkRunRow(row),
    executionRetryAccounting: carriedRetryAccounting(row),
  };
}

function carriedRetryAccounting(row: ReleaseRun): Record<string, unknown> | null {
  const accounting = executionRetryAccounting(row);
  return accounting.failureRetries > 0 || accounting.maxTurnContinuations > 0 || (accounting.interruptedPreparations ?? 0) > 0
    || (accounting.storageWaits ?? 0) > 0 || (accounting.agentDirectoryWaits ?? 0) > 0 || (accounting.runtimeUpdateWaits ?? 0) > 0
    || (accounting.runtimeCapacityWaits ?? 0) > 0 || (accounting.serverRestarts ?? 0) > 0 ? { ...accounting } : null;
}

export function isRetryableBeforeProviderWorkRunRow(row: ReleaseRun): boolean {
  const recovery = parseObject(parseObject(row.resultJson).executionRecovery);
  return ["failed", "timed_out", "interrupted"].includes(row.status)
    && recovery.kind === "bootstrap" && recovery.providerWorkStarted === false
    && classifyContinuationFailure(row).kind === "transient_infra";
}

const OPERATOR_STOP_ERROR_CODES = new Set(["operator_interrupted", "agent_paused"]);

/** Mirrors recovery's `isOperatorCancelledRun`, plus agent pause, for the release-time recovery tail. */
export function isOperatorStoppedRunRow(row: Pick<HeartbeatRunRow, "status" | "errorCode" | "resultJson">): boolean {
  if (row.status !== "cancelled") return false;
  const cancellation = readRunCancellation(row.resultJson);
  if (cancellation?.source === "queued_message") return false;
  if (cancellation?.source === "operator" && cancellation.expected) return true;
  // A pause's stop (budget, agent or lifecycle pause) is intentional too: the
  // release must not treat the paused agent's task as stranded work.
  if (isGovernancePauseStop(row)) return true;
  if (row.errorCode && OPERATOR_STOP_ERROR_CODES.has(row.errorCode)) return true;
  const actorType = parseObject(row.resultJson).cancelledByActorType;
  return actorType === "user" || actorType === "board";
}

function toIssueSnapshot(row: IssueRow): IssueSnapshot {
  return {
    conversationAgentId: row.conversationAgentId,
    conversationUserId: row.conversationUserId,
    conversationState: row.conversationState,
    id: row.id,
    companyId: row.companyId,
    identifier: row.identifier ?? "",
    status: row.status,
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
    hiddenAt: row.hiddenAt,
    originKind: row.originKind,
    monitorNextCheckAt: row.monitorNextCheckAt,
    executionState: (row.executionState as Record<string, unknown> | null) ?? null,
    responsibleUserId: row.responsibleUserId,
    parentId: row.parentId,
    originId: row.originId,
    originRunId: row.originRunId,
  };
}

function toRunSummary(row: HeartbeatRunRow): RunSummary {
  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    invocationSource: row.invocationSource,
    triggerDetail: row.triggerDetail,
    wakeupRequestId: row.wakeupRequestId,
  };
}

function toDeferredWakeCandidate(row: typeof agentWakeupRequests.$inferSelect): DeferredWakeCandidate {
  const payload = parseObject(row.payload);
  const queuedCommentIds = queuedCommentIdsFromWakePayload(payload);
  const deferredContextSeed = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
  const deferredCommentIds = extractWakeCommentIds(deferredContextSeed);
  const wakeReason = readNonEmptyString(deferredContextSeed.wakeReason);
  const queuedReason = wakeReason ?? readNonEmptyString(row.reason);
  const queuedWakeIsCommentOnly =
    !queuedReason ||
    queuedReason === "issue_commented" ||
    queuedReason === "issue_reopened_via_comment" ||
    queuedReason === "issue_comment_mentioned" ||
    // An inbound chat message wake carries only its saved messages. When a
    // completed run already received them, nothing is left to start, and a
    // reviewed chat run with no message cannot be attested.
    (queuedReason === EXTERNAL_CHAT_MESSAGE_WAKE_REASON && payload.mutation === EXTERNAL_CHAT_MESSAGE_WAKE_MUTATION);
  const preservesIndependentContinuation =
    hasInteractionContinuationWakeContext(deferredContextSeed) ||
    deferredContextSeed.resumeIntent === true ||
    !queuedWakeIsCommentOnly;

  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    reason: row.reason,
    source: row.source,
    triggerDetail: row.triggerDetail,
    requestedByActorType: toRequestedByActorType(row.requestedByActorType),
    requestedByActorId: row.requestedByActorId,
    payload,
    queuedCommentIds,
    preservesIndependentContinuation,
    deferredContextSeed,
    deferredCommentIds,
    wakeReason,
  };
}

export type WakeQueuePostgresAdapterDeps = {
  [Port in keyof WakeQueueHost]: (
    input: Parameters<WakeQueueHost[Port]>[0],
    reader: Pick<Db, "select">,
  ) => ReturnType<WakeQueueHost[Port]>;
};

function buildHost(tx: Db, deps: WakeQueuePostgresAdapterDeps): WakeQueueHost {
  return {
    resolveResponsibleUserId: (input) => deps.resolveResponsibleUserId(input, tx),
    getRoutineEnv: (input) => deps.getRoutineEnv(input, tx),
    resolveSessionBeforeForWakeup: (input) => deps.resolveSessionBeforeForWakeup(input, tx),
  };
}

function buildTransaction(tx: Db, deps: WakeQueuePostgresAdapterDeps, db: Db, run: ReleaseRun | null): WakeQueueTransaction {
  const treeControlSvc = issueTreeControlService(tx);
  const issuesSvc = issueService(tx);
  const interruptQueueId = run && run.runtimeMode !== "native" && run.status === "cancelled"
    ? readNonEmptyString(run.resultJson?.queuedCommentInterruptQueueId)
    : null;

  return {
    async findInvokableAgent({ companyId, agentId }): Promise<InvokableAgentSnapshot | null> {
      const agent = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) return null;
      const invokability = await evaluateAgentInvokabilityFromDb(tx, agent);
      return { id: agent.id, companyId: agent.companyId, name: agent.name, invokable: invokability.invokable,
        paused: !invokability.invokable && invokability.reason === "paused" };
    },

    async findNextDeferredWake({ companyId, issueId, excludedWakeIds }) {
      while (true) {
        const row = await tx
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
              excludedWakeIds?.length ? notInArray(agentWakeupRequests.id, excludedWakeIds) : undefined,
              sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
              run === null ? sql`${agentWakeupRequests.payload} -> 'executionWait' IS NULL` : undefined,
              run === null ? sql`coalesce(${agentWakeupRequests.idempotencyKey}, '') NOT LIKE 'chat-inbound:%'` : undefined,
              interruptQueueId ? eq(agentWakeupRequests.id, interruptQueueId) : undefined,
              interruptQueueId && run ? eq(agentWakeupRequests.agentId, run.agentId) : undefined,
            ),
          )
          .orderBy(asc(agentWakeupRequests.requestedAt))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!row) return null;
        const candidate = toDeferredWakeCandidate(row);
        // Upgrade repair: older code could merge two conversations into one
        // saved chat wake. Split it and read the queue again.
        const conversationId = readWakeChatConversationId(candidate.deferredContextSeed);
        if (conversationId && candidate.queuedCommentIds.length > 0 && await splitOtherConversationMessages(tx, row, {
          companyId, issueId, conversationId, queuedCommentIds: candidate.queuedCommentIds, payload: candidate.payload,
        })) continue;
        try {
          const authorizedFailedChatRetry = await authorizeFailedChatRunRetryWake(
            db,
            tx,
            {
              phase: "promotion",
              wakeupRequestId: row.id,
              companyId,
              agentId: row.agentId,
              issueId,
              contextSnapshot: candidate.deferredContextSeed,
            },
          );
          return { ...candidate, authorizedFailedChatRetry };
        } catch (error) {
          // Retire only a proven denial. Transient failures roll back this
          // transaction instead of discarding otherwise authorized work.
          if (
            !(error instanceof FailedChatRunRetryAuthorizationError) &&
            !(
              error instanceof HttpError &&
              error.status >= 400 &&
              error.status < 500
            )
          ) {
            throw error;
          }
          const now = new Date();
          await notifyStrandedAgentStatus(tx, { companyId, agentId: row.agentId });
          await notifyChatInboundWakeNotices(tx, { companyId, issueId });
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: now,
              error:
                "The exact failed chat request is no longer authorized. Send a new request in the current connected conversation.",
              updatedAt: now,
            })
            .where(
              and(
                eq(agentWakeupRequests.companyId, companyId),
                eq(agentWakeupRequests.id, row.id),
                eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
              ),
            );
        }
      }
    },

    async getQueuedCommentLiveness({ companyId, issueId, wakeAgentId, finishingRunId, finishingRunAgentId, queuedCommentIds, retainDeliveredCommentBindings }) {
      // Malformed ids (for example an 8-char short form written into a wake
      // payload) can never match a comment row, but Postgres rejects the whole
      // `inArray` statement on the first invalid uuid and blocks every queued
      // wake for the issue. Skip them up front so one bad id cannot take down
      // the batch; the liveness filters below already treat them as not live.
      const queryableCommentIds = queuedCommentIds
        .map((commentId) => commentId.trim())
        .filter((commentId) => isUuidLike(commentId));
      const rows = queryableCommentIds.length === 0 ? [] : await tx
        .select({ id: issueComments.id, deletedAt: issueComments.deletedAt, createdByRunId: issueComments.createdByRunId })
        .from(issueComments)
        .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), inArray(issueComments.id, queryableCommentIds), currentConversationCommentCondition()));
      const targetsFinishingRunAgent = Boolean(finishingRunAgentId && wakeAgentId === finishingRunAgentId);
      const liveAndUnauthored = queryableCommentIds.filter((commentId) => {
        const row = rows.find((candidate) => candidate.id === commentId);
        return Boolean(row && !row.deletedAt && (!targetsFinishingRunAgent || !finishingRunId || row.createdByRunId !== finishingRunId));
      });
      // Promoting a saved wake whose comments a completed run already
      // received would deliver them twice and can reopen finished work.
      const delivered = await deliveredQueuedCommentIds(tx, { companyId, issueId, agentId: wakeAgentId,
        commentIds: liveAndUnauthored });
      const liveNonSelfCommentIds = retainDeliveredCommentBindings
        ? liveAndUnauthored
        : liveAndUnauthored.filter(commentId => !delivered.has(commentId));
      const containedSelfAuthoredComment = Boolean(finishingRunId) && rows.some(
        (row) => targetsFinishingRunAgent && !row.deletedAt && row.createdByRunId === finishingRunId,
      );
      return { liveNonSelfCommentIds, containedSelfAuthoredComment, deliveredCommentIds: [...delivered] };
    },

    async cancelDeferredWake({ companyId, wakeId, agentId, reason, now }) {
      const [existing] = await tx
        .select({ payload: agentWakeupRequests.payload })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .limit(1);
      if (!existing) return false;
      const issueId = readNonEmptyString(parseObject(existing.payload).issueId);
      await notifyStrandedAgentStatus(tx, { companyId, agentId });
      await notifyChatInboundWakeNotices(tx, { companyId, ...(issueId ? { issueId } : {}) });
      const rows = await tx
        .update(agentWakeupRequests)
        .set({ status: "cancelled", finishedAt: now, error: reason, updatedAt: now })
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      return rows.length > 0;
    },

    async normalizeDeferredWakeCommentIds({ companyId, wakeId, payload, liveCommentIds, now }) {
      const rows = await tx
        .update(agentWakeupRequests)
        .set(attentionNeutralWakeupUpdate({ payload: withQueuedCommentIdsInWakePayload(payload, liveCommentIds), updatedAt: now }))
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning();
      const row = rows[0];
      return row ? toDeferredWakeCandidate(row) : null;
    },

    async failDeferredWake({ companyId, wakeId, agentId, now }) {
      const [existing] = await tx
        .select({ payload: agentWakeupRequests.payload })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .limit(1);
      if (!existing) return false;
      const issueId = readNonEmptyString(parseObject(existing.payload).issueId);
      await notifyStrandedAgentStatus(tx, { companyId, agentId });
      await notifyChatInboundWakeNotices(tx, { companyId, ...(issueId ? { issueId } : {}) });
      const rows = await tx
        .update(agentWakeupRequests)
        .set({
          status: "failed",
          finishedAt: now,
          error: "Deferred wake could not be promoted: agent is not invokable",
          updatedAt: now,
        })
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      return rows.length > 0;
    },

    async getPauseHoldFacts({ companyId, issueId, wakeAgentId, deferredContextSeed, requestedByActorType, requestedByActorId }) {
      const activePauseHold = await treeControlSvc.getActivePauseHoldGate(companyId, issueId);
      if (!activePauseHold) {
        return {
          activePauseHold: false,
          treeHoldInteractionWake: false,
          holdId: null,
          rootIssueId: null,
          mode: null,
          reason: null,
          releasePolicy: null,
        };
      }
      const treeHoldInteractionWake = await isVerifiedIssueTreeControlInteractionWake(tx, {
        companyId,
        issueId,
        agentId: wakeAgentId,
        contextSnapshot: deferredContextSeed,
        requestedByActorType,
        requestedByActorId,
      });
      return {
        activePauseHold: true,
        treeHoldInteractionWake,
        holdId: activePauseHold.holdId,
        rootIssueId: activePauseHold.rootIssueId,
        mode: activePauseHold.mode,
        reason: activePauseHold.reason,
        releasePolicy: activePauseHold.releasePolicy,
      };
    },

    async owedInteractionAnswer({ companyId, issueId, payload }) {
      const response = await readQueuedInteractionResponse(tx as unknown as Db, companyId, issueId, payload);
      if (!response || response.toolActionOutcome || !response.comment.authorUserId) return null;
      const [task] = await tx.select({ completedAt: issues.completedAt }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      const answeredAt = new Date(response.comment.createdAt);
      if (!task || (task.completedAt && answeredAt.getTime() > task.completedAt.getTime())) return null;
      // in_progress is refused while blockers are unresolved, and reopening would throw inside this drain.
      const readiness = await issuesSvc.getDependencyReadiness(issueId, tx);
      return readiness.unresolvedBlockerIssueIds.length > 0 ? "blocked" : "deliver";
    },

    async getCommentSelfAuthorship({ companyId, issueId, finishingRunId, commentIds }) {
      const rows = await tx
        .select({
          createdByRunId: issueComments.createdByRunId, authorType: issueComments.authorType,
          authorUserId: issueComments.authorUserId, authorAgentId: issueComments.authorAgentId,
          derivedAuthorAgentId: issueComments.derivedAuthorAgentId, deletedAt: issueComments.deletedAt,
        })
        .from(issueComments)
        .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), inArray(issueComments.id, commentIds)));
      return {
        allSelfAuthored: Boolean(finishingRunId) && rows.length > 0 && rows.every((row) => row.createdByRunId === finishingRunId),
        includesPersonComment: rows.some((row) => !row.deletedAt && row.authorUserId !== null && row.createdByRunId === null &&
          row.authorAgentId === null && row.derivedAuthorAgentId === null && (row.authorType === "user" || row.authorType === null)),
      };
    },

    async isWatcherCommentDuringFinishingRun({ companyId, issueId, finishingRunId, commentIds }) {
      if (!run || run.companyId !== companyId || run.id !== finishingRunId || !run.startedAt) return false;
      const uniqueCommentIds = [...new Set(commentIds)];
      if (uniqueCommentIds.length === 0) return false;
      const [task] = await tx.select({ createdByAgentId: issues.createdByAgentId, parentId: issues.parentId })
        .from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      if (!task) return false;
      const watchers = new Set<string>(task.createdByAgentId ? [task.createdByAgentId] : []);
      if (task.parentId) {
        const [parent] = await tx.select({ assigneeAgentId: issues.assigneeAgentId }).from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, task.parentId)));
        if (parent?.assigneeAgentId) watchers.add(parent.assigneeAgentId);
      }
      watchers.delete(run.agentId);
      if (watchers.size === 0) return false;
      const comments = await tx.select({ authorType: issueComments.authorType, authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId, createdAt: issueComments.createdAt })
        .from(issueComments).where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
          inArray(issueComments.id, uniqueCommentIds), isNull(issueComments.deletedAt)));
      const startedAt = run.startedAt.getTime();
      return comments.length === uniqueCommentIds.length && comments.every((comment) =>
        // Older rows carry no author type; an agent author and no person is the same fact.
        (comment.authorType === "agent" || comment.authorType === null) &&
        comment.authorUserId === null && comment.authorAgentId !== null &&
        watchers.has(comment.authorAgentId) && comment.createdAt.getTime() >= startedAt);
    },

    async isCompletedDelegationMention({ companyId, issueId, finishingRunId, wakeAgentId, commentIds }) {
      if (
        !run ||
        run.companyId !== companyId || run.id !== finishingRunId ||
        readNonEmptyString(parseObject(run.contextSnapshot).issueId) !== issueId
      ) return false;
      const uniqueCommentIds = [...new Set(commentIds)];
      if (uniqueCommentIds.length === 0) return false;
      const parent = await tx.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId, identifier: issues.identifier })
        .from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .then((rows) => rows[0]);
      if (parent?.status !== "done" || parent.assigneeAgentId !== run.agentId) return false;

      const comments = await tx.select({ body: issueComments.body, createdByRunId: issueComments.createdByRunId,
        authorAgentId: issueComments.authorAgentId })
        .from(issueComments).where(and(
          eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
          inArray(issueComments.id, uniqueCommentIds), isNull(issueComments.deletedAt), currentConversationCommentCondition(),
        ));
      if (comments.length !== uniqueCommentIds.length || comments.some((comment) =>
        comment.createdByRunId !== run.id || (comment.authorAgentId !== null && comment.authorAgentId !== run.agentId)
      )) return false;
      const referencesByComment = comments.map((comment) => extractIssueReferenceIdentifiers(comment.body)
        .filter((identifier) => identifier !== parent.identifier));
      // A parent link is context; every other reference must identify the
      // single completed child. Never discard unrelated follow-up work.
      if (referencesByComment.some((references) => references.length !== 1)) return false;
      const identifiers = [...new Set(referencesByComment.flat())];
      const children = await tx.select({ identifier: issues.identifier, status: issues.status })
        .from(issues).where(and(
          eq(issues.companyId, companyId), eq(issues.parentId, issueId),
          eq(issues.assigneeAgentId, wakeAgentId), inArray(issues.identifier, identifiers),
        ));
      return referencesByComment.every((references) => {
        const referencedChildren = children.filter((child) => child.identifier !== null && references.includes(child.identifier));
        return referencedChildren.length === 1 && referencedChildren[0].status === "done";
      });
    },

    async skipAlreadyReportedChatWake({ companyId, issueId, wake, now }) {
      if (wake.authorizedFailedChatRetry || wake.queuedCommentIds.length > 0) return false;
      const reported = (wake.wakeReason ?? wake.reason) === CHAT_COMPLETION_WAKE_REASON
        ? await settleReportedChatCompletions(tx, { companyId, conversationId: issueId, agentId: wake.agentId })
        : Boolean(await earlierDeclinedOutcomeReply(tx, { companyId, issueId, agentId: wake.agentId, payload: wake.payload }));
      if (!reported) return false;
      await notifyStrandedAgentStatus(tx, { companyId, agentId: wake.agentId });
      await notifyChatInboundWakeNotices(tx, { companyId, issueId });
      const rows = await tx.update(agentWakeupRequests)
        .set({ status: "skipped", finishedAt: now, error: ALREADY_REPORTED_WAKE_REASON, updatedAt: now })
        .where(and(eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.agentId, wake.agentId),
          eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS)))
        .returning({ id: agentWakeupRequests.id });
      return rows.length > 0;
    },

    async isCompletedOnboardingHandoffWake(input) {
      return isCompletedOnboardingHandoffWake(tx, input);
    },

    async isAuthorizedIssueTimerWake(input) {
      return isAuthorizedIssueTimerWake(tx, input);
    },

    async reopenIssue({ companyId, issueId, status = "todo" }) {
      const updated = await issuesSvc.updateForCompany(issueId, companyId, { status, executionState: null }, tx);
      return updated ? toIssueSnapshot(updated as unknown as IssueRow) : null;
    },

    async claimDeferredWakeForPromotion({ companyId, wakeId, now }) {
      const claimed = await tx
        .update(agentWakeupRequests)
        .set({
          status: "queued",
          reason: "issue_execution_promoted",
          claimedAt: null,
          finishedAt: null,
          error: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentWakeupRequests.id, wakeId),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      return claimed.length > 0;
    },

    async finalizePromotedWake(input) {
      await notifyChatRunMilestones(tx, { companyId: input.companyId, issueId: input.issue.id });
      await notifyQueuedRunDispatch(tx, {
        companyId: input.deferredAgent.companyId,
        agentId: input.deferredAgent.id,
      });
      const explicitRetrySourceId = readRefusedTaskChatRetry(input.payload)
        ? null
        : readTaskRetryIntent(input.payload)?.sourceRunId
          ?? readNonEmptyString(input.contextSnapshot.explicitRetryOfRunId);
      const explicitRetryOfRunId = explicitRetrySourceId
        ? (await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, input.companyId),
            eq(heartbeatRuns.id, explicitRetrySourceId),
            eq(heartbeatRuns.agentId, input.deferredAgent.id),
            sql`coalesce(
              ${heartbeatRuns.issueId}::text,
              ${heartbeatRuns.nativeIssueId}::text,
              nullif(${heartbeatRuns.contextSnapshot}->>'issueId', ''),
              nullif(${heartbeatRuns.contextSnapshot}->>'taskId', ''),
              nullif(${heartbeatRuns.contextSnapshot}->>'taskKey', '')
            ) = ${input.issue.id}`,
            notInArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          )).limit(1))[0]?.id ?? null
        : null;
      const newRun = await tx
        .insert(heartbeatRuns)
        .values({
          companyId: input.deferredAgent.companyId,
          agentId: input.deferredAgent.id,
          invocationSource: input.source,
          triggerDetail: input.triggerDetail,
          status: "queued",
          wakeupRequestId: input.wakeId,
          retryOfRunId: input.authorizedFailedChatRetry
            ? readNonEmptyString(input.contextSnapshot.retryOfRunId)
            : explicitRetryOfRunId,
          contextSnapshot: input.contextSnapshot,
          responsibleUserId: input.responsibleUserId,
          sessionIdBefore: input.sessionBefore,
          continuationAttempt: readContinuationAttempt(input.contextSnapshot.livenessContinuationAttempt),
        })
        .returning()
        .then((rows) => rows[0]);

      // `claimDeferredWakeForPromotion` already moved this row off
      // `deferred_issue_execution` inside this same transaction, so no
      // concurrent claimer can still match that guard; this extra `runId is
      // null` guard only protects against writing the link twice.
      await tx
        .update(agentWakeupRequests)
        .set({ runId: newRun.id, updatedAt: input.now })
        .where(
          and(
            eq(agentWakeupRequests.id, input.wakeId),
            eq(agentWakeupRequests.companyId, input.companyId),
            isNull(agentWakeupRequests.runId),
          ),
        );

      // Promoted mention wakes are issue-scoped, not issue ownership
      // transfers. The lock-clearing step earlier in this transaction
      // already set `executionRunId` to null for this issue, so the `is
      // null` guard only protects against taking the lock twice.
      await tx
        .update(issues)
        .set({
          executionRunId: newRun.id,
          executionAgentNameKey: normalizeAgentNameKey(input.deferredAgent.name),
          executionLockedAt: input.now,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(issues.id, input.issue.id),
            eq(issues.companyId, input.companyId),
            eq(issues.assigneeAgentId, input.deferredAgent.id),
            isNull(issues.executionRunId),
          ),
        );

      return toRunSummary(newRun);
    },

    async hasExistingExecutionPath({ companyId, issueId, excludeRunId, agentId }) {
      const row = await tx
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
            sql`${heartbeatRuns.id} <> ${excludeRunId}`,
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      return row !== null;
    },

    async hasPendingWakeInteraction({ companyId, issueId }) {
      return hasPendingWakeInteraction(tx, companyId, issueId);
    },

    async hasExplicitBlockerPath({ companyId, issueId }) {
      const row = await tx
        .select({ issueId: issueRelations.issueId })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.issueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.relatedIssueId, issueId),
            eq(issueRelations.type, "blocks"),
            eq(issues.companyId, companyId),
            notInArray(issues.status, ["done", "cancelled"]),
            isNull(issues.hiddenAt),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      return row !== null;
    },

    async isAutomaticRecoverySuppressedByPauseHold({ companyId, issueId }) {
      return isAutomaticRecoverySuppressedByPauseHold(tx, companyId, issueId, treeControlSvc);
    },

    async isImmediateRecoverySourceBlocked({ companyId, runId }) {
      if (!run || companyId !== run.companyId || runId !== run.id) {
        throw new Error(
          "wake-queue: recovery source does not match the locked execution",
        );
      }
      const failedChatRequestOwner = run.wakeupRequestId
        ? await tx
            .select({ id: chatActions.id })
            .from(chatActions)
            .where(
              and(
                eq(chatActions.id, run.wakeupRequestId),
                eq(chatActions.companyId, run.companyId),
                inArray(chatActions.kind, ["inbound_wakeup", "failed_run_retry"]),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : null;
      return (
        Boolean(failedChatRequestOwner) ||
        run.errorCode === "chat_failed_run_retry_not_authorized" ||
        classifyContinuationFailure(run).kind === "non_retryable"
      );
    },

    async queueReviewParticipantRecoveryRun({ companyId, issue, finishingRun, recoveryAgent, sessionBefore, now }) {
      const executionState = parseIssueExecutionState(issue.executionState);
      const wakeupRequest = await tx
        .insert(agentWakeupRequests)
        .values({
          companyId,
          agentId: recoveryAgent.id,
          source: "automation",
          triggerDetail: "system",
          reason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
          payload: withRecoveryContext(
            {
              issueId: issue.id,
              retryOfRunId: finishingRun.id,
              retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
              currentStageId: executionState?.currentStageId ?? null,
              currentStageType: executionState?.currentStageType ?? null,
            },
            "normal_model",
          ),
          status: "queued",
          requestedByActorType: "system",
          requestedByActorId: null,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      await notifyRunDispatch(tx, { companyId, agentId: recoveryAgent.id, issueId: issue.id });
      const queuedRun = await tx
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId: recoveryAgent.id,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "queued",
          wakeupRequestId: wakeupRequest.id,
          contextSnapshot: withRecoveryContext(
            {
              issueId: issue.id,
              taskId: issue.id,
              wakeReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
              retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
              source: "issue.execution_review_recovery",
              retryOfRunId: finishingRun.id,
              currentStageId: executionState?.currentStageId ?? null,
              currentStageType: executionState?.currentStageType ?? null,
              reviewRecoveryInstruction:
                "The previous reviewer run ended while this execution-review stage was still pending. Submit the review decision now, or mark the issue blocked with the exact unblock action.",
            },
            "normal_model",
          ),
          sessionIdBefore: sessionBefore,
          retryOfRunId: finishingRun.id,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      await tx
        .update(agentWakeupRequests)
        .set({ runId: queuedRun.id, updatedAt: now })
        .where(and(eq(agentWakeupRequests.id, wakeupRequest.id), eq(agentWakeupRequests.companyId, companyId)));

      await tx
        .update(issues)
        .set({
          executionRunId: queuedRun.id,
          executionAgentNameKey: normalizeAgentNameKey(recoveryAgent.name),
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(and(eq(issues.id, issue.id), eq(issues.companyId, companyId)));

      return toRunSummary(queuedRun);
    },

    async queueImmediateRecoveryRun({
      companyId,
      issue,
      finishingRun,
      recoveryAgent,
      reason,
      contextSnapshot,
      responsibleUserId,
      sessionBefore,
      now,
    }) {
      await notifyChatRunMilestones(tx, { companyId, issueId: issue.id });
      const wakeupRequest = await tx
        .insert(agentWakeupRequests)
        .values({
          companyId,
          agentId: recoveryAgent.id,
          source: "automation",
          triggerDetail: "system",
          reason,
          payload: withRecoveryContext({ issueId: issue.id, retryOfRunId: finishingRun.id }, "normal_model"),
          status: "queued",
          requestedByActorType: "system",
          requestedByActorId: null,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      await notifyRunDispatch(tx, { companyId, agentId: recoveryAgent.id, issueId: issue.id });
      const queuedRun = await tx
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId: recoveryAgent.id,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "queued",
          wakeupRequestId: wakeupRequest.id,
          contextSnapshot,
          responsibleUserId,
          sessionIdBefore: sessionBefore,
          retryOfRunId: finishingRun.id,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      await tx
        .update(agentWakeupRequests)
        .set({ runId: queuedRun.id, updatedAt: now })
        .where(and(eq(agentWakeupRequests.id, wakeupRequest.id), eq(agentWakeupRequests.companyId, companyId)));

      await tx
        .update(issues)
        .set({
          executionRunId: queuedRun.id,
          executionAgentNameKey: normalizeAgentNameKey(recoveryAgent.name),
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(and(eq(issues.id, issue.id), eq(issues.companyId, companyId)));

      return toRunSummary(queuedRun);
    },
  };
}

async function recordNativeTerminalRecoveryIfNeeded(tx: Db, run: ReleaseRun, issue: IssueRow, now: Date): Promise<boolean> {
  const applies =
    run.runtimeMode === "native" &&
    ["failed", "timed_out", "interrupted", "cancelled"].includes(run.status) &&
    issue.assigneeAgentId === run.agentId &&
    !["done", "cancelled"].includes(issue.status);
  if (!applies || isAcknowledgedNativeStop(run) || isAcknowledgedNativeReassignmentStop(run)) return false;
  if (run.status === "cancelled" && run.nativeIssueId === issue.id && await hasAcknowledgedExternalReplyDecline(tx, run)) return false;
  // A zero-provider-work pre-dispatch failure whose retry was intentionally
  // suppressed by an active task-level wait (pending response/approval, pause,
  // dependencies, or review) has no work to reconcile and must not overwrite
  // the task's waiting status to `blocked`.
  if (isVerifiedPreDispatchTaskWaitRun(run)) return false;
  // A pause's stop is intentional: the task keeps its status and resuming
  // continues it. It is never a reconciliation incident with no control. A
  // termination that replaced the pause shares its stop reason, so the agent
  // must still be pausable, not terminating or terminated.
  if (isGovernancePauseStop(run)) {
    const [agent] = await tx.select({ lifecycleState: agents.lifecycleState }).from(agents)
      .where(and(eq(agents.id, run.agentId), eq(agents.companyId, issue.companyId)));
    if (agent && !["terminating", "cleaning_up", "terminated", "rejected"].includes(agent.lifecycleState)) return false;
  }
  if (await hasActiveAcceptedNativeSuccessResult(tx, { companyId: issue.companyId, issueId: issue.id, runId: run.id })) {
    return false;
  }

  const existing = await tx
    .select({ id: issueRecoveryActions.id, evidence: issueRecoveryActions.evidence })
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.companyId, issue.companyId),
        eq(issueRecoveryActions.sourceIssueId, issue.id),
        or(
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'runId' = ${run.id}`,
        ),
      ),
    )
    .limit(1);
  let nativeFailureBlock: { runId: string; statusVersion: number } | undefined;
  if (issue.status !== "blocked") {
    const projected = await issueService(tx).update(issue.id, { status: "blocked" }, tx);
    if (projected) {
      nativeFailureBlock = { runId: run.id, statusVersion: projected.statusVersion };
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpEvents, `task:${issue.id}`);
      await tx.insert(activityLog).values({
        companyId: issue.companyId, actorType: "system", actorId: "execution-recovery",
        action: "issue.updated", entityType: "issue", entityId: issue.id, runId: run.id,
        details: { status: "blocked", previousStatus: issue.status, reason: "native_continuation_requires_reconciliation" },
      });
    }
  }
  // Status projection is required even when restart/finalization created the
  // incident first. Preserve its owner, cause, retry budget, and prior evidence.
  if (nativeFailureBlock) {
    for (const action of existing) {
      await tx.update(issueRecoveryActions).set({
        evidence: { ...action.evidence, nativeFailureBlock }, updatedAt: now,
      }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, issue.companyId)));
    }
  }
  if (!existing.length) {
    await notifyQueuedRunDispatch(tx, { companyId: issue.companyId });
    await tx
      .update(nativeRunFinalizations)
      .set({
        phase: "terminal_failure",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        recoveryState: "blocked",
        failureCode: "native_continuation_requires_reconciliation",
        updatedAt: now,
      })
      .where(
        and(
          eq(nativeRunFinalizations.companyId, issue.companyId),
          eq(nativeRunFinalizations.runId, run.id),
          isNull(nativeRunFinalizations.resultId),
        ),
      );
    await issueRecoveryActionService(tx).upsertSourceScoped({
      companyId: issue.companyId,
      sourceIssueId: issue.id,
      kind: "active_run_watchdog",
      ownerType: "board",
      returnOwnerAgentId: run.agentId,
      cause: "native_continuation_requires_reconciliation",
      fingerprint: `native-continuation:${run.id}`,
      evidence: { runId: run.id, originalFailureCode: run.errorCode, ...(nativeFailureBlock ? { nativeFailureBlock } : {}) },
      // The fresh-continuation fallback settles this hold unless its cause is
      // the person's; the text never asks anyone to repair the run.
      nextAction: "The run stopped before it finished. Paperclip continues the task from its last saved work.",
      maxAttempts: 3,
      wakePolicy: null,
      supersedeOnIdentityChange: true,
    });
  }
  return true;
}

function assertAdmissionCompany(admittedCompanyId: string, companyId: string) {
  if (companyId !== admittedCompanyId) {
    throw new Error("wake-queue: admission is locked for a different company");
  }
}

export function createWakeAdmissionReader(rawTx: IssueAdmissionDbTransaction, admittedCompanyId: string): WakeAdmissionReader {
  const tx = rawTx as unknown as Db;
  return {
    async matchesActiveWakeActor(input) {
      assertAdmissionCompany(admittedCompanyId, input.companyId);
      if (!input.wakeupRequestId) return false;
      const actor = await tx
        .select({
          type: agentWakeupRequests.requestedByActorType,
          id: agentWakeupRequests.requestedByActorId,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, input.companyId),
            eq(agentWakeupRequests.id, input.wakeupRequestId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      return (
        actor !== null &&
        actor.type === input.requestedByActorType &&
        actor.id === input.requestedByActorId
      );
    },
    async isSameExecutionAgent(
      {
        companyId,
        activeExecutionRunAgentId,
        issueExecutionAgentNameKey,
        agentNameKey,
      },
    ) {
      assertAdmissionCompany(admittedCompanyId, companyId);
      const storedNameKey = normalizeAgentNameKey(issueExecutionAgentNameKey);
      if (storedNameKey !== null) return storedNameKey === agentNameKey;
      const executionAgent = await tx
        .select({ name: agents.name })
        .from(agents)
        .where(
          and(
            eq(agents.id, activeExecutionRunAgentId),
            eq(agents.companyId, companyId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      const executionAgentNameKey = normalizeAgentNameKey(executionAgent?.name);
      return executionAgentNameKey !== null && executionAgentNameKey === agentNameKey;
    },

    async findExistingDeferredWake(
      { companyId, agentId, issueId, chatConversationId, durableActor },
    ) {
      assertAdmissionCompany(admittedCompanyId, companyId);
      const row = await tx
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
            // A saved card response (interaction receipt) never absorbs user
            // input. Skip it so a later message joins the existing message
            // wake instead of starting another one behind the receipt.
            sql`${agentWakeupRequests.payload} ->> 'interactionId' is null`,
            sql`${agentWakeupRequests.payload} -> ${DEFERRED_WAKE_CONTEXT_KEY}::text ->> 'interactionId' is null`,
            ...(chatConversationId
              ? [
                  sql`coalesce(${agentWakeupRequests.payload} -> ${DEFERRED_WAKE_CONTEXT_KEY}::text ->> ${CHAT_CONVERSATION_ID_KEY}::text, ${chatConversationId}) = ${chatConversationId}`,
                  // A wake with no recorded conversation can still hold
                  // another conversation's messages (an outbox-saved wake).
                  deferredWakeHoldsNoOtherConversation(companyId, chatConversationId),
                ]
              : []),
            ...(durableActor
              ? [
                  durableActor.type === null
                    ? isNull(agentWakeupRequests.requestedByActorType)
                    : eq(
                        agentWakeupRequests.requestedByActorType,
                        durableActor.type,
                      ),
                  durableActor.id === null
                    ? isNull(agentWakeupRequests.requestedByActorId)
                    : eq(
                        agentWakeupRequests.requestedByActorId,
                        durableActor.id,
                      ),
                ]
              : []),
          ),
        )
        .orderBy(asc(agentWakeupRequests.requestedAt))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      const payload = parseObject(row.payload);
      return {
        id: row.id,
        runId: row.runId,
        payload,
        deferredContext: parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]),
        coalescedCount: row.coalescedCount,
      };
    },
  };
}

export function createWakeAdmissionWriter(rawTx: IssueAdmissionDbTransaction, admittedCompanyId: string): WakeAdmissionWriter {
  const tx = rawTx as unknown as Db;
  return {
    async coalesceIntoActiveExecutionRun(input) {
      assertAdmissionCompany(admittedCompanyId, input.companyId);
      const now = new Date();
      const [candidate] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, input.activeExecutionRunId), eq(heartbeatRuns.companyId, input.companyId),
      )).limit(1);
      if (!candidate) throw new Error("wake-queue: the coalesce target run was not found for this company");
      if (candidate.agentId !== input.agentId) return null;
      const [primary] = candidate.wakeupRequestId ? await tx.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.id, candidate.wakeupRequestId), eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.agentId),
      )).for("update").limit(1) : [];
      const [current] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, candidate.id), eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.agentId),
      )).for("update").limit(1);
      if (!current || current.status !== input.activeExecutionRunStatus || current.wakeupRequestId !== candidate.wakeupRequestId) return null;
      // A run scoped to one issue must never absorb a wake for a different issue
      // (for example when a running task checked out a secondary issue and holds
      // its executionRunId). Overwriting contextSnapshot.issueId corrupts the
      // live run's continuation source context.
      const mergedIssueId =
        readNonEmptyString(input.mergedContextSnapshot.issueId) ??
        readNonEmptyString(input.mergedContextSnapshot.taskId);
      if (mergedIssueId) {
        const currentContext = parseObject(current.contextSnapshot);
        const currentIssueScopes = [
          readNonEmptyString(current.nativeIssueId),
          readNonEmptyString(current.issueId),
          readNonEmptyString(currentContext.issueId),
          readNonEmptyString(currentContext.taskId),
        ].filter((value): value is string => value !== null);
        if (currentIssueScopes.some((scopeId) => scopeId !== mergedIssueId)) {
          return null;
        }
      }
      const commentIds = queuedCommentIdsFromRunContext(input.mergedContextSnapshot);
      // A reviewed chat run attests one conversation. Never fold a message
      // into a run that already holds another conversation's messages; the
      // wake is saved behind the run instead.
      const mergedConversationId = readWakeChatConversationId(input.mergedContextSnapshot);
      if (mergedConversationId && commentIds.length > 0 && (await otherConversationCommentIds(tx, {
        companyId: input.companyId, conversationId: mergedConversationId, commentIds })).length > 0) return null;
      const synchronizeBatch = current.status === "queued" && commentIds.length > 0
        && primary?.status === "queued" && queuedCommentIdsFromWakePayload(primary.payload).length > 0;
      if (current.status === "queued" && commentIds.length && current.wakeupRequestId &&
          (!primary || !["queued", "claimed"].includes(primary.status) || primary.runId !== current.id
            || (input.durableReceipt && (primary.requestedByActorType !== input.requestedByActorType || primary.requestedByActorId !== input.requestedByActorId))
            || primary.payload?.issueId !== input.mergedContextSnapshot.issueId)) return null;
      const rawCoalescedIssueId =
        current.nativeIssueId ??
        current.issueId ??
        (typeof input.mergedContextSnapshot.issueId === "string" && input.mergedContextSnapshot.issueId.trim().length > 0
          ? input.mergedContextSnapshot.issueId.trim()
          : undefined) ??
        (typeof input.mergedContextSnapshot.taskId === "string" && input.mergedContextSnapshot.taskId.trim().length > 0
          ? input.mergedContextSnapshot.taskId.trim()
          : undefined);
      const coalescedIssueId = rawCoalescedIssueId && isUuidLike(rawCoalescedIssueId)
        ? rawCoalescedIssueId
        : undefined;
      await notifyChatRunMilestones(tx, {
        companyId: input.companyId,
        issueId: coalescedIssueId,
        runId: input.activeExecutionRunId,
      });
      if (synchronizeBatch && primary) await tx.update(agentWakeupRequests).set(attentionNeutralWakeupUpdate({
        payload: withQueuedCommentIdsInWakePayload(primary.payload, commentIds, { preserveSource: true }), updatedAt: now,
      })).where(and(eq(agentWakeupRequests.id, primary.id), eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.agentId), eq(agentWakeupRequests.runId, current.id), eq(agentWakeupRequests.status, primary.status)));
      const mergedRun = await tx
        .update(heartbeatRuns)
        .set({ contextSnapshot: withRunRedactionHistory(input.mergedContextSnapshot, current.contextSnapshot), updatedAt: now })
        .where(
          and(
            eq(heartbeatRuns.id, input.activeExecutionRunId),
            eq(heartbeatRuns.companyId, input.companyId),
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!mergedRun) {
        // The compare-and-set write affected no row. Throw to roll the
        // transaction back instead of recording a coalesced wake against a
        // run this write never touched.
        throw new Error(
          "wake-queue: the coalesce target run was not found for this company",
        );
      }
      await tx.insert(agentWakeupRequests).values({
        ...input.durableReceipt,
        companyId: input.companyId,
        agentId: input.agentId,
        source: input.source,
        triggerDetail: input.triggerDetail,
        reason: "issue_execution_same_name",
        payload: input.payload,
        status: "coalesced",
        coalescedCount: 1,
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        idempotencyKey: input.idempotencyKey,
        runId: mergedRun.id,
        finishedAt: now,
      });
      return mergedRun as unknown as Record<string, unknown>;
    },

    async mergeIntoExistingDeferredWake(input) {
      assertAdmissionCompany(admittedCompanyId, input.companyId);
      const [prior] = await tx.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.id, input.existingDeferredWakeId),
        eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
      )).for("update");
      if (!prior) throw new Error("wake-queue: the deferred wake to merge into was not found for this company");
      const priorPayload = parseObject(prior.payload), issueId = readNonEmptyString(priorPayload.issueId);
      if (input.manualUserWakeActorId) await notifyChatInboundWakeNotices(tx, { companyId: input.companyId, ...(issueId ? { issueId } : {}) });
      const previousComments = new Set(queuedCommentIdsFromWakePayload(priorPayload));
      const newComments = queuedCommentIdsFromWakePayload(input.mergedPayload).some(id => !previousComments.has(id));
      const newInteraction = readNonEmptyString(input.mergedPayload.interactionId);
      if (newComments || newInteraction && newInteraction !== readNonEmptyString(priorPayload.interactionId))
        await notifyDeferredExecutionWork(tx, { companyId: input.companyId, requestId: prior.id });
      const priorCommentId = readNonEmptyString(priorPayload.commentId), priorActor = readNonEmptyString(prior.requestedByActorId);
      const [priorComment] = prior.requestedByActorType === "user" && priorActor && issueId && isUuidLike(issueId) &&
        priorCommentId && isUuidLike(priorCommentId) ? await tx.select({ id: issueComments.id, body: issueComments.body }).from(issueComments).where(and(
          eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, issueId), eq(issueComments.id, priorCommentId),
          eq(issueComments.authorType, "user"), eq(issueComments.authorUserId, priorActor),
          isNull(issueComments.deletedAt), isNull(issueComments.createdByRunId),
        )) : [];
      if ((input.coalescedReceipt || priorComment?.body.trim()) &&
          (readNonEmptyString(input.mergedPayload.issueId) !== issueId || (input.coalescedReceipt &&
            (input.coalescedReceipt.agentId !== prior.agentId || readNonEmptyString(input.coalescedReceipt.payload.issueId) !== issueId))))
        throw new Error("wake-queue: merged receipt does not match the saved queue scope");
      if (priorComment?.body.trim()) {
        const [recorded] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, prior.agentId),
          eq(agentWakeupRequests.status, "coalesced"), eq(agentWakeupRequests.requestedByActorType, "user"),
          eq(agentWakeupRequests.requestedByActorId, priorActor!),
          prior.runId ? eq(agentWakeupRequests.runId, prior.runId) : isNull(agentWakeupRequests.runId),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
          sql`${agentWakeupRequests.payload}->>'commentId' = ${priorComment.id}`,
          sql`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId' = ${prior.id}`,
        )).limit(1);
        if (!recorded) await tx.insert(agentWakeupRequests).values({
          companyId: input.companyId, agentId: prior.agentId, source: prior.source, triggerDetail: prior.triggerDetail,
          reason: prior.reason, payload: { issueId, commentId: priorComment.id, coalescedIntoWakeupRequestId: prior.id },
          status: "coalesced", coalescedCount: 1, requestedByActorType: "user", requestedByActorId: priorActor,
          requestedAt: prior.requestedAt, finishedAt: new Date(), runId: prior.runId,
        });
      }
      const rows = await tx
        .update(agentWakeupRequests)
        .set({
          payload: input.mergedPayload,
          coalescedCount: input.nextCoalescedCount,
          ...(input.manualUserWakeActorId ? {
            requestedByActorType: "user",
            requestedByActorId: input.manualUserWakeActorId,
          } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentWakeupRequests.id, input.existingDeferredWakeId),
            eq(agentWakeupRequests.companyId, input.companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      if (rows.length === 0) {
        // The compare-and-set write affected no row: a concurrent writer
        // already moved this wake off `deferred_issue_execution`. Roll the
        // transaction back instead of leaving the merge half-applied.
        throw new Error(
          "wake-queue: the deferred wake to merge into was not found for this company",
        );
      }
      if (input.coalescedReceipt) {
        await tx.insert(agentWakeupRequests).values({
          ...input.coalescedReceipt,
          companyId: input.companyId,
          agentId: prior.agentId,
          runId: prior.runId,
          payload: { ...input.coalescedReceipt.payload, coalescedIntoWakeupRequestId: prior.id },
          status: "coalesced",
          coalescedCount: 1,
          finishedAt: new Date(),
        });
      }
    },

    async insertNewDeferredWake(input) {
      assertAdmissionCompany(admittedCompanyId, input.companyId);
      await notifyDeferredExecutionWork(tx, { companyId: input.companyId });
      await tx.insert(agentWakeupRequests).values({
        ...input.durableReceipt,
        companyId: input.companyId,
        agentId: input.agentId,
        source: input.source,
        triggerDetail: input.triggerDetail,
        reason: "issue_execution_deferred",
        payload: input.payload,
        status: DEFERRED_WAKE_STATUS,
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        idempotencyKey: input.idempotencyKey,
      });
    },
  };
}

export function createIssueWakePreflightReader(db: Db) {
  return async (companyId: string, issueId: string) => {
    const [issue] = await db.select({
      conversationAgentId: issues.conversationAgentId,
      conversationUserId: issues.conversationUserId,
      conversationState: issues.conversationState,
      status: issues.status,
      originKind: issues.originKind,
    }).from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    return issue ?? null;
  };
}

const issueAdmissionFields = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  conversationSessionGeneration: issues.conversationSessionGeneration,
  conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationState: issues.conversationState,
  status: issues.status,
  statusVersion: issues.statusVersion,
  projectId: issues.projectId,
  projectWorkspaceId: issues.projectWorkspaceId,
  executionWorkspaceId: issues.executionWorkspaceId,
  executionWorkspacePreference: issues.executionWorkspacePreference,
  executionWorkspaceSettings: issues.executionWorkspaceSettings,
  workspacePendingSelection: issues.workspacePendingSelection,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
  checkoutRunId: issues.checkoutRunId,
  executionRunId: issues.executionRunId,
  executionAgentNameKey: issues.executionAgentNameKey,
  responsibleUserId: issues.responsibleUserId,
  parentId: issues.parentId,
  originKind: issues.originKind,
  originId: issues.originId,
  originRunId: issues.originRunId,
  createdAt: issues.createdAt,
};

export type IssueAdmissionRow = Pick<IssueRow, keyof typeof issueAdmissionFields>;
export type IssueWakeContinuationInput = Omit<Parameters<typeof admitExplicitNativeContinuation>[0], "db" | "companyId" | "issueId" | "dryRun" | "onBlocked">;
export type IssueWakeContinuationResult = NonNullable<Awaited<ReturnType<typeof admitExplicitNativeContinuation>>>;

export class FreshIssueAdmissionRollbackError extends Error {
  constructor() {
    super("wake-queue: fresh issue admission aborted after continuation write");
    this.name = "FreshIssueAdmissionRollbackError";
  }
}

export function createPostgresIssueWakeAdmission(db: Db) {
  return async function withIssueAdmission(
    { companyId, issueId, durableChatRequest }: IssueAdmissionTarget,
    evaluate: (tx: IssueAdmissionDbTransaction, stores: {
      lockedIssue: IssueAdmissionRow | null;
      lockIssue: () => Promise<IssueAdmissionRow | null>;
      recovery: WakeRecoveryAdmissionStore<IssueWakeContinuationInput, IssueWakeContinuationResult>;
      deferBlockedWake: ReturnType<typeof createWakeRecoveryDeferral<ActivityPublication>>;
      reader: WakeAdmissionReader;
      writer: WakeAdmissionWriter;
      fresh: FreshIssueRunStore<HeartbeatRunRow>;
    }) => Promise<IssueWakeAdmissionOutcome<HeartbeatRunRow>>,
  ): Promise<IssueWakeAdmissionOutcome<HeartbeatRunRow> | null> {
    try {
      return await db.transaction(withDurableChatAdmission(durableChatRequest, async (tx) => {
        // Mentions may target another agent, but every admission must share the issue lock.
        let lockedIssue: IssueAdmissionRow | null = null;
        const lockIssue = async () => {
          const [issue] = await tx.select(issueAdmissionFields).from(issues)
            .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("update");
          lockedIssue = issue ?? null;
          return lockedIssue;
        };
        await lockIssue();
        const deferBlockedWake = createWakeRecoveryDeferral<ActivityPublication>(issueId, Boolean(durableChatRequest), {
          updateWait({ requestId, agentId, condition, publications }) {
            return writeDeferredExecutionWait(tx as unknown as Db, {
              companyId, issueId, agentId, requestId,
            }, condition, { replace: true, publications });
          },
          async insertDeferred(request) {
            await notifyDeferredExecutionWork(tx, { companyId });
            await tx.insert(agentWakeupRequests).values({ ...request, companyId, status: DEFERRED_WAKE_STATUS });
          },
          async recordWait({ request, condition, nextAction, coalesce }) {
            await recordExecutionWait(tx as unknown as Db, {
              issueId, condition, coalesce,
              request: { ...request, companyId, reason: "execution_reconciliation_required", error: nextAction },
            });
          },
        });
        return evaluate(tx, {
          lockedIssue,
          lockIssue,
          recovery: {
            async readBlocker({ commentId, requestedByActorType, requestedByActorId }) {
              const issue = lockedIssue;
              const userComment = requestedByActorType === "user" ? commentId : null;
              const preserveWorkspace = Boolean(userComment && issue?.executionWorkspaceId);
              if (!preserveWorkspace) {
                const [[resetComment], [recovery], ownershipBlocker] = await Promise.all([
                  isConversation(issue) && userComment && requestedByActorId
                    ? tx.select({ body: issueComments.body }).from(issueComments).where(and(
                        eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
                        eq(issueComments.id, userComment), eq(issueComments.authorUserId, requestedByActorId),
                        eq(issueComments.authorType, "user"), isNull(issueComments.deletedAt), isNull(issueComments.createdByRunId),
                      )).limit(1)
                    : Promise.resolve([]),
                  tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
                    .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId))).limit(1),
                  getExecutionOwnershipBlocker(tx as unknown as Db, companyId, issueId),
                ]);
                const verifiedReset = Boolean(resetComment && isConversationReset(resetComment.body));
                if (!recovery) {
                  const fastResult = {
                    blocker: verifiedReset && isConversation(issue) ? null : ownershipBlocker,
                    verifiedReset,
                  };
                  Object.defineProperty(fastResult, "hasAnyRecoveryAction", {
                    value: false,
                    enumerable: false,
                  });
                  return fastResult;
                }
                const blocker = await getExecutionBlocker(tx as unknown as Db, companyId, issueId, {
                  conversationResetCommentId: verifiedReset ? userComment : null,
                  lockedIssue: issue ?? undefined,
                });
                const fullResult = { blocker, verifiedReset };
                Object.defineProperty(fullResult, "hasAnyRecoveryAction", {
                  value: true,
                  enumerable: false,
                });
                return fullResult;
              }
              const [resetComment] = isConversation(issue) && userComment && requestedByActorId
                ? await tx.select({ body: issueComments.body }).from(issueComments).where(and(
                    eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
                    eq(issueComments.id, userComment), eq(issueComments.authorUserId, requestedByActorId),
                    eq(issueComments.authorType, "user"), isNull(issueComments.deletedAt), isNull(issueComments.createdByRunId),
                  )).limit(1)
                : [];
              const verifiedReset = Boolean(resetComment && isConversationReset(resetComment.body));
              await preserveTaskRemoteWorkspaceWriter(tx as unknown as Db, companyId, issueId);
              const blocker = await getExecutionBlocker(tx as unknown as Db, companyId, issueId, {
                conversationResetCommentId: verifiedReset ? userComment : null,
              });
              return { blocker, verifiedReset };
            },
            admitExplicit(input, dryRun, onBlocked) {
              return admitExplicitNativeContinuation({ ...input, db: tx as unknown as Db, companyId, issueId, dryRun, onBlocked });
            },
          },
          deferBlockedWake: async input => {
            if (!lockedIssue) throw new Error("wake-queue: recovery deferral requires a locked issue");
            return deferBlockedWake(input);
          },
          reader: createWakeAdmissionReader(tx, companyId),
          writer: createWakeAdmissionWriter(tx, companyId),
          fresh: createFreshIssueRunStore(tx, companyId),
        });
      }));
    } catch (error) {
      if (isExternalChatWaitAuthorizationContention(error) || error instanceof FreshIssueAdmissionRollbackError) return null;
      throw error;
    }
  };
}

export function createPostgresWakeQueueAdapter(db: Db, deps: WakeQueuePostgresAdapterDeps): IssueLockWriter {
  return {
    async withIssueExecutionLock(input, fn): Promise<ReleaseTransactionResult & { run: RunSnapshot }> {
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const evidence = await readReleaseRun(tx, input);
        const run = evidence.run;
        if (!run) {
          throw new Error(`wake-queue: run ${input.runId} was not found while releasing issue execution`);
        }
        const runSnapshot = toRunSnapshot(run);
        if (input.resumeStrandedQueue && (!run.finishedAt || !["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status))) {
          return { outcome: { kind: "released" }, postCommitEffects: [], run: runSnapshot };
        }
        const contextIssueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);

        const lockedRows = await tx.execute<{ id: string }>(
          contextIssueId
            ? sql`
                select id from issues
                where company_id = ${input.companyId}
                  and id in (
                    select id from issues
                    where company_id = ${input.companyId} and id = ${contextIssueId}
                    union
                    select id from issues
                    where company_id = ${input.companyId} and execution_run_id = ${run.id}
                    union
                    select id from issues
                    where company_id = ${input.companyId} and checkout_run_id = ${run.id}
                  )
                order by id
                for update
              `
            : sql`
                select id from issues
                where company_id = ${input.companyId}
                  and id in (
                    select id from issues
                    where company_id = ${input.companyId} and execution_run_id = ${run.id}
                    union
                    select id from issues
                    where company_id = ${input.companyId} and checkout_run_id = ${run.id}
                  )
                order by id
                for update
              `,
        );
        const lockedIssueIds = Array.from(lockedRows, (row) => String(row.id));

        // A run the fresh-continuation fallback replaced is settled for good: its
        // finalization may stay terminal_failure (restart recovery ended it), and
        // the saved input queued behind it is now the task's next turn.
        if (input.resumeStrandedQueue && run.runtimeMode === "native" && !agentRunSupersededByFreshContinuation(run)) {
          const [finalized] = contextIssueId && run.nativeIssueId === contextIssueId
            ? await tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
                eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, run.id),
                eq(nativeRunFinalizations.issueId, run.nativeIssueId), eq(nativeRunFinalizations.phase, "committed"),
              )).limit(1)
            : [];
          if (!finalized) return { outcome: { kind: "released" }, postCommitEffects: [], run: runSnapshot };
        }
        // These two holds protect the old executor's workspace and resources. A
        // continuation in a new isolated workspace (or an abandoned remote epoch)
        // reuses none of them, so they no longer hold the task's next turn; any
        // other replacement still waits for them.
        const isolatedReplacement = agentRunSupersededByFreshContinuation(run)
          ? await freshContinuationIsolatesRun(tx, { companyId: input.companyId, runId: run.id }) : false;
        if (!isolatedReplacement && await nativeManualAdmissionHoldsExecution(tx, { companyId: input.companyId, runId: run.id })) {
          return { outcome: { kind: "released" }, postCommitEffects: [], run: runSnapshot };
        }
        if (input.resumeStrandedQueue && !isolatedReplacement && await hasPendingRunCleanup(tx, input.companyId, run.id)) {
          return { outcome: { kind: "released" }, postCommitEffects: [], run: runSnapshot };
        }

        const candidateIssues = lockedIssueIds.length === 0
          ? []
          : await tx
              .select()
              .from(issues)
              .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, lockedIssueIds)))
              .orderBy(asc(issues.id));

        for (const issue of candidateIssues) {
          if (issue.executionRunId === run.id || issue.checkoutRunId === run.id) {
            await notifyExternalConversationSettlement(tx, { companyId: input.companyId, issueId: issue.id });
            await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: issue.id });
            await notifyNativeStatusReassessment(tx, { companyId: input.companyId, issueId: issue.id });
          }
        }
        const executionReleaseIds = candidateIssues
          .filter((issue) => issue.executionRunId === run.id)
          .map((issue) => issue.id);
        if (executionReleaseIds.length > 0) {
          await tx
            .update(issues)
            .set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null, updatedAt: input.now })
            .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, executionReleaseIds), eq(issues.executionRunId, run.id)));
        }
        const checkoutReleaseIds = candidateIssues
          .filter((issue) => issue.checkoutRunId === run.id)
          .map((issue) => issue.id);
        if (checkoutReleaseIds.length > 0) {
          await tx
            .update(issues)
            .set({ checkoutRunId: null, updatedAt: input.now })
            .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, checkoutReleaseIds), eq(issues.checkoutRunId, run.id)));
        }

        const issueRow =
          (contextIssueId ? candidateIssues.find((candidate) => candidate.id === contextIssueId) : candidateIssues[0]) ?? null;

        const secondaryCandidates = candidateIssues.filter(
          (candidate) =>
            candidate.id !== issueRow?.id &&
            (candidate.executionRunId === run.id || candidate.checkoutRunId === run.id),
        );
        const secondaryIssues: IssueSnapshot[] = [];
        if (secondaryCandidates.length > 0) {
          const secondaryIds = secondaryCandidates.map((candidate) => candidate.id);
          const activeSecondaryRuns = await tx
            .select({
              nativeIssueId: heartbeatRuns.nativeIssueId,
              contextIssueId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
            })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.companyId, input.companyId),
              sql`${heartbeatRuns.id} <> ${run.id}`,
              or(
                inUuidArray(heartbeatRuns.nativeIssueId, secondaryIds),
                inTextArray(sql<string>`(${heartbeatRuns.contextSnapshot}->>'issueId')`, secondaryIds),
              ),
              inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
            ));
          const activeSecondaryIssueIds = new Set<string>();
          for (const activeRun of activeSecondaryRuns) {
            if (activeRun.nativeIssueId) activeSecondaryIssueIds.add(activeRun.nativeIssueId);
            if (activeRun.contextIssueId) activeSecondaryIssueIds.add(activeRun.contextIssueId);
          }
          const idleSecondaryCandidates = secondaryCandidates.filter(
            (candidate) => !activeSecondaryIssueIds.has(candidate.id),
          );
          if (idleSecondaryCandidates.length > 0) {
            const blockers = await listExecutionBlockersForIssues(
              tx as unknown as Db,
              input.companyId,
              idleSecondaryCandidates.map((candidate) => candidate.id),
            );
            for (const secondary of idleSecondaryCandidates) {
              if (!blockers.get(secondary.id)) {
                secondaryIssues.push(toIssueSnapshot(secondary));
              }
            }
          }
        }

        const returnPrimaryOutcome = async (
          outcome: ReleaseTransactionResult["outcome"],
        ): Promise<ReleaseTransactionResult & { run: RunSnapshot }> => {
          if (secondaryIssues.length === 0) {
            return { outcome, postCommitEffects: [], run: runSnapshot };
          }
          const drained = await fn(
            {
              primaryIssue: issueRow ? toIssueSnapshot(issueRow) : secondaryIssues[0]!,
              run: runSnapshot,
              secondaryIssues,
              primaryOutcome: outcome,
            },
            { host: buildHost(tx, deps), transaction: buildTransaction(tx, deps, db, run) },
          );
          return { ...drained, run: runSnapshot };
        };

        // A queue interrupt authorizes only its original pending queue. Replays
        // after dispatch or deleting the final message cannot launch other work.
        const interruptQueueId = run.runtimeMode !== "native"
          ? readNonEmptyString(run.resultJson?.queuedCommentInterruptQueueId)
          : null;
        const [interruptedQueue] = interruptQueueId && issueRow
          ? await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.id, interruptQueueId),
              eq(agentWakeupRequests.companyId, run.companyId),
              eq(agentWakeupRequests.agentId, run.agentId),
              eq(agentWakeupRequests.status, "deferred_issue_execution"),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issueRow.id}`,
            )).limit(1)
          : [];
        const cancellation = readRunCancellation(run.resultJson);
        const queuedOperatorStop = run.runtimeMode === "legacy" && run.status === "cancelled" &&
          run.runtimeModeResolvedAt === null && run.startedAt === null && run.processStartedAt === null &&
          run.processPid === null && run.processGroupId === null &&
          cancellation?.source === "operator" && cancellation.expected;
        runSnapshot.configurationRestored = Boolean(issueRow && await projectGitAuthorizationService(tx as unknown as Db)
          .hasAcceptedPreparationAuthorization(input.companyId, issueRow.id, run));
        const preDrainFacts: PreDrainFacts = {
          issueRowPresent: issueRow !== null,
          executionRunIdMatchesRun: !issueRow || !issueRow.executionRunId || issueRow.executionRunId === run.id,
          isWorkspaceValidationFailedRun: isWorkspaceValidationFailedRun(run),
          isConfigurationIncompleteFailedRun: !runSnapshot.configurationRestored && isConfigurationIncompleteFailedRun(run),
          issueStatus: issueRow?.status ?? "",
          hasAssigneeUser: Boolean(issueRow?.assigneeUserId),
          assigneeAgentMatchesRunAgent: issueRow?.assigneeAgentId === run.agentId,
          legacyExecutionNeedsReconciliation: evidence.kind === "complete" && !agentRunSupersededByFreshContinuation(run) &&
            await legacyExecutionNeedsReconciliationWithEvidence(tx as unknown as Db, evidence.run),
          // An operator stop never promotes old queued work by itself. The
          // next explicit wake adopts those messages atomically when it
          // queues a run.
          executionCancellationAcknowledged:
            isAcknowledgedNativeReassignmentStop(run) ||
            (run.status === "cancelled" &&
            (queuedOperatorStop || parseObject(run.resultJson?.executionCancellation).state === "acknowledged" || isAcknowledgedNativeStop(run)) &&
            !interruptedQueue),
        };
        const preDrain = decidePreDrain(preDrainFacts);
        // A deliberate stop does not promote the stopped agent's queued work.
        // When a reassignment committed while that stop was still settling, the
        // new assignee's wake parked behind this run; it is explicit new work
        // and must run now, or the task is left with no run at all.
        const handoffAssigneeAgentId = preDrain.kind === "released" &&
          decidePreDrain({ ...preDrainFacts, executionCancellationAcknowledged: false }).kind === "proceed" &&
          issueRow?.assigneeAgentId && !issueRow.assigneeUserId && issueRow.assigneeAgentId !== run.agentId
          ? issueRow.assigneeAgentId : undefined;

        if (preDrain.kind === "released" && !handoffAssigneeAgentId) {
          return returnPrimaryOutcome({ kind: "released" });
        }

        // decidePreDrain only returns "blocked" or "proceed" when the issue row is present.
        if (!issueRow) {
          throw new Error(`wake-queue: pre-drain decision ${preDrain.kind} reached without an issue row`);
        }

        // Enqueue does not stamp executionRunId until dispatch. A concurrent
        // queued successor still owns the next turn, including during a late
        // finalization/stranded-queue retry under this issue lock. Another
        // agent's review participation retains its separate recovery path.
        const [successor] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          input.resumeStrandedQueue ? undefined : handoffAssigneeAgentId
            ? inArray(heartbeatRuns.agentId, [run.agentId, handoffAssigneeAgentId]) : eq(heartbeatRuns.agentId, run.agentId),
          input.resumeStrandedQueue ? undefined : sql`${heartbeatRuns.id} <> ${run.id}`,
          or(eq(heartbeatRuns.nativeIssueId, issueRow.id),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueRow.id}`),
          or(inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
            input.resumeStrandedQueue ? sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (
              SELECT source.created_at, source.id FROM heartbeat_runs source
              WHERE source.company_id = ${input.companyId} AND source.id = ${run.id})` : undefined),
        )).limit(1);
        if (successor) return returnPrimaryOutcome({ kind: "released" });

        if (preDrain.kind === "blocked") {
          return returnPrimaryOutcome({
            kind: "blocked",
            issue: toIssueSnapshot(issueRow),
            previousStatus: issueRow.status as "todo" | "in_progress",
            noticeKind: preDrain.noticeKind,
          });
        }

        // The durable external answer owns the sole successor of this retired
        // question source; release locks without creating another incident.
        if (
          run.runtimeMode === "native" &&
          run.status === "cancelled" &&
          run.errorCode === "external_chat_continuation" &&
          (await isRetiredExternalChatQuestionSource(tx, {
            companyId: run.companyId,
            issueId: issueRow.id,
            agentId: run.agentId,
            runId: run.id,
          }))
        ) {
          return returnPrimaryOutcome({ kind: "released" });
        }

        // A native run blocked for a rejected model or incomplete configuration waits for that
        // change and a retry. The provider refused the request, so there is no execution to
        // reconcile; a reconciliation incident would also hide the run's Retry.
        if (!runSnapshot.configurationRestored && !handoffAssigneeAgentId && run.runtimeMode === "native" && isConfigurationIncompleteFailedRun(run)
          && issueRow.status === "blocked" && issueRow.assigneeAgentId === run.agentId) {
          return returnPrimaryOutcome({ kind: "released" });
        }
        // The fallback already decided this run's continuation; a reconciliation
        // incident would re-block the task it just released.
        if (!runSnapshot.configurationRestored && !handoffAssigneeAgentId && !agentRunSupersededByFreshContinuation(run)
          && await recordNativeTerminalRecoveryIfNeeded(tx, run, issueRow, input.now)) {
          return returnPrimaryOutcome({ kind: "released" });
        }

        // A release must leave deferred messages intact while execution is held.
        // The finishing conversation may still own its lease until finally cleanup.
        // Allow only bounded retry planning in that case; admission stays gated.
        // The fallback's isolated continuation runs before any saved input: it
        // alone carries the marker that prepares the new workspace and binds it.
        // Promoting the follow-up now would make it the task's next run without
        // that isolation (and the delivery worker would then skip the
        // continuation). The follow-up stays deferred and is promoted behind
        // the continuation when that run is released.
        if (isolatedReplacement && isolatedReplacement.continuationPending) {
          return returnPrimaryOutcome({ kind: "released" });
        }
        const executionBlocker = await getExecutionBlocker(tx, issueRow.companyId, issueRow.id);
        const recoveryOnly = Boolean(executionBlocker &&
          executionBlocker.cause === "execution_owner_active" && executionBlocker.runId === run.id &&
          runSnapshot.conversationContinuation && ["failed", "timed_out", "interrupted"].includes(run.status));
        if (executionBlocker && !recoveryOnly) {
          return returnPrimaryOutcome({ kind: "released" });
        }

        const locked: LockedIssueExecution = {
          primaryIssue: toIssueSnapshot(issueRow),
          run: runSnapshot,
          recoveryOnly: recoveryOnly && !handoffAssigneeAgentId,
          ...(handoffAssigneeAgentId ? { handoffAssigneeAgentId } : {}),
          ...(secondaryIssues.length > 0 ? { secondaryIssues } : {}),
        };
        const result = await fn(locked, { host: buildHost(tx, deps), transaction: buildTransaction(tx, deps, db, run) });
        // Explicit retry admission requires the exact source's task claim.
        // Preserve it only when the existing queue-first recovery policy
        // requests that retry. The clear/restore stays inside this task lock.
        if (run.runtimeMode === "legacy" && ["failed", "timed_out"].includes(run.status) &&
            run.contextSnapshot?.explicitUserContinuation && issueRow.executionRunId === run.id &&
            result.postCommitEffects.some(effect => effect.kind === "conversation_retry_requested" && effect.runId === run.id)) {
          await tx.update(issues).set({ executionRunId: run.id,
            executionAgentNameKey: issueRow.executionAgentNameKey,
            executionLockedAt: issueRow.executionLockedAt,
          }).where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueRow.id),
            sql`${issues.executionRunId} is null`));
        }
        return { ...result, run: runSnapshot };
      });
    },

    async withStrandedIssueLock(input, fn) {
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const lockedRows = await tx.execute<{ id: string }>(sql`
          select id from issues
          where company_id = ${input.companyId} and id = ${input.issueId}
          for update
        `);
        if (lockedRows.length === 0) {
          return { outcome: { kind: "released" }, postCommitEffects: [] };
        }
        const [issueRow] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)))
          .limit(1);
        if (!issueRow || issueRow.executionRunId) {
          return { outcome: { kind: "released" }, postCommitEffects: [] };
        }
        const [activeRun] = await tx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, input.companyId),
            or(
              eq(heartbeatRuns.nativeIssueId, issueRow.id),
              sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueRow.id}`,
            ),
            inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
          ))
          .limit(1);
        if (activeRun) {
          return { outcome: { kind: "released" }, postCommitEffects: [] };
        }
        if (await getExecutionBlocker(tx, input.companyId, issueRow.id)) {
          return { outcome: { kind: "released" }, postCommitEffects: [] };
        }
        return fn(
          { issue: toIssueSnapshot(issueRow) },
          { host: buildHost(tx, deps), transaction: buildTransaction(tx, deps, db, null) },
        );
      });
    },
  };
}

export function createFreshIssueRunStore(
  rawTx: IssueAdmissionDbTransaction,
  companyId: string,
): FreshIssueRunStore<HeartbeatRunRow> {
  const tx = rawTx as unknown as Db;
  return {
    async saveReceipt(input) {
      if (input.kind === "insert") {
        const [receipt] = await tx.insert(agentWakeupRequests).values({
          ...input.seed, companyId, status: "queued",
        }).returning();
        return receipt;
      }
      const [receipt] = await tx.update(agentWakeupRequests).set({
        payload: input.payload, status: "queued", error: null, finishedAt: null, updatedAt: new Date(),
      }).where(and(
        eq(agentWakeupRequests.id, input.wakeId),
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, input.agentId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        isNull(agentWakeupRequests.runId),
      )).returning();
      return receipt;
    },
    async readCommentCandidates({ issueId, agentId, handoffRunId, receiptScope, checkExecutionBlocker, conversationResetCommentId }) {
      const [handoff] = handoffRunId ? await tx.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, handoffRunId), eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.errorCode, "issue_reassigned"),
        ne(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
        or(isNull(heartbeatRuns.nativeIssueId), eq(heartbeatRuns.nativeIssueId, issueId)),
      )) : [];
      const candidates = receiptScope
        ? await tx.select({
            id: agentWakeupRequests.id,
            reason: agentWakeupRequests.reason,
            idempotencyKey: agentWakeupRequests.idempotencyKey,
            payload: agentWakeupRequests.payload,
          }).from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, companyId),
            inArray(agentWakeupRequests.agentId, handoff ? [agentId, handoff.agentId] : [agentId]),
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
            receiptScope.kind === "exact" ? eq(agentWakeupRequests.id, receiptScope.wakeId) : undefined,
          )).orderBy(asc(agentWakeupRequests.requestedAt))
        : [];
      const blocked = candidates.length > 0 && checkExecutionBlocker && await (
        conversationResetCommentId
          ? getExecutionBlocker(tx, companyId, issueId, { conversationResetCommentId })
          : getExecutionBlocker(tx, companyId, issueId)
      );
      return { handoffAgentId: handoff?.agentId ?? null, candidates: blocked ? [] : candidates };
    },
    readUndeliveredLegacyCommentIds(issueId, agentId, commentIds) {
      return undeliveredLegacyUserCommentIds(tx, companyId, issueId, agentId, commentIds);
    },
    notifyRunMilestones(issueId) {
      return notifyChatRunMilestones(tx, { companyId, issueId });
    },
    async insertQueuedRun(seed) {
      await notifyQueuedRunDispatch(tx, { companyId, agentId: seed.agentId });
      const [run] = await tx.insert(heartbeatRuns).values({
        ...seed, companyId, status: "queued",
      }).returning();
      return run;
    },
    async bindReceipts({ wakeId, runId, failedChatRetryReceiptId, adopted }) {
      const inCompany = eq(agentWakeupRequests.companyId, companyId);
      const primaryReceipt = and(inCompany, eq(agentWakeupRequests.id, wakeId));
      await tx.update(agentWakeupRequests).set({ runId, updatedAt: new Date() })
        .where(primaryReceipt);
      if (failedChatRetryReceiptId) {
        await tx.update(agentWakeupRequests).set({
          status: "coalesced", runId, finishedAt: new Date(), updatedAt: new Date(),
        }).where(and(inCompany, eq(agentWakeupRequests.id, failedChatRetryReceiptId),
          eq(agentWakeupRequests.status, "deferred_issue_execution")));
      }
      if (adopted) {
        await tx.update(agentWakeupRequests).set({
          status: "coalesced", runId, finishedAt: new Date(), updatedAt: new Date(),
        }).where(and(inCompany, inArray(agentWakeupRequests.id, adopted.wakeIds)));
        await tx.update(agentWakeupRequests).set({ payload: adopted.payload }).where(primaryReceipt);
      }
    },
  };
}
