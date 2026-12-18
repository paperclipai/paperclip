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
  it.each(["cursor", "pi", "claude", "grok"] as const)("preserves %s managed per-turn admission", (acpxAgent) => {
    const profile = { ...copilot, acpxAgent };
    expect(supportsNativeWarmFiles(profile)).toBe(false);
    expect(supportsManagedNativeWarmSession(profile, { provider: "github", method: "api_key" })).toBe(false);
  });
  it("preserves Codex warm support", () => {
    const profile: PaperclipRunnerProviderProfile = { provider: "codex", backend: "codex_app_server", model: "gpt-5.6-sol" };
    expect(supportsNativeWarmFiles(profile)).toBe(true);
    expect(supportsManagedNativeWarmSession(profile, undefined)).toBe(true);
  });
});
