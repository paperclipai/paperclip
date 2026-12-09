import { describe, expect, it } from "vitest";
import {
  adapterSupportsRemoteManagedEnvironments,
  preferredLoginEnvironmentId,
  pluginLoginChoices,
  environmentLoginRequiresAgent,
  environmentSupportsLoginPty,
  getEnvironmentCapabilities,
  isSandboxProviderSupportedForAdapter,
  supportedEnvironmentDriversForAdapter,
} from "./environment-support.js";

describe("isSandboxProviderSupportedForAdapter", () => {
  it("treats Paperclip Runner as a remote-managed adapter", () => {
    expect(adapterSupportsRemoteManagedEnvironments("paperclip_runner")).toBe(true);
    expect(supportedEnvironmentDriversForAdapter("paperclip_runner")).toEqual([
      "local",
      "ssh",
      "sandbox",
      "plugin",
    ]);
  });

  it("accepts additional sandbox providers for remote-managed adapters", () => {
    expect(
      isSandboxProviderSupportedForAdapter("codex_local", "fake-plugin", ["fake-plugin"]),
    ).toBe(true);
  });

  it("rejects providers for adapters without remote-managed environment support", () => {
    expect(
      isSandboxProviderSupportedForAdapter("openclaw", "fake-plugin", ["fake-plugin"]),
    ).toBe(false);
  });

  it("treats grok_local as a remote-managed local adapter", () => {
    expect(adapterSupportsRemoteManagedEnvironments("grok_local")).toBe(true);
    expect(supportedEnvironmentDriversForAdapter("grok_local")).toEqual(["local", "ssh", "sandbox"]);
    expect(
      isSandboxProviderSupportedForAdapter("grok_local", "fake-plugin", ["fake-plugin"]),
    ).toBe(true);
  });

  it("includes grok_local sandbox support in environment capabilities", () => {
    const capabilities = getEnvironmentCapabilities(["grok_local"], {
      sandboxProviders: {
        "fake-plugin": { displayName: "Fake Plugin" },
      },
    });

    expect(capabilities.adapters).toEqual([
      expect.objectContaining({
        adapterType: "grok_local",
        drivers: expect.objectContaining({ sandbox: "supported", ssh: "supported" }),
        sandboxProviders: expect.objectContaining({ "fake-plugin": "supported" }),
      }),
    ]);
  });

  it("treats kimi_local as a remote-managed local adapter", () => {
    expect(adapterSupportsRemoteManagedEnvironments("kimi_local")).toBe(true);
    expect(supportedEnvironmentDriversForAdapter("kimi_local")).toEqual(["local", "ssh", "sandbox"]);
    expect(
      isSandboxProviderSupportedForAdapter("kimi_local", "fake-plugin", ["fake-plugin"]),
    ).toBe(true);
  });

  it("includes kimi_local sandbox support in environment capabilities", () => {
    const capabilities = getEnvironmentCapabilities(["kimi_local"], {
      sandboxProviders: {
        "fake-plugin": { displayName: "Fake Plugin" },
      },
    });

    expect(capabilities.adapters).toEqual([
      expect.objectContaining({
        adapterType: "kimi_local",
        drivers: expect.objectContaining({ sandbox: "supported", ssh: "supported" }),
        sandboxProviders: expect.objectContaining({ "fake-plugin": "supported" }),
      }),
    ]);
  });

  it("treats agy_local as a remote-managed local adapter", () => {
    expect(adapterSupportsRemoteManagedEnvironments("agy_local")).toBe(true);
    expect(supportedEnvironmentDriversForAdapter("agy_local")).toEqual(["local", "ssh", "sandbox"]);
    expect(
      isSandboxProviderSupportedForAdapter("agy_local", "fake-plugin", ["fake-plugin"]),
    ).toBe(true);
  });

  it("includes agy_local sandbox support in environment capabilities", () => {
    const capabilities = getEnvironmentCapabilities(["agy_local"], {
      sandboxProviders: {
        "fake-plugin": { displayName: "Fake Plugin" },
      },
    });

    expect(capabilities.adapters).toEqual([
      expect.objectContaining({
        adapterType: "agy_local",
        drivers: expect.objectContaining({ sandbox: "supported", ssh: "supported" }),
        sandboxProviders: expect.objectContaining({ "fake-plugin": "supported" }),
      }),
    ]);
  });
});

describe("getEnvironmentCapabilities reusable leases default", () => {
  it("test_absent_reusable_leases_presents_as_false", () => {
    const capabilities = getEnvironmentCapabilities(["codex_local"], {
      sandboxProviders: {
        // The manifest does not declare supportsReusableLeases.
        "fake-plugin": { displayName: "Fake Plugin" },
      },
    });
    expect(capabilities.sandboxProviders["fake-plugin"].supportsReusableLeases).toBe(false);

    // A manifest that declares true still presents as true.
    const declared = getEnvironmentCapabilities(["codex_local"], {
      sandboxProviders: {
        "reuse-plugin": { displayName: "Reuse Plugin", supportsReusableLeases: true },
      },
    });
    expect(declared.sandboxProviders["reuse-plugin"].supportsReusableLeases).toBe(true);

    // The built-in fake provider presents as false.
    expect(capabilities.sandboxProviders.fake.supportsReusableLeases).toBe(false);
  });
});


describe("environment login PTY support", () => {
  it("offers a plugin sign-in only for the adapters its running driver hosts", async () => {
    const { environmentSupportsLoginPty } = await import("./environment-support.js");
    const computer = { driver: "plugin", config: { pluginKey: "fixture", driverKey: "computer" } };
    const capabilities = { ...getEnvironmentCapabilities(["codex_local"]),
      loginPtyDrivers: { "fixture:computer": { supportsLoginPty: true, loginAdapters: ["claude_local", "grok_local"] } } };
    expect(environmentSupportsLoginPty(computer, capabilities)).toBe(true);
    expect(environmentSupportsLoginPty({ driver: "plugin", config: { pluginKey: "other", driverKey: "computer" } }, capabilities)).toBe(false);
    expect(environmentSupportsLoginPty({ driver: "local", config: {} }, capabilities)).toBe(false);
    expect(environmentSupportsLoginPty(computer, capabilities, "grok_local")).toBe(true);
    expect(environmentSupportsLoginPty(computer, capabilities, "claude_local")).toBe(true);
    expect(environmentSupportsLoginPty(computer, capabilities, "codex_local")).toBe(false);
    const none = { ...capabilities, loginPtyDrivers: { "fixture:computer": { supportsLoginPty: true, loginAdapters: [] } } };
    expect(environmentSupportsLoginPty(computer, none)).toBe(false);
    expect(environmentSupportsLoginPty(computer, none, "claude_local")).toBe(false);
  });
});

it("offers the declared adapters for a plugin login that needs no agent", () => {
  const environment = { driver: "plugin", config: { pluginKey: "test", driverKey: "temporary" } };
  const capabilities = { ...getEnvironmentCapabilities(["codex_local"]), loginPtyDrivers: {
    "test:temporary": { supportsLoginPty: true, loginAdapters: ["codex_local"], supportsAgentlessLogin: true },
  } };
  expect(environmentLoginRequiresAgent(environment, capabilities)).toBe(false);
  expect(environmentLoginRequiresAgent(environment)).toBe(true);
  expect(environmentSupportsLoginPty(environment, capabilities, "codex_local")).toBe(true);
  expect(environmentSupportsLoginPty(environment, capabilities, "claude_local")).toBe(false);
});

it("chooses a login environment by plugin, adapter and driver order, preserving a same-driver choice", () => {
  const env = { id: "b", driver: "plugin", config: {}, pluginDriver: { pluginKey: "example", driverKey: "temporary" } };
  const target = (environmentId: string, driverKey: string) => ({ environmentId, driverKey, loginAdapters: ["codex_local"] });
  const targets = { example: [target("a", "temporary"), target("b", "temporary"), target("c", "computer")] };
  expect(preferredLoginEnvironmentId(env, "codex_local", targets)).toBe("b");
  expect(preferredLoginEnvironmentId({ ...env, id: "c" }, "codex_local", targets)).toBe("a");
  expect(preferredLoginEnvironmentId(env, "claude_local", targets)).toBeNull();
  expect(preferredLoginEnvironmentId(env, "codex_local", {})).toBe("b");
});

it("indexes the first usable driver for automatic or direct computer login in one catalog pass", () => {
  let adapterReads = 0;
  const targets = Array.from({ length: 2000 }, (_, i) => ({
    environmentId: String(i), driverKey: i < 1000 ? "computers" : "sandboxes",
    ...(i < 1000 ? { automaticComputerAvailable: false } : {}),
    get loginAdapters() { adapterReads++; return ["claude_local"]; },
  }));
  const automatic = pluginLoginChoices(targets, "claude_local");
  expect(automatic.size).toBe(1000);
  expect(automatic.has("1000")).toBe(true);
  expect(adapterReads).toBeLessThanOrEqual(targets.length);
  expect([...pluginLoginChoices(targets, "claude_local", { ownEnvironmentId: "47", allowAutomatic: false })]).toEqual(["47"]);
  expect(pluginLoginChoices(targets, "claude_local", { allowAutomatic: false })).toEqual(automatic);
});

it("offers a newly prepared draft computer even when the company capability snapshot predates its hire", () => {
  const draft = { id: "draft-env", driver: "plugin", config: { pluginKey: "example" } };
  const targets = { example: [{ environmentId: draft.id, driverKey: "computers", automaticComputerAvailable: false, loginAdapters: ["codex_local"] }] };
  expect(preferredLoginEnvironmentId(draft, "codex_local", targets)).toBeNull();
  expect(preferredLoginEnvironmentId(draft, "codex_local", targets, { ownEnvironmentId: draft.id })).toBe(draft.id);
});
