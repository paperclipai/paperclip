import { isTaskDrainHoldingEveryAgent, readTaskDrain, subscribeTaskDrainChanges, subscribeTaskDrainExpiry } from "./task-admission.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

export function registerScheduledWork(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  options: {
    retryMs: number;
    tickAgentTimers: (signal: AbortSignal) => Promise<unknown>;
    nextAgentTimerAt: () => Promise<number | null>;
    tickIssueMonitors: (signal: AbortSignal) => Promise<unknown>;
    nextIssueMonitorAt: () => Promise<number | null>;
    tickIssueTimers?: (signal: AbortSignal) => Promise<unknown>;
    nextIssueTimerAt?: () => Promise<number | null>;
    tickRoutines: (signal: AbortSignal) => Promise<unknown>;
    nextRoutineRunAt: () => Promise<number | null>;
    tickCoordinationDeadlines?: (signal: AbortSignal) => Promise<unknown>;
    nextCoordinationDeadlineAt?: () => Promise<number | null>;
    canRun: () => boolean;
  },
) {
  const routines = registerDeadlineWork(coordinator, DELIVERY_QUEUES.routineSchedules, {
    run: options.tickRoutines,
    next: options.nextRoutineRunAt,
    canRun: options.canRun,
    retryMs: options.retryMs,
  });
  const coordination =
    options.tickCoordinationDeadlines && options.nextCoordinationDeadlineAt
      ? registerDeadlineWork(coordinator, DELIVERY_QUEUES.coordinationDeadlines, {
          run: options.tickCoordinationDeadlines,
          next: options.nextCoordinationDeadlineAt,
          canRun: options.canRun,
          retryMs: options.retryMs,
        })
      : null;
  // Which agents a task drain exempts decides which timers and monitors are
  // due, so a drain change makes both workers work out their deadlines again.
  const drainSubscriptions: Array<() => void> = [];
  const stopDrainSubscriptions = () => { for (const stop of drainSubscriptions.splice(0)) stop(); };
  const monitors = registerDeadlineWork(coordinator, DELIVERY_QUEUES.issueMonitors, {
    run: options.tickIssueMonitors,
    next: options.nextIssueMonitorAt,
    canRun: () => options.canRun() && !isTaskDrainHoldingEveryAgent(new Date()),
    retryMs: options.retryMs,
    notificationCoalesceMs: options.retryMs,
    onStop: stopDrainSubscriptions,
  });
  const issueTimers =
    options.tickIssueTimers && options.nextIssueTimerAt
      ? registerDeadlineWork(coordinator, DELIVERY_QUEUES.issueTimers, {
          run: options.tickIssueTimers,
          next: options.nextIssueTimerAt,
          canRun: () => options.canRun() && readTaskDrain(new Date()) === null,
          retryMs: options.retryMs,
          notificationCoalesceMs: options.retryMs,
        })
      : null;
  const timers = registerDeadlineWork(coordinator, DELIVERY_QUEUES.agentTimers, {
    run: options.tickAgentTimers,
    next: options.nextAgentTimerAt,
    canRun: () => options.canRun() && !isTaskDrainHoldingEveryAgent(new Date()),
    retryMs: options.retryMs,
    notificationCoalesceMs: options.retryMs,
    minimumSpacingMs: options.retryMs,
    onStop: stopDrainSubscriptions,
  });
  const wakeOnDrainChange = () => {
    if (!options.canRun() || isTaskDrainHoldingEveryAgent(new Date())) return;
    monitors.wake();
    timers.wake();
  };
  drainSubscriptions.push(subscribeTaskDrainChanges(wakeOnDrainChange), subscribeTaskDrainExpiry(wakeOnDrainChange));
  return { routines, monitors, issueTimers, timers, coordination };
}
