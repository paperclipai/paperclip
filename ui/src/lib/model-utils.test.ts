import { describe, expect, it } from "vitest";
import { adapterCuratesModelOrder, isValidManualModelId } from "./model-utils";

describe("adapterCuratesModelOrder", () => {
  it("keeps the advertised order for built-in adapters with a hand-ordered list", () => {
    for (const adapterType of ["claude_local", "codex_local", "paperclip_runner", "gemini_local", "opencode_local"]) {
      expect(adapterCuratesModelOrder(adapterType)).toBe(true);
    }
  });

  it("leaves discovered and third-party lists to the alphabetical fallback", () => {
    // Cursor's list comes from `agent models`, whose order can change between refreshes.
    expect(adapterCuratesModelOrder("cursor")).toBe(false);
    // An externally installed adapter is not known to order its list deliberately.
    expect(adapterCuratesModelOrder("acme_plugin_adapter")).toBe(false);
  });
});

describe("isValidManualModelId", () => {
  const plain = { needsProvider: false, provider: null };
  const prefixed = { needsProvider: true, provider: null };
  const openRouter = { needsProvider: true, provider: "openrouter" };

  it.each(["Claude Sonnet 5.5", "Kimi K3"])("accepts a pasted model name with spaces (%s)", (modelId) => {
    expect(isValidManualModelId(modelId, plain)).toBe(true);
  });

  it("rejects an empty ID", () => {
    expect(isValidManualModelId("", plain)).toBe(false);
  });

  it("asks for provider/model on adapters that need a provider prefix", () => {
    expect(isValidManualModelId("Claude Sonnet 5.5", prefixed)).toBe(false);
    expect(isValidManualModelId("anthropic/Claude Sonnet 5.5", prefixed)).toBe(true);
    expect(isValidManualModelId("acme/x", prefixed)).toBe(true);
    expect(isValidManualModelId("acme/", prefixed)).toBe(false);
  });

  it("rejects spaces and a missing model in OpenRouter IDs", () => {
    expect(isValidManualModelId("openrouter/anthropic/Claude Sonnet 5.5", openRouter)).toBe(false);
    expect(isValidManualModelId("openrouter/anthropic/claude-sonnet-5.5", openRouter)).toBe(true);
    expect(isValidManualModelId("openrouter/acme/x", openRouter)).toBe(true);
    expect(isValidManualModelId("openrouter/acme/", openRouter)).toBe(false);
  });

  it("checks a pasted OpenRouter ID even when the agent's provider is not OpenRouter", () => {
    expect(isValidManualModelId("openrouter/anthropic/Claude Sonnet 5.5", prefixed)).toBe(false);
    expect(isValidManualModelId("openrouter/anthropic/claude-sonnet-5.5", prefixed)).toBe(true);
    expect(isValidManualModelId("anthropic/Claude Sonnet 5.5", prefixed)).toBe(true);
  });
});
