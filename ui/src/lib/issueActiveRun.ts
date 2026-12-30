import type { Issue } from "@paperclipai/shared";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";
import { isTerminalRunStatus } from "./heartbeat-run-cache";

// A saved terminal run can reach the board before either presence query
// refreshes. Keep the other turns, including an active run missing from
// live-runs until we have positive evidence that it finished.
export function excludeSettledIssueRuns(
  activeRun: ActiveRunForIssue | null,
  liveRuns: LiveRunForIssue[] | undefined,
  history: readonly { runId: string; status: string }[],
) {
  const runs = liveRuns ?? [];
  if (!activeRun && !runs.length) return { activeRun, liveRuns: runs };
  const settled = new Set<string>();
  for (const run of history) {
    if (isTerminalRunStatus(run.status)) settled.add(run.runId);
  }
  return {
    activeRun: activeRun && settled.has(activeRun.id) ? null : activeRun,
    liveRuns: runs.some(run => settled.has(run.id)) ? runs.filter(run => !settled.has(run.id)) : runs,
  };
}

export function shouldTrackIssueActiveRun(
  issue: Pick<Issue, "status" | "executionRunId"> | null | undefined,
): boolean {
  return Boolean(issue && (issue.status === "in_progress" || issue.executionRunId));
}

export function resolveIssueActiveRun(
  issue: Pick<Issue, "status" | "executionRunId"> | null | undefined,
  activeRun: ActiveRunForIssue | null | undefined,
  liveRuns?: readonly LiveRunForIssue[],
): ActiveRunForIssue | null {
  if (!shouldTrackIssueActiveRun(issue)) return null;
  // The active-run query stops polling while the live-run list is populated.
  // Prefer the task's current execution identity when its cached run is stale.
  const runId = issue?.executionRunId ?? activeRun?.id;
  if (!runId) return null;
  return liveRuns?.find((run) => run.id === runId)
    ?? (activeRun?.id === runId ? activeRun : null);
}
