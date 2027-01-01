import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  agents, agentWakeupRequests, companyMemberships, dotAgentBindings, dotRunnerAssignments, environmentLeases, externalAgentHolds,
  heartbeatRunEvents, heartbeatRuns, issueComments, issues, mcpOauthGrants, museAgentBindings, museRunnerAssignments,
  nativeRunFinalizations, nativeRunResults, type Db,
} from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";
import { HttpError } from "../../errors.js";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "../../lib/queued-comment-context.js";
import { claimedAdapterType } from "../../services/conversation-continuation.js";
import { directChatCommentCondition } from "../../services/dot-assignment-follow-up.js";
import { providerTurnWorkEventCondition } from "../../services/execution-blocker.js";
import { failedPreparationOwnsBoundedRetry } from "../../services/failed-preparation-retry.js";
import { legacySourceProcessSettled } from "../../services/heartbeat/legacy-process-settlement.js";
import { legacyControllerBootId } from "../../services/legacy-controller-lease.js";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity } from "../../services/muse-identity.js";
import { PLUGIN_WORKER_UNAVAILABLE_CODE } from "../../services/plugin-worker-unavailable-error.js";
import { executionStartedEventPredicate } from "../../services/pre-dispatch-execution-evidence.js";
import { connectionContinuationPendingResponse } from "../../services/satisfied-connection-intents.js";
import { externalOverlapSubqueriesSql, extractSingleSqlRow, withExternalAdmissionGuard, type ExternalAdmissionTransaction, type resolveExternalOverlapCheck } from "./admission.js";
import { assignmentStopFieldsSql, assignmentStopRequested } from "./dot-assignment-fencing.js";
import { dotDirectReadySql } from "./dot-direct-readiness.js";
import { duetDirectReadySql } from "./duet.js";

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

export async function externalChatRetryMayContinue(tx: ExternalAdmissionTransaction, run: Run) {
  if (!isExternalChatPreparationFailure(run) || !run.issueId) return false;
  const { companyId, agentId, issueId } = run;
  const [owner] = await tx.select({ id: heartbeatRuns.id }).from(issues)
    .innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, agentId),
      inArray(sql`${agents.adapterConfig}->>'provider'`, fencedProviders)))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, issues.executionRunId), eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.issueId, issueId)))
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId),
      or(inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
        and(eq(heartbeatRuns.status, "failed"), eq(heartbeatRuns.errorCode, PLUGIN_WORKER_UNAVAILABLE_CODE),
          sql`${heartbeatRuns.resultJson}->>'autoRetryDecisionPending' = 'true'`)),
      or(eq(heartbeatRuns.id, run.id), and(eq(heartbeatRuns.scheduledRetryReason, "transient_failure"),
        or(eq(heartbeatRuns.retryOfRunId, run.id), sql`exists (
          select 1 from heartbeat_runs parent where parent.company_id = ${companyId} and parent.agent_id = ${agentId}
            and parent.issue_id = ${issueId} and parent.id = ${heartbeatRuns.retryOfRunId}
            and parent.retry_of_run_id = ${run.id} and parent.scheduled_retry_reason = 'transient_failure'
        )`))),
    ));
  return !!owner;
}

export const EXTERNAL_CHAT_RETRY_CHANGED = "The original chat message or connection changed before the retry. Send a new message to continue.";

type Provider = "muse" | "openai_dot" | "claude_duet";

function bindingKey(provider: unknown) {
  return provider === "muse" ? "museBindingId" : provider === "openai_dot" ? "dotBindingId" : "externalBindingId";
}

async function chatAuthority(db: Db, owner: Db, input: {
  companyId: string; agentId: string; issueId: string; operatorId: string; runId: string; provider: Provider; bindingId: string;
}) {
  const { companyId, agentId, issueId, operatorId, runId, provider, bindingId } = input;
  const key = bindingKey(provider);
  const binding = provider === "muse" ? museAgentBindings : dotAgentBindings;
  const [chat] = await db.select({ issue: issues, generation: binding.generation, grantId: mcpOauthGrants.id,
    grantRevision: mcpOauthGrants.revocationRevision }).from(issues)
    .innerJoin(companyMemberships, and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, operatorId), eq(companyMemberships.status, "active"), ne(companyMemberships.membershipRole, "viewer")))
    .innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, agentId),
      eq(agents.adapterType, "paperclip_runner"), sql`${agents.adapterConfig}->>'provider' = ${provider}`,
      sql`${agents.adapterConfig}->>${key}::text = ${bindingId}`))
    .innerJoin(binding, and(eq(binding.companyId, companyId), eq(binding.agentId, agentId), eq(binding.id, bindingId),
      eq(binding.operatorId, operatorId), eq(binding.status, "ready"), isNull(binding.revokedAt),
      provider === "muse" ? undefined : eq(dotAgentBindings.providerKind, provider)))
    .innerJoin(mcpOauthGrants, and(eq(mcpOauthGrants.id, binding.grantId), eq(mcpOauthGrants.companyId, companyId),
      eq(mcpOauthGrants.userId, operatorId), eq(mcpOauthGrants.agentId, agentId), eq(mcpOauthGrants.purpose, "agent"),
      isNull(mcpOauthGrants.revokedAt), sql`${mcpOauthGrants.scopes} @> '["paperclip:agent"]'::jsonb`,
      provider === "openai_dot" ? undefined : sql`${mcpOauthGrants.scopes} @> '["offline_access"]'::jsonb`))
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId), eq(issues.executionRunId, runId),
      provider === "openai_dot" ? dotDirectReadySql(binding.id, binding.grantId) : undefined,
      provider === "claude_duet" ? duetDirectReadySql(binding.id, binding.grantId) : undefined,
      or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, runId)), eq(issues.status, "in_progress"),
      eq(issues.assigneeAgentId, agentId), eq(issues.conversationAgentId, agentId),
      eq(issues.conversationUserId, operatorId), eq(issues.conversationState, "active"), eq(issues.responsibleUserId, operatorId)));
  if (chat && provider === "muse") {
    const [connection] = await db.select().from(museAgentBindings).where(and(eq(museAgentBindings.id, bindingId),
      eq(museAgentBindings.companyId, companyId), eq(museAgentBindings.agentId, agentId), eq(museAgentBindings.operatorId, operatorId),
      eq(museAgentBindings.generation, chat.generation), eq(museAgentBindings.grantId, chat.grantId)));
    if (!connection?.verifiedReplyAt || !await museIdentity(db).enabled(db)) return;
    const { configuredMuseResource } = await import("./muse.js");
    try {
      const current = await assertMuseCurrentAuthority(db, connection);
      if (!current.noLifecycleHolds || current.lifecycleState !== "ready"
        || (await inspectMuseConnectionCredential(db, connection, configuredMuseResource(owner))).state !== "active") return;
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) return;
      throw error;
    }
  }
  return chat;
}

export async function externalChatPreparationProof(owner: Db, tx: ExternalAdmissionTransaction, run: Run, agent: Agent) {
  const { companyId, agentId, issueId, responsibleUserId: operatorId } = run;
  const { provider } = agent.adapterConfig;
  const bindingId = agent.adapterConfig[bindingKey(provider)];
  const [commentId, extra] = queuedCommentIdsFromRunContext(run.contextSnapshot);
  if (!issueId || !operatorId || !commentId || !isCanonicalUuid(commentId) || extra
    || typeof bindingId !== "string" || !isCanonicalUuid(bindingId)
    || (provider !== "muse" && provider !== "openai_dot" && provider !== "claude_duet")) return null;

  return withExternalAdmissionGuard(tx, companyId, agentId, async () => {
    const chat = await chatAuthority(tx as unknown as Db, owner, { companyId, agentId, issueId, operatorId, runId: run.id, provider, bindingId });
    if (!chat || chat.issue.conversationSessionGeneration !== run.contextSnapshot?.conversationSessionGeneration
      || await connectionContinuationPendingResponse(tx as unknown as Db, chat.issue, operatorId)) return null;

    const ids = run.retryOfRunId ? [run.id, run.retryOfRunId] : [run.id];
    const proof = await verifyPreparation(tx as unknown as Db, chat, { companyId, agentId, issueId, operatorId, provider, bindingId,
      commentId, parentId: run.id, originalId: run.retryOfRunId ?? run.id }, true, run);
    return proof && await noExternalExecutionEvidence(tx, companyId, agentId, ids) ? proof : null;
  });
}

async function verifyPreparation(db: Db, chat: NonNullable<Awaited<ReturnType<typeof chatAuthority>>>, input: {
  companyId: string; agentId: string; issueId: string; operatorId: string; provider: Provider; bindingId: string;
  commentId: string; parentId: string; originalId: string;
}, requireLatest: boolean, expected?: Run) {
  const { companyId, agentId, issueId, operatorId, commentId, parentId, originalId } = input;
  const ids = parentId === originalId ? [parentId] : [parentId, originalId];
  const attempts = await db.select({ source: heartbeatRuns, wake: agentWakeupRequests }).from(heartbeatRuns)
    .innerJoin(agentWakeupRequests, and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.runId, heartbeatRuns.id)))
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.issueId, issueId), inArray(heartbeatRuns.id, ids))).limit(ids.length + 1);
  const current = attempts.find(({ source }) => source.id === parentId);
  const original = attempts.find(({ source }) => source.id === originalId);
  if (!current || !original || !original.source.startedAt || attempts.length !== ids.length || original.source.retryOfRunId
    || original.source.invocationSource !== "on_demand" || original.wake.source !== "on_demand" || original.wake.triggerDetail !== "manual"
    || original.wake.reason !== "issue_commented" || original.wake.requestedByActorType !== "user"
    || original.wake.requestedByActorId !== operatorId || original.wake.idempotencyKey !== `conversation-comment:${commentId}`
    || original.wake.payload?.issueId !== issueId || original.wake.payload?.commentId !== commentId
    || (expected && (!isDeepStrictEqual(current.source.contextSnapshot, expected.contextSnapshot)
      || current.source.scheduledRetryAttempt !== expected.scheduledRetryAttempt))
    || current.source.retryOfRunId !== (ids.length === 1 ? null : originalId)) return null;
  if (ids.length === 2 && (current.source.scheduledRetryReason !== "transient_failure" || current.source.scheduledRetryAttempt !== 1
    || current.source.invocationSource !== "automation" || current.wake.requestedByActorType !== "system"
    || current.wake.source !== "automation" || current.wake.reason !== "transient_failure_retry"
    || current.wake.payload?.retryOfRunId !== original.source.id)) return null;
  for (const { source, wake } of attempts) {
    if (!isExternalChatPreparationFailure(source) || (expected && !preparationOwnedOrSettled(source))
      || source.responsibleUserId !== operatorId || source.contextSnapshot?.conversationSessionGeneration !== chat.issue.conversationSessionGeneration
      || source.contextSnapshot?.wakeCommentId !== commentId || source.contextSnapshot?.commentId !== commentId
      || source.wakeupRequestId !== wake.id || wake.status !== "failed" || wake.coalescedCount !== 0
      || !isDeepStrictEqual(queuedCommentIdsFromWakePayload(wake.payload), [commentId])
      || !isDeepStrictEqual(queuedCommentIdsFromRunContext(source.contextSnapshot), [commentId])) return null;
  }

  const [message] = await db.select({ id: issueComments.id }).from(issueComments)
    .innerJoin(mcpOauthGrants, eq(mcpOauthGrants.id, chat.grantId)).where(and(
    eq(issueComments.id, commentId), directChatCommentCondition({ companyId, operatorId }, issueId, chat.issue.conversationSessionGeneration),
    sql`${mcpOauthGrants.createdAt} <= ${issueComments.createdAt}`,
    isNull(issueComments.undoneAt),
    sql`${issueComments.updatedAt} <= (select ${heartbeatRuns.startedAt} from ${heartbeatRuns}
      where ${heartbeatRuns.id} = ${original.source.id} and ${heartbeatRuns.companyId} = ${companyId})`,
    requireLatest ? sql`not exists (select 1 from issue_comments newer where newer.company_id = ${companyId} and newer.issue_id = ${issueId}
      and (newer.created_at, newer.id) > (${issueComments.createdAt}, ${issueComments.id}) and newer.origin = 'comment')` : undefined,
  ));
  if (!message) return null;

  const proof = { companyId, agentId, issueId, operatorId, provider: input.provider, bindingId: input.bindingId, commentId,
    originalRunId: original.source.id, session: chat.issue.conversationSessionGeneration,
    generation: chat.generation, grantId: chat.grantId, grantRevision: chat.grantRevision };
  if (ids.length === 2 && !isDeepStrictEqual(current.source.runnerProfileJson?.externalChatRetry, proof)) return null;
  return proof;
}

type RetryIdentity = Pick<Run, "id" | "companyId" | "agentId">;
export type ChatBinding = {
  companyId: string; agentId: string; operatorId: string; id?: string; generation?: number; grantId?: string | null;
};

export async function externalChatRetryIsCurrent(owner: Db, db: Db, run: RetryIdentity, active?: {
  binding: ChatBinding; issueId: string; commentId?: string;
}) {
  const { companyId, agentId } = run;
  const rows = await db.select({
    issueId: heartbeatRuns.issueId, operatorId: heartbeatRuns.responsibleUserId, parentId: heartbeatRuns.retryOfRunId,
    attempt: heartbeatRuns.scheduledRetryAttempt, context: heartbeatRuns.contextSnapshot, stop: assignmentStopFieldsSql,
    proof: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'externalChatRetry'`,
    wakeId: heartbeatRuns.wakeupRequestId, wake: agentWakeupRequests,
  }).from(heartbeatRuns)
    .innerJoin(agentWakeupRequests, and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.runId, heartbeatRuns.id)))
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.id, run.id),
      eq(heartbeatRuns.invocationSource, "automation"), eq(heartbeatRuns.triggerDetail, "system"),
      eq(heartbeatRuns.scheduledRetryReason, "transient_failure"),
      active?.commentId ? eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId) : undefined,
      active ? and(eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.nativeIssueId, active.issueId))
        : inArray(heartbeatRuns.status, ["scheduled_retry", "queued"]))).limit(2);
  if (rows.length !== 1) return false;
  const { issueId, operatorId, parentId, context, attempt, stop, wake, wakeId } = rows[0];
  const proof = parseObject(rows[0].proof);
  const { provider, bindingId, originalRunId: originalId, commentId } = proof;
  if (!issueId || !operatorId || !parentId || assignmentStopRequested(stop)
    || (provider !== "muse" && provider !== "openai_dot" && provider !== "claude_duet")
    || typeof bindingId !== "string" || !isCanonicalUuid(bindingId) || typeof originalId !== "string" || !isCanonicalUuid(originalId)
    || typeof commentId !== "string" || !isCanonicalUuid(commentId) || attempt !== (parentId === originalId ? 1 : 2)
    || context?.issueId !== issueId || context.retryOfRunId !== parentId || context.conversationMode !== true || context.conversationSessionGeneration !== proof.session
    || !isDeepStrictEqual(queuedCommentIdsFromRunContext(context), [commentId])
    || wake.id !== wakeId || wake.status !== (active ? "claimed" : "queued") || wake.requestedByActorType !== "system" || wake.source !== "automation" || wake.coalescedCount !== 0
    || wake.reason !== "transient_failure_retry" || wake.payload?.retryOfRunId !== parentId || wake.payload?.issueId !== issueId
    || !isDeepStrictEqual(queuedCommentIdsFromWakePayload(wake.payload), [commentId])) return false;
  if (active && (active.issueId !== issueId || active.binding.id !== bindingId || active.binding.generation !== proof.generation
    || active.binding.grantId !== proof.grantId || active.binding.operatorId !== operatorId
    || (active.commentId !== undefined && active.commentId !== commentId))) return false;
  const scope = { companyId, agentId, issueId, operatorId, bindingId, provider } as const;
  const chat = await chatAuthority(db, owner, { ...scope, runId: run.id });
  if (!chat) return false;
  const verified = await verifyPreparation(db, chat, { ...scope, commentId, parentId, originalId }, !active);
  return !!verified && isDeepStrictEqual(proof, verified);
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
