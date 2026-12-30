import { useCallback, type MutableRefObject } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Agent, Issue } from "@paperclipai/shared";
import { grokBotApi } from "@/api/grokBot";
import {
  heartbeatsApi,
  type ActiveRunForIssue,
  type LiveRunForIssue,
} from "@/api/heartbeats";
import { isAgentChatDraftId } from "@/lib/agent-chat-draft";
import { queryKeys } from "@/lib/queryKeys";

const DEFAULT_STARTING_RUN_POLL_INTERVAL_MS = 150;
const DEFAULT_STARTING_RUN_TIMEOUT_MS = 5_000;

export const STARTING_RUN_NOT_FOUND_MESSAGE =
  "Could not find a starting run to stop yet. Try Stop again if the agent starts.";

export function resolveInterruptibleIssueRun(
  activeRun: ActiveRunForIssue | null | undefined,
  liveRuns: readonly LiveRunForIssue[] | undefined,
) {
  const issueLiveRun =
    (liveRuns ?? []).find((run) => run.status === "running") ??
    (liveRuns ?? []).find((run) => run.status === "queued") ??
    null;
  return (
    issueLiveRun ??
    (activeRun?.status === "running" || activeRun?.status === "queued"
      ? activeRun
      : null)
  );
}

export function readIssueRunStateFromCache(
  queryClient: QueryClient,
  issueId: string,
  issue: Pick<Issue, "executionRunId"> | null | undefined,
) {
  const liveRuns = queryClient.getQueryData<LiveRunForIssue[]>(
    queryKeys.issues.liveRuns(issueId),
  );
  const activeRun = queryClient.getQueryData<ActiveRunForIssue | null>(
    queryKeys.issues.activeRun(issueId),
  );
  const activeRunIsLive = Boolean(
    activeRun && liveRuns?.some((run) => run.id === activeRun.id),
  );
  const activeRunMatchesIssueLock = Boolean(
    activeRun && issue?.executionRunId && activeRun.id === issue.executionRunId,
  );
  const resolvedActiveRun =
    activeRunIsLive || activeRunMatchesIssueLock ? activeRun : null;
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
      const liveMatch = resolveInterruptibleIssueRun(null, live);
      if (liveMatch) return liveMatch;
      const active = await heartbeatsApi.activeRunForIssue(targetIssueId);
      return resolveInterruptibleIssueRun(active, live);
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
