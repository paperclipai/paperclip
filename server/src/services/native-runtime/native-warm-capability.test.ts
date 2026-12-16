import { describe, expect, it } from "vitest";
import {
  defaultsRemoteSandboxRunToWarm,
  defaultsToWarmFollowUp,
  requiresPerTurnNativeSession,
  requiresPerTurnNativeSessionForConfig,
  supportsManagedNativeWarmSession,
  supportsNativeWarmFiles,
} from "./native-warm-capability.js";
import type { PaperclipRunnerProviderProfile } from "./provider-profile.js";

describe("native warm credential and file admission", () => {
  const copilot: PaperclipRunnerProviderProfile = {
    provider: "acpx", backend: "acpx_runtime", acpxAgent: "copilot", model: "gpt-5.6-luna",
  };
  const antigravity: PaperclipRunnerProviderProfile = {
    provider: "acpx", backend: "acpx_runtime", acpxAgent: "antigravity", model: "gemini-4-neon-medium",
  };
  it("admits the saved Copilot token with its session-owned home and file handoff", () => {
    expect(supportsNativeWarmFiles(copilot)).toBe(true);
    expect(supportsManagedNativeWarmSession(copilot, { provider: "github", method: "api_key" })).toBe(true);
  });
  it.each([undefined, { provider: "github", method: "subscription" }, { provider: "openai", method: "api_key" }])(
    "refuses a missing or mismatched Copilot credential: %j", (attribution) => {
      expect(supportsManagedNativeWarmSession(copilot, attribution)).toBe(false);
    },
  );
  it("admits Google Antigravity warm sessions for Google API-key and sign-in credentials", () => {
    expect(requiresPerTurnNativeSession(antigravity)).toBe(false);
    expect(requiresPerTurnNativeSessionForConfig({ provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-neon-medium" })).toBe(false);
    expect(supportsNativeWarmFiles(antigravity)).toBe(false);
    expect(supportsManagedNativeWarmSession(antigravity, { provider: "google", method: "api_key" })).toBe(true);
    expect(supportsManagedNativeWarmSession(antigravity, { provider: "google", method: "subscription" })).toBe(true);
    expect(supportsManagedNativeWarmSession(antigravity, undefined)).toBe(true);
    expect(defaultsToWarmFollowUp(antigravity, "local")).toBe(true);
    expect(defaultsToWarmFollowUp(antigravity, "remote_sandbox")).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: antigravity, reusableLeaseSupported: true, managedAi: { attribution: { provider: "google", method: "subscription" } },
    })).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: antigravity, reusableLeaseSupported: true, managedAi: {},
    })).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: antigravity, reusableLeaseSupported: false, managedAi: { attribution: { provider: "google", method: "api_key" } },
    })).toBe(false);
  });
  it.each([{ provider: "openai", method: "api_key" }, { provider: "github", method: "api_key" }, { provider: "google", method: "unknown" }])(
    "refuses a mismatched Antigravity managed credential: %j", (attribution) => {
      expect(supportsManagedNativeWarmSession(antigravity, attribution)).toBe(false);
    },
  );
  it.each(["cursor", "pi"] as const)("preserves %s managed per-turn admission", (acpxAgent) => {
    const profile = { ...copilot, acpxAgent };
    expect(supportsNativeWarmFiles(profile)).toBe(false);
    expect(supportsManagedNativeWarmSession(profile, { provider: "github", method: "api_key" })).toBe(false);
    expect(defaultsToWarmFollowUp(profile, "remote_sandbox")).toBe(false);
  });
  it("admits Claude, OpenCode, and Grok warm sessions for matching managed credentials", () => {
    const claude: PaperclipRunnerProviderProfile = {
      provider: "acpx", backend: "acpx_runtime", acpxAgent: "claude", model: "claude-sonnet-4-6",
    };
    const grok: PaperclipRunnerProviderProfile = {
      provider: "acpx", backend: "acpx_runtime", acpxAgent: "grok", model: "grok-4",
    };
    const opencode: PaperclipRunnerProviderProfile = {
      provider: "opencode", backend: "opencode_server", model: "openai/gpt-5",
    };

    expect(supportsManagedNativeWarmSession(claude, { provider: "anthropic", method: "api_key" })).toBe(true);
    expect(supportsManagedNativeWarmSession(claude, { provider: "anthropic", method: "subscription" })).toBe(true);
    expect(supportsManagedNativeWarmSession(claude, undefined)).toBe(true);
    expect(supportsManagedNativeWarmSession(claude, { provider: "openai", method: "api_key" })).toBe(false);
    expect(supportsManagedNativeWarmSession(claude, { provider: "github", method: "api_key" })).toBe(false);
    expect(defaultsToWarmFollowUp(claude, "local")).toBe(false);
    expect(defaultsToWarmFollowUp(claude, "remote_sandbox")).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: claude, reusableLeaseSupported: true, managedAi: { attribution: { provider: "anthropic", method: "subscription" } },
    })).toBe(true);

    expect(supportsManagedNativeWarmSession(grok, { provider: "xai", method: "api_key" })).toBe(true);
    expect(supportsManagedNativeWarmSession(grok, { provider: "xai", method: "subscription" })).toBe(true);
    expect(supportsManagedNativeWarmSession(grok, undefined)).toBe(true);
    expect(supportsManagedNativeWarmSession(grok, { provider: "openai", method: "api_key" })).toBe(false);
    expect(supportsManagedNativeWarmSession(grok, { provider: "github", method: "api_key" })).toBe(false);
    expect(defaultsToWarmFollowUp(grok, "local")).toBe(false);
    expect(defaultsToWarmFollowUp(grok, "remote_sandbox")).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: grok, reusableLeaseSupported: true, managedAi: { attribution: { provider: "xai", method: "api_key" } },
    })).toBe(true);

    expect(supportsManagedNativeWarmSession(opencode, { provider: "openrouter", method: "api_key" })).toBe(true);
    expect(supportsManagedNativeWarmSession(opencode, { provider: "openai", method: "subscription" })).toBe(true);
    expect(supportsManagedNativeWarmSession(opencode, undefined)).toBe(true);
    expect(supportsManagedNativeWarmSession(opencode, { provider: "openrouter", method: "unknown" })).toBe(false);
    expect(defaultsToWarmFollowUp(opencode, "local")).toBe(true);
    expect(defaultsToWarmFollowUp(opencode, "remote_sandbox")).toBe(true);
    expect(defaultsRemoteSandboxRunToWarm({
      profile: opencode, reusableLeaseSupported: true, managedAi: { attribution: { provider: "openrouter", method: "api_key" } },
    })).toBe(true);
  });
  it("preserves Codex warm support", () => {
    const profile: PaperclipRunnerProviderProfile = { provider: "codex", backend: "codex_app_server", model: "gpt-5.6-sol" };
    expect(supportsNativeWarmFiles(profile)).toBe(true);
    expect(supportsManagedNativeWarmSession(profile, undefined)).toBe(true);
  });
});
