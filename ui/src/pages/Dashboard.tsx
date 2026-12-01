import { useEffect, useMemo, type ReactNode } from "react";
import { Link } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, AttentionItem, CompactIssue } from "@paperclipai/shared";
import { Bot, LayoutDashboard, PauseCircle } from "lucide-react";
import { useAgentlessOnboardingAutoOpen } from "../hooks/useAgentlessOnboardingAutoOpen";
import { dashboardApi } from "../api/dashboard";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { heartbeatsApi, type LiveRunForIssue } from "../api/heartbeats";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { EmptyState } from "../components/EmptyState";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { useAttentionViewFeed } from "../hooks/useAttentionViews";
import { isAttentionObligationEvidence } from "../lib/attention-obligations";
import { attentionDetailLine, attentionKind, attentionTaskRef, sourceMeta } from "../lib/attention";
import { coordinatorCardTitle } from "../lib/coordinator-attention";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Button } from "@/components/ui/button";
import { InlineBanner } from "../components/InlineBanner";
import { PluginSlotOutlet } from "@/plugins/slots";
import { SmokeLabDashboardCard } from "../components/SmokeLabDashboardCard";

const HOME_LIST_LIMIT = 5;
const HOME_WORKING_LIMIT = 8;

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
export function derivePausedAgentBanner(agents: Agent[] | undefined): PausedAgentBanner {
  if (!agents || agents.length === 0) return null;
  const importedPaused = agents.filter(
    (agent) => agent.status === "paused" && agent.pauseReason === "import",
  );
  if (importedPaused.length > 0) {
    return { kind: "imported", pausedImportedAgentIds: importedPaused.map((agent) => agent.id) };
  }
  if (agents.every((agent) => agent.status === "paused")) return { kind: "all-paused" };
  return null;
}

/** Runs an agent is on right now: running first, then queued, newest first within each. */
export function workingRuns(runs: readonly LiveRunForIssue[]): LiveRunForIssue[] {
  const rank = (run: LiveRunForIssue) => (run.status === "running" ? 0 : 1);
  return runs
    .filter((run) => run.status === "running" || run.status === "queued")
    .sort((a, b) => rank(a) - rank(b)
      || Date.parse(b.startedAt ?? b.createdAt) - Date.parse(a.startedAt ?? a.createdAt));
}

/** The cards that need the viewer: one per obligation, hidden ones left out. */
export function needsYouItems(items: readonly AttentionItem[] | undefined): AttentionItem[] {
  return (items ?? []).filter((item) => !item.dismissal?.isActive && !isAttentionObligationEvidence(item));
}

function doneAt(issue: CompactIssue): number {
  return Date.parse(String(issue.completedAt ?? issue.updatedAt));
}

/** The most recently finished tasks, newest first, in one pass over the index. */
export function recentlyDoneTasks(issues: readonly CompactIssue[], limit = HOME_LIST_LIMIT): CompactIssue[] {
  const recent: Array<{ issue: CompactIssue; at: number }> = [];
  for (const issue of issues) {
    if (issue.status !== "done") continue;
    const at = doneAt(issue);
    if (recent.length === limit && at <= recent[recent.length - 1]!.at) continue;
    let index = recent.length;
    while (index > 0 && recent[index - 1]!.at < at) index -= 1;
    recent.splice(index, 0, { issue, at });
    if (recent.length > limit) recent.pop();
  }
  return recent.map((entry) => entry.issue);
}

/** Tasks finished since local midnight. */
export function doneTodayCount(issues: readonly CompactIssue[], now = new Date()): number {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let count = 0;
  for (const issue of issues) {
    if (issue.status === "done" && doneAt(issue) >= midnight) count += 1;
  }
  return count;
}

function Counter({ value, label, to }: { value: number; label: string; to: string }) {
  return (
    <Link
      to={to}
      className="flex w-24 flex-col gap-0.5 rounded-lg border border-border px-3.5 py-2.5 text-inherit no-underline transition-colors hover:bg-accent/50"
    >
      <span className="text-xl font-semibold tabular-nums text-foreground">{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </Link>
  );
}

function HomeCard({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col overflow-clip rounded-xl border border-border">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function CardEmpty({ children }: { children: ReactNode }) {
  return <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">{children}</p>;
}

function CardLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="text-xs text-muted-foreground no-underline transition-colors hover:text-foreground">
      {children}
    </Link>
  );
}

type Tone = "held" | "live" | "done" | "failed" | "quiet";

const TONE_CLASS: Record<Tone, string> = {
  held: "bg-(--rf-held-bg) text-(--rf-held)",
  live: "bg-(--rf-live-bg) text-(--rf-live)",
  done: "bg-(--rf-done-bg) text-(--rf-done)",
  failed: "bg-(--rf-failed-bg) text-(--rf-failed)",
  quiet: "bg-(--rf-raised) text-muted-foreground",
};

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={cn("inline-flex shrink-0 rounded-full px-2 py-0.5 text-xs font-medium", TONE_CLASS[tone])}>
      {children}
    </span>
  );
}

const WORKING_COLUMNS = "md:grid md:grid-cols-(--dashboard-working-columns) md:gap-4";

function WorkingTable({ runs, issueById }: { runs: LiveRunForIssue[]; issueById: Map<string, CompactIssue> }) {
  if (runs.length === 0) return <CardEmpty>No agent is working right now.</CardEmpty>;
  return (
    <div>
      <div className={cn("hidden border-y border-border bg-(--rf-raised) px-4 py-2 text-xs font-medium text-(--rf-ink-3)", WORKING_COLUMNS)}>
        <span>Task</span>
        <span>Agent</span>
        <span>Status</span>
        <span>Started</span>
        <span>Last activity</span>
      </div>
      <div className="divide-y divide-border max-md:border-t max-md:border-border">
        {runs.map((run) => {
          const issue = run.issueId ? issueById.get(run.issueId) : undefined;
          const started = run.startedAt ?? run.createdAt;
          const lastActivity = run.lastUsefulActionAt ?? started;
          return (
            <Link
              key={run.id}
              to={issue ? `/issues/${issue.identifier ?? issue.id}` : `/agents/${run.agentId}/runs/${run.id}`}
              className={cn("flex flex-col gap-1 px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50 md:items-start", WORKING_COLUMNS)}
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-semibold text-foreground">{issue?.identifier ?? "Run"}</span>
                <span className="truncate text-muted-foreground" title={issue?.title}>
                  {issue?.title ?? run.triggerDetail ?? "No task"}
                </span>
              </span>
              <span className="truncate text-foreground">{run.agentName}</span>
              <span className="flex">
                <Badge tone={run.status === "running" ? "live" : "quiet"}>
                  {run.status === "running" ? "working" : "queued"}
                </Badge>
              </span>
              <span className="text-foreground max-md:hidden">{timeAgo(started)}</span>
              <span className="text-foreground max-md:text-xs max-md:text-muted-foreground">{timeAgo(lastActivity)}</span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function NeedsYouRow({ item }: { item: AttentionItem }) {
  const failure = attentionKind(item) === "blocking";
  const taskRef = attentionTaskRef(item);
  const href = item.subject.href ?? taskRef?.href ?? "/inbox";
  const ref = [taskRef?.identifier, sourceMeta(item.sourceKind).label].filter(Boolean).join(" · ");
  const detail = attentionDetailLine(item) ?? item.whyNow;
  return (
    <Link
      to={href}
      className="flex flex-col gap-0.5 border-t border-border px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50"
    >
      <span className="flex items-center justify-between gap-3">
        <span className="truncate font-semibold text-foreground">{ref}</span>
        <Badge tone={failure ? "failed" : "held"}>{failure ? "failed" : "needs you"}</Badge>
      </span>
      <span className="truncate text-muted-foreground">{coordinatorCardTitle(item)}</span>
      {detail ? (
        <span className={cn("line-clamp-2", failure ? "text-(--rf-failed)" : "text-(--rf-ink-3)")}>{detail}</span>
      ) : null}
    </Link>
  );
}

function DoneRow({ issue, agentName }: { issue: CompactIssue; agentName: string | null }) {
  const meta = [issue.identifier ?? issue.id.slice(0, 8), agentName, issue.completedAt ? timeAgo(issue.completedAt) : timeAgo(issue.updatedAt)]
    .filter(Boolean)
    .join(" · ");
  return (
    <Link
      to={`/issues/${issue.identifier ?? issue.id}`}
      className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50"
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate font-semibold text-foreground">{meta}</span>
        <span className="truncate text-muted-foreground" title={issue.title}>{issue.title}</span>
      </span>
      <Badge tone="done">done</Badge>
    </Link>
  );
}

export function Dashboard() {
  const { selectedCompanyId, companies } = useCompany();
  const { openOnboarding } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();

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
  });
  const { data, isLoading, dataUpdatedAt: dashboardUpdatedAt } = dashboardQuery;
  const dashboardView = useQueryView(dashboardQuery);
  usePublishSharedQueryData(sharedDashboard, data, dashboardUpdatedAt);

  const liveRunsQueryKey = [...queryKeys.liveRuns(selectedCompanyId!), "home", { distinctTasks: true }] as const;
  const sharedLiveRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "live-runs:home",
    queryKey: liveRunsQueryKey,
    enabled: !!selectedCompanyId,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!, { distinctTasks: true }),
    enabled: sharedLiveRuns.enabled,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);

  const { data: issues } = useQuery({
    queryKey: queryKeys.issues.listIndex(selectedCompanyId!),
    queryFn: ({ signal }) => issuesApi.listCompact(selectedCompanyId!, { projection: "index" }, { signal }),
    enabled: !!selectedCompanyId,
  });

  const attentionFeed = useAttentionViewFeed(selectedCompanyId, "mine");

  const working = useMemo(() => workingRuns(liveRuns ?? []), [liveRuns]);
  const needsYou = useMemo(() => needsYouItems(attentionFeed.data?.items), [attentionFeed.data?.items]);
  const recentlyDone = useMemo(() => recentlyDoneTasks(issues ?? []), [issues]);
  const doneToday = useMemo(() => doneTodayCount(issues ?? []), [issues]);
  const issueById = useMemo(() => new Map((issues ?? []).map((issue) => [issue.id, issue])), [issues]);
  const agentNameById = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent.name])), [agents]);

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
  // empty one cached before the first hire, and the banner's "Create one here"
  // opens the same agent step the offer does.
  const hasNoAgents = agents !== undefined && !agentsRefreshing && agents.length === 0;
  const pausedBanner = derivePausedAgentBanner(agents);
  const pausedImportedCount =
    pausedBanner?.kind === "imported" ? pausedBanner.pausedImportedAgentIds.length : 0;
  const needsYouCount = attentionFeed.data?.deskBadgeCount ?? needsYou.length;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Dashboard</h1>
          <p className="text-sm text-muted-foreground">
            What needs you, what your agents are working on, and what just finished.
          </p>
        </div>
        <div className="flex gap-2.5">
          <Counter value={needsYouCount} label="Needs you" to="/inbox" />
          <Counter value={working.length} label="Working" to="/agents" />
          <Counter value={doneToday} label="Done today" to="/issues" />
        </div>
      </header>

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
        <div className="flex min-h-12 items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Bot className="h-4 w-4 text-(--rf-held) shrink-0" aria-hidden="true" />
            <p className="text-sm text-foreground">
              You have no agents.
            </p>
          </div>
          <button
            onClick={() => openOnboarding({ initialStep: 3, companyId: selectedCompanyId! })}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-input px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Create one here
          </button>
        </div>
      )}

      {data && data.budgets.activeIncidents > 0 ? (
        <div className="flex min-h-12 items-start justify-between gap-3 rounded-xl border border-(--rf-failed)/50 bg-(--rf-failed-bg) px-4 py-3">
          <div className="flex items-start gap-2.5">
            <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-(--rf-failed)" aria-hidden="true" />
            <div>
              <p className="text-sm font-medium text-foreground">
                {data.budgets.activeIncidents} active budget incident{data.budgets.activeIncidents === 1 ? "" : "s"}
              </p>
              <p className="text-xs tabular-nums text-muted-foreground">
                {data.budgets.pausedAgents} agents paused · {data.budgets.pausedProjects} projects paused · {data.budgets.pendingApprovals} pending budget approvals
              </p>
            </div>
          </div>
          <Link to="/costs" className="inline-flex h-8 shrink-0 items-center rounded-lg border border-input px-3 text-sm font-medium text-foreground no-underline transition-colors hover:bg-accent">
            Open budgets
          </Link>
        </div>
      ) : null}


      <HomeCard
        title="Working now"
        action={working.length > HOME_WORKING_LIMIT ? <CardLink to="/agents">All {working.length}</CardLink> : undefined}
      >
        <WorkingTable runs={working.slice(0, HOME_WORKING_LIMIT)} issueById={issueById} />
      </HomeCard>

      <div className="grid items-start gap-4 md:grid-cols-2">
        <HomeCard
          title="Needs you"
          action={needsYouCount > 0 ? <CardLink to="/inbox">{needsYouCount > HOME_LIST_LIMIT ? `All ${needsYouCount}` : "Open inbox"}</CardLink> : undefined}
        >
          {needsYou.length === 0 ? (
            <CardEmpty>{attentionFeed.isLoading ? "Loading…" : "Nothing needs you."}</CardEmpty>
          ) : (
            needsYou.slice(0, HOME_LIST_LIMIT).map((item) => <NeedsYouRow key={item.id} item={item} />)
          )}
        </HomeCard>

        <HomeCard title="Recently done" action={recentlyDone.length > 0 ? <CardLink to="/issues">All tasks</CardLink> : undefined}>
          {recentlyDone.length === 0 ? (
            <CardEmpty>No finished tasks yet.</CardEmpty>
          ) : (
            recentlyDone.map((issue) => (
              <DoneRow
                key={issue.id}
                issue={issue}
                agentName={issue.assigneeAgentId ? agentNameById.get(issue.assigneeAgentId) ?? null : null}
              />
            ))
          )}
        </HomeCard>
      </div>

      <SmokeLabDashboardCard companyId={selectedCompanyId!} />

      <PluginSlotOutlet
        slotTypes={["dashboardWidget"]}
        context={{ companyId: selectedCompanyId }}
        className="grid gap-4 md:grid-cols-2"
        // design-allow(card-pattern): class-string prop consumed by the plugin outlet; a component can't be passed here (C5a Run 3)
        itemClassName="rounded-lg border bg-card p-4"
      />
    </div>
  );
}
