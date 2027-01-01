import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, chatActions, heartbeatRuns, issueComments, issueRecoveryActions, type Db } from "@paperclipai/db";
import { textAsUuid } from "../../../database-id-filter.js";
import { parseObject } from "../../../adapters/utils.js";
import { queuedCommentIdsFromRunContext, withQueuedCommentIdsInRunContext, withQueuedCommentIdsInWakePayload } from "../../../lib/queued-comment-context.js";
import { notifyDeferredExecutionWork } from "../../../services/deferred-execution-notifications.js";
import { executionRecoveryWait } from "../../../services/deferred-execution-wait.js";
import { isUserCommentContinuationReason } from "../../../services/explicit-native-continuation.js";
import { isPreDispatchExecutionWaitVerified } from "../../../services/pre-dispatch-execution-wait.js";
import { undeliveredPersonCommentIds } from "../../../services/queued-comment-delivery.js";
import { recordedUserStop, userStopBoundaryAt } from "../../../services/run-cancellation.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

const text = (value: unknown) => typeof value === "string" && value ? value : null;

export async function saveRefusedPersonMessages(tx: Db, run: HeartbeatRun, issueId: string, now: Date): Promise<void> {
  if (!await isPreDispatchExecutionWaitVerified(tx, run)) return;
  const stops = await tx.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt, resultJson: heartbeatRuns.resultJson })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, run.companyId), inArray(heartbeatRuns.status, ["cancelled", "failed"]),
      or(eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.issueId, issueId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`),
      sql`${heartbeatRuns.resultJson}->'cancellation'->'initiator'->>'type' = 'user'`))
    .then(rows => rows.filter(stop => recordedUserStop(stop)));
  const [hold] = await tx.select({ evidence: issueRecoveryActions.evidence }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.id, textAsUuid(sql`${text(parseObject(run.resultJson?.executionWait).recoveryActionId)}::text`))));
  const heldRunId = hold?.evidence.runId ?? hold?.evidence.sourceRunId;
  if (!stops.some(stop => stop.id === heldRunId)) return;
  const stoppedAt = Math.max(...stops.map(stop => userStopBoundaryAt(stop)?.getTime() ?? Number.POSITIVE_INFINITY));
  const receipts = await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
    eq(agentWakeupRequests.runId, run.id), inArray(agentWakeupRequests.status, ["queued", "claimed", "coalesced"]),
    inArray(agentWakeupRequests.requestedByActorType, ["user", "system"]),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    sql`not (${agentWakeupRequests.payload} ?| array['taskRetry', 'githubSteering'])`,
  )).orderBy(agentWakeupRequests.requestedAt, agentWakeupRequests.id).for("update");
  const [ownWake] = run.wakeupRequestId ? await tx.select({ actor: agentWakeupRequests.requestedByActorType }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.runId, run.id))) : [];
  const recorded: Array<{ receipt: typeof receipts[number]; payload: Record<string, unknown>; context: Record<string, unknown>; commentId: string; wakeReason: string }> = [];
  for (const receipt of receipts) {
    const { coalescedIntoWakeupRequestId: _joined, ...payload } = parseObject(receipt.payload);
    const context = parseObject(payload._paperclipWakeContext);
    const commentId = text(payload.commentId) ?? text(payload.wakeCommentId) ?? text(context.wakeCommentId);
    const wakeReason = text(context.wakeReason);
    if (!commentId || !wakeReason || !receipt.requestedByActorId) continue;
    const [comment] = await tx.select().from(issueComments).where(and(
      eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId), eq(issueComments.id, commentId),
      isNull(issueComments.deletedAt), isNull(issueComments.createdByRunId)));
    if (!comment?.body.trim() || comment.createdAt.getTime() <= stoppedAt) continue;
    if (receipt.idempotencyKey?.startsWith("chat-inbound:")) {
      const [source] = await tx.select({ id: chatActions.id }).from(chatActions).where(and(
        eq(chatActions.companyId, run.companyId), eq(chatActions.id, receipt.id), eq(chatActions.kind, "inbound_wakeup"),
        sql`${chatActions.payload}->>'issueId' = ${issueId}`, sql`${chatActions.payload}->>'commentId' = ${commentId}`,
        sql`${chatActions.payload}->>'agentId' = ${run.agentId}`,
        sql`${chatActions.payload}->>'requestedByActorType' = ${receipt.requestedByActorType}`,
        sql`${chatActions.payload}->>'requestedByActorId' = ${receipt.requestedByActorId}`));
      if (!source) continue;
    } else if (receipt.requestedByActorType !== "user" || comment.authorType !== "user" ||
        comment.authorUserId !== receipt.requestedByActorId || !isUserCommentContinuationReason(wakeReason)) continue;
    recorded.push({ receipt, payload, context, commentId, wakeReason });
  }
  const complete = ownWake?.actor === "agent" || Boolean(ownWake) && queuedCommentIdsFromRunContext(run.contextSnapshot)
    .every(id => recorded.some(message => message.commentId === id));
  for (const { receipt, payload, context, commentId, wakeReason } of recorded) {
    if (!complete && !receipt.idempotencyKey?.startsWith("chat-inbound:")) continue;
    if (!(await undeliveredPersonCommentIds(tx, run.companyId, issueId, run.agentId, [commentId])).length) continue;
    await notifyDeferredExecutionWork(tx, { companyId: run.companyId, requestId: receipt.id });
    await tx.update(agentWakeupRequests).set({
      status: "deferred_issue_execution", runId: null, claimedAt: null, finishedAt: null, error: null, reason: wakeReason, updatedAt: now,
      payload: withQueuedCommentIdsInWakePayload({ ...payload,
        _paperclipWakeContext: withQueuedCommentIdsInRunContext(context, [commentId]),
        executionWait: { ...parseObject(run.resultJson?.executionWait), ...executionRecoveryWait() } }, [commentId]),
    }).where(and(eq(agentWakeupRequests.id, receipt.id), eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.runId, run.id)));
  }
}
