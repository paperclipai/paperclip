import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { CheckCircle2, Clock3, DollarSign } from "lucide-react";
import type { CompactIssue } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { issuesApi } from "@/api/issues";
import { Link, useSearchParams } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";
import { cn, formatCents } from "@/lib/utils";
import { MetricCard } from "@/components/MetricCard";
import { Panel, panelColumnHeaderClassName } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import {
  costComparison,
  countComparison,
  filteredSpendCents,
  formatDuration,
  isFilterActive,
  overviewBounds,
  sortDoneRows,
  summarizeDone,
  toDoneTasks,
  type DoneSort,
  type OverviewFilter,
  type OverviewRange,
} from "@/components/overview/overview-data";
import { dashboardCostLabel, NO_PRICE_YET, taskCost } from "./dashboard-cost";

/** Done tasks are read newest-updated first, a page at a time, until the window is covered. */
const DONE_PAGE_SIZE = 500;
const DONE_MAX_PAGES = 6;

const overviewQueryKeys = {
  done: (companyId: string, range: OverviewRange) => ["overview", companyId, "done", range] as const,
  costs: (companyId: string, range: OverviewRange) => [...queryKeys.costs(companyId, "overview", range)] as const,
};

/**
 * Every done task whose last update falls on or after `since`. A task's
 * completion is never later than its last update, so reading by update time,
 * newest first, covers every task completed since then.
 */
async function fetchDoneIssuesSince(companyId: string, since: Date, signal?: AbortSignal): Promise<CompactIssue[]> {
  const issues: CompactIssue[] = [];
  for (let page = 0; page < DONE_MAX_PAGES; page += 1) {
    const rows = await issuesApi.listCompact(
      companyId,
      { status: "done", projection: "index", includeCostPricing: true, sortField: "updated", sortDir: "desc", limit: DONE_PAGE_SIZE, offset: page * DONE_PAGE_SIZE },
      { signal },
    );
    issues.push(...rows);
    if (rows.length < DONE_PAGE_SIZE) break;
    const last = rows[rows.length - 1];
    if (!last || new Date(last.updatedAt).getTime() < since.getTime()) break;
  }
  return issues;
}

const DONE_ROW_LIMIT = 8;
const SORT_COLUMNS = [
  { key: "recent", label: "Finished" },
  { key: "time", label: "Time" },
  { key: "cost", label: "Cost" },
] as const;

type CompletedWorkProps = {
  companyId: string;
  range: OverviewRange;
  filter: OverviewFilter;
};

export function useCompletedWork({ companyId, range, filter }: CompletedWorkProps) {
  const doneQuery = useQuery({
    queryKey: overviewQueryKeys.done(companyId, range),
    queryFn: ({ signal }) => fetchDoneIssuesSince(companyId, overviewBounds(range).previousStart, signal),
    refetchInterval: 60_000,
  });
  const costsQuery = useQuery({
    queryKey: overviewQueryKeys.costs(companyId, range),
    queryFn: async () => {
      const bounds = overviewBounds(range);
      const from = bounds.start.toISOString();
      const [current, previous, byAgent, byProject] = await Promise.all([
        costsApi.summary(companyId, from),
        costsApi.summary(companyId, bounds.previousStart.toISOString(), from),
        costsApi.byAgent(companyId, from),
        costsApi.byProject(companyId, from),
      ]);
      return { current, previous, byAgent, byProject };
    },
    refetchInterval: 60_000,
  });
  const bounds = useMemo(
    () => overviewBounds(range, new Date(doneQuery.dataUpdatedAt || Date.now())),
    [range, doneQuery.dataUpdatedAt],
  );
  const tasks = useMemo(() => toDoneTasks(doneQuery.data ?? []), [doneQuery.data]);
  const summary = useMemo(() => summarizeDone(tasks, bounds, filter), [tasks, bounds, filter]);
  const previousMedian = useMemo(() => summarizeDone(tasks, {
    start: bounds.previousStart,
    previousStart: bounds.previousStart,
    end: new Date(bounds.start.getTime() - 1),
  }, filter).medianDurationMs, [tasks, bounds, filter]);

  return { doneQuery, costsQuery, summary, previousMedian, range, filter };
}

type CompletedWork = ReturnType<typeof useCompletedWork>;

export function CompletedWorkTiles({ work }: { work: CompletedWork }) {
  const { summary, doneQuery, costsQuery, previousMedian, range, filter } = work;
  const costs = costsQuery.data;
  const doneCount = summary.current.length;
  const filtered = isFilterActive(filter);
  const spend = costs ? (
    filtered ? filteredSpendCents(filter, costs.byAgent, costs.byProject) : costs.current.spendCents
  ) : null;
  const unpriced = doneCount > 0 && summary.current.every((task) => task.costUnpriced === true);
  const pricingIncomplete = unpriced || (costs ? !costs.current.pricingComplete : false);
  const perTask = spend !== null && doneCount > 0 && !unpriced ? spend / doneCount : null;
  const previousPerTask = costs && !filtered && summary.previousCount > 0
    && (costs.previous.spendCents > 0 || costs.previous.pricingComplete)
    ? costs.previous.spendCents / summary.previousCount
    : null;
  const timeChange = previousMedian === null || summary.medianDurationMs === null
    ? null
    : Math.round(summary.medianDurationMs / 60_000) - Math.round(previousMedian / 60_000);
  const comparisonPeriod = { today: "yesterday", "7d": "the 7 days before", "30d": "the 30 days before" }[range];

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
      <MetricCard
        icon={CheckCircle2}
        value={doneQuery.data ? doneCount : "–"}
        label="Tasks done"
        description={doneQuery.data ? (
          <span className="flex flex-col gap-0.5">
            <span>{countComparison(doneCount, summary.previousCount, range)}</span>
            <span>{summary.reviewedCount} of {doneCount} went through review</span>
          </span>
        ) : doneQuery.isError ? "Finished tasks could not be read." : "Reading finished tasks…"}
      />
      <MetricCard
        icon={Clock3}
        value={formatDuration(summary.medianDurationMs)}
        label="Time per task"
        description={(
          <span className="flex flex-col gap-0.5">
            <span>Median, from start to done.</span>
            {timeChange !== null && (
              <span>{timeChange === 0 ? `Same as ${comparisonPeriod}` : `${formatDuration(Math.abs(timeChange) * 60_000)} ${timeChange > 0 ? "longer" : "shorter"} than ${comparisonPeriod}`}</span>
            )}
            {summary.longest && <span>Longest: {summary.longest.title}, {formatDuration(summary.longest.durationMs)}.</span>}
          </span>
        )}
      />
      <MetricCard
        icon={DollarSign}
        value={dashboardCostLabel({ cents: perTask, unpriced })}
        valueTitle={unpriced ? NO_PRICE_YET : undefined}
        label="Cost per task"
        description={(
          <span className="flex flex-col gap-0.5">
            {perTask !== null && previousPerTask !== null && (
              <span>{costComparison(perTask, previousPerTask, range)}</span>
            )}
            {!unpriced && (
              <span>
                {!costs ? (costsQuery.isError ? "Spend could not be read." : "Reading spend…")
                  : spend === null ? "Choose agents or projects to see their spend."
                  : filtered ? `${formatCents(spend)} spent by the chosen ${filter.agentIds.length > 0 ? "agents" : "projects"}, divided by their tasks done.`
                  : `${formatCents(spend)} spent in this range, divided by tasks done, so unfinished work counts.`}
              </span>
            )}
            {pricingIncomplete && <span>Some usage has no price yet.</span>}
          </span>
        )}
      />
    </div>
  );
}

export function DonePanel({ work }: { work: CompletedWork }) {
  const { doneQuery, summary, filter } = work;
  const [sort, setSort] = useState<DoneSort>("recent");
  const [params] = useSearchParams();
  const showAll = params.get("done") === "all";
  const [page, setPage] = useState(0);
  const total = summary.current.length;
  const lastPage = Math.max(0, Math.ceil(total / DONE_ROW_LIMIT) - 1);
  const currentPage = showAll ? Math.min(page, lastPage) : 0;
  const latest = useMemo(
    () => [...summary.current]
      .sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime())
      .slice(currentPage * DONE_ROW_LIMIT, (currentPage + 1) * DONE_ROW_LIMIT),
    [summary.current, currentPage],
  );
  const costQueries = useQueries({
    queries: latest.map((task) => ({
      queryKey: queryKeys.issues.costSummary(task.id),
      queryFn: () => issuesApi.getCostSummary(task.id),
      staleTime: 60_000,
      refetchInterval: 60_000,
    })),
  });
  const costsById = new Map(latest.map((task, index) => {
    const cost = costQueries[index]?.data;
    return [task.id, { ...taskCost(cost), runCount: cost?.runCount }] as const;
  }));
  const costCentsById = new Map<string, number>();
  for (const [id, cost] of costsById) {
    if (!cost.unpriced && cost.cents !== null) costCentsById.set(id, cost.cents);
  }
  const rows = sortDoneRows(latest, sort, costCentsById);
  const nextParams = new URLSearchParams(params);
  if (showAll) nextParams.delete("done");
  else nextParams.set("done", "all");

  return (
    <Panel
      title="Finished"
      className="bg-card"
      right={total > 0 && (
        <Link
          to={{ search: nextParams.toString() }}
          preventScrollReset
          className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => setPage(0)}
        >
          {showAll ? "Show latest" : `All ${total}`}
        </Link>
      )}
    >
      <QueryView
        query={doneQuery}
        action="load finished tasks"
        loading={<p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">Reading finished tasks…</p>}
      >
        {() => (<>
          {rows.length === 0 ? (
            <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
              {isFilterActive(filter) ? "No finished tasks match the filter." : "Nothing finished in this range."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table aria-label="Finished tasks" className="w-full table-fixed text-left text-sm">
                <thead className={panelColumnHeaderClassName}>
                  <tr>
                    <th scope="col" className="px-4 py-2 font-medium">Task</th>
                    {SORT_COLUMNS.map(({ key, label }) => (
                      <th key={key} scope="col" className={cn(
                        "w-20 px-2 py-2 text-right font-medium sm:w-24",
                        key === "time" && "hidden sm:table-cell",
                        key === "cost" && "pr-3 sm:pr-4",
                      )} aria-sort={sort === key ? "descending" : undefined}>
                        <button type="button" onClick={() => setSort(key)} className={cn("whitespace-nowrap uppercase hover:text-foreground", sort === key && "text-foreground")}>
                          {label}{sort === key ? " ↓" : ""}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((row) => {
                    const cost = costsById.get(row.id)!;
                    return (
                      <tr key={row.id} className="align-top transition-colors hover:bg-accent/50">
                        <td className="px-3 py-3 sm:px-4">
                          <Link to={`/issues/${row.identifier ?? row.id}`} className="block break-words font-medium text-foreground hover:underline">
                            {row.identifier ? `${row.identifier} · ${row.title}` : row.title}
                          </Link>
                          <div className="text-xs text-muted-foreground">
                            {cost.runCount === undefined ? "—" : `${cost.runCount} ${cost.runCount === 1 ? "run" : "runs"}`}
                          </div>
                        </td>
                        <td className="px-2 py-3 text-right font-mono text-xs tabular-nums text-muted-foreground">
                          <time dateTime={row.completedAt.toISOString()}>{timeAgo(row.completedAt)}</time>
                        </td>
                        <td className="hidden px-2 py-3 text-right font-mono text-xs tabular-nums sm:table-cell">
                          {row.durationMs === null ? "—" : formatDuration(row.durationMs)}
                        </td>
                        <td className="px-2 py-3 pr-3 text-right font-mono text-xs tabular-nums sm:pr-4" title={cost.unpriced ? NO_PRICE_YET : undefined}>
                          {dashboardCostLabel(cost)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {showAll && total > 0 && (
            <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2 text-xs text-muted-foreground">
              <span className="tabular-nums">{currentPage * DONE_ROW_LIMIT + 1}–{Math.min((currentPage + 1) * DONE_ROW_LIMIT, total)} of {total}</span>
              {lastPage > 0 && (
                <div className="flex gap-3">
                  <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)} className="hover:text-foreground disabled:opacity-50">Previous</button>
                  <button type="button" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)} className="hover:text-foreground disabled:opacity-50">Next</button>
                </div>
              )}
            </div>
          )}
        </>)}
      </QueryView>
    </Panel>
  );
}
