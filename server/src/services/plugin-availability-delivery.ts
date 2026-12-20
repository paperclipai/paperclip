import { and, asc, eq, isNull, or } from "drizzle-orm";
import {
  pluginAvailabilityNotifications,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  type Db,
} from "@paperclipai/db";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import type { ManagedConfigEnv } from "./managed-config.js";
import { isManagedPluginEnabledForCompany } from "./managed-plugin-worker-env.js";
import {
  deliverAvailablePluginNotifications,
  type PluginAvailabilityOptions,
  type PluginAvailabilityTransaction,
  type PluginNotice,
} from "./plugin-availability-notifications.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const DEFAULT_NOTIFY_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_MS = 60_000;

class NotifierUnavailableError extends Error {
  constructor() {
    super("No eligible availability notifier plugin for company");
    this.name = "NotifierUnavailableError";
  }
}

function isOnlyNotifierUnavailableError(error: unknown): boolean {
  if (error instanceof NotifierUnavailableError) return true;
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.every((entry) => entry instanceof NotifierUnavailableError);
  }
  return false;
}

export type PluginAvailabilitySender = (
  notice: PluginNotice,
  signal: AbortSignal,
) => Promise<void>;

export interface PluginAvailabilityDeliveryOptions extends PluginAvailabilityOptions {
  /**
   * Optional fallback delivery sender used for companies where no active, ready,
   * company-enabled plugin declares `"plugin.availability.notify"` and supports
   * `notifyPluginAvailability`.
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
 * `"plugin.availability.notify"`, is enabled and authorized for `companyId`
 * (via a `pluginConfig` row, `PAPERCLIP_MANAGED_CONFIG` `plugins.enabledCompanies`,
 * or `PAPERCLIP_MANAGED_CONFIG` `plugins.autoInstall` without a narrower
 * `plugins.enabledCompanies` entry, and not disabled in `pluginCompanySettings`),
 * and has a running worker advertising `notifyPluginAvailability`.
 */
export async function findAvailabilityNotifierPlugin(
  db: Db | PluginAvailabilityTransaction,
  companyId: string,
  workerManager?: PluginWorkerManager,
  env: ManagedConfigEnv = process.env,
): Promise<AvailabilityNotifierPlugin | null> {
  if (!workerManager) return null;
  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
      configId: pluginConfig.id,
      companyEnabled: pluginCompanySettings.enabled,
    })
    .from(plugins)
    .leftJoin(
      pluginConfig,
      and(
        eq(pluginConfig.pluginId, plugins.id),
        eq(pluginConfig.companyId, companyId),
      ),
    )
    .leftJoin(
      pluginCompanySettings,
      and(
        eq(pluginCompanySettings.pluginId, plugins.id),
        eq(pluginCompanySettings.companyId, companyId),
      ),
    )
    .where(
      and(
        eq(plugins.status, "ready"),
        or(isNull(pluginCompanySettings.enabled), eq(pluginCompanySettings.enabled, true)),
      ),
    )
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  for (const plugin of readyPlugins) {
    if (plugin.companyEnabled === false) continue;
    const capabilities = plugin.manifestJson?.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes("plugin.availability.notify")) {
      continue;
    }
    const isConfiguredForCompany = plugin.configId !== null && plugin.configId !== undefined;
    const isManagedEnabledForCompany =
      !isConfiguredForCompany &&
      isManagedPluginEnabledForCompany(plugin.pluginKey, companyId, env);
    if (!isConfiguredForCompany && !isManagedEnabledForCompany) {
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
 * On each run, resolves per company whether an active, ready, company-enabled
 * plugin declares `"plugin.availability.notify"` and supports
 * `notifyPluginAvailability` (re-checking per-company enablement between
 * notices in a batch). When an eligible plugin is active for that company,
 * notices are delivered exclusively through that plugin (requiring
 * `{ accepted: true }`) and any fallback sender is skipped so notices are never
 * double-sent. When no such plugin is enabled for a company, falls back to
 * `fallbackSend` if configured.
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
  let unsubscribeConfigApplied: (() => void) | undefined;

  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginAvailability, {
    canRun,
    retryMs,
    next: async () => null,
    onStop: () => {
      unsubscribeWorkerReady?.();
      unsubscribeWorkerReady = undefined;
      unsubscribeConfigApplied?.();
      unsubscribeConfigApplied = undefined;
    },
    run: async (signal) => {
      const companies = await db
        .selectDistinct({ id: pluginAvailabilityNotifications.companyId })
        .from(pluginAvailabilityNotifications)
        .where(isNull(pluginAvailabilityNotifications.sentAt));
      if (!companies.length) return;

      let failed = false;
      for (const company of companies) {
        if (signal.aborted || !canRun()) break;
        let activeNotifier = await findAvailabilityNotifierPlugin(db, company.id, workerManager);
        if (!activeNotifier && !fallbackSend) {
          continue;
        }
        let needsRecheck = false;
        const send = async (
          notice: PluginNotice,
          tx?: PluginAvailabilityTransaction,
        ): Promise<void> => {
          if (signal.aborted) {
            throw new Error("Plugin availability delivery aborted");
          }
          if (needsRecheck && workerManager) {
            activeNotifier = await findAvailabilityNotifierPlugin(tx ?? db, company.id, workerManager);
            needsRecheck = false;
          }
          if (activeNotifier && workerManager) {
            const notifier = activeNotifier;
            needsRecheck = true;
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
            return;
          }
          if (!fallbackSend) {
            throw new NotifierUnavailableError();
          }
          needsRecheck = true;
          await fallbackSend(notice, signal);
        };
        try {
          await deliverAvailablePluginNotifications(db, company.id, send, {
            pluginWorkerManager: workerManager,
          });
        } catch (error) {
          if (!isOnlyNotifierUnavailableError(error)) {
            failed = true;
          }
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
  if (typeof workerManager?.onConfigApplied === "function") {
    unsubscribeConfigApplied = workerManager.onConfigApplied(() => {
      worker.wake();
    });
  }

  return worker;
}
