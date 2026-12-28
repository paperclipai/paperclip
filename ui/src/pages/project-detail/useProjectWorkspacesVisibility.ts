import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExecutionWorkspace, ExecutionWorkspaceSummary, Issue, Project } from "@paperclipai/shared";
import { executionWorkspacesApi } from "@/api/execution-workspaces";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { useQueryView } from "@/components/QueryView";
import { buildProjectWorkspaceSummaries, selectProjectTabExecutionWorkspaceIds } from "@/lib/project-workspaces-tab";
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

  const executionWorkspaceRecordsEnabled = Boolean(
    enabled &&
      companyId &&
      projectId &&
      isolatedWorkspacesEnabled &&
      (needsFullWorkspaceSummaries || needsFallbackWorkspaceProbe),
  );
  // Summaries drive the probe and pick which full records the Workspaces view needs.
  // Shared records on the primary workspace can number in the tens of thousands and are
  // never displayed. When nothing needs summaries, the observer moves to the disabled
  // key so leaving the view aborts a pending request.
  const executionWorkspaceSummariesQuery = useQuery<ExecutionWorkspaceSummary[]>({
    queryKey:
      executionWorkspaceRecordsEnabled && projectId && companyId
        ? ([...queryKeys.executionWorkspaces.list(companyId, { projectId }), "summary"] as const)
        : ["execution-workspaces", "__workspace-tab__", "summaries", "disabled"],
    queryFn: ({ signal }) =>
      executionWorkspacesApi.listSummaries(companyId!, { projectId: projectId! }, { signal }),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: executionWorkspaceRecordsEnabled,
  });
  const executionWorkspaceSummariesView = useQueryView(executionWorkspaceSummariesQuery);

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

  // null until the summaries and issues the selection reads have loaded.
  const shownExecutionWorkspaceIds = useMemo(
    () =>
      executionWorkspaceRecordsEnabled &&
      needsFullWorkspaceSummaries &&
      project &&
      workspaceIssuesQuery.data &&
      executionWorkspaceSummariesQuery.data
        ? selectProjectTabExecutionWorkspaceIds({
            project,
            issues: workspaceIssuesQuery.data,
            summaries: executionWorkspaceSummariesQuery.data,
          })
        : null,
    [
      executionWorkspaceRecordsEnabled,
      needsFullWorkspaceSummaries,
      project,
      workspaceIssuesQuery.data,
      executionWorkspaceSummariesQuery.data,
    ],
  );
  const shownExecutionWorkspacesQuery = useQuery<ExecutionWorkspace[]>({
    queryKey:
      shownExecutionWorkspaceIds !== null && projectId && companyId
        ? queryKeys.executionWorkspaces.list(companyId, {
            projectId,
            projectTabIds: shownExecutionWorkspaceIds.join(","),
          })
        : ["execution-workspaces", "__workspace-tab__", "disabled"],
    queryFn: ({ signal }) =>
      shownExecutionWorkspaceIds && shownExecutionWorkspaceIds.length > 0
        ? executionWorkspacesApi.listByIds(companyId!, shownExecutionWorkspaceIds, { signal })
        : Promise.resolve([]),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: shownExecutionWorkspaceIds !== null,
  });
  const shownExecutionWorkspacesView = useQueryView(shownExecutionWorkspacesQuery);

  // The Workspaces view renders the selected full records; other views probe with summaries.
  const executionWorkspaces: Array<ExecutionWorkspace | ExecutionWorkspaceSummary> =
    (needsFullWorkspaceSummaries ? shownExecutionWorkspacesQuery.data : executionWorkspaceSummariesQuery.data) ??
    EMPTY_PROJECT_EXECUTION_WORKSPACES;
  const isExecutionWorkspacesLoading =
    executionWorkspaceSummariesQuery.isLoading || shownExecutionWorkspacesQuery.isLoading;

  const workspaceSummaries = useMemo(() => {
    if (!project || !isolatedWorkspacesEnabled) return [];
    return buildProjectWorkspaceSummaries({
      project,
      issues: shouldFetchUnfilteredWorkspaceIssues ? workspaceIssues : EMPTY_PROJECT_ISSUES,
      executionWorkspaces: executionWorkspaces as ExecutionWorkspace[],
    });
  }, [project, isolatedWorkspacesEnabled, shouldFetchUnfilteredWorkspaceIssues, workspaceIssues, executionWorkspaces]);

  const reconnecting =
    workspaceIssuesView.kind === "reconnecting" ||
    executionWorkspaceSummariesView.kind === "reconnecting" ||
    shownExecutionWorkspacesView.kind === "reconnecting";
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
    [workspaceIssuesView, executionWorkspaceSummariesView, shownExecutionWorkspacesView].find(
      (view) => view.kind === "error",
    ) ?? null;

  // On the Workspaces view, the summaries can prove the view belongs before its full
  // records load: by the selected ids, or, while the issue index that selection waits for
  // is pending, by any workspace that shows without a linked issue. This only keeps the
  // entry listed; `decisionLoaded` still waits for every request.
  const pendingRecordsWillShow = useMemo(() => {
    if (!needsFullWorkspaceSummaries || !project || shownExecutionWorkspacesQuery.data) return false;
    if (shownExecutionWorkspaceIds) return shownExecutionWorkspaceIds.length > 0;
    return (executionWorkspaceSummariesQuery.data ?? []).some(
      (summary) => summary.status !== "archived" && summary.mode !== "shared_workspace",
    );
  }, [
    needsFullWorkspaceSummaries,
    project,
    shownExecutionWorkspacesQuery.data,
    shownExecutionWorkspaceIds,
    executionWorkspaceSummariesQuery.data,
  ]);
  // A failed load keeps the view so its Retry stays reachable.
  const showWorkspaces =
    isolatedWorkspacesEnabled &&
    (intrinsicWorkspaceTab ||
      workspaceSummaries.length > 0 ||
      pendingRecordsWillShow ||
      (needsFullWorkspaceSummaries && failure !== null));

  return {
    isolatedWorkspacesEnabled,
    showWorkspaces,
    decisionLoaded,
    workspaceSummaries,
    failure,
  };
}
