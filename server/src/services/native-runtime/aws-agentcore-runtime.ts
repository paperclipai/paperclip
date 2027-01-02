import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import {
  DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  isLoopbackAwsAgentCoreEndpointAllowedForTest,
  resolveCompanyAwsAgentCoreConnection,
} from "../aws-agentcore/index.js";
import { resolvePublicPaperclipBaseUrl } from "../microsoft-foundry/index.js";
import {
  mintFoundryRunMcpToken,
  revokeFoundryRunMcpTokensForRun,
} from "./foundry-mcp-service.js";

export interface PreparedAwsAgentCoreRuntime {
  environment: NodeJS.ProcessEnv;
  revoke: () => void;
}

export type AwsAgentCoreRuntimeExecutionInput = NativeExecutionInput & {
  provider: Extract<
    NativeExecutionInput["provider"],
    { kind: "aws_agentcore"; awsAgentCoreRuntimeProfile: unknown }
  >;
};

function isReachableAgentCoreMcpBaseUrl(
  baseUrl: string | null,
  allowLoopback: boolean,
): baseUrl is string {
  if (!baseUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]";
  if (isLoopback) {
    return (
      allowLoopback &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
    );
  }
  return parsed.protocol === "https:";
}

/**
 * Prepares transient AWS STS credentials and run-scoped Paperclip MCP callback
 * bindings for a hired `aws_agentcore` Runtime (`C2`) native run.
 *
 * Credentials travel exclusively through the sanitized runner process env and
 * are never written to `managed-provider-state.json`.
 */
export async function prepareAwsAgentCoreRuntime(input: {
  db: Db;
  execution: AwsAgentCoreRuntimeExecutionInput;
  environment: NodeJS.ProcessEnv;
  runnerPublicUrl?: string | null;
}): Promise<PreparedAwsAgentCoreRuntime> {
  const { db, execution } = input;
  const profile = execution.provider.awsAgentCoreRuntimeProfile;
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

  const resolved = await resolveCompanyAwsAgentCoreConnection(db, {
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

  const creds = await resolved.getAwsCredentials({
    minRemainingMs: DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  });

  const environment: NodeJS.ProcessEnv = {
    ...input.environment,
    AWS_AGENTCORE_ACCESS_KEY_ID: creds.accessKeyId,
    AWS_AGENTCORE_SECRET_ACCESS_KEY: creds.secretAccessKey,
    ...(creds.sessionToken
      ? { AWS_AGENTCORE_SESSION_TOKEN: creds.sessionToken }
      : {}),
    ...(isLoopbackAwsAgentCoreEndpointAllowedForTest()
      ? {
          PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT: "1",
          ...(process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE
            ? {
                AWS_AGENTCORE_ENDPOINT_OVERRIDE:
                  process.env.AWS_AGENTCORE_ENDPOINT_OVERRIDE,
              }
            : {}),
        }
      : {}),
  };
  if (creds.expiresAtMs !== null) {
    environment.AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX = String(
      Math.floor(creds.expiresAtMs / 1000),
    );
  }

  let mintedForRun = false;
  const allowLoopback = isLoopbackAwsAgentCoreEndpointAllowedForTest();
  const baseUrl = resolvePublicPaperclipBaseUrl(input.runnerPublicUrl);
  if (profile.enablePaperclipMcp && profile.protocol === "invocations") {
    if (!isReachableAgentCoreMcpBaseUrl(baseUrl, allowLoopback)) {
      throw unprocessable(
        "AWS Bedrock AgentCore Runtime agents require a publicly reachable https:// PAPERCLIP_PUBLIC_URL so the remote runtime can access scoped Paperclip MCP tools.",
        { code: "aws_agentcore_mcp_callback_url_required" },
      );
    }
    const mcpMinted = mintFoundryRunMcpToken({
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      agentId: execution.binding.agentId,
      issueId: execution.binding.issueId,
      purpose: "mcp",
    });
    environment.PAPERCLIP_AGENTCORE_MCP_URL = `${baseUrl}${mcpMinted.urlPath}`;
    environment.PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN = mcpMinted.token;
    mintedForRun = true;
  }

  if (
    baseUrl &&
    (resolved.config.authMode === "iam_role_oidc" ||
      Boolean(resolved.config.roleArn))
  ) {
    // Strictly separate `token_refresh` from `mcp`: the remote AgentCore container
    // only receives the `mcp` token, whereas the local runner process holds the
    // dedicated `token_refresh` token so the remote container can never exchange
    // for Paperclip's AWS STS session credentials.
    const refreshMinted = mintFoundryRunMcpToken({
      runId: execution.binding.runId,
      companyId: execution.binding.companyId,
      agentId: execution.binding.agentId,
      issueId: execution.binding.issueId,
      purpose: "token_refresh",
      connectionId: profile.connectionId,
    });
    environment.AWS_AGENTCORE_CREDENTIALS_REFRESH_URL = `${baseUrl}${refreshMinted.urlPath}`;
    environment.AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER = refreshMinted.token;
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
