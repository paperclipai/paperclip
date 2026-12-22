import { asc, eq } from "drizzle-orm";
import { plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  mcpBrokerErrorData,
  type HostToWorkerMethodName,
  type HostToWorkerMethods,
} from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  type CloudStackEnvironment,
} from "./cloud-stack-jws.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";
import { MCP_MIRROR_MAX_BINDING_BYTES } from "./public-mcp/client-mirror-wire.js";

export const MCP_BROKER_DEFAULT_TIMEOUT_MS = 15_000;
export const MCP_BROKER_MIN_TIMEOUT_MS = 100;
export const MCP_BROKER_MAX_TIMEOUT_MS = 30_000;
export const MCP_REVOCATION_MAX_BINDING_BYTES = 256 * 1024;
export const MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES = 28_000;

export type McpBrokerMethodName =
  | "getMcpBrokerIdentity"
  | "syncMcpClientMirror"
  | "syncMcpRevocationIndex"
  | "verifyMcpSubscriptionAuthority";

export interface AuthorizedMcpBrokerPlugin {
  pluginId: string;
  pluginKey: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
  managed: true;
}

export type McpBrokerIdentity = Readonly<{
  instanceId: string;
  environment: CloudStackEnvironment;
  brokerBaseUrl: string | null;
  credentialGeneration: string | null;
  pluginId: string;
  pluginKey: string;
  processToken: symbol | null;
}>;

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
  error?: unknown;
};

const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);
const IDENTITY_CACHE_TTL_MS = 60_000;
const IDENTITY_FAILURE_TTL_MS = 15_000;
const PERMANENT_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

const ALLOWED_MCP_BROKER_ERROR_CODES = new Set([
  "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED",
  "CONNECTOR_BAD_RESPONSE",
  "REAUTHORIZATION_REQUIRED",
  "CONNECTOR_CONFIG_INVALID",
  "CONNECTOR_CONFIG_INCOMPLETE",
]);

const ALLOWED_MCP_BROKER_REJECTION_REASONS = new Set([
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
]);

const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";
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
  { pluginId: string; processToken: symbol | null; identity: McpBrokerIdentity }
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

function bumpManagerCacheEpoch(workerManager: PluginWorkerManager): void {
  managerCacheEpochs.set(workerManager, getManagerCacheEpoch(workerManager) + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return MCP_BROKER_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    MCP_BROKER_MAX_TIMEOUT_MS,
    Math.max(MCP_BROKER_MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

function badBrokerResponse(): CloudStackJwsError {
  return new CloudStackJwsError(
    "MCP broker plugin returned an invalid response",
    "CONNECTOR_BAD_RESPONSE",
  );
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

function isPermanentIdentityUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof JsonRpcCallError && error.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED) {
    return true;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && PERMANENT_UNSUPPORTED_STATUSES.has(status);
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
  const latest = latestVerifiedIdentity.get(workerManager);
  if (latest?.pluginId === pluginId) {
    latestVerifiedIdentity.delete(workerManager);
  }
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

export function isOperatorTrustedMcpBrokerPlugin(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return isManagedAutoInstalledPlugin(pluginKey, env);
  } catch {
    return false;
  }
}

export function mcpBrokerWorkerSupportsMethod(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method?: McpBrokerMethodName,
): boolean {
  if (!method) return true;
  const worker = workerManager.getWorker?.(pluginId) as { supportedMethods?: readonly string[] } | undefined;
  if (!worker || !Array.isArray(worker.supportedMethods)) return true;
  return worker.supportedMethods.includes(method);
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
  options: { workerManager?: PluginWorkerManager | null } = {},
): McpBrokerIdentity | null {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : (db ? getRegisteredPluginWorkerManager(db) : undefined);
  if (!workerManager) return null;
  const latest = latestVerifiedIdentity.get(workerManager);
  if (!latest) return null;
  if (!workerManager.isRunning(latest.pluginId)) return null;
  const currentToken = workerManager.getWorker?.(latest.pluginId)?.processToken ?? null;
  if (currentToken !== latest.processToken) return null;
  return latest.identity;
}

/**
 * Convert an MCP broker plugin RPC failure into a fixed-code, secret-free
 * `CloudStackJwsError`. Never echoes raw worker messages, keys, or tokens.
 */
export function normalizeMcpBrokerError(
  error: unknown,
  operation: string,
): CloudStackJwsError {
  if (error instanceof CloudStackJwsError) return error;
  if (error instanceof PluginWorkerUnavailableError) {
    return new CloudStackJwsError(
      `MCP broker plugin is unavailable (operation=${operation})`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  if (error instanceof JsonRpcCallError) {
    if (
      error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
      || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE
    ) {
      return new CloudStackJwsError(
        `MCP broker plugin is unavailable (operation=${operation})`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    const parsed = mcpBrokerErrorData(error.data);
    const rawStatus = parsed?.status;
    const rawRetryAt = parsed?.retryAt;
    const rawReason = parsed?.brokerReason && ALLOWED_MCP_BROKER_REJECTION_REASONS.has(parsed.brokerReason)
      ? parsed.brokerReason
      : UNKNOWN_BROKER_REASON;
    const rawCode = parsed?.brokerErrorCode && ALLOWED_MCP_BROKER_ERROR_CODES.has(parsed.brokerErrorCode)
      ? parsed.brokerErrorCode
      : rawStatus === 409
        ? "REAUTHORIZATION_REQUIRED"
        : rawStatus !== undefined
          ? "CONNECTOR_REQUEST_FAILED"
          : "CONNECTOR_UNAVAILABLE";
    return new CloudStackJwsError(
      `MCP broker plugin rejected the request (operation=${operation}, status=${rawStatus ?? "unknown"}, reason=${rawReason})`,
      rawCode,
      rawStatus,
      rawRetryAt,
      rawStatus !== undefined ? rawReason : undefined,
    );
  }
  return new CloudStackJwsError(
    `MCP broker plugin is unavailable (operation=${operation})`,
    "CONNECTOR_UNAVAILABLE",
  );
}

function parseBrokerBaseUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw badBrokerResponse();
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw badBrokerResponse();
  }
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname)))
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw badBrokerResponse();
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function parseMcpBrokerIdentityResult(
  raw: unknown,
  plugin: AuthorizedMcpBrokerPlugin,
): { configured: boolean; identity: McpBrokerIdentity | null } {
  if (!isRecord(raw) || typeof raw.configured !== "boolean") {
    throw badBrokerResponse();
  }
  if (!raw.configured) {
    return { configured: false, identity: null };
  }
  const instanceId = raw.instanceId;
  const environment = raw.environment;
  if (
    typeof instanceId !== "string"
    || instanceId.length === 0
    || instanceId.length > 200
    || typeof environment !== "string"
    || !VALID_ENVIRONMENTS.has(environment as CloudStackEnvironment)
  ) {
    throw badBrokerResponse();
  }
  const brokerBaseUrl = parseBrokerBaseUrl(raw.brokerBaseUrl);
  let credentialGeneration: string | null = null;
  if (raw.credentialGeneration !== undefined && raw.credentialGeneration !== null) {
    if (
      typeof raw.credentialGeneration !== "string"
      || raw.credentialGeneration.length === 0
      || raw.credentialGeneration.length > 256
    ) {
      throw badBrokerResponse();
    }
    credentialGeneration = raw.credentialGeneration;
  }
  return {
    configured: true,
    identity: Object.freeze({
      instanceId,
      environment: environment as CloudStackEnvironment,
      brokerBaseUrl,
      credentialGeneration,
      pluginId: plugin.pluginId,
      pluginKey: plugin.pluginKey,
      processToken: plugin.processToken,
    }),
  };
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
  const companyId = options.companyId?.trim() || null;

  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  for (const plugin of readyPlugins) {
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) continue;
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("mcp.broker.provide")) continue;
    if (!workerManager.isRunning(plugin.id)) continue;
    if (!mcpBrokerWorkerSupportsMethod(workerManager, plugin.id, options.method)) continue;
    if (!isOperatorTrustedMcpBrokerPlugin(plugin.pluginKey, env)) continue;
    if (companyId) {
      try {
        if (
          hasManagedPluginEnabledCompaniesScope(plugin.pluginKey, env)
          && !managedPluginEnabledCompanies(plugin.pluginKey, env).includes(companyId)
        ) {
          continue;
        }
      } catch {
        continue;
      }
    }
    return {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
      workerManager,
      processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
      managed: true,
    };
  }
  return null;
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
    if (stillCurrent) {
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
          latestVerifiedIdentity.set(plugin.workerManager, {
            pluginId: plugin.pluginId,
            processToken: plugin.processToken,
            identity,
          });
        } else if (!transientFailure) {
          const latest = latestVerifiedIdentity.get(plugin.workerManager);
          if (latest?.pluginId === plugin.pluginId) {
            latestVerifiedIdentity.delete(plugin.workerManager);
          }
        }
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

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CloudStackJwsError(`Invalid ${label}`, "CONNECTOR_CONFIG_INVALID");
  }
  return value;
}

export function createMcpBrokerClientFromPlugin(
  plugin: AuthorizedMcpBrokerPlugin,
  identity: McpBrokerIdentity,
  options: { companyId?: string | null; timeoutMs?: number; now?: () => Date } = {},
): McpBrokerClient {
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const boundCompanyId = normalizeIdentityCompanyId(options.companyId);
  const boundCacheKey = identityScopeCacheKey(plugin.pluginId, boundCompanyId);

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,
    identity,
    isAuthorityCurrent(): boolean {
      if (!plugin.workerManager.isRunning(plugin.pluginId)) return false;
      const currentToken = plugin.workerManager.getWorker?.(plugin.pluginId)?.processToken ?? null;
      if (currentToken !== plugin.processToken) return false;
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
 * Resolve the active MCP broker instance ID for this deployment:
 * prefers an active operator-trusted `mcp.broker.provide` plugin identity and
 * falls back cleanly to `cloudStackAuthConfigFromEnv()`.
 */
export async function resolveMcpBrokerInstanceId(
  db: Db | undefined,
  options: ResolveMcpBrokerOptions = {},
): Promise<string | null> {
  if (db && hasRegisteredMcpBrokerManager(db, options.workerManager)) {
    const resolution = await resolveMcpBrokerIdentity(db, options);
    if (resolution.identity) return resolution.identity.instanceId;
  }
  return cloudStackAuthConfigFromEnv(options.env)?.instanceId ?? null;
}
