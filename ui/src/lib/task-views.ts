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
export const COORDINATOR_TASK_VIEW_V2_PREFIX = "paperclip:coordinator-task-view:v2";
export const COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX = "paperclip:task-list-view:v1:coordinator:";
export const SELECTED_COMPANY_STORAGE_KEY = "paperclip.selectedCompanyId";
export const TASKS_BARE_ROUTE_CONTEXT_KEY = "paperclip:tasks:bare-route-context:v1";

export type TasksBareRouteShellMode = "coordinator" | "streamlined" | "organization";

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

export const COORDINATOR_ORGANIZATION_SCOPED_PARAMS = [
  ...ORGANIZATION_SCOPED_PARAMS,
  "workspaceId",
  "status",
  "label",
  "sortField",
  "sortDir",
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
  Partial<Pick<Storage, "length" | "key" | "setItem" | "removeItem">>;

export interface ResolveStoredBareIssuesViewOptions {
  storage?: BareIssuesViewStorage | null;
  companyId?: string | null;
  userId?: string | null;
  coordinatorEnabled?: boolean;
  combinedInboxTasksEnabled?: boolean;
}

export interface MineRouteEvaluationConstants {
  defaultView: TaskViewKey;
  viewParam: string;
  lastViewKey: string;
  v2Prefix: string;
  v1Prefix: string;
  selectedCompanyKey: string;
  bareRouteContextKey: string;
  taskViewKeys: readonly TaskViewKey[];
  streamlinedOrgParams: readonly string[];
  coordinatorOrgParams: readonly string[];
}

export const MINE_ROUTE_EVALUATION_CONSTANTS: MineRouteEvaluationConstants = {
  defaultView: DEFAULT_TASK_VIEW,
  viewParam: TASK_VIEW_PARAM,
  lastViewKey: TASK_LAST_VIEW_KEY,
  v2Prefix: COORDINATOR_TASK_VIEW_V2_PREFIX,
  v1Prefix: COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX,
  selectedCompanyKey: SELECTED_COMPANY_STORAGE_KEY,
  bareRouteContextKey: TASKS_BARE_ROUTE_CONTEXT_KEY,
  taskViewKeys: TASK_VIEW_KEYS,
  streamlinedOrgParams: ORGANIZATION_SCOPED_PARAMS,
  coordinatorOrgParams: COORDINATOR_ORGANIZATION_SCOPED_PARAMS,
};

export function saveTasksBareRouteContext(
  context: { userId: string | null; mode: TasksBareRouteShellMode },
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined" && window.localStorage
          ? window.localStorage
          : null;
    if (!target) return;
    if (!context.userId) {
      target.removeItem(TASKS_BARE_ROUTE_CONTEXT_KEY);
      return;
    }
    target.setItem(
      TASKS_BARE_ROUTE_CONTEXT_KEY,
      JSON.stringify({ userId: context.userId, mode: context.mode }),
    );
  } catch {
    /* Navigation still works when storage is unavailable. */
  }
}

/**
 * Pure, self-contained evaluator shared directly with `vite-issue-detail-preload.ts`
 * (via `.toString()`) so the inline `<head>` preload script and the React runtime
 * execute one identical implementation with zero drift.
 *
 * IMPORTANT: Do not reference outer module identifiers inside this function body;
 * read all constants from `constants`.
 */
export function evaluateMineRouteDecision(
  pathname: string | null | undefined,
  search: string | null | undefined,
  options: ResolveStoredBareIssuesViewOptions | undefined,
  constants: MineRouteEvaluationConstants,
): { mode: TasksBareRouteShellMode | "unknown"; storedView: TaskViewKey; minePrefix: string | null } {
  const validViews = new Set<string>(constants.taskViewKeys);
  const normalizeKey = (value: string | null | undefined): TaskViewKey | null =>
    typeof value === "string" && validViews.has(value) ? (value as TaskViewKey) : null;
  const mapLegacyKey = (value: string | null | undefined): TaskViewKey | null => {
    if (value === "inbox") return "mine";
    if (value === "blocked") return "needs_attention";
    if (value === "unread" || value === "all") return value;
    return null;
  };

  let storage: BareIssuesViewStorage | null = null;
  try {
    if (options && "storage" in options) {
      storage = options.storage ?? null;
    } else if (typeof window !== "undefined" && window.localStorage) {
      storage = window.localStorage;
    } else if (typeof localStorage !== "undefined") {
      storage = localStorage;
    }
  } catch {
    storage = null;
  }

  let storedContextMode: TasksBareRouteShellMode | null = null;
  let storedContextUserId: string | null = null;
  if (storage && typeof storage.getItem === "function") {
    try {
      const rawContext = storage.getItem(constants.bareRouteContextKey);
      if (rawContext) {
        const parsed = JSON.parse(rawContext);
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.userId === "string" &&
          parsed.userId.length > 0 &&
          (parsed.mode === "coordinator" || parsed.mode === "streamlined" || parsed.mode === "organization")
        ) {
          storedContextUserId = parsed.userId;
          storedContextMode = parsed.mode;
        }
      }
    } catch {
      /* Ignore malformed context entries. */
    }
  }

  const contextMatchesOptionUser =
    options?.userId === undefined ||
    (options.userId !== null && storedContextUserId === options.userId);

  let mode: TasksBareRouteShellMode | "unknown" = "unknown";
  if (options?.coordinatorEnabled === true) {
    mode = "coordinator";
  } else if (options?.coordinatorEnabled === false) {
    if (options.combinedInboxTasksEnabled === true) {
      mode = "streamlined";
    } else if (options.combinedInboxTasksEnabled === false) {
      mode = "organization";
    } else {
      mode = contextMatchesOptionUser && storedContextMode === "streamlined" ? "streamlined" : "organization";
    }
  } else if (contextMatchesOptionUser && storedContextMode !== null) {
    mode = storedContextMode;
  }

  let storedView: TaskViewKey = constants.defaultView;
  if (storage && typeof storage.getItem === "function") {
    try {
      const effectiveUserId =
        options?.userId !== undefined
          ? options.userId
          : contextMatchesOptionUser
            ? storedContextUserId
            : null;
      const effectiveCompanyId =
        options?.companyId !== undefined && options.companyId !== null
          ? options.companyId
          : storage.getItem(constants.selectedCompanyKey) || null;

      if (mode === "streamlined") {
        storedView = normalizeKey(storage.getItem(constants.lastViewKey)) ?? constants.defaultView;
      } else if (mode === "coordinator" && effectiveUserId) {
        let resolved: TaskViewKey | null = null;
        if (effectiveCompanyId) {
          const v2Key = JSON.stringify([constants.v2Prefix, effectiveCompanyId, effectiveUserId]);
          resolved = normalizeKey(storage.getItem(v2Key));
        }
        if (!resolved) {
          const legacyKey = constants.v1Prefix + encodeURIComponent(effectiveUserId);
          resolved = mapLegacyKey(storage.getItem(legacyKey));
        }
        storedView = resolved ?? constants.defaultView;
      }
    } catch {
      storedView = constants.defaultView;
    }
  }

  if (!pathname) {
    return { mode, storedView, minePrefix: null };
  }
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length < 2) {
    return { mode, storedView, minePrefix: null };
  }
  const prefix = parts[0]!;
  const second = parts[1];
  if (second === "inbox") {
    const minePrefix =
      parts.length === 2 || (parts.length === 3 && parts[2] === "mine") ? prefix : null;
    return { mode, storedView, minePrefix };
  }
  if (parts.length === 2 && (second === "issues" || second === "tasks")) {
    try {
      const params = new URLSearchParams(search || "");
      const orgParams =
        mode === "streamlined" ? constants.streamlinedOrgParams : constants.coordinatorOrgParams;
      const hasOrgScopedParam = orgParams.some((param) =>
        params.getAll(param).some((val) => val.length > 0),
      );
      if (hasOrgScopedParam) {
        return { mode, storedView, minePrefix: null };
      }
      const requestedView = params.get(constants.viewParam);
      if (requestedView === "mine" || requestedView === "inbox") {
        return { mode, storedView, minePrefix: prefix };
      }
      if (requestedView !== null) {
        return { mode, storedView, minePrefix: null };
      }
      return {
        mode,
        storedView,
        minePrefix: storedView === "mine" ? prefix : null,
      };
    } catch {
      return { mode, storedView, minePrefix: null };
    }
  }
  return { mode, storedView, minePrefix: null };
}

/**
 * Resolves which view a bare `/issues` or `/tasks` navigation will land on from
 * stored preferences when the active workspace mode and viewer are known,
 * failing closed to `DEFAULT_TASK_VIEW` (`"all"`) when the workspace mode is
 * inactive, organization-only, or unknown.
 */
export function resolveStoredBareIssuesView(
  options?: ResolveStoredBareIssuesViewOptions,
): TaskViewKey {
  return evaluateMineRouteDecision(null, null, options, MINE_ROUTE_EVALUATION_CONSTANTS).storedView;
}

/**
 * Extracts the raw company prefix segment from a pathname + search when the URL
 * targets the Mine inbox surface (`/inbox`, `/inbox/mine`, explicit `?view=mine`
 * or `?view=inbox` without overriding organization filters, or bare `/issues` /
 * `/tasks` whose active workspace view resolves to `"mine"`).
 */
export function extractLikelyMineCompanyPrefix(
  pathname: string,
  search: string,
  options?: ResolveStoredBareIssuesViewOptions,
): string | null {
  return evaluateMineRouteDecision(pathname, search, options, MINE_ROUTE_EVALUATION_CONSTANTS)
    .minePrefix;
}

export function isLikelyMineRoute(
  pathname: string,
  search: string,
  options?: ResolveStoredBareIssuesViewOptions,
): boolean {
  return extractLikelyMineCompanyPrefix(pathname, search, options) !== null;
}
