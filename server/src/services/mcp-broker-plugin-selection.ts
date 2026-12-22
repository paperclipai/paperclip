import { and, asc, eq, inArray, type SQLWrapper } from "drizzle-orm";
import { pluginCompanySettings, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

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

export type ReadyMcpBrokerPluginRow = {
  id: string;
  pluginKey: string;
  manifestJson: PaperclipPluginManifestV1 | null;
};

function uuidSetFilter(column: SQLWrapper, ids: readonly string[]) {
  if (ids.length === 1) return eq(column as never, ids[0]!);
  if (ids.every(isCanonicalUuid)) return inUuidArray(column, ids);
  return inArray(column as never, ids as string[]);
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

export async function loadReadyMcpBrokerPluginRows(db: Db): Promise<ReadyMcpBrokerPluginRow[]> {
  return db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));
}

export function filterCandidateMcpBrokerPlugins(
  readyPlugins: readonly ReadyMcpBrokerPluginRow[],
  workerManager: PluginWorkerManager,
  options: {
    pluginKey?: string;
    method?: McpBrokerMethodName;
    env: NodeJS.ProcessEnv;
  },
): ReadyMcpBrokerPluginRow[] {
  return readyPlugins.filter((plugin) => {
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) return false;
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("mcp.broker.provide")) return false;
    if (!workerManager.isRunning(plugin.id)) return false;
    if (!mcpBrokerWorkerSupportsMethod(workerManager, plugin.id, options.method)) return false;
    if (!isOperatorTrustedMcpBrokerPlugin(plugin.pluginKey, options.env)) return false;
    return true;
  });
}

export function isMcpBrokerManagedScopeAllowedForCompany(
  pluginKey: string,
  companyId: string,
  env: NodeJS.ProcessEnv,
): boolean {
  try {
    if (
      hasManagedPluginEnabledCompaniesScope(pluginKey, env)
      && !managedPluginEnabledCompanies(pluginKey, env).includes(companyId)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Load per-company disablement rows (`pluginCompanySettings.enabled === false`)
 * for a single company across the given candidate plugins in one constant query.
 */
export async function loadDisabledMcpBrokerPluginsForCompany(
  db: Db,
  candidateIds: readonly string[],
  companyId: string,
): Promise<Map<string, Set<string>>> {
  const disabledByPlugin = new Map<string, Set<string>>();
  if (candidateIds.length === 0) return disabledByPlugin;

  const rows = await db
    .select({
      pluginId: pluginCompanySettings.pluginId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
        eq(pluginCompanySettings.companyId, companyId),
        eq(pluginCompanySettings.enabled, false),
      ),
    );

  for (const row of rows) {
    if (row.enabled !== false) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : candidateIds.length === 1
        ? candidateIds[0]!
        : "";
    if (!pluginId) continue;
    let set = disabledByPlugin.get(pluginId);
    if (!set) {
      set = new Set<string>();
      disabledByPlugin.set(pluginId, set);
    }
    set.add(companyId);
  }
  return disabledByPlugin;
}

/**
 * Batch-load all `pluginCompanySettings.enabled === false` rows across the
 * candidate MCP broker plugins in a single O(1) query (independent of company count).
 */
export async function loadDisabledMcpBrokerCompaniesBatch(
  db: Db,
  candidateIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const disabledByPlugin = new Map<string, Set<string>>();
  if (candidateIds.length === 0) return disabledByPlugin;

  const rows = await db
    .select({
      pluginId: pluginCompanySettings.pluginId,
      companyId: pluginCompanySettings.companyId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
        eq(pluginCompanySettings.enabled, false),
      ),
    );

  for (const row of rows) {
    if (row.enabled !== false) continue;
    if (typeof row.companyId !== "string" || row.companyId.length === 0) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : candidateIds.length === 1
        ? candidateIds[0]!
        : "";
    if (!pluginId) continue;
    let set = disabledByPlugin.get(pluginId);
    if (!set) {
      set = new Set<string>();
      disabledByPlugin.set(pluginId, set);
    }
    set.add(row.companyId);
  }
  return disabledByPlugin;
}

export function computeAllowedMcpBrokerCompanies(
  candidatePlugins: readonly ReadyMcpBrokerPluginRow[],
  env: NodeJS.ProcessEnv,
  disabledByPlugin: ReadonlyMap<string, ReadonlySet<string>>,
): string[] | null {
  if (candidatePlugins.length === 0) return null;
  let hasUnscopedCandidate = false;
  const allowedSet = new Set<string>();
  for (const plugin of candidatePlugins) {
    try {
      if (!hasManagedPluginEnabledCompaniesScope(plugin.pluginKey, env)) {
        hasUnscopedCandidate = true;
        break;
      }
      const disabledForPlugin = disabledByPlugin.get(plugin.id);
      for (const companyId of managedPluginEnabledCompanies(plugin.pluginKey, env)) {
        const trimmed = companyId.trim();
        if (trimmed && !disabledForPlugin?.has(trimmed)) {
          allowedSet.add(trimmed);
        }
      }
    } catch {
      // Fail closed for this candidate plugin.
    }
  }
  return hasUnscopedCandidate ? null : [...allowedSet];
}

export function selectAuthorizedMcpBrokerPlugin(
  readyPlugins: readonly ReadyMcpBrokerPluginRow[],
  workerManager: PluginWorkerManager,
  options: {
    companyId?: string | null;
    pluginKey?: string;
    method?: McpBrokerMethodName;
    env: NodeJS.ProcessEnv;
    disabledByPlugin?: ReadonlyMap<string, ReadonlySet<string>>;
  },
): AuthorizedMcpBrokerPlugin | null {
  const companyId = options.companyId?.trim() || null;
  for (const plugin of readyPlugins) {
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) continue;
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("mcp.broker.provide")) continue;
    if (!workerManager.isRunning(plugin.id)) continue;
    if (!mcpBrokerWorkerSupportsMethod(workerManager, plugin.id, options.method)) continue;
    if (!isOperatorTrustedMcpBrokerPlugin(plugin.pluginKey, options.env)) continue;
    if (companyId) {
      if (options.disabledByPlugin?.get(plugin.id)?.has(companyId)) continue;
      if (!isMcpBrokerManagedScopeAllowedForCompany(plugin.pluginKey, companyId, options.env)) continue;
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
