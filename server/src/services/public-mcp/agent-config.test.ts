import { describe, expect, it } from "vitest";
import { applyMcpReasoningEffort, mcpAgentModelConfig } from "./agent-config.js";

describe("MCP reasoning effort normalization", () => {
  it.each([
    ["codex_local", {}, "modelReasoningEffort"],
    ["paperclip_runner", { provider: "codex" }, "modelReasoningEffort"],
    ["claude_local", {}, "effort"],
  ] as const)("preserves existing %s effort translation", (adapterType, provider, field) => {
    const config = { ...provider, reasoningEffort: "low" };
    const normalized = applyMcpReasoningEffort(adapterType, config, config);
    expect(normalized[field]).toBe("low");
    expect(normalized.reasoningEffort).toBeUndefined();
    expect(config.reasoningEffort).toBe("low");
    expect(mcpAgentModelConfig(adapterType, normalized).reasoningEffort).toBe("low");
  });

  describe.each([
    ["grok_local", {}],
    ["paperclip_runner", { provider: "acpx", acpxAgent: "grok" }],
  ] as const)("%s Grok settings", (adapterType, provider) => {
    it.each(["low", "medium", "high", "xhigh"])("retains supported effort %s", reasoningEffort => {
      const config = { ...provider, model: "grok-4.7", reasoningEffort };
      expect(applyMcpReasoningEffort(adapterType, config, config)).toEqual(config);
      expect(mcpAgentModelConfig(adapterType, config)).toMatchObject({ reasoningEffort, supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] });
    });

    it("rejects invalid effort and a model change incompatible with saved effort", () => {
      const config = { ...provider, model: "grok-4.5", reasoningEffort: "xhigh" };
      expect(() => applyMcpReasoningEffort(adapterType, config, { model: "grok-4.5" })).toThrow("Reasoning effort is unsupported");
      expect(() => applyMcpReasoningEffort(adapterType, config, { reasoningEffort: "ultra" })).toThrow("Reasoning effort is unsupported");
      expect(applyMcpReasoningEffort(adapterType, config, {})).toBe(config);
    });
  });

  it.each(["pi", "claude", "unknown"])("does not treat ACPX %s as Grok", acpxAgent => {
    const config = { provider: "acpx", acpxAgent, reasoningEffort: "high" };
    expect(() => applyMcpReasoningEffort("paperclip_runner", config, config)).toThrow("Reasoning effort is unsupported");
  });
});
