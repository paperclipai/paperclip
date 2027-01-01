import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PluginEnvironmentConfig } from "@paperclipai/shared";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

const { mockGetByKey } = vi.hoisted(() => ({ mockGetByKey: vi.fn() }));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => ({ getByKey: mockGetByKey }),
}));

import {
  probePluginEnvironmentDriver,
  resolvePluginEnvironmentDriver,
} from "../services/plugin-environment-driver.js";

const config: PluginEnvironmentConfig = {
  pluginKey: "paperclip.fake-sandbox-provider",
  driverKey: "fake-plugin",
  driverConfig: { image: "fake" },
};

function readyPlugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "plugin-1",
    pluginKey: config.pluginKey,
    status: "ready",
    manifestJson: { environmentDrivers: [{ driverKey: "fake-plugin", kind: "sandbox_provider" }] },
    ...overrides,
  };
}

function workerManager(running: boolean) {
  return {
    isRunning: vi.fn(() => running),
    call: vi.fn(async () => ({ ok: true, summary: "Probe passed." })),
  } as unknown as PluginWorkerManager & { call: ReturnType<typeof vi.fn> };
}

const db = {} as Db;

describe("probePluginEnvironmentDriver", () => {
  beforeEach(() => {
    mockGetByKey.mockReset();
  });

  it.each([
    ["is not installed", null, true, `Plugin environment driver "paperclip.fake-sandbox-provider:fake-plugin" is not ready.`, null],
    ["is disabled", readyPlugin({ status: "disabled" }), true, `Plugin environment driver "paperclip.fake-sandbox-provider:fake-plugin" is not ready.`, "disabled"],
    ["no longer declares the driver", readyPlugin({ manifestJson: { environmentDrivers: [] } }), true, `Plugin "paperclip.fake-sandbox-provider" does not declare environment driver "fake-plugin".`, "ready"],
    ["has no running worker", readyPlugin(), false, `Plugin environment driver "paperclip.fake-sandbox-provider:fake-plugin" has no running worker.`, "ready"],
  ])("reports a failed probe instead of throwing when the plugin %s", async (_label, plugin, running, summary, pluginStatus) => {
    mockGetByKey.mockResolvedValue(plugin);
    const manager = workerManager(running);

    const result = await probePluginEnvironmentDriver({
      db,
      workerManager: manager,
      companyId: "company-1",
      environmentId: "environment-1",
      config,
    });

    expect(result).toEqual({
      ok: false,
      driver: "plugin",
      summary,
      details: {
        pluginKey: "paperclip.fake-sandbox-provider",
        driverKey: "fake-plugin",
        pluginStatus,
      },
    });
    expect(manager.call).not.toHaveBeenCalled();
  });

  it("probes through the plugin worker when the driver is ready", async () => {
    mockGetByKey.mockResolvedValue(readyPlugin());
    const manager = workerManager(true);

    const result = await probePluginEnvironmentDriver({
      db,
      workerManager: manager,
      companyId: "company-1",
      environmentId: "environment-1",
      config,
    });

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Probe passed.");
    expect(manager.call).toHaveBeenCalledWith("plugin-1", "environmentProbe", {
      driverKey: "fake-plugin",
      companyId: "company-1",
      environmentId: "environment-1",
      config: { image: "fake" },
    }, 120_000);
  });

  it("keeps lease operations failing closed when the plugin is not ready", async () => {
    mockGetByKey.mockResolvedValue(readyPlugin({ status: "error" }));

    await expect(resolvePluginEnvironmentDriver({ db, workerManager: workerManager(true), config })).rejects.toThrow(
      `Plugin environment driver "paperclip.fake-sandbox-provider:fake-plugin" is not ready.`,
    );
  });
});
