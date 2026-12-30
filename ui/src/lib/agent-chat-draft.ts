import type { Agent, Issue, IssueWorkMode } from "@paperclipai/shared";

export function isAgentChatDraftId(id: string | null | undefined): boolean {
  return Boolean(id && id.startsWith("chat:"));
}

/** Ephemeral view model; never persisted until first send or upload. */
export function agentChatDraft(
  agent: Agent,
  workMode: IssueWorkMode = "standard",
  projectId: string | null = null,
): Issue {
  return {
    id: projectId ? `chat:${projectId}:${agent.id}` : `chat:${agent.id}`,
    companyId: agent.companyId,
    title: `Chat with ${agent.name}`,
    conversationAgentId: agent.id,
    conversationUserId: "draft",
    conversationProjectId: projectId,
    conversationState: "waiting",
    status: "in_review",
    workMode,
    priority: "medium",
    reviewPolicy: null,
    projectId,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    description: null,
    assigneeAgentId: agent.id,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    responsibleUserId: null,
    issueNumber: null,
    identifier: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    documentSummaries: [],
    labels: [],
  };
}
