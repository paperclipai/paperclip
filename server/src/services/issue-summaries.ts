import { issueDisplayStatusSql } from "./issue-display-status.js";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { activityLog, issueComments, issueReadStates, issueThreadInteractions, issues, routineRuns, type Db } from "@paperclipai/db";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import {
  boardIssueReadConditionForShape,
  type BoardIssueReadShape,
} from "./authorization.js";
import {
  directHumanCommentCondition,
  humanCreatedIssueCondition,
  pendingUserRequestAddresseeCondition,
  pendingUserRequestCondition,
  userParticipationActivityCondition,
} from "./issue-participation.js";
import { inboxVisibleForUserCondition, unreadForUserCondition } from "./issues.js";
import { preparedStatements, supportsPreparedStatements } from "./prepared-statements.js";
import { externalConversationStateSql } from "./slack-conversation-state.js";

export type IssueSummaryReadShape = {
  boardShape: BoardIssueReadShape;
  userId: string;
};

const issueSummariesByShapeStatement = preparedStatements(
  (db: Db, shape: BoardIssueReadShape) =>
    db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        title: issues.title,
        identifier: issues.identifier,
        status: issues.status,
        displayStatus: issueDisplayStatusSql(),
        updatedAt: issues.updatedAt,
        externalConversationState: externalConversationStateSql(),
        projectId: issues.projectId,
        parentId: issues.parentId,
        executionRunId: issues.executionRunId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, sql.placeholder("companyId")),
        sql`${issues.id} = any(${sql.placeholder("ids")}::uuid[])`,
        isNull(issues.hiddenAt),
        boardIssueReadConditionForShape(shape, sql.placeholder("userId")),
      ))
      .prepare(`issue_summaries_list_${shape.replaceAll(":", "_")}`),
);

const issueReadAuthzRowsByShapeStatement = preparedStatements(
  (db: Db, shape: BoardIssueReadShape) =>
    db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, sql.placeholder("companyId")),
        sql`${issues.id} = any(${sql.placeholder("ids")}::uuid[])`,
        isNull(issues.hiddenAt),
        boardIssueReadConditionForShape(shape, sql.placeholder("userId")),
      ))
      .prepare(`issue_read_authz_rows_${shape.replaceAll(":", "_")}`),
);

function buildIssueNavigationStateSql(
  companyId: string | ReturnType<typeof sql.placeholder>,
  requested: SQL,
  readCondition: SQL<boolean>,
  userId: string | ReturnType<typeof sql.placeholder>,
) {
  const unread = unreadForUserCondition(
    companyId as string,
    userId as string,
    {
      lastCommentAt: sql`issues.last_comment_at`,
      lastReadAt: sql`issues.last_read_at`,
      lastExternalCommentAt: sql`issues.last_external_comment_at`,
    },
    { alreadyTouched: true },
  );
  return sql`
    with navigation_candidates as materialized (
      select ${issues.id}, ${issues.companyId}, ${issues.parentId}, ${issues.status},
        ${issues.conversationAgentId}, ${issues.createdByUserId}, ${issues.createdByAgentId},
        ${issues.assigneeUserId}, ${issues.createdAt}, ${issues.originKind}, ${issues.originRunId},
        case when ${issues.id} = any(${requested}) then not (${inboxVisibleForUserCondition(companyId as string, userId as string)}) else false end as archived
      from ${issues}
      where ${issues.companyId} = ${companyId} and ${issues.hiddenAt} is null
        and (${issues.id} = any(${requested}) or
          (${issues.parentId} = any(${requested}) and ${issues.conversationAgentId} is null))
        and ${readCondition}
    ), direct_participants as materialized (
      select issues.id
      from navigation_candidates as issues
      where (issues.created_by_user_id = ${userId} and ${humanCreatedIssueCondition()})
        or issues.assignee_user_id = ${userId}
    ), non_direct_candidates as materialized (
      select c.id, c.status
      from navigation_candidates c
      where not exists (select 1 from direct_participants d where d.id = c.id)
    ), candidate_user_comments as materialized (
      -- Probe issue_comments on (company_id, author_user_id, issue_id) before
      -- evaluating directHumanCommentCondition()'s jsonb_path_exists and chat
      -- anti-join so PostgreSQL cannot misestimate selectivity and materialize
      -- all historical comments into a nested loop over non_direct_candidates.
      select ${issueComments.id}, ${issueComments.companyId}, ${issueComments.issueId},
        ${issueComments.authorAgentId}, ${issueComments.derivedAuthorAgentId},
        ${issueComments.createdByRunId}, ${issueComments.authorType}, ${issueComments.metadata}
      from non_direct_candidates c
      join ${issueComments}
        on ${issueComments.companyId} = ${companyId}
        and ${issueComments.authorUserId} = ${userId}
        and ${issueComments.issueId} = c.id
    ), comment_participants as materialized (
      select distinct issue_comments.issue_id as id
      from candidate_user_comments as issue_comments
      where ${directHumanCommentCondition()}
    ), pending_request_participants as materialized (
      select issues.id
      from non_direct_candidates as issues
      where issues.status not in ('done', 'cancelled')
        and not exists (select 1 from comment_participants cp where cp.id = issues.id)
        and ${pendingUserRequestCondition(companyId as string, userId as string)}
    ), activity_participants as materialized (
      -- Skip activity_log probes for candidates that already qualified via
      -- direct ownership, direct human comments, or pending user requests.
      select c.id
      from non_direct_candidates c
      where not exists (select 1 from comment_participants cp where cp.id = c.id)
        and not exists (select 1 from pending_request_participants pp where pp.id = c.id)
        and exists (
          select 1 from ${activityLog}
          where ${activityLog.entityId} = c.id::text
            and ${userParticipationActivityCondition(companyId as string, userId as string)}
        )
    ), navigation_participants as materialized (
      -- Mutually disjoint branches mirroring touchedByUserCondition /
      -- mineParticipationIssueIds, scoped strictly to navigation_candidates.
      select id from direct_participants
      union all
      select id from comment_participants
      union all
      select id from pending_request_participants
      union all
      select id from activity_participants
    ), participant_reads as materialized (
      select issues.id,
        issues.status,
        ${issueReadStates.lastReadAt} as raw_last_read_at,
        coalesce(${issueReadStates.lastReadAt}, to_timestamp(0)) as last_read_at,
        -- Bound the withdrawal-receipt index scan by the task's creation time
        -- when never read so a single unread task never widens the scan back
        -- to 1970-01-01 across all historical receipts.
        coalesce(${issueReadStates.lastReadAt}, issues.created_at - interval '1 second') as receipt_scan_after,
        greatest(
          coalesce(${issueReadStates.lastReadAt}, to_timestamp(0)),
          coalesce(case when issues.created_by_user_id = ${userId} and ${humanCreatedIssueCondition()} then issues.created_at else null end, to_timestamp(0)),
          coalesce(case when issues.assignee_user_id = ${userId} then issues.created_at else null end, to_timestamp(0))
        ) as comment_read_at
      from navigation_participants p
      join navigation_candidates as issues on issues.id = p.id
      left join ${issueReadStates} on ${issueReadStates.issueId} = p.id
        and ${issueReadStates.companyId} = ${companyId} and ${issueReadStates.userId} = ${userId}
    ), comment_unread_participants as materialized (
      -- A conservative set of participated tasks that might be unread: any
      -- unread task must have a newer external comment, pending request, or
      -- withdrawal receipt. The shared rule below still decides resolver
      -- policy, direct comment authorship, and exact timestamps.
      select pr.id
      from participant_reads pr
      where coalesce((
        select true from ${issueComments}
        where ${issueComments.companyId} = ${companyId}
          and ${issueComments.issueId} = pr.id
          and ${issueComments.createdAt} > pr.comment_read_at
          and ${issueComments.deletedAt} is null
          and (${issueComments.authorUserId} is null or ${issueComments.authorUserId} <> ${userId})
        order by ${issueComments.createdAt} desc
        limit 1
      ), false)
    ), request_unread_participants as materialized (
      select pr.id
      from participant_reads pr
      where pr.status not in ('done', 'cancelled')
        and not exists (select 1 from comment_unread_participants cu where cu.id = pr.id)
        and exists (
          select 1 from ${issueThreadInteractions}
          where ${issueThreadInteractions.companyId} = ${companyId}
            and ${issueThreadInteractions.issueId} = pr.id
            and ${issueThreadInteractions.status} = 'pending'
            and ${pendingUserRequestAddresseeCondition(userId)}
            and ${issueThreadInteractions.addresseeAgentId} is null
            and ${issueThreadInteractions.createdAt} > pr.last_read_at
        )
    ), remaining_unread_candidates as materialized (
      select pr.id, pr.last_read_at, pr.receipt_scan_after
      from participant_reads pr
      where not exists (select 1 from comment_unread_participants cu where cu.id = pr.id)
        and not exists (select 1 from request_unread_participants ru where ru.id = pr.id)
    ), withdrawn_unread_participants as materialized (
      -- Scan the viewer's handled-for-user receipt index at most once above
      -- the earliest remaining candidate's read/creation bound and join
      -- directly to remaining_unread_candidates without aggregating unrelated
      -- historical receipts.
      select distinct pr.id
      from remaining_unread_candidates pr
      join ${activityLog}
        on ${activityLog.companyId} = ${companyId}
        and (${activityLog.details} ->> 'handledForUserId') is not null
        and (${activityLog.details} ->> 'handledForUserId') = ${userId}
        and ${activityLog.details}->'receipt'->>'outcome' = 'withdrawn'
        and ${activityLog.details}->'receipt'->>'issueId' is not null
        and ${activityLog.details}->'receipt'->>'issueId' = pr.id::text
        and ${activityLog.createdAt} > pr.last_read_at
        and ${activityLog.createdAt} > (select min(receipt_scan_after) from remaining_unread_candidates)
      where exists (select 1 from remaining_unread_candidates)
    ), unread_participants as materialized (
      select id from comment_unread_participants
      union all
      select id from request_unread_participants
      union all
      select id from withdrawn_unread_participants
    ), navigation_comments as (
      select ${issueComments.issueId} as id,
        max(${issueComments.createdAt}) filter (where ${issueComments.authorUserId} = ${userId}
          and ${directHumanCommentCondition()}) as last_comment_at,
        max(${issueComments.createdAt}) filter (where ${issueComments.deletedAt} is null
          and (${issueComments.authorUserId} is null or ${issueComments.authorUserId} <> ${userId})) as last_external_comment_at
      from ${issueComments} join unread_participants c on c.id = ${issueComments.issueId}
      where ${issueComments.companyId} = ${companyId}
      group by ${issueComments.issueId}
    ), navigation_facts as (
      select c.id, c.company_id, c.parent_id, c.status,
        c.conversation_agent_id, c.created_by_user_id, c.created_by_agent_id,
        c.assignee_user_id, c.created_at, c.origin_kind,
        comments.last_comment_at, comments.last_external_comment_at,
        pr.raw_last_read_at as last_read_at
      from unread_participants possible
      join navigation_candidates c on c.id = possible.id
      join participant_reads pr on pr.id = possible.id
      left join navigation_comments comments on comments.id = possible.id
    ), navigation_state as materialized (
      select issues.id, issues.parent_id, issues.conversation_agent_id, coalesce(${unread}, false) as unread
      from navigation_facts as issues
    )
    select 'task' as kind, c.id, coalesce(s.unread, false) as unread, p.id is not null as participant,
      -- Recent personal activity that is not Mine participation: the viewer
      -- opened the task (it has their read state), or started the manual
      -- routine run that created it.
      (p.id is null and (
        exists (
          select 1 from ${issueReadStates}
          where ${issueReadStates.companyId} = ${companyId} and ${issueReadStates.issueId} = c.id
            and ${issueReadStates.userId} = ${userId}
        ) or (
          c.created_by_user_id = ${userId} and c.created_by_agent_id is null and c.origin_run_id is not null
          and exists (
            -- The linked-issue index bounds this lookup; the origin-run check keeps
            -- only the run that created the task, not later runs coalesced into it.
            select 1 from ${routineRuns}
            where ${routineRuns.linkedIssueId} = c.id and ${routineRuns.companyId} = ${companyId}
              and ${routineRuns.id}::text = c.origin_run_id
              and ${routineRuns.source} = 'manual'
          )
        )
      )) as recent_activity,
      c.archived, 0 as total, 0 as unread_count
      from navigation_candidates c left join navigation_state s on s.id = c.id
      left join navigation_participants p on p.id = c.id where c.id = any(${requested})
    union all
    select 'children', c.parent_id, false, false, false, false, count(*)::int, count(*) filter (where s.unread)::int
      from navigation_candidates c left join navigation_state s on s.id = c.id
      where c.parent_id = any(${requested}) and c.conversation_agent_id is null group by c.parent_id
  `;
}

const issueNavigationStateByShapeStatement = preparedStatements(
  (db: Db, shape: BoardIssueReadShape) => {
    const companyIdPlaceholder = sql.placeholder("companyId");
    const userIdPlaceholder = sql.placeholder("userId");
    const requestedPlaceholder = sql`${sql.placeholder("ids")}::uuid[]`;
    const body = buildIssueNavigationStateSql(
      companyIdPlaceholder,
      requestedPlaceholder,
      boardIssueReadConditionForShape(shape, userIdPlaceholder),
      userIdPlaceholder,
    );
    return db
      .select({
        kind: sql<string>`nav.kind`,
        id: sql<string>`nav.id`,
        unread: sql<boolean>`nav.unread`,
        participant: sql<boolean>`nav.participant`,
        recent_activity: sql<boolean>`nav.recent_activity`,
        archived: sql<boolean>`nav.archived`,
        total: sql<number>`nav.total`,
        unread_count: sql<number>`nav.unread_count`,
      })
      .from(sql`(${body}) as nav`)
      .prepare(`issue_navigation_state_${shape.replaceAll(":", "_")}`);
  },
);

/** A bounded projection with the columns needed by task-read authorization. */
export async function listIssueSummaries(
  db: Db,
  companyId: string,
  ids: readonly string[],
  readCondition: SQL<boolean>,
  readShape?: IssueSummaryReadShape | null,
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  const rows = readShape && supportsPreparedStatements(db)
    ? await issueSummariesByShapeStatement(db, readShape.boardShape).execute({
        companyId,
        ids: uniqueIds,
        userId: readShape.userId,
      })
    : await db.select({
        id: issues.id,
        companyId: issues.companyId,
        title: issues.title,
        identifier: issues.identifier,
        status: issues.status,
        displayStatus: issueDisplayStatusSql(),
        updatedAt: issues.updatedAt,
        externalConversationState: externalConversationStateSql(),
        projectId: issues.projectId,
        parentId: issues.parentId,
        executionRunId: issues.executionRunId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      }).from(issues).where(and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param(uniqueIds)}::uuid[])`,
        isNull(issues.hiddenAt),
        readCondition,
      ));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return uniqueIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/** Minimal projection for task-read authorization checks without display-status or chat subqueries. */
export async function listIssueReadAuthzRows(
  db: Db,
  companyId: string,
  ids: readonly string[],
  readCondition: SQL<boolean>,
  readShape?: IssueSummaryReadShape | null,
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  if (readShape && supportsPreparedStatements(db)) {
    return issueReadAuthzRowsByShapeStatement(db, readShape.boardShape).execute({
      companyId,
      ids: uniqueIds,
      userId: readShape.userId,
    });
  }
  return db.select({
    id: issues.id,
    companyId: issues.companyId,
    status: issues.status,
    projectId: issues.projectId,
    parentId: issues.parentId,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
  }).from(issues).where(and(
    eq(issues.companyId, companyId),
    sql`${issues.id} = any(${sql.param(uniqueIds)}::uuid[])`,
    isNull(issues.hiddenAt),
    readCondition,
  ));
}

/** Counts stay on the server. Aggregate viewer facts once per readable task,
 * then evaluate the shared inbox rule without repeated comment/read lookups. */
export async function listIssueNavigationState(
  db: Db,
  companyId: string,
  ids: readonly string[],
  readCondition: SQL<boolean>,
  userId: string,
  readShape?: IssueSummaryReadShape | null,
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return new Map();
  const rows = readShape && readShape.userId === userId && supportsPreparedStatements(db)
    ? await issueNavigationStateByShapeStatement(db, readShape.boardShape).execute({
        companyId,
        ids: uniqueIds,
        userId,
      })
    : await db.execute<{
        kind: string; id: string; unread: boolean; participant: boolean; recent_activity: boolean; archived: boolean; total: number; unread_count: number;
      }>(buildIssueNavigationStateSql(
        companyId,
        sql`${sql.param(uniqueIds)}::uuid[]`,
        readCondition,
        userId,
      ));
  const tasks = new Map(rows.filter(row => row.kind === "task").map(row => [row.id, row]));
  const children = new Map(rows.filter(row => row.kind === "children").map(row => [row.id, row]));
  return new Map(uniqueIds.map(id => [id, {
    isParticipantForMe: tasks.get(id)?.participant ?? false,
    isRecentEligibleForMe: Boolean(tasks.get(id)?.participant || tasks.get(id)?.recent_activity),
    isUnreadForMe: tasks.get(id)?.unread ?? false,
    isArchivedForMe: tasks.get(id)?.archived ?? false,
    subtaskCount: children.get(id)?.total ?? 0,
    unreadSubtaskCount: children.get(id)?.unread_count ?? 0,
  }]));
}
