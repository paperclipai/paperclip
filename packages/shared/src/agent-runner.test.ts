import { describe, expect, it } from "vitest";
import { agentHarnessType, agentRuntimeSettingsHarness, paperclipRunnerCreationLifecycle, paperclipRunnerProfileForHarness, reconcileTaskOverrideHarness, staleTaskOverrideHarness } from "./agent-runner.js";
import { issueAssigneeAdapterOverridesSchema } from "./validators/issue.js";

describe("Cursor Cloud harness identity", () => {
  it("retains its cloud identity across the explicit runner selection", () => {
    expect(paperclipRunnerProfileForHarness("cursor_cloud")).toEqual({ provider: "cursor_cloud" });
    expect(agentHarnessType("paperclip_runner", { provider: "cursor_cloud" })).toBe("cursor_cloud");
    expect(agentRuntimeSettingsHarness("paperclip_runner", { provider: "cursor_cloud" })).toBe("cursor_cloud");
    expect(agentHarnessType("cursor_cloud")).toBe("cursor_cloud");
  });
});

describe("paperclipRunnerCreationLifecycle", () => {
  it("stores no lifecycle for harnesses that follow the product default", () => {
    for (const harness of ["codex_local", "opencode_local", "claude_local"]) {
      expect(paperclipRunnerCreationLifecycle(paperclipRunnerProfileForHarness(harness)!)).toEqual({});
    }
  });

  it("keeps an explicit per_turn for other native harnesses", () => {
    for (const harness of ["pi_local", "grok_local", "cursor_cloud"]) {
      expect(paperclipRunnerCreationLifecycle(paperclipRunnerProfileForHarness(harness)!)).toEqual({ lifecycleMode: "per_turn" });
    }
  });
});

describe("task overrides saved for another harness", () => {
  const saved = { harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "high" } };

  it("reports the harness only when it differs and model settings are present", () => {
    expect(staleTaskOverrideHarness(saved, "codex_local")).toBe("claude_local");
    expect(staleTaskOverrideHarness(saved, "claude_local")).toBeNull();
    expect(staleTaskOverrideHarness({ adapterConfig: saved.adapterConfig }, "codex_local")).toBeNull();
    expect(staleTaskOverrideHarness({ harnessType: "claude_local", adapterConfig: { workspaceStrategy: { type: "git_worktree" } } }, "codex_local")).toBeNull();
    expect(staleTaskOverrideHarness({ harnessType: "claude_local", useProjectWorkspace: true }, "codex_local")).toBeNull();
    expect(staleTaskOverrideHarness(null, "codex_local")).toBeNull();
    expect(staleTaskOverrideHarness([saved], "codex_local")).toBeNull();
  });

  it("accepts the recorded harness when a client sends stored overrides back", () => {
    expect(issueAssigneeAdapterOverridesSchema.parse(saved)).toEqual(saved);
    expect(issueAssigneeAdapterOverridesSchema.safeParse({ ...saved, harnessType: "" }).success).toBe(false);
  });
});

describe("writing task overrides that carry a recorded harness", () => {
  const stored = { harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "high", chrome: true } };

  it("keeps the recorded harness while the model settings are unchanged", () => {
    const { harnessType: _dropped, ...withoutTag } = stored;
    expect(reconcileTaskOverrideHarness(stored, { ...withoutTag, adapterConfig: { model: "claude-opus-4-5", effort: "high" } }))
      .toEqual({ harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "high" } });
    expect(reconcileTaskOverrideHarness(stored, { ...stored, harnessType: "codex_local", useProjectWorkspace: true }))
      .toEqual({ ...stored, useProjectWorkspace: true });
  });

  it("clears the recorded harness only when the model, provider or ACPX agent changes", () => {
    expect(reconcileTaskOverrideHarness(stored, { ...stored, adapterConfig: { ...stored.adapterConfig, model: "gpt-6.1-sol" } }))
      .toEqual({ adapterConfig: { ...stored.adapterConfig, model: "gpt-6.1-sol" } });
    expect(reconcileTaskOverrideHarness(stored, { ...stored, adapterConfig: { effort: "high", chrome: true } }))
      .toEqual({ adapterConfig: { effort: "high", chrome: true } });
    expect(reconcileTaskOverrideHarness(stored, { ...stored, adapterConfig: { ...stored.adapterConfig, provider: "acpx" } }))
      .not.toHaveProperty("harnessType");
    expect(reconcileTaskOverrideHarness(stored, { ...stored, adapterConfig: { ...stored.adapterConfig, acpxAgent: "codex" } }))
      .not.toHaveProperty("harnessType");
  });

  it("keeps the recorded harness when only effort changes, so the stale model stays unused", () => {
    expect(reconcileTaskOverrideHarness(stored, { adapterConfig: { model: "claude-opus-4-5", effort: "low" } }))
      .toEqual({ harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", effort: "low" } });
    expect(reconcileTaskOverrideHarness(stored, { adapterConfig: { model: "claude-opus-4-5", chrome: true } }))
      .toEqual({ harnessType: "claude_local", adapterConfig: { model: "claude-opus-4-5", chrome: true } });
    expect(staleTaskOverrideHarness(reconcileTaskOverrideHarness(stored, { adapterConfig: { model: "claude-opus-4-5", effort: "low" } }), "codex_local"))
      .toBe("claude_local");
  });

  it("never accepts a harness from the writer when nothing was recorded", () => {
    expect(reconcileTaskOverrideHarness(null, stored)).toEqual({ adapterConfig: stored.adapterConfig });
    expect(reconcileTaskOverrideHarness({ adapterConfig: stored.adapterConfig }, stored)).toEqual({ adapterConfig: stored.adapterConfig });
    expect(reconcileTaskOverrideHarness(stored, null)).toBeNull();
  });
});
