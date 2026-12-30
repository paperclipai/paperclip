import type { ToolConnectionCredentialSource } from "@paperclipai/shared";
import { Navigate, useLocation } from "@/lib/router";
import { useChatConnectorsEnabled } from "@/hooks/useChatConnectorsEnabled";
import { canEnterAppsConnect } from "./app-connect-policy";
import { AppsConnect } from "./AppsConnect";

export function AppsConnectEntryRoute({
  credentialSource = "paperclip_vault",
}: {
  credentialSource?: ToolConnectionCredentialSource;
} = {}) {
  const location = useLocation();
  const searchParams = new URLSearchParams(location.search);
  const { enabled: chatConnectorsEnabled, microsoftTeamsBotEnabled, telegramBotEnabled } = useChatConnectorsEnabled();
  return canEnterAppsConnect(searchParams, { chatConnectorsEnabled, microsoftTeamsBotEnabled, telegramBotEnabled })
    ? <AppsConnect credentialSource={credentialSource} />
    : <Navigate to="/apps" replace />;
}
