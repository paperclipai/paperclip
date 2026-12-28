import { describe, expect, it } from "vitest";
import { classifyModelForUpgrade, resolveModelUpgrade, type Agent, type AiConnectionList } from "@paperclipai/shared";
import { models as claudeLocalModels } from "@paperclipai/adapter-claude-local";
import { models as codexLocalModels } from "@paperclipai/adapter-codex-local";
import { models as geminiLocalModels } from "@paperclipai/adapter-gemini-local";
import { models as grokLocalModels } from "@paperclipai/adapter-grok-local";
import { resolveAgentRosterModelUpgrade } from "./agent-model-upgrade";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Atlas",
    urlKey: "atlas",
    role: "engineer",
    title: "Engineer",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: { model: "gpt-6.1-sol" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

describe("agent-model-upgrade", () => {
  it("recommends clear upgrades from built-in adapter catalogs", () => {
    const codexUpgrade = resolveAgentRosterModelUpgrade(
      makeAgent({ adapterType: "codex_local", adapterConfig: { model: "gpt-6.1-sol" } }),
    );
    expect(codexUpgrade?.recommendedModel).toBe("gpt-6.2-sol");

    const claudeUpgrade = resolveAgentRosterModelUpgrade(
      makeAgent({ adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } }),
    );
    expect(claudeUpgrade?.recommendedModel).toBe("claude-opus-5-6");

    const alreadyLatest = resolveAgentRosterModelUpgrade(
      makeAgent({ adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-6" } }),
    );
    expect(alreadyLatest).toBeNull();
  });

  it("honors restricted connection routing allowlists", () => {
    const connectionId = "10000000-0000-4000-8000-000000000001";
    const grantId = "20000000-0000-4000-8000-000000000001";
    const agent = makeAgent({
      adapterType: "codex_local",
      adapterConfig: { model: "gpt-6.1-sol" },
      runtimeConfig: {
        aiConnection: {
          provider: "openai",
          method: "api_key",
          mode: "shared",
          connectionId,
          grantId,
        },
      },
    });
    const accounts = {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: connectionId,
          grantId,
          name: "Restricted OpenAI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          status: "connected",
          companyId: "company-1",
          isDefault: false,
          routing: {
            kind: "openai_compatible",
            models: [{ id: "gpt-6.1-sol", label: "gpt-6.1-sol" }],
          },
        },
      ],
      pools: [],
    } as unknown as AiConnectionList;

    expect(resolveAgentRosterModelUpgrade(agent, accounts)).toBeNull();
  });

  it("keeps every built-in adapter model classifiable so future releases never silently drift", () => {
    const allowedUnclassified = new Set(["auto", "grok-build", "codex-mini-latest"]);
    const catalogs = [
      ["claude_local", claudeLocalModels],
      ["codex_local", codexLocalModels],
      ["gemini_local", geminiLocalModels],
      ["grok_local", grokLocalModels],
    ] as const;

    for (const [adapter, models] of catalogs) {
      const ids = new Set(models.map((m) => m.id));
      for (const model of models) {
        if (!allowedUnclassified.has(model.id)) {
          expect(
            classifyModelForUpgrade(model.id),
            `Unrecognized model naming scheme in ${adapter}: "${model.id}". Update classifyModelForUpgrade in packages/shared/src/model-upgrades.ts.`,
          ).not.toBeNull();
        }
        const upgrade = resolveModelUpgrade(model.id, models);
        if (upgrade) {
          expect(ids.has(upgrade.recommendedModel)).toBe(true);
          // Transitivity check: the recommended target itself should not have a further upgrade
          expect(resolveModelUpgrade(upgrade.recommendedModel, models)).toBeNull();
        }
      }
    }
  });
});
