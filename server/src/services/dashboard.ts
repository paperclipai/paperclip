import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, approvals, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { notFound } from "../errors.js";
import { budgetService } from "./budgets.js";
import {
  ensureCostSpendReadCacheHooks,
  readCachedCompanyMonthlyApiEquivalent,
  readCachedCompanyMonthlySpend,
} from "./cost-spend-read-cache.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { retryIdempotentDatabaseOperation, retryIdempotentDatabaseWave } from "../database-retry.js";
import { apiEquivalentByAgent, sumApiEquivalents } from "./api-equivalent-costs.js";

const DASHBOARD_RUN_ACTIVITY_DAYS = 14;

function formatUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function getUtcMonthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function getRecentUtcDateKeys(now: Date, days: number): string[] {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: days }, (_, index) => {
    const dayOffset = index - (days - 1);
    return formatUtcDateKey(new Date(todayUtc + dayOffset * 24 * 60 * 60 * 1000));
  });
}

function unwrapSettled<T>(entry: PromiseSettledResult<T>): T {
  if (entry.status === "rejected") throw entry.reason;
  return entry.value;
}

export function dashboardService(db: Db) {
  ensureCostSpendReadCacheHooks(db);
  const budgets = budgetService(db);
  return {
    summary: async (companyId: string) => {
      const now = new Date();
      const monthStart = getUtcMonthStart(now);
      const runActivityDays = getRecentUtcDateKeys(now, DASHBOARD_RUN_ACTIVITY_DAYS);
      const runActivityStart = new Date(`${runActivityDays[0]}T00:00:00.000Z`);

      const [
        companySettled,
        agentSettled,
        taskSettled,
        pendingApprovalsSettled,
        monthSpendSettled,
        runActivitySettled,
        budgetCountsSettled,
      ] = await retryIdempotentDatabaseWave(
        [
          async () => {
            const rows = await db
              .select({ budgetMonthlyCents: companies.budgetMonthlyCents })
              .from(companies)
              .where(eq(companies.id, companyId));
            return rows[0] ?? null;
          },
          () => db
            .select({
              status: agents.status,
              pauseReason: agents.pauseReason,
              count: sql<number>`count(*)`,
            })
            .from(agents)
            .where(eq(agents.companyId, companyId))
            .groupBy(agents.status, agents.pauseReason),
          () => db
            .select({ status: issues.status, count: sql<number>`count(*)` })
            .from(issues)
            .where(and(eq(issues.companyId, companyId), executionIssueCondition()))
            .groupBy(issues.status),
          async () => {
            const rows = await db
              .select({ count: sql<number>`count(*)` })
              .from(approvals)
              .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")));
            return Number(rows[0]?.count ?? 0);
          },
          () => readCachedCompanyMonthlySpend(db, companyId, monthStart, now),
          () => db.execute(sql`
            WITH RECURSIVE
              window_runs AS MATERIALIZED (
                SELECT id, created_at, status, error_code, retry_of_run_id
                FROM ${heartbeatRuns}
                WHERE company_id = ${companyId}
                  AND created_at >= ${runActivityStart.toISOString()}::timestamptz
              ),
              retry_edges AS MATERIALIZED (
                SELECT id, status, retry_of_run_id
                FROM window_runs
                WHERE retry_of_run_id IS NOT NULL
              ),
              recovered_runs(id) AS (
                SELECT retry_of_run_id
                FROM retry_edges
                WHERE status = 'succeeded'
                UNION
                SELECT re.retry_of_run_id
                FROM recovered_runs rr
                JOIN retry_edges re ON re.id = rr.id
              )
            SELECT
              to_char(run.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
              run.status AS status,
              run.error_code AS error_code,
              (rr.id IS NOT NULL) AS recovered,
              count(*)::double precision AS count
            FROM window_runs AS run
            LEFT JOIN recovered_runs AS rr ON rr.id = run.id
            GROUP BY 1, 2, 3, 4
          `) as unknown as Promise<Iterable<{
            date: string;
            status: string;
            error_code: string | null;
            recovered: boolean | string;
            count: number | string;
          }>>,
          () => budgets.dashboardCounts(companyId),
        ],
        {
          nonRetriedIndices: [6],
          stopWhenNullIndex: 0,
        },
      );

      const company = unwrapSettled(companySettled);
      if (!company) throw notFound("Company not found");

      const agentRows = unwrapSettled(agentSettled);
      const taskRows = unwrapSettled(taskSettled);
      const pendingApprovals = unwrapSettled(pendingApprovalsSettled);
      const monthSpend = unwrapSettled(monthSpendSettled);
      const runActivityRows = unwrapSettled(runActivitySettled);
      const budgetCounts = unwrapSettled(budgetCountsSettled);

      const agentCounts: Record<string, number> = {
        active: 0,
        running: 0,
        paused: 0,
        error: 0,
      };
      let setupPausedCount = 0;
      for (const row of agentRows) {
        const count = Number(row.count);
        const bucket = row.status === "idle" ? "active" : row.status;
        agentCounts[bucket] = (agentCounts[bucket] ?? 0) + count;
        if (row.status === "paused" && row.pauseReason === "setup") {
          setupPausedCount += count;
        }
      }

      const taskCounts: Record<string, number> = {
        open: 0,
        inProgress: 0,
        blocked: 0,
        done: 0,
      };
      for (const row of taskRows) {
        const count = Number(row.count);
        if (row.status === "in_progress") taskCounts.inProgress += count;
        if (row.status === "blocked") taskCounts.blocked += count;
        if (row.status === "done") taskCounts.done += count;
        if (row.status !== "done" && row.status !== "cancelled") taskCounts.open += count;
      }

      const monthSpendCents = Number(monthSpend);
      const monthApiEquivalent = await retryIdempotentDatabaseOperation(() =>
        readCachedCompanyMonthlyApiEquivalent(db, companyId, monthStart, async () =>
          sumApiEquivalents((await apiEquivalentByAgent(db, companyId, { from: monthStart, to: now })).values()),
        ),
      );
      const {
        cents: monthApiEquivalentCents,
        unpricedTokens: monthApiEquivalentUnpricedTokens,
        unpricedEvents: monthApiEquivalentUnpricedEvents,
      } = monthApiEquivalent;

      const runActivity = new Map(
        runActivityDays.map((date) => [
          date,
          {
            date,
            succeeded: 0,
            failed: 0,
            recovered: 0,
            other: 0,
            total: 0,
            failedByErrorCode: {} as Record<string, number>,
          },
        ]),
      );
      for (const row of runActivityRows) {
        const bucket = runActivity.get(String(row.date));
        if (!bucket) continue;
        const count = Number(row.count);
        const status = String(row.status);
        const recovered = row.recovered === true || row.recovered === "t" || row.recovered === "true";
        if (status === "succeeded") {
          bucket.succeeded += count;
        } else if (
          status === "failed" ||
          status === "timed_out" ||
          (recovered && status === "interrupted")
        ) {
          if (recovered) {
            bucket.recovered += count;
          } else {
            bucket.failed += count;
            const code =
              typeof row.error_code === "string" && row.error_code.length > 0
                ? row.error_code
                : "unknown";
            bucket.failedByErrorCode[code] = (bucket.failedByErrorCode[code] ?? 0) + count;
          }
        } else {
          bucket.other += count;
        }
        bucket.total += count;
      }

      const utilization =
        company.budgetMonthlyCents > 0
          ? (monthSpendCents / company.budgetMonthlyCents) * 100
          : 0;

      return {
        companyId,
        agents: {
          active: agentCounts.active,
          running: agentCounts.running,
          paused: agentCounts.paused,
          error: agentCounts.error,
          setupPaused: setupPausedCount,
        },
        tasks: taskCounts,
        costs: {
          monthSpendCents,
          monthBudgetCents: company.budgetMonthlyCents,
          monthUtilizationPercent: Number(utilization.toFixed(2)),
          monthApiEquivalentCents,
          monthApiEquivalentUnpricedTokens,
          monthApiEquivalentUnpricedEvents,
        },
        pendingApprovals,
        budgets: {
          activeIncidents: budgetCounts.activeIncidents,
          pendingApprovals: budgetCounts.pendingApprovalCount,
          pausedAgents: budgetCounts.pausedAgentCount,
          pausedProjects: budgetCounts.pausedProjectCount,
        },
        runActivity: Array.from(runActivity.values()),
      };
    },
  };
}
