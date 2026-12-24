import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import {
  DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  resolveCompanyMicrosoftFoundryConnection,
  resolvePublicPaperclipBaseUrl,
} from "../microsoft-foundry/index.js";
import {
  mintFoundryRunMcpToken,
  revokeFoundryRunMcpTokensForRun,
} from "./foundry-mcp-service.js";

export { resolvePublicPaperclipBaseUrl };

export interface PreparedAzureFoundryRuntime {
  environment: NodeJS.ProcessEnv;
  revoke: () => void;
}

export type AzureFoundryExecutionInput = NativeExecutionInput & {
  provider: Extract<NativeExecutionInput["provider"], { kind: "azure_foundry" }>;
};

/**
 * Prepares transient credentials and optional Tier-1 run-scoped Paperclip MCP
 * callback bindings for an `azure_foundry` native run.
 *
 * Credentials travel exclusively through the sanitized runner process env and
 * are never written to `managed-provider-state.json`.
 */
export async function prepareAzureFoundryRuntime(input: {
  db: Db;
  execution: AzureFoundryExecutionInput;
  environment: NodeJS.ProcessEnv;
  runnerPublicUrl?: string | null;
}): Promise<PreparedAzureFoundryRuntime> {
  const { db, execution } = input;
  const profile = execution.provider.azureFoundryProfile;
  const [runRow] = await db
    .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, execution.binding.companyId),
        eq(heartbeatRuns.id, execution.binding.runId),
      ),
    )
    .limit(1);
  const responsibleUserId = runRow?.responsibleUserId ?? null;

  const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
    companyId: execution.binding.companyId,
    connectionId: profile.connectionId,
    userId: responsibleUserId,
    agentId: execution.binding.agentId,
    allowSystemSharedWithoutUser: Boolean(runRow) && !responsibleUserId,
    audit: {
      responsibleUserId,
      actorType: "agent",
      actorId: execution.binding.agentId,
      issueId: execution.binding.issueId,
      heartbeatRunId: execution.binding.runId,
    },
  });

  const { accessToken: token, expiresAtMs } =
    await resolved.getAccessTokenWithExpiry(FOUNDRY_AGENT_TOKEN_SCOPE, {
      minRemainingMs: DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
    });
  const authMode =
    resolved.config.authMode === "api_key" ? "api_key" : "bearer";

  const environment: NodeJS.ProcessEnv = {
    ...input.environment,
    AZURE_FOUNDRY_BEARER_TOKEN: token,
    AZURE_FOUNDRY_AUTH_MODE: authMode,
    ...(process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT
      ? {
          PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT:
            process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT,
        }
      : {}),
  };
  if (expiresAtMs !== null) {
    environment.AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX = String(
      Math.floor(expiresAtMs / 1000),
    );
  }

  let mintedForRun = false;
  const baseUrl = resolvePublicPaperclipBaseUrl(input.runnerPublicUrl);
  if (
    baseUrl &&
    profile.enablePaperclipMcp &&
    profile.protocol === "responses"
  ) {
    const mcpMinted = mintFoundryRunMcpToken({
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      agentId: execution.binding.agentId,
      issueId: execution.binding.issueId,
      purpose: "mcp",
    });
    environment.PAPERCLIP_FOUNDRY_MCP_URL = `${baseUrl}${mcpMinted.urlPath}`;
    environment.PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN = mcpMinted.token;
    mintedForRun = true;
  }

  if (baseUrl && resolved.config.authMode === "entra_service_principal") {
    // Strictly separate `token_refresh` from `mcp`: the remote Foundry agent only
    // receives the `mcp` token, whereas the local runner process holds the
    // dedicated `token_refresh` token so the remote agent can never exchange for
    // Paperclip's Entra bearer token.
    const refreshMinted = mintFoundryRunMcpToken({
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      agentId: execution.binding.agentId,
      issueId: execution.binding.issueId,
      purpose: "token_refresh",
    });
    environment.AZURE_FOUNDRY_TOKEN_REFRESH_URL = `${baseUrl}${refreshMinted.urlPath}`;
    environment.AZURE_FOUNDRY_TOKEN_REFRESH_BEARER = refreshMinted.token;
    mintedForRun = true;
  }

  return {
    environment,
    revoke: () => {
      if (mintedForRun) {
        revokeFoundryRunMcpTokensForRun(execution.binding.runId);
      }
    },
  };
}
