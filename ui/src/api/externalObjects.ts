import type { ExternalObjectMentionGroup, ExternalObjectSummary } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const externalObjectsApi = {
  listForIssue: (issueId: string, options?: RequestOptions) =>
    api.get<ExternalObjectMentionGroup[]>(`/issues/${issueId}/external-objects`, options),
  getIssueSummary: (issueId: string, options?: RequestOptions) =>
    api.get<ExternalObjectSummary>(`/issues/${issueId}/external-object-summary`, options),
  getIssueSummaries: (companyId: string, issueIds: string[]) =>
    api.post<{ summaries: Record<string, ExternalObjectSummary> }>(
      `/companies/${companyId}/issues/external-object-summaries`,
      { issueIds },
    ),
  refreshIssueObjects: (issueId: string, data?: { objectIds?: string[] }) =>
    api.post<{ refreshed: unknown[] }>(`/issues/${issueId}/external-objects/refresh`, data ?? {}),
  getProjectSummary: (projectId: string, options?: RequestOptions) =>
    api.get<ExternalObjectSummary>(`/projects/${projectId}/external-object-summary`, options),
};
