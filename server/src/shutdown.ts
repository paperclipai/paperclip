type HotRestartShutdownPreparation = {
  skipDrain: boolean;
};

type ShutdownLogger = {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};

export const PRE_DRAIN_SHUTDOWN_BUDGET_MS = 20_000;
/**
 * Upper bound on waiting for in-flight scheduler callbacks to settle before the
 * hot-restart snapshot is captured. The snapshot must not depend on a callback
 * that may never settle, because a missing snapshot loses every live run.
 */
export const SCHEDULER_IDLE_SHUTDOWN_TIMEOUT_MS = 5_000;
/**
 * Shared deadline for the worker stops and application teardown that follow
 * the run drain. Each of these steps used to wait without a bound, so one
 * stalled stop kept an otherwise finished process alive until the platform's
 * SIGKILL (Railway's 90 s drain window) and held up whatever waited for the
 * deployment to stop (PAPERCLIP-CLOUD-BACKEND-8Y).
 */
export const POST_DRAIN_SHUTDOWN_BUDGET_MS = 20_000;
/** Bound for a single late teardown step that runs outside the shared budget. */
export const LATE_SHUTDOWN_STEP_TIMEOUT_MS = 5_000;

export type ShutdownStepResult<T> =
  | { outcome: "completed"; value: T; durationMs: number }
  | { outcome: "timed_out"; durationMs: number }
  | { outcome: "failed"; error: unknown; durationMs: number };

export async function afterStalledShutdownStep<T>(result: ShutdownStepResult<T>, onStalled: () => Promise<void>) {
  if (result.outcome !== "completed") await onStalled();
  return result;
}

export async function runBoundedShutdownStep<T>(input: {
  step: string;
  signal: "SIGINT" | "SIGTERM";
  timeoutMs: number;
  run: (abort: AbortSignal) => Promise<T>;
  log: ShutdownLogger;
  now?: () => number;
}): Promise<ShutdownStepResult<T>> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const timeoutMs = Math.max(0, input.timeoutMs);
  const abort = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(() => input.run(abort.signal))
        .then(
          (value) => ({ outcome: "completed" as const, value }),
          (error: unknown) => ({ outcome: "failed" as const, error }),
        ),
      new Promise<{ outcome: "timed_out" }>((resolve) => {
        timer = setTimeout(() => resolve({ outcome: "timed_out" }), timeoutMs);
        timer.unref?.();
      }),
    ]);
    const durationMs = now() - startedAt;
    const fields = { signal: input.signal, step: input.step, durationMs, timeoutMs };
    if (result.outcome === "completed") {
      input.log.info(fields, "shutdown step completed");
      return { outcome: "completed", value: result.value, durationMs };
    }
    if (result.outcome === "failed") {
      input.log.error({ ...fields, err: result.error }, "shutdown step failed; continuing shutdown");
      return { outcome: "failed", error: result.error, durationMs };
    }
    abort.abort(new Error(`shutdown step ${input.step} timed out`));
    input.log.info(fields, "shutdown step timed out; continuing shutdown without it");
    return { outcome: "timed_out", durationMs };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type ShutdownStepBudget = ReturnType<typeof createShutdownStepBudget>;

function createShutdownStepBudget(input: {
  signal: "SIGINT" | "SIGTERM";
  budgetMs: number;
  log: ShutdownLogger;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const deadline = now() + input.budgetMs;
  return {
    run<T>(step: string, run: (abort: AbortSignal) => Promise<T>) {
      return runBoundedShutdownStep({
        step,
        signal: input.signal,
        timeoutMs: deadline - now(),
        run,
        log: input.log,
        now,
      });
    },
  };
}

export function createPreDrainShutdownBudget(input: {
  signal: "SIGINT" | "SIGTERM";
  budgetMs?: number;
  log: ShutdownLogger;
  now?: () => number;
}) {
  return createShutdownStepBudget({ ...input, budgetMs: input.budgetMs ?? PRE_DRAIN_SHUTDOWN_BUDGET_MS });
}

/** Each step after the run drain gets only what is left of one shared deadline. */
export function createPostDrainShutdownBudget(input: {
  signal: "SIGINT" | "SIGTERM";
  budgetMs?: number;
  log: ShutdownLogger;
  now?: () => number;
}) {
  return createShutdownStepBudget({ ...input, budgetMs: input.budgetMs ?? POST_DRAIN_SHUTDOWN_BUDGET_MS });
}

export async function drainRunExecutionFinalizersForShutdown(input: {
  signal: "SIGINT" | "SIGTERM";
  drain: (() => Promise<void>) | null;
  timeoutMs?: number;
  log: ShutdownLogger;
}): Promise<"drained" | "timed_out" | "unavailable"> {
  if (!input.drain) return "unavailable";
  const timeoutMs = input.timeoutMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  try {
    const result = await Promise.race([
      input.drain().then(() => "drained" as const),
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => resolve("timed_out"), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (result === "timed_out") {
      input.log.info(
        { signal: input.signal, timeoutMs },
        "bounded heartbeat execution finalizer drain timed out",
      );
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ShutdownHttpListener = {
  listening: boolean;
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
};

/**
 * Stops the HTTP listener from accepting new requests and waits, for at most
 * `timeoutMs`, for the open connections to finish. Idle keep-alive sockets
 * close at once; whatever is still open when the grace period ends is closed
 * forcibly, so the teardown never hangs on a long-lived client. Call this
 * before the database pool ends, so no request can reach a route after
 * `sql.end()` and fail with a connection-ended error.
 */
export async function closeHttpListenerForShutdown(input: {
  server: ShutdownHttpListener;
  signal: "SIGINT" | "SIGTERM";
  timeoutMs?: number;
  drainRequests?: (signal: AbortSignal) => Promise<void>;
  closeRunAdmission?: () => void;
  beforeListenerClose?: () => Promise<void>;
  log: ShutdownLogger;
}): Promise<"closed" | "timed_out" | "not_listening"> {
  input.closeRunAdmission?.();
  if (!input.server.listening) return "not_listening";
  await input.beforeListenerClose?.();
  const timeoutMs = input.timeoutMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  const controller = new AbortController();
  try {
    const closed = new Promise<"closed">((resolve) => {
      input.server.close((err) => {
        if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
          input.log.error({ err, signal: input.signal }, "HTTP listener close failed");
        }
        resolve("closed");
      });
      input.server.closeIdleConnections?.();
    });
    return await Promise.race([
      input.drainRequests ? input.drainRequests(controller.signal).then(() => {
        input.server.closeIdleConnections?.();
        return "closed" as const;
      }) : closed,
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => {
          input.log.info(
            { signal: input.signal, timeoutMs },
            "HTTP listener drain timed out; closing the remaining connections",
          );
          input.server.closeAllConnections?.();
          resolve("timed_out");
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Runs the final, ordered teardown of the server. It awaits the application
 * service cleanup first, so a live setup-token login session stops and releases
 * its sandbox lease before the database and the provider stop. The caller runs
 * `process.exit(0)` only after this helper resolves, so an orderly shutdown
 * never leaves a sandbox lease or confidential login state alive past the
 * process exit.
 *
 * A step that rejects does not stop the teardown. The helper logs the error and
 * continues to the next step. A failed setup-token lease release stays a
 * durable record for the startup reaper; the helper surfaces it in the log
 * instead of blocking the exit path.
 */
export async function finalizeServerShutdown(input: {
  signal: "SIGINT" | "SIGTERM";
  shutdownAppServices: (() => Promise<void>) | undefined;
  /**
   * Stops the HTTP listener and drains its connections (see
   * `closeHttpListenerForShutdown`). Runs first, while every application
   * service is still available to the requests being drained, so no request
   * runs against a half-dismantled service or an ended pool.
   */
  closeHttpListener?: (() => Promise<unknown>) | null;
  /**
   * Waits for every run-failure error report still in flight. Runs after the
   * application services and before the database pool ends, so a report that
   * started just before shutdown still gets its database read and reaches
   * the registered error reporter before `shutdownErrorReporter` flushes it.
   */
  drainPendingRunFailureReports?: (() => Promise<void>) | null;
  /**
   * Ends the server's PostgreSQL client pools. Runs after the application
   * services (which still need the database) and before the embedded
   * provider stops, so the backends close in order and none outlive the
   * process.
   */
  closeDatabase?: (() => Promise<void>) | null;
  stopEmbeddedPostgres: (() => Promise<void>) | null;
  shutdownInstrumentation: () => Promise<void>;
  shutdownErrorReporter: () => Promise<void>;
  log: ShutdownLogger;
  /**
   * The caller's post-drain deadline, already shared with the worker stops
   * before this call. The application teardown gets what is left of it.
   */
  postDrain?: ShutdownStepBudget;
  /** Bound for the run-failure report drain and the span flush. */
  boundedStepTimeoutMs?: number;
}): Promise<void> {
  const { signal } = input;
  const postDrain = input.postDrain ?? createPostDrainShutdownBudget({ signal, log: input.log });
  const boundedStepTimeoutMs = input.boundedStepTimeoutMs ?? LATE_SHUTDOWN_STEP_TIMEOUT_MS;

  // Stop accepting requests and drain the open ones before any service goes
  // away, so a request that is still in flight sees a fully working server.
  if (input.closeHttpListener) {
    try {
      await input.closeHttpListener();
    } catch (err) {
      input.log.error({ err, signal }, "HTTP listener shutdown failed");
    }
  }

  // Await the application service cleanup, so a live setup-token login session
  // releases its sandbox lease before the database and the provider stop. A
  // rejected or stalled cleanup stays durable for the reaper; it does not
  // block the exit past the post-drain deadline.
  const shutdownAppServices = input.shutdownAppServices;
  if (shutdownAppServices) await postDrain.run("app_services_shutdown", () => shutdownAppServices());

  // Wait for every in-flight run-failure error report before the database
  // pool ends. `reportRunFailure` is fire-and-forget: without this wait, a
  // report that started just before shutdown can lose its database read to
  // the pool end below, or lose its report call to the flush further down.
  const drainPendingRunFailureReports = input.drainPendingRunFailureReports;
  if (drainPendingRunFailureReports) {
    await runBoundedShutdownStep({ step: "run_failure_report_drain", signal, timeoutMs: boundedStepTimeoutMs,
      run: () => drainPendingRunFailureReports(), log: input.log });
  }

  // End the client pools once nothing needs them any more. Without this the
  // process exit leaves the pooled backends to PostgreSQL's own TCP keepalive
  // reaping, and a restart loop can pile up enough of them to hit
  // `max_connections` before the next boot gets a connection.
  if (input.closeDatabase) {
    try {
      await input.closeDatabase();
    } catch (err) {
      input.log.error({ err, signal }, "Database client shutdown failed");
    }
  }

  if (input.stopEmbeddedPostgres) {
    input.log.info({ signal }, "Stopping embedded PostgreSQL");
    try {
      await input.stopEmbeddedPostgres();
    } catch (err) {
      input.log.error({ err }, "Failed to stop embedded PostgreSQL cleanly");
    }
  }

  // Flush buffered OTel spans before the process goes away; without this await
  // the exporter's final batch is dropped on exit. An unreachable collector
  // must not hold the exit, so the flush is bounded.
  await runBoundedShutdownStep({ step: "instrumentation_shutdown", signal, timeoutMs: boundedStepTimeoutMs,
    run: () => input.shutdownInstrumentation(), log: input.log });

  // Flush buffered error events before the process goes away; without this
  // await the last events are dropped on exit.
  await input.shutdownErrorReporter();
}

const COORDINATED_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

type ShutdownSignalTarget = {
  rawListeners(eventName: string): Function[];
  removeListener(eventName: string, listener: (...args: any[]) => void): unknown;
};

/**
 * Some dependencies eagerly install process signal handlers as an import side
 * effect. Paperclip must remain the sole owner of SIGINT/SIGTERM ordering: its
 * handler first snapshots live heartbeat runs and only then stops embedded
 * infrastructure. Remove only listeners added by the supplied import, while
 * preserving every listener that was already registered.
 */
export async function loadWithoutCoordinatedShutdownSignalHooks<T>(
  load: () => Promise<T>,
  signalTarget: ShutdownSignalTarget = process,
) {
  const listenersBeforeLoad = new Map(
    COORDINATED_SHUTDOWN_SIGNALS.map((signal) => [
      signal,
      signalTarget.rawListeners(signal),
    ]),
  );

  let loaded: T;
  try {
    loaded = await load();
  } finally {
    for (const signal of COORDINATED_SHUTDOWN_SIGNALS) {
      const remainingBeforeLoad = [...(listenersBeforeLoad.get(signal) ?? [])];
      for (const listener of signalTarget.rawListeners(signal)) {
        const existingIndex = remainingBeforeLoad.indexOf(listener);
        if (existingIndex >= 0) {
          remainingBeforeLoad.splice(existingIndex, 1);
          continue;
        }
        signalTarget.removeListener(signal, listener as (...args: any[]) => void);
      }
    }
  }

  return loaded;
}

export async function coordinateHeartbeatSchedulerShutdown<
  TPreparation extends HotRestartShutdownPreparation,
>(input: {
  signal: "SIGINT" | "SIGTERM";
  prepareHotRestartShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<TPreparation>) | null;
  waitForHeartbeatSchedulerIdle: () => Promise<void>;
  /** Bound for the quiesce; the snapshot is captured even when it expires. */
  schedulerIdleTimeoutMs?: number;
  now?: () => number;
  log?: ShutdownLogger;
}): Promise<{
  hotRestart: TPreparation | null;
  preparationError: unknown;
  waitedForSchedulerIdle: boolean;
}> {
  let hotRestart: TPreparation | null = null;
  let preparationError: unknown = null;

  // The signal handler stops the scheduler before entering this coordinator.
  // Quiesce any callback that was already in flight before querying running
  // rows for the shutdown snapshot, otherwise a late queue claim can create a
  // run that is absent from both the snapshot and the selective drain set.
  //
  // The quiesce is bounded. Waiting on it without a bound let one callback that
  // never settled skip the snapshot entirely, which cost every live run: the
  // next server had nothing to adopt and reported each one as lost. Adopting a
  // row that is already finishing is recoverable, because the finalizer settles
  // it; having no snapshot at all is not.
  const waitedForSchedulerIdle = await waitForSchedulerIdleBounded({
    signal: input.signal,
    wait: input.waitForHeartbeatSchedulerIdle,
    timeoutMs: input.schedulerIdleTimeoutMs ?? SCHEDULER_IDLE_SHUTDOWN_TIMEOUT_MS,
    now: input.now,
    log: input.log,
  });

  if (input.prepareHotRestartShutdown) {
    try {
      hotRestart = await input.prepareHotRestartShutdown(input.signal);
    } catch (err) {
      preparationError = err;
    }
  }

  return {
    hotRestart,
    preparationError,
    waitedForSchedulerIdle,
  };
}

/**
 * Waits for the scheduler to quiesce, for at most `timeoutMs`.
 *
 * Returns whether the scheduler actually went idle. An already-idle scheduler
 * leaves no pending timer behind, so a caller under fake timers still observes
 * the snapshot I/O when it starts rather than after an extra advance.
 */
async function waitForSchedulerIdleBounded(input: {
  signal: "SIGINT" | "SIGTERM";
  wait: () => Promise<void>;
  timeoutMs: number;
  now?: () => number;
  log?: ShutdownLogger;
}): Promise<boolean> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const idle = input.wait();
  let reachedIdle = false;
  const settled = idle.then(() => { reachedIdle = true; });
  await Promise.race([settled, Promise.resolve()]);
  let timer: NodeJS.Timeout | null = null;
  if (!reachedIdle) {
    try {
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, input.timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const fields = {
    signal: input.signal,
    step: "scheduler_idle",
    durationMs: now() - startedAt,
    timeoutMs: input.timeoutMs,
  };
  if (reachedIdle) {
    input.log?.info(fields, "shutdown step completed");
  } else {
    input.log?.info(
      fields,
      "shutdown step timed out; snapshotting running rows without scheduler quiescence",
    );
  }
  return reachedIdle;
}

export async function finishServiceShutdown(
  stop: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  let retryStop = false;
  try { await stop(); } catch { retryStop = true; }
  try { await cleanup(); } catch (error) { failures.push(error); }
  if (retryStop) {
    try { await stop(); } catch (error) { failures.unshift(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Service shutdown failed");
}
