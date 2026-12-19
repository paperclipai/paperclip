import { isPersonalDashboardConversation } from "./responsibility-privacy.js";

function isClosedStatus(status: string | null | undefined): boolean {
  return status === "done" || status === "cancelled";
}

export function resolveResponsibleUserIdForAssignmentUpdate(input: {
  previousAssigneeAgentId: string | null;
  previousAssigneeUserId: string | null;
  nextAssigneeAgentId: string | null;
  nextAssigneeUserId: string | null;
  nextStatus: string;
  previousResponsibleUserId: string | null;
  explicitResponsibleUserId?: string | null;
  actorUserId?: string | null;
  actorAgentId?: string | null;
  conversationAgentId?: string | null;
  originKind?: string | null;
  workflowControlledAssignment?: boolean;
}): string | undefined {
  if (input.explicitResponsibleUserId !== undefined) return undefined;

  const actorUserId = typeof input.actorUserId === "string" ? input.actorUserId.trim() : "";
  if (!actorUserId || input.actorAgentId || input.workflowControlledAssignment) {
    return undefined;
  }

  if (input.conversationAgentId || isPersonalDashboardConversation(input.originKind ?? null)) {
    return undefined;
  }

  const wasUnassigned = !input.previousAssigneeAgentId && !input.previousAssigneeUserId;
  const assignedToAgent = Boolean(input.nextAssigneeAgentId) && !input.nextAssigneeUserId;
  if (!wasUnassigned || !assignedToAgent || isClosedStatus(input.nextStatus)) {
    return undefined;
  }

  if (input.previousResponsibleUserId === actorUserId) {
    return undefined;
  }

  return actorUserId;
}
