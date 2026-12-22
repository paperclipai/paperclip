import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { continueFreshInTransaction, sourceRunPersonOwnedReason, type FreshContinuationResult } from "../fresh-continuation-fallback.js";
import { canContinueRecoveryRunAutomatically, continuationCauseIsSystemOwned } from "../continuation-cause.js";
import { endedBeforeStartingWorkSql } from "../fresh-continuation-eligibility.js";
import { continuationActivityMessage, type AssignedWorkFacts, type ViolationReason } from "./assigned-work-invariant.js";

type SweepTask = { companyId: string; issueId: string; latestRun: AssignedWorkFacts["latestRun"] };
type SweepClaim = { activityId: string; reason: ViolationReason };
type RefusedSourceRow = {
  id: string;
  companyId: string;
  nativeIssueId: string | null;
  agentId: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  runnerProfileJson: Record<string, unknown> | null;
  resultJson: Record<string, unknown> | null;
};

const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : ((value as { rows?: T[] })?.rows ?? []);

function findSweepRefusedSourceRun(db: Db, companyId: string, issueId: string) {
  return db.select({
    id: heartbeatRuns.id,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    or(
      eq(heartbeatRuns.nativeIssueId, issueId),
      eq(heartbeatRuns.issueId, issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
    ),
    inArray(heartbeatRuns.status, ["failed", "timed_out", "interrupted", "cancelled"]),
    sql`${heartbeatRuns.finishedAt} is not null`,
    sql`not ${endedBeforeStartingWorkSql("heartbeat_runs")}`,
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
}

/**
 * Returns the subset of chat_channel tasks whose latest run was refused at dispatch
 * (`execution_reconciliation_required`) and whose underlying terminal run belongs to the
 * current assignee and is system-owned (not stopped or person-owned).
 */
export async function listContinuableRefusedChatIssueIds(
  db: Db,
  companyId: string,
  candidates: ReadonlyArray<{ issueId: string; assigneeAgentId: string | null }>,
): Promise<Set<string>> {
  const scoped = candidates.filter((c): c is { issueId: string; assigneeAgentId: string } => Boolean(c.assigneeAgentId));
  if (!scoped.length) return new Set();
  const assigneeByIssue = new Map(scoped.map(c => [c.issueId, c.assigneeAgentId]));
  const idParam = sql`${sql.param(scoped.map(c => c.issueId))}::uuid[]`;
  const rows = await db.execute<RefusedSourceRow & { requestedIssueId: string }>(sql`
    select requested.id::text as "requestedIssueId", source.*
    from unnest(${idParam}) as requested(id)
    cross join lateral (
      select r.id, r.company_id as "companyId", r.native_issue_id as "nativeIssueId",
        r.agent_id as "agentId", r.status, r.error_code as "errorCode", r.error,
        r.runner_profile_json as "runnerProfileJson", r.result_json as "resultJson"
      from heartbeat_runs r
      where r.company_id = ${companyId}
        and (r.native_issue_id = requested.id or r.issue_id = requested.id or (r.context_snapshot->>'issueId') = requested.id::text)
        and r.status in ('failed', 'timed_out', 'interrupted', 'cancelled')
        and r.finished_at is not null
        and not ${endedBeforeStartingWorkSql("r")}
      order by r.created_at desc, r.id desc
      limit 1
    ) source`);
  const result = new Set<string>();
  for (const row of rowsOf<RefusedSourceRow & { requestedIssueId: string }>(rows)) {
    if (row.agentId !== assigneeByIssue.get(row.requestedIssueId)) continue;
    if (continuationCauseIsSystemOwned(row) && !sourceRunPersonOwnedReason(row)) {
      result.add(row.requestedIssueId);
    }
  }
  return result;
}

function continueAndSettleClaim(db: Db, task: SweepTask, runId: string, at: Date, claim?: SweepClaim) {
  return db.transaction(async tx => {
    const result = await continueFreshInTransaction(tx as unknown as Db, { companyId: task.companyId, runId, trigger: "assigned_work", now: at });
    if (result.kind === "continued" && claim) {
      const update = { outcome: "queued", message: continuationActivityMessage(claim.reason), continuedFromSavedWork: "true" };
      await tx.update(activityLog).set({ details: sql`coalesce(${activityLog.details}, '{}'::jsonb) || ${JSON.stringify(update)}::jsonb` })
        .where(and(eq(activityLog.companyId, task.companyId), eq(activityLog.id, claim.activityId)));
    }
    return result;
  });
}

/** The sweep's continuation of a task from saved work: from its failed latest run, or from the run a refused continuation was for. */
export async function continueSweepTaskFromSavedWork(db: Db, task: SweepTask, at: Date, claim?: SweepClaim): Promise<FreshContinuationResult | null> {
  const source = task.latestRun;
  if (!source?.finishedAt || !["failed", "timed_out", "interrupted", "cancelled"].includes(source.status)) return null;
  if (source.status === "cancelled" && source.errorCode === "execution_reconciliation_required") {
    const [refusedFor] = await findSweepRefusedSourceRun(db, task.companyId, task.issueId);
    if (!refusedFor) return null;
    return continueAndSettleClaim(db, task, refusedFor.id, at, claim)
      .catch(error => {
        logger.warn({ err: error, companyId: task.companyId, issueId: task.issueId }, "assigned-work continuation behind a refused run deferred");
        return null;
      });
  }
  const [run] = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error,
    retryOfRunId: heartbeatRuns.retryOfRunId, scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
    contextSnapshot: heartbeatRuns.contextSnapshot, runnerProfileJson: heartbeatRuns.runnerProfileJson,
    resultJson: sql<Record<string, unknown> | null>`jsonb_build_object(
      'providerFailure', ${heartbeatRuns.resultJson}->'providerFailure',
      'workspaceProviderFailure', ${heartbeatRuns.resultJson}->'workspaceProviderFailure',
      'connectionFailure', ${heartbeatRuns.resultJson}->'connectionFailure'
    )` }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, task.companyId), eq(heartbeatRuns.id, source.id)));
  if (!run || !canContinueRecoveryRunAutomatically(run)) return null;
  return continueAndSettleClaim(db, task, source.id, at, claim)
    .catch(error => {
      logger.warn({ err: error, companyId: task.companyId, issueId: task.issueId }, "assigned-work continuation from saved work deferred");
      return null;
    });
}
