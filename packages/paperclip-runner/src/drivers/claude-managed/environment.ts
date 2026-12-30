/**
 * Builds the complete environment visible to runnerd for Claude Managed
 * execution. Remote providers receive governed inline tool definitions in the
 * durable descriptor, never a Paperclip MCP URL or capability token.
 */
export function createSanitizedClaudeManagedEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const source = environment ?? process.env;
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "RUST_BACKTRACE",
    "ANTHROPIC_API_KEY",
  ] as const) {
    if (typeof source[key] === "string") result[key] = source[key];
  }
  return result;
}

/**
 * AgentCore uses workload identity from a private runner home. Long-lived AWS
 * access keys, shared profiles, executable credential configuration, and
 * Paperclip capability credentials are excluded.
 */
export function createSanitizedAwsAgentCoreEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
  isolatedHome: string,
): NodeJS.ProcessEnv {
  const source = environment ?? process.env;
  const result: NodeJS.ProcessEnv = { HOME: isolatedHome };
  for (const key of [
    "PATH",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "RUST_BACKTRACE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_AGENTCORE_ACCESS_KEY_ID",
    "AWS_AGENTCORE_SECRET_ACCESS_KEY",
    "AWS_AGENTCORE_SESSION_TOKEN",
    "AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX",
    "AWS_AGENTCORE_CREDENTIALS_REFRESH_URL",
    "AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER",
    "AWS_AGENTCORE_ENDPOINT_OVERRIDE",
    "PAPERCLIP_AGENTCORE_MCP_URL",
    "PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN",
    "PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT",
  ] as const) {
    if (typeof source[key] === "string") result[key] = source[key];
  }
  return result;
}

/**
 * Builds the sanitized environment visible to runnerd for Microsoft Foundry
 * hired custom application agents. Only the transient Foundry credential and
 * optional run-scoped Paperclip MCP callback binding enter the process env;
 * neither is ever written into managed-provider-state.json.
 */
export function createSanitizedAzureFoundryEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
  isolatedHome: string,
): NodeJS.ProcessEnv {
  const source = environment ?? process.env;
  const result: NodeJS.ProcessEnv = { HOME: isolatedHome };
  for (const key of [
    "PATH",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "RUST_BACKTRACE",
    "AZURE_FOUNDRY_BEARER_TOKEN",
    "AZURE_FOUNDRY_AUTH_MODE",
    "AZURE_FOUNDRY_TOKEN_REFRESH_URL",
    "AZURE_FOUNDRY_TOKEN_REFRESH_BEARER",
    "AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX",
    "PAPERCLIP_FOUNDRY_MCP_URL",
    "PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN",
    "PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT",
  ] as const) {
    if (typeof source[key] === "string") result[key] = source[key];
  }
  return result;
}
