import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { sql } from "drizzle-orm";

const MAX_CANDIDATES_PER_POOL = 1_000;
const ACTIVE_STATUSES = ["queued", "running"];

function sqlPositiveIntLiteral(value: number) {
  const normalized = Math.max(1, Math.floor(value));
  if (!Number.isSafeInteger(normalized)) {
    throw new RangeError(`Invalid SQL integer limit: ${value}`);
  }
  return sql.raw(String(normalized));
}

/** Task identity for a card: bound issue, then native issue, then context issue, then task id. */
function dashboardTaskIssueId() {
  return sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`;
}

type DashboardRunCandidate = {
  id: string;
  status: string;
  createdAt: Date | string;
  issueId: string | null;
  pool?: number;
};

function createdTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function selectDistinctCardIds(rows: readonly DashboardRunCandidate[], limit: number): string[] {
  const deduped = new Map<string, DashboardRunCandidate>();
  for (const row of rows) {
    if (!deduped.has(row.id)) deduped.set(row.id, row);
  }
  const candidates = [...deduped.values()];
  candidates.sort((a, b) => {
    const activeOrder = Number(ACTIVE_STATUSES.includes(b.status)) - Number(ACTIVE_STATUSES.includes(a.status));
    if (activeOrder !== 0) return activeOrder;
    const createdOrder = createdTimestampMs(b.createdAt) - createdTimestampMs(a.createdAt);
    return createdOrder || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  });

  const selectedIds: string[] = [];
  const seenCards = new Set<string>();
  for (const run of candidates) {
    const cardKey = run.issueId ? `issue:${run.issueId}` : `run:${run.id}`;
    if (seenCards.has(cardKey)) continue;
    seenCards.add(cardKey);
    selectedIds.push(run.id);
    if (selectedIds.length === limit) break;
  }
  return selectedIds;
}

/** Select recent dashboard cards without ranking the company's full run history. */
export async function selectDashboardRunIds(db: Db, companyId: string, limit: number): Promise<string[]> {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const targetLimit = Math.max(1, Math.floor(limit));
  const initialWindow = Math.min(MAX_CANDIDATES_PER_POOL, Math.max(targetLimit * 4, 100));

  const maxCapLiteral = sqlPositiveIntLiteral(MAX_CANDIDATES_PER_POOL);
  const targetLimitLiteral = sqlPositiveIntLiteral(targetLimit);
  const initialWindowLiteral = sqlPositiveIntLiteral(initialWindow);

  const initialRows = [
    ...(await db.execute<DashboardRunCandidate>(sql`
      with active_runs as (
        select ${heartbeatRuns.id} as id,
          ${heartbeatRuns.status} as status,
          ${heartbeatRuns.createdAt} as created_at,
          ${dashboardTaskIssueId()} as issue_id
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${heartbeatRuns.status} in ('queued', 'running')
        order by ${heartbeatRuns.createdAt} desc, ${heartbeatRuns.id} desc
        limit ${maxCapLiteral}
      ),
      active_distinct as (
        select count(distinct case when issue_id is not null then 'issue:' || issue_id else 'run:' || id::text end)::int as cnt
        from active_runs
      ),
      recent_runs as (
        select ${heartbeatRuns.id} as id,
          ${heartbeatRuns.status} as status,
          ${heartbeatRuns.createdAt} as created_at,
          ${dashboardTaskIssueId()} as issue_id
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and (select cnt from active_distinct) < ${targetLimitLiteral}
        order by ${heartbeatRuns.createdAt} desc, ${heartbeatRuns.id} desc
        limit ${initialWindowLiteral}
      )
      select id, status, created_at as "createdAt", issue_id as "issueId", 1::int as pool from active_runs
      union all
      select id, status, created_at as "createdAt", issue_id as "issueId", 2::int as pool from recent_runs
    `)),
  ];

  const selectedIds = selectDistinctCardIds(initialRows, targetLimit);
  if (selectedIds.length >= targetLimit || initialWindow >= MAX_CANDIDATES_PER_POOL) {
    return selectedIds;
  }

  let recentCount = 0;
  for (const row of initialRows) {
    if (Number(row.pool) === 2) recentCount += 1;
  }
  if (recentCount < initialWindow) {
    return selectedIds;
  }

  // Fallback only when the adaptive window was completely saturated by dense repeats
  // on fewer than `targetLimit` distinct tasks.
  const fallbackRecentRows = [
    ...(await db.execute<DashboardRunCandidate>(sql`
      select ${heartbeatRuns.id} as id,
        ${heartbeatRuns.status} as status,
        ${heartbeatRuns.createdAt} as "createdAt",
        ${dashboardTaskIssueId()} as "issueId"
      from ${heartbeatRuns}
      where ${heartbeatRuns.companyId} = ${companyId}
      order by ${heartbeatRuns.createdAt} desc, ${heartbeatRuns.id} desc
      limit ${maxCapLiteral}
    `)),
  ];
  const activeOnly = initialRows.filter((row) => Number(row.pool) === 1);
  return selectDistinctCardIds([...activeOnly, ...fallbackRecentRows], targetLimit);
}
