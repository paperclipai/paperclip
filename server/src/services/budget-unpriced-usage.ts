import { activityLog, agents, browserUseRuns, browserUseSessions, costEvents, issues, projects, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { browserExposureSql, budgetWindow, teamScopeMatchSql, type SpendPolicy } from "./budget-exposure.js";
import { buildBlockingUnpricedCostEventSql, buildTeamAgentsCteBodySql } from "./budget-team-scope-sql.js";

export type UnpricedUsageSource = { agentId: string | null; model: string | null };

export async function listUnpricedUsageSources(db: Db, policies: readonly SpendPolicy[], now = new Date()): Promise<UnpricedUsageSource[][]> {
  const result: UnpricedUsageSource[][] = policies.map(() => []);
  const billed = [...policies.entries()].filter(([, policy]) => policy.metric === "billed_cents");
  if (billed.length === 0) return result;
  const { hasBrowserHold, browserHold, legacyBrowserPending, browserIndexPredicate, browserProjectIdExpr, unknown } = browserExposureSql();
  const eventSelects = billed.map(([index, policy]) => {
    const { start, end } = budgetWindow(policy.windowKind, now);
    const inWindow = policy.windowKind === "lifetime" ? sql``
      : sql`and ce.occurred_at >= ${start.toISOString()}::timestamptz and ce.occurred_at < ${end.toISOString()}::timestamptz`;
    const eventScope = policy.scopeType === "agent" ? sql`and ce.agent_id = ${policy.scopeId}::uuid`
      : policy.scopeType === "project" ? sql`and ce.project_id = ${policy.scopeId}::uuid`
      : policy.scopeType === "team" ? sql`and (
          ce.agent_id in (${buildTeamAgentsCteBodySql(policy.companyId, policy.scopeId)})
          or ce.project_id in (select p.id from ${projects} p
            where p.company_id = ${policy.companyId}::uuid and p.owner_team_id = ${policy.scopeId}::uuid))`
      : sql``;
    return sql`(select distinct ${index}::int as policy_index, ce.agent_id, ce.model from ${costEvents} ce
      where ce.company_id = ${policy.companyId}::uuid ${inWindow} ${eventScope} and ${buildBlockingUnpricedCostEventSql()})`;
  });
  const browserSelects = billed.map(([index, policy]) => {
    const scope = and(eq(browserUseRuns.companyId, policy.companyId), browserIndexPredicate,
      sql`((${hasBrowserHold} and ${browserHold}->>'state' = 'held') or (${legacyBrowserPending}))`, unknown,
      policy.scopeType === "agent" ? eq(browserUseSessions.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${browserProjectIdExpr} = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${browserUseSessions.agentId}`, browserProjectIdExpr, true)
        : undefined);
    return sql`(select distinct ${index}::int as policy_index, ${browserUseSessions.agentId} as agent_id, null::text as model
      from ${browserUseRuns}
      inner join ${browserUseSessions} on ${browserUseSessions.id} = ${browserUseRuns.sessionId} and ${browserUseSessions.companyId} = ${browserUseRuns.companyId}
      left join ${issues} on ${issues.id} = ${browserUseSessions.issueId} and ${issues.companyId} = ${browserUseSessions.companyId}
      where ${scope})`;
  });
  const rows = await db.execute<{ policy_index: number; agent_id: string | null; model: string | null }>(
    sql.join([...eventSelects, ...browserSelects], sql` union all `));
  for (const row of rows) result[row.policy_index]!.push({ agentId: row.agent_id, model: row.model });
  return result;
}

export async function agentsWaitingForPricedUsage(db: Db, policies: readonly (Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId"> & { id: string })[], agentId?: string) {
  const waiting = new Map<string, Set<string>>();
  if (policies.length === 0) return waiting;
  const { companyId } = policies[0]!;
  const rows = await db.execute<{ policy_id: string; agent_id: string }>(sql`
    with unproven as materialized (
      select ag.id from ${agents} ag
      where ag.company_id = ${companyId}::uuid ${agentId ? sql`and ag.id = ${agentId}::uuid` : sql``}
        and exists (select 1 from ${activityLog} created
          where created.entity_type = 'agent' and created.entity_id = ag.id::text and created.company_id = ag.company_id
            and created.action in ('agent.created', 'agent.hire_created') and created.actor_type = 'agent'
            and coalesce(created.details->>'requiresApproval', 'false') <> 'true')
        and not exists (select 1 from ${costEvents} ce
          where ce.company_id = ag.company_id and ce.agent_id = ag.id and ce.idempotency_key like 'heartbeat:%'
            and (ce.cost_status <> 'unpriced' or ce.billing_type = 'subscription_included'))
    )
    ${sql.join(policies.map(policy => sql`(select ${policy.id}::text as policy_id, unproven.id as agent_id from unproven
      ${policy.scopeType === "team" && !agentId
        ? sql`where unproven.id in (${buildTeamAgentsCteBodySql(companyId, policy.scopeId)})` : sql``})`), sql` union all `)}`);
  for (const row of rows) waiting.set(row.policy_id, (waiting.get(row.policy_id) ?? new Set()).add(row.agent_id));
  return waiting;
}
