import {
  agents, agentWakeupRequests as wakes, dotAgentBindings as bindings, heartbeatRuns as runs, issueAttachments,
  issueComments as comments, issues, type Db,
} from "@paperclipai/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { isUuidLike } from "@paperclipai/shared";
import { inUuidArray, textAsUuid } from "../../database-id-filter.js";
import { currentChatResetCondition } from "../../services/current-chat-message.js";
import { availableDuetOperators } from "../../services/external-bot-authority.js";
import { issueTreeControlService } from "../../services/issue-tree-control.js";
import { duetCanReadRun } from "./duet-authority.js";
import { duetDirectReadySql } from "./duet.js";

export async function duetResetMetadata(db: Db, agent: typeof agents.$inferSelect | null | undefined, userId: string) {
  if (agent?.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== "claude_duet") return null;
  const bindingId = agent.adapterConfig.externalBindingId;
  if (typeof bindingId !== "string" || !isUuidLike(bindingId)) return null;
  const [duetReset] = await db.select({
    bindingId: bindings.id, generation: bindings.generation, operatorId: bindings.operatorId,
  }).from(bindings).where(and(
    eq(bindings.companyId, agent.companyId), eq(bindings.agentId, agent.id), eq(bindings.id, bindingId),
    eq(bindings.providerKind, "claude_duet"), eq(bindings.status, "ready"), isNull(bindings.revokedAt),
    eq(bindings.operatorId, userId),
  ));
  return duetReset ? { version: 1 as const, sections: [], duetReset } : null;
}

export async function canResumeDuetReset(tx: Db, agentId: string, comment: typeof comments.$inferSelect) {
  const { companyId, authorUserId } = comment;
  const stamp = comment.metadata?.duetReset;
  const [agent] = await tx.select({ provider: sql<string>`${agents.adapterConfig}->>'provider'` }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  if (!stamp) return agent?.provider !== "claude_duet";
  if (stamp.operatorId !== authorUserId || agent?.provider !== "claude_duet") return false;
  const [current] = await tx.select({ id: bindings.id }).from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.agentId, agentId), eq(bindings.operatorId, stamp.operatorId),
    eq(bindings.id, stamp.bindingId), duetDirectReadySql(bindings.id, bindings.grantId, stamp.generation),
  )).for("update");
  return !!current && (await availableDuetOperators(tx, companyId, [agentId])).get(agentId)?.bindingId === current.id;
}

export function localDuetResetSql() {
  const context = runs.contextSnapshot;
  return sql<boolean>`case when ${context} ->> 'duetResetBindingId' is not null then exists (
    select 1 from ${issues}
    join ${comments} on ${comments.issueId} = ${issues.id} and ${comments.companyId} = ${issues.companyId}
    join ${wakes} on ${wakes.companyId} = ${issues.companyId} and ${wakes.agentId} = ${issues.conversationAgentId}
    join ${bindings} on ${bindings.companyId} = ${issues.companyId} and ${bindings.agentId} = ${issues.conversationAgentId}
    where ${runs.status} = 'queued' and ${runs.startedAt} is null and ${runs.runtimeMode} = 'legacy'
      and ${runs.invocationSource} = 'on_demand' and ${runs.triggerDetail} = 'manual'
      and ${runs.retryOfRunId} is null and ${runs.nativeIssueId} is null and ${runs.resultJson} is null
      and ${issues.id} = ${runs.issueId} and ${issues.companyId} = ${runs.companyId}
      and ${issues.projectId}::text is not distinct from ${context}->>'projectId'
      and ${issues.conversationAgentId} = ${runs.agentId} and ${issues.assigneeAgentId} = ${runs.agentId}
      and (${issues.executionRunId} is null or ${issues.executionRunId} = ${runs.id}) and ${issues.checkoutRunId} is null
      and not exists (select 1 from ${runs} stopped where stopped.company_id = ${runs.companyId}
        and stopped.agent_id = ${runs.agentId} and stopped.issue_id = ${issues.id}
        and stopped.status = 'cancelled' and stopped.finished_at >= ${comments.createdAt})
      and ${issues.conversationUserId} = ${bindings.operatorId} and ${runs.responsibleUserId} = ${bindings.operatorId}
      and ${bindings.id}::text = ${context}->>'duetResetBindingId' and ${duetDirectReadySql(bindings.id, bindings.grantId)}
      and ${wakes.id} = ${runs.wakeupRequestId} and ${wakes.runId} = ${runs.id} and ${wakes.status} = 'queued'
      and ${wakes.source} = 'on_demand' and ${wakes.triggerDetail} = 'manual' and ${wakes.coalescedCount} = 0
      and ${wakes.reason} in ('issue_commented', 'issue_execution_promoted')
      and ${wakes.requestedByActorType} = 'user' and ${wakes.requestedByActorId} = ${bindings.operatorId}
      and ${wakes.idempotencyKey} = 'conversation-comment:' || ${comments.id}::text
      and ${wakes.payload} - '_paperclipWakeContext' - 'grokChatFollowUpRunId' = jsonb_build_object(
        'issueId', ${issues.id}, 'commentId', ${comments.id},
        'interactionOrigin', jsonb_build_object('actorType', 'user', 'actorId', ${bindings.operatorId}))
      and ${wakes.payload}->'_paperclipWakeContext' = ${context}
      and ${context} - 'projectId' = jsonb_build_object(
        'source', 'issue.comment', 'issueId', ${issues.id}, 'taskId', ${issues.id}, 'taskKey', ${issues.id},
        'commentId', ${comments.id}, 'wakeCommentId', ${comments.id}, 'wakeCommentIds', jsonb_build_array(${comments.id}),
        'wakeReason', 'issue_commented', 'wakeSource', 'on_demand', 'wakeTriggerDetail', 'manual',
        'duetResetBindingId', ${bindings.id})
      and ${comments.id} = ${textAsUuid(sql`${context}->>'wakeCommentId'`)}
      and ${currentChatResetCondition(issues.conversationSessionGeneration)}
      and ${comments.authorUserId} = ${bindings.operatorId} and ${comments.clientRequestId} is not null
      and ${comments.metadata} - 'pageContext' = jsonb_build_object('version', 1, 'sections', '[]'::jsonb,
        'duetReset', jsonb_build_object('bindingId', ${bindings.id}, 'generation', ${bindings.generation}, 'operatorId', ${bindings.operatorId}))
      and (not (${comments.metadata} ? 'pageContext') or jsonb_typeof(${comments.metadata}->'pageContext') = 'object')
      and ${comments.replyToCommentId} is null and ${comments.presentation} is null
      and ${comments.schemaBlocks} = '[]'::jsonb and ${comments.kvLabels} = '{}'::jsonb
      and not exists (select 1 from ${issueAttachments} where ${issueAttachments.companyId} = ${issues.companyId}
        and ${issueAttachments.issueCommentId} = ${comments.id})
  ) else false end`;
}

export async function queuedDuetResets(db: Db, companyId: string, agentId: string, runIds: string[]) {
  if (!runIds.length) return new Set<string>();
  const rows = await db.select({ id: runs.id }).from(runs).where(and(
    eq(runs.companyId, companyId), eq(runs.agentId, agentId), inUuidArray(runs.id, runIds), localDuetResetSql(),
  ));
  return new Set(rows.map(row => row.id));
}

export async function lockDuetReset(tx: Db, run: typeof runs.$inferSelect, commentId: string, bindingId: string) {
  if (!run.issueId || run.contextSnapshot?.wakeCommentId !== commentId) return false;
  const [comment] = await tx.select({ id: comments.id }).from(comments).where(and(
    eq(comments.companyId, run.companyId), eq(comments.issueId, run.issueId), eq(comments.id, commentId),
  )).for("update");
  if (!comment) return false;
  const [binding] = await tx.select().from(bindings).where(and(
    eq(bindings.id, bindingId), eq(bindings.companyId, run.companyId), eq(bindings.agentId, run.agentId),
  )).for("update");
  if (!binding || run.contextSnapshot?.duetResetBindingId !== binding.id) return false;
  const operator = (await availableDuetOperators(tx, run.companyId, [run.agentId])).get(run.agentId);
  if (operator?.bindingId !== binding.id || !await duetCanReadRun(tx, binding, run)) return false;
  if (await issueTreeControlService(tx).getActivePauseHoldGate(run.companyId, run.issueId)) return false;
  return (await queuedDuetResets(tx, run.companyId, run.agentId, [run.id])).has(run.id);
}
