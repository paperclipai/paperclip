import type { CompanyMember, CompanyUserDirectoryEntry } from "@/api/access";
import type { InlineEntityOption } from "@/components/InlineEntitySelector";
import type { MentionOption } from "@/components/MarkdownEditor";
import { taskStatusIconProps, type TaskStatusPresentationInput } from "./task-status-presentation";
import type { Agent, Issue, Project } from "@paperclipai/shared";

export interface CompanyUserProfile {
  label: string;
  image: string | null;
}

type CompanyUserRecord = Pick<CompanyMember, "principalId" | "status" | "user">
  | CompanyUserDirectoryEntry;

function fallbackUserLabel(userId: string): string {
  if (userId === "local-board") return "Local user";
  return userId.slice(0, 5);
}

function baseMemberLabel(member: Pick<CompanyUserRecord, "principalId" | "user">): string {
  const name = member.user?.name?.trim();
  if (name) return name;
  const email = member.user?.email?.trim();
  if (email) return email;
  return fallbackUserLabel(member.principalId);
}

function activeUniqueMembers(members: CompanyUserRecord[] | null | undefined) {
  const byId = new Map<string, CompanyUserRecord>();
  for (const member of members ?? []) {
    if (member.status !== "active") continue;
    if (!byId.has(member.principalId)) {
      byId.set(member.principalId, member);
    }
  }
  return [...byId.values()].sort((left, right) => baseMemberLabel(left).localeCompare(baseMemberLabel(right)));
}

export function buildCompanyUserLabelMap(members: CompanyUserRecord[] | null | undefined): Map<string, string> {
  const labels = new Map<string, string>();
  for (const member of members ?? []) {
    labels.set(member.principalId, baseMemberLabel(member));
  }
  return labels;
}

export function buildCompanyUserProfileMap(
  members: CompanyUserRecord[] | null | undefined,
): Map<string, CompanyUserProfile> {
  const profiles = new Map<string, CompanyUserProfile>();
  for (const member of members ?? []) {
    profiles.set(member.principalId, {
      label: baseMemberLabel(member),
      image: member.user?.image ?? null,
    });
  }
  return profiles;
}

export function buildCompanyUserInlineOptions(
  members: CompanyUserRecord[] | null | undefined,
  options?: { excludeUserIds?: Iterable<string | null | undefined> },
): InlineEntityOption[] {
  const exclude = new Set(
    [...(options?.excludeUserIds ?? [])].filter((value): value is string => Boolean(value)),
  );

  return activeUniqueMembers(members)
    .filter((member) => !exclude.has(member.principalId))
    .map((member) => ({
      id: `user:${member.principalId}`,
      label: baseMemberLabel(member),
      searchText: [member.user?.name, member.user?.email, member.principalId].filter(Boolean).join(" "),
    }));
}

export function buildCompanyUserMentionOptions(
  members: CompanyUserRecord[] | null | undefined,
): MentionOption[] {
  return activeUniqueMembers(members).map((member) => ({
    id: `user:${member.principalId}`,
    name: baseMemberLabel(member),
    kind: "user",
    userId: member.principalId,
    userImage: member.user?.image ?? undefined,
  }));
}

export function isAgentTaskTarget(
  agent: Pick<Agent, "status"> & Partial<Pick<Agent, "orgChainHealth" | "appearance">>,
): boolean {
  return (
    agent.status !== "terminated" &&
    agent.status !== "pending_approval" &&
    agent.orgChainHealth?.status !== "invalid_org_chain"
  );
}

type MentionIssue = Pick<Issue, "id" | "identifier" | "title">
  & Partial<Pick<Issue, "assigneeAgentId" | "assigneeUserId"> & TaskStatusPresentationInput>;

export function buildIssueMentionOptions(
  issues?: MentionIssue[] | null | undefined,
): MentionOption[] {
  const options: MentionOption[] = [];
  for (const issue of issues ?? []) {
    const identifier = issue.identifier?.trim();
    if (!identifier) continue;
    const title = issue.title?.trim() ?? "";
    options.push({
      id: `issue:${issue.id}`,
      // `name` carries identifier + title so the picker matches either when
      // filtering; the dropdown renders the identifier and title separately.
      name: title ? `${identifier} ${title}` : identifier,
      kind: "issue",
      issueId: issue.id,
      issueIdentifier: identifier,
      issueAssigneeKey: issue.assigneeAgentId ? `agent:${issue.assigneeAgentId}`
        : issue.assigneeUserId ? `user:${issue.assigneeUserId}` : undefined,
      issueStatus: issue.status ? taskStatusIconProps({ ...issue, status: issue.status }) : undefined,
    });
  }
  return options;
}

export function buildMarkdownMentionOptions(args: {
  agents?: Array<Pick<Agent, "id" | "name" | "status" | "icon"> & Partial<Pick<Agent, "orgChainHealth" | "appearance">>> | null | undefined;
  projects?: Array<Pick<Project, "id" | "name" | "color"> & Partial<Pick<Project, "icon">>> | null | undefined;
  members?: CompanyUserRecord[] | null | undefined;
  issues?: MentionIssue[] | null | undefined;
}): MentionOption[] {
  const options: MentionOption[] = [
    ...buildCompanyUserMentionOptions(args.members),
    ...[...(args.agents ?? [])]
      .filter(isAgentTaskTarget)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((agent) => ({
        id: `agent:${agent.id}`,
        name: agent.name,
        kind: "agent" as const,
        agentId: agent.id,
        agentIcon: agent.icon,
        agentAppearance: agent.appearance,
      })),
    ...[...(args.projects ?? [])]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((project) => ({
        id: `project:${project.id}`,
        name: project.name,
        kind: "project" as const,
        projectId: project.id,
        projectColor: project.color,
        ...(project.icon !== undefined ? { projectIcon: project.icon } : {}),
      })),
    // Issues keep their incoming order (callers pass most-recently-updated first)
    // so the picker surfaces the freshest tasks before any query is typed.
    ...buildIssueMentionOptions(args.issues),
  ];

  return options;
}
