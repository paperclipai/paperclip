import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { cloudStackAuthConfigFromEnv, type CloudStackEnvironment } from "./cloud-stack-jws.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export type WebhookBrokerIdentity = Readonly<{
  instanceId: string;
  environment: CloudStackEnvironment;
}>;

export interface WebhookBrokerIdentityPluginRef {
  pluginId: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
}

const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);
const IDENTITY_CACHE_TTL_MS = 60_000;
const IDENTITY_FAILURE_TTL_MS = 15_000;

type CachedIdentityEntry = {
  processToken: symbol | null;
  identity: WebhookBrokerIdentity | null;
  expiresAt: number;
};

type InFlightIdentityProbe = {
  processToken: symbol | null;
  promise: Promise<WebhookBrokerIdentity | null>;
};

const identityCache = new WeakMap<PluginWorkerManager, Map<string, CachedIdentityEntry>>();
const inFlightIdentityProbes = new WeakMap<PluginWorkerManager, Map<string, InFlightIdentityProbe>>();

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
): { hit: boolean; identity: WebhookBrokerIdentity | null } {
  const probeChannel = resolveProbeChannel(plugin, channel);
  const cacheKey = `${plugin.pluginId}:${probeChannel}`;
  const entry = identityCache.get(plugin.workerManager)?.get(cacheKey);
  if (entry && entry.processToken === plugin.processToken && nowMs < entry.expiresAt) {
    return { hit: true, identity: entry.identity };
  }
  return { hit: false, identity: null };
}

/**
 * Resolve a broker plugin's instance identity with per-plugin TTL caching and
 * in-flight probe deduplication keyed by `(workerManager, pluginId, channel, processToken)`.
 *
 * Multiple companies sharing one broker plugin therefore trigger at most one
 * identity RPC probe per TTL window (or worker restart), and cached lookups
 * never pay a probe round-trip.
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
  if (!options.supportsChannelBrokerOperation) {
    return readFallbackIdentity(options.env);
  }
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const probeChannel = resolveProbeChannel(plugin, options.channel);
  const cacheKey = `${plugin.pluginId}:${probeChannel}`;

  const cached = getCachedPluginBrokerIdentity(plugin, options.channel, nowMs);
  if (cached.hit) {
    return cached.identity ?? readFallbackIdentity(options.env);
  }

  const inFlightMap = getCacheMap(inFlightIdentityProbes, plugin.workerManager);
  const existing = inFlightMap.get(cacheKey);
  if (existing && existing.processToken === plugin.processToken) {
    const probed = await existing.promise;
    return probed ?? readFallbackIdentity(options.env);
  }

  const probeTimeoutMs = Math.min(options.timeoutMs, 5_000);
  const probePromise = (async (): Promise<WebhookBrokerIdentity | null> => {
    try {
      const raw = await options.callIdentityProbe(probeChannel, probeTimeoutMs);
      return parseBrokerIdentity(raw);
    } catch {
      // Fall back to host environment identity when the plugin does not implement identity probing.
      return null;
    }
  })().then((parsed) => {
    const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
    if (currentToken === plugin.processToken) {
      const finishedMs = Math.max(nowMs, now().getTime());
      getCacheMap(identityCache, plugin.workerManager).set(cacheKey, {
        processToken: plugin.processToken,
        identity: parsed,
        expiresAt: finishedMs + (parsed ? IDENTITY_CACHE_TTL_MS : IDENTITY_FAILURE_TTL_MS),
      });
    }
    return parsed;
  }).finally(() => {
    if (inFlightMap.get(cacheKey)?.promise === probePromise) {
      inFlightMap.delete(cacheKey);
    }
  });

  inFlightMap.set(cacheKey, { processToken: plugin.processToken, promise: probePromise });
  const probed = await probePromise;
  return probed ?? readFallbackIdentity(options.env);
}
