import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { LayoutDashboard } from "lucide-react";
import type { CompactIssue, IssueCostSummary } from "@paperclipai/shared";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { agentsApi } from "../api/agents";
import { costsApi } from "../api/costs";
import { issuesApi } from "../api/issues";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { formatCents } from "../lib/utils";
import { EmptyState } from "../components/EmptyState";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import {
  OverviewView,
  type OverviewDoneRow,
  type OverviewTile,
} from "../components/overview/OverviewView";
import { MyOverview } from "./Dashboard";
import {
  EMPTY_OVERVIEW_FILTER,
  costComparison,
  countComparison,
  filteredSpendCents,
  formatDuration,
  isFilterActive,
  overviewBounds,
  summarizeDone,
  toDoneTasks,
  type OverviewFilter,
  type OverviewRange,
} from "../components/overview/overview-data";

/** Done tasks are read newest-updated first, a page at a time, until the window is covered. */
const DONE_PAGE_SIZE = 500;
const DONE_MAX_PAGES = 6;
/** Rows in the Done table; each one reads its task's cost summary. */
const DONE_ROW_LIMIT = 25;

export const overviewQueryKeys = {
  done: (companyId: string, range: OverviewRange) => ["overview", companyId, "done", range] as const,
  costs: (companyId: string, range: OverviewRange) => [...queryKeys.costs(companyId, "overview", range)] as const,
};

/**
 * Every done task whose last update falls on or after `since`. A task's
 * completion is never later than its last update, so reading by update time,
 * newest first, covers every task completed since then.
 */
export async function fetchDoneIssuesSince(companyId: string, since: Date, signal?: AbortSignal): Promise<CompactIssue[]> {
  const issues: CompactIssue[] = [];
  for (let page = 0; page < DONE_MAX_PAGES; page += 1) {
    const rows = await issuesApi.listCompact(
      companyId,
      { status: "done", projection: "index", sortField: "updated", sortDir: "desc", limit: DONE_PAGE_SIZE, offset: page * DONE_PAGE_SIZE },
      { signal },
    );
    issues.push(...rows);
    if (rows.length < DONE_PAGE_SIZE) break;
    const last = rows[rows.length - 1];
    if (!last || new Date(last.updatedAt).getTime() < since.getTime()) break;
  }
  return issues;
}

export function Overview() {
  const { selectedCompanyId, companies } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [range, setRange] = useState<OverviewRange>("7d");
  const [filter, setFilter] = useState<OverviewFilter>(EMPTY_OVERVIEW_FILTER);
  const companyId = selectedCompanyId ?? "";

  useEffect(() => {
    setBreadcrumbs([{ label: "Overview" }]);
  }, [setBreadcrumbs]);

  const doneQuery = useQuery({
    queryKey: overviewQueryKeys.done(companyId, range),
    queryFn: ({ signal }) => fetchDoneIssuesSince(companyId, overviewBounds(range).previousStart, signal),
    enabled: !!selectedCompanyId,
    refetchInterval: 60_000,
  });
  const doneView = useQueryView(doneQuery);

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
    enabled: !!selectedCompanyId,
    refetchInterval: 60_000,
  });

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: !!selectedCompanyId,
  });
  const { data: projects } = useQuery({
    ...companyProjectsQuery(companyId, { includeArchived: true }),
    enabled: !!selectedCompanyId,
  });

  // Bounds move with each refetch, so the window always ends at the data's read time.
  const bounds = useMemo(
    () => overviewBounds(range, doneQuery.dataUpdatedAt ? new Date(doneQuery.dataUpdatedAt) : new Date()),
    [range, doneQuery.dataUpdatedAt],
  );
  const doneTasks = useMemo(() => toDoneTasks(doneQuery.data ?? []), [doneQuery.data]);
  const summary = useMemo(() => summarizeDone(doneTasks, bounds, filter), [doneTasks, bounds, filter]);
  const latest = useMemo(() => summary.current.slice(0, DONE_ROW_LIMIT), [summary.current]);

  const costIssueIds = useMemo(() => latest.map((task) => task.id), [latest]);
  const costQueries = useQueries({
    queries: costIssueIds.map((issueId) => ({
      queryKey: queryKeys.issues.costSummary(issueId),
      queryFn: () => issuesApi.getCostSummary(issueId),
      staleTime: 60_000,
    })),
  });
  const costByIssueId = useMemo(() => {
    const map = new Map<string, IssueCostSummary>();
    costQueries.forEach((query, index) => {
      const issueId = costIssueIds[index];
      if (query.data && issueId) map.set(issueId, query.data);
    });
    return map;
  }, [costQueries, costIssueIds]);

  const agentNameById = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent.name])), [agents]);
  const agentOptions = useMemo(
    () => (agents ?? []).map((agent) => ({ id: agent.id, name: agent.name })).sort((a, b) => a.name.localeCompare(b.name)),
    [agents],
  );
  const projectOptions = useMemo(
    () => (projects ?? []).map((project) => ({ id: project.id, name: project.name })).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );

  const rows: OverviewDoneRow[] = useMemo(
    () => latest.map((task) => {
      const cost = costByIssueId.get(task.id);
      return {
        ...task,
        agentName: task.assigneeAgentId ? agentNameById.get(task.assigneeAgentId) ?? null : null,
        costCents: cost ? cost.costCents : null,
        runCount: cost ? cost.runCount : null,
      };
    }),
    [latest, costByIssueId, agentNameById],
  );

  const filterActive = isFilterActive(filter);
  const doneCount = summary.current.length;
  const costs = costsQuery.data;

  const doneTile: OverviewTile = {
    value: doneCount,
    label: "Tasks done",
    lines: [
      countComparison(doneCount, summary.previousCount, range),
      `${summary.reviewedCount} of ${doneCount} went through review`,
    ],
  };

  const timeTile: OverviewTile = {
    value: formatDuration(summary.medianDurationMs),
    label: "Time per task",
    lines: [
      "Median, from start to done.",
      ...(summary.longest ? [`Longest: ${summary.longest.title}, ${formatDuration(summary.longest.durationMs)}.`] : []),
    ],
  };

  const costTile: OverviewTile = (() => {
    const label = "Cost per task";
    if (!costs) return { value: "–", label, lines: [costsQuery.isError ? "Spend could not be read." : "Reading spend…"] };
    const unpriced = costs.current.pricingComplete ? [] : ["Some usage has no price yet."];
    if (!filterActive) {
      const perTask = doneCount > 0 ? costs.current.spendCents / doneCount : null;
      const previousPerTask = summary.previousCount > 0 ? costs.previous.spendCents / summary.previousCount : null;
      return {
        value: perTask === null ? "–" : formatCents(perTask),
        label,
        lines: [
          ...(perTask !== null && previousPerTask !== null ? [costComparison(perTask, previousPerTask, range)] : []),
          `${formatCents(costs.current.spendCents)} spent in this range, divided by tasks done, so unfinished work counts.`,
          ...unpriced,
        ],
      };
    }
    const spend = filteredSpendCents(filter, costs.byAgent, costs.byProject);
    if (spend === null) {
      return { value: "–", label, lines: ["Spend splits by agent or by project, not both at once."] };
    }
    return {
      value: doneCount > 0 ? formatCents(spend / doneCount) : "–",
      label,
      lines: [
        `${formatCents(spend)} spent by the ${filter.agentIds.length > 0 ? "chosen agents" : "chosen projects"}, divided by their tasks done.`,
        ...unpriced,
      ],
    };
  })();

  if (!selectedCompanyId) {
    return (
      <EmptyState
        icon={LayoutDashboard}
        message={companies.length === 0 ? "Set up an organization to see its overview." : "Select an organization to see its overview."}
      />
    );
  }
  // One long page: the viewer's overview on top, what got done underneath.
  // The lower section loads and fails on its own, so the top never waits on it.
  const doneSection = doneQuery.isLoading || doneView.kind === "reconnecting" ? (
    <p className="rounded-xl border border-border px-4 py-4 text-sm text-muted-foreground">Reading finished tasks…</p>
  ) : doneView.kind === "error" ? (
    <QueryErrorState
      error={doneView.error}
      action="load what got done"
      onRetry={doneView.retry}
      retrying={doneView.isFetching}
    />
  ) : (
    <OverviewView
      range={range}
      onRangeChange={setRange}
      filter={filter}
      onFilterChange={setFilter}
      agents={agentOptions}
      projects={projectOptions}
      tiles={{ done: doneTile, time: timeTile, cost: costTile }}
      rows={rows}
      totalDone={doneCount}
      filterActive={filterActive}
    />
  );

  return (
    <div className="flex flex-col gap-10">
      <MyOverview />
      {doneSection}
    </div>
  );
}
