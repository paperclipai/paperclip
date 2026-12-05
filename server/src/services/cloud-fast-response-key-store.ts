import { createPrivateKey, sign } from "node:crypto";
import { FAST_RESPONSE_DEFAULT_MODEL, type AiConnectionMetadata } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  getCloudStackContext,
  isCloudManagedInstance,
  type CloudInstanceEnv,
} from "./cloud-instance.js";
import { onCloudRuntimeIdentityChange } from "./cloud-runtime-identity.js";

const DEFAULT_OPENROUTER_UPSTREAM_BASE = "https://openrouter.ai/api/v1";
const CLOUD_FAST_RESPONSE_KEY_PATH = "/v1/tenant/fast-response-key";

export const CLOUD_SPONSORED_FAST_RESPONSE_PROVIDER = "openrouter_fast_response" as const;
export const CLOUD_FAST_RESPONSE_SHORT_BACKOFF_MS = 60_000;
export const CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS = 15 * 60_000;
export const CLOUD_FAST_RESPONSE_FETCH_TIMEOUT_MS = 10_000;

interface CachedCloudFastResponseKey {
  apiKey: string;
  model: string;
  limitUsdCents: number;
  limitReset: "monthly";
  spentUsdCents: number;
  remainingUsdCents: number;
  fetchedAtMs: number;
}

export interface PreparedCloudSponsoredFastResponse {
  metadata: AiConnectionMetadata;
  credential: string;
  model: string;
  fetch: typeof fetch;
}

export interface CloudFastResponseKeyStoreOptions {
  env?: CloudInstanceEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  shortBackoffMs?: number;
  longCooldownMs?: number;
  fetchTimeoutMs?: number;
}

function readJsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeCloudFastResponseModel(model: unknown): string {
  if (typeof model !== "string") return FAST_RESPONSE_DEFAULT_MODEL;
  const trimmed = model.trim();
  if (!trimmed) return FAST_RESPONSE_DEFAULT_MODEL;
  const stripped = trimmed.startsWith("openrouter/")
    ? trimmed.slice("openrouter/".length).trim()
    : trimmed;
  return stripped || FAST_RESPONSE_DEFAULT_MODEL;
}

function buildCloudStackEd25519Headers(
  env: CloudInstanceEnv,
  method: string,
  pathname: string,
  stackId: string,
  nowMs: number,
): Record<string, string> | null {
  try {
    const signPrivateKey = env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim();
    if (!signPrivateKey) return null;
    const raw = Buffer.from(signPrivateKey, "base64url");
    if (raw.length !== 32) return null;
    const timestamp = String(Math.floor(nowMs / 1000));
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw]);
    const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    const payload = Buffer.from(`${method}\n${pathname}\n${stackId}\n${timestamp}`, "utf8");
    return {
      accept: "application/json",
      "content-type": "application/json",
      "x-paperclip-cloud-stack-id": stackId,
      "x-paperclip-cloud-stack-timestamp": timestamp,
      "x-paperclip-cloud-stack-signature": sign(null, payload, key).toString("base64url"),
    };
  } catch {
    return null;
  }
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/sk-or-[^\s"'`]+/gi, "[redacted]");
}

/**
 * Dedicated, RAM-only custody for a hosted stack's platform-sponsored
 * OpenRouter fast-response key (`POST /v1/tenant/fast-response-key`).
 *
 * Strictly isolated from `cloud-trial-key-store.ts` and `cloud-trial-proxy.ts`:
 * never touches trial quota, `work_requires_model`, `exhausted` gates, or
 * customer budgets. Every failure path returns `null` silently and uses
 * in-memory backoff/cooldown so monthly resets and canary flag flips recover
 * automatically without restarting the stack.
 */
export function createCloudFastResponseKeyStore(
  opts: CloudFastResponseKeyStoreOptions = {},
) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const shortBackoffMs = opts.shortBackoffMs ?? CLOUD_FAST_RESPONSE_SHORT_BACKOFF_MS;
  const longCooldownMs = opts.longCooldownMs ?? CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS;
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? CLOUD_FAST_RESPONSE_FETCH_TIMEOUT_MS;

  let cached: CachedCloudFastResponseKey | null = null;
  let cooldownUntilMs = 0;
  let generation = 0;
  let pendingUsageRefresh = false;
  let inflightFetch: Promise<CachedCloudFastResponseKey | null> | null = null;

  // Warm-pool stacks may claim an identity after boot; drop any pre-claim state.
  if (env === process.env) {
    onCloudRuntimeIdentityChange(() => {
      generation += 1;
      cached = null;
      cooldownUntilMs = 0;
      pendingUsageRefresh = false;
    });
  }

  function upstreamBaseUrl(): string {
    return (
      env.PAPERCLIP_CLOUD_FAST_RESPONSE_OPENROUTER_BASE_URL?.trim() ||
      DEFAULT_OPENROUTER_UPSTREAM_BASE
    ).replace(/\/+$/, "");
  }

  function enterCooldown(durationMs: number, invalidateCachedKey: boolean): void {
    if (invalidateCachedKey) {
      generation += 1;
      cached = null;
    }
    const nextUntil = now() + Math.max(0, durationMs);
    if (nextUntil > cooldownUntilMs) {
      cooldownUntilMs = nextUntil;
    }
  }

  function isInCooldown(): boolean {
    return cooldownUntilMs > now();
  }

  function getCachedModel(): string {
    return cached?.model ?? FAST_RESPONSE_DEFAULT_MODEL;
  }

  async function fetchKeyFromCloud(): Promise<CachedCloudFastResponseKey | null> {
    if (isInCooldown()) return null;
    if (cached?.apiKey) return cached;
    if (!isCloudManagedInstance(env)) return null;

    const context = getCloudStackContext(env);
    if (!context?.cloudOrigin || !context.stackId) {
      logger.debug(
        "Cloud fast-response key fetch skipped: missing stack context; backing off",
      );
      enterCooldown(shortBackoffMs, true);
      return null;
    }

    let url: URL;
    try {
      url = new URL(CLOUD_FAST_RESPONSE_KEY_PATH, context.cloudOrigin);
    } catch {
      logger.warn(
        { stackId: context.stackId },
        "Cloud fast-response key fetch skipped: invalid cloud origin; backing off",
      );
      enterCooldown(shortBackoffMs, true);
      return null;
    }

    const headers = buildCloudStackEd25519Headers(
      env,
      "POST",
      CLOUD_FAST_RESPONSE_KEY_PATH,
      context.stackId,
      now(),
    );
    if (!headers) {
      logger.debug(
        { stackId: context.stackId },
        "Cloud fast-response key fetch skipped: stack signing key unavailable; backing off",
      );
      enterCooldown(shortBackoffMs, true);
      return null;
    }

    if (inflightFetch) return inflightFetch;

    const requestGeneration = generation;
    const refreshUsage = pendingUsageRefresh;
    inflightFetch = (async (): Promise<CachedCloudFastResponseKey | null> => {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify(refreshUsage ? { refreshUsage: true } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
      } catch (err) {
        logger.debug(
          { stackId: context.stackId, error: safeErrorMessage(err) },
          "Cloud fast-response key request failed; entering short backoff",
        );
        enterCooldown(shortBackoffMs, true);
        return null;
      }

      if (!response.ok) {
        logger.warn(
          { status: response.status, stackId: context.stackId },
          "Cloud fast-response key request returned non-OK status; entering short backoff",
        );
        enterCooldown(shortBackoffMs, true);
        return null;
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        logger.warn(
          { stackId: context.stackId },
          "Cloud fast-response key response was not valid JSON; entering short backoff",
        );
        enterCooldown(shortBackoffMs, true);
        return null;
      }

      const payload = readJsonRecord(rawBody);
      const status = typeof payload.status === "string" ? payload.status : "";
      if (status === "ineligible" || status === "disabled" || status === "exhausted") {
        pendingUsageRefresh = false;
        logger.debug(
          {
            stackId: context.stackId,
            status,
            reason: typeof payload.reason === "string" ? payload.reason : undefined,
          },
          "Cloud fast-response key not active; entering cooldown",
        );
        enterCooldown(longCooldownMs, true);
        return null;
      }

      const apiKey =
        status === "active" && typeof payload.apiKey === "string"
          ? payload.apiKey.trim()
          : "";
      if (!apiKey) {
        logger.warn(
          { stackId: context.stackId, status },
          "Cloud fast-response key response missing usable apiKey; entering short backoff",
        );
        enterCooldown(shortBackoffMs, true);
        return null;
      }

      if (generation !== requestGeneration) {
        return null;
      }

      pendingUsageRefresh = false;

      const limitUsdCents =
        typeof payload.limitUsdCents === "number" && Number.isFinite(payload.limitUsdCents)
          ? Math.max(0, Math.round(payload.limitUsdCents))
          : 0;
      const spentUsdCents =
        typeof payload.spentUsdCents === "number" && Number.isFinite(payload.spentUsdCents)
          ? Math.max(0, Math.round(payload.spentUsdCents))
          : 0;
      const remainingUsdCents =
        typeof payload.remainingUsdCents === "number" && Number.isFinite(payload.remainingUsdCents)
          ? Math.max(0, Math.round(payload.remainingUsdCents))
          : Math.max(0, limitUsdCents - spentUsdCents);

      cached = {
        apiKey,
        model: normalizeCloudFastResponseModel(payload.defaultModel),
        limitUsdCents,
        limitReset: "monthly",
        spentUsdCents,
        remainingUsdCents,
        fetchedAtMs: now(),
      };
      cooldownUntilMs = 0;
      return cached;
    })()
      .catch((err) => {
        logger.debug(
          { stackId: context.stackId, error: safeErrorMessage(err) },
          "Cloud fast-response key fetch encountered unexpected error; entering short backoff",
        );
        enterCooldown(shortBackoffMs, true);
        return null;
      })
      .finally(() => {
        inflightFetch = null;
      });

    return inflightFetch;
  }

  /**
   * Lazily prepares the RAM-only OpenRouter credential + guarded fetch wrapper
   * for a single platform-sponsored fast response. Returns `null` silently on
   * any error, cooldown, ineligibility, or cap exhaustion.
   */
  async function prepareFastResponse(): Promise<PreparedCloudSponsoredFastResponse | null> {
    const keyState = await fetchKeyFromCloud();
    if (!keyState) return null;

    const upstreamBase = upstreamBaseUrl();
    const guardedFetch: typeof fetch = async (url, init) => {
      const rawUrl =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      const targetUrl = rawUrl.startsWith(DEFAULT_OPENROUTER_UPSTREAM_BASE)
        ? `${upstreamBase}${rawUrl.slice(DEFAULT_OPENROUTER_UPSTREAM_BASE.length)}`
        : url;

      const response = await fetchImpl(targetUrl, init);
      if (
        response.status === 401 ||
        response.status === 402 ||
        response.status === 403 ||
        response.status === 429
      ) {
        logger.debug(
          { status: response.status },
          "OpenRouter rejected cloud fast-response key; invalidating cache and entering cooldown",
        );
        pendingUsageRefresh = true;
        enterCooldown(longCooldownMs, true);
      }
      return response;
    };

    return {
      metadata: {
        provider: "openrouter",
        method: "api_key",
      },
      credential: keyState.apiKey,
      model: keyState.model,
      fetch: guardedFetch,
    };
  }

  return {
    isInCooldown,
    getCachedModel,
    prepareFastResponse,
    _resetForTests: () => {
      generation += 1;
      cached = null;
      cooldownUntilMs = 0;
      pendingUsageRefresh = false;
      inflightFetch = null;
    },
  };
}

export type CloudFastResponseKeyStore = ReturnType<
  typeof createCloudFastResponseKeyStore
>;

let defaultKeyStore: CloudFastResponseKeyStore | null = null;

export function setDefaultCloudFastResponseKeyStore(
  store: CloudFastResponseKeyStore,
): void {
  defaultKeyStore = store;
}

export function getDefaultCloudFastResponseKeyStore(): CloudFastResponseKeyStore {
  if (!defaultKeyStore) {
    defaultKeyStore = createCloudFastResponseKeyStore();
  }
  return defaultKeyStore;
}
