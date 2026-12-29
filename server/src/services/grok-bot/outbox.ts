import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { dotAgentBindings, agentWakeupRequests, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { queuedCommentIdsFromRunContext } from "../../lib/queued-comment-context.js";
import { queuedCommentIdsFromWakePayload } from "../issue-queued-comment-queue.js";

const GROK_OUTBOX_CARRYOVER_CONTEXT_KEY = "grokOutboxCarryover";

export async function readGrokOutboxCarryover(db: Pick<Db, "select">, agentId: string, comment: typeof issueComments.$inferSelect) {
  if (!comment.authorUserId) return [];
  const generation = comment.conversationSessionGeneration ?? 0;
  const carryover = sql`${heartbeatRuns.contextSnapshot}->${GROK_OUTBOX_CARRYOVER_CONTEXT_KEY}::text`;
  const [previous] = await db.select({ carryover }).from(heartbeatRuns).innerJoin(issues, and(
    eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, heartbeatRuns.companyId),
    eq(issues.conversationAgentId, agentId), eq(issues.conversationUserId, comment.authorUserId),
    eq(issues.conversationSessionGeneration, generation),
  )).innerJoin(dotAgentBindings, and(
    eq(dotAgentBindings.companyId, heartbeatRuns.companyId), eq(dotAgentBindings.agentId, agentId),
    eq(dotAgentBindings.operatorId, comment.authorUserId), eq(dotAgentBindings.providerKind, "grok_bot"),
    isNull(dotAgentBindings.revokedAt), eq(dotAgentBindings.status, "ready"),
    sql`(${carryover})->>'bindingId' = ${dotAgentBindings.id}::text`,
    sql`(${carryover})->>'bindingGeneration' = ${dotAgentBindings.generation}::text`,
  )).where(and(
    eq(heartbeatRuns.companyId, comment.companyId), eq(heartbeatRuns.nativeIssueId, comment.issueId),
    eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.driverKind, "grok_bot_mcp"),
    sql`${heartbeatRuns.contextSnapshot}->'conversationSessionGeneration' = to_jsonb(${generation}::integer)`,
    sql`(${carryover})->'outboxCommentIds' @> ${JSON.stringify([comment.id])}::jsonb`,
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  return queuedCommentIdsFromRunContext(previous?.carryover);
}

export async function deferRecordedGrokOutboxReply(tx: Pick<Db, "select" | "update">,
  binding: Pick<typeof dotAgentBindings.$inferSelect, "id" | "companyId" | "agentId" | "generation" | "operatorId">,
  assignmentId: string, run: typeof heartbeatRuns.$inferSelect, originalId: string, outboxCommentIds: string[]) {
  const consumed = await tx.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, binding.companyId), eq(agentWakeupRequests.agentId, binding.agentId),
    eq(agentWakeupRequests.status, "coalesced"), eq(agentWakeupRequests.runId, run.id),
    eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.requestedByActorId, binding.operatorId),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${run.nativeIssueId}`,
    sql`${agentWakeupRequests.payload}->>'dotAssignmentFollowUp' = ${assignmentId}`,
  )).orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id);
  const wakeCommentIds = [...new Set([
    ...queuedCommentIdsFromRunContext(run.contextSnapshot), originalId,
    ...consumed.flatMap(row => queuedCommentIdsFromWakePayload(row.payload)),
  ])];
  const carryover = { skipIssueComment: true, [GROK_OUTBOX_CARRYOVER_CONTEXT_KEY]: {
    bindingId: binding.id, bindingGeneration: binding.generation, outboxCommentIds, wakeCommentIds,
  } };
  await tx.update(heartbeatRuns).set({
    contextSnapshot: sql`${heartbeatRuns.contextSnapshot} || ${JSON.stringify(carryover)}::jsonb`,
  }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, binding.companyId),
    eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "running")));
}
