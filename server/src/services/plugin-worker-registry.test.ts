import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { environmentRuntimeService } from "./environment-runtime.js";
import {
  getRegisteredPluginWorkerManager,
  registerDbPluginWorkerManager,
} from "./plugin-worker-registry.js";

function createFakeWorkerManager(): PluginWorkerManager {
  return {
    isRunning: vi.fn(() => true),
    getWorker: vi.fn(() => ({ supportedMethods: [] })),
    call: vi.fn(async () => ({})),
  } as unknown as PluginWorkerManager;
}

describe("plugin-worker-registry", () => {
  it("keeps the plugin driver unregistered on a db without a registered worker manager", () => {
    const db = {} as Db;
    expect(getRegisteredPluginWorkerManager(db)).toBeUndefined();
    const runtime = environmentRuntimeService(db);
    expect(runtime.getDriver("plugin")).toBeNull();
  });

  it("registers the plugin environment driver when environmentRuntimeService(db) omits pluginWorkerManager after db registration", () => {
    const db = {} as Db;
    const workerManager = createFakeWorkerManager();
    registerDbPluginWorkerManager(db, workerManager);

    const runtime = environmentRuntimeService(db);
    const pluginDriver = runtime.getDriver("plugin");
    expect(pluginDriver).not.toBeNull();
    expect(pluginDriver?.driver).toBe("plugin");
  });

  it("prefers an explicit pluginWorkerManager option over the db-registered worker manager", () => {
    const db = {} as Db;
    const registered = createFakeWorkerManager();
    const explicit = createFakeWorkerManager();
    registerDbPluginWorkerManager(db, registered);

    expect(getRegisteredPluginWorkerManager(db)).toBe(registered);
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: explicit });
    expect(runtime.getDriver("plugin")).not.toBeNull();
  });
});
