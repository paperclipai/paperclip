import type { Agent } from "@paperclipai/shared";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { formatAssigneeUserLabel } from "@/lib/assignees";
import type { CompanyUserProfile } from "@/lib/company-members";
import { paperclipHumanAvatarUrl } from "@/lib/issue-chat-human-author";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { deriveInitials } from "./Identity";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";

export type ResolvedSuggestedTaskAssignee =
  | {
      kind: "agent";
      id: string;
      name: string;
      agent: Agent | null;
    }
  | {
      kind: "user";
      id: string;
      name: string;
      initialsSource: string;
      avatarUrl: string | null;
    };

export function resolveSuggestedTaskAssignee(args: {
  agentId?: string | null;
  userId?: string | null;
  agentMap?: ReadonlyMap<string, Agent>;
  currentUserId?: string | null;
  userLabelMap?: ReadonlyMap<string, string> | null;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile> | null;
}): ResolvedSuggestedTaskAssignee | null {
  const {
    agentId,
    userId,
    agentMap,
    currentUserId,
    userLabelMap,
    userProfileMap,
  } = args;

  if (agentId) {
    const agent = agentMap?.get(agentId) ?? null;
    return {
      kind: "agent",
      id: agentId,
      name: agent?.name ?? "Unknown agent",
      agent,
    };
  }

  if (userId) {
    const profile = userProfileMap?.get(userId);
    const isCurrentUser = Boolean(currentUserId && userId === currentUserId);
    const mappedLabel =
      userLabelMap?.get(userId)?.trim() || profile?.label?.trim() || null;
    const name = isCurrentUser
      ? "You"
      : (mappedLabel ??
        formatAssigneeUserLabel(userId, currentUserId, userLabelMap) ??
        "User");
    const initialsSource = mappedLabel ?? name;
    return {
      kind: "user",
      id: userId,
      name,
      initialsSource,
      avatarUrl: paperclipHumanAvatarUrl(profile?.image),
    };
  }

  return null;
}

export function SuggestedTaskAssigneeAvatar({
  assignee,
  size = 16,
}: {
  assignee: ResolvedSuggestedTaskAssignee;
  size?: 16 | 20;
}) {
  if (assignee.kind === "agent") {
    return (
      <AgentAvatar
        agent={assignee.agent ?? { id: assignee.id, name: assignee.name }}
        name={assignee.name}
        size={size}
      />
    );
  }

  return (
    <Avatar
      size="xs"
      className={size === 16 ? "size-4" : undefined}
      aria-hidden="true"
    >
      {assignee.avatarUrl ? (
        <AvatarImage src={assignee.avatarUrl} alt="" />
      ) : null}
      <AvatarFallback>{deriveInitials(assignee.initialsSource)}</AvatarFallback>
    </Avatar>
  );
}

export function SuggestedTaskAssigneeInline({
  assignee,
  size = 16,
  className,
  testId,
}: {
  assignee: ResolvedSuggestedTaskAssignee;
  size?: 16 | 20;
  className?: string;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5",
        className,
      )}
    >
      <SuggestedTaskAssigneeAvatar assignee={assignee} size={size} />
      <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>
        {assignee.name}
      </span>
    </span>
  );
}
