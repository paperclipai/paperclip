import { useMemo, useRef, useState, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { ListChecks, SearchX } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { companyLabelsQuery } from "@/lib/company-labels-query";
import { formatUserLabel } from "@/lib/assignees";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { useDialogActions } from "@/context/DialogContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useIssueRowDetails } from "@/hooks/useIssueRowDetails";
import { useTaskArchiveAction } from "@/hooks/useTaskArchiveAction";
import { useTaskListCollection } from "@/hooks/useTaskListCollection";
import { EmptyState } from "./EmptyState";
import { KanbanBoard } from "./KanbanBoard";
import { TaskList, type TaskListItem } from "./TaskList";
import { TaskListPagination } from "./TaskListPagination";
import { TaskListToolbar } from "./TaskListToolbar";
import { TruncatedTextMarqueeProvider } from "./TruncatedText";
import { Button } from "./ui/button";
import { FlyoutAppearanceProvider } from "./ui/flyout";
import type { AvatarAgent } from "./AgentAvatar";
import type { TaskListColumnId } from "@/lib/task-list";

type TaskCollectionAgent = AvatarAgent & { id: string; name: string };
type TaskCollectionProject = { id: string; name: string };
type TaskLayout = "list" | "board";

function loadTaskLayout(key: string | null): TaskLayout {
  try {
    if (key && localStorage.getItem(key) === "board") return "board";
  } catch {}
  return "list";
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
  ariaLabel?: string;
  issueLinkState?: unknown;
  initialSearch?: string;
  onSearchChange?: (query: string) => void;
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
  ariaLabel = "Tasks",
  issueLinkState,
  initialSearch = "",
  onSearchChange,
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

  const layoutKey = companyId
    ? JSON.stringify(["paperclip:task-collection-layout:v1", collectionKey, companyId, userId ?? "anon"])
    : null;
  const [layoutPreference, setLayoutPreference] = useState(() => ({
    key: layoutKey,
    layout: loadTaskLayout(layoutKey),
  }));
  const layout = layoutPreference.key === layoutKey
    ? layoutPreference.layout
    : loadTaskLayout(layoutKey);
  const setLayout = (nextLayout: TaskLayout) => {
    setLayoutPreference({ key: layoutKey, layout: nextLayout });
    try {
      if (layoutKey) localStorage.setItem(layoutKey, nextLayout);
    } catch {}
  };

  const directory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId ?? "__no-company__"),
    queryFn: () => accessApi.listUserDirectory(companyId!),
    enabled: !!companyId,
  });
  const labels = useQuery({
    ...companyLabelsQuery(companyId ?? "__no-company__"),
    enabled: !!companyId,
  });

  const items = useMemo(
    () =>
      buildTaskListItems({
        issues,
        agents,
        projects,
        directoryUsers: directory.data?.users,
      }),
    [issues, agents, projects, directory.data?.users],
  );

  const viewStorageKey = `paperclip:task-collection-view:v1:${collectionKey}:${userId ?? "local-board"}`;
  const collection = useTaskListCollection({
    items,
    companyId,
    userId,
    viewStorageKey,
    initialQuery: initialSearch,
    onQueryChange: onSearchChange,
    view: "all",
    layout,
    onLayoutChange: setLayout,
    searchMode: "local",
    liveIssueIds,
    enableAgentCreatedVisibilityFilter,
  });

  const getArchiveAction = useTaskArchiveAction(companyId, userId);

  const { enrichIssueRow, error: rowDetailsError, retry: retryRowDetails } = useIssueRowDetails(
    companyId,
    listRef,
    `${collection.visibleItems.map((item) => item.issue.id).join(",")}:${[...collection.collapsedIds].join(",")}:${collection.layout}`,
    !isLoading && !error,
    issues,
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

  const empty = (
    <EmptyState
      icon={collection.narrowed ? SearchX : ListChecks}
      message={collection.narrowed ? emptyFilteredMessage : emptyMessage}
      action={collection.narrowed ? "Clear filters" : handleNewTask ? newTaskLabel : undefined}
      onAction={collection.narrowed ? collection.clear : handleNewTask}
    />
  );

  const shouldHideProjectFilter = hideProjectFilter ?? Boolean(projectId);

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
            allExpanded={collection.allExpanded}
            onToggleExpanded={collection.toggleExpanded}
            onNewTask={handleNewTask}
            newTaskLabel={newTaskLabel}
            filters={{
              enableRoutineTasksFilter,
              enableAgentCreatedVisibilityFilter,
              hideProjectFilter: shouldHideProjectFilter,
              state: collection.filters,
              onChange: collection.updateFilters,
              activeFilterCount: collection.activeFilterCount,
              agents: agents ?? [],
              projects: shouldHideProjectFilter ? [] : (projects ?? []),
              labels: labels.data ?? [],
              currentUserId: userId,
              creators: collection.creators,
            }}
          />
          {error ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span>{error instanceof Error ? error.message : "Could not load tasks"}</span>
              {onRetry ? (
                <Button variant="outline" size="sm" disabled={retrying} onClick={onRetry}>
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
          {isLoading ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading tasks…
            </p>
          ) : !error ? (
            <>
              <div hidden={collection.layout !== "list"} className="design-task-list-panel">
                {collection.matchingItems.length ? (
                  <TaskList
                    key={`${companyId ?? ""}:${collectionKey}`}
                    items={collection.visibleItems.map(enrichItem)}
                    allItems={collection.companyItems.map(enrichItem)}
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
