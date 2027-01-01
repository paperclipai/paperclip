import { useQuery } from "@tanstack/react-query";
import { useChatSharingEnabled } from "@/hooks/useChatSharingEnabled";
import { directChatUnreadCountQueryOptions } from "@/lib/directChatsQuery";

/**
 * The number of the viewer's conversations with people that hold something
 * unread: a message or a share. Zero while Chat sharing is off. The server
 * counts over every conversation, so the number does not depend on how many
 * of them the Chat list has loaded.
 *
 * A failed read shows no badge here, like the other counts in the
 * navigation. The People list in Chat reads the same query and shows the
 * failure with a retry.
 */
export function useUnreadDirectChatCount(companyId: string | null | undefined): number {
  const sharing = useChatSharingEnabled();
  const { data } = useQuery(directChatUnreadCountQueryOptions(companyId, { enabled: sharing }));
  return sharing ? (data?.count ?? 0) : 0;
}
