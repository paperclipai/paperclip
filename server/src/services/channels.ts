import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  channelMembers,
  channels,
  channelThreads,
  channelThreadStates,
  issueComments,
} from "@paperclipai/db";
import {
  CHANNEL_THREAD_ORIGIN_KIND,
  buildChannelThreadBrief,
  type Channel,
  type ChannelParticipant,
  type ChannelThread,
  type ChannelThreadDetail,
  type ChannelThreadMessage,
  type ChannelThreadsInboxCursor,
  type ChannelThreadsInboxPage,
  type ChannelTimelineEntry,
  type PostChannelThreadMessage,
  type CreateChannel,
  type UpdateChannel,
  type UpdateChannelThreadState,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { issueService } from "./issues.js";
import { linkRoomMentions } from "./agent-rooms.js";

type ChannelRow = typeof channels.$inferSelect;
type ThreadRow = typeof channelThreads.$inferSelect;

const MESSAGE_PAGE = 300;
const LIST_LIMIT = 200;
const INBOX_PAGE_SIZE = 30;

// Preserve the database precision in the cursor, even for pre-existing rows
// whose timestamps were set by Postgres rather than a JavaScript Date.
const activityCursor = sql<string>`to_char(${channelThreads.lastActivityAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function preview(body: string) {
  const flat = body
    .replace(/\[@([^\]]+)\]\(agent:\/\/[^)]+\)/g, "@$1")
    .replace(/[#>*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

function iso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : null;
}

export type ChannelThreadView =
  | { kind: "channel"; channelId: string }
  | { kind: "unread" }
  | { kind: "saved" };

export function channelService(db: Db) {
  const issuesSvc = issueService(db);

  async function getChannelRow(id: string) {
    const [row] = await db.select().from(channels).where(eq(channels.id, id));
    return row ?? null;
  }

  async function getThreadRow(id: string) {
    const [row] = await db.select().from(channelThreads).where(eq(channelThreads.id, id));
    return row ?? null;
  }

  async function isMember(channelId: string, userId: string) {
    const [row] = await db
      .select({ userId: channelMembers.userId })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)));
    return !!row;
  }

  /** Private channels are only visible to their members. */
  async function assertCanSee(channel: ChannelRow, userId: string | null) {
    if (!channel.isPrivate) return;
    if (userId && (await isMember(channel.id, userId))) return;
    throw notFound("Channel not found");
  }

  /** Agents anyone can @mention in a channel's threads. */
  async function replyingAgents(companyId: string) {
    return db
      .select({ id: agents.id, name: agents.name, icon: agents.icon })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), notInArray(agents.status, ["terminated"])));
  }

  async function userNames(userIds: string[]) {
    const names = new Map<string, string>();
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return names;
    const rows = await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, unique));
    for (const row of rows) names.set(row.id, row.name);
    return names;
  }

  async function agentInfo(agentIds: string[]) {
    const info = new Map<string, { name: string; icon: string | null }>();
    const unique = [...new Set(agentIds)];
    if (unique.length === 0) return info;
    const rows = await db.select({ id: agents.id, name: agents.name, icon: agents.icon }).from(agents).where(inArray(agents.id, unique));
    for (const row of rows) info.set(row.id, { name: row.name, icon: row.icon ?? null });
    return info;
  }

  async function toChannels(rows: ChannelRow[], userId: string | null): Promise<Channel[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const counts = await db
      .select({ channelId: channelMembers.channelId, count: sql<number>`count(*)::int` })
      .from(channelMembers)
      .where(inArray(channelMembers.channelId, ids))
      .groupBy(channelMembers.channelId);
    const memberCount = new Map(counts.map((row) => [row.channelId, Number(row.count)]));
    const joined = new Set<string>();
    if (userId) {
      const mine = await db
        .select({ channelId: channelMembers.channelId })
        .from(channelMembers)
        .where(and(inArray(channelMembers.channelId, ids), eq(channelMembers.userId, userId)));
      for (const row of mine) joined.add(row.channelId);
    }
    const threadStats = await db
      .select({
        channelId: channelThreads.channelId,
        count: sql<number>`count(*)::int`,
        last: sql<Date | null>`max(${channelThreads.lastActivityAt})`,
        unread: userId
          ? sql<number>`count(*) filter (where ${unreadCountSql(userId)} > 0 and coalesce(${channelThreadStates.muted}, false) = false)::int`
          : sql<number>`0`,
      })
      .from(channelThreads)
      .leftJoin(
        channelThreadStates,
        and(eq(channelThreadStates.threadId, channelThreads.id), eq(channelThreadStates.userId, userId ?? "")),
      )
      .where(and(inArray(channelThreads.channelId, ids), isNull(channelThreads.archivedAt)))
      .groupBy(channelThreads.channelId);
    const stats = new Map(threadStats.map((row) => [row.channelId, row]));
    return rows.map((row) => {
      const stat = stats.get(row.id);
      return {
        id: row.id,
        companyId: row.companyId,
        name: row.name,
        description: row.description ?? null,
        agentsCanReply: row.agentsCanReply,
        isPrivate: row.isPrivate,
        joined: joined.has(row.id),
        memberCount: memberCount.get(row.id) ?? 0,
        threadCount: stat ? Number(stat.count) : 0,
        unreadThreadCount: stat && joined.has(row.id) ? Number(stat.unread) : 0,
        lastActivityAt: iso(stat?.last ?? null),
        createdAt: iso(row.createdAt)!,
      };
    });
  }

  /** Comments on the thread's issue the person has not read yet, not counting their own. */
  function unreadCountSql(userId: string) {
    return sql`(select count(*) from issue_comments c where c.issue_id = ${channelThreads.issueId} and c.deleted_at is null and c.created_at > coalesce(${channelThreadStates.lastReadAt}, '-infinity'::timestamptz) and c.author_user_id is distinct from ${userId})`;
  }

  async function threadSummaries(where: ReturnType<typeof and>, userId: string | null, extra?: { unreadOnly?: boolean; savedOnly?: boolean; openingPost?: boolean; limit?: number }) {
    const uid = userId ?? "";
    const rows = await db
      .select({
        thread: channelThreads,
        channelName: channels.name,
        saved: channelThreadStates.saved,
        muted: channelThreadStates.muted,
        replyCount: sql<number>`(select count(*) from issue_comments c where c.issue_id = ${channelThreads.issueId} and c.deleted_at is null)::int`,
        unreadCount: sql<number>`${unreadCountSql(uid)}::int`,
      })
      .from(channelThreads)
      .innerJoin(channels, eq(channels.id, channelThreads.channelId))
      .leftJoin(channelThreadStates, and(eq(channelThreadStates.threadId, channelThreads.id), eq(channelThreadStates.userId, uid)))
      .where(and(
        where,
        isNull(channelThreads.archivedAt),
        isNull(channels.archivedAt),
        extra?.savedOnly ? eq(channelThreadStates.saved, true) : undefined,
        extra?.unreadOnly
          ? and(
            sql`${unreadCountSql(uid)} > 0`,
            sql`coalesce(${channelThreadStates.muted}, false) = false`,
            sql`exists (select 1 from channel_members m where m.channel_id = ${channelThreads.channelId} and m.user_id = ${uid})`,
          )
          : undefined,
        // Threads in private channels only show to members.
        or(
          eq(channels.isPrivate, false),
          sql`exists (select 1 from channel_members m where m.channel_id = ${channels.id} and m.user_id = ${uid})`,
        ),
      ))
      .orderBy(desc(extra?.openingPost ? channelThreads.createdAt : channelThreads.lastActivityAt), desc(channelThreads.id))
      .limit(extra?.limit ?? LIST_LIMIT);
    return toThreads(rows, extra?.openingPost);
  }

  async function toThreads(rows: Array<{
    thread: ThreadRow;
    channelName: string;
    saved: boolean | null;
    muted: boolean | null;
    replyCount: number;
    unreadCount: number;
  }>, openingPost = false): Promise<ChannelThread[]> {
    if (rows.length === 0) return [];
    const issueIds = rows.map((row) => row.thread.issueId);
    const authors = await db
      .selectDistinct({
        issueId: issueComments.issueId,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
      })
      .from(issueComments)
      .where(and(inArray(issueComments.issueId, issueIds), isNull(issueComments.deletedAt)));
    const order = openingPost ? asc : desc;
    const latest = await db
      .selectDistinctOn([issueComments.issueId], {
        issueId: issueComments.issueId,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
      })
      .from(issueComments)
      .where(and(inArray(issueComments.issueId, issueIds), isNull(issueComments.deletedAt)))
      .orderBy(issueComments.issueId, order(issueComments.createdAt), order(issueComments.id));
    const users = await userNames([
      ...authors.map((a) => a.authorUserId),
      ...latest.map((l) => l.authorUserId),
    ].filter((id): id is string => !!id));
    const agentMap = await agentInfo([
      ...authors.map((a) => a.authorAgentId),
      ...latest.map((l) => l.authorAgentId),
    ].filter((id): id is string => !!id));
    const participants = new Map<string, ChannelParticipant[]>();
    for (const author of authors) {
      const list = participants.get(author.issueId) ?? [];
      if (author.authorAgentId) {
        const info = agentMap.get(author.authorAgentId);
        list.push({ kind: "agent", id: author.authorAgentId, name: info?.name ?? "Agent", icon: info?.icon ?? null });
      } else if (author.authorUserId) {
        list.push({ kind: "user", id: author.authorUserId, name: users.get(author.authorUserId) ?? "Someone", icon: null });
      }
      participants.set(author.issueId, list);
    }
    const latestBy = new Map(latest.map((row) => [row.issueId, row]));
    return rows.map(({ thread, channelName, saved, muted, replyCount, unreadCount }) => {
      const last = latestBy.get(thread.issueId);
      const authorName = last?.authorAgentId
        ? agentMap.get(last.authorAgentId)?.name ?? "Agent"
        : last?.authorUserId
          ? users.get(last.authorUserId) ?? "Someone"
          : null;
      return {
        id: thread.id,
        companyId: thread.companyId,
        channelId: thread.channelId,
        channelName,
        issueId: thread.issueId,
        title: thread.title,
        preview: last ? preview(last.body) : null,
        authorName,
        replyCount: Number(replyCount),
        unreadCount: Number(unreadCount),
        saved: !!saved,
        muted: !!muted,
        participants: participants.get(thread.issueId) ?? [],
        activeAgentId: thread.activeAgentId ?? null,
        lastActivityAt: iso(thread.lastActivityAt)!,
        createdAt: iso(thread.createdAt)!,
      };
    });
  }

  async function listMessages(thread: ThreadRow, userId: string | null) {
    const rows = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        createdAt: issueComments.createdAt,
        unread: userId ? sql<boolean>`${issueComments.authorUserId} is distinct from ${userId}
          and ${issueComments.createdAt} > coalesce(${channelThreadStates.lastReadAt}, '-infinity'::timestamptz)` : sql<boolean>`false`,
      })
      .from(issueComments)
      .leftJoin(channelThreadStates, and(eq(channelThreadStates.threadId, thread.id), eq(channelThreadStates.userId, userId ?? "")))
      .where(and(eq(issueComments.issueId, thread.issueId), isNull(issueComments.deletedAt)))
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
      .limit(MESSAGE_PAGE);
    rows.reverse();
    return { messages: await toMessages(rows), firstUnreadMessageId: rows.find(row => row.unread)?.id ?? null };
  }

  async function toMessages(rows: Array<Pick<typeof issueComments.$inferSelect,
    "id" | "body" | "authorAgentId" | "authorUserId" | "createdAt">>): Promise<ChannelThreadMessage[]> {
    const users = await userNames(rows.map((r) => r.authorUserId).filter((id): id is string => !!id));
    const agentMap = await agentInfo(rows.map((r) => r.authorAgentId).filter((id): id is string => !!id));
    return rows.map((r) => ({
      id: r.id,
      body: r.body,
      authorAgentId: r.authorAgentId ?? null,
      authorUserId: r.authorUserId ?? null,
      authorName: r.authorAgentId
        ? agentMap.get(r.authorAgentId)?.name ?? "Agent"
        : r.authorUserId
          ? users.get(r.authorUserId) ?? "Someone"
          : "System",
      createdAt: iso(r.createdAt)!,
    }));
  }

  async function setState(thread: ThreadRow, userId: string, patch: Partial<{ lastReadAt: Date | null | ReturnType<typeof sql>; saved: boolean; muted: boolean }>, advanceRead = false) {
    await db
      .insert(channelThreadStates)
      .values({ threadId: thread.id, companyId: thread.companyId, userId, ...patch, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [channelThreadStates.threadId, channelThreadStates.userId],
        set: {
          ...patch,
          ...(advanceRead ? { lastReadAt: sql`greatest(${channelThreadStates.lastReadAt}, excluded.last_read_at)` } : {}),
          updatedAt: new Date(),
        },
      });
  }

  async function linkMentions(channel: ChannelRow, body: string) {
    if (!channel.agentsCanReply) return body;
    const list = await replyingAgents(channel.companyId);
    return linkRoomMentions(body, list.map((a) => ({ id: a.id, name: a.name })));
  }

  async function assertUniqueName(companyId: string, name: string, exceptId?: string) {
    const [existing] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.companyId, companyId), eq(channels.name, name)));
    if (existing && existing.id !== exceptId) throw conflict(`#${name} already exists`);
  }

  return {
    getChannelRow,
    getThreadRow,
    assertCanSee,
    isMember,

    async listChannels(companyId: string, userId: string | null): Promise<Channel[]> {
      const rows = await db
        .select()
        .from(channels)
        .where(and(
          eq(channels.companyId, companyId),
          isNull(channels.archivedAt),
          or(
            eq(channels.isPrivate, false),
            sql`exists (select 1 from channel_members m where m.channel_id = ${channels.id} and m.user_id = ${userId ?? ""})`,
          ),
        ))
        .orderBy(asc(channels.name));
      return toChannels(rows, userId);
    },

    async getChannel(id: string, userId: string | null): Promise<Channel> {
      const row = await getChannelRow(id);
      if (!row || row.archivedAt) throw notFound("Channel not found");
      await assertCanSee(row, userId);
      return (await toChannels([row], userId))[0]!;
    },

    async createChannel(companyId: string, input: CreateChannel, userId: string): Promise<Channel> {
      await assertUniqueName(companyId, input.name);
      const id = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(channels).values({
          id,
          companyId,
          name: input.name,
          description: input.description ?? null,
          agentsCanReply: input.agentsCanReply ?? true,
          isPrivate: input.isPrivate ?? false,
          createdByUserId: userId,
        });
        await tx.insert(channelMembers).values({ channelId: id, companyId, userId });
      });
      return this.getChannel(id, userId);
    },

    async updateChannel(id: string, patch: UpdateChannel, userId: string): Promise<Channel> {
      const row = await getChannelRow(id);
      if (!row || row.archivedAt) throw notFound("Channel not found");
      await assertCanSee(row, userId);
      if (patch.name && patch.name !== row.name) await assertUniqueName(row.companyId, patch.name, id);
      await db
        .update(channels)
        .set({
          ...(patch.name ? { name: patch.name } : {}),
          ...(patch.description !== undefined ? { description: patch.description ?? null } : {}),
          ...(patch.agentsCanReply !== undefined ? { agentsCanReply: patch.agentsCanReply } : {}),
          ...(patch.isPrivate !== undefined ? { isPrivate: patch.isPrivate } : {}),
          updatedAt: new Date(),
        })
        .where(eq(channels.id, id));
      return this.getChannel(id, userId);
    },

    async archiveChannel(id: string) {
      const row = await getChannelRow(id);
      if (!row || row.archivedAt) throw notFound("Channel not found");
      await db.update(channels).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(channels.id, id));
      return row;
    },

    async join(id: string, userId: string): Promise<Channel> {
      const row = await getChannelRow(id);
      if (!row || row.archivedAt) throw notFound("Channel not found");
      if (row.isPrivate && !(await isMember(id, userId))) throw notFound("Channel not found");
      await db.insert(channelMembers).values({ channelId: id, companyId: row.companyId, userId }).onConflictDoNothing();
      return this.getChannel(id, userId);
    },

    async leave(id: string, userId: string) {
      const row = await getChannelRow(id);
      if (!row || row.archivedAt) throw notFound("Channel not found");
      await db.delete(channelMembers).where(and(eq(channelMembers.channelId, id), eq(channelMembers.userId, userId)));
      return row;
    },

    async listThreads(companyId: string, view: ChannelThreadView, userId: string | null): Promise<ChannelThread[]> {
      if (view.kind === "channel") {
        const channel = await getChannelRow(view.channelId);
        if (!channel || channel.companyId !== companyId || channel.archivedAt) throw notFound("Channel not found");
        await assertCanSee(channel, userId);
        return threadSummaries(and(eq(channelThreads.channelId, view.channelId)), userId);
      }
      if (!userId) return [];
      return threadSummaries(
        and(eq(channelThreads.companyId, companyId)),
        userId,
        view.kind === "unread" ? { unreadOnly: true } : { savedOnly: true },
      );
    },

    async listInbox(companyId: string, userId: string, cursor?: ChannelThreadsInboxCursor): Promise<ChannelThreadsInboxPage> {
      const rows = await db
        .select({
          thread: channelThreads,
          channelName: channels.name,
          saved: channelThreadStates.saved,
          muted: channelThreadStates.muted,
          cursor: activityCursor,
          replyCount: sql<number>`greatest(0, (select count(*) from issue_comments c where c.issue_id = ${channelThreads.issueId} and c.deleted_at is null) - 1)::int`,
          unreadCount: sql<number>`${unreadCountSql(userId)}::int`,
        })
        .from(channelThreads)
        .innerJoin(channels, and(eq(channels.id, channelThreads.channelId), eq(channels.companyId, companyId)))
        .leftJoin(channelThreadStates, and(eq(channelThreadStates.threadId, channelThreads.id), eq(channelThreadStates.userId, userId)))
        .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, userId), eq(channelMembers.companyId, companyId)))
        .where(and(
          eq(channelThreads.companyId, companyId),
          isNull(channelThreads.archivedAt),
          isNull(channels.archivedAt),
          or(eq(channels.isPrivate, false), eq(channelMembers.userId, userId)),
          or(
            eq(channelThreads.createdByUserId, userId),
            eq(channelThreadStates.saved, true),
            eq(channelThreadStates.muted, true),
            sql`exists (select 1 from issue_comments c where c.issue_id = ${channelThreads.issueId} and c.author_user_id = ${userId} and c.deleted_at is null)`,
          ),
          cursor ? sql`(${channelThreads.lastActivityAt}, ${channelThreads.id}) < (${cursor.before}::timestamptz, ${cursor.beforeId}::uuid)` : undefined,
        ))
        .orderBy(desc(channelThreads.lastActivityAt), desc(channelThreads.id))
        .limit(INBOX_PAGE_SIZE + 1);

      const page = rows.slice(0, INBOX_PAGE_SIZE);
      const last = rows.length > INBOX_PAGE_SIZE ? page.at(-1) : undefined;
      return {
        threads: await toThreads(page, true),
        nextCursor: last ? { before: last.cursor, beforeId: last.thread.id } : null,
      };
    },

    async listTimeline(companyId: string, channelId: string, userId: string): Promise<ChannelTimelineEntry[]> {
      const channel = await getChannelRow(channelId);
      if (!channel || channel.companyId !== companyId || channel.archivedAt) throw notFound("Channel not found");
      await assertCanSee(channel, userId);
      const roots = await threadSummaries(eq(channelThreads.channelId, channelId), userId, { openingPost: true });
      const openingPost = db
        .selectDistinctOn([issueComments.issueId], {
          issueId: issueComments.issueId,
          authorUserId: issueComments.authorUserId,
          createdAt: issueComments.createdAt,
        })
        .from(issueComments)
        .where(and(inArray(issueComments.issueId, roots.map(root => root.issueId)), isNull(issueComments.deletedAt)))
        .orderBy(issueComments.issueId, asc(issueComments.createdAt), asc(issueComments.id))
        .as("opening_post");
      const unreadRoots = await db.select({ id: channelThreads.id })
        .from(channelThreads)
        .innerJoin(openingPost, eq(openingPost.issueId, channelThreads.issueId))
        .leftJoin(channelThreadStates, and(eq(channelThreadStates.threadId, channelThreads.id), eq(channelThreadStates.userId, userId)))
        .where(and(
          sql`${openingPost.authorUserId} is distinct from ${userId}`,
          sql`${openingPost.createdAt} > coalesce(${channelThreadStates.lastReadAt}, '-infinity'::timestamptz)`,
        ));
      const unreadRootIds = new Set(unreadRoots.map(root => root.id));
      const shared = await db.select({
        threadId: channelThreads.id,
        threadTitle: channelThreads.title,
        comment: issueComments,
        unread: sql<boolean>`${issueComments.authorUserId} is distinct from ${userId} and ${issueComments.createdAt} > coalesce(${channelThreadStates.lastReadAt}, '-infinity'::timestamptz)`,
      })
        .from(channelThreads)
        .innerJoin(issueComments, eq(issueComments.issueId, channelThreads.issueId))
        .leftJoin(channelThreadStates, and(eq(channelThreadStates.threadId, channelThreads.id), eq(channelThreadStates.userId, userId)))
        .where(and(
          eq(channelThreads.companyId, companyId),
          eq(channelThreads.channelId, channelId),
          isNull(channelThreads.archivedAt),
          isNull(issueComments.deletedAt),
          sql`${issueComments.metadata}->>'channelReplySharedTo' = ${channelId}`,
        ))
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        .limit(LIST_LIMIT);
      const messages = await toMessages(shared.map(row => row.comment));
      const entries: ChannelTimelineEntry[] = [
        ...roots.map((thread): ChannelTimelineEntry => ({
          kind: "thread", thread, createdAt: thread.createdAt, unread: unreadRootIds.has(thread.id),
        })),
        ...shared.map(({ threadId, threadTitle, unread }, index): ChannelTimelineEntry => ({
          kind: "sharedReply", threadId, threadTitle, unread, message: messages[index]!, createdAt: messages[index]!.createdAt,
        })),
      ];
      return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-LIST_LIMIT);
    },

    async getThread(id: string, userId: string | null): Promise<ChannelThreadDetail> {
      const row = await getThreadRow(id);
      if (!row || row.archivedAt) throw notFound("Thread not found");
      const channel = await getChannelRow(row.channelId);
      if (!channel || channel.archivedAt) throw notFound("Thread not found");
      await assertCanSee(channel, userId);
      const [summary] = await threadSummaries(and(eq(channelThreads.id, id)), userId);
      if (!summary) throw notFound("Thread not found");
      let lastReadAt: string | null = null;
      if (userId) {
        const [state] = await db
          .select({ lastReadAt: channelThreadStates.lastReadAt })
          .from(channelThreadStates)
          .where(and(eq(channelThreadStates.threadId, id), eq(channelThreadStates.userId, userId)));
        lastReadAt = iso(state?.lastReadAt ?? null);
      }
      return { ...summary, lastReadAt, ...await listMessages(row, userId) };
    },

    async createThread(channelId: string, input: { title: string; body?: string }, userId: string) {
      const channel = await getChannelRow(channelId);
      if (!channel || channel.archivedAt) throw notFound("Channel not found");
      await assertCanSee(channel, userId);
      const threadId = randomUUID();
      const issue = await db.transaction(async (tx) => {
        const created = await issuesSvc.create(
          channel.companyId,
          {
            title: `#${channel.name}: ${input.title}`,
            description: buildChannelThreadBrief({ channelName: channel.name, title: input.title }),
            status: "backlog",
            priority: "low",
            scope: "channel",
            createdByUserId: userId,
            originKind: CHANNEL_THREAD_ORIGIN_KIND,
            originId: threadId,
          } as Parameters<typeof issuesSvc.create>[1],
          tx,
        );
        await tx.insert(channelThreads).values({
          id: threadId,
          companyId: channel.companyId,
          channelId,
          issueId: created.id,
          title: input.title,
          createdByUserId: userId,
        });
        // Posting in a channel joins it, so the author hears about replies.
        await tx
          .insert(channelMembers)
          .values({ channelId, companyId: channel.companyId, userId })
          .onConflictDoNothing();
        return created;
      });
      const body = (input.body ?? "").trim() || input.title;
      const comment = await issuesSvc.addComment(issue.id, await linkMentions(channel, body), { userId });
      const thread = (await getThreadRow(threadId))!;
      await setState(thread, userId, { lastReadAt: new Date() });
      return { thread, channel, comment };
    },

    async postMessage(id: string, input: PostChannelThreadMessage, userId: string) {
      const row = await getThreadRow(id);
      if (!row || row.archivedAt) throw notFound("Thread not found");
      const channel = await getChannelRow(row.channelId);
      if (!channel || channel.archivedAt) throw notFound("Thread not found");
      await assertCanSee(channel, userId);
      const comment = await issuesSvc.addComment(
        row.issueId,
        await linkMentions(channel, input.body),
        { userId },
        {
          clientRequestId: input.clientRequestId,
          channelReplySharedTo: input.alsoSendToChannel ? row.channelId : undefined,
        },
      );
      await db.update(channelThreads).set({
        lastActivityAt: sql`greatest(${channelThreads.lastActivityAt}, (select created_at from issue_comments where id = ${comment.id}))`,
        updatedAt: new Date(),
      }).where(eq(channelThreads.id, id));
      await setState(row, userId, {
        lastReadAt: sql`(select created_at from issue_comments where id = ${comment.id})`,
      }, true);
      return { thread: row, channel, comment };
    },

    async updateThread(id: string, patch: { title?: string; channelId?: string }, userId: string) {
      const row = await getThreadRow(id);
      if (!row || row.archivedAt) throw notFound("Thread not found");
      let channel = await getChannelRow(row.channelId);
      if (!channel) throw notFound("Thread not found");
      await assertCanSee(channel, userId);
      if (patch.channelId && patch.channelId !== row.channelId) {
        const target = await getChannelRow(patch.channelId);
        if (!target || target.archivedAt || target.companyId !== row.companyId) throw unprocessable("That channel doesn't exist");
        await assertCanSee(target, userId);
        channel = target;
      }
      const title = patch.title ?? row.title;
      await db
        .update(channelThreads)
        .set({ title, channelId: channel.id, updatedAt: new Date() })
        .where(eq(channelThreads.id, id));
      await issuesSvc.update(row.issueId, {
        title: `#${channel.name}: ${title}`,
        description: buildChannelThreadBrief({ channelName: channel.name, title }),
      });
      return this.getThread(id, userId);
    },

    async archiveThread(id: string) {
      const row = await getThreadRow(id);
      if (!row || row.archivedAt) throw notFound("Thread not found");
      await db
        .update(channelThreads)
        .set({ archivedAt: new Date(), turnQueue: [], activeAgentId: null, activeRunId: null, updatedAt: new Date() })
        .where(eq(channelThreads.id, id));
      await issuesSvc.update(row.issueId, { assigneeAgentId: null, status: "cancelled" });
      return row;
    },

    async updateThreadState(id: string, userId: string, patch: UpdateChannelThreadState) {
      const row = await getThreadRow(id);
      if (!row || row.archivedAt) throw notFound("Thread not found");
      const channel = await getChannelRow(row.channelId);
      if (!channel) throw notFound("Thread not found");
      await assertCanSee(channel, userId);
      const next: Partial<{ lastReadAt: Date | null | ReturnType<typeof sql>; saved: boolean; muted: boolean }> = {};
      if (patch.saved !== undefined) next.saved = patch.saved;
      if (patch.muted !== undefined) next.muted = patch.muted;
      if (patch.read === true) {
        next.lastReadAt = patch.throughMessageId
          ? sql`(select created_at from issue_comments where id = ${patch.throughMessageId} and issue_id = ${row.issueId})`
          : new Date();
      }
      if (patch.read === false) {
        // Unread from the newest comment on, so the thread shows one new message.
        const [latest] = await db
          .select({ createdAt: issueComments.createdAt })
          .from(issueComments)
          .where(and(eq(issueComments.issueId, row.issueId), isNull(issueComments.deletedAt), sql`${issueComments.authorUserId} is distinct from ${userId}`))
          .orderBy(desc(issueComments.createdAt))
          .limit(1);
        next.lastReadAt = latest ? new Date(new Date(latest.createdAt).getTime() - 1) : null;
      }
      if (Object.keys(next).length) await setState(row, userId, next, patch.read === true);
      return { ok: true as const };
    },

    async markAllRead(companyId: string, userId: string) {
      const unread = await threadSummaries(and(eq(channelThreads.companyId, companyId)), userId, { unreadOnly: true });
      const now = new Date();
      for (const thread of unread) {
        await setState({ id: thread.id, companyId } as ThreadRow, userId, { lastReadAt: now });
      }
      return { count: unread.length };
    },

    /** Agents people can @mention in this channel's threads (empty when agents can't reply). */
    async mentionableAgents(channelId: string) {
      const channel = await getChannelRow(channelId);
      if (!channel || !channel.agentsCanReply) return [];
      return replyingAgents(channel.companyId);
    },
  };
}
