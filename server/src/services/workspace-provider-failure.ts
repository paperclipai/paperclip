import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  readWorkspaceOperationFailureReason,
  type PluginWorkspaceOperationFailureReason,
} from "@paperclipai/plugin-sdk";
import { HttpError } from "../errors.js";
import { findPluginWorkerUnavailableError, PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";

/**
 * How a `workspaceOperation` call failed.
 * - `worker_unavailable`: the worker was not running, so no request was sent.
 * - `timeout`: no reply arrived in time; the operation may still have run.
 * - `worker_exited`: the worker stopped with the call pending; the operation may have run.
 * - `transport`: any other failure before a reply; the outcome is unknown.
 * - `provider`: the provider replied with an error.
 */
export type WorkspaceProviderFailureKind = "worker_unavailable" | "timeout" | "worker_exited" | "transport" | "provider";

const INCOMPLETE = "Workspace storage operation is incomplete; retry the same workspace";

/** Core owns every message. Provider text and values never reach the run, the log or the API. */
const REASONS: Record<PluginWorkspaceOperationFailureReason, { message: string; retryable: boolean }> = {
  unsupported_operation: { retryable: false,
    message: "Workspace storage provider does not support this workspace operation" },
  configuration_unavailable: { retryable: false,
    message: "Workspace storage provider configuration is unavailable; an operator must fix it before retrying" },
  credential_unavailable: { retryable: false,
    message: "Workspace storage provider cannot use the project's Git credential; reconnect it before retrying" },
  storage_grant_unavailable: { retryable: false,
    message: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying" },
  binding_mismatch: { retryable: false,
    message: "Saved workspace storage no longer matches this workspace; retrying the same workspace will not help" },
  storage_pending: { retryable: true,
    message: "Project storage is still being prepared; retry the same workspace shortly" },
  runtime_unavailable: { retryable: true,
    message: "The selected runtime is not ready; retry the same workspace once it is ready" },
  runtime_updating: { retryable: true,
    message: "The selected runtime is updating; retry the same workspace after the update" },
  capacity_unavailable: { retryable: true,
    message: "The runtime provider has no free capacity right now; retry the same workspace once capacity is free" },
  runtime_connection_invalid: { retryable: false,
    message: "The selected runtime's saved connection is invalid; reprovision the runtime before retrying" },
  remote_incomplete: { retryable: true, message: INCOMPLETE },
  context_changed: { retryable: true,
    message: "Workspace storage changed during the operation; retry the same workspace" },
  deadline_exceeded: { retryable: true,
    message: "Workspace storage operation expired; retry the same workspace" },
};

/** A failed `workspaceOperation` call, with a bounded kind and reason. */
export class WorkspaceProviderFailureError extends HttpError {
  readonly kind: WorkspaceProviderFailureKind;
  readonly reason: PluginWorkspaceOperationFailureReason | null;
  readonly retryable: boolean;

  constructor(input: { kind: WorkspaceProviderFailureKind; reason?: PluginWorkspaceOperationFailureReason | null;
    retryable: boolean; message: string; cause?: unknown }) {
    const reason = input.reason ?? null;
    super(409, input.message, { code: "workspace_provider_failed", kind: input.kind, reason, retryable: input.retryable });
    this.name = "WorkspaceProviderFailureError";
    this.kind = input.kind;
    this.reason = reason;
    this.retryable = input.retryable;
    if (input.cause !== undefined) this.cause = input.cause;
  }

  /** Bounded fields for run results and logs. */
  summary() {
    return { kind: this.kind, reason: this.reason, retryable: this.retryable };
  }
}

/**
 * Classify a rejected `workspaceOperation` call. A provider error never passes
 * its message or data through; only a reason from the SDK's closed set does.
 */
export function workspaceProviderCallFailure(error: unknown): WorkspaceProviderFailureError {
  const unavailable = findPluginWorkerUnavailableError(error);
  // Keep the refusal as the cause so setup can retry it: no request reached the provider.
  if (unavailable) return new WorkspaceProviderFailureError({ kind: "worker_unavailable", retryable: true,
    message: "Workspace storage provider is not running; retry the same workspace", cause: unavailable });
  if (!(error instanceof JsonRpcCallError)) return new WorkspaceProviderFailureError({ kind: "transport", retryable: true, message: INCOMPLETE });
  if (error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT) return new WorkspaceProviderFailureError({ kind: "timeout", retryable: true,
    message: "Workspace storage operation timed out; retry the same workspace" });
  if (error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE) return new WorkspaceProviderFailureError({ kind: "worker_exited", retryable: true,
    message: "Workspace storage provider stopped during the operation; retry the same workspace" });
  const reason = readWorkspaceOperationFailureReason(error);
  if (!reason) return new WorkspaceProviderFailureError({ kind: "provider", retryable: true,
    message: "Workspace storage provider reported a failure; retry the same workspace" });
  return new WorkspaceProviderFailureError({ kind: "provider", reason, ...REASONS[reason] });
}

/**
 * Before a call to a ready provider: a worker that is missing, or not running and without
 * `workspaceOperation`, refuses the call retryably. A restart removes or replaces the worker
 * while the plugin stays ready, and its methods are unknown until it runs. A running worker
 * without the method is an unsupported provider, so this returns null for it.
 */
export function workspaceWorkerRefusal(pluginId: string, worker: { status?: string; supportedMethods?: readonly string[] } | undefined) {
  if (worker?.supportedMethods?.includes("workspaceOperation") || worker?.status === "running") return null;
  return workspaceProviderCallFailure(new PluginWorkerUnavailableError({ pluginId, workerStatus: worker?.status ?? null,
    message: `Cannot call "workspaceOperation" — worker for "${pluginId}" is ${worker?.status ?? "not registered"}` }));
}

/** Find a provider call failure through setup's error wrappers. */
export function findWorkspaceProviderFailure(error: unknown): WorkspaceProviderFailureError | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof WorkspaceProviderFailureError) return cause;
  }
  return null;
}

const TRANSIENT_PROVIDER_FAILURE_KINDS = new Set<string>([
  "worker_unavailable",
  "timeout",
  "worker_exited",
  "transport",
]);

/** Single source of truth for whether a serialized workspace provider failure kind/reason is retryable. */
export function isRetryableWorkspaceProviderFailureKindAndReason(
  kind: string,
  reason: string | null,
): boolean {
  if (TRANSIENT_PROVIDER_FAILURE_KINDS.has(kind)) return reason === null;
  if (kind !== "provider") return false;
  if (reason === null) return true;
  return Object.prototype.hasOwnProperty.call(REASONS, reason)
    && REASONS[reason as PluginWorkspaceOperationFailureReason].retryable;
}

/**
 * Setup failure code for a workspace provider that reported its project storage
 * still pending. The provider answers this reason before it starts any workspace
 * effect, so setup retries the same workspace within the bounded bootstrap budget.
 */
export const WORKSPACE_STORAGE_PENDING_CODE = "workspace_storage_pending";

/**
 * Setup failure code for a workspace provider that reported an incomplete
 * remote storage or runtime call before any provider work started. Preparation
 * calls carry a deterministic `operationId` and `remote_incomplete` is marked
 * retryable for the same workspace, so setup retries within the bounded
 * bootstrap budget instead of blocking the task on the first transient blip.
 */
export const WORKSPACE_STORAGE_INCOMPLETE_CODE = "workspace_storage_incomplete";

/**
 * Setup failure code for a workspace provider whose selected runtime refused
 * new workspaces while it applies an update. The runtime finishes its running
 * work first, so the wait can outlast the bootstrap budget: setup retries the
 * same workspace in its own uncharged wait lane instead.
 */
export const WORKSPACE_RUNTIME_UPDATING_CODE = "workspace_runtime_updating";

/** Same literal as run dispatch's preparation-wait reason (`modules/run-dispatch`). */
export const RUNTIME_UPDATE_WAIT_RETRY_REASON = "runtime_update_wait";

/** Up to an hour of waits, long enough for a runtime to finish its running work and update. */
export const WORKSPACE_RUNTIME_UPDATING_RETRY = {
  retryReason: RUNTIME_UPDATE_WAIT_RETRY_REASON, wakeReason: "runtime_update_retry", maxAttempts: 30, delayMs: 2 * 60_000,
} as const;

/**
 * Setup failure code for a provider that had no free capacity to create or
 * start the run's runtime. No work started, so the run waits in its own
 * uncharged lane until capacity is free.
 */
export const WORKSPACE_RUNTIME_CAPACITY_CODE = "workspace_runtime_capacity_unavailable";

/** Same literal as run dispatch's preparation-wait reason (`modules/run-dispatch`). */
export const RUNTIME_CAPACITY_WAIT_RETRY_REASON = "runtime_capacity_wait";

/** About four hours of waits: capacity frees when other work ends, which can take much longer than an update. */
export const WORKSPACE_RUNTIME_CAPACITY_RETRY = {
  retryReason: RUNTIME_CAPACITY_WAIT_RETRY_REASON, wakeReason: "runtime_capacity_retry", maxAttempts: 120, delayMs: 2 * 60_000,
} as const;

/** The dedicated wait lane of a runtime that refuses new work for now, or null for any other failure code. */
export function workspaceRuntimeWaitRetry(code: string | null | undefined) {
  if (code === WORKSPACE_RUNTIME_UPDATING_CODE) return WORKSPACE_RUNTIME_UPDATING_RETRY;
  if (code === WORKSPACE_RUNTIME_CAPACITY_CODE) return WORKSPACE_RUNTIME_CAPACITY_RETRY;
  return null;
}

export const WORKSPACE_RUNTIME_UNAVAILABLE_CODE = "workspace_runtime_unavailable" as const;

export const WORKSPACE_PROVIDER_FAILED_CODE = "workspace_provider_failed" as const;

export const WORKSPACE_STORAGE_RETRY_CODES = new Set<string>([
  WORKSPACE_STORAGE_PENDING_CODE,
  WORKSPACE_STORAGE_INCOMPLETE_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_CAPACITY_CODE,
  WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
]);

export type WorkspaceStorageRetryCode =
  | typeof WORKSPACE_STORAGE_PENDING_CODE
  | typeof WORKSPACE_STORAGE_INCOMPLETE_CODE
  | typeof WORKSPACE_RUNTIME_UPDATING_CODE
  | typeof WORKSPACE_RUNTIME_CAPACITY_CODE
  | typeof WORKSPACE_RUNTIME_UNAVAILABLE_CODE;

const RETRYABLE_PROVIDER_REASON_TO_SETUP_CODE: Partial<Record<PluginWorkspaceOperationFailureReason, WorkspaceStorageRetryCode>> = {
  storage_pending: WORKSPACE_STORAGE_PENDING_CODE,
  remote_incomplete: WORKSPACE_STORAGE_INCOMPLETE_CODE,
  deadline_exceeded: WORKSPACE_STORAGE_INCOMPLETE_CODE,
  context_changed: WORKSPACE_STORAGE_INCOMPLETE_CODE,
  runtime_updating: WORKSPACE_RUNTIME_UPDATING_CODE,
  capacity_unavailable: WORKSPACE_RUNTIME_CAPACITY_CODE,
  runtime_unavailable: WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
};

/** Bounded provider failure summary for a closed workspace operation reason. */
export function workspaceProviderFailureForReason(
  reason: PluginWorkspaceOperationFailureReason,
): WorkspaceProviderFailureSummary {
  return {
    kind: "provider",
    reason,
    retryable: REASONS[reason].retryable,
  };
}

/**
 * Find a workspace provider failure summary from either a `WorkspaceProviderFailureError`
 * or an `executeEnvironmentTask` error carrying a validated `workspaceFailureReason`.
 */
export function findWorkspaceProviderFailureSummary(error: unknown): WorkspaceProviderFailureSummary | null {
  const direct = findWorkspaceProviderFailure(error);
  if (direct) return direct.summary();
  const reason = readWorkspaceOperationFailureReason(error);
  return reason ? workspaceProviderFailureForReason(reason) : null;
}

/** Classify a retryable pre-dispatch workspace provider reason to its transient setup code. */
export function findRetryableWorkspaceStorageSetupCode(error: unknown): WorkspaceStorageRetryCode | null {
  const direct = findWorkspaceProviderFailure(error);
  if (direct?.kind === "timeout") return WORKSPACE_STORAGE_INCOMPLETE_CODE;
  const failure = direct ? direct.summary() : findWorkspaceProviderFailureSummary(error);
  if (failure?.kind !== "provider" || !failure.retryable) return null;
  if (!failure.reason) return WORKSPACE_STORAGE_INCOMPLETE_CODE;
  return RETRYABLE_PROVIDER_REASON_TO_SETUP_CODE[failure.reason] ?? null;
}

/**
 * Classify a non-retryable operator/configuration workspace provider failure that
 * repeating the same task cannot resolve. `binding_mismatch` stays excluded so
 * fresh-continuation recovery can allocate a replacement isolated workspace.
 */
export function findPermanentWorkspaceProviderFailureCode(
  error: unknown,
): typeof WORKSPACE_PROVIDER_FAILED_CODE | null {
  const failure = findWorkspaceProviderFailureSummary(error);
  if (failure?.kind !== "provider" || failure.retryable !== false) return null;
  if (failure.reason === "binding_mismatch") return null;
  return WORKSPACE_PROVIDER_FAILED_CODE;
}

export type WorkspaceProviderFailureSummary = {
  kind: WorkspaceProviderFailureKind;
  reason: PluginWorkspaceOperationFailureReason | null;
  retryable: boolean;
};

const KINDS: ReadonlySet<WorkspaceProviderFailureKind> = new Set([
  "worker_unavailable", "timeout", "worker_exited", "transport", "provider",
]);

const KIND_MESSAGES: Record<Exclude<WorkspaceProviderFailureKind, "provider">, string> = {
  worker_unavailable: "Workspace storage provider is not running",
  timeout: "Workspace storage operation timed out",
  worker_exited: "Workspace storage provider stopped during the operation",
  transport: "Workspace storage operation is incomplete",
};

/** Read the bounded workspace provider failure recorded on a failed run's `resultJson`. */
export function readWorkspaceProviderFailure(
  resultJson: unknown,
): WorkspaceProviderFailureSummary | null {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) return null;
  const raw = (resultJson as Record<string, unknown>).workspaceProviderFailure;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.kind !== "string" || !KINDS.has(record.kind as WorkspaceProviderFailureKind)) return null;
  if (typeof record.retryable !== "boolean") return null;
  const reason = typeof record.reason === "string" && Object.hasOwn(REASONS, record.reason)
    ? (record.reason as PluginWorkspaceOperationFailureReason)
    : null;
  return {
    kind: record.kind as WorkspaceProviderFailureKind,
    reason,
    retryable: record.retryable,
  };
}

/** Resolve a closed, Core-owned human-readable message for a saved workspace provider failure or reason key. */
export function workspaceProviderFailureMessage(
  failureOrReason: WorkspaceProviderFailureSummary | string | null | undefined,
): string | null {
  if (!failureOrReason) return null;
  if (typeof failureOrReason === "string") {
    return Object.hasOwn(REASONS, failureOrReason)
      ? REASONS[failureOrReason as PluginWorkspaceOperationFailureReason].message
      : null;
  }
  if (failureOrReason.reason && Object.hasOwn(REASONS, failureOrReason.reason)) {
    return REASONS[failureOrReason.reason].message;
  }
  if (failureOrReason.kind !== "provider") {
    return KIND_MESSAGES[failureOrReason.kind];
  }
  return null;
}
