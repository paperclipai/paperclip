import { and, eq, sql } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";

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

export const PLUGIN_RUNNER_TASK_CLEANUP_FAILED_CODE = "plugin_runner_task_cleanup_failed";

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

export function pluginRunnerTaskCleanupError(input: {
  message: string;
  reason: string;
  cleanupDiagnostic: Record<string, unknown>;
  pluginTaskError?: Record<string, unknown>;
}): Error {
  const { reason, ...error } = input;
  if (isRetryablePluginTaskCleanupReason(reason)) return new PluginRunnerTaskCleanupPendingError(error);
  return Object.assign(new Error(input.message), {
    code: PLUGIN_RUNNER_TASK_CLEANUP_FAILED_CODE,
    cleanupDiagnostic: input.cleanupDiagnostic,
    ...(input.pluginTaskError ? { pluginTaskError: input.pluginTaskError } : {}),
  });
}

/** Find a cleanup-pending refusal through the orchestrator's error wrappers. */
export function findPluginRunnerTaskCleanupPendingError(error: unknown): PluginRunnerTaskCleanupPendingError | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof PluginRunnerTaskCleanupPendingError) return cause;
  }
  return null;
}

/**
 * Return an unresolved, retryable `pending_cleanup` plugin task lease for the
 * same company, issue, and agent. Used to hold queued runs until the prior
 * lease clears, even when the predecessor failed with another error, was
 * superseded by a fresh continuation, or never owned that lease.
 */
export async function findPendingPluginTaskLeaseCleanup(
  db: Db,
  companyId: string,
  issueId: string,
  agentId: string,
): Promise<{ leaseId: string; heartbeatRunId: string | null } | null> {
  const [row] = await db
    .select({
      leaseId: environmentLeases.id,
      heartbeatRunId: environmentLeases.heartbeatRunId,
    })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, companyId),
      eq(environmentLeases.issueId, issueId),
      eq(environmentLeases.status, "pending_cleanup"),
      sql`${environmentLeases.metadata}->>'driver' = 'plugin'`,
      sql`${environmentLeases.metadata}->>'agentId' = ${agentId}`,
      sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null`,
      sql`coalesce(${environmentLeases.metadata}->'runnerTaskCleanupDiagnostic'->>'reason', '') not in (${sql.join([...PERMANENT_CLEANUP_FAILURE_REASONS].map((reason) => sql`${reason}`), sql`, `)})`,
    ))
    .limit(1);
  return row ?? null;
}
