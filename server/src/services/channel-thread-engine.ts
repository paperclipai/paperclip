import { and, asc, desc, eq, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  channels,
  channelThreads,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { applyChannelThreadComment } from "@paperclipai/shared";
import type { LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { issueService } from "./issues.js";
import { logActivity } from "./activity-log.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import type { heartbeatService } from "./heartbeat.js";

type Wakeup = Pick<ReturnType<typeof heartbeatService>, "wakeup">;

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "timed_out", "cancelled"];
const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
const TURN_CLOCK_SLACK_MS = 2_000;
const THREAD_ACTOR_ID = "channel_thread";

/**
 * Hands channel-thread turns to the agents people @mention. Each thread is a hidden channel
 * issue; whoever has the turn is its assignee and gets an ordinary comment wake, so the usual
 * single-assignee and checkout rules hold. Unlike rooms, an unaddressed message wakes nobody.
 */
export function startChannelThreadEngine(db: Db, heartbeat: Wakeup, opts: { isPaused?: () => boolean } = {}) {
  const issuesSvc = issueService(db);
  const chains = new Map<string, Promise<void>>();
  let stopped = false;

  function schedule(threadId: string) {
    if (stopped || opts.isPaused?.()) return;
    const prev = chains.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(() => processThread(threadId))
      .catch((err) => logger.warn({ err, threadId }, "channel thread turn processing failed"));
    chains.set(threadId, next);
    void next.finally(() => {
      if (chains.get(threadId) === next) chains.delete(threadId);
    });
  }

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

  async function processThread(threadId: string) {
    const [thread] = await db.select().from(channelThreads).where(eq(channelThreads.id, threadId));
    if (!thread || thread.archivedAt) return;
    const [channel] = await db
      .select({ agentsCanReply: channels.agentsCanReply })
      .from(channels)
      .where(eq(channels.id, thread.channelId));
    const agentRows = channel?.agentsCanReply
      ? await db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.companyId, thread.companyId), notInArray(agents.status, ["terminated"])))
      : [];
    const available = new Set(agentRows.map((a) => a.id));

    const cursorFilter = thread.cursorCommentId
      ? sql`(${issueComments.createdAt}, ${issueComments.id}) > (coalesce((select c.created_at from issue_comments c where c.id = ${thread.cursorCommentId}::uuid), ${(thread.cursorCommentAt ?? new Date(0)).toISOString()}::timestamptz), ${thread.cursorCommentId}::uuid)`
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
      .where(and(eq(issueComments.issueId, thread.issueId), isNull(issueComments.deletedAt), cursorFilter))
      .orderBy(asc(issueComments.createdAt), asc(issueComments.id));

    let state = { turnQueue: [...(thread.turnQueue ?? [])], agentTurnsSinceHuman: thread.agentTurnsSinceHuman };
    for (const comment of comments) state = applyChannelThreadComment(state, comment, agentRows);
    const lastComment = comments.at(-1);
    let triggerCommentId = lastComment?.id ?? null;
    if (!triggerCommentId) {
      const [latest] = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(and(eq(issueComments.issueId, thread.issueId), isNull(issueComments.deletedAt)))
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        .limit(1);
      triggerCommentId = latest?.id ?? null;
    }

    let activeAgentId = thread.activeAgentId;
    let activeRunId = thread.activeRunId;
    let activeSince = thread.activeSince;
    if (activeAgentId && !(await hasLiveWork(activeAgentId, thread.issueId, activeSince))) {
      activeAgentId = null;
      activeRunId = null;
      activeSince = null;
    }

    const queue = state.turnQueue.filter((id) => available.has(id));
    while (!activeAgentId && queue.length > 0) {
      const next = queue.shift()!;
      const dispatchedAt = new Date();
      await issuesSvc.update(thread.issueId, { assigneeAgentId: next, status: "todo" });
      await logActivity(db, {
        companyId: thread.companyId,
        actorType: "system",
        actorId: THREAD_ACTOR_ID,
        action: "issue.updated",
        entityType: "issue",
        entityId: thread.issueId,
        details: { assigneeAgentId: next, source: "channel_thread", threadId },
      });
      const run = await heartbeat.wakeup(next, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId: thread.issueId, ...(triggerCommentId ? { commentId: triggerCommentId } : {}), mutation: "comment" },
        requestedByActorType: "system",
        requestedByActorId: THREAD_ACTOR_ID,
        contextSnapshot: {
          issueId: thread.issueId,
          taskId: thread.issueId,
          ...(triggerCommentId ? { commentId: triggerCommentId, wakeCommentId: triggerCommentId } : {}),
          source: "issue.comment",
          wakeReason: "issue_commented",
        },
      });
      if (run || (await hasLiveWork(next, thread.issueId, dispatchedAt))) {
        activeAgentId = next;
        activeRunId = run?.id ?? null;
        activeSince = dispatchedAt;
      } else {
        logger.info({ threadId, agentId: next }, "channel thread skipped an agent whose wake was not accepted");
      }
    }

    if (!activeAgentId && thread.activeAgentId) {
      const [issue] = await db
        .select({ assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(eq(issues.id, thread.issueId));
      if (issue?.assigneeAgentId) await issuesSvc.update(thread.issueId, { assigneeAgentId: null, status: "backlog" });
    }

    await db
      .update(channelThreads)
      .set({
        turnQueue: queue,
        agentTurnsSinceHuman: state.agentTurnsSinceHuman,
        activeAgentId,
        activeRunId,
        activeSince,
        ...(lastComment
          ? {
            cursorCommentId: lastComment.id,
            cursorCommentAt: lastComment.createdAt,
            lastActivityAt: lastComment.createdAt,
            updatedAt: new Date(),
          }
          : {}),
      })
      .where(eq(channelThreads.id, threadId));
  }

  async function onEvent(event: LiveEvent) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "activity.logged") {
      if (payload.action !== "issue.comment_added" || payload.entityType !== "issue") return;
      const issueId = typeof payload.entityId === "string" ? payload.entityId : null;
      if (!issueId) return;
      const [thread] = await db
        .select({ id: channelThreads.id })
        .from(channelThreads)
        .where(and(eq(channelThreads.issueId, issueId), isNull(channelThreads.archivedAt)));
      if (thread) schedule(thread.id);
      return;
    }
    if (event.type === "heartbeat.run.status") {
      const status = typeof payload.status === "string" ? payload.status : null;
      const agentId = typeof payload.agentId === "string" ? payload.agentId : null;
      if (!status || !agentId || !TERMINAL_RUN_STATUSES.includes(status)) return;
      const rows = await db
        .select({ id: channelThreads.id })
        .from(channelThreads)
        .where(and(
          eq(channelThreads.companyId, event.companyId),
          eq(channelThreads.activeAgentId, agentId),
          isNull(channelThreads.archivedAt),
        ));
      for (const row of rows) schedule(row.id);
    }
  }

  const unsubscribe = subscribeAllCompanyLiveEvents((event) => {
    if (event.type !== "activity.logged" && event.type !== "heartbeat.run.status") return;
    onEvent(event).catch((err) => logger.warn({ err }, "channel thread event handling failed"));
  });

  void (async () => {
    try {
      const rows = await db
        .select({ id: channelThreads.id })
        .from(channelThreads)
        .where(and(
          isNull(channelThreads.archivedAt),
          or(sql`${channelThreads.activeAgentId} is not null`, sql`jsonb_array_length(${channelThreads.turnQueue}) > 0`),
        ));
      for (const row of rows) schedule(row.id);
    } catch (err) {
      logger.warn({ err }, "channel thread startup reconstruction failed");
    }
  })();

  return () => {
    stopped = true;
    unsubscribe();
  };
}
