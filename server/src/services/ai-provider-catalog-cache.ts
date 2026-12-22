import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiProviderCatalogResultSchema,
  type AiProviderCatalogResult,
  type AiProviderPluginManagedConnection,
  type AiProviderRouting,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

const CATALOG_RPC_TIMEOUT_MS = 5_000;
const DEFAULT_CATALOG_FRESH_TTL_MS = 60_000;
const DEFAULT_CATALOG_STALE_TTL_MS = 15 * 60_000;
const DEFAULT_CATALOG_FAILURE_BACKOFF_MS = 15_000;
const DEFAULT_CATALOG_CACHE_MAX_ENTRIES = 128;
const MAX_MANAGED_PROVISIONED_ENTRIES = 512;

export interface AiProviderCatalogCacheOptions {
  freshTtlMs?: number;
  staleTtlMs?: number;
  failureBackoffMs?: number;
  maxEntries?: number;
  now?: () => number;
}

type CatalogCacheEntry =
  | {
      kind: "available";
      result: AiProviderCatalogResult;
      fetchedAtMs: number;
      nextRetryAtMs?: number;
      workerHandle: unknown;
    }
  | {
      kind: "failure";
      result: AiProviderCatalogResult;
      retryAfterMs: number;
      workerHandle: unknown;
    };

interface WorkerManagerCatalogState {
  entries: Map<string, CatalogCacheEntry>;
  inFlight: Map<string, Promise<AiProviderCatalogResult>>;
  pluginEpochs: Map<string, number>;
  pluginFetchSeqs: Map<string, number>;
  globalEpoch: number;
}

export interface ManagedProvisionedEntry extends AiProviderPluginManagedConnection {
  routingKey: string;
}

const workerCatalogStates = new WeakMap<PluginWorkerManager, WorkerManagerCatalogState>();
const managedProvisionedCache = new WeakMap<Db, Map<string, ManagedProvisionedEntry>>();

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function readWorkerHandle(workerManager: PluginWorkerManager | undefined, pluginId: string): unknown {
  return typeof workerManager?.getWorker === "function" ? workerManager.getWorker(pluginId) : undefined;
}

function getWorkerCatalogState(workerManager: PluginWorkerManager): WorkerManagerCatalogState {
  let state = workerCatalogStates.get(workerManager);
  if (!state) {
    state = {
      entries: new Map(),
      inFlight: new Map(),
      pluginEpochs: new Map(),
      pluginFetchSeqs: new Map(),
      globalEpoch: 0,
    };
    workerCatalogStates.set(workerManager, state);
    if (typeof workerManager.onConfigApplied === "function") {
      workerManager.onConfigApplied(() => {
        invalidateState(state!);
      });
    }
    if (typeof workerManager.onWorkerReady === "function") {
      workerManager.onWorkerReady((pluginId) => {
        invalidateState(state!, pluginId);
      });
    }
  }
  return state;
}

function invalidateState(state: WorkerManagerCatalogState, pluginId?: string): void {
  if (pluginId) {
    state.pluginEpochs.set(pluginId, (state.pluginEpochs.get(pluginId) ?? 0) + 1);
    state.entries.delete(pluginId);
    state.inFlight.delete(pluginId);
    return;
  }
  state.globalEpoch += 1;
  state.entries.clear();
  state.inFlight.clear();
}

export function invalidateAiProviderCatalogCache(
  workerManager: PluginWorkerManager | undefined,
  pluginId?: string,
): void {
  if (!workerManager) return;
  const state = workerCatalogStates.get(workerManager);
  if (!state) return;
  invalidateState(state, pluginId);
}

export function getManagedProvisionedEntry(db: Db, key: string): ManagedProvisionedEntry | undefined {
  return managedProvisionedCache.get(db)?.get(key);
}

export function setManagedProvisionedEntry(db: Db, key: string, entry: ManagedProvisionedEntry): void {
  let map = managedProvisionedCache.get(db);
  if (!map) {
    map = new Map();
    managedProvisionedCache.set(db, map);
  }
  setBoundedEntry(map, key, entry, MAX_MANAGED_PROVISIONED_ENTRIES);
}

export function deleteManagedProvisionedEntry(db: Db, key: string): void {
  managedProvisionedCache.get(db)?.delete(key);
}

export function managedConnectionConfigMatches(
  rawConfig: unknown,
  expected: { slug: string; provider: "openai" | "anthropic"; routing: AiProviderRouting },
): boolean {
  const currentConfig = (rawConfig && typeof rawConfig === "object" ? rawConfig : {}) as Record<string, unknown>;
  const currentAi = aiConnectionMetadataSchema.safeParse(currentConfig.ai);
  return (
    currentAi.success
    && currentAi.data.provider === expected.provider
    && currentAi.data.method === "api_key"
    && isDeepStrictEqual(currentAi.data.routing, expected.routing)
    && currentConfig.sourceTemplateKey === expected.slug
  );
}

export async function verifyCachedManagedConnection(
  db: Db,
  input: {
    companyId: string;
    flightKey: string;
    slug: string;
    provider: "openai" | "anthropic";
    routing: AiProviderRouting;
    routingKey: string;
  },
): Promise<{ hit: true; value: AiProviderPluginManagedConnection | null } | { hit: false }> {
  const cached = getManagedProvisionedEntry(db, input.flightKey);
  if (!cached || cached.routingKey !== input.routingKey) return { hit: false };
  const [live] = await db
    .select({
      connectionStatus: toolConnections.status,
      connectionEnabled: toolConnections.enabled,
      connectionConfig: toolConnections.config,
      grantStatus: connectionGrants.status,
    })
    .from(toolConnections)
    .innerJoin(
      connectionGrants,
      and(
        eq(connectionGrants.companyId, toolConnections.companyId),
        eq(connectionGrants.connectionId, toolConnections.id),
      ),
    )
    .where(
      and(
        eq(toolConnections.companyId, input.companyId),
        eq(toolConnections.id, cached.connectionId),
        eq(connectionGrants.id, cached.grantId),
      ),
    )
    .limit(1);
  if (!live) {
    deleteManagedProvisionedEntry(db, input.flightKey);
    return { hit: false };
  }
  if (live.connectionStatus !== "active" || !live.connectionEnabled || live.grantStatus !== "active") {
    // Keep the cached (connectionId, grantId) pointer so repeated reads for an intentionally
    // disabled/revoked managed connection continue to fail closed via this single PK lookup
    // instead of reopening the full provisioning transaction on every request.
    return { hit: true, value: null };
  }
  if (!managedConnectionConfigMatches(live.connectionConfig, input)) {
    deleteManagedProvisionedEntry(db, input.flightKey);
    return { hit: false };
  }
  return {
    hit: true,
    value: {
      connectionId: cached.connectionId,
      grantId: cached.grantId,
      provider: input.provider,
      method: "api_key",
    },
  };
}

export function invalidateManagedConnectionCache(db: Db, companyId?: string, pluginKey?: string): void {
  const byKey = managedProvisionedCache.get(db);
  if (!byKey) return;
  if (!companyId && !pluginKey) {
    byKey.clear();
    return;
  }
  for (const key of byKey.keys()) {
    const sep = key.indexOf(":");
    if (sep === -1) continue;
    const keyCompanyId = key.slice(0, sep);
    const keyPluginKey = key.slice(sep + 1);
    if (companyId && keyCompanyId !== companyId) continue;
    if (pluginKey && keyPluginKey !== pluginKey) continue;
    byKey.delete(key);
  }
}

export function resetAiProviderPluginCachesForTest(db?: Db, workerManager?: PluginWorkerManager): void {
  if (workerManager) invalidateAiProviderCatalogCache(workerManager);
  if (db) invalidateManagedConnectionCache(db);
}

export function createAiProviderCatalogReader(
  workerManager: PluginWorkerManager | undefined,
  options?: AiProviderCatalogCacheOptions,
) {
  const freshTtlMs = Math.max(0, options?.freshTtlMs ?? DEFAULT_CATALOG_FRESH_TTL_MS);
  const staleTtlMs = Math.max(freshTtlMs, options?.staleTtlMs ?? DEFAULT_CATALOG_STALE_TTL_MS);
  const failureBackoffMs = Math.max(0, options?.failureBackoffMs ?? DEFAULT_CATALOG_FAILURE_BACKOFF_MS);
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_CATALOG_CACHE_MAX_ENTRIES);
  const now = options?.now ?? Date.now;

  function recordFailure(
    state: WorkerManagerCatalogState,
    pluginId: string,
    workerHandle: unknown,
    fallback: AiProviderCatalogResult,
    staleFallback?: Extract<CatalogCacheEntry, { kind: "available" }>,
  ): void {
    const nowMs = now();
    if (staleFallback && nowMs - staleFallback.fetchedAtMs < staleTtlMs) {
      staleFallback.nextRetryAtMs = nowMs + failureBackoffMs;
      setBoundedEntry(state.entries, pluginId, staleFallback, maxEntries);
      return;
    }
    if (failureBackoffMs > 0) {
      setBoundedEntry(
        state.entries,
        pluginId,
        { kind: "failure", result: fallback, retryAfterMs: nowMs + failureBackoffMs, workerHandle },
        maxEntries,
      );
    }
  }

  function runFetch(
    state: WorkerManagerCatalogState,
    pluginId: string,
    workerHandle: unknown,
    staleFallback?: Extract<CatalogCacheEntry, { kind: "available" }>,
  ): Promise<AiProviderCatalogResult> {
    const startGlobalEpoch = state.globalEpoch;
    const startPluginEpoch = state.pluginEpochs.get(pluginId) ?? 0;
    const fetchSeq = (state.pluginFetchSeqs.get(pluginId) ?? 0) + 1;
    state.pluginFetchSeqs.set(pluginId, fetchSeq);

    const canPersist = () =>
      state.globalEpoch === startGlobalEpoch
      && (state.pluginEpochs.get(pluginId) ?? 0) === startPluginEpoch
      && state.pluginFetchSeqs.get(pluginId) === fetchSeq
      && Boolean(workerManager?.isRunning(pluginId))
      && readWorkerHandle(workerManager, pluginId) === workerHandle;

    const task = (async (): Promise<AiProviderCatalogResult> => {
      try {
        const raw = await withTimeout(
          workerManager!.call(pluginId, "getAiProviderCatalog", {}),
          CATALOG_RPC_TIMEOUT_MS,
          "Timed out loading AI provider catalog",
        );
        const parsed = aiProviderCatalogResultSchema.safeParse(raw);
        if (!parsed.success) {
          logger.warn({ pluginId }, "AI provider plugin returned an invalid catalog payload");
          const fallback: AiProviderCatalogResult = {
            available: false,
            reason: "The AI provider returned an invalid catalog.",
            models: [],
          };
          if (canPersist()) {
            recordFailure(state, pluginId, workerHandle, fallback, staleFallback);
          }
          return fallback;
        }
        if (canPersist()) {
          if (parsed.data.available) {
            setBoundedEntry(
              state.entries,
              pluginId,
              { kind: "available", result: parsed.data, fetchedAtMs: now(), workerHandle },
              maxEntries,
            );
          } else {
            // Do not cache explicit available:false responses so newly configured/enabled
            // providers become visible immediately; clear any stale available:true entry.
            state.entries.delete(pluginId);
          }
        }
        return parsed.data;
      } catch (error) {
        logger.warn(
          { pluginId, err: error instanceof Error ? error.message : String(error) },
          "Failed to load AI provider catalog from plugin worker",
        );
        const fallback: AiProviderCatalogResult = {
          available: false,
          reason: "The AI provider is temporarily unavailable.",
          models: [],
        };
        if (canPersist()) {
          recordFailure(state, pluginId, workerHandle, fallback, staleFallback);
        }
        return fallback;
      }
    })().finally(() => {
      if (state.inFlight.get(pluginId) === task) {
        state.inFlight.delete(pluginId);
      }
    });

    state.inFlight.set(pluginId, task);
    return task;
  }

  return async function fetchCatalog(
    pluginId: string,
    fetchOptions?: { forceRefresh?: boolean; staleWhileRevalidate?: boolean },
  ): Promise<AiProviderCatalogResult> {
    if (!workerManager?.isRunning(pluginId)) {
      if (workerManager) {
        invalidateAiProviderCatalogCache(workerManager, pluginId);
      }
      return { available: false, reason: "The AI provider worker is currently unavailable.", models: [] };
    }
    const state = getWorkerCatalogState(workerManager);
    const workerHandle = readWorkerHandle(workerManager, pluginId);
    const nowMs = now();
    let existing = state.entries.get(pluginId);
    if (existing && existing.workerHandle !== workerHandle) {
      invalidateState(state, pluginId);
      existing = undefined;
    }

    const validStaleFallback =
      existing?.kind === "available" && nowMs - existing.fetchedAtMs < staleTtlMs
        ? existing
        : undefined;

    if (!fetchOptions?.forceRefresh && existing) {
      if (existing.kind === "available") {
        const ageMs = nowMs - existing.fetchedAtMs;
        if (ageMs < freshTtlMs) {
          setBoundedEntry(state.entries, pluginId, existing, maxEntries);
          return existing.result;
        }
        if (ageMs < staleTtlMs) {
          setBoundedEntry(state.entries, pluginId, existing, maxEntries);
          if (
            fetchOptions?.staleWhileRevalidate !== false
            && !isIdleTaskDrainActive()
            && !state.inFlight.has(pluginId)
            && (existing.nextRetryAtMs === undefined || nowMs >= existing.nextRetryAtMs)
          ) {
            void trackIdleWork(runFetch(state, pluginId, workerHandle, existing)).catch(() => {});
          }
          return existing.result;
        }
        state.entries.delete(pluginId);
        existing = undefined;
      } else if (nowMs < existing.retryAfterMs) {
        return existing.result;
      } else {
        state.entries.delete(pluginId);
        existing = undefined;
      }
    }

    if (!fetchOptions?.forceRefresh) {
      const pending = state.inFlight.get(pluginId);
      if (pending) return pending;
    }

    return runFetch(state, pluginId, workerHandle, validStaleFallback);
  };
}
