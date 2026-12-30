import type {
  AwsAgentCoreAuthMode,
  AwsAgentCoreConnectionSummary,
  AwsAgentCoreDiscoveredModel,
  AwsAgentCoreDiscoveredRuntime,
  AwsAgentCorePreflightRequest,
  AwsAgentCorePreflightResult,
  AwsAgentCoreRoleSetupRequest,
  AwsAgentCoreRoleSetupResult,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export interface AwsAgentCoreConnectionsResponse {
  connections: Array<AwsAgentCoreConnectionSummary & { enabled?: boolean }>;
}

export interface AwsAgentCoreModelsResponse {
  connectionId: string;
  region: string;
  openAiBaseUrl: string;
  models: AwsAgentCoreDiscoveredModel[];
}

export interface AwsAgentCoreRuntimesResponse {
  connection?: {
    id: string;
    name: string;
    region: string;
    accountId?: string;
    authMode: AwsAgentCoreAuthMode;
    consoleUrl: string;
    status: string;
    enabled: boolean;
  };
  connectionId: string;
  region: string;
  consoleUrl: string;
  runtimes: AwsAgentCoreDiscoveredRuntime[];
}

export const awsAgentCoreApi = {
  listConnections: (companyId: string, options?: RequestOptions) =>
    api.get<AwsAgentCoreConnectionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/aws-agentcore/connections`,
      { timeoutMs: 15_000, ...options },
    ),
  getRoleSetup: (
    companyId: string,
    input: AwsAgentCoreRoleSetupRequest,
    options?: RequestOptions,
  ) =>
    api.post<AwsAgentCoreRoleSetupResult>(
      `/companies/${encodeURIComponent(companyId)}/aws-agentcore/connections/role-setup`,
      input,
      { timeoutMs: 15_000, ...options },
    ),
  preflight: (
    companyId: string,
    input: AwsAgentCorePreflightRequest,
    options?: RequestOptions,
  ) =>
    api.post<AwsAgentCorePreflightResult>(
      `/companies/${encodeURIComponent(companyId)}/aws-agentcore/connections/preflight`,
      input,
      { timeoutMs: 25_000, ...options },
    ),
  listModels: (
    companyId: string,
    connectionId: string,
    options?: RequestOptions,
  ) =>
    api.get<AwsAgentCoreModelsResponse>(
      `/companies/${encodeURIComponent(companyId)}/aws-agentcore/connections/${encodeURIComponent(connectionId)}/models`,
      { timeoutMs: 20_000, ...options },
    ),
  listRuntimes: (
    companyId: string,
    connectionId: string,
    options?: RequestOptions,
  ) =>
    api.get<AwsAgentCoreRuntimesResponse>(
      `/companies/${encodeURIComponent(companyId)}/aws-agentcore/connections/${encodeURIComponent(connectionId)}/runtimes`,
      { timeoutMs: 20_000, ...options },
    ),
};
