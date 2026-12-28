import type {
  ActivityEvent,
  Routine,
  RoutineAccessMember,
  RoutineAccessMemberSubjectType,
  RoutineAutocompleteItem,
  RoutineDetail,
  RoutineListItem,
  RoutineRevision,
  RoutineRevisionDiffResponse,
  RoutineRun,
  RoutineRunSummary,
  RoutineTrigger,
  RoutineTriggerSecretMaterial,
} from "@paperclipai/shared";
import { activityApi } from "./activity";
import { api, type RequestOptions } from "./client";

export interface RoutineTriggerResponse {
  trigger: RoutineTrigger;
  secretMaterial: RoutineTriggerSecretMaterial | null;
}

export interface RotateRoutineTriggerResponse {
  trigger: RoutineTrigger;
  secretMaterial: RoutineTriggerSecretMaterial;
}

export interface RotateRoutineTriggerPublicIdResponse {
  trigger: RoutineTrigger;
  /** The new URL is revealed exactly once, here. */
  secretMaterial: { webhookUrl: string };
}

export interface RestoreRoutineRevisionSecretMaterial extends RoutineTriggerSecretMaterial {
  triggerId: string;
}

export interface RestoreRoutineRevisionResponse {
  routine: Routine;
  revision: RoutineRevision;
  restoredFromRevisionId: string;
  restoredFromRevisionNumber: number;
  secretMaterials: RestoreRoutineRevisionSecretMaterial[];
}

export const routinesApi = {
  list: (companyId: string, filters?: { projectId?: string | null; view?: "list"; q?: string }) => {
    const params = new URLSearchParams();
    if (filters?.projectId) params.set("projectId", filters.projectId);
    if (filters?.view) params.set("view", filters.view);
    if (filters?.q) params.set("q", filters.q);
    const query = params.toString();
    return api.get<RoutineListItem[]>(`/companies/${companyId}/routines${query ? `?${query}` : ""}`);
  },
  listAutocomplete: (companyId: string) =>
    api.get<RoutineAutocompleteItem[]>(`/companies/${companyId}/routines?view=autocomplete`),
  create: (companyId: string, data: Record<string, unknown>) =>
    api.post<Routine>(`/companies/${companyId}/routines`, data),
  get: (id: string, options?: RequestOptions) =>
    options
      ? api.get<RoutineDetail>(`/routines/${id}`, options)
      : api.get<RoutineDetail>(`/routines/${id}`),
  update: (id: string, data: Record<string, unknown>) => api.patch<Routine>(`/routines/${id}`, data),
  listAccessMembers: (id: string, options?: RequestOptions) =>
    options
      ? api.get<RoutineAccessMember[]>(`/routines/${id}/access-members`, options)
      : api.get<RoutineAccessMember[]>(`/routines/${id}/access-members`),
  addAccessMember: (
    id: string,
    data: { subjectType: RoutineAccessMemberSubjectType; subjectId: string },
  ) => api.post<RoutineAccessMember>(`/routines/${id}/access-members`, data),
  removeAccessMember: (id: string, memberId: string) =>
    api.delete<RoutineAccessMember>(`/routines/${id}/access-members/${encodeURIComponent(memberId)}`),
  listRevisions: (id: string) => api.get<RoutineRevision[]>(`/routines/${id}/revisions`),
  getRevisionDiff: (
    id: string,
    revisionId: string,
    baseRevisionId?: string | null,
    options?: RequestOptions,
  ) => {
    const query = baseRevisionId ? `?baseRevisionId=${encodeURIComponent(baseRevisionId)}` : "";
    const path = `/routines/${id}/revisions/${revisionId}/diff${query}`;
    return options?.signal
      ? api.get<RoutineRevisionDiffResponse>(path, { signal: options.signal })
      : api.get<RoutineRevisionDiffResponse>(path);
  },
  restoreRevision: (
    id: string,
    revisionId: string,
    body: { changeSummary?: string | null; expectedLatestRevisionId?: string | null } = {},
  ) =>
    api.post<RestoreRoutineRevisionResponse>(
      `/routines/${id}/revisions/${revisionId}/restore`,
      body,
    ),
  listRuns: (id: string, limit: number = 50, options?: RequestOptions) =>
    options?.signal
      ? api.get<RoutineRunSummary[]>(`/routines/${id}/runs?limit=${limit}`, { signal: options.signal })
      : api.get<RoutineRunSummary[]>(`/routines/${id}/runs?limit=${limit}`),
  createTrigger: (id: string, data: Record<string, unknown>) =>
    api.post<RoutineTriggerResponse>(`/routines/${id}/triggers`, data),
  updateTrigger: (id: string, data: Record<string, unknown>) =>
    api.patch<RoutineTrigger>(`/routine-triggers/${id}`, data),
  deleteTrigger: (id: string) => api.delete<void>(`/routine-triggers/${id}`),
  rotateTriggerSecret: (id: string) =>
    api.post<RotateRoutineTriggerResponse>(`/routine-triggers/${id}/rotate-secret`, {}),
  rotateTriggerPublicId: (id: string) =>
    api.post<RotateRoutineTriggerPublicIdResponse>(`/routine-triggers/${id}/rotate-public-id`, {}),
  run: (id: string, data?: Record<string, unknown>) =>
    api.post<RoutineRun>(`/routines/${id}/run`, data ?? {}),
  activity: async (
    companyId: string,
    routineId: string,
    related?: { triggerIds?: string[]; runIds?: string[] },
  ) => {
    const requests = [
      activityApi.list(companyId, { entityType: "routine", entityId: routineId }),
      ...(related?.triggerIds ?? []).map((triggerId) =>
        activityApi.list(companyId, { entityType: "routine_trigger", entityId: triggerId })),
      ...(related?.runIds ?? []).map((runId) =>
        activityApi.list(companyId, { entityType: "routine_run", entityId: runId })),
    ];
    const events = (await Promise.all(requests)).flat();
    const deduped = new Map(events.map((event) => [event.id, event]));
    return [...deduped.values()].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  },
};
