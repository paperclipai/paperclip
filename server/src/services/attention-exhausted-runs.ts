import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import { agents, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";

import { providerWorkResumed, usageLimitFailure } from "./attention-provider-limits.js";

const UUID_PATTERN = "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$";

export type ListAttentionExhaustedRunsOptions = {
  /**
   * Drop runs bound to issues that are already closed, hidden, harness-owned,
   * or standing chats before evaluating per-run subqueries or returning rows.
   * Unkeyed runs (no issueId/taskId) are always preserved.
   */
  excludeClosedIssues?: boolean;
  /** Skip large error and exhaustion text columns when callers only need counts. */
  compact?: boolean;
};

/**
 * Extract a legacy run's issue id from `context_snapshot` with the exact
 * precedence of `readRunIssueId(contextSnapshot)` only when both native UUID
 * columns (`issue_id`, `native_issue_id`) are null.
 */
function legacyContextIssueTextSql() {
  return sql<string | null>`case
    when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'issueId') = 'string'
      then nullif(${heartbeatRuns.contextSnapshot} ->> 'issueId', '')
    when ${heartbeatRuns.contextSnapshot} -> 'issueId' is null
      or jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'issueId') = 'null'
      then case
        when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'taskId') = 'string'
          then nullif(${heartbeatRuns.contextSnapshot} ->> 'taskId', '')
        else null
      end
    else null
  end`;
}

export function listAttentionExhaustedRuns(
  db: Db,
  companyId: string,
  options: ListAttentionExhaustedRunsOptions = {},
) {
  // Recovery can revisit an exhausted run. Deduplicate its historical events
  // before joining run data so duplicate events never multiply the wire payload.
  // Keep both receipt filters as SQL literals so prepared statements match
  // `heartbeat_run_events_retry_exhausted_idx`, and omit `message` on compact
  // reads so Postgres can use an Index-Only Scan without heap visits.
  const exhaustionFilter = and(
    eq(heartbeatRunEvents.companyId, companyId),
    sql`${heartbeatRunEvents.eventType} = 'lifecycle'`,
    sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`,
  );
  const latestExhaustion = db
    .selectDistinctOn([heartbeatRunEvents.runId], {
      runId: heartbeatRunEvents.runId,
      eventId: heartbeatRunEvents.id,
      message: options.compact ? sql<string | null>`null` : heartbeatRunEvents.message,
    })
    .from(heartbeatRunEvents)
    .where(exhaustionFilter)
    .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id))
    .as("latest_exhaustion");

  const legacyIssueText = legacyContextIssueTextSql();
  const resolvedIssueUuid = sql<string | null>`case
    when ${heartbeatRuns.issueId} is not null then ${heartbeatRuns.issueId}
    when ${heartbeatRuns.nativeIssueId} is not null then ${heartbeatRuns.nativeIssueId}
    else case
      when ${legacyIssueText} ~* ${UUID_PATTERN} then (${legacyIssueText})::uuid
      else null
    end
  end`;

  const baseQuery = db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      agentName: agents.name,
      status: heartbeatRuns.status,
      error: options.compact ? sql<string | null>`null` : heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      providerLimited: sql<boolean>`${usageLimitFailure} is true`,
      providerResumed: sql<boolean>`case when ${usageLimitFailure} then ${providerWorkResumed} else false end`,
      providerRetryAt: sql<string | null>`case
        when ${usageLimitFailure}
          then ${heartbeatRuns.resultJson}#>>'{providerFailure,retryAt}'
        else null
      end`,
      account: sql<string | null>`case
        when ${usageLimitFailure}
          then coalesce(
            nullif(${heartbeatRuns.contextSnapshot}#>>'{aiConnection,subscriptionId}', ''),
            nullif(${heartbeatRuns.contextSnapshot}#>>'{aiConnection,connectionId}', '')
          )
        else null
      end`,
      settledProviderHold: sql<boolean>`case
        when ${heartbeatRuns.errorCode} = 'native_provider_usage_limit'
          and coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId}) is not null
        then exists(
          select 1 from ${issueRecoveryActions} hold where hold.company_id = ${heartbeatRuns.companyId}
            and hold.source_issue_id = coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})
            and hold.evidence->>'runId' = ${heartbeatRuns.id}::text and hold.cause = 'native_provider_usage_limit'
            and hold.status in ('resolved','cancelled'))
        else false
      end`,
      boundTaskId: sql<string | null>`coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})`,
      // Preserve JSON types and issueId/taskId fallback semantics while avoiding
      // `context_snapshot` detoast on attention lane reads (`compact` or
      // `excludeClosedIssues`) whenever `issue_id` or `native_issue_id` is
      // already bound (callers resolve `boundTaskId ?? readRunIssueId(contextSnapshot)`).
      contextSnapshot: options.compact || options.excludeClosedIssues
        ? sql<Record<string, unknown>>`case
            when ${heartbeatRuns.issueId} is not null then jsonb_build_object('issueId', ${heartbeatRuns.issueId}::text, 'taskId', null)
            when ${heartbeatRuns.nativeIssueId} is not null then jsonb_build_object('issueId', ${heartbeatRuns.nativeIssueId}::text, 'taskId', null)
            else jsonb_build_object(
              'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
              'taskId', ${heartbeatRuns.contextSnapshot} -> 'taskId'
            )
          end`
        : sql<Record<string, unknown>>`jsonb_build_object(
            'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
            'taskId', ${heartbeatRuns.contextSnapshot} -> 'taskId'
          )`,
      createdAt: heartbeatRuns.createdAt,
      updatedAt: heartbeatRuns.updatedAt,
      finishedAt: heartbeatRuns.finishedAt,
      exhaustionMessage: options.compact ? sql<string | null>`null` : latestExhaustion.message,
    })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
    .innerJoin(latestExhaustion, eq(latestExhaustion.runId, heartbeatRuns.id));

  const joinedQuery = options.excludeClosedIssues
    ? baseQuery.leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          sql`${issues.id} = ${resolvedIssueUuid}`,
        ),
      )
    : baseQuery;

  return joinedQuery
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(agents.companyId, companyId),
      sql`${agents.status} <> 'terminated'`,
      sql`${heartbeatRuns.status} in ('failed', 'timed_out')`,
      options.excludeClosedIssues
        ? or(
            and(
              isNull(heartbeatRuns.issueId),
              isNull(heartbeatRuns.nativeIssueId),
              sql`${legacyIssueText} is null`,
            ),
            and(
              sql`${issues.id} is not null`,
              sql`${issues.status} not in ('done', 'cancelled')`,
              isNull(issues.hiddenAt),
              isNull(issues.harnessKind),
              sql`${issues.scope} <> 'chat'`,
              isNull(issues.conversationAgentId),
            ),
          )
        : undefined,
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(latestExhaustion.eventId));
}
