// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_ERROR_EVENT,
  dispatchBrowserErrorEvent,
  reportBrowserError,
  reportBrowserException,
  reportQueryException,
  startBrowserPageDiagnostics,
  type BrowserErrorEventDetail,
} from "./browser-error-reporter";
import { __resetPageDiagnostics } from "./browser-error-context";

afterEach(() => {
  __resetPageDiagnostics();
  vi.restoreAllMocks();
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

describe("sanitized browser error reporters", () => {
  it("emits paperclip:browser-error with sanitized boundary and query context", () => {
    const received: BrowserErrorEventDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      const renderError = new Error("boundary crash");
      reportBrowserException(renderError, {
        boundary: "route",
        componentStack: "\n    at IssueDetail (https://tenant.example/issues/secret-id?token=secret:1:2)",
      });
      const queryError = Object.assign(new Error("Internal server error"), { status: 500 });
      reportQueryException(queryError, ["issues", "company-secret-id"]);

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

  it("reports a plain browser exception when details are omitted", () => {
    const received: BrowserErrorEventDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      const error = new Error("Invalid task execution policy (stages)");
      reportBrowserException(error);

      expect(received).toEqual([{ error }]);
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, listener);
    }
  });

  it("includes recorded page lifecycle transition history after startBrowserPageDiagnostics()", () => {
    startBrowserPageDiagnostics();
    const received: BrowserErrorEventDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<BrowserErrorEventDetail>).detail);
    };
    window.addEventListener(BROWSER_ERROR_EVENT, listener);
    try {
      document.dispatchEvent(new Event("freeze"));
      window.dispatchEvent(new Event("pagehide"));

      const error = new Error("boundary crash after pagehide");
      reportBrowserException(error, { boundary: "route" });

      expect(received).toHaveLength(1);
      expect(received[0]?.context?.contexts?.page_lifecycle).toMatchObject({
        pagehide_seen: true,
        last_transition: "pagehide",
        since_transition: expect.any(String),
      });
    } finally {
      window.removeEventListener(BROWSER_ERROR_EVENT, listener);
    }
  });
});
