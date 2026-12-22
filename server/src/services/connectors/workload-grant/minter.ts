import { canonicalResourceIndicator } from "../../tool-access/oauth/metadata.js";

export const JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const WORKLOAD_GRANT_PROFILE = "urn:ietf:params:oauth:grant-profile:wag";

const DEFAULT_TOKEN_LIFETIME_SECONDS = 300;
const MAX_CACHED_TOKENS = 1000;
const MAX_REFRESH_MARGIN_MS = 60_000;
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

const KNOWN_OAUTH_ERRORS = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope", "invalid_target", "server_error", "temporarily_unavailable",
]);

export type WorkloadGrantErrorCode =
  | "workload_grant_settings_invalid"
  | "workload_grant_not_trusted"
  | "workload_grant_refused"
  | "workload_grant_unsupported"
  | "workload_grant_unavailable";

export class WorkloadGrantError extends Error {
  constructor(
    readonly code: WorkloadGrantErrorCode,
    readonly status: number,
    message: string,
    readonly health: "degraded" | "error",
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = "WorkloadGrantError";
  }
}

export interface WorkloadGrantSettings {
  authorizationServerIssuer: string;
  tokenEndpoint: string;
  resource: string;
  trustedIssuer: string | null;
}

export type PostTokenRequest = (tokenEndpoint: string, body: URLSearchParams) => Promise<Response>;

export interface WorkloadGrantMintInput {
  companyId: string;
  connectionId: string;
  agentId: string | null;
  settings: WorkloadGrantSettings;
  postTokenRequest: PostTokenRequest;
  forceRefresh?: boolean;
}

export interface WorkloadGrantMinterOptions {
  signWorkloadGrant(input: {
    companyId: string;
    connectionId: string;
    agentId: string | null;
    audience: string;
    expectedIssuer: string | null;
  }): Promise<{ assertion: string; subject: string }>;
  now?: () => number;
}

type CachedToken = { accessToken: string; refreshAt: number };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export function isWorkloadGrantCallerRefusal(error: WorkloadGrantError): boolean {
  return error.code === "workload_grant_not_trusted" || error.code === "workload_grant_refused";
}

export const WORKLOAD_GRANT_CONFIG_KEY = "workloadGrant";

export function isWorkloadGrantConnection(connection: { transport: string; config: unknown }): boolean {
  return connection.transport === "mcp_remote"
    && Object.keys(asRecord(asRecord(connection.config)[WORKLOAD_GRANT_CONFIG_KEY])).length > 0;
}

export function withProtectedWorkloadGrantConfig(incoming: Record<string, unknown>, existing: unknown): Record<string, unknown> {
  const protectedConfig = { ...incoming };
  delete protectedConfig[WORKLOAD_GRANT_CONFIG_KEY];
  const saved = asRecord(existing)[WORKLOAD_GRANT_CONFIG_KEY];
  return saved === undefined ? protectedConfig : { ...protectedConfig, [WORKLOAD_GRANT_CONFIG_KEY]: saved };
}

export function workloadGrantSettings(connection: { config: unknown; credentialPolicy: string }): WorkloadGrantSettings {
  const config = asRecord(connection.config);
  const saved = asRecord(config[WORKLOAD_GRANT_CONFIG_KEY]);
  const authorizationServerIssuer = readHttpsUrl(saved.authorizationServerIssuer);
  const tokenEndpoint = readHttpsUrl(saved.tokenEndpoint);
  const resource = readHttpsUrl(saved.resource);
  const liveResource = typeof config.url === "string" ? canonicalResourceIndicator(config.url) : null;
  const boundToThisServer = resource !== null && liveResource === resource && connection.credentialPolicy === "shared";
  if (!authorizationServerIssuer || !tokenEndpoint || !boundToThisServer) {
    throw new WorkloadGrantError(
      "workload_grant_settings_invalid", 422,
      "This connection's workload identity settings are incomplete. Reconnect the server.", "error",
    );
  }
  const trustedIssuer = typeof saved.trustedIssuer === "string" ? saved.trustedIssuer : null;
  return { authorizationServerIssuer, tokenEndpoint, resource, trustedIssuer };
}

function errorForOAuthResponse(status: number, oauthError: string | undefined): WorkloadGrantError {
  if (oauthError === "invalid_grant") {
    return new WorkloadGrantError(
      "workload_grant_not_trusted", 403,
      "The authorization server did not accept this workload identity. Check that it trusts the Paperclip issuer and allows this workload, then try again.",
      "error", oauthError,
    );
  }
  if (oauthError === "invalid_target" || oauthError === "invalid_scope" || oauthError === "unauthorized_client") {
    return new WorkloadGrantError(
      "workload_grant_refused", 403,
      "The authorization server does not allow this workload to use this server.", "error", oauthError,
    );
  }
  if (oauthError === "unsupported_grant_type") {
    return new WorkloadGrantError(
      "workload_grant_unsupported", 422,
      "The authorization server does not accept workload authorization grants.", "error", oauthError,
    );
  }
  return new WorkloadGrantError(
    "workload_grant_unavailable", status >= 500 ? 503 : 502,
    "The authorization server could not issue a token. Try again.", "degraded", oauthError,
  );
}

async function readTokenResponse(response: Response): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const body = asRecord(await response.json().catch(() => null));
  if (!response.ok) {
    throw errorForOAuthResponse(response.status, typeof body.error === "string" && KNOWN_OAUTH_ERRORS.has(body.error) ? body.error : undefined);
  }
  const accessToken = body.access_token;
  const tokenType = body.token_type;
  if (typeof accessToken !== "string" || accessToken.length === 0
    || typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") {
    throw errorForOAuthResponse(502, undefined);
  }
  const expiresIn = body.expires_in;
  const expiresInSeconds = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : DEFAULT_TOKEN_LIFETIME_SECONDS;
  return { accessToken, expiresInSeconds };
}

export function createWorkloadGrantMinter(options: WorkloadGrantMinterOptions) {
  const now = options.now ?? Date.now;
  const tokens = new Map<string, CachedToken>();
  const inFlight = new Map<string, Promise<string>>();

  const cacheKey = (input: WorkloadGrantMintInput, subject: string) =>
    JSON.stringify([input.companyId, input.connectionId, subject, input.settings]);

  function remember(key: string, token: CachedToken) {
    tokens.delete(key);
    tokens.set(key, token);
    if (tokens.size > MAX_CACHED_TOKENS) tokens.delete(tokens.keys().next().value!);
  }

  async function exchange(input: WorkloadGrantMintInput): Promise<{ accessToken: string; refreshAt: number }> {
    const { assertion } = await options.signWorkloadGrant({
      companyId: input.companyId,
      connectionId: input.connectionId,
      agentId: input.agentId,
      audience: input.settings.authorizationServerIssuer,
      expectedIssuer: input.settings.trustedIssuer,
    });
    const body = new URLSearchParams({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion,
      resource: input.settings.resource,
    });
    const { accessToken, expiresInSeconds } = await readTokenResponse(
      await input.postTokenRequest(input.settings.tokenEndpoint, body),
    );
    const lifetimeMs = expiresInSeconds * 1000;
    const refreshMarginMs = Math.min(MAX_REFRESH_MARGIN_MS, lifetimeMs / 5);
    return { accessToken, refreshAt: now() + lifetimeMs - refreshMarginMs };
  }

  return {
    async authorization(input: WorkloadGrantMintInput): Promise<Record<string, string>> {
      const subjectKey = cacheKey(input, input.agentId ? `agent:${input.agentId}` : "connection");
      const cached = tokens.get(subjectKey);
      if (cached && !input.forceRefresh && cached.refreshAt > now()) {
        return { Authorization: `Bearer ${cached.accessToken}` };
      }
      let pending = inFlight.get(subjectKey);
      if (!pending || input.forceRefresh) {
        const exchanged: Promise<string> = exchange(input).then((token) => {
          remember(subjectKey, token);
          return token.accessToken;
        }).finally(() => {
          if (inFlight.get(subjectKey) === exchanged) inFlight.delete(subjectKey);
        });
        inFlight.set(subjectKey, exchanged);
        pending = exchanged;
      }
      return { Authorization: `Bearer ${await pending}` };
    },

    evict(companyId: string, connectionId: string) {
      const prefix = JSON.stringify([companyId, connectionId]).slice(0, -1);
      for (const key of tokens.keys()) if (key.startsWith(prefix)) tokens.delete(key);
    },
  };
}

export type WorkloadGrantMinter = ReturnType<typeof createWorkloadGrantMinter>;

const sharedMinters = new WeakMap<object, WorkloadGrantMinter>();

export function sharedWorkloadGrantMinter(
  owner: object,
  signWorkloadGrant: WorkloadGrantMinterOptions["signWorkloadGrant"],
): WorkloadGrantMinter {
  let minter = sharedMinters.get(owner);
  if (!minter) {
    minter = createWorkloadGrantMinter({ signWorkloadGrant });
    sharedMinters.set(owner, minter);
  }
  return minter;
}

export function workloadGrantTokenRequest(
  fetchGuarded: (url: string, init: RequestInit) => Promise<Response>,
): PostTokenRequest {
  return (tokenEndpoint, body) => fetchGuarded(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });
}
