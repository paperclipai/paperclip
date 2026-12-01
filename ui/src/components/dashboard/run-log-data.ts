import { normalizeIssueIdentifier, type CompactIssue, type HeartbeatRun } from "@paperclipai/shared";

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

type RunTitleFields = Pick<HeartbeatRun, "redacted" | "contextSnapshot" | "invocationSource">;
type RunTaskFields = Pick<CompactIssue, "title" | "identifier" | "scope">;

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function readableTitle(value: unknown): string | undefined {
  const title = typeof value === "string" ? value.trim() : "";
  return title && !UUID.test(title) ? title : undefined;
}

export function runTaskTitle(run: RunTitleFields, issue?: RunTaskFields, agentName?: string): string {
  if (run.redacted) return "Private task";

  const taskKey = readableTitle(run.contextSnapshot?.taskKey);
  const identifier = readableTitle(issue?.identifier) ?? readableTitle(run.contextSnapshot?.issueIdentifier)
    ?? (taskKey ? normalizeIssueIdentifier(taskKey) : null);
  const title = readableTitle(issue?.title) ?? identifier;
  if (title) return title;

  const wakeSource = run.contextSnapshot?.wakeSource;
  const isChat = issue?.scope === "chat" || issue?.scope === "channel"
    || (typeof wakeSource === "string" && wakeSource.startsWith("chat:"));
  const kind = isChat ? "chat run" : {
    timer: "heartbeat",
    assignment: "assignment run",
    on_demand: "on-demand run",
    automation: "automation run",
  }[run.invocationSource] ?? "run";
  return `${readableTitle(agentName) ?? "Agent"} · ${kind}`;
}

type RunNumberFields = Pick<HeartbeatRun, "id" | "issueId" | "contextSnapshot" | "redacted" | "startedAt" | "createdAt">;

export function runStartTime(run: Pick<HeartbeatRun, "startedAt" | "createdAt">): number {
  return new Date(run.startedAt ?? run.createdAt).getTime();
}

/** Number each task across the loaded window, before filters and pagination. */
export function numberTaskRuns(runs: readonly RunNumberFields[]): Map<string, number> {
  const numbers = new Map<string, number>();
  const counts = new Map<string, number>();
  const ordered = [...runs].sort((a, b) => runStartTime(a) - runStartTime(b)
    || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    || a.id.localeCompare(b.id));
  for (const run of ordered) {
    const taskId = runTaskId(run);
    if (!taskId) continue;
    const count = (counts.get(taskId) ?? 0) + 1;
    counts.set(taskId, count);
    numbers.set(run.id, count);
  }
  return numbers;
}
