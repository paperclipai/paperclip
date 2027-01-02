import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  closeHttpListenerForShutdown,
  coordinateHeartbeatSchedulerShutdown,
  createPostDrainShutdownBudget,
  createPreDrainShutdownBudget,
  drainRunExecutionFinalizersForShutdown,
  finalizeServerShutdown,
  finishServiceShutdown,
  loadWithoutCoordinatedShutdownSignalHooks,
  POST_DRAIN_SHUTDOWN_BUDGET_MS,
  runBoundedShutdownStep,
  settleStartedShutdownStop,
} from "./shutdown.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubLogger() {
  return { info: vi.fn(), error: vi.fn() };
}

describe("finalizeServerShutdown", () => {
  it("awaits the setup-token cleanup before the database stop and the process exit", async () => {
    const order: string[] = [];
    // The held promise models the setup-token session cancellation and its
    // sandbox lease release. The teardown must not continue while it is pending.
    const release = deferred();
    const shutdownAppServices = vi.fn(async () => {
      order.push("appServices:start");
      await release.promise;
      order.push("appServices:settled");
    });
    const closeHttpListener = vi.fn(async () => {
      order.push("listener:close");
    });
    const closeDatabase = vi.fn(async () => {
      order.push("database:close");
    });
    const stopEmbeddedPostgres = vi.fn(async () => {
      order.push("postgres:stop");
    });
    const shutdownInstrumentation = vi.fn(async () => {
      order.push("instrumentation:flush");
    });
    const shutdownErrorReporter = vi.fn(async () => {
      order.push("error-reporter:flush");
    });

    let exited = false;
    const finalize = finalizeServerShutdown({
      signal: "SIGTERM",
      shutdownAppServices,
      closeHttpListener,
      closeDatabase,
      stopEmbeddedPostgres,
      shutdownInstrumentation,
      shutdownErrorReporter,
      log: stubLogger(),
    }).then(() => {
      // This models the caller's `process.exit(0)` continuation.
      exited = true;
      order.push("exit");
    });

    // The cleanup is in flight. The database stop, the instrumentation flush,
    // and the process exit continuation must all wait for it to settle.
    await vi.waitFor(() => expect(shutdownAppServices).toHaveBeenCalledOnce());
    // The listener already closed: requests are drained while every service
    // is still available, and nothing after this point can be reached.
    expect(closeHttpListener).toHaveBeenCalledOnce();
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(stopEmbeddedPostgres).not.toHaveBeenCalled();
    expect(shutdownInstrumentation).not.toHaveBeenCalled();
    expect(exited).toBe(false);

    release.resolve();
    await finalize;

    expect(exited).toBe(true);
    expect(order).toEqual([
      "listener:close",
      "appServices:start",
      "appServices:settled",
      "database:close",
      "postgres:stop",
      "instrumentation:flush",
      "error-reporter:flush",
      "exit",
    ]);
  });

  it("keeps the teardown durable and still exits when the setup-token release fails", async () => {
    const order: string[] = [];
    // The held promise rejects, which models a lease release that failed. The
    // reaper owns the durable retry, so the teardown must log the failure and
    // continue rather than swallow it or block the exit.
    const release = deferred();
    const releaseError = new Error("lease release failed");
    const shutdownAppServices = vi.fn(async () => {
      await release.promise;
    });
    const stopEmbeddedPostgres = vi.fn(async () => {
      order.push("postgres:stop");
    });
    const shutdownInstrumentation = vi.fn(async () => {
      order.push("instrumentation:flush");
    });
    const shutdownErrorReporter = vi.fn(async () => undefined);
    const log = stubLogger();

    let exited = false;
    const finalize = finalizeServerShutdown({
      signal: "SIGTERM",
      shutdownAppServices,
      stopEmbeddedPostgres,
      shutdownInstrumentation,
      shutdownErrorReporter,
      log,
    }).then(() => {
      exited = true;
    });

    await vi.waitFor(() => expect(shutdownAppServices).toHaveBeenCalledOnce());
    expect(stopEmbeddedPostgres).not.toHaveBeenCalled();
    expect(exited).toBe(false);

    release.reject(releaseError);
    await finalize;

    // The teardown surfaced the failure in the log, then finished the ordered
    // teardown and reached the exit continuation.
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: releaseError, signal: "SIGTERM" }),
      expect.any(String),
    );
    expect(order).toEqual(["postgres:stop", "instrumentation:flush"]);
    expect(exited).toBe(true);
  });

  it("logs a failed database close and still stops the provider and exits", async () => {
    const order: string[] = [];
    const closeError = new Error("pool end timed out");
    const closeDatabase = vi.fn(async () => {
      order.push("database:close");
      throw closeError;
    });
    const stopEmbeddedPostgres = vi.fn(async () => {
      order.push("postgres:stop");
    });
    const log = stubLogger();

    await finalizeServerShutdown({
      signal: "SIGTERM",
      shutdownAppServices: vi.fn(async () => undefined),
      closeDatabase,
      stopEmbeddedPostgres,
      shutdownInstrumentation: vi.fn(async () => undefined),
      shutdownErrorReporter: vi.fn(async () => undefined),
      log,
    });

    expect(order).toEqual(["database:close", "postgres:stop"]);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: closeError, signal: "SIGTERM" }),
      "Database client shutdown failed",
    );
  });

  it("waits for pending run-failure reports before the database stop and the Sentry flush", async () => {
    const order: string[] = [];
    const release = deferred();
    const drainPendingRunFailureReports = vi.fn(async () => {
      order.push("runFailureReports:start");
      await release.promise;
      order.push("runFailureReports:settled");
    });
    const closeDatabase = vi.fn(async () => {
      order.push("database:close");
    });
    const shutdownErrorReporter = vi.fn(async () => {
      order.push("error-reporter:flush");
    });

    const finalize = finalizeServerShutdown({
      signal: "SIGTERM",
      shutdownAppServices: vi.fn(async () => undefined),
      drainPendingRunFailureReports,
      closeDatabase,
      stopEmbeddedPostgres: null,
      shutdownInstrumentation: vi.fn(async () => undefined),
      shutdownErrorReporter,
      log: stubLogger(),
    });

    await vi.waitFor(() => expect(drainPendingRunFailureReports).toHaveBeenCalledOnce());
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(shutdownErrorReporter).not.toHaveBeenCalled();

    release.resolve();
    await finalize;

    expect(order).toEqual([
      "runFailureReports:start",
      "runFailureReports:settled",
      "database:close",
      "error-reporter:flush",
    ]);
  });

  it("logs a failed run-failure report drain and still stops the database and exits", async () => {
    const drainError = new Error("drain failed");
    const drainPendingRunFailureReports = vi.fn(async () => {
      throw drainError;
    });
    const closeDatabase = vi.fn(async () => undefined);
    const log = stubLogger();

    await finalizeServerShutdown({
      signal: "SIGTERM",
      shutdownAppServices: vi.fn(async () => undefined),
      drainPendingRunFailureReports,
      closeDatabase,
      stopEmbeddedPostgres: null,
      shutdownInstrumentation: vi.fn(async () => undefined),
      shutdownErrorReporter: vi.fn(async () => undefined),
      log,
    });

    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: drainError, signal: "SIGTERM", step: "run_failure_report_drain" }),
      "shutdown step failed; continuing shutdown",
    );
  });

  it("skips the database stop when no embedded PostgreSQL runs in this process", async () => {
    const shutdownAppServices = vi.fn(async () => undefined);
    const shutdownInstrumentation = vi.fn(async () => undefined);
    const shutdownErrorReporter = vi.fn(async () => undefined);
    const log = stubLogger();

    await finalizeServerShutdown({
      signal: "SIGINT",
      shutdownAppServices,
      stopEmbeddedPostgres: null,
      shutdownInstrumentation,
      shutdownErrorReporter,
      log,
    });

    expect(shutdownAppServices).toHaveBeenCalledOnce();
    expect(shutdownInstrumentation).toHaveBeenCalledOnce();
    expect(log.info).not.toHaveBeenCalledWith(expect.anything(), "Stopping embedded PostgreSQL");
  });

  // PAPERCLIP-CLOUD-BACKEND-8Y: an idle stack's teardown went silent after
  // the run drain and held its deployment until the platform's SIGKILL, so
  // the Cloud's bounded automatic stop ran out of time waiting for it.
  it("exits within the post-drain budget when the app service teardown never settles", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const order: string[] = [];
      const finalize = finalizeServerShutdown({
        signal: "SIGTERM",
        postDrain: createPostDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 1_000, log }),
        shutdownAppServices: () => new Promise<void>(() => undefined),
        drainPendingRunFailureReports: async () => { order.push("reports:drain"); },
        closeDatabase: async () => { order.push("database:close"); },
        stopEmbeddedPostgres: async () => { order.push("postgres:stop"); },
        shutdownInstrumentation: async () => { order.push("instrumentation:flush"); },
        shutdownErrorReporter: async () => { order.push("error-reporter:flush"); },
        log,
      }).then(() => { order.push("exit"); });

      await vi.advanceTimersByTimeAsync(1_000);
      await finalize;

      expect(order).toEqual(["reports:drain", "database:close", "postgres:stop", "instrumentation:flush", "error-reporter:flush", "exit"]);
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ step: "app_services_shutdown", timeoutMs: 1_000 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the run-failure report drain and the span flush, so neither can hold the exit", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const order: string[] = [];
      const hang = () => new Promise<void>(() => undefined);
      const finalize = finalizeServerShutdown({
        signal: "SIGTERM",
        boundedStepTimeoutMs: 100,
        shutdownAppServices: async () => { order.push("appServices"); },
        drainPendingRunFailureReports: hang,
        closeDatabase: async () => { order.push("database:close"); },
        stopEmbeddedPostgres: null,
        shutdownInstrumentation: hang,
        shutdownErrorReporter: async () => { order.push("error-reporter:flush"); },
        log,
      }).then(() => { order.push("exit"); });

      await vi.advanceTimersByTimeAsync(200);
      await finalize;

      expect(order).toEqual(["appServices", "database:close", "error-reporter:flush", "exit"]);
      for (const step of ["run_failure_report_drain", "instrumentation_shutdown"]) {
        expect(log.info).toHaveBeenCalledWith(
          expect.objectContaining({ step, timeoutMs: 100 }),
          expect.stringContaining("timed out"),
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("closeHttpListenerForShutdown", () => {
  function fakeServer(input: { listening: boolean; closeDelayMs?: number | null }) {
    const closeIdleConnections = vi.fn();
    const closeAllConnections = vi.fn();
    const close = vi.fn((callback?: (err?: Error) => void) => {
      if (input.closeDelayMs === null) return;
      setTimeout(() => callback?.(), input.closeDelayMs ?? 0);
    });
    return { listening: input.listening, close, closeIdleConnections, closeAllConnections };
  }

  it("stops accepting, closes idle keep-alive sockets, and resolves once the listener closed", async () => {
    const server = fakeServer({ listening: true, closeDelayMs: 0 });
    await expect(
      closeHttpListenerForShutdown({ server, signal: "SIGTERM", timeoutMs: 1_000, log: stubLogger() }),
    ).resolves.toBe("closed");
    expect(server.close).toHaveBeenCalledOnce();
    expect(server.closeIdleConnections).toHaveBeenCalledOnce();
    expect(server.closeAllConnections).not.toHaveBeenCalled();
  });

  it("closes run admission before it stops accepting requests", async () => {
    const order: string[] = [];
    const server = fakeServer({ listening: true, closeDelayMs: 0 });
    server.close.mockImplementation((callback?: (err?: Error) => void) => { order.push("listener"); setTimeout(() => callback?.(), 0); });
    await closeHttpListenerForShutdown({ server, signal: "SIGTERM", timeoutMs: 1_000, log: stubLogger(),
      closeRunAdmission: () => order.push("run_admission") });
    expect(order).toEqual(["run_admission", "listener"]);
    const stopped = vi.fn();
    await expect(closeHttpListenerForShutdown({ server: fakeServer({ listening: false }), signal: "SIGTERM", log: stubLogger(),
      closeRunAdmission: stopped })).resolves.toBe("not_listening");
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("finishes work that needs new connections after run admission and before the listener closes", async () => {
    const order: string[] = [];
    const server = fakeServer({ listening: true, closeDelayMs: 0 });
    server.close.mockImplementation((callback?: (err?: Error) => void) => { order.push("listener"); setTimeout(() => callback?.(), 0); });
    await closeHttpListenerForShutdown({ server, signal: "SIGTERM", timeoutMs: 1_000, log: stubLogger(),
      closeRunAdmission: () => order.push("run_admission"),
      beforeListenerClose: async () => { await new Promise(resolve => setTimeout(resolve, 5)); order.push("connections"); } });
    expect(order).toEqual(["run_admission", "connections", "listener"]);
  });

  it("closes the remaining connections when the drain outlives the grace period", async () => {
    vi.useFakeTimers();
    try {
      const server = fakeServer({ listening: true, closeDelayMs: null });
      const log = stubLogger();
      const pending = closeHttpListenerForShutdown({ server, signal: "SIGINT", timeoutMs: 250, log });
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toBe("timed_out");
      expect(server.closeAllConnections).toHaveBeenCalledOnce();
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: 250 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for HTTP work without waiting for upgraded sockets to close", async () => {
    const server = fakeServer({ listening: true, closeDelayMs: null });
    const requests = deferred();
    let finished = false;
    const drain = closeHttpListenerForShutdown({ server, signal: "SIGTERM", log: stubLogger(),
      drainRequests: () => requests.promise }).then(result => { finished = true; return result; });
    await Promise.resolve();
    expect(finished).toBe(false);
    requests.resolve();
    await expect(drain).resolves.toBe("closed");
    expect(server.close).toHaveBeenCalledOnce();
    expect(server.closeAllConnections).not.toHaveBeenCalled();
  });

  it("does nothing when the listener was never bound", async () => {
    const server = fakeServer({ listening: false });
    await expect(
      closeHttpListenerForShutdown({ server, signal: "SIGTERM", log: stubLogger() }),
    ).resolves.toBe("not_listening");
    expect(server.close).not.toHaveBeenCalled();
  });
});

describe("drainRunExecutionFinalizersForShutdown", () => {
  it("awaits bounded execution finalizers", async () => {
    const release = deferred();
    const drain = vi.fn(() => release.promise);
    const pending = drainRunExecutionFinalizersForShutdown({
      signal: "SIGTERM",
      drain,
      timeoutMs: 1_000,
      log: stubLogger(),
    });
    await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
    release.resolve();
    await expect(pending).resolves.toBe("drained");
  });

  it("returns after the bounded timeout when an adopted run remains active", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const pending = drainRunExecutionFinalizersForShutdown({
        signal: "SIGINT",
        drain: () => new Promise<void>(() => undefined),
        timeoutMs: 250,
        log,
      });
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toBe("timed_out");
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: 250 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runBoundedShutdownStep", () => {
  it("returns the step value and logs its duration", async () => {
    const log = stubLogger();
    await expect(runBoundedShutdownStep({
      step: "delivery_work_stop",
      signal: "SIGTERM",
      timeoutMs: 1_000,
      run: async () => "stopped",
      log,
    })).resolves.toMatchObject({ outcome: "completed", value: "stopped" });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ step: "delivery_work_stop", signal: "SIGTERM", durationMs: expect.any(Number) }),
      "shutdown step completed",
    );
  });

  it("stops waiting for a step that outlives its bound", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const pending = runBoundedShutdownStep({
        step: "scheduler_idle",
        signal: "SIGTERM",
        timeoutMs: 250,
        run: () => new Promise<void>(() => undefined),
        log,
      });
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toMatchObject({ outcome: "timed_out" });
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ step: "scheduler_idle", timeoutMs: 250 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the signal of a step that outlives its bound, and only that step", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const budget = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 250, log: stubLogger() });
      await budget.run("delivery_work_stop", async abort => { signals.push(abort); });
      const pending = budget.run("hot_restart_prepare", abort => { signals.push(abort); return new Promise<void>(() => undefined); });
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toMatchObject({ outcome: "timed_out" });
      expect(signals.map(signal => signal.aborted)).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a step that rejects and does not reject the shutdown", async () => {
    const log = stubLogger();
    const error = new Error("skill sync stop failed");
    await expect(runBoundedShutdownStep({
      step: "skill_source_sync_stop",
      signal: "SIGINT",
      timeoutMs: 1_000,
      run: async () => { throw error; },
      log,
    })).resolves.toMatchObject({ outcome: "failed", error });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ step: "skill_source_sync_stop", err: error }),
      expect.stringContaining("failed"),
    );
  });

  it("contains a step that throws synchronously", async () => {
    const result = await runBoundedShutdownStep({
      step: "systemd_notify",
      signal: "SIGTERM",
      timeoutMs: 1_000,
      run: () => { throw new Error("spawn failed"); },
      log: stubLogger(),
    });
    expect(result.outcome).toBe("failed");
  });
});

describe("createPreDrainShutdownBudget", () => {
  it("gives each step only the time that is left in the shared budget", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const budget = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 1_000, log });
      const first = budget.run("skill_source_sync_stop", () =>
        new Promise<void>((resolve) => setTimeout(resolve, 700)));
      await vi.advanceTimersByTimeAsync(700);
      await expect(first).resolves.toMatchObject({ outcome: "completed" });

      const second = budget.run("scheduler_idle", () => new Promise<void>(() => undefined));
      await vi.advanceTimersByTimeAsync(300);
      await expect(second).resolves.toMatchObject({ outcome: "timed_out" });
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ step: "scheduler_idle", timeoutMs: 300 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reaches the run drain within the budget when every pre-drain step hangs", async () => {
    vi.useFakeTimers();
    try {
      const budget = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 1_000, log: stubLogger() });
      const hang = () => new Promise<void>(() => undefined);
      const drain = vi.fn(async () => ({ interrupted: 1 }));
      const shutdown = (async () => {
        await budget.run("skill_source_sync_stop", hang);
        await budget.run("delivery_work_stop", hang);
        await coordinateHeartbeatSchedulerShutdown({
          signal: "SIGTERM",
          prepareHotRestartShutdown: async () => {
            const preparation = await budget.run("hot_restart_prepare", () =>
              new Promise<{ skipDrain: boolean }>(() => undefined));
            if (preparation.outcome === "completed") return preparation.value;
            throw new Error("hot-restart shutdown preparation timed out");
          },
          waitForHeartbeatSchedulerIdle: async () => {
            await budget.run("scheduler_idle", hang);
          },
        });
        return drain();
      })();

      const startedAt = Date.now();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.runAllTimersAsync();
      await expect(shutdown).resolves.toEqual({ interrupted: 1 });
      expect(drain).toHaveBeenCalledOnce();
      expect(Date.now() - startedAt).toBeLessThan(1_010);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createPostDrainShutdownBudget", () => {
  it("shares one deadline across the teardown steps that follow the run drain", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const budget = createPostDrainShutdownBudget({ signal: "SIGTERM", log });
      const first = budget.run("delivery_work_final_stop", () =>
        new Promise<void>((resolve) => setTimeout(resolve, POST_DRAIN_SHUTDOWN_BUDGET_MS - 1_000)));
      await vi.advanceTimersByTimeAsync(POST_DRAIN_SHUTDOWN_BUDGET_MS - 1_000);
      await expect(first).resolves.toMatchObject({ outcome: "completed" });

      const second = budget.run("app_services_shutdown", () => new Promise<void>(() => undefined));
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(second).resolves.toMatchObject({ outcome: "timed_out" });
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ step: "app_services_shutdown", timeoutMs: 1_000 }),
        expect.stringContaining("timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("loadWithoutCoordinatedShutdownSignalHooks", () => {
  it("removes the eager signal handlers from the real embedded-postgres import", async () => {
    const before = {
      SIGINT: process.rawListeners("SIGINT"),
      SIGTERM: process.rawListeners("SIGTERM"),
    };
    const moduleName = "embedded-postgres";

    await loadWithoutCoordinatedShutdownSignalHooks(() => import(moduleName));

    expect(process.rawListeners("SIGINT")).toEqual(before.SIGINT);
    expect(process.rawListeners("SIGTERM")).toEqual(before.SIGTERM);
  });

  it("keeps the database available for a marker-backed SIGTERM snapshot", async () => {
    const signalTarget = new EventEmitter();
    const preexistingSignalListener = vi.fn();
    signalTarget.on("SIGTERM", preexistingSignalListener);

    let databaseAvailable = true;
    const embeddedPostgresExitHook = vi.fn(() => {
      databaseAvailable = false;
    });
    await loadWithoutCoordinatedShutdownSignalHooks(
      async () => {
        signalTarget.on("SIGINT", embeddedPostgresExitHook);
        signalTarget.on("SIGTERM", embeddedPostgresExitHook);
        return { default: class EmbeddedPostgres {} };
      },
      signalTarget,
    );

    let shutdown: Promise<unknown> | null = null;
    let snapshotCaptured = false;
    signalTarget.once("SIGTERM", () => {
      shutdown = coordinateHeartbeatSchedulerShutdown({
        signal: "SIGTERM",
        prepareHotRestartShutdown: async () => {
          // This models the real failure path: a valid intent exists, and the
          // snapshot must query embedded PostgreSQL after SIGTERM is delivered.
          expect(databaseAvailable).toBe(true);
          snapshotCaptured = true;
          return { mode: "hot_restart" as const, skipDrain: true };
        },
        waitForHeartbeatSchedulerIdle: vi.fn(async () => undefined),
      });
    });

    signalTarget.emit("SIGTERM");
    await shutdown;

    expect(preexistingSignalListener).toHaveBeenCalledOnce();
    expect(embeddedPostgresExitHook).not.toHaveBeenCalled();
    expect(snapshotCaptured).toBe(true);
  });
});

describe("coordinateHeartbeatSchedulerShutdown", () => {
  it("quiesces active scheduler work before capturing a hot-restart snapshot", async () => {
    let snapshotCaptured = false;
    let releaseScheduler!: () => void;
    const schedulerIdle = new Promise<void>((resolve) => {
      releaseScheduler = resolve;
    });
    const waitForHeartbeatSchedulerIdle = vi.fn(() => schedulerIdle);

    const shutdown = coordinateHeartbeatSchedulerShutdown({
      signal: "SIGTERM",
      prepareHotRestartShutdown: vi.fn(async () => {
        snapshotCaptured = true;
        return { mode: "prepared" as const, skipDrain: true };
      }),
      waitForHeartbeatSchedulerIdle,
    });

    await vi.waitFor(() => expect(waitForHeartbeatSchedulerIdle).toHaveBeenCalledOnce());
    expect(snapshotCaptured).toBe(false);
    releaseScheduler();

    const result = await shutdown;
    expect(snapshotCaptured).toBe(true);
    expect(result).toEqual({
      hotRestart: { mode: "prepared", skipDrain: true },
      preparationError: null,
      waitedForSchedulerIdle: true,
    });
  });

  it("quiesces scheduler work before selecting server-stdio runs to drain", async () => {
    const waitForHeartbeatSchedulerIdle = vi.fn(async () => undefined);

    const result = await coordinateHeartbeatSchedulerShutdown({
      signal: "SIGTERM",
      prepareHotRestartShutdown: vi.fn(async () => ({
        mode: "acp_drain_required" as const,
        skipDrain: false,
        drainRunIds: ["acp-run"],
      })),
      waitForHeartbeatSchedulerIdle,
    });

    expect(waitForHeartbeatSchedulerIdle).toHaveBeenCalledOnce();
    expect(result).toEqual({
      hotRestart: {
        mode: "acp_drain_required",
        skipDrain: false,
        drainRunIds: ["acp-run"],
      },
      preparationError: null,
      waitedForSchedulerIdle: true,
    });
  });

  it("preserves the scheduler idle wait for normal graceful shutdown", async () => {
    let releaseScheduler!: () => void;
    const schedulerIdle = new Promise<void>((resolve) => {
      releaseScheduler = resolve;
    });
    const waitForHeartbeatSchedulerIdle = vi.fn(() => schedulerIdle);
    let settled = false;

    const shutdown = coordinateHeartbeatSchedulerShutdown({
      signal: "SIGTERM",
      prepareHotRestartShutdown: vi.fn(async () => ({
        mode: "not_requested" as const,
        skipDrain: false,
      })),
      waitForHeartbeatSchedulerIdle,
    }).finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(waitForHeartbeatSchedulerIdle).toHaveBeenCalledOnce());
    expect(settled).toBe(false);

    releaseScheduler();

    await expect(shutdown).resolves.toEqual({
      hotRestart: { mode: "not_requested", skipDrain: false },
      preparationError: null,
      waitedForSchedulerIdle: true,
    });
  });

  it("waits for scheduler idle when hot-restart preparation is unavailable", async () => {
    const waitForHeartbeatSchedulerIdle = vi.fn(async () => undefined);

    const result = await coordinateHeartbeatSchedulerShutdown({
      signal: "SIGTERM",
      prepareHotRestartShutdown: null,
      waitForHeartbeatSchedulerIdle,
    });

    expect(waitForHeartbeatSchedulerIdle).toHaveBeenCalledOnce();
    expect(result).toEqual({
      hotRestart: null,
      preparationError: null,
      waitedForSchedulerIdle: true,
    });
  });

  it("falls back to the scheduler idle wait when hot-restart preparation fails", async () => {
    const preparationError = new Error("snapshot failed");
    const waitForHeartbeatSchedulerIdle = vi.fn(async () => undefined);

    const result = await coordinateHeartbeatSchedulerShutdown({
      signal: "SIGTERM",
      prepareHotRestartShutdown: vi.fn(async () => {
        throw preparationError;
      }),
      waitForHeartbeatSchedulerIdle,
    });

    expect(waitForHeartbeatSchedulerIdle).toHaveBeenCalledOnce();
    expect(result).toEqual({
      hotRestart: null,
      preparationError,
      waitedForSchedulerIdle: true,
    });
  });
});

describe("service shutdown failure isolation", () => {
  it("awaits remaining cleanup before reporting a scheduler failure", async () => {
    const failure = new Error("plugin result could not be saved");
    const gate = deferred();
    const cleanup = vi.fn(() => gate.promise);
    let finished = false;
    const stopping = finishServiceShutdown(async () => { throw failure; }, cleanup)
      .then(() => { finished = true; return undefined; }, error => { finished = true; return error; });
    try {
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      expect(finished).toBe(false);
    } finally { gate.resolve(); }
    expect(await stopping).toBe(failure);
  });
  it("reports both failures after attempting cleanup", async () => {
    const stopFailure = new Error("scheduler failure"), cleanupFailure = new Error("worker failure");
    const cleanup = vi.fn(async () => { throw cleanupFailure; });
    await expect(finishServiceShutdown(async () => { throw stopFailure; }, cleanup))
      .rejects.toMatchObject({ errors: [stopFailure, cleanupFailure] });
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe("settleStartedShutdownStop", () => {
  it("settles a rejected pre-drain stop without duplicate error logs and runs teardown once", async () => {
    const log = stubLogger();
    const stopError = new Error("workspace recovery stop failed");
    const workspaceRecoveryStop = Promise.reject(stopError);
    const closeDatabase = vi.fn(async () => undefined);
    const preDrain = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 1_000, log });

    const bounded = await preDrain.run("workspace_recovery_stop", () => workspaceRecoveryStop);
    expect(bounded).toMatchObject({ outcome: "failed", error: stopError });

    await settleStartedShutdownStop({
      step: "workspace_recovery_stop",
      signal: "SIGTERM",
      stop: workspaceRecoveryStop,
      log,
      priorResult: bounded,
    });
    await closeDatabase();

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ signal: "SIGTERM", step: "workspace_recovery_stop", err: stopError }),
      "shutdown step failed; continuing shutdown",
    );
    expect(closeDatabase).toHaveBeenCalledOnce();
  });

  it("logs once when a stop rejects after outliving its pre-drain budget", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const gate = deferred();
      const stopError = new Error("late workspace recovery stop failure");
      const closeDatabase = vi.fn(async () => undefined);
      const preDrain = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 100, log });

      const bounded = preDrain.run("workspace_recovery_stop", () => gate.promise);
      await vi.advanceTimersByTimeAsync(100);
      const priorResult = await bounded;
      expect(priorResult).toMatchObject({ outcome: "timed_out" });

      const settling = settleStartedShutdownStop({
        step: "workspace_recovery_stop",
        signal: "SIGTERM",
        stop: gate.promise,
        log,
        priorResult,
      }).then(() => closeDatabase());

      gate.reject(stopError);
      await settling;

      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith(
        { signal: "SIGTERM", step: "workspace_recovery_stop", err: stopError },
        "shutdown stop failed; continuing shutdown",
      );
      expect(closeDatabase).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs nothing when the started stop resolves", async () => {
    const log = stubLogger();
    await settleStartedShutdownStop({
      step: "workspace_recovery_stop",
      signal: "SIGINT",
      stop: Promise.resolve(),
      log,
    });

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("awaits a stop that outlived its pre-drain budget before continuing teardown", async () => {
    vi.useFakeTimers();
    try {
      const log = stubLogger();
      const gate = deferred();
      const closeDatabase = vi.fn(async () => undefined);
      const preDrain = createPreDrainShutdownBudget({ signal: "SIGTERM", budgetMs: 100, log });

      const pendingBudget = preDrain.run("workspace_recovery_stop", () => gate.promise);
      await vi.advanceTimersByTimeAsync(100);
      const priorResult = await pendingBudget;
      expect(priorResult).toMatchObject({ outcome: "timed_out" });

      const settling = settleStartedShutdownStop({
        step: "workspace_recovery_stop",
        signal: "SIGTERM",
        stop: gate.promise,
        log,
        priorResult,
      }).then(() => closeDatabase());

      await Promise.resolve();
      expect(closeDatabase).not.toHaveBeenCalled();

      gate.resolve();
      await settling;

      expect(closeDatabase).toHaveBeenCalledOnce();
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
