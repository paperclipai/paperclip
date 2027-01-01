import type { Issue } from "@paperclipai/shared";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";
import { isTerminalRunStatus } from "./heartbeat-run-cache";

export function issueRunQueueOrder(run: Pick<ActiveRunForIssue, "status" | "execution">) {
  if (run.status === "running") return 0;
  return run.execution?.agentQueue?.position ?? Number.MAX_SAFE_INTEGER;
}

function preferActiveExecution(run: ActiveRunForIssue, live: LiveRunForIssue) {
  if (run.id !== live.id || isTerminalRunStatus(live.status)) return false;
  const cause = run.execution?.cause;
  if (cause === "duet_stopping" || cause === "muse_stopping") return true;
  if (live.execution?.phase !== "waiting_for_provider"
    || run.execution?.lastConfirmedActivityAt !== live.execution.lastConfirmedActivityAt) return false;
  const prior = live.execution.cause;
  return (cause === "muse_claimed" && prior === "muse_offer_presented")
    || ((cause === "muse_claimed" || cause === "muse_offer_presented") && (!prior || prior === "muse_receiver_wait"));
}

export function excludeSettledIssueRuns(
  activeRun: ActiveRunForIssue | null,
  liveRuns: LiveRunForIssue[] | undefined,
  history: readonly { runId: string; status: string }[],
) {
  let runs = liveRuns ?? [];
  if (activeRun?.execution?.cause) {
    const index = runs.findIndex(run => preferActiveExecution(activeRun, run));
    if (index >= 0) {
      runs = runs.slice();
      runs[index] = { ...runs[index], execution: activeRun.execution };
    }
  }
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
  const live = liveRuns?.find((run) => run.id === runId);
  if (activeRun?.id === runId && (!live || preferActiveExecution(activeRun, live))) return activeRun;
  return live ?? null;
}
