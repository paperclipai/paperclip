import { sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issues,
  runIdentityContexts,
  type Db,
} from "@paperclipai/db";
import {
  DATABASE_WORK_CHANNEL,
  databaseWorkCommitNotification,
  publishDatabaseWorkSettled,
} from "@paperclipai/db/work-signals";
import { isUuidLike } from "@paperclipai/shared";
import { DELIVERY_QUEUES, type DeliveryQueue } from "./delivery-work-notifications.js";
import { ISSUE_RECOVERY_TASK_QUEUES } from "./issue-recovery-notifications.js";
import {
  RECOVERY_ORIGIN_KINDS,
  parseIssueGraphLivenessIncidentKey,
} from "./recovery/origins.js";
import { ATTENTION_RETENTION_MAX_ISSUE_IDS } from "./retention-work-notifications.js";

type RunIdentityContextRow = typeof runIdentityContexts.$inferSelect;

function buildChatMilestoneTopicsForIssue(
  companyId: string,
  issueId: string,
  attentionIssueIds?: readonly string[] | null,
): Array<[DeliveryQueue, string | undefined]> {
  const companyHint = JSON.stringify({ companyId });
  const graphHint = JSON.stringify({ companyId, graphIssueId: issueId });
  const issueHint = JSON.stringify({ companyId, issueId });
  const scopedIssueRunHint = JSON.stringify({
    companyId,
    issueId,
    runId: undefined,
    agentId: undefined,
  });
  const ghResponseHint = JSON.stringify({
    companyId,
    issueId,
    deliveryId: undefined,
    conversationId: undefined,
  });
  const sortedAttentionIds = attentionIssueIds ? [...new Set(attentionIssueIds)].sort() : null;
  const attentionHint = JSON.stringify({
    companyId,
    sourceKind: undefined,
    sourceId: undefined,
    issueId: sortedAttentionIds && sortedAttentionIds.length === 1 ? sortedAttentionIds[0] : undefined,
    issueIds:
      sortedAttentionIds &&
      sortedAttentionIds.length > 1 &&
      sortedAttentionIds.length <= ATTENTION_RETENTION_MAX_ISSUE_IDS
        ? sortedAttentionIds
        : undefined,
  });
  const companyQueues: DeliveryQueue[] = [
    DELIVERY_QUEUES.orphanBlockers,
    DELIVERY_QUEUES.activeRecoveryActions,
    DELIVERY_QUEUES.taskWatchdogs,
  ];
  const topics: Array<[DeliveryQueue, string | undefined]> = [];
  const pushGraphRecovery = () => {
    for (const q of companyQueues) topics.push([q, companyHint]);
    for (const q of ISSUE_RECOVERY_TASK_QUEUES) topics.push([q, graphHint]);
  };
  // notifyIssueReviewState
  pushGraphRecovery();
  topics.push([DELIVERY_QUEUES.nativeProcessSessions, companyHint]);
  topics.push([DELIVERY_QUEUES.executionReplacement, companyHint]);
  topics.push([DELIVERY_QUEUES.queuedRunDispatch, companyHint]);
  topics.push([DELIVERY_QUEUES.routineExecutionStatus, JSON.stringify({ issueId, companyId })]);
  topics.push([DELIVERY_QUEUES.issueMonitors, undefined]);
  pushGraphRecovery();
  topics.push([DELIVERY_QUEUES.externalConversationSettlement, issueHint]);
  topics.push([DELIVERY_QUEUES.nativeReviewResponse, scopedIssueRunHint]);
  topics.push([DELIVERY_QUEUES.attentionRetention, attentionHint]);
  pushGraphRecovery();
  topics.push([DELIVERY_QUEUES.nativeStatusReassessment, scopedIssueRunHint]);
  // notifyNativeResponsePresentation
  topics.push([DELIVERY_QUEUES.nativeResponsePresentation, scopedIssueRunHint]);
  // direct chat milestone queues
  topics.push([DELIVERY_QUEUES.chatGitHubReviewChecks, issueHint]);
  topics.push([DELIVERY_QUEUES.chatRunMilestones, issueHint]);
  topics.push([DELIVERY_QUEUES.chatNativeProgress, issueHint]);
  topics.push([DELIVERY_QUEUES.chatInboundWakeNotices, issueHint]);
  topics.push([DELIVERY_QUEUES.chatFailedRetryNotices, issueHint]);
  topics.push([DELIVERY_QUEUES.chatTerminalConfirmations, issueHint]);
  // notifyChatResponseAvailability
  topics.push([DELIVERY_QUEUES.nativeReviewResponse, scopedIssueRunHint]);
  topics.push([DELIVERY_QUEUES.chatGitHubTerminalResponses, ghResponseHint]);
  topics.push([DELIVERY_QUEUES.chatGitHubAcknowledgements, ghResponseHint]);
  return topics;
}

/**
 * Single-RTT atomic CTE fastpath for standard newly dispatched runs without
 * operator overrides, retries, or multi-message coalescing. Returns `null`
 * whenever any guard does not hold so `initializeRunIdentity` falls back
 * cleanly to its multi-step transaction.
 */
export async function tryInitializeRunIdentityFast(
  db: Db,
  input: {
    companyId: string;
    runId: string;
    responsibleUserId: string | null;
    messageIds?: string[];
    issueId?: string | null;
    interactionId?: string | null;
    parentRunId?: string | null;
    parentContextId?: string | null;
    cause: string;
  },
): Promise<RunIdentityContextRow | null> {
  const uniqueMessageIds = [...new Set((input.messageIds ?? []).filter((id) => isUuidLike(id)))];
  const singleMessageId = uniqueMessageIds.length === 1 ? uniqueMessageIds[0]! : null;
  const fastIssueId = input.issueId && isUuidLike(input.issueId) ? input.issueId : null;
  const fastParentContextId =
    input.parentContextId && isUuidLike(input.parentContextId) ? input.parentContextId : null;

  if (
    typeof db.execute !== "function" ||
    !isUuidLike(input.companyId) ||
    !isUuidLike(input.runId) ||
    (input.issueId != null && fastIssueId === null) ||
    (input.parentContextId != null && fastParentContextId === null) ||
    Boolean(input.interactionId) ||
    Boolean(input.parentRunId) ||
    uniqueMessageIds.length !== (input.messageIds ? new Set(input.messageIds).size : 0) ||
    uniqueMessageIds.length > 1
  ) {
    return null;
  }

  // Use a company-wide attention-retention hint (`null`) for pre-computed remote
  // pg_notify payloads so parent, blocked, and recovery-origin issues discovered
  // by `attention_affected` are never omitted on peer servers.
  const preNotifyTopics = fastIssueId
    ? buildChatMilestoneTopicsForIssue(input.companyId, fastIssueId, null)
    : [];
  const remotePayloads = [
    ...new Set(
      preNotifyTopics
        .map(([topic, hint]) => databaseWorkCommitNotification(db, topic, hint))
        .filter((payload): payload is string => Boolean(payload)),
    ),
  ];

  const fastRows = await db.execute<
    RunIdentityContextRow & {
      attentionIssueIds: string[] | null;
      attentionOriginKind: string | null;
      attentionOriginId: string | null;
    }
  >(sql`
    with locked_issue as materialized (
      select i.id, i.origin_kind, i.origin_id
      from ${issues} i
      where ${fastIssueId}::uuid is not null
        and i.id = ${fastIssueId}::uuid
        and i.company_id = ${input.companyId}::uuid
      for no key update
    ),
    locked_issue_barrier as materialized (
      select count(*)::int as locked_count
      from locked_issue
    ),
    locked_run as materialized (
      select
        hr.id,
        hr.company_id,
        hr.agent_id,
        hr.issue_id,
        hr.native_issue_id,
        hr.wakeup_request_id,
        hr.retry_of_run_id,
        hr.active_identity_context_id,
        hr.context_snapshot
      from ${heartbeatRuns} hr
      cross join locked_issue_barrier lib
      where (${fastIssueId}::uuid is null or lib.locked_count = 1)
        and hr.id = ${input.runId}::uuid
        and hr.company_id = ${input.companyId}::uuid
      for no key update
    ),
    wake_req as materialized (
      select awr.id, awr.payload, awr.idempotency_key
      from ${agentWakeupRequests} awr
      inner join locked_run lr on awr.id = lr.wakeup_request_id
      where awr.company_id = ${input.companyId}::uuid
        and awr.agent_id = lr.agent_id
        and awr.run_id = lr.id
    ),
    origin_ctx as materialized (
      select ric.id, ric.responsible_user_id, ric.cause
      from ${runIdentityContexts} ric
      where ${fastParentContextId}::uuid is not null
        and ric.id = ${fastParentContextId}::uuid
        and ric.company_id = ${input.companyId}::uuid
        and ric.status = 'accepted'
    ),
    existing_ctxs as materialized (
      select count(*)::int as cnt
      from ${runIdentityContexts} ric
      where ric.run_id = ${input.runId}::uuid
    ),
    msg_comment as materialized (
      select ic.id, ic.author_user_id
      from ${issueComments} ic
      where ${singleMessageId}::uuid is not null
        and ${fastIssueId}::uuid is not null
        and ic.id = ${singleMessageId}::uuid
        and ic.company_id = ${input.companyId}::uuid
        and ic.issue_id = ${fastIssueId}::uuid
    ),
    guard as materialized (
      select (
        exists (
          select 1 from locked_run lr
          where lr.active_identity_context_id is null
            and lr.retry_of_run_id is null
            and (lr.context_snapshot->>'taskRetryRequestId') is null
            and (lr.context_snapshot->>'retryOfRunId') is null
            and (
              (
                ${fastIssueId}::uuid is null
                and lr.native_issue_id is null
                and lr.issue_id is null
                and (lr.context_snapshot->>'issueId') is null
                and (lr.context_snapshot->>'taskId') is null
              )
              or (
                ${fastIssueId}::uuid is not null
                and exists (select 1 from locked_issue)
                and (lr.native_issue_id is null or lr.native_issue_id = ${fastIssueId}::uuid)
                and (lr.issue_id is null or lr.issue_id = ${fastIssueId}::uuid)
                and ((lr.context_snapshot->>'issueId') is null or (lr.context_snapshot->>'issueId') = ${fastIssueId}::text)
                and ((lr.context_snapshot->>'taskId') is null or (lr.context_snapshot->>'taskId') = ${fastIssueId}::text)
              )
            )
        )
        and not exists (
          select 1 from wake_req wr
          where (jsonb_typeof(wr.payload->'manualUserWake') = 'boolean' and (wr.payload->>'manualUserWake')::boolean = true)
            or coalesce(wr.idempotency_key, '') like 'queued-comment-interrupt:%'
        )
        and (${fastParentContextId}::uuid is null or exists (select 1 from origin_ctx))
        and (select cnt from existing_ctxs) = 0
      ) as ok
    ),
    ins_dispatch as (
      insert into ${runIdentityContexts} (
        company_id,
        run_id,
        revision,
        responsible_user_id,
        message_id,
        parent_context_id,
        cause,
        correlation_id,
        status,
        accepted_at
      )
      select
        ${input.companyId}::uuid,
        ${input.runId}::uuid,
        1,
        case
          when exists (select 1 from origin_ctx) then (select responsible_user_id from origin_ctx)
          else ${input.responsibleUserId}
        end,
        null,
        (select id from origin_ctx),
        case
          when (select cause from origin_ctx) = 'company_default' then 'company_default'
          else ${input.cause}
        end,
        'dispatch',
        'accepted',
        now()
      from guard g
      where g.ok
      returning *
    ),
    ins_msg as (
      insert into ${runIdentityContexts} (
        company_id,
        run_id,
        revision,
        responsible_user_id,
        message_id,
        parent_context_id,
        cause,
        correlation_id,
        status,
        accepted_at
      )
      select
        ${input.companyId}::uuid,
        ${input.runId}::uuid,
        2,
        mc.author_user_id,
        mc.id,
        d.id,
        'instruction',
        'message:' || mc.id::text,
        'accepted',
        now()
      from ins_dispatch d
      inner join msg_comment mc on mc.author_user_id is not null
      returning *
    ),
    winning_ctx as (
      select * from ins_msg
      union all
      select * from ins_dispatch where not exists (select 1 from ins_msg)
    ),
    upd_run as (
      update ${heartbeatRuns} hr
      set
        responsible_user_id = wc.responsible_user_id,
        active_identity_context_id = wc.id,
        updated_at = now()
      from winning_ctx wc
      where hr.id = ${input.runId}::uuid
        and hr.company_id = ${input.companyId}::uuid
      returning hr.id
    ),
    upd_issue as (
      update ${issues} u
      set continuation_identity_context_id = wc.id
      from winning_ctx wc
      where ${fastIssueId}::uuid is not null
        and u.id = ${fastIssueId}::uuid
        and u.company_id = ${input.companyId}::uuid
      returning u.id
    ),
    attention_affected as (
      with recursive affected(id) as (
        select li.id from locked_issue li where exists (select 1 from winning_ctx)
        union
        select parent.id from affected current cross join lateral (
          (select related_issue_id as id from issue_relations where company_id = ${input.companyId}::uuid
            and issue_id = current.id and type = 'blocks' limit ${ATTENTION_RETENTION_MAX_ISSUE_IDS + 1})
          union all select parent_id from issues where company_id = ${input.companyId}::uuid
            and id = current.id and parent_id is not null
        ) parent
      )
      select array_agg(id::text order by id::text) as ids
      from (select id from affected limit ${ATTENTION_RETENTION_MAX_ISSUE_IDS + 1}) bounded
    ),
    notify_remote as materialized (
      select pg_notify(${DATABASE_WORK_CHANNEL}, payload)
      from jsonb_array_elements_text(${JSON.stringify(remotePayloads)}::jsonb) as n(payload)
      where exists (select 1 from winning_ctx)
    )
    select
      wc.id,
      wc.company_id as "companyId",
      wc.run_id as "runId",
      wc.revision,
      wc.responsible_user_id as "responsibleUserId",
      wc.message_id as "messageId",
      wc.parent_context_id as "parentContextId",
      wc.cause,
      wc.correlation_id as "correlationId",
      wc.status,
      wc.created_at as "createdAt",
      wc.accepted_at as "acceptedAt",
      (select ids from attention_affected) as "attentionIssueIds",
      (select origin_kind from locked_issue) as "attentionOriginKind",
      (select origin_id from locked_issue) as "attentionOriginId",
      (select count(*)::int from notify_remote) as "notifiedCount"
    from winning_ctx wc
  `);
  const fastList = Array.isArray(fastRows)
    ? fastRows
    : ((fastRows as { rows?: typeof fastRows }).rows ?? []);
  const fast = fastList[0];
  if (!fast) return null;

  if (fastIssueId) {
    const hasRecoveryOriginRef =
      fast.attentionOriginKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery ||
      (fast.attentionOriginKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation &&
        parseIssueGraphLivenessIncidentKey(fast.attentionOriginId)?.companyId === input.companyId);
    const topics = buildChatMilestoneTopicsForIssue(
      input.companyId,
      fastIssueId,
      hasRecoveryOriginRef ? null : fast.attentionIssueIds,
    );
    for (const [topic, hint] of topics) {
      publishDatabaseWorkSettled(db, topic, hint);
    }
  }
  const {
    attentionIssueIds: _attentionIssueIds,
    attentionOriginKind: _attentionOriginKind,
    attentionOriginId: _attentionOriginId,
    ...createdContext
  } = fast;
  return {
    ...createdContext,
    createdAt:
      createdContext.createdAt instanceof Date
        ? createdContext.createdAt
        : new Date(createdContext.createdAt),
    acceptedAt:
      createdContext.acceptedAt == null
        ? null
        : createdContext.acceptedAt instanceof Date
          ? createdContext.acceptedAt
          : new Date(createdContext.acceptedAt),
  };
}
