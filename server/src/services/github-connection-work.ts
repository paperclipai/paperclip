import { logger } from "../middleware/logger.js";
import { registerScopedDeadlineWork } from "./scoped-deadline-work.js";
import type { Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { registerConnectionEventWake } from "./connection-event-wake.js";
import type { githubConnectionEventService } from "./github-connection-events.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import type { createGitHubGrantContinuity } from "./tool-access/github-grant-continuity.js";

type Coordinator = ReturnType<typeof createDeliveryWorkCoordinator>;

function isWebhookBrokerWorker(workerManager: PluginWorkerManager, pluginId: string): boolean {
  const worker = workerManager.getWorker?.(pluginId) as
    | { supportedMethods?: readonly string[] }
    | undefined;
  if (!worker) return false;
  if (!Array.isArray(worker.supportedMethods)) return true;
  return (
    worker.supportedMethods.includes("leaseBrokerEvents")
    || worker.supportedMethods.includes("runChannelBrokerOperation")
  );
}

export function registerGitHubConnectionEventWork(
  db: Db,
  coordinator: Coordinator,
  service: ReturnType<typeof githubConnectionEventService>,
  canRun: () => boolean,
  options?: { pluginWorkerManager?: PluginWorkerManager },
) {
  const stops: Array<() => void> = [];
  const cleanup = () => {
    for (const stop of stops.splice(0)) stop();
  };
  let pendingDeliveryWake = false;
  let pendingPlanRefresh = false;
  let pendingConfigRefresh = false;
  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.connectionEvents, {
    retryMs: 5_000, minimumSpacingMs: 5_000, notificationCoalesceMs: 1_000, canRun,
    onBlocked: () => service.declineEventWakeEnrollment(),
    onSettled: () => { pendingDeliveryWake = true; },
    onStop: cleanup,
    run: async () => {
      const forDelivery = pendingDeliveryWake;
      const forPlanRefresh = pendingPlanRefresh;
      const forConfigRefresh = pendingConfigRefresh;
      pendingDeliveryWake = false;
      pendingPlanRefresh = false;
      pendingConfigRefresh = false;
      try {
        return await service.pollOnce({
          ...(forDelivery ? { forDelivery: true } : {}),
          ...(forPlanRefresh ? { forPlanRefresh: true } : {}),
          ...(forConfigRefresh ? { forConfigRefresh: true } : {}),
        });
      } catch (err) {
        if (forDelivery) pendingDeliveryWake = true;
        if (forPlanRefresh) pendingPlanRefresh = true;
        if (forConfigRefresh) pendingConfigRefresh = true;
        throw err;
      }
    },
    next: async () => {
      if (pendingDeliveryWake || pendingPlanRefresh || pendingConfigRefresh) {
        return Date.now();
      }
      return service.nextPollAt();
    },
  });
  const wakeForDelivery = () => {
    pendingDeliveryWake = true;
    worker.wake();
  };
  const wakeForPlanRefresh = () => {
    pendingPlanRefresh = true;
    worker.wake();
  };
  const wakeForConfigRefresh = () => {
    pendingConfigRefresh = true;
    worker.wake();
  };
  stops.push(registerConnectionEventWake(db, wakeForDelivery, { canRun, join: (signal, joinOptions) => {
    const joined = service.joinEventWakeEnrollment(signal, joinOptions);
    worker.wake();
    return joined;
  } }));
  const workerManager =
    options?.pluginWorkerManager
    ?? service.pluginWorkerManager
    ?? getRegisteredPluginWorkerManager(db);
  if (typeof workerManager?.onWorkerReady === "function") {
    stops.push(workerManager.onWorkerReady((pluginId) => {
      if (isWebhookBrokerWorker(workerManager, pluginId)) {
        wakeForPlanRefresh();
      }
    }));
  }
  if (typeof workerManager?.onConfigApplied === "function") {
    stops.push(workerManager.onConfigApplied(() => {
      wakeForConfigRefresh();
    }));
  }
  return {
    ...worker,
    wake: wakeForDelivery,
    stop: async () => { cleanup(); await worker.stop(); },
  };
}
export function registerGitHubConnectionContinuityWork(db: Db, coordinator: Coordinator,
  service: Pick<ReturnType<typeof createGitHubGrantContinuity>, "sweepGitHubConnectionContinuity" | "nextGitHubConnectionContinuityAt" | "githubConnectionContinuitySchedule">,
  canRun: () => boolean) {
  const worker = registerScopedDeadlineWork(coordinator, {
    queue: DELIVERY_QUEUES.connectionContinuity,
    minimumPassIntervalMs: 5_000,
    decodeScope: hint => hint === "*" ? undefined : hint,
    matches: (entry, companyId?: string) => !companyId || entry.companyId === companyId,
    load: companyId => service.githubConnectionContinuitySchedule(companyId),
    check: async entry => {
      const result = await service.sweepGitHubConnectionContinuity(entry.companyId);
      if (result.failed) logger.warn(result, "GitHub credential continuity retained retry obligations");
      const dueAt = await service.nextGitHubConnectionContinuityAt(entry.companyId);
      return dueAt === null ? null : { ...entry, dueAt };
    },
  }, canRun);
  return worker;
}
