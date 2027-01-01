import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  agents, agentWakeupRequests, dotAgentBindings, dotRunnerAssignments, environmentLeases, externalAgentHolds,
  heartbeatRunEvents, heartbeatRuns, issueComments, issues, museAgentBindings, museRunnerAssignments,
  nativeRunFinalizations, nativeRunResults, type Db,
} from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "../../lib/queued-comment-context.js";
import { claimedAdapterType } from "../../services/conversation-continuation.js";
import { directChatCommentCondition } from "../../services/dot-assignment-follow-up.js";
import { providerTurnWorkEventCondition } from "../../services/execution-blocker.js";
import { failedPreparationOwnsBoundedRetry } from "../../services/failed-preparation-retry.js";
import { legacySourceProcessSettled } from "../../services/heartbeat/legacy-process-settlement.js";
import { legacyControllerBootId } from "../../services/legacy-controller-lease.js";
import { PLUGIN_WORKER_UNAVAILABLE_CODE } from "../../services/plugin-worker-unavailable-error.js";
import { executionStartedEventPredicate } from "../../services/pre-dispatch-execution-evidence.js";
import { connectionContinuationPendingResponse } from "../../services/satisfied-connection-intents.js";
import { externalOverlapSubqueriesSql, extractSingleSqlRow, withExternalAdmissionGuard, type ExternalAdmissionTransaction, type resolveExternalOverlapCheck } from "./admission.js";
import { assignmentStopFieldsSql, assignmentStopRequested } from "./dot-assignment-fencing.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

const fencedProviders = ["openai_dot", "claude_duet", "muse"];

export function requiresExternalRetryFence(run: Run, agent: Agent) {
  const input = parseObject(run.runnerProfileJson?.nativeExecutionInput);
  return fencedProviders.includes(String(agent.adapterConfig?.provider))
    || fencedProviders.includes(String(parseObject(input.provider).kind));
}

export async function externalChatPreparationStop(tx: ExternalAdmissionTransaction, run: Run, result: Run["resultJson"]) {
  if (!assignmentStopRequested(result)) return null;
  const [stop] = await tx.select({ fields: assignmentStopFieldsSql }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.companyId, run.companyId), eq(agents.id, heartbeatRuns.agentId)))
    .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId),
      inArray(sql`${agents.adapterConfig}->>'provider'`, fencedProviders)));
  return stop?.fields;
}

export function isExternalChatPreparationFailure(run: Run) {
  return run.errorCode === PLUGIN_WORKER_UNAVAILABLE_CODE && failedPreparationOwnsBoundedRetry(run)
    && run.executionStage === "preparing" && claimedAdapterType(run) === "paperclip_runner"
    && run.scopeKind === "issue" && !!run.issueId && run.issueId === run.contextSnapshot?.issueId
    && run.contextSnapshot.conversationMode === true && run.contextSnapshot.source === "issue.comment"
    && !run.contextSnapshot.explicitUserContinuation && !assignmentStopRequested(run.resultJson)
    && run.runtimeModeResolvedAt === null && run.nativeIssueId === null && run.nativePhase === null && run.driverKind === null
    && run.sessionIdAfter === null && run.processPid === null && run.processGroupId === null && run.processStartedAt === null
    && run.executionControlDeadlineAt === null && run.nativeSourceCursors === null
    && !["nativeExecutionInput", "nativeWorkspaceSync", "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"]
      .some(key => Object.hasOwn(run.runnerProfileJson ?? {}, key))
    && !!run.controllerBootId && !!run.startedAt && !!run.finishedAt && run.startedAt <= run.finishedAt;
}

function preparationOwnedOrSettled(run: Run) {
  if (run.controllerLeaseExpiresAt === null) return legacySourceProcessSettled(run);
  return run.controllerBootId === legacyControllerBootId && run.controllerLeaseExpiresAt > new Date()
    && run.legacyProcessSettlement === null && run.resultJson?.autoRetryDecisionPending === true;
}

export async function canRetryExternalChatPreparation(tx: ExternalAdmissionTransaction, run: Run, agent: Agent) {
  const { companyId, agentId, issueId, responsibleUserId: operatorId } = run;
  const { provider } = agent.adapterConfig;
  const key = provider === "muse" ? "museBindingId" : provider === "openai_dot" ? "dotBindingId" : "externalBindingId";
  const bindingId = agent.adapterConfig[key];
  const [commentId, extra] = queuedCommentIdsFromRunContext(run.contextSnapshot);
  if (!issueId || !operatorId || !commentId || !isCanonicalUuid(commentId) || extra
    || typeof bindingId !== "string" || !isCanonicalUuid(bindingId)
    || (provider !== "muse" && provider !== "openai_dot" && provider !== "claude_duet")) return false;

  return withExternalAdmissionGuard(tx, companyId, agentId, async () => {
    const binding = provider === "muse" ? museAgentBindings : dotAgentBindings;
    const [chat] = await tx.select({ issue: issues }).from(issues)
      .innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, agentId),
        eq(agents.adapterType, "paperclip_runner"), sql`${agents.adapterConfig}->>'provider' = ${provider}`,
        sql`${agents.adapterConfig}->>${key}::text = ${bindingId}`))
      .innerJoin(binding, and(eq(binding.companyId, companyId), eq(binding.agentId, agentId), eq(binding.id, bindingId),
        eq(binding.operatorId, operatorId), eq(binding.status, "ready"), isNull(binding.revokedAt),
        provider === "muse" ? undefined : eq(dotAgentBindings.providerKind, provider)))
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId), eq(issues.executionRunId, run.id),
        or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, run.id)), eq(issues.status, "in_progress"),
        eq(issues.assigneeAgentId, agentId), eq(issues.conversationAgentId, agentId),
        eq(issues.conversationUserId, operatorId), eq(issues.conversationState, "active"), eq(issues.responsibleUserId, operatorId)));
    if (!chat || chat.issue.conversationSessionGeneration !== run.contextSnapshot?.conversationSessionGeneration
      || await connectionContinuationPendingResponse(tx as unknown as Db, chat.issue, operatorId)) return false;

    const ids = run.retryOfRunId ? [run.id, run.retryOfRunId] : [run.id];
    const attempts = await tx.select({ source: heartbeatRuns, wake: agentWakeupRequests }).from(heartbeatRuns)
      .innerJoin(agentWakeupRequests, and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.runId, heartbeatRuns.id)))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.issueId, issueId), inArray(heartbeatRuns.id, ids))).limit(ids.length + 1);
    const current = attempts.find(({ source }) => source.id === run.id);
    const original = attempts.find(({ source }) => source.id === (run.retryOfRunId ?? run.id));
    if (!current || !original || !original.source.startedAt || attempts.length !== ids.length || original.source.retryOfRunId
      || original.source.invocationSource !== "on_demand" || original.wake.source !== "on_demand" || original.wake.triggerDetail !== "manual"
      || original.wake.reason !== "issue_commented" || original.wake.requestedByActorType !== "user"
      || original.wake.requestedByActorId !== operatorId || original.wake.idempotencyKey !== `conversation-comment:${commentId}`
      || original.wake.payload?.issueId !== issueId || original.wake.payload?.commentId !== commentId
      || !isDeepStrictEqual(current.source.contextSnapshot, run.contextSnapshot)
      || current.source.scheduledRetryAttempt !== run.scheduledRetryAttempt
      || current.source.retryOfRunId !== run.retryOfRunId) return false;
    if (run.retryOfRunId && (run.scheduledRetryReason !== "transient_failure" || run.scheduledRetryAttempt !== 1
      || current.source.invocationSource !== "automation" || current.wake.requestedByActorType !== "system"
      || current.wake.source !== "automation" || current.wake.reason !== "transient_failure_retry"
      || current.wake.payload?.retryOfRunId !== original.source.id)) return false;
    for (const { source, wake } of attempts) {
      if (!isExternalChatPreparationFailure(source) || !preparationOwnedOrSettled(source)
        || source.responsibleUserId !== operatorId || source.contextSnapshot?.conversationSessionGeneration !== chat.issue.conversationSessionGeneration
        || source.contextSnapshot?.wakeCommentId !== commentId || source.contextSnapshot?.commentId !== commentId
        || source.wakeupRequestId !== wake.id || wake.status !== "failed" || wake.coalescedCount !== 0
        || !isDeepStrictEqual(queuedCommentIdsFromWakePayload(wake.payload), [commentId])
        || !isDeepStrictEqual(queuedCommentIdsFromRunContext(source.contextSnapshot), [commentId])) return false;
    }

    const [message] = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
      eq(issueComments.id, commentId), directChatCommentCondition({ companyId, operatorId }, issueId, chat.issue.conversationSessionGeneration),
      isNull(issueComments.undoneAt),
      sql`${issueComments.updatedAt} <= (select ${heartbeatRuns.startedAt} from ${heartbeatRuns}
        where ${heartbeatRuns.id} = ${original.source.id} and ${heartbeatRuns.companyId} = ${companyId})`,
      sql`not exists (select 1 from issue_comments newer where newer.company_id = ${companyId} and newer.issue_id = ${issueId}
        and (newer.created_at, newer.id) > (${issueComments.createdAt}, ${issueComments.id}) and newer.origin = 'comment')`,
    ));
    if (!message) return false;

    return noExternalExecutionEvidence(tx, companyId, agentId, ids);
  });
}

async function noExternalExecutionEvidence(tx: ExternalAdmissionTransaction, companyId: string, agentId: string, ids: string[]) {
  const rows = await tx.execute(sql`select ${externalOverlapSubqueriesSql(companyId, agentId)},
    exists (select 1 from ${heartbeatRunEvents} where ${and(eq(heartbeatRunEvents.companyId, companyId),
      inArray(heartbeatRunEvents.runId, ids), or(executionStartedEventPredicate(),
        providerTurnWorkEventCondition(sql`${heartbeatRunEvents.eventType}`, sql`${heartbeatRunEvents.sourceEventId}`)))})
    or exists (select 1 from ${environmentLeases} where ${and(eq(environmentLeases.companyId, companyId), inArray(environmentLeases.heartbeatRunId, ids))})
    or exists (select 1 from ${nativeRunFinalizations} where ${and(eq(nativeRunFinalizations.companyId, companyId), inArray(nativeRunFinalizations.runId, ids))})
    or exists (select 1 from ${nativeRunResults} where ${and(eq(nativeRunResults.companyId, companyId), inArray(nativeRunResults.runId, ids))})
    or exists (select 1 from ${dotRunnerAssignments} where ${and(eq(dotRunnerAssignments.companyId, companyId), inArray(dotRunnerAssignments.runId, ids))})
    or exists (select 1 from ${museRunnerAssignments} where ${and(eq(museRunnerAssignments.companyId, companyId), inArray(museRunnerAssignments.runId, ids))})
    or exists (select 1 from ${externalAgentHolds} where ${and(eq(externalAgentHolds.companyId, companyId),
      eq(externalAgentHolds.agentId, agentId), inArray(externalAgentHolds.runId, ids))}) as "hasEvidence"`);
  const state = extractSingleSqlRow<Parameters<typeof resolveExternalOverlapCheck>[3] & { hasEvidence: boolean }>(rows, "external chat preparation");
  return !state.hasEvidence && !state.hasDirectWrite && !state.hasHold && !state.hasMuse && !state.dotBindingId && !state.hasClaimed;
}
