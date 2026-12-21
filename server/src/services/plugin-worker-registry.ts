import { databaseWorkScopeKey, type Db } from "@paperclipai/db";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const dbPluginWorkerManagers = new WeakMap<object, PluginWorkerManager>();

/**
 * Binds a process's PluginWorkerManager to a Db handle (and its transaction
 * and child-pool handles via `databaseWorkScopeKey`) so call sites that pass a
 * transaction `tx` into `enqueueFastResponse(tx, ...)` or construct
 * `heartbeatService(db)` / `environmentRuntimeService(db)` without explicitly
 * threading `pluginWorkerManager` still resolve the registered worker manager.
 */
export function registerDbPluginWorkerManager(
  db: Db,
  workerManager: PluginWorkerManager,
): void {
  dbPluginWorkerManagers.set(databaseWorkScopeKey(db as object), workerManager);
}

export function unregisterDbPluginWorkerManager(db: Db): void {
  dbPluginWorkerManagers.delete(databaseWorkScopeKey(db as object));
}

export function getRegisteredPluginWorkerManager(
  db: Db,
): PluginWorkerManager | undefined {
  return dbPluginWorkerManagers.get(databaseWorkScopeKey(db as object));
}
