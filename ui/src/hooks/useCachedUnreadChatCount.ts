import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { authApi } from "@/api/auth";
import { queryKeys } from "@/lib/queryKeys";

const countUnreadChats = (chats: Issue[]) => chats.filter(chat => chat.isUnreadForMe).length;

export function useCachedUnreadChatCount(companyId: string | null) {
  const session = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: false,
  });
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const chats = useQuery({
    queryKey: queryKeys.agentChats.list(companyId, userId),
    queryFn: () => agentChatsApi.list(companyId!),
    enabled: false,
    select: countUnreadChats,
  });
  return companyId && session.isSuccess ? chats.data ?? 0 : 0;
}
