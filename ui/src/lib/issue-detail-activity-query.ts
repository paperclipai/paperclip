import type { QueryClient } from "@tanstack/react-query";
import type { ActivityEvent } from "@paperclipai/shared";
import { activityApi } from "@/api/activity";
import {
  captureQuerySessionOwner,
  isQueryOwnerCurrent,
  fetchWithAliasInFlightDedupe,
  findFreshAliasQueryEntry,
} from "@/lib/in-flight-query";
import {
  fetchRecentIssueActivity,
  recentIssueActivityQueryKey,
} from "@/lib/issue-chat-history-queries";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "@/lib/issueChatBootstrapCache";
import { firstHistoryPagePublisher } from "@/lib/issue-history-query";
import { queryKeys } from "@/lib/queryKeys";

export const ISSUE_ACTIVITY_STALE_TIME_MS = 30_000;
export const ISSUE_DETAIL_SUBISSUE_STALE_TIME_MS = 30_000;

const inFlightIssueActivity = new WeakMap<QueryClient, Map<string, Promise<ActivityEvent[]>>>();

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
  extraAliases?: readonly (string | null | undefined)[],
) {
  return findFreshAliasQueryEntry<ActivityEvent[]>(
    queryClient,
    issueRef,
    queryKeys.issues.activity,
    ISSUE_ACTIVITY_STALE_TIME_MS,
    now,
    { extraAliases },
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
    if (freshAlias) {
      const owner = captureQuerySessionOwner(queryClient);
      const priorDataUpdateCount = state?.dataUpdateCount ?? 0;
      setTimeout(() => {
        const current = queryClient.getQueryState<ActivityEvent[]>(key);
        if (
          isQueryOwnerCurrent(queryClient, owner) &&
          current?.status === "success" &&
          current.fetchStatus === "idle" &&
          !current.isInvalidated &&
          current.dataUpdateCount === priorDataUpdateCount + 1
        ) {
          queryClient.setQueryData(key, freshAlias.data, { updatedAt: freshAlias.updatedAt });
        }
      }, 0);
      return freshAlias.data;
    }
  }

  const publishFirstPage = firstHistoryPagePublisher<ActivityEvent>(queryClient, key);
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  return fetchWithAliasInFlightDedupe(
    queryClient,
    getInFlightIssueActivityMap(queryClient),
    issueRef,
    () => activityApi.forIssue(issueRef, requestOptions, publishFirstPage),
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
  canonicalRef: string = issueRef,
) {
  if (historyExpanded) {
    return {
      ...getIssueActivityQueryOptions(queryClient, canonicalRef, issueRef),
      placeholderData: queryClient.getQueryData<ActivityEvent[]>(recentIssueActivityQueryKey(issueRef)),
    } as {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal?: AbortSignal }) => Promise<ActivityEvent[]>;
      staleTime?: number;
      initialData?: ActivityEvent[];
      initialDataUpdatedAt?: number;
      placeholderData?: ActivityEvent[];
    };
  }
  const extraAliases = canonicalRef && canonicalRef !== issueRef ? [canonicalRef] : undefined;
  return {
    queryKey: recentIssueActivityQueryKey(issueRef) as readonly unknown[],
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      fetchRecentIssueActivity(queryClient, issueRef, { signal, extraAliases }),
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS as number | undefined,
    initialData: undefined as ActivityEvent[] | undefined,
    initialDataUpdatedAt: undefined as number | undefined,
    placeholderData: undefined as ActivityEvent[] | undefined,
  };
}

export function invalidateIssueActivity(
  queryClient: QueryClient,
  refs: readonly (string | null | undefined)[],
  options?: { refetchType?: "inactive" },
) {
  for (const ref of new Set(refs)) {
    if (ref) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref), ...options });
  }
}
