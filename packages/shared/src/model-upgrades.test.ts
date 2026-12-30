import { describe, expect, it } from "vitest";
import { classifyModelForUpgrade, resolveModelUpgrade, type ModelCatalogEntry } from "./model-upgrades.js";

const CLAUDE_MODELS: ModelCatalogEntry[] = [
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { id: "claude-mythos-5", label: "Claude Mythos 5" },
  { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-sonnet-5-5[1m]", label: "Claude Sonnet 5.5 (1M context)" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
];

const BEDROCK_CLAUDE_MODELS: ModelCatalogEntry[] = [
  { id: "global.anthropic.claude-fable-5-2", label: "Bedrock Fable 5.2" },
  { id: "global.anthropic.claude-opus-5-6", label: "Bedrock Opus 5.6" },
  { id: "global.anthropic.claude-sonnet-5-6", label: "Bedrock Sonnet 5.6" },
  { id: "us.anthropic.claude-opus-5-5", label: "Bedrock Opus 5.5" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v2:0", label: "Bedrock Sonnet 4.5" },
];

const CODEX_MODELS: ModelCatalogEntry[] = [
  { id: "gpt-6.3-astra", label: "gpt-6.3-astra" },
  { id: "gpt-6.2-sol", label: "gpt-6.2-sol" },
  { id: "gpt-6.2-astra", label: "gpt-6.2-astra" },
  { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
  { id: "gpt-6-astra", label: "gpt-6-astra" },
  { id: "gpt-6-sol", label: "gpt-6-sol" },
  { id: "gpt-6-luna", label: "gpt-6-luna" },
  { id: "gpt-5.6-sol", label: "gpt-5.6-sol" },
  { id: "gpt-5.6-terra", label: "gpt-5.6-terra" },
  { id: "gpt-5.6-luna", label: "gpt-5.6-luna" },
  { id: "gpt-5.5", label: "gpt-5.5" },
  { id: "gpt-5.4", label: "gpt-5.4" },
  { id: "gpt-5.4-mini", label: "gpt-5.4-mini" },
  { id: "codex-mini-latest", label: "Codex Mini" },
];

const GEMINI_MODELS: ModelCatalogEntry[] = [
  { id: "auto", label: "Auto" },
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" },
  { id: "gemini-3.1-pro-preview-customtools", label: "Gemini 3.1 Pro Preview (Custom Tools)" },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite" },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
];

const GROK_MODELS: ModelCatalogEntry[] = [
  { id: "grok-build", label: "grok-build" },
  { id: "grok-4.7", label: "Grok 4.7" },
  { id: "grok-4.6", label: "Grok 4.6" },
  { id: "grok-4.5", label: "Grok 4.5" },
];

describe("resolveModelUpgrade", () => {
  it("upgrades Claude models within the same family and never crosses families", () => {
    expect(resolveModelUpgrade("claude-opus-5-5", CLAUDE_MODELS)).toEqual({
      currentModel: "claude-opus-5-5",
      recommendedModel: "claude-opus-5-6",
      recommendedLabel: "Claude Opus 5.6",
      familyKey: "claude:opus",
      reason: "newer_version",
    });

    expect(resolveModelUpgrade("claude-sonnet-4-6", CLAUDE_MODELS)?.recommendedModel).toBe("claude-sonnet-5-6");
    expect(resolveModelUpgrade("claude-haiku-4-5", CLAUDE_MODELS)?.recommendedModel).toBe("claude-haiku-5-5");
    expect(resolveModelUpgrade("claude-fable-5-1", CLAUDE_MODELS)?.recommendedModel).toBe("claude-fable-5-2");

    // Already newest in its class — never pushes Opus -> Fable
    expect(resolveModelUpgrade("claude-opus-5-6", CLAUDE_MODELS)).toBeNull();
    expect(resolveModelUpgrade("claude-sonnet-5-6", CLAUDE_MODELS)).toBeNull();
    expect(resolveModelUpgrade("claude-fable-5-2", CLAUDE_MODELS)).toBeNull();
  });

  it("preserves [1m] context modifier and Bedrock route scope", () => {
    // Won't downgrade 1M context to standard context
    expect(resolveModelUpgrade("claude-sonnet-5-5[1m]", CLAUDE_MODELS)).toBeNull();

    // Upgrades Bedrock within Bedrock even across us.anthropic -> global.anthropic
    expect(resolveModelUpgrade("us.anthropic.claude-opus-5-5", BEDROCK_CLAUDE_MODELS)).toMatchObject({
      recommendedModel: "global.anthropic.claude-opus-5-6",
      recommendedLabel: "Bedrock Opus 5.6",
    });
    expect(resolveModelUpgrade("us.anthropic.claude-sonnet-4-5-20250929-v2:0", BEDROCK_CLAUDE_MODELS)).toMatchObject({
      recommendedModel: "global.anthropic.claude-sonnet-5-6",
    });
    // Never crosses Bedrock <-> Direct
    expect(resolveModelUpgrade("us.anthropic.claude-opus-5-5", CLAUDE_MODELS)).toBeNull();
  });

  it("upgrades Codex/OpenAI models within the same tier and bridges retired models to the latest in target class", () => {
    expect(resolveModelUpgrade("gpt-6.1-sol", CODEX_MODELS)).toEqual({
      currentModel: "gpt-6.1-sol",
      recommendedModel: "gpt-6.2-sol",
      recommendedLabel: "gpt-6.2-sol",
      familyKey: "openai:gpt-sol",
      reason: "newer_version",
    });
    expect(resolveModelUpgrade("gpt-5.6-sol", CODEX_MODELS)?.recommendedModel).toBe("gpt-6.2-sol");
    expect(resolveModelUpgrade("gpt-6.2-astra", CODEX_MODELS)?.recommendedModel).toBe("gpt-6.3-astra");
    expect(resolveModelUpgrade("gpt-5.6-luna", CODEX_MODELS)?.recommendedModel).toBe("gpt-6-luna");

    // Already newest Sol — does not suggest Astra
    expect(resolveModelUpgrade("gpt-6.2-sol", CODEX_MODELS)).toBeNull();
    expect(resolveModelUpgrade("gpt-6.3-astra", CODEX_MODELS)).toBeNull();

    // Retired bare GPT models bridge to latest Sol / Luna automatically
    expect(resolveModelUpgrade("gpt-5.5", CODEX_MODELS)).toMatchObject({
      recommendedModel: "gpt-6.2-sol",
      reason: "retired_replacement",
    });
    expect(resolveModelUpgrade("gpt-5.4", CODEX_MODELS)).toMatchObject({
      recommendedModel: "gpt-6.2-sol",
      reason: "retired_replacement",
    });
    expect(resolveModelUpgrade("gpt-5.4-mini", CODEX_MODELS)).toMatchObject({
      recommendedModel: "gpt-6-luna",
      reason: "retired_replacement",
    });

    // Future version added to catalog automatically wins without code changes
    const futureCodex = [{ id: "gpt-6.3-sol", label: "gpt-6.3-sol" }, ...CODEX_MODELS];
    expect(resolveModelUpgrade("gpt-6.2-sol", futureCodex)?.recommendedModel).toBe("gpt-6.3-sol");
    expect(resolveModelUpgrade("gpt-5.5", futureCodex)?.recommendedModel).toBe("gpt-6.3-sol");
  });

  it("upgrades Gemini and Grok models without pushing GA models to preview or touching floating aliases", () => {
    expect(resolveModelUpgrade("gemini-3.5-flash", GEMINI_MODELS)?.recommendedModel).toBe("gemini-3.8-flash");
    expect(resolveModelUpgrade("gemini-3.1-flash-lite", GEMINI_MODELS)?.recommendedModel).toBe("gemini-3.5-flash-lite");
    // Stable 2.5 Pro is not pushed onto 3.1 Pro Preview
    expect(resolveModelUpgrade("gemini-2.5-pro", GEMINI_MODELS)).toBeNull();
    // Floating aliases never prompt for upgrade
    expect(resolveModelUpgrade("auto", GEMINI_MODELS)).toBeNull();
    expect(resolveModelUpgrade("grok-build", GROK_MODELS)).toBeNull();
    expect(resolveModelUpgrade("codex-mini-latest", CODEX_MODELS)).toBeNull();

    expect(resolveModelUpgrade("grok-4.5", GROK_MODELS)?.recommendedModel).toBe("grok-4.7");
    expect(resolveModelUpgrade("grok-4.7", GROK_MODELS)).toBeNull();
  });

  it("preserves Antigravity thinking levels and route prefixes", () => {
    const antigravity: ModelCatalogEntry[] = [
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
      { id: "gemini-3.6-flash-high", label: "Gemini 3.6 Flash (High)" },
    ];
    expect(resolveModelUpgrade("gemini-3.6-flash-high", antigravity)).toMatchObject({
      recommendedModel: "gemini-3.8-flash-high",
      recommendedLabel: "Gemini 3.8 Flash (High)",
    });

    const openRouter: ModelCatalogEntry[] = [
      { id: "openrouter/anthropic/claude-opus-5-6", label: "Claude Opus 5.6" },
      { id: "openrouter/anthropic/claude-opus-5-5", label: "Claude Opus 5.5" },
    ];
    expect(resolveModelUpgrade("openrouter/anthropic/claude-opus-5-5", openRouter)?.recommendedModel)
      .toBe("openrouter/anthropic/claude-opus-5-6");
    expect(resolveModelUpgrade("openrouter/anthropic/claude-opus-5-5", CLAUDE_MODELS)).toBeNull();
  });

  it("respects restricted connection catalogs and exclusions", () => {
    const restrictedCodex: ModelCatalogEntry[] = [
      { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
      { id: "gpt-6-sol", label: "gpt-6-sol" },
    ];
    expect(resolveModelUpgrade("gpt-6.1-sol", restrictedCodex)).toBeNull();

    expect(
      resolveModelUpgrade("claude-opus-5-5", CLAUDE_MODELS, {
        exclusions: new Set(["claude-opus-5-6"]),
      }),
    ).toBeNull();
  });

  it("classifies legacy Claude 3.x naming cleanly", () => {
    expect(classifyModelForUpgrade("claude-3-7-sonnet-20250219")).toMatchObject({
      familyKey: "claude:sonnet",
      major: 3,
      minor: 7,
      pinned: true,
    });
  });

  it("normalizes supported Codex aliases like gpt-5.6 to gpt-5.6-sol", () => {
    expect(resolveModelUpgrade("gpt-5.6", CODEX_MODELS)).toMatchObject({
      recommendedModel: "gpt-6.2-sol",
      familyKey: "openai:gpt-sol",
      reason: "newer_version",
    });
  });

  it("respects Antigravity legacy account thinking levels so upgrades never downgrade effort", () => {
    const accountCatalog: ModelCatalogEntry[] = [
      { id: "gemini-3.5-flash-low", label: "Gemini 3.5 Flash (Medium)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
    ];
    // On account catalogs, legacy `gemini-3.5-flash-low` means medium, so it upgrades to medium (never low).
    expect(
      resolveModelUpgrade("gemini-3.5-flash-low", accountCatalog, { antigravityCatalog: "account" }),
    ).toMatchObject({
      recommendedModel: "gemini-3.8-flash-medium",
    });
    // On server/API-key catalogs, `gemini-3.5-flash-low` means low, so it upgrades to low.
    expect(
      resolveModelUpgrade("gemini-3.5-flash-low", accountCatalog, { antigravityCatalog: "server" }),
    ).toMatchObject({
      recommendedModel: "gemini-3.8-flash-low",
    });
  });
});
