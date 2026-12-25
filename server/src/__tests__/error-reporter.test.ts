import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVER_ERROR_REPORTER_SYMBOL,
  flushServerErrors,
  getRegisteredServerErrorReporter,
  readRunFailureReportingMode,
  registerServerErrorReporter,
  reportServerError,
  reportServerRunFailure,
  reportTaskInterruptionFailure,
  setServerErrorRunLinkResolver,
  shutdownServerErrorReporter,
  waitForServerErrorReporterReady,
  type ServerErrorReporter,
  type ServerRunFailureEvent,
  type ServerTaskInterruptionFailureEvent,
} from "../error-reporter.js";

function sampleRunFailureEvent(): ServerRunFailureEvent {
  return {
    taskId: "11111111-1111-4111-8111-111111111111",
    companyId: "55555555-5555-4555-8555-555555555555",
    agentId: "66666666-6666-4666-8666-666666666666",
    runId: "22222222-2222-4222-8222-222222222222",
    errorMessage: "adapter process exited",
    errorCode: "process_lost",
    agentAdapter: "claude_local",
    runStatus: "failed",
  };
}

function sampleTaskInterruptionEvent(): ServerTaskInterruptionFailureEvent {
  return {
    companyId: "55555555-5555-4555-8555-555555555555",
    agentId: "66666666-6666-4666-8666-666666666666",
    taskId: "11111111-1111-4111-8111-111111111111",
    runId: "22222222-2222-4222-8222-222222222222",
    runStatus: "failed",
    agentAdapter: "claude_local",
    runErrorCode: "process_lost",
    intentId: "intent-1",
  };
}

beforeEach(() => {
  registerServerErrorReporter(null);
});

afterEach(() => {
  registerServerErrorReporter(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("server error reporter registry", () => {
  it("registers and clears reporters on the global Symbol.for slot", () => {
    expect(SERVER_ERROR_REPORTER_SYMBOL).toBe(Symbol.for("paperclip.serverErrorReporter"));
    expect(getRegisteredServerErrorReporter()).toBeNull();

    const reporter: ServerErrorReporter = { captureException: vi.fn() };
    registerServerErrorReporter(reporter);
    expect(getRegisteredServerErrorReporter()).toBe(reporter);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("paperclip.serverErrorReporter")]).toBe(reporter);

    registerServerErrorReporter(null);
    expect(getRegisteredServerErrorReporter()).toBeNull();
  });

  it("reads a reporter attached directly to globalThis[Symbol.for(...)] (preload pattern)", () => {
    const preloadReporter: ServerErrorReporter = { captureException: vi.fn() };
    (globalThis as Record<symbol, unknown>)[Symbol.for("paperclip.serverErrorReporter")] = preloadReporter;

    expect(getRegisteredServerErrorReporter()).toBe(preloadReporter);
  });

  it("ignores malformed values placed on the global symbol", () => {
    const globals = globalThis as Record<symbol, unknown>;
    for (const malformed of [null, undefined, "nope", 42, {}, { captureException: "not-a-fn" }]) {
      globals[SERVER_ERROR_REPORTER_SYMBOL] = malformed;
      expect(getRegisteredServerErrorReporter()).toBeNull();
    }
  });

  it("reads run-failure reporting mode from PAPERCLIP_RUN_FAILURE_REPORTING with PAPERCLIP_SENTRY_RUN_FAILURES fallback", () => {
    expect(readRunFailureReportingMode({})).toBe("off");
    expect(readRunFailureReportingMode({ PAPERCLIP_RUN_FAILURE_REPORTING: "unexpected" })).toBe("unexpected");
    expect(readRunFailureReportingMode({ PAPERCLIP_RUN_FAILURE_REPORTING: "all" })).toBe("all");
    expect(readRunFailureReportingMode({ PAPERCLIP_SENTRY_RUN_FAILURES: "unexpected" })).toBe("unexpected");
    expect(readRunFailureReportingMode({ PAPERCLIP_SENTRY_RUN_FAILURES: "all" })).toBe("all");
    expect(
      readRunFailureReportingMode({
        PAPERCLIP_RUN_FAILURE_REPORTING: "off",
        PAPERCLIP_SENTRY_RUN_FAILURES: "all",
      }),
    ).toBe("off");
  });
});

describe("external server error reporter delegation", () => {
  it("is a safe no-op when no external reporter is registered", async () => {
    vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", "all");

    await expect(waitForServerErrorReporterReady()).resolves.toBeUndefined();
    expect(() => reportServerError(new Error("no reporter"))).not.toThrow();
    expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(false);
    expect(() => reportTaskInterruptionFailure(sampleTaskInterruptionEvent())).not.toThrow();
    expect(() => setServerErrorRunLinkResolver(async () => null)).not.toThrow();
    await expect(flushServerErrors()).resolves.toBeUndefined();
    await expect(shutdownServerErrorReporter()).resolves.toBeUndefined();
  });

  it("delegates all operations to a preloaded reporter on Symbol.for('paperclip.serverErrorReporter')", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const external: ServerErrorReporter = {
      ready,
      captureException: vi.fn(),
      captureRunFailure: vi.fn(() => true),
      captureTaskInterruptionFailure: vi.fn(() => "ext-event-id"),
      setRunLinkResolver: vi.fn(),
      flush: vi.fn(async () => {}),
    };
    (globalThis as Record<symbol, unknown>)[Symbol.for("paperclip.serverErrorReporter")] = external;

    let settled = false;
    const readyCheck = waitForServerErrorReporterReady().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveReady();
    await readyCheck;
    expect(settled).toBe(true);

    const err = new Error("startup crash");
    const ref = { runId: "22222222-2222-4222-8222-222222222222", companyId: "55555555-5555-4555-8555-555555555555" };
    reportServerError(err, ref);
    expect(external.captureException).toHaveBeenCalledWith(err, ref);

    const runFailure = sampleRunFailureEvent();
    expect(reportServerRunFailure(runFailure)).toBe(true);
    expect(external.captureRunFailure).toHaveBeenCalledWith(runFailure);

    const interruption = sampleTaskInterruptionEvent();
    reportTaskInterruptionFailure(interruption);
    expect(external.captureTaskInterruptionFailure).toHaveBeenCalledWith(interruption);

    const resolver = vi.fn(async () => null);
    setServerErrorRunLinkResolver(resolver);
    expect(external.setRunLinkResolver).toHaveBeenCalledWith(resolver);
    setServerErrorRunLinkResolver(null);
    expect(external.setRunLinkResolver).toHaveBeenLastCalledWith(null);

    const firstShutdown = shutdownServerErrorReporter();
    const secondShutdown = shutdownServerErrorReporter();
    expect(firstShutdown).toBe(secondShutdown);
    await firstShutdown;
    expect(external.flush).toHaveBeenCalledTimes(1);
    expect(external.flush).toHaveBeenCalledWith(5_000);
  });

  it("handles minimal external reporters with optional methods omitted", async () => {
    const external: ServerErrorReporter = {
      captureException: vi.fn(),
    };
    registerServerErrorReporter(external);

    await expect(waitForServerErrorReporterReady()).resolves.toBeUndefined();
    expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(false);
    expect(() => reportTaskInterruptionFailure(sampleTaskInterruptionEvent())).not.toThrow();
    expect(() => setServerErrorRunLinkResolver(async () => null)).not.toThrow();
    await expect(shutdownServerErrorReporter()).resolves.toBeUndefined();
  });

  it("catches errors from throwing external reporters without crashing Core", async () => {
    vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", "unexpected");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const external: ServerErrorReporter = {
      ready: Promise.reject(new Error("preload init failed")),
      captureException: vi.fn(() => {
        throw new Error("capture boom");
      }),
      captureRunFailure: vi.fn(() => {
        throw new Error("run failure boom");
      }),
      captureTaskInterruptionFailure: vi.fn(() => {
        throw new Error("interruption boom");
      }),
      setRunLinkResolver: vi.fn(() => {
        throw new Error("resolver boom");
      }),
      flush: vi.fn(async () => {
        throw new Error("flush boom");
      }),
    };
    registerServerErrorReporter(external);

    await expect(waitForServerErrorReporterReady()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);

    expect(() => reportServerError(new Error("boom"))).not.toThrow();
    expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(false);
    expect(() => reportTaskInterruptionFailure(sampleTaskInterruptionEvent())).not.toThrow();
    expect(() => setServerErrorRunLinkResolver(async () => null)).not.toThrow();
    await expect(shutdownServerErrorReporter()).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalledTimes(5);
  });

  it("guards async rejecting external reporter methods so no unhandled rejection escapes", async () => {
    vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", "unexpected");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const external: ServerErrorReporter = {
        captureException: vi.fn(async () => {
          throw new Error("async capture boom");
        }),
        setRunLinkResolver: vi.fn(async () => {
          throw new Error("async resolver boom");
        }),
        captureRunFailure: vi.fn((async () => {
          throw new Error("async run failure boom");
        }) as unknown as NonNullable<ServerErrorReporter["captureRunFailure"]>),
        captureTaskInterruptionFailure: vi.fn((async () => {
          throw new Error("async interruption boom");
        }) as unknown as NonNullable<ServerErrorReporter["captureTaskInterruptionFailure"]>),
      };
      registerServerErrorReporter(external);

      reportServerError(new Error("boom"));
      setServerErrorRunLinkResolver(async () => null);
      expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(false);
      reportTaskInterruptionFailure(sampleTaskInterruptionEvent());

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(unhandled).toEqual([]);
      expect(errorLog).toHaveBeenCalledTimes(4);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("blocks external run-failure and task-interruption reports when run-failure reporting is off", () => {
    const external: ServerErrorReporter = {
      captureException: vi.fn(),
      captureRunFailure: vi.fn(() => true),
      captureTaskInterruptionFailure: vi.fn(() => "ext-event-id"),
    };
    registerServerErrorReporter(external);

    for (const mode of ["", "off"]) {
      vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", mode);
      vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
      expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(false);
      reportTaskInterruptionFailure(sampleTaskInterruptionEvent());
    }
    expect(external.captureRunFailure).not.toHaveBeenCalled();
    expect(external.captureTaskInterruptionFailure).not.toHaveBeenCalled();

    // Ordinary exceptions still delegate while run-failure reporting is off.
    const err = new Error("server crash");
    reportServerError(err);
    expect(external.captureException).toHaveBeenCalledWith(err, undefined);

    // Turning reporting on later delivers the previously skipped task interruption.
    vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", "unexpected");
    expect(reportServerRunFailure(sampleRunFailureEvent())).toBe(true);
    reportTaskInterruptionFailure(sampleTaskInterruptionEvent());
    expect(external.captureRunFailure).toHaveBeenCalledTimes(1);
    expect(external.captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);
  });

  it("deduplicates confirmed external task-interruption reports and throttles retries when returning null", () => {
    vi.useFakeTimers();
    vi.stubEnv("PAPERCLIP_RUN_FAILURE_REPORTING", "unexpected");
    const captureTaskInterruptionFailure = vi.fn<NonNullable<ServerErrorReporter["captureTaskInterruptionFailure"]>>();
    const external: ServerErrorReporter = {
      captureException: vi.fn(),
      captureTaskInterruptionFailure,
    };
    registerServerErrorReporter(external);

    const event = sampleTaskInterruptionEvent();
    // Returning null places the key on retry cooldown (60s) rather than confirming.
    captureTaskInterruptionFailure.mockReturnValueOnce(null);
    reportTaskInterruptionFailure(event);
    reportTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);

    // Still throttled before the 60s window expires.
    vi.advanceTimersByTime(59_999);
    reportTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);

    // After 60s cooldown expires, retry runs and confirms when a non-null event ID returns.
    vi.advanceTimersByTime(1);
    captureTaskInterruptionFailure.mockReturnValueOnce("ext-confirmed-1");
    reportTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(2);

    // Once confirmed with a non-null ID, repeated calls never re-deliver even after 60s+.
    vi.advanceTimersByTime(120_000);
    reportTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(2);

    // A distinct intent/run key still delivers.
    captureTaskInterruptionFailure.mockReturnValueOnce("ext-confirmed-2");
    reportTaskInterruptionFailure({ ...event, intentId: "intent-2" });
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(3);
  });

  it("observes a preloaded reporter's ready rejection at module load time while tracing startup is held", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectReady!: (err: Error) => void;
      const ready = new Promise<void>((_resolve, reject) => {
        rejectReady = reject;
      });
      (globalThis as Record<symbol, unknown>)[Symbol.for("paperclip.serverErrorReporter")] = {
        ready,
        captureException: vi.fn(),
      } satisfies ServerErrorReporter;

      // Simulate `server/src/index.ts` importing `error-reporter.ts` while
      // `instrumentationReady` is still pending before `waitForServerErrorReporterReady()` is awaited.
      vi.resetModules();
      const fresh = await import("../error-reporter.js");

      let resolveTracing!: () => void;
      const heldTracingStartup = new Promise<void>((resolve) => {
        resolveTracing = resolve;
      });

      // Reject preload readiness while tracing startup is still held across a macrotask.
      rejectReady(new Error("preload ready failed during OTel init"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(unhandled).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);

      // Once tracing finishes, awaiting both ready guards resolves without re-warning or throwing.
      resolveTracing();
      await heldTracingStartup;
      await expect(fresh.serverErrorReporterReady).resolves.toBeUndefined();
      await expect(fresh.waitForServerErrorReporterReady()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
