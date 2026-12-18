import { and, eq, ne, or } from "drizzle-orm";
import {
  authUsers,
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
  AI_PROVIDER_RESTRICTED_REASON,
  aiConnectionMetadataSchema,
  aiProviderPluginAppDefinition,
  aiProviderPluginDescriptorSchema,
  aiProviderPluginSlug,
  aiProviderRoutingSchema,
  aiProviderRuntimeResultSchema,
  isEmailAllowedForDomains,
  managedAiHarnessLabel,
  type AiProviderCatalogResult,
  type AiProviderPluginDescriptor,
  type AiProviderPluginManagedConnection,
  type AiProviderPluginSummary,
  type AiProviderRevokeRequest,
  type AiProviderRuntimeRequest,
} from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isLoopbackHost } from "../url-utils.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import {
  createAiProviderCatalogReader,
  deleteManagedProvisionedEntry,
  invalidateAiProviderCatalogCache,
  invalidateManagedConnectionCache,
  managedConnectionConfigMatches,
  resetAiProviderPluginCachesForTest,
  setManagedProvisionedEntry,
  verifyCachedManagedConnection,
  type AiProviderCatalogCacheOptions,
} from "./ai-provider-catalog-cache.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export {
  invalidateAiProviderCatalogCache,
  invalidateManagedConnectionCache,
  resetAiProviderPluginCachesForTest,
};

const PREPARE_RPC_TIMEOUT_MS = 15_000;
const REVOKE_RPC_TIMEOUT_MS = 5_000;
const inFlightManagedEnsure = new WeakMap<Db, Map<string, Promise<AiProviderPluginManagedConnection | null>>>();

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
    catalogCache?: AiProviderCatalogCacheOptions;
  },
) {
  const prepareTimeoutMs = options?.prepareTimeoutMs ?? PREPARE_RPC_TIMEOUT_MS;
  const fetchCatalog = createAiProviderCatalogReader(workerManager, options?.catalogCache);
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

  async function isUserEligibleForCatalog(
    userId: string | null | undefined,
    catalogState: AiProviderCatalogResult,
  ): Promise<boolean> {
    const allowedDomains = catalogState.allowedUserEmailDomains;
    if (!allowedDomains || allowedDomains.length === 0) return true;
    if (!userId) return false;
    const [user] = await db
      .select({
        email: authUsers.email,
        emailVerified: authUsers.emailVerified,
      })
      .from(authUsers)
      .where(eq(authUsers.id, userId))
      .limit(1);
    return Boolean(user && user.emailVerified && isEmailAllowedForDomains(user.email, allowedDomains));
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
    const routing = aiProviderRoutingSchema.parse({
      kind: "plugin",
      pluginKey,
      protocol: descriptor.protocol,
      ...(descriptor.harnesses?.length ? { harnesses: descriptor.harnesses } : {}),
      models: catalogState.models,
    });
    const routingKey = JSON.stringify({ slug, provider, routing });
    const cachedCheck = await verifyCachedManagedConnection(db, {
      companyId,
      flightKey,
      slug,
      provider,
      routing,
      routingKey,
    });
    if (cachedCheck.hit) return cachedCheck.value;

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

      const postCommitPublications: ActivityPublication[] = [];
      const { ensured, disabledPointer } = await db.transaction(async (tx): Promise<{
        ensured: AiProviderPluginManagedConnection | null;
        disabledPointer: AiProviderPluginManagedConnection | null;
      }> => {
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
          let pointer: AiProviderPluginManagedConnection | null = null;
          if (managedConnectionConfigMatches(connection.config, { slug, provider, routing })) {
            const [disabledGrant] = await tx
              .select({ id: connectionGrants.id })
              .from(connectionGrants)
              .where(
                and(
                  eq(connectionGrants.companyId, companyId),
                  eq(connectionGrants.connectionId, connection.id),
                  eq(connectionGrants.kind, "organization"),
                ),
              )
              .limit(1);
            if (disabledGrant) {
              pointer = { connectionId: connection.id, grantId: disabledGrant.id, provider, method: "api_key" };
            }
          }
          return { ensured: null, disabledPointer: pointer };
        }
        if (!connection && matchingRows.length > 0) {
          return { ensured: null, disabledPointer: null };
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
            return { ensured: null, disabledPointer: null };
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
              return { ensured: null, disabledPointer: null };
            }
            connection = existingAfterConflict;
          }
        } else {
          const currentConfig = (connection.config && typeof connection.config === "object"
            ? connection.config
            : {}) as Record<string, unknown>;
          const currentAi = aiConnectionMetadataSchema.safeParse(currentConfig.ai);
          if (!managedConnectionConfigMatches(currentConfig, { slug, provider, routing })) {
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
          return {
            ensured: null,
            disabledPointer: grant
              ? { connectionId: connection.id, grantId: grant.id, provider, method: "api_key" }
              : null,
          };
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
          ensured: {
            connectionId: connection.id,
            grantId: grant.id,
            provider,
            method: "api_key" as const,
          },
          disabledPointer: null,
        };
      });
      for (const publication of postCommitPublications) {
        publishActivity(publication);
      }
      if (ensured) {
        setManagedProvisionedEntry(db, flightKey, { ...ensured, routingKey });
      } else if (disabledPointer) {
        setManagedProvisionedEntry(db, flightKey, { ...disabledPointer, routingKey });
      } else {
        deleteManagedProvisionedEntry(db, flightKey);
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
        if (catalogState.allowedUserEmailDomains?.length) continue;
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
    if (catalogState.allowedUserEmailDomains?.length) return;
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
        if (catalogState.available && !(await isUserEligibleForCatalog(options?.userId, catalogState))) {
          return {
            ...base,
            available: false,
            reason: AI_PROVIDER_RESTRICTED_REASON,
            models: [],
          };
        }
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

  async function catalog(userId?: string | null) {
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
        if (state.available && !(await isUserEligibleForCatalog(userId, state))) {
          return aiProviderPluginAppDefinition(plugin.pluginKey, descriptor, {
            available: false,
            reason: AI_PROVIDER_RESTRICTED_REASON,
          });
        }
        return aiProviderPluginAppDefinition(plugin.pluginKey, descriptor, {
          available: state.available,
          ...(state.reason ? { reason: state.reason } : {}),
        });
      }),
    );
  }

  async function resolveProviderForCreate(pluginKey: string, userId?: string | null) {
    const { plugin, descriptor } = await requireReadyPlugin(pluginKey);
    const state = await fetchCatalog(plugin.id, { forceRefresh: true });
    if (!state.available) {
      throw unprocessable(state.reason || `${descriptor.name} is not currently available.`);
    }
    if (!(await isUserEligibleForCatalog(userId, state))) {
      throw forbidden(AI_PROVIDER_RESTRICTED_REASON);
    }
    if (state.models.length === 0) {
      throw unprocessable(`${descriptor.name} has no available models configured.`);
    }
    return { plugin, descriptor, catalog: state };
  }

  async function assertUserEligibleForPlugin(pluginKey: string, userId?: string | null): Promise<void> {
    const { plugin, descriptor } = await requireReadyPlugin(pluginKey);
    const state = await fetchCatalog(plugin.id);
    if (!state.available) {
      throw unprocessable(state.reason || `${descriptor.name} is not currently available.`);
    }
    if (!(await isUserEligibleForCatalog(userId, state))) {
      throw forbidden(AI_PROVIDER_RESTRICTED_REASON);
    }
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

  async function prepareRuntime(
    pluginKey: string,
    request: AiProviderRuntimeRequest,
    runtimeOptions?: { enforceUserEligibility?: boolean; userId?: string | null },
  ) {
    const { plugin, descriptor } = await requireReadyPlugin(pluginKey);
    const currentCatalog = await fetchCatalog(plugin.id, { forceRefresh: true });
    if (!currentCatalog.available) {
      throw unprocessable(currentCatalog.reason || `${descriptor.name} is not currently available.`);
    }
    if (runtimeOptions?.enforceUserEligibility && !(await isUserEligibleForCatalog(runtimeOptions.userId, currentCatalog))) {
      throw forbidden(AI_PROVIDER_RESTRICTED_REASON);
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
    assertUserEligibleForPlugin,
    prepareRuntime,
    revoke,
    revokeForConnection,
    revokeAllForPlugin,
    readConnectionPluginKey,
    isPluginReady,
  };
}
