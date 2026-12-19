import { and, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, approvals, companies, costEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { notFound } from "../errors.js";
import { budgetService } from "./budgets.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";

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

export function dashboardService(db: Db) {
  const budgets = budgetService(db);
  return {
    summary: async (companyId: string) => {
      const now = new Date();
      const monthStart = getUtcMonthStart(now);
      const runActivityDays = getRecentUtcDateKeys(now, DASHBOARD_RUN_ACTIVITY_DAYS);
      const runActivityStart = new Date(`${runActivityDays[0]}T00:00:00.000Z`);

      let remainingWaveRetries = 2;
      const runWithWaveRetry = async <T>(run: () => Promise<T>): Promise<T> => {
        let attempts = 0;
        let lastError: unknown;
        const budgetExhausted = Symbol("budgetExhausted");
        try {
          return await retryIdempotentDatabaseOperation(async () => {
            if (attempts > 0) {
              if (remainingWaveRetries <= 0) throw budgetExhausted;
              remainingWaveRetries -= 1;
            }
            attempts += 1;
            try {
              return await run();
            } catch (error) {
              lastError = error;
              throw error;
            }
          });
        } catch (error) {
          if (error === budgetExhausted) throw lastError;
          throw error;
        }
      };

      const [
        companySettled,
        agentSettled,
        taskSettled,
        pendingApprovalsSettled,
        monthSpendSettled,
        runActivitySettled,
        budgetCountsSettled,
      ] = await Promise.allSettled([
        runWithWaveRetry(() => db
          .select({ budgetMonthlyCents: companies.budgetMonthlyCents })
          .from(companies)
          .where(eq(companies.id, companyId))
          .then((rows) => rows[0] ?? null)),
        runWithWaveRetry(() => db
          .select({ status: agents.status, count: sql<number>`count(*)` })
          .from(agents)
          .where(eq(agents.companyId, companyId))
          .groupBy(agents.status)),
        runWithWaveRetry(() => db
          .select({ status: issues.status, count: sql<number>`count(*)` })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), executionIssueCondition()))
          .groupBy(issues.status)),
        runWithWaveRetry(() => db
          .select({ count: sql<number>`count(*)` })
          .from(approvals)
          .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")))
          .then((rows) => Number(rows[0]?.count ?? 0))),
        runWithWaveRetry(() => db
          .select({
            monthSpend: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
          })
          .from(costEvents)
          .where(
            and(
              eq(costEvents.companyId, companyId),
              gte(costEvents.occurredAt, monthStart),
              lte(costEvents.occurredAt, now),
            ),
          )),
        runWithWaveRetry(() => db.execute(sql`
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
        }>>),
        budgets.dashboardCounts(companyId),
      ]);

      if (companySettled.status === "rejected") throw companySettled.reason;
      const company = companySettled.value;
      if (!company) throw notFound("Company not found");

      if (agentSettled.status === "rejected") throw agentSettled.reason;
      if (taskSettled.status === "rejected") throw taskSettled.reason;
      if (pendingApprovalsSettled.status === "rejected") throw pendingApprovalsSettled.reason;
      if (monthSpendSettled.status === "rejected") throw monthSpendSettled.reason;
      if (runActivitySettled.status === "rejected") throw runActivitySettled.reason;
      if (budgetCountsSettled.status === "rejected") throw budgetCountsSettled.reason;

      const agentRows = agentSettled.value;
      const taskRows = taskSettled.value;
      const pendingApprovals = pendingApprovalsSettled.value;
      const [{ monthSpend }] = monthSpendSettled.value;
      const runActivityRows = runActivitySettled.value;
      const budgetCounts = budgetCountsSettled.value;

      const agentCounts: Record<string, number> = {
        active: 0,
        running: 0,
        paused: 0,
        error: 0,
      };
      for (const row of agentRows) {
        const count = Number(row.count);
        const bucket = row.status === "idle" ? "active" : row.status;
        agentCounts[bucket] = (agentCounts[bucket] ?? 0) + count;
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
        },
        tasks: taskCounts,
        costs: {
          monthSpendCents,
          monthBudgetCents: company.budgetMonthlyCents,
          monthUtilizationPercent: Number(utilization.toFixed(2)),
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
