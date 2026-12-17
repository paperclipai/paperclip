import { queryOptions } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";

/** Company agent roster stays fresh for 60s; mutations and live events invalidate immediately. */
export const COMPANY_AGENTS_STALE_TIME_MS = 60_000;

/**
 * Shared company agent roster query. Consumers across Inbox, Agents, and
 * pickers share one cache entry and avoid redundant `GET /agents` refetches on
 * route switches or window focus while `LiveUpdatesProvider` invalidates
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
