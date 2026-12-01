import type { ActivityEvent, AttentionItem, Issue, Project } from "@paperclipai/shared";

/**
 * Pure helpers for the bet-shaped Projects list and project page. A project
 * stands in for one of the prototype's "bets": it has a state, a cycle, a
 * budget (its stake), what it has spent and what it waits on.
 */

/** Colour carries meaning only: amber waits on a person, blue is live, green done, red failed. */
export type BetTone = "held" | "live" | "done" | "failed" | "idle";

export interface ProjectBetState {
  tone: BetTone;
  label: string;
  /** Lower ranks sort first: what needs a person comes before what runs by itself. */
  rank: number;
  /** Finished work: completed, cancelled or archived. */
  finished: boolean;
}

type ProjectStateInput = Pick<Project, "status" | "pauseReason" | "pausedAt" | "archivedAt">;

export function projectBetState(
  project: ProjectStateInput,
  facts: { waitingCount: number; overBudget: boolean },
): ProjectBetState {
  if (project.archivedAt) return { tone: "idle", label: "Archived", rank: 7, finished: true };
  if (project.status === "completed") return { tone: "done", label: "Completed", rank: 5, finished: true };
  if (project.status === "cancelled") return { tone: "idle", label: "Cancelled", rank: 6, finished: true };
  if (facts.waitingCount > 0) return { tone: "held", label: "Waiting on you", rank: 0, finished: false };
  if (project.pauseReason === "budget") return { tone: "failed", label: "Paused by budget", rank: 1, finished: false };
  if (facts.overBudget) return { tone: "failed", label: "Over budget", rank: 1, finished: false };
  if (project.pausedAt) return { tone: "idle", label: "Paused", rank: 3, finished: false };
  if (project.status === "in_progress") return { tone: "live", label: "In progress", rank: 2, finished: false };
  if (project.status === "planned") return { tone: "idle", label: "Planned", rank: 3, finished: false };
  return { tone: "idle", label: "Backlog", rank: 4, finished: false };
}

/**
 * Paperclip projects have no cycle field. The closest real one is the target
 * date, so a project's cycle is the calendar month of its target date.
 */
export interface ProjectCycle {
  key: string;
  /** "December 2026", or "No target date". */
  label: string;
  /** "this month", "next month", "last month", or null. */
  relation: string | null;
  /** Months since year 0; projects without a target date sort last. */
  order: number;
}

const NO_CYCLE: ProjectCycle = { key: "none", label: "No target date", relation: null, order: Number.POSITIVE_INFINITY };

function monthOrder(year: number, monthIndex: number) {
  return year * 12 + monthIndex;
}

/** Reads the calendar date as written, so "2026-12-01" never slips into November in a western time zone. */
export function parseTargetDate(value: string | null | undefined): { year: number; monthIndex: number; day: number } | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match) return { year: Number(match[1]), monthIndex: Number(match[2]) - 1, day: Number(match[3]) };
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return { year: date.getFullYear(), monthIndex: date.getMonth(), day: date.getDate() };
}

export function projectCycle(targetDate: string | null | undefined, now: Date = new Date()): ProjectCycle {
  const parsed = parseTargetDate(targetDate);
  if (!parsed) return NO_CYCLE;
  const order = monthOrder(parsed.year, parsed.monthIndex);
  const current = monthOrder(now.getFullYear(), now.getMonth());
  const label = new Date(Date.UTC(parsed.year, parsed.monthIndex, 1)).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const relation = order === current ? "this month" : order === current + 1 ? "next month" : order === current - 1 ? "last month" : null;
  return { key: `${parsed.year}-${String(parsed.monthIndex + 1).padStart(2, "0")}`, label, relation, order };
}

/** "Dec 12, 2026" from a target date, without time-zone drift. */
export function formatTargetDate(value: string | null | undefined): string | null {
  const parsed = parseTargetDate(value);
  if (!parsed) return null;
  return new Date(Date.UTC(parsed.year, parsed.monthIndex, parsed.day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export interface ProjectBetRow {
  project: Project;
  state: ProjectBetState;
  cycle: ProjectCycle;
  leadName: string | null;
  /** Null while spend is unknown (the cost report has not loaded or failed). */
  spentCents: number | null;
  budgetCents: number | null;
  waitingCount: number;
  taskCount: number;
}

export function isOverBudget(spentCents: number | null, budgetCents: number | null): boolean {
  return spentCents !== null && budgetCents !== null && budgetCents > 0 && spentCents > budgetCents;
}

export type ProjectSortKey = "cycle" | "name" | "status" | "lead" | "tasks" | "spent" | "updated";
export type SortDir = "asc" | "desc";

/** The direction a column sorts in when first chosen: names A to Z, cycles soonest first, numbers biggest first. */
export function defaultSortDir(key: ProjectSortKey): SortDir {
  return key === "name" || key === "lead" || key === "cycle" || key === "status" ? "asc" : "desc";
}

function compareNames(left: ProjectBetRow, right: ProjectBetRow) {
  const diff = left.project.name.localeCompare(right.project.name, undefined, { sensitivity: "base" });
  return diff !== 0 ? diff : left.project.id.localeCompare(right.project.id);
}

function time(value: Date | string | null | undefined) {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function targetDay(row: ProjectBetRow) {
  const parsed = parseTargetDate(row.project.targetDate);
  return parsed ? monthOrder(parsed.year, parsed.monthIndex) * 32 + parsed.day : Number.POSITIVE_INFINITY;
}

/** Missing values (no lead, unknown spend, no target date) always sort last, whatever the direction. */
function compareNullable(left: number | string | null, right: number | string | null, dir: SortDir) {
  const leftMissing = left === null || left === Number.POSITIVE_INFINITY;
  const rightMissing = right === null || right === Number.POSITIVE_INFINITY;
  if (leftMissing && rightMissing) return 0;
  if (leftMissing) return 1;
  if (rightMissing) return -1;
  const diff = typeof left === "string" && typeof right === "string"
    ? left.localeCompare(right, undefined, { sensitivity: "base" })
    : (left as number) - (right as number);
  return dir === "asc" ? diff : -diff;
}

export function sortProjectBetRows(rows: ProjectBetRow[], key: ProjectSortKey, dir: SortDir): ProjectBetRow[] {
  return [...rows].sort((left, right) => {
    let diff = 0;
    if (key === "name") diff = dir === "asc" ? compareNames(left, right) : -compareNames(left, right);
    else if (key === "cycle") diff = compareNullable(targetDay(left), targetDay(right), dir);
    else if (key === "status") diff = dir === "asc" ? left.state.rank - right.state.rank : right.state.rank - left.state.rank;
    else if (key === "lead") diff = compareNullable(left.leadName, right.leadName, dir);
    else if (key === "tasks") diff = dir === "asc" ? left.taskCount - right.taskCount : right.taskCount - left.taskCount;
    else if (key === "spent") diff = compareNullable(left.spentCents, right.spentCents, dir);
    else diff = dir === "asc"
      ? time(left.project.updatedAt) - time(right.project.updatedAt)
      : time(right.project.updatedAt) - time(left.project.updatedAt);
    return diff !== 0 ? diff : compareNames(left, right);
  });
}

export type ProjectGroupKey = "cycle" | "status" | "none";

export interface ProjectBetGroup {
  key: string;
  label: string;
  /** Short words after the label, such as "this month". */
  note: string | null;
  rows: ProjectBetRow[];
}

export function groupProjectBetRows(rows: ProjectBetRow[], group: ProjectGroupKey): ProjectBetGroup[] {
  if (group === "none") return rows.length ? [{ key: "all", label: "All projects", note: null, rows }] : [];
  const groups = new Map<string, ProjectBetGroup & { order: number }>();
  for (const row of rows) {
    const key = group === "cycle" ? row.cycle.key : row.state.label;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
      continue;
    }
    groups.set(key, group === "cycle"
      ? { key, label: row.cycle.label, note: row.cycle.relation, order: row.cycle.order, rows: [row] }
      : { key, label: row.state.label, note: null, order: row.state.rank, rows: [row] });
  }
  return [...groups.values()]
    .sort((left, right) => (left.order === right.order ? 0 : left.order < right.order ? -1 : 1))
    .map(({ order: _order, ...rest }) => rest);
}

export type ProjectFilterKey = "active" | "finished" | "all";

export function filterProjectBetRows(rows: ProjectBetRow[], filter: ProjectFilterKey): ProjectBetRow[] {
  if (filter === "all") return rows;
  return rows.filter((row) => (filter === "finished" ? row.state.finished : !row.state.finished));
}

/** Counts each attention obligation once: evidence cards fold into their lead. */
export function leadAttentionItems(items: readonly AttentionItem[] | null | undefined): AttentionItem[] {
  return (items ?? []).filter((item) => !item.obligationLeadId || item.obligationLeadId === item.id);
}

export function attentionCountsByProject(items: readonly AttentionItem[] | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of leadAttentionItems(items)) {
    const projectId = item.project?.id;
    if (!projectId) continue;
    counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  }
  return counts;
}

/* ── Project page ── */

export function issueStatusTone(status: string): BetTone {
  if (status === "in_progress") return "live";
  if (status === "in_review") return "held";
  if (status === "blocked") return "failed";
  if (status === "done") return "done";
  return "idle";
}

/** "in_review" to "In review". */
export function issueStatusLabel(status: string): string {
  const words = status.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Cancelled tasks leave the count, like the prototype's canceled issues. */
export function issueProgress(issues: readonly Pick<Issue, "status">[]): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const issue of issues) {
    if (issue.status === "cancelled") continue;
    total += 1;
    if (issue.status === "done") done += 1;
  }
  return { done, total };
}

const ISSUE_RAIL_ORDER: Record<string, number> = {
  blocked: 0,
  in_review: 1,
  in_progress: 2,
  todo: 3,
  backlog: 4,
  done: 5,
  cancelled: 6,
};

/** Open work first (blocked and in review before running), then the newest finished work. */
export function railIssues<T extends Pick<Issue, "status" | "updatedAt">>(issues: readonly T[]): T[] {
  return [...issues].sort((left, right) => {
    const diff = (ISSUE_RAIL_ORDER[left.status] ?? 9) - (ISSUE_RAIL_ORDER[right.status] ?? 9);
    return diff !== 0 ? diff : time(right.updatedAt) - time(left.updatedAt);
  });
}

export interface BetActivityEntry {
  id: string;
  tone: BetTone;
  text: string;
  at: Date;
  href: string | null;
}

type ActivityIssue = Pick<Issue, "id" | "identifier" | "title" | "createdAt" | "startedAt" | "completedAt" | "cancelledAt">;

function issueName(issue: ActivityIssue) {
  return issue.identifier ? `${issue.identifier} ${issue.title}` : issue.title;
}

function validDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * One feed, newest first: what waits on you, what the project's tasks did
 * (created, started, done, cancelled) and changes to the project itself.
 */
export function buildProjectActivity({
  issues,
  events,
  attention,
  describeEvent,
  issueHref,
}: {
  issues: readonly ActivityIssue[];
  events: readonly ActivityEvent[];
  attention: readonly AttentionItem[];
  describeEvent: (event: ActivityEvent) => string;
  issueHref: (issue: ActivityIssue) => string;
}): BetActivityEntry[] {
  const entries: BetActivityEntry[] = [];
  for (const item of attention) {
    const at = validDate(item.activityAt) ?? validDate(item.createdAt);
    if (!at) continue;
    const title = item.subject.title ?? item.whyNow;
    entries.push({ id: `attention:${item.id}`, tone: "held", text: `Asked you: ${title}`, at, href: item.subject.href ?? item.relatedIssue?.href ?? null });
  }
  for (const issue of issues) {
    const href = issueHref(issue);
    const created = validDate(issue.createdAt);
    const started = validDate(issue.startedAt);
    const completed = validDate(issue.completedAt);
    const cancelled = validDate(issue.cancelledAt);
    if (created) entries.push({ id: `issue:${issue.id}:created`, tone: "idle", text: `Created ${issueName(issue)}`, at: created, href });
    if (started) entries.push({ id: `issue:${issue.id}:started`, tone: "live", text: `Started ${issueName(issue)}`, at: started, href });
    if (completed) entries.push({ id: `issue:${issue.id}:done`, tone: "done", text: `Finished ${issueName(issue)}`, at: completed, href });
    if (cancelled) entries.push({ id: `issue:${issue.id}:cancelled`, tone: "idle", text: `Cancelled ${issueName(issue)}`, at: cancelled, href });
  }
  for (const event of events) {
    const at = validDate(event.createdAt);
    if (!at) continue;
    entries.push({ id: `event:${event.id}`, tone: "idle", text: describeEvent(event), at, href: null });
  }
  return entries.sort((left, right) => right.at.getTime() - left.at.getTime());
}

export function plural(count: number, word: string, pluralWord = `${word}s`) {
  return `${count} ${count === 1 ? word : pluralWord}`;
}
