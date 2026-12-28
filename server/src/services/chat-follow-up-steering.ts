import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { chatTaskHandoffs, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { QueuedCommentQueue } from "../modules/wake-queue/index.js";
import { logger } from "../middleware/logger.js";

const RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000];

/** A follow-up that a chat agent writes on a task it handed off belongs in the turn that
 * runs there now. The saved queue still delivers it with the next turn when this fails. */
export async function steerChatFollowUp(db: Db, queue: Pick<QueuedCommentQueue, "readBoardQueue" | "steerQueuedComment">, input: {
  companyId: string; taskId: string; commentId: string; sourceRunId: string | null;
  actor: Parameters<QueuedCommentQueue["readBoardQueue"]>[0]["actor"];
}): Promise<boolean> {
  if (!input.sourceRunId) return false;
  const [source] = await db.select({ conversationId: chatTaskHandoffs.conversationId, nativeIssueId: heartbeatRuns.nativeIssueId,
    contextSnapshot: heartbeatRuns.contextSnapshot }).from(chatTaskHandoffs)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, input.sourceRunId), eq(heartbeatRuns.companyId, chatTaskHandoffs.companyId)))
    .where(and(eq(chatTaskHandoffs.taskId, input.taskId), eq(chatTaskHandoffs.companyId, input.companyId)));
  if (!source || (source.nativeIssueId ?? source.contextSnapshot?.issueId) !== source.conversationId) return false;
  for (const wait of RETRY_DELAYS_MS) {
    if (wait) await delay(wait, undefined, { ref: false });
    const [task] = await db.select().from(issues).where(and(eq(issues.id, input.taskId), eq(issues.companyId, input.companyId)));
    if (!task?.executionRunId) return false;
    const [activeRun] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, task.executionRunId), eq(heartbeatRuns.status, "running")));
    if (!activeRun) return false;
    const snapshot = await queue.readBoardQueue({ executor: db, issue: task, activeRun, actor: input.actor });
    if (!snapshot.queueId || snapshot.protocol !== "paperclip_runner_v1") return false;
    if (!snapshot.entries.some(entry => entry.comment.id === input.commentId)) return false;
    if (snapshot.steeringDisposition === "unsupported") return false;
    if (snapshot.steeringDisposition !== "available") continue;
    try {
      await queue.steerQueuedComment({ issue: task, actor: input.actor, commentId: input.commentId,
        queueId: snapshot.queueId, revision: snapshot.revision, targetRunId: activeRun.id });
      return true;
    } catch (error) {
      logger.info({ err: error, taskId: input.taskId, commentId: input.commentId }, "chat follow-up was not steered into the running turn");
    }
  }
  return false;
}
