import { resolvePaperclipRunnerPiThinkingLevel } from "./paperclip-runner-permissions.js";
import { describe, expect, it } from "vitest";

import {
  PAPERCLIP_RUNNER_DEFAULT_MODELS,
  PAPERCLIP_RUNNER_ACPX_PROFILES,
  PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS,
  PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS,
  PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV,
  paperclipRunnerTransitionConfig,
  isPaperclipRunnerProvider,
  resolveDefaultPaperclipRunnerIdleTimeoutMs,
  resolvePaperclipRunnerIdleTimeoutMs,
  resolvePaperclipRunnerModel,
  resolvePaperclipRunnerPermissionMode,
  resolvePaperclipRunnerCursorMode,
} from "./paperclip-runner-permissions.js";

describe("Paperclip Runner permission defaults", () => {
  it("exposes qualified Kimi Code and Google Antigravity with explicit runtime credentials", () => {
    expect(PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === "kimi"))
      .toMatchObject({ qualified: true, credentialEnvironment: ["KIMI_API_KEY"] });
    expect(PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === "antigravity"))
      .toMatchObject({ qualified: true, credentialEnvironment: ["GEMINI_API_KEY"] });
  });
  it("marks Pi and Copilot qualified with their provider credential bindings", () => {
    expect(PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === "pi"))
      .toMatchObject({ qualified: true, credentialEnvironment: expect.arrayContaining(["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) });
    expect(PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === "copilot"))
      .toMatchObject({ qualified: true, credentialEnvironment: ["COPILOT_GITHUB_TOKEN"] });
  });
  it("defaults Codex to the only qualified non-interactive mode", () => {
    expect(resolvePaperclipRunnerPermissionMode("codex", undefined)).toBe(
      "never",
    );
    expect(resolvePaperclipRunnerPermissionMode("codex", "on-request")).toBe("never");
    expect(resolvePaperclipRunnerPermissionMode("codex", "untrusted")).toBe("never");
  });

  it("defaults Claude and OpenCode to full auto", () => {
    expect(resolvePaperclipRunnerPermissionMode("opencode", undefined)).toBe(
      "allow",
    );
    expect(resolvePaperclipRunnerPermissionMode("acpx", undefined)).toBe(
      "approve-all",
    );
  });

  it.each(["approve-paperclip", "approve-reads", "deny-all", "approve-all"])("preserves explicit Claude %s settings", (mode) => {
    expect(resolvePaperclipRunnerPermissionMode("acpx", mode)).toBe(mode);
  });

  it.each([
    ["claude_local", "acpxPermissionMode", "approve-all"],
    ["codex_local", "codexPermissionMode", "never"],
    ["opencode_local", "opencodePermissionMode", "allow"],
    ["pi_local", "acpxPermissionMode", "approve-all"],
    ["grok_local", "acpxPermissionMode", "approve-all"],
  ])("uses full auto when converting %s to the new runner", (adapter, key, value) => {
    expect(paperclipRunnerTransitionConfig(adapter, undefined)).toMatchObject({ [key]: value });
  });

  it("keeps Pi models explicit during conversion", () => {
    expect(paperclipRunnerTransitionConfig("pi_local", undefined)).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: "" });
    expect(paperclipRunnerTransitionConfig("pi_local", "openrouter/provider/model")).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: "openrouter/provider/model" });
  });

  it("keeps Grok's harness and model when converting its adapter", () => {
    expect(paperclipRunnerTransitionConfig("grok_local", "grok-4.7"))
      .toMatchObject({ provider: "acpx", acpxAgent: "grok", model: "grok-4.7" });
  });

  it.each([undefined, "", "grok-build"])("resolves Grok's legacy default %s to the native model", model => {
    expect(paperclipRunnerTransitionConfig("grok_local", model)).toMatchObject({ model: "grok-4.7" });
  });

  it("recognizes only exact provider identifiers", () => {
    expect(isPaperclipRunnerProvider("cursor_cloud")).toBe(true);
    expect(isPaperclipRunnerProvider("codex")).toBe(true);
    expect(isPaperclipRunnerProvider("opencode")).toBe(true);
    expect(isPaperclipRunnerProvider("claude_managed")).toBe(true);
    expect(isPaperclipRunnerProvider("claude_duet")).toBe(true);
    expect(isPaperclipRunnerProvider("aws_agentcore")).toBe(true);
    expect(isPaperclipRunnerProvider("acpx")).toBe(true);
    expect(isPaperclipRunnerProvider("toString")).toBe(false);
    expect(isPaperclipRunnerProvider("__proto__")).toBe(false);
  });

  it("keeps managed provider permissions under the qualified profile", () => {
    expect(resolvePaperclipRunnerPermissionMode("claude_duet", "approve-all")).toBe("provider-managed");
    expect(resolvePaperclipRunnerPermissionMode("cursor_cloud", "never")).toBe("provider-managed");
    expect(resolvePaperclipRunnerPermissionMode("claude_managed", "never"))
      .toBe("provider-managed");
    expect(resolvePaperclipRunnerPermissionMode("aws_agentcore", "approve-all"))
      .toBe("provider-managed");
  });

  it("converts Cursor Cloud without substituting an implicit model or adding command permission controls", () => {
    expect(paperclipRunnerTransitionConfig("cursor_cloud", "custom-model")).toEqual({ provider: "cursor_cloud", model: "custom-model", lifecycleMode: "per_turn" });
    expect(paperclipRunnerTransitionConfig("cursor_cloud", undefined)).toEqual({ provider: "cursor_cloud", model: "", lifecycleMode: "per_turn" });
  });

  it("uses the Codex default for missing or blank models", () => {
    expect(resolvePaperclipRunnerModel("codex", undefined)).toBe(
      PAPERCLIP_RUNNER_DEFAULT_MODELS.codex,
    );
    expect(resolvePaperclipRunnerModel("codex", "   ")).toBe(
      PAPERCLIP_RUNNER_DEFAULT_MODELS.codex,
    );
  });

  it("preserves an explicit Codex model", () => {
    expect(resolvePaperclipRunnerModel("codex", "gpt-5.5")).toBe("gpt-5.5");
    expect(resolvePaperclipRunnerModel("codex", "  gpt-5.5  ")).toBe("gpt-5.5");
  });
});


describe("Cursor session mode admission", () => {
  it.each([undefined, "agent", "plan", "ask"])("retains mode %s with an explicit Cursor default", mode => {
    expect(resolvePaperclipRunnerCursorMode("acpx", "cursor", mode)).toBe(mode ?? "agent");
  });
  it.each([null, "", "auto", "PLAN", true, {}, ["plan"]])("rejects invalid mode %j", mode => {
    expect(() => resolvePaperclipRunnerCursorMode("acpx", "cursor", mode)).toThrow("Cursor session mode");
  });
  it.each([["codex", "cursor"], ["acpx", "copilot"], ["acpx", "pi"], ["acpx", "claude"]])("rejects mode on %s/%s", (provider, agent) => {
    expect(resolvePaperclipRunnerCursorMode(provider, agent, undefined)).toBeUndefined();
    expect(() => resolvePaperclipRunnerCursorMode(provider, agent, "plan")).toThrow("only for Cursor");
  });
});

describe("Pi thinking configuration", () => {
  it.each([undefined, "off", "low", "high", "max"] as const)("persists exact level %s with low as the fresh-config default", value => {
    expect(resolvePaperclipRunnerPiThinkingLevel("acpx", "pi", value)).toBe(value ?? "low");
  });
  it.each(["medium", "minimal", "xhigh", "", null, 1])("rejects unsupported alias %s", value => {
    expect(() => resolvePaperclipRunnerPiThinkingLevel("acpx", "pi", value)).toThrow();
  });
  it("rejects foreign provider settings", () => {
    expect(() => resolvePaperclipRunnerPiThinkingLevel("codex", "pi", "low")).toThrow(/only/);
    expect(() => resolvePaperclipRunnerPiThinkingLevel("acpx", "cursor", "low")).toThrow(/only/);
    expect(resolvePaperclipRunnerPiThinkingLevel("codex", undefined, undefined)).toBeUndefined();
  });
});

describe("Warm runner idle timeout default resolution", () => {
  it("reads PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MS, clamps to [30_000, 1_800_000], and falls back to 300_000 when invalid", () => {
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({})).toBe(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "600000" })).toBe(600_000);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: " 900000 " })).toBe(900_000);
    // Clamps low and high positive integer values to [30_000, 1_800_000].
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "1" })).toBe(30_000);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "29999" })).toBe(30_000);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "86400000" })).toBe(1_800_000);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: String(PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS + 1) })).toBe(1_800_000);
    // Invalid, non-integer, or zero values fall back to 300_000.
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "0" })).toBe(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "-100" })).toBe(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS);
    expect(resolveDefaultPaperclipRunnerIdleTimeoutMs({ [PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]: "600000ms" })).toBe(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS);
    expect(resolvePaperclipRunnerIdleTimeoutMs(undefined, 600_000)).toBe(600_000);
    expect(resolvePaperclipRunnerIdleTimeoutMs(120_000, 600_000)).toBe(120_000);
    expect(resolvePaperclipRunnerIdleTimeoutMs(undefined, -1)).toBe(PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS);
  });
});
