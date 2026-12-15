import { describe, expect, it } from "vitest";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { supportsWarmSandboxExecutionContext } from "./native-session-executor.js";

describe("supportsWarmSandboxExecutionContext", () => {
  it("admits codex, acpx/claude, and acpx/antigravity for warm sandbox NativeExecutionContext adoption", () => {
    expect(supportsWarmSandboxExecutionContext({ kind: "codex", model: "gpt-5.6-sol" } as NativeExecutionInput["provider"])).toBe(true);
    expect(supportsWarmSandboxExecutionContext({ kind: "acpx", agent: "claude", model: "claude-sonnet-4-6" } as NativeExecutionInput["provider"])).toBe(true);
    expect(supportsWarmSandboxExecutionContext({ kind: "acpx", agent: "antigravity", model: "gemini-4-neon-medium" } as NativeExecutionInput["provider"])).toBe(true);
  });

  it.each([
    { kind: "opencode", model: "openai/gpt-5" },
    { kind: "acpx", agent: "grok", model: "grok-4" },
    { kind: "acpx", agent: "copilot", model: "gpt-5.6-luna" },
    { kind: "cursor_cloud", model: "claude-4.5-sonnet" },
  ] as const)("keeps %j outside the warm sandbox NativeExecutionContext set", (provider) => {
    expect(supportsWarmSandboxExecutionContext(provider as unknown as NativeExecutionInput["provider"])).toBe(false);
  });
});
