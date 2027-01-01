import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { aiConnectionRouterBindingSchema, type Agent, type IssueComment } from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { DotChatApprovalHint } from "@/components/DotRunPickup";
import { useWaitingToStart, WAITING_TO_START_LABEL } from "@/components/task-chat/useWaitingToStart";
import { useTaskRunLiveUpdates } from "@/context/LiveUpdatesProvider";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "@/lib/issueChatBootstrapCache";
import { liveRunRefetchInterval } from "@/lib/live-runs-cache";
import { queryKeys } from "@/lib/queryKeys";

export function minichatExternalProvider(agent: Agent | null) {
  if (agent?.adapterType !== "paperclip_runner") return null;
  const provider = agent.adapterConfig?.provider;
  return provider === "openai_dot" || provider === "grok_bot" || provider === "muse" || provider === "claude_duet"
    ? provider : null;
}

export function MinichatExternalRunStatus({ companyId, issueId, agent, comments, href, onOpen }: {
  companyId: string;
  issueId: string;
  agent: Agent;
  comments: IssueComment[];
  href: string;
  onOpen: () => void;
}) {
  const connected = useTaskRunLiveUpdates({ companyId, issueId, issueQueryRef: issueId, assigneeAgentId: agent.id });
  const runs = useQuery({
    queryKey: queryKeys.issues.liveRuns(issueId),
    queryFn: ({ signal }) => heartbeatsApi.liveRunsForIssue(issueId, { signal }),
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    refetchOnMount: "always",
    refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 3000),
  });

  const currentRuns = runs.isFetchedAfterMount && runs.isSuccess && runs.fetchStatus !== "paused"
    ? runs.data.filter((run) => run.agentId === agent.id && run.adapterType === agent.adapterType
      && (!run.issueId || run.issueId === issueId)
      && (run.status === "running" || run.status === "queued")
      && run.execution?.phase !== "completed" && run.execution?.phase !== "failed"
      && !comments.some((comment) => comment.issueId === issueId && comment.companyId === companyId
        && !comment.deletedAt && !comment.undoneAt && comment.origin !== "fast_response" && comment.body.trim()
        && (comment.authorAgentId ?? comment.derivedAuthorAgentId) === agent.id
        && (comment.createdByRunId ?? comment.derivedCreatedByRunId) === run.id))
    : [];
  const run = currentRuns.find((candidate) => candidate.status === "running") ?? currentRuns[0];
  const directDot = minichatExternalProvider(agent) === "openai_dot"
    && !aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig?.aiConnection).success;
  const waitingForDot = directDot && run?.execution?.phase === "waiting_for_provider"
    && run.execution.label === "Waiting for Dot";
  const workingDot = directDot && run?.execution?.phase === "working";
  const pickupAt = run?.execution?.lastConfirmedActivityAt;
  const delayedPickup = useWaitingToStart(waitingForDot, pickupAt ? Date.parse(pickupAt) : null);
  const delayedWork = useWaitingToStart(workingDot, run?.startedAt ? Date.parse(run.startedAt) : null, 60_000);

  const fallback = runs.isError || runs.fetchStatus === "paused" ? "Chat status unavailable" : null;
  const unprojectedRunLabel = run?.status === "queued" ? WAITING_TO_START_LABEL : "Run in progress";
  const label = run ? run.execution?.label ?? unprojectedRunLabel : fallback;

  if (!label) return null;
  return (
    <div className="border-b border-border/70 px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
        <span role="status" className="text-muted-foreground">{label}</span>
        <Link to={href} onClick={onOpen} className="font-medium underline underline-offset-2 hover:text-muted-foreground">
          Open full chat
        </Link>
      </div>
      {(delayedPickup || delayedWork) && <div className="mt-1"><DotChatApprovalHint /></div>}
    </div>
  );
}
