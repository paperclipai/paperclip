// Vendor-neutral server error-reporter hook.
//
// An operator or hosting wrapper may register an external error reporter
// before the server entry point loads (for example via Node's `--import`
// preload flag) so startup and import-time failures are captured externally.
// When no external reporter is registered, every helper in this module is a
// safe no-op.
//
// Registration lives on `globalThis[SERVER_ERROR_REPORTER_SYMBOL]` using
// `Symbol.for("paperclip.serverErrorReporter")` so preload modules that cannot
// import this file directly can register against the exact same slot.

import type { HeartbeatRunStatus } from "@paperclipai/shared";
import type { RunFailureDiagnostics } from "./services/run-failure-diagnostics.js";
import type { TaskCreationProvenance } from "./services/task-creation-provenance.js";

export const SERVER_ERROR_REPORTER_SYMBOL = Symbol.for("paperclip.serverErrorReporter");

export type RunFailureStatus = "failed" | "timed_out" | "cancelled";
export type RunFailureReportingMode = "off" | "unexpected" | "all";

export interface ServerErrorRunReference {
  runId: string;
  companyId?: string;
  agentId?: string;
  includeCreationProvenance?: boolean;
}

/**
 * Bounded, redacted diagnostics that an error's owning module selects for a
 * server error report. An external reporter may map `tags` to searchable
 * labels and `contexts` to structured event data. Values never carry
 * credentials, provider response bodies, or other free-form remote text.
 */
export interface ServerErrorReportDiagnostics {
  tags?: Readonly<Record<string, string>>;
  contexts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** The optional second argument of `captureException`: a run reference, diagnostics, or both. */
export type ServerErrorCaptureReference =
  & ServerErrorReportDiagnostics
  & (ServerErrorRunReference | { runId?: undefined });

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

export type RunFailureEvent = ServerRunFailureEvent;

export type ServerTaskInterruptionFailureEvent = Pick<
  ServerRunFailureEvent,
  "companyId" | "agentId" | "taskId" | "runId" | "runStatus" | "agentAdapter" | "runErrorCode"
> & { intentId: string | null };

export interface ServerErrorReporter {
  ready?: Promise<void>;
  captureException(error: unknown, reference?: ServerErrorCaptureReference): void;
  captureRunFailure?(event: ServerRunFailureEvent): boolean;
  captureTaskInterruptionFailure?(event: ServerTaskInterruptionFailureEvent): string | null | void;
  setRunLinkResolver?(resolver: ServerErrorRunLinkResolver | null): void;
  flush?(timeoutMs?: number): Promise<void>;
}

const globalRegistry = globalThis as Record<symbol, unknown>;

const MAX_REPORTED_TASK_INTERRUPTIONS = 1_000;
const TASK_INTERRUPTION_DELIVERY_RETRY_MS = 60_000;
const reportedTaskInterruptions = new Set<string>();
const pendingTaskInterruptions = new Map<string, number>();

let shutdownPromise: Promise<void> | null = null;
let observedReady: { ready: Promise<void>; settled: Promise<void> } | null = null;

function resetInternalReporterState(): void {
  shutdownPromise = null;
  observedReady = null;
  reportedTaskInterruptions.clear();
  pendingTaskInterruptions.clear();
}

function observeReporterReady(reporter: ServerErrorReporter | null): Promise<void> {
  const ready = reporter?.ready;
  if (!ready) return Promise.resolve();
  if (observedReady?.ready === ready) return observedReady.settled;
  const settled = Promise.resolve(ready).catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("[paperclip] External error reporter ready promise rejected; continuing.", err);
  });
  observedReady = { ready, settled };
  return settled;
}

export function readRunFailureReportingMode(env: NodeJS.ProcessEnv = process.env): RunFailureReportingMode {
  const value = env.PAPERCLIP_RUN_FAILURE_REPORTING?.trim() || env.PAPERCLIP_SENTRY_RUN_FAILURES?.trim();
  return value === "unexpected" || value === "all" ? value : "off";
}

export function registerServerErrorReporter(reporter: ServerErrorReporter | null): void {
  resetInternalReporterState();
  if (reporter === null) {
    delete globalRegistry[SERVER_ERROR_REPORTER_SYMBOL];
    return;
  }
  globalRegistry[SERVER_ERROR_REPORTER_SYMBOL] = reporter;
  void observeReporterReady(reporter);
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

/**
 * Observe any preload-registered reporter's `ready` promise at module load
 * time so a rejection that occurs while other startup work (such as OTel
 * tracing bootstrap) is still pending never surfaces as an unhandled
 * rejection.
 */
export const serverErrorReporterReady: Promise<void> = observeReporterReady(
  getRegisteredServerErrorReporter(),
);

/**
 * Await the registered external error reporter's `ready` promise, if present.
 * Never rejects — startup continues if an external reporter fails to initialize.
 */
export function waitForServerErrorReporterReady(): Promise<void> {
  return observeReporterReady(getRegisteredServerErrorReporter());
}

/**
 * Report an unexpected server error to the registered external error reporter.
 * A safe no-op when no reporter is registered. Never throws.
 */
export function reportServerError(error: unknown, reference?: ServerErrorCaptureReference): void {
  const external = getRegisteredServerErrorReporter();
  if (!external) return;
  try {
    const result: unknown = external.captureException(error, reference);
    guardExternalReporterResult(result, "captureException");
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] External error reporter captureException failed", err);
  }
}

/**
 * Report one terminal run failure to the registered external error reporter.
 * A safe no-op when run-failure reporting is off or no reporter is registered.
 * Never throws.
 */
export function reportServerRunFailure(event: ServerRunFailureEvent): boolean {
  if (readRunFailureReportingMode() === "off") return false;
  const external = getRegisteredServerErrorReporter();
  if (!external?.captureRunFailure) return false;
  try {
    const result: unknown = external.captureRunFailure(event);
    if (guardExternalReporterResult(result, "captureRunFailure")) return false;
    return Boolean(result);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] External error reporter captureRunFailure failed", err);
    return false;
  }
}

function recordReportedTaskInterruption(key: string): void {
  reportedTaskInterruptions.add(key);
  if (reportedTaskInterruptions.size > MAX_REPORTED_TASK_INTERRUPTIONS) {
    reportedTaskInterruptions.delete(reportedTaskInterruptions.values().next().value!);
  }
}

/**
 * Report a task-interruption failure to the registered external error reporter
 * with bounded deduplication and retry throttling. A safe no-op when
 * run-failure reporting is off or no reporter is registered. Never throws.
 */
export function reportTaskInterruptionFailure(event: ServerTaskInterruptionFailureEvent): void {
  if (readRunFailureReportingMode() === "off") return;
  const external = getRegisteredServerErrorReporter();
  if (!external?.captureTaskInterruptionFailure) return;
  const key = JSON.stringify([event.companyId, event.taskId, event.runId, event.intentId]);
  if (reportedTaskInterruptions.has(key)) return;
  const now = Date.now();
  if ((pendingTaskInterruptions.get(key) ?? 0) > now) return;
  for (const [pendingKey, retryAt] of pendingTaskInterruptions) {
    if (retryAt <= now) pendingTaskInterruptions.delete(pendingKey);
  }
  let eventId: string | null = null;
  try {
    const result: unknown = external.captureTaskInterruptionFailure(event);
    if (
      !guardExternalReporterResult(result, "captureTaskInterruptionFailure") &&
      typeof result === "string" &&
      result.length > 0
    ) {
      eventId = result;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] External error reporter captureTaskInterruptionFailure failed", err);
  }
  if (eventId) {
    pendingTaskInterruptions.delete(key);
    recordReportedTaskInterruption(key);
  } else {
    pendingTaskInterruptions.set(key, now + TASK_INTERRUPTION_DELIVERY_RETRY_MS);
    if (pendingTaskInterruptions.size > MAX_REPORTED_TASK_INTERRUPTIONS) {
      pendingTaskInterruptions.delete(pendingTaskInterruptions.keys().next().value!);
    }
  }
}

/**
 * Register or clear the run-link resolver on the active external error
 * reporter so it can enrich run-scoped error events with navigation metadata.
 */
export function setServerErrorRunLinkResolver(resolver: ServerErrorRunLinkResolver | null): void {
  const external = getRegisteredServerErrorReporter();
  if (!external?.setRunLinkResolver) return;
  try {
    const result: unknown = external.setRunLinkResolver(resolver);
    guardExternalReporterResult(result, "setRunLinkResolver");
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] External error reporter setRunLinkResolver failed", err);
  }
}

/**
 * Flush buffered error events on the registered external error reporter.
 * Never throws.
 */
export async function flushServerErrors(timeoutMs = 5_000): Promise<void> {
  await waitForServerErrorReporterReady();
  const external = getRegisteredServerErrorReporter();
  if (!external?.flush) return;
  try {
    await external.flush(timeoutMs);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] External error reporter flush failed", err);
  }
}

/**
 * Idempotent shutdown flush for the registered external error reporter.
 * Concurrent callers share one flush promise.
 */
export function shutdownServerErrorReporter(timeoutMs = 5_000): Promise<void> {
  shutdownPromise ??= flushServerErrors(timeoutMs);
  return shutdownPromise;
}
