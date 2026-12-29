import { notFound } from "../../../errors.js";
import { notifyExecutionRunWork } from "../../../services/execution-control-notifications.js";
import { notifyDeferredExecutionWork, notifyDeferredWakesForIssue } from "../../../services/deferred-execution-notifications.js";
import { hasRequiredWorkspaceRecovery } from "../../../services/workspace-restore-recovery-state.js";
import { readNativeWorkspaceSyncReference } from "../../../services/native-runtime/native-workspace-sync.js";
import { isPreDispatchExecutionWaitVerified } from "../../../services/pre-dispatch-execution-wait.js";
import { isAgentDirectoryPreparationWait } from "../../../services/pre-dispatch-execution-evidence.js";
import { isUserCommentContinuationReason } from "../../../services/explicit-native-continuation.js";
import { queuedCommentIdsFromRunContext, withQueuedCommentIdsInRunContext, withQueuedCommentIdsInWakePayload } from "../../../lib/queued-comment-context.js";
import { notifyExternalAgentSettlement } from "../../external-agents/index.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../../../services/unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "../../../services/cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "../../../services/instruction-collection-notifications.js";
import { notifyScheduledRetryCancellation } from "../../../services/scheduled-retry-cancellation-notifications.js";
import { readClaimedNativeStopRecovery } from "../../../services/native-runtime/native-cancellation-request.js";
import { hasConversationContinuationPolicy } from "../../../services/conversation-continuation.js";
import { recordedUserStop, userStopBoundaryAt } from "../../../services/run-cancellation.js";
import { getExecutionBlocker } from "../../../services/execution-blocker.js";
import { continueFreshInTransaction, recordFreshContinuationCheck } from "../../../services/fresh-continuation-fallback.js";
import { validateReconstructedWorkspaceDispatch } from "../../../services/native-runtime/native-workspace-reconstruction.js";
import { getNativeReviewAssignment } from "../../../services/native-runtime/native-review-participant.js";
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  agents,
  budgetPolicies,
  budgetReservations,
  companies,
  connectionIntentDeliveries,
  heartbeatRuns,
  issueRecoveryActions,
  issueComments,
  issueTreeHolds,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { ISSUE_DISPOSITION_REPAIR_RETRY_REASON, isUuidLike } from "@paperclipai/shared";
import { textAsUuid } from "../../../database-id-filter.js";
import {
  withOperationAccountingTransaction,
  withPipelinedCompanyLockAccountingTransaction,
} from "../../../services/accounting-transaction.js";
import { lockBudgetAdmissionControls } from "../../../services/budget-admission-controls.js";
import type { ActivityPublication } from "../../../services/activity-log.js";
import { parseObject } from "../../../adapters/utils.js";
import { evaluateAgentInvokabilityFromDb } from "../../../services/agent-invokability.js";
import {
  agentScopeFields,
  budgetService,
  budgetServiceInTransaction,
  buildCandidateBudgetPoliciesQuery,
  companyScopeFields,
  loadActiveHardStopBudgetPoliciesForReservation,
  projectScopeFields,
  recheckAdmittedRunBudgetReadOnly,
  type RetainedBudgetScopeRows,
} from "../../../services/budgets.js";
import {
  lockRunBudgetRecoveryOwnerInTransaction,
  peekBudgetReservationScopeHint,
  recheckRunBudgetReservationInTransaction,
} from "../../../services/budget-reservations.js";
import { isCompletedOnboardingHandoffWake } from "../../../services/chat-completion-delivery.js";
import { isAuthorizedIssueTimerWake } from "../../../services/issue-timers.js";
import { isUnstartedTaskQuestionAnswer } from "../../../services/unstarted-task-question-answer.js";
import { isVerifiedDependencyInteractionResponse } from "../../../services/queued-interaction-response.js";
import { agentBlockingQuestionState } from "../../../services/blocked-question-answer.js";
import { isHeartbeatWakeOnDemandEnabled } from "../../../services/heartbeat-policy.js";
import { notifyChatRunMilestones } from "../../../services/chat-run-milestone-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { connectionContinuationPendingResponse } from "../../../services/satisfied-connection-intents.js";
import { collectDispositionRepairSourceState } from "../../../services/recovery/disposition-repair.js";
import { legacyDispositionEpisode, legacyDispositionFingerprint } from "../../../services/recovery/legacy-continuation.js";
import { appendHeartbeatRunEvent } from "../../../services/heartbeat-run-events.js";
import { emitAgentTaskRun } from "../../../services/agent-task-run-telemetry.js";
import { issueService } from "../../../services/issues.js";
import { verifyBlockerStallWake } from "../../../services/recovery/blocker-stall-wakeups.js";
import { verifyIssueMonitorWake } from "../../../services/issue-monitors.js";
import { readPredecessorRetirementFallback } from "../../../services/native-runtime/predecessor-retirement.js";
import {
  issueTreeControlService,
  isVerifiedIssueTreeControlInteractionWake,
  ISSUE_PAUSED_ERROR_CODE,
  ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
  pauseSuppressionResult,
} from "../../../services/issue-tree-control.js";
import {
  continuationSummaryParksExecutor,
  getIssueContinuationSummaryDocument,
} from "../../../services/issue-continuation-summary.js";
import { parseIssueExecutionState } from "../../../services/issue-execution-policy.js";
import { decideQueuedRunStaleness, decideScheduledRetryGate } from "../domain/policy.js";
import type {
  QueuedRunFacts,
  ReviewParticipantFacts,
  RetryReasonKind,
  ScheduledRetryFacts,
} from "../domain/policy.js";
import {
  MAX_TURN_CONTINUATION_RETRY_REASON,
  WORKSPACE_BUSY_RETRY_REASON,
  allowsIssueInteractionWake,
  deriveCommentId,
  isNonAssigneeWorkspaceBusyRetry,
  isResolvedInteractionContinuationWakeContext,
} from "../domain/wake-context.js";
import type {
  CancelStaleQueuedRunInput,
  DispatchResolvedInteractionInput,
  DispatchResolvedInteractionOutcome,
  DueRetryRun,
  EvaluateScheduledRetryGateInput,
  ListDueRetriesInput,
  PromoteOrCancelDueRetryInput,
  RunDispatchWriter,
  ScheduledRetryReader,
} from "../application/ports.js";
import type {
  CancelStaleQueuedRunOutcome,
  PostCommitEffect,
  PromoteScheduledRetryOutcome,
} from "../application/types.js";
import { RunDispatchApplicationError } from "../application/types.js";
import { parkWorkspaceBusyRetryInTx } from "./workspace-busy-wait.js";
import { parkEnvironmentProviderWaitInTx } from "./environment-provider-wait.js";
import { saveRefusedPersonMessages } from "./refused-person-messages.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type LoadGateFactsInput = {
  conversationContinuation: boolean;
  responsibleUserId: string | null;
  runId: string;
  companyId: string;
  agentId: string;
  contextSnapshot: Record<string, unknown>;
  scheduledRetryReason: string | null;
  retryReasonOverride?: string | null;
  wakeupRequestId: string | null;
};
type LoadGateFactsResult =
  | { agentFound: true; facts: ScheduledRetryFacts }
  | { agentFound: false; issueId: string | null };
type LoadStalenessFactsInput = {
  responsibleUserId: string | null;
  conversationContinuation: boolean;
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown>;
  scheduledRetryReason: string | null;
};
type CancelSuppressedRetryInput = {
  runId: string;
  companyId: string;
  now: Date;
  reason: string;
  errorCode: string;
  issueId: string | null;
  details: Record<string, unknown>;
};
type CancelSuppressedRetryResult = { applied: true; run: HeartbeatRun } | { applied: false };

const NO_REVIEW_PARTICIPANT: ReviewParticipantFacts = {
  isInReview: false,
  hasParticipant: false,
  participantIsAgent: false,
  participantAgentId: null,
  currentStageType: null,
  currentParticipant: null,
};

async function readNativeReviewParticipantFacts(db: Db, input: {
  companyId: string; issueId: string; agentId: string; contextSnapshot: unknown;
}): Promise<ReviewParticipantFacts | null> {
  const review = await getNativeReviewAssignment(db, input);
  return review ? {
    isInReview: true, hasParticipant: true, participantIsAgent: true,
    participantAgentId: input.agentId, currentStageType: "native_completion_review",
    currentParticipant: { type: "agent", agentId: input.agentId, interactionId: review.interaction.id },
  } : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

async function continuesNoWorkRunOnBlockedTask(dbOrTx: Db,
  input: { companyId: string; runId: string }): Promise<boolean> {
  const [run] = await dbOrTx.select({ resultJson: heartbeatRuns.resultJson, retryOfRunId: heartbeatRuns.retryOfRunId })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  let fallback = readPredecessorRetirementFallback(run?.resultJson);
  if (!fallback && run?.retryOfRunId) {
    const [source] = await dbOrTx.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, run.retryOfRunId)));
    fallback = readPredecessorRetirementFallback(source?.resultJson);
  }
  return fallback?.issueStatusAtFailure === "blocked";
}

function classifyRetryReasonKind(retryReason: string | null): RetryReasonKind {
  if (retryReason === MAX_TURN_CONTINUATION_RETRY_REASON) return "max_turn_continuation";
  if (retryReason === ISSUE_DISPOSITION_REPAIR_RETRY_REASON) return "disposition_repair";
  if ((retryReason === "ai_connection_busy" || retryReason === "ai_connection_pool_wait" || retryReason === "provider_limit_wait")) return "ai_connection_wait";
  if (["native_safe_replacement", "native_provider_overloaded", "native_environment_blocker", "native_agent_blocker_continuation",
    "native_resume_refused_continuation", "interrupted_preparation"].includes(retryReason ?? "")) return "native_safe_replacement";
  return "other";
}

function buildReviewParticipantFacts(input: {
  isInReview: boolean;
  executionState: ReturnType<typeof parseIssueExecutionState>;
}): ReviewParticipantFacts {
  const isPending = input.executionState?.status === "pending";
  const currentParticipant = isPending ? (input.executionState?.currentParticipant ?? null) : null;
  return {
    isInReview: input.isInReview,
    hasParticipant: currentParticipant !== null,
    participantIsAgent: currentParticipant?.type === "agent",
    participantAgentId:
      currentParticipant?.type === "agent" ? (currentParticipant.agentId ?? null) : null,
    currentStageType: isPending ? (input.executionState?.currentStageType ?? null) : null,
    currentParticipant: currentParticipant as Record<string, unknown> | null,
  };
}

function queuedEffect(run: HeartbeatRun): PostCommitEffect {
  return {
    kind: "run_queued",
    companyId: run.companyId,
    runId: run.id,
    agentId: run.agentId,
    invocationSource: run.invocationSource,
    triggerDetail: run.triggerDetail,
    wakeupRequestId: run.wakeupRequestId,
  };
}

function statusEffect(run: HeartbeatRun, previousStatus: string | null): PostCommitEffect {
  return {
    kind: "run_status_published",
    companyId: run.companyId,
    runId: run.id,
    agentId: run.agentId,
    status: run.status,
    invocationSource: run.invocationSource,
    triggerDetail: run.triggerDetail,
    error: run.error,
    errorCode: run.errorCode,
    contextSource: readNonEmptyString(parseObject(run.contextSnapshot).source),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    result: parseObject(run.resultJson),
    issueId: readNonEmptyString(parseObject(run.contextSnapshot).issueId),
    previousStatus,
  };
}

export function createPostgresRunDispatchAdapter(
  db: Db,
): ScheduledRetryReader & RunDispatchWriter {
  const budgets = budgetService(db);
  const treeControlSvc = issueTreeControlService(db);
  const issuesSvc = issueService(db);

  async function withRunOwnershipLocks<T>(
    input: { runId: string; companyId: string; recoveryLeaseOwner?: string; enforceContinuationOwnership?: boolean },
    onMissing: () => T,
    operation: (
      tx: Db,
      run: HeartbeatRun,
      publications: ActivityPublication[],
      retainedScopeRows?: RetainedBudgetScopeRows,
    ) => Promise<T>,
    mode: "accounting" | "ownership",
    isolation: "snapshot" | "read committed" = "snapshot",
  ): Promise<T> {
    // Queue editing and claiming already use issue -> wake -> run. Read the
    // immutable issue reference without a lock first, then acquire issue ->
    // run here as well. Locking the run first can deadlock with a claimant
    // that owns the issue lock and is waiting for the run.
    const skipPreTxHint = mode === "ownership" && input.enforceContinuationOwnership === false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const inMemoryScopeHint =
        !skipPreTxHint &&
        attempt === 0 &&
        mode === "accounting" &&
        input.enforceContinuationOwnership === false &&
        !input.recoveryLeaseOwner
          ? peekBudgetReservationScopeHint(input.companyId, input.runId)
          : null;
      const usedInMemoryHint = inMemoryScopeHint !== null;
      const hint = skipPreTxHint
        ? null
        : inMemoryScopeHint
          ? {
              contextSnapshot: null,
              agentId: inMemoryScopeHint.agentId,
              projectId: inMemoryScopeHint.projectId,
            }
          : await db
              .select({ contextSnapshot: heartbeatRuns.contextSnapshot, agentId: heartbeatRuns.agentId, projectId: budgetReservations.projectId })
              .from(heartbeatRuns)
              .leftJoin(budgetReservations, and(eq(budgetReservations.runId, heartbeatRuns.id), eq(budgetReservations.companyId, heartbeatRuns.companyId)))
              .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
              .then((rows) => rows[0] ?? null);
      if (!skipPreTxHint && !hint) return onMissing();
      // Already-admitted ordinary work owes the budget/run gate, not another
      // continuation or chat-control issue lock. Its authority is captured on
      // the run and reservation; protected recovery retains its admission.
      const hintedIssueId = input.enforceContinuationOwnership === false ? null
        : readNonEmptyString(parseObject(hint!.contextSnapshot).issueId);

      const finishLocked = async (
        typedTx: Db,
        run: HeartbeatRun | null,
        publications: ActivityPublication[],
        retainedScopeRows?: RetainedBudgetScopeRows,
      ) => {
        if (!run) return { kind: "missing" as const };
        if (usedInMemoryHint && run.agentId !== hint!.agentId) {
          return { kind: "retry" as const };
        }

        const lockedIssueId = input.enforceContinuationOwnership === false ? null
          : readNonEmptyString(parseObject(run.contextSnapshot).issueId);
        if (lockedIssueId !== hintedIssueId) return { kind: "retry" as const };
        return { kind: "value" as const, value: await operation(typedTx, run, publications, retainedScopeRows) };
      };

      const lockedFallback = async (typedTx: Db, publications: ActivityPublication[]) => {
        if (mode === "accounting") {
          await lockBudgetAdmissionControls(typedTx, input.companyId, hint!.projectId);
          await typedTx.select({ id: agents.id }).from(agents)
            .where(and(eq(agents.id, hint!.agentId), eq(agents.companyId, input.companyId))).for("share");
        }
        // Recovery keeps coordinator -> issue -> run order after the shared
        // dispatch-control fences. Settlement never uses these authority locks.
        await lockRunBudgetRecoveryOwnerInTransaction(typedTx, input.companyId, input.runId, input.recoveryLeaseOwner);
        let run: HeartbeatRun | null;
        if (hintedIssueId) {
          const [, runRows] = await Promise.all([
            typedTx
              .select({ id: issues.id })
              .from(issues)
              .where(and(eq(issues.id, hintedIssueId), eq(issues.companyId, input.companyId)))
              .for("update"),
            typedTx
              .select()
              .from(heartbeatRuns)
              .where(
                and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)),
              )
              .for("update"),
          ]);
          run = runRows[0] ?? null;
        } else {
          run = await typedTx
            .select()
            .from(heartbeatRuns)
            .where(
              and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)),
            )
            // Keep the run status stable through the semantic decision and any
            // resulting mutation and synchronous dispatch handoff. Never await
            // adapter-owned work while this transaction holds the row locks.
            .for("update")
            .then((rows) => rows[0] ?? null);
        }
        return finishLocked(typedTx, run, publications);
      };

      const isolationOptions = isolation === "read committed" ? { isolationLevel: "read committed" as const } : {};
      const result: { kind: "missing" | "retry" } | { kind: "value"; value: T } =
        mode === "accounting" && !input.recoveryLeaseOwner
          ? await withPipelinedCompanyLockAccountingTransaction(
              db,
              input.companyId,
              async (typedTx) => {
                // When continuation ownership is already enforced (`hintedIssueId === null`),
                // pipeline shared admission fences + agent/run/reservation locks + candidate
                // policies in a SINGLE round-trip wave in strict lock order:
                // companies -> projects -> agents -> heartbeat_runs -> budget_reservations.
                if (!hintedIssueId) {
                  const [companyRows, projectRows, agentRows, runRows, reservationRows, candidatePolicies] = await Promise.all([
                    typedTx.select({ id: companies.id, ...companyScopeFields }).from(companies)
                      .where(eq(companies.id, input.companyId)).for("share"),
                    hint!.projectId
                      ? typedTx.select({ id: projects.id, ...projectScopeFields }).from(projects)
                          .where(and(eq(projects.id, hint!.projectId), eq(projects.companyId, input.companyId))).for("share")
                      : Promise.resolve(null),
                    typedTx.select({ id: agents.id, lifecycleState: agents.lifecycleState, ...agentScopeFields }).from(agents)
                      .where(and(eq(agents.id, hint!.agentId), eq(agents.companyId, input.companyId))).for("share"),
                    typedTx.select().from(heartbeatRuns)
                      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId))).for("update"),
                    typedTx.select().from(budgetReservations)
                      .where(and(
                        eq(budgetReservations.companyId, input.companyId),
                        eq(budgetReservations.runId, input.runId),
                        eq(budgetReservations.state, "held"),
                      )).for("update"),
                    buildCandidateBudgetPoliciesQuery(typedTx, input.companyId, hint!.agentId, hint!.projectId),
                  ]);
                  const company = companyRows[0] ?? null;
                  if (!company || company.id !== input.companyId) {
                    return { company: null, project: null, agent: null, run: null, reservation: null, candidatePolicies: undefined };
                  }
                  return {
                    company,
                    project: projectRows?.[0] ?? null,
                    agent: agentRows[0] ?? null,
                    run: runRows[0] ?? null,
                    reservation: reservationRows[0] ?? null,
                    candidatePolicies,
                  };
                }
                // Pipeline shared admission fences + agent/issue/run locks using lazy
                // Drizzle queries so lock acquisition order stays strictly:
                // companies -> projects -> agents -> issues -> heartbeat_runs.
                // Select the budget scope fields on these locked rows so Phase 1
                // admission reuses them without re-querying companies/projects/agents.
                const [companyRows, projectRows, agentRows] = await Promise.all([
                  typedTx.select({ id: companies.id, ...companyScopeFields }).from(companies)
                    .where(eq(companies.id, input.companyId)).for("share"),
                  hint!.projectId
                    ? typedTx.select({ id: projects.id, ...projectScopeFields }).from(projects)
                        .where(and(eq(projects.id, hint!.projectId), eq(projects.companyId, input.companyId))).for("share")
                    : Promise.resolve(null),
                  typedTx.select({ id: agents.id, lifecycleState: agents.lifecycleState, ...agentScopeFields }).from(agents)
                    .where(and(eq(agents.id, hint!.agentId), eq(agents.companyId, input.companyId))).for("share"),
                ]);
                const company = companyRows[0] ?? null;
                if (!company || company.id !== input.companyId) {
                  return { company: null, project: null, agent: null, run: null, reservation: undefined, candidatePolicies: undefined };
                }
                const [, runRows] = await Promise.all([
                  typedTx
                    .select({ id: issues.id })
                    .from(issues)
                    .where(and(eq(issues.id, hintedIssueId), eq(issues.companyId, input.companyId)))
                    .for("update"),
                  typedTx
                    .select()
                    .from(heartbeatRuns)
                    .where(
                      and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)),
                    )
                    .for("update"),
                ]);
                return {
                  company,
                  project: projectRows?.[0] ?? null,
                  agent: agentRows[0] ?? null,
                  run: runRows[0] ?? null,
                  reservation: undefined,
                  candidatePolicies: undefined,
                };
              },
              async (typedTx, locks, publications) => {
                if (
                  usedInMemoryHint &&
                  locks.reservation !== undefined &&
                  (locks.reservation?.projectId ?? null) !== (hint!.projectId ?? null)
                ) {
                  return { kind: "retry" as const };
                }
                if (hint!.projectId && !locks.project) throw notFound("Budget project not found");
                const retainedScopeRows: RetainedBudgetScopeRows = {
                  company: locks.company,
                  ...(locks.agent ? { agent: locks.agent } : {}),
                  ...(locks.project ? { project: locks.project } : {}),
                  ...(locks.candidatePolicies !== undefined ? { candidatePolicies: locks.candidatePolicies } : {}),
                  ...(locks.reservation !== undefined ? { lockedReservation: locks.reservation } : {}),
                };
                return finishLocked(typedTx, locks.run, publications, retainedScopeRows);
              },
              isolationOptions,
            )
          : mode === "accounting"
            ? await withOperationAccountingTransaction(db, input.companyId, lockedFallback, isolationOptions)
            : await db.transaction(tx => lockedFallback(tx as unknown as Db, []));

      if (result.kind === "missing") return onMissing();
      if (result.kind === "value") return result.value;
    }

    throw new Error(
      `run-dispatch: run ${input.runId} changed issue context repeatedly while acquiring locks`,
    );
  }

  /** Accounting phase under issue -> run locks. Gate decisions that combine
   * many facts (retry promotion, stale-run cancellation) keep one repeatable-
   * read snapshot. The final dispatch gate passes READ COMMITTED: run-log
   * appends and output progress update a running row while it waits, and a
   * snapshot taken before the run lock went stale on each one until every
   * retry was spent. Its mutable reads all follow the admission fences and the
   * issue/run locks, budget exposure is one statement, and its ownership phase
   * re-reads the staleness facts at READ COMMITTED under the same locks. */
  function withIssueThenRunLocks<T>(
    input: { runId: string; companyId: string; recoveryLeaseOwner?: string; enforceContinuationOwnership?: boolean },
    onMissing: () => T,
    operation: (
      tx: Db,
      run: HeartbeatRun,
      publications: ActivityPublication[],
      retainedScopeRows?: RetainedBudgetScopeRows,
    ) => Promise<T>,
    isolation: "snapshot" | "read committed" = "snapshot",
  ) {
    return withRunOwnershipLocks(input, onMissing, operation, "accounting", isolation);
  }

  async function loadGateFacts(
    input: LoadGateFactsInput,
    now: Date,
    tx?: unknown,
    publications?: ActivityPublication[],
  ): Promise<LoadGateFactsResult> {
    // Semantic adapter operations pass their transaction here so the fact
    // read and the state transition share one unit of work. This helper is
    // deliberately not exposed through the module's public API.
    const dbOrTx = (tx as Db | undefined) ?? db;
    const budgetsForRead = tx ? budgetServiceInTransaction(dbOrTx, publications) : budgets;
    const treeControlForRead = tx ? issueTreeControlService(dbOrTx) : treeControlSvc;
    const issuesSvcForRead = tx ? issueService(dbOrTx) : issuesSvc;

    const agent = await dbOrTx
      .select()
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) {
      return { agentFound: false, issueId: readNonEmptyString(input.contextSnapshot.issueId) };
    }

    const retryReason =
      input.retryReasonOverride ??
      readNonEmptyString(input.contextSnapshot.retryReason) ??
      input.scheduledRetryReason ??
      null;
    const issueId = readNonEmptyString(input.contextSnapshot.issueId);
    const retryReasonKind = classifyRetryReasonKind(retryReason);

    // Facts fill in through the same rule order `decideScheduledRetryGate`
    // evaluates. A field still awaiting its own read keeps a value that
    // rule never blocks on, EXCEPT `issueFound`, which starts unresolved
    // and gets an explicit early check once the issue read lands — a
    // false default there would look exactly like "the issue is gone" the
    // moment `issueId` is set, before the read that would prove it. Once a
    // group of fields is real, this calls the gate on the facts gathered
    // so far, so a rule an earlier read already decided stops the run
    // before it pays for a later, unrelated read — a sweep of many due
    // retries must not query pause holds or dependencies for a retry a
    // budget block or a stale assignment already suppresses.
    const facts: ScheduledRetryFacts = {
      runId: input.runId,
      runAgentId: input.agentId,
      issueId,
      retryReasonKind,
      enforceIssueExecutionLock: retryReasonKind === "max_turn_continuation" || retryReasonKind === "ai_connection_wait",
      isNonAssigneeWorkspaceBusyRetry: isNonAssigneeWorkspaceBusyRetry(retryReason, input.contextSnapshot),
      budgetBlock: null,
      agentInvokable: true,
      agentInvokabilityDetails: {},
      agentInvokabilityInvalidOrgChain: false,
      heartbeatWakeOnDemandEnabled: true,
      issueFound: false,
      issueStatus: null,
      issueAssigneeAgentId: null,
      issueExecutionRunId: null,
      reviewParticipant: NO_REVIEW_PARTICIPANT,
      activePauseHold: null,
      dependenciesBlocked: null,
      dispositionRepair: null,
    };
    const isBlocked = () => !decideScheduledRetryGate(facts, now).allowed;

    const budgetBlock = await budgetsForRead.getInvocationBlock(input.companyId, input.agentId, {
      issueId,
      projectId: readNonEmptyString(input.contextSnapshot.projectId),
    });
    facts.budgetBlock = budgetBlock
      ? { reason: budgetBlock.reason, scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId }
      : null;
    if (facts.budgetBlock) return { agentFound: true, facts };

    const agentInvokability = await evaluateAgentInvokabilityFromDb(dbOrTx, agent);
    facts.agentInvokable = agentInvokability.invokable;
    facts.agentInvokabilityDetails = agentInvokability.invokable ? {} : agentInvokability.details;
    facts.agentInvokabilityInvalidOrgChain = agentInvokability.invokable
      ? false
      : agentInvokability.invalidOrgChain;
    if (!facts.agentInvokable) return { agentFound: true, facts };

    facts.heartbeatWakeOnDemandEnabled = isHeartbeatWakeOnDemandEnabled(agent);
    if (!facts.heartbeatWakeOnDemandEnabled) return { agentFound: true, facts };

    if (!issueId) return { agentFound: true, facts };

    const issueQuery = dbOrTx
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        responsibleUserId: issues.responsibleUserId,
        executionRunId: issues.executionRunId,
        checkoutRunId: issues.checkoutRunId,
        executionPolicy: issues.executionPolicy,
        executionState: issues.executionState,
        monitorNextCheckAt: issues.monitorNextCheckAt,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, input.companyId)));
    // Locking the row here, only when a caller opened a transaction for the
    // promote-or-cancel write, is what makes that write's decision hold: a
    // concurrent reassignment, pause, or status change blocks on this lock
    // instead of landing between this read and that write.
    const issue = await (tx ? issueQuery.for("update") : issueQuery).then(
      (rows) => rows[0] ?? null,
    );

    facts.issueFound = issue !== null;
    if (!facts.issueFound) return { agentFound: true, facts };

    facts.issueStatus = issue.status;
    facts.continuesNoWorkRunOnBlockedTask = retryReasonKind === "native_safe_replacement" && issue.status === "blocked"
      && await continuesNoWorkRunOnBlockedTask(dbOrTx as unknown as Db, { companyId: input.companyId, runId: input.runId });
    facts.issueAssigneeAgentId = issue.assigneeAgentId;
    facts.issueExecutionRunId = issue.executionRunId;
    facts.issueCheckoutRunId = issue.checkoutRunId;
    if (input.conversationContinuation || retryReason === "interrupted_preparation") {
      facts.pendingResponse = await connectionContinuationPendingResponse(dbOrTx as unknown as Db,
        issue, input.responsibleUserId, input.runId);
    }
    facts.reviewParticipant = await readNativeReviewParticipantFacts(dbOrTx, {
      companyId: input.companyId, issueId, agentId: input.agentId,
      contextSnapshot: input.contextSnapshot,
    }) ?? buildReviewParticipantFacts({
      isInReview: issue.status === "in_review",
      executionState: parseIssueExecutionState(issue.executionState),
    });

    // The gate checks a disposition repair's own supersession before it
    // checks ownership or status, so this read must land before the next
    // isBlocked() call — checking isBlocked() first would report the wrong
    // suppression reason for a superseded repair.
    if (retryReasonKind === "disposition_repair") {
      const expectedFingerprint = readNonEmptyString(input.contextSnapshot.dispositionRepairFingerprint);
      const sourceState = await collectDispositionRepairSourceState(dbOrTx, {
        issue,
        excludeRunId: input.runId,
        excludeWakeupRequestId: input.wakeupRequestId,
      });
      let currentFingerprint = sourceState.fingerprint;
      let validSource = true;
      if (readNonEmptyString(parseObject(input.contextSnapshot.legacyDispositionEpisode).id)) {
        // Legacy repair reserves a slot in a persisted episode. Its fingerprint
        // identifies that episode, not the older parked-summary state snapshot.
        // Still recheck every active/wait/ownership gate before promotion.
        const episode = legacyDispositionEpisode({ id: input.runId, contextSnapshot: input.contextSnapshot });
        const sourceId = readNonEmptyString(input.contextSnapshot.dispositionRepairSourceRunId)
          ?? readNonEmptyString(input.contextSnapshot.retryOfRunId);
        const source = sourceId ? await dbOrTx.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, sourceId), eq(heartbeatRuns.companyId, input.companyId),
        )).limit(1).then(rows => rows[0]) : null;
        validSource = Boolean(source && source.status === "succeeded" && source.agentId === input.agentId
          && (source.contextSnapshot?.issueId ?? source.contextSnapshot?.taskId) === issueId
          && legacyDispositionEpisode(source).id === episode.id
          && episode.attempt >= 1 && episode.attempt <= episode.maxAttempts);
        currentFingerprint = legacyDispositionFingerprint(input.companyId, issueId, input.agentId, episode.id);
      }
      facts.dispositionRepair = {
        expectedFingerprintPresent: expectedFingerprint !== null,
        fingerprintMatches: validSource && currentFingerprint === expectedFingerprint,
        hasActiveExecutionPath: sourceState.hasActiveExecutionPath,
        hasDurableWaitingPath: sourceState.hasDurableWaitingPath,
        expectedFingerprint,
        currentFingerprint,
        durablePathReason: sourceState.durablePathReason,
      };
    }
    if (isBlocked()) return { agentFound: true, facts };

    const activePauseHold = await treeControlForRead.getActivePauseHoldGate(input.companyId, issueId);
    facts.activePauseHold = activePauseHold
      ? { holdId: activePauseHold.holdId, rootIssueId: activePauseHold.rootIssueId }
      : null;
    if (isBlocked()) return { agentFound: true, facts };

    const dependencyReadiness = await issuesSvcForRead.listDependencyReadiness(input.companyId, [issueId]);
    const readiness = dependencyReadiness.get(issueId);
    // A verified stall wake runs while its stalled dependency is unresolved,
    // including after a resource wait replaced it with a scheduled retry.
    const stallAdmitted = readiness && !readiness.isDependencyReady && input.contextSnapshot.blockerStall
      ? await verifyBlockerStallWake(db, { companyId: input.companyId, issueId, contextSnapshot: input.contextSnapshot,
          requestedByActorType: input.wakeupRequestId ? await db.select({ actor: agentWakeupRequests.requestedByActorType })
            .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, input.companyId),
              eq(agentWakeupRequests.id, input.wakeupRequestId))).then(rows => rows[0]?.actor ?? null) : null })
      : false;
    const responseAdmitted = readiness && !readiness.isDependencyReady
      && input.contextSnapshot.dependencyBlockedInteraction === true
      && await isVerifiedDependencyInteractionResponse(dbOrTx, { companyId: input.companyId,
        issueId, agentId: input.agentId, context: input.contextSnapshot });
    const preparationWait = input.contextSnapshot.preparationWait;
    const preparationWaitAdmitted = Boolean(readiness && !readiness.isDependencyReady
      && input.contextSnapshot.dependencyBlockedInteraction === true
      && preparationWait && typeof preparationWait === "object" && !Array.isArray(preparationWait)
      && typeof (preparationWait as Record<string, unknown>).kind === "string");
    const monitorAdmitted = readiness && !readiness.isDependencyReady
      ? await verifyIssueMonitorWake(dbOrTx, {
          companyId: input.companyId,
          issueId,
          agentId: input.agentId,
          contextSnapshot: input.contextSnapshot,
          wakeupRequestId: input.wakeupRequestId,
        })
      : false;
    facts.dependenciesBlocked =
      readiness && !readiness.isDependencyReady && !stallAdmitted && !responseAdmitted && !preparationWaitAdmitted
        && !monitorAdmitted && !facts.continuesNoWorkRunOnBlockedTask
        ? {
            unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
            unresolvedBlockerCount: readiness.unresolvedBlockerCount,
          }
        : null;

    return { agentFound: true, facts };
  }

  async function evaluateScheduledRetryGate(input: EvaluateScheduledRetryGateInput) {
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!run) {
      throw new RunDispatchApplicationError(
        "run_not_found",
        `run-dispatch: run ${input.runId} was not found while evaluating retry eligibility`,
      );
    }
    const factsResult = await loadGateFacts(
      {
        runId: run.id,
        companyId: run.companyId,
        agentId: run.agentId,
        conversationContinuation: run.runtimeMode === "legacy" && hasConversationContinuationPolicy(run.resultJson),
        responsibleUserId: run.responsibleUserId,
        contextSnapshot: parseObject(run.contextSnapshot),
        scheduledRetryReason: run.scheduledRetryReason,
        retryReasonOverride: input.retryReasonOverride,
        wakeupRequestId: run.wakeupRequestId,
      },
      input.now,
    );
    if (!factsResult.agentFound) {
      return {
        allowed: false as const,
        reason: "Scheduled retry suppressed because the agent no longer exists",
        errorCode: "agent_not_invokable" as const,
        issueId: factsResult.issueId,
        details: { agentId: run.agentId },
      };
    }
    return decideScheduledRetryGate(factsResult.facts, input.now);
  }

  async function nextScheduledRetryAt(input: { cutoff: Date | null }): Promise<number | null> {
    const [row] = await db.select({ at: heartbeatRuns.scheduledRetryAt }).from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.status} = 'scheduled_retry'`,
        sql`jsonb_typeof(${heartbeatRuns.resultJson}->'startupCancellation') is distinct from 'object'`,
        input.cutoff ? gte(heartbeatRuns.createdAt, input.cutoff) : undefined))
      .orderBy(asc(heartbeatRuns.scheduledRetryAt)).limit(1);
    return row?.at?.getTime() ?? null;
  }

  async function listDueRetries(input: ListDueRetriesInput): Promise<DueRetryRun[]> {
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
      })
      .from(heartbeatRuns)
      .where(
        and(
          sql`${heartbeatRuns.status} = 'scheduled_retry'`,
          sql`jsonb_typeof(${heartbeatRuns.resultJson}->'startupCancellation') is distinct from 'object'`,
          lte(heartbeatRuns.scheduledRetryAt, input.now),
          input.cutoff ? gte(heartbeatRuns.createdAt, input.cutoff) : undefined,
        ),
      )
      .orderBy(
        asc(heartbeatRuns.scheduledRetryAt),
        asc(heartbeatRuns.createdAt),
        asc(heartbeatRuns.id),
      )
      .limit(input.limit);

    return rows.map((row) => ({
      runId: row.id,
      companyId: row.companyId,
    }));
  }

  async function loadStalenessFacts(
    input: LoadStalenessFactsInput,
    _now: Date,
    tx?: unknown,
    prefetchedIssue?: {
      id: string;
      companyId: string;
      projectId: string | null;
      assigneeUserId: string | null;
      responsibleUserId: string | null;
      status: string;
      assigneeAgentId: string | null;
      executionRunId: string | null;
      checkoutRunId: string | null;
      executionState: unknown;
    } | null,
  ): Promise<QueuedRunFacts> {
    const dbOrTx = (tx as Db | undefined) ?? db;
    const issueId = input.issueId;
    const context = input.contextSnapshot;

    const issue =
      prefetchedIssue !== undefined
        ? prefetchedIssue
        : await (() => {
            const issueQuery = dbOrTx
              .select({
                id: issues.id,
                companyId: issues.companyId,
                projectId: issues.projectId,
                assigneeUserId: issues.assigneeUserId,
                responsibleUserId: issues.responsibleUserId,
                status: issues.status,
                assigneeAgentId: issues.assigneeAgentId,
                executionRunId: issues.executionRunId,
                checkoutRunId: issues.checkoutRunId,
                executionState: issues.executionState,
              })
              .from(issues)
              .where(and(eq(issues.id, issueId), eq(issues.companyId, input.companyId)));
            return tx ? issueQuery.for("update") : issueQuery;
          })().then((rows) => rows[0] ?? null);

    const wakeCommentId = deriveCommentId(context);
    const isInteractionWake = allowsIssueInteractionWake(
      context,
      ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
    );
    const resumeIntent = context.resumeIntent === true || context.followUpRequested === true;
    const wakeReason = readNonEmptyString(context.wakeReason);
    const retryReason =
      readNonEmptyString(context.retryReason) ?? input.scheduledRetryReason ?? null;
    const interactionResolvedAt = readNonEmptyString(context.interactionResolvedAt);
    const hasResolvedInteractionEvidence =
      interactionResolvedAt !== null && !Number.isNaN(Date.parse(interactionResolvedAt));
    const isResolvedInteractionContinuation = isResolvedInteractionContinuationWakeContext(context);

    const continuationParkApplies = Boolean(
      issue &&
        issue.status === "in_progress" &&
        !wakeCommentId &&
        !hasResolvedInteractionEvidence &&
        (wakeReason === "issue_continuation_needed" || retryReason === "issue_continuation_needed"),
    );
    let continuationSummaryBody: string | null = null;
    let continuationParksExecutor = false;
    if (continuationParkApplies) {
      const queuedWake = parseObject(context.paperclipWake);
      const queuedContinuationSummary =
        readNonEmptyString(parseObject(context.paperclipContinuationSummary).body) ??
        readNonEmptyString(parseObject(queuedWake.continuationSummary).body);
      const currentContinuationSummary = queuedContinuationSummary
        ? null
        : await getIssueContinuationSummaryDocument(dbOrTx, issueId);
      continuationSummaryBody = queuedContinuationSummary ?? currentContinuationSummary?.body ?? null;
      continuationParksExecutor = continuationSummaryParksExecutor(continuationSummaryBody);
    }

    const recoveryActionId = readNonEmptyString(context.recoveryActionId);
    const isAuthorizedSourceScopedRecovery =
      issue && wakeReason === "source_scoped_recovery_action" && recoveryActionId
        ? await dbOrTx
            .select({ id: issueRecoveryActions.id })
            .from(issueRecoveryActions)
            .where(
              and(
                eq(issueRecoveryActions.id, recoveryActionId),
                eq(issueRecoveryActions.companyId, input.companyId),
                eq(issueRecoveryActions.sourceIssueId, issue.id),
                eq(issueRecoveryActions.ownerAgentId, input.agentId),
                inArray(issueRecoveryActions.status, ["active", "escalated"]),
              ),
            )
            .limit(1)
            .then((rows) => Boolean(rows[0]))
        : false;

    const retryReasonKind = classifyRetryReasonKind(retryReason);
    // Dependency edges can change after scheduled promotion without changing
    // the displayed status. Read them again under the queued/final issue lock.
    const replacementReadiness = issue && retryReasonKind === "native_safe_replacement"
      ? (await issueService(dbOrTx).listDependencyReadiness(input.companyId, [issueId])).get(issueId)
      : null;
    const readiness = replacementReadiness && !replacementReadiness.isDependencyReady && (
      (context.blockerStall && await verifyBlockerStallWake(dbOrTx as unknown as Db, { companyId: input.companyId, issueId,
        contextSnapshot: context, requestedByActorType: null })) ||
      await verifyIssueMonitorWake(dbOrTx, { companyId: input.companyId, issueId, agentId: input.agentId, contextSnapshot: context })
    )
      ? null : replacementReadiness;
    const continuesNoWorkRun = retryReasonKind === "native_safe_replacement" && issue?.status === "blocked"
      && await continuesNoWorkRunOnBlockedTask(dbOrTx as unknown as Db, { companyId: input.companyId, runId: input.runId });
    const [completedOnboardingHandoffWake, authorizedIssueTimerWake, nativeReviewParticipant] = await Promise.all([
      isCompletedOnboardingHandoffWake(dbOrTx, {
        companyId: input.companyId, issueId, agentId: input.agentId,
        reason: wakeReason, contextSnapshot: context,
      }),
      issue?.status === "done"
        ? isAuthorizedIssueTimerWake(dbOrTx, {
            companyId: input.companyId, issueId, agentId: input.agentId,
            reason: wakeReason, contextSnapshot: context,
          })
        : Promise.resolve(false),
      issue
        ? readNativeReviewParticipantFacts(dbOrTx, {
            companyId: input.companyId, issueId, agentId: input.agentId,
            contextSnapshot: context,
          })
        : Promise.resolve(null),
    ]);
    return {
      runId: input.runId,
      runAgentId: input.agentId,
      issueId,
      retryReasonKind,
      continuesNoWorkRunOnBlockedTask: continuesNoWorkRun,
      dependenciesBlocked: readiness && !readiness.isDependencyReady && !continuesNoWorkRun ? {
        unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
        unresolvedBlockerCount: readiness.unresolvedBlockerCount,
      } : null,
      pendingResponse: issue && (input.conversationContinuation || retryReason === "interrupted_preparation" || context.connectionIntentResolution === "existing_connection")
        ? await connectionContinuationPendingResponse(dbOrTx as unknown as Db, issue, input.responsibleUserId, input.runId)
        : null,
      issueFound: issue !== null,
      issueStatus: issue?.status ?? null,
      issueAssigneeAgentId: issue?.assigneeAgentId ?? null,
      issueExecutionRunId: issue?.executionRunId ?? null,
      issueCheckoutRunId: issue?.checkoutRunId ?? null,
      isResolvedInteractionContinuation,
      isDependencyBlockedInteractionResponse: Boolean(isResolvedInteractionContinuation && issue?.status === "blocked"
        && context.dependencyBlockedInteraction === true
        && await isVerifiedDependencyInteractionResponse(dbOrTx, { companyId: input.companyId, issueId,
          agentId: input.agentId, context })),
      isAgentBlockingQuestionAnswer: Boolean(isResolvedInteractionContinuation && issue?.status === "blocked"
        && await agentBlockingQuestionState(dbOrTx, { companyId: input.companyId, issueId,
          agentId: input.agentId, context })),
      isUnstartedTaskQuestionAnswer: Boolean(isResolvedInteractionContinuation && issue?.status === "todo" &&
        await isUnstartedTaskQuestionAnswer(dbOrTx, { companyId: input.companyId, issueId, interactionId: context.interactionId })),
      isConnectionContinuation: (isResolvedInteractionContinuation && context.interactionKind === "connection_intent")
        || context.source === "connection_tools.refreshed",
      isInteractionWake,
      isAuthorizedSourceScopedRecovery,
      isNonAssigneeWorkspaceBusyRetry: isNonAssigneeWorkspaceBusyRetry(retryReason, context),
      resumeIntent,
      wakeCommentIdPresent: Boolean(wakeCommentId),
      isCompletedOnboardingHandoffWake: completedOnboardingHandoffWake,
      isAuthorizedIssueTimerWake: authorizedIssueTimerWake,
      continuationParkApplies,
      continuationParksExecutor,
      continuationSummaryBody,
      wakeReason,
      retryReason,
      reviewParticipant: issue
        ? nativeReviewParticipant ?? buildReviewParticipantFacts({
            isInReview: issue.status === "in_review",
            executionState: issue.status === "in_review" ? parseIssueExecutionState(issue.executionState) : null,
          })
        : NO_REVIEW_PARTICIPANT,
    };
  }

  async function promoteDueRetryInTx(
    tx: Db,
    input: PromoteOrCancelDueRetryInput,
    issueId: string | null,
  ): Promise<
    | { applied: true; run: HeartbeatRun; postCommitEffects: PostCommitEffect[] }
    | { applied: false }
  > {
    await notifyExecutionRunWork(tx, { companyId: input.companyId, runId: input.runId });
    await notifyInstructionCollection(tx, { companyId: input.companyId, runId: input.runId });
    await notifyCancelledWorkspacePreservation(tx, { companyId: input.companyId, runId: input.runId });
    await notifyScheduledRetryCancellation(tx, { companyId: input.companyId, runId: input.runId });
    await notifyChatRunMilestones(tx, { companyId: input.companyId, issueId: issueId ?? undefined, runId: input.runId });
    const [row] = await tx
      .update(heartbeatRuns)
      .set({
        status: "queued",
        updatedAt: input.now,
        resultJson: sql`case when ${heartbeatRuns.resultJson}->'executionWait'->>'cause' = 'execution_owner_active'
          then ${heartbeatRuns.resultJson} - 'executionWait' else ${heartbeatRuns.resultJson} end`,
      })
      .where(
        and(
          eq(heartbeatRuns.id, input.runId),
          eq(heartbeatRuns.companyId, input.companyId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          lte(heartbeatRuns.scheduledRetryAt, input.now),
        ),
      )
      .returning();
    if (!row) return { applied: false };

    await appendHeartbeatRunEvent(tx as unknown as Db, {
      companyId: row.companyId,
      runId: row.id,
      agentId: row.agentId,
      eventType: "lifecycle",
      stream: "system",
      level: "info",
      message: "Scheduled retry became due and was promoted to the queued run pool",
      payload: {
        scheduledRetryAttempt: row.scheduledRetryAttempt,
        scheduledRetryAt: row.scheduledRetryAt ? new Date(row.scheduledRetryAt).toISOString() : null,
        scheduledRetryReason: row.scheduledRetryReason,
      },
    });

    return { applied: true as const, run: row, postCommitEffects: [queuedEffect(row)] };
  }

  async function cancelSuppressedRetryInTx(
    tx: Db,
    input: CancelSuppressedRetryInput,
  ): Promise<CancelSuppressedRetryResult> {
    // A retry a pause refused is owed one re-dispatch when that pause is released.
    const pauseHoldId = input.errorCode === ISSUE_PAUSED_ERROR_CODE ? readNonEmptyString(input.details.holdId) : null;
    if (pauseHoldId) {
      // Hold the pause against a concurrent release until this refusal commits,
      // so release either sees the refused retry or the retry sees no pause.
      // Under a released pause the retry stays parked for the next promotion.
      const [active] = await tx.select({ id: issueTreeHolds.id }).from(issueTreeHolds).where(and(
        eq(issueTreeHolds.companyId, input.companyId), eq(issueTreeHolds.id, pauseHoldId),
        eq(issueTreeHolds.status, "active"))).for("share");
      if (!active) return { applied: false };
    }
    await notifyExecutionRunWork(tx, { companyId: input.companyId, runId: input.runId });
    await notifyInstructionCollection(tx, { companyId: input.companyId, runId: input.runId });
    await notifyExternalAgentSettlement(tx, { companyId: input.companyId, runId: input.runId });
    await notifyCancelledWorkspacePreservation(tx, { companyId: input.companyId, runId: input.runId });
    await notifyScheduledRetryCancellation(tx, { companyId: input.companyId, runId: input.runId });
    await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.issueId ?? undefined });
    await notifyChatRunMilestones(tx, { companyId: input.companyId, issueId: input.issueId ?? undefined, runId: input.runId });
    const pauseSuppression = pauseHoldId ? pauseSuppressionResult({
      holdId: pauseHoldId, rootIssueId: readNonEmptyString(input.details.rootIssueId),
    }) : null;
    const [row] = await tx
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        finishedAt: input.now,
        error: input.reason,
        errorCode: input.errorCode,
        ...(pauseSuppression ? {
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify(pauseSuppression)}::jsonb`,
        } : {}),
        updatedAt: input.now,
      })
      .where(
        and(
          eq(heartbeatRuns.id, input.runId),
          eq(heartbeatRuns.companyId, input.companyId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          lte(heartbeatRuns.scheduledRetryAt, input.now),
        ),
      )
      .returning();
    if (!row) return { applied: false };

    if (row.wakeupRequestId) {
      await tx
        .update(agentWakeupRequests)
        .set({ status: "cancelled", finishedAt: input.now, error: input.reason, updatedAt: input.now })
        .where(
          and(
            eq(agentWakeupRequests.id, row.wakeupRequestId),
            eq(agentWakeupRequests.companyId, row.companyId),
          ),
        );
    }

    if (input.issueId) {
      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(issues.companyId, row.companyId),
            eq(issues.id, input.issueId),
            eq(issues.executionRunId, row.id),
          ),
        );
    }

    await appendHeartbeatRunEvent(tx as unknown as Db, {
      companyId: row.companyId,
      runId: row.id,
      agentId: row.agentId,
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: input.reason,
      payload: {
        ...input.details,
        scheduledRetryAttempt: row.scheduledRetryAttempt,
        scheduledRetryAt: row.scheduledRetryAt ? new Date(row.scheduledRetryAt).toISOString() : null,
        scheduledRetryReason: row.scheduledRetryReason,
      },
    });

    return { applied: true, run: row };
  }

  async function promoteOrCancelDueRetry(
    input: PromoteOrCancelDueRetryInput,
  ): Promise<PromoteScheduledRetryOutcome> {
    const now = input.now;

    const promoteLockedRun = async (tx: Db, run: HeartbeatRun, publications: ActivityPublication[]) => {
      if (
        run.status !== "scheduled_retry" ||
        // The locked row is also the cancellation claim. If Stop won first,
        // leave settlement to that owner rather than promote its parked run.
        run.resultJson?.startupCancellation ||
        !run.scheduledRetryAt ||
        new Date(run.scheduledRetryAt).getTime() > now.getTime()
      ) {
        return { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }
      const factsResult = await loadGateFacts(
        {
          runId: run.id,
          companyId: run.companyId,
          agentId: run.agentId,
          conversationContinuation: run.runtimeMode === "legacy" && hasConversationContinuationPolicy(run.resultJson),
          responsibleUserId: run.responsibleUserId,
          contextSnapshot: parseObject(run.contextSnapshot),
          scheduledRetryReason: run.scheduledRetryReason,
          retryReasonOverride: run.scheduledRetryReason,
          wakeupRequestId: run.wakeupRequestId,
        },
        now,
        tx,
        publications,
      );

      if (!factsResult.agentFound) {
        const cancelled = await cancelSuppressedRetryInTx(tx as unknown as Db, {
          runId: input.runId,
          companyId: input.companyId,
          now,
          reason: "Scheduled retry suppressed because the agent no longer exists",
          errorCode: "agent_not_invokable",
          issueId: factsResult.issueId,
          details: { agentId: run.agentId },
        });
        return cancelled.applied
          ? {
              outcome: {
                outcome: "gate_suppressed" as const,
                reason: "Scheduled retry suppressed because the agent no longer exists",
                errorCode: "agent_not_invokable" as const,
              },
              telemetryRun: cancelled.run,
            }
          : { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }

      const gate = decideScheduledRetryGate(factsResult.facts, now);

      // Preserve legacy transient retry behavior for runs that only carry a
      // loose task context rather than a persisted issue row: a missing
      // issue suppresses a max-turn continuation, but every other retry
      // reason proceeds to promotion anyway.
      const isLegacyMissingIssueException =
        !hasConversationContinuationPolicy(run.resultJson) &&
        !gate.allowed &&
        gate.errorCode === "issue_not_found" &&
        factsResult.facts.retryReasonKind !== "max_turn_continuation" &&
        factsResult.facts.retryReasonKind !== "native_safe_replacement";

      if (!gate.allowed && !isLegacyMissingIssueException) {
        const cancelled = await cancelSuppressedRetryInTx(tx as unknown as Db, {
          runId: input.runId,
          companyId: input.companyId,
          now,
          reason: gate.reason,
          errorCode: gate.errorCode,
          issueId: gate.issueId,
          details: gate.details,
        });
        return cancelled.applied
          ? {
              outcome: {
                outcome: "gate_suppressed" as const,
                reason: gate.reason,
                errorCode: gate.errorCode,
              },
              telemetryRun: cancelled.run,
            }
          : { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }

      const issueId = factsResult.facts.issueId;
      if (issueId && (await deferRetryForCleanupInTx(tx, run, issueId, now))) {
        return { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }
      if (await parkWorkspaceBusyRetryInTx(tx, run, now)) {
        return { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }
      if (await parkEnvironmentProviderWaitInTx(tx, run, now)) {
        return { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
      }

      const promoted = await promoteDueRetryInTx(tx as unknown as Db, {
        runId: input.runId,
        companyId: input.companyId,
        now,
      }, issueId);
      return promoted.applied
        ? {
            outcome: {
              outcome: "promoted" as const,
              postCommitEffects: promoted.postCommitEffects,
            },
            telemetryRun: null,
          }
        : { outcome: { outcome: "not_promoted" as const }, telemetryRun: null };
    };
    const transactionResult = await withIssueThenRunLocks(
      input,
      () => ({ outcome: { outcome: "not_promoted" as const }, telemetryRun: null }),
      promoteLockedRun,
    );

    // Telemetry is best-effort background work; fire it only after the
    // transaction above has committed, so a suppressed retry is never
    // published before its cancellation is durable, and never published at
    // all if the transaction rolled back.
    if (transactionResult.telemetryRun) {
      void emitAgentTaskRun(db, transactionResult.telemetryRun);
    }

    return transactionResult.outcome;
  }

  /**
   * A system retry of an unstarted user turn (a workspace wait or an
   * admission retry) still carries that user's message, but its own receipt
   * is system-owned. Find the originating user receipt through a bounded chain
   * of retries that never reached the provider, so the message can be saved
   * under the user's authority instead of being dropped with the retry.
   */
  async function unstartedUserTurnOrigin(tx: Db, run: HeartbeatRun, issueId: string) {
    let current = run;
    // Comments can coalesce into any retry in the chain while it waits.
    const chainRunIds: string[] = [], chainWakeIds: string[] = [];
    for (let hop = 0; hop < 8 && current.retryOfRunId; hop++) {
      const [parent] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId),
        eq(heartbeatRuns.id, current.retryOfRunId), eq(heartbeatRuns.status, "cancelled"),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      )).for("update");
      if (!parent?.wakeupRequestId) return null;
      const recovery = parseObject(parent.resultJson?.executionRecovery);
      const unstarted = parent.errorCode === WORKSPACE_BUSY_RETRY_REASON
        ? recovery.kind === "workspace_wait" && recovery.providerWorkStarted === false
        : isAgentDirectoryPreparationWait(parent)
        || (parent.errorCode === "execution_reconciliation_required" && await isPreDispatchExecutionWaitVerified(tx, parent));
      if (!unstarted) return null;
      const [wake] = await tx.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
        eq(agentWakeupRequests.id, parent.wakeupRequestId), eq(agentWakeupRequests.runId, parent.id),
      )).for("update");
      if (!wake) return null;
      chainRunIds.push(parent.id); chainWakeIds.push(wake.id);
      if (wake.requestedByActorType === "user")
        return ["cancelled", "skipped"].includes(wake.status) ? { run: parent, wake, chainRunIds, chainWakeIds } : null;
      current = parent;
    }
    return null;
  }

  async function deferUnstartedUserComment(tx: Db, run: HeartbeatRun, issueId: string, now: Date) {
    if (!run.wakeupRequestId || !await isPreDispatchExecutionWaitVerified(tx, run)) return null;
    const wait = parseObject(run.resultJson?.executionWait);
    const recoveryActionId = typeof wait.recoveryActionId === "string" ? wait.recoveryActionId : null;
    const [preservation] = await tx.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
      eq(issueRecoveryActions.id, textAsUuid(sql`${recoveryActionId}::text`)),
    )).for("update");
    const sourceRunId = typeof preservation?.evidence.runId === "string" ? preservation.evidence.runId : null;
    const [source] = preservation ? await tx.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.runtimeMode, "native"), inArray(heartbeatRuns.status, ["cancelled", "failed"]),
      eq(heartbeatRuns.id, textAsUuid(sql`${sourceRunId}::text`)),
    )) : [];
    // A user-stopped run can settle as failed when its unreachable runner's
    // transport fails closed. Only that recorded Stop makes a failed source eligible.
    if (!preservation || !source || (source.status === "failed" && !recordedUserStop(source))) return null;
    const baseline = readNativeWorkspaceSyncReference(source.runnerProfileJson?.nativeWorkspaceSync);
    // Copyback from a native baseline replays the saved turn. Without one, only
    // a message sent after the Stop is saved; admission still applies all gates.
    const copybackReplay = hasRequiredWorkspaceRecovery(source.resultJson) && !!baseline && baseline.state !== "finalized" &&
      preservation.fingerprint === `native-workspace:${source.id}`;
    const runContext = parseObject(run.contextSnapshot), commentId = deriveCommentId(runContext);
    const commentIds = queuedCommentIdsFromRunContext(runContext);
    if (!commentId || !commentIds.includes(commentId)) return null;
    const [ownWake] = await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.runId, run.id),
      inArray(agentWakeupRequests.status, ["queued", "claimed"]),
    )).for("update");
    if (!ownWake) return null;
    const origin = ownWake.requestedByActorType === "system" ? await unstartedUserTurnOrigin(tx, run, issueId) : null;
    if (ownWake.requestedByActorType !== "user" && !origin) return null;
    const wake = origin?.wake ?? ownWake;
    const receiptRunId = origin?.run.id ?? run.id;
    const runIds = [run.id, ...(origin?.chainRunIds ?? [])];
    // A retry's context names the retry reason. Save the user's original wake
    // context together with every message the retry carried.
    const context = origin ? withQueuedCommentIdsInRunContext(parseObject(origin.run.contextSnapshot), commentIds) : runContext;
    if (!isUserCommentContinuationReason(readNonEmptyString(context.wakeReason))) return null;
    const payload = parseObject(wake.payload);
    const originalCommentId = readNonEmptyString(payload.commentId);
    if (!wake.requestedByActorId || payload.issueId !== issueId ||
        !originalCommentId || !commentIds.includes(originalCommentId)) return null;
    const comments = await tx.select().from(issueComments).where(and(
      eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId),
      inArray(issueComments.id, commentIds), eq(issueComments.authorType, "user"),
      sql`${issueComments.deletedAt} is null`, sql`${issueComments.createdByRunId} is null`,
    ));
    if (comments.length !== commentIds.length || comments.some(comment =>
      !comment.body.trim() || !comment.authorUserId) ||
      comments.find(comment => comment.id === originalCommentId)?.authorUserId !== wake.requestedByActorId) return null;
    const latest = comments.find(comment => comment.id === commentId);
    const stoppedAt = userStopBoundaryAt(source);
    if (!copybackReplay && (!stoppedAt || !latest || latest.createdAt <= stoppedAt)) return null;
    const sourceIds = runContext.queuedCommentSourceWakeIds;
    if (sourceIds !== undefined && (!Array.isArray(sourceIds) || sourceIds.some(id => typeof id !== "string" || !isUuidLike(id)))) return null;
    const sourceWakeIds = Array.isArray(sourceIds) ? [...new Set(sourceIds as string[])] : [];
    const adopted = sourceWakeIds.length ? await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      inArray(agentWakeupRequests.runId, runIds), eq(agentWakeupRequests.status, "coalesced"),
      inArray(agentWakeupRequests.id, sourceWakeIds),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
    )).for("update") : [];
    if (adopted.length !== sourceWakeIds.length) return null;
    const mergeTargets = [...new Set([wake.id, ownWake.id, ...(origin?.chainWakeIds ?? []), ...adopted.map(receipt => receipt.id)])];
    const coalesced = await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.status, "coalesced"), eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
      or(and(inArray(agentWakeupRequests.runId, runIds), eq(agentWakeupRequests.reason, "issue_execution_same_name")),
        and(or(isNull(agentWakeupRequests.runId), inArray(agentWakeupRequests.runId, runIds)),
          inArray(sql<string>`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId'`, mergeTargets))),
    )).for("update");
    const authors = new Map(comments.map(comment => [comment.id, comment.authorUserId]));
    const recordedCommentIds = new Set([wake, ...adopted, ...coalesced].flatMap(receipt => {
      const recordedPayload = parseObject(receipt.payload), actorId = readNonEmptyString(receipt.requestedByActorId);
      const recordedCommentId = readNonEmptyString(recordedPayload.commentId);
      return receipt.requestedByActorType === "user" && recordedPayload.issueId === issueId && actorId &&
        recordedCommentId && authors.get(recordedCommentId) === actorId ? [recordedCommentId] : [];
    }));
    if (commentIds.some(id => !recordedCommentIds.has(id))) return null;
    await notifyDeferredExecutionWork(tx, { companyId: run.companyId, requestId: wake.id });
    const [deferred] = await tx.update(agentWakeupRequests).set({
      status: "deferred_issue_execution", runId: null, claimedAt: null, finishedAt: null, error: null,
      payload: withQueuedCommentIdsInWakePayload({ ...payload, _paperclipWakeContext: context,
        executionWait: { ...parseObject(run.resultJson?.executionWait), reason: "execution_recovery",
          message: "Waiting for execution recovery. Your message is saved." } }, commentIds), updatedAt: now,
    }).where(and(eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.agentId, run.agentId), eq(agentWakeupRequests.runId, receiptRunId),
      inArray(agentWakeupRequests.status, origin ? ["cancelled", "skipped"] : ["queued", "claimed"])))
      .returning({ id: agentWakeupRequests.id });
    return deferred?.id ?? null;
  }

  async function cancelStaleRunInTx(
    tx: Db,
    run: HeartbeatRun,
    issueId: string,
    decision: Extract<ReturnType<typeof decideQueuedRunStaleness>, { stale: true }>,
    expectedStatus: "queued" | "running",
    now: Date,
    providerDispatchNotStarted = false,
  ): Promise<CancelStaleQueuedRunOutcome> {
      await notifyExecutionRunWork(tx, { companyId: run.companyId, agentId: run.agentId, runId: run.id });
      await notifyInstructionCollection(tx, { companyId: run.companyId, runId: run.id });
      await notifyExternalAgentSettlement(tx, { companyId: run.companyId, runId: run.id });
      await notifyCancelledWorkspacePreservation(tx, { companyId: run.companyId, runId: run.id });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, run.companyId);
      await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: run.companyId, issueId });
      await notifyChatRunMilestones(tx, { companyId: run.companyId, issueId });
      const [row] = await tx
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          finishedAt: now,
          error: decision.reason,
          errorCode: decision.errorCode,
          resultJson: {
            ...parseObject(run.resultJson),
            stopReason: decision.errorCode,
            ...(providerDispatchNotStarted && decision.errorCode === "issue_waiting_for_response"
              ? { preDispatchResponseWait: { version: 1, providerWorkStarted: false } }
              : {}),
            ...(decision.errorCode === "execution_reconciliation_required"
              ? { executionWait: decision.details }
              : {}),
            effectiveTimeoutSec: 0,
            timeoutConfigured: false,
            timeoutSource: "stale_queued_run_gate",
            timeoutFired: false,
          },
          updatedAt: now,
        })
        .where(
          and(
            eq(heartbeatRuns.id, run.id),
            eq(heartbeatRuns.companyId, run.companyId),
            eq(heartbeatRuns.status, expectedStatus),
          ),
        )
        .returning();
      // A concurrent claimant or canceller already moved the run off
      // `expectedStatus`: the caller's staleness decision lost the race, so
      // this write must not overwrite whatever status won it.
      if (!row) return { outcome: "lost_race" };

      const deferredWakeRequestId = expectedStatus === "queued" && decision.errorCode === "execution_reconciliation_required"
        ? await deferUnstartedUserComment(tx, row, issueId, now) : null;
      if (!deferredWakeRequestId && expectedStatus === "queued" && decision.errorCode === "execution_reconciliation_required")
        await saveRefusedPersonMessages(tx, row, issueId, now);
      // A retry's system receipt still settles when its user's message was
      // saved on the originating user receipt.
      if (row.wakeupRequestId && deferredWakeRequestId !== row.wakeupRequestId) {
        await tx
          .update(agentWakeupRequests)
          .set({ status: "skipped", finishedAt: now, error: decision.reason, updatedAt: now })
          .where(
            and(
              eq(agentWakeupRequests.id, row.wakeupRequestId),
              eq(agentWakeupRequests.companyId, row.companyId),
              eq(agentWakeupRequests.agentId, row.agentId),
              eq(agentWakeupRequests.runId, row.id),
              inArray(agentWakeupRequests.status, ["queued", "claimed"]),
            ),
          );
      }

      const context = parseObject(row.contextSnapshot);
      if (decision.errorCode === "issue_waiting_for_response" && context.connectionIntentResolution === "existing_connection"
        && context.source === "connection_intent.resolved" && context.interactionKind === "connection_intent"
        && typeof context.interactionId === "string") {
        // The partial wake-key uniqueness fence permits another delivery after
        // this skipped receipt. Rearm atomically so restored access or a later
        // answer can resume the untouched request after a restart.
        await tx.update(connectionIntentDeliveries).set({ deliveredAt: null, nextAttemptAt: now }).where(and(
          eq(connectionIntentDeliveries.companyId, row.companyId),
          eq(connectionIntentDeliveries.interactionId, context.interactionId),
        ));
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
      }

      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(issues.companyId, row.companyId),
            eq(issues.id, issueId),
            eq(issues.executionRunId, row.id),
          ),
        );
      if (decision.errorCode === "issue_assignee_changed") {
        await notifyDeferredWakesForIssue(tx, { companyId: row.companyId, issueId });
      }

      await appendHeartbeatRunEvent(tx as unknown as Db, {
        companyId: row.companyId,
        runId: row.id,
        agentId: row.agentId,
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: decision.reason,
        payload: decision.details,
      });

      return {
        outcome: "cancelled",
        reason: decision.reason,
        errorCode: decision.errorCode,
        postCommitEffects: [statusEffect(row, expectedStatus)],
      };
  }

  type StalenessIssueRow = {
    id: string;
    companyId: string;
    projectId: string | null;
    assigneeUserId: string | null;
    responsibleUserId: string | null;
    status: string;
    assigneeAgentId: string | null;
    executionRunId: string | null;
    checkoutRunId: string | null;
    executionState: unknown;
  };

  async function decideCurrentRunStaleness(
    tx: Db,
    run: HeartbeatRun,
    now: Date,
    publications?: ActivityPublication[],
    prefetchedIssue?: StalenessIssueRow | null,
  ) {
    const contextSnapshot = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(contextSnapshot.issueId);
    if (!issueId) return { issueId: null, facts: null, executionBlocker: null, decision: { stale: false as const } };
    if (typeof contextSnapshot.workspaceReconstructionActionId === "string") {
      try {
        await validateReconstructedWorkspaceDispatch(tx, run);
        const current = await loadGateFacts({ runId: run.id, companyId: run.companyId, agentId: run.agentId,
          responsibleUserId: run.responsibleUserId, conversationContinuation: true, contextSnapshot,
          scheduledRetryReason: run.scheduledRetryReason, retryReasonOverride: "native_safe_replacement", wakeupRequestId: run.wakeupRequestId,
        }, now, tx, publications);
        if (!current.agentFound || !decideScheduledRetryGate(current.facts, now).allowed) throw new Error("reconstruction_execution_not_eligible");
      }
      catch {
        return { issueId, facts: null, executionBlocker: null, decision: { stale: true as const,
          errorCode: "execution_reconciliation_required" as const,
          reason: "Workspace reconstruction changed before execution. Inspect the saved sources and current task before continuing.",
          details: { issueId, recoveryActionId: contextSnapshot.workspaceReconstructionActionId },
        } };
      }
    }
    const [recovery, facts] = await Promise.all([
      getExecutionBlocker(tx, run.companyId, issueId, {
        conversationResetCommentId: deriveCommentId(contextSnapshot),
        resumingNativeRunId: run.runtimeMode === "native" ? run.id : null,
      }),
      loadStalenessFacts(
        {
          runId: run.id,
          companyId: run.companyId,
          agentId: run.agentId,
          responsibleUserId: run.responsibleUserId,
          conversationContinuation: run.runtimeMode === "legacy" && hasConversationContinuationPolicy(run.resultJson),
          issueId,
          contextSnapshot,
          scheduledRetryReason: run.scheduledRetryReason,
        },
        now,
        tx,
        prefetchedIssue,
      ),
    ]);
    if (recovery) return { issueId, facts: null, executionBlocker: recovery, decision: { stale: true as const,
      errorCode: "execution_reconciliation_required" as const, reason: recovery.nextAction,
      details: { issueId, recoveryActionId: recovery.recoveryActionId },
    } };
    return { issueId, facts, executionBlocker: null, decision: decideQueuedRunStaleness(facts, now) };
  }

  /**
   * Keep the existing attempt durable while the previous execution releases
   * ownership. Only an unstarted legacy conversation retry can wait here;
   * reconciliation of uncertain actions and native execution retain their gates.
   * Both callers hold the issue and run locks, in that order.
   */
  async function deferRetryForCleanupInTx(
    tx: Db,
    run: HeartbeatRun,
    issueId: string,
    now: Date,
    observedBlocker?: Awaited<ReturnType<typeof getExecutionBlocker>>,
  ) {
    if (
      run.runtimeMode !== "legacy" || !run.retryOfRunId || run.startedAt ||
      run.processPid || run.processGroupId ||
      !hasConversationContinuationPolicy(run.resultJson) ||
      !["scheduled_retry", "queued"].includes(run.status)
    ) return null;
    // Use the dispatch gate's observation when supplied. A second read could
    // see cleanup finish and accidentally cancel the retry for the old hold.
    const blocker = observedBlocker === undefined
      ? await getExecutionBlocker(tx, run.companyId, issueId)
      : observedBlocker;
    if (blocker?.cause !== "execution_owner_active") return null;

    const previousWait = parseObject(run.resultJson?.executionWait);
    const scheduledRetryAt = new Date(now.getTime() + 30_000);
    const executionWait = { issueId, runId: blocker.runId, cause: blocker.cause };
    await notifyScheduledRetryCancellation(tx, { companyId: run.companyId, runId: run.id });
    if (run.status === "queued") await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: run.companyId, issueId });
    const [waiting] = await tx.update(heartbeatRuns)
      .set({
        status: "scheduled_retry",
        scheduledRetryAt,
        updatedAt: now,
        contextSnapshot: { ...parseObject(run.contextSnapshot), scheduledRetryAt: scheduledRetryAt.toISOString() },
        resultJson: { ...parseObject(run.resultJson), executionWait },
      })
      .where(and(
        eq(heartbeatRuns.id, run.id),
        eq(heartbeatRuns.companyId, run.companyId),
        eq(heartbeatRuns.status, run.status),
      ))
      .returning();
    if (!waiting) return null;
    // Repeated sweeps retain one wait diagnostic, not a new attempt or event.
    if (previousWait.cause !== blocker.cause || previousWait.runId !== blocker.runId) {
      await appendHeartbeatRunEvent(tx, {
        companyId: run.companyId,
        runId: run.id,
        agentId: run.agentId,
        eventType: "lifecycle",
        stream: "system",
        level: "info",
        message: "Scheduled retry is waiting for execution cleanup; the same attempt will continue after ownership is released",
        payload: { ...executionWait, scheduledRetryAttempt: run.scheduledRetryAttempt },
      });
    }
    return { outcome: "deferred" as const, postCommitEffects: [statusEffect(waiting, run.status)] };
  }

  async function settleOlderRunHold(tx: Db, run: HeartbeatRun, issueId: string,
    blocker: NonNullable<Awaited<ReturnType<typeof getExecutionBlocker>>>, now: Date) {
    if (!blocker.recoveryActionId || !blocker.runId || blocker.runId === run.id) return;
    const [issue] = await tx.select({ conversationAgentId: issues.conversationAgentId }).from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)));
    if (!issue || issue.conversationAgentId) return;
    const fresh = await continueFreshInTransaction(tx, { companyId: run.companyId, runId: blocker.runId,
      trigger: "continuation_wake", delivery: "record", now });
    if (fresh.kind === "exact_recovery_pending")
      await recordFreshContinuationCheck(tx, { companyId: run.companyId, actionId: blocker.recoveryActionId }, fresh, now);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionDisposition);
  }

  async function cancelStaleQueuedRun(
    input: CancelStaleQueuedRunInput,
  ): Promise<CancelStaleQueuedRunOutcome> {
    if (input.expectedStatus === "queued") {
      const hintedIssueId =
        input.issueId ??
        (await db
          .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
          .limit(1)
          .then((rows) => {
            const row = rows[0];
            if (!row) {
              throw new RunDispatchApplicationError(
                "run_not_found",
                `run-dispatch: run ${input.runId} disappeared during stale-run validation`,
              );
            }
            return readNonEmptyString(parseObject(row.contextSnapshot).issueId);
          }));
      if (hintedIssueId) {
        const fastPathOutcome = await db.transaction(
          async (rawTx) => {
            const tx = rawTx as unknown as Db;
            const [lockedIssueRows, lockedRunRows] = await Promise.all([
              tx
                .select({
                  id: issues.id,
                  companyId: issues.companyId,
                  projectId: issues.projectId,
                  assigneeUserId: issues.assigneeUserId,
                  responsibleUserId: issues.responsibleUserId,
                  status: issues.status,
                  assigneeAgentId: issues.assigneeAgentId,
                  executionRunId: issues.executionRunId,
                  checkoutRunId: issues.checkoutRunId,
                  executionState: issues.executionState,
                })
                .from(issues)
                .where(and(eq(issues.id, hintedIssueId), eq(issues.companyId, input.companyId)))
                .for("update"),
              tx
                .select()
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
                .for("update"),
            ]);
            const lockedRun = lockedRunRows[0] ?? null;
            if (!lockedRun) return { kind: "missing" as const };
            if (lockedRun.status !== "queued") return { kind: "lost_race" as const };
            const precheckContext = parseObject(lockedRun.contextSnapshot);
            const lockedIssueId = readNonEmptyString(precheckContext.issueId);
            if (!lockedIssueId) return { kind: "not_stale" as const };
            if (
              lockedIssueId !== hintedIssueId ||
              typeof precheckContext.workspaceReconstructionActionId === "string"
            ) {
              return { kind: "fallback" as const };
            }
            const { facts, decision } = await decideCurrentRunStaleness(
              tx,
              lockedRun,
              input.now,
              undefined,
              lockedIssueRows[0] ?? null,
            );
            if (decision.stale || !facts) return { kind: "fallback" as const };
            const existingProfile = parseObject(lockedRun.runnerProfileJson);
            const nextNonAssigneeCommentWake = facts.issueAssigneeAgentId !== lockedRun.agentId;
            if (facts.isInteractionWake && existingProfile.aiConnectionNonAssigneeCommentWake !== nextNonAssigneeCommentWake) {
              return { kind: "fallback" as const };
            }
            return { kind: "not_stale" as const };
          },
          { isolationLevel: "read committed" },
        );
        if (fastPathOutcome.kind === "missing") {
          throw new RunDispatchApplicationError(
            "run_not_found",
            `run-dispatch: run ${input.runId} disappeared during stale-run validation`,
          );
        }
        if (fastPathOutcome.kind === "lost_race") return { outcome: "lost_race" as const };
        if (fastPathOutcome.kind === "not_stale") return { outcome: "not_stale" as const };
      }
    }

    const cancelLockedRun = async (tx: Db, run: HeartbeatRun, publications: ActivityPublication[]) => {
      if (run.status !== input.expectedStatus) return { outcome: "lost_race" as const };
      const { issueId, facts, decision, executionBlocker } = await decideCurrentRunStaleness(tx, run, input.now, publications);
      if (!decision.stale || !issueId) {
        if (input.expectedStatus === "queued" && facts?.isInteractionWake) {
          const existingProfile = parseObject(run.runnerProfileJson);
          const nextNonAssigneeCommentWake = facts.issueAssigneeAgentId !== run.agentId;
          if (existingProfile.aiConnectionNonAssigneeCommentWake !== nextNonAssigneeCommentWake) {
            await tx.update(heartbeatRuns).set({
              runnerProfileJson: {
                ...existingProfile,
                aiConnectionNonAssigneeCommentWake: nextNonAssigneeCommentWake,
              },
            }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
          }
        }
        return { outcome: "not_stale" as const };
      }
      if (input.expectedStatus === "queued" && decision.errorCode === "execution_reconciliation_required") {
        const deferred = await deferRetryForCleanupInTx(tx, run, issueId, input.now, executionBlocker);
        if (deferred) return deferred;
      }
      const cancelled = await cancelStaleRunInTx(tx, run, issueId, decision, input.expectedStatus, input.now);
      if (cancelled.outcome === "cancelled" && executionBlocker) await settleOlderRunHold(tx, run, issueId, executionBlocker, input.now);
      return cancelled;
    };

    return withIssueThenRunLocks(
      input,
      () => {
        throw new RunDispatchApplicationError(
          "run_not_found",
          `run-dispatch: run ${input.runId} disappeared during stale-run validation`,
        );
      },
      cancelLockedRun,
    );
  }

  async function dispatchResolvedInteractionIfCurrent<T>(
    input: DispatchResolvedInteractionInput<T>,
  ): Promise<DispatchResolvedInteractionOutcome<T>> {
    const dispatchLockedRun = async (
      tx: Db,
      run: HeartbeatRun,
      publications: ActivityPublication[],
      retainedScopeRows?: RetainedBudgetScopeRows,
    ) => {
      const stopRecovery = await readClaimedNativeStopRecovery(tx, run, input.recoveryLeaseOwner);
      if (run.status !== input.expectedStatus || ((run.resultJson?.cancellation || run.resultJson?.startupCancellation) && !stopRecovery)) {
        return { dispatched: false as const, cancellation: { outcome: "lost_race" as const } };
      }
      if (!stopRecovery && input.enforceContinuationOwnership !== false) {
        const { issueId, facts, decision: initialDecision } = await decideCurrentRunStaleness(
          tx,
          run,
          input.now,
          publications,
        );
        const decision =
          !initialDecision.stale && issueId && facts?.issueExecutionRunId !== run.id
            ? {
                stale: true as const,
                errorCode: "issue_execution_lock_changed" as const,
                reason:
                  "Cancelled because continuation no longer owns the issue execution lock before adapter dispatch",
                details: {
                  issueId,
                  expectedExecutionRunId: run.id,
                  currentExecutionRunId: facts?.issueExecutionRunId ?? null,
                },
              }
            : initialDecision;

        if (decision.stale && issueId) {
          const cancellation = await cancelStaleRunInTx(
            tx,
            run,
            issueId,
            decision,
            input.expectedStatus,
            input.now,
            true, // This locked gate has not handed off to the provider callback.
          );
          return { dispatched: false as const, cancellation };
        }
      }

      const admissionBlockReason = await recheckRunBudgetReservationInTransaction(
        tx, publications, run, input.reservationId, input.recoveryLeaseOwner, retainedScopeRows,
      );
      // Commit budget-owned hold/enforcement changes before the caller handles
      // denial. Throwing here would roll back the very stop intent we found.
      if (admissionBlockReason) return { dispatched: false as const, admissionBlockReason };

      const priorDispatch = parseObject(parseObject(run.usageJson).budgetDispatch);
      const recoveryLeaseOwner = input.recoveryLeaseOwner ?? null;
      if (priorDispatch.reservationId === input.reservationId && (priorDispatch.recoveryLeaseOwner ?? null) === recoveryLeaseOwner)
        return { dispatched: false as const, admissionBlockReason: "Provider dispatch already admitted this reservation generation" };
      // The committed claim is the dispatch linearization point. A concurrent
      // charge wins before it, or targets already-admitted work afterwards.
      // Preserve usage/cancellation evidence and fence duplicate handoffs even
      // for zero-valued holds. A newly proven native recovery owner has its own
      // generation; its ordinary stopped-execution checks remain upstream.
      const claim = { reservationId: input.reservationId, recoveryLeaseOwner, admittedAt: new Date().toISOString() };
      await tx.update(heartbeatRuns).set({
        usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({ budgetDispatch: claim })}::jsonb`,
      }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
      return { dispatched: true as const, claim, agentId: run.agentId };
    };

    // Single-transaction fast-path when continuation ownership was already enforced
    // upstream and no recovery lease owner is involved: acquire shared budget fences
    // + agent/run/reservation locks + hard-stop policies in one pipelined wave in
    // strict lock order (`companies -> projects -> agents -> heartbeat_runs -> budget_reservations`),
    // persist both `admittedAt` and `handedOffAt` in one UPDATE when read-only budget
    // recheck passes, commit, and invoke `input.dispatch` after commit so downstream
    // `native.coordinator.claim` never contends on an uncommitted `heartbeat_runs` lock.
    // Any scope mismatch or budget block falls back cleanly to the accountingDb path
    // so mutating budget enforcement commits durably.
    const fastHint =
      input.enforceContinuationOwnership === false && !input.recoveryLeaseOwner
        ? peekBudgetReservationScopeHint(input.companyId, input.runId)
        : null;
    if (fastHint) {
      if (
        typeof db.execute === "function" &&
        typeof (db as { $client?: unknown }).$client === "function"
      ) {
        const nowIso = new Date().toISOString();
        const cteRows = (await db.execute(sql`
          WITH locked_company AS (
            SELECT ${companies.id} AS id
            FROM ${companies}
            WHERE ${companies.id} = ${input.companyId}
              AND ${companies.status} = 'active'
              AND ${companies.pausedAt} IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM ${budgetPolicies}
                WHERE ${budgetPolicies.companyId} = ${input.companyId}
                  AND ${budgetPolicies.isActive} = true
                  AND ${budgetPolicies.hardStopEnabled} = true
                  AND ${budgetPolicies.metric} = 'billed_cents'
                  AND ${budgetPolicies.amount} > 0
              )
            FOR SHARE
          ),
          locked_project AS (
            ${fastHint.projectId
              ? sql`SELECT ${projects.id} AS id
                    FROM ${projects}
                    WHERE ${projects.id} = ${fastHint.projectId}
                      AND ${projects.companyId} = ${input.companyId}
                      AND ${projects.pausedAt} IS NULL
                      AND EXISTS (SELECT 1 FROM locked_company)
                    FOR SHARE`
              : sql`SELECT 1 AS id WHERE EXISTS (SELECT 1 FROM locked_company)`}
          ),
          locked_agent AS (
            SELECT ${agents.id} AS id
            FROM ${agents}
            WHERE ${agents.id} = ${fastHint.agentId}
              AND ${agents.companyId} = ${input.companyId}
              AND ${agents.lifecycleState} = 'ready'
              AND ${agents.status} NOT IN ('paused', 'terminated', 'pending_approval')
              AND EXISTS (SELECT 1 FROM locked_project)
            FOR SHARE
          ),
          locked_run AS (
            SELECT ${heartbeatRuns.id} AS id
            FROM ${heartbeatRuns}
            WHERE ${heartbeatRuns.id} = ${input.runId}
              AND ${heartbeatRuns.companyId} = ${input.companyId}
              AND ${heartbeatRuns.agentId} = ${fastHint.agentId}
              AND ${heartbeatRuns.status} = ${input.expectedStatus}
              AND ${heartbeatRuns.costAccountedAt} IS NULL
              AND coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) -> 'cancellation' IS NULL
              AND coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) -> 'startupCancellation' IS NULL
              AND NOT (
                coalesce(${heartbeatRuns.usageJson} -> 'budgetDispatch' ->> 'reservationId', '') = ${input.reservationId}
                AND (${heartbeatRuns.usageJson} -> 'budgetDispatch' -> 'recoveryLeaseOwner' IS NULL
                  OR jsonb_typeof(${heartbeatRuns.usageJson} -> 'budgetDispatch' -> 'recoveryLeaseOwner') = 'null')
              )
              AND EXISTS (SELECT 1 FROM locked_agent)
            FOR UPDATE
          ),
          locked_reservation AS (
            SELECT ${budgetReservations.id} AS id
            FROM ${budgetReservations}
            WHERE ${budgetReservations.companyId} = ${input.companyId}
              AND ${budgetReservations.runId} = ${input.runId}
              AND ${budgetReservations.id} = ${input.reservationId}
              AND ${budgetReservations.agentId} = ${fastHint.agentId}
              AND ${budgetReservations.state} = 'held'
              AND ${fastHint.projectId
                ? sql`${budgetReservations.projectId} = ${fastHint.projectId}`
                : sql`${budgetReservations.projectId} IS NULL`}
              AND EXISTS (SELECT 1 FROM locked_run)
            FOR UPDATE
          )
          UPDATE ${heartbeatRuns}
          SET usage_json = coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({
            budgetDispatch: {
              reservationId: input.reservationId,
              recoveryLeaseOwner: null,
              admittedAt: nowIso,
              handedOffAt: nowIso,
            },
          })}::jsonb
          FROM locked_run, locked_reservation
          WHERE ${heartbeatRuns.id} = locked_run.id
            AND ${heartbeatRuns.companyId} = ${input.companyId}
          RETURNING ${heartbeatRuns.id} AS id
        `)) as unknown as Array<{ id: string }>;
        if (Array.isArray(cteRows) && cteRows.length === 1) {
          let resultPromise: Promise<T>;
          try {
            resultPromise = Promise.resolve(input.dispatch(() => {}));
          } catch (error) {
            resultPromise = Promise.reject(error);
          }
          void resultPromise.catch(() => {});
          return { dispatched: true as const, resultPromise };
        }
      }
      const singleTxOutcome = await db.transaction(
        async (rawTx): Promise<
          | { kind: "admitted" }
          | { kind: "fallback" }
          | { kind: "done"; outcome: DispatchResolvedInteractionOutcome<T> }
        > => {
          const tx = rawTx as unknown as Db;
          const [companyRows, projectRows, agentRows, runRows, reservationRows, preloadedPolicies] =
            await Promise.all([
              tx
                .select({ id: companies.id, status: companies.status })
                .from(companies)
                .where(eq(companies.id, input.companyId))
                .for("share"),
              fastHint.projectId
                ? tx
                    .select({ id: projects.id, pausedAt: projects.pausedAt })
                    .from(projects)
                    .where(and(eq(projects.id, fastHint.projectId), eq(projects.companyId, input.companyId)))
                    .for("share")
                : Promise.resolve(null),
              tx
                .select({
                  id: agents.id,
                  status: agents.status,
                  lifecycleState: agents.lifecycleState,
                })
                .from(agents)
                .where(and(eq(agents.id, fastHint.agentId), eq(agents.companyId, input.companyId)))
                .for("share"),
              tx
                .select()
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
                .for("update"),
              tx
                .select()
                .from(budgetReservations)
                .where(
                  and(
                    eq(budgetReservations.companyId, input.companyId),
                    eq(budgetReservations.runId, input.runId),
                    eq(budgetReservations.id, input.reservationId),
                    eq(budgetReservations.state, "held"),
                  ),
                )
                .for("update"),
              loadActiveHardStopBudgetPoliciesForReservation(tx, {
                companyId: input.companyId,
                agentId: fastHint.agentId,
                runId: input.runId,
                reservationId: input.reservationId,
              }),
            ]);
          const run = runRows[0] ?? null;
          if (!run) {
            throw new RunDispatchApplicationError(
              "run_not_found",
              `run-dispatch: run ${input.runId} disappeared before resolved-interaction dispatch`,
            );
          }
          if (run.agentId !== fastHint.agentId) return { kind: "fallback" };
          if (
            run.status !== input.expectedStatus ||
            run.costAccountedAt ||
            Boolean(run.resultJson?.cancellation || run.resultJson?.startupCancellation)
          ) {
            return {
              kind: "done",
              outcome: { dispatched: false as const, cancellation: { outcome: "lost_race" as const } },
            };
          }
          const priorDispatch = parseObject(parseObject(run.usageJson).budgetDispatch);
          if (
            priorDispatch.reservationId === input.reservationId &&
            (priorDispatch.recoveryLeaseOwner ?? null) === null
          ) {
            return {
              kind: "done",
              outcome: {
                dispatched: false as const,
                admissionBlockReason: "Provider dispatch already admitted this reservation generation",
              },
            };
          }
          const company = companyRows[0] ?? null;
          const project = projectRows?.[0] ?? null;
          const agent = agentRows[0] ?? null;
          const reservation = reservationRows[0] ?? null;
          if (
            !company ||
            company.status !== "active" ||
            !reservation ||
            reservation.agentId !== run.agentId ||
            (reservation.projectId ?? null) !== (fastHint.projectId ?? null) ||
            (fastHint.projectId && (!project || project.pausedAt)) ||
            !agent ||
            agent.lifecycleState !== "ready" ||
            ["paused", "terminated", "pending_approval"].includes(agent.status)
          ) {
            return { kind: "fallback" };
          }
          const budgetBlock = await recheckAdmittedRunBudgetReadOnly(tx, {
            companyId: run.companyId,
            agentId: run.agentId,
            runId: run.id,
            projectId: reservation.projectId,
            reservationId: input.reservationId,
            reservationAmountCents: reservation.amountCents ?? undefined,
            preloadedPolicies,
            admittedRecovery: false,
          });
          if (budgetBlock) return { kind: "fallback" };
          const nowIso = new Date().toISOString();
          await tx
            .update(heartbeatRuns)
            .set({
              usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({
                budgetDispatch: {
                  reservationId: input.reservationId,
                  recoveryLeaseOwner: null,
                  admittedAt: nowIso,
                  handedOffAt: nowIso,
                },
              })}::jsonb`,
            })
            .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
          return { kind: "admitted" };
        },
      );
      if (singleTxOutcome.kind === "done") return singleTxOutcome.outcome;
      if (singleTxOutcome.kind === "admitted") {
        let resultPromise: Promise<T>;
        try {
          resultPromise = Promise.resolve(input.dispatch(() => {}));
        } catch (error) {
          resultPromise = Promise.reject(error);
        }
        void resultPromise.catch(() => {});
        return { dispatched: true as const, resultPromise };
      }
    }

    const admission = await withIssueThenRunLocks(
      input,
      () => {
        throw new RunDispatchApplicationError(
          "run_not_found",
          `run-dispatch: run ${input.runId} disappeared before resolved-interaction dispatch`,
        );
      },
      dispatchLockedRun,
      "read committed",
    );
    if (!admission.dispatched) return admission;
    // Accounting has committed. Close the separate issue/run ownership race
    // under short row locks, without reacquiring company accounting or awaiting
    // provider work. Mutating budget evaluation never runs in this second phase.
    return withRunOwnershipLocks<DispatchResolvedInteractionOutcome<T>>(input, () => ({ dispatched: false as const,
      cancellation: { outcome: "lost_race" as const } }), async (tx, run) => {
      const claim = parseObject(parseObject(run.usageJson).budgetDispatch);
      const stopRecovery = await readClaimedNativeStopRecovery(tx, run, input.recoveryLeaseOwner);
      if (run.status !== input.expectedStatus || run.costAccountedAt || ((run.resultJson?.cancellation || run.resultJson?.startupCancellation) && !stopRecovery)
        || claim.reservationId !== admission.claim.reservationId || claim.recoveryLeaseOwner !== admission.claim.recoveryLeaseOwner
        || claim.admittedAt !== admission.claim.admittedAt || claim.handedOffAt)
        return { dispatched: false as const, cancellation: { outcome: "lost_race" as const } };

      const contextSnapshot = parseObject(run.contextSnapshot);
      const continuationIssueId = !stopRecovery && input.enforceContinuationOwnership !== false
        ? readNonEmptyString(contextSnapshot.issueId)
        : null;
      const [[scope], preloadedPolicies, continuationFacts] = await Promise.all([
        tx.select({ companyStatus: companies.status, agentStatus: agents.status,
          lifecycleState: agents.lifecycleState, reservationId: budgetReservations.id,
          reservationAmountCents: budgetReservations.amountCents,
          projectId: budgetReservations.projectId, currentProjectId: projects.id, projectPausedAt: projects.pausedAt })
          .from(companies).innerJoin(agents, and(eq(agents.companyId, companies.id), eq(agents.id, run.agentId)))
          .leftJoin(budgetReservations, and(eq(budgetReservations.companyId, companies.id), eq(budgetReservations.runId, run.id),
            eq(budgetReservations.id, input.reservationId), eq(budgetReservations.agentId, run.agentId), eq(budgetReservations.state, "held")))
          .leftJoin(projects, and(eq(projects.companyId, companies.id), eq(projects.id, budgetReservations.projectId)))
          .where(eq(companies.id, run.companyId)),
        stopRecovery
          ? Promise.resolve(undefined)
          : loadActiveHardStopBudgetPoliciesForReservation(tx, {
              companyId: run.companyId,
              agentId: run.agentId,
              runId: run.id,
              reservationId: input.reservationId,
            }),
        continuationIssueId
          ? loadStalenessFacts({
              runId: run.id,
              companyId: run.companyId,
              agentId: run.agentId,
              responsibleUserId: run.responsibleUserId,
              conversationContinuation: run.runtimeMode === "legacy" && hasConversationContinuationPolicy(run.resultJson),
              issueId: continuationIssueId,
              contextSnapshot,
              scheduledRetryReason: run.scheduledRetryReason,
            }, input.now, tx)
          : Promise.resolve(null),
      ]);
      if (!scope || scope.reservationId !== input.reservationId)
        return { dispatched: false as const, admissionBlockReason: "Provider dispatch no longer owns a held budget reservation" };
      if (!stopRecovery && scope.projectId && !scope.currentProjectId)
        return { dispatched: false as const, admissionBlockReason: "Reserved project no longer exists" };
      if (!stopRecovery && (scope.companyStatus !== "active" || scope.projectPausedAt || scope.lifecycleState !== "ready"
        || ["paused", "terminated", "pending_approval"].includes(scope.agentStatus)))
        return { dispatched: false as const, admissionBlockReason: "Execution scope is paused or no longer ready for work" };

      if (continuationIssueId && continuationFacts) {
        const semantic = decideQueuedRunStaleness(continuationFacts, input.now);
        const decision = semantic.stale || continuationFacts.issueExecutionRunId === run.id ? semantic : {
          stale: true as const, errorCode: "issue_execution_lock_changed" as const,
          reason: "Cancelled because continuation no longer owns the issue execution lock before adapter dispatch",
          details: { issueId: continuationIssueId, expectedExecutionRunId: run.id, currentExecutionRunId: continuationFacts.issueExecutionRunId },
        };
        if (decision.stale) return { dispatched: false as const,
          cancellation: await cancelStaleRunInTx(tx, run, continuationIssueId, decision, input.expectedStatus, input.now, true) };
      }
      const budgetBlock = stopRecovery ? null : await recheckAdmittedRunBudgetReadOnly(tx, { companyId: run.companyId, agentId: run.agentId,
        runId: run.id, projectId: scope.projectId, reservationId: input.reservationId,
        reservationAmountCents: scope.reservationAmountCents ?? undefined,
        preloadedPolicies,
        admittedRecovery: Boolean(input.recoveryLeaseOwner) });
      if (budgetBlock) return { dispatched: false as const, admissionBlockReason: budgetBlock };
      if (input.recoveryLeaseOwner) {
        const [owner] = run.runtimeMode === "native" ? await tx.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
          eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
          eq(nativeRunFinalizations.leaseOwner, input.recoveryLeaseOwner), sql`${nativeRunFinalizations.leaseExpiresAt} > clock_timestamp()`)) : [];
        if (!owner) return { dispatched: false as const, admissionBlockReason: "Native recovery no longer owns provider dispatch" };
      }
      await tx.update(heartbeatRuns).set({ usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb)
        || ${JSON.stringify({ budgetDispatch: { ...claim, handedOffAt: new Date().toISOString() } })}::jsonb` })
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
      let resultPromise: Promise<T>;
      try { resultPromise = Promise.resolve(input.dispatch(() => {})); }
      catch (error) { resultPromise = Promise.reject(error); }
      void resultPromise.catch(() => {});
      return { dispatched: true as const, resultPromise };
    }, "ownership");
  }

  return {
    evaluateScheduledRetryGate,
    nextScheduledRetryAt,
    listDueRetries,
    cancelStaleQueuedRun,
    dispatchResolvedInteractionIfCurrent,
    promoteOrCancelDueRetry,
  };
}
