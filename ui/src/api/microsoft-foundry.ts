import type {
  MicrosoftFoundryConnectionSummary,
  MicrosoftFoundryDiscoveredAgent,
  MicrosoftFoundryDiscoveredModel,
  MicrosoftFoundryPreflightRequest,
  MicrosoftFoundryPreflightResult,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export interface MicrosoftFoundryConnectionsResponse {
  connections: Array<MicrosoftFoundryConnectionSummary & { enabled?: boolean }>;
}

export interface MicrosoftFoundryModelsResponse {
  connectionId: string;
  projectEndpoint: string;
  openAiBaseUrl: string;
  models: MicrosoftFoundryDiscoveredModel[];
}

export interface MicrosoftFoundryAgentsResponse {
  connection?: {
    id: string;
    name: string;
    projectEndpoint: string;
    projectName: string;
    accountName: string;
    authMode: "entra_service_principal" | "api_key";
    portalUrl: string;
    status: string;
    enabled: boolean;
  };
  connectionId: string;
  projectEndpoint: string;
  portalUrl: string;
  agents: MicrosoftFoundryDiscoveredAgent[];
}

export const microsoftFoundryApi = {
  listConnections: (companyId: string, options?: RequestOptions) =>
    api.get<MicrosoftFoundryConnectionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections`,
      { timeoutMs: 15_000, ...options },
    ),
  preflight: (
    companyId: string,
    input: MicrosoftFoundryPreflightRequest,
    options?: RequestOptions,
  ) =>
    api.post<MicrosoftFoundryPreflightResult>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections/preflight`,
      input,
      { timeoutMs: 25_000, ...options },
    ),
  listModels: (
    companyId: string,
    connectionId: string,
    options?: RequestOptions,
  ) =>
    api.get<MicrosoftFoundryModelsResponse>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections/${encodeURIComponent(connectionId)}/models`,
      { timeoutMs: 20_000, ...options },
    ),
  listAgents: (
    companyId: string,
    connectionId: string,
    options?: RequestOptions,
  ) =>
    api.get<MicrosoftFoundryAgentsResponse>(
      `/companies/${encodeURIComponent(companyId)}/microsoft-foundry/connections/${encodeURIComponent(connectionId)}/agents`,
      { timeoutMs: 20_000, ...options },
    ),
};
