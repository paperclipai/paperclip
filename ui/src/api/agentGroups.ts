import type { AgentGroup, CreateAgentGroup, UpdateAgentGroup } from "@paperclipai/shared";
import { api } from "./client";

export const agentGroupsApi = {
  list: (companyId: string) => api.get<AgentGroup[]>(`/companies/${companyId}/agent-groups`),
  get: (groupId: string) => api.get<AgentGroup>(`/agent-groups/${groupId}`),
  create: (companyId: string, data: CreateAgentGroup) =>
    api.post<AgentGroup>(`/companies/${companyId}/agent-groups`, data),
  update: (groupId: string, data: UpdateAgentGroup) => api.patch<AgentGroup>(`/agent-groups/${groupId}`, data),
  replaceMembers: (groupId: string, agentIds: string[]) =>
    api.put<AgentGroup>(`/agent-groups/${groupId}/members`, { agentIds }),
  assignConnection: (groupId: string, connectionId: string) =>
    api.put<AgentGroup>(`/agent-groups/${groupId}/connections/${connectionId}`, {}),
  unassignConnection: (groupId: string, connectionId: string) =>
    api.delete<AgentGroup>(`/agent-groups/${groupId}/connections/${connectionId}`),
  remove: (groupId: string) => api.delete<{ id: string }>(`/agent-groups/${groupId}`),
};

export async function assignConnectionToGroups(connectionId: string, groupIds: Iterable<string>) {
  for (const groupId of groupIds) await agentGroupsApi.assignConnection(groupId, connectionId);
}
