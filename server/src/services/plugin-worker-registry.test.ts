import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { environmentRuntimeService } from "./environment-runtime.js";
import {
  getRegisteredPluginWorkerManager,
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";

function createFakeDbWithReadyPlugin(): Db {
  const readyPlugin = {
    id: "plugin-1",
    status: "ready",
    manifestJson: {
      capabilities: ["environment.drivers.register"],
      environmentDrivers: [{ driverKey: "computer", supportsTasks: true }],
    },
  };
  return {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve([readyPlugin]),
      }),
    }),
  } as unknown as Db;
}

function createFakeWorkerManager(supportedMethods: string[] = []): PluginWorkerManager {
  return {
    isRunning: vi.fn(() => true),
    getWorker: vi.fn(() => ({ supportedMethods })),
    call: vi.fn(async () => ({})),
  } as unknown as PluginWorkerManager;
}

const fakePluginLease = {
  companyId: "company-1",
  metadata: { driver: "plugin", pluginId: "plugin-1", driverKey: "computer" },
} as unknown as Parameters<ReturnType<typeof environmentRuntimeService>["supportsTasks"]>[0]["lease"];

describe("plugin-worker-registry", () => {
  it("keeps the plugin driver unregistered on a db without a registered worker manager", () => {
    const db = {} as Db;
    expect(getRegisteredPluginWorkerManager(db)).toBeUndefined();
    const runtime = environmentRuntimeService(db);
    expect(runtime.getDriver("plugin")).toBeNull();
  });

  it("registers the plugin environment driver and routes operations to the db-registered worker manager when omitted", async () => {
    const db = createFakeDbWithReadyPlugin();
    const workerManager = createFakeWorkerManager(["environmentTask"]);
    registerDbPluginWorkerManager(db, workerManager);

    const runtime = environmentRuntimeService(db);
    const pluginDriver = runtime.getDriver("plugin");
    expect(pluginDriver).not.toBeNull();
    expect(pluginDriver?.driver).toBe("plugin");
    await expect(runtime.supportsTasks({ lease: fakePluginLease })).resolves.toBe(true);
    expect(workerManager.getWorker).toHaveBeenCalledWith("plugin-1");
  });

  it("prefers an explicit pluginWorkerManager option over the db-registered worker manager", async () => {
    const db = createFakeDbWithReadyPlugin();
    const registered = createFakeWorkerManager([]);
    const explicit = createFakeWorkerManager(["environmentTask"]);
    registerDbPluginWorkerManager(db, registered);

    expect(getRegisteredPluginWorkerManager(db)).toBe(registered);
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: explicit });
    expect(runtime.getDriver("plugin")).not.toBeNull();
    await expect(runtime.supportsTasks({ lease: fakePluginLease })).resolves.toBe(true);
    expect(explicit.getWorker).toHaveBeenCalledWith("plugin-1");
    expect(registered.getWorker).not.toHaveBeenCalled();

    unregisterDbPluginWorkerManager(db);
    expect(getRegisteredPluginWorkerManager(db)).toBeUndefined();
  });
});
