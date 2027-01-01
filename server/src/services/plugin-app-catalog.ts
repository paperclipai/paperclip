/**
 * Connector types provided by plugins.
 *
 * A plugin with the `connectors.provide` capability declares `apps` in its
 * manifest using the built-in app-definition schema. This module turns the
 * apps of every *ready* plugin into namespaced catalog entries and answers one
 * question for the Connectors APIs and the tool gateway: is the connector a
 * connection was made from still available?
 *
 * The plugins table is the source of truth. Several plugin lifecycle managers
 * can exist in one process (and several processes can share one database), so
 * no in-memory event is relied on: every reader that needs an answer reads the
 * plugin rows, and the shared lookup table used by synchronous helpers such as
 * `getConnectableAppDefinition` is replaced from that same read.
 *
 * Disabling a plugin (or removing an app in an upgrade) only hides its apps
 * and connections. Nothing is deleted, so settings, credentials, installs and
 * grants come back unchanged when the plugin is enabled again. Uninstalling
 * retires the connections through the normal connection removal path.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  appDefinitionSchema,
  connectionSourceSlug,
  isPluginAppSlug,
  parsePluginAppSlug,
  pluginAppDefinition,
  pluginAppSlug,
  setPluginAppDefinitions,
  type AppDefinition,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { pluginToolRisk } from "./tool-risk-inference.js";

export interface PluginAppCatalog {
  /** Catalog entries for every app of every ready plugin, namespaced. */
  definitions: readonly AppDefinition[];
  /** False only for a plugin connector whose plugin or app is not available. */
  isAvailable(sourceSlug: string | null | undefined): boolean;
}

const parsedDefinitions = new Map<string, readonly AppDefinition[]>();
const catalogByStamp = new Map<string, PluginAppCatalog>();
const inFlightCatalogByDb = new WeakMap<object, Promise<PluginAppCatalog>>();

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    deepFreeze(entry);
  }
  return value;
}

function cacheParsedDefinitions(cacheKey: string, definitions: readonly AppDefinition[]): readonly AppDefinition[] {
  if (parsedDefinitions.size >= 500 && !parsedDefinitions.has(cacheKey)) {
    parsedDefinitions.clear();
  }
  parsedDefinitions.set(cacheKey, definitions);
  return definitions;
}

function digestManifestFallback(manifestJson: PluginManifestFields | null | undefined): string {
  return createHash("md5").update(JSON.stringify(manifestJson ?? null)).digest("hex");
}

type PluginManifestFields = {
  displayName?: string;
  description?: string;
  capabilities?: readonly string[];
  apps?: readonly unknown[];
  tools?: ReadonlyArray<{ name: string; displayName: string; description: string; riskLevel?: "read" | "write" | "destructive"; parametersSchema?: Record<string, unknown> }>;
};

const ALL_AVAILABLE: PluginAppCatalog = Object.freeze({
  definitions: Object.freeze([] as AppDefinition[]),
  isAvailable: () => true,
});

export const LEGACY_PLUGIN_TOOLS_APP_SLUG = "default";

/**
 * A plugin that declares agent tools with the legacy top-level manifest
 * `tools` (and no `apps`) gets one implicit connector. Its tools keep their
 * original names and handlers; a connection of this connector, installed for
 * an agent or the whole company, is what gives agents those tools.
 */
export function legacyToolsAppDefinition(row: {
  pluginKey: string;
  manifestJson: PluginManifestFields | null;
}): AppDefinition | null {
  const manifest = row.manifestJson;
  const tools = Array.isArray(manifest?.tools) ? manifest.tools : [];
  if (!manifest || tools.length === 0 || (manifest.apps?.length ?? 0) > 0
    || !manifest.capabilities?.includes("agent.tools.register")) return null;
  const name = typeof manifest.displayName === "string" && manifest.displayName ? manifest.displayName : row.pluginKey;
  return {
    schemaVersion: 1,
    slug: pluginAppSlug(row.pluginKey, LEGACY_PLUGIN_TOOLS_APP_SLUG),
    plugin: { pluginKey: row.pluginKey, appSlug: LEGACY_PLUGIN_TOOLS_APP_SLUG, legacyTools: true },
    name,
    description: typeof manifest.description === "string" && manifest.description ? manifest.description : `Tools from the ${name} plugin.`,
    categories: ["other"],
    branding: { logoUrl: "/brands/apps/api-key-generic.svg" },
    urlPatterns: [],
    methods: [{
      key: LEGACY_PLUGIN_TOOLS_APP_SLUG,
      label: `Use ${name}`,
      transport: "plugin",
      auth: "none",
      ownershipModes: ["customer"],
      whenToUse: `Give agents the tools of the ${name} plugin.`,
      guidanceMd: `The ${name} plugin runs these tools on this Paperclip instance. Choose which agents can use them.`,
      riskTier: "S2",
      tools: {
        kind: "static",
        list: tools.map((tool) => ({
          name: tool.name,
          displayName: tool.displayName,
          description: tool.description,
          risk: pluginToolRisk(tool.name, tool.riskLevel),
          parametersSchema: tool.parametersSchema ?? { type: "object" },
        })),
      },
    }],
  };
}

/** The apps a ready plugin row contributes. Invalid entries are skipped. */
export function pluginRowAppDefinitions(row: {
  pluginKey: string;
  status: string;
  manifestJson: PluginManifestFields | null;
}): AppDefinition[] {
  const manifest = row.manifestJson;
  if (row.status !== "ready") return [];
  const legacy = legacyToolsAppDefinition(row);
  if (legacy) return [legacy];
  if (!manifest?.capabilities?.includes("connectors.provide")) return [];
  const definitions: AppDefinition[] = [];
  for (const declared of manifest.apps ?? []) {
    // Manifests are validated at install and upgrade; parse again so a row
    // written by an older host can never put a malformed entry in the catalog.
    const parsed = appDefinitionSchema.safeParse(declared);
    if (!parsed.success) {
      logger.warn({ pluginKey: row.pluginKey }, "Skipping an invalid plugin connector definition");
      continue;
    }
    definitions.push(pluginAppDefinition(row.pluginKey, parsed.data as AppDefinition));
  }
  return definitions;
}

type PluginStampRow = {
  pluginKey: string;
  status: string;
  manifestDigest?: string | null;
  manifestJson?: PluginManifestFields | null;
};

async function fetchPluginAppCatalog(db: Db): Promise<PluginAppCatalog> {
  const stamps = (await db
    .select({
      pluginKey: plugins.pluginKey,
      status: plugins.status,
      manifestDigest: sql<string>`md5(${plugins.manifestJson}::text)`,
    })
    .from(plugins)
    .where(and(
      eq(plugins.status, "ready"),
      sql`(${plugins.manifestJson}->'capabilities' @> '["connectors.provide"]'::jsonb or ${plugins.manifestJson}->'capabilities' @> '["agent.tools.register"]'::jsonb)`,
    ))
    .orderBy(plugins.pluginKey)) as PluginStampRow[];

  const stampEntries: Array<{
    pluginKey: string;
    cacheKey: string | null;
    cached: readonly AppDefinition[] | undefined;
  }> = [];
  const missingKeySet = new Set<string>();

  for (const row of stamps) {
    const digest = typeof row.manifestDigest === "string" && row.manifestDigest.length > 0
      ? row.manifestDigest
      : row.manifestJson !== undefined
        ? digestManifestFallback(row.manifestJson)
        : null;
    if (digest === null) {
      missingKeySet.add(row.pluginKey);
      stampEntries.push({ pluginKey: row.pluginKey, cacheKey: null, cached: undefined });
      continue;
    }
    const cacheKey = `${row.pluginKey}\u0000${digest}`;
    let cached = parsedDefinitions.get(cacheKey);
    if (!cached && row.manifestJson !== undefined) {
      cached = cacheParsedDefinitions(
        cacheKey,
        deepFreeze(pluginRowAppDefinitions({
          pluginKey: row.pluginKey,
          status: row.status,
          manifestJson: row.manifestJson,
        })),
      );
    }
    if (!cached) {
      missingKeySet.add(row.pluginKey);
    }
    stampEntries.push({ pluginKey: row.pluginKey, cacheKey, cached });
  }

  const fetchedByKey = new Map<string, { cacheKey: string; definitions: readonly AppDefinition[] }>();
  if (missingKeySet.size > 0) {
    const missingKeys = Array.from(missingKeySet);
    const fetchedRows = await db
      .select({
        pluginKey: plugins.pluginKey,
        status: plugins.status,
        manifestJson: plugins.manifestJson,
        manifestDigest: sql<string>`md5(${plugins.manifestJson}::text)`,
      })
      .from(plugins)
      .where(and(
        eq(plugins.status, "ready"),
        inArray(plugins.pluginKey, missingKeys),
      ));
    for (const row of fetchedRows) {
      const digest = typeof row.manifestDigest === "string" && row.manifestDigest.length > 0
        ? row.manifestDigest
        : digestManifestFallback(row.manifestJson);
      const cacheKey = `${row.pluginKey}\u0000${digest}`;
      const definitions = parsedDefinitions.get(cacheKey)
        ?? cacheParsedDefinitions(cacheKey, deepFreeze(pluginRowAppDefinitions(row)));
      fetchedByKey.set(row.pluginKey, { cacheKey, definitions });
    }
  }

  const resolvedEntries: Array<{ cacheKey: string; definitions: readonly AppDefinition[] }> = [];
  for (const entry of stampEntries) {
    if (entry.cached !== undefined && entry.cacheKey !== null) {
      resolvedEntries.push({ cacheKey: entry.cacheKey, definitions: entry.cached });
      continue;
    }
    const fetched = fetchedByKey.get(entry.pluginKey);
    if (fetched) {
      resolvedEntries.push(fetched);
    }
  }

  const catalogStamp = resolvedEntries.map((entry) => entry.cacheKey).join("\u0001");
  let catalog = catalogByStamp.get(catalogStamp);
  if (!catalog) {
    const definitions = Object.freeze(resolvedEntries.flatMap((entry) => entry.definitions));
    const available = new Set(definitions.map((app) => app.slug));
    catalog = Object.freeze({
      definitions,
      isAvailable: (sourceSlug: string | null | undefined) => !isPluginAppSlug(sourceSlug) || available.has(sourceSlug!),
    });
    if (catalogByStamp.size >= 32) {
      catalogByStamp.clear();
    }
    catalogByStamp.set(catalogStamp, catalog);
  }
  setPluginAppDefinitions(catalog.definitions);
  return catalog;
}

/** Read every ready plugin's apps and refresh the shared catalog lookups. */
export async function loadPluginAppCatalog(db: Db): Promise<PluginAppCatalog> {
  const existing = inFlightCatalogByDb.get(db as object);
  if (existing) return existing;
  const promise = fetchPluginAppCatalog(db).finally(() => {
    if (inFlightCatalogByDb.get(db as object) === promise) {
      inFlightCatalogByDb.delete(db as object);
    }
  });
  inFlightCatalogByDb.set(db as object, promise);
  return promise;
}

/**
 * The availability check for a set of saved rows. Rows that were not made
 * from a plugin connector need no plugin read, so built-in connections pay
 * nothing for this check.
 */
export async function pluginAppCatalogFor(
  db: Db,
  rows: Iterable<Parameters<typeof connectionSourceSlug>[0]>,
): Promise<PluginAppCatalog> {
  for (const row of rows) {
    if (isPluginAppSlug(connectionSourceSlug(row))) return loadPluginAppCatalog(db);
  }
  return ALL_AVAILABLE;
}

export function pluginKeyForConnectionSource(sourceSlug: string | null | undefined): string | null {
  return parsePluginAppSlug(sourceSlug)?.pluginKey ?? null;
}

/**
 * Retire every connection made from a plugin's apps when it is uninstalled.
 * Uses the standard connection removal, so rows stay (archived) for audit
 * while grants are revoked and connection-owned credentials are deleted.
 * Removal is idempotent, so archived rows are retried too: a removal that
 * failed part-way finishes on the next attempt. Any failure is thrown, so
 * the uninstall is not reported as done while credentials remain.
 */
export async function retirePluginAppConnections(db: Db, pluginKey: string): Promise<number> {
  const prefix = `${pluginAppSlug(pluginKey, "x").slice(0, -1)}%`;
  const rows = await db
    .select({ id: toolConnections.id, companyId: toolConnections.companyId, config: toolConnections.config, transportConfig: toolConnections.transportConfig })
    .from(toolConnections)
    .where(or(
      like(sql<string>`${toolConnections.config}->>'sourceTemplateKey'`, prefix),
      like(sql<string>`${toolConnections.transportConfig}->>'sourceTemplateKey'`, prefix),
    ));
  const owned = rows.filter((row) => pluginKeyForConnectionSource(connectionSourceSlug(row)) === pluginKey);
  if (owned.length === 0) return 0;
  const { toolAccessService } = await import("./tool-access.js");
  const access = toolAccessService(db);
  const failures: unknown[] = [];
  for (const row of owned) {
    try {
      await access.archiveConnection(row.id, row.companyId);
    } catch (error) {
      logger.warn({ err: error, pluginKey, connectionId: row.id }, "Could not retire a plugin connector connection");
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Could not remove ${failures.length} connection(s) of this plugin's connectors. Try uninstalling again.`);
  }
  return owned.length;
}

/**
 * Refresh the catalogs of a plugin's connector connections after its worker
 * (re)starts, for example after an upgrade, so tool declarations and risk
 * labels follow the running code. Best effort per connection; the gateway
 * also hides catalog entries that no longer match a static declaration.
 */
export async function refreshPluginConnectionCatalogs(db: Db, pluginKey: string): Promise<number> {
  const prefix = `${pluginAppSlug(pluginKey, "x").slice(0, -1)}%`;
  const rows = await db
    .select({ id: toolConnections.id, config: toolConnections.config })
    .from(toolConnections)
    .where(and(
      eq(toolConnections.transport, "plugin"),
      eq(toolConnections.status, "active"),
      like(sql<string>`${toolConnections.config}->>'sourceTemplateKey'`, prefix),
    ));
  const owned = rows.filter((row) => pluginKeyForConnectionSource(connectionSourceSlug(row)) === pluginKey);
  if (owned.length === 0) return 0;
  const { toolAccessService } = await import("./tool-access.js");
  const access = toolAccessService(db);
  let refreshed = 0;
  for (const row of owned) {
    try {
      await access.refreshCatalog(row.id);
      refreshed += 1;
    } catch (error) {
      logger.warn({ err: error, pluginKey, connectionId: row.id }, "Could not refresh a plugin connector catalog");
    }
  }
  return refreshed;
}
