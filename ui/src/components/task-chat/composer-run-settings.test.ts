import { describe, expect, it } from "vitest";
import type { Agent } from "@paperclipai/shared";
import {
  composerCatalogProvider, composerDefaultModel, composerEfforts, composerFastAvailable, composerStaleOverridesHarness, mergeComposerRunSettings,
  readComposerRunSettings, supportsComposerModel,
} from "./composer-run-settings";

const agent = (adapterType: Agent["adapterType"], provider?: string) => ({
  adapterType, adapterConfig: provider ? { provider } : {},
}) as Agent;

describe("composer run settings", () => {
  it("drops provider identity and the recorded harness when the composer chooses new model settings", () => {
    const stored = { harnessType: "claude_local", useProjectWorkspace: true,
      adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-opus-4-5", effort: "high", chrome: true } };
    expect(mergeComposerRunSettings(stored, "codex_local", { model: "gpt-6-astra", effort: null, fast: false }))
      .toEqual({ useProjectWorkspace: true, adapterConfig: { chrome: true, model: "gpt-6-astra" } });
    expect(mergeComposerRunSettings(stored, "codex_local", { model: null, effort: null, fast: false }))
      .toEqual({ useProjectWorkspace: true, adapterConfig: { chrome: true } });
  });

  it("treats model settings saved for another harness as stale and replaces them on the next choice", () => {
    const saved = { harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "high", workspaceStrategy: { type: "git_worktree" } } };
    expect(composerStaleOverridesHarness(saved, agent("codex_local"))).toBe("claude_local");
    expect(composerStaleOverridesHarness(saved, agent("paperclip_runner", "codex"))).toBe("claude_local");
    expect(composerStaleOverridesHarness(saved, agent("claude_local"))).toBeNull();
    expect(composerStaleOverridesHarness(saved, { ...agent("paperclip_runner", "acpx"), adapterConfig: { provider: "acpx", acpxAgent: "claude" } })).toBeNull();
    expect(composerStaleOverridesHarness({ adapterConfig: saved.adapterConfig }, agent("codex_local"))).toBeNull();
    expect(composerStaleOverridesHarness({ harnessType: "claude_local", adapterConfig: { workspaceStrategy: { type: "git_worktree" } } }, agent("codex_local"))).toBeNull();
    expect(composerStaleOverridesHarness(saved, undefined)).toBeNull();
    expect(mergeComposerRunSettings(saved, "codex_local", { model: "gpt-6-astra", effort: "high", fast: false })).toEqual({
      adapterConfig: { workspaceStrategy: { type: "git_worktree" }, model: "gpt-6-astra", modelReasoningEffort: "high" },
    });
  });
  it("resolves known adapter defaults without guessing local CLI settings", () => {
    expect(composerDefaultModel(agent("claude_local"))).toBe("");
    expect(composerDefaultModel({ ...agent("claude_local"), adapterConfig: { model: "claude-opus-5" } })).toBe("claude-opus-5");
    expect(composerDefaultModel({ ...agent("claude_local"), adapterConfig: { env: { ANTHROPIC_MODEL: "claude-sonnet-5" } } })).toBe("claude-sonnet-5");
    expect(composerDefaultModel({ ...agent("claude_local"), adapterConfig: { env: { CLAUDE_CODE_USE_BEDROCK: "1" } } })).toBe("");
    expect(composerDefaultModel({ ...agent("claude_local"), adapterConfig: { env: { CLAUDE_CODE_USE_VERTEX: "1" } } })).toBe("");
    expect(composerDefaultModel({ ...agent("claude_local"), adapterConfig: { env: { ANTHROPIC_MODEL: { type: "secret_ref", secretId: "model-secret" } } } })).toBe("");
    expect(composerDefaultModel({ ...agent("codex_local"), adapterConfig: { model: " private-codex " } })).toBe("private-codex");
    expect(composerDefaultModel(agent("codex_local"))).toBe("");
    expect(composerDefaultModel(agent("paperclip_runner", "codex"))).toBe("gpt-6.1-sol");
    expect(composerDefaultModel(agent("grok_local"))).toBe("grok-build");
    expect(composerDefaultModel(undefined)).toBe("");
  });
  it("offers native Grok effort and keeps its default model", () => {
    const native = { ...agent("paperclip_runner", "acpx"), adapterConfig: { provider: "acpx", acpxAgent: "grok", reasoningEffort: "high" } };
    expect(composerDefaultModel(native)).toBe("grok-4.7");
    expect(composerEfforts(native, "grok-4.7", ["grok-4.7"])).toEqual(["low", "medium", "high", "xhigh"]);
    expect(readComposerRunSettings({ adapterConfig: native.adapterConfig }, native.adapterType)).toMatchObject({ effort: "high" });
  });
  it("preserves the explicit native Kimi model without inventing a default or effort control", () => {
    const native = { ...agent("paperclip_runner", "acpx"), adapterConfig: { provider: "acpx", acpxAgent: "kimi" } };
    expect(composerDefaultModel(native)).toBe("");
    const configured = { ...native, adapterConfig: { ...native.adapterConfig, model: "exact-kimi-model" } };
    expect(composerDefaultModel(configured)).toBe("exact-kimi-model");
    expect(composerEfforts(configured, "exact-kimi-model", ["exact-kimi-model"])).toEqual([]);
  });
  it.each(["antigravity", "copilot", "cursor", "pi"] as const)(
    "returns empty default model for explicit-model ACPX agent %s instead of Claude default",
    (acpxAgent) => {
      const native = { ...agent("paperclip_runner", "acpx"), adapterConfig: { provider: "acpx", acpxAgent } };
      expect(composerDefaultModel(native)).toBe("");
      const configured = { ...native, adapterConfig: { ...native.adapterConfig, model: "exact-model" } };
      expect(composerDefaultModel(configured)).toBe("exact-model");
    },
  );
  it("keeps Claude default model for ACPX Claude agents", () => {
    expect(composerDefaultModel({ ...agent("paperclip_runner", "acpx"), adapterConfig: { provider: "acpx", acpxAgent: "claude" } }))
      .toBe("claude-opus-5-5");
    expect(composerDefaultModel(agent("paperclip_runner", "acpx"))).toBe("claude-opus-5-5");
  });
  it("shows only effort levels known for the selected harness and model", () => {
    expect(composerEfforts(agent("codex_local"), "gpt-6-astra", [])).toContain("ultra");
    expect(composerEfforts(agent("paperclip_runner", "codex"), "gpt-6-astra", [])).toContain("ultra");
    expect(composerEfforts(agent("paperclip_runner", "opencode"), "gpt-6-astra", [])).toEqual([]);
    expect(composerEfforts(agent("codex_local"), "custom-private-model", [])).toEqual([]);
    expect(composerEfforts(agent("opencode_local"), "openrouter/x/y", ["openrouter/x/y"])).toEqual([]);
    expect(composerEfforts(agent("claude_local"), "claude-sonnet-5", ["claude-sonnet-5"])).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(composerEfforts(agent("claude_local"), "claude-haiku-4-5", ["claude-haiku-4-5"])).toEqual([]);
    expect(composerEfforts(agent("claude_local"), "claude-haiku-5-5", ["claude-haiku-5-5"])).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(composerEfforts(agent("grok_local"), "grok-4.7", ["grok-4.7"])).toEqual(["low", "medium", "high", "xhigh"]);
    expect(composerEfforts(agent("grok_local"), "grok-4.7", [])).toEqual([]);
    expect(composerEfforts(agent("grok_local"), "", ["grok-build"])).toEqual(["low", "medium", "high"]);
    expect(composerEfforts(agent("kimi_local"), "kimi-code/k3", ["kimi-code/k3"])).toEqual([]);
    expect(composerEfforts({ ...agent("kimi_local"), adapterConfig: { engine: "cli" } }, "kimi-code/k3", ["kimi-code/k3"])).toEqual(["low", "high", "max"]);
    expect(composerEfforts({ ...agent("kimi_local"), adapterConfig: { engine: " CLI " } }, "", ["kimi-code/kimi-for-coding"])).toEqual(["low", "high", "max"]);
    expect(composerEfforts(agent("kimi_local"), "kimi-code/kimi-for-coding-highspeed", ["kimi-code/kimi-for-coding-highspeed"])).toEqual([]);
    expect(composerFastAvailable(agent("codex_local"), "gpt-6-astra")).toBe(true);
    expect(composerFastAvailable(agent("codex_local"), "custom-private-model")).toBe(false);
    expect(supportsComposerModel(agent("process"))).toBe(false);
    expect(composerCatalogProvider({ ...agent("opencode_local"), adapterConfig: { model: "openrouter/qwen/qwen3-coder-next" } })).toBe("openrouter");
  });

  it("preserves unrelated task overrides while changing or resetting run settings", () => {
    const previous = { adapterConfig: { chrome: true, model: "old", effort: "low" }, useProjectWorkspace: true };
    expect(mergeComposerRunSettings(previous, "claude_local", { model: "claude-opus", effort: "high", fast: false }))
      .toEqual({ adapterConfig: { chrome: true, model: "claude-opus", effort: "high" }, useProjectWorkspace: true });
    const reset = mergeComposerRunSettings(previous, "claude_local", { model: null, effort: null, fast: false });
    expect(reset).toEqual({ adapterConfig: { chrome: true }, useProjectWorkspace: true });
    expect(readComposerRunSettings(reset, "claude_local")).toEqual({ model: null, effort: null, fast: false });
    expect(readComposerRunSettings({ adapterConfig: { reasoningEffort: "xhigh" } }, "codex_local").effort).toBe("xhigh");
    expect(mergeComposerRunSettings(previous, "codex_local", { model: "gpt-6-astra", effort: "ultra", fast: true }, true))
      .toEqual({ adapterConfig: { model: "gpt-6-astra", modelReasoningEffort: "ultra", fastMode: true } });
    const runner = mergeComposerRunSettings(null, "paperclip_runner", { model: "gpt-6-astra", effort: "ultra", fast: false });
    expect(runner).toEqual({ adapterConfig: { model: "gpt-6-astra", modelReasoningEffort: "ultra" } });
    expect(readComposerRunSettings(runner, "paperclip_runner").effort).toBe("ultra");
    const grok = mergeComposerRunSettings(null, "grok_local", { model: "grok-4.7", effort: "xhigh", fast: false });
    expect(grok).toEqual({ adapterConfig: { model: "grok-4.7", reasoningEffort: "xhigh" } });
    expect(readComposerRunSettings(grok, "grok_local").effort).toBe("xhigh");
  });
});
