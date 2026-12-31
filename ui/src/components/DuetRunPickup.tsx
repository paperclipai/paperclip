import type { Agent } from "@paperclipai/shared";
import type { ActiveRunForIssue } from "@/api/heartbeats";
import { duetPickupPrompt, DUET_ADDRESS, DUET_PICKUP_DESCRIPTION, DUET_PROMPT_AGENT, DUET_URL } from "@/lib/duet-setup-prompt";
import { issueRunQueueOrder } from "@/lib/issueActiveRun";
import { Link } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { AgentSetupPrompt } from "./AgentSetupPrompt";

type PickupRun = Pick<ActiveRunForIssue, "id" | "agentId" | "status" | "startedAt" | "execution">;

/** The run projection, not the agent's current settings, identifies work still awaiting pickup. */
export function DuetRunPickup({ activeRun, liveRuns = [], agentMap }: {
  activeRun?: PickupRun | null;
  liveRuns?: readonly PickupRun[];
  agentMap?: ReadonlyMap<string, Agent>;
}) {
  const runs = liveRuns.filter(run => run.id !== activeRun?.id);
  if (activeRun) runs.unshift(activeRun); // Stable sort keeps the Stop target first on ties.
  const waiting = runs.filter(run => (run.execution?.manualPickup === "claude_duet" || run.execution?.cause === "duet_task_access") &&
    ((run.status === "queued" && !run.startedAt && run.execution.phase === "queued") ||
      (run.status === "running" && run.execution.phase === "waiting_for_provider")));
  if (!waiting.length) return null;
  waiting.sort((a, b) => issueRunQueueOrder(a) - issueRunQueueOrder(b));
  return <div className="space-y-2 text-xs text-muted-foreground">
    {waiting.map(run => {
      const agent = agentMap?.get(run.agentId);
      const ref = agent ? agentRouteRef(agent) : run.agentId;
      const needsAccess = run.execution?.cause === "duet_task_access";
      return <div key={run.id} className="space-y-1">
        <p>{run.execution?.nextAction ?? (needsAccess ? "Check task access for Claude Duet." : "Ask Claude Duet to collect this work.")}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {!needsAccess && <>
            <AgentSetupPrompt agent={DUET_PROMPT_AGENT} prompt={duetPickupPrompt(run.agentId, run.id)}
              label="Copy pickup prompt" title={`Collect run ${run.id.slice(0, 8)}`} description={DUET_PICKUP_DESCRIPTION} />
            <a href={DUET_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Open {DUET_ADDRESS}</a>
            <Link to={agentDetailHref(ref, "runtime")} className="underline underline-offset-2 hover:text-foreground">View Claude Duet connection</Link>
          </>}
          {(needsAccess || waiting.length > 1) && <Link to={`/agents/${ref}/runs/${run.id}`} className="underline underline-offset-2 hover:text-foreground">
            View run {run.id.slice(0, 8)}
          </Link>}
        </div>
      </div>;
    })}
  </div>;
}
