import { Column, is, sql, type SQL } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns, issues } from "@paperclipai/db";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";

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
        on ag2.id = hr2.agent_id and coalesce(ag2.company_id, ag2.company_id) = hr2.company_id
      where coalesce(hr2.company_id, hr2.company_id) = ${companyId}::uuid${selectedFilter}${beforeFilter}
        and (
          (
            hr2.issue_id = ${issueIdUuidExpr}
            and ${directConversationPredicate}
          )
          or (
            case
              when hr2.issue_id is distinct from ${issueIdUuidExpr} then ${activityConversationPredicate}
              else false
            end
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
    const initialScanRows = Math.max(limitPerIssue * 32, 100);
    const walkPageRows = 64;
    const maxWalkSteps = Math.min(Math.max(limitPerIssue * 4 + 4, 12), 24);
    const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
    const activityScanLimitLiteral = sqlPositiveIntLiteral(initialScanRows);
    const walkPageLimitLiteral = sqlPositiveIntLiteral(walkPageRows);
    const maxWalkStepsLiteral = sqlPositiveIntLiteral(maxWalkSteps);
    const maxRawActivityRowsBudgetLiteral = sqlPositiveIntLiteral(initialScanRows + walkPageRows * maxWalkSteps);
    return sql`
      with company_agents as (
        select coalesce(array_agg(ag2.id), array[]::uuid[]) as agent_ids
        from ${agents} ag2
        where ag2.company_id = ${companyId}::uuid
      ),
      direct_runs as (
        select hr2.id as run_id, hr2.created_at
        from ${heartbeatRuns} hr2
        where hr2.company_id = ${companyId}::uuid
          and hr2.issue_id = ${issueIdUuidExpr}
          and coalesce(hr2.agent_id, hr2.agent_id) = any((select agent_ids from company_agents)::uuid[])
          and ${directConversationPredicate}${beforeFilter}
        order by hr2.created_at desc, hr2.id desc
        limit ${limitLiteral}
      ),
      direct_bounds as (
        select
          count(*)::int as direct_count,
          coalesce(
            case when count(*) >= ${limitLiteral} then min(created_at) end,
            '-infinity'::timestamptz
          ) as min_created_at
        from direct_runs
      ),
      recent_activity_rows as (
        select al.id, al.run_id, al.created_at
        from ${activityLog} al
        where al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
          and al.created_at >= (select min_created_at from direct_bounds)
        order by al.created_at desc, al.id desc
        limit ${activityScanLimitLiteral}
        offset 0
      ),
      recent_cursor as (
        select rar.created_at, rar.id
        from recent_activity_rows rar
        order by rar.created_at asc, rar.id asc
        limit 1
      ),
      early_activity_runs as (
        select hr2.id as run_id, hr2.created_at
        from ${heartbeatRuns} hr2
        where coalesce(hr2.company_id, hr2.company_id) = ${companyId}::uuid
          and hr2.id = any(
            coalesce(
              (select array_agg(distinct rar.run_id) from recent_activity_rows rar where rar.run_id is not null),
              array[]::uuid[]
            )
          )
          and coalesce(hr2.agent_id, hr2.agent_id) = any((select agent_ids from company_agents)::uuid[])
          and case
            when hr2.issue_id is distinct from ${issueIdUuidExpr} then ${activityConversationPredicate}
            else false
          end${beforeFilter}
        offset 0
      ),
      early_top_runs as (
        select combined_early.run_id, combined_early.created_at
        from (
          select dr.run_id, dr.created_at from direct_runs dr
          union
          select ear.run_id, ear.created_at from early_activity_runs ear
        ) combined_early
        order by combined_early.created_at desc, combined_early.run_id desc
        limit ${limitLiteral}
      ),
      walk_final as (
        with recursive _activity_run_walk as (
          select
            0::int as step,
            (select count(*)::int from recent_activity_rows) as raw_rows_read,
            coalesce(
              (select array_agg(distinct rar.run_id) from recent_activity_rows rar where rar.run_id is not null),
              array[]::uuid[]
            ) as seen_run_ids,
            coalesce((select array_agg(etr.run_id order by etr.created_at desc, etr.run_id desc) from early_top_runs etr), array[]::uuid[]) as top_run_ids,
            coalesce((select array_agg(etr.created_at order by etr.created_at desc, etr.run_id desc) from early_top_runs etr), array[]::timestamptz[]) as top_run_dates,
            case
              when (select count(*) from early_top_runs) >= ${limitLiteral}
                then (select min(etr.created_at) from early_top_runs etr)
              else null::timestamptz
            end as top_cutoff_at,
            (select rc.created_at from recent_cursor rc) as cursor_at,
            (select rc.id from recent_cursor rc) as cursor_id,
            (
              (select count(*) from recent_activity_rows) < ${activityScanLimitLiteral}
              or (
                (select count(*) from early_top_runs) >= ${limitLiteral}
                and (select min(etr.created_at) from early_top_runs etr) > (select rc.created_at from recent_cursor rc)
              )
            ) as exhausted
          union all
          select
            w.step + 1,
            w.raw_rows_read + page.page_count,
            case
              when cardinality(page.new_run_ids) > 0 then w.seen_run_ids || page.new_run_ids
              else w.seen_run_ids
            end,
            updated_top.top_run_ids,
            updated_top.top_run_dates,
            updated_top.top_cutoff_at,
            coalesce(page.min_at, w.cursor_at),
            coalesce(page.min_id, w.cursor_id),
            (
              page.page_count < ${walkPageLimitLiteral}
              or (
                updated_top.top_cutoff_at is not null
                and updated_top.top_cutoff_at > page.min_at
              )
            )
          from _activity_run_walk w
          cross join lateral (
            select
              count(*)::int as page_count,
              (array_agg(p.created_at order by p.created_at asc, p.id asc))[1] as min_at,
              (array_agg(p.id order by p.created_at asc, p.id asc))[1] as min_id,
              coalesce(
                array_agg(distinct p.run_id) filter (
                  where p.run_id is not null and not (p.run_id = any(w.seen_run_ids))
                ),
                array[]::uuid[]
              ) as new_run_ids
            from (
              select al.id, al.run_id, al.created_at
              from ${activityLog} al
              where al.company_id = ${companyId}::uuid
                and al.entity_type = 'issue'
                and al.entity_id = ${issueIdTextExpr}
                and al.created_at <= w.cursor_at
                and (al.created_at < w.cursor_at or al.id < w.cursor_id)
                and al.created_at >= coalesce(w.top_cutoff_at, '-infinity'::timestamptz)
              order by al.created_at desc, al.id desc
              limit ${walkPageLimitLiteral}
              offset 0
            ) p
          ) page
          cross join lateral (
            select
              coalesce(array_agg(pqr.run_id), array[]::uuid[]) as qual_ids,
              coalesce(array_agg(pqr.created_at), array[]::timestamptz[]) as qual_dates
            from (
              select hr2.id as run_id, hr2.created_at
              from ${heartbeatRuns} hr2
              where cardinality(page.new_run_ids) > 0
                and coalesce(hr2.company_id, hr2.company_id) = ${companyId}::uuid
                and hr2.id = any(page.new_run_ids)
                and coalesce(hr2.agent_id, hr2.agent_id) = any((select agent_ids from company_agents)::uuid[])
                and case
                  when hr2.issue_id is distinct from ${issueIdUuidExpr} then ${activityConversationPredicate}
                  else false
                end${beforeFilter}
              offset 0
            ) pqr
          ) page_qual
          cross join lateral (
            select
              coalesce(array_agg(q.rid order by q.dt desc, q.rid desc), array[]::uuid[]) as top_run_ids,
              coalesce(array_agg(q.dt order by q.dt desc, q.rid desc), array[]::timestamptz[]) as top_run_dates,
              case when count(*) >= ${limitLiteral} then min(q.dt) else null::timestamptz end as top_cutoff_at
            from (
              select cand.rid, cand.dt
              from unnest(
                w.top_run_ids || page_qual.qual_ids,
                w.top_run_dates || page_qual.qual_dates
              ) as cand(rid, dt)
              order by cand.dt desc, cand.rid desc
              limit ${limitLiteral}
            ) q
          ) updated_top
          where not w.exhausted
            and w.step < ${maxWalkStepsLiteral}
            and w.raw_rows_read < ${maxRawActivityRowsBudgetLiteral}
            and w.cursor_at is not null
        )
        select top_run_ids, exhausted
        from _activity_run_walk
        order by step desc
        limit 1
      )
      select matched.run_id
      from (
        select unnest(wf.top_run_ids) as run_id
        from walk_final wf
        where wf.exhausted
        union all
        select fallback_runs.run_id
        from (
          select combined_fallback.run_id, combined_fallback.created_at
          from (
            select dr.run_id, dr.created_at
            from direct_runs dr
            union
            select fb_hr.run_id, fb_hr.created_at
            from (
              select hr2.id as run_id, hr2.created_at
              from ${heartbeatRuns} hr2
              where exists (select 1 from walk_final wf where not wf.exhausted)
                and coalesce(hr2.company_id, hr2.company_id) = ${companyId}::uuid
                and hr2.id = any(
                  coalesce(
                    (
                      select array_agg(distinct raw_al.run_id)
                      from (
                        select al.run_id
                        from ${activityLog} al
                        where exists (select 1 from walk_final wf where not wf.exhausted)
                          and al.company_id = ${companyId}::uuid
                          and al.entity_type = 'issue'
                          and al.entity_id = ${issueIdTextExpr}
                          and al.created_at >= (select min_created_at from direct_bounds)
                        offset 0
                      ) raw_al
                      where raw_al.run_id is not null
                    ),
                    array[]::uuid[]
                  )
                )
                and coalesce(hr2.agent_id, hr2.agent_id) = any((select agent_ids from company_agents)::uuid[])
                and case
                  when hr2.issue_id is distinct from ${issueIdUuidExpr} then ${activityConversationPredicate}
                  else false
                end${beforeFilter}
              offset 0
            ) fb_hr
          ) combined_fallback
          where exists (select 1 from walk_final wf where not wf.exhausted)
          order by combined_fallback.created_at desc, combined_fallback.run_id desc
          limit ${limitLiteral}
        ) fallback_runs
      ) matched
      limit ${limitLiteral}
    `;
  }
  // Unbounded issue-runs union (`limitPerIssue === undefined`): outer query
  // already joins `agents` and orders by `(created_at desc, id desc)`, so keep
  // each arm strictly issue-scoped (`heartbeat_runs_company_issue_created_idx`
  // and `activity_log_company_entity_created_idx` -> `heartbeat_runs_pkey`)
  // without sargable `agent_id` joins that tempt `force_generic_plan` into
  // scanning an agent's or company's entire `heartbeat_runs` history.
  return sql`
    select hr2.id as run_id
    from ${heartbeatRuns} hr2
    where hr2.company_id = ${companyId}::uuid
      and hr2.issue_id = ${issueIdUuidExpr}
      and ${directConversationPredicate}${beforeFilter}
    union
    select hr2.id as run_id
    from (
      select distinct raw_al.run_id
      from (
        select al.run_id
        from ${activityLog} al
        where al.company_id = ${companyId}::uuid
          and al.entity_type = 'issue'
          and al.entity_id = ${issueIdTextExpr}
        offset 0
      ) raw_al
      where raw_al.run_id is not null
    ) al_runs
    inner join ${heartbeatRuns} hr2
      on hr2.id = al_runs.run_id
     and coalesce(hr2.company_id, hr2.company_id) = ${companyId}::uuid
    where case
      when hr2.issue_id is distinct from ${issueIdUuidExpr} then ${activityConversationPredicate}
      else false
    end${beforeFilter}
  `;
}

export function buildLateralHeartbeatRunsPkJoinSource(
  matchedRunsSubquery: SQL,
  companyId: string,
) {
  return sql`${matchedRunsSubquery}
    cross join lateral (
      select *
      from ${heartbeatRuns} hr_pk
      where hr_pk.id = matched_runs.run_id
        and coalesce(hr_pk.company_id, hr_pk.company_id) = ${companyId}::uuid
      offset 0
    ) as "heartbeat_runs"`;
}

export function bindLateralHeartbeatRunColumns<T extends Record<string, unknown>>(columns: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(columns)) {
    if (is(value, Column) && value.table === heartbeatRuns) {
      out[key] = sql`"heartbeat_runs".${sql.identifier(value.name)}`.mapWith(value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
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
