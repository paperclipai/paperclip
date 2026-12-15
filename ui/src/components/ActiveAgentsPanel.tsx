import { AgentIdentity } from "@/components/AgentIdentity";
import { memo, useMemo } from "react";
import { Link } from "@/lib/router";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type Issue, type IssueSummary } from "@paperclipai/shared";
import { heartbeatsApi, type LiveRunForIssue } from "../api/heartbeats";
import type { TranscriptEntry } from "../adapters";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { cn, relativeTime } from "../lib/utils";
import { Clock3 } from "lucide-react";
import { StatusGlyph } from "./StatusGlyph";
import { RunChatSurface } from "./RunChatSurface";
import { useLiveRunTranscripts } from "./transcript/useLiveRunTranscripts";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";

const MIN_DASHBOARD_RUNS = 4;
const DASHBOARD_RUN_CARD_LIMIT = 4;
const DASHBOARD_LOG_POLL_INTERVAL_MS = 15_000;
const DASHBOARD_LOG_READ_LIMIT_BYTES = 64_000;
const DASHBOARD_MAX_CHUNKS_PER_RUN = 40;
const EMPTY_TRANSCRIPT: TranscriptEntry[] = [];
const EMPTY_RUNS: LiveRunForIssue[] = [];

type RunCardIssue = Pick<Issue, "id" | "identifier" | "title" | "status" | "externalConversationState">;

const runStatusLabels: Record<string, string> = {
  running: "Running",
  queued: "Queued",
  succeeded: "Succeeded",
  failed: "Failed",
  timed_out: "Timed out",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

function isRunCardIssueCandidate(value: unknown): value is Partial<RunCardIssue> & { id: string; title: string } {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && typeof row.title === "string";
}

function collectCachedIssuesById(
  queryClient: QueryClient,
  companyId: string,
  issueIds: readonly string[],
): Map<string, RunCardIssue> {
  const wanted = new Set(issueIds);
  const found = new Map<string, RunCardIssue>();
  if (!companyId || wanted.size === 0) return found;

  const mergeRow = (row: Partial<RunCardIssue> & { id: string; title: string }) => {
    if (!wanted.has(row.id)) return;
    const existing = found.get(row.id);
    found.set(row.id, {
      id: row.id,
      identifier: row.identifier ?? existing?.identifier ?? null,
      title: row.title,
      status: (row.status ?? existing?.status ?? "backlog") as Issue["status"],
      externalConversationState:
        row.externalConversationState !== undefined
          ? row.externalConversationState
          : existing?.externalConversationState,
    });
  };

  for (const id of wanted) {
    const detail = queryClient.getQueryData<unknown>(queryKeys.issues.detail(id));
    if (isRunCardIssueCandidate(detail)) mergeRow(detail);
  }

  for (const [, cached] of queryClient.getQueriesData<unknown>({ queryKey: queryKeys.issues.summaries(companyId) })) {
    if (!Array.isArray(cached)) continue;
    for (const entry of cached) {
      if (isRunCardIssueCandidate(entry)) mergeRow(entry);
    }
  }

  for (const [, cached] of queryClient.getQueriesData<unknown>({ queryKey: queryKeys.issues.list(companyId) })) {
    const rows = Array.isArray(cached)
      ? cached
      : Array.isArray((cached as { issues?: unknown } | null)?.issues)
        ? ((cached as { issues: unknown[] }).issues)
        : null;
    if (!rows) continue;
    for (const entry of rows) {
      if (isRunCardIssueCandidate(entry)) mergeRow(entry);
    }
  }

  return found;
}

async function fetchIssueSummariesInChunks(
  companyId: string,
  sortedIds: readonly string[],
  signal?: AbortSignal,
): Promise<IssueSummary[]> {
  if (sortedIds.length === 0) return [];
  if (sortedIds.length <= ISSUE_SUMMARIES_MAX_IDS) {
    return issuesApi.summaries(companyId, sortedIds, { signal });
  }
  const chunks: string[][] = [];
  for (let index = 0; index < sortedIds.length; index += ISSUE_SUMMARIES_MAX_IDS) {
    chunks.push(sortedIds.slice(index, index + ISSUE_SUMMARIES_MAX_IDS));
  }
  const pages = await Promise.all(
    chunks.map((chunk) => issuesApi.summaries(companyId, chunk, { signal })),
  );
  return pages.flat();
}

interface ActiveAgentsQueryConfig {
  companyId: string;
  minRunCount?: number;
  fetchLimit?: number;
  cardLimit?: number;
  queryScope?: string;
  dedupeLinkedTasks?: boolean;
  enabled?: boolean;
}

function useActiveAgentsPanelData({
  companyId,
  minRunCount = MIN_DASHBOARD_RUNS,
  fetchLimit,
  cardLimit = DASHBOARD_RUN_CARD_LIMIT,
  queryScope = "dashboard",
  dedupeLinkedTasks = false,
  enabled = true,
}: ActiveAgentsQueryConfig) {
  const queryClient = useQueryClient();
  const effectiveFetchLimit = fetchLimit;
  const active = Boolean(enabled && companyId);
  const liveRunsQueryKey = [
    ...queryKeys.liveRuns(companyId),
    queryScope,
    { minRunCount, fetchLimit: effectiveFetchLimit, dedupeLinkedTasks },
  ] as const;
  const sharedLiveRuns = useSharedPollingQuery({
    companyId: active ? companyId : null,
    resourceKey: `live-runs:${queryScope}:${minRunCount}:${effectiveFetchLimit ?? "default"}:${dedupeLinkedTasks}`,
    queryKey: liveRunsQueryKey,
    enabled: active,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () =>
      heartbeatsApi.liveRunsForCompany(companyId, {
        minCount: minRunCount,
        limit: effectiveFetchLimit,
        distinctTasks: dedupeLinkedTasks,
      }),
    enabled: active && sharedLiveRuns.enabled,
    staleTime: 5_000,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);

  const runs = liveRuns ?? EMPTY_RUNS;
  const cardRuns = useMemo(() => {
    if (!dedupeLinkedTasks) return runs;

    // The endpoint orders active runs first, then recent completed runs. Keep
    // the first run for each task so an active attempt wins over its history.
    const seenIssueIds = new Set<string>();
    return runs.filter((run) => {
      if (!run.issueId) return true;
      if (seenIssueIds.has(run.issueId)) return false;
      seenIssueIds.add(run.issueId);
      return true;
    });
  }, [dedupeLinkedTasks, runs]);
  const visibleRuns = useMemo(() => cardRuns.slice(0, cardLimit), [cardLimit, cardRuns]);
  const hiddenRunCount = Math.max(0, cardRuns.length - visibleRuns.length);
  const sortedVisibleIssueIds = useMemo(
    () =>
      [
        ...new Set(
          visibleRuns.map((run) => run.issueId).filter((issueId): issueId is string => Boolean(issueId)),
        ),
      ].sort(),
    [visibleRuns],
  );

  // Observe auth.session passively so standalone tests/stories without an auth
  // provider still run while authenticated views scope cache keys by userId.
  const { data: session } = useQuery<{ user?: { id?: string | null } } | null>({
    queryKey: queryKeys.auth.session,
    queryFn: async () => null,
    enabled: false,
  });
  const sessionState = queryClient.getQueryState(queryKeys.auth.session);
  const sessionInitialFetchInFlight =
    sessionState?.status === "pending" && sessionState.fetchStatus === "fetching";
  const accountUserId = session?.user?.id ?? null;

  const issueSummariesQuery = useQuery({
    queryKey: queryKeys.issues.summaryBatch(companyId, accountUserId, sortedVisibleIssueIds),
    queryFn: ({ signal }) => fetchIssueSummariesInChunks(companyId, sortedVisibleIssueIds, signal),
    enabled: active && !sessionInitialFetchInFlight && sortedVisibleIssueIds.length > 0,
    staleTime: 30_000,
  });

  const issueById = useMemo(() => {
    const map = collectCachedIssuesById(queryClient, companyId, sortedVisibleIssueIds);
    for (const summary of issueSummariesQuery.data ?? []) {
      map.set(summary.id, summary);
    }
    return map;
  }, [companyId, issueSummariesQuery.data, queryClient, sortedVisibleIssueIds]);

  return {
    runs,
    visibleRuns,
    hiddenRunCount,
    issueById,
    issueSummariesError: issueSummariesQuery.isError,
  };
}

/**
 * Starts the Dashboard's live-runs and batched task-summaries reads in Wave 1
 * alongside `dashboardApi.summary` instead of waiting behind the page skeleton.
 */
export function useWarmDashboardActiveAgents(companyId: string | null | undefined): void {
  useActiveAgentsPanelData({
    companyId: companyId ?? "__none__",
    dedupeLinkedTasks: true,
    enabled: Boolean(companyId),
  });
}

interface ActiveAgentsPanelProps {
  companyId: string;
  title?: string;
  minRunCount?: number;
  fetchLimit?: number;
  cardLimit?: number;
  gridClassName?: string;
  cardClassName?: string;
  emptyMessage?: string;
  queryScope?: string;
  showMoreLink?: boolean;
  showTranscripts?: boolean;
  dedupeLinkedTasks?: boolean;
}

export function ActiveAgentsPanel({
  companyId,
  title = "Agents",
  minRunCount = MIN_DASHBOARD_RUNS,
  fetchLimit,
  cardLimit = DASHBOARD_RUN_CARD_LIMIT,
  gridClassName,
  cardClassName,
  emptyMessage = "No recent agent runs.",
  queryScope = "dashboard",
  showMoreLink = true,
  showTranscripts = false,
  dedupeLinkedTasks = false,
}: ActiveAgentsPanelProps) {
  const { runs, visibleRuns, hiddenRunCount, issueById, issueSummariesError } =
    useActiveAgentsPanelData({
      companyId,
      minRunCount,
      fetchLimit,
      cardLimit,
      queryScope,
      dedupeLinkedTasks,
    });

  const { transcriptByRun, hasOutputForRun } = useLiveRunTranscripts({
    runs: showTranscripts ? visibleRuns : EMPTY_RUNS,
    companyId,
    maxChunksPerRun: DASHBOARD_MAX_CHUNKS_PER_RUN,
    logPollIntervalMs: DASHBOARD_LOG_POLL_INTERVAL_MS,
    logReadLimitBytes: DASHBOARD_LOG_READ_LIMIT_BYTES,
    enabled: showTranscripts,
  });

  return (
    <div>
      <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {runs.length === 0 ? (
        <div className="rounded-xl border border-border p-4">
          <p className="text-sm text-muted-foreground">{emptyMessage}</p>
        </div>
      ) : (
        <div className={cn("grid grid-cols-1 items-start gap-2 sm:grid-cols-2 sm:gap-4 xl:grid-cols-4", gridClassName)}>
          {visibleRuns.map((run) => {
            const issue = run.issueId ? issueById.get(run.issueId) : undefined;
            return (
              <AgentRunCard
                key={run.id}
                companyId={companyId}
                run={run}
                issue={issue}
                transcript={transcriptByRun.get(run.id) ?? EMPTY_TRANSCRIPT}
                hasOutput={hasOutputForRun(run.id)}
                showTranscript={showTranscripts}
                issueLoadFailed={Boolean(run.issueId && !issue && issueSummariesError)}
                className={cardClassName}
              />
            );
          })}
        </div>
      )}
      {showMoreLink && runs.length > 0 && (
        <div className="mt-3 flex justify-end text-xs text-muted-foreground">
          <Link to="/dashboard/live" className="hover:text-foreground hover:underline">
            {hiddenRunCount > 0
              ? `${hiddenRunCount} more active/recent run${hiddenRunCount === 1 ? "" : "s"}`
              : "View all runs"}
          </Link>
        </div>
      )}
    </div>
  );
}

export const AgentRunCard = memo(function AgentRunCard({
  companyId,
  run,
  issue,
  transcript = EMPTY_TRANSCRIPT,
  hasOutput = false,
  showTranscript = false,
  issueLoadFailed = false,
  className,
}: {
  companyId: string;
  run: LiveRunForIssue;
  issue?: Pick<Issue, "identifier" | "title" | "status" | "externalConversationState">;
  transcript?: TranscriptEntry[];
  hasOutput?: boolean;
  showTranscript?: boolean;
  issueLoadFailed?: boolean;
  className?: string;
}) {
  const statusLabel = runStatusLabels[run.status] ?? run.status.replace(/[_-]/g, " ");
  const runUrl = `/agents/${run.agentId}/runs/${run.id}`;
  const timestamp = run.finishedAt
    ? `Finished ${relativeTime(run.finishedAt)}`
    : run.startedAt ? `Started ${relativeTime(run.startedAt)}` : `Queued ${relativeTime(run.createdAt)}`;
  const taskStatus = issue?.status === "in_review" && issue.externalConversationState === "waiting" ? "idle" : issue?.status ?? "backlog";
  const taskTitle = issue?.title ?? (issueLoadFailed ? "Task unavailable" : "Loading task…");

  return (
    <div className={cn(
      "dashboard-agent-card flex min-w-0 flex-col overflow-hidden rounded-xl border",
      showTranscript && "h-(--sz-320px)",
      run.status === "running"
        ? "border-(--dashboard-run-border) bg-(--dashboard-run-background) shadow-(--shadow-extract-1)"
        : "border-border bg-background/70",
      className,
    )} data-run-status={run.status}>
      <div className={cn("flex shrink-0 flex-col gap-3 p-3", showTranscript && "border-b border-border/60")}>
        <Link
          to={runUrl}
          title={`${run.agentName} — ${statusLabel} · ${timestamp}`}
          aria-label={`${run.agentName} — ${statusLabel}. View run`}
          className="flex min-w-0 items-center gap-2 rounded-md text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <AgentIdentity agent={{ id: run.agentId, name: run.agentName, appearance: run.agentAppearance }} size="sm" className="gap-2 font-medium" />
        </Link>

        {run.issueId ? (
          <Link
            to={`/issues/${issue?.identifier ?? run.issueId}`}
            className="min-w-0 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            title={issue ? `${issue.title} · ${issue.identifier}` : taskTitle}
          >
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <StatusGlyph
                  status={taskStatus}
                  size="md"
                  className="self-center"
                  title={issue ? `Task ${taskStatus.replace(/_/g, " ")}` : undefined}
                />
                <span className="truncate">{taskTitle}</span>
              </span>
              <span className="shrink-0 font-mono text-(length:--text-micro) text-muted-foreground">{issue?.identifier ?? run.issueId.slice(0, 8)}</span>
            </span>
          </Link>
        ) : (
          <Link to={runUrl} className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Clock3 className="size-4 shrink-0" aria-hidden />
            <span className="truncate">{run.invocationSource === "timer" ? "Scheduled heartbeat" : "No linked task"}</span>
          </Link>
        )}
        <time
          dateTime={run.finishedAt ?? run.startedAt ?? run.createdAt}
          className="text-right font-sans text-xs text-muted-foreground/70"
        >
          {timestamp}
        </time>
      </div>

      {showTranscript && (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <RunChatSurface
            run={run}
            transcript={transcript}
            hasOutput={hasOutput}
            companyId={companyId}
          />
        </div>
      )}
    </div>
  );
});
