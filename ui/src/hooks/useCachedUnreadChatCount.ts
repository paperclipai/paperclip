import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, Issue } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { agentChatsApi } from "@/api/agentChats";
import { accountSessionQueryOptions } from "@/api/companies-query";
import { countVisibleUnreadChats } from "@/hooks/useAgentChatNavigation";
import { hasUnverifiedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";

const countUnreadChats = (chats: readonly Issue[]) => {
  let count = 0;
  for (const chat of chats) {
    if (chat.isUnreadForMe) count += 1;
  }
  return count;
};

export function useCachedUnreadChatCount(companyId: string | null) {
  const queryClient = useQueryClient();
  const session = useQuery({
    ...accountSessionQueryOptions,
    enabled: false,
  });
  const invalidated =
    session.isFetching !== undefined &&
    Boolean(queryClient.getQueryState(queryKeys.auth.session)?.isInvalidated);
  const sessionCurrent = session.isSuccess && !invalidated && !hasUnverifiedSession(queryClient);
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const agents = useQuery<Agent[]>({
    queryKey: queryKeys.agents.list(companyId!),
    queryFn: ({ signal }) => agentsApi.list(companyId!, { signal }),
    enabled: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const chats = useQuery<Issue[]>({
    queryKey: queryKeys.agentChats.list(companyId, userId),
    queryFn: ({ signal }) => agentChatsApi.list(companyId!, { signal }),
    enabled: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return useMemo(() => {
    if (!companyId || !sessionCurrent || !chats.data) return 0;
    if (agents.data !== undefined) {
      return countVisibleUnreadChats(chats.data, agents.data);
    }
    return countUnreadChats(chats.data);
  }, [agents.data, chats.data, companyId, sessionCurrent]);
}
