import type { Db } from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import {
  acquireMicrosoftFoundryCredential,
  resolveMicrosoftFoundryConnection,
} from "./azure-foundry-connection-resolver.js";
import {
  mintFoundryRunMcpToken,
  revokeFoundryRunMcpTokensForRun,
} from "./foundry-mcp-service.js";

export interface PreparedAzureFoundryRuntime {
  environment: NodeJS.ProcessEnv;
  revoke: () => void;
}

function normalizeCandidateOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const trimmed = raw
    .trim()
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://");
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function resolvePublicPaperclipBaseUrl(runnerPublicUrl?: string | null): string | null {
  const normalized = [
    process.env.PAPERCLIP_FOUNDRY_MCP_PUBLIC_BASE_URL,
    process.env.PAPERCLIP_PUBLIC_URL,
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL,
    process.env.BETTER_AUTH_URL,
    process.env.BETTER_AUTH_BASE_URL,
    runnerPublicUrl,
    process.env.PAPERCLIP_API_URL,
  ]
    .map((candidate) => normalizeCandidateOrigin(candidate))
    .filter((candidate): candidate is string => candidate !== null);

  // Prefer externally reachable HTTPS origins over local HTTP loopback so remote
  // Foundry Hosted Agent containers can call back into Paperclip MCP.
  const httpsNonLoopback = normalized.find(
    (origin) =>
      origin.startsWith("https://") &&
      !/^https:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|$)/i.test(origin),
  );
  if (httpsNonLoopback) return httpsNonLoopback;

  const anyHttps = normalized.find((origin) => origin.startsWith("https://"));
  if (anyHttps) return anyHttps;

  return normalized[0] ?? null;
}

/**
 * Prepares transient credentials and optional Tier-1 run-scoped Paperclip MCP
 * callback bindings for an `azure_foundry` native run.
 *
 * Credentials travel exclusively through the sanitized runner process env and
 * are never written to `managed-provider-state.json`.
 */
export type AzureFoundryExecutionInput = NativeExecutionInput & {
  provider: Extract<NativeExecutionInput["provider"], { kind: "azure_foundry" }>;
};

export async function prepareAzureFoundryRuntime(input: {
  db: Db;
  execution: AzureFoundryExecutionInput;
  environment: NodeJS.ProcessEnv;
  runnerPublicUrl?: string | null;
}): Promise<PreparedAzureFoundryRuntime> {
  const { db, execution } = input;
  const profile = execution.provider.azureFoundryProfile;
  const connection = await resolveMicrosoftFoundryConnection(
    db,
    execution.binding.companyId,
    profile.connectionId,
  );
  const credential = await acquireMicrosoftFoundryCredential(db, connection);

  const environment: NodeJS.ProcessEnv = {
    ...input.environment,
    AZURE_FOUNDRY_BEARER_TOKEN: credential.token,
    AZURE_FOUNDRY_AUTH_MODE: credential.authMode,
  };

  let mintedForRun = false;
  if (profile.enablePaperclipMcp) {
    const baseUrl = resolvePublicPaperclipBaseUrl(input.runnerPublicUrl);
    if (baseUrl) {
      const minted = mintFoundryRunMcpToken({
        runId: execution.binding.runId,
        companyId: execution.binding.companyId,
        agentId: execution.binding.agentId,
        issueId: execution.binding.issueId,
      });
      environment.PAPERCLIP_FOUNDRY_MCP_URL = `${baseUrl}${minted.urlPath}`;
      environment.PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN = minted.token;
      mintedForRun = true;
    }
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
