import type { HeartbeatRun } from "@paperclipai/shared";

export const RUN_FILTERS = ["All", "Running", "Failed", "Done"] as const;
export type RunFilter = (typeof RUN_FILTERS)[number];
type RunStatus = HeartbeatRun["status"];

export function matchesRunFilter(status: RunStatus, filter: RunFilter): boolean {
  switch (filter) {
    case "All": return true;
    case "Running": return status === "running" || status === "queued" || status === "scheduled_retry";
    case "Failed": return status === "failed" || status === "timed_out" || status === "interrupted";
    case "Done": return status === "succeeded";
  }
}

export function runTaskId(run: Pick<HeartbeatRun, "issueId" | "contextSnapshot" | "redacted">): string | undefined {
  if (run.redacted) return undefined;
  const id = run.issueId ?? run.contextSnapshot?.issueId ?? run.contextSnapshot?.taskId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function currentWeekStart(now = new Date()): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  return start;
}

export function summarizeWeekRuns(
  runs: readonly Pick<HeartbeatRun, "createdAt">[],
  weekStart: Date,
  limit: number,
) {
  const count = runs.filter((run) => new Date(run.createdAt) >= weekStart).length;
  return { count, isLowerBound: runs.length >= limit && count === runs.length };
}
