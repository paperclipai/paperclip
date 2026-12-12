import { describe, expect, it } from "vitest";
import { resolveDeclaredSandboxCapabilities } from "@paperclipai/shared";
import manifest from "../../../packages/plugins/sandbox-providers/sandboxplease/src/manifest.js";
import {
  buildSandboxCapabilityNarrowing,
  classifyEnvironmentCapabilities,
  ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT,
} from "../services/environment-runtime.js";
import { REUSABLE_LEASE_WORKER_METHODS } from "../services/plugin-environment-driver.js";

describe("SandboxPlease reusable leases", () => {
  it("resolves reusable leases from the manifest for a reuse lease and not for an ephemeral one", () => {
    const declared = resolveDeclaredSandboxCapabilities(manifest.environmentDrivers![0]!);
    const classify = (leasePolicy: "reuse_by_environment" | "ephemeral") =>
      classifyEnvironmentCapabilities({
        verifiedMethods: REUSABLE_LEASE_WORKER_METHODS,
        declared,
        supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.sandbox.supportedCapabilities,
        narrowing: buildSandboxCapabilityNarrowing({ leasePolicy }),
      }).reusableLeases;

    expect(declared.reusableLeases).toBe(true);
    expect(classify("reuse_by_environment")).toBe(true);
    expect(classify("ephemeral")).toBe(false);
  });
});
