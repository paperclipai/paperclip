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
  /** Texts (SMS): rows with whether a webhook token is set. */
  smsSources: (companyId: string) =>
    api.get<ExternalInboxSourceStatus[]>(`/companies/${companyId}/external-inbox/sms`),
  /** Turns Texts on or off. webhookUrl is returned once, when a token is made. */
  setSms: (companyId: string, data: { account: string; enabled: boolean; regenerate?: boolean }) =>
    api.put<{ source: ExternalInboxSourceStatus; webhookUrl: string | null }>(`/companies/${companyId}/external-inbox/sms`, data),
  act: (companyId: string, itemId: string, data: ExternalInboxActionRequest) =>
    api.post<ExternalInboxActionResult>(
      `/companies/${companyId}/external-inbox/items/${encodeURIComponent(itemId)}/actions`,
      data,
    ),
};
