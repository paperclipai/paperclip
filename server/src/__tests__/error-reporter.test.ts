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
