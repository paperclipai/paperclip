export {
  DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS,
  DEFAULT_ENTRA_REFRESH_WINDOW_MS,
  defaultEntraTokenCache,
  EntraTokenCache,
  EntraTokenError,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
  FOUNDRY_STORAGE_TOKEN_SCOPE,
  hashSecretForTokenCache,
  type CachedEntraToken,
  type EntraTokenCacheOptions,
  type EntraTokenRequest,
} from "./entra-token-cache.js";

export {
  MicrosoftFoundryClient,
  MicrosoftFoundryClientError,
  type MicrosoftFoundryClientIdentity,
  type MicrosoftFoundryClientOptions,
} from "./client.js";

export {
  listCompanyMicrosoftFoundryConnections,
  resolveCompanyMicrosoftFoundryConnection,
  type ResolvedCompanyMicrosoftFoundryConnection,
} from "./connection-resolver.js";
