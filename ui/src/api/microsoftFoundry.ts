import type { MicrosoftFoundryDiscoveredAgent } from "@paperclipai/shared";
import { api } from "./client";

export interface MicrosoftFoundryConnectionSummary {
  id: string;
  name: string;
  projectEndpoint: string;
  projectName: string;
  accountName: string;
  authMode: "entra_service_principal" | "api_key";
  portalUrl: string;
  status: string;
  enabled: boolean;
}

export interface DiscoverMicrosoftFoundryAgentsResponse {
  connection: MicrosoftFoundryConnectionSummary;
  agents: MicrosoftFoundryDiscoveredAgent[];
}

export const microsoftFoundryApi = {
  listConnections: (companyId: string) =>
    api.get<{ connections: MicrosoftFoundryConnectionSummary[] }>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections`,
    ),

  discoverAgents: (companyId: string, connectionId: string) =>
    api.get<DiscoverMicrosoftFoundryAgentsResponse>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections/${encodeURIComponent(connectionId)}/agents`,
    ),
};
