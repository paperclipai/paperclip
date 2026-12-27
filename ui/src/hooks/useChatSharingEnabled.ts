import { useContext } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";

/** Keeps `useQuery` mountable without a provider; never fetches (query disabled). */
let detachedClient: QueryClient | null = null;
function getDetachedClient(): QueryClient {
  detachedClient ??= new QueryClient();
  return detachedClient;
}

/**
 * Chat sharing experimental flag (`enableChatSharing`).
 *
 * Reads the shared experimental-settings query, so it adds no network request
 * beyond what the shell already loads. Stays false while loading and without a
 * QueryClientProvider, so thread components stay mountable in isolated tests.
 */
export function useChatSharingEnabled(): boolean {
  const contextClient = useContext(QueryClientContext);
  const { data } = useQuery(
    { ...experimentalSettingsQueryOptions, enabled: contextClient != null },
    contextClient ?? getDetachedClient(),
  );
  return contextClient != null && data?.enableChatSharing === true;
}
