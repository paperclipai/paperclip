import { describe, expect, it } from "vitest";
import { configuredExternalProvider, requireExternalPlacement } from "./external-agent-placement.js";

describe("external assignment placement", () => {
  it.each(["openai_dot", "grok_bot", "muse"] as const)("preserves an existing %s Runner placement", provider => {
    const agent = { adapterType: "paperclip_runner", adapterConfig: { provider } };
    expect(configuredExternalProvider(agent)).toBe(provider);
    expect(() => requireExternalPlacement(agent, provider)).not.toThrow();
  });

  it.each([
    ["gemini_local", "antigravity"],
    ["codex_local", "openai_dot"],
    ["claude_local", "claude"],
    ["grok_local", "grok_bot"],
  ])("keeps unsupported selection on %s unavailable without changing the adapter", (adapterType, provider) => {
    const agent = { adapterType, adapterConfig: { provider, model: "keep-model" } };
    const before = structuredClone(agent);
    expect(configuredExternalProvider(agent)).toBeNull();
    expect(() => requireExternalPlacement(agent, provider)).toThrowError(/interactive_client_unavailable/);
    expect(agent).toEqual(before);
  });

  it("does not use a configured provider as consent to switch an existing Runner", () => {
    expect(() => requireExternalPlacement({ adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } }, "grok_bot"))
      .toThrowError(/interactive_provider_mismatch/);
  });

  it.each([null, undefined, {}, [], { provider: "antigravity" }, { provider: "codex" }, { provider: {} }])(
    "does not select an unsupported or malformed Runner configuration: %j", adapterConfig => {
      expect(configuredExternalProvider({ adapterType: "paperclip_runner", adapterConfig })).toBeNull();
    },
  );
});
