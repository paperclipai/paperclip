import { queryOptions } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";

/** Company agent roster stays fresh for 60s; mutations and live events invalidate immediately. */
export const COMPANY_AGENTS_STALE_TIME_MS = 60_000;

/**
 * Shared company agent roster query used by Inbox and Agents so navigating
 * between those pages reuses the warm cache entry with a 60s staleTime and
 * AbortSignal forwarding while `LiveUpdatesProvider` invalidates
 * `queryKeys.agents.list(companyId)` on live agent events.
 */
export function companyAgentsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: ({ signal }) => agentsApi.list(companyId, { signal }),
    staleTime: COMPANY_AGENTS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export const companyAgentsListQueryOptions = companyAgentsQuery;
