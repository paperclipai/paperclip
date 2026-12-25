// Vendor-neutral browser error event bus.
//
// Dispatches explicit UI and query errors as a `CustomEvent` on `window` so
// installed observability plugins can capture them alongside global
// `error` and `unhandledrejection` listeners.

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
