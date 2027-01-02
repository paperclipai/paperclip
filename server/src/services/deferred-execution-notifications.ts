import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

export type DeferredExecutionScope = { companyId: string; requestId?: string; immediate?: boolean };
export type DeferredReceiptRecoveryOptions = {
  companyId?: string;
  requestId?: string;
  onError?: (error: unknown) => void;
  onDeferredDeadline?: (at: number) => void;
};

const ASSIGNMENT_WAKE_REASON = "issue_assigned";
const EXECUTION_STAGE_SOURCE = "issue.execution_stage";

export const assignmentWakePayloadSql =
  sql`(${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' = ${ASSIGNMENT_WAKE_REASON}
    or ${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,source}' = ${EXECUTION_STAGE_SOURCE})`;

export function isAssignmentWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  const context = payload?._paperclipWakeContext;
  if (!context || typeof context !== "object" || Array.isArray(context)) return false;
  const { wakeReason, source } = context as Record<string, unknown>;
  return wakeReason === ASSIGNMENT_WAKE_REASON || source === EXECUTION_STAGE_SOURCE;
}

function hint(scope: DeferredExecutionScope) {
  return JSON.stringify({
    companyId: scope.companyId,
    requestId: scope.requestId,
    ...(scope.immediate ? { immediate: true } : {}),
  });
}

export async function notifyDeferredExecutionWork(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.deferredExecutionReceipts, hint(scope));
}

/** The last gate holding one issue's saved wakes cleared (its run reached a
 * terminal status or released its environment). Hint each saved wake by id: a
 * company hint can wait out the worker's reconstruction interval, which left
 * a delivered-looking task with an unread message. */
export async function notifyDeferredWakesForIssue(tx: object, scope: { companyId: string; issueId: string }) {
  const wakes = await (tx as Pick<Db, "select">).select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, scope.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${scope.issueId}`,
  )).limit(25);
  for (const wake of wakes) await notifyDeferredExecutionWork(tx, { companyId: scope.companyId, requestId: wake.id, immediate: true });
}

export async function notifyNativeStatusWakeWork(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeStatusWakeIntents, hint(scope));
}

export async function notifyTaskRetrySettlement(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.taskRetryReceiptSettlement, hint(scope));
}

const PENDING_PREPARATION_CONTINUATION_NEGATIVE_TTL_MS = 10_000;
const MAX_NEGATIVE_CACHE_ENTRIES = 512;
const emptyPreparationContinuationUntil = new Map<string, number>();

export function invalidatePendingPreparationContinuationCache(companyId?: string) {
  if (!companyId) {
    emptyPreparationContinuationUntil.clear();
    return;
  }
  emptyPreparationContinuationUntil.delete(companyId);
  emptyPreparationContinuationUntil.delete("*");
}

export async function notifyDeferredExecutionEligibility(tx: object, scope?: { companyId: string }) {
  // Only an actual continuation obligation may wake this passive worker.
  // Empty eligibility hints during idle drain must not keep maintenance active.
  // Avoid scanning issue_recovery_actions on every hot write when a company
  // recently had no pending interrupted-preparation continuations.
  const cacheKey = scope?.companyId ?? "*";
  const now = Date.now();
  const cachedEmptyUntil = emptyPreparationContinuationUntil.get(cacheKey);
  if (cachedEmptyUntil === undefined || now >= cachedEmptyUntil) {
    const pending = await (tx as Pick<Db, "execute">).execute<{ pendingPreparationContinuation: boolean }>(sql`
      select exists (select 1 from issue_recovery_actions
        where evidence ? 'systemRecovery' and evidence#>>'{systemRecovery,state}' = 'complete'
          and evidence->>'bootstrapPreparationSettledAt' is not null
          and coalesce(evidence->>'bootstrapPreparationContinuation', 'pending') in ('pending', 'deferred')
          ${scope ? sql`and company_id = ${scope.companyId}::uuid` : sql``}
      ) as "pendingPreparationContinuation"`);
    if (pending[0]?.pendingPreparationContinuation === true) {
      emptyPreparationContinuationUntil.delete(cacheKey);
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.workspaceRecovery, scope ? JSON.stringify({ companyId: scope.companyId }) : "*");
    } else {
      if (emptyPreparationContinuationUntil.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
        emptyPreparationContinuationUntil.clear();
      }
      emptyPreparationContinuationUntil.set(cacheKey, now + PENDING_PREPARATION_CONTINUATION_NEGATIVE_TTL_MS);
    }
  }
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeProcessSessions, scope ? JSON.stringify({ companyId: scope.companyId }) : "*");
  if (scope) {
    await notifyDeferredExecutionWork(tx, scope);
    await notifyNativeStatusWakeWork(tx, scope);
  } else {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.deferredExecutionReceipts, "*");
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeStatusWakeIntents, "*");
  }
}
