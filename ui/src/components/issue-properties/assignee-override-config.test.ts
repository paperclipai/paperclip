import { describe, expect, it } from "vitest";
import { buildAssigneeOverrideWithConfig } from "./helpers";

describe("task properties assignee override edits", () => {
  const stored = { harnessType: "claude_local", useProjectWorkspace: false, adapterConfig: { model: "claude-opus-4-5", effort: "high" } };

  it("keeps the recorded harness when only other settings change", () => {
    expect(buildAssigneeOverrideWithConfig(stored, { ...stored.adapterConfig, chrome: true })).toEqual({
      harnessType: "claude_local", useProjectWorkspace: false, adapterConfig: { model: "claude-opus-4-5", effort: "high", chrome: true },
    });
  });

  it("clears the recorded harness when a new model is chosen", () => {
    expect(buildAssigneeOverrideWithConfig(stored, { ...stored.adapterConfig, model: "gpt-6.1-sol" })).toEqual({
      useProjectWorkspace: false, adapterConfig: { model: "gpt-6.1-sol", effort: "high" },
    });
    expect(buildAssigneeOverrideWithConfig(stored, { effort: "high" })).toEqual({
      useProjectWorkspace: false, adapterConfig: { effort: "high" },
    });
    expect(buildAssigneeOverrideWithConfig({ adapterConfig: { model: "x" } }, {})).toBeNull();
  });

  it("keeps the recorded harness when the effort dropdown changes under the stale model", () => {
    expect(buildAssigneeOverrideWithConfig(stored, { model: "claude-opus-4-5", effort: "low" })).toEqual({
      harnessType: "claude_local", useProjectWorkspace: false, adapterConfig: { model: "claude-opus-4-5", effort: "low" },
    });
    expect(buildAssigneeOverrideWithConfig(stored, { model: "claude-opus-4-5", effort: undefined })).toEqual({
      harnessType: "claude_local", useProjectWorkspace: false, adapterConfig: { model: "claude-opus-4-5" },
    });
  });
});
