export {
  clearRevokedFoundryProxyIdsForTest,
  DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS,
  DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
  DEFAULT_ENTRA_PROXY_REQUEST_MIN_REMAINING_MS,
  DEFAULT_ENTRA_REFRESH_WINDOW_MS,
  defaultEntraTokenCache,
  EntraTokenCache,
  EntraTokenError,
  extractCallerProxyCredential,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
  FOUNDRY_STORAGE_TOKEN_SCOPE,
  hasForbiddenRawPathEncoding,
  hashSecretForTokenCache,
  resolveValidatedUpstreamTargetUrl,
  startFoundryEntraInferenceProxy,
  streamAuthenticatedFoundryProxyRequest,
  verifyFoundryProxyClaims,
  writeJsonProxyError,
  type CachedEntraToken,
  type EntraTokenCacheOptions,
  type EntraTokenRequest,
  type FoundryInferenceProxyTokenClaims,
  type GetEntraTokenOptions,
  type RemoteFoundryProxyBinding,
  type StartedFoundryEntraInferenceProxy,
  type StartFoundryEntraInferenceProxyInput,
} from "./entra-token-cache.js";

export {
  MicrosoftFoundryClient,
  MicrosoftFoundryClientError,
  type MicrosoftFoundryClientIdentity,
  type MicrosoftFoundryClientOptions,
} from "./client.js";

export {
  authorizeCompanyMicrosoftFoundryConnection,
  isLoopbackFoundryEndpointAllowedForTest,
  listCompanyMicrosoftFoundryConnections,
  resolveCompanyMicrosoftFoundryConnection,
  type AuthorizeMicrosoftFoundryConnectionInput,
  type AuthorizedCompanyMicrosoftFoundryConnection,
  type ResolveMicrosoftFoundryConnectionInput,
  type ResolvedCompanyMicrosoftFoundryConnection,
} from "./connection-resolver.js";

export {
  FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY,
  hydrateAzureFoundryEnvironmentConfigForPersistence,
  hydrateAzureFoundryLinkedConnectionConfig,
  stampPersistedFoundryBindingAuthority,
  stripClientFoundryBindingAuthority,
  type FoundryEnvironmentProbeAccessContext,
  type FoundryEnvironmentRuntimeContext,
} from "./environment-hydration.js";

function normalizeCandidateOrigin(
  raw: string | null | undefined,
): string | null {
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

export function resolvePublicPaperclipBaseUrl(
  runnerPublicUrl?: string | null,
): string | null {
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
  // Foundry Hosted Agent containers can call back into Paperclip MCP / Entra proxies.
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
