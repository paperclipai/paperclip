import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { RunEfficiencyGroup } from "@paperclipai/shared";
import { resolveCostDateRange, type CostDateRange } from "./cost-date-range.js";
import { ordinaryInputTokens } from "./costs.js";
import { buildHeartbeatRunBoardReadSql } from "./heartbeat-run-privacy.js";

export async function runEfficiencyReport(
  db: Db,
  companyId: string,
  issueReadCondition: SQL<boolean>,
  range?: CostDateRange,
): Promise<RunEfficiencyGroup[]> {
  const { from, to } = resolveCostDateRange(range);
  const readable = buildHeartbeatRunBoardReadSql(issueReadCondition);
  const rows = await db.execute<RunEfficiencyGroup & Record<string, unknown>>(sql`
    with receipts as (
      select agent_id, heartbeat_run_id,
        sum(${ordinaryInputTokens}) as fresh, sum(cached_input_tokens) as cached, sum(output_tokens) as generated,
        sum(cost_cents) as spend,
        sum(cost_cents) filter (where billing_type = 'metered_api' and cost_status <> 'unpriced') as metered,
        count(*) filter (where cost_status = 'estimated') as estimated,
        count(*) filter (where cost_status = 'unpriced' and billing_type <> 'subscription_included') as unpriced
      from cost_events
      where company_id = ${companyId} and usage_kind = 'agent' and heartbeat_run_id is not null
        ${from ? sql`and occurred_at >= ${from.toISOString()}::timestamptz` : sql``}
        ${to ? sql`and occurred_at <= ${to.toISOString()}::timestamptz` : sql``}
      group by agent_id, heartbeat_run_id
    ), attributed as (
      select receipts.*, heartbeat_runs.issue_id, heartbeat_runs.created_at, heartbeat_runs.status,
        nullif(heartbeat_runs.session_id_before, '') is not null as prior_session,
        nullif(heartbeat_runs.session_id_after, '') is not null as end_session,
        case
          when heartbeat_runs.retry_of_run_id is not null or w.reason = 'task_retry' then 'retry'
          when w.reason in ('issue_commented', 'issue_reopened_via_comment', 'issue_comment_added', 'issue_comment_mentioned') then 'comment'
          when w.reason = 'issue_assigned' then 'assignment'
          when w.reason = 'heartbeat_timer' then 'timer'
          when heartbeat_runs.invocation_source in ('assignment','automation','on_demand','timer')
            then heartbeat_runs.invocation_source
          else 'other'
        end as reason
      from receipts
      join heartbeat_runs on heartbeat_runs.id = receipts.heartbeat_run_id
        and heartbeat_runs.company_id = ${companyId} and heartbeat_runs.agent_id = receipts.agent_id
      left join agent_wakeup_requests w on w.id = heartbeat_runs.wakeup_request_id
        and w.company_id = heartbeat_runs.company_id and w.agent_id = heartbeat_runs.agent_id
      where ${readable.sql}
    ), signals as (
      select *, coalesce(issue_id is not null and reason in ('retry','assignment','timer') and
        created_at - lag(created_at) over (
          partition by agent_id, issue_id, reason order by created_at, heartbeat_run_id
        ) <= case when reason = 'retry' then interval '1 hour' else interval '5 minutes' end, false) as repeated
      from attributed
    ), ranked as (
      select *, row_number() over (
        partition by reason order by repeated desc, spend desc, fresh + cached + generated desc, heartbeat_run_id
      ) as position
      from signals
    )
    select reason, count(*)::int as "runCount",
      sum(fresh)::float8 as "inputTokens", sum(cached)::float8 as "cachedInputTokens",
      sum(generated)::float8 as "outputTokens", sum(spend)::float8 as "costCents",
      sum(estimated)::int as "estimatedEventCount", sum(unpriced)::int as "unpricedEventCount",
      count(*) filter (where repeated)::int as "repeatedRuns",
      coalesce(sum(metered) filter (where repeated), 0)::float8 as "repeatedMeteredCents",
      count(*) filter (where prior_session)::int as "priorSessionRuns",
      count(*) filter (where prior_session or end_session)::int as "sessionKnownRuns",
      json_agg(json_build_object(
        'runId', heartbeat_run_id, 'agentId', agent_id, 'agentName', a.name,
        'createdAt', ranked.created_at, 'status', ranked.status, 'repeated', repeated,
        'costCents', spend, 'unpricedEventCount', unpriced, 'tokens', fresh + cached + generated
      ) order by position) filter (where position <= 5) as runs
    from ranked join agents a on a.id = ranked.agent_id and a.company_id = ${companyId}
    group by reason order by sum(spend) desc, sum(fresh + cached + generated) desc, reason
  `);
  return Array.from(rows);
}
