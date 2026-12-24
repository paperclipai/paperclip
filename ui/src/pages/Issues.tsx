import { PERSONAL_ARCHIVE_QUERY_KEY } from "@/lib/inboxArchiveCache";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useShowAgentCreatedTasks } from "../hooks/useShowAgentCreatedTasks";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { CoordinatorTaskViews } from "./CoordinatorTaskViews";
import { useDesignSandbox } from "../context/DesignSandboxContext";
import { lazy, startTransition, Suspense, useEffect, useMemo, useCallback, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { prefetchInboxMineIssues } from "../hooks/useInboxMineIssues";

const DesignSandboxTasks = lazy(() =>
  import("./DesignSandboxTasks").then((module) => ({ default: module.DesignSandboxTasks })),
);
import { issuesApi } from "../api/issues";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { heartbeatsApi } from "../api/heartbeats";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { queryKeys } from "../lib/queryKeys";
import { createIssueDetailLocationState } from "../lib/issueDetailBreadcrumb";
import { EmptyState } from "../components/EmptyState";
import { AgentAvatar } from "../components/AgentAvatar";
import { IssuesList } from "../components/IssuesList";
import { readIssueSortParams, type IssueSort } from "../lib/issue-sort";
import { readIssueUpdatedParams, resolveFilteredTaskAgent, writeIssueUpdatedParams, type IssueUpdatedFilter } from "../lib/issue-filters";
import { uiRefresh } from "../lib/ui-refresh";
import { TaskViewsMenu } from "../components/TaskViewsMenu";
import { Button } from "@/components/ui/button";
import { CircleDot, Plus } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { useCombinedInboxTasksEnabled } from "../hooks/useCombinedInboxTasksEnabled";
import { useDialogActions } from "../context/DialogContext";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { Inbox } from "./Inbox";
import {
  ORGANIZATION_SCOPED_PARAMS,
  TASK_VIEW_PARAM,
  loadLastTaskView,
  normalizeTaskViewKey,
  resolveInitialTaskView,
  saveLastTaskView,
  taskView,
  type TaskViewKey,
} from "../lib/task-views";
import { useTaskArchiveAction } from "../hooks/useTaskArchiveAction";
import { useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";
import { usePageContentReady } from "../hooks/usePageContentReady";

const WORKSPACE_FILTER_ISSUE_LIMIT = 1000;
const ISSUES_PAGE_SIZE = 100;
export const ISSUES_ROW_PRESENTATION = "task" as const;
export const ISSUES_TOOLBAR_PRESENTATION = "collection" as const;

export function resolveIssuesPresentation(streamlinedUiEnabled: boolean) {
  return streamlinedUiEnabled
    ? { rowPresentation: ISSUES_ROW_PRESENTATION, toolbarPresentation: ISSUES_TOOLBAR_PRESENTATION }
    : { rowPresentation: "legacy" as const, toolbarPresentation: "legacy" as const };
}

export function getNextIssuesPageOffset(
  loadedPageSize: number,
  currentOffset: number,
  pageSize: number = ISSUES_PAGE_SIZE,
): number | undefined {
  return loadedPageSize >= pageSize ? currentOffset + pageSize : undefined;
}

export function mergeIssuePagesStable<T extends { id: string }>(pages: T[][]): T[] {
  const seenIssueIds = new Set<string>();
  const merged: T[] = [];

  for (const page of pages) {
    for (const issue of page) {
      if (seenIssueIds.has(issue.id)) continue;
      seenIssueIds.add(issue.id);
      merged.push(issue);
    }
  }

  return merged;
}

export function buildIssuesSearchUrl(currentHref: string, search: string): string | null {
  const url = new URL(currentHref);
  const currentSearch = url.searchParams.get("q") ?? "";
  if (currentSearch === search) return null;

  if (search.length > 0) {
    url.searchParams.set("q", search);
  } else {
    url.searchParams.delete("q");
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Tasks — the single task surface after PAP-670 merged Inbox into it.
 *
 * This component only resolves `?view=` to a view and hands off: My-work views
 * render the inbox list, organization views render the task collection. Both
 * get the same Views control in their toolbar, so the switch reads as one page.
 */
export function Issues() {
  const designSandbox = useDesignSandbox();
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const { enabled: coordinatorEnabled } = useCoordinatorWorkspaceEnabled();
  // The merged surface is Combined Inbox + Task List only. With the flag off, and always in
  // the legacy shell, Tasks is the plain task list and Inbox keeps its pages.
  return designSandbox ? (
    <Suspense fallback={null}><DesignSandboxTasks /></Suspense>
  ) : coordinatorEnabled ? (
    <CoordinatorTaskViews />
  ) : streamlinedUiEnabled && combinedInboxTasksEnabled ? (
    <StreamlinedTasks />
  ) : (
    <OrganizationIssues />
  );
}

function StreamlinedTasks() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const inboxBadge = useInboxBadge(selectedCompanyId);

  const requestedView = searchParams.get(TASK_VIEW_PARAM);
  const hasOrganizationScopedParam = ORGANIZATION_SCOPED_PARAMS.some(
    (param) => (searchParams.get(param) ?? "").length > 0,
  );
  // Read the stored view once per mount so a later write can't yank the view
  // out from under the user mid-session.
  const [lastUsedView] = useState<TaskViewKey>(() => loadLastTaskView());
  const view = resolveInitialTaskView(requestedView, hasOrganizationScopedParam, lastUsedView);
  const definition = taskView(view);

  // Make the resolved view addressable without dropping the params that
  // brought the user here — and correct a requested view that was overridden
  // (an inbox view carrying an organization filter opens All tasks).
  useEffect(() => {
    if (normalizeTaskViewKey(requestedView) === view) return;
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set(TASK_VIEW_PARAM, view);
      return next;
    }, { replace: true });
  }, [requestedView, view, setSearchParams]);

  const selectView = useCallback((next: TaskViewKey) => {
    saveLastTaskView(next);
    // A view switch starts clean: the previous view's search and filters are
    // its own, not the new view's.
    startTransition(() => {
      navigate(`/issues?${TASK_VIEW_PARAM}=${next}`);
    });
  }, [navigate]);

  const prefetchView = useCallback((next: TaskViewKey) => {
    if (next === "mine") void prefetchInboxMineIssues(queryClient, selectedCompanyId, undefined, { includeAuxiliary: true });
  }, [queryClient, selectedCompanyId]);

  const viewsMenu = (
    <TaskViewsMenu value={view} onChange={selectView} onPrefetchView={prefetchView} badgeCount={inboxBadge.inbox} />
  );

  if (definition.surface === "inbox") {
    return (
      <Inbox
        tab={definition.inboxTab}
        surfaceLabel="Tasks"
        toolbarContext={(
          <div className="flex min-w-0 items-center gap-2">
            {viewsMenu}
            <Button size="sm" variant="outline" aria-label="New Task" onClick={() => openNewIssue()}>
              <Plus className="h-4 w-4 sm:mr-1" />
              <span className="hidden sm:inline">New Task</span>
            </Button>
          </div>
        )}
      />
    );
  }

  return <OrganizationIssues toolbarContext={viewsMenu} initialStatuses={definition.statuses} archiveView={view === "archived" ? "archived" : "include"} />;
}

function OrganizationIssues({
  toolbarContext,
  initialStatuses,
  archiveView,
}: { toolbarContext?: ReactNode; initialStatuses?: string[]; archiveView?: "archived" | "include" } = {}) {
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const issuesPresentation = resolveIssuesPresentation(streamlinedUiEnabled);
  const { selectedCompanyId } = useCompany();
  const { userId, loaded: identitySettled } = useCoordinatorWorkspaceEnabled();
  const inboxArchive = userId ? archiveView : undefined;
  const archiveQueryScope = JSON.stringify([selectedCompanyId, userId, inboxArchive]);
  const getArchiveAction = useTaskArchiveAction(selectedCompanyId, userId);
  const { setBreadcrumbs } = useBreadcrumbs();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const fetchNextPageInFlightRef = useRef(false);

  const urlSearch = searchParams.get("q") ?? "";
  const [searchOverride, setSearchOverride] = useState<{ search: string; locationSearch: string } | null>(null);
  const syncedSearch = useMemo(() => {
    if (typeof window !== "undefined" && searchOverride?.locationSearch === window.location.search) {
      return searchOverride.search;
    }
    return urlSearch;
  }, [searchOverride, urlSearch, location.search]);
  const showAgentCreatedTasks = useShowAgentCreatedTasks(selectedCompanyId, "paperclip:issues-view");
  const sort = useMemo(() => readIssueSortParams(searchParams), [searchParams]);
  const includeBlockedBy = sort?.sortField === "workflow";
  const serverSortField = sort?.sortField === "created" ? "created" : "updated";
  const serverSortDir = sort?.sortField === "created" || sort?.sortField === "updated" ? sort.sortDir : "desc";
  // React Router does not queue functional search updates, so writes made in the
  // same event (Clear resets several URL filters) build on each other here.
  const pendingSearchParamsRef = useRef<URLSearchParams | null>(null);
  const writeTaskParams = useCallback((mutate: (next: URLSearchParams) => void) => {
    setSearchParams(current => {
      const next = new URLSearchParams(pendingSearchParamsRef.current ?? current);
      if (syncedSearch) next.set("q", syncedSearch);
      else next.delete("q");
      mutate(next);
      if (!pendingSearchParamsRef.current) queueMicrotask(() => { pendingSearchParamsRef.current = null; });
      pendingSearchParamsRef.current = next;
      return next;
    }, { replace: true });
  }, [setSearchParams, syncedSearch]);
  const handleSortChange = useCallback((nextSort: IssueSort) => {
    writeTaskParams(next => {
      next.set("sortField", nextSort.sortField);
      next.set("sortDir", nextSort.sortDir);
    });
  }, [writeTaskParams]);
  const [updatedBefore, setUpdatedBefore] = useState<string | undefined>(undefined);
  // The Tasks URL owns the Updated filter, so a filtered link opens filtered.
  const urlUpdated = searchParams.get("updated");
  const urlUpdatedFrom = searchParams.get("updatedFrom");
  const urlUpdatedTo = searchParams.get("updatedTo");
  const updatedFilter = useMemo(() => readIssueUpdatedParams(new URLSearchParams({
    ...(urlUpdated ? { updated: urlUpdated } : {}),
    ...(urlUpdatedFrom ? { updatedFrom: urlUpdatedFrom } : {}),
    ...(urlUpdatedTo ? { updatedTo: urlUpdatedTo } : {}),
  })), [urlUpdated, urlUpdatedFrom, urlUpdatedTo]);
  const handleUpdatedFilterChange = useCallback((filter: IssueUpdatedFilter) => {
    writeTaskParams(next => writeIssueUpdatedParams(next, filter));
  }, [writeTaskParams]);
  const routineTasksOnly = searchParams.get("originKind") === "routine_execution";
  const includeAgentCreatedTasks = showAgentCreatedTasks || routineTasksOnly;
  const originKind = routineTasksOnly ? "routine_execution" : undefined;
  const handleRoutineTasksOnlyChange = useCallback((checked: boolean) => {
    writeTaskParams(next => {
      if (checked) next.set("originKind", "routine_execution");
      else next.delete("originKind");
    });
  }, [writeTaskParams]);
  const participantAgentId = searchParams.get("participantAgentId") ?? undefined;
  const handleParticipantAgentIdChange = useCallback((nextAgentId: string | null) => {
    writeTaskParams(next => {
      if (nextAgentId) next.set("participantAgentId", nextAgentId);
      else next.delete("participantAgentId");
    });
  }, [writeTaskParams]);
  const [activeAssignees, setActiveAssignees] = useState<string[]>(() =>
    searchParams.get("assignee") ? [searchParams.get("assignee")!] : [],
  );
  const initialWorkspaces = searchParams.getAll("workspace").filter((workspaceId) => workspaceId.length > 0);
  const workspaceIdFilter = initialWorkspaces.length === 1 ? initialWorkspaces[0] : undefined;
  const handleSearchChange = useCallback((search: string) => {
    const nextUrl = buildIssuesSearchUrl(window.location.href, search);
    if (!nextUrl) {
      setSearchOverride(null);
      return;
    }
    window.history.replaceState(window.history.state, "", nextUrl);
    setSearchOverride({ search, locationSearch: window.location.search });
  }, []);

  const { data: agents } = useQuery({
    ...companyAgentsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const { data: projects } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!, { includeArchived: true }),
    enabled: !!selectedCompanyId,
  });

  const liveRunsQueryKey = queryKeys.liveRuns(selectedCompanyId!);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!selectedCompanyId,
    // Event-sourced via LiveUpdatesProvider (GitHub issue 9627); no interval poll needed.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);

  const filteredAgent = useMemo(
    () => resolveFilteredTaskAgent(agents, participantAgentId, activeAssignees),
    [agents, participantAgentId, activeAssignees],
  );
  const pageTitle = filteredAgent ? `${filteredAgent.name}'s Tasks` : "Tasks";
  const filteredAgentLeadingKey = filteredAgent
    ? JSON.stringify([filteredAgent.id, filteredAgent.avatarUrl ?? null, filteredAgent.appearance ?? null])
    : undefined;

  const issueLinkState = useMemo(
    () =>
      createIssueDetailLocationState(
        pageTitle,
        `${location.pathname}${location.search}${location.hash}`,
        "issues",
      ),
    [pageTitle, location.pathname, location.search, location.hash],
  );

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

  const issuePageSize = workspaceIdFilter ? WORKSPACE_FILTER_ISSUE_LIMIT : ISSUES_PAGE_SIZE;

  const issuesQuery = useInfiniteQuery({
    queryKey: [
      ...queryKeys.issues.list(selectedCompanyId!),
      "participant-agent",
      participantAgentId ?? "__all__",
      "workspace",
      workspaceIdFilter ?? "__all__",
      streamlinedUiEnabled ? "index" : "compact",
      "with-routine-executions",
      includeAgentCreatedTasks,
      originKind,
      "infinite",
      syncedSearch.trim(),
      issuePageSize,
      serverSortField,
      serverSortDir,
      includeBlockedBy,
      updatedBefore ?? "__any__",
      PERSONAL_ARCHIVE_QUERY_KEY,
      archiveQueryScope,
    ],
    queryFn: ({ pageParam, signal }) => issuesApi.listCompact(selectedCompanyId!, {
      projection: streamlinedUiEnabled ? "index" : undefined,
      q: syncedSearch.trim() || undefined,
      participantAgentId,
      inboxArchive,
      workspaceId: workspaceIdFilter,
      includeRoutineExecutions: true,
      includeAgentCreatedTasks,
      originKind,
      limit: issuePageSize,
      offset: pageParam,
      sortField: serverSortField,
      sortDir: serverSortDir,
      includeBlockedBy: includeBlockedBy || undefined,
      updatedBefore,
    }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      getNextIssuesPageOffset(lastPage.length, lastPageParam, issuePageSize),
    enabled: !!selectedCompanyId && (archiveView !== "archived" || !!userId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey.at(-1) === archiveQueryScope ? previousData : undefined,
  });

  const { data: issuePages, isFetchingNextPage, hasNextPage, fetchNextPage } = issuesQuery;
  const issuesView = useQueryView({ ...issuesQuery, ...(issuesQuery.isFetchNextPageError ? { error: null, status: "success" as const } : {}) });
  const isFilterUpdating = Boolean(issuesQuery.isPlaceholderData);
  usePageContentReady(
    !selectedCompanyId
      || (archiveView === "archived" && identitySettled && !userId)
      || (issuesView.kind !== "loading" && issuesView.kind !== "reconnecting"),
  );
  const issues = useMemo(() => mergeIssuePagesStable(issuePages?.pages ?? []) as Issue[], [issuePages]);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);
  const hasMoreServerIssues = hasNextPage === true;
  const loadMoreServerIssues = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage || fetchNextPageInFlightRef.current) return;
    fetchNextPageInFlightRef.current = true;
    void fetchNextPage({ cancelRefetch: false }).finally(() => {
      fetchNextPageInFlightRef.current = false;
    });
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  // Optimistic, rolls back with a readable toast, and resends after an outage.
  const updateIssue = useUpdateIssueMutation({ companyId: selectedCompanyId });

  if (!selectedCompanyId) {
    return (
      <EmptyState
        icon={CircleDot}
        message={streamlinedUiEnabled
          ? "Select an organization to view tasks."
          : "Select a company to view tasks."}
      />
    );
  }

  if (archiveView === "archived" && !userId) return identitySettled
    ? <EmptyState icon={CircleDot} message="Sign in to view archived tasks." />
    : <p role="status">Loading archived tasks…</p>;

  if (issuesView.kind === "error") return <QueryErrorState size="page" error={issuesView.error} action="load tasks" onRetry={issuesView.retry} retrying={issuesView.isFetching} />;

  return (
    <div>
      {isFilterUpdating ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="issues-filter-updating"
          className="mb-2 text-xs text-muted-foreground"
        >
          Updating tasks…
        </div>
      ) : null}
      <div aria-busy={isFilterUpdating || undefined}>
        <IssuesList
        key={archiveView === "archived" ? "archived" : undefined}
        issues={issues ?? []}
        getArchiveAction={getArchiveAction}
        preloadTaskChats
        pagedIssuesProvided
        isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"}
        isLoadingMoreIssues={isFetchingNextPage}
        agents={agents}
        projects={projects}
        liveIssueIds={liveIssueIds}
        viewStateKey="paperclip:issues-view"
        rowPresentation={issuesPresentation.rowPresentation}
        toolbarPresentation={issuesPresentation.toolbarPresentation}
        issueLinkState={issueLinkState}
        initialAssignees={searchParams.get("assignee") ? [searchParams.get("assignee")!] : undefined}
        initialWorkspaces={initialWorkspaces.length > 0 ? initialWorkspaces : undefined}
        initialStatuses={initialStatuses}
        toolbarContext={toolbarContext}
        initialSearch={syncedSearch}
        onSearchChange={handleSearchChange}
        enableAgentCreatedVisibilityFilter
        participantAgentId={participantAgentId ?? null}
        onParticipantAgentIdChange={handleParticipantAgentIdChange}
        onAssigneesChange={setActiveAssignees}
        routineTasksOnly={routineTasksOnly}
        onRoutineTasksOnlyChange={handleRoutineTasksOnlyChange}
        sort={sort}
        onSortChange={handleSortChange}
        onUpdatedBeforeChange={setUpdatedBefore}
        updatedFilter={updatedFilter}
        onUpdatedFilterChange={handleUpdatedFilterChange}
        hasMoreIssues={hasMoreServerIssues && !issuesQuery.isFetchNextPageError}
        onLoadMoreIssues={issuesQuery.isFetchNextPageError ? undefined : loadMoreServerIssues}
        loadMoreIssuesError={issuesQuery.isFetchNextPageError ? issuesQuery.error : null}
        onRetryLoadMoreIssues={loadMoreServerIssues}
        onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
        searchFilters={participantAgentId || workspaceIdFilter || originKind || includeBlockedBy || inboxArchive || updatedBefore ? {
          participantAgentId, workspaceId: workspaceIdFilter, originKind, inboxArchive, updatedBefore,
          ...(includeBlockedBy ? { includeBlockedBy: true } : {}),
        } : undefined}
        />
      </div>
    </div>
  );
}
