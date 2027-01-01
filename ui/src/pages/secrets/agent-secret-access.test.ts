import type { Agent, CompanySecret } from "@paperclipai/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSecretAgentUsage, grantAgentsSecretAccess } from "./agent-secret-access";
import { agentsApi } from "../../api/agents";

vi.mock("../../api/agents", () => ({
  agentsApi: {
    get: vi.fn(),
    update: vi.fn(),
  },
}));

function agent(id: string, adapterConfig: Record<string, unknown>, status = "active"): Agent {
  return { id, name: id, status, adapterConfig } as unknown as Agent;
}

describe("buildSecretAgentUsage", () => {
  it("indexes agents by the secrets and user secrets they hold", () => {
    const builder = agent("builder", {
      env: {
        GITHUB_TOKEN: { type: "secret_ref", secretId: "secret-github" },
        PLAIN: { type: "plain", value: "x" },
        PERSONAL: { type: "user_secret_ref", key: "PERSONAL_GH_TOKEN" },
      },
      "access.deploy": { type: "secret_ref", secretId: "secret-deploy" },
    });
    const reviewer = agent("reviewer", { env: { GH: { type: "secret_ref", secretId: "secret-github" } } });
    const gone = agent("gone", { env: { GH: { type: "secret_ref", secretId: "secret-github" } } }, "terminated");

    const usage = buildSecretAgentUsage([builder, reviewer, gone]);

    expect(usage.bySecretId.get("secret-github")?.map((entry) => entry.id)).toEqual(["builder", "reviewer"]);
    expect(usage.bySecretId.get("secret-deploy")?.map((entry) => entry.id)).toEqual(["builder"]);
    expect(usage.byUserSecretKey.get("PERSONAL_GH_TOKEN")?.map((entry) => entry.id)).toEqual(["builder"]);
  });

  it("lists an agent once per secret even when it binds it under two names", () => {
    const usage = buildSecretAgentUsage([
      agent("builder", {
        env: { A: { type: "secret_ref", secretId: "secret-1" }, B: { type: "secret_ref", secretId: "secret-1" } },
      }),
    ]);

    expect(usage.bySecretId.get("secret-1")).toHaveLength(1);
  });

  it("reads each binding a fixed number of times on a large organization", () => {
    const AGENTS = 1000;
    const BINDINGS_PER_AGENT = 30;
    const SECRETS = 400;
    const totalBindings = AGENTS * BINDINGS_PER_AGENT;
    // The index may look at a binding's type more than once, but never once per other agent or secret.
    const limit = totalBindings * 4;
    let reads = 0;
    const countedBinding = (secretId: string) => ({
      get type() {
        reads += 1;
        if (reads > limit) throw new Error(`read binding types ${reads} times; the limit is ${limit}`);
        return "secret_ref";
      },
      secretId,
    });
    const agents = Array.from({ length: AGENTS }, (_, agentIndex) =>
      agent(`agent-${agentIndex}`, {
        env: Object.fromEntries(
          Array.from({ length: BINDINGS_PER_AGENT }, (_, bindingIndex) => [
            `VAR_${bindingIndex}`,
            countedBinding(`secret-${(agentIndex * BINDINGS_PER_AGENT + bindingIndex) % SECRETS}`),
          ]),
        ),
      }),
    );

    const usage = buildSecretAgentUsage(agents);

    expect(usage.bySecretId.size).toBe(SECRETS);
    expect([...usage.bySecretId.values()].reduce((sum, list) => sum + list.length, 0)).toBe(totalBindings);
    expect(reads).toBeGreaterThanOrEqual(totalBindings);
    expect(reads).toBeLessThanOrEqual(limit);
  });
});

describe("grantAgentsSecretAccess", () => {
  const companySecret = { id: "secret-1", name: "OPENAI_API_KEY" } as unknown as CompanySecret;
  const reference = { kind: "company" as const, secret: companySecret };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("grants multiple unique agents the secret under the specified env key", async () => {
    vi.mocked(agentsApi.get).mockImplementation(async (agentId) =>
      agent(agentId, { env: { EXISTING: { type: "plain", value: "1" } } }) as never,
    );
    vi.mocked(agentsApi.update).mockImplementation(async (agentId, payload) =>
      agent(agentId, (payload.adapterConfig ?? {}) as Record<string, unknown>) as never,
    );

    const result = await grantAgentsSecretAccess({
      companyId: "company-1",
      agentIds: ["agent-1", "agent-2", "agent-1"],
      envKey: "OPENAI_API_KEY",
      reference,
    });

    expect(result.failed).toEqual([]);
    expect(result.granted.map((entry) => entry.id)).toEqual(["agent-1", "agent-2"]);
    expect(agentsApi.update).toHaveBeenCalledTimes(2);
    expect(agentsApi.update).toHaveBeenCalledWith(
      "agent-1",
      {
        adapterConfig: {
          env: {
            EXISTING: { type: "plain", value: "1" },
            OPENAI_API_KEY: { type: "secret_ref", secretId: "secret-1" },
          },
        },
        replaceAdapterConfig: true,
      },
      "company-1",
    );
  });

  it("returns both granted and failed agents on partial failure without aborting other grants", async () => {
    vi.mocked(agentsApi.get).mockImplementation(async (agentId) => {
      if (agentId === "agent-conflict") {
        return agent(agentId, { env: { OPENAI_API_KEY: { type: "plain", value: "existing" } } }) as never;
      }
      return agent(agentId, { env: {} }) as never;
    });
    vi.mocked(agentsApi.update).mockImplementation(async (agentId, payload) =>
      agent(agentId, (payload.adapterConfig ?? {}) as Record<string, unknown>) as never,
    );

    const result = await grantAgentsSecretAccess({
      companyId: "company-1",
      agentIds: ["agent-ok", "agent-conflict"],
      envKey: "OPENAI_API_KEY",
      reference,
    });

    expect(result.granted.map((entry) => entry.id)).toEqual(["agent-ok"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.agentId).toBe("agent-conflict");
    expect((result.failed[0]!.error as Error).message).toContain(
      "agent-conflict already has an env var named OPENAI_API_KEY.",
    );
  });

  it("returns granted and failed results in stable ID order regardless of input or settlement order", async () => {
    const delays: Record<string, number> = {
      "agent-a": 15,
      "agent-b": 5,
      "agent-c": 10,
      "agent-d": 0,
    };
    const failing = new Set(["agent-b", "agent-d"]);
    vi.mocked(agentsApi.get).mockImplementation(async (agentId) => {
      await new Promise((resolve) => setTimeout(resolve, delays[agentId] ?? 0));
      if (failing.has(agentId)) {
        return agent(agentId, { env: { OPENAI_API_KEY: { type: "plain", value: "existing" } } }) as never;
      }
      return agent(agentId, { env: {} }) as never;
    });
    vi.mocked(agentsApi.update).mockImplementation(async (agentId, payload) =>
      agent(agentId, (payload.adapterConfig ?? {}) as Record<string, unknown>) as never,
    );

    const first = await grantAgentsSecretAccess({
      companyId: "company-1",
      agentIds: ["agent-d", "agent-c", "agent-b", "agent-a"],
      envKey: "OPENAI_API_KEY",
      reference,
    });
    const second = await grantAgentsSecretAccess({
      companyId: "company-1",
      agentIds: ["agent-b", "agent-a", "agent-d", "agent-c"],
      envKey: "OPENAI_API_KEY",
      reference,
    });

    expect(first.granted.map((entry) => entry.id)).toEqual(["agent-a", "agent-c"]);
    expect(first.failed.map((entry) => entry.agentId)).toEqual(["agent-b", "agent-d"]);
    expect(second.granted.map((entry) => entry.id)).toEqual(first.granted.map((entry) => entry.id));
    expect(second.failed.map((entry) => entry.agentId)).toEqual(first.failed.map((entry) => entry.agentId));
  });
});
