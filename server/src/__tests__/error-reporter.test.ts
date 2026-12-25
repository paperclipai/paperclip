import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVER_ERROR_REPORTER_SYMBOL,
  getRegisteredServerErrorReporter,
  registerServerErrorReporter,
  type ServerErrorReporter,
  type ServerRunFailureEvent,
  type ServerTaskInterruptionFailureEvent,
} from "../error-reporter.js";

const DSN_ENV = "SENTRY_DSN";
const BACKEND_DSN_ENV = "SENTRY_DSN_BACKEND";
const originalDsn = process.env[DSN_ENV];
const originalBackendDsn = process.env[BACKEND_DSN_ENV];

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
  delete process.env[DSN_ENV];
  delete process.env[BACKEND_DSN_ENV];
});

afterEach(() => {
  registerServerErrorReporter(null);
  if (originalDsn === undefined) delete process.env[DSN_ENV];
  else process.env[DSN_ENV] = originalDsn;
  if (originalBackendDsn === undefined) delete process.env[BACKEND_DSN_ENV];
  else process.env[BACKEND_DSN_ENV] = originalBackendDsn;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock("@sentry/node");
  vi.doUnmock("../peer-version-check.js");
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
});

describe("external server error reporter delegation", () => {
  it("skips @sentry/node bootstrap when a preload registers before sentry.ts loads and delegates all operations", async () => {
    process.env[DSN_ENV] = "https://public@o0.ingest.sentry.io/1";
    process.env[BACKEND_DSN_ENV] = "https://public@o0.ingest.sentry.io/2";
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const checkExactPeerVersions = vi.fn(() => ({ ok: true }));
    const sentryFactory = vi.fn(() => {
      throw new Error("@sentry/node must not be imported when an external reporter is registered");
    });

    vi.doMock("../peer-version-check.js", () => ({ checkExactPeerVersions }));
    vi.doMock("@sentry/node", sentryFactory);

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

    vi.resetModules();
    const sentryModule = await import("../sentry.js");
    const sentryLinksModule = await import("../sentry-links.js");

    let settled = false;
    const readyCheck = sentryModule.sentryReady.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveReady();
    await readyCheck;
    expect(settled).toBe(true);

    // Neither version check nor dynamic import nor legacy DSN warning ran.
    expect(checkExactPeerVersions).not.toHaveBeenCalled();
    expect(sentryFactory).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    const err = new Error("startup crash");
    const ref = { runId: "22222222-2222-4222-8222-222222222222", companyId: "55555555-5555-4555-8555-555555555555" };
    sentryModule.captureException(err, ref);
    expect(external.captureException).toHaveBeenCalledWith(err, ref);

    const runFailure = sampleRunFailureEvent();
    expect(sentryModule.captureRunFailure(runFailure)).toBe(true);
    expect(external.captureRunFailure).toHaveBeenCalledWith(runFailure);

    const interruption = sampleTaskInterruptionEvent();
    sentryModule.captureTaskInterruptionFailure(interruption);
    expect(external.captureTaskInterruptionFailure).toHaveBeenCalledWith(interruption);

    const resolver = vi.fn(async () => null);
    sentryLinksModule.setSentryRunLinkResolver(resolver);
    expect(external.setRunLinkResolver).toHaveBeenCalledWith(resolver);
    sentryLinksModule.setSentryRunLinkResolver(null);
    expect(external.setRunLinkResolver).toHaveBeenLastCalledWith(null);

    const firstShutdown = sentryModule.shutdownSentry();
    const secondShutdown = sentryModule.shutdownSentry();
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

    vi.resetModules();
    const sentryModule = await import("../sentry.js");
    const sentryLinksModule = await import("../sentry-links.js");

    await expect(sentryModule.sentryReady).resolves.toBeUndefined();
    expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(false);
    expect(() => sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent())).not.toThrow();
    expect(() => sentryLinksModule.setSentryRunLinkResolver(async () => null)).not.toThrow();
    await expect(sentryModule.shutdownSentry()).resolves.toBeUndefined();
  });

  it("catches errors from throwing external reporters without crashing Core", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((_resolve, reject) => {
      rejectReady = reject;
    });
    const external: ServerErrorReporter = {
      ready,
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

    vi.resetModules();
    const sentryModule = await import("../sentry.js");
    const sentryLinksModule = await import("../sentry-links.js");
    rejectReady(new Error("preload init failed"));

    await expect(sentryModule.sentryReady).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);

    expect(() => sentryModule.captureException(new Error("boom"))).not.toThrow();
    expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(false);
    expect(() => sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent())).not.toThrow();
    expect(() => sentryLinksModule.setSentryRunLinkResolver(async () => null)).not.toThrow();
    await expect(sentryModule.shutdownSentry()).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalledTimes(5);
  });

  it("guards async rejecting external reporter methods so no unhandled rejection escapes", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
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

      vi.resetModules();
      const sentryModule = await import("../sentry.js");
      const sentryLinksModule = await import("../sentry-links.js");

      sentryModule.captureException(new Error("boom"));
      sentryLinksModule.setSentryRunLinkResolver(async () => null);
      expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(false);
      sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent());

      // Allow microtasks and macrotasks to flush so any unguarded rejection would surface.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(unhandled).toEqual([]);
      expect(errorLog).toHaveBeenCalledTimes(4);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("blocks external captureRunFailure and captureTaskInterruptionFailure when PAPERCLIP_SENTRY_RUN_FAILURES is off", async () => {
    const external: ServerErrorReporter = {
      captureException: vi.fn(),
      captureRunFailure: vi.fn(() => true),
      captureTaskInterruptionFailure: vi.fn(() => "ext-event-id"),
    };
    registerServerErrorReporter(external);

    vi.resetModules();
    const sentryModule = await import("../sentry.js");

    for (const mode of ["", "off"]) {
      vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
      expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(false);
      sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent());
    }
    expect(external.captureRunFailure).not.toHaveBeenCalled();
    expect(external.captureTaskInterruptionFailure).not.toHaveBeenCalled();

    // Ordinary exceptions still delegate while run-failure reporting is off.
    const err = new Error("server crash");
    sentryModule.captureException(err);
    expect(external.captureException).toHaveBeenCalledWith(err, undefined);

    // Turning reporting on later delivers the previously skipped task interruption.
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
    expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(true);
    sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent());
    expect(external.captureRunFailure).toHaveBeenCalledTimes(1);
    expect(external.captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);
  });

  it("deduplicates confirmed external task-interruption reports and throttles retries when returning null", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
    const captureTaskInterruptionFailure = vi.fn<NonNullable<ServerErrorReporter["captureTaskInterruptionFailure"]>>();
    const external: ServerErrorReporter = {
      captureException: vi.fn(),
      captureTaskInterruptionFailure,
    };
    registerServerErrorReporter(external);

    vi.resetModules();
    const sentryModule = await import("../sentry.js");

    const event = sampleTaskInterruptionEvent();
    // Returning null places the key on retry cooldown (60s) rather than confirming.
    captureTaskInterruptionFailure.mockReturnValueOnce(null);
    sentryModule.captureTaskInterruptionFailure(event);
    sentryModule.captureTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);

    // Still throttled before the 60s window expires.
    vi.advanceTimersByTime(59_999);
    sentryModule.captureTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(1);

    // After 60s cooldown expires, retry runs and confirms when a non-null event ID returns.
    vi.advanceTimersByTime(1);
    captureTaskInterruptionFailure.mockReturnValueOnce("ext-confirmed-1");
    sentryModule.captureTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(2);

    // Once confirmed with a non-null ID, repeated calls never re-deliver even after 60s+.
    vi.advanceTimersByTime(120_000);
    sentryModule.captureTaskInterruptionFailure(event);
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(2);

    // A distinct intent/run key still delivers.
    captureTaskInterruptionFailure.mockReturnValueOnce("ext-confirmed-2");
    sentryModule.captureTaskInterruptionFailure({ ...event, intentId: "intent-2" });
    expect(captureTaskInterruptionFailure).toHaveBeenCalledTimes(3);
  });

  it("positive control: falls back to built-in @sentry/node when no external reporter is registered", async () => {
    process.env[BACKEND_DSN_ENV] = "https://public@o0.ingest.sentry.io/2";
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");

    const init = vi.fn();
    const captureException = vi.fn(() => "fallback-event-id");
    const close = vi.fn(async () => true);
    vi.doMock("@sentry/node", () => ({
      init,
      getClient: () => ({ on: vi.fn() }),
      captureException,
      close,
      httpIntegration: (opts: unknown) => ({ name: "Http", ...(opts as object) }),
      onUnhandledRejectionIntegration: (opts: unknown) => ({ name: "OnUnhandledRejection", ...(opts as object) }),
    }));
    vi.doMock("../peer-version-check.js", () => ({
      checkExactPeerVersions: () => ({ ok: true }),
    }));

    vi.resetModules();
    const sentryModule = await import("../sentry.js");
    await sentryModule.sentryReady;

    expect(init).toHaveBeenCalledTimes(1);
    sentryModule.captureException(new Error("fallback crash"));
    expect(sentryModule.captureRunFailure(sampleRunFailureEvent())).toBe(true);
    sentryModule.captureTaskInterruptionFailure(sampleTaskInterruptionEvent());
    expect(captureException).toHaveBeenCalledTimes(3);

    await sentryModule.shutdownSentry();
    expect(close).toHaveBeenCalledWith(5_000);
  });
});
