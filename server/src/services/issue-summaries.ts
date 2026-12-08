import { issueDisplayStatusSql } from "./issue-display-status.js";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { activityLog, issueComments, issueReadStates, issueThreadInteractions, issues, routineRuns, type Db } from "@paperclipai/db";
import { ISSUE_SUMMARIES_MAX_IDS, isUuidLike } from "@paperclipai/shared";
import {
  directHumanCommentCondition,
  humanCreatedIssueCondition,
  pendingUserRequestCondition,
  userParticipationActivityCondition,
} from "./issue-participation.js";
import { inboxVisibleForUserCondition, unreadForUserCondition } from "./issues.js";
import { externalConversationStateSql } from "./slack-conversation-state.js";

/** A bounded projection with the columns needed by task-read authorization. */
export async function listIssueSummaries(
  db: Db,
  companyId: string,
  ids: readonly string[],
  readCondition: SQL<boolean>,
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  if (ids.length === 0) return [];
  const uuids = ids.filter((ref) => isUuidLike(ref));
  const identifiers = ids.filter((ref) => !isUuidLike(ref));
  const rows = await db.select({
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
    or(
      uuids.length ? inArray(issues.id, uuids) : undefined,
      identifiers.length ? inArray(issues.identifier, identifiers) : undefined,
    ),
    isNull(issues.hiddenAt),
    readCondition,
  ));
  const byRef = new Map(rows.flatMap((row) => [[row.id, row], [row.identifier, row]] as const));
  const seen = new Set<string>();
  return [...new Set(ids)].flatMap((ref) => {
    const row = byRef.get(ref);
    if (!row || seen.has(row.id)) return [];
    seen.add(row.id);
    return [row];
  });
}

/** Minimal projection for task-read authorization checks without display-status or chat subqueries. */
export async function listIssueReadAuthzRows(
  db: Db,
  companyId: string,
  ids: readonly string[],
  readCondition: SQL<boolean>,
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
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
    inArray(issues.id, uniqueIds),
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
) {
  if (ids.length > ISSUE_SUMMARIES_MAX_IDS) throw new Error("Too many issue summary IDs");
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return new Map();
  const requested = sql.join(uniqueIds.map(id => sql`${id}::uuid`), sql`, `);
  // `navigation_facts` is already strictly filtered by `navigation_participants`,
  // so `unreadForUserCondition` does not need to re-evaluate `touchedByUserCondition`.
  const unread = unreadForUserCondition(
    companyId,
    userId,
    {
      lastCommentAt: sql`issues.last_comment_at`,
      lastReadAt: sql`issues.last_read_at`,
      lastExternalCommentAt: sql`issues.last_external_comment_at`,
    },
    { alreadyTouched: true },
  );
  // Explicit SQL preserves qualification inside the shared correlated rules.
  // MATERIALIZED prevents PostgreSQL from repeating privacy and viewer facts
  // across the task-state and child-count branches of the final union.
  const rows = await db.execute<{
    kind: string; id: string; unread: boolean; participant: boolean; recent_activity: boolean; archived: boolean; total: number; unread_count: number;
  }>(sql`
    with navigation_candidates as materialized (
      select ${issues.id}, ${issues.companyId}, ${issues.parentId}, ${issues.status},
        ${issues.conversationAgentId}, ${issues.createdByUserId}, ${issues.createdByAgentId},
        ${issues.assigneeUserId}, ${issues.createdAt}, ${issues.originKind}, ${issues.originRunId},
        case when ${issues.id} in (${requested}) then not (${inboxVisibleForUserCondition(companyId, userId)}) else false end as archived
      from ${issues}
      where ${issues.companyId} = ${companyId} and ${issues.hiddenAt} is null
        and (${issues.id} in (${requested}) or
          (${issues.parentId} in (${requested}) and ${issues.conversationAgentId} is null))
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
    ), navigation_participants as materialized (
      -- Scope participation checks directly to navigation_candidates instead of
      -- scanning the viewer's full company history. Each UNION member mirrors a
      -- branch of touchedByUserCondition / mineParticipationIssueIds as an
      -- independent semi-join so PostgreSQL can pick indexed probes or hash
      -- semi-joins according to candidate cardinality.
      select id from direct_participants
      union
      select c.id
      from non_direct_candidates c
      where exists (
        select 1 from ${activityLog}
        where ${activityLog.entityId} = c.id::text
          and ${userParticipationActivityCondition(companyId, userId)}
      )
      union
      select issue_comments.issue_id as id
      from candidate_user_comments as issue_comments
      where ${directHumanCommentCondition()}
      union
      select issues.id
      from non_direct_candidates as issues
      where issues.status not in ('done', 'cancelled')
        and ${pendingUserRequestCondition(companyId, userId)}
    ), participant_reads as materialized (
      select issues.id,
        issues.status,
        ${issueReadStates.lastReadAt} as raw_last_read_at,
        coalesce(${issueReadStates.lastReadAt}, to_timestamp(0)) as last_read_at,
        greatest(
          coalesce(${issueReadStates.lastReadAt}, to_timestamp(0)),
          coalesce(case when issues.created_by_user_id = ${userId} and ${humanCreatedIssueCondition()} then issues.created_at else null end, to_timestamp(0)),
          coalesce(case when issues.assignee_user_id = ${userId} then issues.created_at else null end, to_timestamp(0))
        ) as comment_read_at
      from navigation_participants p
      join navigation_candidates as issues on issues.id = p.id
      left join ${issueReadStates} on ${issueReadStates.issueId} = p.id
        and ${issueReadStates.companyId} = ${companyId} and ${issueReadStates.userId} = ${userId}
    ), unread_participants as materialized (
      -- A conservative set of participated tasks that might be unread: any
      -- unread task must have a newer external comment, pending request, or
      -- withdrawal receipt. The shared rule below still decides resolver
      -- policy, direct comment authorship, and exact timestamps.
      select pr.id
      from participant_reads pr
      where exists (
        select 1 from ${issueComments}
        where ${issueComments.companyId} = ${companyId}
          and ${issueComments.issueId} = pr.id
          and ${issueComments.deletedAt} is null
          and (${issueComments.authorUserId} is null or ${issueComments.authorUserId} <> ${userId})
          and ${issueComments.createdAt} > pr.comment_read_at
      )
      union
      select pr.id
      from participant_reads pr
      where pr.status not in ('done', 'cancelled')
        and exists (
          select 1 from ${issueThreadInteractions}
          where ${issueThreadInteractions.companyId} = ${companyId}
            and ${issueThreadInteractions.issueId} = pr.id
            and ${issueThreadInteractions.status} = 'pending'
            and ${issueThreadInteractions.addresseeUserId} = ${userId}
            and ${issueThreadInteractions.addresseeAgentId} is null
            and ${issueThreadInteractions.createdAt} > pr.last_read_at
        )
      union
      -- Scan the viewer's handled-for-user receipt index at most once above
      -- the earliest participant read timestamp and hash-join by issue ID,
      -- avoiding an O(candidates x receipts) nested-loop JSONB comparison.
      select pr.id
      from participant_reads pr
      join (
        select ${activityLog.details}->'receipt'->>'issueId' as issue_id,
          max(${activityLog.createdAt}) as max_created_at
        from ${activityLog}
        where ${activityLog.companyId} = ${companyId}
          and (${activityLog.details}->>'handledForUserId') = ${userId}
          and ${activityLog.details}->'receipt'->>'outcome' = 'withdrawn'
          and ${activityLog.details}->'receipt'->>'issueId' is not null
          and ${activityLog.createdAt} > (select min(last_read_at) from participant_reads)
        group by 1
      ) w on w.issue_id = pr.id::text and w.max_created_at > pr.last_read_at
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
      left join navigation_participants p on p.id = c.id where c.id in (${requested})
    union all
    select 'children', c.parent_id, false, false, false, false, count(*)::int, count(*) filter (where s.unread)::int
      from navigation_candidates c left join navigation_state s on s.id = c.id
      where c.parent_id in (${requested}) and c.conversation_agent_id is null group by c.parent_id
  `);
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
