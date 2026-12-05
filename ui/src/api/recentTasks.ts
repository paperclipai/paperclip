import type { ImportRecentTasks, RecentTaskList, RecentTaskRecord, RecordRecentTask } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/recent-tasks/me`;

export const recentTasksApi = {
  list: (companyId: string, options?: { signal?: AbortSignal }) =>
    api.get<RecentTaskList>(base(companyId), options),
  record: (companyId: string, data: RecordRecentTask) =>
    api.post<{ entry: RecentTaskRecord | null }>(base(companyId), data),
  importEntries: (companyId: string, data: ImportRecentTasks) =>
    api.post<RecentTaskList>(`${base(companyId)}/import`, data),
  remove: (companyId: string, issueId: string) =>
    api.delete<void>(`${base(companyId)}/${encodeURIComponent(issueId)}`),
};
