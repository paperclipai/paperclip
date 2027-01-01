import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  documentRevisions,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issues,
  issueWorkProducts,
  workspaceOperations,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { inUuidArray, sqlPositiveIntLiteral } from "../database-id-filter.js";
import { queryActivityLivenessEventStatsForRuns } from "./activity-issue-queries.js";
import { classifyRunLiveness } from "./run-liveness.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function supportsPreparedStatements(db: Db): boolean {
  return (
    typeof db === "object"
    && db !== null
    && typeof (db as { transaction?: unknown }).transaction === "function"
    && "_" in db
  );
}

function countValue(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function dateValue(value: unknown) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function latestDate(...values: unknown[]) {
  let latest: Date | null = null;
  for (const value of values) {
    const parsed = dateValue(value);
    if (!parsed) continue;
    if (!latest || parsed.getTime() > latest.getTime()) latest = parsed;
  }
  return latest;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Finished runs of one issue that have no liveness classification yet.
 *
 * Selects at most `limit` candidate run IDs through issue-scoped indexes first
 * (`heartbeat_runs_company_native_issue_created_idx`,
 * `heartbeat_runs_company_issue_created_idx`,
 * `heartbeat_runs_company_ctx_issue_created_idx`, and
 * `activity_log_company_entity_created_idx` -> `heartbeat_runs_pkey`) with
 * `liveness_state` fenced so PostgreSQL never scans company-wide
 * `heartbeat_runs_company_liveness_idx` or detoasts `context_snapshot` /
 * `result_json` on non-candidate rows, then probes `heartbeat_runs_pkey` via
 * `CROSS JOIN LATERAL` for only the surviving `<= limit` runs.
 */
export function missingRunLivenessCandidatesQuery(
  db: Db,
  companyId: string,
  issueId: string,
  limit: number,
) {
  const limitLiteral = sqlPositiveIntLiteral(limit);
  const isIssueUuid = UUID_PATTERN.test(issueId);
  // Intentional planner fence: keep `liveness_state IS NULL` non-sargable so
  // PostgreSQL probes each issue-scoped index rather than scanning or
  // BitmapAnd-ing company-wide `heartbeat_runs_company_liveness_idx`.
  const unclassifiedFinishedSql = sql`(case when hr.liveness_state is null then true else false end)
    and hr.status not in ('queued', 'running')`;

  const directUuidBranchesSql = isIssueUuid
    ? sql`
      (
        select hr.id as run_id
        from ${heartbeatRuns} hr
        where hr.company_id = ${companyId}::uuid
          and hr.native_issue_id = ${issueId}::uuid
          and hr.native_issue_id is not null
          and ${unclassifiedFinishedSql}
        order by hr.created_at desc nulls first, hr.id desc nulls first
        limit ${limitLiteral}
      )
      union
      (
        select hr.id as run_id
        from ${heartbeatRuns} hr
        where hr.company_id = ${companyId}::uuid
          and hr.issue_id = ${issueId}::uuid
          and ${unclassifiedFinishedSql}
        order by hr.created_at desc
        limit ${limitLiteral}
      )
      union
    `
    : sql``;

  const candidateRunsSubquery = sql`(
    select candidate.run_id
    from (
      ${directUuidBranchesSql}
      (
        select hr.id as run_id
        from ${heartbeatRuns} hr
        where hr.company_id = ${companyId}::uuid
          and (hr.context_snapshot ->> 'issueId') = ${issueId}
          and ${unclassifiedFinishedSql}
        order by hr.created_at desc
        limit ${limitLiteral}
      )
      union
      (
        select hr.id as run_id
        from (
          select distinct raw_al.run_id
          from (
            select al.run_id
            from ${activityLog} al
            where al.company_id = ${companyId}::uuid
              and al.entity_type = 'issue'
              and al.entity_id = ${issueId}
            offset 0
          ) raw_al
          where raw_al.run_id is not null
        ) al_runs
        inner join ${heartbeatRuns} hr
          on hr.id = al_runs.run_id
         and coalesce(hr.company_id, hr.company_id) = ${companyId}::uuid
        where ${unclassifiedFinishedSql}
        limit ${limitLiteral}
      )
    ) candidate
    limit ${limitLiteral}
  ) as candidate_runs`;

  if (!supportsPreparedStatements(db)) {
    return db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        resultJson: heartbeatRuns.resultJson,
        stdoutExcerpt: heartbeatRuns.stdoutExcerpt,
        stderrExcerpt: heartbeatRuns.stderrExcerpt,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        continuationAttempt: heartbeatRuns.continuationAttempt,
      })
      .from(heartbeatRuns)
      .innerJoin(candidateRunsSubquery, sql`${heartbeatRuns.id} = candidate_runs.run_id`)
      .where(sql`coalesce(${heartbeatRuns.companyId}, ${heartbeatRuns.companyId}) = ${companyId}::uuid`);
  }

  return db
    .select({
      id: sql<string>`hr_lat."id"`.mapWith(heartbeatRuns.id),
      companyId: sql<string>`hr_lat."company_id"`.mapWith(heartbeatRuns.companyId),
      status: sql<string>`hr_lat."status"`.mapWith(heartbeatRuns.status),
      contextSnapshot: sql<Record<string, unknown> | null>`hr_lat."context_snapshot"`.mapWith(
        heartbeatRuns.contextSnapshot,
      ),
      resultJson: sql<Record<string, unknown> | null>`hr_lat."result_json"`.mapWith(
        heartbeatRuns.resultJson,
      ),
      stdoutExcerpt: sql<string | null>`hr_lat."stdout_excerpt"`.mapWith(
        heartbeatRuns.stdoutExcerpt,
      ),
      stderrExcerpt: sql<string | null>`hr_lat."stderr_excerpt"`.mapWith(
        heartbeatRuns.stderrExcerpt,
      ),
      error: sql<string | null>`hr_lat."error"`.mapWith(heartbeatRuns.error),
      errorCode: sql<string | null>`hr_lat."error_code"`.mapWith(heartbeatRuns.errorCode),
      continuationAttempt: sql<number>`hr_lat."continuation_attempt"`.mapWith(
        heartbeatRuns.continuationAttempt,
      ),
    })
    .from(sql`${candidateRunsSubquery}
      cross join lateral (
        select *
        from ${heartbeatRuns} hr_pk
        where hr_pk.id = candidate_runs.run_id
          and coalesce(hr_pk.company_id, hr_pk.company_id) = ${companyId}::uuid
        offset 0
      ) as hr_lat`);
}

/**
 * Classifies and persists missing liveness states for up to `batchSize`
 * settled runs of one issue in three bounded database waves (candidate lookup,
 * one parallel `GROUP BY` evidence wave across all candidate run IDs, and one
 * set-based `unnest` `UPDATE`), replacing the former `6 * N` serial per-run
 * query/update loop.
 */
export async function backfillMissingRunLivenessForIssue(
  db: Db,
  companyId: string,
  issueId: string,
  batchSize: number,
): Promise<number> {
  const runs = await missingRunLivenessCandidatesQuery(db, companyId, issueId, batchSize);
  if (runs.length === 0) return 0;

  if (!supportsPreparedStatements(db)) {
    const [issue, eventStatsByRunId] = await Promise.all([
      db
        .select({
          status: issues.status,
          title: issues.title,
          description: issues.description,
          workMode: issues.workMode,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .then((rows) => rows[0] ?? null),
      queryActivityLivenessEventStatsForRuns(
        db,
        companyId,
        runs.map((run) => run.id),
      ),
    ]);
    for (const run of runs) {
      const context = asRecord(run.contextSnapshot);
      const continuationAttempt =
        readNumber(context?.continuationAttempt) ??
        readNumber(context?.livenessContinuationAttempt) ??
        run.continuationAttempt ??
        0;
      const [[commentStats], [documentStats], [workProductStats], [workspaceOperationStats], [activityStats]] =
        await Promise.all([
          db
            .select({ count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${issueComments.createdAt})` })
            .from(issueComments)
            .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, run.id))),
          db
            .select({
              count: sql<number>`count(*)::int`,
              planCount: sql<number>`count(*) filter (where ${issueDocuments.key} = 'plan')::int`,
              latestAt: sql<Date | null>`max(${documentRevisions.createdAt})`,
            })
            .from(documentRevisions)
            .innerJoin(issueDocuments, eq(documentRevisions.documentId, issueDocuments.documentId))
            .where(
              and(
                eq(documentRevisions.companyId, companyId),
                eq(documentRevisions.createdByRunId, run.id),
                eq(issueDocuments.companyId, companyId),
                eq(issueDocuments.issueId, issueId),
                sql`${issueDocuments.key} != ${ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY}`,
              ),
            ),
          db
            .select({ count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${issueWorkProducts.createdAt})` })
            .from(issueWorkProducts)
            .where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, issueId), eq(issueWorkProducts.createdByRunId, run.id))),
          db
            .select({ count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${workspaceOperations.startedAt})` })
            .from(workspaceOperations)
            .where(and(eq(workspaceOperations.companyId, companyId), eq(workspaceOperations.heartbeatRunId, run.id))),
          db
            .select({ count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${activityLog.createdAt})` })
            .from(activityLog)
            .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, run.id))),
        ]);
      const eventStats = eventStatsByRunId.get(run.id);
      const classification = classifyRunLiveness({
        runStatus: run.status,
        issue,
        resultJson: asRecord(run.resultJson),
        stdoutExcerpt: run.stdoutExcerpt,
        stderrExcerpt: run.stderrExcerpt,
        error: run.error,
        errorCode: run.errorCode,
        continuationAttempt,
        evidence: {
          issueCommentsCreated: countValue(commentStats?.count),
          documentRevisionsCreated: countValue(documentStats?.count),
          planDocumentRevisionsCreated: countValue(documentStats?.planCount),
          workProductsCreated: countValue(workProductStats?.count),
          workspaceOperationsCreated: countValue(workspaceOperationStats?.count),
          activityEventsCreated: countValue(activityStats?.count),
          toolOrActionEventsCreated: countValue(eventStats?.count),
          latestEvidenceAt: latestDate(
            commentStats?.latestAt,
            documentStats?.latestAt,
            workProductStats?.latestAt,
            workspaceOperationStats?.latestAt,
            activityStats?.latestAt,
            eventStats?.latestAt,
          ),
        },
      });
      await db
        .update(heartbeatRuns)
        .set({
          livenessState: classification.livenessState,
          livenessReason: classification.livenessReason,
          continuationAttempt: classification.continuationAttempt,
          lastUsefulActionAt: classification.lastUsefulActionAt,
          nextAction: classification.nextAction,
          updatedAt: new Date(),
        })
        .where(and(eq(heartbeatRuns.id, run.id), sql`${heartbeatRuns.livenessState} is null`));
    }
    return runs.length;
  }

  const runIds = runs.map((run) => run.id);

  const [
    issue,
    eventStatsByRunId,
    commentStatsRows,
    documentStatsRows,
    workProductStatsRows,
    workspaceOperationStatsRows,
    activityStatsRows,
  ] = await Promise.all([
    db
      .select({
        status: issues.status,
        title: issues.title,
        description: issues.description,
        workMode: issues.workMode,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
      .then((rows) => rows[0] ?? null),
    queryActivityLivenessEventStatsForRuns(db, companyId, runIds),
    db
      .select({
        runId: issueComments.createdByRunId,
        count: sql<number>`count(*)::int`,
        latestAt: sql<Date | null>`max(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          eq(issueComments.issueId, issueId),
          inUuidArray(issueComments.createdByRunId, runIds),
        ),
      )
      .groupBy(issueComments.createdByRunId),
    db
      .select({
        runId: documentRevisions.createdByRunId,
        count: sql<number>`count(*)::int`,
        planCount: sql<number>`count(*) filter (where ${issueDocuments.key} = 'plan')::int`,
        latestAt: sql<Date | null>`max(${documentRevisions.createdAt})`,
      })
      .from(issueDocuments)
      .innerJoin(
        documentRevisions,
        and(
          eq(documentRevisions.documentId, issueDocuments.documentId),
          eq(documentRevisions.companyId, companyId),
          inUuidArray(documentRevisions.createdByRunId, runIds),
        ),
      )
      .where(
        and(
          eq(issueDocuments.companyId, companyId),
          eq(issueDocuments.issueId, issueId),
          sql`${issueDocuments.key} != ${ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY}`,
        ),
      )
      .groupBy(documentRevisions.createdByRunId),
    db
      .select({
        runId: issueWorkProducts.createdByRunId,
        count: sql<number>`count(*)::int`,
        latestAt: sql<Date | null>`max(${issueWorkProducts.createdAt})`,
      })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.issueId, issueId),
          inUuidArray(issueWorkProducts.createdByRunId, runIds),
        ),
      )
      .groupBy(issueWorkProducts.createdByRunId),
    db
      .select({
        runId: workspaceOperations.heartbeatRunId,
        count: sql<number>`count(*)::int`,
        latestAt: sql<Date | null>`max(${workspaceOperations.startedAt})`,
      })
      .from(workspaceOperations)
      .where(
        and(
          eq(workspaceOperations.companyId, companyId),
          inUuidArray(workspaceOperations.heartbeatRunId, runIds),
        ),
      )
      .groupBy(workspaceOperations.heartbeatRunId),
    db
      .select({
        runId: activityLog.runId,
        count: sql<number>`count(*)::int`,
        latestAt: sql<Date | null>`max(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(
        and(
          // Fence company_id so PostgreSQL probes activity_log_run_id_idx directly
          // rather than BitmapAnd-ing company-wide activity_log_company_created_idx.
          sql`coalesce(${activityLog.companyId}, ${activityLog.companyId}) = ${companyId}::uuid`,
          inUuidArray(activityLog.runId, runIds),
        ),
      )
      .groupBy(activityLog.runId),
  ]);

  const commentStatsByRunId = new Map(
    commentStatsRows.filter((row): row is typeof row & { runId: string } => Boolean(row.runId)).map((row) => [row.runId, row]),
  );
  const documentStatsByRunId = new Map(
    documentStatsRows.filter((row): row is typeof row & { runId: string } => Boolean(row.runId)).map((row) => [row.runId, row]),
  );
  const workProductStatsByRunId = new Map(
    workProductStatsRows.filter((row): row is typeof row & { runId: string } => Boolean(row.runId)).map((row) => [row.runId, row]),
  );
  const workspaceOperationStatsByRunId = new Map(
    workspaceOperationStatsRows.filter((row): row is typeof row & { runId: string } => Boolean(row.runId)).map((row) => [row.runId, row]),
  );
  const activityStatsByRunId = new Map(
    activityStatsRows.filter((row): row is typeof row & { runId: string } => Boolean(row.runId)).map((row) => [row.runId, row]),
  );

  const updates: Array<{
    run_id: string;
    liveness_state: string;
    liveness_reason: string;
    continuation_attempt: number;
    last_useful_action_at: string | null;
    next_action: string | null;
  }> = [];

  for (const run of runs) {
    const context = asRecord(run.contextSnapshot);
    const continuationAttempt =
      readNumber(context?.continuationAttempt) ??
      readNumber(context?.livenessContinuationAttempt) ??
      run.continuationAttempt ??
      0;

    const commentStats = commentStatsByRunId.get(run.id);
    const documentStats = documentStatsByRunId.get(run.id);
    const workProductStats = workProductStatsByRunId.get(run.id);
    const workspaceOperationStats = workspaceOperationStatsByRunId.get(run.id);
    const activityStats = activityStatsByRunId.get(run.id);
    const eventStats = eventStatsByRunId.get(run.id);

    const classification = classifyRunLiveness({
      runStatus: run.status,
      issue,
      resultJson: asRecord(run.resultJson),
      stdoutExcerpt: run.stdoutExcerpt,
      stderrExcerpt: run.stderrExcerpt,
      error: run.error,
      errorCode: run.errorCode,
      continuationAttempt,
      evidence: {
        issueCommentsCreated: countValue(commentStats?.count),
        documentRevisionsCreated: countValue(documentStats?.count),
        planDocumentRevisionsCreated: countValue(documentStats?.planCount),
        workProductsCreated: countValue(workProductStats?.count),
        workspaceOperationsCreated: countValue(workspaceOperationStats?.count),
        activityEventsCreated: countValue(activityStats?.count),
        toolOrActionEventsCreated: countValue(eventStats?.count),
        latestEvidenceAt: latestDate(
          commentStats?.latestAt,
          documentStats?.latestAt,
          workProductStats?.latestAt,
          workspaceOperationStats?.latestAt,
          activityStats?.latestAt,
          eventStats?.latestAt,
        ),
      },
    });

    updates.push({
      run_id: run.id,
      liveness_state: classification.livenessState,
      liveness_reason: classification.livenessReason,
      continuation_attempt: classification.continuationAttempt,
      last_useful_action_at: classification.lastUsefulActionAt
        ? classification.lastUsefulActionAt.toISOString()
        : null,
      next_action: classification.nextAction ?? null,
    });
  }

  const nowIso = new Date().toISOString();
  const updatesJson = JSON.stringify(updates);
  await db.execute(sql`
    update ${heartbeatRuns} as hr
    set
      liveness_state = u.liveness_state,
      liveness_reason = u.liveness_reason,
      continuation_attempt = u.continuation_attempt,
      last_useful_action_at = u.last_useful_action_at,
      next_action = u.next_action,
      updated_at = ${nowIso}::timestamptz
    from jsonb_to_recordset(${updatesJson}::jsonb) as u(
      run_id uuid,
      liveness_state text,
      liveness_reason text,
      continuation_attempt int,
      last_useful_action_at timestamptz,
      next_action text
    )
    where hr.id = u.run_id
      and coalesce(hr.company_id, hr.company_id) = ${companyId}::uuid
      and hr.liveness_state is null
  `);

  return runs.length;
}
