import { agents, budgetRunAttempts, costEvents, heartbeatRuns, projects, teamMembers } from "@paperclipai/db";
import { sql, type SQL } from "drizzle-orm";

function assertColumnIndex(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`Invalid budget policy aggregate index: ${String(index)}`);
  }
  return String(index);
}

function buildTeamAgentsCteBodySql(companyId: string, teamId: string): SQL {
  return sql`
    select candidate.agent_id
    from (
      select case
        when tm.subject_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then tm.subject_id::uuid
        else null
      end as agent_id
      from ${teamMembers} tm
      where tm.team_id = ${teamId}::uuid
        and tm.subject_type = 'agent'
        and tm.company_id = ${companyId}::uuid
      union
      select a.id as agent_id
      from ${agents} a
      where a.company_id = ${companyId}::uuid
        and a.owner_team_id = ${teamId}::uuid
    ) candidate
    where candidate.agent_id is not null
  `;
}

function buildBlockingUnpricedCostEventSql(): SQL {
  return sql`(
    ce.cost_status = 'unpriced'
    and ce.billing_type <> 'subscription_included'
    and not (
      (
        ce.idempotency_key = 'heartbeat:' || ce.heartbeat_run_id::text || ':final'
        and exists (
          select 1
          from ${heartbeatRuns} lost_receipt_run
          where lost_receipt_run.id = ce.heartbeat_run_id
            and lost_receipt_run.company_id = ce.company_id
            and (
              lost_receipt_run.usage_json->>'accountingReceiptUnavailable' = 'true'
              or lost_receipt_run.usage_json->>'accountingClosureTimedOut' = 'true'
              or lost_receipt_run.usage_json->>'accountingCaptureFailed' = 'true'
              or coalesce(lost_receipt_run.usage_json->'pricingProvenance'->>'evidence', '') like '%lost on restore%'
            )
        )
      )
      or ce.cost_cents > 0
      or (
        ce.billing_type in ('metered_api', 'api', 'subscription')
        and ce.input_tokens = 0
        and ce.cached_input_tokens = 0
        and ce.output_tokens = 0
      )
    )
  )`;
}

/**
 * Computes one team-scoped `cost_events` ledger aggregate as a disjoint union:
 *   1. events attributed to any team agent (`cost_events_company_agent_occurred_idx`)
 *   2. events attributed to any team-owned project whose `agent_id` is null or
 *      not in the team's agent set (`cost_events_company_project_occurred_idx`)
 *
 * Fencing each branch with `CROSS JOIN LATERAL (... OFFSET 0)` prevents
 * PostgreSQL from collapsing the agent/project `OR` predicate into a full
 * sequential scan or company-wide `cost_events_company_occurred_idx` scan, while
 * counting overlap rows (team agent on a team project) once.
 */
export function buildTeamPolicyLedgerSubquery(input: {
  companyId: string;
  teamId: string;
  index: number;
  windowKind: string;
  start: Date;
  end: Date;
}): SQL {
  const idx = assertColumnIndex(input.index);
  const totalAlias = sql.raw(`"total${idx}"`);
  const unpricedAlias = sql.raw(`"unpriced${idx}"`);
  const timeBoundsSql =
    input.windowKind !== "lifetime"
      ? sql`and ce.occurred_at >= ${input.start.toISOString()}::timestamptz and ce.occurred_at < ${input.end.toISOString()}::timestamptz`
      : sql``;
  const blockingUnpricedSql = buildBlockingUnpricedCostEventSql();

  return sql`
    with team_agents as materialized (
      ${buildTeamAgentsCteBodySql(input.companyId, input.teamId)}
    )
    select
      coalesce(sum(matched.cost_cents), 0)::text as ${totalAlias},
      count(*) filter (where matched.is_blocking_unpriced)::int as ${unpricedAlias}
    from (
      select ce.cost_cents, ce.is_blocking_unpriced
      from team_agents ta
      cross join lateral (
        select
          ce.cost_cents,
          ${blockingUnpricedSql} as is_blocking_unpriced
        from ${costEvents} ce
        where ce.company_id = ${input.companyId}::uuid
          and ce.agent_id = ta.agent_id
          ${timeBoundsSql}
        offset 0
      ) ce
      union all
      select ce.cost_cents, ce.is_blocking_unpriced
      from (
        select p.id as project_id
        from ${projects} p
        where p.company_id = ${input.companyId}::uuid
          and p.owner_team_id = ${input.teamId}::uuid
      ) tp
      cross join lateral (
        select
          ce.cost_cents,
          ${blockingUnpricedSql} as is_blocking_unpriced
        from ${costEvents} ce
        where ce.company_id = ${input.companyId}::uuid
          and ce.project_id = tp.project_id
          and (
            ce.agent_id is null
            or not exists (select 1 from team_agents ta where ta.agent_id = ce.agent_id)
          )
          ${timeBoundsSql}
        offset 0
      ) ce
    ) matched
  `;
}

/**
 * Computes one team-scoped `budget_run_attempts` aggregate using the same
 * disjoint `team_agents` U (`team_projects` \ `team_agents`) lateral partition
 * over `budget_run_attempts_company_agent_attempted_at_idx` and
 * `budget_run_attempts_company_project_attempted_at_idx`.
 */
export function buildTeamPolicyRunCapSubquery(input: {
  companyId: string;
  teamId: string;
  index: number;
  windowKind: string;
  start: Date;
  end: Date;
  excludeRunId: string | null;
}): SQL {
  const idx = assertColumnIndex(input.index);
  const countAlias = sql.raw(`"count${idx}"`);
  const manualAlias = sql.raw(`"manual${idx}"`);
  const scheduledAlias = sql.raw(`"scheduled${idx}"`);
  const delegatedAlias = sql.raw(`"delegated${idx}"`);
  const webhookAlias = sql.raw(`"webhook${idx}"`);
  const retriedAlias = sql.raw(`"retried${idx}"`);
  const preLeaseFailedAlias = sql.raw(`"preLeaseFailed${idx}"`);
  const oldestAlias = sql.raw(`"oldest${idx}"`);

  const excludeSql = input.excludeRunId
    ? sql`and (bra.heartbeat_run_id is null or bra.heartbeat_run_id <> ${input.excludeRunId}::uuid)`
    : sql``;
  const timeBoundsSql =
    input.windowKind !== "lifetime"
      ? sql`and bra.attempted_at >= ${input.start.toISOString()}::timestamptz and bra.attempted_at <= ${input.end.toISOString()}::timestamptz`
      : sql``;

  return sql`
    with team_agents as materialized (
      ${buildTeamAgentsCteBodySql(input.companyId, input.teamId)}
    )
    select
      count(*)::int as ${countAlias},
      count(*) filter (where matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'manual')::int as ${manualAlias},
      count(*) filter (where matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'scheduled')::int as ${scheduledAlias},
      count(*) filter (where matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'delegated')::int as ${delegatedAlias},
      count(*) filter (where matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'webhook')::int as ${webhookAlias},
      count(*) filter (where matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'retried')::int as ${retriedAlias},
      count(*) filter (where matched.outcome = 'pre_lease_failed' or matched.trigger_kind = 'pre_lease_failed')::int as ${preLeaseFailedAlias},
      min(matched.attempted_at) as ${oldestAlias}
    from (
      select bra.outcome, bra.trigger_kind, bra.attempted_at
      from team_agents ta
      cross join lateral (
        select bra.outcome, bra.trigger_kind, bra.attempted_at
        from ${budgetRunAttempts} bra
        where bra.company_id = ${input.companyId}::uuid
          and bra.agent_id = ta.agent_id
          and bra.outcome <> 'blocked'
          ${excludeSql}
          ${timeBoundsSql}
        offset 0
      ) bra
      union all
      select bra.outcome, bra.trigger_kind, bra.attempted_at
      from (
        select p.id as project_id
        from ${projects} p
        where p.company_id = ${input.companyId}::uuid
          and p.owner_team_id = ${input.teamId}::uuid
      ) tp
      cross join lateral (
        select bra.outcome, bra.trigger_kind, bra.attempted_at
        from ${budgetRunAttempts} bra
        where bra.company_id = ${input.companyId}::uuid
          and bra.project_id = tp.project_id
          and bra.outcome <> 'blocked'
          and (
            bra.agent_id is null
            or not exists (select 1 from team_agents ta where ta.agent_id = bra.agent_id)
          )
          ${excludeSql}
          ${timeBoundsSql}
        offset 0
      ) bra
    ) matched
  `;
}
