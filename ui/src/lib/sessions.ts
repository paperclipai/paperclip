import type { Agent, Issue, IssueStatus } from "@paperclipai/shared";

/**
 * Sessions are a view over tasks, not a separate record.
 *
 * A session is one work thread between the signed-in person and an agent:
 * a task the person touched (created, commented on, assigned or read) that
 * an agent owns or converses on. Its conversation is the task's chat thread,
 * its status is the task status, flagged is the person's task pin, archived
 * is the person's inbox archive, and labels are task labels.
 *
 * Status filters map Paperclip's task statuses onto the Craft-style list:
 *   Backlog      → backlog
 *   Todo         → todo
 *   In progress  → in_progress
 *   Needs review → in_review, blocked (both wait on a person)
 *   Done         → done
 *   Cancelled    → cancelled
 */
export const SESSION_STATUS_FILTERS = [
  { id: "backlog", label: "Backlog", statuses: ["backlog"], glyph: "backlog" },
  { id: "todo", label: "Todo", statuses: ["todo"], glyph: "todo" },
  { id: "in_progress", label: "In progress", statuses: ["in_progress"], glyph: "in_progress" },
  { id: "needs_review", label: "Needs review", statuses: ["in_review", "blocked"], glyph: "in_review" },
  { id: "done", label: "Done", statuses: ["done"], glyph: "done" },
  { id: "cancelled", label: "Cancelled", statuses: ["cancelled"], glyph: "cancelled" },
] as const satisfies readonly { id: string; label: string; statuses: readonly IssueStatus[]; glyph: string }[];

export type SessionStatusFilterId = (typeof SESSION_STATUS_FILTERS)[number]["id"];
export type SessionFilterId = "all" | SessionStatusFilterId | "flagged" | "archived";

const FILTER_IDS = new Set<string>(["all", "flagged", "archived", ...SESSION_STATUS_FILTERS.map((filter) => filter.id)]);

export function parseSessionFilter(value: string | null | undefined): SessionFilterId {
  return value && FILTER_IDS.has(value) ? (value as SessionFilterId) : "all";
}

export function sessionFilterLabel(filter: SessionFilterId): string {
  if (filter === "all") return "All sessions";
  if (filter === "flagged") return "Flagged";
  if (filter === "archived") return "Archived";
  return SESSION_STATUS_FILTERS.find((item) => item.id === filter)!.label;
}

/** The agent a session is with: the assignee, or the agent a chat is held with. */
export function sessionAgentId(issue: Pick<Issue, "assigneeAgentId" | "conversationAgentId">): string | null {
  return issue.assigneeAgentId ?? issue.conversationAgentId ?? null;
}

export function isSessionIssue(issue: Pick<Issue, "assigneeAgentId" | "conversationAgentId" | "hiddenAt">): boolean {
  return !issue.hiddenAt && sessionAgentId(issue) !== null;
}

export function sessionStatusFilterFor(status: string): SessionStatusFilterId | null {
  return SESSION_STATUS_FILTERS.find((filter) => (filter.statuses as readonly string[]).includes(status))?.id ?? null;
}

/** Same key the sidebar uses to pin a task, so Flagged and pinned stay one list. */
export function sessionFlagKey(issue: Pick<Issue, "companyId" | "id">): string {
  return `task:${issue.companyId}:${issue.id}`;
}

export interface SessionFilterState {
  filter: SessionFilterId;
  labelId?: string | null;
  agentId?: string | null;
}

/** Applies status/flag, label and agent filters. Archived rows arrive from their own query. */
export function filterSessions<T extends Issue>(sessions: readonly T[], state: SessionFilterState, flagged: ReadonlySet<string>): T[] {
  const status = SESSION_STATUS_FILTERS.find((item) => item.id === state.filter);
  return sessions.filter((issue) => {
    if (status && !(status.statuses as readonly string[]).includes(issue.status)) return false;
    if (state.filter === "flagged" && !flagged.has(sessionFlagKey(issue))) return false;
    if (state.labelId && !(issue.labelIds ?? issue.labels?.map((label) => label.id) ?? []).includes(state.labelId)) return false;
    if (state.agentId && sessionAgentId(issue) !== state.agentId) return false;
    return true;
  });
}

export function countSessions(sessions: readonly Issue[], flagged: ReadonlySet<string>): Record<Exclude<SessionFilterId, "archived">, number> {
  const counts = { all: sessions.length, flagged: 0 } as Record<Exclude<SessionFilterId, "archived">, number>;
  for (const filter of SESSION_STATUS_FILTERS) counts[filter.id] = 0;
  for (const issue of sessions) {
    const bucket = sessionStatusFilterFor(issue.status);
    if (bucket) counts[bucket] += 1;
    if (flagged.has(sessionFlagKey(issue))) counts.flagged += 1;
  }
  return counts;
}

export function sessionActivityAt(issue: Pick<Issue, "lastActivityAt" | "updatedAt">): Date {
  return new Date(issue.lastActivityAt ?? issue.updatedAt);
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** "Today", "Yesterday", then "Nov 29" (with the year once it is not this year). */
export function sessionDayLabel(date: Date, now: Date): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

export interface SessionDayGroup<T> {
  label: string;
  sessions: T[];
}

/** Newest first, grouped by local calendar day. */
export function groupSessionsByDay<T extends Pick<Issue, "id" | "lastActivityAt" | "updatedAt">>(sessions: readonly T[], now: Date): SessionDayGroup<T>[] {
  const sorted = [...sessions].sort((a, b) => sessionActivityAt(b).getTime() - sessionActivityAt(a).getTime() || a.id.localeCompare(b.id));
  const groups: SessionDayGroup<T>[] = [];
  for (const session of sorted) {
    const label = sessionDayLabel(sessionActivityAt(session), now);
    const last = groups.at(-1);
    if (last?.label === label) last.sessions.push(session);
    else groups.push({ label, sessions: [session] });
  }
  return groups;
}

/** Compact age: 0s, 12m, 3h, 2d, 5w. */
export function formatSessionAge(date: Date, now: Date): string {
  const seconds = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

function usable(agent: Agent) {
  return agent.status !== "terminated" && agent.status !== "pending_approval";
}

/**
 * New sessions start with the agent of the most recent session, then the
 * Chief of Staff, then the first agent on the roster.
 */
export function pickDefaultSessionAgent(agents: readonly Agent[], sessions: readonly Issue[]): Agent | null {
  const active = agents.filter(usable);
  const latest = [...sessions].sort((a, b) => sessionActivityAt(b).getTime() - sessionActivityAt(a).getTime())
    .map(sessionAgentId)
    .find((id) => id && active.some((agent) => agent.id === id));
  if (latest) return active.find((agent) => agent.id === latest)!;
  const chief = active.find((agent) => /chief of staff/i.test(agent.name) || /chief of staff/i.test(agent.title ?? ""));
  return chief ?? active[0] ?? null;
}
