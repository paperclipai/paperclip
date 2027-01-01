import { describe, expect, it } from "vitest";
import { assertHarnessTestPassed, defersAntigravityAdmission } from "../services/agent-harness-verification.js";

const ready = { code: "antigravity_remote_runtime_ready", level: "warn", message: "Runtime ready" } as const;
const probe = {
  adapterType: "paperclip_runner", status: "warn" as const, testedAt: new Date().toISOString(), checks: [ready],
};
const input = {
  adapterType: "paperclip_runner", ssh: true, googleSubscription: true,
  config: { provider: "acpx", acpxAgent: "antigravity", lifecycleMode: "per_turn" },
};

describe("SSH Antigravity deferred admission", () => {
  it("distinguishes runtime readiness from a successful account test", () => {
    expect(defersAntigravityAdmission(probe, input)).toBe(true);
    expect(defersAntigravityAdmission(probe, {
      ...input, config: { provider: "acpx", acpxAgent: "antigravity" },
    })).toBe(true);
    expect(() => assertHarnessTestPassed(probe)).toThrow();
  });

  it("keeps other targets, accounts and providers on the normal path", () => {
    for (const change of [
      { ssh: false }, { googleSubscription: false }, { adapterType: "claude_local" },
      { config: { ...input.config, acpxAgent: "claude" } },
      { config: { ...input.config, provider: "codex" } },
      { config: { ...input.config, lifecycleMode: "warm" } },
      { config: { ...input.config, homeMode: "preconfigured" } },
      { config: { ...input.config, lifecycleMode: "unknown" } },
    ]) expect(defersAntigravityAdmission(probe, { ...input, ...change })).toBe(false);
  });

  it("requires the exact single readiness warning", () => {
    const error = { ...ready, code: "google_hello_probe_auth_required", level: "error" as const };
    for (const checks of [
      [], [ready, error], [ready, ready], [{ ...ready, level: "error" as const }],
      [{ ...ready, code: "antigravity_remote_runtime_missing" }],
    ]) expect(defersAntigravityAdmission({ ...probe, checks }, input)).toBe(false);
    expect(defersAntigravityAdmission({ ...probe, status: "fail" }, input)).toBe(false);
    expect(defersAntigravityAdmission({ ...probe, adapterType: "claude_local" }, input)).toBe(false);
  });
});
