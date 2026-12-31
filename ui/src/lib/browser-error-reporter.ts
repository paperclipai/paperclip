// Vendor-neutral browser error event bus.
//
// Dispatches explicit UI and query errors as a `CustomEvent` on `window` so
// installed observability plugins can capture them alongside global
// `error` and `unhandledrejection` listeners.

import {
  buildBrowserErrorContext,
  buildQueryErrorContext,
  startPageDiagnostics,
  type BrowserErrorDetails,
} from "./browser-error-context";

export const BROWSER_ERROR_EVENT = "paperclip:browser-error";

export interface BrowserErrorContext {
  tags?: Readonly<Record<string, string | undefined>>;
  contexts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  fingerprint?: readonly string[];
}

export interface BrowserErrorEventDetail {
  error: unknown;
  context?: BrowserErrorContext;
}

/**
 * Broadcast an explicit browser error on `window`. Never throws.
 */
export function reportBrowserError(error: unknown, context?: BrowserErrorContext): void {
  dispatchBrowserErrorEvent(error, context);
}

/**
 * Dispatch a cancelable `paperclip:browser-error` event on `window` and return
 * `true` if a listener called `preventDefault()` to claim exclusive handling.
 */
export function dispatchBrowserErrorEvent(error: unknown, context?: BrowserErrorContext): boolean {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") {
    return false;
  }
  try {
    const detail: BrowserErrorEventDetail = context ? { error, context } : { error };
    const event = new CustomEvent<BrowserErrorEventDetail>(BROWSER_ERROR_EVENT, {
      detail,
      cancelable: true,
    });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  } catch {
    return false;
  }
}

/**
 * Start vendor-neutral page lifecycle diagnostics (visibility, freeze/resume,
 * pagehide/pageshow) independently of any error-monitoring plugin so boundary
 * reports retain transition history. Safe no-op outside a browser; never throws.
 */
export function startBrowserPageDiagnostics(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  try {
    startPageDiagnostics();
  } catch {
    // Diagnostics must never break app startup.
  }
}

/**
 * Report a browser UI exception with sanitized, bounded context on the
 * `paperclip:browser-error` event bus. Never throws.
 */
export function reportBrowserException(error: unknown, details?: BrowserErrorDetails): void {
  let context: BrowserErrorContext | undefined;
  try {
    if (details) context = buildBrowserErrorContext(details);
  } catch {
    // Diagnostics must never replace the original exception or its recovery UI.
  }
  reportBrowserError(error, context);
}

/**
 * Report a failed query, grouped by its HTTP status and the static name of
 * its query key, on the `paperclip:browser-error` event bus. Never throws.
 */
export function reportQueryException(error: unknown, queryKey: readonly unknown[]): void {
  let context: BrowserErrorContext | undefined;
  try {
    context = buildQueryErrorContext(error, queryKey);
  } catch {
    // Diagnostics must never replace the original exception.
  }
  reportBrowserError(error, context);
}
