import type {
  ExternalInboxActionRequest,
  ExternalInboxActionResult,
  ExternalInboxSource,
  ExternalInboxSourceStatus,
} from "@paperclipai/shared";
import { api } from "./client";

export const externalInboxApi = {
  sources: (companyId: string) =>
    api.get<ExternalInboxSourceStatus[]>(`/companies/${companyId}/external-inbox/sources`),
  setSource: (companyId: string, data: { source: ExternalInboxSource; account: string; enabled: boolean; apiKey?: string }) =>
    api.put<ExternalInboxSourceStatus>(`/companies/${companyId}/external-inbox/sources`, data),
  sync: (companyId: string) =>
    api.post<{ synced: number; sources: ExternalInboxSourceStatus[] }>(`/companies/${companyId}/external-inbox/sync`, {}),
  act: (companyId: string, itemId: string, data: ExternalInboxActionRequest) =>
    api.post<ExternalInboxActionResult>(
      `/companies/${companyId}/external-inbox/items/${encodeURIComponent(itemId)}/actions`,
      data,
    ),
};
