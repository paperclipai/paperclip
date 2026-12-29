import { queryOptions } from "@tanstack/react-query";
import { agentChatsApi } from "@/api/agentChats";
import { queryKeys } from "@/lib/queryKeys";

export const AGENT_CHATS_STALE_TIME_MS = 30_000;

export function agentChatsListQuery(companyId: string, userId: string | null) {
  return queryOptions({
    queryKey: queryKeys.agentChats.list(companyId, userId),
    queryFn: ({ signal }) => agentChatsApi.list(companyId, { signal }),
    staleTime: AGENT_CHATS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
