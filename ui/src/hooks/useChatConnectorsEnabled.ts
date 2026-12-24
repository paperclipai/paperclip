import { useQueryView } from "@/components/QueryView";
import { useContext } from "react";
import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;

/** Default-off visibility gate for experimental chat connectors; does not pause existing provider delivery. */
export function useChatConnectorsEnabled(): {
  enabled: boolean;
  microsoftTeamsBotEnabled: boolean;
  loaded: boolean;
} {
  const contextClient = useContext(QueryClientContext);
  const query = useQuery(
    {
      queryKey: queryKeys.instance.experimentalSettings,
      queryFn: () => instanceSettingsApi.getExperimental(),
      enabled: contextClient != null,
    },
    contextClient ?? (detachedClient ??= new QueryClient()),
  );
  const { data, isFetched } = query;
  const view = useQueryView(query);
  if (!contextClient)
    return { enabled: false, microsoftTeamsBotEnabled: false, loaded: true };
  // Derive the gate from data, not `isError`: cached settings stay visible while a
  // refetch is failing; only a no-data failure reports `loaded` without the flag.
  return {
    enabled: view.kind !== "error" && data?.enableChatConnectors === true,
    microsoftTeamsBotEnabled: view.kind !== "error" && data?.enableMicrosoftTeamsBot === true,
    loaded: isFetched,
  };
}

/** Provider visibility only; never changes an existing connection's permissions. */
export function chatProviderVisible(
  provider: string | null | undefined,
  chatEnabled: boolean,
  microsoftTeamsBotEnabled = false,
) {
  if (
    provider === "agentmail" ||
    provider === "github" ||
    provider === "github-code-review-bot" ||
    provider === "speko"
  ) {
    return true;
  }
  if (provider === "microsoft-teams" || provider === "microsoft-teams-bot") {
    return microsoftTeamsBotEnabled;
  }
  return chatEnabled;
}
