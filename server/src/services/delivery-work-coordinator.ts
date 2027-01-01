import { subscribeDatabaseWork, databaseWorkPending, reconcileDatabaseWork } from "@paperclipai/db/work-signals";
import { withDatabaseOperation } from "@paperclipai/db";
import { createWorkScheduler } from "./work-scheduler.js";
import { type DeliveryQueue } from "./delivery-work-notifications.js";
import { beginIdleTrackedWork } from "./task-admission.js";

export const DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS = 4;

export function createDeliveryWorkCoordinator(input: {
  owner: object;
  canRun: () => boolean;
  // Idle drain may reconcile admitted writes without dispatching new work.
  // Warm standby can disable both operations.
  canReconcile?: () => boolean;
  // Caps concurrent sweeps across registered queues so standby exit or burst
  // wakeups cannot stampede the shared database pool and event loop.
  maxConcurrentRuns?: number;
  onError: (error: unknown, queue: DeliveryQueue) => void;
}) {
  const scheduler = createWorkScheduler();
  const workers = new Map<DeliveryQueue, { wake: () => void; reschedule: () => void; stop: () => Promise<void> }>();
  const maxConcurrentRuns = input.maxConcurrentRuns !== undefined
    && Number.isFinite(input.maxConcurrentRuns)
    && input.maxConcurrentRuns > 0
    ? Math.max(1, Math.floor(input.maxConcurrentRuns))
    : Number.POSITIVE_INFINITY;
  let activeRuns = 0;
  let nextWaitId = 0;
  const queuedStarts: Array<() => void> = [];
  let stopped = false;

  function drainQueuedStarts() {
    while (activeRuns < maxConcurrentRuns && queuedStarts.length > 0) {
      const next = queuedStarts.shift()!;
      next();
    }
  }

  return {
    // Only these registered tasks are represented; not yet the whole instance.
    nextWakeAt: scheduler.nextWakeAt,
    register(queue: DeliveryQueue, task: {
      retryMs: number;
      // Bound bursts by the first notification's deadline; later notifications
      // do not postpone the obligation indefinitely.
      coalesceMs?: number;
      run: (signal: AbortSignal, waitUntil?: (at: number, change: Promise<void>) => Promise<void>) => Promise<unknown>;
      hasPending: (runAllowed?: boolean) => Promise<boolean>;
      // Scoped hints belong to the outer transaction, including uncertainty recovery.
      onSettled?: (hints?: ReadonlySet<string>) => void;
      onStop?: () => void;
      /** SQL-free cancellation of joins that require dispatch admission. */
      onDispatchBlocked?: () => void;
      // Optional maintenance/retry deadline restored from durable state.
      nextRunAt?: () => number | null;
      // Opt in only when run has recorded per-item failure backoffs. Other
      // eligible items may already be due, unlike an unchanged failed deadline.
      nextRunAtOnError?: () => number | null;
      retryAtOnError?: () => number | null;
      // An empty queue's maintenance may wait until dispatch admission reopens.
      // Notifications and unresolved producer writes still reconcile in drain.
      pausePassiveMaintenance?: boolean;
      // Accounting and stop delivery finish already-admitted obligations;
      // they must continue during admission drain, never warm standby.
      runDuringDrain?: boolean;
      // Time-sensitive lease renewals and dedicated-connection control loops
      // must not wait behind slow background sweeps on the shared pool.
      bypassConcurrencyLimit?: boolean;
    }) {
      if (stopped) throw new Error("Delivery coordinator is stopped");
      if (workers.has(queue)) throw new Error(`Delivery worker already registered: ${queue}`);
      let dirty = false;
      let reschedulePending = false;
      let scheduledAt: number | null = null;
      let running: Promise<void> | null = null;
      let queuedForSlot = false;
      let pendingStart: Promise<void> | null = null;
      let resolvePendingStart: ((run: Promise<void> | null) => void) | null = null;
      let workerStopped = false;
      let controller: AbortController | null = null;
      let finishIntent: (() => void) | undefined;
      let pendingWork = true;
      function settlePendingStart(run: Promise<void> | null) {
        const settle = resolvePendingStart;
        if (!settle) return;
        resolvePendingStart = null;
        pendingStart = null;
        settle(run);
      }
      function schedule(delay: number, deadline?: number) {
        if (workerStopped) return;
        const at = deadline ?? Date.now() + delay;
        if (scheduledAt !== null && scheduledAt <= at) return;
        scheduler.schedule(queue, at, start);
        scheduledAt = at;
      }
      function dispatchBlocked() {
        try { task.onDispatchBlocked?.(); }
        catch (error) { try { input.onError(error, queue); } catch { /* diagnostics cannot break scheduling */ } }
      }
      function start() {
        if (workerStopped) { settlePendingStart(null); return; }
        if (running || queuedForSlot) return;
        scheduler.cancel(queue);
        scheduledAt = null;
        if (!input.canRun() && !(input.canReconcile?.() ?? false)) {
          settlePendingStart(null);
          dispatchBlocked();
          schedule(task.retryMs);
          return;
        }
        if (!input.canRun() && task.pausePassiveMaintenance && !pendingWork && !dirty &&
            !finishIntent && !databaseWorkPending(input.owner, queue)) {
          // A timer alone must not change the idle generation during a slow
          // backup. Retry without querying or admitting work; a notification
          // still preempts this deadline and retains its normal intent hold.
          settlePendingStart(null);
          dispatchBlocked();
          schedule(task.retryMs);
          return;
        }
        const usesSharedSlot = task.bypassConcurrencyLimit !== true;
        if (usesSharedSlot && activeRuns >= maxConcurrentRuns) {
          queuedForSlot = true;
          pendingStart ??= new Promise<void>((resolve) => {
            resolvePendingStart = (run) => {
              if (run) void run.finally(resolve);
              else resolve();
            };
          });
          queuedStarts.push(() => {
            queuedForSlot = false;
            start();
          });
          return;
        }
        dirty = false;
        reschedulePending = false;
        const finish = beginIdleTrackedWork(worker);
        const attempt = new AbortController();
        async function waitUntil(at: number, change: Promise<void>) {
          const { signal } = attempt;
          if (signal.aborted || workerStopped) return;
          const key = `${queue}:wait:${++nextWaitId}`;
          let wake!: () => void;
          const deadline = new Promise<void>(resolve => { wake = resolve; });
          scheduler.schedule(key, at, wake);
          signal.addEventListener("abort", wake, { once: true });
          try {
            await Promise.race([deadline, change]);
          } finally {
            scheduler.cancel(key);
            signal.removeEventListener("abort", wake);
          }
        }
        let runFailed = false;
        controller = attempt;
        if (usesSharedSlot) activeRuns += 1;
        running = withDatabaseOperation(`delivery.${queue}`, () => Promise.resolve().then(() => reconcileDatabaseWork(input.owner, queue))
          .then(() => {
            if (workerStopped) return;
            if (!(input.canRun() || (task.runDuringDrain && input.canReconcile?.()))) { dispatchBlocked(); return; }
            return task.run(attempt.signal, waitUntil).catch(error => { runFailed = true; throw error; });
          }).then(() => workerStopped ? false : task.hasPending(input.canRun() || Boolean(task.runDuringDrain && input.canReconcile?.()))).then(pending => {
          pendingWork = pending || databaseWorkPending(input.owner, queue);
          if (pendingWork) schedule(task.retryMs);
          else { finishIntent?.(); finishIntent = undefined; }
          scheduleNextRun();
        }).catch(error => {
          let failure = error;
          let scheduled = false;
          try {
            const backoffRetry = runFailed && task.retryAtOnError;
            const backoffAt = input.canRun() && backoffRetry ? backoffRetry() : null;
            if (backoffAt != null) {
              schedule(0, Math.max(Date.now(), backoffAt));
              scheduled = true;
            } else {
              schedule(task.retryMs);
              scheduled = true;
              const scopedRetry = runFailed && task.nextRunAtOnError;
              const next = input.canRun() ? (scopedRetry ? scopedRetry() : task.nextRunAt?.()) : null;
              if (next != null && (scopedRetry || next > Date.now())) schedule(0, Math.max(Date.now(), next));
            }
          } catch (deadlineError) {
            failure = new AggregateError([error, deadlineError], "Delivery failure deadline could not be read");
          }
          if (!scheduled || databaseWorkPending(input.owner, queue)) schedule(task.retryMs);
          // Logging must never turn a recoverable sweep failure into an
          // unhandled rejection or prevent other queues from running.
          try { if (!workerStopped) input.onError(failure, queue); } catch { /* Recovery remains scheduled. */ }
        }).finally(() => {
          running = null;
          controller = null;
          if (usesSharedSlot) activeRuns = Math.max(0, activeRuns - 1);
          if (dirty) schedule(task.coalesceMs ?? 0);
          else if (reschedulePending) {
            reschedulePending = false;
            scheduleNextRun();
          }
          if (usesSharedSlot) drainQueuedStarts();
          finish();
        }));
        settlePendingStart(running);
      }
      function scheduleNextRun() {
        reschedulePending = false;
        const next = task.nextRunAt?.();
        if (next == null) return;
        const delay = Math.max(0, next - Date.now());
        schedule(delay === 0 && !input.canRun() ? task.retryMs : delay, delay > 0 ? next : undefined);
      }
      function wake() {
        if (workerStopped) return;
        dirty = true;
        if (!running && !queuedForSlot) schedule(task.coalesceMs ?? 0);
      }
      function reschedule() {
        if (workerStopped) return;
        if (running || queuedForSlot) {
          reschedulePending = true;
          return;
        }
        scheduleNextRun();
      }
      function applySettled(hints?: ReadonlySet<string>) {
        for (const attempt of hints === undefined ? [undefined] : [hints, undefined]) {
          try { task.onSettled?.(attempt); return; }
          catch (error) { process.emitWarning(`Delivery settlement could not be applied for ${queue}: ${String(error)}`); }
        }
      }
      const unsubscribe = subscribeDatabaseWork(input.owner, queue, (event, hints) => {
        if (workerStopped) return;
        if (databaseWorkPending(input.owner, queue)) {
          finishIntent ??= beginIdleTrackedWork();
          // Give the transaction time to settle. Its settlement notification
          // replaces this deadline with an immediate wake on the normal path.
          if (!running && !queuedForSlot) schedule(task.retryMs);
        }
        if (event === "settled") { applySettled(hints); wake(); }
      });
      const worker = {
        ready: Promise.resolve<void | null>(null),
        wake,
        reschedule,
        async stop() {
          workerStopped = true;
          queuedForSlot = false;
          settlePendingStart(null);
          task.onStop?.();
          controller?.abort(new Error("Delivery worker stopped"));
          unsubscribe();
          scheduler.cancel(queue);
          await running;
          finishIntent?.(); finishIntent = undefined;
        },
      };
      workers.set(queue, worker);
      worker.ready = Promise.resolve().then(() => { start(); return running ?? pendingStart; });
      return worker;
    },
    // Stop dispatch queues first, keeping only already-admitted controller
    // commands alive until their execution owners finish the handoff. A later
    // stop() closes the retained workers and the shared scheduler as well.
    async stop(keepQueues?: ReadonlySet<DeliveryQueue>) {
      stopped = true;
      if (!keepQueues?.size) {
        scheduler.stop();
        queuedStarts.length = 0;
      }
      await Promise.all(Array.from(workers, async ([queue, worker]) => {
        if (keepQueues?.has(queue)) return;
        await worker.stop();
        workers.delete(queue);
      }));
    },
  };
}
