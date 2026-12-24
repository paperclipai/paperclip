// Vendor-neutral server error-reporter hook.
//
// An operator or hosting wrapper may register an external error reporter
// before the server entry point loads (for example via Node's `--import`
// preload flag) so startup and import-time failures are captured externally
// without initializing the built-in fallback reporter.
//
// Registration lives on `globalThis[SERVER_ERROR_REPORTER_SYMBOL]` using
// `Symbol.for("paperclip.serverErrorReporter")` so preload modules that cannot
// import this file directly can register against the exact same slot.

import type { HeartbeatRunStatus } from "@paperclipai/shared";
import type { RunFailureDiagnostics } from "./services/run-failure-diagnostics.js";
import type { TaskCreationProvenance } from "./services/task-creation-provenance.js";

export const SERVER_ERROR_REPORTER_SYMBOL = Symbol.for("paperclip.serverErrorReporter");

export interface ServerErrorRunReference {
  runId: string;
  companyId?: string;
  agentId?: string;
  includeCreationProvenance?: boolean;
}

export interface ServerErrorRunLinks {
  companyId: string;
  companyPrefix: string;
  agentId: string;
  taskId: string | null;
  taskIdentifier: string | null;
  creationProvenance?: TaskCreationProvenance;
}

export type ServerErrorRunLinkResolver = (
  reference: ServerErrorRunReference,
) => Promise<ServerErrorRunLinks | null>;

/**
 * The diagnostic values reported with a terminal run-failure event.
 * `errorCode` is `null` when the run holds no error code.
 */
export interface ServerRunFailureEvent {
  taskId: string | null;
  companyId?: string;
  agentId?: string;
  /** The `heartbeat_runs` row id. */
  runId: string;
  /** The redacted error message. */
  errorMessage: string;
  /** The run's error code, or `null` when the run holds none. */
  errorCode: string | null;
  /** The agent's adapter type, or `"unknown"` when the agent row is absent. */
  agentAdapter: string;
  /** The run status that triggered this report. */
  runStatus: HeartbeatRunStatus;
  failureSource?: "task_interruption";
  /** A task-state event's observed run error code. It is a tag, not a fingerprint part. */
  runErrorCode?: string | null;
  /** Bounded, redacted diagnostics selected by the run failure reporter. */
  diagnostics?: RunFailureDiagnostics;
  /** Recorded process exit evidence, when available. Validated before capture. */
  exitCode?: number | null;
  signal?: string | null;
}

export type ServerTaskInterruptionFailureEvent = Pick<
  ServerRunFailureEvent,
  "companyId" | "agentId" | "taskId" | "runId" | "runStatus" | "agentAdapter" | "runErrorCode"
> & { intentId: string | null };

export interface ServerErrorReporter {
  ready?: Promise<void>;
  captureException(error: unknown, reference?: ServerErrorRunReference): void;
  captureRunFailure?(event: ServerRunFailureEvent): boolean;
  captureTaskInterruptionFailure?(event: ServerTaskInterruptionFailureEvent): string | null;
  setRunLinkResolver?(resolver: ServerErrorRunLinkResolver | null): void;
  flush?(timeoutMs?: number): Promise<void>;
}

const globalRegistry = globalThis as Record<symbol, unknown>;

export function registerServerErrorReporter(reporter: ServerErrorReporter | null): void {
  if (reporter === null) {
    delete globalRegistry[SERVER_ERROR_REPORTER_SYMBOL];
    return;
  }
  globalRegistry[SERVER_ERROR_REPORTER_SYMBOL] = reporter;
}

export function getRegisteredServerErrorReporter(): ServerErrorReporter | null {
  const candidate = globalRegistry[SERVER_ERROR_REPORTER_SYMBOL];
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof (candidate as Partial<ServerErrorReporter>).captureException === "function"
  ) {
    return candidate as ServerErrorReporter;
  }
  return null;
}

/**
 * Safely observe a value returned by an external reporter callback. If the
 * callback returned a Promise or thenable (for example an `async` method
 * satisfying a `void` signature), attach a rejection handler so an async
 * failure is logged instead of surfacing as an unhandled promise rejection.
 * Returns `true` when `result` was a thenable.
 */
export function guardExternalReporterResult(result: unknown, operation: string): boolean {
  if (result !== null && (typeof result === "object" || typeof result === "function")) {
    const then = (result as PromiseLike<unknown>).then;
    if (typeof then === "function") {
      void Promise.resolve(result).catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`[paperclip] External error reporter ${operation} rejected`, err);
      });
      return true;
    }
  }
  return false;
}
