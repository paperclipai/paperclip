import type { InboxTab } from "./inbox";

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
export const COORDINATOR_TASK_VIEW_V2_PREFIX = "paperclip:coordinator-task-view:v2";
export const COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX = "paperclip:task-list-view:v1:coordinator:";
export const SELECTED_COMPANY_STORAGE_KEY = "paperclip.selectedCompanyId";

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

export type BareIssuesViewStorage = Pick<Storage, "getItem"> &
  Partial<Pick<Storage, "length" | "key">>;

export interface ResolveStoredBareIssuesViewOptions {
  storage?: BareIssuesViewStorage | null;
  companyId?: string | null;
  userId?: string | null;
  coordinatorEnabled?: boolean;
  combinedInboxTasksEnabled?: boolean;
}

function defaultBrowserStorage(): BareIssuesViewStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
    return null;
  } catch {
    return null;
  }
}

function mapLegacyCoordinatorTaskListView(value: string | null | undefined): TaskViewKey | null {
  switch (value) {
    case "inbox":
      return "mine";
    case "blocked":
      return "needs_attention";
    case "unread":
      return "unread";
    case "all":
      return "all";
    default:
      return null;
  }
}

/**
 * Resolves which view a bare `/issues` or `/tasks` navigation will land on from
 * stored preferences, defaulting to `DEFAULT_TASK_VIEW` (`"all"`).
 */
export function resolveStoredBareIssuesView(
  options?: ResolveStoredBareIssuesViewOptions,
): TaskViewKey {
  const storage = options && "storage" in options ? options.storage : defaultBrowserStorage();
  if (!storage) return DEFAULT_TASK_VIEW;
  try {
    if (options?.coordinatorEnabled === false) {
      if (options.combinedInboxTasksEnabled === false) return DEFAULT_TASK_VIEW;
      return normalizeTaskViewKey(storage.getItem(TASK_LAST_VIEW_KEY)) ?? DEFAULT_TASK_VIEW;
    }

    const targetCompanyId = options?.companyId ?? storage.getItem(SELECTED_COMPANY_STORAGE_KEY) ?? null;
    const targetUserId = options?.userId ?? null;

    if (targetCompanyId && targetUserId) {
      const v2Key = JSON.stringify([COORDINATOR_TASK_VIEW_V2_PREFIX, targetCompanyId, targetUserId]);
      const savedV2 = normalizeTaskViewKey(storage.getItem(v2Key));
      if (savedV2) return savedV2;
      const legacyKey = `${COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX}${encodeURIComponent(targetUserId)}`;
      const savedLegacy = mapLegacyCoordinatorTaskListView(storage.getItem(legacyKey));
      if (savedLegacy) return savedLegacy;
      if (options?.coordinatorEnabled === true) return DEFAULT_TASK_VIEW;
    } else if (typeof storage.length === "number" && typeof storage.key === "function") {
      const v2Prefix = `["${COORDINATOR_TASK_VIEW_V2_PREFIX}",`;
      const matchedV2 = new Set<TaskViewKey>();
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key || !key.startsWith(v2Prefix)) continue;
        try {
          const parsed = JSON.parse(key);
          if (
            Array.isArray(parsed)
            && parsed[0] === COORDINATOR_TASK_VIEW_V2_PREFIX
            && (!targetCompanyId || parsed[1] === targetCompanyId)
            && (!targetUserId || parsed[2] === targetUserId)
          ) {
            const view = normalizeTaskViewKey(storage.getItem(key));
            if (view) matchedV2.add(view);
          }
        } catch {
          /* Ignore malformed storage keys. */
        }
      }
      if (matchedV2.size === 1) return [...matchedV2][0]!;
      if (matchedV2.size > 1) return DEFAULT_TASK_VIEW;

      if (targetUserId) {
        const legacyKey = `${COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX}${encodeURIComponent(targetUserId)}`;
        const savedLegacy = mapLegacyCoordinatorTaskListView(storage.getItem(legacyKey));
        if (savedLegacy) return savedLegacy;
      } else {
        const matchedV1 = new Set<TaskViewKey>();
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (!key || !key.startsWith(COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX)) continue;
          const view = mapLegacyCoordinatorTaskListView(storage.getItem(key));
          if (view) matchedV1.add(view);
        }
        if (matchedV1.size === 1) return [...matchedV1][0]!;
        if (matchedV1.size > 1) return DEFAULT_TASK_VIEW;
      }

      if (options?.coordinatorEnabled === true) return DEFAULT_TASK_VIEW;
    } else if (targetUserId) {
      const legacyKey = `${COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX}${encodeURIComponent(targetUserId)}`;
      const savedLegacy = mapLegacyCoordinatorTaskListView(storage.getItem(legacyKey));
      if (savedLegacy) return savedLegacy;
      if (options?.coordinatorEnabled === true) return DEFAULT_TASK_VIEW;
    } else if (options?.coordinatorEnabled === true) {
      return DEFAULT_TASK_VIEW;
    }

    if (options?.combinedInboxTasksEnabled === false) return DEFAULT_TASK_VIEW;
    return normalizeTaskViewKey(storage.getItem(TASK_LAST_VIEW_KEY)) ?? DEFAULT_TASK_VIEW;
  } catch {
    return DEFAULT_TASK_VIEW;
  }
}

/**
 * Extracts the raw company prefix segment from a pathname + search when the URL
 * targets the Mine inbox surface (`/inbox`, `/inbox/mine`, explicit `?view=mine`
 * or `?view=inbox`, or bare `/issues`/`/tasks` whose stored view resolves to
 * `"mine"` without an organization-scoped query parameter).
 */
export function extractLikelyMineCompanyPrefix(
  pathname: string,
  search: string,
  options?: ResolveStoredBareIssuesViewOptions,
): string | null {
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
    if (ORGANIZATION_SCOPED_PARAMS.some((param) => (params.get(param) ?? "").length > 0)) {
      return null;
    }
    return resolveStoredBareIssuesView(options) === "mine" ? prefix : null;
  }
  return null;
}

export function isLikelyMineRoute(
  pathname: string,
  search: string,
  options?: ResolveStoredBareIssuesViewOptions,
): boolean {
  return extractLikelyMineCompanyPrefix(pathname, search, options) !== null;
}
