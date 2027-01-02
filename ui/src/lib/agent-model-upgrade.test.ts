import { describe, expect, it } from "vitest";
import { classifyModelForUpgrade, resolveModelUpgrade, type Agent, type AiConnectionList } from "@paperclipai/shared";
import { models as claudeLocalModels } from "@paperclipai/adapter-claude-local";
import { models as codexLocalModels } from "@paperclipai/adapter-codex-local";
import { models as geminiLocalModels } from "@paperclipai/adapter-gemini-local";
import { models as grokLocalModels } from "@paperclipai/adapter-grok-local";
import { buildAgentRosterModelUpgrades, resolveAgentRosterModelUpgrade } from "./agent-model-upgrade";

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

  it("suppresses upgrades for bound agents until their connection is resolved", () => {
    const connectionId = "10000000-0000-4000-8000-000000000002";
    const grantId = "20000000-0000-4000-8000-000000000002";
    const boundAgent = makeAgent({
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

    // Accounts still loading or failed -> do not fall back to unrestricted built-in catalog.
    expect(resolveAgentRosterModelUpgrade(boundAgent, undefined)).toBeNull();

    // Accounts loaded, but the agent's connection is absent -> do not advertise an unsavable upgrade.
    const missingAccounts = {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    } as unknown as AiConnectionList;
    expect(resolveAgentRosterModelUpgrade(boundAgent, missingAccounts)).toBeNull();

    // Local credentials (no binding) still use the built-in catalog even when accounts is undefined.
    const localAgent = makeAgent({
      adapterType: "codex_local",
      adapterConfig: { model: "gpt-6.1-sol" },
      runtimeConfig: {},
    });
    expect(resolveAgentRosterModelUpgrade(localAgent, undefined)?.recommendedModel).toBe("gpt-6.2-sol");

    // Antigravity Google subscription connections use account-specific discovery, not the API-key catalog.
    const agSubConnId = "10000000-0000-4000-8000-000000000003";
    const agSubGrantId = "20000000-0000-4000-8000-000000000003";
    const agSubscriptionAgent = makeAgent({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.5-flash-low" },
      runtimeConfig: {
        aiConnection: {
          provider: "google",
          method: "subscription",
          mode: "shared",
          connectionId: agSubConnId,
          grantId: agSubGrantId,
        },
      },
    });
    const agSubAccounts = {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: agSubConnId,
          grantId: agSubGrantId,
          name: "Google Subscription",
          provider: "google",
          method: "subscription",
          ownership: "shared",
          status: "connected",
          companyId: "company-1",
          isDefault: false,
        },
      ],
      pools: [],
    } as unknown as AiConnectionList;
    expect(resolveAgentRosterModelUpgrade(agSubscriptionAgent, agSubAccounts)).toBeNull();
  });

  it("indexes connections once in O(agents + connections) work at realistic roster size", () => {
    const connectionCount = 200;
    const agentCount = 400;
    const rawConnections = Array.from({ length: connectionCount }, (_, idx) => {
      const id = `10000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;
      const grantId = `20000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;
      return {
        id,
        grantId,
        name: `OpenAI ${idx}`,
        provider: "openai",
        method: "api_key",
        ownership: "shared",
        status: "connected",
        companyId: "company-1",
        isDefault: false,
      };
    });

    let connectionReads = 0;
    const maxReads = connectionCount * 2 + 10;
    const trackedConnections = new Proxy(rawConnections, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          connectionReads += 1;
          if (connectionReads > maxReads) {
            throw new Error(`Exceeded linear connection scan budget (${connectionReads} > ${maxReads})`);
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const accounts = {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: trackedConnections,
      pools: [],
    } as unknown as AiConnectionList;

    const agents = Array.from({ length: agentCount }, (_, idx) => {
      const conn = rawConnections[idx % connectionCount]!;
      return makeAgent({
        id: `agent-${idx}`,
        name: `Agent ${idx}`,
        adapterType: "codex_local",
        adapterConfig: { model: "gpt-6.1-sol" },
        runtimeConfig: {
          aiConnection: {
            provider: "openai",
            method: "api_key",
            mode: "shared",
            connectionId: conn.id,
            grantId: conn.grantId,
          },
        },
      });
    });

    const upgrades = buildAgentRosterModelUpgrades(agents, accounts);
    expect(upgrades.size).toBe(agentCount);
    expect(upgrades.get("agent-0")?.recommendedModel).toBe("gpt-6.2-sol");
    expect(connectionReads).toBeLessThanOrEqual(maxReads);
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
