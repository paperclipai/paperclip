import { useEffect, useState } from "react";
import type { Agent } from "@paperclipai/shared";
import type { ActiveRunForIssue } from "@/api/heartbeats";
import { duetPickupPrompt, DUET_ADDRESS, DUET_PICKUP_DESCRIPTION, DUET_PROMPT_AGENT, DUET_URL } from "@/lib/duet-setup-prompt";
import { issueRunQueueOrder } from "@/lib/issueActiveRun";
import { Link } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { AgentSetupPrompt } from "./AgentSetupPrompt";

type PickupRun = Pick<ActiveRunForIssue, "id" | "agentId" | "status" | "startedAt" | "execution">;

function pickupBlocker(run: PickupRun) {
  if (run.execution?.cause === "duet_offer_expired") return "Claude Duet offer expired.";
  if (run.execution?.cause === "duet_task_access") return "Check task access for Claude Duet.";
  return null;
}

function PickupRow({ run, agentRef, multiple }: { run: PickupRun; agentRef: string; multiple: boolean }) {
  const expiresAt = run.execution?.manualPickupExpiresAt;
  const deadline = expiresAt == null ? null : Date.parse(expiresAt);
  const [expired, setExpired] = useState(() => deadline !== null && !(deadline > Date.now()));
  useEffect(() => {
    if (deadline === null || expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);

  const validate = async () => {
    if (deadline === null || deadline > Date.now()) return true;
    setExpired(true);
    return false;
  };
  const blocker = pickupBlocker(run);
  return <div className="space-y-1">
    <p>{expired ? "The pickup window closed. Refresh Paperclip to check this run."
      : run.execution?.nextAction ?? blocker ?? "Ask Claude Duet to collect this work."}</p>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {!expired && !blocker && <>
        <AgentSetupPrompt agent={DUET_PROMPT_AGENT} prompt={duetPickupPrompt(run.agentId, run.id)}
          validatePrompt={deadline === null ? undefined : validate}
          label="Copy pickup prompt" title={`Collect run ${run.id.slice(0, 8)}`} description={DUET_PICKUP_DESCRIPTION} />
        <a href={DUET_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Open {DUET_ADDRESS}</a>
        <Link to={agentDetailHref(agentRef, "runtime")} className="underline underline-offset-2 hover:text-foreground">View Claude Duet connection</Link>
      </>}
      {(expired || blocker || multiple) && <Link to={`/agents/${agentRef}/runs/${run.id}`} className="underline underline-offset-2 hover:text-foreground">
        View run {run.id.slice(0, 8)}
      </Link>}
    </div>
  </div>;
}

/** The run projection, not the agent's current settings, identifies work still awaiting pickup. */
export function DuetRunPickup({ activeRun, liveRuns = [], agentMap, stoppingRunId }: {
  activeRun?: PickupRun | null;
  liveRuns?: readonly PickupRun[];
  agentMap?: ReadonlyMap<string, Agent>;
  stoppingRunId?: string | null;
}) {
  const runs = liveRuns.filter(run => run.id !== activeRun?.id);
  if (activeRun) runs.unshift(activeRun);
  const waiting = runs.filter(run => run.id !== stoppingRunId && run.execution &&
    (run.execution.manualPickup === "claude_duet" || pickupBlocker(run)) &&
    ((run.status === "queued" && !run.startedAt && run.execution.phase === "queued") ||
      (run.status === "running" && run.execution.phase === "waiting_for_provider")));
  if (!waiting.length) return null;
  waiting.sort((a, b) => issueRunQueueOrder(a) - issueRunQueueOrder(b));
  return <div className="space-y-2 text-xs text-muted-foreground">
    {waiting.map(run => {
      const agent = agentMap?.get(run.agentId);
      return <PickupRow key={`${run.id}:${run.execution?.manualPickupExpiresAt ?? ""}`} run={run}
        agentRef={agent ? agentRouteRef(agent) : run.agentId} multiple={waiting.length > 1} />;
    })}
  </div>;
}
