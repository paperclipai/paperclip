import { PERSONAL_ARCHIVE_QUERY_KEY } from "@/lib/inboxArchiveCache";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { readTaskListSortParams, taskListOrderToIssueSort, type TaskListSort } from "@/lib/task-list";
import { useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";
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
import { TaskList, type TaskListItem } from "@/components/TaskList";
import { TaskListToolbar } from "@/components/TaskListToolbar";
import { TruncatedTextMarqueeProvider } from "@/components/TruncatedText";
import { Button } from "@/components/ui/button";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { useTaskListCollection } from "@/hooks/useTaskListCollection";
import { useTaskArchiveAction } from "@/hooks/useTaskArchiveAction";
import { useIssueRowDetails } from "@/hooks/useIssueRowDetails";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { collectLiveIssueIds } from "@/lib/liveIssueIds";
import { formatUserLabel } from "@/lib/assignees";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { createIssueDetailLocationState } from "@/lib/issueDetailBreadcrumb";
import { defaultIssueFilterState, issueUpdatedServerBefore, readIssueUpdatedParams, resolveFilteredTaskAgent, writeIssueUpdatedParams, type IssueFilterState } from "@/lib/issue-filters";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { uiRefresh } from "@/lib/ui-refresh";
import { loadTaskListView, saveTaskListView, taskListViews, taskListViewStorageKey, type TaskListView } from "@/lib/task-list-views";
import { normalizeTaskViewKey, ORGANIZATION_SCOPED_PARAMS, taskView } from "@/lib/task-views";
import type { Issue } from "@paperclipai/shared";

const pageSize = 200;

export function coordinatorTaskReadStateFilters(view: TaskListView): { includeReadState: true; unreadForUserId?: "me" } {
  return view === "unread" ? { includeReadState: true, unreadForUserId: "me" } : { includeReadState: true };
}

export function coordinatorAttentionTaskFilters({ ids, q, participantAgentId, originKind, includeBlockedBy }: {
  ids: string[]; q?: string; participantAgentId?: string; originKind?: string; includeBlockedBy?: boolean;
}) {
  return {
    ids, projection: "index" as const, limit: 100, q, participantAgentId, originKind, includeBlockedBy,
    includeAgentCreatedTasks: true, includeRoutineExecutions: true, ...coordinatorTaskReadStateFilters("blocked"),
  };
}

type TaskLayout = "list" | "board";

function loadTaskLayout(key: string | null): TaskLayout {
  try {
    if (key && localStorage.getItem(key) === "board") return "board";
  } catch {}
  return "list";
}

/** Coordinator's existing IA and attention feed, rendered with the production
 * components reviewed in Design proposals / Pages / Tasks. */
export function CoordinatorTasks({ viewControl }: { viewControl?: ReactNode } = {}) {
  const { selectedCompanyId: companyId } = useCompany();
  const { userId, loaded: identitySettled } = useCoordinatorWorkspaceEnabled();
  const { openNewIssue } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const client = useQueryClient();
  const listRef = useRef<HTMLElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const layoutKey = companyId && userId
    ? JSON.stringify(["paperclip:coordinator-task-layout:v1", companyId, userId])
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
  const urlAssignee = JSON.stringify(params.getAll("assignee"));
  const urlStatuses = JSON.stringify(params.getAll("status"));
  const urlLabels = JSON.stringify(params.getAll("label").filter(Boolean));
  const urlView = params.get("view");
  const urlUpdatedFilter = readIssueUpdatedParams(params);
  const urlUpdated = JSON.stringify(urlUpdatedFilter);
  const updatedBefore = issueUpdatedServerBefore(urlUpdatedFilter);
  const viewStorageKey = taskListViewStorageKey("coordinator", userId ?? "local-board");
  const [preference, setPreference] = useState(() => ({ key: viewStorageKey, view: loadTaskListView(viewStorageKey, undefined, "inbox") }));
  const savedView = preference.key === viewStorageKey ? preference.view : loadTaskListView(viewStorageKey, undefined, "inbox");
  const explicitView = urlView === "needs_attention" ? "blocked" : taskListViews.find(option => option.value === urlView)?.value;
  const organizationScoped = [...ORGANIZATION_SCOPED_PARAMS, "workspaceId", "status", "label", "sortField", "sortDir"].some(param => params.getAll(param).some(Boolean));
  const view: TaskListView = explicitView ?? (organizationScoped || normalizeTaskViewKey(urlView) ? "all" : savedView);
  useEffect(() => {
    if (!identitySettled) return;
    saveTaskListView(viewStorageKey, view);
    setPreference(current => current.key === viewStorageKey && current.view === view ? current : { key: viewStorageKey, view });
  }, [identitySettled, viewStorageKey, view]);
  useEffect(() => {
    if (!identitySettled || urlView) return;
    setParams(current => {
      const next = new URLSearchParams(current);
      next.set("view", view === "blocked" ? "needs_attention" : view);
      return next;
    }, { replace: true });
  }, [identitySettled, urlView, view, setParams]);
  const sort = readTaskListSortParams(params);
  const includeBlockedBy = sort?.column === "workflow";
  const setSort = (nextSort: TaskListSort | undefined) => setParams(current => {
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
  const previousUrlFilters = useRef({ assignee: urlAssignee, participantAgentId, statuses: urlStatuses, labels: urlLabels, view: urlView, routineTasksOnly, updated: urlUpdated });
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
  const setQuery = (value: string) => setParams(current => {
    const next = new URLSearchParams(current);
    if (value) next.set("q", value); else next.delete("q");
    return next;
  }, { replace: true });
  const setView = (nextView: TaskListView) => setParams(current => {
    const next = new URLSearchParams(current);
    next.set("view", nextView === "blocked" ? "needs_attention" : nextView);
    return next;
  });

  const tasks = useInfiniteQuery({
    queryKey: [...queryKeys.issues.coordinatorTable(companyId!), "index", userId, deferredQuery, participantAgentId, workspaceIds, originKind, serverSortField, serverSortDir, includeBlockedBy, updatedBefore ?? "__any__", view === "unread", hideArchived, PERSONAL_ARCHIVE_QUERY_KEY, inboxArchive],
    queryFn: async ({ pageParam, signal }) => {
      const pages = await Promise.all((workspaceIds.length ? workspaceIds : [undefined]).map(workspaceId => issuesApi.listCompact(companyId!, {
      projection: "index", limit: pageSize, offset: pageParam, includeAgentCreatedTasks: true, includeRoutineExecutions: true,
      sortField: serverSortField, sortDir: serverSortDir,
      includeBlockedBy: includeBlockedBy || undefined, updatedBefore, q: deferredQuery || undefined, participantAgentId, workspaceId, originKind,
      ...coordinatorTaskReadStateFilters(view),
      inboxArchivedByUserId: hideArchived && userId ? "me" : undefined,
      inboxArchive,
      }, { signal })));
      return { items: pages.flat(), hasNextPage: pages.some(page => page.length === pageSize) };
    },
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) => last.hasNextPage ? offset + pageSize : undefined,
    enabled: !!companyId && !needsAttention && (!archivedView || !!userId),
  });
  const attention = useQuery({ queryKey: coordinatorAttentionTasksQueryKey(companyId!, userId),
    queryFn: () => attentionApi.taskIndex(companyId!), enabled: !!companyId && !!userId && needsAttention });
  // Resolve every pending task in bounded index batches, including tasks outside
  // the first list page. Keep full task enrichment out of the collection read.
  const attentionScope = JSON.stringify([companyId, userId, needsAttention, deferredQuery, participantAgentId, workspaceIds, originKind, includeBlockedBy]);
  const [attentionPaging, setAttentionPaging] = useState({ scope: attentionScope, limit: 100 });
  const attentionLimit = attentionPaging.scope === attentionScope ? attentionPaging.limit : 100;
  const allAttentionIds = needsAttention ? attention.data?.taskIds ?? [] : [];
  const attentionIds = allAttentionIds.slice(0, attentionLimit);
  const attentionBatches = Array.from({ length: Math.ceil(attentionIds.length / 100) }, (_, index) => attentionIds.slice(index * 100, (index + 1) * 100));
  const attentionTasks = useQueries({ queries: attentionBatches.map(ids => ({
    queryKey: [...queryKeys.issues.coordinatorAttentionIndex(companyId!), userId, participantAgentId, deferredQuery, originKind, includeBlockedBy, ids],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const rows = await issuesApi.listCompact(companyId!, coordinatorAttentionTaskFilters({
        ids, q: deferredQuery || undefined, participantAgentId, originKind, includeBlockedBy: includeBlockedBy || undefined,
      }), { signal });
      if (!deferredQuery && !participantAgentId && !originKind && ids.some(id => !rows.some(row => row.id === id))) {
        throw new Error("Some tasks with pending decisions couldn’t load.");
      }
      return rows;
    },
    enabled: !!companyId,
  })) });
  const agents = useQuery({ ...companyAgentsQuery(companyId!), enabled: !!companyId });
  const projects = useQuery({ ...companyProjectsQuery(companyId!, { includeArchived: true }), enabled: !!companyId });
  const directory = useQuery({ queryKey: queryKeys.access.companyUserDirectory(companyId!), queryFn: () => accessApi.listUserDirectory(companyId!), enabled: !!companyId });
  const labels = useQuery({ ...companyLabelsQuery(companyId!), enabled: !!companyId });
  const sharedLiveRuns = useSharedPollingQuery({ companyId, resourceKey: "live-runs", queryKey: queryKeys.liveRuns(companyId!), enabled: !!companyId, refetchInterval: false, leaderOnly: true });
  const liveRuns = useQuery({ queryKey: queryKeys.liveRuns(companyId!), queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!), enabled: sharedLiveRuns.enabled, refetchInterval: sharedLiveRuns.refetchInterval });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns.data, liveRuns.dataUpdatedAt);
  const users = buildCompanyUserProfileMap(directory.data?.users);
  const agentById = new Map(agents.data?.map(agent => [agent.id, agent]));
  const projectById = new Map(projects.data?.map(project => [project.id, project]));
  const records = (needsAttention ? attentionTasks.flatMap(task => task.data ?? []) : tasks.data?.pages.flatMap(page => page.items) ?? []) as Issue[];
  const unreadIds = new Set(view === "unread" ? records.map(issue => issue.id) : []);
  const parentIds = view === "unread" ? [...new Set(records.flatMap(issue =>
    issue.parentId && !unreadIds.has(issue.parentId) ? [issue.parentId] : []))].sort() : [];
  const parentContext = useQuery({
    queryKey: [...queryKeys.issues.list(companyId!), "coordinator-unread-ancestors", userId, parentIds],
    enabled: !!companyId && parentIds.length > 0,
    queryFn: async ({ signal }) => {
      const parents: Issue[] = [];
      const seen = new Set(records.map(issue => issue.id));
      let ids = parentIds;
      while (ids.length) {
        for (const id of ids) seen.add(id);
        const rows: Issue[] = [];
        for (let offset = 0; offset < ids.length; offset += 100) {
          rows.push(...await issuesApi.listCompact(companyId!, {
            ids: ids.slice(offset, offset + 100), projection: "index", limit: 100,
            includeAgentCreatedTasks: true, includeRoutineExecutions: true,
          }, { signal }) as Issue[]);
        }
        parents.push(...rows);
        ids = [...new Set(rows.flatMap(issue => issue.parentId && !seen.has(issue.parentId) ? [issue.parentId] : []))];
      }
      return parents;
    },
  });
  const recordsWithContext = [...records, ...(view === "unread" ? parentContext.data ?? [] : [])];
  const scopedRecords = needsAttention && workspaceIds.length ? records.filter(issue =>
    workspaceIds.includes(issue.executionWorkspaceId ?? "") || workspaceIds.includes(issue.projectWorkspaceId ?? "")) : recordsWithContext;
  const items: TaskListItem[] = [...new Map(scopedRecords.map(issue => [issue.id, issue])).values()].map(issue => ({
    issue: { ...issue, project: issue.project ?? projectById.get(issue.projectId ?? "") },
    unread: unreadIds.has(issue.id) || issue.isUnreadForMe === true,
    createdBy: issue.createdByAgentId ? agentById.get(issue.createdByAgentId)?.name ?? "Unknown agent" : users.get(issue.createdByUserId ?? "")?.label ?? "Unknown user",
    assignee: issue.assigneeAgentId ? agentById.get(issue.assigneeAgentId)?.name ?? "Unknown agent" : users.get(issue.assigneeUserId ?? "")?.label ?? formatUserLabel(issue.assigneeUserId),
    assigneeAgent: agentById.get(issue.assigneeAgentId ?? ""),
    assigneeUserAvatarUrl: users.get(issue.assigneeUserId ?? "")?.image,
  }));
  const collection = useTaskListCollection({ items, companyId, userId, query, onQueryChange: setQuery, view: needsAttention ? "all" : view,
    layout, onLayoutChange: setLayout,
    searchMode: "server",
    liveIssueIds: collectLiveIssueIds(liveRuns.data, records),
    viewStorageKey,
    initialFilters: { labels: params.getAll("label").filter(Boolean), assignees: params.getAll("assignee"), participantAgentId: participantAgentId ?? null, statuses: initialStatuses, routineTasksOnly, ...urlUpdatedFilter },
  });
  const filteredAgent = resolveFilteredTaskAgent(agents.data, collection.filters.participantAgentId, collection.filters.assignees);
  const pageTitle = filteredAgent ? `${filteredAgent.name}'s Tasks` : "Tasks";
  const filteredAgentLeadingKey = filteredAgent
    ? JSON.stringify([filteredAgent.id, filteredAgent.avatarUrl ?? null, filteredAgent.appearance ?? null])
    : undefined;
  useEffect(() => {
    setBreadcrumbs([
      filteredAgent
        ? {
            label: `${filteredAgent.name}'s Tasks`,
            leading: <AgentAvatar agent={filteredAgent} size={uiRefresh ? 32 : 24} />,
            leadingKey: `agent-tasks:${filteredAgentLeadingKey}`,
          }
        : { label: "Tasks" },
    ]);
  }, [setBreadcrumbs, filteredAgent?.id, filteredAgent?.name, filteredAgentLeadingKey]);
  useEffect(() => {
    const previous = previousUrlFilters.current;
    if (previous.assignee === urlAssignee && previous.participantAgentId === participantAgentId && previous.view === urlView && previous.statuses === urlStatuses && previous.labels === urlLabels && previous.routineTasksOnly === routineTasksOnly && previous.updated === urlUpdated) return;
    previousUrlFilters.current = { assignee: urlAssignee, participantAgentId, statuses: urlStatuses, labels: urlLabels, view: urlView, routineTasksOnly, updated: urlUpdated };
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
    const updatedChanged = patch.updatedWithin !== undefined || patch.updatedFrom !== undefined || patch.updatedTo !== undefined;
    if (patch.assignees === undefined && patch.participantAgentId === undefined && patch.statuses === undefined && patch.labels === undefined && patch.routineTasksOnly === undefined && !updatedChanged) return;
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
    const next = new URLSearchParams(params);
    for (const key of ["q", "assignee", "participantAgentId", "status", "label", "originKind", "updated", "updatedFrom", "updatedTo"]) next.delete(key);
    if (!needsAttention && !archivedView) next.set("view", "all");
    navigate({ search: next.toString(), hash: location.hash }, { replace: true });
  };
  const cancelTask = useTaskCancellation();
  const update = useMutation({ mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => data.status === "cancelled" ? cancelTask(id, data) : issuesApi.update(id, data),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.issues.list(companyId!) }); void client.invalidateQueries({ queryKey: queryKeys.attention(companyId!) }); },
  });
  const attentionMoreError = attentionTasks.slice(1).find(task => task.error)?.error;
  const isLoadingMore = needsAttention ? attentionTasks.slice(1).some(task => task.isFetching) : tasks.isFetchingNextPage;
  const loadMoreError = needsAttention ? attentionMoreError : tasks.isFetchNextPageError ? tasks.error : null;
  const loadMore = () => {
    if (!needsAttention) {
      if (tasks.hasNextPage && !tasks.isFetching) void tasks.fetchNextPage({ cancelRefetch: false });
    } else if (!attentionTasks.some(task => task.isFetching)) {
      if (attentionMoreError) {
        for (const task of attentionTasks) if (task.error) void task.refetch();
      } else {
        setAttentionPaging(current => current.scope === attentionScope && current.limit !== attentionLimit
          ? current : { scope: attentionScope, limit: attentionLimit + 100 });
      }
    }
  };
  const error = (needsAttention ? attention.error ?? attentionTasks[0]?.error : tasks.isFetchNextPageError ? null : tasks.error)
    ?? (view === "unread" ? parentContext.error : null)
    ?? agents.error ?? projects.error ?? directory.error ?? labels.error ?? (update.error instanceof TaskCancellationDismissedError ? null : update.error)
    ?? (collection.filters.liveOnly ? liveRuns.error : null);
  const pending = (needsAttention ? attention.isPending || (records.length === 0 && attentionTasks.some(task => task.isPending)) : tasks.isPending)
    || (view === "unread" && parentIds.length > 0 && parentContext.isPending)
    || (collection.filters.liveOnly && liveRuns.isPending);
  // The coordinator task list is loaded once its first page of rows (or error/empty
  // state) renders; do not wait for sidebar summary or visible-row enrichment reads.
  usePageContentReady(
    !companyId || (archivedView && identitySettled && !userId) || !pending || Boolean(error),
  );
  useWarmTaskDetailCode(!pending && !error && items.length > 0);
  const { enrichIssueRow, error: rowDetailsError, retry: retryRowDetails } = useIssueRowDetails(
    companyId, listRef,
    `${collection.visibleItems.map(item => item.issue.id).join(",")}:${[...collection.collapsedIds].join(",")}:${collection.layout}`,
    !pending && !error,
    recordsWithContext,
  );
  const enrichItem = (item: TaskListItem): TaskListItem => ({ ...item, issue: enrichIssueRow(item.issue) });
  const narrowed = query || collection.activeFilterCount || view === "inbox" || view === "unread";
  const empty = <EmptyState icon={narrowed ? SearchX : ListChecks}
    message={narrowed ? "No tasks match this view" : archivedView ? "No archived tasks" : needsAttention ? "No tasks need a decision." : "No tasks in this organization"}
    action={narrowed ? "Clear filters" : needsAttention || archivedView ? undefined : "New Task"}
    onAction={narrowed ? clearFilters : () => openNewIssue()} />;
  const issueLinkState = createIssueDetailLocationState(pageTitle, `${location.pathname}${location.search}`, "issues");
  const retry = () => {
    update.reset();
    void (needsAttention ? attention.refetch() : tasks.refetch());
    for (const task of attentionTasks) void task.refetch();
    if (view === "unread" && parentIds.length) void parentContext.refetch();
    void agents.refetch(); void projects.refetch(); void directory.refetch(); void labels.refetch();
    if (collection.filters.liveOnly) void liveRuns.refetch();
  };

  if (!companyId) return <EmptyState icon={ListChecks} message="Select an organization to view tasks." />;
  if (archivedView && identitySettled && !userId) return <EmptyState icon={ListChecks} message="Sign in to view archived tasks." />;
  return <FlyoutAppearanceProvider><TruncatedTextMarqueeProvider><section ref={listRef} className="coordinator-task-list task-row-design-preview flex min-w-0 flex-col gap-8" aria-label="Tasks">
    <TaskListToolbar view={view} onViewChange={setView} viewControl={viewControl}
      query={collection.query} onQueryChange={collection.setQuery} layout={collection.layout} onLayoutChange={collection.setLayout}
      allExpanded={collection.allExpanded} onToggleExpanded={collection.toggleExpanded} onNewTask={() => openNewIssue()}
      filters={{ enableRoutineTasksFilter: true, state: collection.filters, onChange: updateFilters, activeFilterCount: collection.activeFilterCount,
        agents: agents.data ?? [], projects: projects.data ?? [], labels: labels.data ?? [], currentUserId: userId, creators: collection.creators }} />
    {error ? <div role="alert" className="flex items-center gap-2 text-sm text-destructive"><span>{error instanceof Error ? error.message : "Could not load tasks"}</span><Button variant="outline" size="sm" onClick={retry}>Retry</Button></div> : null}
    {rowDetailsError ? <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><span>Task details couldn’t load.</span><Button variant="ghost" size="sm" onClick={() => void retryRowDetails()}>Retry</Button></div> : null}
    {pending ? <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p> : !error && <>
      <div hidden={collection.layout !== "list"} className="design-task-list-panel">{collection.matchingItems.length ? <TaskList key={companyId}
        items={(needsAttention ? collection.matchingItems : collection.visibleItems).map(enrichItem)} allItems={collection.companyItems.map(enrichItem)}
        preferenceLocation={userId ? { companyId, collectionKey: `coordinator-tasks:${userId}` } : undefined}
        collectionKey={JSON.stringify([companyId, userId, needsAttention, deferredQuery, participantAgentId, workspaceIds, collection.view, archivedView, collection.filters])}
        sort={sort} onSortChange={setSort} preloadCompanyId={collection.layout === "list" ? companyId : null}
        getArchiveAction={getArchiveAction} issueLinkState={issueLinkState} collapsedIds={collection.collapsedIds} onCollapsedIdsChange={collection.setCollapsedIds} /> : empty}</div>
      {collection.layout === "board" ? collection.matchingItems.length
        ? <KanbanBoard showOverflowFades issues={collection.matchingItems.map(item => enrichIssueRow(item.issue))} agents={agents.data} onUpdateIssue={(id, data) => update.mutate({ id, data })} /> : empty : null}
      <TaskListPagination hasMore={needsAttention ? attentionLimit < allAttentionIds.length : tasks.hasNextPage}
        isLoadingMore={isLoadingMore} error={loadMoreError} loadMore={loadMore}
        autoLoad={!deferredQuery && collection.activeFilterCount === 0} />
    </>}
  </section></TruncatedTextMarqueeProvider></FlyoutAppearanceProvider>;
}
