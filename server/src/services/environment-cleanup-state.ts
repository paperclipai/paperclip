import { and, eq, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, sandboxCreationOperations, type Db } from "@paperclipai/db";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./heartbeat/terminal-status.js";
import { hasDeferredEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";
import { nextAbandonedWorkspaceFileHoldExpiryAt } from "./remote-workspace-abandoned-files-hold.js";
import { nextWarmSandboxStopAt } from "./warm-sandbox-expiry.js";

export const ENVIRONMENT_CLEANUP_RETRY_MS = 5 * 60_000;

// Escalate and slow cleanup after this many attempts; never abandon a live lease.
export const PENDING_CLEANUP_SWEEP_ATTEMPT_CAP = 5;

// The reaper stores its retry attempt count under this key in the lease metadata.
export const PENDING_CLEANUP_ATTEMPTS_METADATA_KEY = "pendingCleanupRetryAttempts";

/**
 * Whether a lease's `pendingCleanupInFlight` claim is still actively fencing
 * other callers. Missing or non-numeric expiry fails closed (treated as
 * active); an expiry at or before `nowMs` (including one explicitly ended by
 * `settleEnvironmentTeardownClaim`) has lapsed and may be reclaimed.
 */
export function isPendingCleanupInFlight(
  metadata: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (metadata?.pendingCleanupInFlight !== true) return false;
  const expiresAt = metadata.pendingCleanupLeaseExpiresAtMs;
  return typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt > nowMs;
}

// Read the stored retry attempt count as a safe value, directly in SQL. A
// provider can write a malformed value under the attempts key. The type guard
// makes any non-number value read as zero. The reader computes as numeric and
// never casts to int, so a finite number outside the 32-bit range (for example
// 1e300) never throws. The reader clamps a negative value to zero and a positive
// value to the attempt cap. One malformed lease therefore never aborts the page
// sweep. This matches the TypeScript reader `readPendingCleanupRetryAttempts`,
// which clamps to the same range. The claim predicate compares the two readers,
// so both must yield the same value for every input.
export function pendingCleanupAttemptsSql() {
  return sql`
    case
      when jsonb_typeof(${environmentLeases.metadata} -> ${PENDING_CLEANUP_ATTEMPTS_METADATA_KEY}) = 'number'
        then least(
          greatest(
            floor((${environmentLeases.metadata} ->> ${PENDING_CLEANUP_ATTEMPTS_METADATA_KEY})::numeric),
            0
          ),
          ${PENDING_CLEANUP_SWEEP_ATTEMPT_CAP}
        )
      else 0
    end`;
}

// Choose the `jsonb_set` target root. A provider can write a scalar or array
// metadata root. `jsonb_set` fails on a non-object root, so the reader uses the
// stored metadata only when its root is an object. A NULL, scalar, or array root
// reads as an empty object. `jsonb_typeof(NULL)` is NULL, so the else branch also
// covers a NULL root.
export function pendingCleanupMetadataObjectSql() {
  return sql`case when jsonb_typeof(${environmentLeases.metadata}) = 'object' then ${environmentLeases.metadata} else '{}'::jsonb end`;
}

export function recoverableSandboxCreationCondition() {
  return and(
    sql`${sandboxCreationOperations.state} in ('pending', 'needs_reconciliation')`,
    or(
      sql`${sandboxCreationOperations.state} = 'pending'`,
      and(
        sql`${sandboxCreationOperations.state} = 'needs_reconciliation'`,
        sql`coalesce(${sandboxCreationOperations.metadata}->>'creationReconciliationReason', '') <> 'company_deleted'`,
        sql`${sandboxCreationOperations.metadata}->>'runnerTaskLease' = 'true'`,
        sql`jsonb_typeof(${sandboxCreationOperations.metadata}->'runnerTaskCreationContextId') = 'string' and ${sandboxCreationOperations.metadata}->>'runnerTaskCreationContextId' <> ''`,
        or(sql`jsonb_typeof(${sandboxCreationOperations.metadata}->'creationProviderLeaseId') = 'string' and ${sandboxCreationOperations.metadata}->>'creationProviderLeaseId' <> ''`,
          and(sql`${sandboxCreationOperations.metadata}->>'creationOperationVersion' = '1'`,
            sql`jsonb_typeof(${sandboxCreationOperations.metadata}->'providerMetadata') = 'object'`)),
      ),
    ),
  );
}

export function recoveredCleanupFirstAttemptSql() {
  return sql`(${environmentLeases.failureReason} in ('orphaned_active_lease_recovered', 'retained_orphan_sandbox_released', 'plugin_runner_task_cleanup_unconfirmed', 'release_cleanup_failed')
    or ${environmentLeases.metadata}->'sandboxStopAndRetain'->>'recoveredOrphanedRunLease' = 'true'
    or ${environmentLeases.metadata}->'sandboxStopAndRetain'->>'warmWindowExpired' = 'true'
    or ${environmentLeases.metadata}->'workspaceRecoveryCleanup'->>'runId' = ${environmentLeases.heartbeatRunId}::text)
    and coalesce(${environmentLeases.metadata}->>'pendingCleanupRetryAttempts', '0') = '0'
    and coalesce(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') <> 'true'`;
}

export function pendingCleanupDeadlineSql(now = Date.now()) {
  const deadline = sql`case
    when ${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true'
      and ${environmentLeases.metadata} ? 'pendingCleanupLeaseExpiresAtMs'
      then ${environmentLeases.metadata}->'pendingCleanupLeaseExpiresAtMs'
    else ${environmentLeases.metadata}->'pendingCleanupRetryAfterMs' end`;
  return sql`case when jsonb_typeof(${deadline}) = 'number' then
    case when (${deadline})::numeric <= ${now + 30 * 60_000 + 1_000}
      then greatest(0, (${deadline})::numeric) else 0 end
    else 0 end`;
}

function pendingCleanupDeadlinePreparedSql() {
  const deadline = sql`case
    when ${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true'
      and ${environmentLeases.metadata} ? 'pendingCleanupLeaseExpiresAtMs'
      then ${environmentLeases.metadata}->'pendingCleanupLeaseExpiresAtMs'
    else ${environmentLeases.metadata}->'pendingCleanupRetryAfterMs' end`;
  return sql`case when jsonb_typeof(${deadline}) = 'number' then
    case when (${deadline})::numeric <= (${sql.placeholder("maxDeadlineMs")})::numeric
      then greatest(0, (${deadline})::numeric) else 0 end
    else 0 end`;
}

const nextPendingCleanupLeaseStatement = preparedStatement((db: Db) =>
  db.select({
    next: sql<string | null>`min(case when ${recoveredCleanupFirstAttemptSql()}
      then ${pendingCleanupDeadlinePreparedSql()} else greatest(
      extract(epoch from ${environmentLeases.updatedAt}) * 1000 + (${sql.placeholder("backoffMs")})::numeric,
      ${pendingCleanupDeadlinePreparedSql()}) end)`,
  })
    .from(environmentLeases)
    .where(sql`${environmentLeases.status} = 'pending_cleanup'`)
    .prepare("env_cleanup_next_pending_lease"),
);

const nextRecoverableSandboxCreationStatement = preparedStatement((db: Db) =>
  db.select({ next: sql<string | null>`min(extract(epoch from ${sandboxCreationOperations.nextAttemptAt}) * 1000)` })
    .from(sandboxCreationOperations)
    .where(recoverableSandboxCreationCondition())
    .prepare("env_cleanup_next_recoverable_creation"),
);

export async function nextEnvironmentCleanupAt(db: Db, backoffMs = ENVIRONMENT_CLEANUP_RETRY_MS): Promise<number | null> {
  const now = Date.now();
  const maxDeadlineMs = now + 30 * 60_000 + 1_000;
  const usePrepared = supportsPreparedStatements(db);
  const [[row], [creation], [orphaned], expiry, warmStop] = await Promise.all([
    usePrepared
      ? nextPendingCleanupLeaseStatement(db).execute({ backoffMs, maxDeadlineMs })
      : db.select({ next: sql<string | null>`min(case when ${recoveredCleanupFirstAttemptSql()}
          then ${pendingCleanupDeadlineSql(now)} else greatest(
          extract(epoch from ${environmentLeases.updatedAt}) * 1000 + ${backoffMs},
          ${pendingCleanupDeadlineSql(now)}) end)` }).from(environmentLeases).where(sql`${environmentLeases.status} = 'pending_cleanup'`),
    usePrepared
      ? nextRecoverableSandboxCreationStatement(db).execute()
      : db.select({ next: sql<string | null>`min(extract(epoch from ${sandboxCreationOperations.nextAttemptAt}) * 1000)` })
          .from(sandboxCreationOperations).where(recoverableSandboxCreationCondition()),
    // An active lease of an ended or missing run is due now. Without this,
    // such a lease never wakes the cleanup worker while scheduling is off.
    db.select({ next: sql<string | null>`case when count(*) > 0 then '0' end` })
      .from(environmentLeases)
      .leftJoin(heartbeatRuns, eq(environmentLeases.heartbeatRunId, heartbeatRuns.id))
      .where(and(
        sql`${environmentLeases.status} = 'active'`,
        sql`${environmentLeases.heartbeatRunId} is not null`,
        or(
          sql`${heartbeatRuns.id} is null`,
          sql`${heartbeatRuns.status} in (${sql.join(HEARTBEAT_RUN_TERMINAL_STATUSES.map(status => sql`${status}`), sql`, `)})`,
        ),
      )),
    nextAbandonedWorkspaceFileHoldExpiryAt(db),
    nextWarmSandboxStopAt(db),
  ]);
  const deadlines = [row?.next, creation?.next, orphaned?.next, expiry, warmStop].filter((value): value is string | number => value != null).map(Number);
  const saved = deadlines.length ? Math.min(...deadlines) : null;
  const buffered = hasDeferredEnvironmentCleanup(db) ? Date.now() + backoffMs : null;
  return saved === null ? buffered : buffered === null ? saved : Math.min(saved, buffered);
}
