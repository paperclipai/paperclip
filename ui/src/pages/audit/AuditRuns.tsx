import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  HEARTBEAT_RUN_LIST_MAX_LIMIT,
  type HeartbeatRun,
  type RoutineRunSummary,
} from "@paperclipai/shared";
import { Activity, CircleDotDashed } from "lucide-react";
import { agentsApi } from "@/api/agents";
import { heartbeatsApi } from "@/api/heartbeats";
import { routinesApi } from "@/api/routines";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView, type QueryViewState } from "@/components/QueryView";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { formatRunDuration, invocationSourceLabel, readableSource, runInvocationSource } from "@/lib/heartbeat-runs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { issueUrl, relativeTime } from "@/lib/utils";
import { AgentScopedRuns } from "./AgentScopedRuns";

const ALL = "__all";
const RUN_PAGE_SIZE = 50;
const ROUTINE_RUN_MAX_LIMIT = 200;
const RUNS_STALE_TIME_MS = 30_000;

function runSummary(run: HeartbeatRun) {
  const result = run.resultJson as { summary?: unknown; result?: unknown } | null;
  const value = result?.summary ?? result?.result ?? run.error;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function routineRunTitle(run: RoutineRunSummary) {
  return run.linkedIssue?.title ?? run.trigger?.label ?? "Routine run";
}

function RoutineScopedRuns({
  runs,
  view,
  canLoadMore,
  loadingMore,
  onLoadMore,
}: {
  runs: RoutineRunSummary[];
  view: QueryViewState<RoutineRunSummary[]>;
  canLoadMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  // A loaded list stays on screen through a failed refetch; an outage before
  // the first load reads as loading, and only a real failure shows copy.
  if (view.kind === "loading" || view.kind === "reconnecting") {
    return (
      <div className="border-y border-border py-14 text-center text-sm text-muted-foreground">
        Loading routine runs…
      </div>
    );
  }

  if (view.kind === "error") {
    return (
      <QueryErrorState
        error={view.error}
        action="load routine runs"
        onRetry={view.retry}
        retrying={view.isFetching}
      />
    );
  }

  if (runs.length === 0) {
    return <EmptyState icon={Activity} message="No routine runs yet." />;
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Routine runs</h2>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Executions created by this routine, newest first.
        </p>
      </div>
      <ul className="divide-y divide-border border-y border-border" aria-label="Routine runs">
        {runs.map((run) => {
          const content = (
            <>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{routineRunTitle(run)}</span>
                  <StatusBadge status={run.status} />
                </div>
                <p className="mt-1 truncate text-sm text-muted-foreground">
                  {run.trigger?.label ?? readableSource(run.source)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground sm:justify-end">
                <span className="capitalize">{readableSource(run.source)}</span>
                <time dateTime={new Date(run.triggeredAt).toISOString()}>
                  {relativeTime(run.triggeredAt)}
                </time>
              </div>
            </>
          );
          const rowClassName = "flex flex-col gap-2 px-1 py-3 text-inherit no-underline transition-colors hover:bg-muted/50 sm:flex-row sm:items-start sm:justify-between sm:px-3";
          return (
            <li key={run.id}>
              {run.linkedIssue ? (
                <Link to={issueUrl(run.linkedIssue)} className={rowClassName}>
                  {content}
                </Link>
              ) : (
                <div className={rowClassName}>{content}</div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Showing {runs.length} most recent routine {runs.length === 1 ? "run" : "runs"}.
        </p>
        {canLoadMore ? (
          <Button variant="outline" size="sm" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? "Loading more…" : "Load more"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function AuditRuns({
  companyId,
  routineId,
  lockedAgentId,
  hideHeader = false,
}: {
  companyId: string;
  routineId?: string;
  /** Pin the list to one agent and hide the agent filter (the agent page's Runs). */
  lockedAgentId?: string;
  hideHeader?: boolean;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [routineLimitState, setRoutineLimitState] = useState<{
    routineId: string | undefined;
    limit: number;
  }>({
    routineId,
    limit: RUN_PAGE_SIZE,
  });
  const routineLimit =
    routineLimitState.routineId === routineId ? routineLimitState.limit : RUN_PAGE_SIZE;

  const agentId = lockedAgentId ?? searchParams.get("agentId") ?? ALL;
  const status = searchParams.get("runStatus") ?? ALL;
  const runScopeKey = `${companyId}:${agentId}`;
  const [olderRunsScope, setOlderRunsScope] = useState<string | null>(null);
  const olderRunsEnabled = !routineId && olderRunsScope === runScopeKey;
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: ({ signal }) => agentsApi.list(companyId, { signal }),
    staleTime: RUNS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: !routineId && !lockedAgentId,
  });
  // Keep the first page live on a single 50-row 15s poll so expanded history
  // stays fresh without refetching every older page on each interval.
  const latestRuns = useQuery({
    queryKey: queryKeys.audit.runs(companyId, agentId === ALL ? null : agentId),
    queryFn: ({ signal }) =>
      heartbeatsApi.list(companyId, agentId === ALL ? undefined : agentId, RUN_PAGE_SIZE, {
        summary: true,
        signal,
      }),
    staleTime: RUNS_STALE_TIME_MS,
    refetchInterval: 15_000,
    refetchOnWindowFocus: false,
    enabled: !routineId,
  });
  const olderRuns = useInfiniteQuery({
    queryKey: [...queryKeys.audit.runs(companyId, agentId === ALL ? null : agentId), "older"],
    initialPageParam: RUN_PAGE_SIZE,
    queryFn: ({ pageParam, signal }) =>
      heartbeatsApi.list(companyId, agentId === ALL ? undefined : agentId, RUN_PAGE_SIZE, {
        summary: true,
        offset: pageParam,
        signal,
      }),
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length < RUN_PAGE_SIZE) return undefined;
      const nextOffset = (allPages.length + 1) * RUN_PAGE_SIZE;
      return nextOffset < HEARTBEAT_RUN_LIST_MAX_LIMIT ? nextOffset : undefined;
    },
    staleTime: RUNS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: olderRunsEnabled,
  });
  const routineRuns = useQuery({
    queryKey: [...queryKeys.routines.runs(routineId ?? ""), "audit", routineLimit],
    queryFn: ({ signal }) => routinesApi.listRuns(routineId!, routineLimit, { signal }),
    enabled: Boolean(routineId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[2] === (routineId ?? "") ? previousData : undefined,
    staleTime: RUNS_STALE_TIME_MS,
    refetchInterval: 15_000,
    refetchOnWindowFocus: false,
  });
  const runsView = useQueryView(latestRuns);
  const routineRunsView = useQueryView(routineRuns);
  const loadedRuns = useMemo(() => {
    const firstPage = latestRuns.data ?? [];
    const olderPages = olderRunsEnabled ? (olderRuns.data?.pages ?? []) : [];
    if (olderPages.length === 0) return firstPage;
    const seen = new Set<string>();
    const merged: HeartbeatRun[] = [];
    for (const run of firstPage) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      merged.push(run);
    }
    for (const page of olderPages) {
      for (const run of page) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        merged.push(run);
      }
    }
    return merged;
  }, [latestRuns.data, olderRunsEnabled, olderRuns.data?.pages]);
  const loadingMoreRuns =
    olderRunsEnabled && (olderRuns.isPending || olderRuns.isFetchingNextPage);
  const hasMoreRuns = olderRunsEnabled
    ? olderRuns.isPending || Boolean(olderRuns.hasNextPage)
    : (latestRuns.data?.length ?? 0) >= RUN_PAGE_SIZE;
  const loadMoreRuns = () => {
    if (!olderRunsEnabled) {
      setOlderRunsScope(runScopeKey);
      return;
    }
    void olderRuns.fetchNextPage();
  };
  const agentById = useMemo(
    () => new Map((agents.data ?? []).map((agent) => [agent.id, agent])),
    [agents.data],
  );
  const statuses = useMemo(
    () => Array.from(new Set(loadedRuns.map((run) => run.status))).sort(),
    [loadedRuns],
  );
  const visibleRuns = useMemo(
    () => loadedRuns.filter((run) => status === ALL || run.status === status),
    [loadedRuns, status],
  );

  const updateFilter = (key: "agentId" | "runStatus", value: string) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value === ALL) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  };

  const clearFilters = () => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("agentId");
        next.delete("runStatus");
        return next;
      },
      { replace: true },
    );
  };

  if (routineId) {
    const routineRunItems = routineRuns.data ?? [];
    return (
      <RoutineScopedRuns
        runs={routineRunItems}
        view={routineRunsView}
        canLoadMore={routineRunItems.length >= routineLimit && routineLimit < ROUTINE_RUN_MAX_LIMIT}
        loadingMore={routineRuns.isFetching && routineRuns.isPlaceholderData}
        onLoadMore={() =>
          setRoutineLimitState((current) => ({
            routineId,
            limit: Math.min(
              ROUTINE_RUN_MAX_LIMIT,
              (current.routineId === routineId ? current.limit : RUN_PAGE_SIZE) + RUN_PAGE_SIZE,
            ),
          }))
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      {hideHeader ? null : (
        <div>
          <h2 className="text-lg font-semibold text-foreground">Runs</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Recent agent executions across the organization. Open a run to inspect its transcript,
            output, and task context.
          </p>
        </div>
      )}

      <div data-canonical-toolbar="audit-runs" role="toolbar" aria-label="Audit filters" className="flex flex-wrap items-end gap-3 border-y border-border py-3">
        {lockedAgentId ? null : <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
          <span>Agent</span>
          <Select value={agentId} onValueChange={(value) => updateFilter("agentId", value)}>
            <SelectTrigger className="w-48">
              <SelectValue placeholder="All agents" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All agents</SelectItem>
              {(agents.data ?? []).map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>}
        <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
          <span>Status</span>
          <Select value={status} onValueChange={(value) => updateFilter("runStatus", value)}>
            <SelectTrigger className="w-40">
              <SelectValue placeholder="All statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All statuses</SelectItem>
              {statuses.map((value) => (
                <SelectItem key={value} value={value}>
                  {readableSource(value)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {(!lockedAgentId && agentId !== ALL) || status !== ALL ? (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            Clear filters
          </Button>
        ) : null}
      </div>

      {runsView.kind === "loading" || runsView.kind === "reconnecting" ? (
        <div className="border-y border-border py-14 text-center text-sm text-muted-foreground">
          Loading runs…
        </div>
      ) : runsView.kind === "error" ? (
        <QueryErrorState
          error={runsView.error}
          action="load runs"
          onRetry={runsView.retry}
          retrying={runsView.isFetching}
        />
      ) : visibleRuns.length === 0 ? (
        <EmptyState
          icon={agentId !== ALL || status !== ALL ? CircleDotDashed : Activity}
          message={agentId !== ALL || status !== ALL ? "No runs match these filters." : "No runs yet."}
        />
      ) : lockedAgentId ? (
        <AgentScopedRuns companyId={companyId} runs={visibleRuns} />
      ) : (
        <ul className="divide-y divide-border border-y border-border" aria-label="Recent runs">
          {visibleRuns.map((run) => {
            const agent = agentById.get(run.agentId);
            const summary = runSummary(run);
            const sourceLabel = invocationSourceLabel(runInvocationSource(run));
            const duration = formatRunDuration(run);
            return (
              <li key={run.id}>
                <Link
                  to={`/agents/${run.agentId}/runs/${run.id}`}
                  className="flex flex-col gap-2 px-1 py-3 text-inherit no-underline transition-colors hover:bg-muted/50 sm:flex-row sm:items-start sm:justify-between sm:px-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">
                        {agent?.name ?? "Unknown agent"}
                      </span>
                      <span className="font-mono text-(length:--text-micro) text-muted-foreground">
                        {run.id.slice(0, 8)}
                      </span>
                      <StatusBadge status={run.status} />
                    </div>
                    <p className="mt-1 truncate text-sm text-muted-foreground">
                      {summary ?? `${sourceLabel} run`}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground sm:justify-end">
                    <span>{sourceLabel}</span>
                    {duration ? <span>{duration}</span> : null}
                    <time dateTime={new Date(run.createdAt).toISOString()}>
                      {relativeTime(run.createdAt)}
                    </time>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {runsView.kind === "ready" || runsView.kind === "stale" ? (
        loadedRuns.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              Showing {loadedRuns.length} most recent {loadedRuns.length === 1 ? "run" : "runs"}.
            </p>
            {hasMoreRuns ? (
              <Button
                variant="outline"
                size="sm"
                onClick={loadMoreRuns}
                disabled={loadingMoreRuns}
              >
                {loadingMoreRuns ? "Loading more…" : "Load more"}
              </Button>
            ) : null}
          </div>
        ) : null
      ) : null}
    </div>
  );
}
