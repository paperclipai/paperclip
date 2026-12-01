import type {
  ListStandupsQuery,
  PostStandup,
  ScheduleStandups,
  StandupScheduleResult,
  StandupScheduleStatus,
  StandupUpdate,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

function standupsPath(companyId: string) {
  return `/companies/${encodeURIComponent(companyId)}/standups`;
}

export const standupsApi = {
  list: (companyId: string, query: ListStandupsQuery = {}, options?: RequestOptions) => {
    const params = new URLSearchParams();
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
    if (query.agentId) params.set("agentId", query.agentId);
    const search = params.toString();
    return api.get<StandupUpdate[]>(`${standupsPath(companyId)}${search ? `?${search}` : ""}`, options);
  },
  post: (companyId: string, payload: PostStandup) =>
    api.post<StandupUpdate>(standupsPath(companyId), payload),
  schedule: (companyId: string, options?: RequestOptions) =>
    api.get<StandupScheduleStatus>(`${standupsPath(companyId)}/schedule`, options),
  ensureSchedule: (companyId: string, payload: Partial<ScheduleStandups>) =>
    api.post<StandupScheduleResult>(`${standupsPath(companyId)}/schedule`, payload),
};
