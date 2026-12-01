import type { CompactIssue } from "@paperclipai/shared";
import { formatCents } from "../../lib/utils";

/**
 * Pure data shaping for the Overview page: which tasks count as done in a
 * range, how long they took, and what the range cost. Kept free of React and
 * fetching so the numbers can be tested on their own.
 */

export type OverviewRange = "today" | "7d" | "30d";

export const OVERVIEW_RANGES: ReadonlyArray<{ value: OverviewRange; label: string }> = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];

/** How the comparison line names the window before the selected one. */
const PREVIOUS_LABEL: Record<OverviewRange, string> = {
  today: "yesterday",
  "7d": "the 7 days before",
  "30d": "the 30 days before",
};

export interface OverviewBounds {
  /** Start of the selected range. */
  start: Date;
  /** Start of the equally long window just before it. */
  previousStart: Date;
  /** End of the selected range (now). */
  end: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function overviewBounds(range: OverviewRange, now: Date = new Date()): OverviewBounds {
  const end = new Date(now.getTime());
  if (range === "today") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const previousStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return { start, previousStart, end };
  }
  const days = range === "7d" ? 7 : 30;
  return {
    start: new Date(end.getTime() - days * DAY_MS),
    previousStart: new Date(end.getTime() - 2 * days * DAY_MS),
    end,
  };
}

/** One finished task as the Overview shows it. */
export interface OverviewDoneTask {
  id: string;
  identifier: string | null;
  title: string;
  /** When it was marked done (falls back to the last update for old rows). */
  completedAt: Date;
  /** From the first start of work to done; null when the task never recorded a start. */
  durationMs: number | null;
  costUnpriced?: boolean;
  assigneeAgentId: string | null;
  projectId: string | null;
  /** The task carried a review policy, so it went through review before done. */
  reviewed: boolean;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Conversations (chat and channel scope) are not tasks; leave them out of the counts. */
export function isCountableTask(issue: Pick<CompactIssue, "scope" | "status">): boolean {
  return issue.status === "done" && issue.scope !== "chat" && issue.scope !== "channel";
}

export function toDoneTask(issue: CompactIssue): OverviewDoneTask | null {
  if (!isCountableTask(issue)) return null;
  const completedAt = toDate(issue.completedAt) ?? toDate(issue.updatedAt);
  if (!completedAt) return null;
  const startedAt = toDate(issue.startedAt);
  const durationMs = startedAt ? Math.max(0, completedAt.getTime() - startedAt.getTime()) : null;
  return {
    id: issue.id,
    identifier: issue.identifier ?? null,
    title: issue.title,
    completedAt,
    durationMs,
    costUnpriced: issue.costUnpriced,
    assigneeAgentId: issue.assigneeAgentId ?? null,
    projectId: issue.projectId ?? null,
    reviewed: issue.reviewPolicy != null,
  };
}

export function toDoneTasks(issues: readonly CompactIssue[]): OverviewDoneTask[] {
  const seen = new Set<string>();
  const tasks: OverviewDoneTask[] = [];
  for (const issue of issues) {
    if (seen.has(issue.id)) continue;
    seen.add(issue.id);
    const task = toDoneTask(issue);
    if (task) tasks.push(task);
  }
  return tasks.sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());
}

export interface OverviewFilter {
  agentIds: string[];
  projectIds: string[];
}

export const EMPTY_OVERVIEW_FILTER: OverviewFilter = { agentIds: [], projectIds: [] };

export function isFilterActive(filter: OverviewFilter): boolean {
  return filter.agentIds.length > 0 || filter.projectIds.length > 0;
}

export function matchesFilter(task: OverviewDoneTask, filter: OverviewFilter): boolean {
  if (filter.agentIds.length > 0 && (!task.assigneeAgentId || !filter.agentIds.includes(task.assigneeAgentId))) return false;
  if (filter.projectIds.length > 0 && (!task.projectId || !filter.projectIds.includes(task.projectId))) return false;
  return true;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export interface OverviewSummary {
  /** Done tasks in the selected range that match the filter, newest first. */
  current: OverviewDoneTask[];
  /** Matching done tasks in the window just before. */
  previousCount: number;
  reviewedCount: number;
  medianDurationMs: number | null;
  longest: OverviewDoneTask | null;
}

export function summarizeDone(
  tasks: readonly OverviewDoneTask[],
  bounds: OverviewBounds,
  filter: OverviewFilter = EMPTY_OVERVIEW_FILTER,
): OverviewSummary {
  const start = bounds.start.getTime();
  const previousStart = bounds.previousStart.getTime();
  const end = bounds.end.getTime();
  const current: OverviewDoneTask[] = [];
  let previousCount = 0;
  for (const task of tasks) {
    if (!matchesFilter(task, filter)) continue;
    const at = task.completedAt.getTime();
    if (at >= start && at <= end) current.push(task);
    else if (at >= previousStart && at < start) previousCount += 1;
  }
  const durations = current.map((task) => task.durationMs).filter((ms): ms is number => ms !== null);
  let longest: OverviewDoneTask | null = null;
  for (const task of current) {
    if (task.durationMs === null) continue;
    if (!longest || task.durationMs > (longest.durationMs ?? 0)) longest = task;
  }
  return {
    current,
    previousCount,
    reviewedCount: current.filter((task) => task.reviewed).length,
    medianDurationMs: median(durations),
    longest,
  };
}

export function countComparison(current: number, previous: number, range: OverviewRange): string {
  const diff = current - previous;
  const window = PREVIOUS_LABEL[range];
  if (diff === 0) return `Same as ${window}`;
  return `${Math.abs(diff)} ${diff > 0 ? "more" : "fewer"} than ${window}`;
}

export function costComparison(currentCents: number, previousCents: number, range: OverviewRange): string {
  const diff = Math.round(currentCents - previousCents);
  const window = PREVIOUS_LABEL[range];
  if (diff === 0) return `Same as ${window}`;
  return `${formatCents(Math.abs(diff))} ${diff > 0 ? "more" : "less"} than ${window}`;
}

/** A compact duration: "<1m", "41m", "1h 12m", "2d 3h". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "–";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Spend for the chosen agents or projects; null when it cannot be split that way. */
export function filteredSpendCents(
  filter: OverviewFilter,
  byAgent: ReadonlyArray<{ agentId: string | null; costCents: number }> | undefined,
  byProject: ReadonlyArray<{ projectId: string | null; costCents: number }> | undefined,
): number | null {
  const hasAgents = filter.agentIds.length > 0;
  const hasProjects = filter.projectIds.length > 0;
  if (hasAgents && hasProjects) return null;
  if (hasAgents) {
    if (!byAgent) return null;
    return byAgent.filter((row) => row.agentId && filter.agentIds.includes(row.agentId)).reduce((sum, row) => sum + row.costCents, 0);
  }
  if (hasProjects) {
    if (!byProject) return null;
    return byProject.filter((row) => row.projectId && filter.projectIds.includes(row.projectId)).reduce((sum, row) => sum + row.costCents, 0);
  }
  return null;
}

export type DoneSort = "recent" | "time" | "cost";

export function sortDoneRows<T extends OverviewDoneTask>(
  rows: readonly T[],
  sort: DoneSort,
  costCentsById: ReadonlyMap<string, number>,
): T[] {
  const copy = [...rows];
  if (sort === "time") return copy.sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1));
  if (sort === "cost") return copy.sort((a, b) => (costCentsById.get(b.id) ?? -1) - (costCentsById.get(a.id) ?? -1));
  return copy.sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());
}
