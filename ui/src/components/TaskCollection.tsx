import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { ListChecks, SearchX } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { companyLabelsQuery } from "@/lib/company-labels-query";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { formatUserLabel } from "@/lib/assignees";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import {
  saveTaskCollectionPreferences,
  taskCollectionPreferencesStorageKey,
  TASK_COLLECTION_PREFERENCES_VERSION,
} from "@/lib/task-collection-preferences";
import { useDialogActions } from "@/context/DialogContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useIssueHierarchyContext } from "@/hooks/useIssueHierarchyContext";
import { useIssueRowDetails } from "@/hooks/useIssueRowDetails";
import { useShowAgentCreatedTasks } from "@/hooks/useShowAgentCreatedTasks";
import { useTaskArchiveAction } from "@/hooks/useTaskArchiveAction";
import { useTaskListCollection } from "@/hooks/useTaskListCollection";
import { EmptyState } from "./EmptyState";
import { KanbanBoard } from "./KanbanBoard";
import { useQueryView } from "./QueryView";
import { TaskList, type TaskListItem } from "./TaskList";
import { TaskListPagination } from "./TaskListPagination";
import { TaskListToolbar } from "./TaskListToolbar";
import { TruncatedTextMarqueeProvider } from "./TruncatedText";
import { Button } from "./ui/button";
import { FlyoutAppearanceProvider } from "./ui/flyout";
import type { AvatarAgent } from "./AgentAvatar";
import type { IssueFilterState } from "@/lib/issue-filters";
import type { TaskListColumnId } from "@/lib/task-list";

type TaskCollectionAgent = AvatarAgent & { id: string; name: string };
type TaskCollectionProject = { id: string; name: string };
type TaskLayout = "list" | "board";

const SERVER_SEARCH_DEBOUNCE_MS = 250;
const HIERARCHY_ROW_BUDGET = 100;

function loadTaskLayout(
  key: string | null,
  companyId: string | null,
  legacyViewStateKey?: string,
): TaskLayout {
  try {
    if (key) {
      const stored = localStorage.getItem(key);
      if (stored === "board" || stored === "list") return stored;
    }
    if (legacyViewStateKey) {
      const envelopeKey = taskCollectionPreferencesStorageKey({
        companyId: companyId ?? "__unscoped__",
        collectionKey: legacyViewStateKey,
      });
      const current = localStorage.getItem(envelopeKey);
      if (current) {
        const parsed = JSON.parse(current) as { version?: number; viewState?: { viewMode?: string } };
        if (parsed.version === TASK_COLLECTION_PREFERENCES_VERSION && parsed.viewState?.viewMode === "board") {
          return "board";
        }
      }
      const legacy = localStorage.getItem(
        companyId ? `${legacyViewStateKey}:${companyId}` : legacyViewStateKey,
      );
      if (legacy) {
        const parsed = JSON.parse(legacy) as { viewMode?: string };
        if (parsed.viewMode === "board") return "board";
      }
    }
  } catch {}
  return "list";
}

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

export function buildTaskListItems({
  issues,
  agents,
  projects,
  directoryUsers,
  unreadIds,
}: {
  issues: readonly Issue[];
  agents?: readonly TaskCollectionAgent[];
  projects?: readonly TaskCollectionProject[];
  directoryUsers?: Parameters<typeof buildCompanyUserProfileMap>[0];
  unreadIds?: ReadonlySet<string>;
}): TaskListItem[] {
  const users = buildCompanyUserProfileMap(directoryUsers);
  const agentById = new Map(agents?.map((agent) => [agent.id, agent]));
  const projectById = new Map(projects?.map((project) => [project.id, project]));
  return [...new Map(issues.map((issue) => [issue.id, issue])).values()].map((issue) => ({
    issue: {
      ...issue,
      project: issue.project ?? (issue.projectId ? (projectById.get(issue.projectId) as Issue["project"]) : undefined),
    },
    unread: Boolean(unreadIds?.has(issue.id) || issue.isUnreadForMe === true),
    createdBy: issue.createdByAgentId
      ? agentById.get(issue.createdByAgentId)?.name ?? "Unknown agent"
      : users.get(issue.createdByUserId ?? "")?.label ?? "Unknown user",
    assignee: issue.assigneeAgentId
      ? agentById.get(issue.assigneeAgentId)?.name ?? "Unknown agent"
      : users.get(issue.assigneeUserId ?? "")?.label ?? formatUserLabel(issue.assigneeUserId),
    assigneeAgent: issue.assigneeAgentId ? agentById.get(issue.assigneeAgentId) : undefined,
    assigneeUserAvatarUrl: users.get(issue.assigneeUserId ?? "")?.image,
  }));
}

export interface TaskCollectionProps {
  companyId: string | null;
  issues: Issue[];
  isLoading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  retrying?: boolean;
  agents?: TaskCollectionAgent[];
  projects?: TaskCollectionProject[];
  liveIssueIds?: ReadonlySet<string>;
  /** When scoped to a single project, hides the Project filter and defaults New Task to this project. */
  projectId?: string;
  /** Stable key for persisting layout and column preferences per surface. */
  collectionKey: string;
  /** Optional shared preference key used to synchronize showAgentCreatedTasks and legacy board layout state. */
  viewStateKey?: string;
  ariaLabel?: string;
  issueLinkState?: unknown;
  initialSearch?: string;
  onSearchChange?: (query: string) => void;
  /** Optional server-side search filter payload passed to issuesApi.listCompact when searchWithinLoadedIssues is false. */
  searchFilters?: Record<string, unknown>;
  /** When false and searchFilters is provided, search queries execute server-side via issuesApi.listCompact. */
  searchWithinLoadedIssues?: boolean;
  initialColumns?: readonly TaskListColumnId[];
  enableAgentCreatedVisibilityFilter?: boolean;
  enableRoutineTasksFilter?: boolean;
  hideProjectFilter?: boolean;
  newTaskLabel?: string;
  createIssueDefaults?: Record<string, unknown>;
  onNewTask?: () => void;
  showNewTask?: boolean;
  emptyMessage?: string;
  emptyFilteredMessage?: string;
  onUpdateIssue: (id: string, data: Record<string, unknown>) => void;
  preloadCompanyId?: string | null;
  pagination?: ComponentProps<typeof TaskListPagination>;
}

/**
 * Canonical task list collection shared across scoped task surfaces (Projects,
 * Execution Workspaces, Routine runs, Plugin slots). Built from the same
 * TaskListToolbar, TaskList, KanbanBoard, and useTaskListCollection primitives
 * as `/:company/issues` so every task list in Paperclip shares one design system.
 */
export function TaskCollection({
  companyId,
  issues,
  isLoading = false,
  error = null,
  onRetry,
  retrying = false,
  agents,
  projects,
  liveIssueIds,
  projectId,
  collectionKey,
  viewStateKey,
  ariaLabel = "Tasks",
  issueLinkState,
  initialSearch = "",
  onSearchChange,
  searchFilters,
  searchWithinLoadedIssues = true,
  initialColumns,
  enableAgentCreatedVisibilityFilter = false,
  enableRoutineTasksFilter = true,
  hideProjectFilter,
  newTaskLabel = "New Task",
  createIssueDefaults,
  onNewTask,
  showNewTask = true,
  emptyMessage = "No tasks yet.",
  emptyFilteredMessage = "No tasks match this view",
  onUpdateIssue,
  preloadCompanyId = null,
  pagination,
}: TaskCollectionProps) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const { openNewIssue } = useDialogActions();
  const listRef = useRef<HTMLElement>(null);
  const preferenceKey = viewStateKey ?? collectionKey;
  const persistedShowAgentCreatedTasks = useShowAgentCreatedTasks(companyId, preferenceKey);

  const layoutKey = companyId
    ? JSON.stringify(["paperclip:task-collection-layout:v1", collectionKey, companyId, userId ?? "anon"])
    : null;
  const [layoutPreference, setLayoutPreference] = useState(() => ({
    key: layoutKey,
    layout: loadTaskLayout(layoutKey, companyId, viewStateKey),
  }));
  const layout = layoutPreference.key === layoutKey
    ? layoutPreference.layout
    : loadTaskLayout(layoutKey, companyId, viewStateKey);
  const setLayout = (nextLayout: TaskLayout) => {
    setLayoutPreference({ key: layoutKey, layout: nextLayout });
    try {
      if (layoutKey) localStorage.setItem(layoutKey, nextLayout);
    } catch {}
  };

  const [queryState, setQueryState] = useState(initialSearch);
  const [debouncedQuery, setDebouncedQuery] = useState(initialSearch);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryState);
    }, SERVER_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [queryState]);

  const normalizedServerSearch = debouncedQuery.trim().toLowerCase();
  const serverSearchEnabled = Boolean(
    companyId
    && searchFilters
    && searchWithinLoadedIssues === false
    && normalizedServerSearch.length > 0,
  );

  const serverSearchQuery = useQuery<Issue[]>({
    queryKey: [
      ...queryKeys.issues.list(companyId ?? "__no-company__"),
      "task-collection-search",
      collectionKey,
      searchFilters,
      normalizedServerSearch,
    ],
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        companyId!,
        {
          ...searchFilters,
          q: normalizedServerSearch,
          limit: 500,
        },
        { signal },
      ) as Promise<Issue[]>,
    enabled: serverSearchEnabled,
    staleTime: 15_000,
  });

  const serverSearchView = useQueryView(serverSearchQuery);
  const directory = useQuery(companyUserDirectoryQueryOptions(companyId));
  const labels = useQuery({
    ...companyLabelsQuery(companyId ?? "__no-company__"),
    enabled: !!companyId,
  });

  const effectiveIssues = serverSearchEnabled ? (serverSearchQuery.data ?? []) : issues;
  const items = useMemo(
    () =>
      buildTaskListItems({
        issues: effectiveIssues,
        agents,
        projects,
        directoryUsers: directory.data?.users,
      }),
    [effectiveIssues, agents, projects, directory.data?.users],
  );

  const viewStorageKey = `paperclip:task-collection-view:v1:${collectionKey}:${userId ?? "local-board"}`;
  const collection = useTaskListCollection({
    items,
    companyId,
    userId,
    viewStorageKey,
    query: queryState,
    onQueryChange: (next) => {
      setQueryState(next);
      onSearchChange?.(next);
    },
    view: "all",
    layout,
    onLayoutChange: setLayout,
    initialFilters: enableAgentCreatedVisibilityFilter
      ? { showAgentCreatedTasks: persistedShowAgentCreatedTasks }
      : undefined,
    searchMode: serverSearchEnabled ? "server" : "local",
    liveIssueIds,
    enableAgentCreatedVisibilityFilter,
  });

  useEffect(() => {
    if (!enableAgentCreatedVisibilityFilter) return;
    if (collection.filters.showAgentCreatedTasks !== persistedShowAgentCreatedTasks) {
      collection.updateFilters({ showAgentCreatedTasks: persistedShowAgentCreatedTasks });
    }
  }, [
    enableAgentCreatedVisibilityFilter,
    persistedShowAgentCreatedTasks,
    collection.filters.showAgentCreatedTasks,
  ]);

  const handleUpdateFilters = (patch: Partial<IssueFilterState>) => {
    collection.updateFilters(patch);
    if (enableAgentCreatedVisibilityFilter && patch.showAgentCreatedTasks !== undefined) {
      persistShowAgentCreatedTasks(companyId, preferenceKey, patch.showAgentCreatedTasks);
    }
  };

  const hierarchyEnabled = Boolean(
    enableAgentCreatedVisibilityFilter
    && !collection.filters.showAgentCreatedTasks
    && !collection.filters.routineTasksOnly
    && collection.layout === "list"
    && companyId
    && !isLoading
    && !error,
  );
  const matchingIssues = useMemo(
    () => collection.matchingItems.map((item) => item.issue),
    [collection.matchingItems],
  );
  const collapsedParentIds = useMemo(
    () => [...collection.collapsedIds],
    [collection.collapsedIds],
  );
  const hierarchy = useIssueHierarchyContext(
    companyId,
    matchingIssues,
    collapsedParentIds,
    hierarchyEnabled,
    HIERARCHY_ROW_BUDGET,
  );

  const hierarchyContextItems = useMemo(() => {
    if (!hierarchyEnabled || !hierarchy.issues.length) {
      return null;
    }
    const extraItems = buildTaskListItems({
      issues: hierarchy.issues,
      agents,
      projects,
      directoryUsers: directory.data?.users,
    });
    const mergeUnique = (base: readonly TaskListItem[]) => {
      const byId = new Map<string, TaskListItem>();
      for (const item of base) byId.set(item.issue.id, item);
      for (const item of extraItems) {
        if (!byId.has(item.issue.id)) byId.set(item.issue.id, item);
      }
      return [...byId.values()];
    };
    return {
      visibleItems: mergeUnique(collection.visibleItems),
      allItems: mergeUnique(collection.companyItems),
    };
  }, [
    hierarchyEnabled,
    hierarchy.issues,
    agents,
    projects,
    directory.data?.users,
    collection.visibleItems,
    collection.companyItems,
  ]);

  const listVisibleItems = hierarchyContextItems?.visibleItems ?? collection.visibleItems;
  const listAllItems = hierarchyContextItems?.allItems ?? collection.companyItems;
  const mergedParentIds = useMemo(
    () => new Set(listAllItems.flatMap((item) => (item.issue.parentId ? [item.issue.parentId] : []))),
    [listAllItems],
  );
  const allExpanded = ![...mergedParentIds].some((id) => collection.collapsedIds.has(id));
  const toggleExpanded = () => collection.setCollapsedIds(allExpanded ? mergedParentIds : new Set());

  const getArchiveAction = useTaskArchiveAction(companyId, userId);

  const { enrichIssueRow, error: rowDetailsError, retry: retryRowDetails } = useIssueRowDetails(
    companyId,
    listRef,
    `${listVisibleItems.map((item) => item.issue.id).join(",")}:${collapsedParentIds.join(",")}:${collection.layout}`,
    !isLoading && !error,
    effectiveIssues,
  );
  const enrichItem = (item: TaskListItem): TaskListItem => ({ ...item, issue: enrichIssueRow(item.issue) });

  const resolvedCreateDefaults = useMemo(() => {
    const defaults: Record<string, unknown> = { ...(createIssueDefaults ?? {}) };
    if (projectId && defaults.projectId === undefined) defaults.projectId = projectId;
    return defaults;
  }, [createIssueDefaults, projectId]);

  const handleNewTask = showNewTask
    ? (onNewTask ?? (() => openNewIssue(resolvedCreateDefaults)))
    : undefined;

  const handleClear = () => {
    collection.clear();
    if (enableAgentCreatedVisibilityFilter && collection.filters.showAgentCreatedTasks) {
      persistShowAgentCreatedTasks(companyId, preferenceKey, false);
    }
  };

  const empty = (
    <EmptyState
      icon={collection.narrowed ? SearchX : ListChecks}
      message={collection.narrowed ? emptyFilteredMessage : emptyMessage}
      action={collection.narrowed ? "Clear filters" : handleNewTask ? newTaskLabel : undefined}
      onAction={collection.narrowed ? handleClear : handleNewTask}
    />
  );

  const kanbanLiveIssueIds = useMemo(
    () => (liveIssueIds instanceof Set ? (liveIssueIds as Set<string>) : liveIssueIds ? new Set(liveIssueIds) : undefined),
    [liveIssueIds],
  );
  const shouldHideProjectFilter = hideProjectFilter ?? Boolean(projectId);
  const serverSearchError = serverSearchEnabled && serverSearchView.kind === "error"
    ? (serverSearchView.error instanceof Error ? serverSearchView.error : new Error("Search failed"))
    : null;
  const effectiveError = error ?? serverSearchError;
  const effectiveOnRetry = error
    ? onRetry
    : serverSearchError
      ? () => void serverSearchView.retry()
      : onRetry;
  const effectiveRetrying = error
    ? retrying
    : serverSearchError
      ? serverSearchView.isFetching
      : retrying;
  const collectionLoading = Boolean(
    isLoading
    || (serverSearchEnabled && (serverSearchView.kind === "loading" || serverSearchView.kind === "reconnecting"))
    || (hierarchyEnabled && hierarchy.isLoading),
  );

  return (
    <FlyoutAppearanceProvider>
      <TruncatedTextMarqueeProvider>
        <section
          ref={listRef}
          className="coordinator-task-list task-row-design-preview flex min-w-0 flex-col gap-8"
          aria-label={ariaLabel}
        >
          <TaskListToolbar
            viewControl={null}
            query={collection.query}
            onQueryChange={collection.setQuery}
            layout={collection.layout}
            onLayoutChange={collection.setLayout}
            allExpanded={allExpanded}
            onToggleExpanded={toggleExpanded}
            onNewTask={handleNewTask}
            newTaskLabel={newTaskLabel}
            filters={{
              enableRoutineTasksFilter,
              enableAgentCreatedVisibilityFilter,
              hideProjectFilter: shouldHideProjectFilter,
              state: collection.filters,
              onChange: handleUpdateFilters,
              activeFilterCount: collection.activeFilterCount,
              agents: agents ?? [],
              projects: shouldHideProjectFilter ? [] : (projects ?? []),
              labels: labels.data ?? [],
              currentUserId: userId,
              creators: collection.creators,
            }}
          />
          {effectiveError ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span>{effectiveError instanceof Error ? effectiveError.message : "Could not load tasks"}</span>
              {effectiveOnRetry ? (
                <Button variant="outline" size="sm" disabled={effectiveRetrying} onClick={effectiveOnRetry}>
                  Retry
                </Button>
              ) : null}
            </div>
          ) : null}
          {rowDetailsError ? (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <span>Task details couldn’t load.</span>
              <Button variant="ghost" size="sm" onClick={() => void retryRowDetails()}>
                Retry
              </Button>
            </div>
          ) : null}
          {collectionLoading ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading tasks…
            </p>
          ) : !effectiveError ? (
            <>
              <div hidden={collection.layout !== "list"} className="design-task-list-panel">
                {collection.matchingItems.length ? (
                  <TaskList
                    key={`${companyId ?? ""}:${collectionKey}`}
                    items={listVisibleItems.map(enrichItem)}
                    allItems={listAllItems.map(enrichItem)}
                    initialColumns={initialColumns}
                    preferenceLocation={
                      companyId && userId ? { companyId, collectionKey: `${collectionKey}:${userId}` } : undefined
                    }
                    collectionKey={JSON.stringify([
                      companyId,
                      userId,
                      collectionKey,
                      collection.query,
                      collection.filters,
                    ])}
                    preloadCompanyId={collection.layout === "list" ? preloadCompanyId : null}
                    getArchiveAction={getArchiveAction}
                    issueLinkState={issueLinkState}
                    collapsedIds={collection.collapsedIds}
                    onCollapsedIdsChange={collection.setCollapsedIds}
                  />
                ) : (
                  empty
                )}
              </div>
              {collection.layout === "board" ? (
                collection.matchingItems.length ? (
                  <KanbanBoard
                    showOverflowFades
                    issues={collection.matchingItems.map((item) => enrichIssueRow(item.issue))}
                    agents={agents}
                    liveIssueIds={kanbanLiveIssueIds}
                    onUpdateIssue={onUpdateIssue}
                  />
                ) : (
                  empty
                )
              ) : null}
              {pagination ? <TaskListPagination {...pagination} /> : null}
            </>
          ) : null}
        </section>
      </TruncatedTextMarqueeProvider>
    </FlyoutAppearanceProvider>
  );
}
