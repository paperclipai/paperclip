export const TRANSCRIPT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * A history read that outlived `TRANSCRIPT_REQUEST_TIMEOUT_MS`. Like a 504 from
 * one slow endpoint, it carries the transient `TIMEOUT` code: callers retry and
 * then show readable copy with Retry, it does not mark the app offline, and it
 * is not a Sentry event. Server latency is observed in server traces instead.
 */
export class TranscriptReadTimeoutError extends Error {
  readonly code = "TIMEOUT";

  constructor() {
    super("Run history took too long to load. Retry to load it.");
    this.name = "TranscriptReadTimeoutError";
  }
}

/** Bound history reads, including body consumption, and release coalesced GETs
 * on timeout so Retry starts a fresh request. Late responses cannot commit. */
export function readTranscriptRequest<T>(request: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("History read cancelled", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      complete();
    };
    const onAbort = () => {
      finish(() => reject(new DOMException("History read cancelled", "AbortError")));
      controller.abort();
    };
    const timer = window.setTimeout(() => {
      finish(() => reject(new TranscriptReadTimeoutError()));
      controller.abort();
    }, TRANSCRIPT_REQUEST_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      request(controller.signal).then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
