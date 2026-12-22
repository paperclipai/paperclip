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
