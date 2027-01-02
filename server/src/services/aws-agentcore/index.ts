export {
  AwsEventStreamDecoder,
  canonicalizeSigV4Path,
  canonicalizeSigV4Query,
  encodeRfc3986,
  formatAmzDate,
  signAwsSigV4Request,
  type AwsEventStreamFrame,
  type AwsSigV4Credentials,
  type SignAwsSigV4RequestInput,
} from "./sigv4.js";

export {
  buildAwsAgentCoreRoleSetup,
  type BuildAwsAgentCoreRoleSetupInput,
} from "./setup.js";

export {
  AwsStsCredentialCache,
  AwsStsCredentialError,
  clearRevokedAwsProxyIdsForTest,
  DEFAULT_AWS_STS_HARD_EXPIRY_BUFFER_MS,
  DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  DEFAULT_AWS_STS_PROXY_REQUEST_MIN_REMAINING_MS,
  DEFAULT_AWS_STS_REFRESH_WINDOW_MS,
  defaultAwsStsCredentialCache,
  hashAwsCredentialForCache,
  signAwsBedrockProxyClaims,
  startAwsBedrockInferenceProxy,
  streamAuthenticatedAwsBedrockProxyRequest,
  verifyAwsBedrockProxyClaims,
  type AwsBedrockProxyTokenClaims,
  type AwsStsCredentialCacheOptions,
  type AwsStsCredentialRequest,
  type AwsStsTransport,
  type CachedAwsStsCredentials,
  type GetAwsStsCredentialsOptions,
  type RemoteAwsBedrockProxyBinding,
  type StartAwsBedrockInferenceProxyInput,
  type StartedAwsBedrockInferenceProxy,
} from "./sts-credential-cache.js";

export {
  AwsAgentCoreClient,
  AwsAgentCoreClientError,
  isLoopbackAwsAgentCoreEndpointAllowedForTest,
  type AwsAgentCoreClientIdentity,
  type AwsAgentCoreClientOptions,
} from "./client.js";

export {
  authorizeCompanyAwsAgentCoreConnection,
  listCompanyAwsAgentCoreConnections,
  resolveCompanyAwsAgentCoreConnection,
  type AuthorizeAwsAgentCoreConnectionInput,
  type AuthorizedCompanyAwsAgentCoreConnection,
  type ResolveAwsAgentCoreConnectionInput,
  type ResolvedCompanyAwsAgentCoreConnection,
} from "./connection-resolver.js";

export {
  AWS_CONNECTION_BOUND_BY_USER_ID_KEY,
  hydrateAwsAgentCoreEnvironmentConfigForPersistence,
  hydrateAwsAgentCoreLinkedConnectionConfig,
  stampPersistedAwsBindingAuthority,
  stripClientAwsBindingAuthority,
  withPersistedAwsConnectionValidationHint,
} from "./environment-hydration.js";
