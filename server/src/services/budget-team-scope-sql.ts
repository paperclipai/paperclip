import { agents, budgetRunAttempts, costEvents, heartbeatRuns, projects, teamMembers } from "@paperclipai/db";
import { sql, type SQL } from "drizzle-orm";

export type TeamWindowPolicyEntry = {
  index: number;
  windowKind: string;
  start: Date;
  end: Date;
  includeInBounds?: boolean;
};

function assertNonNegativeInt(value: number, label: string): string {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return String(value);
}

export function buildTeamAgentsCteBodySql(companyId: string, teamId: string): SQL {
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

export function buildBlockingUnpricedCostEventSql(): SQL {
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

function buildEnvelopeBoundsSql(
  columnSql: SQL,
  entries: readonly TeamWindowPolicyEntry[],
  inclusiveEnd: boolean,
): SQL {
  const activeEntries = entries.filter((entry) => entry.includeInBounds !== false);
  const boundedSource = activeEntries.length > 0 ? activeEntries : entries;
  if (boundedSource.some((entry) => entry.windowKind === "lifetime")) {
    return sql``;
  }
  const endOp = inclusiveEnd ? sql`<=` : sql`<`;
  if (boundedSource.length === 1) {
    const only = boundedSource[0]!;
    return sql`and ${columnSql} >= ${only.start.toISOString()}::timestamptz and ${columnSql} ${endOp} ${only.end.toISOString()}::timestamptz`;
  }
  const minStartSql = sql`least(${sql.join(
    boundedSource.map((entry) => sql`${entry.start.toISOString()}::timestamptz`),
    sql`, `,
  )})`;
  const maxEndSql = sql`greatest(${sql.join(
    boundedSource.map((entry) => sql`${entry.end.toISOString()}::timestamptz`),
    sql`, `,
  )})`;
  return sql`and ${columnSql} >= ${minStartSql} and ${columnSql} ${endOp} ${maxEndSql}`;
}

/**
 * Computes all `cost_events` ledger window aggregates for one `(companyId, teamId)`
 * scope in a single disjoint scan:
 *   1. events attributed to any team agent (`cost_events_company_agent_occurred_idx`)
 *   2. events attributed to any team-owned project whose `agent_id` is null or
 *      not in the team's agent set (`cost_events_company_project_occurred_idx`)
 *
 * Multiple budget windows for the same team share one scan over the group's
 * time envelope and compute each window's exact totals with `FILTER (WHERE ...)`.
 */
export function buildTeamGroupLedgerSubquery(input: {
  groupIndex: number;
  companyId: string;
  teamId: string;
  policies: readonly TeamWindowPolicyEntry[];
}): SQL {
  const cteIdent = sql.raw(`team_agents_${assertNonNegativeInt(input.groupIndex, "team ledger group index")}`);
  const timeBoundsSql = buildEnvelopeBoundsSql(sql`ce.occurred_at`, input.policies, false);
  const blockingUnpricedSql = buildBlockingUnpricedCostEventSql();
  const needsPerPolicyFilter = input.policies.length > 1;

  const selectColumns: SQL[] = [];
  for (const policy of input.policies) {
    const idx = assertNonNegativeInt(policy.index, "budget policy aggregate index");
    const totalAlias = sql.raw(`"total${idx}"`);
    const unpricedAlias = sql.raw(`"unpriced${idx}"`);
    const windowFilter =
      needsPerPolicyFilter && policy.windowKind !== "lifetime"
        ? sql`matched.occurred_at >= ${policy.start.toISOString()}::timestamptz and matched.occurred_at < ${policy.end.toISOString()}::timestamptz`
        : null;
    if (windowFilter) {
      selectColumns.push(
        sql`coalesce(sum(matched.cost_cents) filter (where ${windowFilter}), 0)::text as ${totalAlias}`,
        sql`count(*) filter (where matched.is_blocking_unpriced and ${windowFilter})::int as ${unpricedAlias}`,
      );
    } else {
      selectColumns.push(
        sql`coalesce(sum(matched.cost_cents), 0)::text as ${totalAlias}`,
        sql`count(*) filter (where matched.is_blocking_unpriced)::int as ${unpricedAlias}`,
      );
    }
  }

  return sql`
    with ${cteIdent} as materialized (
      ${buildTeamAgentsCteBodySql(input.companyId, input.teamId)}
    )
    select ${sql.join(selectColumns, sql`, `)}
    from (
      select ce.cost_cents, ce.occurred_at, ce.is_blocking_unpriced
      from ${cteIdent} ta
      cross join lateral (
        select
          ce.cost_cents,
          ce.occurred_at,
          ${blockingUnpricedSql} as is_blocking_unpriced
        from ${costEvents} ce
        where ce.company_id = ${input.companyId}::uuid
          and ce.agent_id = ta.agent_id
          ${timeBoundsSql}
        offset 0
      ) ce
      union all
      select ce.cost_cents, ce.occurred_at, ce.is_blocking_unpriced
      from (
        select p.id as project_id
        from ${projects} p
        where p.company_id = ${input.companyId}::uuid
          and p.owner_team_id = ${input.teamId}::uuid
      ) tp
      cross join lateral (
        select
          ce.cost_cents,
          ce.occurred_at,
          ${blockingUnpricedSql} as is_blocking_unpriced
        from ${costEvents} ce
        where ce.company_id = ${input.companyId}::uuid
          and ce.project_id = tp.project_id
          and (
            ce.agent_id is null
            or not exists (select 1 from ${cteIdent} ta where ta.agent_id = ce.agent_id)
          )
          ${timeBoundsSql}
        offset 0
      ) ce
    ) matched
  `;
}

/**
 * Computes all `budget_run_attempts` window aggregates for one `(companyId, teamId)`
 * scope in a single disjoint scan over `budget_run_attempts_company_agent_attempted_at_idx`
 * and `budget_run_attempts_company_project_attempted_at_idx`, applying per-window
 * `FILTER (WHERE ...)` clauses when a team has multiple run-cap windows.
 */
export function buildTeamGroupRunCapSubquery(input: {
  groupIndex: number;
  companyId: string;
  teamId: string;
  policies: readonly TeamWindowPolicyEntry[];
  excludeRunId: string | null;
}): SQL {
  const cteIdent = sql.raw(`team_agents_${assertNonNegativeInt(input.groupIndex, "team run-cap group index")}`);
  const excludeSql = input.excludeRunId
    ? sql`and (bra.heartbeat_run_id is null or bra.heartbeat_run_id <> ${input.excludeRunId}::uuid)`
    : sql``;
  const timeBoundsSql = buildEnvelopeBoundsSql(sql`bra.attempted_at`, input.policies, true);
  const needsPerPolicyFilter = input.policies.length > 1;

  const selectColumns: SQL[] = [];
  for (const policy of input.policies) {
    const idx = assertNonNegativeInt(policy.index, "budget policy aggregate index");
    const countAlias = sql.raw(`"count${idx}"`);
    const manualAlias = sql.raw(`"manual${idx}"`);
    const scheduledAlias = sql.raw(`"scheduled${idx}"`);
    const delegatedAlias = sql.raw(`"delegated${idx}"`);
    const webhookAlias = sql.raw(`"webhook${idx}"`);
    const retriedAlias = sql.raw(`"retried${idx}"`);
    const preLeaseFailedAlias = sql.raw(`"preLeaseFailed${idx}"`);
    const oldestAlias = sql.raw(`"oldest${idx}"`);

    const windowFilter =
      needsPerPolicyFilter && policy.windowKind !== "lifetime"
        ? sql`matched.attempted_at >= ${policy.start.toISOString()}::timestamptz and matched.attempted_at <= ${policy.end.toISOString()}::timestamptz`
        : null;
    const windowPrefix = windowFilter ? sql`${windowFilter} and ` : sql``;

    selectColumns.push(
      windowFilter
        ? sql`count(*) filter (where ${windowFilter})::int as ${countAlias}`
        : sql`count(*)::int as ${countAlias}`,
      sql`count(*) filter (where ${windowPrefix}matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'manual')::int as ${manualAlias}`,
      sql`count(*) filter (where ${windowPrefix}matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'scheduled')::int as ${scheduledAlias}`,
      sql`count(*) filter (where ${windowPrefix}matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'delegated')::int as ${delegatedAlias}`,
      sql`count(*) filter (where ${windowPrefix}matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'webhook')::int as ${webhookAlias}`,
      sql`count(*) filter (where ${windowPrefix}matched.outcome <> 'pre_lease_failed' and matched.trigger_kind = 'retried')::int as ${retriedAlias}`,
      sql`count(*) filter (where ${windowPrefix}(matched.outcome = 'pre_lease_failed' or matched.trigger_kind = 'pre_lease_failed'))::int as ${preLeaseFailedAlias}`,
      windowFilter
        ? sql`min(matched.attempted_at) filter (where ${windowFilter}) as ${oldestAlias}`
        : sql`min(matched.attempted_at) as ${oldestAlias}`,
    );
  }

  return sql`
    with ${cteIdent} as materialized (
      ${buildTeamAgentsCteBodySql(input.companyId, input.teamId)}
    )
    select ${sql.join(selectColumns, sql`, `)}
    from (
      select bra.outcome, bra.trigger_kind, bra.attempted_at
      from ${cteIdent} ta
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
            or not exists (select 1 from ${cteIdent} ta where ta.agent_id = bra.agent_id)
          )
          ${excludeSql}
          ${timeBoundsSql}
        offset 0
      ) bra
    ) matched
  `;
}
