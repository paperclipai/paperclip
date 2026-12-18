import { useQueries } from "@tanstack/react-query";
import type { IssueDisplayStatus } from "@paperclipai/shared";
import { issuesApi, type IssueCountFilters } from "../api/issues";
import { issueUpdatedTimeRange, type IssueFilterState } from "../lib/issue-filters";
import { queryKeys } from "../lib/queryKeys";

/**
 * Server totals for board columns. `statuses` must be the board's column order so
 * `columnPageLengths[i]` is the card page loaded for `statuses[i]`.
 */
export function useBoardColumnCounts({
  companyId, enabled, filters, viewState, statuses, columnPageLengths, suppliedPageIncomplete, cardLimit,
}: {
  companyId: string | null | undefined;
  enabled: boolean;
  filters: IssueCountFilters;
  viewState: IssueFilterState;
  statuses: readonly IssueDisplayStatus[];
  columnPageLengths: (number | undefined)[];
  suppliedPageIncomplete?: boolean;
  cardLimit: number;
}) {
  const hasClientOnlyFilters = viewState.priorities.length > 0 || viewState.assignees.length > 0
    || viewState.creators.length > 0 || viewState.labels.length > 0 || viewState.projects.length > 0
    || viewState.workspaces.length > 0 || !!viewState.liveOnly || viewState.externalObjectStatuses.length > 0
    || issueUpdatedTimeRange(viewState) !== null;
  const canCount = enabled && !!companyId && !hasClientOnlyFilters;
  const includesStatus = (status: IssueDisplayStatus) => viewState.statuses.length === 0 || viewState.statuses.includes(status);
  // A full board already uses the list concurrency budget while cards load.
  // Only request a total when the loaded cards can be a partial page.
  const isCapped = (index: number) => suppliedPageIncomplete ?? (columnPageLengths[index] === cardLimit);
  const needsCount = (status: IssueDisplayStatus, index: number) => canCount && includesStatus(status) && isCapped(index);
  const queries = useQueries({
    queries: statuses.map((status, index) => ({
      queryKey: [...queryKeys.issues.list(companyId ?? "__no-company__"), "board-column-count", filters, status],
      queryFn: ({ signal }: { signal: AbortSignal }) => issuesApi.count(companyId!, { ...filters, displayStatus: status }, { signal }),
      enabled: needsCount(status, index),
    })),
  });
  const columnCounts = Object.fromEntries(statuses.flatMap((status, index) => {
    if (!includesStatus(status)) return [[status, 0]];
    // A failed refetch keeps the last server total and reports the error; a missing total falls back to a lower bound.
    const count = queries[index]?.data?.count;
    return canCount && isCapped(index) && count !== undefined ? [[status, count]] : [];
  })) as Partial<Record<IssueDisplayStatus, number>>;
  return {
    columnCounts,
    cappedStatuses: statuses.filter((status, index) =>
      enabled && includesStatus(status) && isCapped(index)),
    hasError: queries.some((query, index) => needsCount(statuses[index]!, index) && query.isError),
  };
}
