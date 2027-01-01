import type { DiscordToolCapabilities } from "@paperclipai/shared";
import { api } from "./client";

const root = (companyId: string, endpointId: string) =>
  `/companies/${companyId}/discord/endpoints/${endpointId}`;

export const discordToolsApi = {
  capabilities: (companyId: string, endpointId: string) =>
    api.get<DiscordToolCapabilities>(
      `${root(companyId, endpointId)}/capabilities`,
    ),
};
