import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { cloudStackAuthConfigFromEnv, type CloudStackEnvironment } from "./cloud-stack-jws.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export type WebhookBrokerIdentity = Readonly<{
  instanceId: string;
  environment: CloudStackEnvironment;
}>;

export type WebhookBrokerIdentityResolution = {
  identity: WebhookBrokerIdentity | null;
  /** True when the identity RPC failed transiently (timeout, 5xx, transport) rather than returning empty/unsupported. */
  transientFailure: boolean;
  /** Earliest timestamp (ms) when a cached failed probe expires and can be retried. */
  retryAtMs?: number;
  /** Normalized transient error from the failed identity probe, if any. */
  error?: unknown;
};

export interface WebhookBrokerIdentityPluginRef {
  pluginId: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
}

const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);
const IDENTITY_CACHE_TTL_MS = 60_000;
const IDENTITY_FAILURE_TTL_MS = 15_000;
const PERMANENT_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

type CachedIdentityEntry = {
  processToken: symbol | null;
  identity: WebhookBrokerIdentity | null;
  transientFailure: boolean;
  error?: unknown;
  expiresAt: number;
};

type InFlightIdentityProbe = {
  processToken: symbol | null;
  promise: Promise<WebhookBrokerIdentityResolution>;
};

function isPermanentIdentityUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && PERMANENT_UNSUPPORTED_STATUSES.has(status);
}

const identityCache = new WeakMap<PluginWorkerManager, Map<string, CachedIdentityEntry>>();
const inFlightIdentityProbes = new WeakMap<PluginWorkerManager, Map<string, InFlightIdentityProbe>>();

/**
 * Invalidate cached and in-flight plugin broker identity entries so that
 * subsequent probes fetch fresh identity after plugin config is applied.
 */
export function invalidatePluginBrokerIdentityCache(
  workerManager: PluginWorkerManager,
  pluginId?: string,
): void {
  if (!pluginId) {
    identityCache.delete(workerManager);
    inFlightIdentityProbes.delete(workerManager);
    return;
  }
  const prefix = `${pluginId}:`;
  const cached = identityCache.get(workerManager);
  if (cached) {
    for (const key of cached.keys()) {
      if (key.startsWith(prefix)) cached.delete(key);
    }
  }
  const inFlight = inFlightIdentityProbes.get(workerManager);
  if (inFlight) {
    for (const key of inFlight.keys()) {
      if (key.startsWith(prefix)) inFlight.delete(key);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseBrokerIdentity(value: unknown): WebhookBrokerIdentity | null {
  if (!isRecord(value)) return null;
  const instanceId = value.instanceId;
  const environment = value.environment;
  if (
    typeof instanceId !== "string"
    || instanceId.length === 0
    || instanceId.length > 200
    || typeof environment !== "string"
    || !VALID_ENVIRONMENTS.has(environment as CloudStackEnvironment)
  ) {
    return null;
  }
  return Object.freeze({
    instanceId,
    environment: environment as CloudStackEnvironment,
  });
}

export function readFallbackIdentity(env: NodeJS.ProcessEnv): WebhookBrokerIdentity | null {
  try {
    const config = cloudStackAuthConfigFromEnv(env);
    if (!config) return null;
    return Object.freeze({
      instanceId: config.instanceId,
      environment: config.environment,
    });
  } catch {
    return null;
  }
}

function resolveProbeChannel(
  plugin: WebhookBrokerIdentityPluginRef,
  channel?: WebhookBrokerChannel,
): WebhookBrokerChannel {
  return channel ?? plugin.manifest.webhookBroker?.channels?.[0] ?? "slack-events";
}

function getCacheMap<T>(
  store: WeakMap<PluginWorkerManager, Map<string, T>>,
  workerManager: PluginWorkerManager,
): Map<string, T> {
  let map = store.get(workerManager);
  if (!map) {
    map = new Map<string, T>();
    store.set(workerManager, map);
  }
  return map;
}

export function getCachedPluginBrokerIdentity(
  plugin: WebhookBrokerIdentityPluginRef,
  channel: WebhookBrokerChannel | undefined,
  nowMs: number,
): {
  hit: boolean;
  identity: WebhookBrokerIdentity | null;
  transientFailure: boolean;
  expiresAt?: number;
  error?: unknown;
} {
  const probeChannel = resolveProbeChannel(plugin, channel);
  const cacheKey = `${plugin.pluginId}:${probeChannel}`;
  const entry = identityCache.get(plugin.workerManager)?.get(cacheKey);
  if (entry && entry.processToken === plugin.processToken && nowMs < entry.expiresAt) {
    return {
      hit: true,
      identity: entry.identity,
      transientFailure: entry.transientFailure,
      expiresAt: entry.expiresAt,
      error: entry.error,
    };
  }
  return { hit: false, identity: null, transientFailure: false };
}

function finalizeIdentityResolution(
  resolution: WebhookBrokerIdentityResolution,
  env: NodeJS.ProcessEnv,
): WebhookBrokerIdentityResolution {
  if (resolution.identity) {
    return { identity: resolution.identity, transientFailure: false };
  }
  const fallback = readFallbackIdentity(env);
  if (fallback) {
    return { identity: fallback, transientFailure: false };
  }
  return resolution;
}

/**
 * Resolve a broker plugin's instance identity with per-plugin TTL caching,
 * in-flight probe deduplication keyed by `(workerManager, pluginId, channel, processToken)`,
 * and distinction between confirmed-empty/unsupported responses vs transient RPC failures.
 */
export async function resolvePluginBrokerIdentityDetailed(
  plugin: WebhookBrokerIdentityPluginRef,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    channel?: WebhookBrokerChannel;
    now?: () => Date;
    supportsChannelBrokerOperation: boolean;
    callIdentityProbe: (probeChannel: WebhookBrokerChannel, probeTimeoutMs: number) => Promise<unknown>;
  },
): Promise<WebhookBrokerIdentityResolution> {
  if (!options.supportsChannelBrokerOperation) {
    return { identity: readFallbackIdentity(options.env), transientFailure: false };
  }
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const probeChannel = resolveProbeChannel(plugin, options.channel);
  const cacheKey = `${plugin.pluginId}:${probeChannel}`;

  const cached = getCachedPluginBrokerIdentity(plugin, options.channel, nowMs);
  if (cached.hit) {
    return finalizeIdentityResolution(
      {
        identity: cached.identity,
        transientFailure: cached.transientFailure,
        ...(cached.transientFailure ? { retryAtMs: cached.expiresAt, error: cached.error } : {}),
      },
      options.env,
    );
  }

  const inFlightMap = getCacheMap(inFlightIdentityProbes, plugin.workerManager);
  const existing = inFlightMap.get(cacheKey);
  if (existing && existing.processToken === plugin.processToken) {
    const probed = await existing.promise;
    return finalizeIdentityResolution(probed, options.env);
  }

  const probeTimeoutMs = Math.min(options.timeoutMs, 5_000);
  const probePromise = (async (): Promise<{
    parsed: WebhookBrokerIdentity | null;
    transientFailure: boolean;
    error?: unknown;
  }> => {
    try {
      const raw = await options.callIdentityProbe(probeChannel, probeTimeoutMs);
      return { parsed: parseBrokerIdentity(raw), transientFailure: false };
    } catch (error) {
      // Fall back to host environment identity when present; when absent, mark
      // transient RPC/transport errors so callers retry after failure TTL instead
      // of settling permanently at nextPollAt = Infinity.
      const transientFailure = !isPermanentIdentityUnsupportedError(error);
      return {
        parsed: null,
        transientFailure,
        ...(transientFailure ? { error } : {}),
      };
    }
  })().then(({ parsed, transientFailure, error }): WebhookBrokerIdentityResolution => {
    const finishedMs = Math.max(nowMs, now().getTime());
    const expiresAt = finishedMs + (parsed ? IDENTITY_CACHE_TTL_MS : IDENTITY_FAILURE_TTL_MS);
    const stillCurrentInFlight = inFlightIdentityProbes.get(plugin.workerManager)?.get(cacheKey)?.promise === probePromise;
    const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
    if (stillCurrentInFlight && currentToken === plugin.processToken) {
      getCacheMap(identityCache, plugin.workerManager).set(cacheKey, {
        processToken: plugin.processToken,
        identity: parsed,
        transientFailure,
        error,
        expiresAt,
      });
    }
    return {
      identity: parsed,
      transientFailure,
      ...(transientFailure ? { retryAtMs: expiresAt, error } : {}),
    };
  }).finally(() => {
    const currentInFlight = inFlightIdentityProbes.get(plugin.workerManager);
    if (currentInFlight?.get(cacheKey)?.promise === probePromise) {
      currentInFlight.delete(cacheKey);
    }
  });

  inFlightMap.set(cacheKey, { processToken: plugin.processToken, promise: probePromise });
  const probed = await probePromise;
  return finalizeIdentityResolution(probed, options.env);
}

/**
 * Resolve a broker plugin's instance identity with per-plugin TTL caching and
 * in-flight probe deduplication keyed by `(workerManager, pluginId, channel, processToken)`.
 */
export async function resolvePluginBrokerIdentity(
  plugin: WebhookBrokerIdentityPluginRef,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    channel?: WebhookBrokerChannel;
    now?: () => Date;
    supportsChannelBrokerOperation: boolean;
    callIdentityProbe: (probeChannel: WebhookBrokerChannel, probeTimeoutMs: number) => Promise<unknown>;
  },
): Promise<WebhookBrokerIdentity | null> {
  const resolution = await resolvePluginBrokerIdentityDetailed(plugin, options);
  return resolution.identity;
}
