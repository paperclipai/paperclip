import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentRoomMembers,
  agentRooms,
  agents,
  agentWakeupRequests,
  authUsers,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  AGENT_ROOM_ORIGIN_KIND,
  applyRoomComment,
  buildAgentRoomBrief,
  type AgentRoom,
  type AgentRoomDetail,
  type AgentRoomMember,
  type AgentRoomMessage,
  type CreateAgentRoom,
  type UpdateAgentRoom,
} from "@paperclipai/shared";
import type { LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { notFound, unprocessable } from "../errors.js";
import { issueService } from "./issues.js";
import { logActivity } from "./activity-log.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import type { heartbeatService } from "./heartbeat.js";

type RoomRow = typeof agentRooms.$inferSelect;
type Wakeup = Pick<ReturnType<typeof heartbeatService>, "wakeup">;

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "timed_out", "cancelled"];
const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
/** Slack between this process's clock and Postgres' when matching runs to the turn that started them. */
const TURN_CLOCK_SLACK_MS = 2_000;
const ROOM_ACTOR_ID = "agent_room";
const MESSAGE_PAGE = 200;

function preview(body: string) {
  const flat = body.replace(/\[@([^\]]+)\]\(agent:\/\/[^)]+\)/g, "@$1").replace(/\s+/g, " ").trim();
  return flat.length > 140 ? `${flat.slice(0, 137)}...` : flat;
}

/** Turns plain `@Name` mentions of room members into agent links so every reader sees who was addressed. */
export function linkRoomMentions(body: string, members: { id: string; name: string }[]) {
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  let out = body;
  for (const member of sorted) {
    const escaped = member.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^\\[\\w])@${escaped}(?![\\w])`, "gi");
    out = out.replace(re, (_m, lead: string) => `${lead}[@${member.name}](agent://${member.id})`);
  }
  return out;
}

export function agentRoomService(db: Db) {
  const issuesSvc = issueService(db);

  async function loadMembers(roomIds: string[]) {
    const byRoom = new Map<string, AgentRoomMember[]>();
    if (roomIds.length === 0) return byRoom;
    const rows = await db
      .select({
        roomId: agentRoomMembers.roomId,
        agentId: agentRoomMembers.agentId,
        position: agentRoomMembers.position,
        name: agents.name,
        icon: agents.icon,
        status: agents.status,
        role: agents.role,
      })
      .from(agentRoomMembers)
      .innerJoin(agents, eq(agents.id, agentRoomMembers.agentId))
      .where(inArray(agentRoomMembers.roomId, roomIds))
      .orderBy(asc(agentRoomMembers.position));
    for (const row of rows) {
      const list = byRoom.get(row.roomId) ?? [];
      list.push({
        agentId: row.agentId,
        name: row.name,
        icon: row.icon ?? null,
        status: row.status,
        role: row.role,
        position: row.position,
      });
      byRoom.set(row.roomId, list);
    }
    return byRoom;
  }

  async function lastMessage(issueId: string) {
    const [row] = await db
      .select({ body: issueComments.body, createdAt: issueComments.createdAt })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt)))
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
      .limit(1);
    return row ?? null;
  }

  async function issueIdentifier(issueId: string) {
    const [row] = await db.select({ identifier: issues.identifier }).from(issues).where(eq(issues.id, issueId));
    return row?.identifier ?? null;
  }

  async function toRoom(row: RoomRow, members: AgentRoomMember[]): Promise<AgentRoom> {
    const last = await lastMessage(row.issueId);
    return {
      id: row.id,
      companyId: row.companyId,
      issueId: row.issueId,
      issueIdentifier: await issueIdentifier(row.issueId),
      name: row.name,
      topic: row.topic ?? null,
      leadAgentId: row.leadAgentId ?? null,
      members,
      activeAgentId: row.activeAgentId ?? null,
      turnQueue: row.turnQueue ?? [],
      waitingForPerson: !row.activeAgentId && (row.turnQueue ?? []).length === 0,
      lastMessageAt: last?.createdAt ? new Date(last.createdAt).toISOString() : null,
      lastMessagePreview: last ? preview(last.body) : null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  async function getRow(id: string) {
    const [row] = await db.select().from(agentRooms).where(eq(agentRooms.id, id));
    return row ?? null;
  }

  async function requireCompanyAgents(companyId: string, agentIds: string[]) {
    const unique = [...new Set(agentIds)];
    const rows = await db
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, unique)));
    const found = new Map(rows.map((r) => [r.id, r]));
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length) throw unprocessable("Some agents are not in this company");
    if (rows.some((r) => r.status === "terminated")) throw unprocessable("Terminated agents cannot join a room");
    return unique.map((id) => found.get(id)!);
  }

  async function listMessages(issueId: string, members: AgentRoomMember[]): Promise<AgentRoomMessage[]> {
    const rows = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt)))
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
      .limit(MESSAGE_PAGE);
    rows.reverse();
    const agentNames = new Map(members.map((m) => [m.agentId, m.name]));
    const otherAgentIds = [...new Set(rows.map((r) => r.authorAgentId).filter((id): id is string => !!id && !agentNames.has(id)))];
    if (otherAgentIds.length) {
      const extra = await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, otherAgentIds));
      for (const a of extra) agentNames.set(a.id, a.name);
    }
    const userIds = [...new Set(rows.map((r) => r.authorUserId).filter((id): id is string => !!id))];
    const userNames = new Map<string, string>();
    if (userIds.length) {
      const users = await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, userIds));
      for (const u of users) userNames.set(u.id, u.name);
    }
    return rows.map((r) => ({
      id: r.id,
      body: r.body,
      authorAgentId: r.authorAgentId ?? null,
      authorUserId: r.authorUserId ?? null,
      authorName: r.authorAgentId
        ? agentNames.get(r.authorAgentId) ?? "Agent"
        : r.authorUserId
          ? userNames.get(r.authorUserId) ?? "You"
          : "System",
      createdAt: new Date(r.createdAt).toISOString(),
    }));
  }

  return {
    async list(companyId: string): Promise<AgentRoom[]> {
      const rows = await db
        .select()
        .from(agentRooms)
        .where(and(eq(agentRooms.companyId, companyId), isNull(agentRooms.archivedAt)))
        .orderBy(desc(agentRooms.updatedAt));
      const members = await loadMembers(rows.map((r) => r.id));
      return Promise.all(rows.map((r) => toRoom(r, members.get(r.id) ?? [])));
    },

    async getRow(id: string) {
      return getRow(id);
    },

    async get(id: string): Promise<AgentRoomDetail | null> {
      const row = await getRow(id);
      if (!row) return null;
      const members = (await loadMembers([row.id])).get(row.id) ?? [];
      const room = await toRoom(row, members);
      return { ...room, messages: await listMessages(row.issueId, members) };
    },

    async create(companyId: string, input: CreateAgentRoom, userId: string | null): Promise<AgentRoomDetail> {
      const roomAgents = await requireCompanyAgents(companyId, input.agentIds);
      const leadAgentId = input.leadAgentId && input.agentIds.includes(input.leadAgentId)
        ? input.leadAgentId
        : roomAgents[0]!.id;
      const roomId = randomUUID();
      const brief = buildAgentRoomBrief({
        name: input.name,
        topic: input.topic ?? null,
        members: roomAgents.map((a) => ({ id: a.id, name: a.name })),
        leadAgentId,
      });
      await db.transaction(async (tx) => {
        const issue = await issuesSvc.create(
          companyId,
          {
            title: `Room: ${input.name}`,
            description: brief,
            status: "backlog",
            priority: "low",
            scope: "channel",
            createdByUserId: userId,
            originKind: AGENT_ROOM_ORIGIN_KIND,
            originId: roomId,
          } as Parameters<typeof issuesSvc.create>[1],
          tx,
        );
        await tx.insert(agentRooms).values({
          id: roomId,
          companyId,
          issueId: issue.id,
          name: input.name,
          topic: input.topic ?? null,
          leadAgentId,
          createdByUserId: userId,
        });
        await tx.insert(agentRoomMembers).values(
          roomAgents.map((a, position) => ({ roomId, companyId, agentId: a.id, position })),
        );
      });
      return (await this.get(roomId))!;
    },

    async update(id: string, patch: UpdateAgentRoom): Promise<AgentRoomDetail> {
      const row = await getRow(id);
      if (!row || row.archivedAt) throw notFound("Room not found");
      let members = (await loadMembers([id])).get(id) ?? [];
      if (patch.agentIds) {
        const roomAgents = await requireCompanyAgents(row.companyId, patch.agentIds);
        await db.transaction(async (tx) => {
          await tx.delete(agentRoomMembers).where(eq(agentRoomMembers.roomId, id));
          await tx.insert(agentRoomMembers).values(
            roomAgents.map((a, position) => ({ roomId: id, companyId: row.companyId, agentId: a.id, position })),
          );
        });
        members = (await loadMembers([id])).get(id) ?? [];
      }
      const memberIds = members.map((m) => m.agentId);
      const name = patch.name ?? row.name;
      const topic = patch.topic !== undefined ? patch.topic ?? null : row.topic;
      let leadAgentId = patch.leadAgentId !== undefined ? patch.leadAgentId ?? null : row.leadAgentId;
      if (!leadAgentId || !memberIds.includes(leadAgentId)) leadAgentId = memberIds[0] ?? null;
      await db
        .update(agentRooms)
        .set({
          name,
          topic,
          leadAgentId,
          turnQueue: (row.turnQueue ?? []).filter((agentId) => memberIds.includes(agentId)),
          updatedAt: new Date(),
        })
        .where(eq(agentRooms.id, id));
      await issuesSvc.update(row.issueId, {
        title: `Room: ${name}`,
        description: buildAgentRoomBrief({
          name,
          topic,
          members: members.map((m) => ({ id: m.agentId, name: m.name })),
          leadAgentId,
        }),
      });
      return (await this.get(id))!;
    },

    async archive(id: string) {
      const row = await getRow(id);
      if (!row || row.archivedAt) throw notFound("Room not found");
      await db
        .update(agentRooms)
        .set({ archivedAt: new Date(), turnQueue: [], activeAgentId: null, activeRunId: null, updatedAt: new Date() })
        .where(eq(agentRooms.id, id));
      await issuesSvc.update(row.issueId, { assigneeAgentId: null, status: "cancelled" });
      return row;
    },

    async postMessage(id: string, body: string, userId: string, clientRequestId?: string) {
      const row = await getRow(id);
      if (!row || row.archivedAt) throw notFound("Room not found");
      const members = (await loadMembers([id])).get(id) ?? [];
      const linked = linkRoomMentions(body, members.map((m) => ({ id: m.agentId, name: m.name })));
      const comment = await issuesSvc.addComment(row.issueId, linked, { userId }, clientRequestId ? { clientRequestId } : undefined);
      await db.update(agentRooms).set({ updatedAt: new Date() }).where(eq(agentRooms.id, id));
      return { room: row, comment };
    },
  };
}

/**
 * Hands turns to room members. Each room is a hidden channel issue; whoever has the turn is its
 * assignee and gets an ordinary comment wake, so the usual single-assignee and checkout rules hold.
 * Everything is event driven: new comments and finished runs move the queue on, and startup picks up
 * rooms that were mid-conversation.
 */
export function startAgentRoomEngine(db: Db, heartbeat: Wakeup, opts: { isPaused?: () => boolean } = {}) {
  const issuesSvc = issueService(db);
  const chains = new Map<string, Promise<void>>();
  let stopped = false;

  function schedule(roomId: string) {
    if (stopped || opts.isPaused?.()) return;
    const prev = chains.get(roomId) ?? Promise.resolve();
    const next = prev
      .then(() => processRoom(roomId))
      .catch((err) => logger.warn({ err, roomId }, "agent room turn processing failed"));
    chains.set(roomId, next);
    void next.finally(() => {
      if (chains.get(roomId) === next) chains.delete(roomId);
    });
  }

  /**
   * Whether the agent's turn on the room issue is still going. A live run holds the turn.
   * Once a run that started on this turn has ended, the turn is over, even if a retry or
   * follow-up wake is parked on the issue; otherwise a pending wake holds it.
   */
  async function hasLiveWork(agentId: string, issueId: string, turnStartedAt?: Date | null) {
    const [run] = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.issueId, issueId),
        notInArray(heartbeatRuns.status, TERMINAL_RUN_STATUSES),
      ))
      .limit(1);
    if (run) return true;
    if (turnStartedAt) {
      const since = new Date(turnStartedAt.getTime() - TURN_CLOCK_SLACK_MS);
      const [ended] = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.issueId, issueId),
          inArray(heartbeatRuns.status, TERMINAL_RUN_STATUSES),
          gte(heartbeatRuns.createdAt, since),
        ))
        .limit(1);
      if (ended) return false;
    }
    const [wake] = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.agentId, agentId),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
        inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES),
      ))
      .limit(1);
    return !!wake;
  }

  async function processRoom(roomId: string) {
    const [room] = await db.select().from(agentRooms).where(eq(agentRooms.id, roomId));
    if (!room || room.archivedAt) return;
    const memberRows = await db
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agentRoomMembers)
      .innerJoin(agents, eq(agents.id, agentRoomMembers.agentId))
      .where(eq(agentRoomMembers.roomId, roomId))
      .orderBy(asc(agentRoomMembers.position));
    const members = memberRows.map((m) => ({ id: m.id, name: m.name }));
    const available = new Set(memberRows.filter((m) => m.status !== "terminated").map((m) => m.id));

    // Compare against the cursor comment's own stored timestamp: Postgres keeps microseconds,
    // a JS Date only milliseconds, so comparing with room.cursorCommentAt re-reads the last comment.
    const cursorFilter = room.cursorCommentId
      ? sql`(${issueComments.createdAt}, ${issueComments.id}) > (coalesce((select c.created_at from issue_comments c where c.id = ${room.cursorCommentId}::uuid), ${(room.cursorCommentAt ?? new Date(0)).toISOString()}::timestamptz), ${room.cursorCommentId}::uuid)`
      : undefined;
    const comments = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, room.issueId), isNull(issueComments.deletedAt), cursorFilter))
      .orderBy(asc(issueComments.createdAt), asc(issueComments.id));

    let state = { turnQueue: [...(room.turnQueue ?? [])], agentTurnsSinceHuman: room.agentTurnsSinceHuman };
    for (const comment of comments) {
      state = applyRoomComment(state, comment, { members, leadAgentId: room.leadAgentId });
    }
    const lastComment = comments.at(-1);
    let triggerCommentId = lastComment?.id ?? null;
    if (!triggerCommentId) {
      const [latest] = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(and(eq(issueComments.issueId, room.issueId), isNull(issueComments.deletedAt)))
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        .limit(1);
      triggerCommentId = latest?.id ?? null;
    }

    let activeAgentId = room.activeAgentId;
    let activeRunId = room.activeRunId;
    let activeSince = room.activeSince;
    if (activeAgentId && !(await hasLiveWork(activeAgentId, room.issueId, activeSince))) {
      activeAgentId = null;
      activeRunId = null;
      activeSince = null;
    }

    const queue = state.turnQueue.filter((id) => available.has(id));
    while (!activeAgentId && queue.length > 0) {
      const next = queue.shift()!;
      const dispatchedAt = new Date();
      await issuesSvc.update(room.issueId, { assigneeAgentId: next, status: "todo" });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: "system",
        actorId: ROOM_ACTOR_ID,
        action: "issue.updated",
        entityType: "issue",
        entityId: room.issueId,
        details: { assigneeAgentId: next, source: "agent_room", roomId },
      });
      const run = await heartbeat.wakeup(next, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId: room.issueId, ...(triggerCommentId ? { commentId: triggerCommentId } : {}), mutation: "comment" },
        requestedByActorType: "system",
        requestedByActorId: ROOM_ACTOR_ID,
        contextSnapshot: {
          issueId: room.issueId,
          taskId: room.issueId,
          ...(triggerCommentId ? { commentId: triggerCommentId, wakeCommentId: triggerCommentId } : {}),
          source: "issue.comment",
          wakeReason: "issue_commented",
        },
      });
      if (run || (await hasLiveWork(next, room.issueId, dispatchedAt))) {
        activeAgentId = next;
        activeRunId = run?.id ?? null;
        activeSince = dispatchedAt;
      } else {
        logger.info({ roomId, agentId: next }, "agent room skipped a member whose wake was not accepted");
      }
    }

    if (!activeAgentId && room.activeAgentId) {
      const [issue] = await db
        .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
        .from(issues)
        .where(eq(issues.id, room.issueId));
      if (issue?.assigneeAgentId && members.some((m) => m.id === issue.assigneeAgentId)) {
        await issuesSvc.update(room.issueId, { assigneeAgentId: null, status: "backlog" });
      }
    }

    await db
      .update(agentRooms)
      .set({
        turnQueue: queue,
        agentTurnsSinceHuman: state.agentTurnsSinceHuman,
        activeAgentId,
        activeRunId,
        activeSince,
        ...(lastComment
          ? { cursorCommentId: lastComment.id, cursorCommentAt: lastComment.createdAt, updatedAt: new Date() }
          : {}),
      })
      .where(eq(agentRooms.id, roomId));
  }

  async function onEvent(event: LiveEvent) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "activity.logged") {
      if (payload.action !== "issue.comment_added" || payload.entityType !== "issue") return;
      const issueId = typeof payload.entityId === "string" ? payload.entityId : null;
      if (!issueId) return;
      const [room] = await db
        .select({ id: agentRooms.id })
        .from(agentRooms)
        .where(and(eq(agentRooms.issueId, issueId), isNull(agentRooms.archivedAt)));
      if (room) schedule(room.id);
      return;
    }
    if (event.type === "heartbeat.run.status") {
      const status = typeof payload.status === "string" ? payload.status : null;
      const agentId = typeof payload.agentId === "string" ? payload.agentId : null;
      if (!status || !agentId || !TERMINAL_RUN_STATUSES.includes(status)) return;
      const rooms = await db
        .select({ id: agentRooms.id })
        .from(agentRooms)
        .where(and(eq(agentRooms.companyId, event.companyId), eq(agentRooms.activeAgentId, agentId), isNull(agentRooms.archivedAt)));
      for (const room of rooms) schedule(room.id);
    }
  }

  const unsubscribe = subscribeAllCompanyLiveEvents((event) => {
    if (event.type !== "activity.logged" && event.type !== "heartbeat.run.status") return;
    onEvent(event).catch((err) => logger.warn({ err }, "agent room event handling failed"));
  });

  void (async () => {
    try {
      const rooms = await db
        .select({ id: agentRooms.id })
        .from(agentRooms)
        .where(and(
          isNull(agentRooms.archivedAt),
          or(sql`${agentRooms.activeAgentId} is not null`, sql`jsonb_array_length(${agentRooms.turnQueue}) > 0`),
        ));
      for (const room of rooms) schedule(room.id);
    } catch (err) {
      logger.warn({ err }, "agent room startup reconstruction failed");
    }
  })();

  return () => {
    stopped = true;
    unsubscribe();
  };
}

