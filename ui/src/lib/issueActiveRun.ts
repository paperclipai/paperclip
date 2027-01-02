import type { Issue } from "@paperclipai/shared";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";
import { isTerminalRunStatus } from "./heartbeat-run-cache";
import { preferDuetExecution } from "./duet-run";
import { preferMuseExecution } from "./muse-offer";

export function issueRunQueueOrder(run: Pick<ActiveRunForIssue, "status" | "execution">) {
  if (run.status === "running") return 0;
  return run.execution?.agentQueue?.position ?? Number.MAX_SAFE_INTEGER;
}

type FresherRunRead = "active" | "live";

function preferActiveExecution(run: ActiveRunForIssue, live: LiveRunForIssue, fresher?: FresherRunRead) {
  if (run.id !== live.id || isTerminalRunStatus(live.status)) return false;
  return preferDuetExecution(run, live, fresher) || preferMuseExecution(run.execution, live.execution);
}

export function excludeSettledIssueRuns(
  activeRun: ActiveRunForIssue | null,
  liveRuns: LiveRunForIssue[] | undefined,
  history: readonly { runId: string; status: string }[],
  fresher?: FresherRunRead,
) {
  let runs = liveRuns ?? [];
  if (activeRun?.execution?.cause || activeRun?.execution?.manualPickup) {
    const index = runs.findIndex(run => preferActiveExecution(activeRun, run, fresher));
    if (index >= 0) {
      const live = runs[index];
      const promoted = live.status === "queued" && activeRun.status === "running";
      runs = runs.slice();
      runs[index] = {
        ...live,
        ...(promoted && {
          status: activeRun.status,
          startedAt: activeRun.startedAt instanceof Date ? activeRun.startedAt.toISOString() : activeRun.startedAt,
        }),
        execution: activeRun.execution,
      };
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
  fresher?: FresherRunRead,
): ActiveRunForIssue | null {
  if (!shouldTrackIssueActiveRun(issue)) return null;
  // The active-run query stops polling while the live-run list is populated.
  // Prefer the task's current execution identity when its cached run is stale.
  const runId = issue?.executionRunId ?? activeRun?.id;
  if (!runId) return null;
  const live = liveRuns?.find((run) => run.id === runId);
  if (activeRun?.id === runId && (!live || preferActiveExecution(activeRun, live, fresher))) return activeRun;
  return live ?? null;
}
