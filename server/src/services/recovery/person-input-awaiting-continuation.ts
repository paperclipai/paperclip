import { and, eq, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { cancelledAtDispatch, runOfTask } from "../fresh-continuation-eligibility.js";
import { preDispatchResourceWaitSql } from "../pre-dispatch-execution-evidence.js";
import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "../issue-queued-comment-queue.js";
import { undeliveredPersonCommentIds } from "../queued-comment-delivery.js";

export async function personInputAwaitsContinuation(db: Db, input: {
  companyId: string; issueId: string; agentId: string; sourceRunId?: string;
}): Promise<boolean> {
  const { companyId, issueId, agentId } = input;
  const issueKey = sql`${issueId}`;
  const [source] = await db.execute<{ id: string; finishedAt: string | null }>(sql`
    select held.id, held.finished_at as "finishedAt" from ${heartbeatRuns} held
    where held.company_id = ${companyId} and ${input.sourceRunId ? sql`held.id = ${input.sourceRunId}::uuid`
      : sql`${runOfTask("held", issueKey)} and not (${cancelledAtDispatch("held")} or ${preDispatchResourceWaitSql("held")})`}
    order by held.created_at desc, held.id desc limit 1`);
  if (!source) return false;
  const rows = await db.select({ reason: agentWakeupRequests.reason, payload: agentWakeupRequests.payload, requestedAt: agentWakeupRequests.requestedAt,
    actor: agentWakeupRequests.requestedByActorType, refusedContext: heartbeatRuns.contextSnapshot,
  }).from(agentWakeupRequests).leftJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, agentWakeupRequests.companyId), eq(heartbeatRuns.id, agentWakeupRequests.runId)))
    .where(and(eq(agentWakeupRequests.companyId, companyId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
      or(and(isNull(agentWakeupRequests.runId), or(sql`${agentWakeupRequests.status} in ('deferred_issue_execution', 'coalesced')`,
        and(eq(agentWakeupRequests.status, "skipped"), eq(agentWakeupRequests.reason, "execution_reconciliation_required")))),
      sql`exists (select 1 from ${heartbeatRuns} held, ${heartbeatRuns} source
        where source.company_id = ${companyId} and source.id = ${source.id}::uuid
          and held.company_id = source.company_id and held.id = ${agentWakeupRequests.runId}
          and ${runOfTask("held", issueKey)} and ${cancelledAtDispatch("held")}
          and (held.created_at, held.id) > (source.created_at, source.id))`)));
  const commentIds = new Set<string>();
  for (const row of rows) {
    const afterSource = !source.finishedAt || row.requestedAt > new Date(source.finishedAt);
    const retry = row.payload?.taskRetry as { initiatedBy?: string } | undefined;
    if (retry || row.reason === "task_retry") {
      if (retry && !retry.initiatedBy && row.actor === "user" && afterSource) return true;
      continue;
    }
    const ids = [...queuedCommentIdsFromWakePayload(row.payload), ...queuedCommentIdsFromRunContext(row.refusedContext),
      row.payload?.commentId, row.payload?.wakeCommentId].filter((id): id is string => typeof id === "string");
    if (!ids.length && row.actor === "user" && afterSource) return true;
    for (const id of ids) commentIds.add(id);
  }
  return (await undeliveredPersonCommentIds(db, companyId, issueId, agentId, [...commentIds])).length > 0;
}
