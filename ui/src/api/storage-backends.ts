import type {
  CompanyStorageBackendProbeResult,
  CompanyStorageBackendStatusResponse,
  ProbeCompanyStorageBackendInput,
  UpsertCompanyStorageBackendInput,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const storageBackendsApi = {
  getStatus: (companyId: string, options?: RequestOptions) =>
    api.get<CompanyStorageBackendStatusResponse>(
      `/companies/${encodeURIComponent(companyId)}/storage-backend`,
      { timeoutMs: 15_000, ...options },
    ),
  upsert: (
    companyId: string,
    input: UpsertCompanyStorageBackendInput,
    options?: RequestOptions,
  ) =>
    api.put<CompanyStorageBackendStatusResponse>(
      `/companies/${encodeURIComponent(companyId)}/storage-backend`,
      input,
      { timeoutMs: 25_000, ...options },
    ),
  probe: (
    companyId: string,
    input: ProbeCompanyStorageBackendInput = {},
    options?: RequestOptions,
  ) =>
    api.post<CompanyStorageBackendProbeResult>(
      `/companies/${encodeURIComponent(companyId)}/storage-backend/probe`,
      input,
      { timeoutMs: 25_000, ...options },
    ),
  remove: (companyId: string, options?: RequestOptions) =>
    api.delete<{ deleted: boolean }>(
      `/companies/${encodeURIComponent(companyId)}/storage-backend`,
      options,
    ),
};
