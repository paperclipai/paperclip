import { and, asc, desc, eq, getTableColumns, gte, inArray, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { inUuidArray, sqlPositiveIntLiteral, textAsUuid } from "../database-id-filter.js";
import { preparedStatement } from "./prepared-statements.js";

export async function queryActivityInputFactsForIssues(
  db: Db,
  companyId: string,
  commentIdsByIssue: ReadonlyMap<string, readonly string[]>,
  options: {
    minCreatedAt?: Date | null;
    minCreatedAtByIssue?: ReadonlyMap<string, Date>;
  } = {},
): Promise<Map<string, Array<typeof activityLog.$inferSelect>>> {
  const result = new Map<string, Array<typeof activityLog.$inferSelect>>();
  const nonEmptyIssueIds: string[] = [];
  const allCommentIds = new Set<string>();
  const allowedByIssue = new Map<string, Set<string>>();

  for (const [issueId, ids] of commentIdsByIssue) {
    result.set(issueId, []);
    if (ids.length === 0) continue;
    nonEmptyIssueIds.push(issueId);
    const allowed = new Set(ids);
    allowedByIssue.set(issueId, allowed);
    for (const id of allowed) allCommentIds.add(id);
  }
  if (nonEmptyIssueIds.length === 0 || allCommentIds.size === 0) return result;

  const commentId = sql<string>`${activityLog.details}->>'commentId'`;
  const commentIdArray = [...allCommentIds];

  let rows: Array<typeof activityLog.$inferSelect>;
  if (nonEmptyIssueIds.length === 1) {
    const singleIssueId = nonEmptyIssueIds[0]!;
    const floor = options.minCreatedAtByIssue?.get(singleIssueId) ?? options.minCreatedAt ?? null;
    rows = await db
      .selectDistinctOn([activityLog.entityId, commentId, activityLog.action], getTableColumns(activityLog))
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, singleIssueId),
          ...(floor ? [gte(activityLog.createdAt, floor)] : []),
          inArray(activityLog.action, ["issue.queued_comment_steered", "issue.comment_added"]),
          sql`(${activityLog.details}->>'commentId') = any(${sql.param(commentIdArray)}::text[])`,
          sql`${activityLog.details}->>'duplicate' is distinct from 'true'`,
        ),
      )
      .orderBy(
        asc(activityLog.entityId),
        asc(commentId),
        asc(activityLog.action),
        asc(activityLog.createdAt),
        asc(activityLog.id),
      );
  } else {
    const perIssueMinIso = nonEmptyIssueIds.map((issueId) => {
      const floor = options.minCreatedAtByIssue?.get(issueId) ?? options.minCreatedAt ?? null;
      return floor ? floor.toISOString() : "-infinity";
    });
    const matchedSubquery = sql`(
      select
        ti.issue_id as target_issue_id,
        r.id as activity_id,
        r.comment_id,
        r.action as matched_action,
        r.created_at as matched_created_at
      from unnest(${sql.param(nonEmptyIssueIds)}::text[], ${sql.param(perIssueMinIso)}::text[]) as ti(issue_id, min_created_at_iso)
      cross join lateral (
        select distinct on (al.details->>'commentId', al.action)
          al.id,
          al.details->>'commentId' as comment_id,
          al.action,
          al.created_at
        from ${activityLog} al
        where al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ti.issue_id
          and al.created_at >= ti.min_created_at_iso::timestamptz
          and al.action in ('issue.queued_comment_steered', 'issue.comment_added')
          and (al.details->>'commentId') = any(${sql.param(commentIdArray)}::text[])
          and (al.details->>'duplicate') is distinct from 'true'
        order by al.details->>'commentId' asc, al.action asc, al.created_at asc, al.id asc
      ) r
    ) as matched`;
    rows = await db
      .select(getTableColumns(activityLog))
      .from(activityLog)
      .innerJoin(
        matchedSubquery,
        and(
          eq(activityLog.companyId, companyId),
          sql`${activityLog.id} = matched.activity_id`,
        ),
      )
      .orderBy(
        sql`matched.target_issue_id asc`,
        sql`matched.comment_id asc`,
        sql`matched.matched_action asc`,
        sql`matched.matched_created_at asc`,
        asc(activityLog.id),
      );
  }

  for (const row of rows) {
    const rowCommentId = typeof row.details?.commentId === "string" ? row.details.commentId : null;
    if (!rowCommentId || !allowedByIssue.get(row.entityId)?.has(rowCommentId)) continue;
    result.get(row.entityId)!.push(row);
  }
  return result;
}

export function issueActivityBeforeCondition(companyPredicate: SQL, issueId: string, beforeActivityId: string) {
  const cursorSource = sql`
    from ${activityLog}
    where ${activityLog.id} = ${beforeActivityId}::uuid
      and ${companyPredicate}
      and (
        (${activityLog.entityType} = 'issue' and ${activityLog.entityId} = ${issueId})
        or (
          ${activityLog.entityType} in ('project', 'company_skill', 'record', 'routine')
          and ${activityLog.details} ->> 'sourceIssueId' = ${issueId}
        )
      )`;
  return sql`(${activityLog.createdAt}, ${activityLog.id}) < (
    (select ${activityLog.createdAt} ${cursorSource}),
    (select ${activityLog.id} ${cursorSource})
  )`;
}

function sourceIssueActivityTypeAndActionSql() {
  return sql`entity_type in ('project', 'company_skill', 'record', 'routine')
    and (
      (entity_type = 'project' and action = 'project.created')
      or (entity_type = 'company_skill' and action = 'company.skill_created')
      or (
        entity_type = 'record'
        and action in (
          'record.created',
          'record.upserted',
          'record.updated',
          'record.document_updated',
          'record.attachment_uploaded',
          'record.relations_linked',
          'record.relations_unlinked'
        )
      )
      or (
        entity_type = 'routine'
        and action in (
          'routine.revision_created',
          'routine.revision_restored'
        )
      )
    )`;
}

export const lateralActivityLogColumns = {
  id: sql`al_lat."id"`.mapWith(activityLog.id),
  companyId: sql`al_lat."company_id"`.mapWith(activityLog.companyId),
  actorType: sql`al_lat."actor_type"`.mapWith(activityLog.actorType),
  actorId: sql`al_lat."actor_id"`.mapWith(activityLog.actorId),
  action: sql`al_lat."action"`.mapWith(activityLog.action),
  entityType: sql`al_lat."entity_type"`.mapWith(activityLog.entityType),
  entityId: sql`al_lat."entity_id"`.mapWith(activityLog.entityId),
  agentId: sql`al_lat."agent_id"`.mapWith(activityLog.agentId),
  runId: sql`al_lat."run_id"`.mapWith(activityLog.runId),
  responsibleUserId: sql`al_lat."responsible_user_id"`.mapWith(activityLog.responsibleUserId),
  details: sql`al_lat."details"`.mapWith(activityLog.details),
  createdAt: sql`al_lat."created_at"`.mapWith(activityLog.createdAt),
} satisfies Record<keyof typeof activityLog.$inferSelect, unknown>;

export function buildLateralActivityPkJoinSource(
  idSubquery: SQL,
  idColumnSql: SQL,
  companyId: string,
) {
  return sql`${idSubquery}
    cross join lateral (
      select *
      from ${activityLog} al_pk
      where al_pk.id = ${idColumnSql}
        and al_pk.company_id = ${companyId}::uuid
      offset 0
    ) as al_lat`;
}

export function buildOptionalLateralActivityPkJoinSource(
  idSubquery: SQL,
  idColumnSql: SQL,
  companyId: string,
) {
  return sql`${idSubquery}
    left join lateral (
      select *
      from ${activityLog} al_pk
      where ${idColumnSql} is not null
        and al_pk.id = ${idColumnSql}
        and al_pk.company_id = ${companyId}::uuid
      offset 0
    ) as al_lat on true`;
}

export type PreparedActivityFeedConditions = {
  joinsIssues: boolean;
  streamConditions: SQL[];
  filterConditions: SQL[];
};

function buildOptionalLateralIssuesJoinSql(joinsIssues: boolean, issueEntityUuid: SQL) {
  return joinsIssues
    ? sql`left join lateral (
        select *
        from ${issues}
        where ${activityLog.entityType} = 'issue'
          and ${issues.companyId} = ${activityLog.companyId}
          and ${issues.id} = ${issueEntityUuid}
        offset 0
      ) as "issues" on true`
    : sql``;
}

export function buildBoundedActivityFeedSubquery(input: PreparedActivityFeedConditions & {
  issueEntityUuid: SQL;
  limit: number;
  windowLimit: number;
}) {
  const limitLiteral = sqlPositiveIntLiteral(input.limit);
  const windowLimitLiteral = sqlPositiveIntLiteral(input.windowLimit);
  const optionalIssuesJoinSql = buildOptionalLateralIssuesJoinSql(input.joinsIssues, input.issueEntityUuid);
  return sql`(
    with raw_window as materialized (
      select
        row_number() over () as raw_ord,
        ordered_raw.*
      from (
        select
          ${activityLog.id} as id,
          ${activityLog.companyId} as company_id,
          ${activityLog.actorType} as actor_type,
          ${activityLog.actorId} as actor_id,
          ${activityLog.action} as action,
          ${activityLog.entityType} as entity_type,
          ${activityLog.entityId} as entity_id,
          ${activityLog.agentId} as agent_id,
          ${activityLog.runId} as run_id,
          ${activityLog.responsibleUserId} as responsible_user_id,
          ${activityLog.createdAt} as created_at
        from ${activityLog}
        where ${and(...input.streamConditions)}
        order by ${activityLog.createdAt} desc, ${activityLog.id} desc
        limit ${windowLimitLiteral}
      ) ordered_raw
    ),
    window_meta as (
      select
        count(*)::int as scanned_count,
        to_json((array_agg(rw.created_at))[count(*)])#>>'{}' as cursor_created_at_iso,
        (array_agg(rw.id::text))[count(*)] as cursor_id
      from raw_window rw
    )
    select
      inner_matched.matched_id,
      inner_matched.matched_ord as ord,
      wm.scanned_count,
      wm.cursor_created_at_iso,
      wm.cursor_id
    from window_meta wm
    left join lateral (
      select ${activityLog.id} as matched_id, "activity_log".raw_ord as matched_ord
      from raw_window as "activity_log"
      ${optionalIssuesJoinSql}
      where ${and(...input.filterConditions)}
      order by "activity_log".raw_ord asc
      limit ${limitLiteral}
    ) inner_matched on true
  ) as matched`;
}

function buildRemainderActivityFeedSubquery(
  prepared: PreparedActivityFeedConditions,
  issueEntityUuid: SQL,
  remainingLimit: number,
  cursorCreatedAtIso: string,
  cursorId: string,
) {
  const limitLiteral = sqlPositiveIntLiteral(remainingLimit);
  const optionalIssuesJoinSql = buildOptionalLateralIssuesJoinSql(prepared.joinsIssues, issueEntityUuid);
  const cursorCondition = sql<boolean>`(
    ${activityLog.createdAt} < ${cursorCreatedAtIso}::timestamptz
    or (${activityLog.createdAt} = ${cursorCreatedAtIso}::timestamptz and ${activityLog.id} < ${cursorId}::uuid)
  )`;
  return sql`(
    select inner_matched.matched_id,
      row_number() over () as ord
    from (
      select ${activityLog.id} as matched_id
      from ${activityLog}
      ${optionalIssuesJoinSql}
      where ${and(...prepared.streamConditions, cursorCondition, ...prepared.filterConditions)}
      order by ${activityLog.createdAt} desc, ${activityLog.id} desc
      limit ${limitLiteral}
    ) inner_matched
  ) as matched`;
}

export async function queryBoundedActivityFeed(input: {
  db: Db;
  companyId: string;
  limit: number;
  issueEntityUuid: SQL;
  prepared: PreparedActivityFeedConditions;
}) {
  const { db, companyId, limit, issueEntityUuid, prepared } = input;
  const windowLimit = Math.min(Math.max(limit + 125, limit * 2), 625);
  const matchedSubquery = buildBoundedActivityFeedSubquery({
    ...prepared,
    issueEntityUuid,
    limit,
    windowLimit,
  });
  const firstRows = await db
    .select({
      hasMatch: sql<boolean>`matched.matched_id is not null`,
      scannedCount: sql<number>`matched.scanned_count`,
      cursorCreatedAtIso: sql<string | null>`matched.cursor_created_at_iso`,
      cursorId: sql<string | null>`matched.cursor_id`,
      activityLog: lateralActivityLogColumns,
    })
    .from(buildOptionalLateralActivityPkJoinSource(matchedSubquery, sql`matched.matched_id`, companyId))
    .orderBy(sql`matched.ord asc`);
  const matchedFirst = firstRows.filter((r) => r.hasMatch).map((r) => r.activityLog);
  const meta = firstRows[0];
  if (
    matchedFirst.length >= limit
    || !meta
    || meta.scannedCount < windowLimit
    || !meta.cursorCreatedAtIso
    || !meta.cursorId
  ) {
    return matchedFirst;
  }
  const remainderSubquery = buildRemainderActivityFeedSubquery(
    prepared,
    issueEntityUuid,
    limit - matchedFirst.length,
    meta.cursorCreatedAtIso,
    meta.cursorId,
  );
  const remainderRows = await db
    .select({ activityLog: lateralActivityLogColumns })
    .from(buildLateralActivityPkJoinSource(remainderSubquery, sql`matched.matched_id`, companyId))
    .orderBy(sql`matched.ord asc`)
    .then((rows) => rows.map((r) => r.activityLog));
  return [...matchedFirst, ...remainderRows];
}

export async function queryBoundedActivityFeedWithActorNames(input: {
  db: Db;
  companyId: string;
  limit: number;
  issueEntityUuid: SQL;
  prepared: PreparedActivityFeedConditions;
  resolveActorName: (
    row: { actorType: string; actorId: string },
    agentName: string | null | undefined,
    userName: string | null | undefined,
  ) => string;
}) {
  const { db, companyId, limit, issueEntityUuid, prepared, resolveActorName } = input;
  const windowLimit = Math.min(Math.max(limit + 125, limit * 2), 625);
  const matchedSubquery = buildBoundedActivityFeedSubquery({
    ...prepared,
    issueEntityUuid,
    limit,
    windowLimit,
  });
  const actorAgentUuid = sql<string | null>`case when ${lateralActivityLogColumns.actorType} = 'agent' then ${textAsUuid(sql`lower(${lateralActivityLogColumns.actorId})`)} else null end`;
  const firstRows = await db
    .select({
      hasMatch: sql<boolean>`matched.matched_id is not null`,
      scannedCount: sql<number>`matched.scanned_count`,
      cursorCreatedAtIso: sql<string | null>`matched.cursor_created_at_iso`,
      cursorId: sql<string | null>`matched.cursor_id`,
      activityLog: lateralActivityLogColumns,
      agentName: agents.name,
      userName: authUsers.name,
    })
    .from(buildOptionalLateralActivityPkJoinSource(matchedSubquery, sql`matched.matched_id`, companyId))
    .leftJoin(agents, and(sql`${lateralActivityLogColumns.actorType} = 'agent'`, sql`${agents.companyId} = ${lateralActivityLogColumns.companyId}`, sql`${agents.id} = ${actorAgentUuid}`))
    .leftJoin(authUsers, and(sql`${lateralActivityLogColumns.actorType} = 'user'`, sql`${lateralActivityLogColumns.actorId} <> 'local-board'`, sql`${authUsers.id} = ${lateralActivityLogColumns.actorId}`))
    .orderBy(sql`matched.ord asc`);
  const matchedFirst = firstRows
    .filter((row) => row.hasMatch)
    .map((row) => ({
      ...row.activityLog,
      actorName: resolveActorName(row.activityLog, row.agentName, row.userName),
    }));
  const meta = firstRows[0];
  if (
    matchedFirst.length >= limit
    || !meta
    || meta.scannedCount < windowLimit
    || !meta.cursorCreatedAtIso
    || !meta.cursorId
  ) {
    return matchedFirst;
  }
  const remainderSubquery = buildRemainderActivityFeedSubquery(
    prepared,
    issueEntityUuid,
    limit - matchedFirst.length,
    meta.cursorCreatedAtIso,
    meta.cursorId,
  );
  const remainderRows = await db
    .select({ activityLog: lateralActivityLogColumns, agentName: agents.name, userName: authUsers.name })
    .from(buildLateralActivityPkJoinSource(remainderSubquery, sql`matched.matched_id`, companyId))
    .leftJoin(agents, and(sql`${lateralActivityLogColumns.actorType} = 'agent'`, sql`${agents.companyId} = ${lateralActivityLogColumns.companyId}`, sql`${agents.id} = ${actorAgentUuid}`))
    .leftJoin(authUsers, and(sql`${lateralActivityLogColumns.actorType} = 'user'`, sql`${lateralActivityLogColumns.actorId} <> 'local-board'`, sql`${authUsers.id} = ${lateralActivityLogColumns.actorId}`))
    .orderBy(sql`matched.ord asc`)
    .then((rows) =>
      rows.map((row) => ({
        ...row.activityLog,
        actorName: resolveActorName(row.activityLog, row.agentName, row.userName),
      })),
    );
  return [...matchedFirst, ...remainderRows];
}

export function buildRankedActivityForIssuesSubquery(
  companyId: string,
  uniqueIssueIds: readonly string[],
  limitPerIssue: number,
) {
  const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
  const sourceTypeAndAction = sourceIssueActivityTypeAndActionSql();
  if (uniqueIssueIds.length === 1) {
    const singleIssueId = uniqueIssueIds[0]!;
    return sql`(
      select ${singleIssueId}::text as target_issue_id, single_combined.activity_id
      from (
        (
          select id as activity_id, created_at
          from ${activityLog}
          where company_id = ${companyId}::uuid
            and entity_type = 'issue'
            and entity_id = ${singleIssueId}
          order by created_at desc, id desc
          limit ${limitLiteral}
        )
        union all
        (
          select id as activity_id, created_at
          from ${activityLog}
          where company_id = ${companyId}::uuid
            and (details ->> 'sourceIssueId') = ${singleIssueId}
            and (details ->> 'sourceIssueId') is not null
            and ${sourceTypeAndAction}
          order by created_at desc, id desc
          limit ${limitLiteral}
        )
      ) single_combined
      order by single_combined.created_at desc, single_combined.activity_id desc
      limit ${limitLiteral}
    ) as ranked`;
  }
  return sql`(
    select combined_ranked.target_issue_id, combined_ranked.activity_id
    from (
      select combined.target_issue_id, combined.activity_id,
        row_number() over (
          partition by combined.target_issue_id
          order by combined.created_at desc, combined.activity_id desc
        ) as rn
      from (
        select ti.issue_id as target_issue_id, al.id as activity_id, al.created_at
        from unnest(${sql.param([...uniqueIssueIds])}::text[]) as ti(issue_id)
        cross join lateral (
          select id, created_at
          from ${activityLog}
          where company_id = ${companyId}::uuid
            and entity_type = 'issue'
            and entity_id = ti.issue_id
          order by created_at desc, id desc
          limit ${limitLiteral}
        ) al
        union all
        select ti.issue_id as target_issue_id, al.id as activity_id, al.created_at
        from unnest(${sql.param([...uniqueIssueIds])}::text[]) as ti(issue_id)
        cross join lateral (
          select id, created_at
          from ${activityLog}
          where company_id = ${companyId}::uuid
            and (details ->> 'sourceIssueId') = ti.issue_id
            and (details ->> 'sourceIssueId') is not null
            and ${sourceTypeAndAction}
          order by created_at desc, id desc
          limit ${limitLiteral}
        ) al
      ) combined
    ) combined_ranked
    where combined_ranked.rn <= ${limitLiteral}
  ) as ranked`;
}

function directIssueConversationPredicateSql(isConversationExpr: SQL, issueIdTextExpr: SQL) {
  return sql`(
    not (${isConversationExpr})
    or coalesce(hr2.native_issue_id::text, hr2.issue_id::text) = ${issueIdTextExpr}
  )`;
}

function activityIssueConversationPredicateSql(isConversationExpr: SQL, issueIdTextExpr: SQL) {
  return sql`(
    not (${isConversationExpr})
    or coalesce(
      hr2.native_issue_id::text,
      hr2.issue_id::text,
      hr2.context_snapshot ->> 'issueId',
      hr2.context_snapshot ->> 'taskId'
    ) = ${issueIdTextExpr}
  )`;
}

function beforeRunFilterSql(companyId: string, issueId: string, beforeRunId: string) {
  const cursorSource = sql`
    from ${heartbeatRuns} cursor_run
    where cursor_run.id = ${beforeRunId}::uuid
      and cursor_run.company_id = ${companyId}::uuid
      and (
        cursor_run.issue_id = ${issueId}::uuid
        or exists (
          select 1
          from ${activityLog} cursor_activity
          where cursor_activity.company_id = ${companyId}::uuid
            and cursor_activity.run_id = cursor_run.id
            and cursor_activity.entity_type = 'issue'
            and cursor_activity.entity_id = ${issueId}::text
        )
      )`;
  return sql` and (hr2.created_at, hr2.id) < (
    (select cursor_run.created_at ${cursorSource}),
    (select cursor_run.id ${cursorSource})
  )`;
}

function buildMatchedRunsUnionSql(input: {
  companyId: string;
  issueIdUuidExpr: SQL;
  issueIdTextExpr: SQL;
  isConversationExpr: SQL;
  limitPerIssue?: number;
  limitClause: SQL;
  selectedFilter: SQL;
  beforeFilter: SQL;
  hasSelectedRunIds: boolean;
}) {
  const {
    companyId,
    issueIdUuidExpr,
    issueIdTextExpr,
    isConversationExpr,
    limitPerIssue,
    limitClause,
    selectedFilter,
    beforeFilter,
    hasSelectedRunIds,
  } = input;
  const directConversationPredicate = directIssueConversationPredicateSql(isConversationExpr, issueIdTextExpr);
  const activityConversationPredicate = activityIssueConversationPredicateSql(isConversationExpr, issueIdTextExpr);
  if (hasSelectedRunIds) {
    return sql`
      select hr2.id as run_id
      from ${heartbeatRuns} hr2
      inner join ${agents} ag2
        on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
      where hr2.company_id = ${companyId}::uuid${selectedFilter}${beforeFilter}
        and (
          (
            hr2.issue_id = ${issueIdUuidExpr}
            and ${directConversationPredicate}
          )
          or (
            hr2.issue_id is distinct from ${issueIdUuidExpr}
            and ${activityConversationPredicate}
            and exists (
              select 1
              from ${activityLog} al
              where al.company_id = ${companyId}::uuid
                and al.run_id = hr2.id
                and al.entity_type = 'issue'
                and al.entity_id = ${issueIdTextExpr}
            )
          )
        )
      order by hr2.created_at desc, hr2.id desc${limitClause}
    `;
  }
  if (limitPerIssue !== undefined) {
    const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
    const activityScanLimitLiteral = sqlPositiveIntLiteral(Math.max(limitPerIssue * 32, 100));
    return sql`
      with direct_runs as (
        select hr2.id as run_id, hr2.created_at
        from ${heartbeatRuns} hr2
        inner join ${agents} ag2
          on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
        where hr2.company_id = ${companyId}::uuid
          and hr2.issue_id = ${issueIdUuidExpr}
          and ${directConversationPredicate}${beforeFilter}
        order by hr2.created_at desc, hr2.id desc
        limit ${limitLiteral}
      ),
      direct_bounds as (
        select count(*)::int as direct_count, min(created_at) as min_created_at
        from direct_runs
      ),
      recent_activity_rows as (
        select al.run_id
        from ${activityLog} al
        where (select direct_count from direct_bounds) < ${limitLiteral}
          and al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
          and al.run_id is not null
        order by al.created_at desc
        limit ${activityScanLimitLiteral}
      ),
      activity_candidate_runs as (
        select distinct al.run_id
        from ${activityLog} al
        where (select direct_count from direct_bounds) >= ${limitLiteral}
          and al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
          and al.run_id is not null
          and al.created_at >= (select min_created_at from direct_bounds)
        union
        select distinct rar.run_id
        from recent_activity_rows rar
        where (select count(*) from recent_activity_rows) < ${activityScanLimitLiteral}
        union
        select distinct al.run_id
        from ${activityLog} al
        where (select direct_count from direct_bounds) < ${limitLiteral}
          and (select count(*) from recent_activity_rows) >= ${activityScanLimitLiteral}
          and al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
          and al.run_id is not null
      )
      select combined_runs.run_id
      from (
        (
          select dr.run_id, dr.created_at
          from direct_runs dr
        )
        union
        (
          select hr2.id as run_id, hr2.created_at
          from activity_candidate_runs al_runs
          inner join ${heartbeatRuns} hr2
            on hr2.id = al_runs.run_id and hr2.company_id = ${companyId}::uuid
          inner join ${agents} ag2
            on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
          where hr2.issue_id is distinct from ${issueIdUuidExpr}
            and ${activityConversationPredicate}${beforeFilter}
          order by hr2.created_at desc, hr2.id desc
          limit ${limitLiteral}
        )
      ) combined_runs
      order by combined_runs.created_at desc, combined_runs.run_id desc
      limit ${limitLiteral}
    `;
  }
  return sql`
    select combined_runs.run_id
    from (
      (
        select hr2.id as run_id, hr2.created_at
        from ${heartbeatRuns} hr2
        inner join ${agents} ag2
          on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
        where hr2.company_id = ${companyId}::uuid
          and hr2.issue_id = ${issueIdUuidExpr}
          and ${directConversationPredicate}${beforeFilter}
        order by hr2.created_at desc, hr2.id desc${limitClause}
      )
      union
      (
        select hr2.id as run_id, hr2.created_at
        from (
          select distinct al.run_id
          from ${activityLog} al
          where al.company_id = ${companyId}::uuid
            and al.entity_type = 'issue'
            and al.entity_id = ${issueIdTextExpr}
            and al.run_id is not null
        ) al_runs
        inner join ${heartbeatRuns} hr2
          on hr2.id = al_runs.run_id and hr2.company_id = ${companyId}::uuid
        inner join ${agents} ag2
          on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
        where hr2.issue_id is distinct from ${issueIdUuidExpr}
          and ${activityConversationPredicate}${beforeFilter}
        order by hr2.created_at desc, hr2.id desc${limitClause}
      )
    ) combined_runs
    order by combined_runs.created_at desc, combined_runs.run_id desc${limitClause}
  `;
}

export function buildMatchedRunsForIssuesSubquery(input: {
  companyId: string;
  validIssueIds: readonly string[];
  limitPerIssue?: number;
  conversationIssueIds?: ReadonlySet<string>;
  selectedRunIds?: readonly string[];
  beforeRunId?: string;
}) {
  const { companyId, validIssueIds, conversationIssueIds } = input;
  const uniqueSelectedRunIds = input.selectedRunIds ? [...new Set(input.selectedRunIds)] : undefined;
  const hasSelectedRunIds = Boolean(uniqueSelectedRunIds && uniqueSelectedRunIds.length > 0);
  const limitClause =
    input.limitPerIssue !== undefined
      ? sql` limit ${sqlPositiveIntLiteral(input.limitPerIssue)}`
      : sql``;
  const selectedFilter =
    hasSelectedRunIds
      ? sql` and hr2.id = any(${sql.param(uniqueSelectedRunIds!)}::uuid[])`
      : sql``;

  if (input.beforeRunId && validIssueIds.length !== 1) throw new Error("beforeRunId requires exactly one issue");

  if (validIssueIds.length === 1) {
    const singleIssueId = validIssueIds[0]!;
    const beforeFilter = input.beforeRunId ? beforeRunFilterSql(companyId, singleIssueId, input.beforeRunId) : sql``;
    const isConversationExpr = conversationIssueIds
      ? conversationIssueIds.has(singleIssueId)
        ? sql`true`
        : sql`false`
      : sql`exists (
          select 1
          from ${issues} iss
          where iss.id = ${singleIssueId}::uuid
            and iss.company_id = ${companyId}::uuid
            and iss.conversation_agent_id is not null
        )`;
    return sql`(
      select ${singleIssueId}::text as target_issue_id, single_runs.run_id
      from (${buildMatchedRunsUnionSql({
        companyId,
        issueIdUuidExpr: sql`${singleIssueId}::uuid`,
        issueIdTextExpr: sql`${singleIssueId}::text`,
        isConversationExpr,
        limitPerIssue: input.limitPerIssue,
        limitClause,
        selectedFilter,
        beforeFilter,
        hasSelectedRunIds,
      })}) single_runs
    ) as matched_runs`;
  }

  const preknownConvIds = conversationIssueIds
    ? validIssueIds.filter((id) => conversationIssueIds.has(id))
    : null;
  const targetIssuesSource =
    preknownConvIds !== null
      ? sql`(
          select
            raw_ti.issue_id,
            ${preknownConvIds.length > 0
              ? sql`raw_ti.issue_id = any(${sql.param(preknownConvIds)}::uuid[])`
              : sql`false`} as is_conversation
          from unnest(${sql.param([...validIssueIds])}::uuid[]) as raw_ti(issue_id)
        ) as ti`
      : sql`(
          select raw_ti.issue_id, coalesce(iss.conversation_agent_id is not null, false) as is_conversation
          from unnest(${sql.param([...validIssueIds])}::uuid[]) as raw_ti(issue_id)
          left join ${issues} iss
            on iss.company_id = ${companyId}::uuid and iss.id = raw_ti.issue_id
        ) as ti`;

  return sql`(
    select ti.issue_id::text as target_issue_id, top_runs.run_id
    from ${targetIssuesSource}
    cross join lateral (${buildMatchedRunsUnionSql({
      companyId,
      issueIdUuidExpr: sql`ti.issue_id`,
      issueIdTextExpr: sql`ti.issue_id::text`,
      isConversationExpr: sql`ti.is_conversation`,
      limitPerIssue: input.limitPerIssue,
      limitClause,
      selectedFilter,
      beforeFilter: sql``,
      hasSelectedRunIds,
    })}) top_runs
  ) as matched_runs`;
}

function supportsPreparedStatements(db: Db): boolean {
  return typeof db === "object" && db !== null && typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const activityLeaseColumns = {
  id: environmentLeases.id,
  heartbeatRunId: environmentLeases.heartbeatRunId,
  status: environmentLeases.status,
  leasePolicy: environmentLeases.leasePolicy,
  provider: environmentLeases.provider,
  providerLeaseId: environmentLeases.providerLeaseId,
  executionWorkspaceId: environmentLeases.executionWorkspaceId,
  failureReason: environmentLeases.failureReason,
  cleanupStatus: environmentLeases.cleanupStatus,
  acquiredAt: environmentLeases.acquiredAt,
  releasedAt: environmentLeases.releasedAt,
  workspacePath: sql<string | null>`coalesce(
    nullif(btrim(${environmentLeases.metadata}->>'remoteCwd'), ''),
    nullif(btrim(${environmentLeases.metadata}->>'remoteWorkspacePath'), '')
  )`,
};

const environmentLeasesForRunsStatement = preparedStatement((db: Db) =>
  db
    .select({
      lease: activityLeaseColumns,
      environment: { id: environments.id, name: environments.name, driver: environments.driver },
    })
    .from(environmentLeases)
    .innerJoin(environments, eq(environmentLeases.environmentId, environments.id))
    .where(
      and(
        eq(environmentLeases.companyId, sql.placeholder("companyId")),
        sql`${environmentLeases.heartbeatRunId} = any(${sql.placeholder("runIds")}::uuid[])`,
      ),
    )
    .orderBy(desc(environmentLeases.lastUsedAt), desc(environmentLeases.createdAt), desc(environmentLeases.id))
    .prepare("activity_environment_leases_for_runs"),
);

const retryExhaustionForRunsStatement = preparedStatement((db: Db) =>
  db
    .select({ runId: heartbeatRunEvents.runId, message: heartbeatRunEvents.message })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRunEvents.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
        sql`${heartbeatRunEvents.eventType} = 'lifecycle'`,
        sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`,
      ),
    )
    .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id))
    .prepare("activity_retry_exhaustion_for_runs"),
);

const livenessEventStatsForRunsStatement = preparedStatement((db: Db) =>
  db
    .select({
      runId: heartbeatRunEvents.runId,
      count: sql<number>`count(*) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))::int`,
      latestAt: sql<Date | null>`max(${heartbeatRunEvents.createdAt}) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))`,
    })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRunEvents.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
      ),
    )
    .groupBy(heartbeatRunEvents.runId)
    .prepare("activity_liveness_event_stats_for_runs"),
);

export async function queryActivityEnvironmentLeasesForRuns(db: Db, companyId: string, runIds: string[]) {
  if (supportsPreparedStatements(db)) {
    return await environmentLeasesForRunsStatement(db).execute({ companyId, runIds });
  }
  return await db
    .select({
      lease: activityLeaseColumns,
      environment: { id: environments.id, name: environments.name, driver: environments.driver },
    })
    .from(environmentLeases)
    .innerJoin(environments, eq(environmentLeases.environmentId, environments.id))
    .where(and(eq(environmentLeases.companyId, companyId), inUuidArray(environmentLeases.heartbeatRunId, runIds)))
    .orderBy(desc(environmentLeases.lastUsedAt), desc(environmentLeases.createdAt), desc(environmentLeases.id));
}

export async function queryActivityRetryExhaustionForRuns(db: Db, companyId: string, runIds: string[]) {
  if (supportsPreparedStatements(db)) {
    return await retryExhaustionForRunsStatement(db).execute({ companyId, runIds });
  }
  return await db
    .select({ runId: heartbeatRunEvents.runId, message: heartbeatRunEvents.message })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.companyId, companyId),
        inUuidArray(heartbeatRunEvents.runId, runIds),
        sql`${heartbeatRunEvents.eventType} = 'lifecycle'`,
        sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`,
      ),
    )
    .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id));
}

export async function queryActivityLivenessEventStatsForRuns(
  db: Db,
  companyId: string,
  runIds: string[],
): Promise<Map<string, { count: number; latestAt: Date | null }>> {
  if (runIds.length === 0) return new Map();
  if (supportsPreparedStatements(db)) {
    const rows = await livenessEventStatsForRunsStatement(db).execute({ companyId, runIds });
    return new Map(rows.map((row) => [row.runId, { count: row.count, latestAt: row.latestAt }]));
  }
  const byRunId = new Map<string, { count: number; latestAt: Date | null }>();
  for (const runId of runIds) {
    const [stats] = await db
      .select({
        count: sql<number>`count(*) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))::int`,
        latestAt: sql<Date | null>`max(${heartbeatRunEvents.createdAt}) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))`,
      })
      .from(heartbeatRunEvents)
      .where(and(eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId)));
    if (stats) byRunId.set(runId, stats);
  }
  return byRunId;
}
