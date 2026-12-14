import { and, asc, desc, eq, getTableColumns, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import { agents, issueComments, issueReadStates, issues, type Db } from "@paperclipai/db";
import { isUuidLike, normalizeAgentUrlKey } from "@paperclipai/shared";

export type ConversationReadStateFields = {
  isUnreadForMe: boolean;
  unreadMessageCount: number;
  lastExternalCommentAt: Date | null;
};

type IssueRow = typeof issues.$inferSelect;

function toDateOrNull(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function buildConversationCommentLaterals(
  db: Db,
  companyId: string,
  issueIdColumn: SQL.Aliased<string> | typeof issues.id,
  guardCondition?: SQL,
) {
  const baseCommentFilters = [
    ...(guardCondition ? [guardCondition] : []),
    eq(issueComments.companyId, companyId),
    eq(issueComments.issueId, issueIdColumn),
    sql`${issueComments.deletedAt} is null`,
    sql`${issueComments.authorAgentId} is not null`,
    sql`${issueComments.authorType} is distinct from 'system'`,
    sql`${issueComments.presentation} ->> 'kind' is distinct from 'system_notice'`,
    eq(issueComments.origin, "comment"),
  ];

  const latestExternalComment = db
    .select({
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(and(...baseCommentFilters))
    .orderBy(desc(issueComments.createdAt))
    .limit(1)
    .as("latest_external_comment");

  const unreadMessages = db
    .select({
      unreadCount: sql<number>`count(*)::int`.as("unread_count"),
    })
    .from(issueComments)
    .where(
      and(
        sql`${latestExternalComment.createdAt} > coalesce(${issueReadStates.lastReadAt}, to_timestamp(0))`,
        ...baseCommentFilters,
        sql`${issueComments.createdAt} > coalesce(${issueReadStates.lastReadAt}, to_timestamp(0))`,
      ),
    )
    .as("unread_messages");

  return { latestExternalComment, unreadMessages };
}

function attachReadState<T extends object>(
  item: T,
  latest: unknown,
  unreadCount: unknown,
): T & ConversationReadStateFields {
  const normalizedCount = Number(unreadCount ?? 0);
  return {
    ...item,
    isUnreadForMe: normalizedCount > 0,
    unreadMessageCount: normalizedCount,
    lastExternalCommentAt: toDateOrNull(latest),
  };
}

export async function withConversationReadState<T extends { id: string }>(
  db: Db,
  companyId: string,
  userId: string,
  conversations: T[],
): Promise<Array<T & ConversationReadStateFields>> {
  if (!conversations.length) return [];
  const uniqueIds = [...new Set(conversations.map((chat) => chat.id))];
  const idArraySql = sql`ARRAY[${sql.join(uniqueIds.map((id) => sql`${id}::uuid`), sql`, `)}]`;
  const rows = await db.execute<{
    issueId: string;
    latest: Date | string | null;
    unreadMessageCount: number;
  }>(sql`
    select
      chat_ids.issue_id as "issueId",
      latest_comment.created_at as "latest",
      coalesce(unread.unread_count, 0)::int as "unreadMessageCount"
    from unnest(${idArraySql}) as chat_ids(issue_id)
    left join ${issueReadStates} rs
      on rs.company_id = ${companyId}
      and rs.issue_id = chat_ids.issue_id
      and rs.user_id = ${userId}
    left join lateral (
      select ic.created_at
      from ${issueComments} ic
      where ic.company_id = ${companyId}
        and ic.issue_id = chat_ids.issue_id
        and ic.deleted_at is null
        and ic.author_agent_id is not null
        and ic.author_type is distinct from 'system'
        and ic.presentation ->> 'kind' is distinct from 'system_notice'
        and ic.origin = 'comment'
      order by ic.created_at desc
      limit 1
    ) latest_comment on true
    left join lateral (
      select count(*)::int as unread_count
      from ${issueComments} ic
      where latest_comment.created_at > coalesce(rs.last_read_at, to_timestamp(0))
        and ic.company_id = ${companyId}
        and ic.issue_id = chat_ids.issue_id
        and ic.created_at > coalesce(rs.last_read_at, to_timestamp(0))
        and ic.deleted_at is null
        and ic.author_agent_id is not null
        and ic.author_type is distinct from 'system'
        and ic.presentation ->> 'kind' is distinct from 'system_notice'
        and ic.origin = 'comment'
    ) unread on true
  `);
  const byId = new Map(rows.map((row) => [row.issueId, row]));
  return conversations.map((chat) => {
    const state = byId.get(chat.id);
    return attachReadState(chat, state?.latest ?? null, state?.unreadMessageCount ?? 0);
  });
}

export async function listConversationsWithReadState(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    readCondition: SQL<boolean>;
  },
): Promise<Array<IssueRow & ConversationReadStateFields>> {
  const { companyId, userId, readCondition } = input;
  const { latestExternalComment, unreadMessages } = buildConversationCommentLaterals(
    db,
    companyId,
    issues.id,
  );
  const rows = await db
    .select({
      issue: getTableColumns(issues),
      latest: latestExternalComment.createdAt,
      unreadMessageCount: sql<number>`coalesce(${unreadMessages.unreadCount}, 0)::int`.mapWith(Number),
    })
    .from(issues)
    .leftJoin(
      issueReadStates,
      and(
        eq(issueReadStates.companyId, companyId),
        eq(issueReadStates.issueId, issues.id),
        eq(issueReadStates.userId, userId),
      ),
    )
    .leftJoinLateral(latestExternalComment, sql`true`)
    .leftJoinLateral(unreadMessages, sql`true`)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.conversationUserId, userId),
        isNotNull(issues.conversationAgentId),
        readCondition,
      ),
    )
    .orderBy(desc(issues.updatedAt), asc(issues.id));

  return rows.map((row) => attachReadState(row.issue, row.latest, row.unreadMessageCount));
}

export type ResolvedConversationByAgentRef =
  | { status: "not_found" }
  | { status: "ambiguous" }
  | {
      status: "found";
      agent: { id: string; name: string };
      conversation: (IssueRow & ConversationReadStateFields) | null;
      readable: boolean;
    };

export async function getConversationByAgentRefWithReadState(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    agentRef: string;
    readCondition: SQL<boolean>;
  },
): Promise<ResolvedConversationByAgentRef> {
  const { companyId, userId, readCondition } = input;
  const raw = input.agentRef.trim();
  if (raw.length === 0) return { status: "not_found" };

  const uuidLookup = isUuidLike(raw);
  const urlKey = uuidLookup ? null : normalizeAgentUrlKey(raw);
  if (!uuidLookup && !urlKey) return { status: "not_found" };

  const matchedAgents = db.$with("matched_agents").as(
    uuidLookup
      ? db
          .select({
            id: agents.id,
            name: agents.name,
            companyId: agents.companyId,
          })
          .from(agents)
          .where(and(eq(agents.id, raw), eq(agents.companyId, companyId)))
          .limit(1)
      : db
          .select({
            id: agents.id,
            name: agents.name,
            companyId: agents.companyId,
          })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              ne(agents.status, "terminated"),
              sql`coalesce(nullif(trim(both '-' from regexp_replace(lower(${agents.name}), '[^a-z0-9]+', '-', 'g')), ''), ${agents.id}::text) = ${urlKey}`,
            ),
          )
          .limit(2),
  );

  const { latestExternalComment, unreadMessages } = buildConversationCommentLaterals(
    db,
    companyId,
    issues.id,
    isNotNull(issues.id),
  );

  const rows = await db
    .with(matchedAgents)
    .select({
      agentId: matchedAgents.id,
      agentName: matchedAgents.name,
      issue: getTableColumns(issues),
      readable: sql<boolean>`case when ${issues.id} is null then false else coalesce(${readCondition}, false) end`,
      latest: latestExternalComment.createdAt,
      unreadMessageCount: sql<number>`coalesce(${unreadMessages.unreadCount}, 0)::int`.mapWith(Number),
    })
    .from(matchedAgents)
    .leftJoin(
      issues,
      and(
        eq(issues.companyId, companyId),
        eq(issues.conversationAgentId, matchedAgents.id),
        eq(issues.conversationUserId, userId),
      ),
    )
    .leftJoin(
      issueReadStates,
      and(
        isNotNull(issues.id),
        eq(issueReadStates.companyId, companyId),
        eq(issueReadStates.issueId, issues.id),
        eq(issueReadStates.userId, userId),
      ),
    )
    .leftJoinLateral(latestExternalComment, sql`true`)
    .leftJoinLateral(unreadMessages, sql`true`);

  if (rows.length === 0) return { status: "not_found" };
  if (rows.length > 1) return { status: "ambiguous" };

  const row = rows[0]!;
  const agent = { id: row.agentId, name: row.agentName };
  if (!row.issue?.id) {
    return { status: "found", agent, conversation: null, readable: false };
  }

  return {
    status: "found",
    agent,
    readable: Boolean(row.readable),
    conversation: attachReadState(row.issue, row.latest, row.unreadMessageCount),
  };
}
