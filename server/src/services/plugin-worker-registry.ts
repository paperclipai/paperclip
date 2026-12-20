import type { Db } from "@paperclipai/db";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const dbPluginWorkerManagers = new WeakMap<object, PluginWorkerManager>();

/**
 * Binds a process's PluginWorkerManager to a Db handle so call sites that
 * construct `heartbeatService(db)` or `environmentRuntimeService(db)` without
 * explicitly threading `pluginWorkerManager` still register the `"plugin"`
 * environment driver.
 */
export function registerDbPluginWorkerManager(
  db: Db,
  workerManager: PluginWorkerManager,
): void {
  dbPluginWorkerManagers.set(db as object, workerManager);
}

export function getRegisteredPluginWorkerManager(
  db: Db,
): PluginWorkerManager | undefined {
  return dbPluginWorkerManagers.get(db as object);
}
