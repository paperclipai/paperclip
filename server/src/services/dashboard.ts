import { and, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, approvals, companies, costEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { notFound } from "../errors.js";
import { budgetService } from "./budgets.js";
import { executionIssueCondition } from "./issue-visibility.js";
import {
  isPoolerLoginFailure,
  isTransientDbConnectionError,
  POOLER_LOGIN_RETRY_WAIT_MS,
  POOLER_LOGIN_SETTLE_WAIT_MS,
} from "../database-retry.js";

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

      let budgetCountsFailed = false;
      const budgetCountsPromise = budgets.dashboardCounts(companyId).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => {
          budgetCountsFailed = true;
          return { status: "rejected" as const, reason };
        },
      );

      const readFactories = [
        () => db
          .select({ budgetMonthlyCents: companies.budgetMonthlyCents })
          .from(companies)
          .where(eq(companies.id, companyId))
          .then((rows) => rows[0] ?? null),
        () => db
          .select({ status: agents.status, count: sql<number>`count(*)` })
          .from(agents)
          .where(eq(agents.companyId, companyId))
          .groupBy(agents.status),
        () => db
          .select({ status: issues.status, count: sql<number>`count(*)` })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), executionIssueCondition()))
          .groupBy(issues.status),
        () => db
          .select({ count: sql<number>`count(*)` })
          .from(approvals)
          .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")))
          .then((rows) => Number(rows[0]?.count ?? 0)),
        () => db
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
          ),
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
      ] as const;

      const settled: PromiseSettledResult<unknown>[] = await Promise.allSettled(
        readFactories.map((run) => run()),
      );

      let waitedForPoolerLoginRetry = false;
      for (let round = 0; round < 2; round += 1) {
        const companyResult = settled[0]!;
        if (companyResult.status === "fulfilled" && companyResult.value === null) break;
        if (
          companyResult.status === "rejected" &&
          !isTransientDbConnectionError(companyResult.reason)
        ) {
          break;
        }
        if (
          companyResult.status === "fulfilled" &&
          (budgetCountsFailed ||
            settled.some(
              (entry) => entry.status === "rejected" && !isTransientDbConnectionError(entry.reason),
            ))
        ) {
          break;
        }

        const retryIndices: number[] = [];
        let hasPoolerLoginFailure = false;
        const maxRetryIndex = budgetCountsFailed ? 1 : settled.length;
        for (let index = 0; index < maxRetryIndex; index += 1) {
          const entry = settled[index]!;
          if (entry.status === "rejected" && isTransientDbConnectionError(entry.reason)) {
            retryIndices.push(index);
            if (isPoolerLoginFailure(entry.reason)) hasPoolerLoginFailure = true;
          }
        }
        if (retryIndices.length === 0) break;

        let pause = 50 * (round + 1);
        if (hasPoolerLoginFailure) {
          pause = waitedForPoolerLoginRetry
            ? POOLER_LOGIN_SETTLE_WAIT_MS
            : POOLER_LOGIN_RETRY_WAIT_MS;
          waitedForPoolerLoginRetry = true;
        }
        await new Promise((resolve) => setTimeout(resolve, pause));

        const indicesToRetry = budgetCountsFailed
          ? retryIndices.filter((index) => index === 0)
          : retryIndices;
        if (indicesToRetry.length === 0) break;

        const retried = await Promise.allSettled(
          indicesToRetry.map((index) => readFactories[index]!()),
        );
        for (let i = 0; i < indicesToRetry.length; i += 1) {
          settled[indicesToRetry[i]!] = retried[i]!;
        }
      }

      const budgetCountsSettled = await budgetCountsPromise;

      const companySettled = settled[0] as PromiseSettledResult<{ budgetMonthlyCents: number } | null>;
      if (companySettled.status === "rejected") throw companySettled.reason;
      const company = companySettled.value;
      if (!company) throw notFound("Company not found");

      for (let index = 1; index < settled.length; index += 1) {
        const entry = settled[index]!;
        if (entry.status === "rejected") throw entry.reason;
      }
      if (budgetCountsSettled.status === "rejected") throw budgetCountsSettled.reason;

      const agentRows = (settled[1] as PromiseFulfilledResult<Array<{ status: string; count: number }>>).value;
      const taskRows = (settled[2] as PromiseFulfilledResult<Array<{ status: string; count: number }>>).value;
      const pendingApprovals = (settled[3] as PromiseFulfilledResult<number>).value;
      const [{ monthSpend }] = (settled[4] as PromiseFulfilledResult<Array<{ monthSpend: number }>>).value;
      const runActivityRows = (settled[5] as PromiseFulfilledResult<Iterable<{
        date: string;
        status: string;
        error_code: string | null;
        recovered: boolean | string;
        count: number | string;
      }>>).value;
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
