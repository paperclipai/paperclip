import { notifyPluginAvailability } from "./delivery-work-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { isDeepStrictEqual } from "node:util";
import { writePluginJobChange } from "./plugin-job-work-notifications.js";
import { asc, eq, inArray, isNull, ne, sql, and } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  companySkills,
  pluginManagedResources,
  plugins,
  pluginConfig,
  pluginCompanySettings,
  pluginEntities,
  pluginJobs,
  pluginJobRuns,
  pluginWebhookDeliveries,
} from "@paperclipai/db";
import type {
  PaperclipPluginManifestV1,
  PluginStatus,
  InstallPlugin,
  UpdatePluginStatus,
  UpsertPluginConfig,
  PatchPluginConfig,
  PluginCompanySettings,
  PluginEntityRecord,
  PluginEntityQuery,
  PluginJobRecord,
  PluginJobRunRecord,
  PluginWebhookDeliveryRecord,
  PluginJobStatus,
  PluginJobRunStatus,
  PluginJobRunTrigger,
  PluginWebhookDeliveryStatus,
} from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { invalidateMcpBrokerIdentityCache } from "./mcp-broker-plugin.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { TERMINAL_WORKSPACE_PLUGIN_HINT } from "./terminal-workspace-work.js";
import { announcePluginManifestChange } from "./plugin-manifest-revision.js";

function sameBundledPluginRegistration(existing: typeof plugins.$inferSelect, packageName: string, manifest: PaperclipPluginManifestV1): boolean {
  return existing.pluginKey === manifest.id && existing.packageName === packageName && existing.version === manifest.version && isDeepStrictEqual(existing.manifestJson, manifest);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Detect if a Postgres error is a unique-constraint violation on the
 * `plugins_plugin_key_idx` unique index.
 */
function isPluginKeyConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as { code?: string; constraint?: string; constraint_name?: string };
  const constraint = err.constraint ?? err.constraint_name;
  return err.code === "23505" && constraint === "plugins_plugin_key_idx";
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * PluginRegistry – CRUD operations for the `plugins` and `plugin_config`
 * tables.  Follows the same factory-function pattern used by the rest of
 * the Paperclip service layer.
 *
 * This is the lowest-level persistence layer for plugins. Higher-level
 * concerns such as lifecycle state-machine enforcement and capability
 * gating are handled by {@link pluginLifecycleManager} and
 * {@link pluginCapabilityValidator} respectively.
 *
 * @see PLUGIN_SPEC.md §21.3 — Required Tables
 */
export function pluginRegistryService(db: Db) {
  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  async function getById(id: string, database: Db = db) {
    return database
      .select()
      .from(plugins)
      .where(eq(plugins.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function getByKey(pluginKey: string) {
    return db
      .select()
      .from(plugins)
      .where(eq(plugins.pluginKey, pluginKey))
      .then((rows) => rows[0] ?? null);
  }

  async function writeWorkspaceProviderChange<T>(reconsiderWorkspaces: boolean, write: (database: Db) => Promise<T>): Promise<T> {
    return db.transaction(async tx => {
      await notifyExternalObjectRefresh(tx);
      await notifyPluginAvailability(tx);
      if (reconsiderWorkspaces) await notifyDeliveryWork(tx, DELIVERY_QUEUES.terminalWorkspaces, TERMINAL_WORKSPACE_PLUGIN_HINT);
      return write(tx as unknown as Db);
    });
  }

  // Only an explicit manifest change or uninstall withdraws a managed
  // skill. Keep its version and binding for pinned runs and reinstalls.
  async function reconcileSkillDeclarations(database: Pick<Db, "select" | "update">, pluginId: string, manifest?: PaperclipPluginManifestV1) {
    const keys = manifest?.skills?.map(skill => skill.skillKey) ?? [];
    const declared = keys.length ? inArray(pluginManagedResources.resourceKey, keys) : sql`false`;
    await database.update(companySkills).set({
      metadata: sql`case when ${declared} then ${companySkills.metadata} - 'skillSourceState'
        else coalesce(${companySkills.metadata}, '{}'::jsonb) || '{"skillSourceState":"removed"}'::jsonb end`,
      updatedAt: new Date(),
    }).from(pluginManagedResources).where(and(
      eq(pluginManagedResources.pluginId, pluginId),
      eq(pluginManagedResources.companyId, companySkills.companyId),
      eq(pluginManagedResources.resourceKind, "skill"),
      eq(pluginManagedResources.resourceId, companySkills.id),
      sql`(${declared}) = coalesce(${companySkills.metadata}->>'skillSourceState' = 'removed', false)`,
    ));
  }

  async function nextInstallOrder(): Promise<number> {
    const result = await db
      .select({ maxOrder: sql<number>`coalesce(max(${plugins.installOrder}), 0)` })
      .from(plugins);
    return (result[0]?.maxOrder ?? 0) + 1;
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  return {
    // ----- Read -----------------------------------------------------------

    /** List all registered plugins ordered by install order. */
    list: (filter?: { sandboxProviderDriverKey: string }) => {
      const query = db.select().from(plugins);
      const driverKey = filter?.sandboxProviderDriverKey;
      return (driverKey === undefined ? query : query.where(sql`${plugins.manifestJson} @> ${JSON.stringify({
        environmentDrivers: [{ driverKey, kind: "sandbox_provider" }],
      })}::jsonb`)).orderBy(asc(plugins.installOrder));
    },

    /**
     * List installed plugins (excludes soft-deleted/uninstalled).
     * Use for Plugin Manager and default API list so uninstalled plugins do not appear.
     */
    listInstalled: () =>
      db
        .select()
        .from(plugins)
        .where(ne(plugins.status, "uninstalled"))
        .orderBy(asc(plugins.installOrder)),

    /** List plugins filtered by status. */
    listByStatus: (status: PluginStatus) =>
      db
        .select()
        .from(plugins)
        .where(eq(plugins.status, status))
        .orderBy(asc(plugins.installOrder)),

    /** Get a single plugin by primary key. */
    getById,

    /** Get a single plugin by its unique `pluginKey`. */
    getByKey,

    // ----- Install / Register --------------------------------------------

    /**
     * Register (install) a new plugin.
     *
     * The caller is expected to have already resolved and validated the
     * manifest from the package.  This method persists the plugin row and
     * assigns the next install order.
     */
    install: async (input: InstallPlugin, manifest: PaperclipPluginManifestV1, options: { idempotent?: boolean } = {}) => {
      const existing = await getByKey(manifest.id);
      if (existing) {
        if (existing.status !== "uninstalled") {
          if (options.idempotent && sameBundledPluginRegistration(existing, input.packageName, manifest)) return existing;
          throw conflict(`Plugin already installed: ${manifest.id}`);
        }

        // Reinstall after soft-delete: reactivate the existing row so plugin-scoped
        // data and references remain stable across uninstall/reinstall cycles.
        return db.transaction(async tx => {
          const [row] = await tx.update(plugins).set({
            packageName: input.packageName,
            packagePath: options.idempotent ? existing.packagePath : input.packagePath ?? null,
            version: manifest.version, apiVersion: manifest.apiVersion, categories: manifest.categories,
            manifestJson: manifest, status: "installed", lastError: null, updatedAt: new Date(),
          }).where(eq(plugins.id, existing.id)).returning();
          await reconcileSkillDeclarations(tx, existing.id, manifest);
          return row ?? null;
        })
          .finally(announcePluginManifestChange);
      }

      const installOrder = await nextInstallOrder();

      try {
        const insertion = db
          .insert(plugins)
          .values({
            pluginKey: manifest.id,
            packageName: input.packageName,
            version: manifest.version,
            apiVersion: manifest.apiVersion,
            categories: manifest.categories,
            manifestJson: manifest,
            status: "installed" as PluginStatus,
            installOrder,
            packagePath: input.packagePath ?? null,
          });
        const rows = await (options.idempotent
          ? insertion.onConflictDoNothing({ target: plugins.pluginKey })
          : insertion).returning();
        announcePluginManifestChange();
        if (rows[0]) return rows[0];
        const concurrent = await getByKey(manifest.id);
        if (concurrent && concurrent.status !== "uninstalled" && sameBundledPluginRegistration(concurrent, input.packageName, manifest)) return concurrent;
        throw conflict(`Plugin registration differs from the current image: ${manifest.id}`);
      } catch (error) {
        if (isPluginKeyConflict(error)) {
          throw conflict(`Plugin already installed: ${manifest.id}`);
        }
        throw error;
      }
    },

    // ----- Update ---------------------------------------------------------

    /**
     * Update a plugin's manifest and version (e.g. on upgrade).
     * The plugin must already exist.
     */
    update: async (
      id: string,
      data: {
        packageName?: string;
        packagePath?: string;
        status?: "upgrade_pending";
        version?: string;
        manifest?: PaperclipPluginManifestV1;
      },
    ) => {
      const plugin = await getById(id);
      if (!plugin) throw notFound("Plugin not found");

      const setClause: Partial<typeof plugins.$inferInsert> & { updatedAt: Date } = {
        updatedAt: new Date(),
      };
      if (data.packageName !== undefined) setClause.packageName = data.packageName;
      if (data.packagePath !== undefined) setClause.packagePath = data.packagePath;
      if (data.status !== undefined) {
        setClause.status = data.status;
        setClause.lastError = null;
      }
      if (data.version !== undefined) setClause.version = data.version;
      if (data.manifest !== undefined) {
        setClause.manifestJson = data.manifest;
        setClause.apiVersion = data.manifest.apiVersion;
        setClause.categories = data.manifest.categories;
      }

      const workspaceProviderChanged = data.manifest !== undefined
        && !isDeepStrictEqual(plugin.manifestJson.workspaceProvider, data.manifest.workspaceProvider);
      return writeWorkspaceProviderChange(workspaceProviderChanged, async database => {
        const [row] = await database.update(plugins).set(setClause).where(eq(plugins.id, id)).returning();
        if (data.manifest) await reconcileSkillDeclarations(database, id, data.manifest);
        return row ?? null;
      }).finally(announcePluginManifestChange);
    },

    // ----- Status ---------------------------------------------------------

    /** Update a plugin's lifecycle status and optional error message. */
    updateStatus: async (id: string, input: UpdatePluginStatus) => {
      const plugin = await getById(id);
      if (!plugin) throw notFound("Plugin not found");

      const workspaceProviderActivated = Boolean(plugin.manifestJson.workspaceProvider)
        && plugin.status !== "ready" && input.status === "ready";
      return writeWorkspaceProviderChange(workspaceProviderActivated, database => database
        .update(plugins)
        .set({
          status: input.status,
          lastError: input.lastError ?? null,
          updatedAt: new Date(),
        })
        .where(eq(plugins.id, id))
        .returning()
        .then((rows) => rows[0] ?? null)).finally(announcePluginManifestChange);
    },

    /**
     * Update status and error only while the row still has the expected status
     * (and, when given, an error with the expected prefix). Returns null when a
     * concurrent change such as a disable or an uninstall won.
     */
    updateStatusIf: async (id: string, expected: { status: string; lastErrorPrefix?: string }, input: UpdatePluginStatus) => {
      const plugin = await getById(id);
      if (!plugin || plugin.status !== expected.status) return null;
      const workspaceProviderActivated = Boolean(plugin.manifestJson.workspaceProvider)
        && plugin.status !== "ready" && input.status === "ready";
      return writeWorkspaceProviderChange(workspaceProviderActivated, database => database
        .update(plugins)
        .set({ status: input.status, lastError: input.lastError ?? null, updatedAt: new Date() })
        .where(and(eq(plugins.id, id), eq(plugins.status, expected.status as typeof plugin.status),
          expected.lastErrorPrefix === undefined ? undefined
            : sql`starts_with(${plugins.lastError}, ${expected.lastErrorPrefix})`))
        .returning()
        .then((rows) => rows[0] ?? null)).finally(announcePluginManifestChange);
    },

    wasOperatorDisabled: async (pluginId: string): Promise<boolean> => {
      const [disabled] = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityType, "plugin"),
            eq(activityLog.entityId, pluginId),
            eq(activityLog.action, "plugin.disabled"),
            inArray(activityLog.actorType, ["user", "system"]),
          ),
        )
        .limit(1);
      return Boolean(disabled);
    },

    // ----- Uninstall / Remove --------------------------------------------

    /**
     * Uninstall a plugin.
     *
     * When `removeData` is true the plugin row (and cascaded config) is
     * hard-deleted.  Otherwise the status is set to `"uninstalled"` for
     * a soft-delete that preserves the record.
     */
    uninstall: async (id: string, removeData = false) => {
      const plugin = await getById(id);
      if (!plugin) throw notFound("Plugin not found");

      return writePluginJobChange(db, async db => {
        await notifyExternalObjectRefresh(db);
        await db.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, id)).for("update");
        await reconcileSkillDeclarations(db, id);
        if (removeData) {
          // Hard delete – plugin_config cascades via FK onDelete
          return db
            .delete(plugins)
            .where(eq(plugins.id, id))
            .returning()
            .then((rows) => rows[0] ?? null);
        }

        // Soft delete – mark as uninstalled
        return db
          .update(plugins)
          .set({
            status: "uninstalled" as PluginStatus,
            updatedAt: new Date(),
          })
          .where(eq(plugins.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
      }).finally(announcePluginManifestChange);
    },

    // ----- Config ---------------------------------------------------------

    /** Retrieve a plugin's company-scoped configuration. */
    getConfig: (pluginId: string, companyId: string) =>
      db
        .select()
        .from(pluginConfig)
        .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
        .then((rows) => rows[0] ?? null),

    /**
     * List every company-scoped configuration row for a plugin.
     *
     * Plugin config is company-scoped, but a worker is spawned once per plugin
     * (not per company). Callers such as the plugin loader use this to replay
     * each configured company's config to a freshly-started worker, so a
     * proactive plugin that never runs inside a company-scoped invocation (and
     * therefore cannot resolve `ctx.config.get(companyId)`) still receives its
     * configuration at startup.
     *
     * Ordered deterministically by companyId: the startup replay delivers these
     * rows to a single worker via `configChanged`, and a single-tenant worker
     * binds to the first company it sees. Without a stable order the worker
     * would bind to a nondeterministic (DB-dependent) company across restarts.
     */
    listConfigs: (pluginId: string) =>
      db
        .select()
        .from(pluginConfig)
        .where(eq(pluginConfig.pluginId, pluginId))
        .orderBy(asc(pluginConfig.companyId)),

    /**
     * Create or fully replace a plugin's company-scoped configuration.
     * If a config row already exists for the plugin/company pair it is replaced;
     * otherwise a new row is inserted.
     */
    upsertConfig: async (pluginId: string, companyId: string, input: UpsertPluginConfig) => {
      return db.transaction(async tx => {
        const db = tx as unknown as Db;
        await notifyDeliveryWork(db, DELIVERY_QUEUES.pluginLifecycle);
        await notifyPluginAvailability(db);
        await notifyExternalObjectRefresh(db, companyId);
        const plugin = await getById(pluginId, db);
        if (!plugin) throw notFound("Plugin not found");

        const existing = await db
          .select()
          .from(pluginConfig)
          .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
          .then((rows) => rows[0] ?? null);

        if (existing) {
          return db
            .update(pluginConfig)
            .set({
              configJson: input.configJson,
              lastError: null,
              updatedAt: new Date(),
            })
            .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
            .returning()
            .then((rows) => rows[0]);
        }

        return db
          .insert(pluginConfig)
          .values({
            pluginId,
            companyId,
            configJson: input.configJson,
          })
          .returning()
          .then((rows) => rows[0]);
      });
    },

    /**
     * Partially update a plugin's company-scoped configuration via shallow merge.
     * If no config row exists yet one is created with the supplied values.
     */
    patchConfig: async (pluginId: string, companyId: string, input: PatchPluginConfig) => {
      return db.transaction(async tx => {
        const db = tx as unknown as Db;
        await notifyDeliveryWork(db, DELIVERY_QUEUES.pluginLifecycle);
        await notifyPluginAvailability(db);
        await notifyExternalObjectRefresh(db, companyId);
        const plugin = await getById(pluginId, db);
        if (!plugin) throw notFound("Plugin not found");

        const existing = await db
          .select()
          .from(pluginConfig)
          .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
          .then((rows) => rows[0] ?? null);

        if (existing) {
          const merged = { ...existing.configJson, ...input.configJson };
          return db
            .update(pluginConfig)
            .set({
              configJson: merged,
              lastError: null,
              updatedAt: new Date(),
            })
            .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
            .returning()
            .then((rows) => rows[0]);
        }

        return db
          .insert(pluginConfig)
          .values({
            pluginId,
            companyId,
            configJson: input.configJson,
          })
          .returning()
          .then((rows) => rows[0]);
      });
    },

    /**
     * Record an error against a plugin's config (e.g. validation failure
     * against the plugin's instanceConfigSchema).
     */
    setConfigError: async (pluginId: string, companyId: string, lastError: string | null) => {
      const rows = await db
        .update(pluginConfig)
        .set({ lastError, updatedAt: new Date() })
        .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
        .returning();

      if (rows.length === 0) throw notFound("Plugin config not found");
      return rows[0];
    },

    /** Delete a plugin's config row. */
    deleteConfig: async (pluginId: string, companyId: string) => {
      const rows = await db
        .delete(pluginConfig)
        .where(and(eq(pluginConfig.pluginId, pluginId), eq(pluginConfig.companyId, companyId)))
        .returning();

      return rows[0] ?? null;
    },

    // ----- Company settings ----------------------------------------------

    /** Retrieve company-scoped plugin settings. */
    getCompanySettings: (pluginId: string, companyId: string): Promise<PluginCompanySettings | null> =>
      db
        .select()
        .from(pluginCompanySettings)
        .where(and(
          eq(pluginCompanySettings.pluginId, pluginId),
          eq(pluginCompanySettings.companyId, companyId),
        ))
        .then((rows) => rows[0] ?? null) as Promise<PluginCompanySettings | null>,

    /** Create or replace company-scoped plugin settings. */
    upsertCompanySettings: async (
      pluginId: string,
      companyId: string,
      input: { enabled?: boolean; settingsJson: Record<string, unknown>; lastError?: string | null },
    ): Promise<PluginCompanySettings> => {
      let mcpBrokerEnabledChanged = false;
      const result = await db.transaction(async tx => {
        const txDb = tx as unknown as Db;
        await notifyDeliveryWork(txDb, DELIVERY_QUEUES.pluginLifecycle);
        await notifyPluginAvailability(txDb);
        await notifyExternalObjectRefresh(txDb, companyId);
        const plugin = await getById(pluginId, txDb);
        if (!plugin) throw notFound("Plugin not found");

        const existing = await txDb
          .select()
          .from(pluginCompanySettings)
          .where(and(
            eq(pluginCompanySettings.pluginId, pluginId),
            eq(pluginCompanySettings.companyId, companyId),
          ))
          .then((rows) => rows[0] ?? null);

        const wasEnabled = existing?.enabled ?? true;
        const nextEnabled = input.enabled ?? existing?.enabled ?? true;

        if (plugin.manifestJson.workspaceProvider && existing?.enabled === false && input.enabled === true) {
          await notifyDeliveryWork(txDb, DELIVERY_QUEUES.terminalWorkspaces, TERMINAL_WORKSPACE_PLUGIN_HINT);
        }
        if (plugin.manifestJson.capabilities?.includes("mcp.broker.provide") && wasEnabled !== nextEnabled) {
          mcpBrokerEnabledChanged = true;
          await notifyDeliveryWork(txDb, DELIVERY_QUEUES.mcpRevocationIndex, companyId);
        }

        if (existing) {
          return txDb
            .update(pluginCompanySettings)
            .set({
              enabled: nextEnabled,
              settingsJson: input.settingsJson,
              lastError: input.lastError ?? null,
              updatedAt: new Date(),
            })
            .where(eq(pluginCompanySettings.id, existing.id))
            .returning()
            .then((rows) => rows[0]) as Promise<PluginCompanySettings>;
        }

        return txDb
          .insert(pluginCompanySettings)
          .values({
            pluginId,
            companyId,
            enabled: nextEnabled,
            settingsJson: input.settingsJson,
            lastError: input.lastError ?? null,
          })
          .returning()
          .then((rows) => rows[0]) as Promise<PluginCompanySettings>;
      });
      if (mcpBrokerEnabledChanged) {
        const workerManager = getRegisteredPluginWorkerManager(db);
        if (workerManager) {
          invalidateMcpBrokerIdentityCache(workerManager, pluginId);
        }
      }
      return result;
    },

    // ----- Entities -------------------------------------------------------

    /**
     * List persistent entity mappings owned by a specific plugin, with filtering and pagination.
     *
     * @param pluginId - The UUID of the plugin.
     * @param query - Optional filters (type, externalId) and pagination (limit, offset).
     * @returns A list of matching `PluginEntityRecord` objects.
     */
    listEntities: (pluginId: string, query?: PluginEntityQuery) => {
      const conditions = [eq(pluginEntities.pluginId, pluginId)];
      if (query?.entityType) conditions.push(eq(pluginEntities.entityType, query.entityType));
      if (query?.externalId) conditions.push(eq(pluginEntities.externalId, query.externalId));
      if (query?.scopeKind) conditions.push(eq(pluginEntities.scopeKind, query.scopeKind));
      if (query?.scopeId) conditions.push(eq(pluginEntities.scopeId, query.scopeId));

      return db
        .select()
        .from(pluginEntities)
        .where(and(...conditions))
        .orderBy(asc(pluginEntities.createdAt))
        .limit(query?.limit ?? 100)
        .offset(query?.offset ?? 0);
    },

    /**
     * Look up a plugin-owned entity mapping by its external identifier.
     *
     * Scope matches `plugin_entities_external_idx` (NULLS NOT DISTINCT):
     * pass the owning `companyId` (or `null` for instance-scope) to retrieve
     * the row that belongs to that tenant. Two companies can share the same
     * `(pluginId, entityType, externalId)` tuple — omitting `companyId` would
     * return the first matched row regardless of tenant, which is unsafe.
     *
     * @param pluginId - The UUID of the plugin.
     * @param entityType - The type of entity (e.g., 'project', 'issue').
     * @param externalId - The identifier in the external system.
     * @param companyId - Tenant scope; `null` for instance-scope entities.
     * @returns The matching `PluginEntityRecord` or null.
     */
    getEntityByExternalId: (
      pluginId: string,
      entityType: string,
      externalId: string,
      companyId: string | null,
    ) => {
      const companyIdPredicate =
        companyId == null
          ? isNull(pluginEntities.companyId)
          : eq(pluginEntities.companyId, companyId);
      return db
        .select()
        .from(pluginEntities)
        .where(
          and(
            companyIdPredicate,
            eq(pluginEntities.pluginId, pluginId),
            eq(pluginEntities.entityType, entityType),
            eq(pluginEntities.externalId, externalId),
          ),
        )
        .then((rows) => rows[0] ?? null);
    },

    /**
     * Create or update a persistent mapping between a Paperclip object and an
     * external entity.
     *
     * @param pluginId - The UUID of the plugin.
     * @param input - The entity data to persist.
     * @returns The newly created or updated `PluginEntityRecord`.
     */
    upsertEntity: async (
      pluginId: string,
      input: Omit<typeof pluginEntities.$inferInsert, "id" | "pluginId" | "createdAt" | "updatedAt">,
    ) => {
      // Atomic upsert against `plugin_entities_external_idx`
      // (companyId, pluginId, entityType, externalId) with NULLS NOT DISTINCT
      // semantics. Two companies (and instance-scope NULLs) remain isolated by
      // companyId, while concurrent upserts for the same key never race on
      // SELECT-then-INSERT and fail with 23505.
      const now = new Date();
      return db
        .insert(pluginEntities)
        .values({
          ...input,
          pluginId,
          updatedAt: now,
        } as typeof pluginEntities.$inferInsert)
        .onConflictDoUpdate({
          target: [
            pluginEntities.companyId,
            pluginEntities.pluginId,
            pluginEntities.entityType,
            pluginEntities.externalId,
          ],
          set: {
            ...input,
            updatedAt: now,
          },
        })
        .returning()
        .then((rows) => rows[0]);
    },

    /**
     * Delete a specific plugin-owned entity mapping by its internal UUID.
     *
     * @param id - The UUID of the entity record.
     * @returns The deleted record, or null if not found.
     */
    deleteEntity: async (id: string) => {
      const rows = await db
        .delete(pluginEntities)
        .where(eq(pluginEntities.id, id))
        .returning();
      return rows[0] ?? null;
    },

    // ----- Jobs -----------------------------------------------------------

    /**
     * List all scheduled jobs registered for a specific plugin.
     *
     * @param pluginId - The UUID of the plugin.
     * @returns A list of `PluginJobRecord` objects.
     */
    listJobs: (pluginId: string) =>
      db
        .select()
        .from(pluginJobs)
        .where(eq(pluginJobs.pluginId, pluginId))
        .orderBy(asc(pluginJobs.jobKey)),

    /**
     * Look up a plugin job by its unique job key.
     *
     * @param pluginId - The UUID of the plugin.
     * @param jobKey - The key defined in the plugin manifest.
     * @returns The matching `PluginJobRecord` or null.
     */
    getJobByKey: (pluginId: string, jobKey: string) =>
      db
        .select()
        .from(pluginJobs)
        .where(and(eq(pluginJobs.pluginId, pluginId), eq(pluginJobs.jobKey, jobKey)))
        .then((rows) => rows[0] ?? null),

    /**
     * Register or update a scheduled job for a plugin.
     *
     * @param pluginId - The UUID of the plugin.
     * @param jobKey - The unique key for the job.
     * @param input - The schedule (cron) and optional status.
     * @returns The updated or created `PluginJobRecord`.
     */
    upsertJob: async (
      pluginId: string,
      jobKey: string,
      input: { schedule: string; status?: PluginJobStatus },
    ) => {
      return writePluginJobChange(db, async db => {
        return db
          .insert(pluginJobs)
          .values({
            pluginId,
            jobKey,
            schedule: input.schedule,
            status: input.status ?? "active",
          })
          .onConflictDoUpdate({
            target: [pluginJobs.pluginId, pluginJobs.jobKey],
            set: {
              schedule: input.schedule,
              nextRunAt: sql`case when ${pluginJobs.schedule} = ${input.schedule} then ${pluginJobs.nextRunAt} else null end`,
              status: input.status ? input.status : sql`${pluginJobs.status}`,
              updatedAt: new Date(),
            },
          })
          .returning()
          .then((rows) => rows[0]);
      });
    },

    /**
     * Record the start of a specific job execution.
     *
     * Pass the owning `companyId` so `plugin_job_runs.company_id` is populated
     * and the row participates in the `ON DELETE CASCADE` from `companies`.
     * `null` is the explicit instance-scope marker (cron jobs without a tenant);
     * those rows survive company deletes but are still attributable.
     *
     * @param pluginId - The UUID of the plugin.
     * @param jobId - The UUID of the parent job record.
     * @param trigger - What triggered this run (e.g., 'schedule', 'manual').
     * @param companyId - Tenant scope; `null` for instance-scope runs.
     * @returns The newly created `PluginJobRunRecord` in 'pending' status.
     */
    createJobRun: async (
      pluginId: string,
      jobId: string,
      trigger: PluginJobRunTrigger,
      companyId: string | null,
    ) => {
      return writePluginJobChange(db, async db => {
        return db
          .insert(pluginJobRuns)
          .values({
            pluginId,
            jobId,
            companyId,
            trigger,
            status: "pending",
          })
          .returning()
          .then((rows) => rows[0]);
      });
    },

    /**
     * Update the status, duration, and logs of a job execution record.
     *
     * @param runId - The UUID of the job run.
     * @param input - The update fields (status, error, duration, etc.).
     * @returns The updated `PluginJobRunRecord`.
     */
    updateJobRun: async (
      runId: string,
      input: {
        status: PluginJobRunStatus;
        durationMs?: number;
        error?: string;
        logs?: string[];
        startedAt?: Date;
        finishedAt?: Date;
      },
    ) => {
      return writePluginJobChange(db, async db => {
        return db
          .update(pluginJobRuns)
          .set(input)
          .where(eq(pluginJobRuns.id, runId))
          .returning()
          .then((rows) => rows[0] ?? null);
      });
    },

    // ----- Webhooks -------------------------------------------------------

    /**
     * Create a record for an incoming webhook delivery.
     *
     * Pass the owning `companyId` so `plugin_webhook_deliveries.company_id` is
     * populated and the row participates in the `ON DELETE CASCADE` from
     * `companies`. `null` is the explicit instance-scope marker (public
     * webhooks without a tenant); those rows survive company deletes but are
     * still attributable.
     *
     * @param pluginId - The UUID of the receiving plugin.
     * @param webhookKey - The endpoint key defined in the manifest.
     * @param companyId - Tenant scope; `null` for instance-scope deliveries.
     * @param input - The payload, headers, and optional external ID.
     * @returns The newly created `PluginWebhookDeliveryRecord` in 'pending' status.
     */
    createWebhookDelivery: async (
      pluginId: string,
      webhookKey: string,
      companyId: string | null,
      input: {
        externalId?: string;
        payload: Record<string, unknown>;
        headers?: Record<string, string>;
      },
    ) => {
      return db
        .insert(pluginWebhookDeliveries)
        .values({
          pluginId,
          webhookKey,
          companyId,
          externalId: input.externalId,
          payload: input.payload,
          headers: input.headers ?? {},
          status: "pending",
        })
        .returning()
        .then((rows) => rows[0]);
    },

    /**
     * Update the status and processing metrics of a webhook delivery.
     *
     * @param deliveryId - The UUID of the delivery record.
     * @param input - The update fields (status, error, duration, etc.).
     * @returns The updated `PluginWebhookDeliveryRecord`.
     */
    updateWebhookDelivery: async (
      deliveryId: string,
      input: {
        status: PluginWebhookDeliveryStatus;
        durationMs?: number;
        error?: string;
        startedAt?: Date;
        finishedAt?: Date;
      },
    ) => {
      return db
        .update(pluginWebhookDeliveries)
        .set(input)
        .where(eq(pluginWebhookDeliveries.id, deliveryId))
        .returning()
        .then((rows) => rows[0] ?? null);
    },
  };
}
