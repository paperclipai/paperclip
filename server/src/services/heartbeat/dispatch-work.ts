import { subscribeTaskDrainChanges, subscribeTaskDrainExpiry } from "../task-admission.js";
import type { RunDispatchScope } from "../run-dispatch-notifications.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerDeadlineWork } from "../deadline-work.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { createQueuedRunRedriveSchedule, type QueuedRunRedrivePlan, type UndispatchedQueuedRun } from "../queued-run-dispatch-liveness.js";
import { nextAutomaticRunWakeAt, takeDueAutomaticRunWakes } from "../recovery/automatic-run-brake.js";

type Coordinator = ReturnType<typeof createDeliveryWorkCoordinator>;
type ScheduledRetryOwner = {
  promoteDueScheduledRetries(): Promise<unknown>;
  nextScheduledRetryAt(): Promise<number | null>;
  schedulingSuppressed(): Promise<boolean>;
};
type QueuedRunOwner = {
  resumeQueuedRunsAfterDrain(scope?: RunDispatchScope): Promise<unknown>;
  listUndispatchedQueuedRuns?(scope?: RunDispatchScope): Promise<UndispatchedQueuedRun[]>;
  schedulingSuppressed(): Promise<boolean>;
  automaticRetryWakes?: {
    due(): Promise<Array<{ companyId: string; agentId: string; wakeAt: number }>>;
    next(): Promise<number | null>;
    acknowledge(rows: Array<{ companyId: string; agentId: string; wakeAt: number }>): Promise<void>;
  };
};

export function registerRunDispatchWork(coordinator: Coordinator, owner: ScheduledRetryOwner & QueuedRunOwner, canRun: () => boolean) {
  const retries = registerScheduledRetryDispatchWork(coordinator, owner, canRun);
  const queue = registerQueuedRunDispatchWork(coordinator, owner, canRun);
  return {
    retries,
    ready: Promise.all([retries.ready, queue.ready]),
    wake() { retries.wake(); queue.wake(); },
    async stop() { await Promise.all([retries.stop(), queue.stop()]); },
  };
}

export function registerScheduledRetryDispatchWork(coordinator: Coordinator, owner: ScheduledRetryOwner, canRun: () => boolean) {
  let suppressed = false;
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.scheduledRetryDispatch, {
    retryMs: 30_000,
    continuationMs: 1_000,
    notificationCoalesceMs: 1_000,
    canRun,
    run: async signal => {
      suppressed = await owner.schedulingSuppressed();
      if (!signal.aborted && !suppressed && canRun()) await owner.promoteDueScheduledRetries();
    },
    next: () => suppressed ? Promise.resolve(null) : owner.nextScheduledRetryAt(),
  });
}

export function registerQueuedRunDispatchWork(coordinator: Coordinator, owner: QueuedRunOwner, canRun: () => boolean) {
  const scopes = new Set<string>(["*"]);
  const redrive = createQueuedRunRedriveSchedule();
  let dispatched: "all" | Set<string> = new Set();
  let unsubscribeRefresh: (() => void) | undefined;
  const queue = registerDeadlineWork(coordinator, DELIVERY_QUEUES.queuedRunDispatch, {
    retryMs: 30_000,
    notificationCoalesceMs: 1_000,
    canRun,
    onSettled: hints => { for (const hint of hints ?? ["*"]) scopes.add(hint); },
    onStop: () => { unsubscribeRefresh?.(); unsubscribeRefresh = undefined; },
    run: async signal => {
      const durableWakes = await owner.automaticRetryWakes?.due() ?? [];
      for (const row of durableWakes) scopes.add(JSON.stringify({ companyId: row.companyId }));
      const dueWakes = takeDueAutomaticRunWakes();
      if (dueWakes.all) scopes.add("*");
      for (const companyId of dueWakes.companyIds) scopes.add(JSON.stringify({ companyId }));
      const requested = scopes.has("*") ? ["*"] : [...scopes];
      if (requested[0] === "*") scopes.clear();
      else for (const hint of requested) scopes.delete(hint);
      for (let index = 0; index < requested.length; index++) {
        if (signal.aborted || !canRun()) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          return;
        }
        try {
          const scope = requested[index] === "*" ? undefined : JSON.parse(requested[index]) as RunDispatchScope;
          await owner.resumeQueuedRunsAfterDrain(scope);
          if (!scope) dispatched = "all";
          else if (dispatched !== "all") dispatched.add(scope.companyId);
        } catch (error) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          throw error;
        }
      }
      // Clear only the deadline consumed here; a denial can have written a new one.
      if (!signal.aborted && canRun()) await owner.automaticRetryWakes?.acknowledge(durableWakes);
    },
    next: async () => {
      const durableAt = await owner.automaticRetryWakes?.next() ?? null;
      if (!owner.listUndispatchedQueuedRuns) return durableAt;
      const list = owner.listUndispatchedQueuedRuns;
      const refreshed = dispatched;
      dispatched = new Set();
      const keep = () => {
        if (refreshed === "all" || dispatched === "all") dispatched = "all";
        else for (const companyId of refreshed) dispatched.add(companyId);
      };
      let plan: QueuedRunRedrivePlan;
      try {
        if (await owner.schedulingSuppressed()) { keep(); return null; }
        const runs = refreshed === "all" ? await list()
          : (await Promise.all([...refreshed].map(companyId => list({ companyId })))).flat();
        plan = redrive.refresh(refreshed, runs);
      } catch (error) {
        keep();
        throw error;
      }
      for (const companyId of plan.companyIds) scopes.add(JSON.stringify({ companyId }));
      const stockAt = nextAutomaticRunWakeAt();
      const wakeAt = stockAt === null ? durableAt : durableAt === null ? stockAt : Math.min(stockAt, durableAt);
      return plan.nextAt === null ? wakeAt : wakeAt === null ? plan.nextAt : Math.min(plan.nextAt, wakeAt);
    },
  });
  const refresh = () => {
    if (canRun() && !queue.reconciliationSnapshot().reconciled) queue.wake();
  };
  const unsubscribe = [subscribeTaskDrainChanges(refresh), subscribeTaskDrainExpiry(refresh)];
  unsubscribeRefresh = () => { for (const stop of unsubscribe) stop(); };
  return {
    ...queue,
    wake() { scopes.add("*"); queue.wake(); },
  };
}
