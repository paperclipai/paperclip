import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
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
 * Resolve a run's issue id with the exact precedence of
 * `boundTaskId ?? readRunIssueId(contextSnapshot)` so SQL pre-filtering matches
 * the JS fallback on every JSONB value shape.
 */
function resolvedRunIssueTextSql() {
  return sql<string | null>`coalesce(
    ${heartbeatRuns.issueId}::text,
    ${heartbeatRuns.nativeIssueId}::text,
    case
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
    end
  )`;
}

export function listAttentionExhaustedRuns(
  db: Db,
  companyId: string,
  options: ListAttentionExhaustedRunsOptions = {},
) {
  // Recovery can revisit an exhausted run. Deduplicate its historical events
  // before joining run data so duplicate events never multiply the wire payload.
  const latestExhaustion = db
    .selectDistinctOn([heartbeatRunEvents.runId], {
      runId: heartbeatRunEvents.runId,
      eventId: heartbeatRunEvents.id,
      message: heartbeatRunEvents.message,
    })
    .from(heartbeatRunEvents)
    // Keep both receipt filters as SQL literals. They must match the partial
    // index heartbeat_run_events_retry_exhausted_idx; a bound parameter would
    // stop a generic prepared plan from using it.
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      sql`${heartbeatRunEvents.eventType} = 'lifecycle'`,
      sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`,
    ))
    .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id))
    .as("latest_exhaustion");

  const resolvedIssueText = resolvedRunIssueTextSql();
  const resolvedIssueUuid = sql<string | null>`case when ${resolvedIssueText} ~* ${UUID_PATTERN} then (${resolvedIssueText})::uuid else null end`;

  const baseQuery = db
    .selectDistinctOn([resolvedIssueText, heartbeatRuns.agentId], {
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      agentName: agents.name,
      status: heartbeatRuns.status,
      error: options.compact ? sql<string | null>`null` : heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      providerLimited: sql<boolean>`${usageLimitFailure} is true`,
      providerResumed: sql<boolean>`case when ${usageLimitFailure} then ${providerWorkResumed} else false end`,
      providerRetryAt: sql<string | null>`${heartbeatRuns.resultJson}#>>'{providerFailure,retryAt}'`,
      account: sql<string | null>`coalesce(nullif(${heartbeatRuns.contextSnapshot}#>>'{aiConnection,subscriptionId}', ''),
        nullif(${heartbeatRuns.contextSnapshot}#>>'{aiConnection,connectionId}', ''))`,
      settledProviderHold: sql<boolean>`${heartbeatRuns.errorCode} = 'native_provider_usage_limit' and exists(
        select 1 from ${issueRecoveryActions} hold where hold.company_id = ${heartbeatRuns.companyId}
          and hold.source_issue_id = coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})
          and hold.evidence->>'runId' = ${heartbeatRuns.id}::text and hold.cause = 'native_provider_usage_limit'
          and hold.status in ('resolved','cancelled'))`,
      boundTaskId: sql<string | null>`coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})`,
      // Preserve JSON types and issueId/taskId fallback semantics without
      // transferring prompts, transcripts, or the rest of the run context.
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object(
        'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
        'taskId', ${heartbeatRuns.contextSnapshot} -> 'taskId'
      )`,
      createdAt: heartbeatRuns.createdAt,
      updatedAt: heartbeatRuns.updatedAt,
      finishedAt: heartbeatRuns.finishedAt,
      exhaustionMessage: options.compact ? sql<string | null>`null` : latestExhaustion.message,
      exhausted: sql<boolean>`${latestExhaustion.runId} is not null`,
      failedAttemptCount: sql<number>`count(*) over (partition by ${resolvedIssueText}, ${heartbeatRuns.agentId})`.mapWith(Number),
    })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
    .leftJoin(latestExhaustion, eq(latestExhaustion.runId, heartbeatRuns.id));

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
      notInArray(agents.status, ["terminated"]),
      inArray(heartbeatRuns.status, ["failed", "timed_out"]),
      options.excludeClosedIssues
        ? or(
            sql`${resolvedIssueText} is null`,
            and(
              sql`${issues.id} is not null`,
              notInArray(issues.status, ["done", "cancelled"]),
              isNull(issues.hiddenAt),
              isNull(issues.harnessKind),
              ne(issues.scope, "chat"),
              isNull(issues.conversationAgentId),
            ),
          )
        : undefined,
    ))
    .orderBy(asc(resolvedIssueText), asc(heartbeatRuns.agentId), desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
}
