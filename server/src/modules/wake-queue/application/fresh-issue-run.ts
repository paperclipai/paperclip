import { isUuidLike } from "@paperclipai/shared";
import {
  DEFERRED_WAKE_CONTEXT_KEY,
  queuedCommentIdsFromRunContext,
  queuedCommentIdsFromWakePayload,
  withQueuedCommentIdsInRunContext,
  withQueuedCommentIdsInWakePayload,
} from "../../../lib/queued-comment-context.js";
import { hasInteractionContinuationWakeContext, isInteractionResolutionWakePayload } from "../domain/context.js";
import { parseObject, readNonEmptyString } from "../domain/values.js";
import type { DurableWakeAdmissionReceipt, WakeReceiptSeed } from "./ports.js";

type QueuedRunSeed = {
  id?: string;
  agentId: string;
  scopeKind: "issue" | "company";
  issueId: string | null;
  invocationSource: string;
  triggerDetail: string | null;
  responsibleUserId: string;
  wakeupRequestId: string;
  retryOfRunId: string | null;
  contextSnapshot: Record<string, unknown>;
  sessionIdBefore: string | null;
  continuationAttempt: number;
  runnerProfileJson?: Record<string, unknown>;
  scheduledRetryAttempt?: number;
  scheduledRetryReason?: "transient_failure";
};

type SaveWakeReceipt =
  | { kind: "insert"; seed: WakeReceiptSeed & Partial<DurableWakeAdmissionReceipt> }
  | { kind: "promote"; wakeId: string; agentId: string; payload: WakeReceiptSeed["payload"] };

type DeferredCommentCandidate = {
  id: string;
  reason: string | null;
  idempotencyKey: string | null;
  payload: unknown;
};

export type FreshIssueRunStore<Run> = {
  saveReceipt(input: SaveWakeReceipt): Promise<{ id: string } | undefined>;
  readCommentCandidates(input: {
    issueId: string;
    agentId: string;
    handoffRunId: string | null;
    receiptScope: { kind: "all" } | { kind: "exact"; wakeId: string } | null;
    checkExecutionBlocker: boolean;
    conversationResetCommentId?: string | null;
  }): Promise<{ handoffAgentId: string | null; candidates: DeferredCommentCandidate[]; steeredCommentIds?: ReadonlySet<string> }>;
  readUndeliveredLegacyCommentIds(issueId: string, agentId: string, commentIds: string[]): Promise<string[]>;
  notifyRunMilestones(issueId: string): Promise<void>;
  insertQueuedRun(seed: QueuedRunSeed): Promise<Run>;
  bindReceipts(input: {
    wakeId: string;
    runId: string;
    failedChatRetryReceiptId?: string;
    adopted?: { wakeIds: string[]; payload: Record<string, unknown> };
  }): Promise<void>;
};

type FreshIssueRunInput = {
  receipt: WakeReceiptSeed;
  issue: { id: string; assigneeAgentId: string | null; isConversation: boolean };
  durableReceipt?: DurableWakeAdmissionReceipt;
  durableChatReceiptId?: string;
  allowRunCoalescing?: boolean;
  executionWaitRequestId?: string;
  queuedCommentInterruptId?: string;
  queuedCommentRequestId?: string;
  boardRetryReceiptId?: string;
  failedChatRetryReceiptId?: string;
  ownsReconstructionContinuation: boolean;
  conversationResetCommentId?: string | null;
  contextSnapshot: Record<string, unknown>;
  resolveSessionIdBefore(): Promise<string | null>;
  continuationAttempt: number;
  explicitContinuationRunId: string | null;
  retryOfRunId: string | null;
  reconciledSourceRunId: string | null;
  reconciledRestoreRetryCount: number | null;
  initialRunnerProfileJson?: Record<string, unknown>;
  resolveResponsibleUserId(): Promise<string>;
  recordContinuationDelivery(runId: string): Promise<void>;
};

function isOrdinaryBoardComment(wake: DeferredCommentCandidate): boolean {
  const payload = parseObject(wake.payload);
  const context = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
  // Durable chat and interaction wakes carry their own actor, source, and session.
  return !wake.idempotencyKey?.startsWith("chat-inbound:") &&
    !isInteractionResolutionWakePayload(payload) &&
    !hasInteractionContinuationWakeContext(context) &&
    ["issue_commented", "issue_reopened_via_comment"].includes(String(context.wakeReason ?? wake.reason)) &&
    queuedCommentIdsFromWakePayload(payload).length > 0;
}

/** Admit one new run and its saved inputs under the issue admission lock. */
export function createFreshIssueRunAdmission<Run extends { id: string }>(store: FreshIssueRunStore<Run>) {
  return async function admitFreshIssueRun(input: FreshIssueRunInput): Promise<Run | undefined> {
    const { receipt, durableReceipt, durableChatReceiptId, executionWaitRequestId, issue, contextSnapshot } = input;
    const { agentId, source, triggerDetail, reason, payload } = receipt;

    // Only a verified reassignment can bring a previous executor's saved comments.
    const interruptedRunId = readNonEmptyString(contextSnapshot.interruptedRunId);
    const handoffRunId = source === "assignment" && reason === "issue_assigned" &&
      issue.assigneeAgentId === agentId && interruptedRunId && isUuidLike(interruptedRunId)
      ? interruptedRunId : null;

    // Chat keeps separate batches, but an exact resumed receipt must be consumed with its successor.
    const canCoalesceComments = !durableChatReceiptId && !issue.isConversation && input.allowRunCoalescing !== false;
    const isPromotedDurableChat = Boolean(durableChatReceiptId && durableChatReceiptId === executionWaitRequestId);
    const rawRequiredReceiptId = input.queuedCommentInterruptId ?? input.queuedCommentRequestId ?? input.boardRetryReceiptId ?? null;
    if (isPromotedDurableChat && rawRequiredReceiptId && rawRequiredReceiptId !== durableChatReceiptId) {
      throw new Error("wake-queue: promoted durable chat wake cannot require a separate resumed receipt");
    }
    const requiredReceiptId = isPromotedDurableChat ? null : rawRequiredReceiptId;
    const exactWakeId = executionWaitRequestId ?? requiredReceiptId;
    const readCandidates = () => store.readCommentCandidates({
      issueId: issue.id,
      agentId,
      handoffRunId,
      receiptScope: canCoalesceComments || (executionWaitRequestId && input.boardRetryReceiptId)
        ? { kind: "all" }
        : exactWakeId ? { kind: "exact", wakeId: exactWakeId } : null,
      checkExecutionBlocker: !input.ownsReconstructionContinuation,
      ...(input.conversationResetCommentId ? { conversationResetCommentId: input.conversationResetCommentId } : {}),
    });

    // A deferred durable chat wake keeps its original identity and source, so it
    // must be promoted off `deferred_issue_execution` before reading secondary
    // candidates. Every other fresh run reads candidates first so a missing or
    // blocked required receipt aborts before writing a wake or doomed run.
    const promotedPrimary = isPromotedDurableChat
      ? await store.saveReceipt({ kind: "promote", wakeId: durableChatReceiptId!, agentId, payload })
      : undefined;
    if (isPromotedDurableChat && !promotedPrimary) return undefined;

    const { handoffAgentId, candidates, steeredCommentIds } = await readCandidates();
    const adopted = candidates.filter((wake) => wake.id === executionWaitRequestId ||
      wake.id === input.queuedCommentInterruptId || wake.id === input.queuedCommentRequestId ||
      wake.id === input.boardRetryReceiptId || isOrdinaryBoardComment(wake));
    const adoptedWakeIds = adopted.map((wake) => wake.id);
    if (requiredReceiptId && !adoptedWakeIds.includes(requiredReceiptId)) return undefined;

    const needsLegacyCommentFilter = Boolean(
      input.queuedCommentRequestId || input.boardRetryReceiptId || handoffAgentId,
    );
    const canOverlapMilestoneNotify = Boolean(
      !promotedPrimary && !durableReceipt && !needsLegacyCommentFilter,
    );
    const [primaryRes, milestoneRes, responsibleUserRes, sessionBeforeRes] = await Promise.allSettled([
      promotedPrimary
        ? Promise.resolve(promotedPrimary)
        : store.saveReceipt({
            kind: "insert",
            seed: durableReceipt ? { ...receipt, id: durableReceipt.id, requestedAt: durableReceipt.requestedAt } : receipt,
          }),
      canOverlapMilestoneNotify ? store.notifyRunMilestones(issue.id) : Promise.resolve(),
      input.resolveResponsibleUserId(),
      input.explicitContinuationRunId ? Promise.resolve(null) : input.resolveSessionIdBefore(),
    ]);
    if (primaryRes.status === "rejected") throw primaryRes.reason;
    const primary = primaryRes.value;
    if (!primary) return undefined;
    if (milestoneRes.status === "rejected") throw milestoneRes.reason;
    if (responsibleUserRes.status === "rejected") throw responsibleUserRes.reason;
    if (sessionBeforeRes.status === "rejected") throw sessionBeforeRes.reason;
    let commentIds = [...new Set([
      ...adopted.flatMap((wake) => queuedCommentIdsFromWakePayload(wake.payload)).filter(id => !steeredCommentIds?.has(id)),
      ...queuedCommentIdsFromRunContext(contextSnapshot),
    ])];
    if (needsLegacyCommentFilter) {
      commentIds = await store.readUndeliveredLegacyCommentIds(issue.id, agentId, commentIds);
    }
    if (!canOverlapMilestoneNotify) {
      await store.notifyRunMilestones(issue.id);
    }
    const responsibleUserId = responsibleUserRes.value;
    const sessionIdBefore = sessionBeforeRes.value;
    const scopedIssueId = readNonEmptyString(contextSnapshot.issueId);
    const run = await store.insertQueuedRun({
      ...(input.explicitContinuationRunId ? { id: input.explicitContinuationRunId } : {}),
      agentId,
      scopeKind: scopedIssueId ? "issue" : "company",
      issueId: scopedIssueId,
      invocationSource: source,
      triggerDetail,
      responsibleUserId,
      wakeupRequestId: primary.id,
      retryOfRunId: input.reconciledSourceRunId || input.retryOfRunId,
      contextSnapshot: adopted.length ? withQueuedCommentIdsInRunContext(contextSnapshot, commentIds, adoptedWakeIds) : contextSnapshot,
      sessionIdBefore,
      continuationAttempt: input.continuationAttempt,
      ...(input.initialRunnerProfileJson ? { runnerProfileJson: input.initialRunnerProfileJson } : {}),
      ...(input.reconciledRestoreRetryCount !== null ? {
        scheduledRetryAttempt: input.reconciledRestoreRetryCount,
        scheduledRetryReason: "transient_failure",
      } : {}),
    });
    await input.recordContinuationDelivery(run.id);
    await store.bindReceipts({
      wakeId: primary.id,
      runId: run.id,
      failedChatRetryReceiptId: input.failedChatRetryReceiptId,
      adopted: adopted.length ? {
        wakeIds: adoptedWakeIds,
        payload: withQueuedCommentIdsInWakePayload(payload, commentIds),
      } : undefined,
    });
    return run;
  };
}
