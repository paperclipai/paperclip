import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { isUuidLike, type CompactIssue, type HeartbeatRun } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusBadge } from "@/components/StatusBadge";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime, formatDurationMs, relativeTime } from "@/lib/utils";

const TASK_BATCH_SIZE = 100;
const linkClass = "text-foreground underline decoration-border underline-offset-4 hover:decoration-current";
const columnsClass = "grid grid-cols-3 gap-3 @2xl:w-72 @2xl:shrink-0";

function runTaskId(run: HeartbeatRun) {
  if (run.redacted) return null;
  const id = run.issueId ?? run.contextSnapshot?.issueId ?? run.contextSnapshot?.taskId;
  return typeof id === "string" && isUuidLike(id) ? id.trim().toLowerCase() : null;
}

function AgentRunRow({ run, task, taskId, loadingTask }: {
  run: HeartbeatRun;
  task?: CompactIssue;
  taskId: string | null;
  loadingTask: boolean;
}) {
  const isAutomation = run.triggeredByRoutine || run.invocationSource === "automation";
  const sourceLabel = isAutomation ? "Automation"
    : run.invocationSource === "assignment" ? "Assignment" : run.invocationSource.replaceAll("_", " ");
  const taskHref = task ? `/issues/${task.identifier ?? task.id}` : null;
  const sourceHref = isAutomation && task?.originKind === "routine_execution" && task.originId
    ? `/routines/${task.originId}`
    : !isAutomation && run.invocationSource === "assignment" ? taskHref : null;
  const runLabel = `Run ${run.id.slice(0, 8)}`;
  const when = run.startedAt ?? run.createdAt;
  const duration = run.startedAt && run.finishedAt
    ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
    : null;
  const title = task?.title ?? (loadingTask ? "Loading task…" : run.redacted || taskId ? "Task unavailable" : "Agent run");

  return (
    <li className="flex flex-col gap-3 px-1 py-3 sm:px-3 @2xl:flex-row @2xl:items-center @2xl:justify-between">
      <div className="grid min-w-0 gap-1">
        <p className="break-words text-sm font-medium text-foreground">
          {title}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {task && taskHref && (
            <Link to={taskHref} className={`${linkClass} font-mono`}>
              {task.identifier ?? task.id}
            </Link>
          )}
          {run.redacted ? <span className="font-mono text-muted-foreground">{runLabel}</span> : (
            <Link to={`/agents/${run.agentId}/runs/${run.id}`} className={`${linkClass} font-mono`}>
              {runLabel}
            </Link>
          )}
          <StatusBadge status={run.status} />
        </div>
      </div>
      <dl className={columnsClass}>
        <div>
          <dt className="text-xs text-muted-foreground @2xl:sr-only">Runtime</dt>
          <dd className="font-mono text-xs">{duration === null ? "—" : formatDurationMs(duration)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground @2xl:sr-only">When</dt>
          <dd className="font-mono text-xs">
            <time dateTime={new Date(when).toISOString()} title={formatDateTime(when, { includeTimeZone: true })}>
              {relativeTime(when)}
            </time>
          </dd>
        </div>
        <div className="@2xl:text-right">
          <dt className="text-xs text-muted-foreground @2xl:sr-only">Source</dt>
          <dd className="text-xs capitalize">
            {sourceHref ? <Link to={sourceHref} className={linkClass} disableIssueQuicklook>{sourceLabel}</Link> : sourceLabel}
          </dd>
        </div>
      </dl>
    </li>
  );
}

export function AgentScopedRuns({ companyId, runs }: { companyId: string; runs: HeartbeatRun[] }) {
  const taskIds = useMemo(() => [...new Set(runs.flatMap(run => runTaskId(run) ?? []))].sort(), [runs]);
  const tasks = useQuery({
    queryKey: [...queryKeys.issues.list(companyId), "agent-run-tasks", taskIds],
    enabled: taskIds.length > 0,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const batches: Promise<CompactIssue[]>[] = [];
      for (let offset = 0; offset < taskIds.length; offset += TASK_BATCH_SIZE) {
        const ids = taskIds.slice(offset, offset + TASK_BATCH_SIZE);
        batches.push(issuesApi.listCompact(companyId, {
          ids, projection: "index", limit: ids.length, includeRoutineExecutions: true,
        }, { signal }));
      }
      return (await Promise.all(batches)).flat();
    },
  });
  const tasksView = useQueryView(tasks);
  const tasksById = useMemo(() => new Map(
    tasks.data?.filter(task => task.companyId === companyId).map(task => [task.id, task]),
  ), [tasks.data, companyId]);

  return (
    <div className="@container">
      {tasksView.kind === "error" && (
        <QueryErrorState error={tasksView.error} action="load run tasks" onRetry={tasksView.retry} retrying={tasksView.isFetching} size="inline" />
      )}
      <div aria-hidden className="hidden items-center justify-between border-b border-border px-3 pb-2 text-xs font-medium text-muted-foreground @2xl:flex">
        <span>Task / run</span>
        <div className={columnsClass}>
          <span>Runtime</span>
          <span>When</span>
          <span className="text-right">Source</span>
        </div>
      </div>
      <ul className="divide-y divide-border border-b border-border" aria-label="Recent runs">
        {runs.map(run => {
          const taskId = runTaskId(run);
          return <AgentRunRow key={run.id} run={run} taskId={taskId} task={taskId ? tasksById.get(taskId) : undefined} loadingTask={Boolean(taskId) && tasks.isPending} />;
        })}
      </ul>
    </div>
  );
}
