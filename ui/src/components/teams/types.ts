export type TeamDefaultVisibility = "team_private" | "company_open";

export type TeamMemberRole = "lead" | "member";

export type TeamMemberPrincipalType = "user" | "agent";

export type TeamMemberTrustLevel = "standard" | "low_trust_review";

export type TeamResourcePermission = "read" | "write" | "admin";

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

export type TeamIconName =
  | "users"
  | "shield-alert"
  | "briefcase"
  | "lock"
  | "server"
  | "sparkles"
  | "building"
  | "folder-lock";

export interface TeamPlanEnforcement {
  status: "active" | "read_only_downgraded";
  reason?: string;
  downgradedAt?: string;
  upgradeUrl?: string;
}

export interface TeamResourceCounts {
  projects: number;
  connectors: number;
  secrets: number;
  recordDatabases: number;
  routines: number;
  environments: number;
  budgets: number;
}

export interface TeamSummary {
  id: string;
  companyId: string;
  name: string;
  slug: string;
  description: string | null;
  color: string | null;
  icon: TeamIconName | null;
  defaultVisibility: TeamDefaultVisibility;
  isLowTrustPod: boolean;
  humanCount: number;
  agentCount: number;
  lowTrustAgentCount: number;
  resourceCounts: TeamResourceCounts;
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
  subtitle: string;
  avatarInitials: string;
  role: TeamMemberRole;
  trustLevel: TeamMemberTrustLevel;
  singleTeamOnly: boolean;
  joinedAt: string;
}

export interface TeamSharedResource {
  id: string;
  kind: TeamResourceKind;
  name: string;
  subtitle: string;
  permission: TeamResourcePermission;
  ownership: "owner" | "shared";
  scopeNote?: string;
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
  subtitle: string;
  avatarInitials: string;
  trustLevel: TeamMemberTrustLevel;
  singleTeamOnly: boolean;
  existingTeamNames: string[];
}

export interface ResourceAccessTeamShare {
  teamId: string;
  permission: TeamResourcePermission;
}

export interface ResourceAccessAudienceValue {
  ownerTeamId: string | null;
  sharedTeams: ResourceAccessTeamShare[];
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
  slug: string;
  description?: string | null;
  color?: string | null;
  icon?: TeamIconName | null;
  defaultVisibility: TeamDefaultVisibility;
}

export interface UpdateTeamInput {
  name?: string;
  slug?: string;
  description?: string | null;
  color?: string | null;
  icon?: TeamIconName | null;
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
