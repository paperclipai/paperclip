import type {
  AgentSetupDiscordBotResult,
  AgentSetupGitHubAppResult,
  AgentSetupOAuthClientResult,
  AgentSetupProgress,
  AgentSetupProgressHandoff,
  CreateAgentSetupProgress,
} from "@paperclipai/shared";
import { api } from "./client";

/** Checklists a person's own agent fills in while it sets something up (see AgentSetupProgressPanel). */
export const agentSetupProgressApi = {
  create: (companyId: string, input: CreateAgentSetupProgress) =>
    api.post<AgentSetupProgressHandoff>(`/companies/${companyId}/agent-setup-progress`, input),
  get: (id: string) => api.get<AgentSetupProgress>(`/agent-setup-progress/${id}`),
  getOAuthClient: (id: string) => api.get<AgentSetupOAuthClientResult>(`/agent-setup-progress/${id}/oauth-client`),
  getGitHubApp: (id: string) => api.get<AgentSetupGitHubAppResult>(`/agent-setup-progress/${id}/github-app`),
  getDiscordBot: (id: string) => api.get<AgentSetupDiscordBotResult>(`/agent-setup-progress/${id}/discord-bot`),
  consumeDiscordBot: (id: string) => api.delete<{ ok: boolean }>(`/agent-setup-progress/${id}/discord-bot`),
};
