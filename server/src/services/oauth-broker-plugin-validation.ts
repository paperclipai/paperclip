import {
  ASANA_CONNECTOR_SCOPES,
  BUFFER_CONNECTOR_SCOPES,
  DREAMDATA_CONNECTOR_SCOPES,
  GITHUB_CONNECTOR_PROFILES,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  LINKEDIN_CONNECTOR_SCOPES,
  SLACK_MANAGER_SCOPES,
  googleWorkspaceSubmittedScopesIn,
  isAsanaConnectorProfileId,
  isBufferConnectorProfileId,
  isDreamdataConnectorProfileId,
  isGitHubConnectorProfileId,
  isGoogleWorkspaceConnectorProfileId,
  isGoogleWorkspaceScopeGrant,
  isLinkedInConnectorProfileId,
  type ToolOAuthHandoff,
} from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  oauthBrokerErrorData,
  type OAuthBrokerCredentialsPayload,
  type OAuthBrokerMcpRelayCallbackPayload,
} from "@paperclipai/plugin-sdk";
import { isLoopbackHost } from "../url-utils.js";
import {
  PaperclipCloudConnectorError,
  type PaperclipCloudConnectorEnvironment,
  type PaperclipCloudConnectorProfileId,
  type PaperclipCloudConnectorProvider,
  type SealedConnectorCredentials,
} from "./paperclip-cloud-connector.js";
import type {
  PaperclipCloudMcpOAuthRelayConfig,
  PaperclipCloudMcpOAuthRelaySession,
  SealedMcpOAuthRelayCallback,
} from "./paperclip-cloud-mcp-oauth-relay.js";

const VALID_ENVIRONMENTS = new Set<PaperclipCloudConnectorEnvironment>([
  "development",
  "test",
  "staging",
  "production",
]);

const ALLOWLISTED_BROKER_ERROR_CODES = new Set([
  "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED",
  "CONNECTOR_BAD_RESPONSE",
  "CONNECTOR_CONFIG_INVALID",
  "CONNECTOR_CONFIG_INCOMPLETE",
  "CONNECTOR_BINDING_MISMATCH",
  "REAUTHORIZATION_REQUIRED",
]);

const ALLOWLISTED_BROKER_REASONS = new Set([
  "RETURN_ORIGIN_NOT_ENROLLED",
  "INVALID_RETURN_URI",
  "INVALID_REQUEST",
  "UNKNOWN_INSTANCE",
  "INSTANCE_APPROVAL_REQUIRED",
  "INSTANCE_SUSPENDED",
  "ENVIRONMENT_MISMATCH",
  "PROFILE_NOT_AVAILABLE",
  "PROFILE_NOT_ELIGIBLE",
  "CLAIM_NOT_AVAILABLE",
  "REQUEST_EXPIRED",
  "REQUEST_REPLAYED",
  "SIGNATURE_REJECTED",
  "AUDIENCE_MISMATCH",
  "OPERATION_MISMATCH",
  "PAYLOAD_MISMATCH",
  "MALFORMED_REQUEST",
  "UNSUPPORTED_ALGORITHM",
  "RATE_LIMITED",
  "PROVIDER_OPERATION_FAILED",
  "PROVIDER_REAUTHORIZATION_REQUIRED",
  "REVOCATION_NOT_AVAILABLE",
  "PROVIDER_CLOUD_ONLY",
  "UNREADABLE_RESPONSE",
  "UNKNOWN_BROKER_ERROR",
]);

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return false;
  }
  return true;
}

function sameStringSet(value: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(value)
    && value.every((item) => typeof item === "string")
    && value.length === expected.length
    && expected.every((item) => value.includes(item))
  );
}

function isConnectorProfileId(value: string): value is PaperclipCloudConnectorProfileId {
  return (
    value === "tailscale.tailnet"
    || value === "slack.manager"
    || isGoogleWorkspaceConnectorProfileId(value)
    || isGitHubConnectorProfileId(value)
    || isAsanaConnectorProfileId(value)
    || isBufferConnectorProfileId(value)
    || isDreamdataConnectorProfileId(value)
    || isLinkedInConnectorProfileId(value)
  );
}

function profileDefinition(profile: PaperclipCloudConnectorProfileId): {
  provider: PaperclipCloudConnectorProvider;
  scopes: readonly string[];
} {
  if (profile === "tailscale.tailnet") return { provider: "tailscale", scopes: ["auth_keys:create:once"] };
  if (profile === "slack.manager") return { provider: "slack", scopes: SLACK_MANAGER_SCOPES };
  if (profile === "github.bot") return { provider: "github", scopes: [] };
  if (isAsanaConnectorProfileId(profile)) return { provider: "asana", scopes: ASANA_CONNECTOR_SCOPES };
  if (isBufferConnectorProfileId(profile)) return { provider: "buffer", scopes: BUFFER_CONNECTOR_SCOPES };
  if (isDreamdataConnectorProfileId(profile)) return { provider: "dreamdata", scopes: DREAMDATA_CONNECTOR_SCOPES };
  if (isLinkedInConnectorProfileId(profile)) return { provider: "linkedin", scopes: LINKEDIN_CONNECTOR_SCOPES };
  if (isGitHubConnectorProfileId(profile)) return { provider: "github", scopes: GITHUB_CONNECTOR_PROFILES[profile].scopes };
  return { provider: "google", scopes: GOOGLE_WORKSPACE_CONNECTOR_PROFILES[profile].scopes };
}

function isExpectedProviderAuthorizationUrl(
  profile: PaperclipCloudConnectorProfileId,
  url: URL,
): boolean {
  if (profile === "tailscale.tailnet") return url.origin === "https://login.tailscale.com" && url.pathname === "/a/oauth_authorize";
  if (profile === "slack.manager") return url.origin === "https://slack.com" && url.pathname === "/oauth/v2/authorize";
  if (isAsanaConnectorProfileId(profile)) return url.origin === "https://app.asana.com" && url.pathname === "/-/oauth_authorize";
  if (isBufferConnectorProfileId(profile)) return url.origin === "https://auth.buffer.com" && url.pathname === "/auth";
  if (isDreamdataConnectorProfileId(profile)) return url.origin === "https://authenticate.dreamdata.io" && url.pathname === "/oauth/2.1/authorize";
  if (isLinkedInConnectorProfileId(profile)) return url.origin === "https://www.linkedin.com" && url.pathname === "/oauth/v2/authorization";
  if (isGitHubConnectorProfileId(profile)) return url.origin === "https://github.com" && url.pathname === "/login/oauth/authorize";
  return url.origin === "https://accounts.google.com" && url.pathname === "/o/oauth2/v2/auth";
}

function validateBrokerBaseUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid broker URL", "CONNECTOR_BAD_RESPONSE");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid broker URL", "CONNECTOR_BAD_RESPONSE");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if ((!isHttps && !isLoopbackHttp) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid broker URL", "CONNECTOR_BAD_RESPONSE");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/+$/, "");
}

/** Must match `MAX_HANDOFF_PATH_LENGTH` in `ui/src/lib/oauthHandoff.ts`. */
export const MAX_OAUTH_HANDOFF_PATH_LENGTH = 256;

const ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeIsoTimestamp(value: unknown, errorMessage: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value || !ISO_8601_TIMESTAMP_RE.test(value)) {
    throw new PaperclipCloudConnectorError(errorMessage, "CONNECTOR_BAD_RESPONSE");
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new PaperclipCloudConnectorError(errorMessage, "CONNECTOR_BAD_RESPONSE");
  }
  return new Date(parsed).toISOString();
}

function normalizeNullableIsoTimestamp(value: unknown, errorMessage: string): string | null {
  if (value === null) return null;
  return normalizeIsoTimestamp(value, errorMessage);
}

function validateSameOriginRelativePath(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > MAX_OAUTH_HANDOFF_PATH_LENGTH
    || !value.startsWith("/")
    || value.startsWith("//")
    || value.includes("\\")
    || value.includes("..")
    || /[\u0000-\u0020\u007f\s#?]/.test(value)
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid handoff path", "CONNECTOR_BAD_RESPONSE");
  }
  try {
    const resolved = new URL(value, "https://paperclip.invalid");
    if (
      resolved.origin !== "https://paperclip.invalid"
      || resolved.pathname !== value
      || resolved.username
      || resolved.password
      || resolved.search
      || resolved.hash
    ) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid handoff path", "CONNECTOR_BAD_RESPONSE");
    }
  } catch (error) {
    if (error instanceof PaperclipCloudConnectorError) throw error;
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid handoff path", "CONNECTOR_BAD_RESPONSE");
  }
  return value;
}

function validateCleanHttpsUrl(raw: unknown, allowLoopbackOrigin?: string | null): URL {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid URL", "CONNECTOR_BAD_RESPONSE");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid URL", "CONNECTOR_BAD_RESPONSE");
  }
  const allowedLoopback =
    allowLoopbackOrigin
    && parsed.origin === allowLoopbackOrigin
    && parsed.protocol === "http:"
    && isLoopbackHost(parsed.hostname);
  if ((parsed.protocol !== "https:" && !allowedLoopback) || parsed.username || parsed.password || parsed.hash) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid URL", "CONNECTOR_BAD_RESPONSE");
  }
  return parsed;
}

export interface NormalizedBrokerStatus {
  configured: boolean;
  status: "active" | "suspended" | "removed" | "unconfigured" | "unavailable";
  confirmed: boolean;
  transientFailure: boolean;
  brokerBaseUrl: string | null;
  brokerOrigin: string | null;
  capabilities: PaperclipCloudConnectorProfileId[];
  mcpOAuthRelay: PaperclipCloudMcpOAuthRelayConfig | null;
  slackManagerAppId: string | null;
  instanceIdentity: Readonly<{ instanceId: string; environment: PaperclipCloudConnectorEnvironment }> | null;
}

export function normalizeStatusResult(raw: unknown): NormalizedBrokerStatus {
  if (!isSafeRecord(raw) || typeof raw.configured !== "boolean") {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid status", "CONNECTOR_BAD_RESPONSE");
  }
  const status = raw.status;
  if (
    status !== "active"
    && status !== "suspended"
    && status !== "removed"
    && status !== "unconfigured"
    && status !== "unavailable"
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid status", "CONNECTOR_BAD_RESPONSE");
  }
  const brokerBaseUrl = validateBrokerBaseUrl(raw.brokerBaseUrl);
  const brokerOrigin = brokerBaseUrl ? new URL(brokerBaseUrl).origin : null;
  const rawCapabilities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  const capabilities = [
    ...new Set(
      rawCapabilities.flatMap((value) =>
        typeof value === "string" && isConnectorProfileId(value) ? [value] : [],
      ),
    ),
  ];

  let mcpOAuthRelay: PaperclipCloudMcpOAuthRelayConfig | null = null;
  if (raw.mcpOAuthRelay !== undefined && raw.mcpOAuthRelay !== null) {
    if (
      isSafeRecord(raw.mcpOAuthRelay)
      && (raw.mcpOAuthRelay.version === undefined || raw.mcpOAuthRelay.version === 1)
      && typeof raw.mcpOAuthRelay.callbackUrl === "string"
    ) {
      try {
        const callbackUrl = validateCleanHttpsUrl(raw.mcpOAuthRelay.callbackUrl, brokerOrigin);
        if (!callbackUrl.search && (!brokerOrigin || callbackUrl.origin === brokerOrigin)) {
          let clientMetadataUrl: string | null = null;
          if (typeof raw.mcpOAuthRelay.clientMetadataUrl === "string") {
            const metadataUrl = validateCleanHttpsUrl(raw.mcpOAuthRelay.clientMetadataUrl, brokerOrigin);
            if (!metadataUrl.search && (!brokerOrigin || metadataUrl.origin === brokerOrigin)) {
              clientMetadataUrl = metadataUrl.toString();
            }
          }
          mcpOAuthRelay = { version: 1, callbackUrl: callbackUrl.toString(), clientMetadataUrl };
        }
      } catch {
        mcpOAuthRelay = null;
      }
    }
  }

  const slackManagerAppId =
    typeof raw.slackManagerAppId === "string" && /^A[A-Z0-9]+$/.test(raw.slackManagerAppId)
      ? raw.slackManagerAppId
      : null;

  let instanceIdentity: Readonly<{ instanceId: string; environment: PaperclipCloudConnectorEnvironment }> | null = null;
  if (raw.instanceIdentity !== undefined && raw.instanceIdentity !== null) {
    if (
      !isSafeRecord(raw.instanceIdentity)
      || typeof raw.instanceIdentity.instanceId !== "string"
      || raw.instanceIdentity.instanceId.length === 0
      || typeof raw.instanceIdentity.environment !== "string"
      || !VALID_ENVIRONMENTS.has(raw.instanceIdentity.environment as PaperclipCloudConnectorEnvironment)
    ) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid instance identity", "CONNECTOR_BAD_RESPONSE");
    }
    instanceIdentity = Object.freeze({
      instanceId: raw.instanceIdentity.instanceId,
      environment: raw.instanceIdentity.environment as PaperclipCloudConnectorEnvironment,
    });
  }

  const transientFailure = raw.transientFailure === true;
  return {
    configured: raw.configured,
    status,
    confirmed: raw.confirmed === undefined ? (!transientFailure && status === "active") : raw.confirmed === true,
    transientFailure,
    brokerBaseUrl,
    brokerOrigin,
    capabilities,
    mcpOAuthRelay,
    slackManagerAppId,
    instanceIdentity,
  };
}

function matchesDeclaredBrokerConfirmationUrl(
  authUrl: URL,
  brokerOrigin: string | null,
  brokerBaseUrl: string | null,
): boolean {
  if (!brokerOrigin || authUrl.origin !== brokerOrigin) return false;
  if (!authUrl.pathname.startsWith("/") || authUrl.pathname.length <= 1) return false;
  if (brokerBaseUrl) {
    const basePath = new URL(brokerBaseUrl).pathname.replace(/\/+$/, "");
    if (basePath.length > 0 && authUrl.pathname !== basePath && !authUrl.pathname.startsWith(`${basePath}/`)) {
      return false;
    }
  }
  return true;
}

export function normalizeStartAuthorizationResult(
  raw: unknown,
  profile: PaperclipCloudConnectorProfileId,
  broker: string | null | { brokerOrigin: string | null; brokerBaseUrl?: string | null },
): { authorizationUrl: string; expiresAt: string; handoff?: ToolOAuthHandoff } {
  const brokerOrigin = typeof broker === "string" || broker === null ? broker : broker.brokerOrigin;
  const brokerBaseUrl = typeof broker === "string" || broker === null ? null : (broker.brokerBaseUrl ?? null);
  if (!isSafeRecord(raw) || typeof raw.authorizationUrl !== "string" || typeof raw.expiresAt !== "string") {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid authorization session", "CONNECTOR_BAD_RESPONSE");
  }
  if (!Number.isFinite(Date.parse(raw.expiresAt))) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid session expiry", "CONNECTOR_BAD_RESPONSE");
  }
  const authUrl = validateCleanHttpsUrl(raw.authorizationUrl, brokerOrigin);
  const matchesBrokerConfirm = matchesDeclaredBrokerConfirmationUrl(authUrl, brokerOrigin, brokerBaseUrl);
  const matchesProvider = authUrl.protocol === "https:" && isExpectedProviderAuthorizationUrl(profile, authUrl);
  if (!matchesBrokerConfirm && !matchesProvider) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid authorization URL", "CONNECTOR_BAD_RESPONSE");
  }

  let handoff: ToolOAuthHandoff | undefined;
  if (raw.handoff !== undefined) {
    if (!isSafeRecord(raw.handoff)) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
    }
    const kind = raw.handoff.kind;
    const session = raw.handoff.session;
    if (
      (kind !== "paperclip_cloud" && kind !== "tenant_background")
      || typeof session !== "string"
      || session.length < 16
      || session.length > 512
      || !/^[A-Za-z0-9_-]+$/.test(session)
    ) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid handoff", "CONNECTOR_BAD_RESPONSE");
    }
    const handoffPath = validateSameOriginRelativePath(raw.handoff.handoffPath);
    const reauthPath = validateSameOriginRelativePath(raw.handoff.reauthPath);
    handoff = {
      kind,
      session,
      ...(handoffPath !== undefined ? { handoffPath } : {}),
      ...(reauthPath !== undefined ? { reauthPath } : {}),
    };
  }

  return {
    authorizationUrl: authUrl.toString(),
    expiresAt: raw.expiresAt,
    ...(handoff ? { handoff } : {}),
  };
}

export function normalizeMcpRelaySessionResult(
  raw: unknown,
  expected: {
    brokerOrigin: string | null;
    expectedCallbackUrl?: string | null;
  },
): PaperclipCloudMcpOAuthRelaySession {
  if (!isSafeRecord(raw)) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
  }
  if (
    typeof raw.state !== "string"
    || raw.state.length < 16
    || raw.state.length > 512
    || !/^[A-Za-z0-9_-]+$/.test(raw.state)
    || typeof raw.expiresAt !== "string"
    || !Number.isFinite(Date.parse(raw.expiresAt))
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
  }
  const callbackUrl = validateCleanHttpsUrl(raw.callbackUrl, expected.brokerOrigin);
  if (callbackUrl.search) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
  }
  if (expected.expectedCallbackUrl && callbackUrl.toString() !== expected.expectedCallbackUrl) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
  }
  if (expected.brokerOrigin && callbackUrl.origin !== expected.brokerOrigin) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid OAuth relay session", "CONNECTOR_BAD_RESPONSE");
  }
  return {
    state: raw.state,
    callbackUrl: callbackUrl.toString(),
    expiresAt: raw.expiresAt,
  };
}

export function normalizeCredentialsPayload(
  raw: unknown,
  expected: {
    subject: string;
    companyId: string;
    profile: PaperclipCloudConnectorProfileId;
    instanceIdentity?: Readonly<{ instanceId: string; environment: PaperclipCloudConnectorEnvironment }> | null;
  },
): SealedConnectorCredentials {
  if (!isSafeRecord(raw)) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned invalid credentials", "CONNECTOR_BAD_RESPONSE");
  }
  const definition = profileDefinition(expected.profile);
  const candidate = raw as Partial<OAuthBrokerCredentialsPayload>;
  if (
    candidate.v !== 1
    || typeof candidate.accessToken !== "string"
    || candidate.accessToken.length === 0
    || !(candidate.refreshToken === null || typeof candidate.refreshToken === "string")
    || typeof candidate.tokenType !== "string"
    || !Array.isArray(candidate.scopes)
    || !candidate.scopes.every((scope) => typeof scope === "string")
    || typeof candidate.subject !== "string"
    || typeof candidate.companyId !== "string"
    || typeof candidate.instanceId !== "string"
    || candidate.instanceId.length === 0
    || typeof candidate.environment !== "string"
    || !VALID_ENVIRONMENTS.has(candidate.environment as PaperclipCloudConnectorEnvironment)
    || !(candidate.appSlug === undefined || (typeof candidate.appSlug === "string" && /^[a-z0-9-]{1,100}$/.test(candidate.appSlug)))
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned invalid credentials", "CONNECTOR_BAD_RESPONSE");
  }
  const accessTokenExpiresAt = normalizeNullableIsoTimestamp(
    candidate.accessTokenExpiresAt,
    "OAuth broker plugin returned an invalid access token expiry",
  );
  const refreshTokenExpiresAt = normalizeNullableIsoTimestamp(
    candidate.refreshTokenExpiresAt,
    "OAuth broker plugin returned an invalid refresh token expiry",
  );
  if (
    expected.instanceIdentity
    && (
      candidate.instanceId !== expected.instanceIdentity.instanceId
      || candidate.environment !== expected.instanceIdentity.environment
    )
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker credential instance identity did not match", "CONNECTOR_BAD_RESPONSE");
  }
  if (
    candidate.subject !== expected.subject
    || candidate.companyId !== expected.companyId
    || candidate.provider !== definition.provider
    || candidate.profile !== expected.profile
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker credential binding did not match", "CONNECTOR_BINDING_MISMATCH");
  }
  const scopes = expected.profile === "workspace.all"
    ? googleWorkspaceSubmittedScopesIn(candidate.scopes)
    : [...candidate.scopes];
  if (
    !(expected.profile === "workspace.all"
      ? isGoogleWorkspaceScopeGrant(scopes)
      : sameStringSet(scopes, definition.scopes))
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker scope grant did not match", "REAUTHORIZATION_REQUIRED");
  }

  let slackManager: SealedConnectorCredentials["slackManager"];
  if (candidate.slackManager !== undefined) {
    if (
      !isSafeRecord(candidate.slackManager)
      || typeof candidate.slackManager.appId !== "string"
      || typeof candidate.slackManager.workspaceId !== "string"
      || typeof candidate.slackManager.workspaceName !== "string"
      || typeof candidate.slackManager.userId !== "string"
    ) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin returned invalid Slack manager metadata", "CONNECTOR_BAD_RESPONSE");
    }
    slackManager = {
      appId: candidate.slackManager.appId,
      workspaceId: candidate.slackManager.workspaceId,
      workspaceName: candidate.slackManager.workspaceName,
      userId: candidate.slackManager.userId,
    };
  }

  return {
    v: 1,
    accessToken: candidate.accessToken,
    refreshToken: candidate.refreshToken,
    tokenType: candidate.tokenType,
    accessTokenExpiresAt,
    refreshTokenExpiresAt,
    scopes,
    subject: candidate.subject,
    companyId: candidate.companyId,
    instanceId: candidate.instanceId,
    environment: candidate.environment as PaperclipCloudConnectorEnvironment,
    provider: definition.provider,
    profile: expected.profile,
    ...(candidate.appSlug !== undefined ? { appSlug: candidate.appSlug } : {}),
    ...(slackManager ? { slackManager } : {}),
  };
}

export function normalizeMcpRelayCallbackPayload(
  raw: unknown,
  expected: {
    subject: string;
    companyId: string;
    brokerOrigin: string | null;
    expectedCallbackUrl?: string | null;
    instanceIdentity?: Readonly<{ instanceId: string; environment: PaperclipCloudConnectorEnvironment }> | null;
  },
): SealedMcpOAuthRelayCallback {
  if (!isSafeRecord(raw)) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid relay callback", "CONNECTOR_BAD_RESPONSE");
  }
  const candidate = raw as Partial<OAuthBrokerMcpRelayCallbackPayload>;
  if (
    typeof candidate.instanceId !== "string"
    || candidate.instanceId.length === 0
    || typeof candidate.environment !== "string"
    || !VALID_ENVIRONMENTS.has(candidate.environment as PaperclipCloudConnectorEnvironment)
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid relay callback", "CONNECTOR_BAD_RESPONSE");
  }
  const redirectUrl = validateCleanHttpsUrl(candidate.redirectUri, expected.brokerOrigin);
  if (
    redirectUrl.search
    || (expected.expectedCallbackUrl && redirectUrl.toString() !== expected.expectedCallbackUrl)
    || (expected.brokerOrigin && redirectUrl.origin !== expected.brokerOrigin)
    || (expected.instanceIdentity && (
      candidate.instanceId !== expected.instanceIdentity.instanceId
      || candidate.environment !== expected.instanceIdentity.environment
    ))
    || candidate.v !== 1
    || candidate.kind !== "mcp_oauth_callback"
    || candidate.subject !== expected.subject
    || candidate.companyId !== expected.companyId
    || candidate.provider !== "mcp"
    || candidate.profile !== "mcp.oauth_relay"
    || !sameStringSet(candidate.scopes, [])
    || (candidate.code !== undefined && (typeof candidate.code !== "string" || candidate.code.length === 0 || candidate.code.length > 4_096))
    || (candidate.error !== undefined && (typeof candidate.error !== "string" || candidate.error.length === 0 || candidate.error.length > 200))
    || (candidate.iss !== undefined && (typeof candidate.iss !== "string" || candidate.iss.length === 0 || candidate.iss.length > 2_048))
  ) {
    throw new PaperclipCloudConnectorError("OAuth broker plugin returned an invalid relay callback", "CONNECTOR_BAD_RESPONSE");
  }
  return {
    v: 1,
    kind: "mcp_oauth_callback",
    redirectUri: redirectUrl.toString(),
    ...(candidate.code !== undefined ? { code: candidate.code } : {}),
    ...(candidate.error !== undefined ? { error: candidate.error } : {}),
    ...(candidate.iss !== undefined ? { iss: candidate.iss } : {}),
    subject: candidate.subject,
    companyId: candidate.companyId,
    instanceId: candidate.instanceId,
    environment: candidate.environment,
    provider: "mcp",
    profile: "mcp.oauth_relay",
    scopes: [],
  };
}

export function mapWorkerRpcError(error: unknown): PaperclipCloudConnectorError {
  if (error instanceof PaperclipCloudConnectorError) return error;
  if (error instanceof JsonRpcCallError) {
    if (error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE) {
      return new PaperclipCloudConnectorError("OAuth broker plugin is unavailable", "CONNECTOR_UNAVAILABLE");
    }
    const data = oauthBrokerErrorData(error.data);
    if (data && ALLOWLISTED_BROKER_ERROR_CODES.has(data.brokerErrorCode)) {
      const reason = data.brokerReason && ALLOWLISTED_BROKER_REASONS.has(data.brokerReason)
        ? data.brokerReason
        : undefined;
      return new PaperclipCloudConnectorError(
        `OAuth broker rejected the request (code=${data.brokerErrorCode}${reason ? `, reason=${reason}` : ""})`,
        data.brokerErrorCode,
        data.status,
        data.retryAt,
        reason,
      );
    }
    return new PaperclipCloudConnectorError("OAuth broker plugin call failed", "CONNECTOR_REQUEST_FAILED");
  }
  return new PaperclipCloudConnectorError("OAuth broker plugin is unavailable", "CONNECTOR_UNAVAILABLE");
}
