import {
  agents, agentWakeupRequests as wakes, dotAgentBindings as bindings, heartbeatRuns as runs, issueAttachments,
  issueComments as comments, issues, type Db,
} from "@paperclipai/db";
import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { isUuidLike } from "@paperclipai/shared";
import { inUuidArray, textAsUuid } from "../../database-id-filter.js";
import { currentChatResetCondition, JS_TRIM_WHITESPACE_CHARS } from "../../services/current-chat-message.js";
import { availableDuetOperators } from "../../services/external-bot-authority.js";
import { executionRecoveryWait } from "../../services/deferred-execution-wait.js";
import { issueTreeControlService } from "../../services/issue-tree-control.js";
import { recordedUserStop, userStopBoundaryAt } from "../../services/run-cancellation.js";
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

export function duetResetCommandSql() {
  const context = runs.contextSnapshot;
  return sql<boolean>`case when ${context}->>'source' = 'issue.comment' then exists (
    select 1 from ${comments}
    join ${issues} on ${issues.companyId} = ${comments.companyId} and ${issues.id} = ${comments.issueId}
    join ${wakes} on ${wakes.companyId} = ${comments.companyId}
    where ${runs.status} = 'queued' and ${runs.startedAt} is null and ${runs.runtimeMode} = 'legacy'
      and ${runs.invocationSource} = 'on_demand' and ${runs.triggerDetail} = 'manual'
      and ${runs.retryOfRunId} is null and ${runs.nativeIssueId} is null and ${runs.resultJson} is null
      and ${comments.companyId} = ${runs.companyId} and ${comments.issueId} = ${runs.issueId}
      and ${issues.conversationAgentId} = ${runs.agentId} and ${issues.conversationUserId} is not null
      and ${comments.id} = ${textAsUuid(sql`${context}->>'wakeCommentId'`)}
      and (${context}->>'duetResetBindingId' is not null or ${comments.metadata}->'duetReset' is not null
        or ${comments.createdAt} <> ${comments.updatedAt})
      and btrim(${comments.body}, ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
      and ${wakes.agentId} = ${runs.agentId} and ${wakes.id} = ${runs.wakeupRequestId}
      and ${wakes.runId} = ${runs.id} and ${wakes.status} = 'queued'
      and ${wakes.source} = 'on_demand' and ${wakes.triggerDetail} = 'manual' and ${wakes.coalescedCount} = 0
      and ${wakes.reason} in ('issue_commented', 'issue_execution_promoted')
      and ${wakes.idempotencyKey} = 'conversation-comment:' || (${context}->>'wakeCommentId')
      and ${wakes.payload}->'_paperclipWakeContext' = ${context}
      and ${context} - 'projectId' - 'duetResetBindingId' = jsonb_build_object(
        'source', 'issue.comment', 'issueId', ${runs.issueId}, 'taskId', ${runs.issueId}, 'taskKey', ${runs.issueId},
        'commentId', ${comments.id}, 'wakeCommentId', ${comments.id}, 'wakeCommentIds', jsonb_build_array(${comments.id}),
        'wakeReason', 'issue_commented', 'wakeSource', 'on_demand', 'wakeTriggerDetail', 'manual')
  ) else false end`;
}

export async function queuedDuetResets(db: Db, companyId: string, agentId: string, runIds: string[]) {
  if (!runIds.length) return new Set<string>();
  const rows = await db.select({ id: runs.id }).from(runs).where(and(
    eq(runs.companyId, companyId), eq(runs.agentId, agentId), inUuidArray(runs.id, runIds), duetResetCommandSql(),
  ));
  return new Set(rows.map(row => row.id));
}

export async function lockDuetReset(tx: Db, run: typeof runs.$inferSelect, commentId: string, bindingId: string)
  : Promise<"apply" | "discard" | "retry"> {
  const { companyId, agentId, issueId } = run;
  if (!issueId || run.contextSnapshot?.wakeCommentId !== commentId) return "retry";
  const [comment] = await tx.select({ id: comments.id }).from(comments).where(and(
    eq(comments.companyId, companyId), eq(comments.issueId, issueId), eq(comments.id, commentId),
  )).for("update");
  if (!comment || !(await queuedDuetResets(tx, companyId, agentId, [run.id])).has(run.id)) return "retry";
  const [binding] = await tx.select().from(bindings).where(and(
    eq(bindings.id, bindingId), eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
    duetDirectReadySql(bindings.id, bindings.grantId),
  )).for("update");
  if (!binding) return "retry";
  const operator = (await availableDuetOperators(tx, companyId, [agentId])).get(agentId);
  if (operator?.bindingId !== binding.id || !await duetCanReadRun(tx, binding, run)) return "retry";
  if (await issueTreeControlService(tx).getActivePauseHoldGate(companyId, issueId)) return "retry";
  const projectId = run.contextSnapshot.projectId;
  if (run.contextSnapshot.duetResetBindingId !== binding.id || run.responsibleUserId !== binding.operatorId) return "discard";
  if (projectId != null && (typeof projectId !== "string" || projectId !== projectId.trim() || !isUuidLike(projectId))) return "discard";
  const wait = sql`(${wakes.payload}->'executionWait')`;
  const current = await tx.select({
    createdAt: comments.createdAt, status: runs.status, finishedAt: runs.finishedAt,
    resultJson: sql<Record<string, unknown>>`jsonb_build_object('cancellation', ${runs.resultJson}->'cancellation')`,
  }).from(comments)
    .innerJoin(issues, and(eq(issues.id, comments.issueId), eq(issues.companyId, comments.companyId)))
    .innerJoin(wakes, and(eq(wakes.companyId, issues.companyId), eq(wakes.agentId, agentId), eq(wakes.runId, run.id)))
    .leftJoin(runs, and(
      eq(runs.companyId, issues.companyId), eq(runs.agentId, agentId), eq(runs.issueId, issues.id),
      inArray(runs.status, ["cancelled", "failed"]), gte(runs.finishedAt, comments.createdAt),
      sql`${runs.errorCode} is distinct from 'conversation_reset_superseded'`,
    ))
    .where(and(
      eq(comments.companyId, companyId), eq(comments.issueId, issueId), eq(comments.id, commentId),
      eq(issues.conversationAgentId, agentId), eq(issues.assigneeAgentId, agentId),
      eq(issues.conversationUserId, binding.operatorId), eq(comments.authorUserId, binding.operatorId),
      eq(wakes.id, run.wakeupRequestId!), eq(wakes.requestedByActorType, "user"), eq(wakes.requestedByActorId, binding.operatorId),
      currentChatResetCondition(issues.conversationSessionGeneration),
      typeof projectId === "string" ? eq(issues.projectId, projectId) : isNull(issues.projectId),
      sql`(${issues.executionRunId} is null or ${issues.executionRunId} = ${run.id}) and ${issues.checkoutRunId} is null
        and (not (${wakes.payload} ? 'executionWait') or (
          ${wakes.reason} = 'issue_execution_promoted'
          and ${wait} @> ${JSON.stringify(executionRecoveryWait())}::jsonb
          and ${wait}->>'recoveryActionId' is null
          and (not (${wait} ? 'issueId') or ${wait}->>'issueId' = ${issues.id}::text)))
        and ${wakes.payload} - '_paperclipWakeContext' - 'grokChatFollowUpRunId' - 'executionWait' = jsonb_build_object(
          'issueId', ${issues.id}, 'commentId', ${comments.id},
          'interactionOrigin', jsonb_build_object('actorType', 'user', 'actorId', ${issues.conversationUserId}))
        and ${comments.clientRequestId} is not null and ${comments.replyToCommentId} is null and ${comments.presentation} is null
        and ${comments.metadata} - 'pageContext' = ${JSON.stringify({ version: 1, sections: [],
          duetReset: { bindingId: binding.id, generation: binding.generation, operatorId: binding.operatorId } })}::jsonb
        and (not (${comments.metadata} ? 'pageContext') or jsonb_typeof(${comments.metadata}->'pageContext') = 'object')
        and ${comments.schemaBlocks} = '[]'::jsonb and ${comments.kvLabels} = '{}'::jsonb
        and not exists (select 1 from ${issueAttachments} where ${issueAttachments.companyId} = ${issues.companyId}
          and ${issueAttachments.issueCommentId} = ${comments.id})`,
    ));
  if (!current.length) return "discard";
  for (const { createdAt, status, finishedAt, resultJson } of current) {
    if (!status || !finishedAt || (status === "failed" && !recordedUserStop({ status, resultJson }))) continue;
    const boundary = userStopBoundaryAt({ status, finishedAt, resultJson });
    if (!boundary || boundary >= createdAt) return "discard";
  }
  return "apply";
}
