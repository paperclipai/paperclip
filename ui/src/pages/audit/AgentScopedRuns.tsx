import { useMemo } from "react";
import { useQueries, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { isUuidLike, type CompactIssue, type HeartbeatRun } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { QueryErrorState, queryViewKind } from "@/components/QueryView";
import { StatusBadge } from "@/components/StatusBadge";
import { routinePath } from "@/components/routine-page/routine-routes";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { formatRunDuration, getRunSnapshotIssueReference, invocationSourceLabel, runInvocationSource } from "@/lib/heartbeat-runs";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime, issueOriginRoutineId, issueUrl, relativeTime } from "@/lib/utils";

const TASK_BATCH_SIZE = 100;
const ISSUE_DETAIL_PREFIX = ["issues", "detail"] as const;
const linkClass = "text-foreground underline decoration-border underline-offset-4 hover:decoration-current";
const columnsClass = "grid grid-cols-3 gap-3 @2xl:w-72 @2xl:shrink-0";

type AgentRunTask = Pick<CompactIssue, "id" | "companyId" | "title" | "identifier"> &
  Partial<Pick<CompactIssue, "status" | "originKind" | "originId">>;

const EMPTY_SEEDED_TASKS = new Map<string, AgentRunTask>();

function runTaskId(run: HeartbeatRun) {
  if (run.redacted) return null;
  const id = run.issueId ?? getRunSnapshotIssueReference(run);
  return typeof id === "string" && isUuidLike(id) ? id.trim().toLowerCase() : null;
}

function collectCachedRunTasks(
  queryClient: QueryClient,
  companyId: string,
  wantedIds: ReadonlySet<string>,
): Map<string, AgentRunTask> {
  if (!companyId || wantedIds.size === 0) return EMPTY_SEEDED_TASKS;

  const found = new Map<string, AgentRunTask>();
  const needsOrigin = new Set(wantedIds);

  const mergeCandidate = (value: unknown, requireMatchingCompany: boolean) => {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    const rowCompanyId = typeof row.companyId === "string" ? row.companyId : null;
    if (requireMatchingCompany ? rowCompanyId !== companyId : (rowCompanyId !== null && rowCompanyId !== companyId)) {
      return;
    }
    const rawId = row.id;
    if (typeof rawId !== "string") return;
    const id = rawId.trim().toLowerCase();
    if (!wantedIds.has(id)) return;
    const title = typeof row.title === "string" ? row.title : null;
    const existing = found.get(id);
    const mergedTitle = title ?? existing?.title;
    if (mergedTitle === undefined) return;
    const hasOrigin = typeof row.originKind === "string" || row.originId !== undefined;
    found.set(id, {
      id,
      companyId,
      title: mergedTitle,
      identifier: (typeof row.identifier === "string" ? row.identifier : null) ?? existing?.identifier ?? null,
      status: ((typeof row.status === "string" ? row.status : undefined) ?? existing?.status) as CompactIssue["status"] | undefined,
      originKind: ((typeof row.originKind === "string" ? row.originKind : undefined) ?? existing?.originKind) as CompactIssue["originKind"],
      originId: (typeof row.originId === "string" ? row.originId : row.originId === null ? null : undefined) ?? existing?.originId,
    });
    if (hasOrigin) {
      needsOrigin.delete(id);
    }
  };

  for (const id of wantedIds) {
    mergeCandidate(queryClient.getQueryData<unknown>(queryKeys.issues.detail(id)), true);
    if (needsOrigin.has(id)) {
      mergeCandidate(queryClient.getQueryData<unknown>([...queryKeys.issues.detail(id), "core"]), true);
    }
  }
  if (needsOrigin.size === 0) return found;

  for (const [, cached] of queryClient.getQueriesData<unknown>({ queryKey: ISSUE_DETAIL_PREFIX })) {
    mergeCandidate(cached, true);
    if (needsOrigin.size === 0) return found;
  }

  for (const [key, cached] of queryClient.getQueriesData<unknown>({ queryKey: queryKeys.issues.list(companyId) })) {
    if (Array.isArray(key) && key[2] === "agent-run-tasks") continue;
    const collections = Array.isArray(cached)
      ? [cached]
      : Array.isArray((cached as { issues?: unknown } | null)?.issues)
        ? [(cached as { issues: unknown[] }).issues]
        : Array.isArray((cached as { pages?: unknown } | null)?.pages)
          ? (cached as { pages: unknown[] }).pages.flatMap((page) =>
              Array.isArray(page)
                ? [page]
                : Array.isArray((page as { issues?: unknown } | null)?.issues)
                  ? [(page as { issues: unknown[] }).issues]
                  : [],
            )
          : [];
    for (const rows of collections) {
      for (const entry of rows) {
        mergeCandidate(entry, false);
        if (needsOrigin.size === 0) return found;
      }
    }
  }

  return found;
}

function combineTaskBatches(results: UseQueryResult<CompactIssue[]>[]) {
  return {
    pages: results.map(result => result.data),
    pending: results.map(result => result.isPending),
    failures: results.filter(result => result.isError),
  };
}

function TaskBatchError({ failures }: { failures: UseQueryResult<CompactIssue[]>[] }) {
  const { status } = useConnectivity();
  const connectivity = useConnectivityStore();
  const failure = failures.find(result => queryViewKind(result, status) === "error");
  if (!failure) return null;
  const retry = () => {
    if (status !== "online") connectivity.probeNow();
    void Promise.all(failures.map(result => result.refetch()));
  };
  return <QueryErrorState error={failure.error} action="load run tasks" onRetry={retry} retrying={failure.isFetching} size="inline" />;
}

function AgentRunRow({ run, task, taskId, loadingTask }: {
  run: HeartbeatRun;
  task?: AgentRunTask;
  taskId: string | null;
  loadingTask: boolean;
}) {
  const source = runInvocationSource(run);
  const sourceLabel = invocationSourceLabel(source);
  const taskHref = task ? issueUrl(task) : null;
  const routineId = issueOriginRoutineId(task);
  const sourceHref = source === "automation" && routineId ? routinePath(routineId) : source === "assignment" ? taskHref : null;
  const runLabel = `Run ${run.id.slice(0, 8)}`;
  const when = run.startedAt ?? run.createdAt;
  const duration = formatRunDuration(run);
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
          <dd className="font-mono text-xs">{duration ?? "—"}</dd>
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
  const queryClient = useQueryClient();
  const rows = useMemo(() => runs.map(run => ({ run, taskId: runTaskId(run) })), [runs]);
  const batches = useMemo(() => {
    const ids = [...new Set(rows.flatMap(({ taskId }) => taskId ?? []))].sort();
    const batches: string[][] = [];
    for (let offset = 0; offset < ids.length; offset += TASK_BATCH_SIZE) {
      batches.push(ids.slice(offset, offset + TASK_BATCH_SIZE));
    }
    return batches;
  }, [rows]);
  const tasks = useQueries({
    queries: batches.map(ids => ({
      queryKey: [...queryKeys.issues.list(companyId), "agent-run-tasks", ids],
      staleTime: 30_000,
      queryFn: ({ signal }: { signal: AbortSignal }) => issuesApi.listCompact(companyId, {
        ids, projection: "index", limit: ids.length, includeRoutineExecutions: true,
      }, { signal }),
    })),
    combine: combineTaskBatches,
  });
  const tasksById = useMemo(() => new Map(
    tasks.pages.flatMap(page => page?.filter(task => task.companyId === companyId).map(task => [task.id, task] as const) ?? []),
  ), [tasks.pages, companyId]);
  const pendingBatchMask = tasks.pending.map(pending => (pending ? "1" : "0")).join("");
  const pendingTaskIds = useMemo(() => new Set(
    batches.flatMap((ids, index) => pendingBatchMask[index] === "1" ? ids : []),
  ), [batches, pendingBatchMask]);
  const seededTasksById = useMemo(
    () => collectCachedRunTasks(queryClient, companyId, pendingTaskIds),
    [queryClient, companyId, pendingTaskIds],
  );

  return (
    <div className="@container">
      {tasks.failures.length > 0 && <TaskBatchError failures={tasks.failures} />}
      <div aria-hidden className="hidden items-center justify-between border-b border-border px-3 pb-2 text-xs font-medium text-muted-foreground @2xl:flex">
        <span>Task / run</span>
        <div className={columnsClass}>
          <span>Runtime</span>
          <span>When</span>
          <span className="text-right">Source</span>
        </div>
      </div>
      <ul className="divide-y divide-border border-b border-border" aria-label="Recent runs">
        {rows.map(({ run, taskId }) => {
          const isPending = taskId !== null && pendingTaskIds.has(taskId);
          const task = taskId
            ? (tasksById.get(taskId) ?? (isPending ? seededTasksById.get(taskId) : undefined))
            : undefined;
          return (
            <AgentRunRow
              key={run.id}
              run={run}
              taskId={taskId}
              task={task}
              loadingTask={isPending}
            />
          );
        })}
      </ul>
    </div>
  );
}
