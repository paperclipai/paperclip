// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetPageDiagnostics,
  buildBrowserErrorContext,
  buildQueryErrorContext,
  classifyThrownValue,
  queryKindFor,
  readPageLifecycle,
  sanitizeComponentStack,
  startPageDiagnostics,
  takeRejectionEventSnapshot,
} from "./browser-error-context";

afterEach(() => {
  __resetPageDiagnostics();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.className = "";
});

describe("query error context", () => {
  it("keeps only a static query key name", () => {
    expect(queryKindFor(["issues", "company-uuid", "detail", "PAP-1"])).toBe("issues");
    expect(queryKindFor(["agent-commentary", "company-uuid"])).toBe("agent-commentary");
    expect(queryKindFor(["266ff1d0-6be9-47cb-b2ed-300fce5fbcd3"])).toBe("other");
    expect(queryKindFor(["abcdefab-abcd-4bcd-abcd-abcdefabcdef"])).toBe("other");
    expect(queryKindFor(["PAP-1"])).toBe("other");
    expect(queryKindFor(["person@example.com"])).toBe("other");
    expect(queryKindFor(["a".repeat(65)])).toBe("other");
    expect(queryKindFor([{ companyId: "company-uuid" }])).toBe("other");
    expect(queryKindFor([])).toBe("other");
  });

  it("fingerprints an HTTP failure by status and query name", () => {
    const error = Object.assign(new Error("Internal server error"), { status: 500 });
    expect(buildQueryErrorContext(error, ["issues", "company-uuid"])).toEqual({
      tags: { query_kind: "issues", api_status: "500" },
      fingerprint: ["api-error", "500", "issues"],
    });
  });

  it("keeps default stack grouping for an error without an HTTP status", () => {
    expect(buildQueryErrorContext(new TypeError("x is undefined"), ["issues"])).toEqual({
      tags: { query_kind: "issues" },
    });
  });
});

describe("browser error context", () => {
  it("keeps React component names without locations or unrecognized content", () => {
    const stack = `
    at TaskDetail (https://tenant.example/assets/app.js?token=private-value:42:7)
    at div (<anonymous>)
    in AppShell (created by Router)
TaskPanel@https://tenant.example/tasks/private-task:12:3
    at ErrorBoundary (/workspace/private/src/Boundary.tsx:15:9)
    at https://tenant.example/private-page:17:3
unrecognized private content`;
    expect(sanitizeComponentStack(stack)).toBe(
      "\n    at TaskDetail\n    at div\n    at AppShell\n    at TaskPanel\n    at ErrorBoundary",
    );
  });

  it("bounds malformed and oversized component stacks", () => {
    expect(sanitizeComponentStack(`    at ${"a".repeat(101)} (private)`)).toBeUndefined();
    expect(sanitizeComponentStack("x".repeat(16_384) + "\n    at SecretSuffix")).toBeUndefined();
    expect(sanitizeComponentStack("\n    at TaskDetail (private)".repeat(100))?.match(/at TaskDetail/g)).toHaveLength(40);
  });

  it.each([undefined, null, "", "private unrecognized data"])("omits absent or unrecognized stacks: %s", (stack) => {
    expect(sanitizeComponentStack(stack)).toBeUndefined();
  });

  it.each(["translated-ltr", "translated-rtl"])("records only a translation-marker boolean for %s", (marker) => {
    document.documentElement.className = `${marker} private-customer-class`;
    const result = buildBrowserErrorContext({ boundary: "route", componentStack: "\n    at TaskDetail" });
    expect(result).toMatchObject({
      tags: { react_error_boundary: "route" },
      contexts: { react: { componentStack: "\n    at TaskDetail" }, browser_state: { translation_marker: true } },
    });
    expect(JSON.stringify(result)).not.toContain("private-customer-class");
  });

  it("captures a snapshot rather than reading changed DOM state later", () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
    const result = buildBrowserErrorContext({ boundary: "app" });
    document.documentElement.classList.add("translated-ltr");
    expect(result.contexts.browser_state).toEqual({
      ready_state: "interactive", visibility_state: "hidden", translation_marker: false, translation_wrapper: false,
      automation: false,
    });
  });

  it("records only whether a translation wrapper is on the page", () => {
    const font = document.body.appendChild(document.createElement("font"));
    font.textContent = "private translated text";
    try {
      const result = buildBrowserErrorContext({ boundary: "route" });
      expect(result.contexts.browser_state).toMatchObject({ translation_marker: false, translation_wrapper: true });
      expect(JSON.stringify(result)).not.toContain("private translated text");
    } finally {
      font.remove();
    }
  });

  it("keeps the component trace when browser-state reads throw", () => {
    vi.spyOn(document, "readyState", "get").mockImplementation(() => { throw new Error("unavailable"); });
    vi.spyOn(document.documentElement, "classList", "get").mockImplementation(() => { throw new Error("unavailable"); });
    vi.spyOn(document, "getElementsByTagName").mockImplementation(() => { throw new Error("unavailable"); });
    expect(buildBrowserErrorContext({ boundary: "app", componentStack: "\n    at TaskDetail" })).toEqual({
      tags: { react_error_boundary: "app" },
      contexts: {
        react: { componentStack: "\n    at TaskDetail" },
        browser_state: { visibility_state: document.visibilityState, automation: false },
        page_lifecycle: expect.objectContaining({ pagehide_seen: false }),
      },
    });
  });

  function withWebdriver(get: () => unknown, run: () => void) {
    Object.defineProperty(navigator, "webdriver", { configurable: true, get });
    try {
      run();
    } finally {
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
  }

  it("records whether a WebDriver session controls the browser", () => {
    withWebdriver(() => true, () => {
      expect(buildBrowserErrorContext({ boundary: "app" }).contexts.browser_state).toHaveProperty("automation", true);
    });
  });

  it("keeps other browser state when the automation flag cannot be read", () => {
    withWebdriver(() => { throw new Error("unavailable"); }, () => {
      const state = buildBrowserErrorContext({ boundary: "app" }).contexts.browser_state;
      expect(state).not.toHaveProperty("automation");
      expect(state).toHaveProperty("translation_marker", false);
    });
  });

  it("classifies a thrown value by its kind and whether its stack has frames", () => {
    const withStack = (stack: string) => Object.assign(new Error("failure"), { stack });
    expect(classifyThrownValue("844g8")).toBe("string");
    expect(classifyThrownValue(null)).toBe("null");
    expect(classifyThrownValue(undefined)).toBe("undefined");
    expect(classifyThrownValue(withStack("Error: failure\n    at handler (https://tenant.example/a.js:1:2)"))).toBe("error");
    expect(classifyThrownValue(withStack("handler@https://tenant.example/a.js:1:2"))).toBe("error");
    expect(classifyThrownValue(withStack("global code@https://tenant.example/a.js:3:4\n"))).toBe("error");
    expect(classifyThrownValue(withStack("Error: failure"))).toBe("error_stackless");
    expect(classifyThrownValue(withStack("Error: failed at 12:34:56"))).toBe("error_stackless");
    expect(classifyThrownValue(withStack(""))).toBe("error_stackless");
  });

  it("does not require a browser document", () => {
    vi.stubGlobal("document", undefined);
    expect(buildBrowserErrorContext({ boundary: "app" }).contexts.browser_state).toEqual({});
  });
});

/** A dispatched (untrusted) rejection event; jsdom has no PromiseRejectionEvent. */
function dispatchRejection(reason: unknown, promise?: unknown) {
  const event = new Event("unhandledrejection");
  Object.defineProperty(event, "reason", { value: reason });
  Object.defineProperty(event, "promise", { value: promise });
  window.dispatchEvent(event);
}

describe("page diagnostics", () => {
  startPageDiagnostics();

  function setNow(ms: number) {
    vi.spyOn(performance, "now").mockReturnValue(ms);
  }

  it("records only the latest lifecycle transition with coarse timing", () => {
    setNow(5_000);
    expect(readPageLifecycle()).toEqual({ since_load: "1-10s", pagehide_seen: false });

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setNow(65_000);
    expect(readPageLifecycle()).toEqual({
      since_load: "1-10m", pagehide_seen: false, last_transition: "hidden", since_transition: "1-10m",
    });

    document.dispatchEvent(new Event("freeze"));
    document.dispatchEvent(new Event("resume"));
    setNow(65_500);
    expect(readPageLifecycle()).toMatchObject({ last_transition: "resume", since_transition: "<1s" });
  });

  it("keeps a pagehide marker until the page is shown again", () => {
    setNow(1_000_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(readPageLifecycle()).toEqual({
      since_load: ">10m", pagehide_seen: true, last_transition: "pagehide", since_transition: "<1s",
    });
    window.dispatchEvent(new Event("pageshow"));
    expect(readPageLifecycle()).toMatchObject({ pagehide_seen: false, last_transition: "pageshow" });
  });

  it.each([
    ["native", Promise.resolve()],
    ["subclass", new (class Custom<T> extends Promise<T> {})(() => {})],
    ["other", { then() {} }],
    ["missing", undefined],
  ])("classifies a %s rejection promise without reading the reason", (kind, promise) => {
    setNow(100);
    const reason = { get secret() { throw new Error("must not be read"); } };
    dispatchRejection(reason, promise);
    expect(takeRejectionEventSnapshot("object")).toEqual({ trusted: false, promise: kind });
  });

  it("pairs a snapshot once, with the same rejection kind, inside the pairing window", () => {
    setNow(100);
    dispatchRejection(undefined, Promise.resolve());
    expect(takeRejectionEventSnapshot("undefined")).toEqual({ trusted: false, promise: "native" });
    expect(takeRejectionEventSnapshot("undefined")).toBeUndefined();

    dispatchRejection(undefined, Promise.resolve());
    expect(takeRejectionEventSnapshot("string")).toBeUndefined();

    dispatchRejection(undefined, Promise.resolve());
    setNow(5_101);
    expect(takeRejectionEventSnapshot("undefined")).toBeUndefined();
  });
});
