import type {
  CreateCoordinatedTasksInput,
  CreateCoordinatedTasksResponse,
  DatabaseRequirementRuleDto,
  DecideRecordReviewInput,
  InspectWorkFrontierQueryInput,
  InspectWorkFrontierResponse,
  PutDatabaseRequirementRulesInput,
  RecordRequirementDto,
  RequestRecordReviewInput,
  RequirementDto,
  ResponsibilityAccessMode,
  ResponsibilityCoordinationOverview,
  ResponsibilityPermissionDto,
  ResponsibilityPermissionPrincipalType,
  RoutineEventTriggerDto,
  SetRecordRequirementsInput,
  UpdateRequirementInput,
  UpsertRequirementInput,
  UpsertRoutineEventTriggerInput,
} from "@paperclipai/shared";
import { api } from "./client";

export interface PutResponsibilityStandardsInput {
  markdown: string;
}

export interface ResponsibilityPermissionGrantInput {
  principalType: ResponsibilityPermissionPrincipalType;
  principalId: string;
  canRead?: boolean;
  canEdit?: boolean;
  canManage?: boolean;
}

export interface PutResponsibilityPermissionsInput {
  accessMode: ResponsibilityAccessMode;
  permissions?: ResponsibilityPermissionGrantInput[];
}

export interface ListRequirementsFilters {
  responsibilityId?: string;
  databaseId?: string;
  scope?: "reusable" | "record_local";
  includeArchived?: boolean;
}

export interface ResponsibilityStandardsResponse {
  responsibilityId: string;
  documentId: string | null;
  markdown: string;
  latestRevisionNumber: number | null;
  updatedAt: string | null;
}

export interface ResponsibilityPermissionsResponse {
  responsibilityId: string;
  accessMode: ResponsibilityAccessMode;
  permissions: ResponsibilityPermissionDto[];
  effectivePermissions: {
    read: boolean;
    edit: boolean;
    manage: boolean;
  };
}

export const coordinationApi = {
  getResponsibilityOverview: (responsibilityId: string) =>
    api.get<ResponsibilityCoordinationOverview>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/coordination`,
    ),

  getResponsibilityStandards: (responsibilityId: string) =>
    api.get<ResponsibilityStandardsResponse>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/standards`,
    ),

  putResponsibilityStandards: (responsibilityId: string, data: PutResponsibilityStandardsInput) =>
    api.put<{ documentId: string; revisionId: string; revisionNumber: number; markdown: string }>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/standards`,
      data,
    ),

  getResponsibilityPermissions: (responsibilityId: string) =>
    api.get<ResponsibilityPermissionsResponse>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/permissions`,
    ),

  putResponsibilityPermissions: (responsibilityId: string, data: PutResponsibilityPermissionsInput) =>
    api.put<ResponsibilityPermissionsResponse>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/permissions`,
      data,
    ),

  attachResponsibilityDatabase: (responsibilityId: string, databaseId: string, note?: string | null) =>
    api.put<{ created: boolean; linkId: string }>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/databases/${encodeURIComponent(databaseId)}`,
      note !== undefined ? { note } : {},
    ),

  detachResponsibilityDatabase: (responsibilityId: string, databaseId: string) =>
    api.delete<{ removed: boolean }>(
      `/responsibilities/${encodeURIComponent(responsibilityId)}/databases/${encodeURIComponent(databaseId)}`,
    ),

  listRequirements: (companyId: string, filters?: ListRequirementsFilters) => {
    const params = new URLSearchParams();
    if (filters?.responsibilityId) params.set("responsibilityId", filters.responsibilityId);
    if (filters?.databaseId) params.set("databaseId", filters.databaseId);
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.includeArchived) params.set("includeArchived", "true");
    const qs = params.toString();
    return api.get<{ requirements: RequirementDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/requirements${qs ? `?${qs}` : ""}`,
    );
  },

  getRequirement: (companyId: string, requirementId: string) =>
    api.get<{ requirement: RequirementDto; databaseRules?: DatabaseRequirementRuleDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/requirements/${encodeURIComponent(requirementId)}`,
    ),

  upsertRequirement: (companyId: string, data: UpsertRequirementInput) =>
    api.post<{ requirement: RequirementDto }>(
      `/companies/${encodeURIComponent(companyId)}/requirements`,
      data,
    ),

  updateRequirement: (companyId: string, requirementId: string, data: UpdateRequirementInput) =>
    api.patch<{ requirement: RequirementDto }>(
      `/companies/${encodeURIComponent(companyId)}/requirements/${encodeURIComponent(requirementId)}`,
      data,
    ),

  listDatabaseRequirementRules: (companyId: string, databaseRef: string) =>
    api.get<{ rules: DatabaseRequirementRuleDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(databaseRef)}/requirement-rules`,
    ),

  putDatabaseRequirementRules: (
    companyId: string,
    databaseRef: string,
    data: PutDatabaseRequirementRulesInput,
  ) =>
    api.put<{ rules: DatabaseRequirementRuleDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(databaseRef)}/requirement-rules`,
      data,
    ),

  listRecordRequirements: (companyId: string, recordId: string) =>
    api.get<{ requirements: RecordRequirementDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
    ),

  setRecordRequirements: (companyId: string, recordId: string, data: SetRecordRequirementsInput) =>
    api.put<{ requirements: RecordRequirementDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/requirements`,
      data,
    ),

  requestRecordReview: (companyId: string, recordId: string, data: RequestRecordReviewInput) =>
    api.post<{ requirements: RecordRequirementDto[] }>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/reviews/request`,
      data,
    ),

  decideRecordReview: (
    companyId: string,
    recordRequirementId: string,
    data: DecideRecordReviewInput,
  ) =>
    api.post<{ recordRequirement: RecordRequirementDto }>(
      `/companies/${encodeURIComponent(companyId)}/record-requirements/${encodeURIComponent(recordRequirementId)}/review-decision`,
      data,
    ),

  listRoutineEventTriggers: (routineId: string) =>
    api
      .get<{ eventTriggers?: RoutineEventTriggerDto[]; triggers?: RoutineEventTriggerDto[] }>(
        `/routines/${encodeURIComponent(routineId)}/event-triggers`,
      )
      .then((res) => ({
        triggers: res.eventTriggers ?? res.triggers ?? [],
        eventTriggers: res.eventTriggers ?? res.triggers ?? [],
      })),

  upsertRoutineEventTrigger: (routineId: string, data: UpsertRoutineEventTriggerInput) =>
    api
      .post<{ eventTrigger?: RoutineEventTriggerDto; trigger?: RoutineEventTriggerDto }>(
        `/routines/${encodeURIComponent(routineId)}/event-triggers`,
        data,
      )
      .then((res) => {
        const trigger = (res.eventTrigger ?? res.trigger)!;
        return { trigger, eventTrigger: trigger };
      }),

  deleteRoutineEventTrigger: (routineId: string, triggerId: string) =>
    api.delete<{ deleted: boolean }>(
      `/routines/${encodeURIComponent(routineId)}/event-triggers/${encodeURIComponent(triggerId)}`,
    ),

  inspectWorkFrontier: (companyId: string, query?: Partial<InspectWorkFrontierQueryInput>) => {
    const params = new URLSearchParams();
    if (query?.responsibilityId) params.set("responsibilityId", query.responsibilityId);
    if (query?.database) params.set("database", query.database);
    if (query?.recordId) params.set("recordId", query.recordId);
    if (query?.depth !== undefined) params.set("depth", String(query.depth));
    const qs = params.toString();
    return api.get<InspectWorkFrontierResponse>(
      `/companies/${encodeURIComponent(companyId)}/coordination/frontier${qs ? `?${qs}` : ""}`,
    );
  },

  createCoordinatedTasks: (companyId: string, data: CreateCoordinatedTasksInput) =>
    api.post<CreateCoordinatedTasksResponse>(
      `/companies/${encodeURIComponent(companyId)}/coordination/tasks`,
      data,
    ),
};
