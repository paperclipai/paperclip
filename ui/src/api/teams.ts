import type {
  Team as SharedTeam,
  TeamMember as SharedTeamMember,
} from "@paperclipai/shared";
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

type WireTeam = SharedTeam & {
  memberCount?: number;
  humanCount?: number;
  agentCount?: number;
  lowTrustAgentCount?: number;
  currentActorRole?: "lead" | "member" | null;
  subjectRole?: "lead" | "member" | null;
};

type WireTeamMember = SharedTeamMember & {
  displayName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  trustLevel?: "standard" | "low_trust_review";
  singleTeamOnly?: boolean;
};

function toIsoString(value: Date | string | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date ? value.toISOString() : String(value);
}

function toNullableIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toTeamSummary(row: WireTeam): TeamSummary {
  const hasBreakdown = row.humanCount !== undefined || row.agentCount !== undefined;
  const humanCount = hasBreakdown ? (row.humanCount ?? 0) : (row.memberCount ?? 0);
  const agentCount = hasBreakdown ? (row.agentCount ?? 0) : 0;
  const lowTrustAgentCount = row.lowTrustAgentCount ?? 0;
  const standardTrustAgentCount =
    row.standardTrustAgentCount ?? Math.max(0, agentCount - lowTrustAgentCount);
  const agentTrustPosture =
    row.agentTrustPosture ??
    (standardTrustAgentCount === 0 && lowTrustAgentCount === 0
      ? "empty"
      : standardTrustAgentCount > 0 && lowTrustAgentCount > 0
        ? "mixed"
        : lowTrustAgentCount > 0
          ? "low_trust"
          : "standard");
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    slug: row.slug,
    description: row.description ?? null,
    defaultVisibility: row.defaultResourceVisibility,
    isLowTrustPod: lowTrustAgentCount > 0,
    agentTrustPosture,
    humanCount,
    agentCount,
    standardTrustAgentCount,
    lowTrustAgentCount,
    currentActorRole: row.currentActorRole ?? null,
    subjectRole: row.subjectRole ?? null,
    archivedAt: toNullableIsoString(row.archivedAt),
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function toTeamMember(row: WireTeamMember): TeamMember {
  const displayName = row.displayName?.trim() || row.subjectId;
  return {
    id: row.id,
    teamId: row.teamId,
    principalType: row.subjectType,
    principalId: row.subjectId,
    displayName,
    email: row.email ?? null,
    avatarUrl: row.avatarUrl ?? null,
    role: row.role,
    trustLevel: row.trustLevel ?? "standard",
    singleTeamOnly: row.singleTeamOnly ?? false,
    joinedAt: toIsoString(row.createdAt),
  };
}

function encodeCompanyTeamsBase(companyId: string): string {
  return `/companies/${encodeURIComponent(companyId)}/teams`;
}

export const teamsApi = {
  list: async (
    companyId: string,
    opts?: {
      includeArchived?: boolean;
      breakGlass?: boolean;
      subjectType?: "user" | "agent";
      subjectId?: string;
    } & RequestOptions,
  ): Promise<TeamsListResponse> => {
    const params = new URLSearchParams();
    if (opts?.includeArchived) params.set("includeArchived", "true");
    if (opts?.breakGlass) params.set("breakGlass", "true");
    if (opts?.subjectType && opts?.subjectId) {
      params.set("subjectType", opts.subjectType);
      params.set("subjectId", opts.subjectId);
    }
    const qs = params.toString();
    const rows = await api.get<WireTeam[]>(
      `${encodeCompanyTeamsBase(companyId)}${qs ? `?${qs}` : ""}`,
      opts,
    );
    const teams = Array.isArray(rows) ? rows.map(toTeamSummary) : [];
    const canManageTeams = Array.isArray(rows) && rows.some((row) => row.currentActorRole === "lead");
    return {
      teams,
      access: {
        canCreateTeam: true,
        canManageTeams,
      },
      planEnforcement: { status: "active" },
    };
  },

  get: async (
    companyId: string,
    teamId: string,
    opts?: { breakGlass?: boolean } & RequestOptions,
  ): Promise<TeamDetail> => {
    const params = new URLSearchParams();
    if (opts?.breakGlass) params.set("breakGlass", "true");
    const qs = params.toString();
    const base = `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`;
    const [teamRow, memberRows] = await Promise.all([
      api.get<WireTeam>(`${base}${qs ? `?${qs}` : ""}`, opts),
      api.get<WireTeamMember[]>(`${base}/members${qs ? `?${qs}` : ""}`, opts),
    ]);
    const members = Array.isArray(memberRows) ? memberRows.map(toTeamMember) : [];
    const humanCount = members.filter((member) => member.principalType === "user").length;
    const agentCount = members.filter((member) => member.principalType === "agent").length;
    const lowTrustAgentCount = members.filter(
      (member) => member.principalType === "agent" && member.trustLevel === "low_trust_review",
    ).length;
    return {
      ...toTeamSummary({
        ...teamRow,
        humanCount,
        agentCount,
        lowTrustAgentCount,
      }),
      members,
      sharedResources: [],
    };
  },

  create: async (
    companyId: string,
    input: CreateTeamInput,
    options?: RequestOptions,
  ): Promise<TeamSummary> => {
    const created = await api.post<WireTeam>(
      encodeCompanyTeamsBase(companyId),
      {
        name: input.name,
        defaultResourceVisibility: input.defaultVisibility,
      },
      options,
    );
    return toTeamSummary(created);
  },

  update: async (
    companyId: string,
    teamId: string,
    input: UpdateTeamInput,
    options?: RequestOptions,
  ): Promise<TeamSummary> => {
    const updated = await api.patch<WireTeam>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`,
      {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.defaultVisibility !== undefined
          ? { defaultResourceVisibility: input.defaultVisibility }
          : {}),
      },
      options,
    );
    return toTeamSummary(updated);
  },

  archive: async (
    companyId: string,
    teamId: string,
    options?: RequestOptions,
  ): Promise<TeamSummary> => {
    const archived = await api.delete<WireTeam>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}`,
      options,
    );
    return toTeamSummary(archived);
  },

  listMembers: async (
    companyId: string,
    teamId: string,
    opts?: { breakGlass?: boolean } & RequestOptions,
  ): Promise<TeamMember[]> => {
    const query = opts?.breakGlass ? "?breakGlass=true" : "";
    const rows = await api.get<WireTeamMember[]>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members${query}`,
      opts,
    );
    return Array.isArray(rows) ? rows.map(toTeamMember) : [];
  },

  addMember: async (
    companyId: string,
    teamId: string,
    input: AddTeamMemberInput,
    options?: RequestOptions,
  ): Promise<TeamMember> => {
    const created = await api.post<WireTeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members`,
      {
        subjectType: input.principalType,
        subjectId: input.principalId,
        role: input.role,
      },
      options,
    );
    return toTeamMember(created);
  },

  updateMember: async (
    companyId: string,
    teamId: string,
    memberId: string,
    input: UpdateTeamMemberInput,
    options?: RequestOptions,
  ): Promise<TeamMember> => {
    const updated = await api.patch<WireTeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
      input,
      options,
    );
    return toTeamMember(updated);
  },

  removeMember: async (
    companyId: string,
    teamId: string,
    memberId: string,
    options?: RequestOptions,
  ): Promise<void> => {
    await api.delete<WireTeamMember>(
      `${encodeCompanyTeamsBase(companyId)}/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
      options,
    );
  },
};
