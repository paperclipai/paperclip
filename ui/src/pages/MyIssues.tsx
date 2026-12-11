import { useEffect } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { issuesApi } from "../api/issues";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { StatusIcon } from "../components/StatusIcon";

import { EntityRow } from "../components/EntityRow";
import { TaskListPagination } from "../components/TaskListPagination";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { formatDate } from "../lib/utils";
import { ListTodo } from "lucide-react";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { getNextIssuesPageOffset, mergeIssuePagesStable } from "./Issues";

// Unassigned, not done/cancelled — the same rows the old full-list filter kept.
const MY_ISSUES_ASSIGNEE_FILTER = "backlog,todo,in_progress,in_review,blocked";
const MY_ISSUES_PAGE_SIZE = 100;

export const MY_ISSUES_QUERY_FILTERS = {
  assigneeAgentId: "null",
  status: MY_ISSUES_ASSIGNEE_FILTER,
  sortField: "updated",
  sortDir: "desc",
} as const;

export function MyIssues() {
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  useEffect(() => {
    setBreadcrumbs([{ label: "My Tasks" }]);
  }, [setBreadcrumbs]);

  const issuesQuery = useInfiniteQuery({
    queryKey: [...queryKeys.issues.list(selectedCompanyId!), "my-issues", MY_ISSUES_ASSIGNEE_FILTER],
    queryFn: ({ pageParam, signal }) => issuesApi.list(selectedCompanyId!, {
      ...MY_ISSUES_QUERY_FILTERS,
      limit: MY_ISSUES_PAGE_SIZE,
      offset: pageParam,
    }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      getNextIssuesPageOffset(lastPage.length, lastPageParam, MY_ISSUES_PAGE_SIZE),
    enabled: !!selectedCompanyId,
  });
  const myIssues = issuesQuery.data
    ? mergeIssuePagesStable(issuesQuery.data.pages)
    : [];
  const isLoading = issuesQuery.isLoading;
  const issuesView = useQueryView({
    ...issuesQuery,
    ...(issuesQuery.isFetchNextPageError ? { error: null, status: "success" as const } : {}),
  });
  const hasMore = issuesQuery.hasNextPage === true;
  const loadingMore = issuesQuery.isFetchingNextPage;
  const loadMore = () => {
    if (!hasMore || loadingMore) return;
    void issuesQuery.fetchNextPage({ cancelRefetch: false });
  };

  if (!selectedCompanyId) {
    return (
      <EmptyState
        icon={ListTodo}
        message={streamlinedUiEnabled
          ? "Select an organization to view your tasks."
          : "Select a company to view your tasks."}
      />
    );
  }

  // Keep a loaded list on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || issuesView.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (issuesView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={issuesView.error}
        action="load your tasks"
        onRetry={issuesView.retry}
        retrying={issuesView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      {myIssues.length === 0 && (
        <EmptyState icon={ListTodo} message="No tasks assigned to you." />
      )}

      {myIssues.length > 0 && (
        <div className="border border-border">
          {myIssues.map((issue) => (
            <EntityRow
              key={issue.id}
              identifier={issue.identifier ?? issue.id.slice(0, 8)}
              title={issue.title}
              to={`/issues/${issue.identifier ?? issue.id}`}
              leading={
                <StatusIcon {...taskStatusIconProps(issue)} />
              }
              trailing={
                <span className="text-xs text-muted-foreground">
                  {formatDate(issue.createdAt)}
                </span>
              }
            />
          ))}
        </div>
      )}

      <TaskListPagination
        hasMore={hasMore}
        isLoadingMore={loadingMore}
        error={issuesQuery.isFetchNextPageError ? issuesQuery.failureReason : null}
        loadMore={loadMore}
      />
    </div>
  );
}
