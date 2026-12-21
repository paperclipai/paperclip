import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { agents, heartbeatRuns, plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiProviderPluginDescriptorSchema,
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  type AiProviderPluginSummary,
} from "@paperclipai/shared";
import {
  isManagedAiBudgetExhaustedMessage,
  readSingleAiProviderPluginCatalog,
} from "./ai-provider-exhaustion-signal.js";
import { aiProviderPluginService } from "./ai-provider-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export { isManagedAiBudgetExhaustedMessage };

export interface ManagedAiCompanyAgentRow {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title: string | null;
  runtimeConfig: unknown;
  createdByUserId: string | null;
  lifecycleState?: string;
  pauseReason?: string | null;
}

function readAgentAiConnectionId(runtimeConfig: unknown): string | null {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) {
    return null;
  }
  const aiConnection = (runtimeConfig as Record<string, unknown>).aiConnection;
  if (!aiConnection || typeof aiConnection !== "object" || Array.isArray(aiConnection)) {
    return null;
  }
  const connectionId = (aiConnection as Record<string, unknown>).connectionId;
  return typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
}

export interface ManagedAiPluginCompanyState {
  /** Active agents currently bound to a managed AI provider plugin connection. */
  managedAgents: ManagedAiCompanyAgentRow[];
  /** Subset of `managedAgents` whose bound managed AI provider currently reports `budgetExhausted === true`. */
  exhaustedManagedAgents: ManagedAiCompanyAgentRow[];
  /** Plugin keys backing those managed agents (connectionId -> pluginKey). */
  managedConnectionPluginKeyById: Map<string, string>;
  /** Bound managed AI plugin key per agent ID (`agentId -> pluginKey`). */
  agentPluginKeyById: Map<string, string>;
  /** Whether the company already has any active non-managed (user-connected) AI connection. */
  hasNonManagedAiConnection: boolean;
  /** Plugin keys backing active `managedAgents` whose live catalog currently reports `budgetExhausted === true`. */
  exhaustedPluginKeys: Set<string>;
  /** Plugin keys backing active `managedAgents` whose live catalog explicitly reported healthy (`available && !budgetExhausted`). */
  liveHealthyPluginKeys: Set<string>;
}

/**
 * Inspects a company's active AI connections and installed managed-harness AI
 * provider plugins to identify agents running on a managed AI provider (and
 * whether that provider's starter allowance is currently exhausted).
 */
export async function inspectManagedAiPluginCompanyState(
  db: Db,
  companyId: string,
  companyAgents: readonly ManagedAiCompanyAgentRow[],
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    checkLiveExhaustion?: boolean;
  } = {},
): Promise<ManagedAiPluginCompanyState> {
  const empty: ManagedAiPluginCompanyState = {
    managedAgents: [],
    exhaustedManagedAgents: [],
    managedConnectionPluginKeyById: new Map(),
    agentPluginKeyById: new Map(),
    hasNonManagedAiConnection: false,
    exhaustedPluginKeys: new Set(),
    liveHealthyPluginKeys: new Set(),
  };
  if (typeof (db as { select?: unknown }).select !== "function" || companyAgents.length === 0) {
    return empty;
  }

  let activeConnections: Array<{ id: string; config: unknown }> = [];
  let installedPlugins: Array<{ pluginKey: string; status: string; manifestJson: unknown }> = [];
  try {
    [activeConnections, installedPlugins] = await Promise.all([
      db
        .select({ id: toolConnections.id, config: toolConnections.config })
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.companyId, companyId),
            eq(toolConnections.connectionPurpose, "ai"),
            eq(toolConnections.enabled, true),
            eq(toolConnections.status, "active"),
          ),
        ),
      db
        .select({
          pluginKey: plugins.pluginKey,
          status: plugins.status,
          manifestJson: plugins.manifestJson,
        })
        .from(plugins)
        .where(eq(plugins.status, "ready")),
    ]);
  } catch {
    return empty;
  }

  const managedPluginKeys = new Set<string>();
  for (const row of installedPlugins) {
    const manifest = row.manifestJson as { capabilities?: readonly string[]; aiProvider?: unknown } | null | undefined;
    if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) continue;
    const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
    if (parsed.success && parsed.data.managedHarness) {
      managedPluginKeys.add(row.pluginKey);
    }
  }
  if (managedPluginKeys.size === 0) {
    return empty;
  }

  const managedConnectionPluginKeyById = new Map<string, string>();
  let hasNonManagedAiConnection = false;
  for (const conn of activeConnections) {
    const aiMeta = aiConnectionMetadataSchema.safeParse(
      (conn.config as Record<string, unknown> | null)?.ai,
    );
    const pluginKey =
      aiMeta.success && aiMeta.data.routing?.kind === "plugin"
        ? aiMeta.data.routing.pluginKey
        : undefined;
    if (pluginKey && managedPluginKeys.has(pluginKey)) {
      managedConnectionPluginKeyById.set(conn.id, pluginKey);
    } else {
      hasNonManagedAiConnection = true;
    }
  }

  if (managedConnectionPluginKeyById.size === 0) {
    return {
      managedAgents: [],
      exhaustedManagedAgents: [],
      managedConnectionPluginKeyById,
      agentPluginKeyById: new Map(),
      hasNonManagedAiConnection,
      exhaustedPluginKeys: new Set(),
      liveHealthyPluginKeys: new Set(),
    };
  }

  const managedAgents: ManagedAiCompanyAgentRow[] = [];
  const agentPluginKeyById = new Map<string, string>();
  const usedManagedPluginKeys = new Set<string>();
  for (const agent of companyAgents) {
    const connectionId = readAgentAiConnectionId(agent.runtimeConfig);
    if (!connectionId) continue;
    const pluginKey = managedConnectionPluginKeyById.get(connectionId);
    if (!pluginKey) continue;
    managedAgents.push(agent);
    agentPluginKeyById.set(agent.id, pluginKey);
    usedManagedPluginKeys.add(pluginKey);
  }

  const exhaustedPluginKeys = new Set<string>();
  const liveHealthyPluginKeys = new Set<string>();
  if (options.checkLiveExhaustion && options.pluginWorkerManager && usedManagedPluginKeys.size > 0) {
    try {
      const providers: AiProviderPluginSummary[] = await aiProviderPluginService(
        db,
        options.pluginWorkerManager,
      ).listProviders({ companyId });
      for (const provider of providers) {
        if (!usedManagedPluginKeys.has(provider.pluginKey)) continue;
        if (provider.budgetExhausted === true) {
          exhaustedPluginKeys.add(provider.pluginKey);
        } else if (provider.available && provider.budgetExhausted === false) {
          liveHealthyPluginKeys.add(provider.pluginKey);
        }
      }
    } catch {
      // Best-effort live probe; callers also check the latest run errorCode.
    }
  }

  const exhaustedManagedAgents = managedAgents.filter((agent) => {
    const pluginKey = agentPluginKeyById.get(agent.id);
    return Boolean(pluginKey && exhaustedPluginKeys.has(pluginKey));
  });

  return {
    managedAgents,
    exhaustedManagedAgents,
    managedConnectionPluginKeyById,
    agentPluginKeyById,
    hasNonManagedAiConnection,
    exhaustedPluginKeys,
    liveHealthyPluginKeys,
  };
}

/**
 * Authoritatively checks whether an agent is bound to a managed AI provider
 * plugin whose authenticated worker catalog currently reports
 * `budgetExhausted === true`. Used on failed run completion so durable
 * exhaustion never trusts arbitrary stdout/stderr text.
 */
export async function isManagedAiAgentProviderExhausted(
  db: Db,
  pluginWorkerManager: PluginWorkerManager | undefined,
  agent: Pick<ManagedAiCompanyAgentRow, "companyId" | "runtimeConfig">,
): Promise<boolean> {
  if (!pluginWorkerManager || typeof (db as { select?: unknown }).select !== "function") {
    return false;
  }
  const connectionId = readAgentAiConnectionId(agent.runtimeConfig);
  if (!connectionId) return false;
  try {
    const [conn] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, connectionId),
          eq(toolConnections.companyId, agent.companyId),
          eq(toolConnections.connectionPurpose, "ai"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ),
      )
      .limit(1);
    if (!conn) return false;
    const aiMeta = aiConnectionMetadataSchema.safeParse(
      (conn.config as Record<string, unknown> | null)?.ai,
    );
    const pluginKey =
      aiMeta.success && aiMeta.data.routing?.kind === "plugin"
        ? aiMeta.data.routing.pluginKey
        : undefined;
    if (!pluginKey) return false;
    const [pluginRow] = await db
      .select({ id: plugins.id, manifestJson: plugins.manifestJson })
      .from(plugins)
      .where(and(eq(plugins.pluginKey, pluginKey), eq(plugins.status, "ready")))
      .limit(1);
    if (!pluginRow) return false;
    const manifest = pluginRow.manifestJson as { capabilities?: readonly string[]; aiProvider?: unknown } | null | undefined;
    if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) {
      return false;
    }
    const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
    if (!parsed.success || !parsed.data.managedHarness) return false;

    // Query ONLY this selected plugin's live worker catalog (never listProviders)
    // so slow or unrelated provider workers can never delay run completion or create connections.
    const catalog = await readSingleAiProviderPluginCatalog(pluginWorkerManager, pluginRow.id);
    return catalog?.budgetExhausted === true;
  } catch {
    return false;
  }
}

/**
 * Convenience loader for migration flows that already queried company agents.
 */
export async function findActiveManagedAiAgentIds(
  db: Db,
  companyId: string,
  excludeConnectionId?: string,
): Promise<Set<string>> {
  const companyAgents = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      role: agents.role,
      title: agents.title,
      runtimeConfig: agents.runtimeConfig,
      createdByUserId: agents.createdByUserId,
    })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        ne(agents.status, "terminated"),
        ne(agents.status, "pending_approval"),
      ),
    );
  const state = await inspectManagedAiPluginCompanyState(db, companyId, companyAgents);
  const ids = new Set<string>();
  for (const agent of state.managedAgents) {
    const connId = readAgentAiConnectionId(agent.runtimeConfig);
    if (excludeConnectionId && connId === excludeConnectionId) continue;
    ids.add(agent.id);
  }
  return ids;
}

/**
 * Returns only active managed AI agents whose bound managed AI provider is
 * currently exhausted (via live authenticated catalog or a recorded
 * `cloud_trial_exhausted` run). Used when default migration omits explicit `agentIds`
 * so healthy managed agents are never silently rewritten.
 */
export async function findExhaustedManagedAiAgentIds(
  db: Db,
  companyId: string,
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    excludeConnectionId?: string;
  } = {},
): Promise<Set<string>> {
  const companyAgents = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      role: agents.role,
      title: agents.title,
      runtimeConfig: agents.runtimeConfig,
      createdByUserId: agents.createdByUserId,
    })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        ne(agents.status, "terminated"),
        ne(agents.status, "pending_approval"),
      ),
    );
  const state = await inspectManagedAiPluginCompanyState(db, companyId, companyAgents, {
    pluginWorkerManager: options.pluginWorkerManager,
    checkLiveExhaustion: Boolean(options.pluginWorkerManager),
  });
  const exhaustedKeys = new Set(state.exhaustedPluginKeys);
  const managedIds = state.managedAgents.map((agent) => agent.id);
  if (managedIds.length > 0 && typeof (db as { select?: unknown }).select === "function") {
    try {
      const recentRuns = await db
        .select({
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.agentId, managedIds),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(Math.max(managedIds.length * 4, 20));
      const seenPlugins = new Set<string>();
      for (const run of recentRuns) {
        if (run.status === "queued" || run.status === "running") continue;
        const key = state.agentPluginKeyById.get(run.agentId);
        if (!key || seenPlugins.has(key) || state.liveHealthyPluginKeys.has(key)) continue;
        seenPlugins.add(key);
        if (run.status === "failed" && run.errorCode === CLOUD_TRIAL_EXHAUSTED_ERROR_CODE) {
          exhaustedKeys.add(key);
        }
      }
    } catch {
      // Ignore query failures in unit tests with partial DB mocks.
    }
  }
  const ids = new Set<string>();
  for (const agent of state.managedAgents) {
    const connId = readAgentAiConnectionId(agent.runtimeConfig);
    if (options.excludeConnectionId && connId === options.excludeConnectionId) continue;
    const key = state.agentPluginKeyById.get(agent.id);
    if (key && exhaustedKeys.has(key)) {
      ids.add(agent.id);
    }
  }
  return ids;
}
