import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { neverStartedDispatchCancellationPredicate } from "./pre-dispatch-review-wait.js";

const UNSTARTED_SUPERSEDED_RUN_CODES = [
  "recovery_no_longer_needed",
  "issue_closed_before_start",
  "issue_execution_lock_changed",
  "issue_disposition_repair_superseded",
];
const PRE_DISPATCH_SUPPRESSED_REPAIR_CODE = "legacy_disposition_repair_suppressed";

export function isSuppressedDispositionRepairRun(run: {
  status: string;
  errorCode: string | null | undefined;
  startedAt?: Date | null;
}): boolean {
  return (
    run.status === "cancelled" &&
    (run.errorCode === PRE_DISPATCH_SUPPRESSED_REPAIR_CODE ||
      (run.errorCode === "issue_disposition_repair_superseded" && run.startedAt == null))
  );
}

export function taskAttemptCondition(run: { status: SQL | typeof heartbeatRuns.status; startedAt: SQL | typeof heartbeatRuns.startedAt;
  errorCode: SQL | typeof heartbeatRuns.errorCode } = heartbeatRuns) {
  return sql`not (${run.status} = 'cancelled' and ((${run.startedAt} is null
    and coalesce(${run.errorCode}, '') in (${sql.join(UNSTARTED_SUPERSEDED_RUN_CODES.map(code => sql`${code}`), sql`, `)}))
    or coalesce(${run.errorCode}, '') = ${PRE_DISPATCH_SUPPRESSED_REPAIR_CODE}))`;
}

// The queued-run gate cancels a system wake whose task moved on before the run
// started (closed, or handed to another assignee). Nothing ran and no person's
// input was attached, so it is not an attempt to present or retry.
const STALE_SYSTEM_DISPATCH_CODES = ["issue_terminal_status", "issue_assignee_changed"];
const RUN_INPUT_KEYS = ["commentId", "wakeCommentId", "firstTurnQueuedInput", "taskRetry", "taskRetryRequestId",
  "taskRetrySourceRunId", "queuedCommentInterrupt"];
const RUN_INPUT_LISTS = ["wakeCommentIds", "queuedCommentSourceWakeIds"];

function carriesRunInput(value: SQL) {
  return sql`(coalesce(${value} ?| array[${sql.join(RUN_INPUT_KEYS.map(key => sql`${key}`), sql`, `)}]::text[], false)
    or ${sql.join(RUN_INPUT_LISTS.map(key => sql`coalesce(${value}->${key}, '[]'::jsonb) not in ('[]'::jsonb, 'null'::jsonb)`), sql` or `)})`;
}

/** A never-started, system-only dispatch cancellation by the queued-run gate. */
export function staleSystemDispatchCancellationCondition() {
  return sql`(${heartbeatRuns.status} = 'cancelled'
    and ${heartbeatRuns.errorCode} in (${sql.join(STALE_SYSTEM_DISPATCH_CODES.map(code => sql`${code}`), sql`, `)})
    and ${heartbeatRuns.retryOfRunId} is null
    and ${heartbeatRuns.triggerDetail} = 'system'
    and ${heartbeatRuns.resultJson}->>'timeoutSource' = 'stale_queued_run_gate'
    and ${heartbeatRuns.resultJson}->>'stopReason' = ${heartbeatRuns.errorCode}
    and not ${carriesRunInput(sql`${heartbeatRuns.contextSnapshot}`)}
    and ${neverStartedDispatchCancellationPredicate()}
    and not exists (select 1 from ${agentWakeupRequests}
      where ${agentWakeupRequests.companyId} = ${heartbeatRuns.companyId} and ${agentWakeupRequests.runId} = ${heartbeatRuns.id}
        and (${agentWakeupRequests.requestedByActorType} is distinct from 'system'
          or ${carriesRunInput(sql`${agentWakeupRequests.payload}`)}
          or ${carriesRunInput(sql`${agentWakeupRequests.payload}->'_paperclipWakeContext'`)})))`;
}

/** `taskAttemptCondition` for `heartbeat_runs` itself, also skipping stale
 * system dispatch cancellations. The task view, Retry eligibility and Retry
 * admission use this same rule, so they agree on the latest attempt. */
export function latestTaskAttemptCondition() {
  return sql`(${taskAttemptCondition()} and not coalesce(${staleSystemDispatchCancellationCondition()}, false))`;
}

export function liveExecutionOwnerCondition(companyId: string, issueId: SQL | string) {
  return sql`${heartbeatRuns.status} in ('queued', 'running') and ${heartbeatRuns.id} = (select ${issues.executionRunId} from ${issues}
    where ${issues.companyId} = ${companyId} and ${issues.id} = ${issueId})`;
}

const REFUSALS_A_CLICK_CANNOT_CHANGE: ReadonlySet<string> = new Set([
  "cancelled_by_operator", "retry_source_changed", "workspace_owner_stop_required", "previous_execution_unverified",
]);

export function heldRetryOffersRetry(reason: string | null | undefined, cleanupSettling = false): boolean {
  if (!reason) return true;
  return !REFUSALS_A_CLICK_CANNOT_CHANGE.has(reason) && (reason !== "cleanup_quarantined" || !cleanupSettling);
}

/**
 * Index-backed batched latest attempt run lookup across issues using three
 * `LEFT JOIN LATERAL` probes (`issue_id`, `native_issue_id`, `context_snapshot->>'issueId'`)
 * without casting indexed UUID columns to text.
 */
export async function loadLatestAttemptRunIdsForIssues(
  db: Pick<Db, "select">,
  companyId: string,
  issueIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(issueIds)];
  const latestByIssue = new Map<string, string>();
  if (!uniqueIds.length) return latestByIssue;
  const requested = sql`unnest(${sql.param(uniqueIds)}::text[]) as req_attempt_issues(issue_id)`;
  const reqIssueId = sql<string>`"req_attempt_issues"."issue_id"`;
  const reqUuid = canonicalExecutionUuid(reqIssueId);
  const byIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(sql`${reqUuid} is not null`, eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, reqUuid), latestTaskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_issue");
  const byNativeIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(sql`${reqUuid} is not null`, eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, reqUuid), latestTaskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_native");
  const byCtxIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${reqIssueId}`, latestTaskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_ctx");
  const rows = await db.select({
    issueId: reqIssueId, issueRunId: byIssueId.id, issueRunCreatedAt: byIssueId.createdAt,
    nativeRunId: byNativeIssueId.id, nativeRunCreatedAt: byNativeIssueId.createdAt,
    ctxRunId: byCtxIssueId.id, ctxRunCreatedAt: byCtxIssueId.createdAt,
  }).from(requested).leftJoinLateral(byIssueId, sql`true`).leftJoinLateral(byNativeIssueId, sql`true`).leftJoinLateral(byCtxIssueId, sql`true`);
  for (const row of rows) {
    const candidates = [
      row.issueRunId && row.issueRunCreatedAt ? { id: row.issueRunId, createdAt: row.issueRunCreatedAt } : null,
      row.nativeRunId && row.nativeRunCreatedAt ? { id: row.nativeRunId, createdAt: row.nativeRunCreatedAt } : null,
      row.ctxRunId && row.ctxRunCreatedAt ? { id: row.ctxRunId, createdAt: row.ctxRunCreatedAt } : null,
    ].filter((c): c is { id: string; createdAt: Date } => c !== null);
    if (!candidates.length) continue;
    candidates.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
    latestByIssue.set(row.issueId, candidates[0]!.id);
  }
  return latestByIssue;
}

export async function resolveHeldTaskRetryRefusals(
  db: Pick<Db, "select">,
  companyId: string,
  candidates: ReadonlyMap<string, { sourceRunId: string; reason: string }>,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (!candidates.size) return resolved;
  const latestByIssue = await loadLatestAttemptRunIdsForIssues(db, companyId, [...candidates.keys()]);
  for (const [issueId, candidate] of candidates) {
    if (candidate.sourceRunId === latestByIssue.get(issueId)) resolved.set(issueId, candidate.reason);
  }
  return resolved;
}

export async function heldTaskRetryRefusals(
  db: Pick<Db, "select" | "selectDistinctOn">,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, string>> {
  if (!issueIds.length) return new Map();
  const issueId = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
  const rows = await db.selectDistinctOn([issueId], {
    issueId,
    sourceRunId: sql<string | null>`${agentWakeupRequests.payload}#>>'{taskRetry,sourceRunId}'`,
    reason: sql<string | null>`${agentWakeupRequests.payload}#>>'{executionWait,reason}'`,
  }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    eq(agentWakeupRequests.reason, "task_retry"),
    sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
    isNull(agentWakeupRequests.runId),
    inArray(issueId, issueIds),
    sql`${agentWakeupRequests.payload}#>>'{executionWait,reason}' is not null`,
  )).orderBy(issueId, desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id));
  const candidates = new Map<string, { sourceRunId: string; reason: string }>();
  for (const row of rows) {
    if (row.reason && row.sourceRunId) candidates.set(row.issueId, { sourceRunId: row.sourceRunId, reason: row.reason });
  }
  return resolveHeldTaskRetryRefusals(db, companyId, candidates);
}
