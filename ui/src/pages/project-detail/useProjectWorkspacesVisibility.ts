import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExecutionWorkspace, ExecutionWorkspaceSummary, Issue, Project } from "@paperclipai/shared";
import { executionWorkspacesApi } from "@/api/execution-workspaces";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { useQueryView } from "@/components/QueryView";
import { buildProjectWorkspaceSummaries } from "@/lib/project-workspaces-tab";
import { queryKeys } from "@/lib/queryKeys";
import {
  PROJECT_ISSUES_STALE_TIME_MS,
  projectIssuesQueryOptions,
  projectWorkspaceIssuesQueryOptions,
} from "./project-issues-query";

const EMPTY_PROJECT_ISSUES: Issue[] = [];
const EMPTY_PROJECT_EXECUTION_WORKSPACES: Array<ExecutionWorkspace | ExecutionWorkspaceSummary> = [];

export function hasIntrinsicWorkspaceTab(project: Project | null | undefined): boolean {
  return Boolean(
    project?.workspaces?.some(
      (w) => w.isPrimary || Boolean(w.runtimeConfig?.workspaceRuntime) || (w.runtimeServices?.length ?? 0) > 0,
    ),
  );
}

export function useProjectWorkspacesVisibility({
  project,
  companyId,
  projectId,
  mode,
  enabled = true,
}: {
  project: Project | null | undefined;
  companyId: string | null | undefined;
  projectId: string | null | undefined;
  mode: "full" | "probe";
  enabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const experimentalSettingsQuery = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
    enabled,
  });

  const isolatedWorkspacesEnabled = experimentalSettingsQuery.data?.enableIsolatedWorkspaces === true;
  const intrinsicWorkspaceTab = hasIntrinsicWorkspaceTab(project);
  const hasNonPrimaryProjectWorkspaces = !intrinsicWorkspaceTab && (project?.workspaces?.length ?? 0) > 0;
  const needsFullWorkspaceSummaries = mode === "full";
  const needsFallbackWorkspaceProbe =
    enabled && Boolean(project) && isolatedWorkspacesEnabled && !intrinsicWorkspaceTab && mode === "probe";

  const executionWorkspacesQuery = useQuery<Array<ExecutionWorkspace | ExecutionWorkspaceSummary>>({
    queryKey:
      enabled && projectId && companyId
        ? needsFullWorkspaceSummaries
          ? ([...queryKeys.executionWorkspaces.list(companyId, { projectId }), "summary", "runtime"] as const)
          : ([...queryKeys.executionWorkspaces.list(companyId, { projectId }), "summary"] as const)
        : ["execution-workspaces", "__workspace-tab__", "disabled"],
    queryFn: ({ signal }) =>
      executionWorkspacesApi.listSummaries(
        companyId!,
        needsFullWorkspaceSummaries
          ? { projectId: projectId!, excludeArchived: true, includeRuntimeServices: true }
          : { projectId: projectId!, excludeArchived: true },
        { signal },
      ),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: Boolean(
      enabled &&
        companyId &&
        projectId &&
        isolatedWorkspacesEnabled &&
        (needsFullWorkspaceSummaries || needsFallbackWorkspaceProbe),
    ),
  });

  const {
    data: executionWorkspaces = EMPTY_PROJECT_EXECUTION_WORKSPACES,
    isLoading: isExecutionWorkspacesLoading,
  } = executionWorkspacesQuery;
  const executionWorkspacesView = useQueryView(executionWorkspacesQuery);

  const shouldFetchUnfilteredWorkspaceIssues =
    enabled &&
    (needsFullWorkspaceSummaries || (needsFallbackWorkspaceProbe && hasNonPrimaryProjectWorkspaces));

  const fullWorkspaceIssuesState =
    companyId && projectId
      ? queryClient.getQueryState<Issue[]>(projectIssuesQueryOptions(companyId, projectId, true).queryKey)
      : undefined;

  const workspaceIssuesQuery = useQuery({
    ...projectWorkspaceIssuesQueryOptions(companyId, projectId),
    initialData: () =>
      fullWorkspaceIssuesState?.data !== undefined && !fullWorkspaceIssuesState.isInvalidated
        ? fullWorkspaceIssuesState.data
        : undefined,
    initialDataUpdatedAt: () =>
      fullWorkspaceIssuesState?.data !== undefined && !fullWorkspaceIssuesState.isInvalidated
        ? fullWorkspaceIssuesState.dataUpdatedAt
        : undefined,
    enabled: Boolean(
      enabled && companyId && projectId && isolatedWorkspacesEnabled && shouldFetchUnfilteredWorkspaceIssues,
    ),
  });

  const { data: workspaceIssues = EMPTY_PROJECT_ISSUES, isLoading: isWorkspaceIssuesLoading } = workspaceIssuesQuery;
  const workspaceIssuesView = useQueryView(workspaceIssuesQuery);

  const workspaceSummaries = useMemo(() => {
    if (!project || !isolatedWorkspacesEnabled) return [];
    return buildProjectWorkspaceSummaries({
      project,
      issues: shouldFetchUnfilteredWorkspaceIssues ? workspaceIssues : EMPTY_PROJECT_ISSUES,
      executionWorkspaces,
    });
  }, [project, isolatedWorkspacesEnabled, shouldFetchUnfilteredWorkspaceIssues, workspaceIssues, executionWorkspaces]);

  const showWorkspaces = isolatedWorkspacesEnabled && (intrinsicWorkspaceTab || workspaceSummaries.length > 0);
  const reconnecting =
    workspaceIssuesView.kind === "reconnecting" || executionWorkspacesView.kind === "reconnecting";
  const decisionLoaded = !enabled
    ? false
    : needsFullWorkspaceSummaries
      ? experimentalSettingsQuery.isFetched &&
        (!isolatedWorkspacesEnabled ||
          (!isWorkspaceIssuesLoading && !isExecutionWorkspacesLoading && !reconnecting))
      : experimentalSettingsQuery.isFetched &&
        (!isolatedWorkspacesEnabled ||
          intrinsicWorkspaceTab ||
          (!isExecutionWorkspacesLoading &&
            (!shouldFetchUnfilteredWorkspaceIssues || !isWorkspaceIssuesLoading) &&
            !reconnecting));

  const failure =
    workspaceIssuesView.kind === "error"
      ? workspaceIssuesView
      : executionWorkspacesView.kind === "error"
        ? executionWorkspacesView
        : null;

  return {
    isolatedWorkspacesEnabled,
    showWorkspaces,
    decisionLoaded,
    workspaceSummaries,
    failure,
  };
}
