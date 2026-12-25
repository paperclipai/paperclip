import { useLayoutEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentLifecycleQueryKey,
  fetchAgentDetailWithAliases,
  getFreshSeededAgentDetail,
} from "../lib/agent-detail-query";
import type { Agent, AgentLifecycleState } from "@paperclipai/shared";
import { Loader2, Pause } from "lucide-react";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

const phases = {
  preparing: ["Preparing agent", "Required resources are being prepared. Work stays queued."],
  verifying: ["Verifying agent", "The agent's environment is starting and its configuration is being checked. This can take a few minutes. Work stays queued."],
  pausing: ["Pausing agent"],
  resuming: ["Resuming agent"],
  terminating: ["Terminating agent", "Stopping execution before resource cleanup."],
  cleaning_up: ["Cleaning up agent", "Required resources are being removed. Termination is not complete."],
} satisfies Partial<Record<AgentLifecycleState, [string, string?]>>;

const failedPhases = {
  preparing: "Agent preparation failed", verifying: "Agent verification failed",
  pausing: "Agent pause failed", resuming: "Agent resume failed",
  terminating: "Agent termination failed", cleaning_up: "Agent cleanup failed",
};

function pendingPhase(state?: AgentLifecycleState) {
  return state && state in phases ? phases[state as keyof typeof phases] : undefined;
}

export function agentSetupInProgress(state?: AgentLifecycleState) {
  return state === "preparing" || state === "pausing" || state === "resuming";
}

export function agentLifecycleRefetchInterval(state?: AgentLifecycleState): number | false {
  return pendingPhase(state) ? 2_000 : false;
}

export type KeyCreationBlockReason = "setup" | "pending_approval" | "terminated";

export interface AgentKeyLifecycleInput {
  status: string;
  pauseReason?: string | null;
  lifecycleState?: string | null;
  lifecycleHolds?: readonly string[] | null;
}

const TERMINAL_LIFECYCLE_STATES = new Set([
  "terminating",
  "cleaning_up",
  "terminated",
  "rejected",
]);

export function keyCreationBlockReasonFor(
  agent: AgentKeyLifecycleInput,
): KeyCreationBlockReason | null {
  const isTerminalLifecycle =
    agent.status === "terminated" ||
    (agent.lifecycleState != null && TERMINAL_LIFECYCLE_STATES.has(agent.lifecycleState));
  const hasSetupHold =
    agent.lifecycleHolds?.includes("setup") || agent.pauseReason === "setup";

  if (hasSetupHold && !isTerminalLifecycle) {
    return "setup";
  }
  if (agent.status === "pending_approval") {
    return "pending_approval";
  }
  if (agent.status === "terminated") {
    return "terminated";
  }
  return null;
}

/** Poll lifecycle fields without refreshing the record used by editable forms. */
export function useAgentLifecycleStatus(agent?: Agent, options?: { initialDataUpdatedAt?: number }) {
  const queryClient = useQueryClient();
  const initialDataUpdatedAt = options?.initialDataUpdatedAt;
  const explicitSeed = typeof initialDataUpdatedAt === "number" && initialDataUpdatedAt > 0;
  const seededDetail = agent && !explicitSeed ? getFreshSeededAgentDetail(queryClient, agent) : undefined;
  const resolvedInitialDataUpdatedAt = explicitSeed ? initialDataUpdatedAt : seededDetail?.dataUpdatedAt;
  const hasFreshSeed = Boolean(
    agent && typeof resolvedInitialDataUpdatedAt === "number" && resolvedInitialDataUpdatedAt > 0,
  );
  return useQuery({
    queryKey: agentLifecycleQueryKey(agent?.id ?? "", agent?.companyId),
    queryFn: () =>
      fetchAgentDetailWithAliases(queryClient, agent!.id, agent!.companyId, {
        seedDetailCache: false,
        urlKey: agent!.urlKey,
      }),
    enabled: Boolean(agent),
    staleTime: AGENT_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    ...(hasFreshSeed
      ? {
          initialData: seededDetail?.data ?? agent,
          initialDataUpdatedAt: resolvedInitialDataUpdatedAt,
        }
      : {}),
    select: current => ({ status: current.status, pauseReason: current.pauseReason, pausedAt: current.pausedAt, lifecycleState: current.lifecycleState,
      lifecycleHolds: current.lifecycleHolds, lifecycleVersion: current.lifecycleVersion, lifecycleError: current.lifecycleError }),
    refetchInterval: query => agentLifecycleRefetchInterval(query.state.data?.lifecycleState ?? agent?.lifecycleState),
  });
}

type PauseState = "pausing" | "paused" | "resuming";

export function AgentPausePill({ state }: { state?: PauseState }) {
  const shell = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = shell.current;
    const label = element?.querySelector<HTMLElement>('[data-active="true"]');
    if (!element || !label) return;
    const measure = () => element.style.setProperty("--pause-label-width", `${label.getBoundingClientRect().width}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  }, [state]);

  return (
    <span role="status" aria-live="polite" className="relative inline-flex shrink-0 items-center">
      <span className="sr-only">{state === "paused" ? "Paused" : state && phases[state][0]}</span>
      <span ref={shell} aria-hidden="true" data-visible={Boolean(state)}
        className="agent-pause-status relative inline-flex h-6 min-w-6 items-center overflow-hidden rounded-full bg-secondary px-2 text-xs font-medium whitespace-nowrap text-secondary-foreground">
        {(["pausing", "paused", "resuming"] as const).map((phase) => {
          const label = phase === "paused" ? "Paused" : phases[phase][0];
          const Icon = phase === "paused" ? Pause : Loader2;
          return (
            <span key={phase} data-active={phase === state} className="agent-pause-label absolute inset-y-0 left-2 flex w-max items-center gap-1">
              <Icon className={phase !== "paused" && phase === state ? "size-3 motion-safe:animate-spin" : "size-3"} />
              {label}
            </span>
          );
        })}
      </span>
    </span>
  );
}

export function AgentLifecycleStatus({ agent, onRetry, retryPending, refreshError = false }: {
  agent: Pick<Agent, "lifecycleState" | "lifecycleError">;
  onRetry: () => void;
  retryPending: boolean;
  refreshError?: boolean;
}) {
  const inline = !agent.lifecycleError && (agent.lifecycleState === "pausing" || agent.lifecycleState === "resuming");
  const phase = inline ? undefined : pendingPhase(agent.lifecycleState);
  if (!phase && !refreshError) return null;
  return <div role="status" aria-live="polite" className="space-y-2 text-sm">
    {refreshError && <p className="text-destructive">Could not refresh agent lifecycle status.</p>}
    {phase && <div className="flex flex-wrap items-center gap-2">
      <Badge variant={agent.lifecycleError ? "destructive" : "secondary"}>
        {!agent.lifecycleError && <Loader2 aria-hidden="true" className="mr-1 size-3 animate-spin motion-reduce:animate-none" />}
        {agent.lifecycleError ? failedPhases[agent.lifecycleState as keyof typeof failedPhases] : phase[0]}
      </Badge>
      {!agent.lifecycleError && phase[1] && <span className="text-muted-foreground">{phase[1]}</span>}
    </div>}
    {phase && agent.lifecycleError && <div className="flex flex-wrap items-center gap-2 text-destructive">
      <span>{agent.lifecycleError}</span>
      <Button variant="outline" size="sm" disabled={retryPending} onClick={onRetry}>
        {retryPending ? "Retrying…" : "Retry now"}
      </Button>
    </div>}
    {phase && agent.lifecycleError && <p className="text-muted-foreground">{agent.lifecycleState === "verifying" || agent.lifecycleState === "resuming"
      ? "Retry now checks the saved configuration again immediately."
      : "Paperclip retries automatically; Retry now checks again immediately."}</p>}
  </div>;
}
