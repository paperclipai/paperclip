import { and, asc, eq, exists, gt, isNotNull, not, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, statusDecisions, workAssessments, workspaceOperations,
  type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import type { NativeResultCommitScope } from "../native-result-commit-notifications.js";
import { preparedStatements } from "../prepared-statements.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { pendingNativeStatusEffectsCondition } from "./native-pending-effect-work.js";
import { nativeRunnerOwnershipNotHeldCondition } from "./native-runner-ownership.js";
import { finalizeNativeRun, NativeFinalizationDeferredError, recordNativeFinalizationFailure } from "./native-run-finalizer.js";
import { readNativeWorkspaceSyncReference } from "./native-workspace-sync.js";
import { liveNativeFinalizationReserved } from "./live-native-finalization.js";

const LIVE_HEARTBEAT_RECHECK_MS = 30_000;

type Entry = { id: string; companyId: string; issueId: string; dueAt: number };
type ResultCommitCandidateShape = `${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}`;

function supportsPreparedStatements(db: Pick<Db, "select">): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

function recordedFinalizationErrorCondition(db: Db): SQL {
  return and(sql`${nativeRunFinalizations.phase} = 'retryable_failure'`,
    sql`${nativeRunFinalizations.failureCode} is distinct from 'workspace_finalization_failed'`,
    exists(db.select({ id: statusDecisions.id }).from(statusDecisions)
      .innerJoin(workAssessments, and(eq(workAssessments.id, statusDecisions.assessmentId),
        eq(workAssessments.companyId, statusDecisions.companyId), eq(workAssessments.issueId, statusDecisions.issueId)))
      .where(and(eq(statusDecisions.id, nativeRunFinalizations.decisionId),
        eq(statusDecisions.companyId, nativeRunFinalizations.companyId), eq(statusDecisions.issueId, nativeRunFinalizations.issueId),
        eq(statusDecisions.assessmentId, nativeRunFinalizations.assessmentId),
        eq(workAssessments.runId, nativeRunFinalizations.runId), eq(workAssessments.resultId, nativeRunFinalizations.resultId),
        sql`${statusDecisions.decisionJson}->'effects' @> jsonb_build_array(jsonb_build_object(
          'kind', 'record_finalization_error', 'cause', ${nativeRunFinalizations.failureCode}::text))`))),
    sql`${issues.updatedAt} <= ${nativeRunFinalizations.updatedAt}`,
    sql`not exists (select 1 from heartbeat_runs successor
      where successor.company_id = ${nativeRunFinalizations.companyId} and successor.id <> ${nativeRunFinalizations.runId}
        and (successor.context_snapshot->>'issueId' = ${nativeRunFinalizations.issueId}::text
          or successor.issue_id = ${nativeRunFinalizations.issueId})
        and successor.created_at > ${nativeRunFinalizations.updatedAt})`)!;
}

const nativeResultCommitCandidateStatements = preparedStatements((db: Db, shape: ResultCommitCandidateShape) => {
  const [hasCompany, hasIssue, hasRun, hasAfter] = shape.split(":").map((flag) => flag === "1");
  return db
    .select({
      id: nativeRunFinalizations.runId,
      companyId: nativeRunFinalizations.companyId,
      issueId: nativeRunFinalizations.issueId,
      nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
      leaseOwner: nativeRunFinalizations.leaseOwner,
      leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
    })
    .from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
      eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId),
    ))
    .innerJoin(issues, and(
      eq(issues.id, nativeRunFinalizations.issueId),
      eq(issues.companyId, nativeRunFinalizations.companyId),
    ))
    .innerJoin(nativeRunResults, and(
      eq(nativeRunResults.id, nativeRunFinalizations.resultId),
      eq(nativeRunResults.runId, nativeRunFinalizations.runId),
      eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
      eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
      sql`${nativeRunResults.schemaStatus} = 'accepted'`,
    ))
    .where(and(
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
      nativeRunnerOwnershipNotHeldCondition(),
      isNotNull(nativeRunFinalizations.resultId),
      sql`${nativeRunFinalizations.phase} not in ('committed', 'terminal_failure')`,
      not(pendingNativeStatusEffectsCondition(db)),
      not(recordedFinalizationErrorCondition(db)),
      exists(db.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
        eq(workspaceOperations.companyId, nativeRunFinalizations.companyId),
        eq(workspaceOperations.issueId, nativeRunFinalizations.issueId),
        eq(workspaceOperations.heartbeatRunId, nativeRunFinalizations.runId),
        sql`${workspaceOperations.phase} = 'workspace_finalize'`,
        sql`${workspaceOperations.status} = 'succeeded'`,
      ))),
      hasCompany ? eq(nativeRunFinalizations.companyId, sql.placeholder("companyId")) : undefined,
      hasIssue ? eq(nativeRunFinalizations.issueId, sql.placeholder("issueId")) : undefined,
      hasRun ? eq(nativeRunFinalizations.runId, sql.placeholder("runId")) : undefined,
      hasAfter ? gt(nativeRunFinalizations.runId, sql.placeholder("after")) : undefined,
    ))
    .orderBy(asc(nativeRunFinalizations.runId))
    .limit(100)
    .prepare(`native_result_commit_candidates_${shape.replaceAll(":", "_")}`);
});

export function nativeResultCommitWork(db: Db, finalize = finalizeNativeRun) {
  function candidates(scope?: NativeResultCommitScope, after?: string) {
    if (supportsPreparedStatements(db)) {
      const shape: ResultCommitCandidateShape = `${scope ? 1 : 0}:${scope?.issueId ? 1 : 0}:${scope?.runId ? 1 : 0}:${after ? 1 : 0}`;
      const params: Record<string, string> = {};
      if (scope) {
        params.companyId = scope.companyId;
        if (scope.issueId) params.issueId = scope.issueId;
        if (scope.runId) params.runId = scope.runId;
      }
      if (after) params.after = after;
      return nativeResultCommitCandidateStatements(db, shape).execute(params);
    }
    return db.select({ id: nativeRunFinalizations.runId, companyId: nativeRunFinalizations.companyId,
      issueId: nativeRunFinalizations.issueId, nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
      leaseOwner: nativeRunFinalizations.leaseOwner, leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
    }).from(nativeRunFinalizations)
      .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, nativeRunFinalizations.runId),
        eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId), eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId)))
      .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, nativeRunFinalizations.companyId)))
      .innerJoin(nativeRunResults, and(eq(nativeRunResults.id, nativeRunFinalizations.resultId),
        eq(nativeRunResults.runId, nativeRunFinalizations.runId), eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
        eq(nativeRunResults.issueId, nativeRunFinalizations.issueId), sql`${nativeRunResults.schemaStatus} = 'accepted'`))
      .where(and(sql`${heartbeatRuns.runtimeMode} = 'native'`, nativeRunnerOwnershipNotHeldCondition(),
        isNotNull(nativeRunFinalizations.resultId),
        sql`${nativeRunFinalizations.phase} not in ('committed', 'terminal_failure')`,
        not(pendingNativeStatusEffectsCondition(db)),
        not(recordedFinalizationErrorCondition(db)),
        exists(db.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
          eq(workspaceOperations.companyId, nativeRunFinalizations.companyId),
          eq(workspaceOperations.issueId, nativeRunFinalizations.issueId), eq(workspaceOperations.heartbeatRunId, nativeRunFinalizations.runId),
          sql`${workspaceOperations.phase} = 'workspace_finalize'`, sql`${workspaceOperations.status} = 'succeeded'`,
        ))),
        scope ? eq(nativeRunFinalizations.companyId, scope.companyId) : undefined,
        scope?.issueId ? eq(nativeRunFinalizations.issueId, scope.issueId) : undefined,
        scope?.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined,
        after ? gt(nativeRunFinalizations.runId, after) : undefined,
      )).orderBy(asc(nativeRunFinalizations.runId)).limit(100);
  }
  function entry(row: Awaited<ReturnType<typeof candidates>>[number]): Entry {
    return { id: row.id, companyId: row.companyId, issueId: row.issueId,
      dueAt: Math.max(row.nextAttemptAt?.getTime() ?? 0, row.leaseOwner ? row.leaseExpiresAt?.getTime() ?? 0 : 0) };
  }
  async function load(scope?: NativeResultCommitScope, signal?: AbortSignal, canRun = () => true): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after: string | undefined;
    while (canRun() && !signal?.aborted) {
      const rows = await candidates(scope, after);
      entries.push(...rows.map(entry));
      if (rows.length < 100) return entries;
      after = rows[rows.length - 1].id;
    }
    throw new Error("Native result commit discovery stopped");
  }
  async function check(current: Entry, signal?: AbortSignal): Promise<Entry | null> {
    if (signal?.aborted) throw new Error("Native result commit stopped");
    const scope = { companyId: current.companyId, issueId: current.issueId, runId: current.id };
    const [row] = await candidates(scope);
    if (!row) return null;
    const due = entry(row);
    // The live heartbeat commits its own result. Its release wakes this queue;
    // the recheck still finds the run if that notification is lost.
    if (liveNativeFinalizationReserved(current.id)) return { ...due, dueAt: Math.max(due.dueAt, Date.now() + LIVE_HEARTBEAT_RECHECK_MS) };
    if (due.dueAt > Date.now()) return due;
    const [run] = await db.select({ profile: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, current.companyId), eq(heartbeatRuns.id, current.id)));
    if (!run) return null;
    if (signal?.aborted) throw new Error("Native result commit stopped");
    try {
      // This worker often finishes a run in place of its live heartbeat. Post
      // the agent's reply in the same pass, as the heartbeat would; the
      // presentation worker remains the retry owner if this attempt fails.
      await finalize({ db, runId: current.id, workspaceFinalizeStatus: "succeeded", projectRunStatus: true,
        onlyWhenDue: true, skipNativeReviewResponse: true,
        preserveProviderAttempt: Boolean(readNativeWorkspaceSyncReference(run.profile?.nativeWorkspaceSync)),
      });
    } catch (error) {

      if (!(error instanceof NativeFinalizationDeferredError)) {
        await recordNativeFinalizationFailure({ db, runId: current.id, error, projectRunStatus: true });
      }
    }
    const [remaining] = await candidates(scope);
    if (!remaining) return null;
    const next = entry(remaining);


    return next.dueAt > Date.now() ? next : { ...next, dueAt: Date.now() + 30_000 };
  }
  function register(coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean,
    canRecover: () => Promise<boolean> = async () => true) {
    return registerScopedDeadlineWork(coordinator, {
      queue: DELIVERY_QUEUES.nativeResultCommit, batchSize: 1,
      decodeScope: (hint: string): NativeResultCommitScope | undefined => hint === "*" ? undefined : JSON.parse(hint),
      matches: (item: Entry, scope?: NativeResultCommitScope) => !scope || item.companyId === scope.companyId
        && (!scope.issueId || item.issueId === scope.issueId) && (!scope.runId || item.id === scope.runId),
      load: async (scope, signal) => await canRecover() ? load(scope, signal, canRun) : [],
      check: async (item, signal) => {
        if (!canRun()) throw new Error("Native result commit paused");
        return await canRecover() ? check(item, signal) : null;
      },
    }, canRun);
  }
  return { load, check, register };
}
