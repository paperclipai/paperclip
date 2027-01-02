import type { AgentAppearance, TeamAgentTrustPosture } from "@paperclipai/shared";

export type TeamDefaultVisibility = "team_private" | "company_open";

export type TeamMemberRole = "lead" | "member";

export type TeamMemberPrincipalType = "user" | "agent";

export type ResourceEntityType = "user" | "agent" | "team";

export type TeamMemberTrustLevel = "standard" | "low_trust_review";

export type ResourceAccessLevel = "view" | "edit" | "manage" | "use";

export type TeamResourceKind =
  | "project"
  | "connector"
  | "secret"
  | "record_database"
  | "routine"
  | "environment"
  | "budget"
  | "channel"
  | "task";

export interface TeamPlanEnforcement {
  status: "active" | "read_only_downgraded";
  reason?: string;
  downgradedAt?: string;
  upgradeUrl?: string;
}

export interface TeamSummary {
  id: string;
  companyId: string;
  name: string;
  slug: string;
  description?: string | null;
  defaultVisibility: TeamDefaultVisibility;
  isLowTrustPod: boolean;
  agentTrustPosture?: TeamAgentTrustPosture;
  humanCount: number;
  agentCount: number;
  standardTrustAgentCount?: number;
  lowTrustAgentCount: number;
  currentActorRole?: TeamMemberRole | null;
  subjectRole?: TeamMemberRole | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMember {
  id: string;
  teamId: string;
  principalType: TeamMemberPrincipalType;
  principalId: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
  avatarInitials?: string;
  appearance?: AgentAppearance | null;
  role: TeamMemberRole;
  trustLevel: TeamMemberTrustLevel;
  singleTeamOnly: boolean;
  joinedAt: string;
}

export interface TeamSharedResource {
  id: string;
  kind: TeamResourceKind;
  name: string;
  accessLevel: ResourceAccessLevel;
}

export interface TeamDetail extends TeamSummary {
  members: TeamMember[];
  sharedResources: TeamSharedResource[];
  monthlyBudgetCents?: number | null;
  spentMonthlyCents?: number | null;
}

export interface AddablePrincipal {
  principalType: TeamMemberPrincipalType;
  principalId: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
  avatarInitials?: string;
  appearance?: AgentAppearance | null;
  trustLevel: TeamMemberTrustLevel;
  singleTeamOnly: boolean;
  existingTeamNames: string[];
}

export interface ResourceAccessEntity {
  id: string;
  entityType: ResourceEntityType;
  entityId: string;
  displayName: string;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
  memberCount?: number;
  isLowTrustPod?: boolean;
  isSharedAgent?: boolean;
  isOwner?: boolean;
  /** Optional label for inherited/non-removable access rows (defaults to "Owner"). */
  ownerLabel?: string;
  accessLevel: ResourceAccessLevel;
}

export interface ResourceAccessCandidate {
  entityType: ResourceEntityType;
  entityId: string;
  displayName: string;
  searchText?: string;
  avatarUrl?: string | null;
  appearance?: AgentAppearance | null;
  memberCount?: number;
  isSharedAgent?: boolean;
  isLowTrustPod?: boolean;
}

export interface ResourceAccessValue {
  visibility: "private" | "company_open";
  entities: ResourceAccessEntity[];
}

export interface TeamBreakGlassContext {
  resourceKind: string;
  resourceName: string;
  ownerTeamName: string;
  teamLeadsNotified: string[];
  activeSince?: string;
  actorName?: string;
  reason?: string;
}

export interface CreateTeamInput {
  name: string;
  defaultVisibility: TeamDefaultVisibility;
}

export interface UpdateTeamInput {
  name?: string;
  defaultVisibility?: TeamDefaultVisibility;
}

export interface AddTeamMemberInput {
  principalType: TeamMemberPrincipalType;
  principalId: string;
  role: TeamMemberRole;
}

export interface UpdateTeamMemberInput {
  role: TeamMemberRole;
}

export interface TeamsListResponse {
  teams: TeamSummary[];
  access: {
    canCreateTeam: boolean;
    canManageTeams: boolean;
  };
  planEnforcement: TeamPlanEnforcement;
}
