import type { ProviderToolIconsResponse } from "@paperclipai/shared";
import { api } from "./client";

/**
 * Lightweight endpoint module for provider tool icons so chat/issue-detail
 * chunks do not pull in the full tools/app-definitions catalog.
 */
export const providerToolIconsApi = {
  list: (companyId: string) =>
    api.get<ProviderToolIconsResponse>(`/companies/${companyId}/tool-icons`),
};
