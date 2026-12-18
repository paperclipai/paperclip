import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { continueFreshInTransaction, sourceRunPersonOwnedReason, type FreshContinuationResult } from "../fresh-continuation-fallback.js";
import { canContinueRecoveryRunAutomatically, continuationCauseIsSystemOwned } from "../continuation-cause.js";
import { cancelledAtDispatch } from "../fresh-continuation-eligibility.js";
import { preDispatchResourceWaitSql } from "../pre-dispatch-execution-evidence.js";
import { continuationActivityMessage, type AssignedWorkFacts, type ViolationReason } from "./assigned-work-invariant.js";

type SweepTask = { companyId: string; issueId: string; latestRun: AssignedWorkFacts["latestRun"] };
type SweepClaim = { activityId: string; reason: ViolationReason };

function findSweepRefusedSourceRun(db: Db, companyId: string, issueId: string) {
  return db.select({
    id: heartbeatRuns.id,
    companyId: heartbeatRuns.companyId,
    nativeIssueId: heartbeatRuns.nativeIssueId,
    status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode,
    error: heartbeatRuns.error,
    runnerProfileJson: heartbeatRuns.runnerProfileJson,
    resultJson: heartbeatRuns.resultJson,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    or(
      eq(heartbeatRuns.nativeIssueId, issueId),
      eq(heartbeatRuns.issueId, issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
    ),
    inArray(heartbeatRuns.status, ["failed", "timed_out", "interrupted", "cancelled"]),
    sql`${heartbeatRuns.finishedAt} is not null`,
    sql`not (${cancelledAtDispatch("heartbeat_runs")} or ${preDispatchResourceWaitSql("heartbeat_runs")})`,
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
}

/**
 * Returns whether a chat_channel task whose latest run was cancelled at dispatch
 * (`execution_reconciliation_required`) sits behind a system-owned failure rather than
 * a person-owned failure or user/agent stop.
 */
export async function canContinueRefusedChatTask(db: Db, companyId: string, issueId: string): Promise<boolean> {
  const [refusedFor] = await findSweepRefusedSourceRun(db, companyId, issueId);
  return Boolean(refusedFor && continuationCauseIsSystemOwned(refusedFor) && !sourceRunPersonOwnedReason(refusedFor));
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
    resultJson: sql<Record<string, unknown> | null>`jsonb_build_object('providerFailure', ${heartbeatRuns.resultJson}->'providerFailure')` }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, task.companyId), eq(heartbeatRuns.id, source.id)));
  if (!run || !canContinueRecoveryRunAutomatically(run)) return null;
  return continueAndSettleClaim(db, task, source.id, at, claim)
    .catch(error => {
      logger.warn({ err: error, companyId: task.companyId, issueId: task.issueId }, "assigned-work continuation from saved work deferred");
      return null;
    });
}
