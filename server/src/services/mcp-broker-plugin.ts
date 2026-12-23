import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName,
  type HostToWorkerMethods,
} from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
} from "./cloud-stack-jws.js";
import {
  assertNonEmptyString,
  badBrokerResponse,
  clampTimeoutMs,
  isPermanentIdentityUnsupportedError,
  isRecord,
  MCP_BROKER_DEFAULT_TIMEOUT_MS,
  MCP_BROKER_MAX_TIMEOUT_MS,
  MCP_BROKER_MIN_TIMEOUT_MS,
  MCP_REVOCATION_MAX_BINDING_BYTES,
  MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES,
  normalizeMcpBrokerError,
  parseMcpBrokerIdentityResult,
  type McpBrokerIdentity,
} from "./mcp-broker-plugin-protocol.js";
import {
  computeAllowedMcpBrokerCompanies,
  filterCandidateMcpBrokerPlugins,
  isMcpBrokerManagedScopeAllowedForCompany,
  isOperatorTrustedMcpBrokerPlugin,
  loadDisabledMcpBrokerCompaniesBatch,
  loadDisabledMcpBrokerPluginsForCompany,
  loadReadyMcpBrokerPluginRows,
  mcpBrokerWorkerSupportsMethod,
  selectAuthorizedMcpBrokerPlugin,
  type AuthorizedMcpBrokerPlugin,
  type McpBrokerMethodName,
} from "./mcp-broker-plugin-selection.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { MCP_MIRROR_MAX_BINDING_BYTES } from "./public-mcp/client-mirror-wire.js";

export {
  isOperatorTrustedMcpBrokerPlugin,
  MCP_BROKER_DEFAULT_TIMEOUT_MS,
  MCP_BROKER_MAX_TIMEOUT_MS,
  MCP_BROKER_MIN_TIMEOUT_MS,
  mcpBrokerWorkerSupportsMethod,
  MCP_REVOCATION_MAX_BINDING_BYTES,
  MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES,
  normalizeMcpBrokerError,
  type AuthorizedMcpBrokerPlugin,
  type McpBrokerIdentity,
  type McpBrokerMethodName,
};

export type McpBrokerIdentityResolution = {
  identity: McpBrokerIdentity | null;
  configured: boolean;
  transientFailure: boolean;
  retryAtMs?: number;
  error?: unknown;
};

export interface ResolveMcpBrokerOptions {
  /** Optional company scope for managed enabled-companies allowlist checks. */
  companyId?: string | null;
  /** Optional exact plugin key pin. */
  pluginKey?: string;
  /** Optional required worker RPC method checked against `supportedMethods` when advertised. */
  method?: McpBrokerMethodName;
  /** Explicit worker manager override; defaults to the process manager registered on `db`. */
  workerManager?: PluginWorkerManager | null;
  /** Optional environment override (used for `PAPERCLIP_MANAGED_CONFIG` and fallback identity). */
  env?: NodeJS.ProcessEnv;
  /** Optional RPC timeout override (clamped to `[MCP_BROKER_MIN_TIMEOUT_MS, MCP_BROKER_MAX_TIMEOUT_MS]`). */
  timeoutMs?: number;
  /** Optional clock override for identity cache expiry checks. */
  now?: () => Date;
  /** Bypass the per-worker identity cache and query the worker live. */
  bypassCache?: boolean;
}

export interface McpBrokerClient {
  readonly pluginId: string;
  readonly pluginKey: string;
  readonly processToken: symbol | null;
  readonly identity: McpBrokerIdentity;
  isAuthorityCurrent(): boolean;
  getCurrentIdentity(companyId?: string | null): Promise<McpBrokerIdentity | null>;
  syncMcpClientMirror(values: { subject: string; companyId: string; serialized: string }): Promise<unknown>;
  syncMcpRevocationIndex(values: { subject: string; companyId: string; serialized: string }): Promise<unknown>;
  verifyMcpSubscriptionAuthority(values: { subject: string; companyId: string; serialized: string }): Promise<unknown>;
}

export type McpBrokerClientResolution = {
  client: McpBrokerClient | null;
  transientFailure: boolean;
  retryAtMs?: number;
  error?: unknown;
};

export interface McpBrokerScopedResolver {
  readonly hasCandidatePlugins: boolean;
  readonly candidatePlugins: ReadonlyArray<{
    readonly pluginId: string;
    readonly pluginKey: string;
    readonly processToken: symbol | null;
  }>;
  /**
   * When non-null, every running operator-trusted candidate plugin has an
   * `enabledCompanies` allowlist; only these company IDs (excluding companies
   * that disabled every scoped candidate via `pluginCompanySettings.enabled = false`)
   * may be routed to a plugin. When null, at least one candidate plugin is
   * unscoped (or none exist).
   */
  readonly allowedCompanyIds: readonly string[] | null;
  /** Per-plugin sets of company IDs explicitly disabled via `pluginCompanySettings.enabled = false`. */
  readonly disabledCompaniesByPlugin: ReadonlyMap<string, ReadonlySet<string>>;
  resolveClientForCompany(companyId: string): Promise<McpBrokerClientResolution>;
}

const IDENTITY_CACHE_TTL_MS = 60_000;
const IDENTITY_FAILURE_TTL_MS = 15_000;
const INSTANCE_IDENTITY_SCOPE = "__instance__";

type CachedIdentityEntry = {
  pluginId: string;
  processToken: symbol | null;
  identity: McpBrokerIdentity | null;
  configured: boolean;
  transientFailure: boolean;
  error?: unknown;
  expiresAt: number;
};

type InFlightIdentityProbe = {
  pluginId: string;
  processToken: symbol | null;
  promise: Promise<McpBrokerIdentityResolution>;
};

const identityCache = new WeakMap<PluginWorkerManager, Map<string, CachedIdentityEntry>>();
const inFlightIdentityProbes = new WeakMap<PluginWorkerManager, Map<string, InFlightIdentityProbe>>();
const managerCacheEpochs = new WeakMap<PluginWorkerManager, number>();
const latestVerifiedIdentity = new WeakMap<
  PluginWorkerManager,
  Map<string, { pluginId: string; pluginKey: string; processToken: symbol | null; identity: McpBrokerIdentity }>
>();

function normalizeIdentityCompanyId(companyId?: string | null): string | null {
  const trimmed = companyId?.trim();
  return trimmed ? trimmed : null;
}

function identityScopeCacheKey(pluginId: string, companyId?: string | null): string {
  const normalized = normalizeIdentityCompanyId(companyId);
  return normalized ? `${pluginId}:company:${normalized}` : `${pluginId}:${INSTANCE_IDENTITY_SCOPE}`;
}

function getManagerCacheEpoch(workerManager: PluginWorkerManager): number {
  return managerCacheEpochs.get(workerManager) ?? 0;
}

export function getMcpBrokerCacheEpoch(workerManager: PluginWorkerManager): number {
  return getManagerCacheEpoch(workerManager);
}

function bumpManagerCacheEpoch(workerManager: PluginWorkerManager): void {
  managerCacheEpochs.set(workerManager, getManagerCacheEpoch(workerManager) + 1);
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

export function invalidateMcpBrokerIdentityCache(
  workerManager: PluginWorkerManager,
  pluginId?: string,
): void {
  bumpManagerCacheEpoch(workerManager);
  if (!pluginId) {
    identityCache.delete(workerManager);
    inFlightIdentityProbes.delete(workerManager);
    latestVerifiedIdentity.delete(workerManager);
    return;
  }
  const cached = identityCache.get(workerManager);
  if (cached) {
    for (const [key, entry] of cached) {
      if (entry.pluginId === pluginId) cached.delete(key);
    }
  }
  const inFlight = inFlightIdentityProbes.get(workerManager);
  if (inFlight) {
    for (const [key, entry] of inFlight) {
      if (entry.pluginId === pluginId) inFlight.delete(key);
    }
  }
  latestVerifiedIdentity.get(workerManager)?.delete(pluginId);
}

export function isMcpBrokerWorker(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method?: McpBrokerMethodName,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const worker = workerManager.getWorker?.(pluginId) as
    | { supportedMethods?: readonly string[]; manifest?: PaperclipPluginManifestV1 }
    | undefined;
  if (!worker) return false;
  if (worker.manifest) {
    if (!worker.manifest.capabilities?.includes("mcp.broker.provide")) return false;
    if (worker.manifest.id && !isOperatorTrustedMcpBrokerPlugin(worker.manifest.id, env)) return false;
  }
  if (!Array.isArray(worker.supportedMethods)) return true;
  if (method) return worker.supportedMethods.includes(method);
  return (
    worker.supportedMethods.includes("getMcpBrokerIdentity")
    || worker.supportedMethods.includes("syncMcpClientMirror")
    || worker.supportedMethods.includes("syncMcpRevocationIndex")
    || worker.supportedMethods.includes("verifyMcpSubscriptionAuthority")
  );
}

/**
 * Subscribe to operator-trusted MCP broker plugin readiness and config updates.
 * Invalidates cached broker identities before invoking `onReady` so woken sync
 * workers immediately observe the newly ready or reconfigured broker worker.
 */
export function subscribeMcpBrokerReadiness(
  db: Db,
  onReady: () => void,
  options: {
    workerManager?: PluginWorkerManager | null;
    method?: McpBrokerMethodName;
    env?: NodeJS.ProcessEnv;
  } = {},
): () => void {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return () => {};
  const unsubscribes: Array<() => void> = [];
  if (typeof workerManager.onWorkerReady === "function") {
    unsubscribes.push(
      workerManager.onWorkerReady((pluginId) => {
        if (!isMcpBrokerWorker(workerManager, pluginId, options.method, options.env)) return;
        invalidateMcpBrokerIdentityCache(workerManager, pluginId);
        onReady();
      }),
    );
  }
  if (typeof workerManager.onConfigApplied === "function") {
    unsubscribes.push(
      workerManager.onConfigApplied(() => {
        invalidateMcpBrokerIdentityCache(workerManager);
        if (typeof workerManager.listRunningWorkers === "function") {
          const hasBrokerWorker = workerManager
            .listRunningWorkers()
            .some((worker) => isMcpBrokerWorker(workerManager, worker.pluginId, options.method, options.env));
          if (!hasBrokerWorker) return;
        }
        onReady();
      }),
    );
  }
  return () => {
    for (const stop of unsubscribes.splice(0)) stop();
  };
}

export function hasRegisteredMcpBrokerManager(
  db: Db | undefined,
  workerManager?: PluginWorkerManager | null,
): boolean {
  if (workerManager) return true;
  return Boolean(db && getRegisteredPluginWorkerManager(db));
}

export function sameMcpBrokerIdentity(
  left: McpBrokerIdentity,
  right: McpBrokerIdentity | null,
): boolean {
  return right !== null
    && left.pluginId === right.pluginId
    && left.processToken === right.processToken
    && left.instanceId === right.instanceId
    && left.environment === right.environment
    && left.brokerBaseUrl === right.brokerBaseUrl
    && left.credentialGeneration === right.credentialGeneration;
}

export function getCachedMcpBrokerIdentity(
  db: Db | undefined,
  options: { workerManager?: PluginWorkerManager | null; method?: McpBrokerMethodName } = {},
): McpBrokerIdentity | null {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : (db ? getRegisteredPluginWorkerManager(db) : undefined);
  if (!workerManager) return null;
  const latestMap = latestVerifiedIdentity.get(workerManager);
  if (!latestMap || latestMap.size === 0) return null;
  const requiredMethod = options.method ?? "syncMcpClientMirror";
  let selected: { pluginId: string; pluginKey: string; identity: McpBrokerIdentity } | null = null;
  for (const entry of latestMap.values()) {
    if (!workerManager.isRunning(entry.pluginId)) continue;
    const currentToken = workerManager.getWorker?.(entry.pluginId)?.processToken ?? null;
    if (currentToken !== entry.processToken) continue;
    if (!mcpBrokerWorkerSupportsMethod(workerManager, entry.pluginId, requiredMethod)) continue;
    if (!mcpBrokerWorkerSupportsMethod(workerManager, entry.pluginId, "getMcpBrokerIdentity")) continue;
    if (
      !selected
      || entry.pluginKey < selected.pluginKey
      || (entry.pluginKey === selected.pluginKey && entry.pluginId < selected.pluginId)
    ) {
      selected = entry;
    }
  }
  return selected?.identity ?? null;
}

async function callMcpBrokerWithTimeout<M extends HostToWorkerMethodName & McpBrokerMethodName>(
  plugin: AuthorizedMcpBrokerPlugin,
  method: M,
  params: HostToWorkerMethods[M][0],
  timeoutMs: number,
  operationLabel: string,
): Promise<HostToWorkerMethods[M][1]> {
  const boundedTimeoutMs = clampTimeoutMs(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      plugin.workerManager.call(plugin.pluginId, method, params, boundedTimeoutMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
              message: `MCP broker RPC "${method}" timed out after ${boundedTimeoutMs}ms`,
            }),
          );
        }, boundedTimeoutMs);
      }),
    ]);
  } catch (error) {
    const normalized = normalizeMcpBrokerError(error, operationLabel);
    logger.warn(
      {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        method,
        operation: operationLabel,
        code: normalized.code,
        status: normalized.status,
        brokerReason: normalized.brokerReason,
      },
      "MCP broker plugin RPC failed",
    );
    throw normalized;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve an operator-trusted `mcp.broker.provide` plugin.
 *
 * Security invariant (fail-closed):
 * - Plugin must have `plugins.status = 'ready'`, declare `"mcp.broker.provide"`,
 *   and have a running worker process supporting the requested method.
 * - Selection is STRICTLY restricted to operator-managed auto-installed plugins
 *   declared in `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`. Third-party
 *   plugins are always rejected.
 * - For company-scoped calls (`companyId` provided), `pluginCompanySettings.enabled === false`
 *   excludes the plugin for that company even when operator-managed.
 */
export async function resolveAuthorizedMcpBrokerPlugin(
  db: Db,
  options: ResolveMcpBrokerOptions = {},
): Promise<AuthorizedMcpBrokerPlugin | null> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return null;

  const env = options.env ?? process.env;
  const readyPlugins = await loadReadyMcpBrokerPluginRows(db);
  const candidatePlugins = filterCandidateMcpBrokerPlugins(readyPlugins, workerManager, {
    pluginKey: options.pluginKey,
    method: options.method,
    env,
  });
  if (candidatePlugins.length === 0) return null;

  const companyId = options.companyId?.trim() || null;
  if (!companyId) {
    return selectAuthorizedMcpBrokerPlugin(candidatePlugins, workerManager, {
      pluginKey: options.pluginKey,
      method: options.method,
      env,
    });
  }

  const scopeEligible = candidatePlugins.filter((plugin) =>
    isMcpBrokerManagedScopeAllowedForCompany(plugin.pluginKey, companyId, env),
  );
  if (scopeEligible.length === 0) return null;

  const disabledByPlugin = await loadDisabledMcpBrokerPluginsForCompany(
    db,
    scopeEligible.map((plugin) => plugin.id),
    companyId,
  );
  return selectAuthorizedMcpBrokerPlugin(scopeEligible, workerManager, {
    companyId,
    pluginKey: options.pluginKey,
    method: options.method,
    env,
    disabledByPlugin,
  });
}

async function probePluginMcpBrokerIdentity(
  plugin: AuthorizedMcpBrokerPlugin,
  options: {
    companyId?: string | null;
    timeoutMs?: number;
    now?: () => Date;
    bypassCache?: boolean;
  } = {},
): Promise<McpBrokerIdentityResolution> {
  if (!mcpBrokerWorkerSupportsMethod(plugin.workerManager, plugin.pluginId, "getMcpBrokerIdentity")) {
    return { identity: null, configured: false, transientFailure: false };
  }
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const normalizedCompanyId = normalizeIdentityCompanyId(options.companyId);
  const cacheKey = identityScopeCacheKey(plugin.pluginId, normalizedCompanyId);
  const startEpoch = getManagerCacheEpoch(plugin.workerManager);

  if (!options.bypassCache) {
    const cached = identityCache.get(plugin.workerManager)?.get(cacheKey);
    if (cached && cached.processToken === plugin.processToken && nowMs < cached.expiresAt) {
      return {
        identity: cached.identity,
        configured: cached.configured,
        transientFailure: cached.transientFailure,
        ...(cached.transientFailure ? { retryAtMs: cached.expiresAt, error: cached.error } : {}),
      };
    }

    const existing = inFlightIdentityProbes.get(plugin.workerManager)?.get(cacheKey);
    if (existing && existing.processToken === plugin.processToken) {
      return existing.promise;
    }
  }

  const probeTimeoutMs = Math.min(clampTimeoutMs(options.timeoutMs), 5_000);
  const inFlightMap = getCacheMap(inFlightIdentityProbes, plugin.workerManager);

  const probePromise = (async (): Promise<{
    configured: boolean;
    identity: McpBrokerIdentity | null;
    transientFailure: boolean;
    error?: unknown;
  }> => {
    try {
      const raw = await callMcpBrokerWithTimeout(
        plugin,
        "getMcpBrokerIdentity",
        normalizedCompanyId ? { companyId: normalizedCompanyId } : {},
        probeTimeoutMs,
        "mcp-identity",
      );
      const parsed = parseMcpBrokerIdentityResult(raw, plugin);
      return {
        configured: parsed.configured,
        identity: parsed.identity,
        transientFailure: false,
      };
    } catch (error) {
      const transientFailure = !isPermanentIdentityUnsupportedError(error);
      return {
        configured: false,
        identity: null,
        transientFailure,
        ...(transientFailure ? { error } : {}),
      };
    }
  })().then(({ configured, identity, transientFailure, error }): McpBrokerIdentityResolution => {
    const finishedMs = Math.max(nowMs, now().getTime());
    const expiresAt = finishedMs + (identity || !transientFailure ? IDENTITY_CACHE_TTL_MS : IDENTITY_FAILURE_TTL_MS);
    const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
    const stillCurrent =
      currentToken === plugin.processToken
      && plugin.workerManager.isRunning(plugin.pluginId)
      && getManagerCacheEpoch(plugin.workerManager) === startEpoch;
    if (!stillCurrent) {
      return {
        identity: null,
        configured: false,
        transientFailure: true,
        error: new CloudStackJwsError(
          "MCP broker plugin identity changed while request was in flight",
          "CONNECTOR_UNAVAILABLE",
        ),
      };
    }
    getCacheMap(identityCache, plugin.workerManager).set(cacheKey, {
      pluginId: plugin.pluginId,
      processToken: plugin.processToken,
      identity,
      configured,
      transientFailure,
      error,
      expiresAt,
    });
    if (normalizedCompanyId === null) {
      if (identity) {
        getCacheMap(latestVerifiedIdentity, plugin.workerManager).set(plugin.pluginId, {
          pluginId: plugin.pluginId,
          pluginKey: plugin.pluginKey,
          processToken: plugin.processToken,
          identity,
        });
      } else if (!transientFailure) {
        latestVerifiedIdentity.get(plugin.workerManager)?.delete(plugin.pluginId);
      }
    }
    return {
      identity,
      configured,
      transientFailure,
      ...(transientFailure ? { retryAtMs: expiresAt, error } : {}),
    };
  }).finally(() => {
    const currentInFlight = inFlightIdentityProbes.get(plugin.workerManager);
    if (currentInFlight?.get(cacheKey)?.promise === probePromise) {
      currentInFlight.delete(cacheKey);
    }
  });

  if (!options.bypassCache) {
    inFlightMap.set(cacheKey, { pluginId: plugin.pluginId, processToken: plugin.processToken, promise: probePromise });
  }
  return probePromise;
}

export function createMcpBrokerClientFromPlugin(
  plugin: AuthorizedMcpBrokerPlugin,
  identity: McpBrokerIdentity,
  options: { companyId?: string | null; timeoutMs?: number; now?: () => Date } = {},
): McpBrokerClient {
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const boundCompanyId = normalizeIdentityCompanyId(options.companyId);
  const boundCacheKey = identityScopeCacheKey(plugin.pluginId, boundCompanyId);
  const createdEpoch = getManagerCacheEpoch(plugin.workerManager);

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,
    identity,
    isAuthorityCurrent(): boolean {
      if (!plugin.workerManager.isRunning(plugin.pluginId)) return false;
      const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
      if (currentToken !== plugin.processToken) return false;
      if (getManagerCacheEpoch(plugin.workerManager) !== createdEpoch) return false;
      const cached = identityCache.get(plugin.workerManager)?.get(boundCacheKey);
      if (cached && cached.processToken === plugin.processToken && !cached.transientFailure) {
        return sameMcpBrokerIdentity(identity, cached.identity);
      }
      return true;
    },
    async getCurrentIdentity(companyId?: string | null): Promise<McpBrokerIdentity | null> {
      if (!plugin.workerManager.isRunning(plugin.pluginId)) return null;
      const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
      if (currentToken !== plugin.processToken) return null;
      const effectiveCompanyId = companyId !== undefined
        ? normalizeIdentityCompanyId(companyId)
        : boundCompanyId;
      const resolution = await probePluginMcpBrokerIdentity(plugin, {
        companyId: effectiveCompanyId,
        timeoutMs,
        now: options.now,
        bypassCache: true,
      });
      return resolution.identity;
    },
    async syncMcpClientMirror(values): Promise<unknown> {
      const subject = assertNonEmptyString(values.subject, "MCP client mirror subject");
      const companyId = assertNonEmptyString(values.companyId, "MCP client mirror scope");
      const serialized = assertNonEmptyString(values.serialized, "MCP client mirror binding");
      if (Buffer.byteLength(serialized, "utf8") > MCP_MIRROR_MAX_BINDING_BYTES) {
        throw new CloudStackJwsError("MCP client mirror binding exceeds maximum wire size", "CONNECTOR_CONFIG_INVALID");
      }
      const raw = await callMcpBrokerWithTimeout(
        plugin,
        "syncMcpClientMirror",
        { subject, companyId, serialized },
        timeoutMs,
        "mcp-client-mirror",
      );
      if (!isRecord(raw) || !("mcpClientMirror" in raw)) {
        throw badBrokerResponse();
      }
      return raw.mcpClientMirror;
    },
    async syncMcpRevocationIndex(values): Promise<unknown> {
      const subject = assertNonEmptyString(values.subject, "MCP revocation index subject");
      const companyId = assertNonEmptyString(values.companyId, "MCP revocation index company");
      const serialized = assertNonEmptyString(values.serialized, "MCP revocation index binding");
      if (Buffer.byteLength(serialized, "utf8") > MCP_REVOCATION_MAX_BINDING_BYTES) {
        throw new CloudStackJwsError("MCP revocation index binding exceeds maximum wire size", "CONNECTOR_CONFIG_INVALID");
      }
      const raw = await callMcpBrokerWithTimeout(
        plugin,
        "syncMcpRevocationIndex",
        { subject, companyId, serialized },
        timeoutMs,
        "mcp-revocation-index",
      );
      if (!isRecord(raw) || !("mcpRevocationIndex" in raw)) {
        throw badBrokerResponse();
      }
      return raw.mcpRevocationIndex;
    },
    async verifyMcpSubscriptionAuthority(values): Promise<unknown> {
      const subject = assertNonEmptyString(values.subject, "MCP subscription authority subject");
      const companyId = assertNonEmptyString(values.companyId, "MCP subscription authority company");
      const serialized = assertNonEmptyString(values.serialized, "MCP subscription authority binding");
      if (Buffer.byteLength(serialized, "utf8") > MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES) {
        throw new CloudStackJwsError("Invalid Dot subscription binding", "CONNECTOR_CONFIG_INVALID");
      }
      const raw = await callMcpBrokerWithTimeout(
        plugin,
        "verifyMcpSubscriptionAuthority",
        { subject, companyId, serialized },
        timeoutMs,
        "mcp-dot-subscription-authority",
      );
      if (!isRecord(raw) || !("authority" in raw)) {
        throw badBrokerResponse();
      }
      return raw.authority;
    },
  };
}

export async function resolveMcpBrokerIdentity(
  db: Db,
  options: ResolveMcpBrokerOptions = {},
): Promise<McpBrokerIdentityResolution> {
  if (!hasRegisteredMcpBrokerManager(db, options.workerManager)) {
    return { identity: null, configured: false, transientFailure: false };
  }
  const plugin = await resolveAuthorizedMcpBrokerPlugin(db, {
    ...options,
    method: options.method ?? "getMcpBrokerIdentity",
  });
  if (!plugin) {
    return { identity: null, configured: false, transientFailure: false };
  }
  return probePluginMcpBrokerIdentity(plugin, {
    companyId: options.companyId,
    timeoutMs: options.timeoutMs,
    now: options.now,
    bypassCache: options.bypassCache,
  });
}

export async function resolveMcpBrokerClient(
  db: Db,
  options: ResolveMcpBrokerOptions = {},
): Promise<McpBrokerClientResolution> {
  if (!hasRegisteredMcpBrokerManager(db, options.workerManager)) {
    return { client: null, transientFailure: false };
  }
  const plugin = await resolveAuthorizedMcpBrokerPlugin(db, options);
  if (!plugin) {
    return { client: null, transientFailure: false };
  }
  const identityResolution = await probePluginMcpBrokerIdentity(plugin, {
    companyId: options.companyId,
    timeoutMs: options.timeoutMs,
    now: options.now,
    bypassCache: options.bypassCache,
  });
  if (!identityResolution.identity) {
    return {
      client: null,
      transientFailure: identityResolution.transientFailure,
      ...(identityResolution.retryAtMs !== undefined ? { retryAtMs: identityResolution.retryAtMs } : {}),
      ...(identityResolution.error !== undefined ? { error: identityResolution.error } : {}),
    };
  }
  return {
    client: createMcpBrokerClientFromPlugin(plugin, identityResolution.identity, {
      companyId: options.companyId,
      timeoutMs: options.timeoutMs,
      now: options.now,
    }),
    transientFailure: false,
  };
}

/**
 * Load ready MCP broker plugin candidates and per-company disablement rows once
 * per pass (O(1) DB queries regardless of company count) and resolve/memoize
 * company-scoped broker clients on demand while enforcing both `enabledCompanies`
 * allowlists and `pluginCompanySettings.enabled === false`.
 */
export async function createMcpBrokerScopedResolver(
  db: Db,
  options: Omit<ResolveMcpBrokerOptions, "companyId"> = {},
): Promise<McpBrokerScopedResolver> {
  const emptyDisabled: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) {
    return {
      hasCandidatePlugins: false,
      candidatePlugins: [],
      allowedCompanyIds: null,
      disabledCompaniesByPlugin: emptyDisabled,
      resolveClientForCompany: async () => ({ client: null, transientFailure: false }),
    };
  }

  const env = options.env ?? process.env;
  const readyPlugins = await loadReadyMcpBrokerPluginRows(db);
  const candidatePlugins = filterCandidateMcpBrokerPlugins(readyPlugins, workerManager, {
    pluginKey: options.pluginKey,
    method: options.method,
    env,
  });

  const disabledByPlugin = candidatePlugins.length > 0
    ? await loadDisabledMcpBrokerCompaniesBatch(db, candidatePlugins.map((plugin) => plugin.id))
    : new Map<string, Set<string>>();

  const allowedCompanyIds = computeAllowedMcpBrokerCompanies(candidatePlugins, env, disabledByPlugin);

  const resolutionByCompany = new Map<string, Promise<McpBrokerClientResolution>>();
  const resolveClientForCompany = (companyId: string): Promise<McpBrokerClientResolution> => {
    const normalized = normalizeIdentityCompanyId(companyId);
    if (!normalized || candidatePlugins.length === 0) {
      return Promise.resolve({ client: null, transientFailure: false });
    }
    const existing = resolutionByCompany.get(normalized);
    if (existing) return existing;

    const promise = (async (): Promise<McpBrokerClientResolution> => {
      const plugin = selectAuthorizedMcpBrokerPlugin(candidatePlugins, workerManager, {
        companyId: normalized,
        pluginKey: options.pluginKey,
        method: options.method,
        env,
        disabledByPlugin,
      });
      if (!plugin) {
        return { client: null, transientFailure: false };
      }
      const identityResolution = await probePluginMcpBrokerIdentity(plugin, {
        companyId: normalized,
        timeoutMs: options.timeoutMs,
        now: options.now,
        bypassCache: options.bypassCache,
      });
      if (!identityResolution.identity) {
        return {
          client: null,
          transientFailure: identityResolution.transientFailure,
          ...(identityResolution.retryAtMs !== undefined ? { retryAtMs: identityResolution.retryAtMs } : {}),
          ...(identityResolution.error !== undefined ? { error: identityResolution.error } : {}),
        };
      }
      return {
        client: createMcpBrokerClientFromPlugin(plugin, identityResolution.identity, {
          companyId: normalized,
          timeoutMs: options.timeoutMs,
          now: options.now,
        }),
        transientFailure: false,
      };
    })();
    resolutionByCompany.set(normalized, promise);
    return promise;
  };

  const candidatePluginSummary = candidatePlugins.map((plugin) => ({
    pluginId: plugin.id,
    pluginKey: plugin.pluginKey,
    processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
  }));

  return {
    hasCandidatePlugins: candidatePlugins.length > 0,
    candidatePlugins: candidatePluginSummary,
    allowedCompanyIds,
    disabledCompaniesByPlugin: disabledByPlugin,
    resolveClientForCompany,
  };
}

/**
 * Resolve the active MCP front-door / client-mirror broker instance ID for this
 * deployment: selects an operator-trusted `mcp.broker.provide` plugin using the
 * same provider choice as mirror publication (`method: "syncMcpClientMirror"` by
 * default) and falls back cleanly to `cloudStackAuthConfigFromEnv()`.
 */
export async function resolveMcpBrokerInstanceId(
  db: Db | undefined,
  options: ResolveMcpBrokerOptions = {},
): Promise<string | null> {
  if (db && hasRegisteredMcpBrokerManager(db, options.workerManager)) {
    const resolution = await resolveMcpBrokerIdentity(db, {
      ...options,
      method: options.method ?? "syncMcpClientMirror",
    });
    if (resolution.identity) return resolution.identity.instanceId;
  }
  return cloudStackAuthConfigFromEnv(options.env)?.instanceId ?? null;
}
