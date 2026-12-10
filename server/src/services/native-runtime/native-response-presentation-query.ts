import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { nativeSuccessfulTerminalCondition } from "./native-accepted-outcome.js";
import { and, asc, eq, exists, gt, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { chatActions, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, statusDecisions, statusDecisionEffects, type Db } from "@paperclipai/db";
import type { NativeResponsePresentationScope } from "../native-response-presentation-notifications.js";

const decision = alias(statusDecisions, "decision");
const laterDecisions = alias(statusDecisions, "later_decision");
export const laterTurns = alias(heartbeatRuns, "later_conversation_turns");

/** A later run of the turn's agent on the task that started a new turn. A
 * queued wake, a discarded queued message, and context compaction do not. */
export function laterConversationTurn(issueId: SQL | string) {
  return and(
    eq(laterTurns.companyId, heartbeatRuns.companyId),
    sql`${laterTurns.contextSnapshot}->>'issueId' = ${issueId}`,
    gt(laterTurns.createdAt, heartbeatRuns.createdAt),
    eq(laterTurns.agentId, heartbeatRuns.agentId), sql`${laterTurns.status} <> 'queued'`,
    or(sql`${laterTurns.status} <> 'cancelled'`, isNotNull(laterTurns.startedAt)),
    sql`not coalesce(jsonb_typeof(${laterTurns.contextSnapshot}->'contextCompactionRequestId') = 'string'
      and ${laterTurns.contextSnapshot}->>'contextCompactionRequestId' ~ '[^[:space:]]', false)`,
  );
}

// Check only the source rows when a notification already names one run. A live
// run or a published answer cannot become a candidate by inspecting its evidence.
function pendingSource() {
  return and(
    sql`${heartbeatRuns.runtimeMode} = 'native' and ${heartbeatRuns.status} in ('succeeded', 'failed', 'timed_out')`,
    isNotNull(heartbeatRuns.finishedAt), sql`${nativeRunFinalizations.phase} = 'committed'`, isNull(nativeRunFinalizations.leaseOwner),
    sql`jsonb_typeof(${heartbeatRuns.resultJson} #> '{presentationDecision,commentId}') is distinct from 'string'`,
    sql`coalesce(${heartbeatRuns.resultJson} #> '{presentationDecision,commentAction}', '"create"'::jsonb) = '"create"'::jsonb`,
    sql`${heartbeatRuns.resultJson} #>> '{responsePublication,state}' is distinct from 'failed'`,
    sql`${heartbeatRuns.contextSnapshot}->'skipIssueComment' is distinct from 'true'::jsonb`,
  );
}

function sourceRunBinding() {
  return and(eq(heartbeatRuns.id, nativeRunFinalizations.runId), eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
    eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId));
}

function sourceScope(scope?: NativeResponsePresentationScope) {
  return scope && and(eq(nativeRunFinalizations.companyId, scope.companyId),
    scope.issueId ? eq(nativeRunFinalizations.issueId, scope.issueId) : undefined,
    scope.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined,
    scope.agentId ? eq(heartbeatRuns.agentId, scope.agentId) : undefined);
}

function candidateQuery(scope?: NativeResponsePresentationScope, after?: string) {
  const db = new QueryBuilder();
  // Each coordinator selects one result. Keep the lookup bound to that primary key
  // so PostgreSQL can plan the other joins without enumerating independent result sources.
  const result = db.select({
    turnId: nativeRunResults.turnId,
    disposition: sql<string>`${nativeRunResults.resultJson} #>> '{result,reportedWorkDisposition}'`.as("disposition"),
    report: sql`${nativeRunResults.resultJson}->'result'`.as("report"),
    continuation: sql`${nativeRunResults.resultJson} #> '{result,continuation}'`.as("continuation"),
  }).from(nativeRunResults).where(and(
    eq(nativeRunResults.id, nativeRunFinalizations.resultId), eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
    eq(nativeRunResults.issueId, nativeRunFinalizations.issueId), eq(nativeRunResults.runId, heartbeatRuns.id),
    eq(nativeRunResults.completionContractId, heartbeatRuns.completionContractId),
    sql`${nativeRunResults.schemaStatus} = 'accepted'`,
    nativeSuccessfulTerminalCondition(nativeRunResults.resultJson),
    sql`${nativeRunResults.resultJson} #>> '{result,schema}' = 'paperclip.run_result.v1'`,
    sql`${nativeRunResults.resultJson} #>> '{result,reportedWorkDisposition}' = ${nativeRunResults.resultJson} #>> '{terminal,reportedWorkDisposition}'`,
  )).limit(1).as("result");
  const task = sql`(${issues.conversationAgentId} is null or nullif(${issues.conversationUserId}, '') is null)`;
  const blockedTask = and(sql`${issues.status} = 'blocked'`, notExists(db.select({ id: laterDecisions.id }).from(laterDecisions).where(and(
    eq(laterDecisions.companyId, decision.companyId), eq(laterDecisions.issueId, decision.issueId),
    sql`${laterDecisions.applicationState} = 'applied'`, gt(laterDecisions.decisionVersion, decision.decisionVersion),
  ))));
  // Successful chat turns require their current owner, generation, and final message.
  const conversationTurn = and(
    or(sql`${decision.reasonCode} <> 'conversation_turn_finished'`, sql`${issues.status} = 'in_progress'`),
    eq(issues.conversationAgentId, heartbeatRuns.agentId), eq(issues.conversationUserId, heartbeatRuns.responsibleUserId),
    sql`${issues.conversationState} = 'active'`,
    or(isNull(issues.executionRunId), eq(issues.executionRunId, heartbeatRuns.id)),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issues.id}::text`,
    sql`jsonb_typeof(${heartbeatRuns.contextSnapshot}->'conversationSessionGeneration') = 'number'`,
    sql`${heartbeatRuns.contextSnapshot}->>'conversationSessionGeneration' = ${issues.conversationSessionGeneration}::text`,
    notExists(db.select({ id: laterTurns.id }).from(laterTurns).where(laterConversationTurn(sql`${issues.id}::text`))),
    exists(db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId), eq(heartbeatRunEvents.runId, heartbeatRuns.id),
      eq(heartbeatRunEvents.agentId, heartbeatRuns.agentId), sql`${heartbeatRunEvents.eventType} = 'item.completed'`,
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,runId}' = ${heartbeatRuns.id}::text`,
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,normalizedSessionId}' = ${heartbeatRuns.nativeSessionId}::text`,
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,turnId}' = ${result.turnId}`,
      sql`${heartbeatRunEvents.payload} #> '{prpEvent,payload}' @> '{"kind":"agentMessage","channel":"final"}'::jsonb`,
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,text}' ~ '[^[:space:]]'`,
    ))),
  );
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    issueId: nativeRunFinalizations.issueId, agentId: heartbeatRuns.agentId, nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    endpointId: chatActions.endpointId, principalId: chatActions.principalId,
    // Durable publication retry schedule for an ordinary final task reply.
    publicationNextAttemptAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{responsePublication,nextAttemptAt}'`.as("publication_next_attempt_at"),
    // Agent Chat conversations keep their completion outbox as the bounded owner.
    taskReply: sql<boolean>`coalesce(${task} and ${result.disposition} in ('done', 'needs_review', 'blocked'), false)`.as("task_reply"),
  }).from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, sourceRunBinding())
    .leftJoin(chatActions, and(eq(chatActions.id, heartbeatRuns.wakeupRequestId),
      eq(chatActions.companyId, heartbeatRuns.companyId)))
    .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, nativeRunFinalizations.companyId)))
    .innerJoinLateral(result, sql`true`)
    .innerJoin(decision, and(eq(decision.id, nativeRunFinalizations.decisionId),
      eq(decision.companyId, nativeRunFinalizations.companyId), eq(decision.issueId, nativeRunFinalizations.issueId),
      eq(decision.runId, heartbeatRuns.id), eq(decision.assessmentId, nativeRunFinalizations.assessmentId)))
    .where(and(
      pendingSource(),
      sql`coalesce(${decision.decisionJson}->'externalChatReviewPresentation', 'null'::jsonb) in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)`,
      or(
        and(sql`${heartbeatRuns.status} = 'succeeded'`, or(
          and(task, or(sql`${result.disposition} in ('done', 'needs_review')`, and(sql`${result.disposition} = 'blocked'`, blockedTask))),
          and(sql`${issues.conversationUserId} <> ''`, sql`${result.disposition} in ('done', 'yielded')`, conversationTurn),
        )),
        and(sql`${result.disposition} = 'yielded'`,
          sql`jsonb_typeof(${result.report}->'summary') = 'string'
            and ${result.report}->>'summary' ~ '[^[:space:]]'`,
          sql`jsonb_typeof(${result.continuation}->'idempotencyKey') = 'string'
            and ${result.continuation}->>'idempotencyKey' ~ '[^[:space:]]'`,
          or(
            and(sql`${result.continuation}->>'kind' = 'response_wake'`,
              sql`${result.report}->'attentionRequests' = '[]'::jsonb`,
              sql`jsonb_typeof(${result.continuation}->'summary') = 'string'
                and ${result.continuation}->>'summary' ~ '[^[:space:]]'`),
            and(sql`${heartbeatRuns.status} = 'succeeded'`, or(
              and(sql`${result.continuation}->>'kind' = 'same_agent'`,
                sql`${decision.reasonCode} = 'live_continuation_registered'`),
              and(sql`${result.continuation}->>'kind' = 'monitor'`,
                sql`${decision.reasonCode} in ('scheduled_monitor_waiting', 'scheduled_monitor_dispatched', 'scheduled_monitor_preserved')`),
            )),
          )),
      ),
      notExists(db.select({ id: statusDecisionEffects.id }).from(statusDecisionEffects).where(and(
        eq(statusDecisionEffects.companyId, nativeRunFinalizations.companyId),
        eq(statusDecisionEffects.issueId, nativeRunFinalizations.issueId),
        eq(statusDecisionEffects.decisionId, nativeRunFinalizations.decisionId),
        sql`${statusDecisionEffects.deliveryState} in ('pending', 'failed')`,
      ))),
      sourceScope(scope), after ? gt(heartbeatRuns.id, after) : undefined,
    )).orderBy(asc(heartbeatRuns.id)).limit(100);
}

export function nativeResponsePresentationCandidates(db: Pick<Db, "select">, scope?: NativeResponsePresentationScope, after?: string) {
  const candidates = candidateQuery(scope, after).as("candidate");
  const rows = db.select().from(candidates);
  return scope?.runId ? rows : rows.orderBy(asc(candidates.id));
}

export async function readNativeResponsePresentationCandidates(db: Pick<Db, "select">, scope?: NativeResponsePresentationScope, after?: string) {
  if (scope?.runId) {
    const [source] = await db.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
      .innerJoin(heartbeatRuns, sourceRunBinding()).where(and(sourceScope(scope), pendingSource()));
    if (!source) return [];
  }
  return nativeResponsePresentationCandidates(db, scope, after);
}

export function nativeResponsePresentationPendingQuery() {
  return candidateQuery();
}
