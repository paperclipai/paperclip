import { api, type RequestOptions } from "./client";
import type {
  AddTeamMemberInput,
  CreateTeamInput,
  TeamDetail,
  TeamMember,
  TeamsListResponse,
  TeamSummary,
  UpdateTeamInput,
  UpdateTeamMemberInput,
} from "@/components/teams/types";

export { isTeamsDevUiEnabled } from "@/components/teams/featureFlag";

function encodeCompanyTeamsBase(companyId: string): string {
  return `/companies/${encodeURIComponent(companyId)}/teams`;
}

export const teamsApi = {
  list: (
    companyId: string,
    opts?: { includeArchived?: boolean; breakGlass?: boolean } & RequestOptions,
  ): Promise<TeamsListResponse> => {
    const params = new URLSearchParams();
    if (opts?.includeArchived) params.set("includeArchived", "true");
    if (opts?.breakGlass) params.set("breakGlass", "true");
    const qs = params.toString();
    return api.get<TeamsListResponse>(
      `${encodeCompanyTeamsBase(companyId)}${qs ? `?${qs}` : ""}`,
      opts,
    );
  },

  get: (
    companyId: string,
    teamId: string,
    opts?: { breakGlass?: boolean } & RequestOptions,
  ): Promise<TeamDetail> => {
    const params = new URLSearchParams();
    if (opts?.breakGlass) params.set("breakGlass", "true");
    const qs = params.toString();
    return api.get<TeamDetail>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}${qs ? `?${qs}` : ""}`,
      opts,
    );
  },

  create: (
    companyId: string,
    input: CreateTeamInput,
    options?: RequestOptions,
  ): Promise<TeamSummary> =>
    api.post<TeamSummary>(
      encodeCompanyTeamsBase(companyId),
      {
        name: input.name,
        defaultResourceVisibility: input.defaultVisibility,
      },
      options,
    ),

  update: (
    companyId: string,
    teamId: string,
    input: UpdateTeamInput,
    options?: RequestOptions,
  ): Promise<TeamSummary> =>
    api.patch<TeamSummary>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`,
      {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.defaultVisibility !== undefined
          ? { defaultResourceVisibility: input.defaultVisibility }
          : {}),
      },
      options,
    ),

  archive: (
    companyId: string,
    teamId: string,
    options?: RequestOptions,
  ): Promise<TeamSummary> =>
    api.delete<TeamSummary>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`,
      options,
    ),

  listMembers: (
    companyId: string,
    teamId: string,
    opts?: { breakGlass?: boolean } & RequestOptions,
  ): Promise<TeamMember[]> => {
    const query = opts?.breakGlass ? "?breakGlass=true" : "";
    return api.get<TeamMember[]>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members${query}`,
      opts,
    );
  },

  addMember: (
    companyId: string,
    teamId: string,
    input: AddTeamMemberInput,
    options?: RequestOptions,
  ): Promise<TeamMember> =>
    api.post<TeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members`,
      {
        subjectType: input.principalType,
        subjectId: input.principalId,
        role: input.role,
      },
      options,
    ),

  updateMember: (
    companyId: string,
    teamId: string,
    memberId: string,
    input: UpdateTeamMemberInput,
    options?: RequestOptions,
  ): Promise<TeamMember> =>
    api.patch<TeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
      input,
      options,
    ),

  removeMember: (
    companyId: string,
    teamId: string,
    memberId: string,
    options?: RequestOptions,
  ): Promise<void> =>
    api.delete<void>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
      options,
    ),
};
