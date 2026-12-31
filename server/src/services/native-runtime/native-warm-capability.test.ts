import { describe, expect, it } from "vitest";
import {
  defaultsRemoteSandboxRunToWarm,
  defaultsToWarmFollowUp,
  requiresPerTurnNativeSession,
  requiresPerTurnOutsideTaskHost,
  requiresPerTurnOutsideTaskHostForConfig,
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
  it("keeps Google Antigravity to one turn at a time outside a plugin task host", () => {
    expect(requiresPerTurnNativeSession(antigravity)).toBe(false);
    expect(requiresPerTurnOutsideTaskHost(antigravity)).toBe(true);
    // Also when the runtime refuses the configuration.
    expect(requiresPerTurnOutsideTaskHostForConfig({ provider: "acpx", acpxAgent: "antigravity" })).toBe(true);
    expect(requiresPerTurnOutsideTaskHostForConfig({ provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" })).toBe(false);
    expect(supportsNativeWarmFiles(antigravity)).toBe(false);
    expect(supportsManagedNativeWarmSession(antigravity, { provider: "google", method: "subscription" })).toBe(false);
    expect(defaultsToWarmFollowUp(antigravity, "local")).toBe(false);
    expect(defaultsToWarmFollowUp(antigravity, "remote_sandbox")).toBe(false);
  });
  it.each(["cursor", "pi"] as const)("preserves %s managed per-turn admission", (acpxAgent) => {
    const profile = { ...copilot, acpxAgent };
    expect(supportsNativeWarmFiles(profile)).toBe(false);
    expect(supportsManagedNativeWarmSession(profile, { provider: "github", method: "api_key" })).toBe(false);
    expect(defaultsToWarmFollowUp(profile, "remote_sandbox")).toBe(false);
  });
  it.each([
    { name: "Claude", profile: { ...copilot, acpxAgent: "claude", model: "claude-sonnet-4-6" }, attribution: { provider: "anthropic", method: "subscription" }, remoteDefault: true },
    { name: "Grok", profile: { ...copilot, acpxAgent: "grok", model: "grok-4" }, attribution: { provider: "xai", method: "api_key" }, remoteDefault: false },
    { name: "OpenCode", profile: { provider: "opencode", backend: "opencode_server", model: "openai/gpt-5" }, attribution: { provider: "openrouter", method: "api_key" }, remoteDefault: true },
  ] as Array<{ name: string; profile: PaperclipRunnerProviderProfile; attribution: { provider: string; method: string }; remoteDefault: boolean }>)(
    "keeps $name with a managed account to one turn at a time until its warm session is proven", ({ profile, attribution, remoteDefault }) => {
      expect(supportsManagedNativeWarmSession(profile, attribution)).toBe(false);
      expect(defaultsRemoteSandboxRunToWarm({ profile, reusableLeaseSupported: true, managedAi: { attribution } })).toBe(false);
      // Without a managed account the measured default does not change.
      expect(defaultsRemoteSandboxRunToWarm({ profile, reusableLeaseSupported: true, managedAi: null })).toBe(remoteDefault);
    });
  it("admits a Claude API key and keeps a fresh Claude session warm by default", () => {
    const claude: PaperclipRunnerProviderProfile = { ...copilot, acpxAgent: "claude", model: "claude-sonnet-4-6" };
    expect(supportsManagedNativeWarmSession(claude, { provider: "anthropic", method: "api_key" })).toBe(true);
    expect(supportsManagedNativeWarmSession(claude, { provider: "openai", method: "api_key" })).toBe(false);
    expect(supportsManagedNativeWarmSession(claude, undefined)).toBe(false);
    expect(defaultsToWarmFollowUp(claude, "local")).toBe(true);
    expect(defaultsToWarmFollowUp(claude, "remote_sandbox")).toBe(true);
  });
  it("preserves Codex warm support", () => {
    const profile: PaperclipRunnerProviderProfile = { provider: "codex", backend: "codex_app_server", model: "gpt-5.6-sol" };
    expect(supportsNativeWarmFiles(profile)).toBe(true);
    expect(supportsManagedNativeWarmSession(profile, undefined)).toBe(true);
  });
});
