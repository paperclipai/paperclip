export const AGENT_GROUP_CONNECTION_IDENTITIES = ["dedicated", "personal", "shared"] as const;
export type AgentGroupConnectionIdentity = (typeof AGENT_GROUP_CONNECTION_IDENTITIES)[number];

export interface AgentGroupConnection {
  connectionId: string;
  connectionName: string;
  appKey: string | null;
  identity: AgentGroupConnectionIdentity;
  accountLogin: string | null;
  missingAgentIds: string[];
  assignedAt: Date;
}

export interface AgentGroup {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  agentIds: string[];
  connections: AgentGroupConnection[];
  createdAt: Date;
  updatedAt: Date;
}
