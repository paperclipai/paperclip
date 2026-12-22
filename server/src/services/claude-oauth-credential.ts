
const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_REFRESH_MARGIN_MS = 2 * 60 * 60 * 1000;
export const CLAUDE_REFRESH_FORCE_MS = 5 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 60_000;

export interface StoredClaudeOauth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
  /** Set on a pair that a Paperclip refresh returned, so it already asked for the narrowed scope. */
  narrowed?: true;
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function pickStored(source: unknown): StoredClaudeOauth | null {
  if (!source || typeof source !== "object") return null;
  const oauth = source as Record<string, unknown>;
  if (!nonEmpty(oauth.accessToken) || !nonEmpty(oauth.refreshToken)) return null;
  if (typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)) return null;
  return {
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    expiresAt: oauth.expiresAt,
    ...(Array.isArray(oauth.scopes) ? { scopes: oauth.scopes.filter((scope): scope is string => typeof scope === "string") } : {}),
    ...(nonEmpty(oauth.subscriptionType) ? { subscriptionType: oauth.subscriptionType } : {}),
    ...(nonEmpty(oauth.rateLimitTier) ? { rateLimitTier: oauth.rateLimitTier } : {}),
    ...(oauth.narrowed === true ? { narrowed: true as const } : {}),
  };
}

export function parseStoredClaudeOauth(raw: string): StoredClaudeOauth | null {
  if (!raw.trimStart().startsWith("{")) return null;
  try {
    return pickStored((JSON.parse(raw) as { claudeAiOauth?: unknown } | null)?.claudeAiOauth);
  } catch {
    return null;
  }
}

export function serializeClaudeOauth(source: unknown): string | null {
  const stored = pickStored(source);
  return stored ? JSON.stringify({ claudeAiOauth: stored }) : null;
}

export function claudeAccessTokenOf(raw: string, stored = parseStoredClaudeOauth(raw)): string {
  // A legacy bare token may carry surrounding whitespace.
  return stored?.accessToken ?? raw.trim();
}

const CLAUDE_RUN_SCOPES = new Set(["user:inference", "user:sessions:claude_code"]);

export function claudeScopesAllowRun(stored: StoredClaudeOauth): boolean {
  // Inference must be granted, and every other scope must be known to be inference-safe.
  const scopes = stored.scopes ?? [];
  return scopes.includes("user:inference") && scopes.every(scope => CLAUDE_RUN_SCOPES.has(scope));
}

/** The broad login token's scopes; narrowing them again can help. Unknown extra scopes cannot be narrowed away. */
export function claudeScopesBroad(stored: StoredClaudeOauth): boolean {
  const scopes = stored.scopes;
  return !scopes?.includes("user:inference") || scopes.some(scope => scope === "user:profile" || scope.startsWith("org:"));
}

export function claudeRefreshDue(stored: StoredClaudeOauth, now = Date.now(), marginMs = CLAUDE_REFRESH_MARGIN_MS): boolean {
  // A sign-in that no refresh has narrowed yet is narrowed at once; a refresh result waits for the margin.
  return stored.expiresAt - marginMs <= now || claudeScopesBroad(stored) || (!stored.narrowed && !claudeScopesAllowRun(stored));
}

export class ClaudeOauthRefreshError extends Error {
  readonly rejected: boolean;
  constructor(message: string, rejected: boolean) {
    super(message);
    this.name = "ClaudeOauthRefreshError";
    this.rejected = rejected;
  }
}

export async function refreshClaudeOauth(
  stored: StoredClaudeOauth,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const response = await fetchImpl(CLAUDE_OAUTH_TOKEN_URL, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      scope: "user:inference",
    }),
  }).catch(() => { throw new ClaudeOauthRefreshError("Claude token refresh could not reach the provider", false); });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClaudeOauthRefreshError(
      `Claude token refresh failed with HTTP ${response.status}`,
      response.status === 400 || response.status === 401 || response.status === 403,
    );
  }
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!payload || !nonEmpty(payload.access_token) || typeof payload.expires_in !== "number" || !Number.isFinite(payload.expires_in) || !(payload.expires_in > 0) || payload.expires_in > 400 * 86400) {
    throw new ClaudeOauthRefreshError("Claude token refresh returned an unexpected response", false);
  }
  const granted = nonEmpty(payload.scope) ? payload.scope.split(/\s+/).filter(Boolean) : ["user:inference"];
  const next: StoredClaudeOauth = {
    ...stored,
    accessToken: payload.access_token,
    refreshToken: nonEmpty(payload.refresh_token) ? payload.refresh_token : stored.refreshToken,
    expiresAt: now() + payload.expires_in * 1000,
    scopes: granted,
    narrowed: true,
  };
  return JSON.stringify({ claudeAiOauth: next });
}
