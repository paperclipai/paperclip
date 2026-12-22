import { createHash } from "node:crypto";
import {
  ALLOWED_ENTRA_TOKEN_HOSTS,
  isAllowedEntraTokenEndpoint,
  type AzureFoundryDriverConfig,
} from "./config.js";

export const FOUNDRY_ENTRA_SCOPE = "https://ai.azure.com/.default";
export const AZURE_STORAGE_ENTRA_SCOPE = "https://storage.azure.com/.default";
const PROACTIVE_REFRESH_MARGIN_MS = 5 * 60 * 1000; // Refresh 5 min before expiry so hot turns pay 0ms auth!
const DEFAULT_TOKEN_TTL_MS = 55 * 60 * 1000;

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export type FetchLike = typeof fetch;

/**
 * In-memory Entra client_credentials token cache scoped by
 * (tenantId, clientId, secretHash, tokenEndpoint, scope).
 * Supports both Foundry data plane (`https://ai.azure.com/.default`) and
 * Azure Blob Storage (`https://storage.azure.com/.default`).
 * Uses in-flight request deduplication and proactive refresh ahead of expiry
 * so hot turns pay 0ms Entra OAuth round trips.
 *
 * Strictly event-driven (zero background polling intervals).
 */
export class EntraTokenCache {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<CachedToken>>();
  private readonly fetchFn?: FetchLike;
  private readonly nowMs: () => number;

  constructor(options?: { fetchFn?: FetchLike; nowMs?: () => number }) {
    this.fetchFn = options?.fetchFn;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  async getAccessToken(
    config: Pick<AzureFoundryDriverConfig, "tenantId" | "clientId" | "clientSecret" | "entraTokenEndpoint">,
    scope: string = FOUNDRY_ENTRA_SCOPE,
  ): Promise<string> {
    const tenantId = config.tenantId?.trim();
    const clientId = config.clientId?.trim();
    const clientSecret = config.clientSecret?.trim();
    if (!tenantId || !clientId || !clientSecret) {
      throw new Error(
        "Microsoft Foundry Entra Service Principal credentials (tenantId, clientId, clientSecret) are incomplete.",
      );
    }

    const customEndpoint = config.entraTokenEndpoint?.trim();
    if (customEndpoint && !isAllowedEntraTokenEndpoint(customEndpoint)) {
      throw new Error(
        `Refusing non-Entra token endpoint "${customEndpoint}"; allowed hosts: ${[...ALLOWED_ENTRA_TOKEN_HOSTS].join(", ")}.`,
      );
    }

    const tokenUrl =
      customEndpoint ||
      `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

    const key = createHash("sha256")
      .update(`${tokenUrl}\0${scope}\0${tenantId}\0${clientId}\0${clientSecret}`)
      .digest("hex");

    const now = this.nowMs();
    const existing = this.cache.get(key);
    if (existing) {
      if (now < existing.expiresAtMs - PROACTIVE_REFRESH_MARGIN_MS) {
        return existing.accessToken;
      }
      // Still valid but within proactive refresh window: return immediately (0ms hot path!)
      // and kick off a single one-shot refresh in the background without blocking this turn.
      if (now < existing.expiresAtMs - 15_000) {
        this.refreshInBackground(key, tokenUrl, clientId, clientSecret, scope);
        return existing.accessToken;
      }
    }

    const fresh = await this.fetchDeduped(key, tokenUrl, clientId, clientSecret, scope);
    return fresh.accessToken;
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  private refreshInBackground(
    key: string,
    tokenUrl: string,
    clientId: string,
    clientSecret: string,
    scope: string,
  ): void {
    if (this.inFlight.has(key)) return;
    void this.fetchDeduped(key, tokenUrl, clientId, clientSecret, scope).catch(() => {
      // Next call past expiry will surface any persistent auth error.
    });
  }

  private fetchDeduped(
    key: string,
    tokenUrl: string,
    clientId: string,
    clientSecret: string,
    scope: string,
  ): Promise<CachedToken> {
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope,
      });

      const fetchImpl = this.fetchFn ?? globalThis.fetch;
      const response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Entra token exchange failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
      }

      const payload = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
      if (typeof payload.access_token !== "string" || payload.access_token.length === 0) {
        throw new Error("Entra token response did not include access_token.");
      }

      const expiresInSeconds =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
          ? payload.expires_in
          : DEFAULT_TOKEN_TTL_MS / 1000;

      const entry: CachedToken = {
        accessToken: payload.access_token,
        expiresAtMs: this.nowMs() + expiresInSeconds * 1000,
      };
      this.cache.set(key, entry);
      return entry;
    })().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }
}

export const defaultEntraTokenCache = new EntraTokenCache();
