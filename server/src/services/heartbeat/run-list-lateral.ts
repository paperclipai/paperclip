import { sql } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import { sqlPositiveIntLiteral } from "../../database-id-filter.js";
import { HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS } from "../heartbeat-run-summary.js";

const HEARTBEAT_RUN_SUMMARY_RESULT_EXCERPT_MAX_CHARS = 120;
const HEARTBEAT_RUN_SUMMARY_SECRET_PREVIEW_MAX_CHARS = 8192;

const csHasSecretRedactionsSql = sql`jsonb_typeof("cs"."paperclip_secret_redactions") = 'array' and jsonb_array_length("cs"."paperclip_secret_redactions") > 0`;

export function buildContextSnapshotLateral(safeForLegacyEncoding: boolean) {
  if (safeForLegacyEncoding) {
    return sql`lateral (
      select
        max(e.value #>> '{}') filter (where e.key = 'issueId') as "issue_id",
        max(e.value #>> '{}') filter (where e.key = 'taskId') as "task_id",
        max(e.value #>> '{}') filter (where e.key = 'taskKey') as "task_key",
        max(e.value #>> '{}') filter (where e.key = 'commentId') as "comment_id",
        max(e.value #>> '{}') filter (where e.key = 'wakeCommentId') as "wake_comment_id",
        max(e.value #>> '{}') filter (where e.key = 'wakeReason') as "wake_reason",
        max(e.value #>> '{}') filter (where e.key = 'wakeSource') as "wake_source",
        max(e.value #>> '{}') filter (where e.key = 'wakeTriggerDetail') as "wake_trigger_detail",
        max(e.value #>> '{}') filter (where e.key = 'source') as "source"
      from jsonb_each(
        case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
          then ${heartbeatRuns.contextSnapshot}
          else '{}'::jsonb
        end
      ) as e(key, value)
      where e.key in (
        'issueId', 'taskId', 'taskKey', 'commentId', 'wakeCommentId',
        'wakeReason', 'wakeSource', 'wakeTriggerDetail', 'source'
      )
    ) as "cs"`;
  }

  return sql`lateral (
    select
      max(e.value #>> '{}') filter (where e.key = 'issueId') as "issue_id",
      max(e.value #>> '{}') filter (where e.key = 'taskId') as "task_id",
      max(e.value #>> '{}') filter (where e.key = 'taskKey') as "task_key",
      max(e.value #>> '{}') filter (where e.key = 'commentId') as "comment_id",
      max(e.value #>> '{}') filter (where e.key = 'wakeCommentId') as "wake_comment_id",
      max(e.value #>> '{}') filter (where e.key = 'wakeReason') as "wake_reason",
      max(e.value #>> '{}') filter (where e.key = 'wakeSource') as "wake_source",
      max(e.value #>> '{}') filter (where e.key = 'wakeTriggerDetail') as "wake_trigger_detail",
      max(e.value #>> '{}') filter (where e.key = 'source') as "source",
      (array_agg(e.value) filter (where e.key = 'paperclipSecretRedactions'))[1] as "paperclip_secret_redactions"
    from jsonb_each(
      case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
        then ${heartbeatRuns.contextSnapshot}
        else '{}'::jsonb
      end
    ) as e(key, value)
    where e.key in (
      'issueId', 'taskId', 'taskKey', 'commentId', 'wakeCommentId',
      'wakeReason', 'wakeSource', 'wakeTriggerDetail', 'source',
      'paperclipSecretRedactions'
    )
  ) as "cs"`;
}

export function buildResultJsonLateral(summary: boolean, safeForLegacyEncoding: boolean) {
  if (safeForLegacyEncoding) {
    return sql`lateral (
      select
        max(e.value #>> '{}') filter (where e.key = 'costUsd') as "cost_usd",
        max(e.value #>> '{}') filter (where e.key = 'cost_usd') as "cost_usd_snake",
        max(e.value #>> '{}') filter (where e.key = 'total_cost_usd') as "total_cost_usd"
      from jsonb_each(
        case when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object'
          then ${heartbeatRuns.resultJson}
          else '{}'::jsonb
        end
      ) as e(key, value)
      where e.key in ('costUsd', 'cost_usd', 'total_cost_usd')
    ) as "rj"`;
  }

  if (summary) {
    const previewBound = sqlPositiveIntLiteral(HEARTBEAT_RUN_SUMMARY_SECRET_PREVIEW_MAX_CHARS + 1);
    return sql`lateral (
      select
        max(left(e.value #>> '{}', ${previewBound})) filter (where e.key = 'summary') as "summary",
        max(left(e.value #>> '{}', ${previewBound})) filter (where e.key = 'result') as "result",
        max(left(e.value #>> '{}', 32)) filter (where e.key = 'billingType') as "billing_type",
        max(e.value #>> '{}') filter (where e.key = 'cacheAdjustedCostUsd') as "cache_adjusted_cost_usd",
        max(left(e.value #>> '{}', 64)) filter (where e.key = 'costUsdExact') as "cost_usd_exact",
        max(e.value #>> '{}') filter (where e.key = 'costUsd') as "cost_usd",
        max(e.value #>> '{}') filter (where e.key = 'cost_usd') as "cost_usd_snake",
        max(e.value #>> '{}') filter (where e.key = 'total_cost_usd') as "total_cost_usd",
        (array_agg(e.value) filter (where e.key = 'providerAccounting'))[1] as "provider_accounting",
        (array_agg(e.value) filter (where e.key = 'sourceResolvedWatchdogFold'))[1] as "source_resolved_watchdog_fold"
      from jsonb_each(
        case when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object'
          then ${heartbeatRuns.resultJson}
          else '{}'::jsonb
        end
      ) as e(key, value)
      where e.key in (
        'summary', 'result', 'billingType', 'cacheAdjustedCostUsd', 'costUsdExact',
        'costUsd', 'cost_usd', 'total_cost_usd', 'providerAccounting', 'sourceResolvedWatchdogFold'
      )
    ) as "rj"`;
  }

  const listSummaryBound = sqlPositiveIntLiteral(HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS);
  return sql`lateral (
    select
      max(left(e.value #>> '{}', ${listSummaryBound})) filter (where e.key = 'summary') as "summary",
      max(left(e.value #>> '{}', ${listSummaryBound})) filter (where e.key = 'result') as "result",
      max(left(e.value #>> '{}', ${listSummaryBound})) filter (where e.key = 'message') as "message",
      max(left(e.value #>> '{}', ${listSummaryBound})) filter (where e.key = 'error') as "error",
      max(e.value #>> '{}') filter (where e.key = 'costUsd') as "cost_usd",
      max(e.value #>> '{}') filter (where e.key = 'cost_usd') as "cost_usd_snake",
      max(e.value #>> '{}') filter (where e.key = 'total_cost_usd') as "total_cost_usd"
    from jsonb_each(
      case when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object'
        then ${heartbeatRuns.resultJson}
        else '{}'::jsonb
      end
    ) as e(key, value)
    where e.key in (
      'summary', 'result', 'message', 'error', 'costUsd', 'cost_usd', 'total_cost_usd'
    )
  ) as "rj"`;
}

export const lateralCostUsdColumn = sql<number | null>`coalesce(
  ("rj"."cost_usd")::numeric,
  ("rj"."cost_usd_snake")::numeric,
  ("rj"."total_cost_usd")::numeric
)`.as("costUsd");

export const lateralContextColumns = {
  contextIssueId: sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, "cs"."issue_id")`.as("contextIssueId"),
  contextTaskId: sql<string | null>`"cs"."task_id"`.as("contextTaskId"),
  contextTaskKey: sql<string | null>`"cs"."task_key"`.as("contextTaskKey"),
  contextCommentId: sql<string | null>`"cs"."comment_id"`.as("contextCommentId"),
  contextWakeCommentId: sql<string | null>`"cs"."wake_comment_id"`.as("contextWakeCommentId"),
  contextWakeReason: sql<string | null>`"cs"."wake_reason"`.as("contextWakeReason"),
  contextWakeSource: sql<string | null>`"cs"."wake_source"`.as("contextWakeSource"),
  contextWakeTriggerDetail: sql<string | null>`"cs"."wake_trigger_detail"`.as("contextWakeTriggerDetail"),
  contextTriggeredByRoutine: sql<boolean | null>`("cs"."source" = 'routine.dispatch')`.as("contextTriggeredByRoutine"),
} as const;

export const lateralRedactionColumn = {
  contextSecretRedactions: sql<unknown>`case
    when ${csHasSecretRedactionsSql}
      then "cs"."paperclip_secret_redactions"
    else null
  end`.as("contextSecretRedactions"),
} as const;

export const lateralListResultColumns = {
  resultSummary: sql<string | null>`"rj"."summary"`.as("resultSummary"),
  resultResult: sql<string | null>`"rj"."result"`.as("resultResult"),
  resultMessage: sql<string | null>`"rj"."message"`.as("resultMessage"),
  resultError: sql<string | null>`"rj"."error"`.as("resultError"),
  resultTotalCostUsd: sql<string | null>`"rj"."total_cost_usd"`.as("resultTotalCostUsd"),
  resultCostUsd: sql<string | null>`"rj"."cost_usd_snake"`.as("resultCostUsd"),
  resultCostUsdCamel: sql<string | null>`"rj"."cost_usd"`.as("resultCostUsdCamel"),
} as const;

export const lateralSummaryResultColumns = {
  summaryResultSummary: sql<string | null>`case
    when "rj"."summary" is not null then
      case
        when ${csHasSecretRedactionsSql}
          then case
            when length("rj"."summary") <= ${sqlPositiveIntLiteral(HEARTBEAT_RUN_SUMMARY_SECRET_PREVIEW_MAX_CHARS)}
              then "rj"."summary"
            else null
          end
        else left("rj"."summary", ${sqlPositiveIntLiteral(HEARTBEAT_RUN_SUMMARY_RESULT_EXCERPT_MAX_CHARS)})
      end
    else null
  end`.as("summaryResultSummary"),
  summaryResultText: sql<string | null>`case
    when "rj"."result" is not null
      and nullif(btrim("rj"."summary"), '') is null
      then case
        when ${csHasSecretRedactionsSql}
          then case
            when length("rj"."result") <= ${sqlPositiveIntLiteral(HEARTBEAT_RUN_SUMMARY_SECRET_PREVIEW_MAX_CHARS)}
              then "rj"."result"
            else null
          end
        else left("rj"."result", ${sqlPositiveIntLiteral(HEARTBEAT_RUN_SUMMARY_RESULT_EXCERPT_MAX_CHARS)})
      end
    else null
  end`.as("summaryResultText"),
  summaryResultBillingType: sql<string | null>`"rj"."billing_type"`.as("summaryResultBillingType"),
  summaryResultCacheAdjustedCostUsd: sql<string | null>`"rj"."cache_adjusted_cost_usd"`.as("summaryResultCacheAdjustedCostUsd"),
  summaryResultCostUsdExact: sql<string | null>`"rj"."cost_usd_exact"`.as("summaryResultCostUsdExact"),
  summaryResultCostUsd: sql<string | null>`"rj"."cost_usd"`.as("summaryResultCostUsd"),
  summaryResultCostUsdSnake: sql<string | null>`"rj"."cost_usd_snake"`.as("summaryResultCostUsdSnake"),
  summaryResultTotalCostUsd: sql<string | null>`"rj"."total_cost_usd"`.as("summaryResultTotalCostUsd"),
  summaryProviderAccountingUnavailable: sql<boolean | null>`case
    when jsonb_typeof("rj"."provider_accounting") = 'object'
      and ("rj"."provider_accounting" ->> 'externallyBilled') = 'true'
      and jsonb_typeof("rj"."provider_accounting" -> 'usage') = 'null'
      and jsonb_typeof("rj"."provider_accounting" -> 'cost') = 'null'
      then true
    else null
  end`.as("summaryProviderAccountingUnavailable"),
  summarySourceResolvedWatchdogFold: sql<Record<string, unknown> | null>`case
    when jsonb_typeof("rj"."source_resolved_watchdog_fold") = 'object'
      then nullif(
        jsonb_strip_nulls(
          jsonb_build_object(
            'sourceIssueId', left("rj"."source_resolved_watchdog_fold" ->> 'sourceIssueId', 128),
            'sourceIssueIdentifier', left("rj"."source_resolved_watchdog_fold" ->> 'sourceIssueIdentifier', 64),
            'sourceIssueStatus', left("rj"."source_resolved_watchdog_fold" ->> 'sourceIssueStatus', 64),
            'sameRunEvidenceKind', left("rj"."source_resolved_watchdog_fold" ->> 'sameRunEvidenceKind', 64),
            'sameRunEvidenceId', left("rj"."source_resolved_watchdog_fold" ->> 'sameRunEvidenceId', 128),
            'sameRunEvidenceAt', left("rj"."source_resolved_watchdog_fold" ->> 'sameRunEvidenceAt', 64),
            'silenceStartedAt', left("rj"."source_resolved_watchdog_fold" ->> 'silenceStartedAt', 64),
            'silenceAgeMs', case when jsonb_typeof("rj"."source_resolved_watchdog_fold" -> 'silenceAgeMs') = 'number'
              then "rj"."source_resolved_watchdog_fold" -> 'silenceAgeMs' else null end,
            'evaluationIssueId', left("rj"."source_resolved_watchdog_fold" ->> 'evaluationIssueId', 128),
            'evaluationIssueIdentifier', left("rj"."source_resolved_watchdog_fold" ->> 'evaluationIssueIdentifier', 64),
            'cleanup', case when jsonb_typeof("rj"."source_resolved_watchdog_fold" -> 'cleanup') = 'object'
              then jsonb_strip_nulls(
                jsonb_build_object(
                  'attempted', case when jsonb_typeof("rj"."source_resolved_watchdog_fold" #> '{cleanup,attempted}') = 'boolean'
                    then "rj"."source_resolved_watchdog_fold" #> '{cleanup,attempted}' else null end,
                  'outcome', left("rj"."source_resolved_watchdog_fold" #>> '{cleanup,outcome}', 64),
                  'adapterType', left("rj"."source_resolved_watchdog_fold" #>> '{cleanup,adapterType}', 64),
                  'pid', case when jsonb_typeof("rj"."source_resolved_watchdog_fold" #> '{cleanup,pid}') = 'number'
                    then "rj"."source_resolved_watchdog_fold" #> '{cleanup,pid}' else null end,
                  'processGroupId', case when jsonb_typeof("rj"."source_resolved_watchdog_fold" #> '{cleanup,processGroupId}') = 'number'
                    then "rj"."source_resolved_watchdog_fold" #> '{cleanup,processGroupId}' else null end,
                  'error', left("rj"."source_resolved_watchdog_fold" #>> '{cleanup,error}', 256)
                )
              )
              else null end
          )
        ),
        '{}'::jsonb
      )
    else null
  end`.as("summarySourceResolvedWatchdogFold"),
} as const;
