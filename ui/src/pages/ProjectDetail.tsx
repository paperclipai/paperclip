import { uiStyle } from "@/lib/ui-refresh";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { configurationWarningMessages } from "../lib/configuration-warnings";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useRef } from "react";
import { Link, useParams, useNavigate, useLocation, Navigate } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FolderGit2, Gauge, Layers, Settings, SlidersHorizontal, Wrench } from "lucide-react";
import { isUuidLike, type BudgetPolicySummary, type Project } from "@paperclipai/shared";
import { budgetsApi } from "../api/budgets";
import { projectsApi } from "../api/projects";
import { issuesApi } from "../api/issues";
import { assetsApi } from "../api/assets";
import { describeError } from "../api/errors";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useToastActions } from "../context/ToastContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { canFetchProjectDetail, projectDetailQueryOptions } from "@/lib/project-detail-query";
import { ProjectProperties, type ProjectConfigFieldKey, type ProjectFieldSaveState } from "../components/ProjectProperties";
import { InlineEditor } from "../components/InlineEditor";
import { ProjectIconColorPicker } from "../components/ProjectIconColorPicker";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { CanonicalTasksView, prefetchCanonicalProjectTasks } from "../components/CanonicalTasksView";
import { ProjectPluginOperationsList } from "../components/ProjectTaskCollections";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { ProjectWorkspacesContent } from "../components/ProjectWorkspacesContent";
import { MembershipAction } from "../components/MembershipAction";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { useAgentChatEnabled } from "../hooks/useAgentChatEnabled";
import { useExperimentalProjectBasedChats } from "../lib/experimental-project-based-chats";
import { StarToggle } from "../components/StarToggle";
import { persistCoordinatorProjectVisit } from "@/lib/coordinator-recents";
import { projectRouteRef } from "../lib/utils";
import { createProjectResponseOrder, syncProjectRouteAfterRename } from "./project-detail/project-route";
import {
  isProjectPluginTab,
  isProjectSettingsView,
  projectDetailHref,
  projectSettingsViewLabel,
  resolveProjectDetailView,
  type ProjectPluginTab,
  type ProjectSettingsSection,
} from "./project-detail/project-settings-navigation";
import { useProjectWorkspacesVisibility } from "./project-detail/useProjectWorkspacesVisibility";
import { Button } from "@/components/ui/button";
import { hasProjectChatParam } from "@/lib/shell-navigation";
import { cn } from "@/lib/utils";
import { PluginLauncherOutlet } from "@/plugins/launchers";
import { PluginSlotMount, PluginSlotOutlet, usePluginSlots } from "@/plugins/slots";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";

const SETTINGS_SECTION_ICONS: Record<ProjectSettingsSection, typeof SlidersHorizontal> = {
  general: SlidersHorizontal,
  repositories: Layers,
  workspaces: FolderGit2,
  budget: Gauge,
  "plugin-operations": Wrench,
};

const LazyProjectChatView = lazy(() =>
  import("./project-detail/ProjectChatView").then((module) => ({ default: module.ProjectChatView })),
);

/* ── Main project page ── */

export function ProjectDetail() {
  const { companyPrefix, projectId, filter } = useParams<{
    companyPrefix?: string;
    projectId: string;
    filter?: string;
  }>();
  const { companies, selectedCompanyId, setSelectedCompanyId } = useCompany();
  const workspace = useCoordinatorWorkspaceEnabled();
  const classicWorkspace = workspace.loaded && !workspace.enabled;
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const projectBasedChatsEnabled = useExperimentalProjectBasedChats();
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
  const canFetchProject = canFetchProjectDetail(routeProjectRef, lookupCompanyId);
  const resolvedView = routeProjectRef
    ? resolveProjectDetailView(location.pathname, location.search, routeProjectRef)
    : null;
  const activeView = resolvedView ?? "tasks";
  const pluginTabFromSearch = isProjectPluginTab(activeView) ? activeView : null;
  const isSettingsView = isProjectSettingsView(activeView);
  const showProjectChat =
    (projectBasedChatsEnabled || hasProjectChatParam(location.search)) && agentChatEnabled && activeView === "tasks" && !filter;

  // Subscribe to the shared company projects list so cold slug loads resolve
  // project.id and mount CanonicalTasksView as soon as projects.list completes,
  // without waiting for GET /api/projects/:slug.
  useQuery({
    ...companyProjectsQuery(lookupCompanyId ?? "__none__", { includeArchived: true }),
    enabled: Boolean(lookupCompanyId),
  });
  const projectQuery = useQuery(
    projectDetailQueryOptions(queryClient, routeProjectRef, lookupCompanyId),
  );
  const { data: project, isLoading, error } = projectQuery;
  const projectView = useQueryView(projectQuery);
  const canonicalProjectRef = project ? projectRouteRef(project) : routeProjectRef;
  const projectLookupRef = project?.id ?? routeProjectRef;
  const resolvedCompanyId = project?.companyId ?? routeCompanyId ?? selectedCompanyId;
  const membershipsQuery = useResourceMemberships(resolvedCompanyId);
  const membershipMutation = useResourceMembershipMutation(resolvedCompanyId);
  const projectMembershipState = project?.id
    ? resourceMembershipState(membershipsQuery.data, "project", project.id)
    : "joined";
  const {
    slots: pluginDetailSlots,
    isLoading: pluginDetailSlotsLoading,
  } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "project",
    companyId: resolvedCompanyId,
    enabled: Boolean(resolvedCompanyId && isProjectPluginTab(activeView)),
  });
  const pluginTabItems = useMemo(
    () => pluginDetailSlots.map((slot) => ({
      value: `plugin:${slot.pluginKey}:${slot.id}` as ProjectPluginTab,
      label: slot.displayName,
      slot,
    })),
    [pluginDetailSlots],
  );
  const activePluginTab = pluginTabItems.find((item) => item.value === activeView) ?? null;
  // The slots query is disabled until the project's company resolves, and a
  // disabled query reports isLoading=false — so "not loading" alone cannot
  // distinguish "contribution unavailable" from "not asked yet" on cold loads.
  const pluginTabDecisionLoaded = Boolean(resolvedCompanyId) && !pluginDetailSlotsLoading;
  const resolvedProjectId = project?.id ?? (isUuidLike(routeProjectRef) ? routeProjectRef : null);
  useEffect(() => {
    if (showProjectChat || project || activeView !== "tasks" || !resolvedCompanyId || !resolvedProjectId) return;
    void prefetchCanonicalProjectTasks(queryClient, resolvedCompanyId, resolvedProjectId, workspace.userId);
  }, [showProjectChat, project, activeView, resolvedCompanyId, resolvedProjectId, queryClient, workspace.userId]);
  const managedPluginOriginPrefix = project?.managedByPlugin ? `plugin:${project.managedByPlugin.pluginKey}` : "__none__";
  const pluginOperationsIssuesQuery = useQuery({
    queryKey: queryKeys.issues.listPluginOperationsByProject(
      resolvedCompanyId ?? "__none__",
      resolvedProjectId ?? "__none__",
      managedPluginOriginPrefix,
    ),
    queryFn: () => issuesApi.list(resolvedCompanyId!, { projectId: resolvedProjectId!, originKindPrefix: managedPluginOriginPrefix }),
    enabled: Boolean(activeView === "plugin-operations" && resolvedCompanyId && resolvedProjectId && project?.managedByPlugin),
  });
  const pluginOperationsView = useQueryView(pluginOperationsIssuesQuery);
  const {
    showWorkspaces: showWorkspacesTab,
    decisionLoaded: workspaceTabDecisionLoaded,
    workspaceSummaries,
    failure: workspaceTabFailure,
  } = useProjectWorkspacesVisibility({
    project,
    companyId: resolvedCompanyId,
    projectId: resolvedProjectId,
    mode: "full",
    enabled: activeView === "workspaces",
  });

  useEffect(() => {
    if (!project?.companyId || project.companyId === selectedCompanyId) return;
    setSelectedCompanyId(project.companyId, { source: "route_sync" });
  }, [project?.companyId, selectedCompanyId, setSelectedCompanyId]);

  useEffect(() => {
    if (!project || project.archivedAt || !workspace.loaded) return;
    persistCoordinatorProjectVisit(project.companyId, workspace.userId, project);
  }, [project, workspace.loaded, workspace.userId]);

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
      if (
        updated &&
        route.lookupCompanyId === updated.companyId &&
        (route.routeProjectRef === updated.id || route.routeProjectRef === projectRouteRef(updated))
      ) {
        queryClient.setQueryData([...queryKeys.projects.detail(route.routeProjectRef), updated.companyId], updated);
      }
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
      if (data.visibility !== undefined) {
        queryClient.invalidateQueries({ queryKey: ["issues"] });
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.accessMembers(updated?.id ?? projectLookupRef) });
      }
    },
    onError: (error) => {
      const { title, body } = describeError(error, { action: "save project" });
      pushToast({ title, body, tone: "error" });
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
    queryKey: [...queryKeys.budgets.overview(resolvedCompanyId ?? "__none__"), "project", project?.id ?? "__none__"],
    queryFn: ({ signal }) => budgetsApi.overview(resolvedCompanyId!, { scopeType: "project", scopeId: project!.id, signal }),
    enabled: Boolean(resolvedCompanyId && project?.id && activeView === "budget"),
    staleTime: 30_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  });
  const { data: budgetOverview } = budgetOverviewQuery;
  const budgetOverviewView = useQueryView(budgetOverviewQuery);

  const isProjectPageContentReady = (() => {
    if (!canFetchProject) return false;
    if (projectView.kind === "error") return true;
    if (isLoading || projectView.kind === "reconnecting" || !project) return false;
    if (pluginTabFromSearch && !activePluginTab) return false;
    if (activeView === "tasks") return true;
    if (activeView === "plugin-operations") {
      return !project.managedByPlugin || (pluginOperationsView.kind !== "loading" && pluginOperationsView.kind !== "reconnecting");
    }
    if (activeView === "workspaces") return workspaceTabDecisionLoaded && showWorkspacesTab;
    if (activeView === "budget") return budgetOverviewView.kind !== "loading" && budgetOverviewView.kind !== "reconnecting";
    return true;
  })();
  usePageContentReady(isProjectPageContentReady, null, { enabled: Boolean(routeProjectRef) });

  const activeSettingsTitle = useMemo(() => {
    if (!isSettingsView) return null;
    if (activePluginTab) return activePluginTab.label;
    if (isProjectPluginTab(activeView)) return "App";
    return projectSettingsViewLabel(activeView);
  }, [activePluginTab, activeView, isSettingsView]);

  const ActiveSettingsIcon = useMemo(() => {
    if (!isSettingsView) return null;
    if (isProjectPluginTab(activeView)) return Wrench;
    return SETTINGS_SECTION_ICONS[activeView] ?? SlidersHorizontal;
  }, [activeView, isSettingsView]);

  useEffect(() => {
    if (showProjectChat && project) return;
    const projectLabel = project?.name ?? routeProjectRef ?? "Project";
    if (isSettingsView && activeSettingsTitle) {
      setBreadcrumbs([
        { label: "Projects", href: "/projects" },
        { label: projectLabel, href: projectDetailHref(canonicalProjectRef, "tasks") },
        { label: activeSettingsTitle },
      ]);
      return;
    }
    setBreadcrumbs([
      { label: "Projects", href: "/projects" },
      { label: projectLabel },
    ]);
  }, [showProjectChat, setBreadcrumbs, project, routeProjectRef, canonicalProjectRef, isSettingsView, activeSettingsTitle]);

  useEffect(() => {
    if (!project) return;
    const isAliasRoute =
      location.pathname.endsWith("/overview") ||
      location.pathname.endsWith("/settings") ||
      location.pathname.endsWith("/context");
    if (routeProjectRef === canonicalProjectRef && !isAliasRoute) return;
    const suffix = `${location.search}${location.hash}`;
    if (activeView === "tasks" && filter) {
      navigate(`/projects/${canonicalProjectRef}/issues/${filter}${suffix}`, { replace: true });
      return;
    }
    const target = projectDetailHref(canonicalProjectRef, activeView);
    const nextUrl = target.includes("?") && location.search
      ? `${target}${location.hash}`
      : `${target}${suffix}`;
    navigate(nextUrl, { replace: true });
  }, [project, routeProjectRef, canonicalProjectRef, activeView, filter, navigate, location.pathname, location.search, location.hash]);

  useEffect(() => {
    if (showProjectChat) return;
    closePanel();
    return () => closePanel();
  }, [closePanel, showProjectChat]);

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
    const existingTimer = fieldSaveTimers.current[field];
    if (existingTimer) {
      clearTimeout(existingTimer);
      delete fieldSaveTimers.current[field];
    }
    setFieldState(field, "saving");
    try {
      const updated = await projectsApi.update(projectLookupRef, data, resolvedCompanyId ?? lookupCompanyId);
      const notice = configurationWarningMessages(updated);
      if (notice) pushToast({ title: "Project saved", body: notice, tone: "warn" });
      invalidateProject(updated);
      if (data.visibility !== undefined) {
        queryClient.invalidateQueries({ queryKey: ["issues"] });
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.accessMembers(updated?.id ?? projectLookupRef) });
      }
      if (fieldSaveRequestIds.current[field] !== requestId) return;
      setFieldState(field, "saved");
      scheduleFieldReset(field, 1800);
    } catch (error) {
      if (fieldSaveRequestIds.current[field] !== requestId) return;
      setFieldState(field, "error");
      scheduleFieldReset(field, 3000);
      const { title, body } = describeError(error, { action: "save project" });
      pushToast({ title, body, tone: "error" });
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
    return <Navigate to={projectDetailHref(canonicalProjectRef, "tasks")} replace />;
  }

  if (activeView === "workspaces" && workspaceTabDecisionLoaded && !showWorkspacesTab) {
    return <Navigate to={projectDetailHref(canonicalProjectRef, "tasks")} replace />;
  }

  if (isLoading || projectView.kind === "reconnecting") return <PageSkeleton variant="detail" />;
  if (projectView.kind === "error") {
    return <QueryErrorState size="page" error={error} action="load this project" onRetry={projectView.retry} retrying={projectView.isFetching} />;
  }
  if (!project) return null;

  if (showProjectChat && resolvedCompanyId) {
    return (
      <Suspense fallback={<p className="py-4 text-sm text-muted-foreground">Loading project chat…</p>}>
        <LazyProjectChatView
          key={project.id}
          project={project}
          companyId={resolvedCompanyId}
          canonicalProjectRef={canonicalProjectRef}
        />
      </Suspense>
    );
  }
  const showLeftProjectNotice =
    classicWorkspace && projectMembershipState === "left" && !dismissedLeftProjectIds.has(project.id);
  const projectMembershipPending =
    membershipMutation.isPending &&
    membershipMutation.variables?.resourceType === "project" &&
    membershipMutation.variables.resourceId === project.id;
  const projectStarred = isStarred(membershipsQuery.data, "project", project.id);
  const projectStarPending = projectMembershipPending && membershipMutation.variables?.starred !== undefined;
  const projectJoinLeavePending = projectMembershipPending && membershipMutation.variables?.starred === undefined;

  return (
    <div className="space-y-6">
      {showLeftProjectNotice ? (
        <div className={`flex flex-wrap items-center gap-3 border ${uiStyle("border-yellow-300/35 bg-yellow-300/10 px-3 py-2 text-sm text-yellow-900 dark:text-yellow-100", "border-warning/30 bg-warning-surface px-3 py-2 text-sm text-warning")}`}>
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
            className={uiStyle("h-6 w-6 shrink-0 text-yellow-900/70 hover:text-yellow-900 dark:text-yellow-100/70 dark:hover:text-yellow-100", "h-6 w-6 shrink-0 text-warning hover:text-foreground")}
            aria-label="Dismiss project membership notice"
            onClick={() => setDismissedLeftProjectIds((current) => new Set(current).add(project.id))}
          >
            ×
          </button>
        </div>
      ) : null}
      {isSettingsView ? (
        <div className={cn("space-y-3", activeView === "workspaces" || activeView === "plugin-operations" ? "max-w-4xl" : "max-w-2xl")}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              {ActiveSettingsIcon ? (
                <ActiveSettingsIcon className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : null}
              <h1 className="truncate text-lg font-semibold text-foreground">{activeSettingsTitle}</h1>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {classicWorkspace && (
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
              )}
              <Button variant="ghost" size="sm" className="md:hidden" asChild>
                <Link to={projectDetailHref(canonicalProjectRef, "tasks")}>
                  <ArrowLeft className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                  Back to tasks
                </Link>
              </Button>
            </div>
          </div>
          {project.pauseReason === "budget" || project.managedByPlugin ? (
            <div className="flex flex-wrap items-center gap-2">
              {project.pauseReason === "budget" ? (
                <div className={`inline-flex items-center gap-2 rounded-full border ${uiStyle("border-red-500/30 bg-red-500/10 px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-red-800 dark:text-red-200", "border-destructive/30 bg-danger-surface px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-destructive")}`}>
                  <span className={uiStyle("h-2 w-2 rounded-full bg-red-400", "h-2 w-2 rounded-full bg-destructive")} />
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
          ) : null}
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <div className="h-7 flex items-center">
            <ProjectIconColorPicker
              color={project.color ?? null}
              icon={project.icon ?? null}
              size="md"
              onSelectIcon={(icon) => updateProject.mutate({ icon })}
              onSelectColor={(color) => updateProject.mutate({ color })}
            />
          </div>
          <div className="min-w-0 space-y-2">
            <InlineEditor
              value={project.name}
              onSave={(name) => updateProject.mutateAsync({ name })}
              as="h2"
              className="text-xl font-bold"
            />
            {project.pauseReason === "budget" ? (
              <div className={`inline-flex items-center gap-2 rounded-full border ${uiStyle("border-red-500/30 bg-red-500/10 px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-red-800 dark:text-red-200", "border-destructive/30 bg-danger-surface px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-destructive")}`}>
                <span className={uiStyle("h-2 w-2 rounded-full bg-red-400", "h-2 w-2 rounded-full bg-destructive")} />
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
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {classicWorkspace && (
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
            )}
            <Button variant="ghost" size="icon-sm" asChild>
              <Link
                to={projectDetailHref(canonicalProjectRef, "general")}
                aria-label="Project settings"
                title="Project settings"
                data-testid="project-settings-link"
              >
                <Settings className="h-4 w-4" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>
      )}

      {!isSettingsView && (
        <>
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
        </>
      )}

      {activeView === "tasks" && project?.id && resolvedCompanyId && (
        <CanonicalTasksView
          projectId={project.id}
          projectName={project.name}
          companyId={resolvedCompanyId}
        />
      )}

      {activeView === "plugin-operations" && project?.id && resolvedCompanyId && project.managedByPlugin && (
        <ProjectPluginOperationsList
          projectId={project.id}
          projectName={project.name}
          companyId={resolvedCompanyId}
          pluginKey={project.managedByPlugin.pluginKey}
          issuesQuery={pluginOperationsIssuesQuery}
        />
      )}

      {activeView === "workspaces" ? (
        <div className="max-w-4xl">
          {workspaceTabDecisionLoaded ? (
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
          )}
        </div>
      ) : null}

      {(activeView === "general" || activeView === "repositories") && (
        <div className="max-w-2xl">
          <ProjectProperties
            project={project}
            section={activeView}
            iconPicker={
              activeView === "general" ? (
                <ProjectIconColorPicker
                  color={project.color ?? null}
                  icon={project.icon ?? null}
                  size="md"
                  onSelectIcon={(icon) => updateProject.mutate({ icon })}
                  onSelectColor={(color) => updateProject.mutate({ color })}
                />
              ) : undefined
            }
            onUpdate={(data) => updateProject.mutate(data)}
            onFieldUpdate={updateProjectField}
            getFieldSaveState={(field) => fieldSaveStates[field] ?? "idle"}
            onArchive={(archived) => archiveProject.mutate(archived)}
            archivePending={archiveProject.isPending}
          />
        </div>
      )}

      {activeView === "budget" && resolvedCompanyId ? (
        <div className="max-w-2xl">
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
