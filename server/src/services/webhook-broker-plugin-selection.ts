import { and, asc, eq, inArray, type SQLWrapper } from "drizzle-orm";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

export type WebhookBrokerMethodName =
  | "setWebhookBinding"
  | "leaseBrokerEvents"
  | "acknowledgeBrokerEvents"
  | "runChannelBrokerOperation";

export interface AuthorizedWebhookBrokerPlugin {
  pluginId: string;
  pluginKey: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
  managed: boolean;
}

export interface ResolveWebhookBrokerOptions {
  /** Company UUID for company-scoped operations; omit or pass `null` for instance-wide leasing. */
  companyId?: string | null;
  /** Optional exact plugin key pin (e.g. from a grant's saved `brokerId: "plugin:<pluginKey>"`). */
  pluginKey?: string;
  /** Optional channel filter for `runChannelBrokerOperation`. */
  channel?: WebhookBrokerChannel;
  /** Optional required worker RPC method checked against `supportedMethods` when advertised. */
  method?: WebhookBrokerMethodName;
  /** Explicit worker manager override; defaults to the process manager registered on `db`. */
  workerManager?: PluginWorkerManager | null;
  /** Optional environment override (used for `PAPERCLIP_MANAGED_CONFIG` and fallback identity). */
  env?: NodeJS.ProcessEnv;
  /** Optional RPC timeout override (clamped to `[WEBHOOK_BROKER_MIN_TIMEOUT_MS, WEBHOOK_BROKER_MAX_TIMEOUT_MS]`). */
  timeoutMs?: number;
  /** Optional clock override (used for verifying broker event attestation windows). */
  now?: () => Date;
  /** Require an operator-managed plugin (`PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`). */
  requireOperatorTrusted?: boolean;
}

function uuidSetFilter(column: SQLWrapper, ids: readonly string[]) {
  if (ids.length === 1) return eq(column as never, ids[0]!);
  if (ids.every(isCanonicalUuid)) return inUuidArray(column, ids);
  return inArray(column as never, ids as string[]);
}

export function isOperatorTrustedWebhookBrokerPlugin(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return isManagedAutoInstalledPlugin(pluginKey, env);
  } catch {
    return false;
  }
}

export function workerSupportsMethod(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method?: WebhookBrokerMethodName,
): boolean {
  if (!method) return true;
  const worker = workerManager.getWorker?.(pluginId) as { supportedMethods?: readonly string[] } | undefined;
  if (!worker || !Array.isArray(worker.supportedMethods)) return true;
  return worker.supportedMethods.includes(method);
}

/**
 * Fast synchronous check for whether a PluginWorkerManager is registered for
 * `db` (used by synchronous broker factories before deciding whether async
 * plugin lookup can apply).
 */
export function hasRegisteredWebhookBrokerManager(
  db: Db | undefined,
  workerManager?: PluginWorkerManager | null,
): boolean {
  if (workerManager) return true;
  return Boolean(db && getRegisteredPluginWorkerManager(db));
}

export async function loadReadyWebhookBrokerCandidates(
  db: Db,
  workerManager: PluginWorkerManager,
  env: NodeJS.ProcessEnv,
  options: Pick<ResolveWebhookBrokerOptions, "pluginKey" | "channel" | "method" | "requireOperatorTrusted">,
): Promise<AuthorizedWebhookBrokerPlugin[]> {
  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  return readyPlugins.flatMap((plugin) => {
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) return [];
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("webhooks.broker.provide")) return [];
    if (!workerManager.isRunning(plugin.id)) return [];
    if (
      options.channel
      && Array.isArray(manifest.webhookBroker?.channels)
      && !manifest.webhookBroker.channels.includes(options.channel)
    ) {
      return [];
    }
    if (!workerSupportsMethod(workerManager, plugin.id, options.method)) return [];
    const managed = isOperatorTrustedWebhookBrokerPlugin(plugin.pluginKey, env);
    if (options.requireOperatorTrusted && !managed) return [];
    return [{
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
      workerManager,
      processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
      managed,
    }];
  });
}

/**
 * Resolve authorized webhook broker plugins for a batch of companies in O(1)
 * database queries (1 ready-plugin query unless preloaded + 2 overlapped
 * batched company-settings / plugin-config queries using constant-bind UUID
 * array filters).
 */
export async function resolveAuthorizedWebhookBrokersForCompanies(
  db: Db,
  companyIds: readonly string[],
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "timeoutMs" | "now"> & {
    preloadedCandidates?: readonly AuthorizedWebhookBrokerPlugin[];
  } = {},
): Promise<Map<string, AuthorizedWebhookBrokerPlugin | null>> {
  const uniqueCompanyIds = [...new Set(
    companyIds.map((id) => id.trim()).filter((id) => id.length > 0),
  )];
  const result = new Map<string, AuthorizedWebhookBrokerPlugin | null>();
  if (uniqueCompanyIds.length === 0) return result;

  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) {
    for (const companyId of uniqueCompanyIds) result.set(companyId, null);
    return result;
  }

  const env = options.env ?? process.env;
  const candidates = options.preloadedCandidates
    ? [...options.preloadedCandidates]
    : await loadReadyWebhookBrokerCandidates(db, workerManager, env, options);
  if (candidates.length === 0) {
    for (const companyId of uniqueCompanyIds) result.set(companyId, null);
    return result;
  }

  // Prefer operator-managed auto-installed plugins first, then deterministic key order.
  const ordered = [
    ...candidates.filter((candidate) => candidate.managed),
    ...candidates.filter((candidate) => !candidate.managed),
  ];
  const candidateIds = ordered.map((candidate) => candidate.pluginId);

  const [companySettingsRows, companyConfigRows] = await Promise.all([
    db
      .select({
        pluginId: pluginCompanySettings.pluginId,
        companyId: pluginCompanySettings.companyId,
        enabled: pluginCompanySettings.enabled,
      })
      .from(pluginCompanySettings)
      .where(
        and(
          uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
          uuidSetFilter(pluginCompanySettings.companyId, uniqueCompanyIds),
        ),
      ),
    db
      .select({
        pluginId: pluginConfig.pluginId,
        companyId: pluginConfig.companyId,
      })
      .from(pluginConfig)
      .where(
        and(
          uuidSetFilter(pluginConfig.pluginId, candidateIds),
          uuidSetFilter(pluginConfig.companyId, uniqueCompanyIds),
        ),
      ),
  ]);

  const singleCompanyId = uniqueCompanyIds.length === 1 ? uniqueCompanyIds[0]! : null;
  const disabledByCompany = new Map<string, Set<string>>();
  for (const row of companySettingsRows) {
    if (row.enabled !== false) continue;
    const cid = typeof row.companyId === "string" && row.companyId.length > 0
      ? row.companyId
      : singleCompanyId;
    if (!cid) continue;
    let set = disabledByCompany.get(cid);
    if (!set) {
      set = new Set<string>();
      disabledByCompany.set(cid, set);
    }
    set.add(row.pluginId);
  }

  const configuredByCompany = new Map<string, Set<string>>();
  for (const row of companyConfigRows) {
    const cid = typeof row.companyId === "string" && row.companyId.length > 0
      ? row.companyId
      : singleCompanyId;
    if (!cid) continue;
    let set = configuredByCompany.get(cid);
    if (!set) {
      set = new Set<string>();
      configuredByCompany.set(cid, set);
    }
    set.add(row.pluginId);
  }

  const managedAllowlist = new Map<string, { scoped: boolean; companies: ReadonlySet<string> | null }>();
  for (const candidate of ordered) {
    if (!candidate.managed) continue;
    try {
      const scoped = hasManagedPluginEnabledCompaniesScope(candidate.pluginKey, env);
      const companies = scoped ? new Set(managedPluginEnabledCompanies(candidate.pluginKey, env)) : null;
      managedAllowlist.set(candidate.pluginId, { scoped, companies });
    } catch {
      managedAllowlist.set(candidate.pluginId, { scoped: true, companies: new Set() });
    }
  }

  const emptySet: ReadonlySet<string> = new Set();
  for (const companyId of uniqueCompanyIds) {
    const disabledIds = disabledByCompany.get(companyId) ?? emptySet;
    const configuredIds = configuredByCompany.get(companyId) ?? emptySet;
    let selected: AuthorizedWebhookBrokerPlugin | null = null;
    for (const candidate of ordered) {
      if (disabledIds.has(candidate.pluginId)) continue;
      if (configuredIds.has(candidate.pluginId)) {
        selected = candidate;
        break;
      }
      if (candidate.managed) {
        const scope = managedAllowlist.get(candidate.pluginId);
        if (scope && (!scope.scoped || scope.companies?.has(companyId))) {
          selected = candidate;
          break;
        }
      }
    }
    result.set(companyId, selected);
  }

  return result;
}

/**
 * Resolve an authorized `webhooks.broker.provide` plugin for the requested scope.
 *
 * Authorization invariants (fail-closed):
 * - Plugin must be `plugins.status = 'ready'`, declare `"webhooks.broker.provide"`,
 *   and have a running worker process.
 * - For **instance-wide** calls (`companyId` omitted/null, e.g. event leasing),
 *   selection is restricted STRICTLY to operator-managed auto-installed plugins
 *   declared in `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`. Third-party
 *   plugins can never lease cross-company event batches.
 * - For **company-scoped** calls, `pluginCompanySettings.enabled === false`
 *   disables the plugin for that company. The plugin must either have an
 *   explicit `pluginConfig` row for that company OR be operator-managed via
 *   `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` (respecting
 *   `plugins.enabledCompanies` when that allowlist is present). Unconfigured
 *   third-party plugins fail closed.
 */
export async function resolveAuthorizedWebhookBrokerPlugin(
  db: Db,
  options: ResolveWebhookBrokerOptions = {},
): Promise<AuthorizedWebhookBrokerPlugin | null> {
  const companyId = options.companyId?.trim() || null;
  if (!companyId) {
    const workerManager = options.workerManager !== undefined
      ? options.workerManager
      : getRegisteredPluginWorkerManager(db);
    if (!workerManager) return null;
    const env = options.env ?? process.env;
    const candidates = await loadReadyWebhookBrokerCandidates(db, workerManager, env, options);
    // Instance-wide operations (event leasing, global availability) are strictly
    // restricted to operator-managed auto-installed plugins.
    return candidates.find((candidate) => candidate.managed) ?? null;
  }

  const resolved = await resolveAuthorizedWebhookBrokersForCompanies(db, [companyId], options);
  return resolved.get(companyId) ?? null;
}

/**
 * Discover all running, authorized operator-managed webhook broker plugins
 * in deterministic priority order (`pluginKey`, `id`) without performing any
 * worker RPC identity probes.
 */
export async function listManagedWebhookBrokerPlugins(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "requireOperatorTrusted" | "timeoutMs" | "now"> = {},
): Promise<AuthorizedWebhookBrokerPlugin[]> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return [];

  return loadReadyWebhookBrokerCandidates(db, workerManager, options.env ?? process.env, {
    pluginKey: options.pluginKey,
    channel: options.channel,
    method: options.method,
    requireOperatorTrusted: true,
  });
}

/**
 * Discover company-scoped (non-managed) authorized webhook broker plugins
 * without performing any worker RPC identity probes. Uses O(1) batched queries
 * across all candidate companies instead of per-company DB lookups.
 */
export async function listCompanyScopedWebhookBrokerPlugins(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "requireOperatorTrusted" | "timeoutMs" | "now"> & {
    excludePluginId?: string;
  } = {},
): Promise<Array<{ companyId: string; plugin: AuthorizedWebhookBrokerPlugin }>> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return [];

  const env = options.env ?? process.env;
  const allCandidates = await loadReadyWebhookBrokerCandidates(db, workerManager, env, {
    pluginKey: options.pluginKey,
    channel: options.channel,
    method: options.method,
  });

  const nonManagedIds = allCandidates
    .filter((candidate) => !candidate.managed)
    .map((candidate) => candidate.pluginId);
  if (nonManagedIds.length === 0) return [];

  const configRows = await db
    .select({ companyId: pluginConfig.companyId })
    .from(pluginConfig)
    .where(uuidSetFilter(pluginConfig.pluginId, nonManagedIds));
  const companyIds = [...new Set(
    configRows.map((row) => row.companyId).filter((id): id is string => typeof id === "string" && id.length > 0),
  )].sort();
  if (companyIds.length === 0) return [];

  const selectedByCompany = await resolveAuthorizedWebhookBrokersForCompanies(db, companyIds, {
    pluginKey: options.pluginKey,
    channel: options.channel,
    method: options.method,
    workerManager,
    env,
    preloadedCandidates: allCandidates,
  });

  const discovered: Array<{ companyId: string; plugin: AuthorizedWebhookBrokerPlugin }> = [];
  for (const companyId of companyIds) {
    const plugin = selectedByCompany.get(companyId);
    if (plugin && !plugin.managed && plugin.pluginId !== options.excludePluginId) {
      discovered.push({ companyId, plugin });
    }
  }
  return discovered;
}
