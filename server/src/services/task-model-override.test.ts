import { describe, expect, it, vi } from "vitest";
import {
  resolveTaskAssigneeAdapterOverrides,
  summarizeAgentModelRuntime,
} from "./task-model-override.js";

describe("summarizeAgentModelRuntime", () => {
  it("extracts non-sensitive harness, model, and effort without leaking env or credentials", () => {
    const summary = summarizeAgentModelRuntime({
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "codex",
        model: "gpt-6.1-sol",
        modelReasoningEffort: "medium",
        env: { OPENAI_API_KEY: "secret" },
        homeMode: "isolated",
      },
    });
    expect(summary).toEqual({
      harness: "codex_local",
      model: "gpt-6.1-sol",
      reasoningEffort: "medium",
    });
  });
});

describe("resolveTaskAssigneeAdapterOverrides", () => {
  it("resolves modelTier=frontier for a Codex runner agent to gpt-6-astra + highest supported effort", async () => {
    const listModels = vi.fn(async () => [
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ]);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex", model: "gpt-6.1-sol", modelReasoningEffort: "medium" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("codex_local");
    expect(resolved?.assigneeAdapterOverrides.adapterConfig?.model).toBe("gpt-6-astra");
    expect(resolved?.assigneeAdapterOverrides.adapterConfig?.modelReasoningEffort).toBeTruthy();
    expect(resolved?.applied.model).toBe("gpt-6-astra");
    expect(resolved?.applied.modelTier).toBe("frontier");
  });

  it("resolves modelTier=frontier for a Claude local agent using the `effort` config key", async () => {
    const listModels = vi.fn(async () => [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-fable-4-7", label: "Claude Fable 4.7" },
    ]);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "claude_local",
        adapterConfig: { model: "claude-sonnet-4-6", effort: "medium" },
      },
      { modelTier: "frontier" },
      { listModels },
    );
    expect(listModels).toHaveBeenCalledWith("claude_local");
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "claude-fable-4-7",
        effort: expect.any(String),
      },
    });
  });

  it("applies explicit model + reasoningEffort without calling model catalog discovery", async () => {
    const listModels = vi.fn(async () => []);
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "grok_local",
        adapterConfig: { model: "grok-4.6-fast" },
      },
      { model: "grok-4.7", reasoningEffort: "xhigh" },
      { listModels },
    );
    expect(listModels).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      assigneeAdapterOverrides: {
        adapterConfig: {
          model: "grok-4.7",
          reasoningEffort: "xhigh",
        },
      },
      applied: {
        model: "grok-4.7",
        modelTier: null,
        reasoningEffort: "xhigh",
      },
    });
  });

  it("encodes reasoningEffort into Antigravity Gemini model IDs", async () => {
    const resolved = await resolveTaskAssigneeAdapterOverrides(
      {
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-carbon-medium" },
      },
      { reasoningEffort: "high" },
    );
    expect(resolved?.assigneeAdapterOverrides).toEqual({
      adapterConfig: {
        model: "gemini-4-carbon-high",
      },
    });
  });

  it("returns null when no override or modelTier=default is requested", async () => {
    expect(await resolveTaskAssigneeAdapterOverrides(null, {})).toBeNull();
    expect(await resolveTaskAssigneeAdapterOverrides(null, { modelTier: "default" })).toBeNull();
  });
});
