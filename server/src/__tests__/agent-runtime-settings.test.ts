import { describe, expect, it } from "vitest";
import { agentRuntimeSettingsPatchSchema, type AgentRuntimeSettingsPatch } from "@paperclipai/shared";
import {
  clearUnsupportedThinkingEffortsOnModelChange,
  prepareRuntimeSettingsPatch,
} from "../services/agent-runtime-settings.js";

const connection = { provider: "openai", method: "api_key", mode: "responsible_user" } as const;
const existing = { adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "old", cwd: "/workspace", env: { PRESERVE: "value" } }, runtimeConfig: { heartbeat: { intervalSec: 900 }, aiConnection: connection }, status: "paused" };
const settings: AgentRuntimeSettingsPatch = { harness: "codex_local", model: "new", expected: { model: "old", aiConnection: connection } };

describe("roster runtime settings patches", () => {
  it("changes only the requested fields and retains unrelated runtime settings", () => {
    expect(prepareRuntimeSettingsPatch(existing, { runtimeSettings: settings })).toEqual({ adapterConfig: { model: "new" } });
    const next = { ...connection, method: "subscription" } as const;
    expect(prepareRuntimeSettingsPatch(existing, { runtimeSettings: { ...settings, model: undefined, aiConnection: next } })).toEqual({ runtimeConfig: { heartbeat: { intervalSec: 900 }, aiConnection: next } });
    expect(existing.adapterConfig.model).toBe("old");
  });
  it("rejects stale previews, harness switches, and mixed broad patches", () => {
    expect(() => prepareRuntimeSettingsPatch(existing, { runtimeSettings: { ...settings, harness: "claude_local" } })).toThrow("harness changed");
    expect(() => prepareRuntimeSettingsPatch(existing, { runtimeSettings: { ...settings, expected: { ...settings.expected, model: "stale" } } })).toThrow("connection or model changed");
    expect(() => prepareRuntimeSettingsPatch(existing, { runtimeSettings: settings, name: "Unexpected rename" })).toThrow("cannot be combined");
    expect(() => prepareRuntimeSettingsPatch({ ...existing, status: "terminated" }, { runtimeSettings: settings })).toThrow("cannot be updated");
  });
  it("requires an explicit edit and rejects extra fields inside the intent", () => {
    expect(agentRuntimeSettingsPatchSchema.safeParse({ harness: "codex_local", expected: settings.expected }).success).toBe(false);
    expect(agentRuntimeSettingsPatchSchema.safeParse({ ...settings, model: " " }).success).toBe(false);
    expect(agentRuntimeSettingsPatchSchema.safeParse({ ...settings, status: "idle" }).success).toBe(false);
  });
  it("clears unsupported thinking effort settings when upgrading models", () => {
    // gpt-5.5 supports "minimal", but gpt-6.2-sol does not.
    const upgraded = clearUnsupportedThinkingEffortsOnModelChange(
      "codex_local",
      { model: "gpt-5.5", modelReasoningEffort: "minimal", cwd: "/workspace" },
      { model: "gpt-6.2-sol", modelReasoningEffort: "minimal", cwd: "/workspace" },
    );
    expect(upgraded).toEqual({ model: "gpt-6.2-sol", cwd: "/workspace" });

    // Supported effort is preserved on upgrade.
    const preserved = clearUnsupportedThinkingEffortsOnModelChange(
      "codex_local",
      { model: "gpt-6.1-sol", modelReasoningEffort: "high", cwd: "/workspace" },
      { model: "gpt-6.2-sol", modelReasoningEffort: "high", cwd: "/workspace" },
    );
    expect(preserved).toEqual({ model: "gpt-6.2-sol", modelReasoningEffort: "high", cwd: "/workspace" });

    // Claude model with no reasoning efforts clears inherited effort.
    const claudeCleared = clearUnsupportedThinkingEffortsOnModelChange(
      "claude_local",
      { model: "claude-opus-5-6", effort: "max" },
      { model: "claude-haiku-4-5", effort: "max" },
    );
    expect(claudeCleared).toEqual({ model: "claude-haiku-4-5" });

    // Unchanged model does not touch existing effort.
    const unchanged = clearUnsupportedThinkingEffortsOnModelChange(
      "codex_local",
      { model: "gpt-6.2-sol", modelReasoningEffort: "minimal" },
      { model: "gpt-6.2-sol", modelReasoningEffort: "minimal" },
    );
    expect(unchanged).toEqual({ model: "gpt-6.2-sol", modelReasoningEffort: "minimal" });

    // Manually entered / custom models outside the built-in catalog preserve max/ultra efforts.
    const customMax = clearUnsupportedThinkingEffortsOnModelChange(
      "codex_local",
      { model: "gpt-6.1-sol", modelReasoningEffort: "max" },
      { model: "custom-future-codex-model", modelReasoningEffort: "max" },
    );
    expect(customMax).toEqual({ model: "custom-future-codex-model", modelReasoningEffort: "max" });

    const customUltra = clearUnsupportedThinkingEffortsOnModelChange(
      "codex_local",
      { model: "gpt-6.1-sol", modelReasoningEffort: "ultra" },
      { model: "custom-future-codex-model", modelReasoningEffort: "ultra" },
    );
    expect(customUltra).toEqual({ model: "custom-future-codex-model", modelReasoningEffort: "ultra" });
  });
});
