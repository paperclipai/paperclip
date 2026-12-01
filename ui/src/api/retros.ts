import type { RetroDecision, RetroDetail, RetroIndex } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/retros`;

export const retroKeys = {
  company: (id: string) => ["retros", id] as const,
  index: (id: string) => [...retroKeys.company(id), "index"] as const,
  pending: (id: string) => [...retroKeys.company(id), "pending"] as const,
  detail: (id: string, retroId: string | undefined) => [...retroKeys.company(id), "detail", retroId] as const,
};

export const retrosApi = {
  list: (companyId: string) => api.get<RetroIndex>(base(companyId)),
  pending: (companyId: string) => api.get<{ pending: number }>(`${base(companyId)}/pending`),
  detail: (companyId: string, id: string) => api.get<RetroDetail>(`${base(companyId)}/${id}`),
  generate: (companyId: string) => api.post<{ id: string }>(base(companyId), {}),
  savePrompt: (companyId: string, prompt: string) => api.put<void>(`${base(companyId)}/prompt`, { prompt }),
  decide: (companyId: string, id: string, suggestionId: string, decision: RetroDecision) =>
    api.patch<void>(`${base(companyId)}/${id}/suggestions/${suggestionId}`, { decision }),
  apply: (companyId: string, id: string) => api.post<RetroDetail>(`${base(companyId)}/${id}/apply`, {}),
  remove: (companyId: string, id: string) => api.delete<void>(`${base(companyId)}/${id}`),
};
