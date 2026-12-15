import type { Db, issues } from "@paperclipai/db";
import { authorizationService, canActorReadIssuePrivacy, type AuthorizationActor } from "./authorization.js";

type NoticeSource = Pick<typeof issues.$inferSelect,
  "id" | "companyId" | "projectId" | "assigneeAgentId" | "assigneeUserId" | "status">;

export async function canReadQueuedRunNotice(db: Db, issue: NoticeSource, agentId: string, userId: string) {
  const actor: AuthorizationActor = {
    type: "agent", companyId: issue.companyId, agentId, onBehalfOfUserId: userId,
  };
  const decision = await authorizationService(db).decide({
    actor,
    action: "issue:read",
    resource: {
      type: "issue", companyId: issue.companyId, issueId: issue.id, projectId: issue.projectId,
      assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId, status: issue.status,
    },
  });
  // Notices copy data from a different task. Enforce that boundary even while
  // interactive issue visibility is running in shadow mode.
  return decision.allowed && await canActorReadIssuePrivacy(db, actor, issue);
}
