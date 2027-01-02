import { isChatProviderEnabled } from "@paperclipai/shared";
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
  telegramBotEnabled: boolean;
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
  if (!contextClient) {
    return {
      enabled: false,
      microsoftTeamsBotEnabled: false,
      telegramBotEnabled: false,
      loaded: true,
    };
  }
  return {
    enabled: view.kind !== "error" && data?.enableChatConnectors === true,
    microsoftTeamsBotEnabled: view.kind !== "error" && data?.enableMicrosoftTeamsBot === true,
    telegramBotEnabled: view.kind !== "error" && data?.enableTelegramBot === true,
    loaded: isFetched,
  };
}

/** Provider visibility only; never changes an existing connection's permissions. */
export function chatProviderVisible(
  provider: string | null | undefined,
  chatEnabled: boolean,
  microsoftTeamsBotEnabled = false,
  telegramBotEnabled?: boolean,
) {
  return isChatProviderEnabled(provider, {
    enableChatConnectors: chatEnabled,
    enableMicrosoftTeamsBot: microsoftTeamsBotEnabled,
    ...(telegramBotEnabled !== undefined ? { enableTelegramBot: telegramBotEnabled } : {}),
  });
}
