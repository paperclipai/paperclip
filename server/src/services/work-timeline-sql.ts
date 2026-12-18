import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { union, unionAll } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companyMemberships,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { executionIssueCondition } from "./issue-visibility.js";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";

export function activeTimelineUser(companyId: string | SQL, userId: SQL) {
  return sql<boolean>`exists (select 1 from ${companyMemberships}
    where ${companyMemberships.companyId} = ${companyId}
      and ${companyMemberships.principalType} = 'user'
      and ${companyMemberships.principalId} = ${userId}
      and ${companyMemberships.status} = 'active')`;
}

/** Scalar ownership facts for bounded recorded creation and change events. */
type OwnershipProjectionSource = {
  companyId: SQLWrapper;
  actorType: SQLWrapper;
  actorId: SQLWrapper;
  action: SQLWrapper;
  details: SQLWrapper;
};

export function timelineOwnershipProjection(source: OwnershipProjectionSource = activityLog) {
  const record = (value: SQL) => sql`case when jsonb_typeof(${value}) = 'object' then ${value} else '{}'::jsonb end`;
  const details = record(sql`${source.details}`);
  const previous = record(sql`${details} -> '_previous'`);
  const changes = record(sql`${details} -> 'changes'`);
  const canonical = sql`${source.action} = 'issue.updated' and jsonb_typeof(${details} -> 'changes') = 'object'`;
  const changed = ["assigneeAgentId", "assigneeUserId"].map(key => {
    const change = record(sql`${changes} -> ${key}`);
    return sql`case when ${canonical} then
      (${change} ? 'from' and ${change} ? 'to' and (${change} -> 'from') is distinct from (${change} -> 'to'))
      else (${details} ? ${key} and (not (${previous} ? ${key}) or (${details} -> ${key}) is distinct from (${previous} -> ${key}))) end`;
  });
  const stringValue = (value: SQL) => sql<string | null>`case when jsonb_typeof(${value}) = 'string'
    then nullif(btrim(${value} #>> '{}'), '') else null end`;
  const targetValue = (key: string, legacyKey: string) => sql`case when ${canonical} then ${changes} -> ${key} -> 'to'
    when ${details} ? ${key} then ${details} -> ${key} else ${details} -> ${legacyKey} end`;
  const target = (key: string, legacyKey: string) => stringValue(targetValue(key, legacyKey));
  const creationAgentId = stringValue(sql`${details} -> 'assigneeAgentId'`);
  const creationUserId = stringValue(sql`${details} -> 'assigneeUserId'`);
  const sameCompanyAgent = (id: SQL) => sql`exists (select 1 from ${agents}
    where ${agents.id} = case when ${id} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then ${id}::uuid else null end and ${agents.companyId} = ${source.companyId})`;
  const knownUser = (id: SQL) => sql`(exists (select 1 from ${authUsers} where ${authUsers.id} = ${id})
    and ${activeTimelineUser(sql`${source.companyId}`, id)})`;
  const creationOwnerTypes = ["assigneeAgentId", "assigneeUserId"].map(key => sql`${details} ? ${key}
    and jsonb_typeof(${details} -> ${key}) in ('string', 'null')`);
  const cleared = ([["assigneeAgentId", "toAgentId"], ["assigneeUserId", "toUserId"]] as const).map(([key, alias], index) => sql`(
    (case when ${canonical} or ${details} ? ${key} then ${changed[index]} else ${details} ? ${alias} end)
    and jsonb_typeof(${targetValue(key, alias)}) = 'null')`);
  return {
    recorded: sql<boolean>`coalesce(position('assign' in ${source.action}) > 0 or
      (${source.action} = 'issue.updated' and (${sql.join(changed, sql` or `)})), false)`,
    cleared: sql<boolean>`coalesce(${sql.join(cleared, sql` or `)}, false)`,
    creationRecorded: sql<boolean>`coalesce((${source.action} = 'issue.created'
        or (${source.action} = 'issue.child_created' and ${details} -> 'createdByRequest' = 'true'::jsonb))
      and (${sql.join(creationOwnerTypes, sql` and `)})
      and ((${creationAgentId} is not null and ${creationUserId} is null and ${sameCompanyAgent(creationAgentId)})
        or (${creationUserId} is not null and ${creationAgentId} is null and ${knownUser(creationUserId)}))
      and ((${source.actorType} = 'agent' and ${sameCompanyAgent(sql`${source.actorId}`)})
        or (${source.actorType} = 'user' and ${knownUser(sql`${source.actorId}`)})), false)`,
    creationAgentId,
    creationUserId,
    creationParentId: stringValue(sql`${details} -> 'parentId'`),
    agentId: target("assigneeAgentId", "toAgentId"),
    userId: target("assigneeUserId", "toUserId"),
  };
}

export function ownershipActivityActionCondition(actionColumn: SQLWrapper = activityLog.action) {
  return or(
    sql`${actionColumn} in ('issue.created', 'issue.child_created', 'issue.updated')`,
    sql`position('assign' in ${actionColumn}) > 0`,
  )!;
}

function runUsageTokenTextExpr(keys: readonly string[]) {
  const candidates = keys.map((key) => {
    const rawText = sql`${heartbeatRuns.usageJson} ->> ${key}`;
    const trimmed = sql`btrim(${rawText}, E' \\t\\n\\r\\f\\v\\u00a0\\ufeff')`;
    return sql`case when jsonb_typeof(${heartbeatRuns.usageJson} -> ${key}) = 'number' then case when abs((${rawText})::numeric) <= 1.7976931348623157e+308::numeric then ${rawText} else null end when jsonb_typeof(${heartbeatRuns.usageJson} -> ${key}) = 'string' then case when length(${trimmed}) <= 400 and ${trimmed} ~ '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]{1,4})?$' then case when abs((${trimmed})::numeric) <= 1.7976931348623157e+308::numeric then ${trimmed} else null end else null end else null end`;
  });
  return sql<string | null>`case when jsonb_typeof(${heartbeatRuns.usageJson}) = 'object' then coalesce(${sql.join(candidates, sql`, `)}) else null end`;
}

export function runUsageProjection() {
  return {
    inputTokens: runUsageTokenTextExpr(["inputTokens", "input_tokens", "rawInputTokens", "raw_input_tokens"]),
    cachedInputTokens: runUsageTokenTextExpr([
      "cachedInputTokens",
      "cached_input_tokens",
      "cacheReadInputTokens",
      "cache_read_input_tokens",
    ]),
    outputTokens: runUsageTokenTextExpr(["outputTokens", "output_tokens", "rawOutputTokens", "raw_output_tokens"]),
  };
}

/**
 * Resolve a heartbeat run's issue id from inline UUID columns first, falling
 * back to context_snapshot JSONB only when both inline columns are NULL so
 * modern runs avoid detoasting multi-KB context_snapshot blobs.
 */
export function runIssueIdExpr() {
  return sql<string | null>`coalesce(
    ${heartbeatRuns.nativeIssueId}::text,
    ${heartbeatRuns.issueId}::text,
    case when ${heartbeatRuns.nativeIssueId} is null and ${heartbeatRuns.issueId} is null
      then ${heartbeatRuns.contextSnapshot} ->> 'issueId'
    end
  )`;
}

export function runHasIssueIdCondition() {
  return sql<boolean>`case when ${heartbeatRuns.nativeIssueId} is null and ${heartbeatRuns.issueId} is null
    then (${heartbeatRuns.contextSnapshot} ->> 'issueId') is not null
    else true
  end`;
}

export function runOverlapsWindow(from: Date, to: Date) {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  return and(
    sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${toIso}::timestamptz`,
    sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) >= ${fromIso}::timestamptz`,
  );
}

const LIVE_RUN_STATUSES_SQL = sql.raw("'queued', 'running', 'scheduled_retry'");

function overlappingUnfinishedRunCondition(companyId: string, from: Date, to: Date) {
  return and(
    eq(heartbeatRuns.companyId, companyId),
    isNull(heartbeatRuns.finishedAt),
    runOverlapsWindow(from, to),
    or(
      sql`${heartbeatRuns.status} in (${LIVE_RUN_STATUSES_SQL})`,
      and(gte(heartbeatRuns.createdAt, from), lte(heartbeatRuns.createdAt, to)),
    ),
  )!;
}

/**
 * Pairwise-disjoint 3-arm predicates for heartbeat_runs overlapping [from, to]:
 * 1. Finished runs (uses heartbeat_runs_company_finished_idx, stopping at finished_at < from)
 * 2. Live unfinished runs (literal status list matches heartbeat_runs_company_live_ctx_issue_idx
 *    even under generic prepared plans)
 * 3. Other unfinished runs created inside [from, to] (uses heartbeat_runs_company_created_at_desc_idx).
 */
export function overlappingRunArmConditions(companyId: string, from: Date, to: Date): [SQL, SQL, SQL] {
  const toIso = to.toISOString();
  return [
    and(
      eq(heartbeatRuns.companyId, companyId),
      isNotNull(heartbeatRuns.finishedAt),
      gte(heartbeatRuns.finishedAt, from),
      sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${toIso}::timestamptz`,
    )!,
    and(
      eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.status} in (${LIVE_RUN_STATUSES_SQL})`,
      isNull(heartbeatRuns.finishedAt),
      runOverlapsWindow(from, to),
    )!,
    and(
      eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.status} not in (${LIVE_RUN_STATUSES_SQL})`,
      isNull(heartbeatRuns.finishedAt),
      gte(heartbeatRuns.createdAt, from),
      lte(heartbeatRuns.createdAt, to),
      runOverlapsWindow(from, to),
    )!,
  ];
}

export type RunUsageScalars = {
  usageInputTokens: string | null;
  usageCachedInputTokens: string | null;
  usageOutputTokens: string | null;
};

export type OverlappingRunSummary = {
  runId: string;
  agentId: string;
  issueId: string | null;
  status: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  retryOfRunId: string | null;
  continuationAttempt: number;
  invocationSource: string | null;
  isStraddling: boolean;
};

export type OverlappingRunRow = {
  runId: string;
  agentId: string;
  issueId: string | null;
  status: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  retryOfRunId: string | null;
  continuationAttempt: number;
  invocationSource: string | null;
  usageInputTokens: string | null;
  usageCachedInputTokens: string | null;
  usageOutputTokens: string | null;
};

function finishedOutsideWindowCondition(from: Date, to: Date) {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  return sql<boolean>`(${heartbeatRuns.createdAt} < ${fromIso}::timestamptz or ${heartbeatRuns.startedAt} < ${fromIso}::timestamptz or ${heartbeatRuns.finishedAt} > ${toIso}::timestamptz)`;
}

export function extractRunCandidateIssueIds(
  runs: ReadonlyArray<Pick<OverlappingRunSummary, "runId" | "issueId" | "createdAt" | "isStraddling">>,
  maxSourceRows: number,
) {
  const latestByIssueId = new Map<string, number>();
  for (const run of runs) {
    if (!run.issueId) continue;
    const ts = run.createdAt.getTime();
    const prev = latestByIssueId.get(run.issueId);
    if (prev === undefined || ts > prev) {
      latestByIssueId.set(run.issueId, ts);
    }
  }
  if (latestByIssueId.size <= maxSourceRows) {
    return Array.from(latestByIssueId.keys());
  }
  return Array.from(latestByIssueId.entries())
    .sort((left, right) => right[1] - left[1])
    .slice(0, maxSourceRows)
    .map(([issueId]) => issueId);
}

export type OverlappingRunSummaryResult = {
  rows: OverlappingRunSummary[];
  truncated: boolean;
};

export async function loadOverlappingRunSummaries(
  db: Db,
  companyId: string,
  from: Date,
  to: Date,
  maxSourceRows: number,
): Promise<OverlappingRunSummaryResult> {
  const [finishedRunArm, liveRunArm, otherUnfinishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const runIssueId = runIssueIdExpr();
  const maxSourceRowsLimit = sqlPositiveIntLiteral(maxSourceRows) as unknown as number;
  const finishedOutsideWindow = finishedOutsideWindowCondition(from, to);

  const selectSummaryArm = (
    armIndex: 0 | 1 | 2,
    armCondition: SQL,
    orderCol: typeof heartbeatRuns.finishedAt | typeof heartbeatRuns.createdAt,
    straddlingExpr: SQL<boolean>,
  ) =>
    db
      .select({
        armIndex: sql<number>`${sql.raw(String(armIndex))}`.as("arm_index"),
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        issueId: runIssueId,
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        continuationAttempt: heartbeatRuns.continuationAttempt,
        invocationSource: heartbeatRuns.invocationSource,
        isStraddling: straddlingExpr.as("is_straddling"),
      })
      .from(heartbeatRuns)
      .where(armCondition)
      .orderBy(desc(orderCol))
      .limit(maxSourceRowsLimit);

  const rawRows = await unionAll(
    selectSummaryArm(0, finishedRunArm, heartbeatRuns.finishedAt, finishedOutsideWindow),
    selectSummaryArm(1, liveRunArm, heartbeatRuns.createdAt, sql<boolean>`true`),
    selectSummaryArm(2, otherUnfinishedRunArm, heartbeatRuns.createdAt, sql<boolean>`true`),
  );

  const armCounts = [0, 0, 0];
  const rows: OverlappingRunSummary[] = [];
  for (const row of rawRows) {
    const idx = Number(row.armIndex);
    if (idx === 0 || idx === 1 || idx === 2) {
      armCounts[idx] = (armCounts[idx] ?? 0) + 1;
    }
    rows.push({
      runId: row.runId,
      agentId: row.agentId,
      issueId: row.issueId,
      status: row.status,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      createdAt: row.createdAt,
      retryOfRunId: row.retryOfRunId,
      continuationAttempt: row.continuationAttempt,
      invocationSource: row.invocationSource,
      isStraddling: Boolean(row.isStraddling),
    });
  }

  return {
    rows,
    truncated: armCounts[0]! >= maxSourceRows || armCounts[1]! >= maxSourceRows || armCounts[2]! >= maxSourceRows,
  };
}

export async function loadDistinctRunCandidateIssueIds(
  db: Db,
  companyId: string,
  from: Date,
  to: Date,
  maxSourceRows: number,
) {
  const [finishedRunArm, liveRunArm, otherUnfinishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const runIssueId = runIssueIdExpr();
  const runHasIssueId = runHasIssueIdCondition();
  const maxSourceRowsLimit = sqlPositiveIntLiteral(maxSourceRows) as unknown as number;

  const runCandidates = unionAll(
    db
      .select({ issueId: runIssueId.as("issue_id"), createdAt: heartbeatRuns.createdAt })
      .from(heartbeatRuns)
      .where(and(finishedRunArm, runHasIssueId)),
    db
      .select({ issueId: runIssueId.as("issue_id"), createdAt: heartbeatRuns.createdAt })
      .from(heartbeatRuns)
      .where(and(liveRunArm, runHasIssueId)),
    db
      .select({ issueId: runIssueId.as("issue_id"), createdAt: heartbeatRuns.createdAt })
      .from(heartbeatRuns)
      .where(and(otherUnfinishedRunArm, runHasIssueId)),
  ).as("run_candidates");

  const rows = await db
    .select({
      issueId: runCandidates.issueId,
      createdAt: sql<Date>`max(${runCandidates.createdAt})`.as("created_at"),
    })
    .from(runCandidates)
    .groupBy(runCandidates.issueId)
    .orderBy(sql`"created_at" desc`)
    .limit(maxSourceRowsLimit);

  const ids: string[] = [];
  for (const row of rows) {
    if (row.issueId) ids.push(row.issueId);
  }
  return ids;
}

const STRADDLING_RUNS_CTE = "straddling_runs";

export async function loadScopedStraddlingActivityPairs(
  db: Db,
  companyId: string,
  readableIssueIds: string[],
  from: Date,
  to: Date,
  prefetchedStraddlingRunIds?: string[],
): Promise<Array<{ runId: string | null; issueId: string }>> {
  if (readableIssueIds.length === 0) {
    return [];
  }
  if (prefetchedStraddlingRunIds !== undefined) {
    if (prefetchedStraddlingRunIds.length === 0) {
      return [];
    }
    return db
      .select({
        runId: activityLog.runId,
        issueId: activityLog.entityId,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          sql`${activityLog.runId} = any(${sql.param(prefetchedStraddlingRunIds)}::uuid[])`,
          sql`${activityLog.entityId} = any(${sql.param(readableIssueIds)}::text[])`,
        ),
      )
      .groupBy(activityLog.runId, activityLog.entityId);
  }
  const [, liveRunArm, otherUnfinishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const toIso = to.toISOString();
  const startsByTo = sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${toIso}::timestamptz`;
  const straddlingRunsSelect = unionAll(
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), isNotNull(heartbeatRuns.finishedAt), gt(heartbeatRuns.finishedAt, to), startsByTo)),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), isNotNull(heartbeatRuns.finishedAt), gte(heartbeatRuns.finishedAt, from), lte(heartbeatRuns.finishedAt, to), lt(heartbeatRuns.createdAt, from), startsByTo)),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), isNotNull(heartbeatRuns.finishedAt), gte(heartbeatRuns.finishedAt, from), lte(heartbeatRuns.finishedAt, to), gte(heartbeatRuns.createdAt, from), lt(heartbeatRuns.startedAt, from), sql`${heartbeatRuns.agentId} = any(array(select ${agents.id} from ${agents} where ${agents.companyId} = ${companyId}))`)),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(liveRunArm),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(otherUnfinishedRunArm),
  );
  const pairsQuery = db
    .select({
      runId: activityLog.runId,
      issueId: activityLog.entityId,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        sql`${activityLog.runId} = any(array(select "id" from ${sql.identifier(STRADDLING_RUNS_CTE)}))`,
        sql`${activityLog.entityId} = any(${sql.param(readableIssueIds)}::text[])`,
      ),
    )
    .groupBy(activityLog.runId, activityLog.entityId);

  const rows = await db.execute<{ run_id: string | null; entity_id: string }>(
    sql`with ${sql.identifier(STRADDLING_RUNS_CTE)} as materialized (${straddlingRunsSelect}) ${pairsQuery}`,
  );
  return rows.map((row) => ({ runId: row.run_id, issueId: row.entity_id }));
}

export function loadOverlappingRuns(db: Db, companyId: string, from: Date, to: Date, issueIds: string[]) {
  if (issueIds.length === 0) return Promise.resolve([] as OverlappingRunRow[]);
  const [finishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const unfinishedRunArm = overlappingUnfinishedRunCondition(companyId, from, to);
  const usage = runUsageProjection();
  const selectRunArm = (issueIdExpr: SQL<string | null>, condition: SQL) =>
    db
      .select({
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        issueId: issueIdExpr.as("issue_id"),
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        continuationAttempt: heartbeatRuns.continuationAttempt,
        invocationSource: heartbeatRuns.invocationSource,
        usageInputTokens: usage.inputTokens,
        usageCachedInputTokens: usage.cachedInputTokens,
        usageOutputTokens: usage.outputTokens,
      })
      .from(heartbeatRuns)
      .where(condition);

  const issueArms: Array<[SQL<string | null>, SQL]> = [
    [
      sql<string | null>`${heartbeatRuns.nativeIssueId}::text`,
      and(
        isNotNull(heartbeatRuns.nativeIssueId),
        sql`${heartbeatRuns.nativeIssueId} = any(${sql.param(issueIds)}::uuid[])`,
      )!,
    ],
    [
      sql<string | null>`${heartbeatRuns.issueId}::text`,
      and(
        isNull(heartbeatRuns.nativeIssueId),
        isNotNull(heartbeatRuns.issueId),
        sql`${heartbeatRuns.issueId} = any(${sql.param(issueIds)}::uuid[])`,
      )!,
    ],
    [
      sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
      and(
        isNull(heartbeatRuns.nativeIssueId),
        isNull(heartbeatRuns.issueId),
        sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') = any(${sql.param(issueIds)}::text[])`,
      )!,
    ],
  ];

  const [arm0, arm1, arm2, arm3, arm4, arm5] = [finishedRunArm, unfinishedRunArm].flatMap((windowArm) =>
    issueArms.map(([issueIdExpr, issueCondition]) =>
      selectRunArm(issueIdExpr, and(windowArm, issueCondition)!),
    ),
  );
  return unionAll(arm0!, arm1!, arm2!, arm3!, arm4!, arm5!);
}

export function loadRunUsageByIds(db: Db, companyId: string, runIds: string[]) {
  const usage = runUsageProjection();
  return db
    .select({
      runId: heartbeatRuns.id,
      usageInputTokens: usage.inputTokens,
      usageCachedInputTokens: usage.cachedInputTokens,
      usageOutputTokens: usage.outputTokens,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.id} = any(${sql.param(runIds)}::uuid[])`,
      ),
    );
}

export function loadRunsByIds(db: Db, companyId: string, from: Date, to: Date, runIds: string[]) {
  const usage = runUsageProjection();
  return db
    .select({
      runId: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      continuationAttempt: heartbeatRuns.continuationAttempt,
      invocationSource: heartbeatRuns.invocationSource,
      usageInputTokens: usage.inputTokens,
      usageCachedInputTokens: usage.cachedInputTokens,
      usageOutputTokens: usage.outputTokens,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.id} = any(${sql.param(runIds)}::uuid[])`,
        runOverlapsWindow(from, to),
      ),
    );
}

export function loadScopedApprovals(
  db: Db,
  companyId: string,
  readableIssueIds: string[],
  from: Date,
  to: Date,
) {
  const selectArm = (timestampCondition: SQL) =>
    db
      .select({
        approvalId: approvals.id,
        issueId: issueApprovals.issueId,
        decidedByUserId: approvals.decidedByUserId,
        decidedAt: approvals.decidedAt,
        requestedByAgentId: approvals.requestedByAgentId,
        requestedByUserId: approvals.requestedByUserId,
        createdAt: approvals.createdAt,
      })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, companyId),
          eq(approvals.companyId, companyId),
          inArray(issueApprovals.issueId, readableIssueIds),
          timestampCondition,
        ),
      );

  return union(
    selectArm(and(gte(approvals.createdAt, from), lte(approvals.createdAt, to))!),
    selectArm(and(gte(approvals.decidedAt, from), lte(approvals.decidedAt, to))!),
  );
}

export function loadScopedInteractions(
  db: Db,
  companyId: string,
  readableIssueIds: string[],
  from: Date,
  to: Date,
) {
  const selectArm = (timestampCondition: SQL) =>
    db
      .select({
        interactionId: issueThreadInteractions.id,
        issueId: issueThreadInteractions.issueId,
        resolvedByAgentId: issueThreadInteractions.resolvedByAgentId,
        resolvedByUserId: issueThreadInteractions.resolvedByUserId,
        resolvedAt: issueThreadInteractions.resolvedAt,
        createdByAgentId: issueThreadInteractions.createdByAgentId,
        createdByUserId: issueThreadInteractions.createdByUserId,
        createdAt: issueThreadInteractions.createdAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          inArray(issueThreadInteractions.issueId, readableIssueIds),
          timestampCondition,
        ),
      );

  return union(
    selectArm(and(gte(issueThreadInteractions.createdAt, from), lte(issueThreadInteractions.createdAt, to))!),
    selectArm(and(gte(issueThreadInteractions.resolvedAt, from), lte(issueThreadInteractions.resolvedAt, to))!),
  );
}

export type ScopedOwnershipLogRow = {
  issueId: string;
  actorType: string;
  actorId: string;
  action: string;
  creationRecorded: boolean;
  creationParentId: string | null;
  creationAgentId: string | null;
  creationUserId: string | null;
  assignmentCleared: boolean;
  assignmentRecorded: boolean;
  assignmentAgentId: string | null;
  assignmentUserId: string | null;
  createdAt: Date;
};

const SCOPED_ACTIVITY_CTE = "scoped_activity";

const SCOPED_ACTIVITY_FACT_COLS = {
  rowKind: "row_kind",
  issueId: "issue_id",
  runId: "run_id",
  actorType: "actor_type",
  actorId: "actor_id",
  action: "action",
  creationRecorded: "creation_recorded",
  creationParentId: "creation_parent_id",
  creationAgentId: "creation_agent_id",
  creationUserId: "creation_user_id",
  assignmentCleared: "assignment_cleared",
  assignmentRecorded: "assignment_recorded",
  assignmentAgentId: "assignment_agent_id",
  assignmentUserId: "assignment_user_id",
  createdAt: "created_at",
} as const;

type ScopedActivityFactColumnTypes = {
  rowKind: string;
  issueId: string;
  runId: string | null;
  actorType: string | null;
  actorId: string | null;
  action: string | null;
  creationRecorded: boolean | null;
  creationParentId: string | null;
  creationAgentId: string | null;
  creationUserId: string | null;
  assignmentCleared: boolean | null;
  assignmentRecorded: boolean | null;
  assignmentAgentId: string | null;
  assignmentUserId: string | null;
  createdAt: Date | string | null;
};

type ScopedActivityFactRow = {
  [K in keyof typeof SCOPED_ACTIVITY_FACT_COLS as (typeof SCOPED_ACTIVITY_FACT_COLS)[K]]: ScopedActivityFactColumnTypes[K];
};

export async function loadScopedActivityFacts(
  db: Db,
  companyId: string,
  readableIssueIds: string[],
  from: Date,
  to: Date,
): Promise<{
  inWindowPairs: Array<{ runId: string | null; issueId: string }>;
  ownershipLogs: ScopedOwnershipLogRow[];
}> {
  const scopedActivitySelect = db
    .select({
      companyId: activityLog.companyId,
      entityId: activityLog.entityId,
      runId: activityLog.runId,
      actorType: activityLog.actorType,
      actorId: activityLog.actorId,
      action: activityLog.action,
      details: sql<unknown>`case when ${ownershipActivityActionCondition()} then ${activityLog.details} else null::jsonb end`.as("details"),
      createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, readableIssueIds),
        gte(activityLog.createdAt, from),
        lte(activityLog.createdAt, to),
        or(isNotNull(activityLog.runId), ownershipActivityActionCondition()),
      ),
    );
  const scopedActivity = db.$with(SCOPED_ACTIVITY_CTE).as(scopedActivitySelect);
  const ownership = timelineOwnershipProjection(scopedActivity);
  const cols = SCOPED_ACTIVITY_FACT_COLS;
  const facts = unionAll(
    db
      .select({
        rowKind: sql<string>`'pair'::text`.as(cols.rowKind),
        issueId: sql<string>`${scopedActivity.entityId}`.as(cols.issueId),
        runId: sql<string | null>`${scopedActivity.runId}`.as(cols.runId),
        actorType: sql<string | null>`null::text`.as(cols.actorType),
        actorId: sql<string | null>`null::text`.as(cols.actorId),
        action: sql<string | null>`null::text`.as(cols.action),
        creationRecorded: sql<boolean | null>`null::boolean`.as(cols.creationRecorded),
        creationParentId: sql<string | null>`null::text`.as(cols.creationParentId),
        creationAgentId: sql<string | null>`null::text`.as(cols.creationAgentId),
        creationUserId: sql<string | null>`null::text`.as(cols.creationUserId),
        assignmentCleared: sql<boolean | null>`null::boolean`.as(cols.assignmentCleared),
        assignmentRecorded: sql<boolean | null>`null::boolean`.as(cols.assignmentRecorded),
        assignmentAgentId: sql<string | null>`null::text`.as(cols.assignmentAgentId),
        assignmentUserId: sql<string | null>`null::text`.as(cols.assignmentUserId),
        createdAt: sql<Date | null>`null::timestamptz`.as(cols.createdAt),
      })
      .from(scopedActivity)
      .where(isNotNull(scopedActivity.runId))
      .groupBy(scopedActivity.runId, scopedActivity.entityId),
    db
      .select({
        rowKind: sql<string>`'ownership'::text`.as(cols.rowKind),
        issueId: sql<string>`${scopedActivity.entityId}`.as(cols.issueId),
        runId: sql<string | null>`null::uuid`.as(cols.runId),
        actorType: sql<string | null>`${scopedActivity.actorType}`.as(cols.actorType),
        actorId: sql<string | null>`${scopedActivity.actorId}`.as(cols.actorId),
        action: sql<string | null>`${scopedActivity.action}`.as(cols.action),
        creationRecorded: ownership.creationRecorded.as(cols.creationRecorded),
        creationParentId: ownership.creationParentId.as(cols.creationParentId),
        creationAgentId: ownership.creationAgentId.as(cols.creationAgentId),
        creationUserId: ownership.creationUserId.as(cols.creationUserId),
        assignmentCleared: ownership.cleared.as(cols.assignmentCleared),
        assignmentRecorded: ownership.recorded.as(cols.assignmentRecorded),
        assignmentAgentId: ownership.agentId.as(cols.assignmentAgentId),
        assignmentUserId: ownership.userId.as(cols.assignmentUserId),
        createdAt: sql<Date | null>`${scopedActivity.createdAt}`.as(cols.createdAt),
      })
      .from(scopedActivity)
      .where(ownershipActivityActionCondition(scopedActivity.action)),
  );
  const rows = await db.execute<ScopedActivityFactRow>(
    sql`with ${sql.identifier(SCOPED_ACTIVITY_CTE)} as materialized (${scopedActivitySelect}) ${facts}`,
  );
  const inWindowPairs: Array<{ runId: string | null; issueId: string }> = [];
  const ownershipLogs: ScopedOwnershipLogRow[] = [];
  for (const row of rows) {
    if (row[cols.rowKind] === "pair") {
      inWindowPairs.push({ runId: row[cols.runId], issueId: row[cols.issueId] });
      continue;
    }
    const actorType = row[cols.actorType];
    const actorId = row[cols.actorId];
    const action = row[cols.action];
    const createdAt = row[cols.createdAt];
    if (actorType !== null && actorId !== null && action !== null && createdAt !== null) {
      ownershipLogs.push({
        issueId: row[cols.issueId],
        actorType,
        actorId,
        action,
        creationRecorded: Boolean(row[cols.creationRecorded]),
        creationParentId: row[cols.creationParentId],
        creationAgentId: row[cols.creationAgentId],
        creationUserId: row[cols.creationUserId],
        assignmentCleared: Boolean(row[cols.assignmentCleared]),
        assignmentRecorded: Boolean(row[cols.assignmentRecorded]),
        assignmentAgentId: row[cols.assignmentAgentId],
        assignmentUserId: row[cols.assignmentUserId],
        createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt),
      });
    }
  }
  return { inWindowPairs, ownershipLogs };
}

export async function collectNonRunCandidateIssueIds(
  db: Db,
  input: {
    companyId: string;
    goalId?: string;
    projectId?: string;
    readCondition?: SQL;
  },
  from: Date,
  to: Date,
  maxSourceRows: number,
) {
  const maxSourceRowsLimit = sqlPositiveIntLiteral(maxSourceRows) as unknown as number;

  const filterConditions = [
    eq(issues.companyId, input.companyId),
    executionIssueCondition(),
    input.readCondition,
    input.goalId ? eq(issues.goalId, input.goalId) : undefined,
    input.projectId ? eq(issues.projectId, input.projectId) : undefined,
  ].filter(Boolean);

  const issueCandidates = unionAll(
    db
      .select({
        issueId: sql<string | null>`${issues.id}::text`.as("issue_id"),
        createdAt: issues.createdAt,
      })
      .from(issues)
      .where(
        and(
          ...filterConditions,
          gte(issues.createdAt, from),
          lte(issues.createdAt, to),
        ),
      )
      .orderBy(desc(issues.createdAt))
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: sql<string | null>`${issues.id}::text`.as("issue_id"),
        createdAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          ...filterConditions,
          gte(issues.updatedAt, from),
          lte(issues.updatedAt, to),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(maxSourceRowsLimit),
  ).as("issue_candidates");

  const interactionCandidates = unionAll(
    db
      .select({
        issueId: sql<string | null>`${issueThreadInteractions.issueId}::text`.as("issue_id"),
        createdAt: issueThreadInteractions.createdAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, input.companyId),
          gte(issueThreadInteractions.createdAt, from),
          lte(issueThreadInteractions.createdAt, to),
        ),
      ),
    db
      .select({
        issueId: sql<string | null>`${issueThreadInteractions.issueId}::text`.as("issue_id"),
        createdAt: issueThreadInteractions.createdAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, input.companyId),
          gte(issueThreadInteractions.resolvedAt, from),
          lte(issueThreadInteractions.resolvedAt, to),
        ),
      ),
  ).as("interaction_candidates");

  const approvalCandidates = unionAll(
    db
      .select({
        issueId: sql<string | null>`${issueApprovals.issueId}::text`.as("issue_id"),
        createdAt: approvals.createdAt,
      })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, input.companyId),
          eq(approvals.companyId, input.companyId),
          gte(approvals.createdAt, from),
          lte(approvals.createdAt, to),
        ),
      ),
    db
      .select({
        issueId: sql<string | null>`${issueApprovals.issueId}::text`.as("issue_id"),
        createdAt: approvals.createdAt,
      })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, input.companyId),
          eq(approvals.companyId, input.companyId),
          gte(approvals.decidedAt, from),
          lte(approvals.decidedAt, to),
        ),
      ),
  ).as("approval_candidates");

  const allCandidates = unionAll(
    db
      .select({
        issueId: issueCandidates.issueId,
        createdAt: sql<Date>`max(${issueCandidates.createdAt})`.as("created_at"),
      })
      .from(issueCandidates)
      .groupBy(issueCandidates.issueId)
      .orderBy(sql`"created_at" desc`)
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: sql<string | null>`${activityLog.entityId}`.as("issue_id"),
        createdAt: sql<Date>`max(${activityLog.createdAt})`.as("created_at"),
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.companyId),
          eq(activityLog.entityType, "issue"),
          gte(activityLog.createdAt, from),
          lte(activityLog.createdAt, to),
        ),
      )
      .groupBy(activityLog.entityId)
      .orderBy(desc(sql`max(${activityLog.createdAt})`))
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: sql<string | null>`${issueComments.issueId}::text`.as("issue_id"),
        createdAt: sql<Date>`max(${issueComments.createdAt})`.as("created_at"),
      })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, input.companyId),
          isNull(issueComments.deletedAt),
          gte(issueComments.createdAt, from),
          lte(issueComments.createdAt, to),
        ),
      )
      .groupBy(issueComments.issueId)
      .orderBy(desc(sql`max(${issueComments.createdAt})`))
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: interactionCandidates.issueId,
        createdAt: sql<Date>`max(${interactionCandidates.createdAt})`.as("created_at"),
      })
      .from(interactionCandidates)
      .groupBy(interactionCandidates.issueId)
      .orderBy(sql`"created_at" desc`)
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: approvalCandidates.issueId,
        createdAt: sql<Date>`max(${approvalCandidates.createdAt})`.as("created_at"),
      })
      .from(approvalCandidates)
      .groupBy(approvalCandidates.issueId)
      .orderBy(sql`"created_at" desc`)
      .limit(maxSourceRowsLimit),
  ).as("timeline_issue_candidates");

  const rows = await db
    .select({ issueId: allCandidates.issueId })
    .from(allCandidates)
    .groupBy(allCandidates.issueId);

  const ids = new Set<string>();
  for (const row of rows) {
    if (row.issueId) ids.add(row.issueId);
  }
  return Array.from(ids);
}
