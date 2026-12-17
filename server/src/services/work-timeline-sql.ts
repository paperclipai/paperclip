import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companyMemberships,
  heartbeatRuns,
} from "@paperclipai/db";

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
