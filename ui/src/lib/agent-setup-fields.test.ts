// @vitest-environment node
import { describe, expect, it } from "vitest";
import { setupEfforts, setupSkipsPermissions } from "./agent-setup-fields";

describe("model-specific setup efforts", () => {
  it("offers current Claude efforts without offering them on Haiku", () => {
    expect(setupEfforts("claude_local", "claude-fable-5-1")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(setupEfforts("claude_local", "claude-sonnet-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(setupEfforts("claude_local", "claude-opus-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(setupEfforts("claude_local", "claude-haiku-4-5")).toEqual([]);
    expect(setupEfforts("claude_local", "claude-haiku-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("offers xhigh on Grok 4.7 and 4.6, with the lower limit on 4.5", () => {
    expect(setupEfforts("grok_local", "grok-4.7")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(setupEfforts("grok_local", "grok-4.6")).toContain("xhigh");
    expect(setupEfforts("grok_local", "grok-4.5")).toEqual(["low", "medium", "high"]);
  });

  it("caps Luna at max while exposing ultra on Sol", () => {
    expect(setupEfforts("codex_local", "gpt-6-luna")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(setupEfforts("codex_local", "gpt-6-sol")).toContain("ultra");
  });

  it("offers every Copilot effort regardless of the selected model", () => {
    const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    expect(setupEfforts("copilot_local", "")).toEqual(efforts);
    expect(setupEfforts("copilot_local", "claude-sonnet-4.5")).toEqual(efforts);
  });
});

describe("setup permission skipping", () => {
  it("skips permission prompts by default only for the unattended adapters", () => {
    for (const adapter of ["claude_local", "opencode_local", "copilot_local"]) {
      expect(setupSkipsPermissions(adapter, undefined)).toBe(true);
    }
    for (const adapter of ["codex_local", "gemini_local", "grok_local"]) {
      expect(setupSkipsPermissions(adapter, undefined)).toBe(false);
    }
  });

  it("keeps a Copilot choice that was saved before", () => {
    expect(setupSkipsPermissions("copilot_local", false)).toBe(false);
    expect(setupSkipsPermissions("copilot_local", true)).toBe(true);
  });

  it("ignores a saved Copilot value that is not a boolean", () => {
    expect(setupSkipsPermissions("copilot_local", "false")).toBe(true);
    expect(setupSkipsPermissions("copilot_local", null)).toBe(true);
  });
});
