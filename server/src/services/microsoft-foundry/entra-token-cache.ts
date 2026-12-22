import { createHash } from "node:crypto";
import { logger } from "../../middleware/logger.js";

export const FOUNDRY_AGENT_TOKEN_SCOPE = "https://ai.azure.com/.default";
export const FOUNDRY_INFERENCE_TOKEN_SCOPE =
  "https://cognitiveservices.azure.com/.default";
export const FOUNDRY_STORAGE_TOKEN_SCOPE =
  "https://storage.azure.com/.default";

export const DEFAULT_ENTRA_REFRESH_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS = 30 * 1000;
const DEFAULT_ENTRA_TOKEN_TIMEOUT_MS = 15_000;
const MAX_ENTRA_ERROR_BODY_BYTES = 4 * 1024;
const MAX_CACHE_ENTRIES = 1024;

const ENTRA_TENANT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRA_SCOPE_PATTERN = /^https:\/\/[a-z0-9.-]+\/[^\s]{1,200}$/i;

export interface EntraTokenRequest {
  companyId: string;
  connectionId: string;
  secretRevisionOrHash?: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
}

export interface CachedEntraToken {
  accessToken: string;
  expiresAtMs: number;
  acquiredAtMs: number;
}

export interface EntraTokenCacheOptions {
  fetch?: typeof fetch;
  now?: () => number;
  refreshWindowMs?: number;
  hardExpiryBufferMs?: number;
  timeoutMs?: number;
  /** Test-only override for Entra authority origin (never set from user input). */
  entraAuthorityOriginForTest?: string;
}

export class EntraTokenError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code: string }) {
    super(message);
    this.name = "EntraTokenError";
    this.status = options.status;
    this.code = options.code;
  }
}

export function hashSecretForTokenCache(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16);
}

async function readBoundedText(
  response: Response,
  limit = MAX_ENTRA_ERROR_BODY_BYTES,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

function sanitizeEntraError(
  status: number,
  rawBody: string,
  secretsToMask: readonly string[],
): string {
  let code = "";
  let description = "";
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: unknown;
      error_description?: unknown;
    };
    if (typeof parsed.error === "string") code = parsed.error.trim();
    if (typeof parsed.error_description === "string") {
      description = parsed.error_description.split(/\r?\n/)[0]?.trim() ?? "";
    }
  } catch {
    // Non-JSON upstream error body; omit raw HTML/text.
  }
  let message = code
    ? `Microsoft Entra token exchange failed (${status}, ${code})${description ? `: ${description.slice(0, 200)}` : ""}.`
    : `Microsoft Entra token exchange failed with HTTP ${status}.`;
  for (const secret of secretsToMask) {
    if (secret && secret.length >= 4 && message.includes(secret)) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
}

/**
 * Sleep-aware in-memory Entra ID client-credentials token cache.
 *
 * Zero `setInterval` loops: warm tokens are returned synchronously (0ms) and
 * tokens inside the proactive refresh window (default 5 min before expiry)
 * trigger a single deduplicated fire-and-forget async refresh while returning
 * the still-valid token immediately.
 */
export class EntraTokenCache {
  private readonly cache = new Map<string, CachedEntraToken>();
  private readonly inFlight = new Map<string, Promise<CachedEntraToken>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly refreshWindowMs: number;
  private readonly hardExpiryBufferMs: number;
  private readonly timeoutMs: number;
  private readonly authorityOrigin: string;

  constructor(options: EntraTokenCacheOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.refreshWindowMs =
      options.refreshWindowMs ?? DEFAULT_ENTRA_REFRESH_WINDOW_MS;
    this.hardExpiryBufferMs =
      options.hardExpiryBufferMs ?? DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ENTRA_TOKEN_TIMEOUT_MS;
    this.authorityOrigin = (
      options.entraAuthorityOriginForTest ?? "https://login.microsoftonline.com"
    ).replace(/\/+$/, "");
  }

  private buildCacheKey(req: EntraTokenRequest, scope: string): string {
    const secretHash = hashSecretForTokenCache(req.clientSecret);
    const revision = req.secretRevisionOrHash?.trim();
    return revision
      ? `${req.companyId}:${req.connectionId}:${revision}:${secretHash}:${scope}`
      : `${req.companyId}:${req.connectionId}:${secretHash}:${scope}`;
  }

  async getAccessToken(req: EntraTokenRequest): Promise<string> {
    const scope = req.scope?.trim() || FOUNDRY_AGENT_TOKEN_SCOPE;
    if (!ENTRA_TENANT_PATTERN.test(req.tenantId.trim())) {
      throw new EntraTokenError("Tenant ID must be a valid Entra tenant UUID.", {
        code: "invalid_tenant_id",
      });
    }
    if (!ENTRA_SCOPE_PATTERN.test(scope)) {
      throw new EntraTokenError("Invalid Entra token scope.", {
        code: "invalid_scope",
      });
    }
    if (!req.clientId.trim() || !req.clientSecret.trim()) {
      throw new EntraTokenError(
        "Entra Service Principal credentials are incomplete.",
        { code: "missing_credentials" },
      );
    }

    const key = this.buildCacheKey(req, scope);
    const nowMs = this.now();
    const cached = this.cache.get(key);

    if (cached && nowMs < cached.expiresAtMs - this.hardExpiryBufferMs) {
      if (nowMs >= cached.expiresAtMs - this.refreshWindowMs) {
        this.triggerBackgroundRefresh(key, req, scope);
      }
      return cached.accessToken;
    }

    const fresh = await this.fetchDeduplicated(key, req, scope);
    return fresh.accessToken;
  }

  invalidate(companyId: string, connectionId: string): void {
    const prefix = `${companyId}:${connectionId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  stats(): { cachedEntries: number; inFlightRefreshes: number } {
    return {
      cachedEntries: this.cache.size,
      inFlightRefreshes: this.inFlight.size,
    };
  }

  private triggerBackgroundRefresh(
    key: string,
    req: EntraTokenRequest,
    scope: string,
  ): void {
    if (this.inFlight.has(key)) return;
    void this.fetchDeduplicated(key, req, scope).catch((err: unknown) => {
      logger.warn(
        {
          companyId: req.companyId,
          connectionId: req.connectionId,
          scope,
          err: err instanceof Error ? err.message : String(err),
        },
        "Proactive background Microsoft Entra token refresh failed; keeping valid cached token until expiry",
      );
    });
  }

  private fetchDeduplicated(
    key: string,
    req: EntraTokenRequest,
    scope: string,
  ): Promise<CachedEntraToken> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.exchangeClientCredentials(req, scope)
      .then((token) => {
        if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(key)) {
          const oldestKey = this.cache.keys().next().value;
          if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(key, token);
        return token;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private async exchangeClientCredentials(
    req: EntraTokenRequest,
    scope: string,
  ): Promise<CachedEntraToken> {
    const tokenUrl = `${this.authorityOrigin}/${encodeURIComponent(req.tenantId.trim())}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: req.clientId.trim(),
      client_secret: req.clientSecret,
      scope,
    });

    let response: Response;
    try {
      response = await this.fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new EntraTokenError(
        timedOut
          ? "Timed out contacting Microsoft Entra ID for token exchange."
          : "Could not reach Microsoft Entra ID for token exchange.",
        { code: timedOut ? "entra_timeout" : "entra_network_error" },
      );
    }

    if (!response.ok) {
      const rawError = await readBoundedText(response);
      throw new EntraTokenError(
        sanitizeEntraError(response.status, rawError, [req.clientSecret]),
        {
          status: response.status,
          code:
            response.status === 400 ||
            response.status === 401 ||
            response.status === 403
              ? "entra_auth_rejected"
              : "entra_exchange_failed",
        },
      );
    }

    let payload: { access_token?: unknown; expires_in?: unknown };
    try {
      payload = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
    } catch {
      throw new EntraTokenError(
        "Microsoft Entra ID returned a malformed token response.",
        { status: response.status, code: "entra_invalid_response" },
      );
    }

    const accessToken =
      typeof payload.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      throw new EntraTokenError(
        "Microsoft Entra ID response did not contain an access_token.",
        { status: response.status, code: "entra_missing_access_token" },
      );
    }

    const rawExpiresIn =
      typeof payload.expires_in === "number"
        ? payload.expires_in
        : typeof payload.expires_in === "string"
          ? Number(payload.expires_in)
          : 3600;
    const expiresInSec =
      Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
        ? Math.min(rawExpiresIn, 86_400)
        : 3600;
    const acquiredAtMs = this.now();

    return {
      accessToken,
      acquiredAtMs,
      expiresAtMs: acquiredAtMs + expiresInSec * 1000,
    };
  }
}

export const defaultEntraTokenCache = new EntraTokenCache();
