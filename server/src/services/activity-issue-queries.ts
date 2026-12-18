import { and, asc, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";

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

  const perIssueMinIso = nonEmptyIssueIds.map((issueId) => {
    const floor = options.minCreatedAtByIssue?.get(issueId) ?? options.minCreatedAt ?? null;
    return floor ? floor.toISOString() : "-infinity";
  });
  const commentId = sql<string>`${activityLog.details}->>'commentId'`;

  const rows = await db
    .selectDistinctOn([activityLog.entityId, commentId, activityLog.action], getTableColumns(activityLog))
    .from(activityLog)
    .innerJoin(
      sql`unnest(${sql.param(nonEmptyIssueIds)}::text[], ${sql.param(perIssueMinIso)}::text[]) as ti(issue_id, min_created_at_iso)`,
      and(
        sql`${activityLog.entityId} = ti.issue_id`,
        sql`${activityLog.createdAt} >= ti.min_created_at_iso::timestamptz`,
      ),
    )
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        sql`(${activityLog.details}->>'commentId') = any(${sql.param([...allCommentIds])}::text[])`,
        inArray(activityLog.action, ["issue.queued_comment_steered", "issue.comment_added"]),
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

  for (const row of rows) {
    const rowCommentId = typeof row.details?.commentId === "string" ? row.details.commentId : null;
    if (!rowCommentId || !allowedByIssue.get(row.entityId)?.has(rowCommentId)) continue;
    result.get(row.entityId)!.push(row);
  }
  return result;
}

export function buildRankedActivityForIssuesSubquery(
  companyId: string,
  uniqueIssueIds: readonly string[],
  limitPerIssue: number,
) {
  const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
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
            and entity_type in ('project', 'company_skill', 'record')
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
            )
          order by created_at desc, id desc
          limit ${limitLiteral}
        ) al
      ) combined
    ) combined_ranked
    where combined_ranked.rn <= ${limitLiteral}
  ) as ranked`;
}

function buildMatchedRunsUnionSql(input: {
  companyId: string;
  issueIdUuidExpr: SQL;
  issueIdTextExpr: SQL;
  isConversationExpr: SQL;
  limitPerIssue?: number;
  limitClause: SQL;
  selectedFilter: SQL;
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
    hasSelectedRunIds,
  } = input;
  if (hasSelectedRunIds) {
    return sql`
      select hr2.id as run_id
      from ${heartbeatRuns} hr2
      inner join ${agents} ag2
        on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
      where hr2.company_id = ${companyId}::uuid${selectedFilter}
        and (
          (
            hr2.issue_id = ${issueIdUuidExpr}
            and (
              not (${isConversationExpr})
              or coalesce(hr2.native_issue_id::text, hr2.issue_id::text) = ${issueIdTextExpr}
            )
          )
          or (
            hr2.issue_id is distinct from ${issueIdUuidExpr}
            and (
              not (${isConversationExpr})
              or coalesce(
                hr2.native_issue_id::text,
                hr2.issue_id::text,
                hr2.context_snapshot ->> 'issueId',
                hr2.context_snapshot ->> 'taskId'
              ) = ${issueIdTextExpr}
            )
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
          and (
            not (${isConversationExpr})
            or coalesce(hr2.native_issue_id::text, hr2.issue_id::text) = ${issueIdTextExpr}
          )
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
        cross join direct_bounds db
        where db.direct_count < ${limitLiteral}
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
        cross join direct_bounds db
        where db.direct_count >= ${limitLiteral}
          and al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
          and al.run_id is not null
          and al.created_at >= db.min_created_at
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
            and (
              not (${isConversationExpr})
              or coalesce(
                hr2.native_issue_id::text,
                hr2.issue_id::text,
                hr2.context_snapshot ->> 'issueId',
                hr2.context_snapshot ->> 'taskId'
              ) = ${issueIdTextExpr}
            )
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
          and (
            not (${isConversationExpr})
            or coalesce(hr2.native_issue_id::text, hr2.issue_id::text) = ${issueIdTextExpr}
          )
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
          and (
            not (${isConversationExpr})
            or coalesce(
              hr2.native_issue_id::text,
              hr2.issue_id::text,
              hr2.context_snapshot ->> 'issueId',
              hr2.context_snapshot ->> 'taskId'
            ) = ${issueIdTextExpr}
          )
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

  if (validIssueIds.length === 1) {
    const singleIssueId = validIssueIds[0]!;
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
      hasSelectedRunIds,
    })}) top_runs
  ) as matched_runs`;
}
