import { queryOptions } from "@tanstack/react-query";
import { directChatsApi } from "@/api/directChats";
import { queryKeys } from "@/lib/queryKeys";

export const DIRECT_CHAT_LIST_STALE_TIME_MS = 30_000;

/** The viewer's conversations with people. One definition for every reader: the Chat list and the Inbox. */
export function directChatListQueryOptions(
  companyId: string | null | undefined,
  options?: { enabled?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.directChats.list(companyId ?? ""),
    queryFn: () => {
      if (!companyId) throw new Error("companyId is required to load conversations with people");
      return directChatsApi.list(companyId);
    },
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: DIRECT_CHAT_LIST_STALE_TIME_MS,
  });
}

/**
 * How many of the viewer's conversations hold something unread. One
 * definition for the Chat badge in the navigation and for the Chat list,
 * which shows a failure of this read.
 */
export function directChatUnreadCountQueryOptions(
  companyId: string | null | undefined,
  options?: { enabled?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.directChats.unreadCount(companyId ?? ""),
    queryFn: () => {
      if (!companyId) throw new Error("companyId is required to count unread conversations");
      return directChatsApi.unreadCount(companyId);
    },
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: DIRECT_CHAT_LIST_STALE_TIME_MS,
  });
}
