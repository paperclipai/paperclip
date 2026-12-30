import { asc, desc, sql } from "drizzle-orm";
import { agents, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { providerWorkResumedSql, runTaskIdSql, usageLimitFailureSql } from "./attention-provider-limits.js";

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
  const latestExhaustionSelectMessage = options.compact
    ? sql`null::text as "message"`
    : sql`${heartbeatRunEvents.message} as "message"`;

  const legacyIssueText = legacyContextIssueTextSql();
  const resolvedIssueText = sql<string | null>`coalesce(
    ${heartbeatRuns.issueId}::text,
    ${heartbeatRuns.nativeIssueId}::text,
    ${legacyIssueText}
  )`;
  const resolvedIssueUuid = sql<string | null>`case
    when ${heartbeatRuns.issueId} is not null then ${heartbeatRuns.issueId}
    when ${heartbeatRuns.nativeIssueId} is not null then ${heartbeatRuns.nativeIssueId}
    else case
      when ${legacyIssueText} ~* ${UUID_PATTERN} then (${legacyIssueText})::uuid
      else null
    end
  end`;

  const closedIssuesJoin = options.excludeClosedIssues
    ? sql`left join ${issues}
        on ${issues.companyId} = ${companyId}
        and ${issues.id} = ${resolvedIssueUuid}`
    : sql``;

  const closedIssuesPredicate = options.excludeClosedIssues
    ? sql`and (
        case
          when ${heartbeatRuns.issueId} is null and ${heartbeatRuns.nativeIssueId} is null
            then (${legacyIssueText}) is null
          else false
        end
        or (
          ${issues.id} is not null
          and ${issues.status} not in ('done', 'cancelled')
          and ${issues.hiddenAt} is null
          and ${issues.harnessKind} is null
          and ${issues.scope} <> 'chat'
          and ${issues.conversationAgentId} is null
        )
      )`
    : sql``;

  const candidateRunsSubquery = sql`(
    with "latest_exhaustion" as materialized (
      select distinct on (${heartbeatRunEvents.runId})
        ${heartbeatRunEvents.runId} as "run_id",
        ${heartbeatRunEvents.id} as "event_id",
        ${latestExhaustionSelectMessage}
      from ${heartbeatRunEvents}
      where ${heartbeatRunEvents.companyId} = ${companyId}
        and ${heartbeatRunEvents.eventType} = 'lifecycle'
        and ${heartbeatRunEvents.message} like 'Bounded retry exhausted%'
      order by ${heartbeatRunEvents.runId} asc, ${heartbeatRunEvents.id} desc
    ),
    "candidate_runs" as materialized (
      select
        ${heartbeatRuns.id} as "run_id",
        "latest_exhaustion"."event_id" as "event_id",
        "latest_exhaustion"."message" as "exhaustion_message",
        ${resolvedIssueText} as "issue_key",
        ${heartbeatRuns.agentId} as "agent_id",
        ${agents.name} as "agent_name",
        ${heartbeatRuns.createdAt} as "created_at",
        count(*) over (partition by ${resolvedIssueText}, ${heartbeatRuns.agentId}) as "attempt_count"
      from ${heartbeatRuns}
      left join "latest_exhaustion"
        on "latest_exhaustion"."run_id" = ${heartbeatRuns.id}
      inner join ${agents}
        on ${heartbeatRuns.agentId} = ${agents.id}
        and ${agents.companyId} = ${companyId}
      ${closedIssuesJoin}
      where ${agents.status} <> 'terminated'
        and ${heartbeatRuns.companyId} = ${companyId}
        and ${heartbeatRuns.status} in ('failed', 'timed_out')
        ${closedIssuesPredicate}
    )
    select distinct on ("issue_key", "agent_id")
      "run_id", "agent_name", "event_id", "exhaustion_message", "issue_key", "agent_id", "attempt_count"
    from "candidate_runs"
    order by "issue_key" asc, "agent_id" asc, "created_at" desc, "run_id" desc
  ) as "candidate_runs"`;

  const contextSnapshotSql = options.compact || options.excludeClosedIssues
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
      )`;

  const runRowsSubquery = sql`(
    select
      ${heartbeatRuns.id} as "id",
      ${heartbeatRuns.companyId} as "company_id",
      ${heartbeatRuns.agentId} as "agent_id",
      "candidate_runs"."agent_name" as "agent_name",
      "candidate_runs"."issue_key" as "issue_key",
      "candidate_runs"."attempt_count" as "attempt_count",
      ${heartbeatRuns.status} as "status",
      ${options.compact ? sql`null::text` : heartbeatRuns.error} as "error",
      ${heartbeatRuns.errorCode} as "error_code",
      ${heartbeatRuns.issueId} as "issue_id",
      ${heartbeatRuns.nativeIssueId} as "native_issue_id",
      ${heartbeatRuns.contextSnapshot} as "raw_context_snapshot",
      ${heartbeatRuns.resultJson} -> 'providerFailure' as "provider_failure",
      case
        when ${heartbeatRuns.errorCode} = 'native_provider_usage_limit'
          and coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId}) is not null
        then exists(
          select 1 from ${issueRecoveryActions} hold where hold.company_id = ${heartbeatRuns.companyId}
            and hold.source_issue_id = coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})
            and hold.evidence->>'runId' = ${heartbeatRuns.id}::text and hold.cause = 'native_provider_usage_limit'
            and hold.status in ('resolved','cancelled'))
        else false
      end as "settled_provider_hold",
      coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId}) as "bound_task_id",
      ${contextSnapshotSql} as "context_snapshot",
      ${heartbeatRuns.createdAt} as "created_at",
      ${heartbeatRuns.updatedAt} as "updated_at",
      ${heartbeatRuns.finishedAt} as "finished_at",
      "candidate_runs"."event_id" as "event_id",
      ${options.compact ? sql`null::text` : sql`"candidate_runs"."exhaustion_message"`} as "exhaustion_message"
    from ${candidateRunsSubquery}
    inner join lateral (
      select *
      from ${heartbeatRuns}
      where ${heartbeatRuns.id} = "candidate_runs"."run_id"
        and ${heartbeatRuns.companyId} = ${companyId}
      limit 1
      offset 0
    ) as "heartbeat_runs" on true
    inner join ${agents}
      on ${agents.id} = ${heartbeatRuns.agentId}
      and ${agents.companyId} = ${companyId}
    where ${agents.status} <> 'terminated'
    offset 0
  ) as "run_rows"`;

  const runRowUsageLimit = usageLimitFailureSql({
    errorCode: sql`"run_rows"."error_code"`,
    providerFailureCategory: sql`"run_rows"."provider_failure" ->> 'category'`,
  });

  const runRowTaskId = runTaskIdSql({
    issueId: sql`"run_rows"."issue_id"`,
    nativeIssueId: sql`"run_rows"."native_issue_id"`,
    contextSnapshot: sql`"run_rows"."raw_context_snapshot"`,
  });

  const runRowProviderResumed = providerWorkResumedSql({
    companyId: sql`"run_rows"."company_id"`,
    createdAt: sql`"run_rows"."created_at"`,
    taskKey: runRowTaskId,
  });

  return db
    .select(
      {
      id: sql<string>`"run_rows"."id"`,
      companyId: sql<string>`"run_rows"."company_id"`,
      agentId: sql<string>`"run_rows"."agent_id"`,
      agentName: sql<string>`"run_rows"."agent_name"`,
      status: sql<string>`"run_rows"."status"`,
      error: sql<string | null>`"run_rows"."error"`,
      errorCode: sql<string | null>`"run_rows"."error_code"`,
      providerLimited: sql<boolean>`${runRowUsageLimit} is true`,
      providerResumed: sql<boolean>`case when ${runRowUsageLimit} then ${runRowProviderResumed} else false end`,
      providerRetryAt: sql<string | null>`case
        when ${runRowUsageLimit}
          then "run_rows"."provider_failure" ->> 'retryAt'
        else null
      end`,
      account: sql<string | null>`case
        when ${runRowUsageLimit}
          then coalesce(
            nullif("run_rows"."raw_context_snapshot"#>>'{aiConnection,subscriptionId}', ''),
            nullif("run_rows"."raw_context_snapshot"#>>'{aiConnection,connectionId}', '')
          )
        else null
      end`,
      settledProviderHold: sql<boolean>`"run_rows"."settled_provider_hold"`,
      boundTaskId: sql<string | null>`"run_rows"."bound_task_id"`,
      contextSnapshot: sql<Record<string, unknown>>`"run_rows"."context_snapshot"`,
      createdAt: sql<Date>`"run_rows"."created_at"`.mapWith(heartbeatRuns.createdAt),
      updatedAt: sql<Date>`"run_rows"."updated_at"`.mapWith(heartbeatRuns.updatedAt),
      finishedAt: sql<Date | null>`"run_rows"."finished_at"`.mapWith(heartbeatRuns.finishedAt),
      exhaustionMessage: sql<string | null>`"run_rows"."exhaustion_message"`,
      exhausted: sql<boolean>`"run_rows"."event_id" is not null`,
      failedAttemptCount: sql<number>`"run_rows"."attempt_count"`.mapWith(Number),
    })
    .from(runRowsSubquery)
    .orderBy(
      asc(sql`"run_rows"."issue_key"`),
      asc(sql`"run_rows"."agent_id"`),
      desc(sql`"run_rows"."created_at"`),
      desc(sql`"run_rows"."id"`),
    );
}
