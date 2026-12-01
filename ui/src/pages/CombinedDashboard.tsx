import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, DashboardSummary } from "@paperclipai/shared";
import { Bot, LayoutDashboard, PauseCircle } from "lucide-react";
import { agentsApi } from "@/api/agents";
import { dashboardApi } from "@/api/dashboard";
import { issuesApi } from "@/api/issues";
import { CompanyCharts, CompanyMetricStrip, CompanyRecentWork } from "@/components/dashboard/CompanyDashboardSections";
import { CompletedWorkTiles, DonePanel, useCompletedWork } from "@/components/dashboard/CompletedWork";
import { LiveIndicator, NeedsYouPanel, NowPanel, useDashboardLiveRuns } from "@/components/dashboard/NowPanel";
import { AccountsPanel } from "@/components/dashboard/AccountsPanel";
import { RunLog, useDashboardRunLog } from "@/components/dashboard/RunLog";
import { EmptyState } from "@/components/EmptyState";
import { InlineBanner } from "@/components/InlineBanner";
import { QueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { OverviewFilterChips, OverviewFilterMenu, OverviewRangeControl } from "@/components/overview/OverviewControls";
import { EMPTY_OVERVIEW_FILTER, type OverviewFilter, type OverviewRange } from "@/components/overview/overview-data";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { derivePausedAgentBanner } from "./Dashboard";

function DashboardBanners({ companyId, agents, agentsRefreshing, budgets }: {
  companyId: string;
  agents: Agent[] | undefined;
  agentsRefreshing: boolean;
  budgets: DashboardSummary["budgets"] | undefined;
}) {
  const { openOnboarding } = useDialogActions();
  const queryClient = useQueryClient();
  const paused = derivePausedAgentBanner(agents);
  const resume = useMutation({
    mutationFn: async (ids: string[]) => {
      let failures = 0;
      for (const id of ids) {
        try {
          await agentsApi.resume(id, companyId);
        } catch {
          failures += 1;
        }
      }
      return failures;
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) }),
      ]);
    },
  });
  const importedIds = paused?.kind === "imported" ? paused.pausedImportedAgentIds : [];
  const importedCount = importedIds.length;
  const failures = resume.data ?? 0;

  return (
    <>
      {paused?.kind === "imported" && (
        <InlineBanner tone="warning" icon={PauseCircle}
          title={`${importedCount} imported agent${importedCount === 1 ? " is" : "s are"} paused and will not run.`}
          actions={<Button size="sm" onClick={() => resume.mutate(importedIds)} disabled={resume.isPending}>{resume.isPending ? "Resuming…" : "Resume all"}</Button>}
        >
          Agents from an organization import arrive paused. Resume them so assigned tasks can start.
          {failures > 0 && <p role="status">{failures} could not be resumed. Use Resume all to retry.</p>}
        </InlineBanner>
      )}
      {paused?.kind === "all-paused" && (
        <InlineBanner tone="warning" icon={PauseCircle}
          title="All agents in this organization are paused."
          actions={<Button variant="ghost" size="sm" asChild><Link to="/agents">Review agents</Link></Button>}
        >
          Resume at least one agent to let assigned tasks start.
        </InlineBanner>
      )}
      {agents?.length === 0 && !agentsRefreshing && (
        <InlineBanner tone="warning" icon={Bot} title="You have no agents."
          actions={<Button variant="outline" size="sm" onClick={() => openOnboarding({ initialStep: 3, companyId })}>Create an agent</Button>}
        />
      )}
      {budgets && budgets.activeIncidents > 0 && (
        <InlineBanner tone="danger" icon={PauseCircle}
          title={`${budgets.activeIncidents} active budget incident${budgets.activeIncidents === 1 ? "" : "s"}`}
          actions={<Button variant="outline" size="sm" asChild><Link to="/costs">Open budgets</Link></Button>}
        >
          {budgets.pausedAgents} agents paused · {budgets.pausedProjects} projects paused · {budgets.pendingApprovals} pending budget approvals
        </InlineBanner>
      )}
    </>
  );
}

function CompanyDashboard({ companyId }: { companyId: string }) {
  const [range, setRange] = useState<OverviewRange>("7d");
  const [filter, setFilter] = useState<OverviewFilter>(EMPTY_OVERVIEW_FILTER);
  const completedWork = useCompletedWork({ companyId, range, filter });
  const liveRuns = useDashboardLiveRuns(companyId);
  const runLog = useDashboardRunLog(companyId);
  const dashboardKey = queryKeys.dashboard(companyId);
  const sharedDashboard = useSharedPollingQuery({ companyId, resourceKey: "dashboard", queryKey: dashboardKey });
  const dashboard = useQuery({ queryKey: dashboardKey, queryFn: () => dashboardApi.summary(companyId) });
  usePublishSharedQueryData(sharedDashboard, dashboard.data, dashboard.dataUpdatedAt);

  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const projects = useQuery(companyProjectsQuery(companyId, { includeArchived: true }));
  const issues = useQuery({
    queryKey: queryKeys.issues.listIndex(companyId),
    queryFn: ({ signal }) => issuesApi.listCompact(companyId, { projection: "index" }, { signal }),
  });
  const issueById = useMemo(() => new Map((issues.data ?? []).map((issue) => [issue.id, issue])), [issues.data]);
  const agentNames = useMemo(() => new Map((agents.data ?? []).map((agent) => [agent.id, agent.name])), [agents.data]);
  const agentOptions = useMemo(() => (agents.data ?? [])
    .map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)), [agents.data]);
  const projectOptions = useMemo(() => (projects.data ?? [])
    .map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)), [projects.data]);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-3xl font-semibold tracking-tight text-foreground">Dashboard</h1>
          <p className="text-sm text-muted-foreground">What's running, what needs you, and what got done.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <LiveIndicator query={liveRuns} />
          <div className="flex flex-wrap items-center gap-2">
            <OverviewFilterMenu filter={filter} onChange={setFilter} agents={agentOptions} projects={projectOptions} />
            <OverviewRangeControl value={range} onChange={setRange} />
          </div>
        </div>
      </header>
      <OverviewFilterChips filter={filter} onChange={setFilter} agents={agentOptions} projects={projectOptions} />

      <DashboardBanners companyId={companyId} agents={agents.data} agentsRefreshing={agents.isFetching} budgets={dashboard.data?.budgets} />
      <CompletedWorkTiles work={completedWork} />
      <QueryView query={dashboard} action="load company metrics">
        {(summary) => <CompanyMetricStrip summary={summary} />}
      </QueryView>

      <NeedsYouPanel companyId={companyId} />

      <div className="@container">
        <div className="grid min-w-0 items-start gap-4 @4xl:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-4 @4xl:col-span-2">
            <DonePanel key={JSON.stringify([range, filter])} work={completedWork} />
            <RunLog companyId={companyId} runs={runLog} issueById={issueById} agentNames={agentNames} />
          </div>
          <div className="order-first flex min-w-0 flex-col gap-4 @4xl:order-none">
            <NowPanel liveRuns={liveRuns} issueById={issueById} history={runLog.data} />
            <AccountsPanel companyId={companyId} />
          </div>
        </div>
      </div>

      {dashboard.data && <CompanyCharts summary={dashboard.data} issues={issues} />}
      <CompanyRecentWork companyId={companyId} agents={agents.data} issues={issues} projects={projects.data} />
    </div>
  );
}

export default function CombinedDashboard() {
  const { selectedCompanyId } = useCompany();
  const { openOnboarding } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([{ label: "Dashboard" }]);
  }, [setBreadcrumbs]);

  return selectedCompanyId ? <CompanyDashboard key={selectedCompanyId} companyId={selectedCompanyId} /> : (
    <EmptyState icon={LayoutDashboard} message="Create or select an organization to view the dashboard."
      action="Get started" onAction={() => openOnboarding()}
    />
  );
}
