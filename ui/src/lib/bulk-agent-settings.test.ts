import { describe, expect, it } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { createCloudHarnessPolicy } from "./cloud-harness-policy";
import { sampleHarnesses } from "@/test-support/harness-availability";
import { bulkAgentDisabledReason, bulkModelCatalog, groupBulkProblems, mapBulkAgents, sameBinding } from "./bulk-agent-settings";

it("withholds Cloud bulk model edits for unsupported saved native profiles", () => {
  const agent = { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" }, runtimeConfig: {}, status: "idle" } as unknown as Agent;
  expect(bulkAgentDisabledReason(agent)).toBeUndefined();
  expect(bulkAgentDisabledReason(agent, true, createCloudHarnessPolicy(sampleHarnesses))).toContain("not available on Paperclip Cloud");
  expect(bulkAgentDisabledReason({ ...agent, adapterConfig: { provider: "acpx", acpxAgent: "copilot" } }, true, createCloudHarnessPolicy(sampleHarnesses))).toBeUndefined();
});

describe("bulk agent writes", () => {
  it("allows Antigravity connection/model edits while preserving router-only editing", () => {
    const agent = { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" }, runtimeConfig: {}, status: "active" } as unknown as Agent;
    expect(bulkAgentDisabledReason(agent)).toBeUndefined();
    expect(bulkAgentDisabledReason({ ...agent, status: "terminated" })).toContain("not available");
    expect(bulkAgentDisabledReason({ ...agent, runtimeConfig: { aiConnection: { mode: "router", connectionId: "11111111-1111-4111-8111-111111111111" } } })).toContain("pool members");
  });
  it("bounds concurrent requests and retains each success and failure in input order", async () => {
    let active = 0;
    let peak = 0;
    const results = await mapBulkAgents([0, 1, 2, 3, 4, 5, 6], async id => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, id === 0 ? 15 : 1));
      active--;
      if (id === 2) throw new Error("Unavailable");
      return id;
    });
    expect(peak).toBe(4);
    expect(results.map(r => r.status === "fulfilled" ? r.value : "failed")).toEqual([0, 1, "failed", 3, 4, 5, 6]);
  });
  it("compares binding identity independently of JSON field order", () => {
    expect(sameBinding({ provider: "openai", method: "api_key", mode: "responsible_user" }, { mode: "responsible_user", method: "api_key", provider: "openai" })).toBe(true);
    expect(sameBinding(undefined, { mode: "responsible_user", method: "api_key", provider: "openai" })).toBe(false);
  });
});

describe("groupBulkProblems", () => {
  it("says a problem shared by every agent once, without names", () => {
    expect(groupBulkProblems([{ name: "Ada", message: "Choose a model." }, { name: "Lena", message: "Choose a model." }], 2))
      .toEqual([{ names: [], message: "Choose a model." }]);
  });
  it("lists the agents a problem applies to when it is not all of them", () => {
    expect(groupBulkProblems([{ name: "Ada", message: "A" }, { name: "Lena", message: "B" }, { name: "Marta", message: "A" }], 3))
      .toEqual([{ names: ["Ada", "Marta"], message: "A" }, { names: ["Lena"], message: "B" }]);
  });
});

describe("bulkModelCatalog", () => {
  it("keeps the models every restricted agent offers and labels raw ids", () => {
    const { models, labels } = bulkModelCatalog([
      { restricted: true, models: [{ id: "openai/astra-6.2", label: "openai/astra-6.2" }, { id: "a", label: "Curated" }] },
      { restricted: true, models: [{ id: "a", label: "Curated" }] },
      { restricted: false, models: [{ id: "b", label: "Elsewhere" }] },
    ]);
    expect(models).toEqual([{ id: "a", label: "Curated" }]);
    expect([...labels]).toEqual([["a", "Curated"]]);
    expect(bulkModelCatalog([{ restricted: false, models: [{ id: "openai/astra-6.2", label: "openai/astra-6.2" }] }]).labels.get("openai/astra-6.2")).toBe("OpenAI Astra 6.2");
  });

  it("reads each model a bounded number of times for a large catalog and many agents", () => {
    const agents = 20;
    const size = 500;
    const limit = agents * size * 6;
    let reads = 0;
    const rows = Array.from({ length: agents }, () => ({
      restricted: true,
      models: Array.from({ length: size }, (_, index) => ({
        get id() {
          if (++reads > limit) throw new Error("bulkModelCatalog rescans the model catalog");
          return `openrouter/openai/model-${index}`;
        },
        label: `Model ${index}`,
      })),
    }));
    const { models, labels } = bulkModelCatalog(rows);
    expect(models).toHaveLength(size);
    expect(labels.get("openrouter/openai/model-499")).toBe("Model 499");
  });
});
