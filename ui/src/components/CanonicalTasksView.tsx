import { PERSONAL_ARCHIVE_QUERY_KEY } from "@/lib/inboxArchiveCache";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { readTaskListSortParams, taskListOrderToIssueSort, type TaskListSort } from "@/lib/task-list";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useWarmTaskDetailCode } from "@/hooks/useWarmTaskDetailCode";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { TaskCancellationDismissedError, useTaskCancellation } from "@/hooks/useTaskCancellation";
import { ListChecks, SearchX } from "lucide-react";
import { accessApi } from "@/api/access";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyLabelsQuery } from "@/lib/company-labels-query";
import { attentionApi } from "@/api/attention";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { AgentAvatar } from "@/components/AgentAvatar";
import { EmptyState } from "@/components/EmptyState";
import { KanbanBoard } from "@/components/KanbanBoard";
import { TaskListPagination } from "@/components/TaskListPagination";
import { includeTaskListAncestors, TaskList, type TaskListItem } from "@/components/TaskList";
import { buildTaskListItems } from "@/components/TaskCollection";
import { TaskListToolbar } from "@/components/TaskListToolbar";
import { TruncatedTextMarqueeProvider } from "@/components/TruncatedText";
import { Button } from "@/components/ui/button";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { useTaskListCollection } from "@/hooks/useTaskListCollection";
import { useShowAgentCreatedTasks } from "@/hooks/useShowAgentCreatedTasks";
import { useTaskArchiveAction } from "@/hooks/useTaskArchiveAction";
import { useIssueRowDetails } from "@/hooks/useIssueRowDetails";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { collectLiveIssueIds } from "@/lib/liveIssueIds";
import { coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { createIssueDetailLocationState } from "@/lib/issueDetailBreadcrumb";
import {
  defaultIssueFilterState,
  issueUpdatedServerBefore,
  readIssueUpdatedParams,
  resolveFilteredTaskAgent,
  writeIssueUpdatedParams,
  type IssueFilterState,
} from "@/lib/issue-filters";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { uiRefresh } from "@/lib/ui-refresh";
import {
  loadTaskListView,
  saveTaskListView,
  taskListViews,
  taskListViewStorageKey,
  type TaskListView,
} from "@/lib/task-list-views";
import { normalizeTaskViewKey, ORGANIZATION_SCOPED_PARAMS, taskView } from "@/lib/task-views";
import {
  PROJECT_ISSUES_STALE_TIME_MS,
  projectWorkspaceIssuesQueryOptions,
} from "@/pages/project-detail/project-issues-query";
import {
  saveTaskCollectionPreferences,
  taskCollectionPreferencesStorageKey,
  TASK_COLLECTION_PREFERENCES_VERSION,
} from "@/lib/task-collection-preferences";
import type { Issue } from "@paperclipai/shared";

const pageSize = 200;
const LEGACY_PROJECT_VIEW_STATE_KEY = "paperclip:project-issues-view";
const LEGACY_PROJECT_COLLECTION_KEY = "project-issues";

function persistShowAgentCreatedTasks(
  companyId: string | null,
  preferenceKey: string,
  showAgentCreatedTasks: boolean,
): void {
  const scopedCompanyId = companyId ?? "__unscoped__";
  const legacyViewStorageKey = companyId ? `${preferenceKey}:${companyId}` : preferenceKey;
  let existingViewState: Record<string, unknown> = {};
  let existingColumns: string[] = [];
  try {
    const raw = localStorage.getItem(
      taskCollectionPreferencesStorageKey({ companyId: scopedCompanyId, collectionKey: preferenceKey }),
    );
    if (raw) {
      const parsed = JSON.parse(raw) as {
        version?: number;
        viewState?: Record<string, unknown>;
        columns?: string[];
      };
      if (parsed.version === TASK_COLLECTION_PREFERENCES_VERSION) {
        if (parsed.viewState && typeof parsed.viewState === "object") {
          existingViewState = parsed.viewState;
        }
        if (Array.isArray(parsed.columns)) {
          existingColumns = parsed.columns;
        }
      }
    } else {
      const legacyRaw = localStorage.getItem(legacyViewStorageKey);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") existingViewState = parsed;
      }
    }
  } catch {}

  saveTaskCollectionPreferences(
    {
      companyId: scopedCompanyId,
      collectionKey: preferenceKey,
      legacyViewStorageKey,
    },
    {
      viewState: { ...existingViewState, showAgentCreatedTasks },
      columns: existingColumns,
    },
  );
}

export function canonicalProjectTasksDefaultQueryKey(
  companyId: string,
  projectId: string,
  userId: string | null | undefined,
) {
  return [
    ...queryKeys.issues.listByProject(companyId, projectId),
    "coordinator-table",
    "index",
    userId,
    "",
    undefined,
    [],
    undefined,
    "updated",
    "desc",
    false,
    "__any__",
    false,
    false,
    PERSONAL_ARCHIVE_QUERY_KEY,
    userId ? "include" : undefined,
  ] as const;
}

export function prefetchCanonicalProjectTasks(
  client: ReturnType<typeof useQueryClient>,
  companyId: string,
  projectId: string,
  userId: string | null | undefined,
) {
  return client.prefetchInfiniteQuery({
    queryKey: canonicalProjectTasksDefaultQueryKey(companyId, projectId, userId),
    queryFn: async ({ pageParam, signal }) => {
      const items = await issuesApi.listCompact(
        companyId,
        {
          projection: "index",
          projectId,
          limit: pageSize,
          offset: pageParam,
          includeAgentCreatedTasks: true,
          includeRoutineExecutions: true,
          includeReadState: true,
          sortField: "updated",
          sortDir: "desc",
          inboxArchive: userId ? "include" : undefined,
        },
        { signal },
      );
      const hasNextPage = items.length === pageSize;
      if (pageParam === 0 && !hasNextPage) {
        client.setQueryData(
          projectWorkspaceIssuesQueryOptions(companyId, projectId).queryKey,
          items,
          { updatedAt: Date.now() },
        );
      }
      return { items, hasNextPage };
    },
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) => (last.hasNextPage ? offset + pageSize : undefined),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
  });
}

type TaskLayout = "list" | "board";

function loadTaskLayout(
  key: string | null,
  companyId: string | null,
  userId: string | null | undefined,
  isProjectScoped: boolean,
): TaskLayout {
  try {
    if (key) {
      const stored = localStorage.getItem(key);
      if (stored === "board" || stored === "list") return stored;
    }
    if (isProjectScoped) {
      if (companyId) {
        const taskCollectionKey = JSON.stringify([
          "paperclip:task-collection-layout:v1",
          LEGACY_PROJECT_COLLECTION_KEY,
          companyId,
          userId ?? "anon",
        ]);
        const migrated = localStorage.getItem(taskCollectionKey);
        if (migrated === "board" || migrated === "list") return migrated;
      }
      const envelopeKey = taskCollectionPreferencesStorageKey({
        companyId: companyId ?? "__unscoped__",
        collectionKey: LEGACY_PROJECT_VIEW_STATE_KEY,
      });
      const current = localStorage.getItem(envelopeKey);
      if (current) {
        const parsed = JSON.parse(current) as { version?: number; viewState?: { viewMode?: string } };
        if (parsed.version === TASK_COLLECTION_PREFERENCES_VERSION && parsed.viewState?.viewMode === "board") {
          return "board";
        }
      }
      const legacy = localStorage.getItem(
        companyId ? `${LEGACY_PROJECT_VIEW_STATE_KEY}:${companyId}` : LEGACY_PROJECT_VIEW_STATE_KEY,
      );
      if (legacy) {
        const parsed = JSON.parse(legacy) as { viewMode?: string };
        if (parsed.viewMode === "board") return "board";
      }
    }
  } catch {}
  return "list";
}

/**
 * In O(N) time, keeps agent-created descendants nested beneath matching parent
 * tasks (starting from `matchingItems`, never ancestor-only parents) and then
 * preserves required ancestors via `includeTaskListAncestors`.
 */
export function includeVisibleAgentSubtasks(
  allItems: readonly TaskListItem[],
  matchingItems: readonly TaskListItem[],
): TaskListItem[] {
  const childrenByParentId = new Map<string, TaskListItem[]>();
  for (const item of allItems) {
    const parentId = item.issue.parentId;
    if (!parentId) continue;
    const bucket = childrenByParentId.get(parentId);
    if (bucket) bucket.push(item);
    else childrenByParentId.set(parentId, [item]);
  }
  const includedIds = new Set<string>();
  const queue: TaskListItem[] = [];
  for (const item of matchingItems) {
    if (!includedIds.has(item.issue.id)) {
      includedIds.add(item.issue.id);
      queue.push(item);
    }
  }
  for (let i = 0; i < queue.length; i += 1) {
    const children = childrenByParentId.get(queue[i]!.issue.id);
    if (!children) continue;
    for (const child of children) {
      if (child.issue.createdByAgentId && !child.issue.createdByUserId && !includedIds.has(child.issue.id)) {
        includedIds.add(child.issue.id);
        queue.push(child);
      }
    }
  }
  const expandedMatches = allItems.filter((item) => includedIds.has(item.issue.id));
  return includeTaskListAncestors(allItems, expandedMatches);
}

export interface CanonicalTasksViewProps {
  /** Optional custom view switcher control (e.g. TaskViewsMenu supplied by CoordinatorTaskViews). */
  viewControl?: ReactNode;
  /** When set, scopes the task view, API queries, filters, and new-task creation to one project. */
  projectId?: string;
  /** Display name of the scoped project for accessible labels and issue-detail breadcrumbs. */
  projectName?: string;
  /** Optional companyId override; defaults to useCompany().selectedCompanyId. */
  companyId?: string | null;
  /** Whether this view updates page breadcrumbs. Defaults to true when not project-scoped. */
  manageBreadcrumbs?: boolean;
  /** Whether this view registers a page-content-ready gate. Defaults to true. */
  managePageContentReady?: boolean;
}

/**
 * Canonical task list view shared by `/issues` (`CoordinatorTasks`) and project
 * pages (`/:company/projects/:project/issues`). Owns URL-synced view switching,
 * search, filters, sorting, column preferences, list/board layouts, and
 * paginated index fetching.
 */
export function CanonicalTasksView({
  viewControl,
  projectId,
  projectName,
  companyId: companyIdProp,
  manageBreadcrumbs,
  managePageContentReady = true,
}: CanonicalTasksViewProps = {}) {
  const isProjectScoped = Boolean(projectId);
  const { selectedCompanyId } = useCompany();
  const companyId = companyIdProp ?? selectedCompanyId;
  const { userId, loaded: identitySettled } = useCoordinatorWorkspaceEnabled();
  const { openNewIssue } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const shouldManageBreadcrumbs = manageBreadcrumbs ?? !isProjectScoped;
  const client = useQueryClient();
  const listRef = useRef<HTMLElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const persistedShowAgentCreatedTasks = useShowAgentCreatedTasks(companyId, LEGACY_PROJECT_VIEW_STATE_KEY);
  const layoutScope = isProjectScoped ? "paperclip:project-task-layout:v1" : "paperclip:coordinator-task-layout:v1";
  const layoutKey = companyId && userId
    ? JSON.stringify([layoutScope, companyId, userId])
    : null;
  const [layoutPreference, setLayoutPreference] = useState(() => ({
    key: layoutKey,
    layout: loadTaskLayout(layoutKey, companyId, userId, isProjectScoped),
  }));
  const layout = layoutPreference.key === layoutKey
    ? layoutPreference.layout
    : loadTaskLayout(layoutKey, companyId, userId, isProjectScoped);
  const setLayout = (nextLayout: TaskLayout) => {
    setLayoutPreference({ key: layoutKey, layout: nextLayout });
    try {
      if (layoutKey) localStorage.setItem(layoutKey, nextLayout);
    } catch {}
  };
  const urlAssignee = JSON.stringify(params.getAll("assignee"));
  const urlStatuses = JSON.stringify(params.getAll("status"));
  const urlLabels = JSON.stringify(params.getAll("label").filter(Boolean));
  const urlView = params.get("view");
  const urlUpdatedFilter = readIssueUpdatedParams(params);
  const urlUpdated = JSON.stringify(urlUpdatedFilter);
  const updatedBefore = issueUpdatedServerBefore(urlUpdatedFilter);
  const viewStorageScope = isProjectScoped ? `project:${projectId}` : "coordinator";
  const defaultView: TaskListView = isProjectScoped ? "all" : "inbox";
  const viewStorageKey = taskListViewStorageKey(viewStorageScope, userId ?? "local-board");
  const [preference, setPreference] = useState(() => ({
    key: viewStorageKey,
    view: loadTaskListView(viewStorageKey, undefined, defaultView),
  }));
  const savedView = preference.key === viewStorageKey
    ? preference.view
    : loadTaskListView(viewStorageKey, undefined, defaultView);
  const explicitView: TaskListView | undefined =
    urlView === "needs_attention"
      ? "blocked"
      : urlView === "mine"
        ? "inbox"
        : urlView === "everything"
          ? "all"
          : taskListViews.find((option) => option.value === urlView)?.value;
  const organizationScoped = [...ORGANIZATION_SCOPED_PARAMS, "workspaceId", "status", "label", "sortField", "sortDir"].some(
    (param) => params.getAll(param).some(Boolean),
  );
  const view: TaskListView = explicitView ?? (organizationScoped || normalizeTaskViewKey(urlView) ? "all" : savedView);
  useEffect(() => {
    if (!identitySettled) return;
    saveTaskListView(viewStorageKey, view);
    setPreference((current) => (current.key === viewStorageKey && current.view === view ? current : { key: viewStorageKey, view }));
  }, [identitySettled, viewStorageKey, view]);
  useEffect(() => {
    if (isProjectScoped || !identitySettled || urlView) return;
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("view", view === "blocked" ? "needs_attention" : view);
      return next;
    }, { replace: true });
  }, [isProjectScoped, identitySettled, urlView, view, setParams]);
  const sort = readTaskListSortParams(params);
  const includeBlockedBy = sort?.column === "workflow";
  const setSort = (nextSort: TaskListSort | undefined) => setParams((current) => {
    const next = new URLSearchParams(current);
    if (nextSort) {
      const sharedSort = taskListOrderToIssueSort(nextSort);
      next.set("sortField", sharedSort.sortField);
      next.set("sortDir", sharedSort.sortDir);
    } else {
      next.delete("sortField");
      next.delete("sortDir");
    }
    return next;
  }, { replace: true });
  const routineTasksOnly = params.get("originKind") === "routine_execution";
  const originKind = routineTasksOnly ? "routine_execution" : undefined;
  const normalizedView = normalizeTaskViewKey(urlView);
  const presetStatuses = normalizedView && taskView(normalizedView).surface === "issues" ? taskView(normalizedView).statuses ?? [] : [];
  const initialStatuses: string[] = params.has("status") ? params.getAll("status") : presetStatuses;
  const participantAgentId = params.get("participantAgentId") ?? undefined;
  const previousUrlFilters = useRef({
    assignee: urlAssignee,
    participantAgentId,
    statuses: urlStatuses,
    labels: urlLabels,
    view: urlView,
    routineTasksOnly,
    updated: urlUpdated,
  });
  const needsAttention = view === "blocked";
  const archivedView = urlView === "archived";
  const hideArchived = view === "inbox" || view === "unread";
  const inboxArchive = userId && !needsAttention ? (archivedView ? "archived" : "include") : undefined;
  const getArchiveAction = useTaskArchiveAction(companyId, userId);
  const query = params.get("q") ?? "";
  const deferredQuery = useDeferredValue(query.trim());
  const useListSort = layout === "list" && !deferredQuery;
  const serverSortField = useListSort && sort?.column === "created" ? "created" : "updated";
  const serverSortDir = useListSort && (sort?.column === "created" || sort?.column === "lastUpdated") && sort.direction === "ascending" ? "asc" : "desc";
  const workspaces = params.getAll("workspace").filter(Boolean);
  const workspaceIds = [...new Set(workspaces.length ? workspaces : params.getAll("workspaceId").filter(Boolean))];
  const setQuery = (value: string) => setParams((current) => {
    const next = new URLSearchParams(current);
    if (value) next.set("q", value); else next.delete("q");
    return next;
  }, { replace: true });
  const setView = (nextView: TaskListView) => setParams((current) => {
    const next = new URLSearchParams(current);
    const serialized = nextView === "blocked"
      ? "needs_attention"
      : isProjectScoped && nextView === "inbox"
        ? "mine"
        : nextView;
    next.set("view", serialized);
    return next;
  });

  const isUnfilteredProjectFetch = Boolean(
    projectId
    && !deferredQuery
    && !participantAgentId
    && workspaceIds.length === 0
    && !originKind
    && !updatedBefore
    && view !== "unread"
    && !hideArchived
    && !archivedView,
  );

  const tasks = useInfiniteQuery({
    queryKey: [
      ...(projectId ? queryKeys.issues.listByProject(companyId!, projectId) : queryKeys.issues.list(companyId!)),
      "coordinator-table",
      "index",
      userId,
      deferredQuery,
      participantAgentId,
      workspaceIds,
      originKind,
      serverSortField,
      serverSortDir,
      includeBlockedBy,
      updatedBefore ?? "__any__",
      view === "unread",
      hideArchived,
      PERSONAL_ARCHIVE_QUERY_KEY,
      inboxArchive,
    ],
    queryFn: async ({ pageParam, signal }) => {
      const pages = await Promise.all((workspaceIds.length ? workspaceIds : [undefined]).map((workspaceId) => issuesApi.listCompact(companyId!, {
        projection: "index",
        projectId,
        limit: pageSize,
        offset: pageParam,
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        sortField: serverSortField,
        sortDir: serverSortDir,
        includeBlockedBy: includeBlockedBy || undefined,
        updatedBefore,
        q: deferredQuery || undefined,
        participantAgentId,
        workspaceId,
        originKind,
        includeReadState: true,
        unreadForUserId: view === "unread" ? "me" : undefined,
        inboxArchivedByUserId: hideArchived && userId ? "me" : undefined,
        inboxArchive,
      }, { signal })));
      const items = pages.flat();
      const hasNextPage = pages.some((page) => page.length === pageSize);
      if (isUnfilteredProjectFetch && pageParam === 0 && !hasNextPage) {
        client.setQueryData(
          projectWorkspaceIssuesQueryOptions(companyId, projectId).queryKey,
          items,
          { updatedAt: Date.now() },
        );
      }
      return { items, hasNextPage };
    },
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) => (last.hasNextPage ? offset + pageSize : undefined),
    enabled: !!companyId && !needsAttention && (!archivedView || !!userId),
    ...(projectId ? { staleTime: PROJECT_ISSUES_STALE_TIME_MS, refetchOnWindowFocus: false } : {}),
  });
  const attention = useQuery({
    queryKey: coordinatorAttentionTasksQueryKey(companyId!, userId),
    queryFn: () => attentionApi.taskIndex(companyId!),
    enabled: !!companyId && !!userId && needsAttention,
  });
  // Resolve every pending task in bounded index batches, including tasks outside
  // the first list page. Keep full task enrichment out of the collection read.
  const attentionScope = JSON.stringify([companyId, projectId ?? null, userId, needsAttention, deferredQuery, participantAgentId, workspaceIds, originKind, includeBlockedBy]);
  const [attentionPaging, setAttentionPaging] = useState({ scope: attentionScope, limit: 100 });
  const attentionLimit = attentionPaging.scope === attentionScope ? attentionPaging.limit : 100;
  const allAttentionIds = needsAttention ? attention.data?.taskIds ?? [] : [];
  const attentionIds = allAttentionIds.slice(0, attentionLimit);
  const attentionBatches = Array.from({ length: Math.ceil(attentionIds.length / 100) }, (_, index) => attentionIds.slice(index * 100, (index + 1) * 100));
  const attentionTasks = useQueries({
    queries: attentionBatches.map((ids) => ({
      queryKey: [...queryKeys.issues.list(companyId!), "coordinator-attention-index", projectId ?? null, userId, participantAgentId, deferredQuery, originKind, includeBlockedBy, ids],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const rows = await issuesApi.listCompact(companyId!, {
          ids,
          projectId,
          projection: "index",
          limit: 100,
          q: deferredQuery || undefined,
          participantAgentId,
          originKind,
          includeBlockedBy: includeBlockedBy || undefined,
          includeAgentCreatedTasks: true,
          includeRoutineExecutions: true,
          includeReadState: true,
        }, { signal });
        if (!projectId && !deferredQuery && !participantAgentId && !originKind && ids.some((id) => !rows.some((row) => row.id === id))) {
          throw new Error("Some tasks with pending decisions couldn’t load.");
        }
        return rows;
      },
      enabled: !!companyId,
    })),
  });
  const agents = useQuery({ ...companyAgentsQuery(companyId!), enabled: !!companyId });
  const projects = useQuery({ ...companyProjectsQuery(companyId!, { includeArchived: true }), enabled: !!companyId });
  const directory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId!),
    queryFn: () => accessApi.listUserDirectory(companyId!),
    enabled: !!companyId,
  });
  const labels = useQuery({ ...companyLabelsQuery(companyId!), enabled: !!companyId });
  const sharedLiveRuns = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs",
    queryKey: queryKeys.liveRuns(companyId!),
    enabled: !!companyId,
    refetchInterval: false,
    leaderOnly: true,
  });
  const liveRuns = useQuery({
    queryKey: queryKeys.liveRuns(companyId!),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns.data, liveRuns.dataUpdatedAt);
  const attentionDataStamp = needsAttention
    ? attentionTasks.map((task) => task.dataUpdatedAt).join(",")
    : "";
  const records = useMemo(() => {
    const raw = (needsAttention
      ? attentionTasks.flatMap((task) => task.data ?? [])
      : tasks.data?.pages.flatMap((page) => page.items) ?? []) as Issue[];
    return projectId ? raw.filter((issue) => issue.projectId === projectId) : raw;
  }, [needsAttention, attentionDataStamp, tasks.data?.pages, projectId]);
  const unreadIds = useMemo(
    () => new Set(view === "unread" ? records.map((issue) => issue.id) : []),
    [view, records],
  );
  const parentIds = useMemo(
    () => (view === "unread"
      ? [...new Set(records.flatMap((issue) => (issue.parentId && !unreadIds.has(issue.parentId) ? [issue.parentId] : [])))].sort()
      : []),
    [view, records, unreadIds],
  );
  const parentContext = useQuery({
    queryKey: [...queryKeys.issues.list(companyId!), "coordinator-unread-ancestors", projectId ?? null, userId, parentIds],
    enabled: !!companyId && parentIds.length > 0,
    queryFn: async ({ signal }) => {
      const parents: Issue[] = [];
      const seen = new Set(records.map((issue) => issue.id));
      let ids = parentIds;
      while (ids.length) {
        for (const id of ids) seen.add(id);
        const rows: Issue[] = [];
        for (let offset = 0; offset < ids.length; offset += 100) {
          rows.push(...await issuesApi.listCompact(companyId!, {
            ids: ids.slice(offset, offset + 100),
            projectId,
            projection: "index",
            limit: 100,
            includeAgentCreatedTasks: true,
            includeRoutineExecutions: true,
          }, { signal }) as Issue[]);
        }
        parents.push(...rows);
        ids = [...new Set(rows.flatMap((issue) => (issue.parentId && !seen.has(issue.parentId) ? [issue.parentId] : [])))];
      }
      return parents;
    },
  });
  const workspaceIdsKey = workspaceIds.join(",");
  const recordsWithContext = useMemo(
    () => (view === "unread" && parentContext.data?.length ? [...records, ...parentContext.data] : records),
    [view, records, parentContext.data],
  );
  const scopedRecords = useMemo(
    () => (needsAttention && workspaceIds.length
      ? records.filter((issue) => workspaceIds.includes(issue.executionWorkspaceId ?? "") || workspaceIds.includes(issue.projectWorkspaceId ?? ""))
      : recordsWithContext),
    [needsAttention, workspaceIdsKey, records, recordsWithContext],
  );
  const items = useMemo(
    () => buildTaskListItems({
      issues: scopedRecords,
      agents: agents.data,
      projects: projects.data,
      directoryUsers: directory.data?.users,
      unreadIds,
    }),
    [scopedRecords, agents.data, projects.data, directory.data?.users, unreadIds],
  );
  const liveIssueIds = useMemo(
    () => collectLiveIssueIds(liveRuns.data, records),
    [liveRuns.data, records],
  );
  const collection = useTaskListCollection({
    items,
    companyId,
    userId,
    query,
    onQueryChange: setQuery,
    view: needsAttention ? "all" : view,
    layout,
    onLayoutChange: setLayout,
    searchMode: "server",
    liveIssueIds,
    viewStorageKey,
    enableAgentCreatedVisibilityFilter: isProjectScoped,
    initialFilters: {
      labels: params.getAll("label").filter(Boolean),
      assignees: params.getAll("assignee"),
      participantAgentId: participantAgentId ?? null,
      statuses: initialStatuses,
      routineTasksOnly,
      ...(isProjectScoped ? { showAgentCreatedTasks: persistedShowAgentCreatedTasks } : {}),
      ...urlUpdatedFilter,
    },
  });
  useEffect(() => {
    if (!isProjectScoped) return;
    if (collection.filters.showAgentCreatedTasks !== persistedShowAgentCreatedTasks) {
      collection.updateFilters({ showAgentCreatedTasks: persistedShowAgentCreatedTasks });
    }
  }, [isProjectScoped, persistedShowAgentCreatedTasks, collection.filters.showAgentCreatedTasks, collection.updateFilters]);
  const filteredAgent = resolveFilteredTaskAgent(agents.data, collection.filters.participantAgentId, collection.filters.assignees);
  const pageTitle = filteredAgent ? `${filteredAgent.name}'s Tasks` : "Tasks";
  const filteredAgentLeadingKey = filteredAgent
    ? JSON.stringify([filteredAgent.id, filteredAgent.avatarUrl ?? null, filteredAgent.appearance ?? null])
    : undefined;
  useEffect(() => {
    if (!shouldManageBreadcrumbs) return;
    setBreadcrumbs([
      filteredAgent
        ? {
            label: `${filteredAgent.name}'s Tasks`,
            leading: <AgentAvatar agent={filteredAgent} size={uiRefresh ? 32 : 24} />,
            leadingKey: `agent-tasks:${filteredAgentLeadingKey}`,
          }
        : { label: "Tasks" },
    ]);
  }, [shouldManageBreadcrumbs, setBreadcrumbs, filteredAgent?.id, filteredAgent?.name, filteredAgentLeadingKey]);
  useEffect(() => {
    const previous = previousUrlFilters.current;
    if (
      previous.assignee === urlAssignee
      && previous.participantAgentId === participantAgentId
      && previous.view === urlView
      && previous.statuses === urlStatuses
      && previous.labels === urlLabels
      && previous.routineTasksOnly === routineTasksOnly
      && previous.updated === urlUpdated
    ) return;
    previousUrlFilters.current = {
      assignee: urlAssignee,
      participantAgentId,
      statuses: urlStatuses,
      labels: urlLabels,
      view: urlView,
      routineTasksOnly,
      updated: urlUpdated,
    };
    collection.updateFilters({
      ...(previous.labels !== urlLabels ? { labels: params.getAll("label").filter(Boolean) } : {}),
      ...(previous.routineTasksOnly !== routineTasksOnly ? { routineTasksOnly } : {}),
      ...(previous.updated !== urlUpdated ? JSON.parse(urlUpdated) as Partial<IssueFilterState> : {}),
      ...(previous.assignee !== urlAssignee ? { assignees: params.getAll("assignee") } : {}),
      ...(previous.participantAgentId !== participantAgentId ? { participantAgentId: participantAgentId ?? null } : {}),
      ...(previous.view !== urlView || previous.statuses !== urlStatuses ? { statuses: initialStatuses } : {}),
    });
  }, [urlAssignee, participantAgentId, urlView, urlStatuses, urlLabels, urlUpdated, initialStatuses, routineTasksOnly, collection.updateFilters]);
  const updateFilters = (patch: Partial<IssueFilterState>) => {
    collection.updateFilters(patch);
    if (isProjectScoped && patch.showAgentCreatedTasks !== undefined) {
      persistShowAgentCreatedTasks(companyId, LEGACY_PROJECT_VIEW_STATE_KEY, patch.showAgentCreatedTasks);
    }
    const updatedChanged = patch.updatedWithin !== undefined || patch.updatedFrom !== undefined || patch.updatedTo !== undefined;
    if (
      patch.assignees === undefined
      && patch.participantAgentId === undefined
      && patch.statuses === undefined
      && patch.labels === undefined
      && patch.routineTasksOnly === undefined
      && !updatedChanged
    ) return;
    const next = new URLSearchParams(params);
    if (updatedChanged) writeIssueUpdatedParams(next, { ...collection.filters, ...patch });
    if (patch.routineTasksOnly !== undefined) {
      if (patch.routineTasksOnly) next.set("originKind", "routine_execution");
      else next.delete("originKind");
    }
    if (patch.labels !== undefined) {
      next.delete("label");
      for (const id of patch.labels) next.append("label", id);
    }
    if (patch.assignees !== undefined) {
      next.delete("assignee");
      for (const id of patch.assignees) next.append("assignee", id);
    }
    if (patch.participantAgentId !== undefined) {
      if (patch.participantAgentId) next.set("participantAgentId", patch.participantAgentId);
      else next.delete("participantAgentId");
    }
    if (patch.statuses !== undefined) {
      next.delete("status");
      for (const status of patch.statuses) next.append("status", status);
      const preset = normalizeTaskViewKey(next.get("view"));
      if (preset && !archivedView && taskView(preset).surface === "issues") next.set("view", "all");
    }
    navigate({ search: next.toString(), hash: location.hash }, { replace: true });
  };
  const clearFilters = () => {
    collection.updateFilters(defaultIssueFilterState);
    if (isProjectScoped && collection.filters.showAgentCreatedTasks) {
      persistShowAgentCreatedTasks(companyId, LEGACY_PROJECT_VIEW_STATE_KEY, false);
    }
    const next = new URLSearchParams(params);
    for (const key of ["q", "assignee", "participantAgentId", "status", "label", "originKind", "updated", "updatedFrom", "updatedTo"]) next.delete(key);
    if (!needsAttention && !archivedView) next.set("view", "all");
    navigate({ search: next.toString(), hash: location.hash }, { replace: true });
  };
  const cancelTask = useTaskCancellation();
  const update = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => (
      data.status === "cancelled" ? cancelTask(id, data) : issuesApi.update(id, data)
    ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.issues.list(companyId!) });
      void client.invalidateQueries({ queryKey: queryKeys.attention(companyId!) });
    },
  });
  const attentionMoreError = attentionTasks.slice(1).find((task) => task.error)?.error;
  const isLoadingMore = needsAttention ? attentionTasks.slice(1).some((task) => task.isFetching) : tasks.isFetchingNextPage;
  const loadMoreError = needsAttention ? attentionMoreError : tasks.isFetchNextPageError ? tasks.error : null;
  const loadMore = () => {
    if (!needsAttention) {
      if (tasks.hasNextPage && !tasks.isFetching) void tasks.fetchNextPage({ cancelRefetch: false });
    } else if (!attentionTasks.some((task) => task.isFetching)) {
      if (attentionMoreError) {
        for (const task of attentionTasks) if (task.error) void task.refetch();
      } else {
        setAttentionPaging((current) => (current.scope === attentionScope && current.limit !== attentionLimit
          ? current : { scope: attentionScope, limit: attentionLimit + 100 }));
      }
    }
  };
  const error = (needsAttention ? attention.error ?? attentionTasks[0]?.error : tasks.isFetchNextPageError ? null : tasks.error)
    ?? (view === "unread" ? parentContext.error : null)
    ?? agents.error ?? projects.error ?? directory.error ?? labels.error ?? (update.error instanceof TaskCancellationDismissedError ? null : update.error)
    ?? (collection.filters.liveOnly ? liveRuns.error : null);
  const pending = (needsAttention ? attention.isPending || (records.length === 0 && attentionTasks.some((task) => task.isPending)) : tasks.isPending)
    || (view === "unread" && parentIds.length > 0 && parentContext.isPending)
    || (collection.filters.liveOnly && liveRuns.isPending);
  // The canonical task list is loaded once its first page of rows (or error/empty
  // state) renders; do not wait for sidebar summary or visible-row enrichment reads.
  usePageContentReady(
    !companyId || (archivedView && identitySettled && !userId) || !pending || Boolean(error),
    null,
    { enabled: managePageContentReady },
  );
  useWarmTaskDetailCode(!pending && !error && items.length > 0);
  const listItems = useMemo(
    () => (
      needsAttention
        ? collection.matchingItems
        : isProjectScoped && !collection.filters.showAgentCreatedTasks && !collection.filters.routineTasksOnly
          ? includeVisibleAgentSubtasks(collection.companyItems, collection.matchingItems)
          : collection.visibleItems
    ),
    [
      needsAttention,
      isProjectScoped,
      collection.filters.showAgentCreatedTasks,
      collection.filters.routineTasksOnly,
      collection.companyItems,
      collection.matchingItems,
      collection.visibleItems,
    ],
  );
  const { enrichIssueRow, error: rowDetailsError, retry: retryRowDetails } = useIssueRowDetails(
    companyId,
    listRef,
    `${listItems.map((item) => item.issue.id).join(",")}:${[...collection.collapsedIds].join(",")}:${collection.layout}`,
    !pending && !error,
    recordsWithContext,
  );
  const enrichItem = (item: TaskListItem): TaskListItem => ({ ...item, issue: enrichIssueRow(item.issue) });
  const handleNewTask = () => openNewIssue(projectId ? { projectId } : undefined);
  const narrowed = query || collection.activeFilterCount || view === "inbox" || view === "unread";
  const empty = (
    <EmptyState
      icon={narrowed ? SearchX : ListChecks}
      message={
        narrowed
          ? "No tasks match this view"
          : archivedView
            ? "No archived tasks"
            : needsAttention
              ? "No tasks need a decision."
              : isProjectScoped
                ? "No tasks in this project"
                : "No tasks in this organization"
      }
      action={narrowed ? "Clear filters" : needsAttention || archivedView ? undefined : "New Task"}
      onAction={narrowed ? clearFilters : handleNewTask}
    />
  );
  const surfaceTitle = isProjectScoped ? (projectName ?? "Project") : pageTitle;
  const ariaLabel = isProjectScoped ? (projectName ? `${projectName} tasks` : "Project tasks") : "Tasks";
  const issueLinkState = createIssueDetailLocationState(surfaceTitle, `${location.pathname}${location.search}`, "issues");
  const retry = () => {
    update.reset();
    void (needsAttention ? attention.refetch() : tasks.refetch());
    for (const task of attentionTasks) void task.refetch();
    if (view === "unread" && parentIds.length) void parentContext.refetch();
    void agents.refetch();
    void projects.refetch();
    void directory.refetch();
    void labels.refetch();
    if (collection.filters.liveOnly) void liveRuns.refetch();
  };

  if (!companyId) return <EmptyState icon={ListChecks} message="Select an organization to view tasks." />;
  if (archivedView && identitySettled && !userId) return <EmptyState icon={ListChecks} message="Sign in to view archived tasks." />;
  return (
    <FlyoutAppearanceProvider>
      <TruncatedTextMarqueeProvider>
        <section ref={listRef} className="coordinator-task-list task-row-design-preview flex min-w-0 flex-col gap-8" aria-label={ariaLabel}>
          <TaskListToolbar
            view={view}
            onViewChange={setView}
            viewControl={viewControl}
            query={collection.query}
            onQueryChange={collection.setQuery}
            layout={collection.layout}
            onLayoutChange={collection.setLayout}
            allExpanded={collection.allExpanded}
            onToggleExpanded={collection.toggleExpanded}
            onNewTask={handleNewTask}
            filters={{
              enableRoutineTasksFilter: true,
              enableAgentCreatedVisibilityFilter: isProjectScoped,
              hideProjectFilter: isProjectScoped,
              state: collection.filters,
              onChange: updateFilters,
              activeFilterCount: collection.activeFilterCount,
              agents: agents.data ?? [],
              projects: isProjectScoped ? [] : (projects.data ?? []),
              labels: labels.data ?? [],
              currentUserId: userId,
              creators: collection.creators,
            }}
          />
          {error ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span>{error instanceof Error ? error.message : "Could not load tasks"}</span>
              <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
            </div>
          ) : null}
          {rowDetailsError ? (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <span>Task details couldn’t load.</span>
              <Button variant="ghost" size="sm" onClick={() => void retryRowDetails()}>Retry</Button>
            </div>
          ) : null}
          {pending ? (
            <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>
          ) : !error && (
            <>
              <div hidden={collection.layout !== "list"} className="design-task-list-panel">
                {collection.matchingItems.length ? (
                  <TaskList
                    key={isProjectScoped ? `${companyId}:${projectId}` : companyId}
                    items={listItems.map(enrichItem)}
                    allItems={collection.companyItems.map(enrichItem)}
                    preferenceLocation={userId ? { companyId, collectionKey: isProjectScoped ? `${LEGACY_PROJECT_COLLECTION_KEY}:${userId}` : `coordinator-tasks:${userId}` } : undefined}
                    collectionKey={JSON.stringify([companyId, projectId ?? null, userId, needsAttention, deferredQuery, participantAgentId, workspaceIds, collection.view, archivedView, collection.filters])}
                    sort={sort}
                    onSortChange={setSort}
                    preloadCompanyId={collection.layout === "list" ? companyId : null}
                    getArchiveAction={getArchiveAction}
                    issueLinkState={issueLinkState}
                    collapsedIds={collection.collapsedIds}
                    onCollapsedIdsChange={collection.setCollapsedIds}
                  />
                ) : empty}
              </div>
              {collection.layout === "board" ? (
                collection.matchingItems.length ? (
                  <KanbanBoard
                    showOverflowFades
                    issues={collection.matchingItems.map((item) => enrichIssueRow(item.issue))}
                    agents={agents.data}
                    liveIssueIds={liveIssueIds}
                    onUpdateIssue={(id, data) => update.mutate({ id, data })}
                  />
                ) : empty
              ) : null}
              <TaskListPagination
                hasMore={needsAttention ? attentionLimit < allAttentionIds.length : tasks.hasNextPage}
                isLoadingMore={isLoadingMore}
                error={loadMoreError}
                loadMore={loadMore}
                autoLoad={!deferredQuery && collection.activeFilterCount === 0}
              />
            </>
          )}
        </section>
      </TruncatedTextMarqueeProvider>
    </FlyoutAppearanceProvider>
  );
}
