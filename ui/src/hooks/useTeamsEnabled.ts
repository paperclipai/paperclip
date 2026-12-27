import { useContext } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { isTeamsDevUiEnabled } from "@/components/teams/featureFlag";

/** Keeps `useQuery` mountable without a provider; never fetches (query disabled). */
let detachedClient: QueryClient | null = null;
function getDetachedClient(): QueryClient {
  detachedClient ??= new QueryClient();
  return detachedClient;
}

/**
 * Teams experimental flag (`enableTeams`) plus explicit local devserver opt-in.
 *
 * Reads the shared experimental-settings query so it adds no extra network
 * request beyond what the shell already loads. `enabled` stays false while
 * loading (no flash of gated UI); `loaded` lets route gates wait before
 * redirecting. Without a QueryClientProvider it resolves to the flag-off
 * default (unless local devserver opt-in is set), keeping shared nav and
 * dialog components mountable in isolated tests and stories.
 */
export interface TeamsFlag {
  enabled: boolean;
  loaded: boolean;
  error: unknown;
  retry: () => void;
}

const noop = () => {};

export function useTeamsEnabled(): TeamsFlag {
  const devEnabled = isTeamsDevUiEnabled();
  const contextClient = useContext(QueryClientContext);
  const { data, error, refetch } = useQuery(
    {
      ...experimentalSettingsQueryOptions,
      enabled: contextClient != null && !devEnabled,
    },
    contextClient ?? getDetachedClient(),
  );
  if (devEnabled) {
    return { enabled: true, loaded: true, error: null, retry: noop };
  }
  if (!contextClient) {
    return { enabled: false, loaded: true, error: null, retry: noop };
  }
  return {
    enabled: data?.enableTeams === true,
    loaded: data !== undefined,
    error: data === undefined ? error ?? null : null,
    retry: () => void refetch(),
  };
}
