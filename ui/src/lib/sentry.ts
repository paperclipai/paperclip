// Optional Sentry error monitoring for the browser.
//
// Activated only when the signed-in session carries a Sentry DSN. `SentryGate`
// reads the DSN off `GET /api/auth/get-session` and calls
// `initBrowserErrorMonitoring` once. A signed-out browser, or a browser with
// no DSN, calls this module never — see `SentryGate.tsx`.
//
// Sign-out must stop monitoring, not just stop starting it: `SentryGate`
// calls `teardownBrowserErrorMonitoring` when the session's DSN goes away.
// The function detaches the client from the current scope first
// (`Sentry.getCurrentScope().setClient(undefined)`), then closes that same
// client (`client.close()`), so a signed-out page's global handlers find no
// attached client at any point. Detach runs first because a client stays
// attached, and stays enabled, for the whole close call — closing first
// would leave the signed-out page able to send one more event to Sentry for
// as long as the close call takes. Both calls are built-in Sentry client
// calls — no custom filter code.
//
// `initBrowserErrorMonitoring`, `teardownBrowserErrorMonitoring`,
// `captureBrowserException`, and `captureQueryException` each queue their
// work on one shared promise chain (`enqueue`) instead of running at once.
// One operation runs at a time, in call order, so no operation can ever
// observe another one part-finished — a sign-out always closes the client a
// sign-in already finished starting, never one still starting.
//
// `@sentry/browser` loads through a dynamic import, so Vite puts it in a
// separate chunk that a browser with no DSN never fetches.
//
// Default-integration privacy note: two default integrations copy values
// this app does not want inside a Sentry event, so the initializer removes
// them with a built-in Sentry option — no custom filter code:
//   - `Breadcrumbs` turns a console call, a click, and a fetch call into a
//     breadcrumb with the raw arguments and the raw request URL.
//   - `HttpContext` copies the page URL, the query string, and the referrer
//     onto every event.
// The initializer keeps every other default integration, so the browser
// still captures `window.onerror` and `window.onunhandledrejection`
// (`GlobalHandlers`), the two React error boundaries, deduplicates a repeat
// event (`Dedupe`), and links a caused-by chain (`LinkedErrors`).
//
// Without `Breadcrumbs`, nothing in the SDK wraps `fetch`, so a browser's
// stackless `TypeError: Failed to fetch` arrives with no caller. Once a DSN
// starts monitoring, `fetch-rejection-origin.ts` wraps `fetch` itself and
// tags an unhandled rejection with an enum for who started the request. It
// sends no URL, path, or stack text.
//
// A browser extension can wrap `fetch` and drop a promise that rejects with
// a network failure the app already handled. `api-fetch-network-failure.ts`
// marks those exact values in `apiFetch`, and `beforeSend` drops an unhandled
// rejection that carries one.
//
// Plugin UI modules run from random `blob:` URLs. `plugin-module-origins.ts`
// maps such a frame back to its plugin key and tags the event with it.

import {
  buildBrowserErrorContext,
  buildQueryErrorContext,
  classifyRejectionReason,
  classifyThrownValue,
  readBrowserErrorState,
  readPageLifecycle,
  startPageDiagnostics,
  takeRejectionEventSnapshot,
  type BrowserErrorDetails,
} from "./browser-error-context";
import {
  readFetchInitiator,
  readFetchWrapperState,
  startFetchRejectionDiagnostics,
} from "./fetch-rejection-origin";
import { readChunkLoadRecoveryOutcome, readChunkLoadRecoveryPriorOutcome } from "./chunk-load-recovery";
import { isApiFetchNetworkFailure } from "./api-fetch-network-failure";
import { isIntentionalAbortReason } from "./intentional-abort";
import { readPluginModuleOrigin } from "./plugin-module-origins";

let queue: Promise<void> = Promise.resolve();

/** Run gate operations one at a time, in call order. */
function enqueue(op: () => Promise<void>): Promise<void> {
  const next = queue.then(op);
  queue = next.catch(() => {});
  return next;
}

/** The `@sentry/browser` module shape, resolved once. */
type SentryBrowserModule = typeof import("@sentry/browser");

/**
 * The `Sentry.init` options this gate builds. `Sentry.init`'s parameter is
 * optional, so `Parameters<...>[0]` alone carries an `| undefined` arm this
 * gate never returns. `NonNullable` removes only that arm — the object shape
 * underneath stays the true `@sentry/browser` option type.
 */
type BrowserSentryInitOptions = NonNullable<Parameters<SentryBrowserModule["init"]>[0]>;

let sentry: SentryBrowserModule | null = null;

/**
 * Load `@sentry/browser` and start the client with the given DSN. Idempotent
 * — the session query can refetch and call this again, and a second call is
 * a no-op because a client is already started.
 */
export function initBrowserErrorMonitoring(dsn: string, environment?: string | null): Promise<void> {
  return enqueue(async () => {
    if (sentry) return;
    try {
      const Sentry = await import("@sentry/browser");
      // Before init: the rejection snapshot listener must precede the SDK's
      // `onunhandledrejection` handler. Diagnostics never block monitoring.
      try {
        startPageDiagnostics();
      } catch { /* diagnostic unavailable */ }
      try {
        startFetchRejectionDiagnostics();
      } catch { /* diagnostic unavailable */ }
      Sentry.init(buildBrowserSentryInitOptions(dsn, environment));
      sentry = Sentry;
    } catch (err) {
      // The dynamic import or the init call failed. Fall through with a
      // single diagnostic. The gate fails open — the app keeps running
      // without error monitoring rather than crashing on an opt-in feature.
      // eslint-disable-next-line no-console
      console.error("[paperclip] Sentry browser bootstrap failed", err);
    }
  });
}

/**
 * Stop browser error monitoring and forget the started client. Call this on
 * sign-out, so the browser sends Sentry no more events and no more
 * breadcrumbs after the session ends. A no-op when monitoring never started.
 *
 * Detaches the client from the current scope, then closes that same client.
 * A client stays attached, and stays enabled, for the whole close call — a
 * signed-out page's `window.onerror` or `window.onunhandledrejection`
 * handler would still reach it for as long as the close call takes.
 * Detaching first removes that window instead of leaving it open.
 */
export function teardownBrowserErrorMonitoring(): Promise<void> {
  return enqueue(async () => {
    const Sentry = sentry;
    sentry = null;
    if (!Sentry) return;
    // Read the client before detaching it. The scope holds no client after
    // detach, so the close step below needs this reference to flush and
    // close the right client.
    const client = Sentry.getClient();
    // Detach first, close second — the opposite order from a plain
    // `Sentry.close()` call, which reads the client off the current scope
    // and would find nothing to close if detach ran first. A separate
    // guarded try keeps this step unable to reject, unlike a bare finally
    // block: a thrown error here would still reach the caller, and
    // `SentryGate.tsx` discards this function's returned promise with a
    // bare `void` call, so a rejection would surface as an unhandled
    // promise rejection in the browser.
    try {
      Sentry.getCurrentScope().setClient(undefined);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] Sentry client detach failed", err);
    }
    // A second, separate guarded try, for the same reason as the one
    // above: this step must never reject the returned promise.
    try {
      // Awaiting matters: the client flushes buffered events to Sentry
      // during close; a caller that does not wait may navigate away, or
      // the page may unload, before the flush finishes.
      await client?.close(2_000);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] Sentry teardownBrowserErrorMonitoring failed", err);
    }
  });
}

/**
 * Report an error to Sentry. Never throws — observability must not change
 * control flow. A no-op before the gate opens, when the gate never opens (no
 * DSN on the session), or when bootstrap failed.
 */
export function captureBrowserException(error: unknown, details?: BrowserErrorDetails): void {
  let context: ReturnType<typeof buildBrowserErrorContext> | undefined;
  try {
    if (details) context = buildBrowserErrorContext(details);
  } catch {
    // Diagnostics must never replace the original exception or its recovery UI.
  }
  enqueueCapture(error, context);
}

/**
 * Report a failed query, grouped by its HTTP status and the static name of
 * its query key. Never throws, and is a no-op until the gate opens.
 */
export function captureQueryException(error: unknown, queryKey: readonly unknown[]): void {
  let context: ReturnType<typeof buildQueryErrorContext> | undefined;
  try {
    context = buildQueryErrorContext(error, queryKey);
  } catch {
    // Diagnostics must never replace the original exception.
  }
  enqueueCapture(error, context);
}

function enqueueCapture(
  error: unknown,
  context: ReturnType<typeof buildBrowserErrorContext> | ReturnType<typeof buildQueryErrorContext> | undefined,
): void {
  void enqueue(async () => {
    try {
      if (context) sentry?.captureException(error, context);
      else sentry?.captureException(error);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] Sentry captureException failed", err);
    }
  });
}

export const BROWSER_EXTENSION_SCRIPT_URLS: readonly RegExp[] = [
  /^(?:chrome|moz|safari|safari-web|ms-browser)-extension:\/\//i,
  /^webpack:\/\/jam-extension\//,
];

const POSTHOG_REQUEST_TIMEOUT_MESSAGE = /^PostHog request timed out(?: after \d+ms)?$/;

export function isPostHogRequestTimeout(reason: unknown): boolean {
  try {
    return reason instanceof Error
      && reason.name === "AbortError"
      && POSTHOG_REQUEST_TIMEOUT_MESSAGE.test(reason.message);
  } catch {
    return false;
  }
}

function isGlobalOnError(event: { exception?: { values?: Array<{ mechanism?: { type?: string } }> } }) {
  return event.exception?.values?.some((value) =>
    value.mechanism?.type === "onerror"
    || value.mechanism?.type === "auto.browser.global_handlers.onerror",
  ) ?? false;
}

function isGlobalUnhandledRejection(event: { exception?: { values?: Array<{ mechanism?: { type?: string } }> } }) {
  return event.exception?.values?.some((value) =>
    value.mechanism?.type === "onunhandledrejection"
    || value.mechanism?.type === "auto.browser.global_handlers.onunhandledrejection",
  ) ?? false;
}

type StackFrameShape = { filename?: string; function?: string; lineno?: number };
type ExceptionShape = { stacktrace?: { frames?: StackFrameShape[] } };

const EVALUATED_SCRIPT_FILENAME = "<anonymous>";

/**
 * Whether an uncaught error came from a script evaluated into the page with
 * no source URL, such as a DevTools console snippet or a browser automation
 * tool's `Runtime.evaluate` call. V8 names that script's frames
 * `<anonymous>` and gives them line numbers. Paperclip's own code always runs
 * from a script URL (bundle, lazy chunk or plugin `blob:` module), and the
 * SDK attributes `eval`/`new Function` code to the URL that created it. A
 * built-in such as `Array.map` is also named `<anonymous>`, but it has no line
 * number, so a stack of built-ins alone still reports.
 */
export function isPageEvaluatedScriptError(
  event: { exception?: { values?: ExceptionShape[] } },
): boolean {
  try {
    const frames = (event.exception?.values ?? []).flatMap((value) => value.stacktrace?.frames ?? []);
    return frames.length > 0
      && frames.every((frame) => frame.filename === EVALUATED_SCRIPT_FILENAME)
      && frames.some((frame) => typeof frame.lineno === "number");
  } catch {
    return false;
  }
}

/** A path the browser loads as script: a module file or a Vite dev module such as `/@vite/client`. */
const SCRIPT_RESOURCE_PATH = /(?:\.[cm]?[jt]sx?$|^\/@)/i;

function readPageOrigin(): string | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.location.origin;
  } catch {
    return undefined;
  }
}

/**
 * The SDK's WebKit/Gecko stack parser splits a `render@blob:https://host/id`
 * frame into the function `render@blob:` and the filename `https://host/id`.
 */
const SPLIT_BLOB_FUNCTION = /(?:^|@)blob:$/;

function isPageDocumentFrame(frame: StackFrameShape, pageOrigin: string): boolean {
  if (typeof frame.filename !== "string" || typeof frame.lineno !== "number") return false;
  // A plugin module runs from a same-origin `blob:` URL, which has the page's
  // origin too but is never the page document.
  if (typeof frame.function === "string" && SPLIT_BLOB_FUNCTION.test(frame.function)) return false;
  let url: URL;
  try {
    url = new URL(frame.filename);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:")
    && url.origin === pageOrigin
    && !SCRIPT_RESOURCE_PATH.test(url.pathname);
}

/**
 * Whether an uncaught error came from a script that WebKit attributes to the
 * page document itself, such as one an in-app browser or page translator
 * injects with `evaluateJavaScript`. Each frame then carries the address of
 * the route the page showed, for example `/ACME/dashboard:236:427`. Paperclip's
 * application code runs from script files (bundle, lazy chunks, Vite dev
 * modules) or plugin `blob:` modules, never from a route address. The only
 * code in the document is two small inline scripts in `index.html` that catch
 * their own failures. A frame with no line number is a built-in such as
 * `forEach@[native code]` and decides nothing, so at least one document frame
 * is required and every located frame must be one.
 */
export function isPageDocumentScriptError(
  event: { exception?: { values?: ExceptionShape[] } },
  pageOrigin: string | undefined = readPageOrigin(),
): boolean {
  try {
    if (!pageOrigin) return false;
    const frames = (event.exception?.values ?? []).flatMap((value) => value.stacktrace?.frames ?? []);
    const located = frames.filter((frame) => typeof frame.lineno === "number");
    return located.length > 0 && located.every((frame) => isPageDocumentFrame(frame, pageOrigin));
  } catch {
    return false;
  }
}

/** An uncaught error from code something else put into the page, not Paperclip code. */
function isInjectedPageScriptError(event: { exception?: { values?: ExceptionShape[] } }): boolean {
  return isPageEvaluatedScriptError(event) || isPageDocumentScriptError(event);
}

/**
 * Build the `Sentry.init` options object. A pure function, split out from
 * `initBrowserErrorMonitoring` so a test can call it with the real
 * `@sentry/browser` module and assert the resolved integration list and the
 * captured-event shape against the true SDK, not a stand-in.
 */
export function buildBrowserSentryInitOptions(
  dsn: string,
  environment?: string | null,
): BrowserSentryInitOptions {
  return {
    dsn,
    environment: environment ?? undefined,
    // Use the loaded bundle's build, even when the server has since deployed.
    release:
      typeof __PAPERCLIP_BUILD_COMMIT__ === "string"
        ? __PAPERCLIP_BUILD_COMMIT__
        : undefined,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    ignoreErrors: ["__firefox__"],
    denyUrls: [...BROWSER_EXTENSION_SCRIPT_URLS],
    beforeSend: (event, hint) => {
      const isUnhandledRejection = isGlobalUnhandledRejection(event);
      // A console, automation or injected script that throws is not a
      // Paperclip error. Only uncaught errors qualify: an error Paperclip code
      // captures itself is reported whatever its stack holds.
      if (isGlobalOnError(event) && isInjectedPageScriptError(event)) return null;
      if (
        isUnhandledRejection
        && (
          isIntentionalAbortReason(hint.originalException)
          // The app handled this network failure. An outside `fetch` wrapper
          // dropped another promise that carries the same value.
          || isApiFetchNetworkFailure(hint.originalException)
          || isPostHogRequestTimeout(hint.originalException)
          || isInjectedPageScriptError(event)
        )
      ) {
        takeRejectionEventSnapshot(classifyRejectionReason(hint.originalException));
        return null;
      }
      // Global handlers do not pass through our React boundaries. Give their
      // reports the same bounded document state, without URLs or breadcrumbs.
      // Preserve a boundary's earlier snapshot across the asynchronous queue.
      try {
        event.contexts = {
          ...event.contexts,
          browser_state: event.contexts?.browser_state ?? readBrowserErrorState(),
          page_lifecycle: event.contexts?.page_lifecycle ?? readPageLifecycle(),
        };
        event.tags = {
          ...event.tags,
          browser_build_mode: import.meta.env.DEV ? "development" : "production",
        };
        // A plugin UI module runs from a random `blob:` URL. Name the plugin
        // whose module holds the innermost such frame, never the URL.
        const pluginModule = readPluginModuleOrigin(event.exception?.values);
        if (pluginModule) event.tags.browser_plugin_module = pluginModule;
        // A lazy chunk that failed to load normally reloads the page. Record
        // which recovery step gave up, so a report shows why it still surfaced.
        const chunkReload = readChunkLoadRecoveryOutcome(hint.originalException);
        if (chunkReload) event.tags.browser_chunk_reload = chunkReload;
        const priorChunkReload = readChunkLoadRecoveryPriorOutcome(hint.originalException);
        if (priorChunkReload) event.tags.browser_chunk_reload_prior = priorChunkReload;
        if (isGlobalOnError(event)) {
          event.tags.browser_thrown_kind = classifyThrownValue(hint.originalException);
        }
        if (isUnhandledRejection) {
          // The SDK supplies the rejected value directly. Classify without
          // reading object properties, coercing strings, or copying its value.
          const kind = classifyRejectionReason(hint.originalException);
          event.tags.browser_rejection_kind = kind;
          if (kind === "object") {
            // A stackless network error carries no caller. Record who started
            // the request, as an enum, and whether another script wraps fetch.
            event.tags.browser_fetch_initiator = readFetchInitiator(hint.originalException);
            const wrapper = readFetchWrapperState();
            if (wrapper) event.tags.browser_fetch_wrapper = wrapper;
          }
          // Whether the browser or a script dispatched the event, and which
          // promise implementation carried it. Without a stack these are the
          // remaining attribution facts for an `undefined` rejection.
          const rejection = takeRejectionEventSnapshot(kind);
          if (rejection) {
            event.tags.browser_rejection_event = rejection.trusted ? "trusted" : "synthetic";
            event.contexts.rejection_event = rejection;
          }
        }
      } catch {
        // Diagnostics must not replace or discard the original error.
      }
      return event;
    },
    integrations: (defaults) =>
      defaults.filter(
        (integration) => integration.name !== "HttpContext" && integration.name !== "Breadcrumbs",
      ),
  };
}
