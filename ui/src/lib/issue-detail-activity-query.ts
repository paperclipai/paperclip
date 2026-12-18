import type { QueryClient } from "@tanstack/react-query";
import type { ActivityEvent } from "@paperclipai/shared";
import { activityApi } from "@/api/activity";
import {
  awaitWithSignal,
  captureQuerySessionOwner,
  createAbortError,
  isAbortError,
  isQueryOwnerCurrent,
  queryOwnerScopeKey,
} from "@/lib/in-flight-query";
import { collectKnownBootstrapAliases, refKey } from "@/lib/issue-alias-cache";
import {
  fetchRecentIssueActivity,
  recentIssueActivityQueryKey,
} from "@/lib/issue-chat-history-queries";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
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

function findFreshAliasIssueActivity(
  queryClient: QueryClient,
  issueRef: string,
  now: number,
): { data: ActivityEvent[]; updatedAt: number } | undefined {
  const targetKey = refKey(issueRef);
  for (const alias of collectKnownBootstrapAliases(queryClient, issueRef, [])) {
    if (refKey(alias) === targetKey) continue;
    const aliasKey = queryKeys.issues.activity(alias);
    const state = queryClient.getQueryState<ActivityEvent[]>(aliasKey);
    if (
      state === undefined ||
      state.data === undefined ||
      state.isInvalidated ||
      isRestoredSavedRead(queryClient, aliasKey)
    ) {
      continue;
    }
    const originAt = networkFetchedAt.get(state.data) ?? state.dataUpdatedAt;
    if (now - originAt < ISSUE_ACTIVITY_STALE_TIME_MS) {
      return { data: state.data, updatedAt: originAt };
    }
  }
  return undefined;
}

function getFreshAliasInitialActivity(queryClient: QueryClient, issueRef: string) {
  const ownState = queryClient.getQueryState<ActivityEvent[]>(queryKeys.issues.activity(issueRef));
  if (ownState?.data !== undefined || ownState?.isInvalidated) return undefined;
  return findFreshAliasIssueActivity(queryClient, issueRef, Date.now());
}

export async function fetchIssueActivity(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal },
): Promise<ActivityEvent[]> {
  const owner = captureQuerySessionOwner(queryClient);
  const key = queryKeys.issues.activity(issueRef);
  const state = queryClient.getQueryState<ActivityEvent[]>(key);
  if (!state?.isInvalidated) {
    const freshAlias = findFreshAliasIssueActivity(queryClient, issueRef, Date.now());
    if (freshAlias) return freshAlias.data;
  }

  const scope = queryOwnerScopeKey(queryClient);
  const aliases = collectKnownBootstrapAliases(queryClient, issueRef, []);
  const aliasKeys = [...new Set(aliases.map((alias) => `${scope}:${refKey(alias)}`))];
  const inFlightMap = getInFlightIssueActivityMap(queryClient);

  if (!state?.isInvalidated) {
    for (const aliasKey of aliasKeys) {
      const existing = inFlightMap.get(aliasKey);
      if (existing) {
        try {
          const shared = await awaitWithSignal(existing, options?.signal);
          if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
          return shared;
        } catch (error) {
          if (options?.signal?.aborted || !isAbortError(error) || !isQueryOwnerCurrent(queryClient, owner)) {
            throw error;
          }
        }
        break;
      }
    }
  }

  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  const rawRequest = (async () => {
    const fetched = requestOptions
      ? await activityApi.forIssue(issueRef, requestOptions)
      : await activityApi.forIssue(issueRef);
    networkFetchedAt.set(fetched, Date.now());
    return fetched;
  })().finally(() => {
    for (const aliasKey of aliasKeys) {
      if (inFlightMap.get(aliasKey) === rawRequest) inFlightMap.delete(aliasKey);
    }
  });
  for (const aliasKey of aliasKeys) {
    inFlightMap.set(aliasKey, rawRequest);
  }
  const result = await rawRequest;
  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  return result;
}

export function getIssueActivityQueryOptions(
  queryClient: QueryClient,
  issueRef: string,
) {
  const freshAlias = getFreshAliasInitialActivity(queryClient, issueRef);
  return {
    queryKey: queryKeys.issues.activity(issueRef),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchIssueActivity(queryClient, issueRef, { signal }),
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
