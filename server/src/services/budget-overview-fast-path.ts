import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { budgetIncidents, budgetPolicies, companies } from "@paperclipai/db";
import type { BudgetOverview, BudgetScopeType } from "@paperclipai/shared";
import { notFound } from "../errors.js";

export interface BudgetOverviewScopeFilter {
  scopeType: BudgetScopeType;
  scopeId: string;
}

/**
 * Fast-path for `GET /api/companies/:companyId/budgets/overview` when the
 * target company (and optional scope) has zero budget policies and zero open
 * budget incidents. Avoids planning/materializing the full 13-CTE spend query
 * over `cost_events`, `heartbeat_runs`, `browser_use_runs`, and
 * `budget_run_attempts` while preserving exact `budgets.overview()` parity
 * (including 404 when the company does not exist).
 *
 * Returns `null` whenever any policy (active or inactive) or open incident
 * exists so `budgets.overview()` executes unchanged.
 */
export async function tryEmptyBudgetOverviewFastPath(
  db: Db,
  companyId: string,
  scopeFilter?: BudgetOverviewScopeFilter,
): Promise<BudgetOverview | null> {
  if (typeof db?.execute !== "function") {
    return null;
  }
  const policyScopeSql = scopeFilter
    ? sql`AND bp.scope_type = ${scopeFilter.scopeType} AND bp.scope_id = ${scopeFilter.scopeId}::uuid`
    : sql``;
  const incidentScopeSql = scopeFilter
    ? sql`AND bi.scope_type = ${scopeFilter.scopeType} AND bi.scope_id = ${scopeFilter.scopeId}::uuid`
    : sql``;

  const rows = (await db.execute(sql`
    SELECT
      EXISTS (SELECT 1 FROM ${companies} WHERE id = ${companyId}) AS company_exists,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}
          ${policyScopeSql}
      ) AS has_policies,
      EXISTS (
        SELECT 1 FROM ${budgetIncidents} AS bi
        WHERE bi.company_id = ${companyId}
          AND bi.status = 'open'
          ${incidentScopeSql}
      ) AS has_open_incidents
  `)) as unknown as Array<{
    company_exists: boolean;
    has_policies: boolean;
    has_open_incidents: boolean;
  }>;

  const row = rows[0];
  if (!row?.company_exists) {
    throw notFound("Company not found");
  }
  if (row.has_policies || row.has_open_incidents) {
    return null;
  }

  return {
    companyId,
    policies: [],
    activeIncidents: [],
    pausedAgentCount: 0,
    pausedProjectCount: 0,
    pendingApprovalCount: 0,
  };
}
