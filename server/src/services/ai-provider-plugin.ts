import { isDeepStrictEqual } from "node:util";
import { and, eq, ne, or } from "drizzle-orm";
import {
  companies,
  connectionGrantMembers,
  connectionGrants,
  plugins,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiProviderCatalogResultSchema,
  aiProviderPluginAppDefinition,
  aiProviderPluginDescriptorSchema,
  aiProviderPluginSlug,
  aiProviderRoutingSchema,
  aiProviderRuntimeResultSchema,
  managedAiHarnessLabel,
  type AiProviderCatalogResult,
  type AiProviderPluginDescriptor,
  type AiProviderPluginManagedConnection,
  type AiProviderPluginSummary,
  type AiProviderRevokeRequest,
  type AiProviderRuntimeRequest,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isLoopbackHost } from "../url-utils.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

const CATALOG_RPC_TIMEOUT_MS = 5_000;
const PREPARE_RPC_TIMEOUT_MS = 15_000;
const REVOKE_RPC_TIMEOUT_MS = 5_000;
const DEFAULT_CATALOG_FRESH_TTL_MS = 60_000;
const DEFAULT_CATALOG_STALE_TTL_MS = 15 * 60_000;
const DEFAULT_CATALOG_FAILURE_BACKOFF_MS = 15_000;
const DEFAULT_CATALOG_CACHE_MAX_ENTRIES = 128;
const MAX_MANAGED_PROVISIONED_ENTRIES = 512;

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

interface WorkerManagerCatalogCache {
  entries: Map<string, CatalogCacheEntry>;
  inFlight: Map<string, Promise<AiProviderCatalogResult>>;
  generation: number;
}

interface ManagedProvisionedEntry extends AiProviderPluginManagedConnection {
  routingKey: string;
}

const workerCatalogCaches = new WeakMap<PluginWorkerManager, WorkerManagerCatalogCache>();
const managedProvisionedCache = new WeakMap<Db, Map<string, ManagedProvisionedEntry>>();
const inFlightManagedEnsure = new WeakMap<Db, Map<string, Promise<AiProviderPluginManagedConnection | null>>>();

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function getWorkerCatalogCache(workerManager: PluginWorkerManager): WorkerManagerCatalogCache {
  let cache = workerCatalogCaches.get(workerManager);
  if (!cache) {
    cache = {
      entries: new Map(),
      inFlight: new Map(),
      generation: 0,
    };
    workerCatalogCaches.set(workerManager, cache);
    if (typeof workerManager.onConfigApplied === "function") {
      workerManager.onConfigApplied(() => {
        cache!.generation += 1;
        cache!.entries.clear();
        cache!.inFlight.clear();
      });
    }
    if (typeof workerManager.onWorkerReady === "function") {
      workerManager.onWorkerReady((pluginId) => {
        cache!.generation += 1;
        cache!.entries.delete(pluginId);
        cache!.inFlight.delete(pluginId);
      });
    }
  }
  return cache;
}

export function invalidateAiProviderCatalogCache(workerManager: PluginWorkerManager | undefined, pluginId?: string): void {
  if (!workerManager) return;
  const cache = workerCatalogCaches.get(workerManager);
  if (!cache) return;
  cache.generation += 1;
  if (pluginId) {
    cache.entries.delete(pluginId);
    cache.inFlight.delete(pluginId);
    return;
  }
  cache.entries.clear();
  cache.inFlight.clear();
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

function managedPluginConnectionUid(pluginKey: string): string {
  return `ai-plugin-managed:${aiProviderPluginSlug(pluginKey)}`;
}

function managedProviderForProtocol(protocol: AiProviderPluginDescriptor["protocol"]): "openai" | "anthropic" {
  return protocol === "messages" ? "anthropic" : "openai";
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

export function validatePluginAiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw unprocessable("The AI provider plugin returned an invalid endpoint URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable("The AI provider plugin endpoint URL must not contain credentials, query parameters, or fragments.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw unprocessable("The AI provider plugin endpoint URL must use HTTPS (or loopback HTTP for local development).");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseManifestDescriptor(manifest: {
  capabilities?: readonly string[];
  aiProvider?: unknown;
} | null | undefined): AiProviderPluginDescriptor | null {
  if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) {
    return null;
  }
  const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
  return parsed.success ? parsed.data : null;
}

export function aiProviderPluginService(
  db: Db,
  workerManager?: PluginWorkerManager,
  options?: {
    prepareTimeoutMs?: number;
    catalogCache?: {
      freshTtlMs?: number;
      staleTtlMs?: number;
      failureBackoffMs?: number;
      maxEntries?: number;
      now?: () => number;
    };
  },
) {
  const prepareTimeoutMs = options?.prepareTimeoutMs ?? PREPARE_RPC_TIMEOUT_MS;
  const catalogFreshTtlMs = Math.max(0, options?.catalogCache?.freshTtlMs ?? DEFAULT_CATALOG_FRESH_TTL_MS);
  const catalogStaleTtlMs = Math.max(catalogFreshTtlMs, options?.catalogCache?.staleTtlMs ?? DEFAULT_CATALOG_STALE_TTL_MS);
  const catalogFailureBackoffMs = Math.max(0, options?.catalogCache?.failureBackoffMs ?? DEFAULT_CATALOG_FAILURE_BACKOFF_MS);
  const catalogCacheMaxEntries = Math.max(1, options?.catalogCache?.maxEntries ?? DEFAULT_CATALOG_CACHE_MAX_ENTRIES);
  const catalogNow = options?.catalogCache?.now ?? Date.now;
  async function requireReadyPlugin(pluginKey: string) {
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
    const descriptor = parseManifestDescriptor(plugin?.manifestJson);
    if (!plugin || plugin.status !== "ready" || !descriptor) {
      throw unprocessable("This AI provider plugin is not installed or enabled.");
    }
    if (!workerManager?.isRunning(plugin.id)) {
      throw unprocessable("This AI provider plugin worker is currently unavailable. Retry in a moment.");
    }
    return { plugin, descriptor };
  }

  function currentWorkerHandle(pluginId: string): unknown {
    return typeof workerManager?.getWorker === "function" ? workerManager.getWorker(pluginId) : undefined;
  }

  async function runCatalogFetch(
    cache: WorkerManagerCatalogCache,
    pluginId: string,
    workerHandle: unknown,
    staleFallback?: Extract<CatalogCacheEntry, { kind: "available" }>,
  ): Promise<AiProviderCatalogResult> {
    const startGeneration = cache.generation;
    const canPersistResult = () =>
      cache.generation === startGeneration
      && Boolean(workerManager?.isRunning(pluginId))
      && currentWorkerHandle(pluginId) === workerHandle;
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
          if (canPersistResult()) {
            const nowMs = catalogNow();
            if (staleFallback && nowMs - staleFallback.fetchedAtMs < catalogStaleTtlMs) {
              staleFallback.nextRetryAtMs = nowMs + catalogFailureBackoffMs;
            } else if (catalogFailureBackoffMs > 0) {
              setBoundedEntry(
                cache.entries,
                pluginId,
                { kind: "failure", result: fallback, retryAfterMs: nowMs + catalogFailureBackoffMs, workerHandle },
                catalogCacheMaxEntries,
              );
            }
          }
          return fallback;
        }
        if (canPersistResult()) {
          if (parsed.data.available) {
            setBoundedEntry(
              cache.entries,
              pluginId,
              { kind: "available", result: parsed.data, fetchedAtMs: catalogNow(), workerHandle },
              catalogCacheMaxEntries,
            );
          } else {
            // Do not cache explicit available:false responses so newly configured/enabled
            // providers become visible immediately; clear any stale available:true entry.
            cache.entries.delete(pluginId);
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
        if (canPersistResult()) {
          const nowMs = catalogNow();
          if (staleFallback && nowMs - staleFallback.fetchedAtMs < catalogStaleTtlMs) {
            staleFallback.nextRetryAtMs = nowMs + catalogFailureBackoffMs;
          } else if (catalogFailureBackoffMs > 0) {
            setBoundedEntry(
              cache.entries,
              pluginId,
              { kind: "failure", result: fallback, retryAfterMs: nowMs + catalogFailureBackoffMs, workerHandle },
              catalogCacheMaxEntries,
            );
          }
        }
        return fallback;
      }
    })().finally(() => {
      if (cache.inFlight.get(pluginId) === task) {
        cache.inFlight.delete(pluginId);
      }
    });
    cache.inFlight.set(pluginId, task);
    return task;
  }

  async function fetchCatalog(
    pluginId: string,
    fetchOptions?: { forceRefresh?: boolean; staleWhileRevalidate?: boolean },
  ): Promise<AiProviderCatalogResult> {
    if (!workerManager?.isRunning(pluginId)) {
      if (workerManager) {
        invalidateAiProviderCatalogCache(workerManager, pluginId);
      }
      return { available: false, reason: "The AI provider worker is currently unavailable.", models: [] };
    }
    const cache = getWorkerCatalogCache(workerManager);
    const workerHandle = currentWorkerHandle(pluginId);
    const nowMs = catalogNow();
    let existing = cache.entries.get(pluginId);
    if (existing && existing.workerHandle !== workerHandle) {
      cache.entries.delete(pluginId);
      existing = undefined;
    }

    if (!fetchOptions?.forceRefresh && existing) {
      if (existing.kind === "available") {
        const ageMs = nowMs - existing.fetchedAtMs;
        if (ageMs < catalogFreshTtlMs) {
          setBoundedEntry(cache.entries, pluginId, existing, catalogCacheMaxEntries);
          return existing.result;
        }
        if (ageMs < catalogStaleTtlMs) {
          setBoundedEntry(cache.entries, pluginId, existing, catalogCacheMaxEntries);
          if (
            fetchOptions?.staleWhileRevalidate !== false
            && !isIdleTaskDrainActive()
            && !cache.inFlight.has(pluginId)
            && (existing.nextRetryAtMs === undefined || nowMs >= existing.nextRetryAtMs)
          ) {
            void trackIdleWork(runCatalogFetch(cache, pluginId, workerHandle, existing)).catch(() => {});
          }
          return existing.result;
        }
        cache.entries.delete(pluginId);
        existing = undefined;
      } else if (nowMs < existing.retryAfterMs) {
        return existing.result;
      } else {
        cache.entries.delete(pluginId);
        existing = undefined;
      }
    }

    if (!fetchOptions?.forceRefresh) {
      const pending = cache.inFlight.get(pluginId);
      if (pending) return pending;
    }

    return runCatalogFetch(cache, pluginId, workerHandle);
  }

  async function canUserAccessOrganizationGrant(
    executor: Pick<Db, "select">,
    companyId: string,
    grantId: string,
    userId?: string | null,
  ): Promise<boolean> {
    if (!userId) return true;
    const audience = await executor
      .select({
        subjectType: connectionGrantMembers.subjectType,
        subjectId: connectionGrantMembers.subjectId,
      })
      .from(connectionGrantMembers)
      .where(
        and(
          eq(connectionGrantMembers.companyId, companyId),
          eq(connectionGrantMembers.grantId, grantId),
        ),
      );
    return (
      audience.length === 0
      || audience.some((member) => member.subjectType === "user" && member.subjectId === userId)
    );
  }

  async function hasUsableConnectionInstall(
    executor: Pick<Db, "select">,
    companyId: string,
    connectionId: string,
    agentId?: string,
  ): Promise<boolean> {
    const installs = await executor
      .select({ id: toolConnectionInstalls.id })
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, companyId),
          eq(toolConnectionInstalls.connectionId, connectionId),
          agentId
            ? or(
                and(
                  eq(toolConnectionInstalls.targetType, "company"),
                  eq(toolConnectionInstalls.targetId, companyId),
                ),
                and(
                  eq(toolConnectionInstalls.targetType, "agent"),
                  eq(toolConnectionInstalls.targetId, agentId),
                ),
              )
            : and(
                eq(toolConnectionInstalls.targetType, "company"),
                eq(toolConnectionInstalls.targetId, companyId),
              ),
        ),
      )
      .limit(1);
    return installs.length > 0;
  }

  async function findExistingManagedConnection(
    companyId: string,
    pluginKey: string,
    descriptor: AiProviderPluginDescriptor,
    access?: { userId?: string | null; agentId?: string },
  ): Promise<AiProviderPluginManagedConnection | null> {
    if (!descriptor.managedHarness) return null;
    const managedUid = managedPluginConnectionUid(pluginKey);
    const provider = managedProviderForProtocol(descriptor.protocol);
    const companyConnections = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
          eq(toolConnections.credentialPolicy, "shared"),
          eq(toolConnections.status, "active"),
          eq(toolConnections.enabled, true),
        ),
      );
    const matchesPlugin = (row: typeof companyConnections[number]) => {
      if (row.uid === managedUid) return true;
      const parsed = aiConnectionMetadataSchema.safeParse((row.config as Record<string, unknown> | null)?.ai);
      return parsed.success && parsed.data.routing?.kind === "plugin" && parsed.data.routing.pluginKey === pluginKey;
    };
    const matchingRows = companyConnections.filter(matchesPlugin);
    const ordered = [
      ...matchingRows.filter((row) => row.uid === managedUid),
      ...matchingRows.filter((row) => row.uid !== managedUid),
    ];
    for (const connection of ordered) {
      const [grant] = await db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, companyId),
            eq(connectionGrants.connectionId, connection.id),
            eq(connectionGrants.kind, "organization"),
            eq(connectionGrants.status, "active"),
          ),
        )
        .limit(1);
      if (!grant) continue;
      if (!(await canUserAccessOrganizationGrant(db, companyId, grant.id, access?.userId))) {
        continue;
      }
      if (!(await hasUsableConnectionInstall(db, companyId, connection.id, access?.agentId))) {
        continue;
      }
      return {
        connectionId: connection.id,
        grantId: grant.id,
        provider,
        method: "api_key",
      };
    }
    return null;
  }

  async function ensureManagedConnection(
    companyId: string,
    pluginKey: string,
    descriptor: AiProviderPluginDescriptor,
    catalogState: AiProviderCatalogResult,
  ): Promise<AiProviderPluginManagedConnection | null> {
    if (!descriptor.managedHarness || descriptor.managedHarness.autoEnable === false) return null;
    if (!catalogState.available || catalogState.models.length === 0) return null;

    const flightKey = `${companyId}:${pluginKey}`;
    const slug = aiProviderPluginSlug(pluginKey);
    const provider = managedProviderForProtocol(descriptor.protocol);
    const routingKey = JSON.stringify({
      slug,
      provider,
      protocol: descriptor.protocol,
      harnesses: descriptor.harnesses ?? null,
      models: catalogState.models,
    });
    const provisionedMap = managedProvisionedCache.get(db);
    const cachedProvisioned = provisionedMap?.get(flightKey);
    if (cachedProvisioned && cachedProvisioned.routingKey === routingKey) {
      const [live] = await db
        .select({
          connectionStatus: toolConnections.status,
          connectionEnabled: toolConnections.enabled,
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
            eq(toolConnections.companyId, companyId),
            eq(toolConnections.id, cachedProvisioned.connectionId),
            eq(connectionGrants.id, cachedProvisioned.grantId),
          ),
        )
        .limit(1);
      if (live) {
        if (live.connectionStatus === "active" && live.connectionEnabled && live.grantStatus === "active") {
          return {
            connectionId: cachedProvisioned.connectionId,
            grantId: cachedProvisioned.grantId,
            provider: cachedProvisioned.provider,
            method: cachedProvisioned.method,
          };
        }
        // Preserve explicit operator disable/archive/revoke without re-provisioning.
        provisionedMap!.delete(flightKey);
        return null;
      }
      provisionedMap!.delete(flightKey);
    }

    let byKey = inFlightManagedEnsure.get(db);
    if (!byKey) {
      byKey = new Map();
      inFlightManagedEnsure.set(db, byKey);
    }
    const existingFlight = byKey.get(flightKey);
    if (existingFlight) return existingFlight;

    const task = (async (): Promise<AiProviderPluginManagedConnection | null> => {
      const managedUid = managedPluginConnectionUid(pluginKey);
      const label = managedAiHarnessLabel({ name: descriptor.name, managedHarness: descriptor.managedHarness });
      const routing = aiProviderRoutingSchema.parse({
        kind: "plugin",
        pluginKey,
        protocol: descriptor.protocol,
        ...(descriptor.harnesses?.length ? { harnesses: descriptor.harnesses } : {}),
        models: catalogState.models,
      });

      const postCommitPublications: ActivityPublication[] = [];
      const ensured = await db.transaction(async (tx) => {
        const companyConnections = await tx
          .select()
          .from(toolConnections)
          .where(
            and(
              eq(toolConnections.companyId, companyId),
              eq(toolConnections.connectionPurpose, "ai"),
              eq(toolConnections.credentialPolicy, "shared"),
            ),
          );

        const matchesPlugin = (row: typeof companyConnections[number]) => {
          if (row.uid === managedUid) return true;
          const parsed = aiConnectionMetadataSchema.safeParse((row.config as Record<string, unknown> | null)?.ai);
          return parsed.success && parsed.data.routing?.kind === "plugin" && parsed.data.routing.pluginKey === pluginKey;
        };

        const matchingRows = companyConnections.filter(matchesPlugin);
        const managedRow = matchingRows.find((row) => row.uid === managedUid);
        const activeManualRow = matchingRows.find((row) => row.uid !== managedUid && row.status === "active" && row.enabled);
        let connection = managedRow ?? activeManualRow;

        // Preserve explicit operator disable/archive instead of recreating or re-enabling access.
        if (connection && (connection.status !== "active" || !connection.enabled)) {
          return null;
        }
        if (!connection && matchingRows.length > 0) {
          return null;
        }

        let createdConnection = false;
        let updatedRouting = false;
        let createdGrant = false;
        let createdInstall = false;

        if (!connection) {
          const applicationKey = `app-gallery:${slug}`;
          await tx
            .insert(toolApplications)
            .values({
              companyId,
              applicationKey,
              name: label,
              type: "mcp_http",
              metadata: { sourceTemplateKey: slug },
              ownerUserId: null,
            })
            .onConflictDoNothing();
          const [app] = await tx
            .select()
            .from(toolApplications)
            .where(
              and(
                eq(toolApplications.companyId, companyId),
                or(
                  eq(toolApplications.applicationKey, applicationKey),
                  eq(toolApplications.name, label),
                ),
              ),
            )
            .limit(1);
          if (!app) {
            logger.warn({ companyId, pluginKey }, "Could not resolve tool application for managed AI provider plugin");
            return null;
          }

          const insertedRows = await tx
            .insert(toolConnections)
            .values({
              companyId,
              applicationId: app.id,
              name: label,
              uid: managedUid,
              connectionPurpose: "ai",
              ownership: "platform_provisioned",
              transport: "runtime_auth",
              authKind: "api_key",
              credentialPolicy: "shared",
              status: "active",
              enabled: true,
              healthStatus: "ok",
              config: {
                sourceTemplateKey: slug,
                ai: {
                  provider,
                  method: "api_key",
                  routing,
                },
                aiIsolatedSubscription: false,
              },
              createdByUserId: null,
            })
            .onConflictDoNothing()
            .returning();
          if (insertedRows.length > 0) {
            connection = insertedRows[0];
            createdConnection = true;
          } else {
            const [existingAfterConflict] = await tx
              .select()
              .from(toolConnections)
              .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.uid, managedUid)))
              .limit(1);
            if (!existingAfterConflict || existingAfterConflict.status !== "active" || !existingAfterConflict.enabled) {
              return null;
            }
            connection = existingAfterConflict;
          }
        } else {
          const currentConfig = (connection.config && typeof connection.config === "object"
            ? connection.config
            : {}) as Record<string, unknown>;
          const currentAi = aiConnectionMetadataSchema.safeParse(currentConfig.ai);
          const needsRoutingUpdate =
            !currentAi.success
            || currentAi.data.provider !== provider
            || currentAi.data.method !== "api_key"
            || !isDeepStrictEqual(currentAi.data.routing, routing)
            || currentConfig.sourceTemplateKey !== slug;
          if (needsRoutingUpdate) {
            await tx
              .update(toolConnections)
              .set({
                config: {
                  ...currentConfig,
                  sourceTemplateKey: slug,
                  ai: {
                    ...(currentAi.success ? currentAi.data : {}),
                    provider,
                    method: "api_key",
                    routing,
                  },
                },
                updatedAt: new Date(),
              })
              .where(eq(toolConnections.id, connection.id));
            updatedRouting = true;
          }
        }

        let [grant] = await tx
          .select()
          .from(connectionGrants)
          .where(
            and(
              eq(connectionGrants.companyId, companyId),
              eq(connectionGrants.connectionId, connection.id),
              eq(connectionGrants.kind, "organization"),
            ),
          )
          .limit(1);

        if (!grant) {
          const insertedGrants = await tx
            .insert(connectionGrants)
            .values({
              companyId,
              connectionId: connection.id,
              kind: "organization",
              subjectUserId: null,
              isDefault: true,
              status: "active",
              providerTenant: {},
              credentialSecretRefs: [],
              createdByUserId: null,
            })
            .onConflictDoNothing()
            .returning();
          if (insertedGrants.length > 0) {
            grant = insertedGrants[0];
            createdGrant = true;
          } else {
            [grant] = await tx
              .select()
              .from(connectionGrants)
              .where(
                and(
                  eq(connectionGrants.companyId, companyId),
                  eq(connectionGrants.connectionId, connection.id),
                  eq(connectionGrants.kind, "organization"),
                ),
              )
              .limit(1);
          }
        }

        // Preserve explicit operator revocation of the organization grant.
        if (!grant || grant.status !== "active") {
          return null;
        }

        if (createdConnection || connection.uid === managedUid) {
          const insertedInstalls = await tx
            .insert(toolConnectionInstalls)
            .values({
              companyId,
              connectionId: connection.id,
              targetType: "company",
              targetId: companyId,
              createdByUserId: null,
            })
            .onConflictDoNothing()
            .returning({ id: toolConnectionInstalls.id });
          createdInstall = insertedInstalls.length > 0;
        }

        if (createdConnection || updatedRouting || createdGrant || createdInstall) {
          await logActivity(
            tx as unknown as Db,
            {
              companyId,
              actorType: "system",
              actorId: "ai-provider-plugin",
              action: createdConnection ? "ai_connection.managed_provisioned" : "ai_connection.managed_updated",
              entityType: "tool_connection",
              entityId: connection.id,
              details: {
                pluginKey,
                grantId: grant.id,
                ownership: connection.ownership,
                createdConnection,
                updatedRouting,
                createdGrant,
                createdInstall,
              },
            },
            postCommitPublications,
          );
        }

        return {
          connectionId: connection.id,
          grantId: grant.id,
          provider,
          method: "api_key" as const,
        };
      });
      for (const publication of postCommitPublications) {
        publishActivity(publication);
      }
      if (ensured) {
        let map = managedProvisionedCache.get(db);
        if (!map) {
          map = new Map();
          managedProvisionedCache.set(db, map);
        }
        setBoundedEntry(map, flightKey, { ...ensured, routingKey }, MAX_MANAGED_PROVISIONED_ENTRIES);
      } else {
        managedProvisionedCache.get(db)?.delete(flightKey);
      }
      return ensured;
    })().finally(() => {
      byKey?.delete(flightKey);
    });

    byKey.set(flightKey, task);
    return task;
  }

  async function ensureManagedConnectionsForCompany(companyId: string): Promise<void> {
    if (!workerManager) return;
    const installed = await db.select().from(plugins).where(eq(plugins.status, "ready"));
    for (const plugin of installed) {
      const descriptor = parseManifestDescriptor(plugin.manifestJson);
      if (!descriptor?.managedHarness || descriptor.managedHarness.autoEnable === false) continue;
      if (!workerManager.isRunning(plugin.id)) continue;
      try {
        const catalogState = await fetchCatalog(plugin.id);
        await ensureManagedConnection(companyId, plugin.pluginKey, descriptor, catalogState);
      } catch (error) {
        logger.warn(
          { companyId, pluginKey: plugin.pluginKey, err: error instanceof Error ? error.message : String(error) },
          "Failed to auto-enable managed AI provider connection for company",
        );
      }
    }
  }

  async function ensureManagedConnectionsForPlugin(pluginKey: string): Promise<void> {
    if (!workerManager) return;
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
    const descriptor = parseManifestDescriptor(plugin?.manifestJson);
    if (!plugin || plugin.status !== "ready" || !descriptor?.managedHarness || descriptor.managedHarness.autoEnable === false) {
      return;
    }
    if (!workerManager.isRunning(plugin.id)) return;
    const catalogState = await fetchCatalog(plugin.id, { forceRefresh: true });
    if (!catalogState.available || catalogState.models.length === 0) return;
    const activeCompanies = await db
      .select({ id: companies.id })
      .from(companies)
      .where(ne(companies.status, "archived"));
    for (const company of activeCompanies) {
      try {
        await ensureManagedConnection(company.id, plugin.pluginKey, descriptor, catalogState);
      } catch (error) {
        logger.warn(
          { companyId: company.id, pluginKey, err: error instanceof Error ? error.message : String(error) },
          "Failed to auto-enable managed AI provider connection for company",
        );
      }
    }
  }

  async function ensureManagedConnectionsForAllCompanies(): Promise<void> {
    if (!workerManager) return;
    const installed = await db.select().from(plugins).where(eq(plugins.status, "ready"));
    const managedPlugins = installed
      .map((plugin) => ({ plugin, descriptor: parseManifestDescriptor(plugin.manifestJson) }))
      .filter(
        (entry): entry is { plugin: typeof installed[number]; descriptor: AiProviderPluginDescriptor } =>
          Boolean(entry.descriptor?.managedHarness && entry.descriptor.managedHarness.autoEnable !== false),
      );
    if (managedPlugins.length === 0) return;
    for (const { plugin } of managedPlugins) {
      await ensureManagedConnectionsForPlugin(plugin.pluginKey);
    }
  }

  async function hiddenPluginKeys(): Promise<Set<string>> {
    const installed = await db.select().from(plugins).where(ne(plugins.status, "uninstalled"));
    const hidden = new Set<string>();
    for (const plugin of installed) {
      const descriptor = parseManifestDescriptor(plugin.manifestJson);
      if (descriptor?.managedHarness?.hideFromPlugins !== false && descriptor?.managedHarness) {
        hidden.add(plugin.pluginKey);
      }
    }
    return hidden;
  }

  async function hiddenPluginSlugs(): Promise<Set<string>> {
    const keys = await hiddenPluginKeys();
    return new Set(Array.from(keys, (key) => aiProviderPluginSlug(key)));
  }

  async function listProviders(options?: {
    companyId?: string;
    userId?: string | null;
    agentId?: string;
  }): Promise<AiProviderPluginSummary[]> {
    const installed = await db.select().from(plugins).where(ne(plugins.status, "uninstalled"));
    const matching = installed
      .map((plugin) => ({ plugin, descriptor: parseManifestDescriptor(plugin.manifestJson) }))
      .filter((entry): entry is { plugin: typeof installed[number]; descriptor: AiProviderPluginDescriptor } => entry.descriptor !== null);

    const results = await Promise.all(
      matching.map(async ({ plugin, descriptor }): Promise<AiProviderPluginSummary> => {
        const base = {
          pluginKey: plugin.pluginKey,
          slug: aiProviderPluginSlug(plugin.pluginKey),
          name: descriptor.name,
          description: descriptor.description,
          protocol: descriptor.protocol,
          ...(descriptor.logoUrl ? { logoUrl: descriptor.logoUrl } : {}),
          ...(descriptor.darkLogoUrl ? { darkLogoUrl: descriptor.darkLogoUrl } : {}),
          ...(descriptor.harnesses ? { harnesses: descriptor.harnesses } : {}),
          ...(descriptor.managedHarness ? { managedHarness: descriptor.managedHarness } : {}),
        };
        if (plugin.status !== "ready") {
          return {
            ...base,
            available: false,
            reason: "Enable this AI provider plugin in Plugins.",
            models: [],
          };
        }
        if (!workerManager) {
          return {
            ...base,
            available: false,
            reason: "The AI provider worker is currently unavailable.",
            models: [],
          };
        }
        const catalogState = await fetchCatalog(plugin.id);
        let managedConnection: AiProviderPluginManagedConnection | null = null;
        if (options?.companyId && descriptor.managedHarness && catalogState.available && catalogState.models.length > 0) {
          try {
            if (descriptor.managedHarness.autoEnable !== false) {
              const ensured = await ensureManagedConnection(options.companyId, plugin.pluginKey, descriptor, catalogState);
              if (
                ensured
                && (await canUserAccessOrganizationGrant(db, options.companyId, ensured.grantId, options.userId))
                && (await hasUsableConnectionInstall(db, options.companyId, ensured.connectionId, options.agentId))
              ) {
                managedConnection = ensured;
              }
            } else {
              managedConnection = await findExistingManagedConnection(
                options.companyId,
                plugin.pluginKey,
                descriptor,
                { userId: options.userId, agentId: options.agentId },
              );
            }
          } catch (error) {
            logger.warn(
              { companyId: options.companyId, pluginKey: plugin.pluginKey, err: error instanceof Error ? error.message : String(error) },
              "Failed to resolve managed AI provider connection",
            );
          }
        }
        return {
          ...base,
          ...(managedConnection ? { managedConnection } : {}),
          available: catalogState.available,
          ...(catalogState.reason ? { reason: catalogState.reason } : {}),
          ...(catalogState.defaultModel ? { defaultModel: catalogState.defaultModel } : {}),
          models: catalogState.models,
        };
      }),
    );

    return results;
  }

  async function catalog() {
    const installed = await db.select().from(plugins).where(ne(plugins.status, "uninstalled"));
    const matching = installed
      .map((plugin) => ({ plugin, descriptor: parseManifestDescriptor(plugin.manifestJson) }))
      .filter(
        (entry): entry is { plugin: typeof installed[number]; descriptor: AiProviderPluginDescriptor } =>
          entry.descriptor !== null && !(entry.descriptor.managedHarness && entry.descriptor.managedHarness.hideFromPlugins !== false),
      );

    return await Promise.all(
      matching.map(async ({ plugin, descriptor }) => {
        if (plugin.status !== "ready") {
          return aiProviderPluginAppDefinition(plugin.pluginKey, descriptor, {
            available: false,
            reason: "Enable this AI provider plugin in Plugins.",
          });
        }
        if (!workerManager) {
          return aiProviderPluginAppDefinition(plugin.pluginKey, descriptor, {
            available: false,
            reason: "The AI provider worker is currently unavailable.",
          });
        }
        const state = await fetchCatalog(plugin.id);
        return aiProviderPluginAppDefinition(plugin.pluginKey, descriptor, {
          available: state.available,
          ...(state.reason ? { reason: state.reason } : {}),
        });
      }),
    );
  }

  async function resolveProviderForCreate(pluginKey: string) {
    const { plugin, descriptor } = await requireReadyPlugin(pluginKey);
    const state = await fetchCatalog(plugin.id, { forceRefresh: true });
    if (!state.available) {
      throw unprocessable(state.reason || `${descriptor.name} is not currently available.`);
    }
    if (state.models.length === 0) {
      throw unprocessable(`${descriptor.name} has no available models configured.`);
    }
    return { plugin, descriptor, catalog: state };
  }

  async function revoke(pluginKey: string, request: AiProviderRevokeRequest): Promise<void> {
    if (!workerManager) return;
    try {
      const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
      if (!plugin || plugin.status !== "ready" || !parseManifestDescriptor(plugin.manifestJson)) return;
      if (!workerManager.isRunning(plugin.id)) return;
      await withTimeout(
        workerManager.call(plugin.id, "revokeAiProviderRuntime", request),
        REVOKE_RPC_TIMEOUT_MS,
        "Timed out revoking AI provider runtime lease",
      );
    } catch (error) {
      logger.warn(
        { pluginKey, connectionId: request.connectionId, leaseId: request.leaseId, err: error instanceof Error ? error.message : String(error) },
        "Failed to revoke AI provider plugin runtime lease",
      );
    }
  }

  async function prepareRuntime(pluginKey: string, request: AiProviderRuntimeRequest) {
    const { plugin, descriptor } = await requireReadyPlugin(pluginKey);
    const currentCatalog = await fetchCatalog(plugin.id, { forceRefresh: true });
    if (!currentCatalog.available) {
      throw unprocessable(currentCatalog.reason || `${descriptor.name} is not currently available.`);
    }
    let abandoned = false;
    const workerRequest: AiProviderRuntimeRequest =
      descriptor.managedHarness?.hideModelSelector
        ? {
            companyId: request.companyId,
            connectionId: request.connectionId,
            grantId: request.grantId,
            agentId: request.agentId,
            protocol: request.protocol,
            isProbe: request.isProbe,
          }
        : request;
    const pendingCall = workerManager!.call(plugin.id, "prepareAiProviderRuntime", workerRequest);
    void pendingCall.then(
      (lateRaw) => {
        if (!abandoned) return;
        const lateParsed = aiProviderRuntimeResultSchema.safeParse(lateRaw);
        const lateLeaseId = lateParsed.success ? lateParsed.data.leaseId : undefined;
        if (!lateLeaseId) return;
        void revoke(pluginKey, {
          companyId: request.companyId,
          connectionId: request.connectionId,
          grantId: request.grantId,
          agentId: request.agentId,
          leaseId: lateLeaseId,
        });
      },
      () => {
        // Ignore late rejections after the caller has already timed out.
      },
    );
    let raw: unknown;
    try {
      raw = await withTimeout(
        pendingCall,
        prepareTimeoutMs,
        `Timed out preparing ${descriptor.name} runtime credentials`,
      );
    } catch (error) {
      abandoned = true;
      const message = error instanceof Error && error.message ? error.message : `${descriptor.name} could not prepare runtime credentials.`;
      throw unprocessable(message);
    }
    const parsed = aiProviderRuntimeResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw unprocessable(`${descriptor.name} returned an invalid runtime credential payload.`);
    }
    const leaseId = parsed.data.leaseId;
    let baseUrl: string;
    try {
      baseUrl = validatePluginAiBaseUrl(parsed.data.baseUrl);
    } catch (error) {
      await revoke(pluginKey, {
        companyId: request.companyId,
        connectionId: request.connectionId,
        grantId: request.grantId,
        agentId: request.agentId,
        leaseId,
      });
      throw error;
    }
    const resolvedModel = descriptor.managedHarness?.hideModelSelector
      ? (parsed.data.model ?? currentCatalog.defaultModel ?? currentCatalog.models[0]?.id)
      : parsed.data.model;
    if (descriptor.managedHarness?.hideModelSelector && !resolvedModel) {
      await revoke(pluginKey, {
        companyId: request.companyId,
        connectionId: request.connectionId,
        grantId: request.grantId,
        agentId: request.agentId,
        leaseId,
      });
      throw unprocessable(`${descriptor.name} has no available default model configured.`);
    }
    let releasePromise: Promise<void> | undefined;
    const release = (): Promise<void> => {
      if (!releasePromise) {
        releasePromise = revoke(pluginKey, {
          companyId: request.companyId,
          connectionId: request.connectionId,
          grantId: request.grantId,
          agentId: request.agentId,
          leaseId,
        });
      }
      return releasePromise;
    };
    return {
      baseUrl,
      apiKey: parsed.data.apiKey,
      model: resolvedModel,
      leaseId,
      expiresAt: parsed.data.expiresAt,
      release,
    };
  }

  async function revokeAllForPlugin(pluginKey: string): Promise<void> {
    invalidateManagedConnectionCache(db, undefined, pluginKey);
    if (!workerManager) return;
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
    if (plugin) {
      invalidateAiProviderCatalogCache(workerManager, plugin.id);
    }
    if (!plugin || !parseManifestDescriptor(plugin.manifestJson)) return;
    if (!workerManager.isRunning(plugin.id)) return;
    const rows = await db
      .select({
        id: toolConnections.id,
        companyId: toolConnections.companyId,
        config: toolConnections.config,
      })
      .from(toolConnections)
      .where(and(eq(toolConnections.connectionPurpose, "ai"), ne(toolConnections.status, "archived")));
    const targets: Array<{ companyId: string; connectionId: string }> = [];
    for (const row of rows) {
      if (!row.config || typeof row.config !== "object") continue;
      const parsed = aiConnectionMetadataSchema.safeParse((row.config as Record<string, unknown>).ai);
      if (!parsed.success || parsed.data.routing?.kind !== "plugin" || parsed.data.routing.pluginKey !== pluginKey) {
        continue;
      }
      targets.push({ companyId: row.companyId, connectionId: row.id });
    }
    if (targets.length === 0) return;

    const results = await Promise.allSettled(
      targets.map((target) =>
        withTimeout(
          workerManager.call(plugin.id, "revokeAiProviderRuntime", target),
          REVOKE_RPC_TIMEOUT_MS,
          "Timed out revoking AI provider runtime lease",
        ),
      ),
    );

    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      if (result.status === "rejected") {
        logger.warn(
          {
            pluginKey,
            connectionId: targets[i]!.connectionId,
            err: result.reason instanceof Error ? result.reason.message : String(result.reason),
          },
          "Failed to revoke AI provider plugin runtime lease during plugin shutdown",
        );
      }
    }
  }

  async function revokeForConnection(
    companyId: string,
    connectionId: string,
    scope: { grantId?: string; agentId?: string } = {},
  ): Promise<void> {
    if (!workerManager) return;
    const [row] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId)));
    if (!row?.config || typeof row.config !== "object") return;
    const aiConfig = (row.config as Record<string, unknown>).ai;
    const parsed = aiConnectionMetadataSchema.safeParse(aiConfig);
    if (!parsed.success || parsed.data.routing?.kind !== "plugin" || !parsed.data.routing.pluginKey) return;
    invalidateManagedConnectionCache(db, companyId, parsed.data.routing.pluginKey);
    await revoke(parsed.data.routing.pluginKey, {
      companyId,
      connectionId,
      ...(scope.grantId ? { grantId: scope.grantId } : {}),
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
    });
  }

  async function readConnectionPluginKey(companyId: string, connectionId: string): Promise<string | null> {
    const [row] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId)));
    if (!row?.config || typeof row.config !== "object") return null;
    const parsed = aiConnectionMetadataSchema.safeParse((row.config as Record<string, unknown>).ai);
    return parsed.success && parsed.data.routing?.kind === "plugin" ? (parsed.data.routing.pluginKey ?? null) : null;
  }

  async function isPluginReady(pluginKey: string): Promise<boolean> {
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
    return Boolean(plugin && plugin.status === "ready" && parseManifestDescriptor(plugin.manifestJson));
  }

  return {
    listProviders,
    catalog,
    ensureManagedConnectionsForCompany,
    ensureManagedConnectionsForPlugin,
    ensureManagedConnectionsForAllCompanies,
    hiddenPluginKeys,
    hiddenPluginSlugs,
    resolveProviderForCreate,
    prepareRuntime,
    revoke,
    revokeForConnection,
    revokeAllForPlugin,
    readConnectionPluginKey,
    isPluginReady,
  };
}
