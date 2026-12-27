export const TEAM_DEFAULT_RESOURCE_VISIBILITIES = [
  "company_open",
  "team_private",
] as const;
export type TeamDefaultResourceVisibility =
  (typeof TEAM_DEFAULT_RESOURCE_VISIBILITIES)[number];

export const TEAM_MEMBER_SUBJECT_TYPES = ["user", "agent"] as const;
export type TeamMemberSubjectType = (typeof TEAM_MEMBER_SUBJECT_TYPES)[number];

export const TEAM_MEMBER_ROLES = ["lead", "member"] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

export const TEAM_AGENT_TRUST_POSTURES = [
  "empty",
  "standard",
  "low_trust",
  "mixed",
] as const;
export type TeamAgentTrustPosture =
  (typeof TEAM_AGENT_TRUST_POSTURES)[number];

export interface Team {
  id: string;
  companyId: string;
  slug: string;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  defaultResourceVisibility: TeamDefaultResourceVisibility;
  createdByUserId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  memberCount?: number;
  humanCount?: number;
  agentCount?: number;
  agentTrustPosture?: TeamAgentTrustPosture;
  standardTrustAgentCount?: number;
  lowTrustAgentCount?: number;
  currentActorRole?: TeamMemberRole | null;
  subjectRole?: TeamMemberRole | null;
  breakGlass?: boolean;
}

export interface TeamMember {
  id: string;
  companyId: string;
  teamId: string;
  subjectType: TeamMemberSubjectType;
  subjectId: string;
  role: TeamMemberRole;
  createdByUserId: string | null;
  createdAt: Date;
}
