import { useShowAgentCreatedTasks } from "../hooks/useShowAgentCreatedTasks";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { configurationWarningMessages } from "../lib/configuration-warnings";
import { useCallback, useEffect, useMemo, useState, useRef, type MouseEvent } from "react";
import { Link, useParams, useNavigate, useLocation, Navigate } from "@/lib/router";
import { useQuery, useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { PROJECT_COLORS, PROJECT_ICON_NAMES, isUuidLike, type BudgetPolicySummary, type ExecutionWorkspace, type ExecutionWorkspaceSummary, type Issue, type Project } from "@paperclipai/shared";
import { budgetsApi } from "../api/budgets";
import { executionWorkspacesApi } from "../api/execution-workspaces";
import { instanceSettingsApi } from "../api/instanceSettings";
import { projectsApi } from "../api/projects";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { heartbeatsApi } from "../api/heartbeats";
import { assetsApi } from "../api/assets";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useToastActions } from "../context/ToastContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { ProjectProperties, type ProjectConfigFieldKey, type ProjectFieldSaveState } from "../components/ProjectProperties";
import { InlineEditor } from "../components/InlineEditor";
import { StatusBadge } from "../components/StatusBadge";
import { ProjectTile } from "../components/ProjectTile";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { IssuesList } from "../components/IssuesList";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { PageTabBar } from "../components/PageTabBar";
import { ProjectWorkspacesContent } from "../components/ProjectWorkspacesContent";
import { SummarySlotCard } from "../components/SummarySlotCard";
import { MembershipAction } from "../components/MembershipAction";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { StarToggle } from "../components/StarToggle";
import {
  buildProjectWorkspaceSummaries,
  resolveProjectWorkspacesTabRoute,
  selectProjectTabExecutionWorkspaceIds,
} from "../lib/project-workspaces-tab";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { projectRouteRef } from "../lib/utils";
import { createProjectResponseOrder, syncProjectRouteAfterRename } from "./project-detail/project-route";
import { PROJECT_ICONS } from "../lib/project-icons";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Tabs } from "@/components/ui/tabs";
import { PluginLauncherOutlet } from "@/plugins/launchers";
import { PluginSlotMount, PluginSlotOutlet, usePluginSlots } from "@/plugins/slots";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";
import { companyProjectsQuery } from "@/lib/company-projects-query";

/* ── Top-level tab types ── */

type ProjectBaseTab = "list" | "plugin-operations" | "workspaces" | "configuration" | "budget";
type ProjectPluginTab = `plugin:${string}`;
type ProjectTab = ProjectBaseTab | ProjectPluginTab;

function isProjectPluginTab(value: string | null): value is ProjectPluginTab {
  return typeof value === "string" && value.startsWith("plugin:");
}

function resolveProjectTab(pathname: string, projectId: string): ProjectTab | null {
  const segments = pathname.split("/").filter(Boolean);
  const projectsIdx = segments.indexOf("projects");
  if (projectsIdx === -1 || segments[projectsIdx + 1] !== projectId) return null;
  const tab = segments[projectsIdx + 2];
  if (tab === "overview") return "configuration";
  if (tab === "configuration") return "configuration";
  if (tab === "budget") return "budget";
  if (tab === "issues") return "list";
  if (tab === "plugin-operations") return "plugin-operations";
  if (tab === "workspaces") return "workspaces";
  return null;
}

/* ── Combined icon + color picker popover (PAP-72 / PAP-68 part 4) ── */

const DEFAULT_PROJECT_ICON = "folder";
const EMPTY_PROJECT_ISSUES: Issue[] = [];
const EMPTY_PROJECT_EXECUTION_WORKSPACES: Array<ExecutionWorkspace | ExecutionWorkspaceSummary> = [];

function ProjectTilePicker({
  color,
  icon,
  onSelectIcon,
  onSelectColor,
}: {
  color: string | null;
  icon: string | null;
  onSelectIcon: (icon: string) => void;
  onSelectColor: (color: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const filteredIcons = useMemo(() => {
    const entries = PROJECT_ICON_NAMES.map((name) => [name, PROJECT_ICONS[name]] as const);
    if (!search) return entries;
    const q = search.toLowerCase();
    return entries.filter(([name]) => name.includes(q));
  }, [search]);

  // Keep the popover open across selections so the user can pick both an icon
  // and a color in one pass; reset the search when it closes.
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="shrink-0 rounded-lg cursor-pointer hover:ring-2 hover:ring-foreground/20 transition-(--tp-box-shadow)"
          aria-label="Change project icon and color"
        >
          <ProjectTile color={color} icon={icon} size="md" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-3" align="start">
        {/* Icon search + grid */}
        <p className="text-xs font-medium text-muted-foreground mb-2">Icon</p>
        <Input
          placeholder="Search icons..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="mb-2 h-8 text-sm"
          autoFocus
        />
        <div className="grid grid-cols-7 gap-1 max-h-40 overflow-y-auto">
          {filteredIcons.map(([name, Icon]) => (
            <button
              key={name}
              type="button"
              onClick={() => onSelectIcon(name)}
              className={cn(
                "flex items-center justify-center h-8 w-8 rounded hover:bg-accent transition-colors",
                (icon ?? DEFAULT_PROJECT_ICON) === name && "bg-accent ring-1 ring-primary",
              )}
              title={name}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
          {filteredIcons.length === 0 && (
            <p className="col-span-7 text-xs text-muted-foreground text-center py-2">No icons match</p>
          )}
        </div>

        {/* Color swatches */}
        <div className="mt-3 border-t border-border pt-3">
          <p className="text-xs font-medium text-muted-foreground mb-2">Color</p>
          <div className="grid grid-cols-5 gap-1.5">
            {/* Neutral / reset-to-gray option */}
            <button
              type="button"
              onClick={() => onSelectColor(null)}
              className={`h-6 w-6 cursor-pointer transition-(--tp-transform-box-shadow) duration-150 hover:scale-110 ${
                color === null
                  ? "ring-2 ring-foreground ring-offset-1 ring-offset-background rounded-md"
                  : ""
              }`}
              aria-label="Reset to neutral gray"
              title="Neutral (default)"
            >
              <ProjectTile color={null} size="sm" />
            </button>
            {PROJECT_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => onSelectColor(swatch)}
                className={`h-6 w-6 rounded-md cursor-pointer transition-(--tp-transform-box-shadow) duration-150 hover:scale-110 ${
                  swatch === color
                    ? "ring-2 ring-foreground ring-offset-1 ring-offset-background"
                    : "hover:ring-2 hover:ring-foreground/30"
                }`}
                style={{ backgroundColor: swatch }}
                aria-label={`Select color ${swatch}`}
              />
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function matchesProjectRef(project: Project, lookupCompanyId: string | undefined, routeProjectRef: string): boolean {
  if (!routeProjectRef || (lookupCompanyId && project.companyId !== lookupCompanyId)) return false;
  if (!lookupCompanyId && !isUuidLike(routeProjectRef)) return false;
  return project.id === routeProjectRef || projectRouteRef(project) === routeProjectRef;
}

function findCachedProjectPlaceholder(
  queryClient: ReturnType<typeof useQueryClient>, previous: Project | undefined,
  lookupCompanyId: string | undefined, routeProjectRef: string,
): Project | undefined {
  const normalize = (p: Project) => (Array.isArray(p.workspaces) ? p : { ...p, workspaces: [] });
  if (previous && previous.id === routeProjectRef && matchesProjectRef(previous, lookupCompanyId, routeProjectRef)) return previous;
  if (!lookupCompanyId) return undefined;
  const slugMatches = new Map<string, Project>();
  if (previous && matchesProjectRef(previous, lookupCompanyId, routeProjectRef)) slugMatches.set(previous.id, previous);
  for (const includeArchived of [true, false]) {
    for (const item of queryClient.getQueryData<Project[]>(queryKeys.projects.list(lookupCompanyId, { includeArchived })) ?? []) {
      if (!matchesProjectRef(item, lookupCompanyId, routeProjectRef)) continue;
      if (item.id === routeProjectRef) return normalize(item);
      if (!slugMatches.has(item.id)) slugMatches.set(item.id, item);
      if (slugMatches.size > 1) return undefined;
    }
  }
  return slugMatches.size === 1 ? normalize([...slugMatches.values()][0]!) : undefined;
}

function hasIntrinsicWorkspaceTab(project: Project | null | undefined): boolean {
  return Boolean(
    project?.workspaces?.some(
      (w) => w.isPrimary || Boolean(w.runtimeConfig?.workspaceRuntime) || (w.runtimeServices?.length ?? 0) > 0,
    ),
  );
}

/* ── List (issues) tab content ── */

function useProjectCollectionSupport(companyId: string) {
  const { data: agents } = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId), enabled: !!companyId });
  const { data: projects } = useQuery({ ...companyProjectsQuery(companyId), enabled: !!companyId });
  const liveRunsQueryKey = queryKeys.liveRuns(companyId);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId, resourceKey: "live-runs", queryKey: liveRunsQueryKey, enabled: !!companyId, refetchInterval: false, leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey, queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    enabled: sharedLiveRuns.enabled, refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  return { agents, projects, liveRuns };
}

function readSavedBoardViewMode(viewStateKey: string, companyId: string): boolean {
  try { const raw = localStorage.getItem(`${viewStateKey}:${companyId}`); return raw ? (JSON.parse(raw) as { viewMode?: string }).viewMode === "board" : false; } catch { return false; }
}

function useProjectBoardSearchScope(viewStateKey: string, companyId: string, issues: Issue[] | undefined) {
  const [hasSearchQuery, setHasSearchQuery] = useState(false);
  const [isBoardView, setIsBoardView] = useState(() => readSavedBoardViewMode(viewStateKey, companyId));
  useEffect(() => { setIsBoardView(readSavedBoardViewMode(viewStateKey, companyId)); }, [viewStateKey, companyId]);
  const onClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button[aria-label="Board view"]')) setIsBoardView(true);
    else if (target?.closest('button[aria-label="List view"]')) setIsBoardView(false);
  }, []);
  const onSearchChange = useCallback((query: string) => setHasSearchQuery(query.trim().length > 0), []);
  const searchWithinLoadedIssues = (isBoardView || !hasSearchQuery) && (issues === undefined || issues.length < PROJECT_ISSUES_PAGE_LIMIT);
  return { searchWithinLoadedIssues, onSearchChange, onClickCapture };
}

function ProjectIssuesList({ projectId, companyId, issuesQuery }: { projectId: string; companyId: string; issuesQuery: UseQueryResult<Issue[]> }) {
  const { agents, projects, liveRuns } = useProjectCollectionSupport(companyId);
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);
  const updateIssue = useUpdateIssueMutation({ companyId, invalidateKeys: [queryKeys.issues.listByProject(companyId, projectId), queryKeys.issues.list(companyId)] });
  const viewStateKey = "paperclip:project-issues-view";
  const { searchWithinLoadedIssues, onSearchChange, onClickCapture } = useProjectBoardSearchScope(viewStateKey, companyId, issues);
  if (issuesView.kind === "error") return <QueryErrorState error={issuesView.error} action="load project tasks" onRetry={issuesView.retry} retrying={issuesView.isFetching} />;
  return <div onClickCapture={onClickCapture}><IssuesList issues={issues ?? []} isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"} agents={agents} projects={projects} liveIssueIds={liveIssueIds} projectId={projectId} searchWithinLoadedIssues={searchWithinLoadedIssues} onSearchChange={onSearchChange} enableAgentCreatedVisibilityFilter toolbarPresentation="collection" viewStateKey={viewStateKey} onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })} /></div>;
}

function ProjectPluginOperationsList({ projectId, companyId, pluginKey, issuesQuery }: { projectId: string; companyId: string; pluginKey: string; issuesQuery: UseQueryResult<Issue[]> }) {
  const originKindPrefix = `plugin:${pluginKey}`;
  const { agents, projects, liveRuns } = useProjectCollectionSupport(companyId);
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);
  const updateIssue = useUpdateIssueMutation({ companyId, invalidateKeys: [queryKeys.issues.listPluginOperationsByProject(companyId, projectId, originKindPrefix), queryKeys.issues.listByProject(companyId, projectId), queryKeys.issues.list(companyId)] });
  const viewStateKey = `paperclip:project-plugin-operations-view:${pluginKey}`;
  const { searchWithinLoadedIssues, onSearchChange, onClickCapture } = useProjectBoardSearchScope(viewStateKey, companyId, issues);
  if (issuesView.kind === "error") return <QueryErrorState error={issuesView.error} action="load project tasks" onRetry={issuesView.retry} retrying={issuesView.isFetching} />;
  return <div onClickCapture={onClickCapture}><IssuesList issues={issues ?? []} isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"} agents={agents} projects={projects} liveIssueIds={liveIssueIds} projectId={projectId} searchWithinLoadedIssues={searchWithinLoadedIssues} onSearchChange={onSearchChange} toolbarPresentation="collection" viewStateKey={viewStateKey} onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })} /></div>;
}

/* ── Main project page ── */

const PROJECT_ISSUES_STALE_TIME_MS = 30_000;
const PROJECT_ISSUES_PAGE_LIMIT = 500;

function projectIssuesQueryOptions(
  companyId: string | null | undefined,
  projectId: string | null | undefined,
  includeAgentCreatedTasks: boolean,
) {
  return {
    queryKey: [...queryKeys.issues.listByProject(companyId ?? "__none__", projectId ?? "__none__"), includeAgentCreatedTasks] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      issuesApi.listAll(companyId!, { projectId: projectId!, includeRoutineExecutions: true, includeAgentCreatedTasks }, { signal }),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function ProjectDetail() {
  const { companyPrefix, projectId, filter } = useParams<{
    companyPrefix?: string;
    projectId: string;
    filter?: string;
  }>();
  const { companies, selectedCompanyId, setSelectedCompanyId } = useCompany();
  const workspace = useCoordinatorWorkspaceEnabled();
  const classicWorkspace = workspace.loaded && !workspace.enabled;
  const { closePanel } = usePanel();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [fieldSaveStates, setFieldSaveStates] = useState<Partial<Record<ProjectConfigFieldKey, ProjectFieldSaveState>>>({});
  const [dismissedLeftProjectIds, setDismissedLeftProjectIds] = useState<Set<string>>(() => new Set());
  const fieldSaveRequestIds = useRef<Partial<Record<ProjectConfigFieldKey, number>>>({});
  const fieldSaveTimers = useRef<Partial<Record<ProjectConfigFieldKey, ReturnType<typeof setTimeout>>>>({});
  const routeProjectRef = projectId ?? "";
  const routeCompanyId = useMemo(() => {
    if (!companyPrefix) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix)?.id ?? null;
  }, [companies, companyPrefix]);
  const lookupCompanyId = routeCompanyId ?? selectedCompanyId ?? undefined;
  const canFetchProject = routeProjectRef.length > 0 && (isUuidLike(routeProjectRef) || Boolean(lookupCompanyId));
  const activeRouteTab = routeProjectRef ? resolveProjectTab(location.pathname, routeProjectRef) : null;
  const pluginTabFromSearch = useMemo(() => {
    const tab = new URLSearchParams(location.search).get("tab");
    return isProjectPluginTab(tab) ? tab : null;
  }, [location.search]);
  const activeTab = activeRouteTab ?? pluginTabFromSearch;

  const projectQuery = useQuery({
    queryKey: [...queryKeys.projects.detail(routeProjectRef), lookupCompanyId ?? null],
    queryFn: () => projectsApi.get(routeProjectRef, lookupCompanyId),
    enabled: canFetchProject,
    // Seed from projects.list cache on navigation from /projects or sidebar, and
    // preserve current project across URL canonicalization without crossing companies.
    placeholderData: (previous) =>
      findCachedProjectPlaceholder(queryClient, previous, lookupCompanyId, routeProjectRef),
  });
  const { data: project, isLoading, error } = projectQuery;
  const projectView = useQueryView(projectQuery);
  const canonicalProjectRef = project ? projectRouteRef(project) : routeProjectRef;
  const projectLookupRef = project?.id ?? routeProjectRef;
  const resolvedCompanyId = project?.companyId ?? routeCompanyId ?? selectedCompanyId;
  const showAgentCreatedTasks = useShowAgentCreatedTasks(resolvedCompanyId ?? null, "paperclip:project-issues-view");
  const membershipsQuery = useResourceMemberships(resolvedCompanyId);
  const membershipMutation = useResourceMembershipMutation(resolvedCompanyId);
  const projectMembershipState = project?.id
    ? resourceMembershipState(membershipsQuery.data, "project", project.id)
    : "joined";
  const experimentalSettingsQuery = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const {
    slots: pluginDetailSlots,
    isLoading: pluginDetailSlotsLoading,
  } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "project",
    companyId: resolvedCompanyId,
    enabled: !!resolvedCompanyId,
  });
  const pluginTabItems = useMemo(
    () => pluginDetailSlots.map((slot) => ({
      value: `plugin:${slot.pluginKey}:${slot.id}` as ProjectPluginTab,
      label: slot.displayName,
      slot,
    })),
    [pluginDetailSlots],
  );
  const activePluginTab = pluginTabItems.find((item) => item.value === activeTab) ?? null;
  // The slots query is disabled until the project's company resolves, and a
  // disabled query reports isLoading=false — so "not loading" alone cannot
  // distinguish "contribution unavailable" from "not asked yet" on cold loads.
  const pluginTabDecisionLoaded = Boolean(resolvedCompanyId) && !pluginDetailSlotsLoading;
  const isolatedWorkspacesEnabled = experimentalSettingsQuery.data?.enableIsolatedWorkspaces === true;
  const resolvedProjectId = project?.id ?? (isUuidLike(routeProjectRef) ? routeProjectRef : null);
  const projectIssuesQuery = useQuery({
    ...projectIssuesQueryOptions(resolvedCompanyId, resolvedProjectId, showAgentCreatedTasks),
    enabled: Boolean(activeTab === "list" && resolvedCompanyId && resolvedProjectId),
  });
  const projectIssuesView = useQueryView(projectIssuesQuery);
  const managedPluginOriginPrefix = project?.managedByPlugin ? `plugin:${project.managedByPlugin.pluginKey}` : "__none__";
  const pluginOperationsIssuesQuery = useQuery({
    queryKey: queryKeys.issues.listPluginOperationsByProject(
      resolvedCompanyId ?? "__none__",
      resolvedProjectId ?? "__none__",
      managedPluginOriginPrefix,
    ),
    queryFn: () => issuesApi.list(resolvedCompanyId!, { projectId: resolvedProjectId!, originKindPrefix: managedPluginOriginPrefix }),
    enabled: Boolean(activeTab === "plugin-operations" && resolvedCompanyId && resolvedProjectId && project?.managedByPlugin),
  });
  const pluginOperationsView = useQueryView(pluginOperationsIssuesQuery);
  const intrinsicWorkspaceTab = hasIntrinsicWorkspaceTab(project);
  const hasNonPrimaryProjectWorkspaces = !intrinsicWorkspaceTab && (project?.workspaces?.length ?? 0) > 0;
  const needsFullWorkspaceSummaries = activeTab === "workspaces";
  const needsFallbackWorkspaceProbe =
    Boolean(project) && isolatedWorkspacesEnabled && !intrinsicWorkspaceTab && activeTab !== "workspaces";
  const canReuseTasksTabForWorkspaceProbe = activeTab === "list" && showAgentCreatedTasks;
  const workspaceTabExecutionWorkspaceRecordsEnabled = Boolean(
    resolvedCompanyId && resolvedProjectId && isolatedWorkspacesEnabled && (needsFullWorkspaceSummaries || needsFallbackWorkspaceProbe),
  );
  // Summaries drive the fallback probe and pick which full records the Workspaces
  // tab needs. Shared records on the primary workspace can number in the tens of
  // thousands and are never displayed here. When no tab needs them, the observer
  // moves to the disabled key so leaving the Workspaces tab unsubscribes from
  // (and aborts) a pending summaries request, as upstream does for the full list.
  const workspaceTabExecutionWorkspaceSummariesQuery = useQuery<ExecutionWorkspaceSummary[]>({
    queryKey: workspaceTabExecutionWorkspaceRecordsEnabled && resolvedProjectId && resolvedCompanyId
      ? ([...queryKeys.executionWorkspaces.list(resolvedCompanyId, { projectId: resolvedProjectId }), "summary"] as const)
      : ["execution-workspaces", "__workspace-tab__", "summaries", "disabled"],
    queryFn: ({ signal }) => executionWorkspacesApi.listSummaries(resolvedCompanyId!, { projectId: resolvedProjectId! }, { signal }),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: workspaceTabExecutionWorkspaceRecordsEnabled,
  });
  // Only fetch the unfiltered project issues list on the Workspaces tab itself, or when a
  // project has non-primary project workspaces whose visibility depends on issue links.
  const shouldFetchUnfilteredWorkspaceIssues =
    needsFullWorkspaceSummaries ||
    (needsFallbackWorkspaceProbe && hasNonPrimaryProjectWorkspaces && !canReuseTasksTabForWorkspaceProbe);
  const workspaceTabIssuesQuery = useQuery({
    ...projectIssuesQueryOptions(resolvedCompanyId, resolvedProjectId, true),
    enabled: Boolean(
      resolvedCompanyId && resolvedProjectId && isolatedWorkspacesEnabled && shouldFetchUnfilteredWorkspaceIssues,
    ),
  });
  const { data: workspaceTabIssues = EMPTY_PROJECT_ISSUES, isLoading: isWorkspaceTabIssuesLoading } = workspaceTabIssuesQuery;
  const workspaceTabIssuesView = useQueryView(workspaceTabIssuesQuery);
  const candidateWorkspaceIssues = shouldFetchUnfilteredWorkspaceIssues
    ? workspaceTabIssues
    : (projectIssuesQuery.data ?? EMPTY_PROJECT_ISSUES);
  // null until the summaries and issues the selection reads have loaded.
  const workspaceTabExecutionWorkspaceIds = useMemo(
    () => needsFullWorkspaceSummaries && project && workspaceTabIssuesQuery.data && workspaceTabExecutionWorkspaceSummariesQuery.data
      ? selectProjectTabExecutionWorkspaceIds({
          project,
          issues: workspaceTabIssuesQuery.data,
          summaries: workspaceTabExecutionWorkspaceSummariesQuery.data,
        })
      : null,
    [needsFullWorkspaceSummaries, project, workspaceTabIssuesQuery.data, workspaceTabExecutionWorkspaceSummariesQuery.data],
  );
  const workspaceTabExecutionWorkspacesQuery = useQuery<ExecutionWorkspace[]>({
    queryKey: resolvedProjectId && resolvedCompanyId
      ? queryKeys.executionWorkspaces.list(resolvedCompanyId, {
          projectId: resolvedProjectId,
          projectTabIds: workspaceTabExecutionWorkspaceIds?.join(",") ?? "",
        })
      : ["execution-workspaces", "__workspace-tab__", "disabled"],
    queryFn: ({ signal }) => workspaceTabExecutionWorkspaceIds && workspaceTabExecutionWorkspaceIds.length > 0
      ? executionWorkspacesApi.listByIds(resolvedCompanyId!, workspaceTabExecutionWorkspaceIds, { signal })
      : Promise.resolve([]),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: workspaceTabExecutionWorkspaceRecordsEnabled && needsFullWorkspaceSummaries && workspaceTabExecutionWorkspaceIds !== null,
  });
  // The Workspaces tab renders the selected full records; other tabs probe with summaries.
  const workspaceTabExecutionWorkspaces: Array<ExecutionWorkspace | ExecutionWorkspaceSummary> = needsFullWorkspaceSummaries
    ? (workspaceTabExecutionWorkspacesQuery.data ?? EMPTY_PROJECT_EXECUTION_WORKSPACES)
    : (workspaceTabExecutionWorkspaceSummariesQuery.data ?? EMPTY_PROJECT_EXECUTION_WORKSPACES);
  const workspaceTabExecutionWorkspaceSummariesView = useQueryView(workspaceTabExecutionWorkspaceSummariesQuery);
  const workspaceTabExecutionWorkspacesView = useQueryView(workspaceTabExecutionWorkspacesQuery);
  const isWorkspaceTabExecutionWorkspaceRecordsLoading =
    workspaceTabExecutionWorkspaceSummariesQuery.isLoading
    || (needsFullWorkspaceSummaries && workspaceTabExecutionWorkspacesQuery.isLoading);
  const workspaceSummaries = useMemo(() => {
    if (!project || !isolatedWorkspacesEnabled) return [];
    return buildProjectWorkspaceSummaries({
      project,
      issues: candidateWorkspaceIssues,
      executionWorkspaces: workspaceTabExecutionWorkspaces as ExecutionWorkspace[],
    });
  }, [project, isolatedWorkspacesEnabled, candidateWorkspaceIssues, workspaceTabExecutionWorkspaces]);
  const workspaceTabReconnecting =
    workspaceTabIssuesView.kind === "reconnecting"
    || workspaceTabExecutionWorkspaceSummariesView.kind === "reconnecting"
    || workspaceTabExecutionWorkspacesView.kind === "reconnecting";
  const fallbackIssuesLoading = shouldFetchUnfilteredWorkspaceIssues
    ? isWorkspaceTabIssuesLoading
    : activeTab === "list" && hasNonPrimaryProjectWorkspaces
      ? projectIssuesQuery.isLoading
      : false;
  const workspaceTabDecisionLoaded = needsFullWorkspaceSummaries
    ? experimentalSettingsQuery.isFetched &&
      (!isolatedWorkspacesEnabled ||
        (!isWorkspaceTabIssuesLoading && !isWorkspaceTabExecutionWorkspaceRecordsLoading && !workspaceTabReconnecting))
    : experimentalSettingsQuery.isFetched &&
      (!isolatedWorkspacesEnabled ||
        intrinsicWorkspaceTab ||
        (!isWorkspaceTabExecutionWorkspaceRecordsLoading && !fallbackIssuesLoading && !workspaceTabReconnecting));
  // Only a real failure shows an error; loaded summaries stay through an outage.
  const workspaceTabFailure = workspaceTabIssuesView.kind === "error"
    ? workspaceTabIssuesView
    : workspaceTabExecutionWorkspaceSummariesView.kind === "error"
      ? workspaceTabExecutionWorkspaceSummariesView
      : workspaceTabExecutionWorkspacesView.kind === "error"
        ? workspaceTabExecutionWorkspacesView
        : null;
  const workspaceTabRoute = resolveProjectWorkspacesTabRoute({
    decisionLoaded: workspaceTabDecisionLoaded,
    failed: isolatedWorkspacesEnabled && workspaceTabFailure !== null,
    hasSummaries: isolatedWorkspacesEnabled && (intrinsicWorkspaceTab || workspaceSummaries.length > 0),
  });
  // A failed load keeps the tab so its Retry stays reachable.
  const showWorkspacesTab = workspaceTabRoute === "show" || workspaceTabRoute === "error";
  // Remembers the project whose Workspaces tab was last shown, so a later tab switch
  // keeps it through the issue and detail loads instead of making it vanish.
  const [workspacesTabShownForProjectId, setWorkspacesTabShownForProjectId] = useState<string | null>(null);
  const currentProjectId = project?.id ?? null;
  useEffect(() => {
    if (!currentProjectId) return;
    if (workspaceTabRoute === "show") setWorkspacesTabShownForProjectId(currentProjectId);
    else if (workspaceTabRoute === "redirect") {
      setWorkspacesTabShownForProjectId((previous) => (previous === currentProjectId ? null : previous));
    }
  }, [workspaceTabRoute, currentProjectId]);
  // While requests load, the tab bar keeps the tab only when the project already proves
  // it belongs: a primary workspace, built rows, selected eligible ids from discovery, or
  // an earlier "show" for this project. A raw summary count is not proof, because
  // shared-only and archived-only projects redirect. Redirect and readiness still use
  // showWorkspacesTab.
  const showWorkspacesTabInBar =
    showWorkspacesTab ||
    (workspaceTabRoute === "pending" &&
      isolatedWorkspacesEnabled &&
      (intrinsicWorkspaceTab ||
        workspaceSummaries.length > 0 ||
        (workspaceTabExecutionWorkspaceIds?.length ?? 0) > 0 ||
        (currentProjectId !== null && workspacesTabShownForProjectId === currentProjectId)));

  useEffect(() => {
    if (!project?.companyId || project.companyId === selectedCompanyId) return;
    setSelectedCompanyId(project.companyId, { source: "route_sync" });
  }, [project?.companyId, selectedCompanyId, setSelectedCompanyId]);

  const [projectResponseOrder] = useState(createProjectResponseOrder);
  // Save callbacks can outlive the render that started them; read the live route.
  const liveRouteRef = useRef({ routeProjectRef, lookupCompanyId, pathname: location.pathname, search: location.search });
  liveRouteRef.current = { routeProjectRef, lookupCompanyId, pathname: location.pathname, search: location.search };

  const invalidateProject = (updated?: Project | null) => {
    const route = liveRouteRef.current;
    // An older save response arriving after a newer one must not move the URL back or
    // refetch a route ref the newer rename replaced; the newer response handled both.
    const isLatestSave = !updated || projectResponseOrder.accept(updated.updatedAt);
    // A rename changes the name-derived URL key, so the old route ref would 404 on refetch.
    const redirected = updated && isLatestSave
      ? syncProjectRouteAfterRename(queryClient, navigate, { ...route, updated })
      : false;
    if (!redirected && isLatestSave) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(route.routeProjectRef) });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(projectLookupRef) });
    if (resolvedCompanyId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(resolvedCompanyId) });
    }
  };

  const updateProject = useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      projectsApi.update(projectLookupRef, data, resolvedCompanyId ?? lookupCompanyId),
    onSuccess: (updated, data) => {
      const notice = configurationWarningMessages(updated);
      if (notice) pushToast({ title: "Project saved", body: notice, tone: "warn" });
      invalidateProject(updated);
      if (data.visibility !== undefined) queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
  });

  const archiveProject = useMutation({
    mutationFn: (archived: boolean) =>
      projectsApi.update(
        projectLookupRef,
        { archivedAt: archived ? new Date().toISOString() : null },
        resolvedCompanyId ?? lookupCompanyId,
      ),
    onSuccess: (updatedProject, archived) => {
      invalidateProject(archived ? null : updatedProject);
      const name = updatedProject?.name ?? project?.name ?? "Project";
      if (archived) {
        pushToast({ title: `"${name}" has been archived`, tone: "success" });
        navigate("/dashboard");
      } else {
        pushToast({ title: `"${name}" has been unarchived`, tone: "success" });
      }
    },
    onError: (_, archived) => {
      pushToast({
        title: archived ? "Failed to archive project" : "Failed to unarchive project",
        tone: "error",
      });
    },
  });

  const uploadImage = useMutation({
    mutationFn: async (file: File) => {
      if (!resolvedCompanyId) throw new Error("No organization selected");
      return assetsApi.uploadImage(resolvedCompanyId, file, `projects/${projectLookupRef || "draft"}`);
    },
  });

  const budgetOverviewQuery = useQuery({
    queryKey: queryKeys.budgets.overview(resolvedCompanyId ?? "__none__"),
    queryFn: () => budgetsApi.overview(resolvedCompanyId!),
    enabled: Boolean(resolvedCompanyId && activeTab === "budget"),
    refetchInterval: 30_000,
    staleTime: 5_000,
  });
  const { data: budgetOverview } = budgetOverviewQuery;
  const budgetOverviewView = useQueryView(budgetOverviewQuery);

  const isProjectPageContentReady = (() => {
    if (!canFetchProject) return false;
    if (projectView.kind === "error") return true;
    if (isLoading || projectView.kind === "reconnecting" || !project || activeTab === null) return false;
    if (pluginTabFromSearch && !activePluginTab) return false;
    if (activeTab === "list") return projectIssuesView.kind !== "loading" && projectIssuesView.kind !== "reconnecting";
    if (activeTab === "plugin-operations") {
      return !project.managedByPlugin || (pluginOperationsView.kind !== "loading" && pluginOperationsView.kind !== "reconnecting");
    }
    if (activeTab === "workspaces") return workspaceTabDecisionLoaded && showWorkspacesTab;
    if (activeTab === "budget") return budgetOverviewView.kind !== "loading" && budgetOverviewView.kind !== "reconnecting";
    return true;
  })();
  usePageContentReady(isProjectPageContentReady, null, { enabled: Boolean(routeProjectRef) });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Projects", href: "/projects" },
      { label: project?.name ?? routeProjectRef ?? "Project" },
    ]);
  }, [setBreadcrumbs, project, routeProjectRef]);

  useEffect(() => {
    if (!project) return;
    if (routeProjectRef === canonicalProjectRef && !location.pathname.endsWith("/overview")) return;
    if (isProjectPluginTab(activeTab)) {
      navigate(`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(activeTab)}`, { replace: true });
      return;
    }
    if (activeTab === "configuration") {
      navigate(`/projects/${canonicalProjectRef}/configuration`, { replace: true });
      return;
    }
    if (activeTab === "budget") {
      navigate(`/projects/${canonicalProjectRef}/budget`, { replace: true });
      return;
    }
    if (activeTab === "plugin-operations") {
      navigate(`/projects/${canonicalProjectRef}/plugin-operations`, { replace: true });
      return;
    }
    if (activeTab === "workspaces") {
      navigate(`/projects/${canonicalProjectRef}/workspaces`, { replace: true });
      return;
    }
    if (activeTab === "list") {
      if (filter) {
        navigate(`/projects/${canonicalProjectRef}/issues/${filter}`, { replace: true });
        return;
      }
      navigate(`/projects/${canonicalProjectRef}/issues`, { replace: true });
      return;
    }
    navigate(`/projects/${canonicalProjectRef}`, { replace: true });
  }, [project, routeProjectRef, canonicalProjectRef, activeTab, filter, navigate, location.pathname]);

  useEffect(() => {
    closePanel();
    return () => closePanel();
  }, [closePanel]);

  useEffect(() => {
    if (!project?.id || projectMembershipState !== "joined") return;
    setDismissedLeftProjectIds((current) => {
      if (!current.has(project.id)) return current;
      const next = new Set(current);
      next.delete(project.id);
      return next;
    });
  }, [project?.id, projectMembershipState]);

  useEffect(() => {
    return () => {
      Object.values(fieldSaveTimers.current).forEach((timer) => {
        if (timer) clearTimeout(timer);
      });
    };
  }, []);

  const setFieldState = useCallback((field: ProjectConfigFieldKey, state: ProjectFieldSaveState) => {
    setFieldSaveStates((current) => ({ ...current, [field]: state }));
  }, []);

  const scheduleFieldReset = useCallback((field: ProjectConfigFieldKey, delayMs: number) => {
    const existing = fieldSaveTimers.current[field];
    if (existing) clearTimeout(existing);
    fieldSaveTimers.current[field] = setTimeout(() => {
      setFieldSaveStates((current) => {
        const next = { ...current };
        delete next[field];
        return next;
      });
      delete fieldSaveTimers.current[field];
    }, delayMs);
  }, []);

  const updateProjectField = useCallback(async (field: ProjectConfigFieldKey, data: Record<string, unknown>) => {
    const requestId = (fieldSaveRequestIds.current[field] ?? 0) + 1;
    fieldSaveRequestIds.current[field] = requestId;
    setFieldState(field, "saving");
    try {
      const updated = await projectsApi.update(projectLookupRef, data, resolvedCompanyId ?? lookupCompanyId);
      const notice = configurationWarningMessages(updated);
      if (notice) pushToast({ title: "Project saved", body: notice, tone: "warn" });
      invalidateProject(updated);
      if (data.visibility !== undefined) queryClient.invalidateQueries({ queryKey: ["issues"] });
      if (fieldSaveRequestIds.current[field] !== requestId) return;
      setFieldState(field, "saved");
      scheduleFieldReset(field, 1800);
    } catch (error) {
      if (fieldSaveRequestIds.current[field] !== requestId) return;
      setFieldState(field, "error");
      scheduleFieldReset(field, 3000);
      throw error;
    }
  }, [invalidateProject, lookupCompanyId, projectLookupRef, pushToast, queryClient, resolvedCompanyId, scheduleFieldReset, setFieldState]);

  const projectBudgetSummary = useMemo(() => {
    const matched = budgetOverview?.policies.find(
      (policy) => policy.scopeType === "project" && policy.scopeId === (project?.id ?? routeProjectRef),
    );
    if (matched) return matched;
    return {
      policyId: "",
      companyId: resolvedCompanyId ?? "",
      scopeType: "project",
      scopeId: project?.id ?? routeProjectRef,
      scopeName: project?.name ?? "Project",
      metric: "billed_cents",
      windowKind: "lifetime",
      amount: 0,
      unpricedEventCount: 0, pendingRunCount: 0,
      unpricedUsagePolicy: "block",
      observedAmount: 0,
      remainingAmount: 0,
      utilizationPercent: 0,
      warnPercent: 80,
      hardStopEnabled: true,
      notifyEnabled: true,
      isActive: false,
      status: "ok",
      paused: Boolean(project?.pausedAt),
      pauseReason: project?.pauseReason ?? null,
      windowStart: new Date(),
      windowEnd: new Date(),
    } satisfies BudgetPolicySummary;
  }, [budgetOverview?.policies, project, resolvedCompanyId, routeProjectRef]);

  const budgetMutation = useMutation({
    mutationFn: (amount: number) =>
      budgetsApi.upsertPolicy(resolvedCompanyId!, {
        scopeType: "project",
        scopeId: project?.id ?? routeProjectRef,
        amount,
        windowKind: "lifetime",
      }),
    onSuccess: () => {
      if (!resolvedCompanyId) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(resolvedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(routeProjectRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(projectLookupRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(resolvedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(resolvedCompanyId) });
    },
  });

  if (pluginTabFromSearch && !activePluginTab && !error) {
    if (!pluginTabDecisionLoaded) {
      return <PageSkeleton variant="detail" />;
    }
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  if (activeTab === "workspaces" && workspaceTabRoute === "redirect") {
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  // Redirect bare /projects/:id to cached tab or default /issues
  if (routeProjectRef && activeTab === null) {
    let cachedTab: string | null = null;
    if (project?.id) {
      try { cachedTab = localStorage.getItem(`paperclip:project-tab:${project.id}`); } catch {}
    }
    if (cachedTab === "overview") {
      return <Navigate to={`/projects/${canonicalProjectRef}/configuration`} replace />;
    }
    if (cachedTab === "configuration") {
      return <Navigate to={`/projects/${canonicalProjectRef}/configuration`} replace />;
    }
    if (cachedTab === "budget") {
      return <Navigate to={`/projects/${canonicalProjectRef}/budget`} replace />;
    }
    if (cachedTab === "plugin-operations" && project?.managedByPlugin) {
      return <Navigate to={`/projects/${canonicalProjectRef}/plugin-operations`} replace />;
    }
    if (cachedTab === "workspaces" && showWorkspacesTab) {
      return <Navigate to={`/projects/${canonicalProjectRef}/workspaces`} replace />;
    }
    if (cachedTab === "workspaces" && workspaceTabRoute === "pending") {
      return <PageSkeleton variant="detail" />;
    }
    if (isProjectPluginTab(cachedTab)) {
      return <Navigate to={`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(cachedTab)}`} replace />;
    }
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  if (isLoading || projectView.kind === "reconnecting") return <PageSkeleton variant="detail" />;
  if (projectView.kind === "error") {
    return <QueryErrorState size="page" error={error} action="load this project" onRetry={projectView.retry} retrying={projectView.isFetching} />;
  }
  if (!project) return null;
  const showLeftProjectNotice =
    classicWorkspace && projectMembershipState === "left" && !dismissedLeftProjectIds.has(project.id);
  const projectMembershipPending =
    membershipMutation.isPending &&
    membershipMutation.variables?.resourceType === "project" &&
    membershipMutation.variables.resourceId === project.id;
  const projectStarred = isStarred(membershipsQuery.data, "project", project.id);
  const projectStarPending = projectMembershipPending && membershipMutation.variables?.starred !== undefined;
  const projectJoinLeavePending = projectMembershipPending && membershipMutation.variables?.starred === undefined;

  const handleTabChange = (tab: ProjectTab) => {
    // Cache the active tab per project
    if (project?.id) {
      try { localStorage.setItem(`paperclip:project-tab:${project.id}`, tab); } catch {}
    }
    if (isProjectPluginTab(tab)) {
      navigate(`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(tab)}`);
      return;
    }
    if (tab === "workspaces") {
      navigate(`/projects/${canonicalProjectRef}/workspaces`);
    } else if (tab === "budget") {
      navigate(`/projects/${canonicalProjectRef}/budget`);
    } else if (tab === "plugin-operations") {
      navigate(`/projects/${canonicalProjectRef}/plugin-operations`);
    } else if (tab === "configuration") {
      navigate(`/projects/${canonicalProjectRef}/configuration`);
    } else {
      navigate(`/projects/${canonicalProjectRef}/issues`);
    }
  };

  return (
    <div className="space-y-6">
      {showLeftProjectNotice ? (
        <div className="flex flex-wrap items-center gap-3 border border-yellow-300/35 bg-yellow-300/10 px-3 py-2 text-sm text-yellow-900 dark:text-yellow-100">
          <p className="min-w-0 flex-1">
            You left this project. It no longer appears in your sidebar.
          </p>
          <MembershipAction
            compact
            state="left"
            pending={projectJoinLeavePending}
            pendingState={projectJoinLeavePending ? membershipMutation.variables?.state : null}
            resourceName={project.name}
            onJoin={() => membershipMutation.mutate({
              resourceType: "project",
              resourceId: project.id,
              resourceName: project.name,
              state: "joined",
            })}
            onLeave={() => membershipMutation.mutate({
              resourceType: "project",
              resourceId: project.id,
              resourceName: project.name,
              state: "left",
            })}
          />
          <button
            type="button"
            className="h-6 w-6 shrink-0 text-yellow-900/70 hover:text-yellow-900 dark:text-yellow-100/70 dark:hover:text-yellow-100"
            aria-label="Dismiss project membership notice"
            onClick={() => setDismissedLeftProjectIds((current) => new Set(current).add(project.id))}
          >
            ×
          </button>
        </div>
      ) : null}
      <div className="flex items-start gap-3">
        <div className="h-7 flex items-center">
          <ProjectTilePicker
            color={project.color ?? null}
            icon={project.icon ?? null}
            onSelectIcon={(icon) => updateProject.mutate({ icon })}
            onSelectColor={(color) => updateProject.mutate({ color })}
          />
        </div>
        <div className="min-w-0 space-y-2">
          <InlineEditor
            value={project.name}
            onSave={(name) => updateProject.mutate({ name })}
            as="h2"
            className="text-xl font-bold"
          />
          {project.pauseReason === "budget" ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-red-800 dark:text-red-200">
              <span className="h-2 w-2 rounded-full bg-red-400" />
              Paused by budget hard stop
            </div>
          ) : null}
          {project.managedByPlugin ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1 text-(length:--text-micro) font-medium text-muted-foreground">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: project.color ?? "var(--project-seed)" }} />
              Managed by {project.managedByPlugin.pluginDisplayName}
            </div>
          ) : null}
        </div>
        {classicWorkspace && (
          <div className="ml-auto flex items-center gap-2">
            <StarToggle
              size="button"
              starred={projectStarred}
              pending={projectStarPending}
              resourceName={project.name}
              onToggle={(next) => membershipMutation.mutate({
                resourceType: "project",
                resourceId: project.id,
                resourceName: project.name,
                starred: next,
              })}
            />
          </div>
        )}
      </div>

      <SummarySlotCard
        companyId={resolvedCompanyId}
        scopeKind="project"
        scopeId={project.id}
        title="Project summary"
        description="Summarizer keeps the latest project status, next step, and operator-needed items here."
      />

      <PluginSlotOutlet
        slotTypes={["toolbarButton", "contextMenuItem"]}
        entityType="project"
        context={{ companyId: resolvedCompanyId ?? null, companyPrefix: companyPrefix ?? null, projectId: project.id, projectRef: canonicalProjectRef, entityId: project.id, entityType: "project" }}
        className="flex flex-wrap gap-2"
        itemClassName="inline-flex"
        missingBehavior="placeholder"
      />
      <PluginLauncherOutlet
        placementZones={["toolbarButton"]}
        entityType="project"
        context={{ companyId: resolvedCompanyId ?? null, companyPrefix: companyPrefix ?? null, projectId: project.id, projectRef: canonicalProjectRef, entityId: project.id, entityType: "project" }}
        className="flex flex-wrap gap-2"
        itemClassName="inline-flex"
      />
      <Tabs value={activeTab ?? "list"} onValueChange={(value) => handleTabChange(value as ProjectTab)}>
        <PageTabBar
          items={[
            { value: "list", label: "Tasks" },
            ...(project.managedByPlugin ? [{ value: "plugin-operations", label: "Plugin operations" }] : []),
            ...(showWorkspacesTabInBar ? [{ value: "workspaces", label: "Workspaces" }] : []),
            { value: "configuration", label: "Configuration" },
            { value: "budget", label: "Budget" },
            ...pluginTabItems.map((item) => ({ value: item.value, label: item.label })),
          ]}
          align="start"
          value={activeTab ?? "list"}
          onValueChange={(value) => handleTabChange(value as ProjectTab)}
        />
      </Tabs>

      {activeTab === "list" && project?.id && resolvedCompanyId && (
        <ProjectIssuesList projectId={project.id} companyId={resolvedCompanyId} issuesQuery={projectIssuesQuery} />
      )}

      {activeTab === "plugin-operations" && project?.id && resolvedCompanyId && project.managedByPlugin && (
        <ProjectPluginOperationsList
          projectId={project.id}
          companyId={resolvedCompanyId}
          pluginKey={project.managedByPlugin.pluginKey}
          issuesQuery={pluginOperationsIssuesQuery}
        />
      )}

      {activeTab === "workspaces" ? (
        workspaceTabRoute !== "pending" ? (
          workspaceTabFailure ? (
            <QueryErrorState
              error={workspaceTabFailure.error}
              action="load workspaces"
              onRetry={workspaceTabFailure.retry}
              retrying={workspaceTabFailure.isFetching}
            />
          ) : (
            <ProjectWorkspacesContent
              companyId={resolvedCompanyId!}
              projectId={project.id}
              projectRef={canonicalProjectRef}
              summaries={workspaceSummaries}
            />
          )
        ) : (
          <p className="text-sm text-muted-foreground">Loading workspaces...</p>
        )
      ) : null}

      {activeTab === "configuration" && (
        <div className="max-w-4xl">
          <ProjectProperties
            project={project}
            onUpdate={(data) => updateProject.mutate(data)}
            onFieldUpdate={updateProjectField}
            getFieldSaveState={(field) => fieldSaveStates[field] ?? "idle"}
            onArchive={(archived) => archiveProject.mutate(archived)}
            archivePending={archiveProject.isPending}
          />
        </div>
      )}

      {activeTab === "budget" && resolvedCompanyId ? (
        <div className="max-w-3xl">
          <BudgetPolicyCard
            summary={projectBudgetSummary}
            variant="plain"
            isSaving={budgetMutation.isPending}
            onSave={(amount) => budgetMutation.mutate(amount)}
          />
        </div>
      ) : null}

      {activePluginTab && (
        <PluginSlotMount
          slot={activePluginTab.slot}
          context={{
            companyId: resolvedCompanyId,
            companyPrefix: companyPrefix ?? null,
            projectId: project.id,
            projectRef: canonicalProjectRef,
            entityId: project.id,
            entityType: "project",
          }}
          missingBehavior="placeholder"
        />
      )}
    </div>
  );
}
