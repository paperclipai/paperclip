import type { CreateIdea, Idea, IdeaGuidance, IdeaStatus } from "@paperclipai/shared";
import { api } from "./client";

export const ideasApi = {
  list: (companyId: string, status: IdeaStatus | "all" = "all") =>
    api.get<Idea[]>(`/companies/${companyId}/ideas?status=${status}`),
  create: (companyId: string, data: CreateIdea) =>
    api.post<Idea>(`/companies/${companyId}/ideas`, data),
  accept: (ideaId: string, issueId: string, comment?: string | null) =>
    api.patch<Idea>(`/ideas/${ideaId}`, { status: "accepted", issueId, comment: comment ?? null }),
  dismiss: (ideaId: string, comment?: string | null) =>
    api.patch<Idea>(`/ideas/${ideaId}`, { status: "dismissed", comment: comment ?? null }),
  reopen: (ideaId: string) => api.patch<Idea>(`/ideas/${ideaId}`, { status: "open" }),
  getGuidance: (companyId: string) => api.get<IdeaGuidance>(`/companies/${companyId}/ideas/guidance`),
  setGuidance: (companyId: string, prompt: string) =>
    api.put<IdeaGuidance>(`/companies/${companyId}/ideas/guidance`, { prompt }),
};
