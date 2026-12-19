import {
  DEFERRED_WAKE_CONTEXT_KEY,
  queuedCommentIdsFromRunContext,
  withQueuedCommentIdsInWakePayload,
} from "../../../lib/queued-comment-context.js";
import { hasInteractionContinuationWakeContext } from "../domain/context.js";
import { readNonEmptyString } from "../domain/values.js";
import type { DurableWakeAdmissionReceipt, WakeReceiptSeed } from "./ports.js";

type DeferralCondition = { recoveryActionId: string | null; reason: string; message: string };
type ReceiptSeed = WakeReceiptSeed & Partial<DurableWakeAdmissionReceipt>;

export type WakeRecoveryDeferralStore<Publication> = {
  updateWait(input: { requestId: string; agentId: string; condition: DeferralCondition; publications: Publication[] }): Promise<boolean>;
  insertDeferred(request: ReceiptSeed): Promise<void>;
  recordWait(input: { request: ReceiptSeed; condition: DeferralCondition; nextAction: string; coalesce: boolean }): Promise<void>;
};

export function createWakeRecoveryDeferral<Publication>(
  issueId: string,
  durableChat: boolean,
  store: WakeRecoveryDeferralStore<Publication>,
) {
  return async function defer({
    request, existingRequestId, commentId, contextSnapshot, condition, nextAction, coalesce, publications, handoffRunId,
  }: {
    request: ReceiptSeed;
    existingRequestId?: string;
    commentId?: string | null;
    contextSnapshot: Record<string, unknown>;
    condition: DeferralCondition;
    nextAction: string;
    coalesce: boolean;
    publications: Publication[];
    /** The run this same request stopped to hand the issue over, when it is the only blocker. */
    handoffRunId?: string | null;
  }): Promise<{ kind: "deferred"; admitted?: true }> {
    if (existingRequestId) {
      const saved = await store.updateWait({ requestId: existingRequestId, agentId: request.agentId, condition, publications });
      return saved ? { kind: "deferred", admitted: true } : { kind: "deferred" };
    }
    // A handoff wake has no comment to keep, but it is still the next participant's only start signal:
    // save it so admission runs again once the stopped run releases its process and lease.
    if (durableChat || commentId || handoffRunId || hasInteractionContinuationWakeContext(contextSnapshot) ||
      readNonEmptyString(contextSnapshot.nativeStatusWakeIntentId)) {
      const commentIds = [...new Set([...queuedCommentIdsFromRunContext(contextSnapshot), ...(commentId ? [commentId] : [])])];
      await store.insertDeferred({
        ...request,
        payload: withQueuedCommentIdsInWakePayload({
          ...request.payload, issueId,
          [DEFERRED_WAKE_CONTEXT_KEY]: contextSnapshot,
          executionWait: handoffRunId ? { ...condition, cause: "execution_owner_active", runId: handoffRunId } : condition,
        }, commentIds),
      });
    } else {
      await store.recordWait({ request, condition, nextAction, coalesce });
    }
    return { kind: "deferred", admitted: true };
  };
}
