import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExecutionWorkspace, ExecutionWorkspaceSummary, Issue, Project } from "@paperclipai/shared";
import { executionWorkspacesApi } from "../../api/execution-workspaces";
import { useQueryView } from "../../components/QueryView";
import { queryKeys } from "../../lib/queryKeys";
import {
  buildProjectWorkspaceSummaries,
  resolveProjectWorkspacesTabRoute,
  selectProjectTabExecutionWorkspaceIds,
  type ProjectWorkspaceLinkedIssue,
} from "../../lib/project-workspaces-tab";
import { PROJECT_ISSUES_STALE_TIME_MS, projectIssuesQueryOptions, projectWorkspaceIssuesQueryOptions } from "./project-issues-query";

const EMPTY_PROJECT_ISSUES: readonly ProjectWorkspaceLinkedIssue[] = [];
const EMPTY_PROJECT_EXECUTION_WORKSPACES: Array<ExecutionWorkspace | ExecutionWorkspaceSummary> = [];

function hasIntrinsicWorkspaceTab(project: Project | null | undefined): boolean {
  return Boolean(
    project?.workspaces?.some(
      (w) => w.isPrimary || Boolean(w.runtimeConfig?.workspaceRuntime) || (w.runtimeServices?.length ?? 0) > 0,
    ),
  );
}

/**
 * Workspace discovery and tab state for the project page's Workspaces tab: which
 * requests run, which full records the tab loads, whether the tab shows, redirects
 * or errors, and whether the tab bar keeps it while requests load.
 */
export function useProjectWorkspacesTab({
  project,
  activeTab,
  companyId,
  projectId,
  isolatedWorkspacesEnabled,
  settingsFetched,
  showAgentCreatedTasks,
  tasksTabIssuesQuery,
}: {
  project: Project | null | undefined;
  activeTab: string | null;
  companyId: string | null | undefined;
  projectId: string | null;
  isolatedWorkspacesEnabled: boolean;
  /** Whether the instance settings that enable isolated workspaces have loaded. */
  settingsFetched: boolean;
  showAgentCreatedTasks: boolean;
  /** The Tasks tab's issues query, reused for the probe when it already lists every issue. */
  tasksTabIssuesQuery: { data?: Issue[]; isLoading: boolean };
}) {
  const queryClient = useQueryClient();
  const intrinsicWorkspaceTab = hasIntrinsicWorkspaceTab(project);
  const hasNonPrimaryProjectWorkspaces = !intrinsicWorkspaceTab && (project?.workspaces?.length ?? 0) > 0;
  const needsFullWorkspaceSummaries = activeTab === "workspaces";
  const needsFallbackWorkspaceProbe =
    Boolean(project) && isolatedWorkspacesEnabled && !intrinsicWorkspaceTab && activeTab !== "workspaces";
  const canReuseTasksTabForWorkspaceProbe = activeTab === "list" && showAgentCreatedTasks;
  const workspaceTabExecutionWorkspaceRecordsEnabled = Boolean(
    companyId && projectId && isolatedWorkspacesEnabled && (needsFullWorkspaceSummaries || needsFallbackWorkspaceProbe),
  );
  // Summaries drive the fallback probe and pick which full records the Workspaces
  // tab needs. Shared records on the primary workspace can number in the tens of
  // thousands and are never displayed here. When no tab needs them, the observer
  // moves to the disabled key so leaving the Workspaces tab unsubscribes from
  // (and aborts) a pending summaries request, as upstream does for the full list.
  const workspaceTabExecutionWorkspaceSummariesQuery = useQuery<ExecutionWorkspaceSummary[]>({
    queryKey: workspaceTabExecutionWorkspaceRecordsEnabled && projectId && companyId
      ? ([...queryKeys.executionWorkspaces.list(companyId, { projectId }), "summary"] as const)
      : ["execution-workspaces", "__workspace-tab__", "summaries", "disabled"],
    queryFn: ({ signal }) => executionWorkspacesApi.listSummaries(companyId!, { projectId: projectId! }, { signal }),
    staleTime: PROJECT_ISSUES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: workspaceTabExecutionWorkspaceRecordsEnabled,
  });
  // Only fetch the unfiltered project issues list on the Workspaces tab itself, or when a
  // project has non-primary project workspaces whose visibility depends on issue links.
  const shouldFetchUnfilteredWorkspaceIssues =
    needsFullWorkspaceSummaries ||
    (needsFallbackWorkspaceProbe && hasNonPrimaryProjectWorkspaces && !canReuseTasksTabForWorkspaceProbe);
  // A warm, valid Tasks tab list seeds the slim index query, so switching tabs does not refetch.
  const fullWorkspaceIssuesState = companyId && projectId
    ? queryClient.getQueryState<Issue[]>(projectIssuesQueryOptions(companyId, projectId, true).queryKey)
    : undefined;
  const warmWorkspaceIssuesState = fullWorkspaceIssuesState?.data !== undefined && !fullWorkspaceIssuesState.isInvalidated
    ? fullWorkspaceIssuesState
    : undefined;
  const workspaceTabIssuesQuery = useQuery({
    ...projectWorkspaceIssuesQueryOptions(companyId, projectId),
    initialData: () => warmWorkspaceIssuesState?.data,
    initialDataUpdatedAt: () => warmWorkspaceIssuesState?.dataUpdatedAt,
    enabled: Boolean(
      companyId && projectId && isolatedWorkspacesEnabled && shouldFetchUnfilteredWorkspaceIssues,
    ),
  });
  const { data: workspaceTabIssues = EMPTY_PROJECT_ISSUES, isLoading: isWorkspaceTabIssuesLoading } = workspaceTabIssuesQuery;
  const workspaceTabIssuesView = useQueryView(workspaceTabIssuesQuery);
  const candidateWorkspaceIssues = shouldFetchUnfilteredWorkspaceIssues
    ? workspaceTabIssues
    : (tasksTabIssuesQuery.data ?? EMPTY_PROJECT_ISSUES);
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
    queryKey: projectId && companyId
      ? queryKeys.executionWorkspaces.list(companyId, {
          projectId,
          projectTabIds: workspaceTabExecutionWorkspaceIds?.join(",") ?? "",
        })
      : ["execution-workspaces", "__workspace-tab__", "disabled"],
    queryFn: ({ signal }) => workspaceTabExecutionWorkspaceIds && workspaceTabExecutionWorkspaceIds.length > 0
      ? executionWorkspacesApi.listByIds(companyId!, workspaceTabExecutionWorkspaceIds, { signal })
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
      ? tasksTabIssuesQuery.isLoading
      : false;
  const workspaceTabDecisionLoaded = needsFullWorkspaceSummaries
    ? settingsFetched &&
      (!isolatedWorkspacesEnabled ||
        (!isWorkspaceTabIssuesLoading && !isWorkspaceTabExecutionWorkspaceRecordsLoading && !workspaceTabReconnecting))
    : settingsFetched &&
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

  return {
    workspaceSummaries,
    workspaceTabDecisionLoaded,
    workspaceTabFailure,
    workspaceTabRoute,
    showWorkspacesTab,
    showWorkspacesTabInBar,
  };
}
