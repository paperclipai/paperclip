import { z } from "zod";
import { ISSUE_SCOPES, type IssueScope } from "../constants.js";

export { ISSUE_SCOPES, type IssueScope };

export const AGENT_IDENTITY_POLICIES = [
  "open_local_profiles",
  "delegated_profiles",
  "strict_agent_keys",
] as const;

export type AgentIdentityPolicy = (typeof AGENT_IDENTITY_POLICIES)[number];

export const agentIdentityPolicySchema = z.enum(AGENT_IDENTITY_POLICIES);

export const issueScopeSchema = z.enum(ISSUE_SCOPES);

export const clientScopesSchema = z
  .object({
    channels: z.array(z.string().min(1)).optional(),
    actions: z.array(z.string().min(1)).optional(),
  })
  .catchall(z.unknown());

export type ClientScopes = z.infer<typeof clientScopesSchema>;

export interface WhoAmIView {
  apiBase: string;
  companyId: string;
  companyPrefix: string;
  companyName: string;
  principalType: "local_trusted" | "user" | "agent";
  userId: string | null;
  agentId: string | null;
  agentName: string | null;
  actorProfile: string | null;
  agentIdentityPolicy: AgentIdentityPolicy;
  scopes: ClientScopes | null;
}

export interface CompanyResolutionView {
  id: string;
  name: string;
  issuePrefix: string;
  agentIdentityPolicy: AgentIdentityPolicy;
}
