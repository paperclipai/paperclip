import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun } from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { Button } from "@/components/ui/button";
import { useRetryNowMutation } from "@/hooks/useRetryNowMutation";
import { formatMonitorOffset } from "@/lib/issue-monitor";
import { matchesRunFilter } from "./run-log-data";
import { Panel } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import { useAttentionViewFeed } from "@/hooks/useAttentionViews";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { attentionDetailLine, attentionKind, attentionTaskRef, sourceMeta } from "@/lib/attention";
import { coordinatorCardTitle } from "@/lib/coordinator-attention";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn, formatCents } from "@/lib/utils";
import { needsYouItems, runLatestLine, workingRuns } from "@/pages/Dashboard";

const LIVE_INTERVAL = 5_000;
const WORKING_LIMIT = 8;
const ATTENTION_LIMIT = 5;

export function useDashboardLiveRuns(companyId: string) {
  const queryKey = [...queryKeys.liveRuns(companyId), "home", { distinctTasks: true }] as const;
  const shared = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs:home",
    queryKey,
    refetchInterval: LIVE_INTERVAL,
  });
  const query = useQuery({
    queryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId, { distinctTasks: true }),
    refetchInterval: shared.refetchInterval,
  });
  usePublishSharedQueryData(shared, query.data, query.dataUpdatedAt);
  return query;
}

type LiveRunsQuery = ReturnType<typeof useDashboardLiveRuns>;

export function LiveIndicator({ query }: { query: LiveRunsQuery }) {
  const updatedAt = query.dataUpdatedAt;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!updatedAt) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [updatedAt]);

  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1_000));
  const live = updatedAt > 0 && !query.isError && seconds < 15;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", live ? "bg-(--rf-live)" : "bg-muted-foreground")} />
      {live ? "Live" : query.isError || updatedAt ? "Updates delayed" : "Connecting"}
      {updatedAt > 0 && <span>· updated {seconds}s ago</span>}
    </span>
  );
}

export function NowPanel({ liveRuns, issueById, history }: {
  liveRuns: LiveRunsQuery;
  issueById: ReadonlyMap<string, CompactIssue>;
  history: HeartbeatRun[] | undefined;
}) {
  const runById = useMemo(() => new Map(history?.map((run) => [run.id, run])), [history]);
  const scheduled = useMemo(() => (history ?? []).filter((run) =>
    run.status === "scheduled_retry" && run.issueId && run.scheduledRetryAt && run.retryOfRunId,
  ).slice(0, WORKING_LIMIT), [history]);
  const working = useMemo(() => workingRuns(liveRuns.data ?? []), [liveRuns.data]);
  const shown = useMemo(() => working.slice(0, WORKING_LIMIT), [working]);
  const issueIds = useMemo(
    () => [...new Set(shown.flatMap((run) => run.issueId ? [run.issueId] : []))],
    [shown],
  );
  const costs = useQueries({
    queries: issueIds.map((id) => ({
      queryKey: queryKeys.issues.costSummary(id),
      queryFn: () => issuesApi.getCostSummary(id),
      staleTime: 15_000,
      refetchInterval: 15_000,
    })),
  });
  const costsById = new Map(issueIds.map((id, index) => [id, costs[index]?.data]));

  return (
    <Panel title="Now" className="bg-card" right={working.length > WORKING_LIMIT && (
      <Link to="/dashboard/live" className="text-xs text-muted-foreground hover:underline">All {working.length} runs</Link>
    )}>
      <div className="border-t border-border">
        <QueryView query={liveRuns} action="load live runs">
          {() => shown.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Nothing running. Agents pick up the next task on their next heartbeat.</p>
          ) : (
            <ul className="divide-y divide-border">
              {shown.map((run) => {
                const issue = run.issueId ? issueById.get(run.issueId) : undefined;
                const spend = run.issueId ? costsById.get(run.issueId)?.costCents : undefined;
                const running = run.status === "running";
                const latest = runLatestLine(run);

                return (
                  <li key={run.id}>
                    <Link to={issue ? `/issues/${issue.identifier ?? issue.id}` : `/agents/${run.agentId}/runs/${run.id}`}
                      className="flex items-start gap-2.5 px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50"
                    >
                      <span aria-hidden="true" className={cn("mt-1.5 size-2 shrink-0 rounded-full", running ? "hb-pulse bg-(--rf-live)" : "bg-(--rf-held)")} />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="break-words font-medium">{issue?.title ?? run.triggerDetail ?? "Agent run"}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {run.agentName} · {running && run.startedAt ? `started ${timeAgo(run.startedAt)}` : `${running ? "running since" : "queued"} ${timeAgo(run.createdAt)}`}
                          {spend !== undefined && ` · ${formatCents(spend)} so far`}
                        </span>
                        {latest && <span className="line-clamp-2 break-words text-xs text-muted-foreground" title={latest}>Latest: {latest}</span>}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryView>
      </div>
      {scheduled.length > 0 && (
        <ul className="divide-y divide-border border-t border-border">
          {scheduled.map((run) => (
            <ScheduledRetry key={run.id} run={run} issue={issueById.get(run.issueId!)} previous={runById.get(run.retryOfRunId!)} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ScheduledRetry({ run, issue, previous }: { run: HeartbeatRun; issue: CompactIssue | undefined; previous: HeartbeatRun | undefined }) {
  const issueDetail = useQuery({
    queryKey: queryKeys.issues.detail(run.issueId!),
    queryFn: ({ signal }) => issuesApi.get(run.issueId!, { signal }),
    refetchInterval: 15_000,
  });
  const queryClient = useQueryClient();
  const retry = useRetryNowMutation(run.issueId);
  const schedule = issueDetail.data?.scheduledRetry;
  const canRetry = schedule?.status === "scheduled_retry" && schedule.runId === run.id;
  const promoted = retry.data?.outcome === "promoted" || retry.data?.outcome === "already_promoted";
  const title = issue?.title ?? issueDetail.data?.title ?? "Scheduled task";
  const reason = previous && matchesRunFilter(previous.status, "Failed") ? previous.error ?? previous.errorCode : null;
  const failureReason = reason ?? (canRetry ? schedule.error ?? schedule.errorCode : null);
  const due = run.scheduledRetryAt!;
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
      <div className="min-w-0 flex-1">
        <Link to={`/issues/${issue?.identifier ?? run.issueId}`} className="block break-words text-sm font-medium hover:underline">{title}</Link>
        <p className="text-xs text-muted-foreground">
          Retry{(run.scheduledRetryAttempt ?? 0) > 0 ? ` #${run.scheduledRetryAttempt! + 1}` : ""} due{" "}
          <time dateTime={new Date(due).toISOString()} title={new Date(due).toLocaleString()}>{formatMonitorOffset(due)}</time>
        </p>
        {failureReason && <p className="break-words text-xs text-(--rf-failed)">{failureReason}</p>}
      </div>
      {canRetry && (
        <Button type="button" variant="outline" size="sm" disabled={retry.isPending || promoted}
          onClick={() => retry.mutate(undefined, { onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId) });
            void queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(run.companyId) });
          } })}>
          {retry.isPending ? "Retrying…" : promoted ? "Promoted" : "Retry now"}
        </Button>
      )}
    </li>
  );
}

export function NeedsYouPanel({ companyId }: { companyId: string }) {
  const attentionFeed = useAttentionViewFeed(companyId, "mine");
  const needsYou = useMemo(() => needsYouItems(attentionFeed.data?.items), [attentionFeed.data?.items]);
  const attentionCount = attentionFeed.data?.deskBadgeCount ?? needsYou.length;
  return (
    <Panel title="Needs you" right={attentionCount > 0 && (
      <Link to="/inbox" className="text-xs text-muted-foreground hover:underline">
        {attentionCount > ATTENTION_LIMIT ? `All ${attentionCount}` : "Open inbox"}
      </Link>
    )}>
      <div className="border-t border-border">
        <QueryView query={attentionFeed} action="load items that need you">
          {() => needsYou.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Nothing needs you.</p>
          ) : (
            <ul className="divide-y divide-border">
              {needsYou.slice(0, ATTENTION_LIMIT).map((item) => {
                const failed = attentionKind(item) === "blocking";
                const task = attentionTaskRef(item);
                const detail = attentionDetailLine(item) ?? item.whyNow;

                return (
                  <li key={item.id}>
                    <Link to={item.subject.href ?? task?.href ?? "/inbox"}
                      className="flex flex-col gap-0.5 px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50"
                    >
                      <span className="flex items-start justify-between gap-3">
                        <span className={cn("min-w-0 break-words font-medium", failed && "text-(--rf-failed)")}>{coordinatorCardTitle(item)}</span>
                        <span className={cn(
                          "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
                          failed ? "bg-(--rf-failed-bg) text-(--rf-failed)" : "bg-(--rf-held-bg) text-(--rf-held)",
                        )}>{failed ? "Failed" : "Needs you"}</span>
                      </span>
                      <span className="text-xs text-muted-foreground">{[task?.identifier, sourceMeta(item.sourceKind).label].filter(Boolean).join(" · ")}</span>
                      {detail && <span className={cn("line-clamp-2 break-words text-xs", failed ? "text-(--rf-failed)" : "text-muted-foreground")} title={detail}>{detail}</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryView>
      </div>
    </Panel>
  );
}
