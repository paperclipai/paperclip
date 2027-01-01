import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { DashboardListRow } from "../components/DashboardListRow";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { useAccountIdentity } from "@/api/companies-query";
import { AgentIdentity } from "../components/AgentIdentity";
import { TaskSummaryList } from "../components/TaskSummaryList";
import { useDesignSandbox } from "../context/DesignSandboxContext";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAgentlessOnboardingAutoOpen } from "../hooks/useAgentlessOnboardingAutoOpen";
import { Link } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dashboardApi } from "../api/dashboard";
import { activityApi } from "../api/activity";
import { companyUserDirectoryQueryOptions } from "../lib/companyUserDirectoryQuery";
import { heartbeatsApi } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { buildCompanyUserProfileMap } from "../lib/company-members";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { MetricCard } from "../components/MetricCard";
import { API_EQUIVALENT_TOOLTIP, formatApiEquivalent, unpricedTokensNote } from "../components/ApiEquivalentAmount";
import { EmptyState } from "../components/EmptyState";
import { StatusIcon } from "../components/StatusIcon";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";

import { ActivityRow } from "../components/ActivityRow";
import { ActivityList } from "../components/ActivityList";
import { timeAgo } from "../lib/timeAgo";
import { cn, formatCents } from "../lib/utils";
import { SHOW_TASK_PRIORITY_UI } from "../lib/ui-flags";
import { Bot, CircleDot, DollarSign, ShieldCheck, LayoutDashboard, PauseCircle } from "lucide-react";
import { ActiveAgentsPanel } from "../components/ActiveAgentsPanel";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { ChartCard, RunActivityChart, PriorityChart, IssueStatusChart, SuccessRateChart } from "../components/ActivityCharts";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { InlineBanner } from "../components/InlineBanner";
import type { Agent, CompactIssue, DashboardSummary, Issue, IssueSummary } from "@paperclipai/shared";
import { PluginSlotOutlet } from "@/plugins/slots";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { taskStatusIconProps } from "@/lib/task-status-presentation";

const DASHBOARD_ACTIVITY_LIMIT = 10;
const DASHBOARD_RECENT_TASK_LIMIT = 10;
const DASHBOARD_VISIBLE_AGENT_CARDS = 4;
const DASHBOARD_FOLLOWER_LIVE_RUNS_WAIT_MS = 250;
const DASHBOARD_HOT_PATH_STALE_MS = 30_000;
const EMPTY_ISSUE_IDS: string[] = [];

type SummaryBatchQueryOptions = {
  queryKey: ReturnType<typeof queryKeys.issues.summaryBatch>;
  queryFn: (context: { signal: AbortSignal }) => Promise<IssueSummary[]>;
  staleTime: number;
};

async function loadDashboardRecentSummaries(params: {
  companyId: string;
  recentIds: readonly string[];
  visibleAgentIssueIds: readonly string[];
  visibleErrored: boolean;
  visibleQueryOptions: SummaryBatchQueryOptions;
  queryClient: ReturnType<typeof useQueryClient>;
  signal: AbortSignal;
}): Promise<IssueSummary[]> {
  const {
    companyId,
    recentIds,
    visibleAgentIssueIds,
    visibleErrored,
    visibleQueryOptions,
    queryClient,
    signal,
  } = params;
  if (visibleErrored || visibleAgentIssueIds.length === 0) {
    return issuesApi.summaries(companyId, recentIds, { signal });
  }
  const visibleSet = new Set(visibleAgentIssueIds);
  const coveredIds = recentIds.filter((id) => visibleSet.has(id));
  const uncoveredIds = recentIds.filter((id) => !visibleSet.has(id));
  if (coveredIds.length === 0) {
    return issuesApi.summaries(companyId, recentIds, { signal });
  }
  const [visibleResult, uncoveredResult] = await Promise.allSettled([
    queryClient.fetchQuery(visibleQueryOptions),
    uncoveredIds.length > 0
      ? issuesApi.summaries(companyId, uncoveredIds, { signal })
      : Promise.resolve<IssueSummary[]>([]),
  ]);
  if (visibleResult.status === "fulfilled") {
    if (uncoveredResult.status === "rejected") throw uncoveredResult.reason;
    const visibleById = new Map(visibleResult.value.map((summary) => [summary.id, summary]));
    const coveredSummaries = coveredIds
      .map((id) => visibleById.get(id))
      .filter((summary): summary is IssueSummary => summary !== undefined);
    return [...coveredSummaries, ...uncoveredResult.value];
  }
  if (uncoveredResult.status === "fulfilled") {
    const retryCovered = await issuesApi.summaries(companyId, coveredIds, { signal });
    return [...retryCovered, ...uncoveredResult.value];
  }
  return issuesApi.summaries(companyId, recentIds, { signal });
}

export function recentTaskIndexRows(issues: readonly CompactIssue[]): CompactIssue[] {
  const recent: Array<{ issue: CompactIssue; at: number }> = [];
  for (const issue of issues) {
    const at = new Date(issue.updatedAt).getTime();
    if (recent.length === DASHBOARD_RECENT_TASK_LIMIT && at <= recent[recent.length - 1]!.at) continue;
    let index = recent.length;
    while (index > 0 && recent[index - 1]!.at < at) index -= 1;
    recent.splice(index, 0, { issue, at });
    if (recent.length > DASHBOARD_RECENT_TASK_LIMIT) recent.pop();
  }
  return recent.map(entry => entry.issue);
}

export function withTaskSummaries(rows: readonly CompactIssue[], summaries: readonly IssueSummary[] | undefined): Issue[] {
  const byId = new Map((summaries ?? []).map((summary) => [summary.id, summary]));
  return rows.map((row) => {
    const summary = byId.get(row.id);
    return {
      ...row,
      ...(summary ? {
        displayStatus: summary.displayStatus,
        externalConversationState: summary.externalConversationState,
        ...(summary.blockerAttention ? { blockerAttention: summary.blockerAttention } : {}),
      } : {}),
    } as Issue;
  });
}


export type PausedAgentBanner =
  | { kind: "imported"; pausedImportedAgentIds: string[] }
  | { kind: "all-paused" }
  | null;

/**
 * Which paused-agents banner the dashboard should show. Import-paused agents
 * get the specific banner with a bulk resume (they were parked by the import
 * safety default and stay parked until someone acts); otherwise a company
 * whose agents are ALL paused gets a generic explanation, because from the
 * outside it is indistinguishable from a broken company.
 */
export function derivePausedAgentBanner(
  agents: Agent[] | undefined,
  summaryAgents?: DashboardSummary["agents"],
): PausedAgentBanner {
  if (!agents) {
    if (
      summaryAgents &&
      summaryAgents.setupPaused !== undefined &&
      summaryAgents.paused - summaryAgents.setupPaused > 0 &&
      summaryAgents.active === 0 &&
      summaryAgents.running === 0 &&
      summaryAgents.error === 0
    ) {
      return { kind: "all-paused" };
    }
    return null;
  }
  if (agents.length === 0) return null;
  const liveAgents = agents.filter(
    (agent) => agent.status !== "terminated" && agent.pauseReason !== "setup",
  );
  if (liveAgents.length === 0) return null;
  const importedPaused = liveAgents.filter(
    (agent) => agent.status === "paused" && agent.pauseReason === "import",
  );
  if (importedPaused.length > 0) {
    return { kind: "imported", pausedImportedAgentIds: importedPaused.map((agent) => agent.id) };
  }
  if (liveAgents.every((agent) => agent.status === "paused")) return { kind: "all-paused" };
  return null;
}

export function Dashboard() {
  const designSandbox = useDesignSandbox();
  const { selectedCompanyId, companies } = useCompany();
  const { openOnboarding } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [animatedActivityIds, setAnimatedActivityIds] = useState<Set<string>>(new Set());
  const seenActivityIdsRef = useRef<Set<string>>(new Set());
  const hydratedActivityRef = useRef(false);
  const activityAnimationTimersRef = useRef<number[]>([]);

  // `isFetching` is read alongside the data: a cached list is served while its
  // refetch runs, and an empty one from before the first hire must not pass
  // for the company's current state — see `shouldRouteAgentlessCompanyToOnboarding`.
  const { data: agents, isFetching: agentsRefreshing } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  // Bulk resume for agents parked by a company import. Sequential on purpose
  // (mirrors the import page's activation checklist); a per-agent failure is
  // tolerated so one bad agent never blocks the rest, and the refetch below
  // re-renders the banner with whatever remains paused.
  const queryClient = useQueryClient();
  const resumeImportedAgents = useMutation({
    mutationFn: async () => {
      const targets = derivePausedAgentBanner(agents);
      if (!targets || targets.kind !== "imported") return;
      for (const agentId of targets.pausedImportedAgentIds) {
        try {
          await agentsApi.resume(agentId, selectedCompanyId ?? undefined);
        } catch {
          // Leave the agent paused; the banner re-renders with the remainder.
        }
      }
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(selectedCompanyId!) }),
      ]);
    },
  });

  // Opens onboarding once for a company with no agent (shared with the
  // Responsibilities home page).
  useAgentlessOnboardingAutoOpen();

  useEffect(() => {
    setBreadcrumbs([{ label: "Dashboard" }]);
  }, [setBreadcrumbs]);

  const dashboardQueryKey = queryKeys.dashboard(selectedCompanyId!);
  const sharedDashboard = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "dashboard",
    queryKey: dashboardQueryKey,
    enabled: !!selectedCompanyId,
  });
  const dashboardQuery = useQuery({
    queryKey: dashboardQueryKey,
    queryFn: () => dashboardApi.summary(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    staleTime: DASHBOARD_HOT_PATH_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const { data, isLoading, dataUpdatedAt: dashboardUpdatedAt } = dashboardQuery;
  const dashboardView = useQueryView(dashboardQuery);
  usePublishSharedQueryData(sharedDashboard, data, dashboardUpdatedAt);

  const { userId: accountUserId, settled: accountSettled, failed: accountFailed } = useAccountIdentity();

  const dashboardLiveRunsKey = [
    ...queryKeys.liveRuns(selectedCompanyId!),
    "dashboard",
    { minRunCount: DASHBOARD_VISIBLE_AGENT_CARDS, fetchLimit: undefined, dedupeLinkedTasks: true },
  ] as const;
  const sharedDashboardLiveRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: `live-runs:dashboard:${DASHBOARD_VISIBLE_AGENT_CARDS}:default:true`,
    queryKey: dashboardLiveRunsKey,
    enabled: !!selectedCompanyId,
    leaderOnly: true,
  });
  const dashboardLiveRunsQuery = useQuery({
    queryKey: dashboardLiveRunsKey,
    queryFn: () =>
      heartbeatsApi.liveRunsForCompany(selectedCompanyId!, {
        minCount: DASHBOARD_VISIBLE_AGENT_CARDS,
        limit: undefined,
        distinctTasks: true,
      }),
    enabled: Boolean(selectedCompanyId) && sharedDashboardLiveRuns.enabled,
    staleTime: 5_000,
  });
  const { data: dashboardLiveRuns, dataUpdatedAt: dashboardLiveRunsUpdatedAt } = dashboardLiveRunsQuery;
  const dashboardLiveRunsView = useQueryView(dashboardLiveRunsQuery);
  usePublishSharedQueryData(sharedDashboardLiveRuns, dashboardLiveRuns, dashboardLiveRunsUpdatedAt);

  const visibleAgentIssueIds = useMemo(() => {
    if (!dashboardLiveRuns || dashboardLiveRuns.length === 0) return EMPTY_ISSUE_IDS;
    const seenIssueIds = new Set<string>();
    const visibleIssueIds = new Set<string>();
    let visibleRunCount = 0;
    for (const run of dashboardLiveRuns) {
      if (run.issueId) {
        if (seenIssueIds.has(run.issueId)) continue;
        seenIssueIds.add(run.issueId);
      }
      visibleRunCount += 1;
      if (run.issueId) visibleIssueIds.add(run.issueId);
      if (visibleRunCount >= DASHBOARD_VISIBLE_AGENT_CARDS) break;
    }
    return visibleIssueIds.size > 0 ? [...visibleIssueIds].sort() : EMPTY_ISSUE_IDS;
  }, [dashboardLiveRuns]);
  const visibleAgentSummariesQueryOptions = useMemo<SummaryBatchQueryOptions>(
    () => ({
      queryKey: queryKeys.issues.summaryBatch(selectedCompanyId!, accountUserId, visibleAgentIssueIds),
      queryFn: ({ signal }) => issuesApi.summaries(selectedCompanyId!, visibleAgentIssueIds, { signal }),
      staleTime: 30_000,
    }),
    [selectedCompanyId, accountUserId, visibleAgentIssueIds],
  );
  const visibleAgentSummariesQuery = useQuery({
    ...visibleAgentSummariesQueryOptions,
    enabled: Boolean(selectedCompanyId) && accountSettled && visibleAgentIssueIds.length > 0,
  });
  const visibleAgentSummariesView = useQueryView(visibleAgentSummariesQuery);

  const dashboardSummaryReady =
    !isLoading && !dashboardQuery.isPending && dashboardView.kind !== "reconnecting";
  const liveRunsReady =
    !sharedDashboardLiveRuns.enabled ||
    (!dashboardLiveRunsQuery.isPending && dashboardLiveRunsView.kind !== "reconnecting");
  const visibleAgentSummariesReady =
    visibleAgentIssueIds.length === 0 ||
    Boolean(accountFailed) ||
    (accountSettled &&
      !visibleAgentSummariesQuery.isPending &&
      visibleAgentSummariesView.kind !== "reconnecting");
  usePageContentReady(
    !selectedCompanyId ||
      dashboardView.kind === "error" ||
      (dashboardSummaryReady && liveRunsReady && visibleAgentSummariesReady),
  );

  const activityQueryKey = [...queryKeys.activity(selectedCompanyId!), { limit: DASHBOARD_ACTIVITY_LIMIT }] as const;
  const sharedActivity = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: `activity:limit:${DASHBOARD_ACTIVITY_LIMIT}`,
    queryKey: activityQueryKey,
    enabled: !!selectedCompanyId,
  });
  const activityQuery = useQuery({
    queryKey: activityQueryKey,
    queryFn: () => activityApi.list(selectedCompanyId!, { limit: DASHBOARD_ACTIVITY_LIMIT }),
    enabled: !!selectedCompanyId,
    staleTime: DASHBOARD_HOT_PATH_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const { data: activity, dataUpdatedAt: activityUpdatedAt } = activityQuery;
  const activityView = useQueryView(activityQuery);
  usePublishSharedQueryData(sharedActivity, activity, activityUpdatedAt);

  const { data: issues } = useQuery({
    queryKey: queryKeys.issues.listIndex(selectedCompanyId!),
    queryFn: ({ signal }) => issuesApi.listCompact(selectedCompanyId!, { projection: "index" }, { signal }),
    enabled: !!selectedCompanyId,
  });
  const [followerLiveRunsWaitElapsed, setFollowerLiveRunsWaitElapsed] = useState(false);
  useEffect(() => {
    setFollowerLiveRunsWaitElapsed(false);
    if (!selectedCompanyId || sharedDashboardLiveRuns.enabled || dashboardLiveRuns !== undefined || dashboardLiveRunsQuery.isError) {
      return;
    }
    const timer = window.setTimeout(() => {
      setFollowerLiveRunsWaitElapsed(true);
    }, DASHBOARD_FOLLOWER_LIVE_RUNS_WAIT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [selectedCompanyId, sharedDashboardLiveRuns.enabled, dashboardLiveRuns, dashboardLiveRunsQuery.isError]);

  const recentIndexRows = useMemo(() => recentTaskIndexRows(issues ?? []), [issues]);
  const recentIds = useMemo(() => recentIndexRows.map((issue) => issue.id).sort(), [recentIndexRows]);
  const recentMatchesVisible = useMemo(
    () =>
      visibleAgentIssueIds.length === recentIds.length &&
      visibleAgentIssueIds.every((id, index) => id === recentIds[index]),
    [visibleAgentIssueIds, recentIds],
  );
  const visibleSummariesFailed = visibleAgentSummariesView.kind === "error";
  const useVisibleOnlyForRecent = recentMatchesVisible && !visibleSummariesFailed;
  const dashboardLiveRunsSettled =
    dashboardLiveRuns !== undefined ||
    dashboardLiveRunsQuery.isError ||
    (!sharedDashboardLiveRuns.enabled && followerLiveRunsWaitElapsed);
  const recentSummariesQueryKey = useMemo(
    () =>
      recentMatchesVisible && visibleSummariesFailed
        ? ([...queryKeys.issues.summaryBatch(selectedCompanyId!, accountUserId, recentIds), "fallback"] as const)
        : queryKeys.issues.summaryBatch(selectedCompanyId!, accountUserId, recentIds),
    [selectedCompanyId, accountUserId, recentIds, recentMatchesVisible, visibleSummariesFailed],
  );
  const recentSummariesQuery = useQuery({
    queryKey: recentSummariesQueryKey,
    queryFn: ({ signal }) =>
      loadDashboardRecentSummaries({
        companyId: selectedCompanyId!,
        recentIds,
        visibleAgentIssueIds,
        visibleErrored: visibleSummariesFailed,
        visibleQueryOptions: visibleAgentSummariesQueryOptions,
        queryClient,
        signal,
      }),
    enabled:
      !!selectedCompanyId &&
      accountSettled &&
      dashboardLiveRunsSettled &&
      recentIds.length > 0 &&
      !useVisibleOnlyForRecent,
    staleTime: 30_000,
    placeholderData: (previousData) => previousData,
  });

  const { data: projects } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!, { includeArchived: true }),
    enabled: !!selectedCompanyId,
  });

  const { data: companyMembers } = useQuery(companyUserDirectoryQueryOptions(selectedCompanyId));

  const userProfileMap = useMemo(
    () => buildCompanyUserProfileMap(companyMembers?.users),
    [companyMembers?.users],
  );

  const mergedRecentSummaries = useMemo(() => {
    if (useVisibleOnlyForRecent) return visibleAgentSummariesQuery.data;
    const recent = recentSummariesQuery.data;
    const visible = visibleAgentSummariesQuery.data;
    if (!recent?.length) return visible;
    if (!visible?.length) return recent;
    const merged = new Map<string, IssueSummary>();
    const visibleIsFresher = visibleAgentSummariesQuery.dataUpdatedAt >= recentSummariesQuery.dataUpdatedAt;
    for (const summary of visibleIsFresher ? recent : visible) merged.set(summary.id, summary);
    for (const summary of visibleIsFresher ? visible : recent) merged.set(summary.id, summary);
    return [...merged.values()];
  }, [
    useVisibleOnlyForRecent,
    recentSummariesQuery.data,
    recentSummariesQuery.dataUpdatedAt,
    visibleAgentSummariesQuery.data,
    visibleAgentSummariesQuery.dataUpdatedAt,
  ]);

  const recentIssues = useMemo(
    () => withTaskSummaries(recentIndexRows, mergedRecentSummaries),
    [recentIndexRows, mergedRecentSummaries],
  );
  const recentActivity = useMemo(() => (activity ?? []).slice(0, 10), [activity]);

  useEffect(() => {
    for (const timer of activityAnimationTimersRef.current) {
      window.clearTimeout(timer);
    }
    activityAnimationTimersRef.current = [];
    seenActivityIdsRef.current = new Set();
    hydratedActivityRef.current = false;
    setAnimatedActivityIds(new Set());
  }, [selectedCompanyId]);

  useEffect(() => {
    if (recentActivity.length === 0) return;

    const seen = seenActivityIdsRef.current;
    const currentIds = recentActivity.map((event) => event.id);

    if (!hydratedActivityRef.current) {
      for (const id of currentIds) seen.add(id);
      hydratedActivityRef.current = true;
      return;
    }

    const newIds = currentIds.filter((id) => !seen.has(id));
    if (newIds.length === 0) {
      for (const id of currentIds) seen.add(id);
      return;
    }

    setAnimatedActivityIds((prev) => {
      const next = new Set(prev);
      for (const id of newIds) next.add(id);
      return next;
    });

    for (const id of newIds) seen.add(id);

    const timer = window.setTimeout(() => {
      setAnimatedActivityIds((prev) => {
        const next = new Set(prev);
        for (const id of newIds) next.delete(id);
        return next;
      });
      activityAnimationTimersRef.current = activityAnimationTimersRef.current.filter((t) => t !== timer);
    }, 980);
    activityAnimationTimersRef.current.push(timer);
  }, [recentActivity]);

  useEffect(() => {
    return () => {
      for (const timer of activityAnimationTimersRef.current) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents ?? []) map.set(a.id, a);
    return map;
  }, [agents]);

  const entityNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of issues ?? []) map.set(`issue:${i.id}`, i.identifier ?? i.id.slice(0, 8));
    for (const a of agents ?? []) map.set(`agent:${a.id}`, a.name);
    for (const p of projects ?? []) map.set(`project:${p.id}`, p.name);
    return map;
  }, [issues, agents, projects]);

  const entityTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of issues ?? []) map.set(`issue:${i.id}`, i.title);
    return map;
  }, [issues]);

  const agentName = (id: string | null) => {
    if (!id) return null;
    return agentMap.get(id)?.name ?? null;
  };

  if (!selectedCompanyId) {
    if (companies.length === 0) {
      return (
        <EmptyState
          icon={LayoutDashboard}
          message="Welcome to Paperclip. Set up your first organization and agent to get started."
          action="Get Started"
          onAction={openOnboarding}
        />
      );
    }
    return (
      <EmptyState icon={LayoutDashboard} message="Create or select an organization to view the dashboard." />
    );
  }

  // An outage before the first load shows the skeleton; loaded data stays on
  // screen through a failed refetch, and only a real failure replaces it.
  if (isLoading || dashboardView.kind === "reconnecting") {
    return <PageSkeleton variant="dashboard" />;
  }
  if (dashboardView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={dashboardView.error}
        action="load the dashboard"
        onRetry={dashboardView.retry}
        retrying={dashboardView.isFetching}
      />
    );
  }

  // Same rule as the auto-offer above: a list still being refreshed may be the
  // empty one cached before the first hire, and an unfinished onboarding setup
  // draft (`pauseReason: "setup"`) is not a real hired agent.
  const hasNoAgents =
    agents !== undefined &&
    !agentsRefreshing &&
    agents.every((agent) => agent.status === "terminated" || agent.pauseReason === "setup");
  const pausedBanner = derivePausedAgentBanner(agents, data?.agents);
  const pausedImportedCount =
    pausedBanner?.kind === "imported" ? pausedBanner.pausedImportedAgentIds.length : 0;

  return (
    <div className="space-y-6">
      {pausedBanner?.kind === "imported" ? (
        <InlineBanner
          tone="warning"
          icon={PauseCircle}
          title={`${pausedImportedCount} imported agent${pausedImportedCount === 1 ? " is" : "s are"} paused and will not run.`}
          actions={
            <Button
              size="sm"
              onClick={() => resumeImportedAgents.mutate()}
              disabled={resumeImportedAgents.isPending}
              data-testid="dashboard-resume-imported-agents"
            >
              {resumeImportedAgents.isPending ? "Resuming…" : "Resume all"}
            </Button>
          }
        >
          Agents from an organization import arrive paused as a safety default. Resume them so assigned tasks can start.
        </InlineBanner>
      ) : pausedBanner?.kind === "all-paused" ? (
        <InlineBanner
          tone="warning"
          icon={PauseCircle}
          title="All agents in this organization are paused — nothing will run."
          actions={
            <Button variant="ghost" size="sm" asChild>
              <Link to="/agents">Review agents</Link>
            </Button>
          }
        >
          Resume at least one agent to let assigned tasks start.
        </InlineBanner>
      ) : null}

      {hasNoAgents && (
        <div className={`flex items-center justify-between gap-3 rounded-md border ${uiStyle("border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-500/25 dark:bg-amber-950/60", "border-warning/30 bg-warning-surface px-4 py-3")}`}>
          <div className="flex items-center gap-2.5">
            <Bot className={uiStyle("h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0", "h-4 w-4 text-warning shrink-0")} />
            <p className={uiStyle("text-sm text-amber-900 dark:text-amber-100", "text-sm text-warning")}>
              You have no agents.
            </p>
          </div>
          <button
            onClick={() => openOnboarding({ initialStep: 3, companyId: selectedCompanyId! })}
            className={`text-sm font-medium ${uiStyle("text-amber-700 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-100", "text-warning hover:text-foreground")} underline underline-offset-2 shrink-0`}
          >
            Create one here
          </button>
        </div>
      )}

      <ActiveAgentsPanel companyId={selectedCompanyId!} dedupeLinkedTasks />

      {data && (
        <>
          {data.budgets.activeIncidents > 0 ? (
            <div className={`flex items-start justify-between gap-3 rounded-xl border ${uiStyle("border-red-500/20", "border-destructive/30")} bg-(image:--gradient-extract-1) px-4 py-3`}>
              <div className="flex items-start gap-2.5">
                <PauseCircle className={uiStyle("mt-0.5 h-4 w-4 shrink-0 text-red-700 dark:text-red-300", "mt-0.5 h-4 w-4 shrink-0 text-destructive")} />
                <div>
                  <p className={uiStyle("text-sm font-medium text-red-950 dark:text-red-50", "text-sm font-medium text-destructive")}>
                    {data.budgets.activeIncidents} active budget incident{data.budgets.activeIncidents === 1 ? "" : "s"}
                  </p>
                  <p className={uiStyle("text-xs text-red-900/70 dark:text-red-100/70", "text-xs text-destructive")}>
                    {data.budgets.pausedAgents} agents paused · {data.budgets.pausedProjects} projects paused · {data.budgets.pendingApprovals} pending budget approvals
                  </p>
                </div>
              </div>
              <Link to="/costs" className={`text-sm underline underline-offset-2 ${uiStyle("text-red-900 dark:text-red-100", "text-destructive")}`}>
                Open budgets
              </Link>
            </div>
          ) : null}

          <div className={cn("grid auto-rows-fr grid-cols-2 items-stretch xl:grid-cols-4", designSandbox ? "gap-4" : "gap-1 sm:gap-2")}>
            <MetricCard
              appearance={designSandbox ? "card" : "plain"}
              icon={Bot}
              value={data.agents.active + data.agents.running + data.agents.paused + data.agents.error}
              label="Agents Enabled"
              to="/agents"
              description={
                <span>
                  {data.agents.running} running{", "}
                  {data.agents.paused} paused{", "}
                  {data.agents.error} errors
                </span>
              }
            />
            <MetricCard
              appearance={designSandbox ? "card" : "plain"}
              icon={CircleDot}
              value={data.tasks.inProgress}
              label="Tasks In Progress"
              to="/issues"
              description={
                <span>
                  {data.tasks.open} open{", "}
                  {data.tasks.blocked} blocked
                </span>
              }
            />
            <MetricCard
              appearance={designSandbox ? "card" : "plain"}
              icon={DollarSign}
              value={formatCents(data.costs.monthSpendCents)}
              label="Month Spend"
              to="/costs"
              description={
                <span>
                  {data.costs.monthBudgetCents > 0
                    ? `${data.costs.monthUtilizationPercent}% of ${formatCents(data.costs.monthBudgetCents)} budget`
                    : "Unlimited budget"}
                  {data.costs.monthApiEquivalentCents || data.costs.monthApiEquivalentUnpricedTokens || data.costs.monthApiEquivalentUnpricedEvents ? (
                    <span className="block" title={API_EQUIVALENT_TOOLTIP}>
                      {data.costs.monthApiEquivalentCents ? `≈ ${formatApiEquivalent({ cents: data.costs.monthApiEquivalentCents, unpricedTokens: 0 })} at API prices` : "At API prices"}
                      {unpricedTokensNote(data.costs.monthApiEquivalentUnpricedTokens, data.costs.monthApiEquivalentUnpricedEvents)
                        ? ` · ${unpricedTokensNote(data.costs.monthApiEquivalentUnpricedTokens, data.costs.monthApiEquivalentUnpricedEvents)}` : ""}
                    </span>
                  ) : null}
                </span>
              }
            />
            <MetricCard
              appearance={designSandbox ? "card" : "plain"}
              icon={ShieldCheck}
              value={data.pendingApprovals + data.budgets.pendingApprovals}
              label="Pending Approvals"
              to="/approvals"
              description={
                <span>
                  {data.budgets.pendingApprovals > 0
                    ? `${data.budgets.pendingApprovals} budget overrides awaiting review`
                    : "Awaiting review"}
                </span>
              }
            />
          </div>

          <div className={cn("grid grid-cols-1 gap-4 sm:grid-cols-2", SHOW_TASK_PRIORITY_UI ? "lg:grid-cols-4" : "lg:grid-cols-3")}>
            <ChartCard title="Run Activity" subtitle="Last 14 days">
              <RunActivityChart activity={data.runActivity} />
            </ChartCard>
            {/* PAP-411: "Tasks by Priority" chart hidden behind SHOW_TASK_PRIORITY_UI. */}
            {SHOW_TASK_PRIORITY_UI && (
              <ChartCard title="Tasks by Priority" subtitle="Last 14 days">
                <PriorityChart issues={issues ?? []} />
              </ChartCard>
            )}
            <ChartCard title="Tasks by Status" subtitle="Last 14 days">
              <IssueStatusChart issues={issues ?? []} />
            </ChartCard>
            <ChartCard title="Success Rate" subtitle="Last 14 days">
              <SuccessRateChart activity={data.runActivity} />
            </ChartCard>
          </div>

          <PluginSlotOutlet
            slotTypes={["dashboardWidget"]}
            context={{ companyId: selectedCompanyId }}
            className="grid gap-4 md:grid-cols-2"
            // design-allow(card-pattern): class-string prop consumed by the plugin outlet; a component can't be passed here (C5a Run 3)
            itemClassName="rounded-lg border bg-card p-4 shadow-sm"
          />

          <div className={uiStyle("grid md:grid-cols-2 gap-4", "dashboard-recent-lists grid gap-4")}>
            {/* Recent Activity */}
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                Recent Activity
              </h3>
              {activity === undefined && activityView.kind === "error" ? (
                <QueryErrorState
                  error={activityView.error}
                  action="load recent activity"
                  onRetry={activityView.retry}
                  retrying={activityView.isFetching}
                />
              ) : activity === undefined && (activityQuery.isLoading || activityView.kind === "reconnecting") ? (
                <Card
                  data-testid="dashboard-recent-activity-skeleton"
                  className="@container block py-0 divide-y divide-border overflow-hidden"
                >
                  {Array.from({ length: 5 }).map((_, index) => (
                    <div key={index} className="flex items-center gap-3 px-4 py-3">
                      <Skeleton className="h-5 w-5 shrink-0 rounded-full" />
                      <Skeleton className="h-4 flex-1" />
                      <Skeleton className="h-3 w-12 shrink-0" />
                    </div>
                  ))}
                </Card>
              ) : recentActivity.length === 0 ? (
                <Card className="block p-4">
                  <p className="text-sm text-muted-foreground">No recent activity yet.</p>
                </Card>
              ) : (
                <Card className="@container block py-0 divide-y divide-border overflow-hidden">
                  {designSandbox && !uiRefresh ? <ActivityList events={recentActivity} agentMap={agentMap} userProfileMap={userProfileMap} entityNameMap={entityNameMap} entityTitleMap={entityTitleMap} rowClassName={event => animatedActivityIds.has(event.id) ? "activity-row-enter" : undefined} /> : recentActivity.map((event) => (
                    <ActivityRow
                      key={event.id}
                      appearance={uiRefresh ? "dashboard" : "default"}
                      event={event}
                      agentMap={agentMap}
                      userProfileMap={userProfileMap}
                      entityNameMap={entityNameMap}
                      entityTitleMap={entityTitleMap}
                      className={animatedActivityIds.has(event.id) ? "activity-row-enter" : undefined}
                    />
                  ))}
                </Card>
              )}
            </div>

            {/* Recent Tasks */}
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                Recent Tasks
              </h3>
              {recentIssues.length === 0 ? (
                <Card className="block p-4">
                  <p className="text-sm text-muted-foreground">No tasks yet.</p>
                </Card>
              ) : (
                uiRefresh ? (
                  <Card className="@container block divide-y divide-border overflow-hidden py-0">
                    {recentIssues.map((issue) => {
                      const agent = issue.assigneeAgentId && agentMap.get(issue.assigneeAgentId);
                      return (
                        <DashboardListRow
                          key={issue.id}
                          to={`/issues/${issue.identifier ?? issue.id}`}
                          leading={<StatusIcon {...taskStatusIconProps(issue)} />}
                          identifier={issue.identifier ?? issue.id.slice(0, 8)}
                          timestamp={issue.updatedAt}
                          metadata={agent && <AgentIdentity agent={agent} size="sm" className="w-1/5 max-w-24 shrink-0" />}
                        >
                          <span className={ANALYTICS_WORK_CONTENT_CLASS}>{issue.title}</span>
                        </DashboardListRow>
                      );
                    })}
                  </Card>
                ) : designSandbox ? <Card className="block overflow-hidden py-0">
                  <TaskSummaryList issues={recentIssues.slice(0, 10)} />
                </Card> : <Card className="@container block py-0 divide-y divide-border overflow-hidden">
                  {recentIssues.slice(0, 10).map((issue) => (
                    <Link
                      key={issue.id}
                      to={`/issues/${issue.identifier ?? issue.id}`}
                      className="dashboard-list-row text-sm cursor-pointer hover:bg-accent/50 transition-colors no-underline text-inherit block"
                    >
                      <div className="flex items-start gap-2 @xl:grid @xl:grid-cols-(--dashboard-task-list-columns) @xl:items-baseline">
                        <span className="flex size-6 shrink-0 items-center justify-end @xl:self-center">
                          <StatusIcon {...taskStatusIconProps(issue)} />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-1 @xl:contents">
                          <span className="flex min-w-0 items-baseline gap-2 @xl:contents">
                            <span className={cn("min-w-0 flex-1 truncate text-sm leading-6", ANALYTICS_WORK_CONTENT_CLASS)} title={issue.title}>
                              {issue.title}
                            </span>
                            <span className="ml-auto shrink-0 truncate text-right font-mono text-(length:--text-micro) text-muted-foreground @xl:col-start-4 @xl:row-start-1 @xl:w-(--dashboard-list-id-width)">
                              {issue.identifier ?? issue.id.slice(0, 8)}
                            </span>
                          </span>
                          <span className="flex min-h-6 min-w-0 items-center gap-2 @xl:contents">
                            <span className="flex min-w-0 flex-1 items-center @xl:col-start-3 @xl:row-start-1 @xl:self-center">
                              {issue.assigneeAgentId && (() => {
                                const assignedAgent = agentMap.get(issue.assigneeAgentId);
                                const name = assignedAgent?.name ?? null;
                                return name
                                  ? <AgentIdentity agent={assignedAgent ?? { id: issue.assigneeAgentId ?? undefined, name }} size="sm" className="max-w-32" />
                                  : null;
                              })()}
                            </span>
                            <span className="ml-auto w-(--dashboard-list-time-width) shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground">
                              {timeAgo(issue.updatedAt)}
                            </span>
                          </span>
                        </span>
                      </div>
                    </Link>
                  ))}
                </Card>
              )}
            </div>
          </div>

        </>
      )}
    </div>
  );
}
