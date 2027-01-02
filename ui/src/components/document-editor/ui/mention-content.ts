import {
  buildAgentMentionHref,
  buildIssueReferenceHref,
  buildProjectMentionHref,
  buildUserMentionHref,
} from "@paperclipai/shared";
import type { MentionOption } from "@/components/MarkdownEditor";

export function mentionAttributes(option: MentionOption): { href: string; label: string } | null {
  if (option.kind === "issue" && option.issueIdentifier) {
    return { href: buildIssueReferenceHref(option.issueIdentifier), label: option.issueIdentifier };
  }
  if (option.kind === "project" && option.projectId) {
    return { href: buildProjectMentionHref(option.projectId, option.projectColor ?? null), label: `@${option.name}` };
  }
  if (option.kind === "user" && option.userId) {
    return { href: buildUserMentionHref(option.userId), label: `@${option.name}` };
  }
  const agentId = option.agentId ?? option.id.replace(/^agent:/, "");
  return { href: buildAgentMentionHref(agentId, option.agentIcon ?? null), label: `@${option.name}` };
}
