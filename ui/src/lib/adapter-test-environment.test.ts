import { describe, expect, it } from "vitest";
import type { Environment } from "@paperclipai/shared";

import {
  ManagedSandboxUnavailableForTestError,
  resolveAdapterTestEnvironmentId,
  resolveLocalDefaultEnvironmentId,
  resolveManagedSandboxEnvironmentId,
} from "./adapter-test-environment";

function makeEnvironment(overrides: Partial<Environment>): Environment {
  return {
    id: "env-id",
    name: "Env",
    description: null,
    driver: "sandbox",
    status: "active",
    config: {},
    envVars: {},
    metadata: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

describe("resolveAdapterTestEnvironmentId", () => {
  it("prefers the agent's own environment", () => {
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "agent-env",
        instanceDefaultEnvironmentId: "instance-env",
        localDefaultEnvironmentId: "local-env",
      }),
    ).toBe("agent-env");
  });

  it("falls back to the instance default when the agent has none", () => {
    // The regression this pins: an agent relying on the instance default
    // (e.g. a managed sandbox with extra CLIs baked into its image) must be
    // tested inside that environment, not on the Paperclip host where the
    // CLI does not exist.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: "instance-env",
        localDefaultEnvironmentId: "local-env",
      }),
    ).toBe("instance-env");
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "",
        instanceDefaultEnvironmentId: "instance-env",
        localDefaultEnvironmentId: "local-env",
      }),
    ).toBe("instance-env");
  });

  it("falls back to the local default when neither an agent nor an instance default is set", () => {
    // The server resolves a run with no agent or instance default to the local
    // default environment. The Test must probe the same environment, not the
    // host, so a Test result matches a real run.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
      }),
    ).toBe("local-env");
  });

  it("returns null (host probe) when no tier is set", () => {
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: undefined,
        instanceDefaultEnvironmentId: undefined,
        localDefaultEnvironmentId: undefined,
      }),
    ).toBeNull();
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
      }),
    ).toBeNull();
  });

  it("redirects a local-default resolution to the managed sandbox under managed-sandbox-only", () => {
    // The real run redirects a local resolution to the managed sandbox, so the
    // Test must probe the managed sandbox, not the local default.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toBe("managed-env");
  });

  it("redirects a no-tier resolution to the managed sandbox under managed-sandbox-only", () => {
    // The policy hides the local tier, so the list holds no local row and the
    // resolution lands on no tier. The real run still resolves to local and
    // redirects to the managed sandbox, so the Test does the same.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toBe("managed-env");
  });

  it("fails closed when managed-sandbox-only is on but no managed sandbox exists", () => {
    // The real run fails closed, so the Test must not fall back to a local host
    // probe that reports a result for a target the run never uses.
    expect(() =>
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: null,
      }),
    ).toThrow(ManagedSandboxUnavailableForTestError);
  });

  it("leaves a non-local default untouched under managed-sandbox-only", () => {
    // The policy hides local; it does not forbid an ssh or a user sandbox that
    // an agent or instance default names, so the Test probes that environment.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: "ssh-env",
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toBe("ssh-env");
  });

  it("ignores the managed-sandbox redirect when the policy is off", () => {
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: false,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toBe("local-env");
  });

  it("redirects an agent default that names the hidden local row to the managed sandbox", () => {
    // The policy hides the local environment, so the client list holds no local
    // row and the local-default lookup is null. An agent default that still
    // names the hidden local row names no visible environment, so the resolver
    // treats it as a local resolution and redirects to the managed sandbox.
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "hidden-local-env",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["managed-env", "ssh-env"],
      }),
    ).toBe("managed-env");
  });

  it("fails closed when an agent default names the hidden local row and no managed sandbox exists", () => {
    expect(() =>
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "hidden-local-env",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: null,
        visibleEnvironmentIds: ["ssh-env"],
      }),
    ).toThrow(ManagedSandboxUnavailableForTestError);
  });

  it("leaves a visible non-local default untouched when a visibility list is supplied", () => {
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "ssh-env",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["ssh-env", "managed-env"],
      }),
    ).toBe("ssh-env");
  });

  it("skips managed-sandbox-only redirect and throw for adapters with needsNoManagedSandbox", () => {
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: null,
        visibleEnvironmentIds: [],
        needsNoManagedSandbox: true,
      }),
    ).toBeNull();

    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["managed-env"],
        needsNoManagedSandbox: true,
      }),
    ).toBe("local-env");

    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "hidden-local-env",
        instanceDefaultEnvironmentId: "managed-env",
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["managed-env"],
        needsNoManagedSandbox: true,
      }),
    ).toBe("hidden-local-env");
    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: "managed-env",
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["managed-env"],
        needsNoManagedSandbox: true,
      }),
    ).toBe("managed-env");
  });

  it("enforces managed-sandbox-only and preserves explicit local environments when needsNoManagedSandbox is false (e.g. external override)", () => {
    expect(() =>
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: null,
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: null,
        visibleEnvironmentIds: [],
        needsNoManagedSandbox: false,
      }),
    ).toThrow(ManagedSandboxUnavailableForTestError);

    expect(
      resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: "local-env",
        instanceDefaultEnvironmentId: "managed-env",
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: false,
        managedSandboxEnvironmentId: "managed-env",
        visibleEnvironmentIds: ["local-env", "managed-env"],
        needsNoManagedSandbox: false,
      }),
    ).toBe("local-env");
  });
});

describe("resolveManagedSandboxEnvironmentId", () => {
  it("finds the non-local platform-managed environment", () => {
    const environments = [
      makeEnvironment({
        id: "local-1",
        driver: "local",
        metadata: { managedByPaperclip: true, defaultForInstance: true },
      }),
      makeEnvironment({
        id: "sandbox-1",
        driver: "sandbox",
        metadata: { managedByPaperclip: true },
      }),
    ];
    // The local-default row also carries the managed stamp, so the resolver must
    // exclude the local driver and return the sandbox row.
    expect(resolveManagedSandboxEnvironmentId(environments)).toBe("sandbox-1");
  });

  it("returns null when no managed sandbox environment exists", () => {
    const environments = [
      makeEnvironment({ id: "sandbox-1", driver: "sandbox", metadata: null }),
      makeEnvironment({
        id: "local-1",
        driver: "local",
        metadata: { managedByPaperclip: true, defaultForInstance: true },
      }),
    ];
    expect(resolveManagedSandboxEnvironmentId(environments)).toBeNull();
    expect(resolveManagedSandboxEnvironmentId([])).toBeNull();
    expect(resolveManagedSandboxEnvironmentId(null)).toBeNull();
  });

  it("skips an archived managed sandbox", () => {
    // The server run-time resolver requires an active managed sandbox, so the
    // Test resolution must not select an archived one. An archived sandbox row
    // still carries the managed stamp, so the status guard is the only filter
    // that excludes it. A real run rejects an archived sandbox, so the Test must
    // reject it too.
    const environments = [
      makeEnvironment({
        id: "sandbox-archived",
        driver: "sandbox",
        status: "archived",
        metadata: { managedByPaperclip: true },
      }),
      makeEnvironment({
        id: "local-1",
        driver: "local",
        metadata: { managedByPaperclip: true, defaultForInstance: true },
      }),
    ];
    expect(resolveManagedSandboxEnvironmentId(environments)).toBeNull();
  });

  it("selects the active managed sandbox and skips an archived one", () => {
    // When both an archived and an active managed sandbox exist, the resolver
    // returns the active row, matching the server run-time resolver.
    const environments = [
      makeEnvironment({
        id: "sandbox-archived",
        driver: "sandbox",
        status: "archived",
        metadata: { managedByPaperclip: true },
      }),
      makeEnvironment({
        id: "sandbox-active",
        driver: "sandbox",
        status: "active",
        metadata: { managedByPaperclip: true },
      }),
    ];
    expect(resolveManagedSandboxEnvironmentId(environments)).toBe("sandbox-active");
  });
});

describe("managed plugin environments under managed-sandbox-only", () => {
  const local = makeEnvironment({
    id: "local-env",
    driver: "local",
    metadata: { managedByPaperclip: true, defaultForInstance: true },
  });
  const legacyPluginEnvironment = makeEnvironment({
    id: "plugin-legacy-env",
    name: "Paperclip Sandbox (Legacy)",
    driver: "plugin",
    config: { pluginKey: "example.legacy-plugin", driverKey: "tasks", driverConfig: {} },
    metadata: {
      managedByPaperclip: true,
      managedPluginEnvironment: "example.legacy-plugin:tasks",
    },
  });
  const pluginEnvironment = makeEnvironment({
    id: "plugin-env",
    name: "Paperclip Sandbox",
    driver: "plugin",
    config: { pluginKey: "example.remote-host-plugin", driverKey: "unikraft-tasks", driverConfig: {} },
    metadata: {
      managedByPaperclip: true,
      managedPluginEnvironment: "example.remote-host-plugin:unikraft-tasks",
    },
  });
  const unmarkedPluginEnvironment = makeEnvironment({
    id: "unmarked-plugin-env",
    name: "Custom Plugin",
    driver: "plugin",
    config: { pluginKey: "example.custom-plugin", driverKey: "tasks", driverConfig: {} },
    metadata: { managedByPaperclip: true },
  });
  const sandbox = makeEnvironment({
    id: "sandbox-env",
    name: "Paperclip Sandbox (Legacy)",
    metadata: { managedByPaperclip: true, managedSandboxProvider: "daytona" },
  });
  const environments = [local, sandbox, legacyPluginEnvironment, unmarkedPluginEnvironment, pluginEnvironment];
  const resolve = (agentDefaultEnvironmentId: string | null, instanceDefaultEnvironmentId: string | null) =>
    resolveAdapterTestEnvironmentId({
      agentDefaultEnvironmentId,
      instanceDefaultEnvironmentId,
      localDefaultEnvironmentId: resolveLocalDefaultEnvironmentId(environments),
      managedSandboxOnly: true,
      managedSandboxEnvironmentId: resolveManagedSandboxEnvironmentId(environments),
      visibleEnvironmentIds: [sandbox.id, legacyPluginEnvironment.id, unmarkedPluginEnvironment.id, pluginEnvironment.id],
    });

  it("prefers active non-legacy platform-managed plugin environments over legacy sandbox", () => {
    expect(resolveManagedSandboxEnvironmentId(environments)).toBe("plugin-env");
    expect(resolveManagedSandboxEnvironmentId([local, pluginEnvironment])).toBe("plugin-env");
    expect(resolveManagedSandboxEnvironmentId([local, sandbox, legacyPluginEnvironment])).toBe("plugin-legacy-env");
    expect(resolveManagedSandboxEnvironmentId([local, unmarkedPluginEnvironment])).toBeNull();
    expect(
      resolveManagedSandboxEnvironmentId([
        local,
        { ...pluginEnvironment, status: "archived" },
        sandbox,
      ]),
    ).toBe("sandbox-env");

    // When multiple active managed plugin environments exist, honor the server-projected
    // `managedInstanceDefault` and `managedDeclarationOrder` markers so UI probes target
    // the exact same environment that server dispatch selects.
    const computerDefault = makeEnvironment({
      id: "computer-default-env",
      name: "Paperclip Computer",
      driver: "plugin",
      config: { pluginKey: "example.remote-host-plugin", driverKey: "tasks", driverConfig: {} },
      metadata: {
        managedByPaperclip: true,
        managedPluginEnvironment: "example.remote-host-plugin:tasks",
        managedDeclarationOrder: 1,
        managedInstanceDefault: true,
      },
    });
    const declaredSandboxFirst = {
      ...pluginEnvironment,
      metadata: {
        ...pluginEnvironment.metadata,
        managedDeclarationOrder: 0,
      },
    };
    expect(
      resolveManagedSandboxEnvironmentId([declaredSandboxFirst, computerDefault, sandbox]),
    ).toBe("computer-default-env");

    // Without an instanceDefault marker, declared non-legacy order wins over declared legacy rows.
    const declaredLegacyFirst = {
      ...legacyPluginEnvironment,
      metadata: {
        ...legacyPluginEnvironment.metadata,
        managedDeclarationOrder: 0,
      },
    };
    const declaredNonLegacySecond = {
      ...pluginEnvironment,
      metadata: {
        ...pluginEnvironment.metadata,
        managedDeclarationOrder: 1,
      },
    };
    expect(
      resolveManagedSandboxEnvironmentId([declaredLegacyFirst, declaredNonLegacySecond]),
    ).toBe("plugin-env");
  });

  it("preserves explicit sandbox selection while redirecting unset defaults to the active managed plugin environment", () => {
    expect(resolve("sandbox-env", "plugin-env")).toBe("sandbox-env");
    // An instance whose default is unset or local redirects to the active managed plugin environment.
    expect(resolve(null, null)).toBe("plugin-env");
  });

  it("tests an agent on the plugin environment there", () => {
    expect(resolve("plugin-env", null)).toBe("plugin-env");
    expect(resolve(null, "plugin-env")).toBe("plugin-env");
  });
});

describe("resolveLocalDefaultEnvironmentId", () => {
  it("finds the local-driver instance-default environment", () => {
    const environments = [
      makeEnvironment({ id: "sandbox-1", driver: "sandbox" }),
      makeEnvironment({
        id: "local-1",
        driver: "local",
        metadata: { managedByPaperclip: true, defaultForInstance: true },
      }),
    ];
    expect(resolveLocalDefaultEnvironmentId(environments)).toBe("local-1");
  });

  it("ignores a local environment that is not the instance default", () => {
    const environments = [
      makeEnvironment({ id: "local-1", driver: "local", metadata: { defaultForInstance: false } }),
      makeEnvironment({ id: "local-2", driver: "local", metadata: null }),
    ];
    expect(resolveLocalDefaultEnvironmentId(environments)).toBeNull();
  });

  it("returns null for an empty or missing list", () => {
    expect(resolveLocalDefaultEnvironmentId([])).toBeNull();
    expect(resolveLocalDefaultEnvironmentId(null)).toBeNull();
    expect(resolveLocalDefaultEnvironmentId(undefined)).toBeNull();
  });
});
