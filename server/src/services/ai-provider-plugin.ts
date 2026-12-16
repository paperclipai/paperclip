import { and, eq, ne } from "drizzle-orm";
import { plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiProviderCatalogResultSchema,
  aiProviderPluginAppDefinition,
  aiProviderPluginDescriptorSchema,
  aiProviderPluginSlug,
  aiProviderRuntimeResultSchema,
  type AiProviderCatalogResult,
  type AiProviderPluginDescriptor,
  type AiProviderPluginSummary,
  type AiProviderRevokeRequest,
  type AiProviderRuntimeRequest,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isLoopbackHost } from "../url-utils.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const CATALOG_RPC_TIMEOUT_MS = 5_000;
const PREPARE_RPC_TIMEOUT_MS = 15_000;
const REVOKE_RPC_TIMEOUT_MS = 5_000;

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
  options?: { prepareTimeoutMs?: number },
) {
  const prepareTimeoutMs = options?.prepareTimeoutMs ?? PREPARE_RPC_TIMEOUT_MS;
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

  async function fetchCatalog(pluginId: string): Promise<AiProviderCatalogResult> {
    if (!workerManager?.isRunning(pluginId)) {
      return { available: false, reason: "The AI provider worker is currently unavailable.", models: [] };
    }
    try {
      const raw = await withTimeout(
        workerManager.call(pluginId, "getAiProviderCatalog", {}),
        CATALOG_RPC_TIMEOUT_MS,
        "Timed out loading AI provider catalog",
      );
      const parsed = aiProviderCatalogResultSchema.safeParse(raw);
      if (!parsed.success) {
        logger.warn({ pluginId }, "AI provider plugin returned an invalid catalog payload");
        return { available: false, reason: "The AI provider returned an invalid catalog.", models: [] };
      }
      return parsed.data;
    } catch (error) {
      logger.warn(
        { pluginId, err: error instanceof Error ? error.message : String(error) },
        "Failed to load AI provider catalog from plugin worker",
      );
      return { available: false, reason: "The AI provider is temporarily unavailable.", models: [] };
    }
  }

  async function listProviders(): Promise<AiProviderPluginSummary[]> {
    const installed = await db.select().from(plugins).where(ne(plugins.status, "uninstalled"));
    const matching = installed
      .map((plugin) => ({ plugin, descriptor: parseManifestDescriptor(plugin.manifestJson) }))
      .filter((entry): entry is { plugin: typeof installed[number]; descriptor: AiProviderPluginDescriptor } => entry.descriptor !== null);

    const results = await Promise.all(
      matching.map(async ({ plugin, descriptor }): Promise<AiProviderPluginSummary> => {
        if (plugin.status !== "ready") {
          return {
            pluginKey: plugin.pluginKey,
            slug: aiProviderPluginSlug(plugin.pluginKey),
            name: descriptor.name,
            description: descriptor.description,
            protocol: descriptor.protocol,
            ...(descriptor.harnesses ? { harnesses: descriptor.harnesses } : {}),
            available: false,
            reason: "Enable this AI provider plugin in Plugins.",
            models: [],
          };
        }
        if (!workerManager) {
          return {
            pluginKey: plugin.pluginKey,
            slug: aiProviderPluginSlug(plugin.pluginKey),
            name: descriptor.name,
            description: descriptor.description,
            protocol: descriptor.protocol,
            ...(descriptor.harnesses ? { harnesses: descriptor.harnesses } : {}),
            available: false,
            reason: "The AI provider worker is currently unavailable.",
            models: [],
          };
        }
        const catalog = await fetchCatalog(plugin.id);
        return {
          pluginKey: plugin.pluginKey,
          slug: aiProviderPluginSlug(plugin.pluginKey),
          name: descriptor.name,
          description: descriptor.description,
          protocol: descriptor.protocol,
          ...(descriptor.harnesses ? { harnesses: descriptor.harnesses } : {}),
          available: catalog.available,
          ...(catalog.reason ? { reason: catalog.reason } : {}),
          ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
          models: catalog.models,
        };
      }),
    );

    return results;
  }

  async function catalog() {
    const installed = await db.select().from(plugins).where(ne(plugins.status, "uninstalled"));
    const matching = installed
      .map((plugin) => ({ plugin, descriptor: parseManifestDescriptor(plugin.manifestJson) }))
      .filter((entry): entry is { plugin: typeof installed[number]; descriptor: AiProviderPluginDescriptor } => entry.descriptor !== null);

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
    const state = await fetchCatalog(plugin.id);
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
    const currentCatalog = await fetchCatalog(plugin.id);
    if (!currentCatalog.available) {
      throw unprocessable(currentCatalog.reason || `${descriptor.name} is not currently available.`);
    }
    let abandoned = false;
    const pendingCall = workerManager!.call(plugin.id, "prepareAiProviderRuntime", request);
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
      model: parsed.data.model,
      leaseId,
      expiresAt: parsed.data.expiresAt,
      release,
    };
  }

  async function revokeAllForPlugin(pluginKey: string): Promise<void> {
    if (!workerManager) return;
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, pluginKey));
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

    const concurrency = Math.min(8, targets.length);
    const deadlineMs = Date.now() + REVOKE_RPC_TIMEOUT_MS;
    let nextIndex = 0;
    let skippedByDeadline = 0;

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (nextIndex < targets.length) {
          const target = targets[nextIndex++]!;
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            skippedByDeadline += 1;
            continue;
          }
          if (!workerManager.isRunning(plugin.id)) return;
          try {
            await withTimeout(
              workerManager.call(plugin.id, "revokeAiProviderRuntime", target),
              remainingMs,
              "Timed out revoking AI provider runtime lease",
            );
          } catch (error) {
            logger.warn(
              {
                pluginKey,
                connectionId: target.connectionId,
                err: error instanceof Error ? error.message : String(error),
              },
              "Failed to revoke AI provider plugin runtime lease during plugin shutdown",
            );
          }
        }
      }),
    );

    if (skippedByDeadline > 0) {
      logger.warn(
        { pluginKey, skippedConnections: skippedByDeadline, totalConnections: targets.length },
        "Skipped remaining AI provider plugin connection revocations after shutdown deadline",
      );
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
    resolveProviderForCreate,
    prepareRuntime,
    revoke,
    revokeForConnection,
    revokeAllForPlugin,
    readConnectionPluginKey,
    isPluginReady,
  };
}
