import { useQuery } from "@tanstack/react-query";
import { useChatSharingEnabled } from "@/hooks/useChatSharingEnabled";
import { directChatListQueryOptions } from "@/lib/directChatsQuery";

/**
 * The number of the viewer's conversations with people that hold something
 * unread: a message or a share. Zero while Chat sharing is off. It reads the
 * list the Chat page and the Inbox already load, so it adds no request there.
 */
export function useUnreadDirectChatCount(companyId: string | null | undefined): number {
  const sharing = useChatSharingEnabled();
  const { data } = useQuery(directChatListQueryOptions(companyId, { enabled: sharing }));
  if (!sharing || !data) return 0;
  return data.reduce((count, chat) => count + (chat.unreadCount > 0 ? 1 : 0), 0);
}
