import { databaseWorkScopeKey, type Db } from "@paperclipai/db";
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
          const targetKey = databaseWorkScopeKey(target);
          const current = dbPluginWorkerManagers.get(targetKey);
          if (current && tx && typeof tx === "object") {
            const txKey = databaseWorkScopeKey(tx);
            if (txKey !== targetKey) {
              dbPluginWorkerManagers.set(txKey, current);
              if (txKey === tx) {
                bindTransactionWorkerManager(tx);
              }
            }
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
 * Binds a process's PluginWorkerManager to a Db handle (and its transaction
 * and child-pool handles via `databaseWorkScopeKey`, plus fallback transaction
 * wrapping for custom/test db handles without work-signal scopes) so call sites
 * that pass a transaction `tx` or construct `heartbeatService(db)` /
 * `environmentRuntimeService(db)` without explicitly threading
 * `pluginWorkerManager` still resolve the registered worker manager.
 */
export function registerDbPluginWorkerManager(
  db: Db,
  workerManager: PluginWorkerManager,
): void {
  const scopeKey = databaseWorkScopeKey(db as object);
  dbPluginWorkerManagers.set(scopeKey, workerManager);
  if (scopeKey === (db as object)) {
    bindTransactionWorkerManager(db as object);
  }
}

export function unregisterDbPluginWorkerManager(db: Db): void {
  dbPluginWorkerManagers.delete(databaseWorkScopeKey(db as object));
}

export function getRegisteredPluginWorkerManager(
  db: Db,
): PluginWorkerManager | undefined {
  return dbPluginWorkerManagers.get(databaseWorkScopeKey(db as object));
}
