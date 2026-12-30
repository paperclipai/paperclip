import {
  ANTIGRAVITY_GENERATED_MODEL_CATALOG,
  aiRoutingModel,
  resolveModelUpgrade,
  type Agent,
  type AiConnectionBinding,
  type AiConnectionList,
  type AiManagedConnectionSummary,
  type ModelCatalogEntry,
  type ModelUpgradeRecommendation,
} from "@paperclipai/shared";
import { models as claudeLocalModels } from "@paperclipai/adapter-claude-local";
import { models as codexLocalModels } from "@paperclipai/adapter-codex-local";
import { models as geminiLocalModels } from "@paperclipai/adapter-gemini-local";
import { models as grokLocalModels } from "@paperclipai/adapter-grok-local";
import { agentConnection, agentDefaultModel, bulkAgentDisabledReason, bulkAgentHarness } from "./bulk-agent-settings";
import { unrestrictedCloudHarnessPolicy, type CloudHarnessPolicy } from "./cloud-harness-policy";

const BUILT_IN_HARNESS_CATALOGS: Readonly<Record<string, readonly ModelCatalogEntry[]>> = {
  claude_local: claudeLocalModels,
  codex_local: codexLocalModels,
  gemini_local: geminiLocalModels,
  grok_local: grokLocalModels,
  antigravity_runtime: ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.models,
};

export function builtInModelCatalogForHarness(harness: string): readonly ModelCatalogEntry[] {
  return BUILT_IN_HARNESS_CATALOGS[harness] ?? [];
}

export interface AiConnectionLookupIndex {
  byIdAndGrant: ReadonlyMap<string, AiManagedConnectionSummary>;
  personalDefaultByProvider: ReadonlyMap<string, AiManagedConnectionSummary>;
}

export function buildAiConnectionLookupIndex(
  accounts?: AiConnectionList,
): AiConnectionLookupIndex | null {
  if (!accounts) return null;
  const byIdAndGrant = new Map<string, AiManagedConnectionSummary>();
  const personalDefaultByProvider = new Map<string, AiManagedConnectionSummary>();
  for (const c of accounts.connections) {
    byIdAndGrant.set(`${c.id}\0${c.grantId}`, c);
    if (
      c.isDefault
      && c.ownership === "personal"
      && c.ownerUserId === accounts.currentUserId
      && !personalDefaultByProvider.has(c.provider)
    ) {
      personalDefaultByProvider.set(c.provider, c);
    }
  }
  return { byIdAndGrant, personalDefaultByProvider };
}

function lookupConnection(
  binding: AiConnectionBinding,
  index: AiConnectionLookupIndex,
): AiManagedConnectionSummary | undefined {
  if (binding.mode === "responsible_user") {
    return index.personalDefaultByProvider.get(binding.provider);
  }
  return index.byIdAndGrant.get(`${binding.connectionId}\0${binding.grantId}`);
}

function resolveWithConnectionIndex(
  agent: Agent,
  connectionIndex: AiConnectionLookupIndex | null,
  routingCatalogCache?: Map<string, readonly ModelCatalogEntry[]>,
): ModelUpgradeRecommendation | null {
  const currentModel = agentDefaultModel(agent);
  if (!currentModel) return null;

  const harness = bulkAgentHarness(agent);
  const binding = agentConnection(agent);
  // Connection pools manage per-member models on the agent's config page.
  if (binding?.mode === "router") return null;

  if (binding) {
    // Do not advertise an unrestricted built-in upgrade before the bound
    // connection is resolved; the connection may restrict allowed models.
    if (!connectionIndex) return null;
    const connection = lookupConnection(binding, connectionIndex);
    if (!connection) return null;

    const routing = connection.routing;
    if (routing?.models.length) {
      const cacheKey = `${connection.id}\0${connection.grantId}\0${harness}`;
      let allowedCatalog = routingCatalogCache?.get(cacheKey);
      if (!allowedCatalog) {
        allowedCatalog = routing.models.map((entry) => ({
          id: aiRoutingModel(routing, harness, entry.id),
          label: entry.label ?? entry.id,
        }));
        routingCatalogCache?.set(cacheKey, allowedCatalog);
      }
      return resolveModelUpgrade(currentModel, allowedCatalog);
    }
  }

  // Antigravity subscription/account connections use account-specific model
  // discovery rather than the static API-key catalog; do not advertise API-key
  // upgrades on the roster for non-api_key Antigravity bindings.
  if (harness === "antigravity_runtime" && binding && binding.method !== "api_key") {
    return null;
  }

  const catalog = builtInModelCatalogForHarness(harness);
  if (catalog.length === 0) return null;
  return resolveModelUpgrade(currentModel, catalog);
}

/**
 * Resolve a "clearly upgrade" recommendation for a single agent on the roster.
 *
 * Uses the harness's built-in curated catalog for local credentials or
 * unrestricted connections without issuing N+1 network requests, while waiting
 * until a bound connection is resolved before advertising upgrades so
 * connection-level routing allowlists are always respected.
 */
export function resolveAgentRosterModelUpgrade(
  agent: Agent,
  accounts?: AiConnectionList,
): ModelUpgradeRecommendation | null {
  return resolveWithConnectionIndex(agent, buildAiConnectionLookupIndex(accounts));
}

/**
 * Compute roster model-upgrade recommendations for all agents in O(A + C) time
 * by indexing connections once outside the agent loop.
 */
export function buildAgentRosterModelUpgrades(
  agents: readonly Agent[],
  accounts?: AiConnectionList,
  harnessPolicy: CloudHarnessPolicy = unrestrictedCloudHarnessPolicy,
): ReadonlyMap<string, ModelUpgradeRecommendation> {
  const connectionIndex = buildAiConnectionLookupIndex(accounts);
  const routingCatalogCache = new Map<string, readonly ModelCatalogEntry[]>();
  const upgradesByAgentId = new Map<string, ModelUpgradeRecommendation>();

  for (const agent of agents) {
    if (bulkAgentDisabledReason(agent, harnessPolicy)) continue;
    const upgrade = resolveWithConnectionIndex(agent, connectionIndex, routingCatalogCache);
    if (upgrade) upgradesByAgentId.set(agent.id, upgrade);
  }

  return upgradesByAgentId;
}
