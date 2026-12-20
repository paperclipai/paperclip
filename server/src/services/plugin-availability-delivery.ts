import { asc, eq, isNull } from "drizzle-orm";
import { pluginAvailabilityNotifications, plugins, type Db } from "@paperclipai/db";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import {
  deliverAvailablePluginNotifications,
  type PluginAvailabilityOptions,
  type PluginNotice,
} from "./plugin-availability-notifications.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const DEFAULT_NOTIFY_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_MS = 60_000;

export type PluginAvailabilitySender = (
  notice: PluginNotice,
  signal: AbortSignal,
) => Promise<void>;

export interface PluginAvailabilityDeliveryOptions extends PluginAvailabilityOptions {
  /**
   * Optional fallback delivery sender used only when no active, ready plugin
   * declares `"plugin.availability.notify"` and supports `notifyPluginAvailability`.
   */
  fallbackSend?: PluginAvailabilitySender | null;
  /** RPC timeout for `notifyPluginAvailability` calls (defaults to 20s). */
  notifyTimeoutMs?: number;
  /** Retry backoff on delivery failure (defaults to 60s). */
  retryMs?: number;
}

export interface AvailabilityNotifierPlugin {
  id: string;
  pluginKey: string;
}

/**
 * Dynamically look up the first active, ready plugin that declares
 * `"plugin.availability.notify"` and has a running worker advertising
 * `notifyPluginAvailability`.
 */
export async function findAvailabilityNotifierPlugin(
  db: Db,
  workerManager?: PluginWorkerManager,
): Promise<AvailabilityNotifierPlugin | null> {
  if (!workerManager) return null;
  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  for (const plugin of readyPlugins) {
    const capabilities = plugin.manifestJson?.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes("plugin.availability.notify")) {
      continue;
    }
    if (!workerManager.isRunning(plugin.id)) continue;
    const handle = workerManager.getWorker(plugin.id);
    if (!handle?.supportedMethods.includes("notifyPluginAvailability")) continue;
    return { id: plugin.id, pluginKey: plugin.pluginKey };
  }
  return null;
}

/**
 * Register the generic plugin availability notification delivery worker on
 * `DELIVERY_QUEUES.pluginAvailability`.
 *
 * On each run, checks dynamically whether an active, ready plugin declares
 * `"plugin.availability.notify"` and supports `notifyPluginAvailability`. When
 * present, notices are delivered exclusively through that plugin (requiring
 * `{ accepted: true }`) and any fallback sender is skipped so notices are never
 * double-sent. When no such plugin is active, falls back to `fallbackSend` if
 * configured.
 */
export function registerPluginAvailabilityDelivery(
  db: Db,
  coordinator: Parameters<typeof registerDeadlineWork>[0],
  canRun: () => boolean,
  options?: PluginAvailabilityDeliveryOptions,
) {
  const workerManager = options?.pluginWorkerManager;
  const fallbackSend = options?.fallbackSend ?? null;
  if (!workerManager && !fallbackSend) return;

  const notifyTimeoutMs = options?.notifyTimeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS;
  const retryMs = options?.retryMs ?? DEFAULT_RETRY_MS;
  let unsubscribeWorkerReady: (() => void) | undefined;

  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginAvailability, {
    canRun,
    retryMs,
    next: async () => null,
    onStop: () => {
      unsubscribeWorkerReady?.();
      unsubscribeWorkerReady = undefined;
    },
    run: async (signal) => {
      const companies = await db
        .selectDistinct({ id: pluginAvailabilityNotifications.companyId })
        .from(pluginAvailabilityNotifications)
        .where(isNull(pluginAvailabilityNotifications.sentAt));
      if (!companies.length) return;

      const notifier = await findAvailabilityNotifierPlugin(db, workerManager);
      if (!notifier && !fallbackSend) {
        return;
      }

      let failed = false;
      for (const company of companies) {
        if (signal.aborted || !canRun()) break;
        const send: (notice: PluginNotice) => Promise<void> =
          notifier && workerManager
            ? async (notice) => {
                if (signal.aborted) {
                  throw new Error("Plugin availability delivery aborted");
                }
                const result = await workerManager.call(
                  notifier.id,
                  "notifyPluginAvailability",
                  { ...notice, companyId: company.id },
                  notifyTimeoutMs,
                );
                if (!result || result.accepted !== true) {
                  throw new Error(
                    `Plugin "${notifier.pluginKey}" did not accept availability notification`,
                  );
                }
              }
            : (notice) => fallbackSend!(notice, signal);
        try {
          await deliverAvailablePluginNotifications(db, company.id, send, {
            pluginWorkerManager: workerManager,
          });
        } catch {
          failed = true;
        }
      }
      if (failed) throw new Error("Plugin availability delivery failed");
    },
  });

  if (workerManager?.onWorkerReady) {
    unsubscribeWorkerReady = workerManager.onWorkerReady((pluginId) => {
      if (workerManager.getWorker(pluginId)?.supportedMethods.includes("notifyPluginAvailability")) {
        worker.wake();
      }
    });
  }

  return worker;
}
