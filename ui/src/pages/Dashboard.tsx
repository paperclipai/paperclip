import type { Agent, AttentionItem } from "@paperclipai/shared";
import type { LiveRunForIssue } from "../api/heartbeats";
import { isAttentionObligationEvidence } from "../lib/attention-obligations";

export type PausedAgentBanner =
  | { kind: "imported"; pausedImportedAgentIds: string[] }
  | { kind: "all-paused" }
  | null;

/**
 * Which paused-agents banner the dashboard should show. Import-paused agents
 * get the specific banner with a bulk resume (they were parked by the import
 * safety default and stay parked until someone acts); otherwise a company
 * whose agents are ALL paused gets a generic explanation, because from the
 * outside it is indistinguishable from a broken company.
 */
export function derivePausedAgentBanner(agents: Agent[] | undefined): PausedAgentBanner {
  if (!agents || agents.length === 0) return null;
  const importedPaused = agents.filter(
    (agent) => agent.status === "paused" && agent.pauseReason === "import",
  );
  if (importedPaused.length > 0) {
    return { kind: "imported", pausedImportedAgentIds: importedPaused.map((agent) => agent.id) };
  }
  if (agents.every((agent) => agent.status === "paused")) return { kind: "all-paused" };
  return null;
}

/** Runs an agent is on right now: running first, then queued, newest first within each. */
export function workingRuns(runs: readonly LiveRunForIssue[]): LiveRunForIssue[] {
  const rank = (run: LiveRunForIssue) => (run.status === "running" ? 0 : 1);
  return runs
    .filter((run) => run.status === "running" || run.status === "queued")
    .sort((a, b) => rank(a) - rank(b)
      || Date.parse(b.startedAt ?? b.createdAt) - Date.parse(a.startedAt ?? a.createdAt));
}

/** The cards that need the viewer: one per obligation, hidden ones left out. */
export function needsYouItems(items: readonly AttentionItem[] | undefined): AttentionItem[] {
  return (items ?? []).filter((item) => !item.dismissal?.isActive && !isAttentionObligationEvidence(item));
}

/** The run's latest status line or assistant output, if it has one. */
export function runLatestLine(run: LiveRunForIssue): string | null {
  const line = (run.currentStatusMessage ?? run.lastAssistantSnippet ?? "").trim();
  return line || null;
}
