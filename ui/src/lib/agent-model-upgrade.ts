import {
  ANTIGRAVITY_GENERATED_MODEL_CATALOG,
  aiRoutingModel,
  resolveModelUpgrade,
  type Agent,
  type AiConnectionList,
  type ModelCatalogEntry,
  type ModelUpgradeRecommendation,
} from "@paperclipai/shared";
import { models as claudeLocalModels } from "@paperclipai/adapter-claude-local";
import { models as codexLocalModels } from "@paperclipai/adapter-codex-local";
import { models as geminiLocalModels } from "@paperclipai/adapter-gemini-local";
import { models as grokLocalModels } from "@paperclipai/adapter-grok-local";
import { agentConnection, agentDefaultModel, bulkAgentHarness, resolveBulkConnection } from "./bulk-agent-settings";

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

/**
 * Resolve a "clearly upgrade" recommendation for an agent on the roster page.
 *
 * Uses the harness's built-in curated catalog without issuing N+1 network
 * requests, while honoring connection-level routing allowlists whenever the
 * cached `accounts` list already defines explicit allowed models.
 */
export function resolveAgentRosterModelUpgrade(
  agent: Agent,
  accounts?: AiConnectionList,
): ModelUpgradeRecommendation | null {
  const currentModel = agentDefaultModel(agent);
  if (!currentModel) return null;

  const harness = bulkAgentHarness(agent);
  const binding = agentConnection(agent);
  // Connection pools manage per-member models on the agent's config page.
  if (binding?.mode === "router") return null;

  const connection = binding && accounts ? resolveBulkConnection(binding, accounts) : undefined;
  const routing = connection?.routing;

  if (routing?.models.length) {
    const allowedCatalog: ModelCatalogEntry[] = routing.models.map((entry) => ({
      id: aiRoutingModel(routing, harness, entry.id),
      label: entry.label ?? entry.id,
    }));
    return resolveModelUpgrade(currentModel, allowedCatalog);
  }

  const catalog = builtInModelCatalogForHarness(harness);
  if (catalog.length === 0) return null;
  return resolveModelUpgrade(currentModel, catalog);
}
