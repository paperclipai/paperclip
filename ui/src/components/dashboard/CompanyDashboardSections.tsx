import { memo, useMemo } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { Agent, CompactIssue, DashboardSummary } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { activityApi } from "@/api/activity";
import { issuesApi } from "@/api/issues";
import { ActiveAgentsPanel } from "@/components/ActiveAgentsPanel";
import { ChartCard, IssueStatusChart, PriorityChart, RunActivityChart, SuccessRateChart } from "@/components/ActivityCharts";
import { ActivityRow } from "@/components/ActivityRow";
import { Panel } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import { StatusIcon } from "@/components/StatusIcon";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { formatActivityVerb } from "@/lib/activity-format";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { timeAgo } from "@/lib/timeAgo";
import { formatCents } from "@/lib/utils";
import { groupRecentActivity, recentActivityTarget, recentActivityVerb } from "./recent-activity";
import { latestDashboardTasks } from "./recent-tasks";

const ACTIVITY_LIMIT = 10;
const RECENT_TASK_LIMIT = 10;
const TaskStatusChart = memo(IssueStatusChart);
const TaskPriorityChart = memo(PriorityChart);

export function CompanyMetricStrip({ summary }: { summary: DashboardSummary }) {
  const { agents, tasks, costs, budgets, pendingApprovals } = summary;
  const metrics = [
    {
      label: "Agents",
      value: agents.active + agents.running + agents.paused + agents.error,
      description: `${agents.running} running · ${agents.paused} paused · ${agents.error} errors`,
      to: "/agents",
    },
    {
      label: "In progress",
      value: tasks.inProgress,
      description: `${tasks.open} open · ${tasks.blocked} blocked`,
      to: "/issues",
    },
    {
      label: "Month spend",
      value: formatCents(costs.monthSpendCents),
      description: costs.monthBudgetCents > 0
        ? `${costs.monthUtilizationPercent}% of ${formatCents(costs.monthBudgetCents)} budget`
        : "Unlimited budget",
      to: "/costs",
    },
    {
      label: "Approvals",
      value: pendingApprovals + budgets.pendingApprovals,
      description: budgets.pendingApprovals > 0
        ? `${budgets.pendingApprovals} budget overrides pending`
        : "Awaiting board review",
      to: "/approvals",
    },
  ];

  return (
    <section aria-label="Company metrics" className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      {metrics.map(({ label, value, description, to }) => (
        <Link key={to} to={to} className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-border px-3 py-2 text-inherit no-underline transition-colors hover:bg-accent sm:px-4">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-lg font-semibold tabular-nums">{value}</span>
            <span className="text-xs text-muted-foreground">{label}</span>
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">{description}</span>
        </Link>
      ))}
    </section>
  );
}

export function CompanyCharts({ summary, issues }: {
  summary: DashboardSummary;
  issues: UseQueryResult<CompactIssue[]>;
}) {
  return (
    <section aria-label="Company charts" className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <ChartCard title="Run activity" subtitle="Last 14 days">
        <RunActivityChart activity={summary.runActivity} />
      </ChartCard>
      <ChartCard title="Success rate" subtitle="Last 14 days">
        <SuccessRateChart activity={summary.runActivity} />
      </ChartCard>
      <ChartCard title="Tasks by status" subtitle="Last 14 days">
        <QueryView query={issues} action="load tasks by status">{(tasks) => <TaskStatusChart issues={tasks} />}</QueryView>
      </ChartCard>
      <ChartCard title="Tasks by priority" subtitle="Last 14 days">
        <QueryView query={issues} action="load tasks by priority">{(tasks) => <TaskPriorityChart issues={tasks} />}</QueryView>
      </ChartCard>
    </section>
  );
}

export function CompanyRecentWork({ companyId, agents, issues, projects }: {
  companyId: string;
  agents: Agent[] | undefined;
  issues: UseQueryResult<CompactIssue[]>;
  projects: readonly { id: string; name: string }[] | undefined;
}) {
  const activityKey = [...queryKeys.activity(companyId), { limit: ACTIVITY_LIMIT }] as const;
  const sharedActivity = useSharedPollingQuery({
    companyId,
    resourceKey: `activity:limit:${ACTIVITY_LIMIT}`,
    queryKey: activityKey,
  });
  const activity = useQuery({
    queryKey: activityKey,
    queryFn: () => activityApi.list(companyId, { limit: ACTIVITY_LIMIT }),
  });
  usePublishSharedQueryData(sharedActivity, activity.data, activity.dataUpdatedAt);

  const directory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
  });
  const userProfileMap = useMemo(() => buildCompanyUserProfileMap(directory.data?.users), [directory.data?.users]);
  const agentMap = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent])), [agents]);
  const recentActivity = useMemo(() => groupRecentActivity(activity.data ?? []), [activity.data]);
  const missingIssueIds = useMemo(() => {
    if (!issues.data && !issues.isError) return [];
    const known = new Set((issues.data ?? []).filter((issue) => issue.identifier || issue.title).map((issue) => issue.id));
    return [...new Set(recentActivity.flatMap(({ event }) =>
      event.entityType === "issue" && !known.has(event.entityId) ? [event.entityId] : [],
    ))].sort();
  }, [recentActivity, issues.data, issues.isError]);
  const missingIssues = useQuery({
    queryKey: [...queryKeys.issues.listIndex(companyId), "activity-targets", missingIssueIds],
    queryFn: ({ signal }) => issuesApi.listCompact(companyId, { projection: "index", ids: missingIssueIds }, { signal }),
    enabled: missingIssueIds.length > 0,
  });
  const { entityNameMap, entityTitleMap } = useMemo(() => {
    const names = new Map<string, string>();
    const titles = new Map<string, string>();
    for (const issue of [...(issues.data ?? []), ...(missingIssues.data ?? [])]) {
      if (issue.identifier) names.set(`issue:${issue.id}`, issue.identifier);
      titles.set(`issue:${issue.id}`, issue.title);
    }
    for (const agent of agents ?? []) names.set(`agent:${agent.id}`, agent.name);
    for (const project of projects ?? []) names.set(`project:${project.id}`, project.name);
    return { entityNameMap: names, entityTitleMap: titles };
  }, [agents, issues.data, missingIssues.data, projects]);
  const recentTasks = useMemo(() => latestDashboardTasks(issues.data ?? [], RECENT_TASK_LIMIT), [issues.data]);

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Recent activity" bodyClassName="@container border-t border-border">
        <QueryView query={activity} action="load recent activity">
          {() => recentActivity.length > 0 ? (
            <div className="divide-y divide-border">
              {recentActivity.map(({ event, count }) => {
                const target = recentActivityTarget(event, entityNameMap, entityTitleMap);
                const verb = formatActivityVerb(event.action, event.details, { agentMap, userProfileMap });
                return (
                  <ActivityRow
                    key={event.id}
                    event={event}
                    agentMap={agentMap}
                    userProfileMap={userProfileMap}
                    entityNameMap={entityNameMap}
                    entityTitleMap={entityTitleMap}
                    presentation={{ verb: recentActivityVerb(event, verb, count, target), target }}
                  />
                );
              })}
            </div>
          ) : <p className="px-4 py-3 text-sm text-muted-foreground">No recent activity.</p>}
        </QueryView>
      </Panel>
      <div className="flex min-w-0 flex-col gap-4">
        <ActiveAgentsPanel companyId={companyId} title="Active agents" dedupeLinkedTasks gridClassName="xl:grid-cols-2" />
        <Panel title="Recent tasks" bodyClassName="border-t border-border">
          <QueryView query={issues} action="load recent tasks">
            {() => recentTasks.length > 0 ? (
              <ul className="divide-y divide-border">
                {recentTasks.map((task) => (
                  <li key={task.id}>
                    <Link to={`/issues/${task.identifier ?? task.id}`} className="flex items-center gap-2 px-4 py-2.5 text-sm text-inherit no-underline transition-colors hover:bg-accent/50">
                      <StatusIcon {...taskStatusIconProps(task)} />
                      <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(task.updatedAt)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : <p className="px-4 py-3 text-sm text-muted-foreground">No recent tasks.</p>}
          </QueryView>
        </Panel>
      </div>
    </div>
  );
}
