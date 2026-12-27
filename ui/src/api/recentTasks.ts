import type { ImportRecentTasks, RecentTaskList, RecentTaskRecord, RecordRecentTask } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/recent-tasks/me`;
const withMutationId = (path: string, clientMutationId?: string) =>
  clientMutationId ? `${path}?clientMutationId=${encodeURIComponent(clientMutationId)}` : path;

export const recentTasksApi = {
  list: (companyId: string, options?: { signal?: AbortSignal }) =>
    api.get<RecentTaskList>(base(companyId), options),
  record: (companyId: string, data: RecordRecentTask, options?: { clientMutationId?: string }) =>
    api.post<{ entry: RecentTaskRecord | null }>(withMutationId(base(companyId), options?.clientMutationId), data),
  importEntries: (companyId: string, data: ImportRecentTasks, options?: { clientMutationId?: string }) =>
    api.post<RecentTaskList>(withMutationId(`${base(companyId)}/import`, options?.clientMutationId), data),
  remove: (companyId: string, issueId: string, options?: { clientMutationId?: string }) =>
    api.delete<void>(withMutationId(`${base(companyId)}/${encodeURIComponent(issueId)}`, options?.clientMutationId)),
};
