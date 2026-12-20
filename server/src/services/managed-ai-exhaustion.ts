import { and, eq, ne } from "drizzle-orm";
import { agents, plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiProviderPluginDescriptorSchema,
  type AiProviderPluginSummary,
} from "@paperclipai/shared";
import { aiProviderPluginService, isManagedAiBudgetExhaustedMessage } from "./ai-provider-plugin.js";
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
  /** Plugin keys backing those managed agents (connectionId -> pluginKey). */
  managedConnectionPluginKeyById: Map<string, string>;
  /** Whether the company already has any active non-managed (user-connected) AI connection. */
  hasNonManagedAiConnection: boolean;
  /** Plugin keys whose live catalog currently reports `budgetExhausted === true`. */
  exhaustedPluginKeys: Set<string>;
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
    managedConnectionPluginKeyById: new Map(),
    hasNonManagedAiConnection: false,
    exhaustedPluginKeys: new Set(),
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
      managedConnectionPluginKeyById,
      hasNonManagedAiConnection,
      exhaustedPluginKeys: new Set(),
    };
  }

  const managedAgents = companyAgents.filter((agent) => {
    const connectionId = readAgentAiConnectionId(agent.runtimeConfig);
    return Boolean(connectionId && managedConnectionPluginKeyById.has(connectionId));
  });

  const exhaustedPluginKeys = new Set<string>();
  if (options.checkLiveExhaustion && options.pluginWorkerManager && managedAgents.length > 0) {
    try {
      const providers: AiProviderPluginSummary[] = await aiProviderPluginService(
        db,
        options.pluginWorkerManager,
      ).listProviders({ companyId });
      for (const provider of providers) {
        if (provider.budgetExhausted && managedPluginKeys.has(provider.pluginKey)) {
          exhaustedPluginKeys.add(provider.pluginKey);
        }
      }
    } catch {
      // Best-effort live probe; callers also check the latest run errorCode.
    }
  }

  return {
    managedAgents,
    managedConnectionPluginKeyById,
    hasNonManagedAiConnection,
    exhaustedPluginKeys,
  };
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
