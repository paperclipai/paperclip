import { useQuery, useQueryClient } from "@tanstack/react-query";
import { aiConnectionRouterBindingSchema, type Agent } from "@paperclipai/shared";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { DotChatApprovalHint } from "@/components/DotRunPickup";
import { pickupHintGraceMs, useWaitingToStart, WAITING_TO_START_LABEL, WORKING_HINT_GRACE_MS } from "@/components/task-chat/useWaitingToStart";
import { useTaskRunLiveUpdates } from "@/context/LiveUpdatesProvider";
import { externalAgentProvider } from "@/lib/external-agent-provider";
import { issueLiveRunsQueryOptions } from "@/lib/issue-live-runs-query";
import { liveRunRefetchInterval } from "@/lib/live-runs-cache";
import { Link } from "@/lib/router";

export function MinichatExternalRunStatus({ companyId, issueId, agent, href, onOpen }: {
  companyId: string;
  issueId: string;
  agent: Agent;
  href: string;
  onOpen: () => void;
}) {
  const connected = useTaskRunLiveUpdates({
    companyId, issueId, issueQueryRef: issueId, assigneeAgentId: agent.id, reconcileOnFirstConnect: true,
  });
  const queryClient = useQueryClient();
  const isCurrentRun = (run: LiveRunForIssue) => run.agentId === agent.id && run.adapterType === agent.adapterType
    && (!run.issueId || run.issueId === issueId)
    && (run.status === "running" || run.status === "queued")
    && run.execution?.phase !== "completed" && run.execution?.phase !== "failed";
  const runs = useQuery({
    ...issueLiveRunsQueryOptions(queryClient, issueId),
    refetchOnMount: "always",
    refetchInterval: ({ state }) => state.status === "success" && state.data?.some(isCurrentRun)
      ? liveRunRefetchInterval(connected, state, 3000) : false,
  });

  const currentRuns = runs.isFetchedAfterMount && runs.isSuccess && runs.fetchStatus !== "paused"
    ? runs.data.filter(isCurrentRun)
    : [];
  const run = currentRuns.find((candidate) => candidate.status === "running") ?? currentRuns[0];
  const provider = externalAgentProvider(agent);
  const directDot = provider === "openai_dot"
    && !aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig?.aiConnection).success;
  const waitingForDot = directDot && run?.execution?.phase === "waiting_for_provider";
  const workingDot = directDot && run?.execution?.phase === "working";
  const pickupAt = run?.execution?.lastConfirmedActivityAt;
  const delayedPickup = useWaitingToStart(waitingForDot, pickupAt ? Date.parse(pickupAt) : null, pickupHintGraceMs(provider));
  const delayedWork = useWaitingToStart(workingDot, run?.startedAt ? Date.parse(run.startedAt) : null, WORKING_HINT_GRACE_MS);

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
