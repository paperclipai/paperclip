export {};

import type { AgentApiKeyScope, ClientScopes } from "@paperclipai/shared";

declare global {
  namespace Express {
    interface Request {
      actor: {
        type: "board" | "agent" | "none";
        userId?: string;
        userName?: string | null;
        userEmail?: string | null;
        agentId?: string;
        companyId?: string;
        companyIds?: string[];
        sessionId?: string | null;
        memberships?: Array<{
          companyId: string;
          membershipRole?: string | null;
          status?: string;
        }>;
        onBehalfOfMemberships?: Array<{
          companyId: string;
          membershipRole?: string | null;
          status?: string;
        }>;
        isInstanceAdmin?: boolean;
        ignoreInstanceAdmin?: boolean;
        canManageExperimentalSettings?: boolean;
        /** Set only by verified tenant authentication for this request. */
        experimentalFeatureGrants?: readonly string[];
        /**
         * Paperclip staff in a Cloud workspace through an audited admin
         * support login. Such a session never reads or uses the workspace
         * owner's Google Workspace data.
         */
        supportSession?: boolean;
        keyId?: string;
        keyScope?: AgentApiKeyScope;
        keyCompanyId?: string | null;
        keyLockedProfile?: string | null;
        keyScopes?: ClientScopes | null;
        runId?: string;
        onBehalfOfUserId?: string | null;
        authorizingUserId?: string;
        mcpMutationReceiptId?: string;
        identityContextId?: string | null;
        source?: "local_implicit" | "session" | "board_key" | "agent_key" | "agent_jwt" | "mcp_oauth" | "cloud_tenant" | "cloud_control" | "none";
      };
    }
  }
}
