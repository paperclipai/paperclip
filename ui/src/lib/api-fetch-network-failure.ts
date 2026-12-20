// Network failures that the app's own API client received.
//
// `apiFetch` (`ui/src/api/client.ts`) calls `window.fetch`. Browser extensions
// and other page scripts can replace `window.fetch` with a wrapper. Some of
// those wrappers make an extra promise from the real request, for example to
// log the response, and never handle a rejection on it. When the network drops,
// the real request rejects with the browser's `TypeError: Failed to fetch`. The
// app handles that value: queries retry it and the connection banner reports
// it. The wrapper's extra promise also rejects with the same value, and nothing
// handles it, so the browser raises an `unhandledrejection` for it.
//
// `apiFetch` marks each network-failure value it receives before the app's
// own handlers rethrow it. `beforeSend` in `sentry.ts` drops an unhandled
// rejection only when it carries one of these exact values. Other `Failed to
// fetch` errors with the same message are still reported, and so is an error
// that Paperclip code captures itself.
//
// The set holds the rejected values weakly and reads no property of them.

const failures = new WeakSet<object>();

/** Record a network failure that `apiFetch` received and passes to its caller. */
export function markApiFetchNetworkFailure(value: unknown): void {
  if (typeof value === "object" && value !== null) failures.add(value);
}

/** Whether `apiFetch` already received this exact network failure. */
export function isApiFetchNetworkFailure(value: unknown): boolean {
  return typeof value === "object" && value !== null && failures.has(value);
}
