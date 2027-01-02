import type { ReleaseRecoveryBlockedNoticeKind } from "../domain/policy.js";
import type {
  InvokableAgentSnapshot,
  IssueAttributionSnapshot,
  IssueSnapshot,
  PostCommitEffect,
  ReleaseOutcome,
  RunSnapshot,
  RunSummary,
} from "./types.js";

export type { InvokableAgentSnapshot, IssueSnapshot, ReleaseRecoveryBlockedNoticeKind, RunSnapshot, RunSummary };

/** The primary issue a locked release resolves to, plus the finishing run the lock step already loaded. */
export type LockedIssueExecution = {
  /** Plan bounded recovery without draining messages while the finishing owner cleans up. */
  recoveryOnly?: boolean;
  /**
   * The finishing run was deliberately stopped, and the issue now belongs to
   * this other agent (a reassignment committed while that stop was settling).
   * Promote only that assignee's deferred wake; the stopped run's own queued
   * work stays put and no recovery is planned for it.
   */
  handoffAssigneeAgentId?: string;
  /**
   * Secondary issues whose execution/checkout lock was released by this finishing run
   * (for example, an issue checked out while another issue's run was active). Their
   * deferred wakes are drained once their lock clears, without running primary-issue
   * recovery on them.
   */
  secondaryIssues?: IssueSnapshot[];
  /**
   * When set, primary-issue release/recovery was already decided by the lock adapter;
   * `runReleaseDrain` preserves this outcome while still draining `secondaryIssues`.
   */
  primaryOutcome?: ReleaseOutcome;
  primaryIssue: IssueSnapshot;
  run: RunSnapshot;
};

export type ReleaseTransactionResult = {
  outcome: ReleaseOutcome;
  postCommitEffects: PostCommitEffect[];
};

export interface WakeQueueHost {
  /**
   * Takes the transaction-scoped issue snapshot, not an issue id, so this
   * port never re-reads the issue on a separate connection while the
   * module's own transaction is open.
   */
  resolveResponsibleUserId(input: {
    companyId: string;
    contextSnapshot: Record<string, unknown>;
    issue: IssueAttributionSnapshot;
    /** From a prior `getRoutineEnv` call against the same issue; pass `{ routineId: null, env: null, responsibleUserId: null }` when the issue is not a routine execution. */
    routineEnvContext: { routineId: string | null; env: unknown; responsibleUserId: string | null };
    requestedByActorType: "user" | "agent" | "system" | null;
    requestedByActorId: string | null;
    source: string;
    triggerDetail: string | null;
    existingRunResponsibleUserId: string | null;
  }): Promise<string | null>;
  /**
   * Takes the transaction-scoped issue snapshot, not an issue id, so this
   * port never re-reads the issue on a separate connection while the
   * module's own transaction is open.
   */
  getRoutineEnv(input: {
    companyId: string;
    issue: IssueAttributionSnapshot;
  }): Promise<{ routineId: string | null; env: unknown; responsibleUserId: string | null }>;
  resolveSessionBeforeForWakeup(input: {
    companyId: string;
    agentId: string;
    taskKey: string | null;
  }): Promise<string | null>;
}

export type DeferredWakeCandidate = {
  id: string;
  companyId: string;
  agentId: string;
  reason: string | null;
  source: string | null;
  triggerDetail: string | null;
  requestedByActorType: "user" | "agent" | "system" | null;
  requestedByActorId: string | null;
  payload: Record<string, unknown>;
  /** The queued comment ids the wake's queued-comment context carries, already extracted from the payload. */
  queuedCommentIds: string[];
  /** True when the wake carries an independent reason to continue even with no live queued comments. */
  preservesIndependentContinuation: boolean;
  executionStageFollowUp: boolean;
  /** `payload._paperclipWakeContext`, already parsed to a plain object. */
  deferredContextSeed: Record<string, unknown>;
  /** The comment ids the wake's context snapshot carries (a separate set from queuedCommentIds), used for the reopen check. */
  deferredCommentIds: string[];
  wakeReason: string | null;
  /** Exact failed-chat retry authority revalidated by the transaction-bound adapter. */
  authorizedFailedChatRetry?: boolean;
};

export type PromoteDeferredWakeInput = {
  companyId: string;
  wakeId: string;
  deferredAgent: InvokableAgentSnapshot;
  issue: IssueSnapshot;
  finishingRun: RunSnapshot | null;
  contextSnapshot: Record<string, unknown>;
  reason: string;
  source: string;
  triggerDetail: string | null;
  payload: Record<string, unknown>;
  responsibleUserId: string;
  sessionBefore: string | null;
  /** Only a proven failed-chat retry may retain its original retry lineage. */
  authorizedFailedChatRetry?: boolean;
  now: Date;
};

/**
 * Every member is bound to the one transaction that `withIssueExecutionLock`
 * owns. The interface holds both reads and writes that drain and resolve
 * the deferred-wake queue.
 */
export interface WakeQueueTransaction {
  findInvokableAgent(input: { companyId: string; agentId: string }): Promise<InvokableAgentSnapshot | null>;
  findNextDeferredWake(input: { companyId: string; issueId: string; excludedWakeIds?: string[] }): Promise<DeferredWakeCandidate | null>;
  getQueuedCommentLiveness(input: {
    companyId: string;
    issueId: string;
    wakeAgentId: string;
    finishingRunId: string | null;
    finishingRunAgentId: string | null;
    queuedCommentIds: string[];
    /** A resolved card still needs its live message edge for chat authorization. */
    retainDeliveredCommentBindings?: boolean;
  }): Promise<{
    liveNonSelfCommentIds: string[];
    containedSelfAuthoredComment: boolean;
    /** Live comment ids a succeeded run of the wake's agent already received in its prompt. */
    deliveredCommentIds?: string[];
  }>;
  /** Cancels the wake with `status = 'deferred_issue_execution'` as an atomic compare-and-set guard. */
  cancelDeferredWake(input: {
    companyId: string;
    wakeId: string;
    agentId: string;
    reason: string;
    now: Date;
  }): Promise<boolean>;
  normalizeDeferredWakeCommentIds(input: {
    companyId: string;
    wakeId: string;
    /** The wake's current payload, as already read by `findNextDeferredWake`, used as the rewrite base. */
    payload: Record<string, unknown>;
    liveCommentIds: string[];
    now: Date;
  }): Promise<DeferredWakeCandidate | null>;
  /** Sets `status = 'failed'` guarded by the current `deferred_issue_execution` status. */
  failDeferredWake(input: { companyId: string; wakeId: string; agentId: string; now: Date }): Promise<boolean>;
  getPauseHoldFacts(input: {
    companyId: string;
    issueId: string;
    wakeAgentId: string;
    deferredContextSeed: Record<string, unknown>;
    requestedByActorType: string | null;
    requestedByActorId: string | null;
  }): Promise<{
    activePauseHold: boolean;
    treeHoldInteractionWake: boolean;
    holdId: string | null;
    rootIssueId: string | null;
    mode: string | null;
    reason: string | null;
    releasePolicy: unknown;
  }>;
  /**
   * Whether the wake carries a person's saved answer to an interaction on this task that no run has received yet and
   * that was saved before the task was completed. Such an answer is owed input, like the person's own queued message.
   * "deliver" when the task can run now; "blocked" when unresolved blockers keep it from in_progress; null otherwise.
   */
  owedInteractionAnswer(input: { companyId: string; issueId: string; payload: Record<string, unknown> }): Promise<"deliver" | "blocked" | null>;
  getCommentSelfAuthorship(input: {
    companyId: string;
    issueId: string;
    finishingRunId: string | null;
    commentIds: string[];
  }): Promise<{ allSelfAuthored: boolean; includesPersonComment: boolean }>;
  /** Proves all candidate comments only report completed child work in the finishing parent's own run. */
  isCompletedDelegationMention(input: {
    companyId: string;
    issueId: string;
    finishingRunId: string;
    wakeAgentId: string;
    commentIds: string[];
  }): Promise<boolean>;
  /**
   * True when every comment was posted by the agent watching the task (its
   * creator or its parent's assignee) while the finishing run was active. That
   * agent receives the completed result and can follow up; its comment does
   * not need to reopen the task the run just closed.
   */
  isWatcherCommentDuringFinishingRun(input: {
    companyId: string;
    issueId: string;
    finishingRunId: string;
    commentIds: string[];
  }): Promise<boolean>;
  /** Reopens to todo, or straight to in_progress for an owed answer, which continues the assignee's own execution. */
  reopenIssue(input: { companyId: string; issueId: string; runId: string | null; status?: "todo" | "in_progress" }): Promise<IssueSnapshot | null>;
  /**
   * Settles a deferred chat wake whose only news an earlier reply in the same conversation
   * already reported (a delegated task's completion, or a declined tool action), so it ends
   * with no run. Marks reported completions delivered by that reply and the wake `skipped`.
   * Returns `false`, with no write to the wake, when anything is still owed to the person.
   */
  skipAlreadyReportedChatWake(input: { companyId: string; issueId: string; wake: DeferredWakeCandidate; now: Date }): Promise<boolean>;
  /** Verifies a Done onboarding parent's completion wake against its own completed children. */
  isCompletedOnboardingHandoffWake(input: { companyId: string; issueId: string; agentId: string;
    reason: string | null; contextSnapshot: Record<string, unknown> }): Promise<boolean>;
  /** Verifies a Done task's timer wake against its own dispatched issue_timers row. */
  isAuthorizedIssueTimerWake?(input: { companyId: string; issueId: string; agentId: string;
    reason: string | null; contextSnapshot: Record<string, unknown> }): Promise<boolean>;
  /**
   * Atomically claims the wake for promotion, guarded on its current
   * `deferred_issue_execution` status. Call this before any other write in
   * the promotion path (including a reopen), so a lost race here can never
   * leave another write committed underneath it. Returns `false` when a
   * concurrent writer already changed the wake's status.
   */
  claimDeferredWakeForPromotion(input: { companyId: string; wakeId: string; now: Date }): Promise<boolean>;
  /**
   * Finalizes a wake that `claimDeferredWakeForPromotion` already claimed:
   * inserts the queued run, links it back onto the wake row, and takes the
   * issue's execution lock. Call only after that claim returns `true`.
   */
  finalizePromotedWake(input: PromoteDeferredWakeInput): Promise<RunSummary>;
  /** An open run already on this issue (optionally scoped to one agent) that would race a new recovery run. */
  hasExistingExecutionPath(input: {
    companyId: string;
    issueId: string;
    excludeRunId: string;
    agentId: string | null;
  }): Promise<boolean>;
  /** A pending interaction on the issue whose continuation policy wakes the assignee. */
  hasPendingWakeInteraction(input: { companyId: string; issueId: string }): Promise<boolean>;
  /** An open, non-hidden issue that still lists this issue as a `blocks` predecessor. */
  hasExplicitBlockerPath(input: { companyId: string; issueId: string }): Promise<boolean>;
  isAutomaticRecoverySuppressedByPauseHold(input: { companyId: string; issueId: string }): Promise<boolean>;
  /** Deny-only facts from the exact finishing run and its durable chat wake owner. */
  isImmediateRecoverySourceBlocked(input: { companyId: string; runId: string }): Promise<boolean>;
  queueReviewParticipantRecoveryRun(input: {
    companyId: string;
    issue: IssueSnapshot;
    finishingRun: RunSnapshot;
    recoveryAgent: InvokableAgentSnapshot;
    sessionBefore: string | null;
    now: Date;
  }): Promise<RunSummary>;
  /**
   * Queues the run with the context snapshot and the responsible user the
   * caller already resolved.
   */
  queueImmediateRecoveryRun(input: {
    companyId: string;
    issue: IssueSnapshot;
    finishingRun: RunSnapshot;
    recoveryAgent: InvokableAgentSnapshot;
    /** The wakeup request's reason and the run's context-snapshot wakeReason; the caller derives it from the issue status. */
    reason: string;
    contextSnapshot: Record<string, unknown>;
    responsibleUserId: string;
    sessionBefore: string | null;
    now: Date;
  }): Promise<RunSummary>;
}

/**
 * Owns the module's own transaction: loads the finishing run, locks the
 * context issue and every sibling issue in id order, clears the two
 * release-lock columns, and picks the primary issue. When the primary
 * issue is missing, already reclaimed, or resolved by an early exit
 * (workspace-validation block, legacy reconciliation, a native-runtime
 * terminal failure), the adapter returns that outcome directly without
 * calling `fn`. Otherwise it calls `fn` with the locked issue and run, and
 * with `host`/`transaction` ports, so every call `fn` makes through the
 * transaction port participates in the one transaction this method owns.
 */
export interface IssueLockWriter {
  withIssueExecutionLock(
    input: { companyId: string; runId: string; now: Date; resumeStrandedQueue?: boolean },
    fn: (
      locked: LockedIssueExecution,
      ports: { host: WakeQueueHost; transaction: WakeQueueTransaction },
    ) => Promise<ReleaseTransactionResult>,
  ): Promise<ReleaseTransactionResult & { run: RunSnapshot }>;
  withStrandedIssueLock?(
    input: { companyId: string; issueId: string; now: Date },
    fn: (
      locked: { issue: IssueSnapshot },
      ports: { host: WakeQueueHost; transaction: WakeQueueTransaction },
    ) => Promise<ReleaseTransactionResult>,
  ): Promise<ReleaseTransactionResult>;
}

export type StrandedAssignedIssueEscalationInput = {
  issue: IssueSnapshot;
  previousStatus: "todo" | "in_progress" | "in_review";
  latestRun: RunSnapshot;
  noticeKind: ReleaseRecoveryBlockedNoticeKind;
};

export type StrandedRecoveryInPlaceEscalationInput = {
  issue: IssueSnapshot;
  previousStatus: "todo" | "in_progress" | "in_review";
  latestRun: RunSnapshot;
};

/** Wraps `services/recovery`'s stranded-issue escalation, called only after the release transaction commits. */
export interface RecoveryEscalationPort {
  escalateStrandedAssignedIssue(input: StrandedAssignedIssueEscalationInput): Promise<void>;
  escalateStrandedRecoveryIssueInPlace(input: StrandedRecoveryInPlaceEscalationInput): Promise<void>;
}

export type { PostCommitEffect, ReleaseOutcome };

/** The active execution run a new wake arrives behind. */
export type WakeAdmissionActiveExecutionRun = {
  id: string;
  agentId: string;
  status: string;
  issueId?: string | null;
  nativeIssueId?: string | null;
  contextSnapshot: unknown;
  wakeupRequestId?: string | null;
};

/** Already authorized by the heartbeat admission transaction; identity, not a grant. */
export type DurableWakeAdmissionReceipt = {
  id: string;
  requestedAt: Date;
};

export type WakeReceiptSeed = {
  agentId: string;
  source: string;
  triggerDetail: string | null;
  reason: string | null;
  payload: Record<string, unknown> | null;
  requestedByActorType: string | null;
  requestedByActorId: string | null;
  idempotencyKey: string | null;
};

export type CoalescedDeferredAdmissionReceipt =
  Omit<DurableWakeAdmissionReceipt, "id" | "requestedAt"> &
  Partial<Pick<DurableWakeAdmissionReceipt, "id" | "requestedAt">> & {
  agentId: string;
  source: string;
  triggerDetail: string | null;
  reason: string | null;
  payload: Record<string, unknown>;
  requestedByActorType: string | null;
  requestedByActorId: string | null;
  idempotencyKey: string | null;
  runId: string | null;
};

export type ExistingDeferredWake = {
  id: string;
  runId?: string | null;
  payload: Record<string, unknown>;
  /** `payload._paperclipWakeContext`, already parsed to a plain object. */
  deferredContext: Record<string, unknown>;
  coalescedCount: number | null;
};

/**
 * The four wake-admission decision helpers that stay in `heartbeat.ts`
 * today. The application layer receives them through this port so it never
 * imports the service it is extracted from.
 */
export type WakeAdmissionHeartbeatHelpers = {
  /** `filterZombieCoalesceTarget` in `heartbeat.ts`. */
  filterZombieCoalesceTarget(
    target: WakeAdmissionActiveExecutionRun | null,
    liveRunExecutions: { has(id: string): boolean },
  ): WakeAdmissionActiveExecutionRun | null;
  /** `mergeCoalescedContextSnapshot` in `heartbeat.ts`. */
  mergeCoalescedContextSnapshot(
    existingRaw: unknown,
    incoming: Record<string, unknown>,
    options?: { preserveExistingInteractionContinuation?: boolean },
  ): Record<string, unknown>;
  /** `shouldDeferFollowupWakeForSameIssue` in `heartbeat.ts`. */
  shouldDeferFollowupWakeForSameIssue(input: {
    activeRunStatus: string | null | undefined;
    isSameExecutionAgent: boolean;
    wakeCommentId: string | null | undefined;
    forceFreshSession: boolean;
  }): boolean;
  /** `shouldQueueFollowupForRunningIssueWake` in `heartbeat.ts`. */
  shouldQueueFollowupForRunningIssueWake(input: {
    contextSnapshot: Record<string, unknown> | null | undefined;
    wakeCommentId: string | null;
  }): boolean;
};

export type AdmitWakeBehindIssueExecutionResult =
  | { kind: "proceed" }
  | { kind: "coalesced"; run: Record<string, unknown> }
  | { kind: "deferred" };

/** Read-only admission lookups bound to the issue admission transaction. */
export interface WakeAdmissionReader {
  /** A durable incoming request may share an active run only with the exact actor on its persisted wake receipt. */
  matchesActiveWakeActor(
    input: {
      companyId: string;
      wakeupRequestId: string | null;
      requestedByActorType: string | null;
      requestedByActorId: string | null;
    },
  ): Promise<boolean>;
  /** True when the active execution run's agent and this wake's own agent share an execution-agent-name key. */
  isSameExecutionAgent(
    input: {
      companyId: string;
      activeExecutionRunAgentId: string;
      issueExecutionAgentNameKey: string | null;
      agentNameKey: string | null;
    },
  ): Promise<boolean>;
  findExistingDeferredWake(
    input: {
      companyId: string;
      agentId: string;
      issueId: string;
      /** Matches only deferred wakes for this chat conversation or for no conversation. */
      chatConversationId?: string | null;
      durableActor?: { type: string | null; id: string | null };
    },
  ): Promise<ExistingDeferredWake | null>;
}

/** The transaction-scoped write operations that admit a wake behind an active issue execution. */
export interface WakeAdmissionWriter {
  /** Merges the wake's context into the active execution run and records the wake as coalesced. Returns the updated run row. */
  coalesceIntoActiveExecutionRun(
    input: {
      companyId: string;
      activeExecutionRunId: string;
      activeExecutionRunStatus: WakeAdmissionActiveExecutionRun["status"];
      mergedContextSnapshot: Record<string, unknown>;
      durableReceipt?: DurableWakeAdmissionReceipt;
      agentId: string;
      source: string;
      triggerDetail: string | null;
      payload: Record<string, unknown> | null;
      requestedByActorType: string | null;
      requestedByActorId: string | null;
      idempotencyKey: string | null;
    },
  ): Promise<Record<string, unknown> | null>;
  /** Merges the wake's context into an already-queued deferred wake, guarded by its current status. */
  mergeIntoExistingDeferredWake(
    input: {
      companyId: string;
      existingDeferredWakeId: string;
      mergedPayload: Record<string, unknown>;
      nextCoalescedCount: number;
      /** A fresh manual click replaces the merged queue's execution requester. */
      manualUserWakeActorId?: string;
      /** Persist each durable input's own receipt atomically with the merge. */
      coalescedReceipt?: CoalescedDeferredAdmissionReceipt;
    },
  ): Promise<void>;
  /** Queues a new deferred wake behind the active execution run. */
  insertNewDeferredWake(
    input: {
      companyId: string;
      agentId: string;
      source: string;
      triggerDetail: string | null;
      payload: Record<string, unknown>;
      requestedByActorType: string | null;
      requestedByActorId: string | null;
      idempotencyKey: string | null;
      durableReceipt?: DurableWakeAdmissionReceipt;
    },
  ): Promise<void>;
}
