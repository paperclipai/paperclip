import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  workspaceRestoreFailureCodesSql,
} from "@paperclipai/db";
import { RUN_FAILURE_CAUSE_MAX_LENGTH } from "@paperclipai/shared";
import { credentialAccessConnectionNameSql } from "./credential-access-visibility.js";
import { runUndoneFrom } from "./message-undo.js";
import type { ExecutionProjectionRunInput } from "./execution-projection.js";

export type ActivityRunResultBundle = {
  resultJson: Record<string, unknown> | null;
  failureCause: string | null;
  execResult: Record<string, unknown> | null;
};

export type ActivityRunContextBundle = {
  wakeCommentIds: string[] | null;
  firstTurnCommentIds: string[] | null;
  queuedCommentSourceWakeIds: string[] | null;
  triggeringChatInputId: string | null;
  wakeCommentId: string | null;
  contextCommentId: string | null;
  contextIssueId: string | null;
  taskRetryRequestId: string | null;
  execCtx: Record<string, unknown>;
};

const summarizedUsageJson = sql<Record<string, unknown> | null>`
  case
    when ${heartbeatRuns.usageJson} is null then null
    else (
      select jsonb_strip_nulls(jsonb_build_object(
        'inputTokens', coalesce(u."inputTokens", u."input_tokens"),
        'input_tokens', coalesce(u."input_tokens", u."inputTokens"),
        'outputTokens', coalesce(u."outputTokens", u."output_tokens"),
        'output_tokens', coalesce(u."output_tokens", u."outputTokens"),
        'cachedInputTokens', coalesce(u."cachedInputTokens", u."cached_input_tokens", u."cache_read_input_tokens"),
        'cached_input_tokens', coalesce(u."cached_input_tokens", u."cachedInputTokens", u."cache_read_input_tokens"),
        'cache_read_input_tokens', coalesce(u."cache_read_input_tokens", u."cached_input_tokens", u."cachedInputTokens"),
        'billingType', coalesce(u."billingType", u."billing_type"),
        'billing_type', coalesce(u."billing_type", u."billingType"),
        'costUsd', coalesce(u."costUsd", u."cost_usd", u."total_cost_usd"),
        'cost_usd', coalesce(u."cost_usd", u."costUsd", u."total_cost_usd"),
        'total_cost_usd', coalesce(u."total_cost_usd", u."cost_usd", u."costUsd")
      ))
      from (select ${heartbeatRuns.usageJson} as raw offset 0) _raw,
      lateral jsonb_to_record(
        case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
      ) as u(
        "inputTokens" jsonb,
        "input_tokens" jsonb,
        "outputTokens" jsonb,
        "output_tokens" jsonb,
        "cachedInputTokens" jsonb,
        "cached_input_tokens" jsonb,
        "cache_read_input_tokens" jsonb,
        "billingType" jsonb,
        "billing_type" jsonb,
        "costUsd" jsonb,
        "cost_usd" jsonb,
        "total_cost_usd" jsonb
      )
    )
  end
`.as("usageJson");

// A denied user needs the selected connection's name to repair their task.
// Other readers need the connection's existing human sharing permission.
// A malformed present Stop receipt must stay unconfirmed, not disappear.
// Single-pass `jsonb_to_record` detoasts `result_json` once per row instead
// of 30+ times across separate JSONB operators and execution-projection reads.
function summarizedResultBundle(viewerUserId: string | null) {
  return sql<ActivityRunResultBundle | null>`
    case
      when ${heartbeatRuns.resultJson} is null then null
      else (
        select jsonb_build_object(
          'resultJson', jsonb_strip_nulls(jsonb_build_object(
            'conversationReset', r."conversationReset",
            'executionCancellation', case when _raw.raw ? 'executionCancellation'
              then jsonb_build_object('state', case
                when jsonb_typeof(r."executionCancellation") = 'object'
                  and r."executionCancellation" ->> 'state' in ('requested', 'acknowledged')
                then r."executionCancellation" ->> 'state' else 'unknown' end) end,
            'nativeCancellation', case
              when jsonb_typeof(r."nativeCancellation") = 'object'
                and r."nativeCancellation" ->> 'schema' = 'paperclip.native-cancellation.v1'
                and r."nativeCancellation" ->> 'runId' = ${heartbeatRuns.id}::text
                and r."nativeCancellation" ->> 'companyId' = ${heartbeatRuns.companyId}::text
                and r."nativeCancellation" ->> 'dispatchState' in ('pending', 'acknowledged')
              then jsonb_build_object('schema', 'paperclip.native-cancellation.v1',
                'runId', ${heartbeatRuns.id}, 'companyId', ${heartbeatRuns.companyId},
                'dispatchState', r."nativeCancellation" ->> 'dispatchState') end,
            'configurationIncomplete', case
              when r."configurationIncomplete" ->> 'reason' = 'workspace_base_ref_unresolved'
              then jsonb_build_object('reason', 'workspace_base_ref_unresolved')
              when ${heartbeatRuns.errorCode} = 'configuration_incomplete'
              and (r."configurationIncomplete" ->> 'selectionFailure' = 'ai_connection_credential_not_shared'
                or ${heartbeatRuns.error} = 'This credential is not shared with the responsible user')
              then jsonb_build_object(
                'selectionFailure', case when r."configurationIncomplete" ->> 'selectionFailure' = 'ai_connection_credential_not_shared'
                  then 'ai_connection_credential_not_shared' end,
                'credentialAccess', jsonb_build_object(
                  'connectionName', ${credentialAccessConnectionNameSql(viewerUserId)}
                )
              ) end,
            'workspaceRestoreFailure', case when r."workspaceRestoreFailure" #>> '{}'
              in (${workspaceRestoreFailureCodesSql})
              then r."workspaceRestoreFailure" end,
            'workspaceRestorePath', case when length(r."workspaceRestorePath" #>> '{}') <= 180
              then r."workspaceRestorePath" end,
            'providerFailure', case when ${heartbeatRuns.errorCode} = 'antigravity_swarm_unavailable'
              and jsonb_typeof(r."providerFailure") = 'object'
              then jsonb_strip_nulls(jsonb_build_object(
                'provider', r."providerFailure" ->> 'provider',
                'retryability', r."providerFailure" ->> 'retryability')) end,
            'finalResponseRecorded', case when jsonb_typeof(r."finalResponseRecorded") = 'boolean'
              then r."finalResponseRecorded" end,
            'billingType', coalesce(r."billingType", r."billing_type"),
            'billing_type', coalesce(r."billing_type", r."billingType"),
            'costUsd', coalesce(r."costUsd", r."cost_usd", r."total_cost_usd"),
            'cost_usd', coalesce(r."cost_usd", r."costUsd", r."total_cost_usd"),
            'total_cost_usd', coalesce(r."total_cost_usd", r."cost_usd", r."costUsd"),
            'stopReason', r."stopReason",
            'effectiveTimeoutSec', r."effectiveTimeoutSec",
            'effectiveTimeoutMs', r."effectiveTimeoutMs",
            'timeoutConfigured', r."timeoutConfigured",
            'timeoutSource', r."timeoutSource",
            'timeoutFired', r."timeoutFired"
          )),
          'failureCause', case when jsonb_typeof(r."failureCause") = 'string'
            then left(r."failureCause" #>> '{}', ${RUN_FAILURE_CAUSE_MAX_LENGTH + 1}) end,
          'execResult', jsonb_build_object(
            'cancellation', jsonb_build_object(
              'source', left(r.cancellation ->> 'source', 32),
              'expected', r.cancellation -> 'expected',
              'initiator', jsonb_build_object('type', left(r.cancellation -> 'initiator' ->> 'type', 32)),
              'reason', left(r.cancellation ->> 'reason', 512),
              'recordedAt', left(r.cancellation ->> 'recordedAt', 64)
            ),
            'executionCancellation', jsonb_build_object(
              'state', left(r."executionCancellation" ->> 'state', 32),
              'proof', left(r."executionCancellation" ->> 'proof', 64)
            ),
            'finalizationPhase', r."finalizationPhase",
            'finalizationReasonCode', r."finalizationReasonCode"
          )
        )
        from (select ${heartbeatRuns.resultJson} as raw offset 0) _raw,
        lateral jsonb_to_record(
          case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
        ) as r(
          "conversationReset" jsonb,
          "executionCancellation" jsonb,
          "nativeCancellation" jsonb,
          "configurationIncomplete" jsonb,
          "workspaceRestoreFailure" jsonb,
          "workspaceRestorePath" jsonb,
          "providerFailure" jsonb,
          "finalResponseRecorded" jsonb,
          "billingType" jsonb,
          "billing_type" jsonb,
          "costUsd" jsonb,
          "cost_usd" jsonb,
          "total_cost_usd" jsonb,
          "stopReason" jsonb,
          "effectiveTimeoutSec" jsonb,
          "effectiveTimeoutMs" jsonb,
          "timeoutConfigured" jsonb,
          "timeoutSource" jsonb,
          "timeoutFired" jsonb,
          "failureCause" jsonb,
          cancellation jsonb,
          "finalizationPhase" jsonb,
          "finalizationReasonCode" jsonb
        )
      )
    end
  `.as("_resultBundle");
}

// Single-pass `jsonb_to_record` detoasts `context_snapshot` once per row.
const summarizedContextBundle = sql<ActivityRunContextBundle | null>`
  case
    when ${heartbeatRuns.contextSnapshot} is null then null
    else (
      select jsonb_build_object(
        'wakeCommentIds', c."wakeCommentIds",
        'firstTurnCommentIds', case
          when c."firstTurnQueuedInput" ->> 'schema' = 'paperclip.first-turn-queued-input.v1'
            and c."firstTurnQueuedInput" ->> 'runId' = ${heartbeatRuns.id}::text
            and c."firstTurnQueuedInput" ->> 'claimedAt' is not null
            and jsonb_typeof(c."firstTurnQueuedInput" -> 'commentIds') = 'array'
            and exists (select 1 from ${heartbeatRunEvents} accepted
              where accepted.company_id = ${heartbeatRuns.companyId} and accepted.run_id = ${heartbeatRuns.id}
                and accepted.event_type in ('turn.accepted', 'turn.started'))
          then (select jsonb_agg(sealed_comment.id::text order by sealed.position)
            from (select case when raw.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then raw.id::uuid end as id, raw.position
              from jsonb_array_elements_text(c."firstTurnQueuedInput" -> 'commentIds')
                with ordinality as raw(id, position)) sealed
            join ${issueComments} sealed_comment on sealed_comment.id = sealed.id
              and sealed_comment.company_id = ${heartbeatRuns.companyId}
            where (c."firstTurnQueuedInput" ->> 'claimedAt')::timestamptz
              >= date_trunc('milliseconds', sealed_comment.updated_at)) end,
        'queuedCommentSourceWakeIds', c."queuedCommentSourceWakeIds",
        'triggeringChatInputId', case when c."wakeReason" #>> '{}' = 'issue_commented'
          then coalesce(c."interactionId", c."wakeCommentId", c."commentId") end,
        'wakeCommentId', c."wakeCommentId",
        'contextCommentId', c."commentId",
        'contextIssueId', c."issueId" #>> '{}',
        'taskRetryRequestId', c."taskRetryRequestId",
        'execCtx', jsonb_build_object(
          'issueId', c."issueId",
          'wakeReason', c."wakeReason",
          'failureRetriesBeforeAiConnectionWait', c."failureRetriesBeforeAiConnectionWait",
          'failureRetriesBeforeWorkspaceWait', c."failureRetriesBeforeWorkspaceWait",
          'executionRetryAccounting', c."executionRetryAccounting"
        )
      )
      from (select ${heartbeatRuns.contextSnapshot} as raw offset 0) _raw,
      lateral jsonb_to_record(
        case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
      ) as c(
        "wakeCommentIds" jsonb,
        "firstTurnQueuedInput" jsonb,
        "queuedCommentSourceWakeIds" jsonb,
        "wakeReason" jsonb,
        "interactionId" text,
        "wakeCommentId" text,
        "commentId" text,
        "issueId" jsonb,
        "taskRetryRequestId" text,
        "failureRetriesBeforeAiConnectionWait" jsonb,
        "failureRetriesBeforeWorkspaceWait" jsonb,
        "executionRetryAccounting" jsonb
      )
    )
  end
`.as("_ctxBundle");

export function activityRunProjectionRestColumns(viewerUserId: string | null) {
  return {
    runtimeMode: heartbeatRuns.runtimeMode,
    wakeupRequestId: heartbeatRuns.wakeupRequestId,
    status: heartbeatRuns.status,
    agentId: heartbeatRuns.agentId,
    adapterType: agents.adapterType,
    startedAt: heartbeatRuns.startedAt,
    finishedAt: heartbeatRuns.finishedAt,
    createdAt: heartbeatRuns.createdAt,
    invocationSource: heartbeatRuns.invocationSource,
    responsibleUserId: heartbeatRuns.responsibleUserId,
    errorCode: heartbeatRuns.errorCode,
    error: sql<string | null>`case when ${heartbeatRuns.status} = 'failed'
      and ${heartbeatRuns.errorCode} = 'native_provider_model_rejected' then left(${heartbeatRuns.error}, 2000)
      when ${heartbeatRuns.status} = 'failed' and ${heartbeatRuns.error} = 'This credential is not shared with the responsible user'
      then 'This credential is not shared with the responsible user' else null end`,
    usageJson: summarizedUsageJson,
    _resultBundle: summarizedResultBundle(viewerUserId),
    _ctxBundle: summarizedContextBundle,
    logBytes: heartbeatRuns.logBytes,
    retryOfRunId: heartbeatRuns.retryOfRunId,
    // The chat leaves out what a run did after this time, because the person
    // undid the message it was answering. Run history keeps all of it.
    undoneFrom: runUndoneFrom(),
    scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
    scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
    scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
    livenessState: heartbeatRuns.livenessState,
    livenessReason: heartbeatRuns.livenessReason,
    continuationAttempt: heartbeatRuns.continuationAttempt,
    lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
    nextAction: heartbeatRuns.nextAction,
    // Extra scalar columns required by `executionProjectionsForRuns`, stripped in `formatRun`.
    _driverKind: heartbeatRuns.driverKind,
    _executionControlDeadlineAt: heartbeatRuns.executionControlDeadlineAt,
    _lastOutputAt: heartbeatRuns.lastOutputAt,
    _nativeIssueId: heartbeatRuns.nativeIssueId,
    _processPid: heartbeatRuns.processPid,
  };
}

function sampleProjectedRunSelect(db: Db, viewerUserId: string | null) {
  return db
    .select({ runId: heartbeatRuns.id, ...activityRunProjectionRestColumns(viewerUserId) })
    .from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)));
}

export type ProjectedActivityRunRow = Awaited<ReturnType<typeof sampleProjectedRunSelect>>[number];

export function buildPreloadedExecutionRunFromProjected(
  companyId: string,
  run: ProjectedActivityRunRow,
): ExecutionProjectionRunInput {
  const execCtx = run._ctxBundle?.execCtx;
  const execResult = run._resultBundle?.execResult ?? null;
  return {
    id: run.runId,
    companyId,
    agentId: run.agentId,
    finishedAt: run.finishedAt,
    lastOutputAt: run._lastOutputAt,
    lastUsefulActionAt: run.lastUsefulActionAt,
    nextAction: run.nextAction,
    runtimeMode: run.runtimeMode,
    startedAt: run.startedAt,
    status: run.status,
    driverKind: run._driverKind,
    errorCode: run.errorCode,
    executionControlDeadlineAt: run._executionControlDeadlineAt,
    nativeIssueId: run._nativeIssueId,
    processPid: run._processPid,
    retryOfRunId: run.retryOfRunId,
    scheduledRetryAt: run.scheduledRetryAt,
    scheduledRetryAttempt: run.scheduledRetryAttempt,
    scheduledRetryReason: run.scheduledRetryReason,
    contextSnapshot: execCtx
      ? {
          issueId: execCtx.issueId ?? null,
          wakeReason: execCtx.wakeReason ?? null,
          failureRetriesBeforeAiConnectionWait: execCtx.failureRetriesBeforeAiConnectionWait ?? null,
          failureRetriesBeforeWorkspaceWait: execCtx.failureRetriesBeforeWorkspaceWait ?? null,
          executionRetryAccounting: execCtx.executionRetryAccounting ?? null,
        }
      : {
          issueId: null,
          wakeReason: null,
          failureRetriesBeforeAiConnectionWait: null,
          failureRetriesBeforeWorkspaceWait: null,
          executionRetryAccounting: null,
        },
    resultJson: execResult,
  };
}
