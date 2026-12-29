import { useQuery } from "@tanstack/react-query";
import { directChatsApi } from "@/api/directChats";
import { useChatSharingEnabled } from "@/hooks/useChatSharingEnabled";
import { queryKeys } from "@/lib/queryKeys";

/**
 * The number of the viewer's conversations with people that hold something
 * unread: a message or a share. Zero while Chat sharing is off. The server
 * counts over every conversation, so the number does not depend on how many
 * of them the Chat list has loaded.
 *
 * Like the other counts in the navigation, a failed read shows no badge; the
 * Chat page reports a failure to load conversations where they are listed.
 */
export function useUnreadDirectChatCount(companyId: string | null | undefined): number {
  const sharing = useChatSharingEnabled();
  const { data } = useQuery({
    queryKey: queryKeys.directChats.unreadCount(companyId ?? ""),
    queryFn: () => directChatsApi.unreadCount(companyId!),
    enabled: sharing && !!companyId,
    staleTime: 30_000,
  });
  return sharing ? (data?.count ?? 0) : 0;
}
