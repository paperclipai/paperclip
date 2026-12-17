import { and, eq, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { cancelledAtDispatch, runOfTask } from "../fresh-continuation-eligibility.js";
import { queuedCommentIdsFromWakePayload } from "../issue-queued-comment-queue.js";
import { deliveredQueuedCommentIds, undeliveredLegacyUserCommentIds } from "../queued-comment-delivery.js";

export async function personInputAwaitsContinuation(db: Db, input: {
  companyId: string; issueId: string; agentId: string; sourceRunId?: string;
}): Promise<boolean> {
  const { companyId, issueId, agentId } = input;
  const issueKey = sql`${issueId}`;
  const [source] = await db.execute<{ id: string; finishedAt: string | null }>(sql`
    select held.id, held.finished_at as "finishedAt" from ${heartbeatRuns} held
    where held.company_id = ${companyId} and ${input.sourceRunId ? sql`held.id = ${input.sourceRunId}::uuid`
      : sql`${runOfTask("held", issueKey)} and not ${cancelledAtDispatch("held")}`}
    order by held.created_at desc, held.id desc limit 1`);
  if (!source) return false;
  const fromUser = eq(agentWakeupRequests.requestedByActorType, "user");
  const waiting = and(eq(agentWakeupRequests.status, "deferred_issue_execution"), isNull(agentWakeupRequests.runId));
  const rows = await db.select({ payload: agentWakeupRequests.payload, requestedAt: agentWakeupRequests.requestedAt,
    waiting: sql<boolean>`(${waiting})`, fromUser: sql<boolean>`coalesce(${fromUser}, false)`,
    fromChannel: sql<boolean>`exists (select 1 from chat_actions inbound where inbound.company_id = ${companyId}
      and inbound.id = agent_wakeup_requests.id and inbound.kind = 'inbound_wakeup')`,
  }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    sql`${agentWakeupRequests.payload}#>>'{taskRetry,initiatedBy}' is null`,
    or(waiting,
      and(fromUser, sql`${agentWakeupRequests.payload}->>'coalescedIntoFreshContinuationOf' = ${source.id}`, isNull(agentWakeupRequests.runId)),
      and(fromUser, sql`exists (select 1 from ${heartbeatRuns} held, ${heartbeatRuns} source
        where source.company_id = ${companyId} and source.id = ${source.id}::uuid
          and held.company_id = source.company_id and ${runOfTask("held", issueKey)} and ${cancelledAtDispatch("held")}
          and (held.created_at, held.id) > (source.created_at, source.id)
          and (held.id = ${agentWakeupRequests.runId} or held.wakeup_request_id = ${agentWakeupRequests.id}))`))));
  for (const row of rows) {
    if (!row.waiting) return true;
    if (row.payload?.taskRetry) {
      if (row.fromUser && (!source.finishedAt || row.requestedAt > new Date(source.finishedAt))) return true;
      continue;
    }
    const savedIds = queuedCommentIdsFromWakePayload(row.payload), commentId = row.payload?.commentId;
    const commentIds = savedIds.length || typeof commentId !== "string" ? savedIds : [commentId];
    if (!commentIds.length) {
      if (row.fromUser || row.fromChannel) return true;
      continue;
    }
    if ((await undeliveredLegacyUserCommentIds(db, companyId, issueId, agentId, commentIds)).length) return true;
    if (row.fromChannel && (await deliveredQueuedCommentIds(db, { companyId, issueId, agentId, commentIds })).size < commentIds.length) return true;
  }
  return false;
}
