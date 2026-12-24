import { useQuery } from "@tanstack/react-query";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { chatProviderVisible, useChatConnectorsEnabled } from "@/hooks/useChatConnectorsEnabled";

export function useIssueChatBinding(companyId: string, issueId: string, skipExternalBinding = false) {
  const { enabled, microsoftTeamsBotEnabled } = useChatConnectorsEnabled();
  const queryEnabled = !skipExternalBinding && Boolean(companyId && issueId) && !issueId.startsWith("chat:");
  const query = useQuery({
    queryKey: ["issue-chat-binding", companyId, issueId],
    queryFn: () => chatEndpointsApi.getIssueBinding(issueId),
    enabled: queryEnabled,
  });
  return {
    binding:
      queryEnabled && chatProviderVisible(query.data?.provider, enabled, microsoftTeamsBotEnabled)
        ? (query.data ?? null)
        : null,
    isLoading: queryEnabled && query.isLoading,
  };
}
