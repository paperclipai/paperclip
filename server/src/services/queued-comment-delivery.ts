import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { activityLog, heartbeatRunEvents, heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { ANTIGRAVITY_SWARM_REQUESTED_ACTION } from "./antigravity-swarm-refusal.js";
import { appendHeartbeatRunEvent } from "./heartbeat-run-events.js";
import { agentDirectoryPreparationWaitPredicate } from "./pre-dispatch-execution-evidence.js";

/** The wake reason an inbound chat message records (see chat inbound wakeups). */
export const EXTERNAL_CHAT_MESSAGE_WAKE_REASON = "External chat message received";
/** The mutation an inbound chat message wake records. */
export const EXTERNAL_CHAT_MESSAGE_WAKE_MUTATION = "chat_message_received";

/** Validate the whole saved queue, preserving order and original authors.
 * Call again under the task lock before adopting IDs into a new run.
 */
export async function undeliveredLegacyUserCommentIds(
  db: Db, companyId: string, issueId: string, agentId: string, commentIds: string[],
): Promise<string[]> {
  return undeliveredCommentIds(db, companyId, issueId, agentId, commentIds, signedInAuthorSql());
}

export async function undeliveredPersonCommentIds(
  db: Db, companyId: string, issueId: string, agentId: string, commentIds: string[],
): Promise<string[]> {
  return undeliveredCommentIds(db, companyId, issueId, agentId, commentIds, sql`(${signedInAuthorSql()}
    or (${issueComments.authorType} = 'system' and exists (select 1 from chat_actions inbound
      where inbound.company_id = ${companyId} and inbound.kind = 'inbound_wakeup'
        and inbound.payload->>'issueId' = ${issueId} and inbound.payload->>'commentId' = ${issueComments.id}::text)))`);
}

function signedInAuthorSql() {
  return sql`(${issueComments.authorType} = 'user' and nullif(trim(${issueComments.authorUserId}), '') is not null)`;
}

async function undeliveredCommentIds(
  db: Db, companyId: string, issueId: string, agentId: string, commentIds: string[], author: SQL,
): Promise<string[]> {
  if (!commentIds.length) return [];
  const comments = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
    inArray(issueComments.id, commentIds), author,
    isNull(issueComments.createdByRunId), isNull(issueComments.deletedAt),
    sql`nullif(trim(${issueComments.body}), '') is not null`,
  ));
  const valid = new Set(comments.map(comment => comment.id));
  if (valid.size === 0) return [];
  const validIdsCsv = [...valid].join(",");
  const previous = await db.execute<{ wakeCommentId: string | null; wakeCommentIds: unknown }>(sql`
    with candidate_runs as materialized (
      select
        company_id, agent_id, runtime_mode, status, started_at, error_code, result_json, context_snapshot
      from ${heartbeatRuns}
      where company_id = ${companyId}::uuid
        and (context_snapshot->>'wakeCommentId') = any(string_to_array(${validIdsCsv}, ','))
      union all
      select
        company_id, agent_id, runtime_mode, status, started_at, error_code, result_json, context_snapshot
      from ${heartbeatRuns}
      where company_id = ${companyId}::uuid
        and jsonb_typeof(context_snapshot->'wakeCommentIds') = 'array'
        and (context_snapshot->'wakeCommentIds') ?| string_to_array(${validIdsCsv}, ',')
    )
    select
      ${heartbeatRuns.contextSnapshot}->>'wakeCommentId' as "wakeCommentId",
      ${heartbeatRuns.contextSnapshot}->'wakeCommentIds' as "wakeCommentIds"
    from candidate_runs as heartbeat_runs
    where ${heartbeatRuns.companyId} = ${companyId}::uuid
      and ${heartbeatRuns.agentId} = ${agentId}::uuid
      and ${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}
      and not (${heartbeatRuns.status} = 'cancelled' and ${heartbeatRuns.startedAt} is null)
      and not coalesce(${heartbeatRuns.status} = 'cancelled' and ${heartbeatRuns.errorCode} = 'workspace_busy'
        and ${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'workspace_wait'
        and ${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb, false)
      and not coalesce(${agentDirectoryPreparationWaitPredicate()}, false)
  `);
  for (const row of previous) {
    if (typeof row.wakeCommentId === "string") valid.delete(row.wakeCommentId);
    if (Array.isArray(row.wakeCommentIds)) {
      for (const id of row.wakeCommentIds) if (typeof id === "string") valid.delete(id);
    }
  }
  if (valid.size === 0) return [];
  const received = await providerInputCommentIds(db, { companyId, issueId, agentId, commentIds: [...valid] }, true);
  const historyRead = await historyReadDeliveredCommentIds(db, { companyId, issueId, agentId,
    commentIds: [...valid].filter(id => !received.has(id)) });
  return commentIds.filter(id => valid.has(id) && !received.has(id) && !historyRead.has(id));
}

/**
 * Per-comment consumption (work-intent outbox, invariant 4). A succeeded run
 * of the wake's agent that started after the comment's latest revision
 * consumed it when it received the comment as its own wake input, or when it
 * was a retry of an interrupted turn whose task history included the comment
 * (the retry re-reads the whole thread). Task history alone does not consume
 * a message saved for its own turn, and a run that was already running never
 * counts: its context can be refreshed after the fact, and an edit made after
 * it started is still unread. Every path that replays a saved message reads
 * this before delivering it.
 *
 * A run that took the message into its first provider turn
 * (`firstTurnQueuedInput`, sealed by that run before `turn.start`) consumed
 * it once the provider accepted that turn, whatever the run's later outcome.
 * Before acceptance the receipt proves nothing and the message stays queued.
 */
export async function deliveredQueuedCommentIds(tx: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; commentIds: string[];
}): Promise<Set<string>> {
  if (input.commentIds.length === 0) return new Set();
  const { companyId, issueId } = input;
  const rows = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
    inArray(issueComments.id, input.commentIds),
    sql`(exists (select 1 from ${heartbeatRuns} delivered_run
      where delivered_run.company_id = ${companyId} and delivered_run.agent_id = ${input.agentId}
        and delivered_run.status = 'succeeded'
        and (delivered_run.native_issue_id = ${issueId} or delivered_run.context_snapshot->>'issueId' = ${issueId})
        and delivered_run.started_at > ${issueComments.createdAt}
        and delivered_run.started_at >= ${issueComments.updatedAt}
        and ${swarmRunDeliversOnlyItsRequest(sql`delivered_run`)}
        and (coalesce(delivered_run.context_snapshot->'wakeCommentIds', '[]'::jsonb) ? ${issueComments.id}::text
          or (delivered_run.retry_of_run_id is not null and jsonb_path_exists(delivered_run.context_snapshot, '$.executionContinuation.messages[*] ? (@.id == $id)',
            jsonb_build_object('id', ${issueComments.id}::text))
            /* A native turn bounds its history and keeps the complete envelope
               on the run. Only a message its sent prompt delivered whole counts. */
            and (jsonb_typeof(delivered_run.runner_profile_json->'nativeDeliveredContinuationMessages') is distinct from 'object'
              or delivered_run.runner_profile_json->'nativeDeliveredContinuationMessages' ? ${issueComments.id}::text
              /* A failed resume submits the bootstrap envelope instead of the compact delta. */
              or (delivered_run.runner_profile_json->'nativeBootstrapDeliveredContinuationMessages' ? ${issueComments.id}::text
                and exists (select 1 from ${heartbeatRunEvents} submitted
                  where submitted.company_id = ${companyId} and submitted.run_id = delivered_run.id
                    and submitted.event_type = 'turn.submitted'
                    and position('"schema":"paperclip.native-continuation.v1"' in left(coalesce(submitted.payload #>> '{prpEvent,payload,text}', ''), 200)) = 0
                    /* Recovery turns replace the task prompt with short instructions; only a
                       turn that carries the continuation section delivered the bootstrap history. */
                    and position('## Current request and continuation context' in coalesce(submitted.payload #>> '{prpEvent,payload,text}', '')) > 0)))
          or jsonb_path_exists(delivered_run.context_snapshot, '$.paperclipWake.messages[*] ? (@.id == $id)',
            jsonb_build_object('id', ${issueComments.id}::text)))))
    or ${steeredCommentDeliveredSql(companyId, issueId, input.agentId)}
    or ${firstTurnDeliveredSql(companyId, issueId, input.agentId)}
    or ${historyReadDeliveredSql(companyId, issueId, input.agentId)}
    or ${replacedSwarmRequestSql(companyId)})`,
  ));
  return new Set(rows.map(row => row.id));
}

function acknowledgedSteeringSql(run: SQL, commentId: SQL, sent: SQL) {
  return sql`(${sent}->>'runId' = ${run}.id::text
    and (${run}.result_json->'queuedSteeringAcknowledgements'->${commentId}->>'status' = 'acknowledged'
      or exists (select 1 from ${heartbeatRunEvents} ack
      where ack.company_id = ${run}.company_id and ack.run_id = ${run}.id
        and ack.agent_id = ${run}.agent_id and ack.event_type = 'item.completed'
        and ack.source_event_id is not null
        and ack.payload #>> '{prpEvent,payload,kind}' = 'steering_acknowledgement'
        and nullif(ack.payload #>> '{prpEvent,turnId}', '') is not null
        and ack.payload #>> '{prpEvent,itemId}' =
          (ack.payload #>> '{prpEvent,turnId}') || ':steer:' || ${commentId})))`;
}

export function steeredCommentDeliveredSql(companyId: string, issueId: string, agentId: string, runId?: string) {
  const id = sql`${issueComments.id}::text`;
  const sent = sql`steered.context_snapshot->'queuedSteeringInputs'->${id}`;
  return sql`(${issueComments.deletedAt} is null and exists (select 1 from ${heartbeatRuns} steered
    where steered.company_id = ${companyId} and steered.agent_id = ${agentId}
      and steered.status = 'succeeded' ${runId ? sql`and steered.id = ${runId}` : sql``}
      and (steered.native_issue_id = ${issueId} or (steered.native_issue_id is null
        and steered.context_snapshot->>'issueId' = ${issueId}))
      and ${acknowledgedSteeringSql(sql`steered`, id, sent)}
      and ${sent}->>'updatedAt' = to_char(${issueComments.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      and ${sent}->>'bodyHash' = encode(sha256(convert_to(${issueComments.body}, 'UTF8')), 'hex')))`;
}

export function acknowledgedSteeringInputsSql() {
  const inputs = sql`${heartbeatRuns.contextSnapshot}->'queuedSteeringInputs'`;
  return sql<Record<string, { bodyHash: string; updatedAt: string }> | null>`case when ${heartbeatRuns.status} = 'succeeded'
    and jsonb_typeof(${inputs}) = 'object' then
      (select jsonb_object_agg(input.id, input.sent)
        from jsonb_each(${inputs}) input(id, sent)
        where ${acknowledgedSteeringSql(sql`${heartbeatRuns}`, sql`input.id`, sql`input.sent`)})
    end`;
}

/**
 * A trusted /swarm run (services/antigravity-swarm.ts) sends the provider only
 * its recorded request comment. Other comments merged into its wake stay
 * undelivered and wait for an ordinary run.
 */
function swarmRunDeliversOnlyItsRequest(run: SQL) {
  return sql`(${run}.context_snapshot->>'antigravitySwarmCommentId' is null
    or ${run}.context_snapshot->>'antigravitySwarmCommentId' = ${issueComments.id}::text)`;
}

/**
 * SQL: the comment row `comment` (an `issue_comments` reference or alias) is a
 * signed-in user's recorded /swarm request on its task: the user wrote it and
 * the server recorded the request for that user (services/antigravity-swarm.ts).
 */
export function recordedSwarmRequestSql(companyId: string, comment: SQL) {
  return sql`(${comment}.author_user_id is not null and ${comment}.author_agent_id is null
    and exists (select 1 from ${activityLog} swarm_record
      where swarm_record.company_id = ${companyId} and swarm_record.entity_type = 'issue'
        and swarm_record.action = ${ANTIGRAVITY_SWARM_REQUESTED_ACTION}
        and swarm_record.entity_id = ${comment}.issue_id::text and swarm_record.actor_type = 'user'
        and swarm_record.actor_id = ${comment}.author_user_id
        and swarm_record.details->>'commentId' = ${comment}.id::text))`;
}

/**
 * A later user /swarm replaces an earlier one: once a newer recorded request
 * exists on the task, the earlier request is handled. It never runs, neither
 * as a swarm nor as ordinary work, and no backstop replays it.
 */
function replacedSwarmRequestSql(companyId: string) {
  const newer = sql.raw("newer_swarm_request");
  return sql`(${recordedSwarmRequestSql(companyId, sql`${issueComments}`)}
    and exists (select 1 from ${issueComments} ${newer}
      where ${newer}.company_id = ${companyId} and ${newer}.issue_id = ${issueComments.issueId}
        and ${newer}.deleted_at is null
        and (${newer}.created_at, ${newer}.id) > (${issueComments.createdAt}, ${issueComments.id})
        and ${recordedSwarmRequestSql(companyId, newer)}))`;
}

export const TASK_HISTORY_READ_EVENT = "task_history.read";

export async function recordTaskHistoryRead(db: Db, input: {
  companyId: string; agentId: string; runId: string; comments: ReadonlyArray<{ id: string; updatedAt: Date }>;
}): Promise<void> {
  if (input.comments.length === 0) return;
  await appendHeartbeatRunEvent(db, { companyId: input.companyId, runId: input.runId, agentId: input.agentId,
    eventType: TASK_HISTORY_READ_EVENT, stream: "system", level: "info",
    payload: { comments: Object.fromEntries(input.comments.map(comment => [comment.id, comment.updatedAt.toISOString()])) } });
}

const FULL_CONTEXT_PROGRESS_EVENT = "task_context.full_read_progress";

/** Saves how far a run has read its full context in order, so a restart can continue it. */
export async function recordFullContextProgress(db: Db, input: {
  companyId: string; agentId: string; runId: string; contextDigest: string; nextOffset: number;
}): Promise<void> {
  await appendHeartbeatRunEvent(db, { companyId: input.companyId, runId: input.runId, agentId: input.agentId,
    eventType: FULL_CONTEXT_PROGRESS_EVENT, stream: "system", level: "info",
    payload: { contextDigest: input.contextDigest, nextOffset: input.nextOffset } });
}

/** The next unread offset a run reached for this context digest, or null. */
export async function readFullContextProgress(db: Pick<Db, "select">, input: {
  companyId: string; runId: string; contextDigest: string;
}): Promise<number | null> {
  const [row] = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.companyId, input.companyId), eq(heartbeatRunEvents.runId, input.runId),
      eq(heartbeatRunEvents.eventType, FULL_CONTEXT_PROGRESS_EVENT),
      sql`${heartbeatRunEvents.payload}->>'contextDigest' = ${input.contextDigest}`))
    .orderBy(desc(heartbeatRunEvents.seq)).limit(1);
  const nextOffset = row?.payload?.nextOffset;
  return typeof nextOffset === "number" && Number.isSafeInteger(nextOffset) ? nextOffset : null;
}

export async function taskHistoryReadsForRun(db: Pick<Db, "select">, input: { companyId: string; runId: string }): Promise<Array<{
  commentId: string; readAt: Date; revision: Date;
}>> {
  const rows = await db.select({ readAt: heartbeatRunEvents.createdAt, payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, input.companyId),
      eq(heartbeatRunEvents.runId, input.runId), eq(heartbeatRunEvents.eventType, TASK_HISTORY_READ_EVENT)))
    .orderBy(heartbeatRunEvents.seq);
  const latest = new Map<string, { commentId: string; readAt: Date; revision: Date }>();
  for (const row of rows) {
    const comments = row.payload?.comments;
    if (!comments || typeof comments !== "object" || Array.isArray(comments)) continue;
    for (const [commentId, value] of Object.entries(comments as Record<string, unknown>)) {
      const revision = typeof value === "string" ? new Date(value) : null;
      if (revision && !Number.isNaN(revision.getTime())) latest.set(commentId, { commentId, readAt: row.readAt, revision });
    }
  }
  return [...latest.values()];
}

export async function historyReadDeliveredCommentIds(tx: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; commentIds: string[];
}): Promise<Set<string>> {
  if (input.commentIds.length === 0) return new Set();
  const rows = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId),
    inArray(issueComments.id, input.commentIds), historyReadDeliveredSql(input.companyId, input.issueId, input.agentId)));
  return new Set(rows.map(row => row.id));
}

export const COMMENT_EVIDENCE_REF_PREFIX = "comment:";

function historyReadDeliveredSql(companyId: string, issueId: string, agentId: string) {
  const handled = sql`exists (select 1 from ${heartbeatRunEvents} handled
        where handled.company_id = ${companyId} and handled.run_id = reading_run.id
          and handled.event_type = 'run.result.accepted'
          and (jsonb_path_exists(handled.payload, '$.prpEvent.payload.result.evidence[*].ref ? (@ starts with $ref)',
              jsonb_build_object('ref', ${COMMENT_EVIDENCE_REF_PREFIX} || ${issueComments.id}::text))
            or jsonb_path_exists(handled.payload, '$.prpEvent.payload.result.completionClaim.criteria[*].evidenceRefs[*] ? (@ starts with $ref)',
              jsonb_build_object('ref', ${COMMENT_EVIDENCE_REF_PREFIX} || ${issueComments.id}::text))))`;
  return sql`(${historyReadSql(companyId, agentId, sql`reading_run.native_issue_id = ${issueId}`, sql`and reading_run.status = 'succeeded' and ${handled}`)}
    or ${historyReadSql(companyId, agentId, sql`reading_run.context_snapshot->>'issueId' = ${issueId}`, sql`and reading_run.status = 'succeeded' and ${handled}`)})`;
}

function historyReadSql(companyId: string, agentId: string, binding: SQL, condition: SQL) {
  return sql`exists (select 1 from ${heartbeatRuns} reading_run
      cross join lateral (select 1 from ${heartbeatRunEvents} history_read
        where history_read.company_id = ${companyId} and history_read.run_id = reading_run.id
          and history_read.event_type = ${TASK_HISTORY_READ_EVENT}
          and (history_read.payload->'comments'->>${issueComments.id}::text)::timestamptz
            >= date_trunc('milliseconds', ${issueComments.updatedAt})
        limit 1) read_revision
      where reading_run.company_id = ${companyId} and ${binding}
        and reading_run.agent_id = ${agentId} ${condition}
        and reading_run.finished_at >= date_trunc('milliseconds', ${issueComments.updatedAt}) offset 0)`;
}

export async function readByEarlierTurnCommentIds(tx: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; commentIds: string[]; currentRunId?: string | null;
}): Promise<Set<string>> {
  if (input.commentIds.length === 0) return new Set();
  const { companyId, issueId, agentId } = input;
  const notCurrent = input.currentRunId ? sql`and reading_run.id <> ${input.currentRunId}` : sql``;
  const rows = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
    inArray(issueComments.id, input.commentIds),
    sql`(${historyReadSql(companyId, agentId, sql`reading_run.native_issue_id = ${issueId}`, notCurrent)}
      or ${historyReadSql(companyId, agentId, sql`reading_run.context_snapshot->>'issueId' = ${issueId}`, notCurrent)})`));
  return new Set(rows.map(row => row.id));
}

export async function commentsArrivedDuringRun(db: Pick<Db, "select">, input: {
  companyId: string; runId: string; agentId: string;
  comments: ReadonlyArray<{ id: string; authorAgentId: string | null; createdAt: Date; updatedAt: Date }>;
}): Promise<string[]> {
  if (input.comments.length === 0) return [];
  const [run] = await db.select({ startedAt: heartbeatRuns.startedAt }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  const startedAt = run?.startedAt;
  if (!startedAt) return [];
  return input.comments.filter(comment => comment.authorAgentId !== input.agentId
    && Math.max(comment.createdAt.getTime(), comment.updatedAt.getTime()) > startedAt.getTime()).map(comment => comment.id);
}

export function taskHistoryHandlingGuidance(commentIds: readonly string[]) {
  return commentIds.length === 0 ? {} : {
    arrivedDuringThisTurn: commentIds.map(id => `${COMMENT_EVIDENCE_REF_PREFIX}${id}`),
    handling: "These comments arrived while this turn was running. For each one this turn applies, include its ref in the evidence of paperclip_finish or paperclip_block. Paperclip delivers any comment that is not cited to you again in a new turn after this one.",
  };
}

/**
 * The comment row was taken into an accepted first provider turn of a run of
 * this agent on this task, and not edited after that run sealed its input.
 */
function firstTurnDeliveredSql(companyId: string, issueId: string, agentId: string) {
  return sql`exists (select 1 from ${heartbeatRuns} first_turn_run
      where first_turn_run.company_id = ${companyId} and first_turn_run.agent_id = ${agentId}
        and (first_turn_run.native_issue_id = ${issueId} or first_turn_run.context_snapshot->>'issueId' = ${issueId})
        and first_turn_run.context_snapshot->'firstTurnQueuedInput'->>'schema' = 'paperclip.first-turn-queued-input.v1'
        and first_turn_run.context_snapshot->'firstTurnQueuedInput'->>'runId' = first_turn_run.id::text
        and first_turn_run.context_snapshot->'firstTurnQueuedInput'->'commentIds' ? ${issueComments.id}::text
        and (first_turn_run.context_snapshot->'firstTurnQueuedInput'->>'claimedAt')::timestamptz >= date_trunc('milliseconds', ${issueComments.updatedAt})
        and exists (select 1 from ${heartbeatRunEvents} accepted
          where accepted.company_id = ${companyId} and accepted.run_id = first_turn_run.id
            and accepted.event_type in ('turn.accepted', 'turn.started')))`;
}

/**
 * The comment ids a run's own first-turn receipt sealed, once that run's
 * provider accepted the turn. A receipt alone proves nothing: the run may
 * have failed before acceptance, and a retry copies its predecessor's
 * receipt. A message edited after the seal is still undelivered. Same
 * evidence as `firstTurnDeliveredSql`.
 */
export function acceptedFirstTurnCommentIdsSql(run: { id: typeof heartbeatRuns.id; companyId: typeof heartbeatRuns.companyId;
  contextSnapshot: typeof heartbeatRuns.contextSnapshot }) {
  return sql<string[] | null>`case
    when ${run.contextSnapshot} #>> '{firstTurnQueuedInput,schema}' = 'paperclip.first-turn-queued-input.v1'
      and ${run.contextSnapshot} #>> '{firstTurnQueuedInput,runId}' = ${run.id}::text
      and ${run.contextSnapshot} #>> '{firstTurnQueuedInput,claimedAt}' is not null
      and jsonb_typeof(${run.contextSnapshot} #> '{firstTurnQueuedInput,commentIds}') = 'array'
      and exists (select 1 from ${heartbeatRunEvents} accepted
        where accepted.company_id = ${run.companyId} and accepted.run_id = ${run.id}
          and accepted.event_type in ('turn.accepted', 'turn.started'))
    then (select jsonb_agg(sealed_comment.id::text order by sealed.position)
      from (select case when raw.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then raw.id::uuid end as id, raw.position
        from jsonb_array_elements_text(${run.contextSnapshot} #> '{firstTurnQueuedInput,commentIds}')
          with ordinality as raw(id, position)) sealed
      join ${issueComments} sealed_comment on sealed_comment.id = sealed.id
        and sealed_comment.company_id = ${run.companyId}
      where (${run.contextSnapshot} #>> '{firstTurnQueuedInput,claimedAt}')::timestamptz
        >= date_trunc('milliseconds', sealed_comment.updated_at)) end`;
}

/** Ids that an accepted first provider turn already received (see `deliveredQueuedCommentIds`). */
export async function firstTurnDeliveredCommentIds(tx: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; commentIds: string[];
}): Promise<Set<string>> {
  return providerInputCommentIds(tx, input, false);
}

async function providerInputCommentIds(tx: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; commentIds: string[];
}, includeSteered: boolean): Promise<Set<string>> {
  if (input.commentIds.length === 0) return new Set();
  const first = firstTurnDeliveredSql(input.companyId, input.issueId, input.agentId);
  const rows = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId),
    inArray(issueComments.id, input.commentIds),
    includeSteered ? sql`(${first} or ${steeredCommentDeliveredSql(input.companyId, input.issueId, input.agentId)})` : first));
  return new Set(rows.map(row => row.id));
}
