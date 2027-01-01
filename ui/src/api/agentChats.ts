import type { Issue } from "@paperclipai/shared";
import { api } from "./client";

export interface AgentChatPickerItem {
  id: string;
  title: string;
  scope: string;
  identifier: string | null;
  updatedAt: string | Date;
}

export interface AgentChatPickerResponse {
  items: AgentChatPickerItem[];
  hasMore: boolean;
}

export const agentChatsApi = {
  startOnboarding: (companyId: string, agentRef: string) => api.post<Issue>(
    `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}/onboarding`, {},
  ),
  greet: (companyId: string, agentRef: string) => api.post<{ started: boolean; runId: string | null }>(
    `/companies/${companyId}/chats/${encodeURIComponent(agentRef)}/onboarding/greeting`, {},
  ),
  list: (companyId: string, options?: { signal?: AbortSignal }) =>
    api.get<Issue[]>(`/companies/${companyId}/chats`, options),
  listPicker: (
    companyId: string,
    params?: { q?: string; limit?: number; offset?: number },
    options?: { signal?: AbortSignal },
  ) => {
    const search = new URLSearchParams({ view: "picker" });
    if (params?.q) search.set("q", params.q);
    if (params?.limit != null) search.set("limit", String(params.limit));
    if (params?.offset != null && params.offset > 0) search.set("offset", String(params.offset));
    return api.get<AgentChatPickerResponse>(
      `/companies/${companyId}/chats?${search.toString()}`,
      options,
    );
  },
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
