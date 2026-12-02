import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatRailPreferences } from "@paperclipai/shared";
import { api } from "@/api/client";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { queryKeys } from "@/lib/queryKeys";

export function useChatRailPins(companyId: string, userId: string | null) {
  const path = `/companies/${companyId}/chat-rail`;
  const queryKey = queryKeys.chatRail(companyId, userId);
  const client = useQueryClient();
  const preferences = useQuery({
    queryKey,
    queryFn: () => api.get<ChatRailPreferences>(path),
  });
  const pin = useAccountBoundMutation({
    mutationFn: (change: { issueId: string; pinned: boolean }) => api.put<ChatRailPreferences>(path, change),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, data);
    },
    onSettled: () => { void client.invalidateQueries({ queryKey }); },
  });
  return { preferences, pin };
}
