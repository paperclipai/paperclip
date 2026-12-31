/**
 * Sandboxed Worker bootstrap for external adapter UI parsers.
 *
 * Security boundary: parser code runs inside a dedicated Web Worker with
 * network and DOM APIs explicitly disabled.  Communication uses a narrow
 * postMessage protocol (see {@link SandboxRequest} / {@link SandboxResponse}).
 *
 * When the board runs under its Content-Security-Policy, the worker loads
 * from a same-origin route whose response policy allows evaluating the
 * parser (see ADAPTER_PARSER_WORKER_PATH). Elsewhere (tests, Storybook) it is
 * created from an inline Blob URL.  On initialisation the main thread sends the parser source;
 * the bootstrap evaluates it in a scope where dangerous globals are shadowed
 * by `undefined`, then responds to parse requests.
 */

// ── Message protocol ────────────────────────────────────────────────────────

/** Messages sent from the main thread to the worker. */
export type SandboxRequest =
  | { type: "init"; source: string }
  | { type: "parse"; id: number; line: string; ts: string };

/** Messages sent from the worker back to the main thread. */
export type SandboxResponse =
  | { type: "ready" }
  | { type: "error"; message: string }
  | { type: "result"; id: number; entries: unknown[] };

// ── Worker bootstrap source ─────────────────────────────────────────────────


import { ADAPTER_PARSER_WORKER_BOOTSTRAP as WORKER_BOOTSTRAP, ADAPTER_PARSER_WORKER_PATH } from "@paperclipai/shared/adapter-parser-worker";
import { boardHasContentSecurityPolicy } from "@/lib/content-security-policy";

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Return the inline Worker bootstrap source.
 * Exported for testing (so test code can verify the lockdown behaviour).
 */
export function getWorkerBootstrapSource(): string {
  return WORKER_BOOTSTRAP;
}

/**
 * Create a sandboxed Web Worker from the inline bootstrap.
 * The caller must send an `init` message with the parser source before
 * sending parse requests.
 */
export function createSandboxedWorker(): Worker {
  if (boardHasContentSecurityPolicy()) return new Worker(ADAPTER_PARSER_WORKER_PATH);
  const blob = new Blob([WORKER_BOOTSTRAP], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  try {
    return new Worker(url);
  } finally {
    // Revoke after construction; the Worker has already captured the Blob URL source.
    URL.revokeObjectURL(url);
  }
}
