import { readWakeChatConversationId } from "../../run-dispatch/index.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../../../lib/queued-comment-context.js";
import { enrichPromotedWakeContext, wakeMustNotJoinActiveRun, withMergedWakeReasons } from "../domain/context.js";
import { QUEUED_MESSAGES_DELIVERED_REASON } from "../domain/policy.js";
import {
  decideQueuedCommentAction,
  decideReleaseRecovery,
  decideWakeAdmission,
  decideWakeOutcome,
  deriveImmediateRecoveryContextLabels,
} from "../domain/policy.js";
import {
  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
  isConfigurationIncompleteFailedRun,
  isWorkspaceValidationFailedRun,
  parseObject,
  readNonEmptyString,
} from "../domain/values.js";
import type {
  AdmitWakeBehindIssueExecutionResult,
  DeferredWakeCandidate,
  DurableWakeAdmissionReceipt,
  InvokableAgentSnapshot,
  IssueLockWriter,
  IssueSnapshot,
  LockedIssueExecution,
  RecoveryEscalationPort,
  ReleaseTransactionResult,
  RunSnapshot,
  WakeAdmissionActiveExecutionRun,
  WakeAdmissionHeartbeatHelpers,
  WakeAdmissionReader,
  WakeAdmissionWriter,
  WakeQueueHost,
  WakeQueueTransaction,
} from "./ports.js";
import type { PostCommitEffect, ReleaseOutcome } from "./types.js";
import { WakeQueueApplicationError } from "./types.js";

const ISSUE_DISPOSITION_REPAIR_RETRY_REASON = "issue_disposition_repair";
const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASONS = new Set([
  "execution_review_requested",
  "execution_approval_requested",
]);
const HEARTBEAT_RUN_TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);
const UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES = new Set([
  "failed",
  "timed_out",
  "cancelled",
]);
const STRANDED_ISSUE_RECOVERY_ORIGIN_KIND = "stranded_issue_recovery";
const INTERRUPTED_PREPARATION_RETRY_REASON = "interrupted_preparation";

function isExecutionReviewParticipantRecoveryRun(run: Pick<RunSnapshot, "contextSnapshot">): boolean {
  return readNonEmptyString(run.contextSnapshot.retryReason) === EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON;
}

function isExecutionReviewParticipantRecoveryEligibleRun(run: Pick<RunSnapshot, "contextSnapshot">): boolean {
  const wakeReason = readNonEmptyString(run.contextSnapshot.wakeReason);
  return (wakeReason !== null && EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASONS.has(wakeReason))
    || isExecutionReviewParticipantRecoveryRun(run);
}

function didAutomaticRecoveryFail(
  run: Pick<RunSnapshot, "status" | "contextSnapshot">,
  expectedRetryReason: "assignment_recovery" | "issue_continuation_needed",
): boolean {
  const latestRetryReason = readNonEmptyString(run.contextSnapshot.retryReason);
  return (latestRetryReason === expectedRetryReason || latestRetryReason === INTERRUPTED_PREPARATION_RETRY_REASON)
    && UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.has(run.status);
}

function isStaleStageWake(issue: IssueSnapshot, candidate: DeferredWakeCandidate): boolean {
  const context = candidate.deferredContextSeed;
  if (context.source !== "issue.execution_stage") return false;
  // Older receipts can also carry unread input. Leave those to the comment liveness checks.
  if (candidate.queuedCommentIds.length || candidate.deferredCommentIds.length) return false;
  const state = issue.executionState;
  if (!state || candidate.agentId !== issue.assigneeAgentId ||
    parseObject(context.executionStage).stageId !== state.currentStageId) return true;
  // A stage can return to the same agent. Changes clear the attempt and carry a decision instead.
  if (context.wakeReason === "execution_changes_requested") {
    return state.status !== "changes_requested" ||
      (context.stageDecisionId != null && context.stageDecisionId !== state.lastDecisionId);
  }
  return currentAgentParticipant(issue)?.agentId !== candidate.agentId ||
    (context.stageAttemptId != null && context.stageAttemptId !== state.currentStageAttemptId);
}

function currentAgentParticipant(issue: IssueSnapshot): { agentId: string } | null {
  const executionState = issue.executionState;
  if (!executionState || executionState.status !== "pending") return null;
  const participant = executionState.currentParticipant as Record<string, unknown> | null | undefined;
  if (!participant || participant.type !== "agent") return null;
  const agentId = readNonEmptyString(participant.agentId);
  return agentId ? { agentId } : null;
}

/**
 * Resolves the responsible user for a heartbeat run the module is about to
 * queue. The promote path and the immediate-recovery path both call this
 * one function; each still checks the result and throws its own error with
 * its own metadata when no responsible user resolves.
 */
async function resolveResponsibleUserForQueuedRun(
  host: WakeQueueHost,
  input: {
    companyId: string;
    contextSnapshot: Record<string, unknown>;
    issue: IssueSnapshot;
    requestedByActorType: "user" | "agent" | "system" | null;
    requestedByActorId: string | null;
    source: string;
    triggerDetail: string | null;
    existingRunResponsibleUserId: string | null;
  },
): Promise<string | null> {
  const routineEnvContext = await host.getRoutineEnv({ companyId: input.companyId, issue: input.issue });
  return host.resolveResponsibleUserId({
    companyId: input.companyId,
    contextSnapshot: input.contextSnapshot,
    issue: input.issue,
    routineEnvContext,
    requestedByActorType: input.requestedByActorType,
    requestedByActorId: input.requestedByActorId,
    source: input.source,
    triggerDetail: input.triggerDetail,
    existingRunResponsibleUserId: input.existingRunResponsibleUserId,
  });
}

export type ReleaseIssueExecutionInput = {
  companyId: string;
  runId: string;
  now: Date;
  suppressImmediateRecovery?: boolean;
  resumeStrandedQueue?: boolean;
};

type PauseHoldFacts = Awaited<ReturnType<WakeQueueTransaction["getPauseHoldFacts"]>>;

/**
 * Drains the deferred-wake queue for one issue whose lock just cleared, in
 * `requestedAt` order, promoting at most one wake. Returns the promotion
 * result if a wake was promoted, or `null` when the queue emptied without a
 * promotion.
 */
async function drainDeferredWakesForIssue(
  issue: IssueSnapshot,
  run: RunSnapshot | null,
  ports: { host: WakeQueueHost; transaction: WakeQueueTransaction },
  input: ReleaseIssueExecutionInput,
  postCommitEffects: PostCommitEffect[],
  options: { handoffAssigneeAgentId?: string; isSecondaryIssue?: boolean } = {},
): Promise<ReleaseTransactionResult | null> {
  // Each `continue` path either excludes a pending handoff receipt from
  // this drain or leaves the wake row off the
  // `deferred_issue_execution` status, so the next queue read cannot
  // return that same row again. That invariant is what ends this loop.
  // The `processedWakeIds` guard below makes a break of the invariant
  // fail loudly, instead of holding this transaction open forever.
  const processedWakeIds = new Set<string>();
  const preservedWakeIds: string[] = [];

  while (true) {
    const candidate = await ports.transaction.findNextDeferredWake({
      companyId: issue.companyId, issueId: issue.id,
      ...(preservedWakeIds.length ? { excludedWakeIds: preservedWakeIds } : {}),
    });
    if (!candidate) break;
    if (processedWakeIds.has(candidate.id)) {
      throw new WakeQueueApplicationError(
        "deferred_wake_not_advanced",
        "Deferred wake queue read the same wake id twice; the row did not leave the deferred status",
        { companyId: issue.companyId, issueId: issue.id, wakeId: candidate.id },
      );
    }
    processedWakeIds.add(candidate.id);

    if (isStaleStageWake(issue, candidate)) {
      await ports.transaction.cancelDeferredWake({
        companyId: issue.companyId, wakeId: candidate.id, agentId: candidate.agentId,
        reason: "Execution stage assignment changed", now: input.now,
      });
      continue;
    }

    if (options.handoffAssigneeAgentId && candidate.agentId !== options.handoffAssigneeAgentId) {
      preservedWakeIds.push(candidate.id);
      continue;
    }

    // An earlier reply in this conversation already reported this wake's
    // outcome. Settle it here so a duplicate report never becomes a run.
    if (await ports.transaction.skipAlreadyReportedChatWake({ companyId: issue.companyId, issueId: issue.id, wake: candidate, now: input.now })) {
      continue;
    }

    // A lead can post its closing comment before committing Done. Check
    // again when the source run releases its queue, using every original
    // comment ID so coalesced human or unrelated input is never hidden.
    if (
      run !== null &&
      issue.status === "done" &&
      run.agentId === issue.assigneeAgentId &&
      run.contextSnapshot?.issueId === issue.id &&
      !candidate.authorizedFailedChatRetry &&
      !candidate.preservesIndependentContinuation &&
      candidate.payload.mutation !== "interaction" &&
      (candidate.wakeReason ?? candidate.reason) === "issue_comment_mentioned" &&
      await ports.transaction.isCompletedDelegationMention({
        companyId: issue.companyId,
        issueId: issue.id,
        finishingRunId: run.id,
        wakeAgentId: candidate.agentId,
        commentIds: [...new Set([...candidate.queuedCommentIds, ...candidate.deferredCommentIds])],
      })
    ) {
      await ports.transaction.cancelDeferredWake({
        companyId: issue.companyId,
        wakeId: candidate.id,
        agentId: candidate.agentId,
        reason: "Delegation closing note refers to completed child work",
        now: input.now,
      });
      continue;
    }

    const ordinaryTaskComment = !candidate.authorizedFailedChatRetry && candidate.payload.mutation !== "interaction" &&
      !candidate.preservesIndependentContinuation && candidate.queuedCommentIds.length > 0 &&
      ["issue_commented", "issue_reopened_via_comment"].includes(candidate.wakeReason ?? candidate.reason ?? "");
    if (ordinaryTaskComment && candidate.agentId !== issue.assigneeAgentId) {
      if (options.isSecondaryIssue || input.resumeStrandedQueue || !run || run.agentId !== issue.assigneeAgentId) {
        // The old owner can release before assignment admission adopts these
        // exact IDs. Leave its receipt intact, skip it for this drain, and let
        // a current-assignee wake behind it proceed.
        preservedWakeIds.push(candidate.id);
      } else {
        // The current owner has finished. An obsolete assignment cannot
        // launch another former-owner run or reopen its completed task.
        await ports.transaction.cancelDeferredWake({
          companyId: issue.companyId,
          wakeId: candidate.id,
          agentId: candidate.agentId,
          reason: "Deferred task messages now belong to the current assignee",
          now: input.now,
        });
      }
      continue;
    }

    let liveness: { liveNonSelfCommentIds: string[]; containedSelfAuthoredComment: boolean; deliveredCommentIds?: string[] } =
      { liveNonSelfCommentIds: candidate.queuedCommentIds, containedSelfAuthoredComment: false };
    // The message is an authorization edge for this independent response,
    // even when an earlier turn already received the message itself.
    const replyTargets = run?.contextSnapshot.deferredReplyCommentIds;
    const deferredReply = Boolean(
      run && run.status === "succeeded" && run.agentId === candidate.agentId &&
      run.contextSnapshot.skipIssueComment === true && run.contextSnapshot.deferredReplyWakeId === candidate.id &&
      candidate.requestedByActorType === "user" && Array.isArray(replyTargets),
    );
    const retainDeliveredCommentBindings = deferredReply || (candidate.payload.mutation === "interaction" &&
      Boolean(readNonEmptyString(candidate.deferredContextSeed.interactionId)) &&
      ["accepted", "answered", "rejected"].includes(String(candidate.deferredContextSeed.interactionStatus)) &&
      Boolean(readNonEmptyString(candidate.deferredContextSeed.source)?.startsWith("chat:")));
    if (
      !candidate.authorizedFailedChatRetry &&
      candidate.queuedCommentIds.length > 0
    ) {
      liveness = await ports.transaction.getQueuedCommentLiveness({
        companyId: issue.companyId,
        issueId: issue.id,
        wakeAgentId: candidate.agentId,
        finishingRunId: run?.id ?? null,
        finishingRunAgentId: run?.agentId ?? null,
        queuedCommentIds: candidate.queuedCommentIds,
        ...(retainDeliveredCommentBindings ? { retainDeliveredCommentBindings: true } : {}),
      });
    }
    // Retained messages a run already received only authorize the response.
    // They are not fresh input, so they must not reopen a finished task.
    const bindingOnlyCommentIds = new Set(retainDeliveredCommentBindings ? liveness.deliveredCommentIds ?? [] : []);
    if (deferredReply && Array.isArray(replyTargets) && !liveness.liveNonSelfCommentIds.some(id => !bindingOnlyCommentIds.has(id)
      && replyTargets.includes(id))) {
      liveness.liveNonSelfCommentIds = [];
    }
    // A length mismatch is the only way the lists can differ: the adapter derives `liveNonSelfCommentIds` with `.filter`, so it is always a subsequence of `queuedCommentIds`.
    const liveCommentIdsDiffer = liveness.liveNonSelfCommentIds.length !== candidate.queuedCommentIds.length;

    const deferredAgent = await ports.transaction.findInvokableAgent({ companyId: issue.companyId, agentId: candidate.agentId });
    const pauseHold = await ports.transaction.getPauseHoldFacts({
      companyId: issue.companyId,
      issueId: issue.id,
      wakeAgentId: candidate.agentId,
      deferredContextSeed: candidate.deferredContextSeed,
      requestedByActorType: candidate.requestedByActorType,
      requestedByActorId: candidate.requestedByActorId,
    });

    const commentAction = decideQueuedCommentAction({
      hasQueuedCommentIds: candidate.queuedCommentIds.length > 0,
      liveNonSelfCommentIdsLength: liveness.liveNonSelfCommentIds.length,
      liveCommentIdsDiffer,
      containedSelfAuthoredComment: liveness.containedSelfAuthoredComment,
      preservesIndependentContinuation: candidate.preservesIndependentContinuation,
    });

    if (commentAction.kind === "cancel_empty") {
      // A `false` result means another writer already moved this row off
      // the deferred status, so the next queue read cannot return it again.
      await ports.transaction.cancelDeferredWake({
        companyId: issue.companyId,
        wakeId: candidate.id,
        agentId: candidate.agentId,
        reason: commentAction.selfAuthored
          ? "Deferred wake contained only comments authored by the finishing run"
          : liveness.deliveredCommentIds?.length
            ? QUEUED_MESSAGES_DELIVERED_REASON
            : "Queued messages were discarded before promotion",
        now: input.now,
      });
      continue;
    }

    let workingCandidate = candidate;
    if (commentAction.kind === "normalize") {
      const normalized = await ports.transaction.normalizeDeferredWakeCommentIds({
        companyId: issue.companyId,
        wakeId: candidate.id,
        payload: candidate.payload,
        liveCommentIds: liveness.liveNonSelfCommentIds,
        now: input.now,
      });
      if (!normalized) continue;
      workingCandidate = normalized;
    }

    // A comment-id rewrite cannot change the agent or pause-hold facts already fetched above, so one decision covers both the rewritten and un-rewritten cases.
    const wakeOutcome = decideWakeOutcome({
      agent: { agentFound: deferredAgent !== null, invokable: deferredAgent?.invokable ?? false, paused: deferredAgent?.paused === true },
      pauseHold: { activePauseHold: pauseHold.activePauseHold, treeHoldInteractionWake: pauseHold.treeHoldInteractionWake },
    });

    if (wakeOutcome.kind === "fail_not_invokable") {
      await ports.transaction.failDeferredWake({ companyId: issue.companyId, wakeId: workingCandidate.id, agentId: workingCandidate.agentId, now: input.now });
      continue;
    }

    if (wakeOutcome.kind === "defer_agent_pause") {
      preservedWakeIds.push(workingCandidate.id);
      continue;
    }

    if (wakeOutcome.kind === "cancel_pause_hold") {
      await ports.transaction.cancelDeferredWake({
        companyId: issue.companyId,
        wakeId: workingCandidate.id, agentId: workingCandidate.agentId,
        reason: "Deferred wake suppressed by active subtree pause hold",
        now: input.now,
      });
      continue;
    }

    // Unreachable: decideWakeOutcome only returns "promote" when agentFound and invokable are both true.
    if (!deferredAgent) throw new Error("wake-queue: promoted a deferred wake with no invokable agent");

    const promoted = await promoteDeferredWake(ports, run, issue, workingCandidate, deferredAgent, pauseHold, postCommitEffects, input,
      bindingOnlyCommentIds);
    if (!promoted) continue;
    return promoted;
  }

  return null;
}

/**
 * Drains the deferred-wake queue for the issue a run just released, in
 * `requestedAt` order, promoting at most one wake. When the queue empties
 * without a promotion, decides the release-recovery outcome. Also drains any
 * released secondary issues' deferred queues without running recovery on them.
 * Every read and write happens through `ports`, already bound to the module's
 * own transaction by the caller.
 */
async function runReleaseDrain(
  locked: LockedIssueExecution,
  ports: { host: WakeQueueHost; transaction: WakeQueueTransaction },
  input: ReleaseIssueExecutionInput,
): Promise<ReleaseTransactionResult> {
  const { run } = locked;
  const issue = locked.primaryIssue;
  const postCommitEffects: PostCommitEffect[] = [];

  let primaryResult: ReleaseTransactionResult;
  if (locked.primaryOutcome) {
    primaryResult = { outcome: locked.primaryOutcome, postCommitEffects };
  } else if (locked.recoveryOnly) {
    primaryResult = await runReleaseRecoveryTail(issue, run, ports.host, ports.transaction, input, postCommitEffects);
  } else {
    const promoted = await drainDeferredWakesForIssue(
      issue,
      run,
      ports,
      input,
      postCommitEffects,
      { handoffAssigneeAgentId: locked.handoffAssigneeAgentId },
    );
    if (promoted) {
      primaryResult = promoted;
    } else if (locked.handoffAssigneeAgentId) {
      // A stopped run never plans recovery for itself, including after a handoff.
      primaryResult = { outcome: { kind: "released" }, postCommitEffects };
    } else {
      primaryResult = await runReleaseRecoveryTail(issue, run, ports.host, ports.transaction, input, postCommitEffects);
    }
  }

  for (const secondaryIssue of locked.secondaryIssues ?? []) {
    await drainDeferredWakesForIssue(
      secondaryIssue,
      run,
      ports,
      input,
      postCommitEffects,
      { isSecondaryIssue: true },
    );
  }

  return primaryResult;
}

/**
 * Finalizes one deferred wake that `decideWakeOutcome` chose to promote.
 * Returns `null` when the promotion claim loses a race, so the caller moves
 * on to the next queued wake instead of ending the drain.
 */
async function promoteDeferredWake(
  ports: { host: WakeQueueHost; transaction: WakeQueueTransaction },
  run: RunSnapshot | null,
  issue: IssueSnapshot,
  workingCandidate: DeferredWakeCandidate,
  invokableAgent: InvokableAgentSnapshot,
  pauseHold: PauseHoldFacts,
  postCommitEffects: PostCommitEffect[],
  input: ReleaseIssueExecutionInput,
  bindingOnlyCommentIds: ReadonlySet<string> = new Set(),
): Promise<ReleaseTransactionResult | null> {
  let currentIssue = issue;
  let shouldReopen = false;
  const freshDeferredCommentIds = workingCandidate.deferredCommentIds.filter(id => !bindingOnlyCommentIds.has(id));
  const freshQueuedCommentIds = workingCandidate.queuedCommentIds.filter(id => !bindingOnlyCommentIds.has(id));
  if (
    !workingCandidate.authorizedFailedChatRetry &&
    freshDeferredCommentIds.length > 0 &&
    (currentIssue.status === "done" || currentIssue.status === "cancelled")
  ) {
    const selfAuthorship = await ports.transaction.getCommentSelfAuthorship({
      companyId: currentIssue.companyId,
      issueId: currentIssue.id,
      finishingRunId: run?.id ?? null,
      commentIds: freshDeferredCommentIds,
    });
    const agentFeedbackAfterCompletion =
      currentIssue.status === "done" &&
      workingCandidate.agentId === currentIssue.assigneeAgentId &&
      workingCandidate.requestedByActorType === "agent" &&
      workingCandidate.deferredContextSeed.resumeIntent === true &&
      freshQueuedCommentIds.length > 0;
    shouldReopen =
      !selfAuthorship.allSelfAuthored &&
      (workingCandidate.requestedByActorType === "user" ||
        selfAuthorship.includesPersonComment ||
        workingCandidate.wakeReason === "issue_reopened_via_comment" ||
        // The agent watching the task posted it while the run that closed the
        // task was active. That agent receives the completed result and can
        // follow up from it; reopening would only repeat finished work. A
        // person's message (handled above) always reopens.
        (agentFeedbackAfterCompletion && run !== null && run.agentId === currentIssue.assigneeAgentId &&
          !await ports.transaction.isWatcherCommentDuringFinishingRun({
            companyId: currentIssue.companyId, issueId: currentIssue.id, finishingRunId: run.id,
            commentIds: freshQueuedCommentIds,
          })));
  }

  // A person's answer saved while the task was still open is owed input. The
  // worker may have finished its turn without reading it; closing the task
  // must not silently drop it. It reopens the task straight to in_progress,
  // because an answer continues the assignee's own execution. While
  // unresolved blockers forbid in_progress, an answer continuation cannot run
  // (it requires in_progress), so the task stays done and the wake is
  // cancelled with that reason; it never fails or stalls this drain.
  let reopenForAnswer = false;
  if (
    !shouldReopen &&
    currentIssue.status === "done" &&
    workingCandidate.requestedByActorType === "user" &&
    workingCandidate.agentId === currentIssue.assigneeAgentId
  ) {
    const owed = await ports.transaction.owedInteractionAnswer({ companyId: currentIssue.companyId, issueId: currentIssue.id, payload: workingCandidate.payload });
    if (owed === "blocked") {
      await ports.transaction.cancelDeferredWake({
        companyId: currentIssue.companyId, wakeId: workingCandidate.id, agentId: workingCandidate.agentId,
        reason: "Queued answer cannot continue a task with unresolved blockers", now: input.now,
      });
      return null;
    }
    if (owed === "deliver") shouldReopen = reopenForAnswer = true;
  }

  // Agent continuations can outlive the work they addressed. Live,
  // non-self feedback with an explicit resume intent must still be read
  // after completion; it cannot revive a cancelled task. Other stale
  // continuations cannot revive assignee execution. Cancel before claiming promotion so
  // the compare-and-set still sees the deferred wake.
  const onboardingResultReport = currentIssue.status === "done" && currentIssue.originKind === "onboarding_first_task" &&
    await ports.transaction.isCompletedOnboardingHandoffWake({ companyId: currentIssue.companyId, issueId: currentIssue.id,
      agentId: workingCandidate.agentId, reason: workingCandidate.wakeReason ?? workingCandidate.reason,
      contextSnapshot: workingCandidate.deferredContextSeed });
  const authorizedIssueTimerWake = currentIssue.status === "done" &&
    (workingCandidate.wakeReason ?? workingCandidate.reason) === "issue_timer_due" &&
    Boolean(await ports.transaction.isAuthorizedIssueTimerWake?.({
      companyId: currentIssue.companyId,
      issueId: currentIssue.id,
      agentId: workingCandidate.agentId,
      reason: workingCandidate.wakeReason ?? workingCandidate.reason,
      contextSnapshot: workingCandidate.deferredContextSeed,
    }));
  if (
    !shouldReopen &&
    !onboardingResultReport &&
    !authorizedIssueTimerWake &&
    (currentIssue.status === "done" || currentIssue.status === "cancelled") &&
    workingCandidate.agentId === currentIssue.assigneeAgentId
  ) {
    await ports.transaction.cancelDeferredWake({
      companyId: currentIssue.companyId,
      wakeId: workingCandidate.id, agentId: workingCandidate.agentId,
      reason: "Deferred execution wake no longer applies to a terminal task",
      now: input.now,
    });
    return null;
  }

  // Claim before reopening. A reopen write and its post-commit effect must
  // never survive a lost race on this compare-and-set.
  const claimedForPromotion = await ports.transaction.claimDeferredWakeForPromotion({
    companyId: currentIssue.companyId,
    wakeId: workingCandidate.id,
    now: input.now,
  });
  if (!claimedForPromotion) return null;

  if (shouldReopen) {
    const reopened = await ports.transaction.reopenIssue({
      companyId: currentIssue.companyId,
      issueId: currentIssue.id,
      runId: run?.id ?? null,
      ...(reopenForAnswer ? { status: "in_progress" as const } : {}),
    });
    if (reopened) {
      postCommitEffects.push({
        kind: "issue_reopened",
        companyId: reopened.companyId,
        agentId: invokableAgent.id,
        runId: run?.id ?? null,
        issueId: reopened.id,
        identifier: reopened.identifier,
        reopenedFrom: currentIssue.status,
      });
      currentIssue = reopened;
    }
  }

  const promotedReason = workingCandidate.reason ?? "issue_execution_promoted";
  const promotedSource = workingCandidate.source ?? "automation";
  const promotedTriggerDetail = workingCandidate.triggerDetail ?? null;
  const promotedPayload = { ...workingCandidate.payload };
  delete promotedPayload["_paperclipWakeContext"];
  delete promotedPayload["queuedCommentInterrupt"];

  const promotedContextSeed: Record<string, unknown> = { ...workingCandidate.deferredContextSeed };
  if (pauseHold.activePauseHold) {
    promotedContextSeed.treeHoldInteraction = true;
    promotedContextSeed.activeTreeHold = {
      holdId: pauseHold.holdId,
      rootIssueId: pauseHold.rootIssueId,
      mode: pauseHold.mode,
      reason: pauseHold.reason,
      releasePolicy: pauseHold.releasePolicy,
      interaction: true,
    };
  }

  const { contextSnapshot: promotedContextSnapshot, taskKey: promotedTaskKey } = enrichPromotedWakeContext({
    contextSnapshot: promotedContextSeed,
    reason: promotedReason,
    source: promotedSource,
    triggerDetail: promotedTriggerDetail,
    payload: promotedPayload,
  });

  const sessionBefore =
    readNonEmptyString(promotedContextSnapshot.resumeSessionDisplayId) ??
    (await ports.host.resolveSessionBeforeForWakeup({
      companyId: currentIssue.companyId,
      agentId: invokableAgent.id,
      taskKey: promotedTaskKey,
    }));

  const responsibleUserId = await resolveResponsibleUserForQueuedRun(ports.host, {
    companyId: invokableAgent.companyId,
    contextSnapshot: promotedContextSnapshot,
    issue: currentIssue,
    requestedByActorType: workingCandidate.requestedByActorType,
    requestedByActorId: workingCandidate.requestedByActorId,
    source: promotedSource,
    triggerDetail: promotedTriggerDetail,
    existingRunResponsibleUserId: run?.responsibleUserId ?? null,
  });
  if (!responsibleUserId) {
    throw new WakeQueueApplicationError(
      "responsible_user_unresolved",
      "Unable to resolve responsible user for promoted heartbeat run",
      {
        runId: run?.id ?? null,
        agentId: invokableAgent.id,
        companyId: invokableAgent.companyId,
        issueId: currentIssue.id,
        wakeReason: readNonEmptyString(promotedContextSnapshot.wakeReason),
      },
    );
  }

  const promotedRun = await ports.transaction.finalizePromotedWake({
    companyId: currentIssue.companyId,
    wakeId: workingCandidate.id,
    deferredAgent: invokableAgent,
    issue: currentIssue,
    finishingRun: run,
    contextSnapshot: promotedContextSnapshot,
    reason: promotedReason,
    source: promotedSource,
    triggerDetail: promotedTriggerDetail,
    payload: promotedPayload,
    responsibleUserId,
    sessionBefore,
    authorizedFailedChatRetry: workingCandidate.authorizedFailedChatRetry,
    now: input.now,
  });

  postCommitEffects.push({ kind: "run_queued", run: promotedRun });
  return { outcome: { kind: "promoted", run: promotedRun }, postCommitEffects };
}

async function runReleaseRecoveryTail(
  issue: IssueSnapshot,
  run: RunSnapshot,
  host: WakeQueueHost,
  transaction: WakeQueueTransaction,
  input: ReleaseIssueExecutionInput,
  postCommitEffects: PostCommitEffect[],
): Promise<ReleaseTransactionResult> {
  // A run a person deliberately stopped (board cancel, operator interrupt, agent
  // pause) is not stranded work. Re-queuing it here re-created the cancelled wake
  // within a second of the cancel (issue_continuation_needed / assignment_recovery),
  // and for a paused agent escalated the issue to `blocked`. The periodic sweep
  // already stands down for operator cancels; this keeps release consistent.
  const operatorStopped = run.status === "cancelled" && run.operatorStopped === true;
  const suppressImmediateRecovery = input.suppressImmediateRecovery === true || operatorStopped || Boolean(
    issue.conversationAgentId && issue.conversationUserId &&
    issue.conversationState === "waiting" && issue.status === "in_review"
  );
  const isStrandedRecoveryOrigin =
    issue.originKind === STRANDED_ISSUE_RECOVERY_ORIGIN_KIND;
  const recoveryAgent = await transaction.findInvokableAgent({
    companyId: issue.companyId,
    agentId: run.agentId,
  });

  const currentParticipant = currentAgentParticipant(issue);
  const reviewParticipantApplies =
    issue.status === "in_review" &&
    !issue.assigneeUserId &&
    currentParticipant !== null &&
    currentParticipant.agentId === run.agentId &&
    isExecutionReviewParticipantRecoveryEligibleRun(run) &&
    HEARTBEAT_RUN_TERMINAL_STATUSES.has(run.status);

  const immediateApplies =
    run.configurationRestored !== true &&
    (issue.status === "todo" || issue.status === "in_progress") &&
    !issue.assigneeUserId &&
    !issue.hiddenAt &&
    issue.assigneeAgentId === run.agentId &&
    (run.status === "failed" ||
      run.status === "timed_out" ||
      run.status === "cancelled");

  const suppressedByPauseHold =
    reviewParticipantApplies || immediateApplies
      ? await transaction.isAutomaticRecoverySuppressedByPauseHold({
          companyId: issue.companyId,
          issueId: issue.id,
        })
      : false;

  const hasExistingExecutionPath = reviewParticipantApplies
    ? await transaction.hasExistingExecutionPath({
        companyId: issue.companyId,
        issueId: issue.id,
        excludeRunId: run.id,
        agentId: currentParticipant?.agentId ?? null,
      })
    : immediateApplies
      ? await transaction.hasExistingExecutionPath({
          companyId: issue.companyId,
          issueId: issue.id,
          excludeRunId: run.id,
          agentId: null,
        })
      : false;

  const hasPendingWakeInteraction = reviewParticipantApplies
    ? await transaction.hasPendingWakeInteraction({
        companyId: issue.companyId,
        issueId: issue.id,
      })
    : false;

  const hasExplicitBlockerPath =
    immediateApplies && !reviewParticipantApplies
      ? await transaction.hasExplicitBlockerPath({
          companyId: issue.companyId,
          issueId: issue.id,
        })
      : false;

  const expectedRetryReason:
    "assignment_recovery" | "issue_continuation_needed" =
    issue.status === "todo"
      ? "assignment_recovery"
      : "issue_continuation_needed";

  // A separately admitted deferred wake has already had its chance to promote.
  // Only the generic immediate-recovery tail consumes this deny-only fact.
  const sourceRequiresExplicitRecovery =
    immediateApplies &&
    !reviewParticipantApplies &&
    !suppressImmediateRecovery &&
    readNonEmptyString(run.contextSnapshot.retryReason) !==
      ISSUE_DISPOSITION_REPAIR_RETRY_REASON &&
    !hasExistingExecutionPath &&
    !issue.monitorNextCheckAt &&
    !hasExplicitBlockerPath &&
    !suppressedByPauseHold &&
    !isStrandedRecoveryOrigin
      ? await transaction.isImmediateRecoverySourceBlocked({
          companyId: run.companyId,
          runId: run.id,
        })
      : false;

  const decision = decideReleaseRecovery({
    suppressImmediateRecovery,
    reviewParticipant: {
      applies: reviewParticipantApplies,
      isExecutionReviewParticipantRecoveryRun:
        isExecutionReviewParticipantRecoveryRun(run),
      hasPendingWakeInteraction,
    },
    immediate: {
      applies: immediateApplies,
      isDispositionRepairRetry:
        readNonEmptyString(run.contextSnapshot.retryReason) ===
        ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
      hasExplicitBlockerPath,
      isWorkspaceValidationFailedRun: isWorkspaceValidationFailedRun(run),
      isConfigurationIncompleteFailedRun:
        isConfigurationIncompleteFailedRun(run),
      automaticRecoveryAlreadyFailed: didAutomaticRecoveryFail(
        run,
        expectedRetryReason,
      ),
      automaticRecoveryRetryableBeforeProviderWork: run.retryableBeforeProviderWork === true,
      sourceRequiresExplicitRecovery,
    },
    shared: {
      hasExistingExecutionPath,
      hasPersistedMonitor: Boolean(issue.monitorNextCheckAt),
      suppressedByPauseHold,
      isStrandedRecoveryOrigin,
      recoveryAgentPresent: recoveryAgent !== null,
      recoveryAgentInvokable: recoveryAgent?.invokable ?? false,
    },
  });

  if (decision.kind === "released") {
    return { outcome: { kind: "released" }, postCommitEffects };
  }

  if (decision.kind === "blocked_recovery_in_place") {
    return {
      outcome: {
        kind: "blocked_recovery_in_place",
        issue,
        previousStatus: statusForBlock(issue),
      },
      postCommitEffects,
    };
  }

  if (decision.kind === "blocked") {
    return {
      outcome: {
        kind: "blocked",
        issue,
        previousStatus: statusForBlock(issue),
        noticeKind: decision.notice,
      },
      postCommitEffects,
    };
  }

  // Unreachable: decideReleaseRecovery only reaches "queue_review_participant_recovery" or "queue_recovery" when the shared recovery-agent facts are both true.
  if (!recoveryAgent)
    throw new Error(
      "wake-queue: queued a recovery run with no invokable recovery agent",
    );

  if (run.conversationContinuation && ["failed", "timed_out", "interrupted"].includes(run.status)) {
    // Do not create an uncounted immediate successor inside the issue lock.
    // The host's idempotent scheduler claims it after commit with the same
    // retry counter used by restart and process-loss recovery.
    postCommitEffects.push({
      kind: "conversation_retry_requested",
      companyId: run.companyId,
      runId: run.id,
      reviewParticipant: decision.kind === "queue_review_participant_recovery",
    });
    return { outcome: { kind: "released" }, postCommitEffects };
  }

  const sessionBefore = await host.resolveSessionBeforeForWakeup({
    companyId: issue.companyId,
    agentId: recoveryAgent.id,
    taskKey:
      readNonEmptyString(run.contextSnapshot.taskKey) ??
      readNonEmptyString(run.contextSnapshot.issueId),
  });

  if (decision.kind === "queue_review_participant_recovery") {
    const queuedRun = await transaction.queueReviewParticipantRecoveryRun({
      companyId: issue.companyId,
      issue,
      finishingRun: run,
      recoveryAgent,
      sessionBefore,
      now: input.now,
    });
    postCommitEffects.push({ kind: "run_queued", run: queuedRun });
    return {
      outcome: { kind: "queued_review_participant_recovery", run: queuedRun },
      postCommitEffects,
    };
  }

  // decision.kind === "queue_recovery"; resolve the responsible user here,
  // in the application layer, before the transaction port queues the run.
  const { retryReason, recoveryReason, recoverySource } =
    deriveImmediateRecoveryContextLabels(issue.status);
  // This fresh normal-model seed carries no inherited recovery/model-profile fields.
  const recoveryContextSnapshot: Record<string, unknown> = {
    issueId: issue.id,
    taskId: issue.id,
    wakeReason: recoveryReason,
    retryReason,
    source: recoverySource,
    retryOfRunId: run.id,
    ...(run.executionRetryAccounting ? { executionRetryAccounting: run.executionRetryAccounting } : {}),
  };

  const recoveryResponsibleUserId = await resolveResponsibleUserForQueuedRun(
    host,
    {
      companyId: issue.companyId,
      contextSnapshot: recoveryContextSnapshot,
      issue,
      requestedByActorType: "system",
      requestedByActorId: null,
      source: "automation",
      triggerDetail: "system",
      existingRunResponsibleUserId: run.responsibleUserId,
    },
  );
  if (!recoveryResponsibleUserId) {
    throw new WakeQueueApplicationError(
      "responsible_user_unresolved",
      "Unable to resolve responsible user for recovery heartbeat run",
      {
        runId: run.id,
        agentId: recoveryAgent.id,
        companyId: issue.companyId,
        issueId: issue.id,
        wakeReason: recoveryReason,
      },
    );
  }

  const queuedRun = await transaction.queueImmediateRecoveryRun({
    companyId: issue.companyId,
    issue,
    finishingRun: run,
    recoveryAgent,
    reason: recoveryReason,
    contextSnapshot: recoveryContextSnapshot,
    responsibleUserId: recoveryResponsibleUserId,
    sessionBefore,
    now: input.now,
  });
  postCommitEffects.push({ kind: "run_queued", run: queuedRun });
  return {
    outcome: { kind: "queued_recovery", run: queuedRun },
    postCommitEffects,
  };
}

function statusForBlock(issue: IssueSnapshot): "todo" | "in_progress" | "in_review" {
  return issue.status === "todo" || issue.status === "in_review" ? issue.status : "in_progress";
}

export type AdmitWakeBehindIssueExecutionInput = {
  companyId: string;
  issueId: string;
  agentId: string;
  agentNameKey: string | null;
  issueExecutionAgentNameKey: string | null;
  activeExecutionRun: WakeAdmissionActiveExecutionRun;
  allowRunCoalescing?: boolean;
  durableReceipt?: DurableWakeAdmissionReceipt;
  reason?: string | null;
  /** Tracks which runs are still live in this process, for the zombie-run filter. */
  liveRunExecutions: { has(id: string): boolean };
  wakeCommentId: string | null;
  forceFreshSession: boolean;
  contextSnapshot: Record<string, unknown>;
  source: string;
  triggerDetail: string | null;
  payload: Record<string, unknown> | null;
  requestedByActorType: string | null;
  requestedByActorId: string | null;
  idempotencyKey: string | null;
};

export type { AdmitWakeBehindIssueExecutionResult };

/**
 * Decides and applies the admission outcome for a wake that arrives while
 * an active execution run already holds the issue's execution lock: merge
 * it into that run (coalesce), hold it behind the run (defer), or leave it
 * for the caller to queue as an ordinary wake (proceed).
 */
export function createAdmitWakeBehindIssueExecution(deps: {
  reader: WakeAdmissionReader;
  writer: WakeAdmissionWriter;
  helpers: WakeAdmissionHeartbeatHelpers;
}) {
  return async function admitWakeBehindIssueExecution(
    input: AdmitWakeBehindIssueExecutionInput,
  ): Promise<AdmitWakeBehindIssueExecutionResult> {
    const manualUserWakeActorId = input.payload?.manualUserWake === true
      ? readNonEmptyString(input.requestedByActorId) : null;
    if (input.payload?.manualUserWake === true &&
        (input.requestedByActorType !== "user" || !manualUserWakeActorId)) {
      throw new Error("wake-queue: manual wake requires an authenticated user");
    }
    const isSameExecutionAgent = await deps.reader.isSameExecutionAgent({
      companyId: input.companyId,
      activeExecutionRunAgentId: input.activeExecutionRun.agentId,
      issueExecutionAgentNameKey: input.issueExecutionAgentNameKey,
      agentNameKey: input.agentNameKey,
    });

    // A manual click establishes a fresh execution identity. Even a matching
    // requester can have a different originating identity on an exact retry.
    const shouldDeferFollowupWake =
      Boolean(manualUserWakeActorId) || deps.helpers.shouldDeferFollowupWakeForSameIssue({
        activeRunStatus: input.activeExecutionRun.status,
        isSameExecutionAgent,
        wakeCommentId: input.wakeCommentId,
        forceFreshSession: input.forceFreshSession,
      });
    const shouldQueueFollowupForRunningWake =
      deps.helpers.shouldQueueFollowupForRunningIssueWake({
        contextSnapshot: input.contextSnapshot,
        wakeCommentId: input.wakeCommentId,
      }) &&
      input.activeExecutionRun.status === "running" &&
      isSameExecutionAgent;
    const availableActiveExecutionRun = isSameExecutionAgent
      ? deps.helpers.filterZombieCoalesceTarget(
          input.activeExecutionRun,
          input.liveRunExecutions,
        )
      : input.activeExecutionRun;

    const sameDurableActor =
      !input.durableReceipt ||
      (await deps.reader.matchesActiveWakeActor({
        companyId: input.companyId,
        wakeupRequestId: availableActiveExecutionRun?.wakeupRequestId ?? null,
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
      }));
    // A resolved card never merges with comments or another card.
    const interactionReceipt = Boolean(input.contextSnapshot.interactionId || input.payload?.interactionId);
    const decision = decideWakeAdmission({
      allowRunCoalescing: wakeMustNotJoinActiveRun(
        input.activeExecutionRun.contextSnapshot,
        input.contextSnapshot,
        interactionReceipt,
        {
          activeRunIssueId:
            input.activeExecutionRun.nativeIssueId ??
            input.activeExecutionRun.issueId ??
            null,
          wakeIssueId: input.issueId,
        },
      )
        ? false : input.allowRunCoalescing,
      sameDurableActor,
      isSameExecutionAgent,
      shouldDeferFollowupWake,
      shouldQueueFollowupForRunningWake,
      availableActiveExecutionRunPresent: availableActiveExecutionRun !== null || (shouldDeferFollowupWake &&
        isSameExecutionAgent && input.activeExecutionRun.status === "running" && Boolean(input.wakeCommentId)),
    });

    if (decision.kind === "proceed") return { kind: "proceed" };

    if (decision.kind === "coalesce") {
      const target = availableActiveExecutionRun!;
      const mergedContextSnapshot = deps.helpers.mergeCoalescedContextSnapshot(
        target.contextSnapshot,
        input.contextSnapshot,
        {
          preserveExistingInteractionContinuation:
            target.status === "queued" || target.status === "scheduled_retry",
        },
      );
      const run = await deps.writer.coalesceIntoActiveExecutionRun({
        companyId: input.companyId,
        activeExecutionRunId: target.id,
        activeExecutionRunStatus: target.status,
        mergedContextSnapshot,
        ...(input.durableReceipt
          ? { durableReceipt: input.durableReceipt }
          : {}),
        agentId: input.agentId,
        source: input.source,
        triggerDetail: input.triggerDetail,
        payload: input.payload,
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        idempotencyKey: input.idempotencyKey,
      });
      if (run) return { kind: "coalesced", run };
    }

    // A stage may expire before promotion. Keep it separate from other work in both arrival orders.
    const existingDeferred =
      (interactionReceipt || input.contextSnapshot.source === "issue.execution_stage" || input.allowRunCoalescing === false)
        ? null
        : await deps.reader.findExistingDeferredWake({
            companyId: input.companyId,
            agentId: input.agentId,
            issueId: input.issueId,
            chatConversationId: readWakeChatConversationId(input.contextSnapshot),
            ...(input.durableReceipt
              ? {
                  durableActor: {
                    type: input.requestedByActorType,
                    id: input.requestedByActorId,
                  },
                }
              : {}),
          });

    if (existingDeferred && existingDeferred.deferredContext.source !== "issue.execution_stage" &&
      !existingDeferred.payload?.interactionId && !existingDeferred.deferredContext.interactionId) {
      const mergedDeferredContext = withMergedWakeReasons(
        deps.helpers.mergeCoalescedContextSnapshot(
          existingDeferred.deferredContext,
          input.contextSnapshot,
          {
            preserveExistingInteractionContinuation: true,
          },
        ),
        existingDeferred.deferredContext,
        input.contextSnapshot,
      );
      const mergedPayload = {
        ...existingDeferred.payload,
        ...(input.payload ?? {}),
        issueId: input.issueId,
        [DEFERRED_WAKE_CONTEXT_KEY]: mergedDeferredContext,
      };
      await deps.writer.mergeIntoExistingDeferredWake({
        companyId: input.companyId,
        existingDeferredWakeId: existingDeferred.id,
        mergedPayload,
        nextCoalescedCount: (existingDeferred.coalescedCount ?? 0) + 1,
        ...(manualUserWakeActorId ? { manualUserWakeActorId } : {}),
        ...(input.durableReceipt || (input.requestedByActorType === "user" &&
            readNonEmptyString(input.requestedByActorId) && readNonEmptyString(input.wakeCommentId))
          ? {
              coalescedReceipt: {
                ...input.durableReceipt,
                agentId: input.agentId,
                source: input.source,
                triggerDetail: input.triggerDetail,
                reason: input.reason ?? null,
                payload: {
                  ...(input.payload ?? {}),
                  issueId: input.issueId,
                  coalescedIntoWakeupRequestId: existingDeferred.id,
                },
                requestedByActorType: input.requestedByActorType,
                requestedByActorId: input.requestedByActorId,
                idempotencyKey: input.idempotencyKey,
                runId: existingDeferred.runId ?? null,
              },
            }
          : {}),
      });
      return { kind: "deferred" };
    }

    const deferredPayload = {
      ...(input.payload ?? {}),
      issueId: input.issueId,
      [DEFERRED_WAKE_CONTEXT_KEY]: input.contextSnapshot,
    };
    await deps.writer.insertNewDeferredWake({
      companyId: input.companyId,
      agentId: input.agentId,
      source: input.source,
      triggerDetail: input.triggerDetail,
      payload: deferredPayload,
      ...(input.durableReceipt ? { durableReceipt: input.durableReceipt } : {}),
      requestedByActorType: input.requestedByActorType,
      requestedByActorId: input.requestedByActorId,
      idempotencyKey: input.idempotencyKey,
    });
    return { kind: "deferred" };
  };
}

export function createReleaseIssueExecution(deps: {
  issueLock: IssueLockWriter;
  recovery: RecoveryEscalationPort;
}) {
  return async function releaseIssueExecution(
    input: ReleaseIssueExecutionInput,
  ): Promise<{ outcome: ReleaseOutcome; postCommitEffects: PostCommitEffect[] }> {
    const result = await deps.issueLock.withIssueExecutionLock(
      { companyId: input.companyId, runId: input.runId, now: input.now,
        ...(input.resumeStrandedQueue ? { resumeStrandedQueue: true } : {}) },
      (locked, ports) => runReleaseDrain(locked, ports, input),
    );

    if (result.outcome.kind === "blocked") {
      await deps.recovery.escalateStrandedAssignedIssue({
        issue: result.outcome.issue,
        previousStatus: result.outcome.previousStatus,
        latestRun: result.run,
        noticeKind: result.outcome.noticeKind,
      });
    } else if (result.outcome.kind === "blocked_recovery_in_place") {
      await deps.recovery.escalateStrandedRecoveryIssueInPlace({
        issue: result.outcome.issue,
        previousStatus: result.outcome.previousStatus,
        latestRun: result.run,
      });
    }

    return { outcome: result.outcome, postCommitEffects: result.postCommitEffects };
  };
}

export type ResumeStrandedDeferredWakesInput = {
  companyId: string;
  issueId: string;
  now: Date;
};

/**
 * Promotes a stranded deferred wake for an issue that has never had its own
 * issue-scoped run (for example, a secondary issue checked out by another
 * issue's run), reusing the release drain's atomic lock, receipt claim,
 * owed-answer/reopen rules, and post-commit effects.
 */
export function createResumeStrandedDeferredWakes(deps: {
  issueLock: IssueLockWriter;
}) {
  return async function resumeStrandedDeferredWakes(
    input: ResumeStrandedDeferredWakesInput,
  ): Promise<{ outcome: ReleaseOutcome; postCommitEffects: PostCommitEffect[] }> {
    if (!deps.issueLock.withStrandedIssueLock) {
      return { outcome: { kind: "released" }, postCommitEffects: [] };
    }
    return deps.issueLock.withStrandedIssueLock(input, async ({ issue }, ports) => {
      const postCommitEffects: PostCommitEffect[] = [];
      const promoted = await drainDeferredWakesForIssue(
        issue,
        null,
        ports,
        {
          companyId: input.companyId,
          runId: "",
          now: input.now,
          suppressImmediateRecovery: true,
          resumeStrandedQueue: true,
        },
        postCommitEffects,
        { isSecondaryIssue: true },
      );
      return promoted ?? { outcome: { kind: "released" }, postCommitEffects };
    });
  };
}
