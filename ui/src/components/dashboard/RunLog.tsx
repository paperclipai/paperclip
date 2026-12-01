import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { heartbeatsApi } from "@/api/heartbeats";
import { Panel, panelColumnHeaderClassName } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/components/overview/overview-data";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn, formatCents } from "@/lib/utils";
import { currentWeekStart, matchesRunFilter, RUN_FILTERS, runTaskId, summarizeWeekRuns, type RunFilter } from "./run-log-data";

const RUN_LIMIT = 200;
const PAGE_SIZE = 12;
const statusPresentation = {
  succeeded: { label: "success", color: "bg-(--rf-done-bg) text-(--rf-done)" },
  running: { label: "running", color: "bg-(--rf-live-bg) text-(--rf-live)" },
  queued: { label: "queued", color: "bg-(--rf-held-bg) text-(--rf-held)" },
  scheduled_retry: { label: "retry due", color: "bg-(--rf-held-bg) text-(--rf-held)" },
};
const failure = { label: "failure", color: "bg-(--rf-failed-bg) text-(--rf-failed)" };
const numeric = "whitespace-nowrap px-1.5 py-3 text-right font-mono text-xs tabular-nums sm:px-2";

export function useDashboardRunLog(companyId: string) {
  return useQuery({
    queryKey: [...queryKeys.heartbeats(companyId), "dashboard-log", RUN_LIMIT],
    queryFn: () => heartbeatsApi.list(companyId, undefined, RUN_LIMIT),
    refetchInterval: 15_000,
  });
}

export function RunLog({ companyId, runs, issueById, agentNames }: {
  companyId: string;
  runs: ReturnType<typeof useDashboardRunLog>;
  issueById: ReadonlyMap<string, CompactIssue>;
  agentNames: ReadonlyMap<string, string>;
}) {
  const [filter, setFilter] = useState<RunFilter>("All");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const weekStart = currentWeekStart().toISOString();
  const spend = useQuery({
    queryKey: [...queryKeys.costs(companyId, weekStart, undefined), "summary"],
    queryFn: () => costsApi.summary(companyId, weekStart),
    refetchInterval: 60_000,
  });
  const rows = useMemo(() => (runs.data ?? [])
    .filter((run) => matchesRunFilter(run.status, filter))
    .sort((a, b) => new Date(b.startedAt ?? b.createdAt).getTime() - new Date(a.startedAt ?? a.createdAt).getTime()),
  [runs.data, filter]);
  const hasAttempts = rows.some((run) => runTaskId(run) && (run.scheduledRetryAttempt ?? 0) > 0);
  const week = useMemo(() => summarizeWeekRuns(runs.data ?? [], new Date(weekStart), RUN_LIMIT), [runs.data, weekStart]);

  return (
    <Panel title="Runs" className="bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 sm:px-4">
        <span className="text-xs tabular-nums text-muted-foreground">
          {runs.data && `${week.isLowerBound ? "≥" : ""}${week.count} runs · `}
          <span title={spend.isError ? "Weekly spend unavailable" : "Recorded company spend"}>
            {spend.data ? formatCents(spend.data.spendCents) : "—"} this week
          </span>
        </span>
        <div role="group" aria-label="Run status" className="flex max-w-full rounded-lg border border-border bg-muted p-0.5">
          {RUN_FILTERS.map((value) => (
            <Button key={value} type="button" variant="ghost" size="sm" aria-pressed={filter === value}
              className="h-7 rounded-md px-2 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground"
              onClick={() => { setFilter(value); setLimit(PAGE_SIZE); }}>
              {value}
            </Button>
          ))}
        </div>
      </div>
      <QueryView query={runs} action="load run history">
        {() => rows.length === 0 ? (
          <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">No runs match this view.</p>
        ) : (
          <table aria-label="Runs log" className="w-full table-fixed text-left text-sm">
            <thead className={panelColumnHeaderClassName}>
              <tr>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">Task</th>
                {hasAttempts && <th scope="col" className="hidden w-12 px-2 text-right font-medium xl:table-cell">Run</th>}
                <th scope="col" className="w-20 px-1.5 text-right font-medium sm:w-24">Result</th>
                <th scope="col" aria-sort="descending" className="w-18 px-1.5 text-right font-medium text-foreground sm:w-24">Started ↓</th>
                <th scope="col" className="hidden w-20 px-2 text-right font-medium sm:table-cell">Time</th>
                <th scope="col" className="w-16 px-1.5 pr-3 text-right font-medium sm:w-22 sm:pr-4">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.slice(0, limit).map((run) => {
                const taskId = runTaskId(run);
                return <RunRow key={run.id} run={run} issue={taskId ? issueById.get(taskId) : undefined}
                  agentName={agentNames.get(run.agentId)} hasAttempts={hasAttempts} />;
              })}
            </tbody>
          </table>
        )}
      </QueryView>
      {rows.length > limit && (
        <div className="border-t border-border px-3 py-2 sm:px-4">
          <Button variant="ghost" size="sm" onClick={() => setLimit(limit + PAGE_SIZE)}>Show more</Button>
        </div>
      )}
    </Panel>
  );
}

function RunRow({ run, issue, agentName, hasAttempts }: {
  run: HeartbeatRun;
  issue: CompactIssue | undefined;
  agentName: string | undefined;
  hasAttempts: boolean;
}) {
  const failed = matchesRunFilter(run.status, "Failed");
  const presentation = failed ? failure :
    statusPresentation[run.status as keyof typeof statusPresentation];
  const error = failed ? run.error ?? run.errorCode : null;
  const taskKey = run.contextSnapshot?.taskKey;
  const title = run.redacted ? "Private task" : issue?.title
    ?? (typeof taskKey === "string" ? taskKey : agentName ?? "Agent run");
  const duration = run.durationMs ?? (run.startedAt && (run.finishedAt || run.status === "running")
    ? Math.max(0, (run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now()) - new Date(run.startedAt).getTime())
    : null);
  const cost = run.costUsd == null ? null : Number(run.costUsd);
  const started = run.startedAt;

  return (
    <tr className="hover:bg-accent/50">
      <td className="px-3 py-3 sm:px-4">
        {run.redacted ? <span className="text-muted-foreground">{title}</span> : (
          <Link to={`/agents/${run.agentId}/runs/${run.id}`} title={title} className="block truncate font-medium hover:underline">{title}</Link>
        )}
        {error && <div className="truncate text-xs text-(--rf-failed)" title={error}>{error}</div>}
      </td>
      {hasAttempts && <td className={cn(numeric, "hidden text-muted-foreground xl:table-cell")}>
        {runTaskId(run) && (run.scheduledRetryAttempt ?? 0) > 0 ? `#${run.scheduledRetryAttempt! + 1}` : "—"}
      </td>}
      <td className="px-1.5 text-right">
        <StatusBadge status={presentation ? "dashboard-run" : run.status} label={presentation?.label}
          className={cn("px-1.5", presentation?.color)} />
      </td>
      <td className={cn(numeric, "text-muted-foreground")}>
        {started ? <time dateTime={new Date(started).toISOString()}>{timeAgo(started)}</time> : "—"}
      </td>
      <td className={cn(numeric, "hidden sm:table-cell")}>{duration === null ? "—" : formatDuration(duration)}</td>
      <td className={cn(numeric, "pr-3 sm:pr-4")}>{cost !== null && Number.isFinite(cost) ? formatCents(cost * 100) : "—"}</td>
    </tr>
  );
}
