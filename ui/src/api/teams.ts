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
    opts?: { includeArchived?: boolean } & RequestOptions,
  ): Promise<TeamsListResponse> => {
    const query = opts?.includeArchived ? "?includeArchived=true" : "";
    return api.get<TeamsListResponse>(`${encodeCompanyTeamsBase(companyId)}${query}`, opts);
  },

  get: (
    companyId: string,
    teamId: string,
    opts?: { breakGlass?: boolean; breakGlassReason?: string } & RequestOptions,
  ): Promise<TeamDetail> => {
    const params = new URLSearchParams();
    if (opts?.breakGlass) params.set("breakGlass", "true");
    if (opts?.breakGlassReason) params.set("breakGlassReason", opts.breakGlassReason);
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
    api.post<TeamSummary>(encodeCompanyTeamsBase(companyId), input, options),

  update: (
    companyId: string,
    teamId: string,
    input: UpdateTeamInput,
    options?: RequestOptions,
  ): Promise<TeamSummary> =>
    api.patch<TeamSummary>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`,
      input,
      options,
    ),

  archive: (
    companyId: string,
    teamId: string,
    options?: RequestOptions,
  ): Promise<TeamSummary> =>
    api.post<TeamSummary>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/archive`,
      {},
      options,
    ),

  listMembers: (
    companyId: string,
    teamId: string,
    options?: RequestOptions,
  ): Promise<TeamMember[]> =>
    api.get<TeamMember[]>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members`,
      options,
    ),

  addMember: (
    companyId: string,
    teamId: string,
    input: AddTeamMemberInput,
    options?: RequestOptions,
  ): Promise<TeamMember> =>
    api.post<TeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members`,
      input,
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
