import { and, eq, inArray, type SQLWrapper } from "drizzle-orm";
import { pluginCompanySettings, pluginConfig, type Db } from "@paperclipai/db";
import { WEBHOOK_BROKER_CHANNELS, type WebhookBrokerChannel } from "@paperclipai/shared";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";

export type CompanyScopeFilter =
  | { mode: "all" }
  | { mode: "only"; companyIds: ReadonlySet<string> }
  | { mode: "exclude"; companyIds: ReadonlySet<string> };

export type ChannelScopeMap = Partial<Record<WebhookBrokerChannel, CompanyScopeFilter>>;

export type ManagedPluginScopeInput = {
  pluginId: string;
  pluginKey: string;
  channels?: readonly WebhookBrokerChannel[];
  /** Whether the worker supports `setWebhookBinding` (defaults to true when omitted). */
  supportsSetWebhookBinding?: boolean;
};

const EMPTY_SCOPE: CompanyScopeFilter = { mode: "only", companyIds: new Set() };
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function uuidSetFilter(column: SQLWrapper, ids: readonly string[]) {
  if (ids.length === 1) return eq(column as never, ids[0]!);
  if (ids.every(isCanonicalUuid)) return inUuidArray(column, ids);
  return inArray(column as never, ids as string[]);
}

export function isCompanyScopeEmpty(scope: CompanyScopeFilter | null | undefined): boolean {
  return !scope || (scope.mode === "only" && scope.companyIds.size === 0);
}

export function companyAllowedInScope(scope: CompanyScopeFilter, companyId: string): boolean {
  if (scope.mode === "all") return true;
  if (scope.mode === "only") return scope.companyIds.has(companyId);
  return !scope.companyIds.has(companyId);
}

export function singleScopedCompanyId(scope: CompanyScopeFilter): string | undefined {
  if (scope.mode === "only" && scope.companyIds.size === 1) {
    return scope.companyIds.values().next().value;
  }
  return undefined;
}

export function scopeFilterKey(scope: CompanyScopeFilter): string {
  if (scope.mode === "all") return "all";
  return `${scope.mode}:${[...scope.companyIds].sort().join(",")}`;
}

export function channelScopesKey(
  scope: CompanyScopeFilter,
  channelScopes?: ChannelScopeMap,
  githubBindingsScope?: CompanyScopeFilter,
): string {
  const base = scopeFilterKey(scope);
  if (!channelScopes && !githubBindingsScope) return base;
  const parts = WEBHOOK_BROKER_CHANNELS.map((channel) => {
    const channelScope = channelScopes?.[channel];
    return `${channel}=${channelScope ? scopeFilterKey(channelScope) : "none"}`;
  });
  if (githubBindingsScope) {
    parts.push(`githubBindings=${scopeFilterKey(githubBindingsScope)}`);
  }
  return `${base}|${parts.join(";")}`;
}

export function drainChannelScope(
  drain: { scope: CompanyScopeFilter; channelScopes?: ChannelScopeMap },
  channel: WebhookBrokerChannel,
): CompanyScopeFilter {
  if (!drain.channelScopes) return drain.scope;
  return drain.channelScopes[channel] ?? EMPTY_SCOPE;
}

export function drainGitHubBindingsScope(
  drain: { scope: CompanyScopeFilter; githubBindingsScope?: CompanyScopeFilter },
): CompanyScopeFilter {
  return drain.githubBindingsScope ?? drain.scope;
}

export function scopeFilterOptions(scope: CompanyScopeFilter): {
  companyId?: string;
  isCompanyAllowed?: (companyId: string) => boolean;
} | undefined {
  if (scope.mode === "all") return undefined;
  const companyId = singleScopedCompanyId(scope);
  return {
    ...(companyId ? { companyId } : {}),
    isCompanyAllowed: (candidate: string) => companyAllowedInScope(scope, candidate),
  };
}

export function unionCompanyScopes(
  scopes: ReadonlyArray<CompanyScopeFilter | null | undefined>,
): CompanyScopeFilter | null {
  let acc: CompanyScopeFilter | null = null;
  for (const next of scopes) {
    if (!next || isCompanyScopeEmpty(next)) continue;
    if (!acc) {
      acc = next.mode === "all"
        ? { mode: "all" }
        : { mode: next.mode, companyIds: new Set(next.companyIds) };
      continue;
    }
    if (acc.mode === "all" || next.mode === "all") {
      acc = { mode: "all" };
      continue;
    }
    if (acc.mode === "only" && next.mode === "only") {
      const merged = new Set(acc.companyIds);
      for (const id of next.companyIds) merged.add(id);
      acc = { mode: "only", companyIds: merged };
      continue;
    }
    if (acc.mode === "exclude" && next.mode === "exclude") {
      const intersection = new Set<string>();
      for (const id of acc.companyIds) {
        if (next.companyIds.has(id)) intersection.add(id);
      }
      acc = intersection.size > 0 ? { mode: "exclude", companyIds: intersection } : { mode: "all" };
      continue;
    }
    const excluded = acc.mode === "exclude" ? acc.companyIds : next.companyIds;
    const included = acc.mode === "only" ? acc.companyIds : next.companyIds;
    const remainingExcluded = new Set<string>();
    for (const id of excluded) {
      if (!included.has(id)) remainingExcluded.add(id);
    }
    acc = remainingExcluded.size > 0 ? { mode: "exclude", companyIds: remainingExcluded } : { mode: "all" };
  }
  return acc;
}

type PreparedPluginSpec = {
  pluginId: string;
  pluginKey: string;
  channels: readonly WebhookBrokerChannel[] | undefined;
  supportsSetWebhookBinding: boolean;
  hasEnabledCompaniesScope: boolean;
  allowlistedCompanies: readonly string[];
};

function partitionLaneScopes(
  laneSpecs: readonly PreparedPluginSpec[],
  disabledByPlugin: ReadonlyMap<string, ReadonlySet<string>>,
  explicitConfigByPlugin: ReadonlyMap<string, ReadonlySet<string>>,
  thirdPartyCompanyIds: ReadonlySet<string>,
): {
  scopesByPluginId: Map<string, CompanyScopeFilter>;
  legacyScope: CompanyScopeFilter | null;
} {
  const emptySet: ReadonlySet<string> = new Set();
  const scopesByPluginId = new Map<string, CompanyScopeFilter>();
  let claimedMode: "finite" | "cofinite" = "finite";
  const claimedIds = new Set<string>();
  let unclaimedIds = new Set<string>();

  for (const spec of laneSpecs) {
    const disabledIds = disabledByPlugin.get(spec.pluginId) ?? emptySet;
    const explicitIds = explicitConfigByPlugin.get(spec.pluginId) ?? emptySet;

    if (claimedMode === "finite") {
      if (spec.hasEnabledCompaniesScope) {
        const allowed = new Set<string>(
          [...spec.allowlistedCompanies, ...explicitIds].filter(
            (id) => !disabledIds.has(id) && !claimedIds.has(id) && !thirdPartyCompanyIds.has(id),
          ),
        );
        for (const id of allowed) claimedIds.add(id);
        scopesByPluginId.set(spec.pluginId, { mode: "only", companyIds: allowed });
      } else {
        const excluded = new Set<string>([...claimedIds, ...disabledIds, ...thirdPartyCompanyIds]);
        scopesByPluginId.set(
          spec.pluginId,
          excluded.size > 0 ? { mode: "exclude", companyIds: excluded } : { mode: "all" },
        );
        claimedMode = "cofinite";
        unclaimedIds = new Set<string>(
          [...disabledIds].filter((id) => !claimedIds.has(id) && !thirdPartyCompanyIds.has(id)),
        );
      }
      continue;
    }

    // Earlier unscoped managed plugin in this channel claimed all companies except `unclaimedIds`.
    if (spec.hasEnabledCompaniesScope) {
      const eligible = new Set<string>([...spec.allowlistedCompanies, ...explicitIds]);
      const allowed = new Set<string>(
        [...unclaimedIds].filter((id) => eligible.has(id) && !disabledIds.has(id)),
      );
      for (const id of allowed) unclaimedIds.delete(id);
      scopesByPluginId.set(spec.pluginId, { mode: "only", companyIds: allowed });
    } else {
      const allowed = new Set<string>([...unclaimedIds].filter((id) => !disabledIds.has(id)));
      for (const id of allowed) unclaimedIds.delete(id);
      scopesByPluginId.set(spec.pluginId, { mode: "only", companyIds: allowed });
    }
  }

  let legacyScope: CompanyScopeFilter | null;
  if (claimedMode === "finite") {
    const excludedFromLegacy = new Set<string>([...claimedIds, ...thirdPartyCompanyIds]);
    legacyScope = excludedFromLegacy.size > 0
      ? { mode: "exclude", companyIds: excludedFromLegacy }
      : { mode: "all" };
  } else {
    legacyScope = unclaimedIds.size > 0
      ? { mode: "only", companyIds: new Set(unclaimedIds) }
      : null;
  }

  return { scopesByPluginId, legacyScope };
}

/**
 * Compute per-channel and combined company scopes across ALL running
 * operator-managed webhook-broker plugins (in `resolveAuthorizedWebhookBrokerPlugin`
 * priority order) and any legacy-connector fallback needed for channels or
 * companies outside every managed plugin's scope.
 *
 * Partitioning happens independently per `WebhookBrokerChannel` so two managed
 * brokers handling different channels (e.g. broker A for `slack-events` and
 * broker B for `photon-receiver`) BOTH receive non-empty scopes for the same
 * company without blocking or stepping on each other.
 */
export async function resolveManagedPluginsScopes(
  db: Db,
  managedPlugins: ReadonlyArray<ManagedPluginScopeInput>,
  thirdPartyCompanyIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{
  managedScopes: Array<{ pluginId: string; scope: CompanyScopeFilter }>;
  managedChannelScopes: Map<string, ChannelScopeMap>;
  managedGitHubBindingsScopes: Map<string, CompanyScopeFilter>;
  legacyFallbackScope: CompanyScopeFilter | null;
  legacyFallbackChannelScopes: ChannelScopeMap | null;
  legacyFallbackGitHubBindingsScope: CompanyScopeFilter | null;
}> {
  if (managedPlugins.length === 0) {
    const fallback: CompanyScopeFilter = thirdPartyCompanyIds.size > 0
      ? { mode: "exclude", companyIds: new Set(thirdPartyCompanyIds) }
      : { mode: "all" };
    const fallbackChannels: ChannelScopeMap = {};
    for (const channel of WEBHOOK_BROKER_CHANNELS) fallbackChannels[channel] = fallback;
    return {
      managedScopes: [],
      managedChannelScopes: new Map(),
      managedGitHubBindingsScopes: new Map(),
      legacyFallbackScope: fallback,
      legacyFallbackChannelScopes: fallbackChannels,
      legacyFallbackGitHubBindingsScope: { mode: "all" },
    };
  }

  const managedIds = managedPlugins.map((plugin) => plugin.pluginId);
  const pluginSpecs: PreparedPluginSpec[] = managedPlugins.map((plugin) => {
    let hasEnabledCompaniesScope = false;
    let allowlistedCompanies: readonly string[] = [];
    try {
      hasEnabledCompaniesScope = hasManagedPluginEnabledCompaniesScope(plugin.pluginKey, env);
      if (hasEnabledCompaniesScope) {
        allowlistedCompanies = managedPluginEnabledCompanies(plugin.pluginKey, env);
      }
    } catch {
      // Fail closed to explicit pluginConfig rows only, matching resolveAuthorizedWebhookBrokerPlugin.
      hasEnabledCompaniesScope = true;
      allowlistedCompanies = [];
    }
    return {
      pluginId: plugin.pluginId,
      pluginKey: plugin.pluginKey,
      channels: plugin.channels && plugin.channels.length > 0 ? plugin.channels : undefined,
      supportsSetWebhookBinding: plugin.supportsSetWebhookBinding !== false,
      hasEnabledCompaniesScope,
      allowlistedCompanies,
    };
  });

  const scopedPluginIds = pluginSpecs
    .filter((spec) => spec.hasEnabledCompaniesScope)
    .map((spec) => spec.pluginId);

  const [settingsRows, configRows] = await Promise.all([
    db
      .select({
        pluginId: pluginCompanySettings.pluginId,
        companyId: pluginCompanySettings.companyId,
        enabled: pluginCompanySettings.enabled,
      })
      .from(pluginCompanySettings)
      .where(and(uuidSetFilter(pluginCompanySettings.pluginId, managedIds), eq(pluginCompanySettings.enabled, false))),
    scopedPluginIds.length > 0
      ? db
          .select({ pluginId: pluginConfig.pluginId, companyId: pluginConfig.companyId })
          .from(pluginConfig)
          .where(uuidSetFilter(pluginConfig.pluginId, scopedPluginIds))
      : Promise.resolve([]),
  ]);

  const disabledByPlugin = new Map<string, Set<string>>();
  for (const row of settingsRows) {
    if (row.enabled !== false || typeof row.companyId !== "string" || row.companyId.length === 0) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : managedIds.length === 1
        ? managedIds[0]!
        : "";
    if (!pluginId) continue;
    let set = disabledByPlugin.get(pluginId);
    if (!set) {
      set = new Set<string>();
      disabledByPlugin.set(pluginId, set);
    }
    set.add(row.companyId);
  }

  const explicitConfigByPlugin = new Map<string, Set<string>>();
  for (const row of configRows) {
    if (typeof row.companyId !== "string" || row.companyId.length === 0) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : scopedPluginIds.length === 1
        ? scopedPluginIds[0]!
        : "";
    if (!pluginId) continue;
    let set = explicitConfigByPlugin.get(pluginId);
    if (!set) {
      set = new Set<string>();
      explicitConfigByPlugin.set(pluginId, set);
    }
    set.add(row.companyId);
  }

  const managedChannelScopes = new Map<string, ChannelScopeMap>(
    pluginSpecs.map((spec) => [spec.pluginId, {}]),
  );
  const legacyChannelScopes: ChannelScopeMap = {};

  for (const channel of WEBHOOK_BROKER_CHANNELS) {
    const laneSpecs = pluginSpecs.filter((spec) => !spec.channels || spec.channels.includes(channel));
    const { scopesByPluginId, legacyScope } = partitionLaneScopes(
      laneSpecs,
      disabledByPlugin,
      explicitConfigByPlugin,
      thirdPartyCompanyIds,
    );
    for (const [pluginId, scope] of scopesByPluginId) {
      if (!isCompanyScopeEmpty(scope)) {
        managedChannelScopes.get(pluginId)![channel] = scope;
      }
    }
    if (legacyScope && !isCompanyScopeEmpty(legacyScope)) {
      legacyChannelScopes[channel] = legacyScope;
    }
  }

  // Ordinary GitHub grant webhook bindings are routed by `syncGitHubGrantBindings`
  // using method `setWebhookBinding` + `requireOperatorTrusted: true` (without a
  // `github-app` channel filter), so partition them in their own lane matching that
  // exact selection instead of conflating them with `github-app` setup channels.
  const githubBindingsSpecs = pluginSpecs.filter((spec) => spec.supportsSetWebhookBinding);
  const {
    scopesByPluginId: githubBindingsByPlugin,
    legacyScope: rawLegacyGitHubBindingsScope,
  } = partitionLaneScopes(
    githubBindingsSpecs,
    disabledByPlugin,
    explicitConfigByPlugin,
    EMPTY_ID_SET,
  );
  const managedGitHubBindingsScopes = new Map<string, CompanyScopeFilter>();
  for (const [pluginId, scope] of githubBindingsByPlugin) {
    if (!isCompanyScopeEmpty(scope)) {
      managedGitHubBindingsScopes.set(pluginId, scope);
    }
  }
  const legacyFallbackGitHubBindingsScope =
    rawLegacyGitHubBindingsScope && !isCompanyScopeEmpty(rawLegacyGitHubBindingsScope)
      ? rawLegacyGitHubBindingsScope
      : null;

  const managedScopes = pluginSpecs.map((spec) => {
    const channelMap = managedChannelScopes.get(spec.pluginId)!;
    const bindingScope = managedGitHubBindingsScopes.get(spec.pluginId);
    const combined = unionCompanyScopes([...Object.values(channelMap), bindingScope])
      ?? { mode: "only", companyIds: new Set<string>() };
    return { pluginId: spec.pluginId, scope: combined };
  });

  const legacyFallbackScope = unionCompanyScopes([
    ...Object.values(legacyChannelScopes),
    legacyFallbackGitHubBindingsScope,
  ]);

  return {
    managedScopes,
    managedChannelScopes,
    managedGitHubBindingsScopes,
    legacyFallbackScope,
    legacyFallbackChannelScopes: legacyFallbackScope ? legacyChannelScopes : null,
    legacyFallbackGitHubBindingsScope,
  };
}

export async function buildManagedAndLegacyDrainTargets<TConnector>(
  db: Db,
  input: {
    managedConnectors: ReadonlyArray<ManagedPluginScopeInput & { connector: TConnector }>;
    legacyConnector: TConnector | null;
    companyDrains: ReadonlyArray<{
      key: string;
      connector: TConnector;
      scope: CompanyScopeFilter;
      channelScopes?: ChannelScopeMap;
      githubBindingsScope?: CompanyScopeFilter;
      isPrimary: boolean;
      pluginId?: string;
      pluginKey?: string;
    }>;
    thirdPartyCompanyIds: ReadonlySet<string>;
    env: NodeJS.ProcessEnv;
  },
): Promise<{
  primary: {
    key: string;
    connector: TConnector;
    scope: CompanyScopeFilter;
    channelScopes?: ChannelScopeMap;
    githubBindingsScope?: CompanyScopeFilter;
    isPrimary: boolean;
    pluginId?: string;
    pluginKey?: string;
  } | null;
  secondary: Array<{
    key: string;
    connector: TConnector;
    scope: CompanyScopeFilter;
    channelScopes?: ChannelScopeMap;
    githubBindingsScope?: CompanyScopeFilter;
    isPrimary: boolean;
    pluginId?: string;
    pluginKey?: string;
  }>;
}> {
  const secondary = [...input.companyDrains];
  if (input.managedConnectors.length > 0) {
    const {
      managedScopes,
      managedChannelScopes,
      managedGitHubBindingsScopes,
      legacyFallbackScope,
      legacyFallbackChannelScopes,
      legacyFallbackGitHubBindingsScope,
    } = await resolveManagedPluginsScopes(
      db,
      input.managedConnectors,
      input.thirdPartyCompanyIds,
      input.env,
    );
    const scopeByPluginId = new Map(managedScopes.map((entry) => [entry.pluginId, entry.scope]));
    const nonEmptyManaged = input.managedConnectors.filter(
      (entry) => !isCompanyScopeEmpty(scopeByPluginId.get(entry.pluginId)),
    );
    const [primaryManaged, ...otherManaged] = nonEmptyManaged.length > 0
      ? nonEmptyManaged
      : input.managedConnectors;
    const otherManagedDrains = [];
    for (const entry of otherManaged) {
      const scope = scopeByPluginId.get(entry.pluginId);
      if (!scope || isCompanyScopeEmpty(scope)) continue;
      otherManagedDrains.push({
        key: `managed:${entry.pluginId}`,
        connector: entry.connector,
        scope,
        channelScopes: managedChannelScopes.get(entry.pluginId),
        githubBindingsScope: managedGitHubBindingsScopes.get(entry.pluginId) ?? EMPTY_SCOPE,
        isPrimary: false,
        pluginId: entry.pluginId,
        pluginKey: entry.pluginKey,
      });
    }
    if (otherManagedDrains.length > 0) secondary.unshift(...otherManagedDrains);
    if (input.legacyConnector && legacyFallbackScope) {
      secondary.unshift({
        key: "legacy",
        connector: input.legacyConnector,
        scope: legacyFallbackScope,
        ...(legacyFallbackChannelScopes ? { channelScopes: legacyFallbackChannelScopes } : {}),
        githubBindingsScope: legacyFallbackGitHubBindingsScope ?? EMPTY_SCOPE,
        isPrimary: false,
      });
    }
    return {
      primary: {
        key: `managed:${primaryManaged!.pluginId}`,
        connector: primaryManaged!.connector,
        scope: scopeByPluginId.get(primaryManaged!.pluginId) ?? { mode: "all" },
        channelScopes: managedChannelScopes.get(primaryManaged!.pluginId),
        githubBindingsScope: managedGitHubBindingsScopes.get(primaryManaged!.pluginId) ?? EMPTY_SCOPE,
        isPrimary: true,
        pluginId: primaryManaged!.pluginId,
        pluginKey: primaryManaged!.pluginKey,
      },
      secondary,
    };
  }
  if (input.legacyConnector) {
    return {
      primary: {
        key: "legacy",
        connector: input.legacyConnector,
        scope: input.thirdPartyCompanyIds.size > 0
          ? { mode: "exclude", companyIds: input.thirdPartyCompanyIds }
          : { mode: "all" },
        isPrimary: true,
      },
      secondary,
    };
  }
  return { primary: null, secondary };
}

/**
 * Compute mutually disjoint company scopes for a single active managed
 * webhook-broker plugin and any legacy-connector fallback.
 */
export async function resolveManagedPluginScopes(
  db: Db,
  managedPlugin: ManagedPluginScopeInput,
  thirdPartyCompanyIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{
  managedScope: CompanyScopeFilter;
  legacyFallbackScope: CompanyScopeFilter | null;
}> {
  const { managedScopes, legacyFallbackScope } = await resolveManagedPluginsScopes(
    db,
    [managedPlugin],
    thirdPartyCompanyIds,
    env,
  );
  return {
    managedScope: managedScopes[0]!.scope,
    legacyFallbackScope,
  };
}
