import type { Issue } from "@paperclipai/shared";
import { api } from "./client";
export const agentChatsApi = {
  startOnboarding: (companyId: string, agentRef: string) => api.post<Issue>(
    `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}/onboarding`, {},
  ),
  greet: (companyId: string, agentRef: string) => api.post<{ started: boolean; runId: string | null }>(
    `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}/onboarding/greeting`, {},
  ),
  list: (companyId: string, includeThreads = false) =>
    api.get<Issue[]>(`/companies/${companyId}/chats${includeThreads ? "?includeThreads=true" : ""}`),
  startThread: (companyId: string, agentId: string, requestId: string, title: string) =>
    api.post<Issue>(`/companies/${companyId}/chats/${encodeURIComponent(agentId)}/threads`, { requestId, title }),
  get: (companyId: string, agentRef: string) =>
    api.get<Issue | null>(
      `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}`,
    ),
  ensure: (companyId: string, agentRef: string) =>
    api.post<Issue>(
      `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}`,
      {},
    ),
};
