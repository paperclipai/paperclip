import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const OVERVIEW_RECENT_TASKS_LIMIT = 5;
const OVERVIEW_QUERY_STALE_TIME_MS = 30_000;

export function selectAgentOverviewRecentIssues<T>(issues: readonly T[] | undefined): T[] {
  // The server ranks participant issues by canonical activity (latest of
  // updatedAt, comment time, and activity time) when queried with
  // sortField: "updated", sortDir: "desc". Preserve that order for display so
  // selection and rendering follow the same clock.
  return issues ? issues.slice(0, OVERVIEW_RECENT_TASKS_LIMIT) : [];
}

export function agentOverviewRecentIssuesQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  enabled: boolean;
  listIssues?: typeof issuesApi.list;
}) {
  const listIssues = input.listIssues ?? issuesApi.list;
  return {
    queryKey: [
      ...queryKeys.issues.list(input.companyId ?? "__none__"),
      "participant-agent",
      input.agentId ?? "__none__",
      "recent",
      OVERVIEW_RECENT_TASKS_LIMIT,
    ] as const,
    queryFn: () =>
      listIssues(input.companyId!, {
        participantAgentId: input.agentId!,
        sortField: "updated",
        sortDir: "desc",
        limit: OVERVIEW_RECENT_TASKS_LIMIT,
      }),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailHeartbeatsQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  needsRunData: boolean;
  enabled: boolean;
  listHeartbeats?: typeof heartbeatsApi.list;
}) {
  const listHeartbeats = input.listHeartbeats ?? heartbeatsApi.list;
  const summaryOnly = !input.needsRunData;
  const baseKey = queryKeys.heartbeats(input.companyId ?? "__none__", input.agentId ?? undefined);
  return {
    queryKey: summaryOnly ? ([...baseKey, "summary"] as const) : baseKey,
    queryFn: () =>
      listHeartbeats(
        input.companyId!,
        input.agentId ?? undefined,
        HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
        summaryOnly ? { summary: true } : {},
      ),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    ...(summaryOnly
      ? {
          staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
          refetchOnWindowFocus: false as const,
        }
      : {}),
  };
}
