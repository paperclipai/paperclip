import { and, eq, gte, inArray, isNotNull, lt, sql, type SQL } from "drizzle-orm";
import {
  heartbeatRuns,
  nativeRunFinalizations,
  statusDecisionEffects,
  type Db,
} from "@paperclipai/db";

export const NATIVE_SETTLED_COMMITTED_GRACE_MS = 60 * 60 * 1000;
const NATIVE_SETTLED_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"] as const;

/**
 * Canonical predicate for a native finalization that has settled past the
 * post-commit grace window with no pending or failed status-decision effects.
 */
export function settledCommittedFinalization(now: Date): SQL {
  return and(
    eq(nativeRunFinalizations.phase, "committed"),
    inArray(heartbeatRuns.status, [...NATIVE_SETTLED_RUN_STATUSES]),
    isNotNull(heartbeatRuns.finishedAt),
    lt(heartbeatRuns.finishedAt, new Date(now.getTime() - NATIVE_SETTLED_COMMITTED_GRACE_MS)),
    sql<boolean>`not exists (
      select 1 from ${statusDecisionEffects} effect
      where effect.company_id = ${nativeRunFinalizations.companyId}
        and effect.issue_id = ${nativeRunFinalizations.issueId}
        and effect.decision_id = ${nativeRunFinalizations.decisionId}
        and effect.delivery_state in ('pending', 'failed')
    )`,
  )!;
}

/**
 * Indexed superset pre-filter for unscoped `reconcileNativeFinalizationsPass`.
 * Covers every row that can satisfy `result_id IS NOT NULL AND phase <> 'terminal_failure'`
 * while failing `settledCommittedFinalization(now)` (plus explicit upkeep runs),
 * without scanning historical settled rows.
 */
export async function listUnscopedNativeFinalizationCandidateRunIds(
  db: Db,
  now: Date,
  upkeepRunIds: readonly string[],
): Promise<string[]> {
  const graceCutoff = new Date(now.getTime() - NATIVE_SETTLED_COMMITTED_GRACE_MS);
  const [
    uncommittedUnleased,
    uncommittedLeased,
    recentFinished,
    activeRuns,
    scheduledRetryRuns,
    nonSettledTerminalRuns,
    pendingEffects,
  ] = await Promise.all([
    // Uncommitted results with no lease -> native_run_finalizations_uncommitted_unleased_result_idx
    db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
      .where(sql`${nativeRunFinalizations.resultId} IS NOT NULL AND ${nativeRunFinalizations.leaseOwner} IS NULL AND ${nativeRunFinalizations.phase} NOT IN ('committed', 'terminal_failure')`),
    // Uncommitted results with a lease -> native_run_finalizations_accepted_result_lease_idx
    db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
      .where(sql`${nativeRunFinalizations.resultId} IS NOT NULL AND ${nativeRunFinalizations.leaseOwner} IS NOT NULL AND ${nativeRunFinalizations.phase} NOT IN ('committed', 'terminal_failure', 'applied')`),
    // Native runs finished within the post-commit grace window -> heartbeat_runs_native_finished_at_idx
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(
        sql`${heartbeatRuns.runtimeMode} = 'native' AND ${heartbeatRuns.finishedAt} IS NOT NULL`,
        gte(heartbeatRuns.finishedAt, graceCutoff),
      )),
    // Active queued/running native runs -> heartbeat_runs_company_active_status_created_idx / agent_active_status_idx
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.runtimeMode} = 'native' AND ${heartbeatRuns.status} IN ('queued', 'running')`),
    // Scheduled-retry native runs -> heartbeat_runs_scheduled_retry_id_idx
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.runtimeMode} = 'native' AND ${heartbeatRuns.status} = 'scheduled_retry'`),
    // Terminal-status anomalies (interrupted or missing finished_at) -> heartbeat_runs_native_non_settled_terminal_idx
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.runtimeMode} = 'native' AND ${heartbeatRuns.status} NOT IN ('queued', 'running', 'scheduled_retry') AND (${heartbeatRuns.finishedAt} IS NULL OR ${heartbeatRuns.status} NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out'))`),
    // Finalizations with pending/failed effects -> status_decision_effects_pending_delivery_idx + native_run_finalizations_pending_effect_owner_idx
    db.select({ runId: nativeRunFinalizations.runId }).from(statusDecisionEffects)
      .innerJoin(nativeRunFinalizations, and(
        eq(nativeRunFinalizations.companyId, statusDecisionEffects.companyId),
        eq(nativeRunFinalizations.issueId, statusDecisionEffects.issueId),
        eq(nativeRunFinalizations.decisionId, statusDecisionEffects.decisionId),
      ))
      .where(and(
        sql`${statusDecisionEffects.deliveryState} IN ('pending', 'failed')`,
        sql`${nativeRunFinalizations.decisionId} IS NOT NULL AND ${nativeRunFinalizations.resultId} IS NOT NULL AND ${nativeRunFinalizations.phase} <> 'terminal_failure'`,
      )),
  ]);
  const candidateIds = new Set<string>(upkeepRunIds);
  for (const group of [
    uncommittedUnleased,
    uncommittedLeased,
    recentFinished,
    activeRuns,
    scheduledRetryRuns,
    nonSettledTerminalRuns,
    pendingEffects,
  ]) {
    for (const entry of group) candidateIds.add(entry.runId);
  }
  return [...candidateIds];
}
