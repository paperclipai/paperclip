// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_ERROR_EVENT,
  dispatchBrowserErrorEvent,
  reportBrowserError,
  type BrowserErrorEventDetail,
} from "./browser-error-reporter";

const DSN = "https://public@o0.ingest.sentry.io/1";

function mockSentryBrowserPackage() {
  let attachedClient: { close: (timeout?: number) => Promise<boolean> } | null = null;
  const close = vi.fn(async () => true);
  const init = vi.fn(() => {
    attachedClient = { close };
  });
  const captureException = vi.fn(() => (attachedClient ? "event-id" : undefined));
  const getClient = vi.fn(() => attachedClient ?? undefined);
  const setClient = vi.fn((client: typeof attachedClient | undefined) => {
    attachedClient = client ?? null;
  });
  const getCurrentScope = vi.fn(() => ({ setClient }));

  vi.doMock("@sentry/browser", () => ({ init, captureException, close, getClient, getCurrentScope }));
  return { init, captureException, close };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("@sentry/browser");
  const diagnostics = await import("./fetch-rejection-origin");
  diagnostics.__resetFetchRejectionDiagnostics();
});

describe("browser error event bus", () => {
  it("dispatches paperclip:browser-error with error and optional context", () => {
    const received: BrowserErrorEventDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      const first = new Error("render boom");
      const second = new Error("plain boom");
      reportBrowserError(first, {
        tags: { react_error_boundary: "route" },
        fingerprint: ["boundary", "route"],
      });
      reportBrowserError(second);

      expect(received).toEqual([
        {
          error: first,
          context: {
            tags: { react_error_boundary: "route" },
            fingerprint: ["boundary", "route"],
          },
        },
        { error: second },
      ]);
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, listener);
    }
  });

  it("reports whether a listener claimed exclusive handling via preventDefault", () => {
    const err = new Error("claimed");
    expect(dispatchBrowserErrorEvent(err)).toBe(false);

    const listener = (event: Event) => {
      event.preventDefault();
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      expect(dispatchBrowserErrorEvent(err)).toBe(true);
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, listener);
    }
  });

  it("is a safe no-op when window is unavailable", () => {
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", { value: undefined, configurable: true });
    try {
      expect(() => reportBrowserError(new Error("ssr"))).not.toThrow();
      expect(dispatchBrowserErrorEvent(new Error("ssr"))).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true });
    }
  });
});

describe("browser error event bus integration with capture helpers", () => {
  it("emits paperclip:browser-error with sanitized context even when fallback Sentry is closed (plugin-managed)", async () => {
    const mocks = mockSentryBrowserPackage();
    vi.resetModules();
    const { captureBrowserException, captureQueryException } = await import("./sentry");

    const received: BrowserErrorEventDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      const renderError = new Error("boundary crash");
      captureBrowserException(renderError, {
        boundary: "route",
        componentStack: "\n    at IssueDetail (https://tenant.example/issues/secret-id?token=secret:1:2)",
      });
      const queryError = Object.assign(new Error("Internal server error"), { status: 500 });
      captureQueryException(queryError, ["issues", "company-secret-id"]);
      await Promise.resolve();
      await Promise.resolve();

      expect(mocks.captureException).not.toHaveBeenCalled();
      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        error: renderError,
        context: {
          tags: { react_error_boundary: "route" },
          contexts: { react: { componentStack: "\n    at IssueDetail" } },
        },
      });
      expect(received[1]).toEqual({
        error: queryError,
        context: {
          tags: { query_kind: "issues", api_status: "500" },
          fingerprint: ["api-error", "500", "issues"],
        },
      });
      expect(JSON.stringify(received)).not.toContain("secret");
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, listener);
    }
  });

  it("avoids duplicate fallback Sentry capture when a browser-error listener calls preventDefault()", async () => {
    const mocks = mockSentryBrowserPackage();
    vi.resetModules();
    const { initBrowserErrorMonitoring, captureBrowserException, captureQueryException } = await import("./sentry");
    await initBrowserErrorMonitoring(DSN);

    const received: BrowserErrorEventDetail[] = [];
    const claimingListener = (event: Event) => {
      event.preventDefault();
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, claimingListener);
    try {
      captureBrowserException(new Error("handled by plugin"), { boundary: "app" });
      captureQueryException(Object.assign(new Error("500"), { status: 500 }), ["agents"]);
      await initBrowserErrorMonitoring(DSN);

      expect(received).toHaveLength(2);
      expect(mocks.captureException).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, claimingListener);
    }
  });

  it("positive control: captures once in fallback Sentry when open and no listener claims the event", async () => {
    const mocks = mockSentryBrowserPackage();
    vi.resetModules();
    const { initBrowserErrorMonitoring, captureBrowserException } = await import("./sentry");
    await initBrowserErrorMonitoring(DSN);

    const observed: BrowserErrorEventDetail[] = [];
    const passiveListener = (event: Event) => {
      observed.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, passiveListener);
    try {
      const error = new Error("fallback error");
      captureBrowserException(error, { boundary: "overlay" });
      await initBrowserErrorMonitoring(DSN);

      expect(observed).toHaveLength(1);
      expect(mocks.captureException).toHaveBeenCalledTimes(1);
      expect(mocks.captureException).toHaveBeenCalledWith(error, expect.objectContaining({
        tags: { react_error_boundary: "overlay" },
      }));
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, passiveListener);
    }
  });
});
