// Optional Sentry error monitoring for the server process.
//
// Activated only when the backend DSN resolves to a value — see
// `resolveSentryDsns` in `sentry-dsn.ts` for the precedence between
// `SENTRY_DSN_BACKEND` and the legacy `SENTRY_DSN` fallback. When it
// resolves to `null`, no Sentry package is loaded at all.
//
// The import is dynamic and the package is an optional runtime dependency —
// operators who want server-side error monitoring install `@sentry/node`
// themselves. That keeps Sentry off the default dependency graph and avoids
// forcing a lockfile bump for an opt-in feature. This gate mirrors the
// OpenTelemetry gate in `instrumentation.ts`.
//
// OpenTelemetry keeps ownership of trace setup: the initializer passes
// `skipOpenTelemetrySetup: true` and `tracesSampleRate: 0`, so this module
// adds error monitoring only and starts no span or trace behavior of its
// own.
//
// `serverName`: the initializer sets this to the host name of the process,
// with `os.hostname()`. The `@sentry/node` client already falls back to the
// same host name when the caller omits this option, so this line makes an
// existing default explicit instead of changing captured event content. An
// explicit value stays correct if a future SDK version changes its default.
//
// An operator can still send a different value in place of the host name.
// When the environment variable `SENTRY_NAME` holds a non-empty string, the
// initializer uses that value instead. This keeps the same order the
// `@sentry/node` client itself uses when the caller omits `serverName`.
//
// Default-integration privacy note: `sendDefaultPii: false` filters values
// by name, inside the `RequestData` integration only. Three other default
// integrations copy raw values past that filter, so the initializer removes
// or narrows them with built-in Sentry options — no custom filter code:
//   - `Console` turns a `console.*` call into a breadcrumb with the raw
//     arguments. The initializer drops it.
//   - `ContextLines` reads local source lines around each stack frame off
//     the host disk. The initializer drops it.
//   - `Http` records a breadcrumb for each outbound request, with its URL
//     and query string. The initializer keeps the integration (`RequestData`
//     and request isolation need it) and turns the breadcrumb off with the
//     integration's own `breadcrumbs` option.
//
// A failed secret-sensitive request (chat setup, provider webhooks, MCP,
// company observability settings, and similar routes) reports only the
// generic `Secret-sensitive request failed` error, with its own stack and
// default grouping. `SecretSensitiveRequestError` adds `secret_route_family`,
// `http_method`, `http_status` and `error_kind` tags, optional `errno_code`
// and `db_error_code` tags (a Node errno name or a SQLSTATE), and a
// `secret_sensitive_request` context. The context holds the matched Express
// route definition and up to eight complete V8 frames from the original
// stack. Every value is a closed label, a bounded number, or a code-shaped
// string; anything else is dropped. The event never carries the request
// URL, query, body, headers, or the original error name or message.
//
// `onUnhandledRejectionIntegration` defaults to `mode: "warn"`, which
// registers a `process.on("unhandledRejection")` listener. Node cancels its
// own crash-on-unhandled-rejection behavior when any listener is registered.
// The server relies on that crash today, so the initializer passes
// `mode: "strict"`: Sentry still captures the event, then exits the process,
// so the existing crash-and-restart behavior stays.
//
// When another loader already started a Sentry client in this process, the
// bootstrap leaves that client in place and starts no second one. See the
// check in `bootstrapSentry` and `doc/observability.md`.
//
// `beforeSend` adds run navigation links, then bounded provenance for the
// dynamic-import-callback error — see `sentry-dynamic-import-provenance.ts`.
//
// Before it imports the package, the bootstrap checks the installed
// `@sentry/node` version against the exact version this manifest's
// `peerDependencies` declares — the same audited version documented in
// `doc/observability.md`. A missing or a mismatched version logs one
// diagnostic and leaves the server running without error monitoring; it
// never throws. This gate mirrors the OpenTelemetry gate in
// `instrumentation.ts`.

import os from "node:os";
import { AdapterStopTimeoutError } from "./services/adapter-stop-timeout.js";
import { SecretSensitiveRequestError } from "./middleware/secret-sensitive-request-error.js";
import { storageFailureDiagnosticsFor } from "./storage/failure-diagnostics.js";
import { oauthProviderFailureDiagnosticsFor } from "./services/tool-access/oauth/provider-failure-diagnostics.js";
import { directoryMergeLockTimeoutDiagnosticsFor } from "@paperclipai/adapter-utils/directory-merge-lock-diagnostics";
import { readBuildCommit } from "./build-commit.js";
import { checkExactPeerVersions } from "./peer-version-check.js";
import {
  getRegisteredServerErrorReporter,
  guardExternalReporterResult,
  type ServerRunFailureEvent,
  type ServerTaskInterruptionFailureEvent,
} from "./error-reporter.js";
import { resolveSentryDsns } from "./sentry-dsn.js";
import { readRunFailureReportingMode } from "./sentry-run-failure-policy.js";
import { addSentryRunLinks, type SentryRunReference } from "./sentry-links.js";
import { addDynamicImportProvenance, type ProvenanceHint } from "./sentry-dynamic-import-provenance.js";
import { redactSensitiveText } from "./redaction.js";
import { redactCredentialQueryParameters, stripSecretBearingUrlParts } from "./credential-names.js";

const externalReporterAtLoad = getRegisteredServerErrorReporter();
const { backend: dsn, legacyFallbackUsed } = externalReporterAtLoad
  ? { backend: null, legacyFallbackUsed: false }
  : resolveSentryDsns();

if (legacyFallbackUsed) {
  // eslint-disable-next-line no-console
  console.warn(
    "[paperclip] SENTRY_DSN_FRONTEND or SENTRY_DSN_BACKEND is not set. " +
      "The server uses the legacy SENTRY_DSN value for the affected " +
      "component. Set SENTRY_DSN_FRONTEND and SENTRY_DSN_BACKEND to send " +
      "each component to its own Sentry project.",
  );
}

/** Event-local context accepted by the optional Sentry package. */
interface SentryCaptureContext {
  tags: Record<string, string>;
  contexts: Record<string, Record<string, unknown>>;
  fingerprint: string[];
}

/** The subset of the `@sentry/node` client surface this gate calls. */
interface SentryHandle {
  captureException(error: unknown, context?: SentryCaptureContext): string;
  close(timeout?: number): Promise<boolean>;
}

let sentryHandle: SentryHandle | null = null;
let shutdownPromise: Promise<void> | null = null;

/**
 * Resolves once the Sentry SDK has started, or once bootstrap has failed and
 * logged, or at once when the backend DSN resolves to `null`. No caller
 * needs to await this before calling `captureException` — it is a no-op
 * until ready — but `index.ts` awaits it at startup so the first real error
 * has a live client.
 */
export const sentryReady: Promise<void> = externalReporterAtLoad
  ? Promise.resolve(externalReporterAtLoad.ready).catch((err) => {
      // eslint-disable-next-line no-console
      console.warn("[paperclip] External error reporter ready promise rejected; continuing.", err);
    })
  : dsn
    ? bootstrapSentry(dsn)
    : Promise.resolve();

/**
 * Report an error to Sentry. A no-op before the gate opens, when the gate
 * never opens (the backend DSN resolves to `null`), or when bootstrap
 * failed. Never throws — observability must not change control flow.
 */
export function captureException(error: unknown, reference?: SentryRunReference): void {
  const external = getRegisteredServerErrorReporter();
  if (external) {
    try {
      const result: unknown = external.captureException(error, reference);
      guardExternalReporterResult(result, "captureException");
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] External error reporter captureException failed", err);
    }
    return;
  }
  if (!sentryHandle) return;
  try {
    const tags = reference ? {
      run_id: reference.runId,
      ...(reference.companyId ? { company_id: reference.companyId } : {}),
      ...(reference.agentId ? { agent_id: reference.agentId } : {}),
    } : {};
    const storageFailure = storageFailureDiagnosticsFor(error);
    const lockTimeout = directoryMergeLockTimeoutDiagnosticsFor(error);
    const oauthProviderFailure = oauthProviderFailureDiagnosticsFor(error);
    if (error instanceof AdapterStopTimeoutError) {
      // Event-local, fixed-shape context: no ambient scope or raw error fields.
      const exception = new Error(error.message);
      exception.stack = error.stack;
      sentryHandle.captureException(exception, {
        tags: { ...tags, error_code: "adapter_stop_unconfirmed" },
        contexts: { adapter_stop: { ...error.diagnostics } },
        fingerprint: ["{{ default }}"],
      });
    } else if (error instanceof SecretSensitiveRequestError) {
      // The sanitized error keeps its generic message, stack and default
      // grouping. Only its fixed-shape diagnostics are added.
      const diagnostics = error.diagnostics;
      sentryHandle.captureException(error, {
        tags: {
          ...tags,
          secret_route_family: diagnostics.routeFamily,
          http_method: diagnostics.method,
          http_status: String(diagnostics.status),
          error_kind: diagnostics.errorKind,
          ...(diagnostics.errnoCode ? { errno_code: diagnostics.errnoCode } : {}),
          ...(diagnostics.databaseErrorCode ? { db_error_code: diagnostics.databaseErrorCode } : {}),
        },
        contexts: { secret_sensitive_request: { ...diagnostics, originFrames: [...diagnostics.originFrames] } },
        fingerprint: ["{{ default }}"],
      });
    } else if (storageFailure) {
      // The original error keeps its default grouping; only the normalized
      // record is added, never the provider's request or response.
      sentryHandle.captureException(error, {
        tags: { ...tags, storage_operation: storageFailure.operation, storage_error_code: storageFailure.errorCode },
        contexts: { storage_failure: { ...storageFailure } },
        fingerprint: ["{{ default }}"],
      });
    } else if (lockTimeout) {
      // Holder evidence distinguishes contention from a stuck owner. The
      // allowlisted record omits the owner's process id.
      sentryHandle.captureException(error, {
        tags: { ...tags, error_code: "workspace_restore_lock_timeout" },
        contexts: { directory_merge_lock: { ...lockTimeout } },
        fingerprint: ["{{ default }}"],
      });
    } else if (oauthProviderFailure) {
      sentryHandle.captureException(error, {
        tags: {
          ...tags,
          oauth_operation: oauthProviderFailure.operation,
          oauth_provider_status: String(oauthProviderFailure.httpStatus),
          ...(oauthProviderFailure.providerError ? { oauth_provider_error: oauthProviderFailure.providerError } : {}),
          ...(oauthProviderFailure.responseBody ? { oauth_provider_response: oauthProviderFailure.responseBody } : {}),
          ...(oauthProviderFailure.responseContentType ? { oauth_provider_content_type: oauthProviderFailure.responseContentType } : {}),
          ...(oauthProviderFailure.connector ? { oauth_connector: oauthProviderFailure.connector } : {}),
        },
        contexts: { oauth_provider_failure: { ...oauthProviderFailure } },
        fingerprint: ["{{ default }}"],
      });
    } else if (reference) {
      sentryHandle.captureException(error, { tags, contexts: {}, fingerprint: ["{{ default }}"] });
    } else {
      sentryHandle.captureException(error);
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] Sentry captureException failed", err);
  }
}

/** The run status values that mark a run as a genuine terminal failure. */
export type RunFailureStatus = "failed" | "timed_out" | "cancelled";

/**
 * The diagnostic values `captureRunFailure` sends with a terminal-failure
 * event. `errorCode` is `null` when the run holds no error code.
 */
export type RunFailureEvent = ServerRunFailureEvent;

function normalizeRunExitCode(value: unknown): number | null {
  // Match the persisted PostgreSQL integer. Do not coerce adapter-supplied text.
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= -2147483648 &&
    value <= 2147483647
    ? value
    : null;
}

function normalizeRunSignal(value: unknown): string | null {
  if (value == null) return null;
  // Only host signal constants may leave the process; arbitrary adapter text
  // can contain output or credentials even when stored in the signal column.
  return typeof value === "string" && Object.hasOwn(os.constants.signals, value)
    ? value
    : "unknown";
}

/**
 * Report one terminal run failure to Sentry. A no-op before the gate opens
 * or when the gate never opens. Never throws — observability must not
 * change run control flow.
 *
 */
export function captureRunFailure(event: RunFailureEvent): boolean {
  if (readRunFailureReportingMode() === "off") return false;
  const external = getRegisteredServerErrorReporter();
  if (external) {
    if (!external.captureRunFailure) return false;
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
  return captureRunFailureEvent(event) !== null;
}

function captureRunFailureEvent(event: RunFailureEvent): string | null {
  if (!sentryHandle || readRunFailureReportingMode() === "off") return null;
  const handle = sentryHandle;
  try {
    const errorCode = event.errorCode ?? "unknown";
    // Sentry's async scope isolation is absent when OTel setup is skipped.
    // A withScope mutation can then persist into unrelated later captures.
    // Pass these fields on this event only; do not mutate the ambient scope.
    const diagnostics = event.diagnostics;
    // An error that opts in with `groupsUncodedCause` names the failure when the
    // deepest cause has no code at all; that cause stays in the exception chain.
    const deepestException = diagnostics?.exceptions.at(-1);
    const coveringCode = deepestException && deepestException.code === undefined
      ? diagnostics?.exceptions.findLast(entry => entry.groupsUncodedCause)?.code : undefined;
    const rootCodeCandidate = diagnostics?.execution.originalFailureCode ??
      deepestException?.code ?? coveringCode;
    const rootErrorCode = typeof rootCodeCandidate === "string" && /^[a-zA-Z][a-zA-Z0-9_]{1,99}$/.test(rootCodeCandidate)
      ? rootCodeCandidate : undefined;
    const runErrorCode = typeof event.runErrorCode === "string" && /^[a-zA-Z][a-zA-Z0-9_]{1,99}$/.test(event.runErrorCode)
      ? event.runErrorCode : undefined;
    // Without a usable root code, unrelated failures that share the error code,
    // adapter and phase would collapse into one group. Fall back to the root
    // exception's class name plus its HTTP status or numeric code. These are
    // bounded values; the message stays out of the fingerprint.
    const rootFallback: string[] = [];
    const rootException = diagnostics?.exceptions.at(-1);
    if (!rootErrorCode && rootException) {
      if (typeof rootException.name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/.test(rootException.name)) {
        rootFallback.push(`exception:${rootException.name}`);
      }
      if (rootException.status !== undefined) rootFallback.push(`status:${rootException.status}`);
      else if (typeof rootException.code === "string" && /^-?[0-9]{1,10}$/.test(rootException.code)) {
        rootFallback.push(`code:${rootException.code}`);
      }
    }
    // A native turn failure's runner-issued code is closed vocabulary. Without
    // it, every unclassified native turn failure shares one group.
    const runnerCodeCandidate = diagnostics?.provider.runnerFailureCode;
    const runnerFailureCode = typeof runnerCodeCandidate === "string" && runnerCodeCandidate !== "unrecognized" &&
      /^[a-z][a-z0-9_]{1,99}$/.test(runnerCodeCandidate) ? runnerCodeCandidate : undefined;
    const phase = diagnostics?.execution.failurePhase;
    const failurePhase = phase === "setup" || phase === "execute" ? phase : undefined;
    const contexts: Record<string, Record<string, unknown>> = {};
    if (event.companyId && event.agentId) {
      const runPath = `/api/heartbeat-runs/${encodeURIComponent(event.runId)}`;
      contexts.paperclip = {
        schemaVersion: 1,
        companyId: event.companyId,
        agentId: event.agentId,
        runPath,
        eventsPath: `${runPath}/events`,
        logPath: `${runPath}/log`,
        ...(event.taskId ? { taskPath: `/api/issues/${encodeURIComponent(event.taskId)}` } : {}),
      };
      try {
        const base = new URL(process.env.PAPERCLIP_PUBLIC_URL ?? "");
        if ((base.protocol === "https:" || base.protocol === "http:") &&
            !base.username && !base.password && !base.search && !base.hash && base.pathname === "/") {
          contexts.paperclip.runUrl = new URL(runPath, base).href;
          contexts.paperclip.eventsUrl = new URL(`${runPath}/events`, base).href;
          contexts.paperclip.logUrl = new URL(`${runPath}/log`, base).href;
        }
      } catch {}
    }
    if (diagnostics) {
      contexts.run_execution = { ...diagnostics.execution, truncatedFields: diagnostics.truncatedFields };
      if (Object.keys(diagnostics.adapter).length) contexts.adapter_failure = diagnostics.adapter;
      if (Object.keys(diagnostics.provider).length) contexts.provider_failure = diagnostics.provider;
      diagnostics.exceptions.forEach(({ name, code, status, requestId }, index) => {
        contexts[`run_exception_${index}`] = { name, code, status, requestId };
      });
    }
    // Rebuild only sanitized exception fields. Passing a raw SDK Error can
    // serialize its request/response, headers, or other enumerable properties.
    let cause: Error | undefined;
    for (const entry of [...(diagnostics?.exceptions ?? [])].reverse()) {
      const error: Error = new Error(entry.message ?? event.errorMessage, cause ? { cause } : undefined);
      error.name = entry.name ?? "Error";
      error.stack = entry.stack;
      cause = error;
    }
    const exception = cause ?? new Error(event.errorMessage);
    if (!cause) {
      // A saved adapter result is not a thrown Error. Do not pretend that the
      // reporter's own stack is the failure location.
      exception.stack = typeof diagnostics?.adapter.stackPreview === "string"
        ? diagnostics.adapter.stackPreview : undefined;
    }
    return handle.captureException(exception, {
      tags: {
        event_kind: "run_failure",
        ...(event.failureSource ? { failure_source: event.failureSource } : {}),
        ...(rootErrorCode ? { root_error_code: rootErrorCode } : {}),
        ...(runErrorCode ? { run_error_code: runErrorCode } : {}),
        ...(failurePhase ? { failure_phase: failurePhase } : {}),
        run_id: event.runId,
        ...(event.taskId ? { task_id: event.taskId } : {}),
        ...(event.companyId ? { company_id: event.companyId } : {}),
        ...(event.agentId ? { agent_id: event.agentId } : {}),
        error_code: errorCode,
        agent_adapter: event.agentAdapter,
        run_status: event.runStatus,
      },
      contexts: {
        ...contexts,
        run_failure: {
          taskId: event.taskId,
          runId: event.runId,
          errorMessage: event.errorMessage,
          errorCode,
          agentAdapter: event.agentAdapter,
          exitCode: normalizeRunExitCode(event.exitCode),
          signal: normalizeRunSignal(event.signal),
        },
      },
      fingerprint: [errorCode, event.agentAdapter, ...(failurePhase ? [failurePhase] : []), ...(rootErrorCode ? [rootErrorCode] : rootFallback),
        ...(runnerFailureCode ? [`runner:${runnerFailureCode}`] : [])],
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[paperclip] Sentry captureRunFailure failed", err);
    return null;
  }
}

const reportedTaskInterruptions = new Set<string>();
const MAX_REPORTED_TASK_INTERRUPTIONS = 1_000;
const TASK_INTERRUPTION_DELIVERY_RETRY_MS = 60_000;
const pendingTaskInterruptions = new Map<string, { eventId: string; retryAt: number }>();
const pendingTaskInterruptionEvents = new Map<string, string>();

function forgetPendingTaskInterruption(key: string) {
  const pending = pendingTaskInterruptions.get(key);
  if (pending && pending.eventId && pendingTaskInterruptionEvents.get(pending.eventId) === key) {
    pendingTaskInterruptionEvents.delete(pending.eventId);
  }
  pendingTaskInterruptions.delete(key);
}

function recordReportedTaskInterruption(key: string) {
  reportedTaskInterruptions.add(key);
  if (reportedTaskInterruptions.size > MAX_REPORTED_TASK_INTERRUPTIONS) {
    reportedTaskInterruptions.delete(reportedTaskInterruptions.values().next().value!);
  }
}

function confirmTaskInterruptionDelivery(eventId: string | undefined, statusCode: number | undefined) {
  if (!eventId || statusCode === undefined || statusCode < 200 || statusCode >= 300) return;
  const key = pendingTaskInterruptionEvents.get(eventId);
  if (!key) return;
  forgetPendingTaskInterruption(key);
  recordReportedTaskInterruption(key);
}

export function captureTaskInterruptionFailure(event: ServerTaskInterruptionFailureEvent): void {
  if (readRunFailureReportingMode() === "off") return;
  const key = JSON.stringify([event.companyId, event.taskId, event.runId, event.intentId]);
  if (reportedTaskInterruptions.has(key)) return;
  const now = Date.now();
  if ((pendingTaskInterruptions.get(key)?.retryAt ?? 0) > now) return;
  for (const [pendingKey, pending] of pendingTaskInterruptions) {
    if (pending.retryAt <= now) forgetPendingTaskInterruption(pendingKey);
  }
  const external = getRegisteredServerErrorReporter();
  if (external) {
    if (!external.captureTaskInterruptionFailure) return;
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
      forgetPendingTaskInterruption(key);
      recordReportedTaskInterruption(key);
    } else {
      pendingTaskInterruptions.set(key, { eventId: "", retryAt: now + TASK_INTERRUPTION_DELIVERY_RETRY_MS });
      if (pendingTaskInterruptions.size > MAX_REPORTED_TASK_INTERRUPTIONS) {
        forgetPendingTaskInterruption(pendingTaskInterruptions.keys().next().value!);
      }
    }
    return;
  }
  const eventId = captureRunFailureEvent({
    companyId: event.companyId,
    agentId: event.agentId,
    taskId: event.taskId,
    runId: event.runId,
    runStatus: event.runStatus,
    agentAdapter: event.agentAdapter,
    errorMessage: "Couldn’t finish this attempt. Your message is saved.",
    errorCode: "task_attempt_failed",
    failureSource: "task_interruption",
    runErrorCode: event.runErrorCode,
  });
  if (!eventId) return;
  pendingTaskInterruptions.set(key, { eventId, retryAt: now + TASK_INTERRUPTION_DELIVERY_RETRY_MS });
  pendingTaskInterruptionEvents.set(eventId, key);
  if (pendingTaskInterruptions.size > MAX_REPORTED_TASK_INTERRUPTIONS) {
    forgetPendingTaskInterruption(pendingTaskInterruptions.keys().next().value!);
  }
}

/**
 * Flush buffered events and close the Sentry client. Idempotent — concurrent
 * callers share one shutdown. A no-op when monitoring is off or bootstrap
 * failed.
 */
export function shutdownSentry(): Promise<void> {
  shutdownPromise ??= (async () => {
    await sentryReady;
    const external = getRegisteredServerErrorReporter();
    if (external?.flush) {
      try {
        await external.flush(5_000);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[paperclip] External error reporter flush failed", err);
      }
    }
    if (!sentryHandle) return;
    try {
      // Awaiting matters: the client flushes buffered events to Sentry
      // during close; exiting before it settles silently drops them.
      await sentryHandle.close(5_000);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] Sentry shutdown failed", err);
    }
  })();
  return shutdownPromise;
}

/**
 * The subset of the `@sentry/node` module surface the initializer needs to
 * build its options object. A structural type, not the real Sentry type —
 * the real type is unavailable at compile time because the package is an
 * optional runtime dependency (see the module comment above).
 */
interface SentryModuleLike {
  httpIntegration(options: { breadcrumbs: boolean }): { name: string };
  onUnhandledRejectionIntegration(options: { mode: "strict" }): { name: string };
}

/** The `Sentry.init` options this gate builds. */
export interface SentryInitOptions {
  dsn: string;
  release?: string;
  skipOpenTelemetrySetup: boolean;
  tracesSampleRate: number;
  sendDefaultPii: boolean;
  serverName: string;
  integrations: (defaults: Array<{ name: string }>) => Array<{ name: string }>;
  beforeSend: typeof enrichServerEvent;
}

type ServerEvent = Parameters<typeof addSentryRunLinks>[0] & Parameters<typeof addDynamicImportProvenance>[0];

/** The server's `beforeSend`: run navigation links, then dynamic-import provenance. */
export async function enrichServerEvent<T extends ServerEvent>(event: T, hint?: ProvenanceHint): Promise<T> {
  return scrubServerEventCredentials(await addDynamicImportProvenance(await addSentryRunLinks(event), hint));
}

const MAX_SCRUB_DEPTH = 8;

export function scrubSentryText(text: string): string {
  return redactCredentialQueryParameters(redactSensitiveText(text));
}

function scrubStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubSentryText(value);
  if (!value || typeof value !== "object" || depth >= MAX_SCRUB_DEPTH) return value;
  if (Array.isArray(value)) return value.map((entry) => scrubStrings(entry, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubStrings(entry, depth + 1)]));
}

interface ScrubbableEvent {
  message?: unknown;
  exception?: { values?: Array<{ value?: unknown }> };
  request?: { url?: unknown; query_string?: unknown };
  contexts?: unknown;
  extra?: unknown;
  tags?: unknown;
  breadcrumbs?: unknown;
}

export function scrubServerEventCredentials<T>(event: T): T {
  if (!event || typeof event !== "object") return event;
  const scrubbable = event as T & ScrubbableEvent;
  if (typeof scrubbable.message === "string") scrubbable.message = scrubSentryText(scrubbable.message);
  for (const value of scrubbable.exception?.values ?? []) {
    if (typeof value.value === "string") value.value = scrubSentryText(value.value);
  }
  if (scrubbable.request) {
    if (typeof scrubbable.request.url === "string") {
      scrubbable.request.url = stripSecretBearingUrlParts(scrubbable.request.url);
    }
    if (scrubbable.request.query_string !== undefined) delete scrubbable.request.query_string;
  }
  for (const key of ["contexts", "extra", "tags", "breadcrumbs"] as const) {
    if (scrubbable[key] !== undefined) scrubbable[key] = scrubStrings(scrubbable[key]);
  }
  return event;
}

/**
 * Build the `Sentry.init` options object. A pure function, split out from
 * `bootstrapSentry` so a test can call it with a real `@sentry/node` module
 * and assert the resolved integration list and the captured-event shape
 * against the true SDK, not a stand-in.
 */
export function buildSentryInitOptions(
  dsn: string,
  Sentry: SentryModuleLike,
): SentryInitOptions {
  return {
    dsn,
    release: process.env.SENTRY_RELEASE?.trim() || readBuildCommit() || undefined,
    skipOpenTelemetrySetup: true,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    beforeSend: enrichServerEvent,
    serverName: process.env.SENTRY_NAME || os.hostname(),
    integrations: (defaults: Array<{ name: string }>) => {
      const kept = defaults.filter(
        (integration) =>
          integration.name !== "Console" &&
          integration.name !== "ContextLines" &&
          integration.name !== "Http" &&
          integration.name !== "OnUnhandledRejection",
      );
      return [
        ...kept,
        // Keep the rest of the Http integration — RequestData and request
        // isolation need it — but turn the outbound breadcrumb off.
        Sentry.httpIntegration({ breadcrumbs: false }),
        // Keep today's crash-on-unhandled-rejection behavior. See the
        // module comment above for why the default mode cannot stay.
        Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
      ];
    },
  };
}

async function bootstrapSentry(dsn: string): Promise<void> {
  // Gate on the exact peer version before touching the dynamic import: a
  // package installed at the wrong version can still load and start, which
  // would silently invalidate the privacy audit `doc/observability.md`
  // records against one exact version. Checking first turns that into one
  // precise, fail-open diagnostic.
  const versionCheck = checkExactPeerVersions(["@sentry/node"]);
  if (!versionCheck.ok) {
    // eslint-disable-next-line no-console
    console.warn(
      "[paperclip] The backend Sentry DSN is set, but the @sentry/node " +
        "package is not installed, or is installed at an unsupported " +
        "version. Install the declared version of @sentry/node to enable " +
        "server error monitoring. Continuing without it.",
      versionCheck.detail,
    );
    return;
  }

  try {
    // Dynamic import so type-resolution doesn't require the package to be
    // installed unless the operator actually opts in.
    // @ts-ignore optional peer dep
    const Sentry = await import("@sentry/node");

    // Another loader may already have started a client in this process, for
    // example a `--require` or `--import` preload that does not register the
    // error-reporter hook. Copies of one SDK version share a global carrier,
    // so this check also sees a client that the CommonJS build started. A
    // second `init` would subscribe a second copy of the Http integration
    // to the server request channel. Each copy then wraps `server.emit`
    // again on every request, and the emit chain grows until the stack
    // overflows. Leave that client in place and do not report through a
    // client this module did not configure. The test is the same one the
    // SDK's `isEnabled()` makes: a client with a transport that `close()`
    // has not disabled.
    const runningClient = Sentry.getClient?.();
    if (runningClient?.getTransport?.() && runningClient.getOptions?.().enabled !== false) {
      // eslint-disable-next-line no-console
      console.warn(
        "[paperclip] The backend Sentry DSN is set, but a Sentry client is " +
          "already running in this process. The server does not start a " +
          "second client. To receive the server's own error reports, the " +
          "loader that started the client must register a reporter on " +
          'Symbol.for("paperclip.serverErrorReporter").',
      );
      return;
    }

    Sentry.init(buildSentryInitOptions(dsn, Sentry));

    Sentry.getClient?.()?.on("afterSendEvent", (event: { event_id?: string }, response?: { statusCode?: number }) => {
      confirmTaskInterruptionDelivery(event.event_id, response?.statusCode);
    });

    sentryHandle = {
      captureException: (...args) => Sentry.captureException(...args),
      close: (timeout) => Sentry.close(timeout),
    };
  } catch (err) {
    // The exact-version gate above already confirmed @sentry/node is
    // installed at the declared version, so only a load or init failure
    // after that point reaches this block.
    // eslint-disable-next-line no-console
    console.warn(
      "[paperclip] The backend Sentry DSN is set, and @sentry/node passed " +
        "the version check, but it failed to load or initialize. " +
        "Continuing without error monitoring.",
      err,
    );
  }
}
