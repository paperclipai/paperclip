import { and, asc, desc, eq, getTableColumns, ilike, inArray, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import { agents, issueComments, issueReadStates, issues, type Db } from "@paperclipai/db";
import { isUuidLike, normalizeAgentUrlKey, type IssueDisplayStatus } from "@paperclipai/shared";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";
import { issueDisplayStatusSql } from "./issue-display-status.js";

export type ConversationReadStateFields = {
  isUnreadForMe: boolean;
  unreadMessageCount: number;
  lastExternalCommentAt: Date | null;
  myLastTouchAt: Date | null;
};

type IssueRow = typeof issues.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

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
  issueIdColumn: SQL.Aliased<string> | typeof issues.id | SQL<string>,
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
  lastReadAt: unknown = null,
): T & ConversationReadStateFields {
  const normalizedCount = Number(unreadCount ?? 0);
  return {
    ...item,
    isUnreadForMe: normalizedCount > 0,
    unreadMessageCount: normalizedCount,
    lastExternalCommentAt: toDateOrNull(latest),
    myLastTouchAt: toDateOrNull(lastReadAt),
  };
}

function sqlNormalizedAgentUrlKey() {
  return sql<string>`coalesce(nullif(trim(both '-' from regexp_replace(translate(replace(replace(${agents.name}, chr(304), 'i-'), chr(8490), 'k'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), '[^a-z0-9]+', '-', 'g')), ''), ${agents.id}::text)`;
}

export async function withConversationReadState<T extends { id: string }>(
  db: Db,
  companyId: string,
  userId: string,
  conversations: T[],
): Promise<Array<T & ConversationReadStateFields>> {
  if (!conversations.length) return [];
  const uniqueIds = [...new Set(conversations.map((chat) => chat.id))];
  const { latestExternalComment, unreadMessages } = buildConversationCommentLaterals(
    db,
    companyId,
    issues.id,
  );
  const rows = await db
    .select({
      issueId: issues.id,
      latest: latestExternalComment.createdAt,
      unreadMessageCount: sql<number>`coalesce(${unreadMessages.unreadCount}, 0)::int`.mapWith(Number),
      lastReadAt: issueReadStates.lastReadAt,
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
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, uniqueIds)));
  const byId = new Map(rows.map((row) => [row.issueId, row]));
  return conversations.map((chat) => {
    const state = byId.get(chat.id);
    return attachReadState(chat, state?.latest ?? null, state?.unreadMessageCount ?? 0, state?.lastReadAt ?? null);
  });
}

export async function listConversationsWithReadState(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    readCondition: SQL<boolean>;
  },
): Promise<Array<IssueRow & ConversationReadStateFields & { conversationAgentStatus: AgentRow["status"] | null }>> {
  const { companyId, userId, readCondition } = input;
  const { latestExternalComment, unreadMessages } = buildConversationCommentLaterals(
    db,
    companyId,
    issues.id,
  );
  const rows = await db
    .select({
      issue: getTableColumns(issues),
      conversationAgentStatus: agents.status,
      latest: latestExternalComment.createdAt,
      unreadMessageCount: sql<number>`coalesce(${unreadMessages.unreadCount}, 0)::int`.mapWith(Number),
      lastReadAt: issueReadStates.lastReadAt,
    })
    .from(issues)
    .leftJoin(agents, and(
      eq(agents.companyId, companyId),
      eq(agents.id, issues.conversationAgentId),
      ne(agents.visibility, "private"),
    ))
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
        isNull(issues.conversationProjectId),
        readCondition,
      ),
    )
    .orderBy(desc(issues.updatedAt), asc(issues.id));

  return rows.map((row) => attachReadState(
    { ...row.issue, conversationAgentStatus: row.conversationAgentStatus },
    row.latest,
    row.unreadMessageCount,
    row.lastReadAt,
  ));
}

export interface AgentChatPickerItem {
  id: string;
  title: string;
  scope: string;
  identifier: string | null;
  updatedAt: Date;
}

export async function listConversationsForPicker(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    readCondition: SQL<boolean>;
    q?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<{ items: AgentChatPickerItem[]; hasMore: boolean }> {
  const { companyId, userId, readCondition } = input;
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const offset = Math.max(Math.trunc(input.offset ?? 0), 0);
  const trimmedQ = input.q?.trim() ?? "";

  const conditions: SQL[] = [
    eq(issues.companyId, companyId),
    eq(issues.conversationUserId, userId),
    isNotNull(issues.conversationAgentId),
    isNull(issues.conversationProjectId),
    readCondition,
  ];
  if (trimmedQ.length > 0) {
    const escaped = trimmedQ.replace(/[\\%_]/g, "\\$&");
    const pattern = `%${escaped}%`;
    if (/^[A-Za-z]+-\d+$/.test(trimmedQ)) {
      conditions.push(ilike(issues.identifier, pattern));
    } else {
      conditions.push(ilike(issues.title, pattern));
    }
  }

  const pageLimit = sqlPositiveIntLiteral(limit + 1) as unknown as number;
  const rows = await db
    .select({
      id: issues.id,
      title: issues.title,
      scope: issues.scope,
      identifier: issues.identifier,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(and(...conditions))
    .orderBy(desc(issues.updatedAt), asc(issues.id))
    .limit(pageLimit)
    .offset(offset);

  return {
    items: rows.slice(0, limit),
    hasMore: rows.length > limit,
  };
}

export type ProjectedConversationIssue = Omit<IssueRow, "claimTokenHash"> & {
  claimTokenHash: null;
  displayStatus: IssueDisplayStatus;
  externalConversationState: "active" | "waiting" | null;
};

export type ResolvedConversationByAgentRef =
  | { status: "not_found" }
  | { status: "ambiguous" }
  | {
      status: "found";
      agent: { id: string; name: string };
      conversation: (IssueRow & ConversationReadStateFields) | null;
      projectedIssue?: ProjectedConversationIssue | null;
      readable: boolean;
    };

export async function getConversationByAgentRefWithReadState(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    agentRef: string;
    readCondition: SQL<boolean>;
    includeIssueProjections?: boolean;
    projectId?: string | null;
  },
): Promise<ResolvedConversationByAgentRef> {
  const { companyId, userId, readCondition, includeIssueProjections = false, projectId = null } = input;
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
              eq(sqlNormalizedAgentUrlKey(), urlKey!),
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
      lastReadAt: issueReadStates.lastReadAt,
      ...(includeIssueProjections
        ? {
            displayStatus: sql<IssueDisplayStatus | null>`case when ${issues.id} is null then null else (${issueDisplayStatusSql()}) end`,
          }
        : {}),
    })
    .from(matchedAgents)
    .leftJoin(
      issues,
      and(
        eq(issues.companyId, companyId),
        eq(issues.conversationAgentId, matchedAgents.id),
        eq(issues.conversationUserId, userId),
        projectId ? eq(issues.conversationProjectId, projectId) : isNull(issues.conversationProjectId),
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
    return {
      status: "found",
      agent,
      conversation: null,
      ...(includeIssueProjections ? { projectedIssue: null } : {}),
      readable: false,
    };
  }

  let projectedIssue: ProjectedConversationIssue | undefined;
  if (includeIssueProjections) {
    const { claimTokenHash: _claimTokenHash, ...publicIssue } = row.issue;
    projectedIssue = {
      ...publicIssue,
      claimTokenHash: null,
      displayStatus: (row as { displayStatus?: IssueDisplayStatus | null }).displayStatus ?? (row.issue.status as IssueDisplayStatus),
      externalConversationState: null,
    };
  }

  return {
    status: "found",
    agent,
    readable: Boolean(row.readable),
    conversation: attachReadState(row.issue, row.latest, row.unreadMessageCount, row.lastReadAt),
    ...(includeIssueProjections ? { projectedIssue } : {}),
  };
}
