import type { QueryClient } from "@tanstack/react-query";
import type { ActivityEvent } from "@paperclipai/shared";
import { activityApi } from "@/api/activity";
import {
  fetchWithAliasInFlightDedupe,
  findFreshAliasQueryEntry,
} from "@/lib/in-flight-query";
import {
  fetchRecentIssueActivity,
  recentIssueActivityQueryKey,
} from "@/lib/issue-chat-history-queries";
import { queryKeys } from "@/lib/queryKeys";

export const ISSUE_ACTIVITY_STALE_TIME_MS = 30_000;
export const ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS = 30_000;

const inFlightIssueActivity = new WeakMap<QueryClient, Map<string, Promise<ActivityEvent[]>>>();
const networkFetchedAt = new WeakMap<ActivityEvent[], number>();

function getInFlightIssueActivityMap(queryClient: QueryClient) {
  let map = inFlightIssueActivity.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightIssueActivity.set(queryClient, map);
  }
  return map;
}

function getActivityOriginUpdatedAt(data: ActivityEvent[], dataUpdatedAt: number) {
  return networkFetchedAt.get(data) ?? dataUpdatedAt;
}

function findFreshAliasIssueActivity(
  queryClient: QueryClient,
  issueRef: string,
  now: number,
  extraAliases?: readonly (string | null | undefined)[],
) {
  return findFreshAliasQueryEntry<ActivityEvent[]>(
    queryClient,
    issueRef,
    queryKeys.issues.activity,
    ISSUE_ACTIVITY_STALE_TIME_MS,
    now,
    { extraAliases, getOriginUpdatedAt: getActivityOriginUpdatedAt },
  );
}

function getFreshAliasInitialActivity(
  queryClient: QueryClient,
  issueRef: string,
  extraAliases?: readonly (string | null | undefined)[],
) {
  const ownState = queryClient.getQueryState<ActivityEvent[]>(queryKeys.issues.activity(issueRef));
  if (ownState?.data !== undefined || ownState?.isInvalidated) return undefined;
  return findFreshAliasIssueActivity(queryClient, issueRef, Date.now(), extraAliases);
}

export async function fetchIssueActivity(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal; extraAliases?: readonly (string | null | undefined)[] },
): Promise<ActivityEvent[]> {
  const key = queryKeys.issues.activity(issueRef);
  const state = queryClient.getQueryState<ActivityEvent[]>(key);
  if (!state?.isInvalidated) {
    const freshAlias = findFreshAliasIssueActivity(
      queryClient,
      issueRef,
      Date.now(),
      options?.extraAliases,
    );
    if (freshAlias) return freshAlias.data;
  }

  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  return fetchWithAliasInFlightDedupe(
    queryClient,
    getInFlightIssueActivityMap(queryClient),
    issueRef,
    async () => {
      const fetched = requestOptions
        ? await activityApi.forIssue(issueRef, requestOptions)
        : await activityApi.forIssue(issueRef);
      networkFetchedAt.set(fetched, Date.now());
      return fetched;
    },
    {
      signal: options?.signal,
      extraAliases: options?.extraAliases,
      skipJoin: Boolean(state?.isInvalidated),
    },
  );
}

export function getIssueActivityQueryOptions(
  queryClient: QueryClient,
  issueRef: string,
  aliasIssueId?: string | null,
) {
  const extraAliases = aliasIssueId && aliasIssueId !== issueRef ? [aliasIssueId] : undefined;
  const freshAlias = getFreshAliasInitialActivity(queryClient, issueRef, extraAliases);
  return {
    queryKey: queryKeys.issues.activity(issueRef),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchIssueActivity(queryClient, issueRef, { signal, extraAliases }),
    staleTime: ISSUE_ACTIVITY_STALE_TIME_MS,
    ...(freshAlias
      ? { initialData: freshAlias.data, initialDataUpdatedAt: freshAlias.updatedAt }
      : {}),
  };
}

export function getIssueThreadActivityQueryOptions(
  queryClient: QueryClient,
  issueRef: string,
  historyExpanded: boolean,
) {
  const freshAlias = historyExpanded ? getFreshAliasInitialActivity(queryClient, issueRef) : undefined;
  return {
    queryKey: (historyExpanded
      ? queryKeys.issues.activity(issueRef)
      : recentIssueActivityQueryKey(issueRef)) as readonly unknown[],
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      historyExpanded
        ? fetchIssueActivity(queryClient, issueRef, { signal })
        : fetchRecentIssueActivity(queryClient, issueRef, { signal }),
    staleTime: historyExpanded ? ISSUE_ACTIVITY_STALE_TIME_MS : undefined,
    ...(freshAlias
      ? { initialData: freshAlias.data, initialDataUpdatedAt: freshAlias.updatedAt }
      : {}),
    placeholderData: historyExpanded
      ? queryClient.getQueryData<ActivityEvent[]>(recentIssueActivityQueryKey(issueRef))
      : undefined,
  };
}
