import { queryOptions } from "@tanstack/react-query";
import { agentChatsApi } from "@/api/agentChats";
import { queryKeys } from "@/lib/queryKeys";

/** Agent chat list stays fresh for 30s; live events and local mutations invalidate immediately. */
export const AGENT_CHATS_STALE_TIME_MS = 30_000;

/**
 * Canonical `queryOptions` factory for `queryKeys.agentChats.list` shared across
 * chat navigation (`useAgentChatNavigation`) and `ProjectChatView` so fetch and
 * refresh rules stay identical across co-mounted observers.
 */
export function agentChatsListQuery(companyId: string, userId: string | null) {
  return queryOptions({
    queryKey: queryKeys.agentChats.list(companyId, userId),
    queryFn: ({ signal }) => agentChatsApi.list(companyId, { signal }),
    staleTime: AGENT_CHATS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
