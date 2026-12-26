import { useMemo } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useLocation } from "@/lib/router";
import type { Issue } from "@paperclipai/shared";
import { heartbeatsApi } from "../api/heartbeats";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { companyProjectsQuery } from "../lib/company-projects-query";
import { createIssueDetailLocationState } from "../lib/issueDetailBreadcrumb";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { queryKeys } from "../lib/queryKeys";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";
import { QueryErrorState, useQueryView } from "./QueryView";
import { TaskCollection } from "./TaskCollection";

function useProjectCollectionSupport(companyId: string) {
  const { data: agents } = useQuery({ ...companyAgentsQuery(companyId), enabled: !!companyId });
  const { data: projects } = useQuery({ ...companyProjectsQuery(companyId), enabled: !!companyId });
  const liveRunsQueryKey = queryKeys.liveRuns(companyId);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!companyId,
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  return { agents, projects, liveRuns };
}

export function ProjectIssuesList({
  projectId,
  projectName,
  companyId,
  issuesQuery,
}: {
  projectId: string;
  projectName?: string;
  companyId: string;
  issuesQuery: UseQueryResult<Issue[]>;
}) {
  const location = useLocation();
  const { agents, projects, liveRuns } = useProjectCollectionSupport(companyId);
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);
  const updateIssue = useUpdateIssueMutation({
    companyId,
    invalidateKeys: [queryKeys.issues.listByProject(companyId, projectId), queryKeys.issues.list(companyId)],
  });
  const issueLinkState = useMemo(
    () =>
      projectName
        ? createIssueDetailLocationState(projectName, `${location.pathname}${location.search}`, "issues")
        : undefined,
    [location.pathname, location.search, projectName],
  );
  const searchFilters = useMemo(() => ({ projectId }), [projectId]);

  if (issuesView.kind === "error") {
    return (
      <QueryErrorState
        error={issuesView.error}
        action="load project tasks"
        onRetry={issuesView.retry}
        retrying={issuesView.isFetching}
      />
    );
  }

  return (
    <TaskCollection
      companyId={companyId}
      issues={issues ?? []}
      isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"}
      agents={agents}
      projects={projects}
      liveIssueIds={liveIssueIds}
      projectId={projectId}
      collectionKey="project-issues"
      viewStateKey="paperclip:project-issues-view"
      ariaLabel={projectName ? `${projectName} tasks` : "Project tasks"}
      issueLinkState={issueLinkState}
      searchFilters={searchFilters}
      searchWithinLoadedIssues={false}
      enableAgentCreatedVisibilityFilter
      emptyMessage="No tasks in this project"
      onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
    />
  );
}

export function ProjectPluginOperationsList({
  projectId,
  projectName,
  companyId,
  pluginKey,
  issuesQuery,
}: {
  projectId: string;
  projectName?: string;
  companyId: string;
  pluginKey: string;
  issuesQuery: UseQueryResult<Issue[]>;
}) {
  const location = useLocation();
  const originKindPrefix = `plugin:${pluginKey}`;
  const { agents, projects, liveRuns } = useProjectCollectionSupport(companyId);
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);
  const updateIssue = useUpdateIssueMutation({
    companyId,
    invalidateKeys: [
      queryKeys.issues.listPluginOperationsByProject(companyId, projectId, originKindPrefix),
      queryKeys.issues.listByProject(companyId, projectId),
      queryKeys.issues.list(companyId),
    ],
  });
  const issueLinkState = useMemo(
    () =>
      projectName
        ? createIssueDetailLocationState(projectName, `${location.pathname}${location.search}`, "issues")
        : undefined,
    [location.pathname, location.search, projectName],
  );
  const searchFilters = useMemo(() => ({ projectId, originKindPrefix }), [projectId, originKindPrefix]);

  if (issuesView.kind === "error") {
    return (
      <QueryErrorState
        error={issuesView.error}
        action="load project tasks"
        onRetry={issuesView.retry}
        retrying={issuesView.isFetching}
      />
    );
  }

  return (
    <TaskCollection
      companyId={companyId}
      issues={issues ?? []}
      isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"}
      agents={agents}
      projects={projects}
      liveIssueIds={liveIssueIds}
      projectId={projectId}
      collectionKey={`project-plugin-operations:${pluginKey}`}
      ariaLabel={projectName ? `${projectName} plugin operations` : "Plugin operations"}
      issueLinkState={issueLinkState}
      searchFilters={searchFilters}
      searchWithinLoadedIssues={false}
      emptyMessage="No plugin operation tasks yet."
      onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
    />
  );
}
