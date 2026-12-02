import type { WikiPage, WikiPageSummary, WikiSection } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/wiki`;
const page = (companyId: string, reference: string) => `${base(companyId)}/${encodeURIComponent(reference)}`;

export const wikiApi = {
  list: (id: string) => api.get<WikiPageSummary[]>(base(id)),
  get: (id: string, reference: string) => api.get<WikiPage>(page(id, reference)),
  create: (id: string, input: {
    title: string; section: WikiSection; parentPageId: string | null; keeperAgentId: string | null;
  }) => api.post<WikiPage>(base(id), input),
  edit: (id: string, reference: string, input: { title: string; body: string; baseRevisionId: string }) =>
    api.patch<WikiPage>(page(id, reference), input),
  move: (id: string, reference: string, input: { parentPageId: string | null; sortOrder: number }) =>
    api.patch<WikiPage>(`${page(id, reference)}/move`, input),
  keeper: (id: string, reference: string, keeperAgentId: string | null) =>
    api.patch<WikiPage>(`${page(id, reference)}/keeper`, { keeperAgentId }),
  archive: (id: string, reference: string) => api.delete<void>(page(id, reference)),
};
