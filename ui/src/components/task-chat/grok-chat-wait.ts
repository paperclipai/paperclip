import type { ActiveRunForIssue } from "@/api/heartbeats";
import { agentDetailHref } from "@/pages/agent-detail-navigation";

export function grokChatWait(run: ActiveRunForIssue, agentRef: string, segmentStartMs: number | null)
  : { href: string; label: string; since?: number | "immediate" } | null {
  const { phase, cause, lastConfirmedActivityAt } = run.execution ?? {};
  const href = agentDetailHref(agentRef, "runtime");
  if (run.status === "queued") {
    if (cause === "agent_setup_failed" || cause === "agent_setup_pending") {
      return { href, label: "Check Grok Bot setup", since: "immediate" };
    }
    return cause ? null : { href, label: "Check Grok Bot connection" };
  }
  if (run.status !== "running") return null;

  const start = new Date(run.createdAt).getTime();
  const since = Number.isFinite(start) ? Math.max(start, segmentStartMs ?? start) : undefined;
  if (phase === "waiting_for_provider") {
    const offered = Number.isFinite(Date.parse(lastConfirmedActivityAt ?? ""));
    return { href, label: "View Grok Bot connection", since: offered ? since : undefined };
  }
  if (phase === "reconnecting" || (run.startupStage && (!phase || phase === "working"))) {
    return { href: `/agents/${agentRef}/runs/${encodeURIComponent(run.id)}`, label: "View run details", since };
  }
  return phase === "working" ? { href, label: "View Grok Bot connection", since } : null;
}
