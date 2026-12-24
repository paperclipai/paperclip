import { and, or } from "drizzle-orm";
import { join, resolve } from "node:path";
import type { Db } from "@paperclipai/db";
import type {
  NativeExecutionInput,
  NativeSession,
} from "../../vendor/paperclip-runner/index.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import type { NativeExecutionLeaseRenewal } from "./native-execution-lease.js";
import {
  nativePostResultFailureCategory,
  type NativePostResultFailureCategory,
} from "./native-post-result-failure.js";
import type { PluginTaskDescription } from "../environment-task-runtime.js";
import { liveAppsForExecution } from "./live-assigned-mcp-tools.js";
import { usesLiveApps } from "./app-tool-contract.js";

export type ActiveNativeSession = {
  session: NativeSession;
  cancelRequested: boolean;
  admissionAbort?: AbortController;
  cancellationSettled?: Promise<void>;
  restartDetach?: Promise<void>;
};

export class NativeResultPendingFinalizationError extends Error {
  constructor() {
    super("native_result_pending_finalization");
    this.name = "NativeResultPendingFinalizationError";
  }
}

export class NativeCancellationPendingRecoveryError extends Error {
  constructor() {
    super("native_cancellation_pending_recovery");
    this.name = "NativeCancellationPendingRecoveryError";
  }
}

export class NativePostResultFailureError extends Error {
  readonly diagnostic: Readonly<{
    stage: "post_result_execution";
    category: NativePostResultFailureCategory;
    resultAlreadyAccepted: true;
  }>;

  constructor(error: unknown) {
    // Keep the existing control classification. These labels explain why its
    // failure write was rejected; they grant no finalization or retry authority.
    super("native_session_lease_lost");
    const category = nativePostResultFailureCategory(error);
    this.diagnostic = Object.freeze({ stage: "post_result_execution", category, resultAlreadyAccepted: true });
  }
}

export class NativeControllerDetachedForRestartError extends Error {
  readonly diagnostic?: Readonly<{ stage: "post_result_cleanup"; postExecutionCleanupFailed: boolean; renewalStopFailed: boolean }>;

  constructor(diagnostic?: { stage: "post_result_cleanup"; postExecutionCleanupFailed: boolean; renewalStopFailed: boolean }) {
    super("native_controller_detached_for_restart");
    this.name = "NativeControllerDetachedForRestartError";
    if (diagnostic) this.diagnostic = Object.freeze(diagnostic);
  }
}

export const activeNativeSessions = new Map<string, ActiveNativeSession>();
// Shutdown can race provider startup before onSession publishes its handle.
export const nativeRunsDetachingForRestart = new Map<string, symbol>();

/** Flushes a run's pending restart-recovery budget check when the controller
 * detaches it for another restart (its trace never finishes). */
export const nativeRunRecoveryFlushers = new Map<string, () => void>();

const prefetchedPluginTaskDescriptions = new Map<
  string,
  { taskId: string; promise: Promise<PluginTaskDescription | undefined> }
>();

/** Pre-starts a read-only plugin task `describe` right after environment
 * acquisition so it overlaps with `prepare_after_environment`, dispatch
 * admission, and coordinator claim. Fail-closed: the consumer validates
 * `taskId` and schema, and falls back to a fresh `describe` on any miss. */
export function prefetchPluginTaskDescriptionForRun(
  runId: string,
  taskId: string,
  promise: Promise<PluginTaskDescription | undefined>,
): void {
  const safePromise = promise.catch(() => undefined);
  prefetchedPluginTaskDescriptions.set(runId, { taskId, promise: safePromise });
}

export function clearPrefetchedPluginTaskDescriptionForRun(runId: string): void {
  prefetchedPluginTaskDescriptions.delete(runId);
}

export function takePrefetchedPluginTaskDescriptionForRun(
  runId: string,
  expectedTaskId: string | undefined,
): Promise<PluginTaskDescription | undefined> | undefined {
  const entry = prefetchedPluginTaskDescriptions.get(runId);
  if (!entry) return undefined;
  prefetchedPluginTaskDescriptions.delete(runId);
  if (!expectedTaskId || entry.taskId !== expectedTaskId) return undefined;
  return entry.promise;
}

type PrefetchedLiveAppsTools = Awaited<ReturnType<typeof liveAppsForExecution>>;

const prefetchedLiveAppsByRun = new Map<
  string,
  { digest: string; promise: Promise<PrefetchedLiveAppsTools> }
>();

function liveAppsPrefetchDigest(execution: NativeExecutionInput): string {
  return [
    execution.binding.companyId,
    execution.binding.agentId,
    execution.binding.issueId,
    execution.binding.runId,
    execution.provider.kind,
    execution.task.workMode,
    "runtimeContext" in execution ? execution.runtimeContext.aggregateDigest : "",
    "homeMode" in execution ? String(execution.homeMode ?? "") : "",
  ].join(":");
}

/** Pre-starts live-apps discovery (`liveAppsForExecution` + `discoverDirectTools`)
 * once `runtime_selection` has finalized `nativeExecution`, overlapping catalog
 * discovery with `dispatch_admission` and `native.coordinator.claim`. Any unused
 * or mismatched entry is closed cleanly so gateway sessions never leak. */
export function prefetchLiveAppsForRun(
  runId: string,
  db: Db,
  execution: NativeExecutionInput,
  options?: {
    createTools?: (db: Db, execution: NativeExecutionInput) => Promise<PrefetchedLiveAppsTools>;
  },
): void {
  if (!usesLiveApps(execution)) return;
  clearPrefetchedLiveAppsForRun(runId);
  const digest = liveAppsPrefetchDigest(execution);
  const createTools = options?.createTools ?? liveAppsForExecution;
  const promise = (async (): Promise<PrefetchedLiveAppsTools> => {
    let tools: PrefetchedLiveAppsTools;
    try {
      tools = await createTools(db, execution);
      if (!tools) return undefined;
      await tools.discoverDirectTools?.();
      return tools;
    } catch {
      tools?.close?.();
      return undefined;
    }
  })();
  prefetchedLiveAppsByRun.set(runId, { digest, promise });
}

export function clearPrefetchedLiveAppsForRun(runId: string): void {
  const entry = prefetchedLiveAppsByRun.get(runId);
  if (!entry) return;
  prefetchedLiveAppsByRun.delete(runId);
  void entry.promise.then((tools) => {
    tools?.close?.();
  }, () => undefined);
}

export function takePrefetchedLiveAppsForRun(
  runId: string,
  execution: NativeExecutionInput,
): Promise<PrefetchedLiveAppsTools> | undefined {
  const entry = prefetchedLiveAppsByRun.get(runId);
  if (!entry) return undefined;
  prefetchedLiveAppsByRun.delete(runId);
  if (entry.digest !== liveAppsPrefetchDigest(execution)) {
    void entry.promise.then((tools) => {
      tools?.close?.();
    }, () => undefined);
    return undefined;
  }
  return entry.promise;
}

// A restart must not cut authority rotation between archiving the previous
// runner state and authenticating its replacement. Keep the startup owner
// alive until onSession can detach it, or until startup itself has settled.
export type NativeSessionStartup = {
  promise: Promise<ActiveNativeSession | null>;
  resolve: (session: ActiveNativeSession | null) => void;
  stopRequested?: boolean;
  restartAdmissionPending?: boolean;
  cancellationSettled?: Promise<void>;
  governedWait?: boolean;
  priorRestartDetach?: symbol;
  leaseOwner?: string;
  executionLeaseRenewal?: NativeExecutionLeaseRenewal;
  providerPackSourceAbort: AbortController;
  /** A fresh claim whose preparation failed before any provider turn. */
  unstartedClaim?: { leaseOwner: string; attempt: number };
  /** A provider session handle was published; a turn may have followed it. */
  sessionPublished?: boolean;
  /** Restart recovery reattaches a provider that may already have worked. */
  providerWorkMayPrecede?: boolean;
  executionContext?: NativeExecutionContext;
  settled: Promise<void>;
  settle: () => void;
};
export const nativeSessionStartups = new Map<string, NativeSessionStartup>();

export function detachActiveNativeSessionForRestart(active: ActiveNativeSession) {
  active.restartDetach ??= active.session.detachControllerForRestart!();
  return active.restartDetach;
}

export async function waitForNativeSessionStartup(
  runId: string,
  timeoutError: () => Error = () => new Error("native_restart_startup_not_ready"),
  timeoutMs = 30_000,
) {
  const startup = nativeSessionStartups.get(runId);
  if (!startup) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      startup.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function detachNativeSessionsForRestart(
  runIds: readonly string[],
  leaseOwner?: string,
): Promise<{
  detachedRunIds: string[];
  inactiveRunIds: string[];
  unsupportedRunIds: string[];
  pendingRunIds: string[];
}> {
  const detachedRunIds: string[] = [];
  const inactiveRunIds: string[] = [];
  const unsupportedRunIds: string[] = [];
  const pendingRunIds: string[] = [];
  const restartDeadline = Date.now() + 30_000;
  const settlementDeadline = Date.now() + 20_000;
  for (const runId of new Set(runIds)) {
    // A governed stop already revoked new work and is collecting terminal
    // accounting. Give that exact owner a bounded chance to persist it before
    // fencing callbacks and relinquishing the runner. Timeout is not success.
    const settling = nativeSessionStartups.get(runId);
    if (settling?.governedWait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([settling.settled, new Promise<void>(resolve => {
          timer = setTimeout(resolve, Math.max(0, settlementDeadline - Date.now()));
        })]);
      } finally { clearTimeout(timer); }
    }
    if (leaseOwner !== undefined && nativeSessionStartups.get(runId)?.leaseOwner !== leaseOwner) {
      inactiveRunIds.push(runId);
      continue;
    }
    nativeRunsDetachingForRestart.set(runId, Symbol("native controller detach"));
    try { nativeRunRecoveryFlushers.get(runId)?.(); } catch { /* Diagnostics cannot change detach. */ }
    let active = activeNativeSessions.get(runId);
    if (!active) {
      // Only a startup registered before this fence may complete read-only
      // admission. It must publish its exact session for detachment; writes and
      // new turns remain revoked, including after the bounded wait expires.
      const startup = nativeSessionStartups.get(runId);
      if (startup && Date.now() >= restartDeadline) {
        pendingRunIds.push(runId);
        continue;
      }
      if (startup) startup.restartAdmissionPending = true;
      try {
        active = await waitForNativeSessionStartup(runId, undefined, Math.max(0, restartDeadline - Date.now())) ?? undefined;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "native_restart_startup_not_ready") throw error;
        pendingRunIds.push(runId);
        continue;
      } finally {
        if (startup) startup.restartAdmissionPending = false;
      }
    }
    if (!active) {
      inactiveRunIds.push(runId);
      continue;
    }
    const stopping = nativeSessionStartups.get(runId);
    if (stopping?.stopRequested || active.cancelRequested) {
      // Stop owns cancellation and final cleanup, including after publication.
      // A deadline leaves this run pending; it must not abort healthy adoption
      // or claim that the transport/cleanup owner has settled.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = stopping && await Promise.race([
          stopping.settled.then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), Math.max(0, restartDeadline - Date.now()));
          }),
        ]);
        (settled ? inactiveRunIds : pendingRunIds).push(runId);
      } finally { clearTimeout(timer); }
      continue;
    }
    if (active.session.detachControllerForRestart === undefined) {
      unsupportedRunIds.push(runId);
      continue;
    }
    await detachActiveNativeSessionForRestart(active);
    detachedRunIds.push(runId);
  }
  return { detachedRunIds, inactiveRunIds, unsupportedRunIds, pendingRunIds };
}
