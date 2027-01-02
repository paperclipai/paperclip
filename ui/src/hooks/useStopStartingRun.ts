import { useCallback, type MutableRefObject } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Agent, Issue } from "@paperclipai/shared";
import type { RunForIssue } from "@/api/activity";
import { grokBotApi } from "@/api/grokBot";
import {
  heartbeatsApi,
  type ActiveRunForIssue,
  type LiveRunForIssue,
} from "@/api/heartbeats";
import { isAgentChatDraftId } from "@/lib/agent-chat-draft";
import { excludeSettledIssueRuns, issueRunQueueOrder } from "@/lib/issueActiveRun";
import { knownRecentIssueRuns, recentIssueRunWindowQueryKey, type RecentIssueRunWindow } from "@/lib/issue-chat-history-queries";
import { queryKeys } from "@/lib/queryKeys";

const DEFAULT_STARTING_RUN_POLL_INTERVAL_MS = 150;
const DEFAULT_STARTING_RUN_TIMEOUT_MS = 5_000;

export const STARTING_RUN_NOT_FOUND_MESSAGE =
  "Could not find a starting run to stop yet. Try Stop again if the agent starts.";

export function refreshIssueAfterStop(client: QueryClient, refs: readonly string[]) {
  return Promise.all([...new Set(refs)].flatMap(ref => [
    client.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) }),
    client.invalidateQueries({ queryKey: queryKeys.issues.runs(ref) }),
    client.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) }),
    client.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) }),
  ]));
}

export function scheduledRetryStopTarget(
  executionRunId: string | null,
  assigneeId: string | null,
  scheduled: Issue["scheduledRetry"],
  recent: readonly RunForIssue[],
  alternate: RunForIssue[] | RecentIssueRunWindow | undefined,
) {
  if (!executionRunId || !assigneeId || (scheduled && (
    scheduled.runId !== executionRunId || scheduled.status !== "scheduled_retry" || scheduled.agentId !== assigneeId
  ))) return null;
  const run = recent.find(row => row.runId === executionRunId);
  if (run?.status !== "scheduled_retry" || run.startedAt || run.agentId !== assigneeId || !run.execution?.canStop) return null;
  const other = Array.isArray(alternate) ? alternate : knownRecentIssueRuns(alternate);
  if (other.some(row => row.runId === executionRunId && row.status !== "scheduled_retry")) return null;
  return { id: executionRunId, agentId: assigneeId };
}

export function resolveInterruptibleIssueRun(
  activeRun: ActiveRunForIssue | null | undefined,
  liveRuns: readonly LiveRunForIssue[] | undefined,
) {
  const selected = liveRuns?.find(run => run.id === activeRun?.id) ?? activeRun;
  if (selected?.status === "running") return selected;
  const running = liveRuns?.find(run => run.status === "running");
  if (running) return running;
  if (selected?.status === "queued") return selected;
  let first: LiveRunForIssue | null = null;
  for (const run of liveRuns ?? []) {
    if (run.status !== "queued") continue;
    if (!first || (run.agentId === first.agentId && issueRunQueueOrder(run) < issueRunQueueOrder(first))) {
      first = run;
    }
  }
  return first;
}

function cachedRunHistory(client: QueryClient, issueId: string) {
  const recent = knownRecentIssueRuns(client.getQueryData<RecentIssueRunWindow>(recentIssueRunWindowQueryKey(issueId)));
  const expanded = client.getQueryData<RunForIssue[]>(queryKeys.issues.runs(issueId));
  return expanded?.length ? [...recent, ...expanded] : recent;
}

export function readIssueRunStateFromCache(
  queryClient: QueryClient,
  issueId: string,
  issue: Pick<Issue, "executionRunId"> | null | undefined,
) {
  const cachedLive = queryClient.getQueryData<LiveRunForIssue[]>(
    queryKeys.issues.liveRuns(issueId),
  );
  const cachedActive = queryClient.getQueryData<ActiveRunForIssue | null>(
    queryKeys.issues.activeRun(issueId),
  );
  const { activeRun, liveRuns } = excludeSettledIssueRuns(cachedActive ?? null, cachedLive, cachedRunHistory(queryClient, issueId));
  const selectedId = issue?.executionRunId ?? activeRun?.id;
  const resolvedActiveRun = liveRuns.find(run => run.id === selectedId)
    ?? (activeRun?.id === selectedId ? activeRun : null);
  return {
    liveRuns,
    activeRun: resolvedActiveRun,
    interruptibleIssueRun: resolveInterruptibleIssueRun(
      resolvedActiveRun,
      liveRuns,
    ),
  };
}

interface UseStopStartingRunOptions {
  queryClient: QueryClient;
  issue: Pick<Issue, "id" | "executionRunId"> | null | undefined;
  issueId: string | undefined;
  issueCacheRefs: readonly string[];
  agentMap: ReadonlyMap<string, Agent>;
  pendingCommentSubmissionRef: MutableRefObject<Promise<unknown> | null>;
  pendingCommentIssueIdRef: MutableRefObject<string | null>;
  stopRun: (runId: string) => Promise<unknown>;
  invalidateIssueRunState: () => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export function useStopStartingRun({
  queryClient,
  issue,
  issueId,
  issueCacheRefs,
  agentMap,
  pendingCommentSubmissionRef,
  pendingCommentIssueIdRef,
  stopRun,
  invalidateIssueRunState,
  pollIntervalMs = DEFAULT_STARTING_RUN_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_STARTING_RUN_TIMEOUT_MS,
}: UseStopStartingRunOptions) {
  return useCallback(async () => {
    const pendingSubmission = pendingCommentSubmissionRef.current;
    if (pendingSubmission) {
      await pendingSubmission.catch(() => undefined);
    }

    const liveIssueId =
      (issue?.id && !isAgentChatDraftId(issue.id) ? issue.id : null) ??
      (issueId && !isAgentChatDraftId(issueId) ? issueId : null);
    const pendingIssueId =
      pendingCommentIssueIdRef.current &&
      !isAgentChatDraftId(pendingCommentIssueIdRef.current)
        ? pendingCommentIssueIdRef.current
        : null;
    const targetIssueId = liveIssueId ?? pendingIssueId;
    if (!targetIssueId) {
      invalidateIssueRunState();
      throw new Error(STARTING_RUN_NOT_FOUND_MESSAGE);
    }

    const candidateRefs = Array.from(
      new Set([
        targetIssueId,
        ...issueCacheRefs.filter((ref) => !isAgentChatDraftId(ref)),
      ]),
    );

    const findLiveRun = async () => {
      for (const ref of candidateRefs) {
        const cached = readIssueRunStateFromCache(
          queryClient,
          ref,
          issue,
        ).interruptibleIssueRun;
        if (cached) return cached;
      }
      const live = await heartbeatsApi.liveRunsForIssue(targetIssueId);
      const { liveRuns } = excludeSettledIssueRuns(null, live, cachedRunHistory(queryClient, targetIssueId));
      const selected = liveRuns.find(run => run.id === issue?.executionRunId);
      const liveMatch = resolveInterruptibleIssueRun(selected, liveRuns);
      if (liveMatch) return liveMatch;
      const active = await heartbeatsApi.activeRunForIssue(targetIssueId);
      const { activeRun } = excludeSettledIssueRuns(active, undefined, cachedRunHistory(queryClient, targetIssueId));
      return resolveInterruptibleIssueRun(activeRun, liveRuns);
    };

    let targetRun = await findLiveRun();
    const deadline = Date.now() + timeoutMs;
    while (!targetRun && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      targetRun = await findLiveRun();
    }

    if (!targetRun) {
      invalidateIssueRunState();
      throw new Error(STARTING_RUN_NOT_FOUND_MESSAGE);
    }

    const targetAgent = agentMap.get(targetRun.agentId);
    if (
      targetAgent?.adapterType === "paperclip_runner" &&
      targetAgent.adapterConfig.provider === "grok_bot"
    ) {
      await grokBotApi.stop(
        targetAgent.companyId,
        targetRun.agentId,
        targetRun.id,
      );
      invalidateIssueRunState();
      return;
    }

    await stopRun(targetRun.id);
  }, [
    agentMap,
    invalidateIssueRunState,
    issue,
    issueCacheRefs,
    issueId,
    pendingCommentIssueIdRef,
    pendingCommentSubmissionRef,
    pollIntervalMs,
    queryClient,
    stopRun,
    timeoutMs,
  ]);
}
