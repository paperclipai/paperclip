/**
 * Setup failure code when a prior plugin Runner lease moved to `pending_cleanup`
 * because stopping, completing, or settling its credential handoff failed
 * transiently before the replacement run started any provider work. The
 * background cleanup sweep retires the prior lease while bounded bootstrap
 * recovery retries this run (held by `predecessor_cleanup_pending` until the
 * prior lease clears, so a second executor never starts).
 */
export const PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE = "plugin_runner_task_cleanup_pending";

const PERMANENT_CLEANUP_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "credential_provider_mismatch",
  "credential_snapshot_invalid",
  "credential_authority_unavailable",
]);

export function isRetryablePluginTaskCleanupReason(reason: string): boolean {
  return !PERMANENT_CLEANUP_FAILURE_REASONS.has(reason);
}

/** A replacement run could not acquire a lease because the prior plugin task lease requires cleanup. */
export class PluginRunnerTaskCleanupPendingError extends Error {
  readonly code = PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE;
  readonly cleanupDiagnostic: Record<string, unknown>;
  readonly pluginTaskError?: Record<string, unknown>;

  constructor(input: {
    message: string;
    cleanupDiagnostic: Record<string, unknown>;
    pluginTaskError?: Record<string, unknown>;
  }) {
    super(input.message);
    this.name = "PluginRunnerTaskCleanupPendingError";
    this.cleanupDiagnostic = input.cleanupDiagnostic;
    if (input.pluginTaskError) this.pluginTaskError = input.pluginTaskError;
  }
}

/** Find a cleanup-pending refusal through the orchestrator's error wrappers. */
export function findPluginRunnerTaskCleanupPendingError(error: unknown): PluginRunnerTaskCleanupPendingError | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof PluginRunnerTaskCleanupPendingError) return cause;
  }
  return null;
}
