import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_GENERATED_MODEL_CATALOG } from "./antigravity-models.generated.js";
import {
  resolveFrontierModel,
  selectSupportedReasoningEffort,
  taskModelOverrideSchema,
} from "./task-model-override.js";

describe("resolveFrontierModel", () => {
  it("escalates Claude sonnet to the highest Claude frontier family (fable > opus > sonnet)", () => {
    const catalog = [
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
      { id: "claude-fable-4-7", label: "Claude Fable 4.7" },
    ];
    expect(resolveFrontierModel("claude-sonnet-4-6", catalog)).toEqual({
      model: "claude-fable-4-7",
      label: "Claude Fable 4.7",
      familyKey: "claude:fable",
    });
  });

  it("escalates OpenAI sol/luna to gpt-*-astra", () => {
    const catalog = [
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ];
    expect(resolveFrontierModel("gpt-6.1-sol", catalog)).toEqual({
      model: "gpt-6-astra",
      label: "GPT-6 Astra",
      familyKey: "openai:gpt-astra",
    });
  });

  it("escalates Gemini Antigravity medium models to the highest Carbon thinking tier", () => {
    const catalog = [
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
      { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
      { id: "gemini-4-carbon-max", label: "Gemini 4 Carbon (Max)" },
    ];
    expect(resolveFrontierModel("gemini-4-neon-medium", catalog)).toEqual({
      model: "gemini-4-carbon-max",
      label: "Gemini 4 Carbon (Max)",
      familyKey: "google:gemini-carbon",
    });
  });

  it("ranks Antigravity extra_high (-xhigh) above high using the shipped catalog", () => {
    const neonModels = ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.models.filter((entry) =>
      entry.id.startsWith("gemini-4-neon-"),
    );
    expect(resolveFrontierModel("gemini-4-neon-low", neonModels)).toEqual({
      model: "gemini-4-neon-xhigh",
      label: "Gemini 4 Neon (XHigh)",
      familyKey: "google:gemini-neon",
    });
    expect(
      resolveFrontierModel("gemini-4-neon-medium", ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.models),
    ).toEqual({
      model: "gemini-4-carbon-high",
      label: "Gemini 4 Carbon (High)",
      familyKey: "google:gemini-carbon",
    });
  });

  it("preserves OpenRouter route scope and provider family", () => {
    const catalog = [
      { id: "openrouter/anthropic/claude-sonnet-4-6" },
      { id: "openrouter/anthropic/claude-fable-4-7" },
      { id: "openrouter/openai/gpt-6-astra" },
      { id: "claude-fable-4-8" },
    ];
    expect(resolveFrontierModel("openrouter/anthropic/claude-sonnet-4-6", catalog)).toEqual({
      model: "openrouter/anthropic/claude-fable-4-7",
      label: "openrouter/anthropic/claude-fable-4-7",
      familyKey: "claude:fable",
    });
  });

  it("resolves from catalog even when currentModel is unset", () => {
    const catalog = [
      { id: "grok-4.6-fast" },
      { id: "grok-4.7" },
    ];
    expect(resolveFrontierModel(null, catalog)).toEqual({
      model: "grok-4.7",
      label: "grok-4.7",
      familyKey: "xai:grok",
    });
  });

  it("returns null for empty or unrecognized catalogs", () => {
    expect(resolveFrontierModel("custom-local-model", [])).toBeNull();
    expect(resolveFrontierModel("custom-local-model", [{ id: "my-private-gguf" }])).toBeNull();
  });
});

describe("selectSupportedReasoningEffort", () => {
  it("picks the highest supported effort when none is explicitly requested", () => {
    expect(selectSupportedReasoningEffort(["low", "medium", "high", "xhigh", "max"])).toBe("max");
    expect(selectSupportedReasoningEffort(["low", "medium", "high", "ultra"])).toBe("ultra");
  });

  it("clamps requested effort to the closest supported tier when unsupported", () => {
    expect(selectSupportedReasoningEffort(["low", "medium", "high"], "max")).toBe("high");
    expect(selectSupportedReasoningEffort(["low", "medium", "high", "xhigh"], "xhigh")).toBe("xhigh");
  });
});

describe("taskModelOverrideSchema", () => {
  it("accepts valid model, modelTier, and reasoningEffort overrides and rejects unknown keys", () => {
    expect(taskModelOverrideSchema.safeParse({ modelTier: "frontier" }).success).toBe(true);
    expect(taskModelOverrideSchema.safeParse({ model: "gpt-6-astra", reasoningEffort: "ultra" }).success).toBe(true);
    expect(taskModelOverrideSchema.safeParse({ modelTier: "frontier", homeMode: "shared" }).success).toBe(false);
  });
});
