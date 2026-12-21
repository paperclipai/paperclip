import type { Db } from "@paperclipai/db";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const dbPluginWorkerManagers = new WeakMap<object, PluginWorkerManager>();
const wrappedTransactionDbs = new WeakSet<object>();

function bindTransactionWorkerManager(target: object): void {
  if (wrappedTransactionDbs.has(target)) return;
  const candidate = target as { transaction?: unknown };
  if (typeof candidate.transaction !== "function") return;
  const originalTransaction = candidate.transaction as (
    callback: (tx: unknown) => Promise<unknown>,
    ...rest: unknown[]
  ) => Promise<unknown>;
  try {
    candidate.transaction = function wrappedTransaction(
      this: unknown,
      callback: (tx: unknown) => Promise<unknown>,
      ...rest: unknown[]
    ) {
      return originalTransaction.call(
        this,
        (tx: unknown) => {
          const current = dbPluginWorkerManagers.get(target);
          if (current && tx && typeof tx === "object") {
            dbPluginWorkerManagers.set(tx, current);
            bindTransactionWorkerManager(tx);
          }
          return callback(tx);
        },
        ...rest,
      );
    };
    wrappedTransactionDbs.add(target);
  } catch {
    // Non-writable or frozen db handle; explicit workerManager options still apply.
  }
}

/**
 * Binds a process's PluginWorkerManager to a Db handle so call sites that
 * construct `heartbeatService(db)` or `environmentRuntimeService(db)` without
 * explicitly threading `pluginWorkerManager` still register the `"plugin"`
 * environment driver. Transaction handles spawned via `db.transaction(...)`
 * inherit the same registered worker manager automatically.
 */
export function registerDbPluginWorkerManager(
  db: Db,
  workerManager: PluginWorkerManager,
): void {
  dbPluginWorkerManagers.set(db as object, workerManager);
  bindTransactionWorkerManager(db as object);
}

export function getRegisteredPluginWorkerManager(
  db: Db,
): PluginWorkerManager | undefined {
  return dbPluginWorkerManagers.get(db as object);
}
