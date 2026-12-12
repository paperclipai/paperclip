import type { InboxTab } from "./inbox";
import type { IssueFilterState } from "./issue-filters";

/**
 * The single view registry behind the merged Tasks surface (PAP-670).
 *
 * Inbox stopped being its own nav row and its five tabs became views inside
 * Tasks, alongside the status presets that used to live only inside the task
 * list's filter popover. Every view is addressed as `/issues?view=<key>`.
 *
 * Each view declares which surface renders it:
 *   - `inbox`  — the attention-ordered inbox list (unread state, archive,
 *                date groups, mixed approval/failed-run/join-request rows).
 *   - `issues` — the task collection list (board/list modes, filters, columns).
 *
 * Views are *not* reimplemented on the other surface: pointing a view at the
 * component that already owns those behaviours is what keeps them intact.
 */
export const TASK_VIEW_KEYS = [
  "mine",
  "unread",
  "blocked",
  "recent",
  "everything",
  "archived",
  "needs_attention",
  "all",
  "active",
  "backlog",
  "done",
] as const;

export type TaskViewKey = (typeof TASK_VIEW_KEYS)[number];
export type TaskViewSurface = "inbox" | "issues";

export interface TaskView {
  key: TaskViewKey;
  label: string;
  surface: TaskViewSurface;
  /** Which inbox tab renders this view (`inbox` surface only). */
  inboxTab?: InboxTab;
  /** Status filter applied on entry (`issues` surface only). */
  statuses?: string[];
  /** One-line description shown in the Views menu. */
  hint: string;
  coordinatorOnly?: boolean;
}

export interface TaskViewGroup {
  label: string;
  views: TaskView[];
}

export const TASK_VIEW_GROUPS: TaskViewGroup[] = [
  {
    label: "My work",
    views: [
      { key: "mine", label: "Mine", surface: "inbox", inboxTab: "mine", hint: "Assigned to you or waiting on you" },
      { key: "unread", label: "Unread", surface: "inbox", inboxTab: "unread", hint: "Tasks you touched with new activity" },
      { key: "blocked", label: "Blocked", surface: "inbox", inboxTab: "blocked", hint: "Blocked tasks, grouped by blocker" },
      { key: "recent", label: "Recent", surface: "inbox", inboxTab: "recent", hint: "Everything you touched lately" },
      { key: "everything", label: "Everything", surface: "inbox", inboxTab: "all", hint: "Tasks, approvals, failed runs and join requests" },
      { key: "archived", label: "Archived", surface: "issues", statuses: [], hint: "Tasks archived for you" },
    ],
  },
  {
    label: "Organization",
    views: [
      { key: "needs_attention", label: "Needs attention", surface: "issues", statuses: [], hint: "Tasks with pending decisions", coordinatorOnly: true },
      { key: "all", label: "All tasks", surface: "issues", statuses: [], hint: "Every task in the organization" },
      { key: "active", label: "Active", surface: "issues", statuses: ["todo", "in_progress", "monitoring", "in_review", "blocked"], hint: "Open tasks, running or not" },
      { key: "backlog", label: "Backlog", surface: "issues", statuses: ["backlog"], hint: "Not started yet" },
      { key: "done", label: "Done", surface: "issues", statuses: ["done", "cancelled"], hint: "Completed and cancelled" },
    ],
  },
];

const VIEWS_BY_KEY = new Map<TaskViewKey, TaskView>(
  TASK_VIEW_GROUPS.flatMap((group) => group.views.map((view) => [view.key, view] as const)),
);

export const DEFAULT_TASK_VIEW: TaskViewKey = "all";
export const TASK_VIEW_PARAM = "view";
export const TASK_LAST_VIEW_KEY = "paperclip:tasks:last-view";

export function isTaskViewKey(value: unknown): value is TaskViewKey {
  return typeof value === "string" && VIEWS_BY_KEY.has(value as TaskViewKey);
}

export function taskView(key: TaskViewKey): TaskView {
  return VIEWS_BY_KEY.get(key)!;
}

/** Resolves a `?view=` value, falling back to `null` so callers can pick a default. */
export function normalizeTaskViewKey(value: string | null | undefined): TaskViewKey | null {
  return isTaskViewKey(value) ? value : null;
}

export function taskViewPath(key: TaskViewKey): string {
  return `/issues?${TASK_VIEW_PARAM}=${key}`;
}

export function writeTaskStatusParams(params: URLSearchParams, statuses: readonly string[]): void {
  params.delete("status");
  for (const status of statuses) params.append("status", status);
  const preset = normalizeTaskViewKey(params.get(TASK_VIEW_PARAM));
  if (preset && preset !== "archived" && taskView(preset).surface === "issues") {
    params.set(TASK_VIEW_PARAM, "all");
  }
}

export type TaskLinkFilters = Partial<Pick<IssueFilterState, "statuses" | "assignees" | "workspaces">>;

export function writeTaskLinkFilters(params: URLSearchParams, filters: TaskLinkFilters): void {
  if (filters.statuses) writeTaskStatusParams(params, filters.statuses);
  // Only deep-linked scopes belong to the URL. Ordinary list selections stay in preferences.
  for (const [key, values] of [["assignee", filters.assignees], ["workspace", filters.workspaces]] as const) {
    if (!values || !params.has(key)) continue;
    params.delete(key);
    for (const value of values) params.append(key, value);
  }
}

/** Inbox tab → view key, for redirecting the retired `/inbox/*` URLs. */
const VIEW_BY_INBOX_TAB: Record<InboxTab, TaskViewKey> = {
  mine: "mine",
  unread: "unread",
  blocked: "blocked",
  recent: "recent",
  all: "everything",
};

export function taskViewForInboxTab(tab: string | null | undefined): TaskViewKey {
  return (tab && tab in VIEW_BY_INBOX_TAB)
    ? VIEW_BY_INBOX_TAB[tab as InboxTab]
    : DEFAULT_TASK_VIEW;
}

export function loadLastTaskView(): TaskViewKey {
  try {
    return normalizeTaskViewKey(window.localStorage.getItem(TASK_LAST_VIEW_KEY)) ?? DEFAULT_TASK_VIEW;
  } catch {
    return DEFAULT_TASK_VIEW;
  }
}

export function saveLastTaskView(key: TaskViewKey): void {
  try {
    window.localStorage.setItem(TASK_LAST_VIEW_KEY, key);
  } catch {
    /* Navigation still works without storage; the default view just returns. */
  }
}

/**
 * Query params that only the organization task list understands. A deep link
 * carrying one of these (the dashboard's "assigned to me", a workspace
 * drill-in, a search hand-off) must not land on a My-work view, so it resolves
 * to `All tasks` instead of the user's last-used view.
 */
export const ORGANIZATION_SCOPED_PARAMS = [
  "status",
  "assignee",
  "workspace",
  "participantAgentId",
  "originKind",
  "q",
] as const;

/** Resolves which view a `/issues` visit opens. */
export function resolveInitialTaskView(
  requested: string | null,
  hasOrganizationScopedParam: boolean,
  lastUsed: TaskViewKey,
): TaskViewKey {
  const explicit = normalizeTaskViewKey(requested);
  // Inbox views can't apply organization filters, so a link carrying one
  // opens All tasks rather than silently dropping the filter.
  if (hasOrganizationScopedParam && (!explicit || taskView(explicit).surface === "inbox")) return "all";
  return explicit ?? lastUsed;
}

/**
 * Extracts the raw company prefix segment from a pathname + search when the URL
 * targets the Mine inbox surface (`/inbox`, `/inbox/mine`, explicit `?view=mine`
 * or `?view=inbox`, or bare `/issues`/`/tasks` without an explicit non-Mine
 * view or organization-scoped query parameter).
 */
export function extractLikelyMineCompanyPrefix(pathname: string, search: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const prefix = parts[0]!;
  const second = parts[1];
  if (second === "inbox") {
    return parts.length === 2 || (parts.length === 3 && parts[2] === "mine") ? prefix : null;
  }
  if (parts.length === 2 && (second === "issues" || second === "tasks")) {
    const params = new URLSearchParams(search);
    const view = params.get(TASK_VIEW_PARAM);
    if (view === "mine" || view === "inbox") return prefix;
    if (view !== null) return null;
    return ORGANIZATION_SCOPED_PARAMS.some((param) => (params.get(param) ?? "").length > 0)
      ? null
      : prefix;
  }
  return null;
}

export function isLikelyMineRoute(pathname: string, search: string): boolean {
  return extractLikelyMineCompanyPrefix(pathname, search) !== null;
}
