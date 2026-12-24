import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { nativeSuccessfulTerminalCondition } from "./native-accepted-outcome.js";
import { and, asc, eq, exists, gt, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { chatActions, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, statusDecisions, statusDecisionEffects, type Db } from "@paperclipai/db";
import type { NativeResponsePresentationScope } from "../native-response-presentation-notifications.js";
import { preparedStatements } from "../prepared-statements.js";

type ScopeValue = string | ReturnType<typeof sql.placeholder>;
type QueryScope = {
  companyId: ScopeValue;
  issueId?: ScopeValue;
  runId?: ScopeValue;
  agentId?: ScopeValue;
};
type CandidateShape = `${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}`;
type PrecheckShape = `${0 | 1}:${0 | 1}:${0 | 1}`;

function supportsPreparedStatements(db: Pick<Db, "select">): db is Db {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const decision = alias(statusDecisions, "decision");
const laterDecisions = alias(statusDecisions, "later_decision");
export const laterTurns = alias(heartbeatRuns, "later_conversation_turns");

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

function pendingSourceRunConditions(statusPredicate: SQL) {
  return and(
    sql`${heartbeatRuns.runtimeMode} = 'native'`,
    statusPredicate,
    isNotNull(heartbeatRuns.finishedAt),
    isNotNull(heartbeatRuns.nativeIssueId),
    sql`jsonb_typeof(${heartbeatRuns.resultJson} #> '{presentationDecision,commentId}') is distinct from 'string'`,
    sql`coalesce(${heartbeatRuns.resultJson} #> '{presentationDecision,commentAction}', '"create"'::jsonb) = '"create"'::jsonb`,
    sql`${heartbeatRuns.resultJson} #>> '{responsePublication,state}' is distinct from 'failed'`,
    sql`${heartbeatRuns.contextSnapshot}->'skipIssueComment' is distinct from 'true'::jsonb`,
  );
}

function pendingSource(statusPredicate: SQL = sql`${heartbeatRuns.status} in ('succeeded', 'failed', 'timed_out')`) {
  return and(
    pendingSourceRunConditions(statusPredicate),
    sql`${nativeRunFinalizations.phase} = 'committed'`,
    isNull(nativeRunFinalizations.leaseOwner),
  );
}

function sourceRunBinding() {
  return and(eq(heartbeatRuns.id, nativeRunFinalizations.runId), eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
    eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId));
}

function sourceScope(scope?: QueryScope) {
  return scope && and(eq(nativeRunFinalizations.companyId, scope.companyId),
    scope.issueId ? eq(nativeRunFinalizations.issueId, scope.issueId) : undefined,
    scope.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined,
    scope.agentId ? eq(heartbeatRuns.agentId, scope.agentId) : undefined);
}

function heartbeatRunScope(scope?: QueryScope) {
  return scope && and(eq(heartbeatRuns.companyId, scope.companyId),
    scope.issueId ? eq(heartbeatRuns.nativeIssueId, scope.issueId) : undefined,
    scope.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
    scope.agentId ? eq(heartbeatRuns.agentId, scope.agentId) : undefined);
}

function acceptedResultDispositionMatch() {
  return and(
    sql`${nativeRunResults.schemaStatus} = 'accepted'`,
    nativeSuccessfulTerminalCondition(nativeRunResults.resultJson),
    sql`${nativeRunResults.resultJson} #>> '{result,schema}' = 'paperclip.run_result.v1'`,
    sql`${nativeRunResults.resultJson} #>> '{result,reportedWorkDisposition}' = ${nativeRunResults.resultJson} #>> '{terminal,reportedWorkDisposition}'`,
  );
}

function pendingDecisionEffectsAbsence(db: QueryBuilder) {
  return notExists(db.select({ id: statusDecisionEffects.id }).from(statusDecisionEffects).where(and(
    eq(statusDecisionEffects.companyId, nativeRunFinalizations.companyId),
    eq(statusDecisionEffects.issueId, nativeRunFinalizations.issueId),
    eq(statusDecisionEffects.decisionId, nativeRunFinalizations.decisionId),
    sql`${statusDecisionEffects.deliveryState} in ('pending', 'failed')`,
  )));
}

function notExternalChatReviewDecision() {
  return sql`coalesce(${decision.decisionJson}->'externalChatReviewPresentation', 'null'::jsonb) in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)`;
}

function buildResultSubquery(db: QueryBuilder) {
  return db.select({
    turnId: nativeRunResults.turnId,
    disposition: sql<string>`${nativeRunResults.resultJson} #>> '{result,reportedWorkDisposition}'`.as("disposition"),
    report: sql`${nativeRunResults.resultJson}->'result'`.as("report"),
    continuation: sql`${nativeRunResults.resultJson} #> '{result,continuation}'`.as("continuation"),
  }).from(nativeRunResults).where(and(
    eq(nativeRunResults.id, nativeRunFinalizations.resultId), eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
    eq(nativeRunResults.issueId, nativeRunFinalizations.issueId), eq(nativeRunResults.runId, heartbeatRuns.id),
    eq(nativeRunResults.completionContractId, heartbeatRuns.completionContractId),
    acceptedResultDispositionMatch(),
  )).limit(1).as("result");
}

function buildConversationTurnCondition(db: QueryBuilder, resultTurnId: SQL | ReturnType<typeof buildResultSubquery>["turnId"]) {
  return and(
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
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,turnId}' = ${resultTurnId}`,
      sql`${heartbeatRunEvents.payload} #> '{prpEvent,payload}' @> '{"kind":"agentMessage","channel":"final"}'::jsonb`,
      sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,text}' ~ '[^[:space:]]'`,
    ))),
  );
}

function buildBlockedTaskCondition(db: QueryBuilder) {
  return and(sql`${issues.status} = 'blocked'`, notExists(db.select({ id: laterDecisions.id }).from(laterDecisions).where(and(
    eq(laterDecisions.companyId, decision.companyId), eq(laterDecisions.issueId, decision.issueId),
    sql`${laterDecisions.applicationState} = 'applied'`, gt(laterDecisions.decisionVersion, decision.decisionVersion),
  ))));
}

function exactRunCandidateQuery(scope: QueryScope, after?: ScopeValue) {
  const db = new QueryBuilder();
  const result = buildResultSubquery(db);
  const task = sql`(${issues.conversationAgentId} is null or nullif(${issues.conversationUserId}, '') is null)`;
  const blockedTask = buildBlockedTaskCondition(db);
  const conversationTurn = buildConversationTurnCondition(db, result.turnId);
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    issueId: nativeRunFinalizations.issueId, agentId: heartbeatRuns.agentId, nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    endpointId: chatActions.endpointId, principalId: chatActions.principalId,
    publicationNextAttemptAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{responsePublication,nextAttemptAt}'`.as("publication_next_attempt_at"),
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
      notExternalChatReviewDecision(),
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
      pendingDecisionEffectsAbsence(db),
      sourceScope(scope), after ? gt(heartbeatRuns.id, after) : undefined,
    )).orderBy(asc(heartbeatRuns.id)).limit(100);
}

function succeededCandidateQuery(db: QueryBuilder, scope?: QueryScope, after?: ScopeValue, checkPendingEffects = true) {
  const result = buildResultSubquery(db);
  const task = sql`(${issues.conversationAgentId} is null or nullif(${issues.conversationUserId}, '') is null)`;
  const blockedTask = buildBlockedTaskCondition(db);
  const conversationTurn = buildConversationTurnCondition(db, result.turnId);
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    issueId: nativeRunFinalizations.issueId, agentId: heartbeatRuns.agentId, nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    wakeupRequestId: heartbeatRuns.wakeupRequestId,
    publicationNextAttemptAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{responsePublication,nextAttemptAt}'`.as("publication_next_attempt_at"),
    taskReply: sql<boolean>`coalesce(${task} and ${result.disposition} in ('done', 'needs_review', 'blocked'), false)`.as("task_reply"),
  }).from(heartbeatRuns)
    .innerJoin(nativeRunFinalizations, sourceRunBinding())
    .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, nativeRunFinalizations.companyId)))
    .innerJoinLateral(result, sql`true`)
    .innerJoin(decision, and(eq(decision.id, nativeRunFinalizations.decisionId),
      eq(decision.companyId, nativeRunFinalizations.companyId), eq(decision.issueId, nativeRunFinalizations.issueId),
      eq(decision.runId, heartbeatRuns.id), eq(decision.assessmentId, nativeRunFinalizations.assessmentId)))
    .where(and(
      pendingSource(sql`${heartbeatRuns.status} = 'succeeded'`),
      notExternalChatReviewDecision(),
      or(
        and(task, or(sql`${result.disposition} in ('done', 'needs_review')`, and(sql`${result.disposition} = 'blocked'`, blockedTask))),
        and(sql`${issues.conversationUserId} <> ''`, sql`${result.disposition} in ('done', 'yielded')`, conversationTurn),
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
            and(sql`${result.continuation}->>'kind' = 'same_agent'`,
              sql`${decision.reasonCode} = 'live_continuation_registered'`),
            and(sql`${result.continuation}->>'kind' = 'monitor'`,
              sql`${decision.reasonCode} in ('scheduled_monitor_waiting', 'scheduled_monitor_dispatched', 'scheduled_monitor_preserved')`),
          )),
      ),
      checkPendingEffects ? pendingDecisionEffectsAbsence(db) : undefined,
      heartbeatRunScope(scope), after ? gt(heartbeatRuns.id, after) : undefined,
    )).orderBy(asc(heartbeatRuns.id)).limit(100);
}

function failedYieldedCandidateQuery(db: QueryBuilder, scope?: QueryScope, after?: ScopeValue, checkPendingEffects = true) {
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    issueId: nativeRunFinalizations.issueId, agentId: heartbeatRuns.agentId, nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    wakeupRequestId: heartbeatRuns.wakeupRequestId,
    publicationNextAttemptAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{responsePublication,nextAttemptAt}'`.as("publication_next_attempt_at"),
    taskReply: sql<boolean>`false`.as("task_reply"),
  }).from(nativeRunResults)
    .innerJoin(nativeRunFinalizations, and(
      eq(nativeRunFinalizations.resultId, nativeRunResults.id),
      eq(nativeRunFinalizations.companyId, nativeRunResults.companyId),
      eq(nativeRunFinalizations.issueId, nativeRunResults.issueId),
      eq(nativeRunFinalizations.runId, nativeRunResults.runId),
    ))
    .innerJoin(heartbeatRuns, and(
      sourceRunBinding(),
      eq(heartbeatRuns.completionContractId, nativeRunResults.completionContractId),
    ))
    .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, nativeRunFinalizations.companyId)))
    .innerJoin(decision, and(eq(decision.id, nativeRunFinalizations.decisionId),
      eq(decision.companyId, nativeRunFinalizations.companyId), eq(decision.issueId, nativeRunFinalizations.issueId),
      eq(decision.runId, heartbeatRuns.id), eq(decision.assessmentId, nativeRunFinalizations.assessmentId)))
    .where(and(
      acceptedResultDispositionMatch(),
      sql`${nativeRunResults.resultJson} #>> '{result,reportedWorkDisposition}' = 'yielded'`,
      sql`${nativeRunResults.resultJson} #>> '{result,continuation,kind}' = 'response_wake'`,
      sql`jsonb_typeof(${nativeRunResults.resultJson} #> '{result,summary}') = 'string'
        and ${nativeRunResults.resultJson} #>> '{result,summary}' ~ '[^[:space:]]'`,
      sql`jsonb_typeof(${nativeRunResults.resultJson} #> '{result,continuation,idempotencyKey}') = 'string'
        and ${nativeRunResults.resultJson} #>> '{result,continuation,idempotencyKey}' ~ '[^[:space:]]'`,
      sql`${nativeRunResults.resultJson} #> '{result,attentionRequests}' = '[]'::jsonb`,
      sql`jsonb_typeof(${nativeRunResults.resultJson} #> '{result,continuation,summary}') = 'string'
        and ${nativeRunResults.resultJson} #>> '{result,continuation,summary}' ~ '[^[:space:]]'`,
      pendingSource(sql`${heartbeatRuns.status} in ('failed', 'timed_out')`),
      notExternalChatReviewDecision(),
      checkPendingEffects ? pendingDecisionEffectsAbsence(db) : undefined,
      scope && and(
        eq(nativeRunResults.companyId, scope.companyId),
        scope.issueId ? eq(nativeRunResults.issueId, scope.issueId) : undefined,
        scope.runId ? eq(nativeRunResults.runId, scope.runId) : undefined,
        scope.agentId ? eq(heartbeatRuns.agentId, scope.agentId) : undefined,
      ),
      after ? gt(heartbeatRuns.id, after) : undefined,
    )).orderBy(asc(heartbeatRuns.id)).limit(100);
}

function splitCandidateQuery(scope?: QueryScope, after?: ScopeValue, checkPendingEffects = true) {
  const db = new QueryBuilder();
  return succeededCandidateQuery(db, scope, after, checkPendingEffects)
    .unionAll(failedYieldedCandidateQuery(db, scope, after, checkPendingEffects));
}

function candidateShape(scope?: NativeResponsePresentationScope, after?: string, checkPendingEffects = true): CandidateShape {
  return `${scope ? 1 : 0}:${scope?.issueId ? 1 : 0}:${scope?.runId ? 1 : 0}:${scope?.agentId ? 1 : 0}:${after ? 1 : 0}:${checkPendingEffects ? 1 : 0}`;
}

function precheckShape(scope: NativeResponsePresentationScope): PrecheckShape {
  return `${scope.issueId ? 1 : 0}:${scope.agentId ? 1 : 0}:1`;
}

function scopeFromShape(hasCompany: boolean, hasIssue: boolean, hasRun: boolean, hasAgent: boolean): QueryScope | undefined {
  if (!hasCompany) return undefined;
  return {
    companyId: sql.placeholder("companyId"),
    issueId: hasIssue ? sql.placeholder("issueId") : undefined,
    runId: hasRun ? sql.placeholder("runId") : undefined,
    agentId: hasAgent ? sql.placeholder("agentId") : undefined,
  };
}

function scopeParams(scope?: NativeResponsePresentationScope, after?: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (scope) {
    params.companyId = scope.companyId;
    if (scope.issueId) params.issueId = scope.issueId;
    if (scope.runId) params.runId = scope.runId;
    if (scope.agentId) params.agentId = scope.agentId;
  }
  if (after) params.after = after;
  return params;
}

const nativeResponsePresentationPrecheckStatements = preparedStatements((db: Db, shape: PrecheckShape) => {
  const [hasIssue, hasAgent] = shape.split(":").map((flag) => flag === "1");
  const scope = scopeFromShape(true, hasIssue!, true, hasAgent!)!;
  return db
    .select({ id: nativeRunFinalizations.runId })
    .from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, sourceRunBinding())
    .where(and(sourceScope(scope), pendingSource()))
    .prepare(`native_response_presentation_precheck_${shape.replaceAll(":", "_")}`);
});

function selectSplitCandidates(db: Pick<Db, "select">, scope?: QueryScope, after?: ScopeValue, checkPendingEffects = true) {
  const qb = new QueryBuilder();
  const candidates = splitCandidateQuery(scope, after, checkPendingEffects).as("candidate");
  const ordered = qb.select().from(candidates).orderBy(asc(candidates.id)).limit(100).as("ordered_candidate");
  return db.select({
    id: ordered.id,
    companyId: ordered.companyId,
    issueId: ordered.issueId,
    agentId: ordered.agentId,
    nextAttemptAt: ordered.nextAttemptAt,
    endpointId: chatActions.endpointId,
    principalId: chatActions.principalId,
    publicationNextAttemptAt: ordered.publicationNextAttemptAt,
    taskReply: ordered.taskReply,
  }).from(ordered)
    .leftJoin(chatActions, and(
      eq(chatActions.id, ordered.wakeupRequestId),
      eq(chatActions.companyId, ordered.companyId),
    ))
    .orderBy(asc(ordered.id));
}

const nativeResponsePresentationCandidateStatements = preparedStatements((db: Db, shape: CandidateShape) => {
  const [hasCompany, hasIssue, hasRun, hasAgent, hasAfter, checkPendingEffects] = shape.split(":").map((flag) => flag === "1");
  const scope = scopeFromShape(hasCompany!, hasIssue!, hasRun!, hasAgent!);
  const after = hasAfter ? sql.placeholder("after") : undefined;
  const name = `native_response_presentation_candidates_${shape.replaceAll(":", "_")}`;
  if (scope?.runId) {
    const candidates = exactRunCandidateQuery(scope, after).as("candidate");
    return db.select().from(candidates).prepare(name);
  }
  return selectSplitCandidates(db, scope, after, checkPendingEffects!).prepare(name);
});

export function nativeResponsePresentationCandidates(
  db: Pick<Db, "select">,
  scope?: NativeResponsePresentationScope,
  after?: string,
  checkPendingEffects = true,
) {
  if (scope?.runId) {
    const candidates = exactRunCandidateQuery(scope, after).as("candidate");
    return db.select().from(candidates);
  }
  return selectSplitCandidates(db, scope, after, checkPendingEffects);
}

type PendingEffectsPrecheckShape = `${0 | 1}:${0 | 1}`;

function pendingEffectsPrecheckShape(scope?: NativeResponsePresentationScope): PendingEffectsPrecheckShape {
  return `${scope ? 1 : 0}:${scope?.issueId ? 1 : 0}`;
}

const nativeResponsePresentationPendingEffectsStatements = preparedStatements((db: Db, shape: PendingEffectsPrecheckShape) => {
  const [hasCompany, hasIssue] = shape.split(":").map((flag) => flag === "1");
  return db
    .select({ id: statusDecisionEffects.id })
    .from(statusDecisionEffects)
    .where(and(
      hasCompany ? eq(statusDecisionEffects.companyId, sql.placeholder("companyId")) : undefined,
      hasIssue ? eq(statusDecisionEffects.issueId, sql.placeholder("issueId")) : undefined,
      sql`${statusDecisionEffects.deliveryState} in ('pending', 'failed')`,
    ))
    .limit(1)
    .prepare(`native_response_presentation_pending_effects_${shape.replaceAll(":", "_")}`);
});

async function hasPendingStatusDecisionEffects(db: Pick<Db, "select">, scope?: NativeResponsePresentationScope): Promise<boolean> {
  if (supportsPreparedStatements(db)) {
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.issueId) params.issueId = scope.issueId;
    }
    const [row] = await nativeResponsePresentationPendingEffectsStatements(db, pendingEffectsPrecheckShape(scope)).execute(params);
    return Boolean(row);
  }
  const [row] = await db
    .select({ id: statusDecisionEffects.id })
    .from(statusDecisionEffects)
    .where(and(
      scope ? eq(statusDecisionEffects.companyId, scope.companyId) : undefined,
      scope?.issueId ? eq(statusDecisionEffects.issueId, scope.issueId) : undefined,
      sql`${statusDecisionEffects.deliveryState} in ('pending', 'failed')`,
    ))
    .limit(1);
  return Boolean(row);
}

export async function readNativeResponsePresentationCandidates(
  db: Pick<Db, "select">,
  scope?: NativeResponsePresentationScope,
  after?: string,
  options?: { skipPrecheck?: boolean },
) {
  if (supportsPreparedStatements(db)) {
    const params = scopeParams(scope, after);
    if (scope?.runId) {
      if (!options?.skipPrecheck) {
        const [source] = await nativeResponsePresentationPrecheckStatements(db, precheckShape(scope)).execute(params);
        if (!source) return [];
      }
      return nativeResponsePresentationCandidateStatements(db, candidateShape(scope, after, true)).execute(params);
    }
    const checkPendingEffects = await hasPendingStatusDecisionEffects(db, scope);
    return nativeResponsePresentationCandidateStatements(db, candidateShape(scope, after, checkPendingEffects)).execute(params);
  }
  if (scope?.runId) {
    if (!options?.skipPrecheck) {
      const [source] = await db.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
        .innerJoin(heartbeatRuns, sourceRunBinding()).where(and(sourceScope(scope), pendingSource()));
      if (!source) return [];
    }
    return nativeResponsePresentationCandidates(db, scope, after, true);
  }
  const checkPendingEffects = await hasPendingStatusDecisionEffects(db, scope);
  return nativeResponsePresentationCandidates(db, scope, after, checkPendingEffects);
}

export function nativeResponsePresentationPendingQuery() {
  return splitCandidateQuery();
}
