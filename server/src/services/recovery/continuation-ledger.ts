import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, heartbeatRuns, issueComments, issueRecoveryActions, type Db } from "@paperclipai/db";
import { STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE } from "./stranded-succeeded-in-progress.js";

export const ASSIGNED_WORK_CONTINUED_ACTION = "issue.continued_automatically";
export const SCHEDULER_TRANSIENT_RETRY_REASON = "transient_failure";
export const AUTOMATIC_RETRY_REASONS = [SCHEDULER_TRANSIENT_RETRY_REASON, "server_restart", "interrupted_preparation"];
export const SHARED_CONTINUATION_WINDOW_MS = 60 * 60_000;
export const FRESH_CONTINUATION_SCHEMA = "paperclip.fresh-continuation.v1" as const;

export function startedOrPendingAutomaticRetry() {
  return sql`not (${heartbeatRuns.status} = 'cancelled' and ${heartbeatRuns.startedAt} is null
    and coalesce(${heartbeatRuns.errorCode}, '') = 'execution_reconciliation_required')`;
}

export async function freshContinuationTimes(db: Db, companyId: string, issueId: string, since: Date) {
  const rows = await db.select({ recordedAt: sql<string>`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}'`,
    trigger: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,trigger}'` }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
    sql`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}' > ${since.toISOString()}`)).limit(64);
  return rows.map(row => ({ at: new Date(row.recordedAt), trigger: row.trigger }))
    .filter(record => Number.isFinite(record.at.getTime()) && record.at.getTime() > since.getTime());
}

export async function sharedContinuationAttempts(db: Db, companyId: string, issueId: string, at: Date): Promise<Date[]> {
  const since = new Date(at.getTime() - SHARED_CONTINUATION_WINDOW_MS);
  const [plainContinuations, retries, fresh] = await Promise.all([
    db.select({ createdAt: activityLog.createdAt }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      eq(activityLog.action, ASSIGNED_WORK_CONTINUED_ACTION), gte(activityLog.createdAt, since),
      sql`${activityLog.details}->>'outcome' = 'queued'`,
      sql`coalesce(${activityLog.details}->>'continuedFromSavedWork', '') <> 'true'`)).limit(64),
    db.select({ createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      or(
        inArray(heartbeatRuns.scheduledRetryReason, AUTOMATIC_RETRY_REASONS),
        sql`${heartbeatRuns.contextSnapshot}->>'source' = ${STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE}`,
      ),
      gte(heartbeatRuns.createdAt, since),
      startedOrPendingAutomaticRetry())).limit(64),
    freshContinuationTimes(db, companyId, issueId, since),
  ]);
  return [...plainContinuations.map(row => row.createdAt), ...retries.map(row => row.createdAt), ...fresh.map(record => record.at)]
    .sort((a, b) => a.getTime() - b.getTime());
}

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  return null;
}

/**
 * The most recent real progress or explicit human intervention on an issue (a
 * succeeded run, a user comment, or a user-initiated retry/wakeup), in epoch
 * milliseconds. Fresh continuations recorded before it no longer count toward
 * the consecutive caps.
 */
export async function freshContinuationResetAt(db: Db, companyId: string, issueId: string): Promise<number | null> {
  const runForIssue = or(
    eq(heartbeatRuns.nativeIssueId, issueId),
    eq(heartbeatRuns.issueId, issueId),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
  );
  const [[succeededRun], [humanComment], [humanWake], [humanRetryRun]] = await Promise.all([
    db.select({ at: sql<Date | string | null>`max(${heartbeatRuns.finishedAt})` }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      runForIssue,
      eq(heartbeatRuns.status, "succeeded"),
      isNotNull(heartbeatRuns.finishedAt),
    )),
    db.select({ at: sql<Date | string | null>`max(greatest(${issueComments.createdAt}, ${issueComments.updatedAt}))` }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId),
      eq(issueComments.issueId, issueId),
      eq(issueComments.authorType, "user"),
      isNull(issueComments.deletedAt),
    )),
    db.select({ at: sql<Date | string | null>`max(${agentWakeupRequests.requestedAt})` }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.requestedByActorType, "user"),
      ne(agentWakeupRequests.status, "cancelled"),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    )),
    db.select({ at: sql<Date | string | null>`max(${heartbeatRuns.createdAt})` }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      runForIssue,
      or(
        sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'task_retry'`,
        sql`coalesce(${heartbeatRuns.contextSnapshot} ? 'explicitUserContinuation', false)`,
      ),
    )),
  ]);
  let lastResetMs: number | null = null;
  for (const raw of [succeededRun?.at, humanComment?.at, humanWake?.at, humanRetryRun?.at]) {
    const parsed = toValidDate(raw);
    if (parsed && (lastResetMs === null || parsed.getTime() > lastResetMs)) {
      lastResetMs = parsed.getTime();
    }
  }
  return lastResetMs;
}

const recordedAtSql = sql`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}'`;

function freshContinuationsSince(companyId: string, issueId: string, lastResetMs: number | null) {
  return and(
    eq(issueRecoveryActions.companyId, companyId),
    eq(issueRecoveryActions.sourceIssueId, issueId),
    sql`${issueRecoveryActions.evidence}#>>'{freshContinuation,schema}' = ${FRESH_CONTINUATION_SCHEMA}`,
    sql`${recordedAtSql} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`,
    lastResetMs !== null ? sql`(${recordedAtSql})::timestamptz > ${new Date(lastResetMs).toISOString()}::timestamptz` : undefined,
  );
}

/**
 * Counts consecutive fresh continuations recorded for an issue since the most
 * recent real progress or explicit human intervention (see
 * `freshContinuationResetAt`). Bounded by `limit` so the query remains O(1) on
 * long-lived issues.
 */
export async function consecutiveFreshContinuationCount(
  db: Db,
  companyId: string,
  issueId: string,
  limit: number,
): Promise<number> {
  if (limit <= 0) return 0;
  const lastResetMs = await freshContinuationResetAt(db, companyId, issueId);
  const rows = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
    .where(freshContinuationsSince(companyId, issueId, lastResetMs)).limit(limit);
  return rows.length;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * A stable identity for how a run failed: its error code plus its error text
 * with run-specific values (UUIDs, long hex ids, numbers) removed, so the same
 * deterministic failure on two runs has the same signature. `null` when the run
 * recorded neither, which never counts as identical to anything.
 */
export function runFailureSignature(run: { errorCode?: string | null; error?: string | null }): string | null {
  const code = run.errorCode?.trim() ?? "";
  const text = (run.error ?? "").toLowerCase().replace(UUID_PATTERN, "<id>").replace(/\b[0-9a-f]{8,}\b/g, "<hex>")
    .replace(/[0-9]+/g, "#").replace(/\s+/g, " ").trim().slice(0, 240);
  return code || text ? `${code}|${text}` : null;
}

/**
 * Failure signatures of the source runs of the most recent fresh continuations
 * of an issue since its last reset (`freshContinuationResetAt`), newest first.
 * A source run that is missing yields `null`.
 */
export async function recentFreshContinuationFailureSignatures(
  db: Db,
  companyId: string,
  issueId: string,
  limit: number,
): Promise<Array<string | null>> {
  if (limit <= 0) return [];
  const lastResetMs = await freshContinuationResetAt(db, companyId, issueId);
  const records = await db.select({ sourceRunId: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,sourceRunId}'` })
    .from(issueRecoveryActions).where(freshContinuationsSince(companyId, issueId, lastResetMs))
    .orderBy(desc(sql`(${recordedAtSql})::timestamptz`), desc(issueRecoveryActions.id)).limit(limit);
  const runIds = [...new Set(records.map(record => record.sourceRunId)
    .filter((id): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))];
  const runs = runIds.length ? await db.select({ id: heartbeatRuns.id, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds))) : [];
  const byId = new Map(runs.map(run => [run.id.toLowerCase(), runFailureSignature(run)]));
  return records.map(record => (record.sourceRunId ? byId.get(record.sourceRunId.toLowerCase()) : undefined) ?? null);
}
