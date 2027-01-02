import type { Agent, ExecutionProjection } from "@paperclipai/shared";
import type { ActiveRunForIssue } from "@/api/heartbeats";
import { DUET_URL } from "@/lib/duet-setup-prompt";
import { Link } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";

export function providerStopCause(execution?: ExecutionProjection | null) {
  const cause = execution?.cause;
  return cause === "duet_stopping" || cause === "muse_stopping" ? cause : null;
}

export function ProviderStopGuidance({ run, agentMap }: {
  run: Pick<ActiveRunForIssue, "execution" | "agentId">;
  agentMap?: ReadonlyMap<string, Agent>;
}) {
  const cause = providerStopCause(run.execution);
  const nextAction = run.execution?.nextAction?.trim();
  if (!cause || run.execution?.phase !== "finishing" || !nextAction) return null;
  const linkClass = "underline underline-offset-2 hover:text-foreground";
  const agent = agentMap?.get(run.agentId);
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {nextAction}{" "}
      {cause === "duet_stopping" ? (
        <a href={DUET_URL} target="_blank" rel="noopener noreferrer" className={linkClass}>Open Claude Duet</a>
      ) : (
        <Link to={agentDetailHref(agent ? agentRouteRef(agent) : run.agentId, "runtime")} className={linkClass}>View Runtime</Link>
      )}
    </p>
  );
}
