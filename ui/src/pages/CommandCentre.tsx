import { useEffect, useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { ActivityEvent, Approval, Company, DashboardSummary, Project } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Building2,
  CalendarClock,
  CircleCheckBig,
  FolderKanban,
  ListChecks,
  ShieldCheck,
  Users,
  Wallet,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useDialogActions } from "../context/DialogContext";
import { dashboardApi } from "../api/dashboard";
import { projectsApi } from "../api/projects";
import { accessApi } from "../api/access";
import { approvalsApi } from "../api/approvals";
import { activityApi } from "../api/activity";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";
import { EmptyState } from "../components/EmptyState";
import { MetricCard } from "../components/MetricCard";
import { ActivityList } from "../components/ActivityList";
import { ChartCard, RunActivityChart } from "../components/ActivityCharts";
import { FbosPageHeader } from "../components/fbos/FbosPageHeader";
import { approvalSubject, typeLabel } from "../components/ApprovalPayload";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, formatCents } from "../lib/utils";
import { timeAgo } from "../lib/timeAgo";
import { FBOS_PARENT_COMPANY } from "../lib/fbos";

const ACTIVE_PROJECT_STATUSES = new Set(["planned", "in_progress"]);

interface CompanyRollup {
  company: Company;
  summary: DashboardSummary | null;
  projects: Project[];
  memberCount: number | null;
  approvals: Approval[];
}

function sumBy<T>(rows: T[], pick: (row: T) => number): number {
  return rows.reduce((total, row) => total + pick(row), 0);
}

function mergeRunActivity(rollups: CompanyRollup[]): DashboardSummary["runActivity"] {
  const byDate = new Map<string, DashboardSummary["runActivity"][number]>();
  for (const rollup of rollups) {
    for (const day of rollup.summary?.runActivity ?? []) {
      const existing = byDate.get(day.date);
      if (!existing) {
        byDate.set(day.date, { ...day, failedByErrorCode: { ...day.failedByErrorCode } });
        continue;
      }
      existing.succeeded += day.succeeded;
      existing.failed += day.failed;
      existing.recovered += day.recovered;
      existing.other += day.other;
      existing.total += day.total;
      for (const [code, count] of Object.entries(day.failedByErrorCode)) {
        existing.failedByErrorCode[code] = (existing.failedByErrorCode[code] ?? 0) + count;
      }
    }
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function mergeActivity(lists: Array<ActivityEvent[] | undefined>): ActivityEvent[] {
  const byId = new Map<string, ActivityEvent>();
  for (const list of lists) {
    for (const event of list ?? []) byId.set(event.id, event);
  }
  return Array.from(byId.values())
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 8);
}

function companyStatusTone(status: Company["status"]): "default" | "secondary" | "outline" {
  if (status === "active") return "default";
  if (status === "paused") return "secondary";
  return "outline";
}

export function CommandCentre() {
  const { companies, selectedCompany, loading, error, retryCompanies } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openNewIssue, openOnboarding } = useDialogActions();
  const companyIds = useMemo(() => companies.map((company) => company.id), [companies]);

  useEffect(() => {
    setBreadcrumbs([{ label: "Command Centre" }]);
  }, [setBreadcrumbs]);

  const summaryQueries = useQueries({
    queries: companyIds.map((companyId) => ({
      queryKey: ["fbos", "company-summary", companyId],
      queryFn: () => dashboardApi.summary(companyId),
      staleTime: 30_000,
      retry: 1,
    })),
  });
  const projectQueries = useQueries({
    queries: companyIds.map((companyId) => ({
      queryKey: ["fbos", "company-projects", companyId],
      queryFn: () => projectsApi.list(companyId),
      staleTime: 30_000,
      retry: 1,
    })),
  });
  const memberQueries = useQueries({
    queries: companyIds.map((companyId) => ({
      queryKey: ["fbos", "company-members", companyId],
      queryFn: () => accessApi.listMembers(companyId),
      staleTime: 60_000,
      retry: false,
    })),
  });
  const approvalQueries = useQueries({
    queries: companyIds.map((companyId) => ({
      queryKey: ["fbos", "company-pending-approvals", companyId],
      queryFn: () => approvalsApi.list(companyId, "pending"),
      staleTime: 30_000,
      retry: 1,
    })),
  });
  const activityQueries = useQueries({
    queries: companyIds.map((companyId) => ({
      queryKey: ["fbos", "company-activity", companyId],
      queryFn: () => activityApi.list(companyId, { limit: 5 }),
      staleTime: 30_000,
      retry: 1,
    })),
  });

  const rollups: CompanyRollup[] = companies.map((company, index) => ({
        company,
        summary: summaryQueries[index]?.data ?? null,
        projects: projectQueries[index]?.data ?? [],
        memberCount: memberQueries[index]?.data
          ? memberQueries[index]!.data!.members.filter((member) => member.status === "active").length
          : null,
        approvals: approvalQueries[index]?.data ?? [],
      }));

  const totals = (() => {
    const summaries = rollups.map((rollup) => rollup.summary).filter((summary): summary is DashboardSummary => !!summary);
    const projects = rollups.flatMap((rollup) => rollup.projects);
    const activeProjects = projects.filter((project) => ACTIVE_PROJECT_STATUSES.has(project.status)).length;
    const memberCounts = rollups.map((rollup) => rollup.memberCount).filter((count): count is number => count !== null);
    const spendCents = sumBy(summaries, (summary) => summary.costs.monthSpendCents);
    const budgetCents = sumBy(summaries, (summary) => summary.costs.monthBudgetCents);
    return {
      companies: companies.length,
      activeProjects,
      openTasks: sumBy(summaries, (summary) => summary.tasks.open),
      completedTasks: sumBy(summaries, (summary) => summary.tasks.done),
      activeAgents: sumBy(summaries, (summary) => summary.agents.active + summary.agents.running),
      people: memberCounts.length > 0 ? sumBy(memberCounts, (count) => count) : null,
      pendingApprovals: sumBy(summaries, (summary) => summary.pendingApprovals),
      spendCents,
      budgetCents,
      utilisation: budgetCents > 0 ? Math.round((spendCents / budgetCents) * 100) : null,
      blockedTasks: sumBy(summaries, (summary) => summary.tasks.blocked),
      failedAgents: sumBy(summaries, (summary) => summary.agents.error),
      activeIncidents: sumBy(summaries, (summary) => summary.budgets.activeIncidents),
    };
  })();

  const taskSegments = (() => {
    const open = totals.openTasks;
    const inProgress = sumBy(
      rollups.map((rollup) => rollup.summary).filter((summary): summary is DashboardSummary => !!summary),
      (summary) => summary.tasks.inProgress,
    );
    const blocked = totals.blockedTasks;
    const done = totals.completedTasks;
    const all = open + inProgress + blocked + done;
    return [
      { key: "open", label: "Open", value: open, className: "bg-chart-1" },
      { key: "inProgress", label: "In progress", value: inProgress, className: "bg-chart-2" },
      { key: "blocked", label: "Blocked", value: blocked, className: "bg-chart-4" },
      { key: "done", label: "Completed", value: done, className: "bg-chart-3" },
    ].map((segment) => ({ ...segment, percent: all > 0 ? (segment.value / all) * 100 : 0 }));
  })();

  const pendingApprovals = rollups
    .flatMap((rollup) => rollup.approvals.map((approval) => ({ approval, company: rollup.company })))
    .sort((a, b) => new Date(a.approval.createdAt).getTime() - new Date(b.approval.createdAt).getTime())
    .slice(0, 5);

  const activity = mergeActivity(activityQueries.map((query) => query.data));
  const runActivity = mergeRunActivity(rollups);
  const summaryLoading = companyIds.length > 0 && summaryQueries.some((query) => query.isLoading);

  if (loading) return <PageSkeleton variant="dashboard" />;
  if (error) {
    return <QueryErrorState error={error} size="page" action="load your companies" onRetry={retryCompanies} />;
  }
  if (companies.length === 0) {
    return (
      <div className="space-y-6">
        <FbosPageHeader
          eyebrow="Future Blessing Ltd"
          title="Command Centre"
          description="The group has no companies yet. Create the first subsidiary to open the executive overview."
        />
        <EmptyState
          icon={Building2}
          title="No companies in the group"
          message="FBOS coordinates the group through companies. Create one to begin."
          action="Create company"
          onAction={() => openOnboarding()}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <FbosPageHeader
        eyebrow={`${FBOS_PARENT_COMPANY} · Group Command Centre`}
        title={selectedCompany ? `Executive overview — ${selectedCompany.name}` : "Executive overview"}
        description="Live group position across every company you can access. Figures come from the platform database; nothing on this page is simulated."
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link to="/approvals/pending">
                <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
                Approvals
              </Link>
            </Button>
            <Button size="sm" onClick={() => openNewIssue()}>
              <ListChecks className="mr-1.5 h-3.5 w-3.5" />
              New task
            </Button>
          </>
        }
      />

      <section aria-label="Group key figures" className="grid grid-cols-2 gap-2 xl:grid-cols-4">
        <MetricCard appearance="card" icon={Building2} value={totals.companies} label="Companies" description="Subsidiaries you can access" to="/companies" />
        <MetricCard appearance="card" icon={FolderKanban} value={totals.activeProjects} label="Active projects" description="Planned or in progress" to="/projects" />
        <MetricCard appearance="card" icon={ListChecks} value={totals.openTasks} label="Open tasks" description="Not yet completed" to="/issues" />
        <MetricCard appearance="card" icon={CircleCheckBig} value={totals.completedTasks} label="Completed tasks" description="All time" to="/issues" />
        <MetricCard appearance="card" icon={Bot} value={totals.activeAgents} label="Active AI agents" description="Active or running" to="/agents/all" />
        <MetricCard
          appearance="card"
          icon={Users}
          value={totals.people ?? "—"}
          label="People"
          description={totals.people === null ? "Not readable for your role" : "Active human members"}
          to="/company/settings/members"
        />
        <MetricCard appearance="card" icon={ShieldCheck} value={totals.pendingApprovals} label="Pending approvals" description="Awaiting a decision" to="/approvals/pending" />
        <MetricCard
          appearance="card"
          icon={Wallet}
          value={`${formatCents(totals.spendCents)}`}
          label="Monthly AI spend"
          description={
            totals.budgetCents > 0
              ? `of ${formatCents(totals.budgetCents)} budget${totals.utilisation !== null ? ` · ${totals.utilisation}%` : ""}`
              : "No monthly budget set"
          }
          to="/costs"
        />
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <div className="flex items-center justify-between px-6">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Subsidiary performance</h2>
              <p className="text-xs text-muted-foreground">Rollups per company in the group.</p>
            </div>
            <Link to="/companies" className="text-xs font-medium text-fbos-accent hover:underline">
              All companies
            </Link>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-3xl text-sm">
              <thead>
                <tr className="border-y border-border text-left text-xs uppercase tracking-wider text-muted-foreground">
                  <th className="px-6 py-2 font-medium">Company</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">AI agents</th>
                  <th className="px-3 py-2 text-right font-medium">Open tasks</th>
                  <th className="px-3 py-2 text-right font-medium">Approvals</th>
                  <th className="px-3 py-2 text-right font-medium">Spend / budget</th>
                  <th className="px-6 py-2" />
                </tr>
              </thead>
              <tbody>
                {rollups.map(({ company, summary, projects, approvals }) => {
                  const spend = summary?.costs.monthSpendCents ?? 0;
                  const budget = summary?.costs.monthBudgetCents ?? 0;
                  const utilisation = budget > 0 ? Math.min(100, Math.round((spend / budget) * 100)) : null;
                  return (
                    <tr key={company.id} className="border-b border-border/60 last:border-0">
                      <td className="px-6 py-3">
                        <Link
                          to={`/${company.issuePrefix}/command-centre`}
                          className="font-medium text-foreground hover:text-fbos-accent"
                        >
                          {company.name}
                        </Link>
                        <p className="text-xs text-muted-foreground">
                          {projects.length > 0 ? `${projects.length} project${projects.length === 1 ? "" : "s"}` : "No projects yet"}
                        </p>
                      </td>
                      <td className="px-3 py-3">
                        <Badge variant={companyStatusTone(company.status)}>{company.status}</Badge>
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">{summary ? summary.agents.active + summary.agents.running : "—"}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{summary ? summary.tasks.open : "—"}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{approvals.length}</td>
                      <td className="px-3 py-3 text-right">
                        <span className="tabular-nums text-foreground">{formatCents(spend)}</span>
                        <span className="text-xs text-muted-foreground"> / {budget > 0 ? formatCents(budget) : "no budget"}</span>
                        {utilisation !== null ? (
                          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className={utilisation >= 100 ? "h-full bg-destructive" : "h-full bg-fbos-accent"}
                              style={{ width: `${utilisation}%` }}
                            />
                          </div>
                        ) : null}
                      </td>
                      <td className="px-6 py-3 text-right">
                        <Link
                          to={`/${company.issuePrefix}/command-centre`}
                          className="inline-flex items-center gap-1 text-xs font-medium text-fbos-accent hover:underline"
                        >
                          Open <ArrowRight className="h-3 w-3" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>

        <Card className="px-6">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">Decisions requiring you</h2>
            <Link to="/approvals/pending" className="text-xs font-medium text-fbos-accent hover:underline">
              Open centre
            </Link>
          </div>
          {pendingApprovals.length === 0 ? (
            <p className="mt-4 text-sm text-muted-foreground">No pending approvals across the group.</p>
          ) : (
            <ul className="mt-3 space-y-3">
              {pendingApprovals.map(({ approval, company }) => (
                <li key={approval.id} className="rounded-md border border-border p-3">
                  <p className="text-sm font-medium text-foreground">
                    {approvalSubject(approval.payload) ?? typeLabel[approval.type] ?? approval.type}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {company.name} · {typeLabel[approval.type] ?? approval.type} · {timeAgo(approval.createdAt)}
                  </p>
                  <Link
                    to={`/${company.issuePrefix}/approvals/${approval.id}`}
                    className="mt-2 inline-flex text-xs font-medium text-fbos-accent hover:underline"
                  >
                    Review request
                  </Link>
                </li>
              ))}
            </ul>
          )}

          <div className="mt-5 border-t border-border pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Attention</h3>
            <ul className="mt-2 space-y-2 text-sm">
              <AttentionRow icon={AlertTriangle} label="Blocked tasks" value={totals.blockedTasks} to="/issues" />
              <AttentionRow icon={Bot} label="Agents in error" value={totals.failedAgents} to="/agents/all" />
              <AttentionRow icon={CalendarClock} label="Budget incidents" value={totals.activeIncidents} to="/costs" />
            </ul>
          </div>
        </Card>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <ChartCard title="AI workforce activity" subtitle="Agent runs over the last 14 days">
          {summaryLoading ? <p className="text-xs text-muted-foreground">Loading run activity…</p> : <RunActivityChart activity={runActivity} />}
        </ChartCard>

        <ChartCard title="Task distribution" subtitle="Across every company you can access">
          <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label="Task distribution by status">
            {taskSegments.map((segment) =>
              segment.percent > 0 ? (
                <div
                  key={segment.key}
                  className={segment.className}
                  style={{ width: `${segment.percent}%` }}
                  title={`${segment.label}: ${segment.value}`}
                />
              ) : null,
            )}
          </div>
          <ul className="mt-3 space-y-1.5">
            {taskSegments.map((segment) => (
              <li key={segment.key} className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-2 text-muted-foreground">
                  <span className={cn("size-2 rounded-full", segment.className)} />
                  {segment.label}
                </span>
                <span className="tabular-nums text-foreground">{segment.value}</span>
              </li>
            ))}
          </ul>
          {totals.openTasks + totals.completedTasks === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">No tasks have been created in the group yet.</p>
          ) : null}
        </ChartCard>

        <ChartCard title="Budget versus spend" subtitle="Monthly platform budget by company">
          {rollups.length === 0 ? (
            <p className="text-xs text-muted-foreground">No companies.</p>
          ) : (
            <ul className="space-y-3">
              {rollups.slice(0, 6).map(({ company, summary }) => {
                const spend = summary?.costs.monthSpendCents ?? 0;
                const budget = summary?.costs.monthBudgetCents ?? 0;
                const percent = budget > 0 ? Math.min(100, Math.round((spend / budget) * 100)) : 0;
                return (
                  <li key={company.id}>
                    <div className="flex items-center justify-between text-xs">
                      <span className="truncate font-medium text-foreground">{company.name}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {formatCents(spend)}
                        {budget > 0 ? ` / ${formatCents(budget)}` : ""}
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full bg-fbos-cyan" style={{ width: `${percent}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </ChartCard>
      </div>

      <Card className="px-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Recent corporate activity</h2>
            <p className="text-xs text-muted-foreground">Recorded events across the group, newest first.</p>
          </div>
          <Link to="/activity" className="text-xs font-medium text-fbos-accent hover:underline">
            Full activity
          </Link>
        </div>
        <div className="mt-3">
          {activity.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">No activity recorded yet.</p>
          ) : (
            <ActivityList
              events={activity}
              density="compact"
              agentMap={new Map()}
              entityNameMap={new Map()}
            />
          )}
        </div>
      </Card>
    </div>
  );
}

function AttentionRow({
  icon: Icon,
  label,
  value,
  to,
}: {
  icon: typeof AlertTriangle;
  label: string;
  value: number;
  to: string;
}) {
  return (
    <li>
      <Link to={to} className="flex items-center justify-between rounded-md px-1 py-1 hover:bg-accent/50">
        <span className="flex items-center gap-2 text-muted-foreground">
          <Icon className="h-3.5 w-3.5" />
          {label}
        </span>
        <span className={value > 0 ? "tabular-nums font-medium text-foreground" : "tabular-nums text-muted-foreground"}>
          {value}
        </span>
      </Link>
    </li>
  );
}
