import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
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
export function timelineOwnershipProjection() {
  const record = (value: SQL) => sql`case when jsonb_typeof(${value}) = 'object' then ${value} else '{}'::jsonb end`;
  const details = record(sql`${activityLog.details}`);
  const previous = record(sql`${details} -> '_previous'`);
  const changes = record(sql`${details} -> 'changes'`);
  const canonical = sql`${activityLog.action} = 'issue.updated' and jsonb_typeof(${details} -> 'changes') = 'object'`;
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
      then ${id}::uuid else null end and ${agents.companyId} = ${activityLog.companyId})`;
  const knownUser = (id: SQL) => sql`(exists (select 1 from ${authUsers} where ${authUsers.id} = ${id})
    and ${activeTimelineUser(sql`${activityLog.companyId}`, id)})`;
  const creationOwnerTypes = ["assigneeAgentId", "assigneeUserId"].map(key => sql`${details} ? ${key}
    and jsonb_typeof(${details} -> ${key}) in ('string', 'null')`);
  const cleared = ([["assigneeAgentId", "toAgentId"], ["assigneeUserId", "toUserId"]] as const).map(([key, alias], index) => sql`(
    (case when ${canonical} or ${details} ? ${key} then ${changed[index]} else ${details} ? ${alias} end)
    and jsonb_typeof(${targetValue(key, alias)}) = 'null')`);
  return {
    recorded: sql<boolean>`coalesce(position('assign' in ${activityLog.action}) > 0 or
      (${activityLog.action} = 'issue.updated' and (${sql.join(changed, sql` or `)})), false)`,
    cleared: sql<boolean>`coalesce(${sql.join(cleared, sql` or `)}, false)`,
    creationRecorded: sql<boolean>`coalesce((${activityLog.action} = 'issue.created'
        or (${activityLog.action} = 'issue.child_created' and ${details} -> 'createdByRequest' = 'true'::jsonb))
      and (${sql.join(creationOwnerTypes, sql` and `)})
      and ((${creationAgentId} is not null and ${creationUserId} is null and ${sameCompanyAgent(creationAgentId)})
        or (${creationUserId} is not null and ${creationAgentId} is null and ${knownUser(creationUserId)}))
      and ((${activityLog.actorType} = 'agent' and ${sameCompanyAgent(sql`${activityLog.actorId}`)})
        or (${activityLog.actorType} = 'user' and ${knownUser(sql`${activityLog.actorId}`)})), false)`,
    creationAgentId,
    creationUserId,
    creationParentId: stringValue(sql`${details} -> 'parentId'`),
    agentId: target("assigneeAgentId", "toAgentId"),
    userId: target("assigneeUserId", "toUserId"),
  };
}

export function ownershipActivityActionCondition() {
  return or(
    inArray(activityLog.action, ["issue.created", "issue.child_created", "issue.updated"]),
    sql`position('assign' in ${activityLog.action}) > 0`,
  )!;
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
  return or(
    isNotNull(heartbeatRuns.nativeIssueId),
    isNotNull(heartbeatRuns.issueId),
    and(
      isNull(heartbeatRuns.nativeIssueId),
      isNull(heartbeatRuns.issueId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' is not null`,
    ),
  )!;
}

export function runMatchesIssueIdsCondition(issueIds: string[]) {
  return or(
    inArray(heartbeatRuns.nativeIssueId, issueIds),
    and(isNull(heartbeatRuns.nativeIssueId), inArray(heartbeatRuns.issueId, issueIds)),
    and(
      isNull(heartbeatRuns.nativeIssueId),
      isNull(heartbeatRuns.issueId),
      inArray(sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`, issueIds),
    ),
  )!;
}

export function runOverlapsWindow(from: Date, to: Date) {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  return and(
    sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${toIso}::timestamptz`,
    sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) >= ${fromIso}::timestamptz`,
  );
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
      sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`,
      isNull(heartbeatRuns.finishedAt),
      runOverlapsWindow(from, to),
    )!,
    and(
      eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.status} not in ('queued', 'running', 'scheduled_retry')`,
      isNull(heartbeatRuns.finishedAt),
      gte(heartbeatRuns.createdAt, from),
      lte(heartbeatRuns.createdAt, to),
      runOverlapsWindow(from, to),
    )!,
  ];
}

export type OverlappingRunSummary = {
  runId: string;
  issueId: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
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
  usageJson: unknown;
};

export function isStraddlingRun(run: Pick<OverlappingRunSummary, "startedAt" | "finishedAt" | "createdAt">, from: Date, to: Date) {
  return (
    run.finishedAt === null
    || run.createdAt < from
    || (run.startedAt !== null && run.startedAt < from)
    || run.finishedAt > to
  );
}

export function extractRunCandidateIssueIds(runs: OverlappingRunSummary[], maxSourceRows: number) {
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

  const selectSummaryArm = (
    armIndex: 0 | 1 | 2,
    armCondition: SQL,
    orderCol: typeof heartbeatRuns.finishedAt | typeof heartbeatRuns.createdAt,
  ) =>
    db
      .select({
        armIndex: sql<number>`${sql.raw(String(armIndex))}`.as("arm_index"),
        runId: heartbeatRuns.id,
        issueId: runIssueId,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(armCondition)
      .orderBy(desc(orderCol))
      .limit(maxSourceRowsLimit);

  const rawRows = await unionAll(
    selectSummaryArm(0, finishedRunArm, heartbeatRuns.finishedAt),
    selectSummaryArm(1, liveRunArm, heartbeatRuns.createdAt),
    selectSummaryArm(2, otherUnfinishedRunArm, heartbeatRuns.createdAt),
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
      issueId: row.issueId,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      createdAt: row.createdAt,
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

export function loadStraddlingRunIds(db: Db, companyId: string, from: Date, to: Date) {
  const [finishedRunArm, liveRunArm, otherUnfinishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const finishedOutsideWindow = sql`(${heartbeatRuns.createdAt} < ${fromIso}::timestamptz or ${heartbeatRuns.startedAt} < ${fromIso}::timestamptz or ${heartbeatRuns.finishedAt} > ${toIso}::timestamptz)`;

  return unionAll(
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(finishedRunArm, finishedOutsideWindow)),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(liveRunArm),
    db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(otherUnfinishedRunArm),
  );
}

export function loadOverlappingRuns(db: Db, companyId: string, from: Date, to: Date, issueIds: string[]) {
  const [finishedRunArm, liveRunArm, otherUnfinishedRunArm] = overlappingRunArmConditions(companyId, from, to);
  const runIssueId = runIssueIdExpr();
  const issueFilter = runMatchesIssueIdsCondition(issueIds);
  const selectRunArm = (armCondition: SQL) =>
    db
      .select({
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
        usageJson: heartbeatRuns.usageJson,
      })
      .from(heartbeatRuns)
      .where(and(armCondition, issueFilter));

  return unionAll(
    selectRunArm(finishedRunArm),
    selectRunArm(liveRunArm),
    selectRunArm(otherUnfinishedRunArm),
  );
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
        issueId: sql<string | null>`${issueThreadInteractions.issueId}::text`.as("issue_id"),
        createdAt: sql<Date>`max(${issueThreadInteractions.createdAt})`.as("created_at"),
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, input.companyId),
          or(
            and(gte(issueThreadInteractions.createdAt, from), lte(issueThreadInteractions.createdAt, to)),
            and(gte(issueThreadInteractions.resolvedAt, from), lte(issueThreadInteractions.resolvedAt, to)),
          ),
        ),
      )
      .groupBy(issueThreadInteractions.issueId)
      .orderBy(desc(sql`max(${issueThreadInteractions.createdAt})`))
      .limit(maxSourceRowsLimit),
    db
      .select({
        issueId: sql<string | null>`${issueApprovals.issueId}::text`.as("issue_id"),
        createdAt: sql<Date>`max(${approvals.createdAt})`.as("created_at"),
      })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, input.companyId),
          eq(approvals.companyId, input.companyId),
          or(
            and(gte(approvals.createdAt, from), lte(approvals.createdAt, to)),
            and(gte(approvals.decidedAt, from), lte(approvals.decidedAt, to)),
          ),
        ),
      )
      .groupBy(issueApprovals.issueId)
      .orderBy(desc(sql`max(${approvals.createdAt})`))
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
