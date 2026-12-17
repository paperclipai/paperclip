import type { ConnectionGrant, ToolConnection, ToolConnectionPermissionsView } from "@paperclipai/shared";

export interface GitHubIdentityRow {
  connection: ToolConnection | ToolConnectionPermissionsView;
  grant: ConnectionGrant;
  dedicatedAgentIds: string[];
}

export function dedicatedGitHubIdentityFor<Row extends GitHubIdentityRow>(rows: Row[], agentId: string) {
  const row = rows.find(({ grant }) => grant.kind === "agent" && grant.subjectAgentId === agentId && grant.status === "active")
    ?? rows.find(({ grant, dedicatedAgentIds }) => grant.kind === "agent" && grant.status === "active" && dedicatedAgentIds.includes(agentId))
    ?? null;
  return { row, shared: (row?.dedicatedAgentIds.length ?? 0) > 1 };
}
