import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import {
  activityLog,
  agentTaskSessions,
  chatPublications,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { conflict, forbidden, notFound } from "../errors.js";
import { isConversationReset } from "./agent-conversations.js";

/**
 * Undo of a person's last message.
 *
 * Undo is a conversation rewind, not a rollback: the message and the replies it
 * produced are tombstoned and marked `undone_at`, while runs, files, tasks and
 * documents stay as they are.
 *
 * What belongs to the undone turn follows from the marked message. A run that
 * was created between the message and its undo answered it, so the whole run is
 * undone. A run already in progress belongs to the turn only if the message
 * joined it (`undone_run_id`), and then only from that point on. A run that was
 * merely finishing while the message waited in the queue is untouched.
 *
 * The predicates below derive this at read time, so a late write by a stopped
 * run cannot put an undone turn back.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Expression = SQL | AnyColumn;

const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const ANSWERED_INTERACTION_STATUSES = ["accepted", "rejected", "answered"];

/**
 * Matches an undone message to the `heartbeat_runs` row of the outer query when
 * the message started that run. A wake that was already on its way when the
 * message was undone creates its (cancelled) run a moment later, so a run that
 * names the message as its wake comment counts as well.
 */
const startedByUndoneMessage = sql`(
  undone_message.created_at <= ${heartbeatRuns.createdAt}
  and (
    undone_message.undone_at >= ${heartbeatRuns.createdAt}
    or ${heartbeatRuns.contextSnapshot}->>'wakeCommentId' = undone_message.id::text
  )
)`;

/**
 * When the undone part of a run begins, or null when none of it was undone. At
 * or before the run's creation means the whole run.
 */
export function runUndoneFrom(): SQL<string | null> {
  return sql<string | null>`(
    select min(undone_message.created_at) from ${issueComments} undone_message
    where undone_message.issue_id = ${heartbeatRuns.issueId}
      and undone_message.undone_at is not null
      and (${startedByUndoneMessage} or undone_message.undone_run_id = ${heartbeatRuns.id})
  )`;
}

/** True for what the outer `heartbeat_runs` row produced `at` a time that was undone. */
export function undoneRunContentCondition(at: Expression): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${issueComments} undone_message
    where undone_message.issue_id = ${heartbeatRuns.issueId}
      and undone_message.undone_at is not null
      and (
        ${startedByUndoneMessage}
        or (undone_message.undone_run_id = ${heartbeatRuns.id} and undone_message.created_at <= ${at})
      )
  )`;
}

/**
 * Whether the saved session of an agent on a task still contains an undone
 * turn. It does when a run that had started heard the message, and no later run
 * has saved a session since. The next run then starts fresh from the visible
 * history instead of resuming.
 */
export async function taskSessionContainsUndoneTurn(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; agentId: string; session: Pick<typeof agentTaskSessions.$inferSelect, "lastRunId" | "updatedAt"> },
): Promise<boolean> {
  const { companyId, issueId, agentId, session } = input;
  const savedAt = session.lastRunId
    ? sql`coalesce((select saved_run.created_at from ${heartbeatRuns} saved_run
        where saved_run.id = ${session.lastRunId}::uuid and saved_run.company_id = ${companyId}::uuid),
        ${session.updatedAt.toISOString()}::timestamptz)`
    : sql`${session.updatedAt.toISOString()}::timestamptz`;
  const [row] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId),
    eq(issueComments.issueId, issueId),
    isNotNull(issueComments.undoneAt),
    sql`${issueComments.undoneAt} >= ${savedAt}`,
    sql`exists (
      select 1 from ${heartbeatRuns} turn_run
      where turn_run.company_id = ${companyId}::uuid
        and turn_run.issue_id = ${issueId}::uuid
        and turn_run.agent_id = ${agentId}::uuid
        and turn_run.started_at is not null
        and (turn_run.id = ${issueComments.undoneRunId}
          or (turn_run.created_at >= ${issueComments.createdAt} and turn_run.created_at <= ${issueComments.undoneAt}))
    )`,
  )).limit(1);
  return Boolean(row);
}

/** The run already in progress that a message was delivered into, if any. */
async function runJoinedByMessage(
  tx: Tx,
  message: Pick<typeof issueComments.$inferSelect, "id" | "companyId" | "issueId" | "createdAt">,
): Promise<string | null> {
  const [[steered], [firstTurn]] = await Promise.all([
    tx.select({ runId: sql<string | null>`${activityLog.details}->>'targetRunId'` }).from(activityLog).where(and(
      eq(activityLog.companyId, message.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, message.issueId),
      eq(activityLog.action, "issue.queued_comment_steered"), sql`${activityLog.details}->>'commentId' = ${message.id}`,
    )).orderBy(activityLog.createdAt).limit(1),
    // A run that is still starting takes waiting messages into its first turn.
    tx.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, message.companyId), eq(heartbeatRuns.issueId, message.issueId),
      lt(heartbeatRuns.createdAt, message.createdAt),
      or(isNull(heartbeatRuns.finishedAt), gte(heartbeatRuns.finishedAt, message.createdAt)),
      sql`${heartbeatRuns.contextSnapshot}->'firstTurnQueuedInput'->'commentIds' @> ${JSON.stringify([message.id])}::jsonb`,
    )).limit(1),
  ]);
  return steered?.runId ?? firstTurn?.runId ?? null;
}

/** The newest body of a run-written document that no undone run wrote. */
export async function latestDocumentBodyOutsideUndoneTurns(
  db: Pick<Db, "select">,
  documentId: string,
): Promise<string | null> {
  const [row] = await db.select({ body: documentRevisions.body })
    .from(documentRevisions)
    .innerJoin(documents, eq(documents.id, documentRevisions.documentId))
    .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, documentRevisions.createdByRunId))
    .where(and(eq(documentRevisions.documentId, documentId), sql`not ${undoneRunContentCondition(documentRevisions.createdAt)}`))
    .orderBy(desc(documentRevisions.revisionNumber))
    .limit(1);
  return row?.body ?? null;
}

export type UndoneMessage = {
  commentId: string;
  /** Null when the message had already been undone, so its text is gone. */
  body: string | null;
  attachmentIds: string[];
  undoneAt: Date;
  undoneReplyIds: string[];
  undoneRunIds: string[];
  withdrawnInteractionIds: string[];
  alreadyUndone: boolean;
};

export type MessageUndoDependencies = {
  /** Replaces the comment with a tombstone that carries the undo mark. */
  tombstone: (tx: Tx, commentId: string, undone: { at: Date; runId: string | null }) => Promise<void>;
  /** Closes the still-open questions an undone turn asked. */
  withdrawInteractions: (tx: Tx, interactionIds: string[]) => Promise<string[]>;
  /** Writes the audit entry in the same transaction as the undo. */
  recordUndo: (tx: Tx, undone: UndoneMessage & { body: string }) => Promise<void>;
};

function refuse(code: string, message: string, details: Record<string, unknown> = {}) {
  return conflict(message, { code, ...details });
}

export function messageUndoService(db: Db, deps: MessageUndoDependencies) {
  return {
    undoLastMessage: (input: {
      companyId: string;
      issueId: string;
      commentId: string;
      userId: string;
    }): Promise<UndoneMessage> => db.transaction(async (tx) => {
      const { companyId, issueId, commentId, userId } = input;
      // Comment writes take this same lock, so "last message" cannot change
      // between the check and the undo.
      const [issue] = await tx.select({ boundaryId: issues.conversationBoundaryCommentId }).from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("no key update");
      if (!issue) throw notFound("Issue not found");
      const [message] = await tx.select().from(issueComments).where(and(
        eq(issueComments.id, commentId), eq(issueComments.issueId, issueId), eq(issueComments.companyId, companyId),
      ));
      if (!message) throw notFound("Comment not found");
      const isDirectMessage = Boolean(message.authorUserId) && !message.authorAgentId
        && !message.derivedAuthorAgentId && !message.createdByRunId && message.origin === "comment";
      if (!isDirectMessage || message.authorUserId !== userId) {
        throw forbidden("Only the person who sent a message can undo it");
      }
      if (message.undoneAt) {
        // The first response was lost. Nothing is left to undo or to log.
        return {
          commentId, body: null, attachmentIds: [], undoneAt: message.undoneAt, undoneReplyIds: [],
          undoneRunIds: [], withdrawnInteractionIds: [], alreadyUndone: true,
        };
      }
      if (message.deletedAt) throw refuse("message_deleted", "This message was already deleted");
      if (isConversationReset(message.body)) {
        throw refuse("message_not_undoable", "A new-session command can't be undone");
      }

      const [[laterMessage], [boundary], [published], [answered], liveRuns] = await Promise.all([
        tx.select({ id: issueComments.id }).from(issueComments).where(and(
          eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
          isNull(issueComments.deletedAt), isNotNull(issueComments.authorUserId), isNull(issueComments.authorAgentId),
          isNull(issueComments.derivedAuthorAgentId), isNull(issueComments.createdByRunId),
          eq(issueComments.origin, "comment"),
          sql`(${issueComments.createdAt}, ${issueComments.id}) > (
            select this_message.created_at, this_message.id from ${issueComments} this_message
            where this_message.id = ${commentId}::uuid)`,
        )).limit(1),
        issue.boundaryId
          ? tx.select({ createdAt: issueComments.createdAt }).from(issueComments)
              .where(and(eq(issueComments.id, issue.boundaryId), eq(issueComments.issueId, issueId)))
          : Promise.resolve([]),
        tx.select({ id: chatPublications.id }).from(chatPublications).where(and(
          eq(chatPublications.companyId, companyId), eq(chatPublications.issueId, issueId), eq(chatPublications.commentId, commentId),
        )).limit(1),
        tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
          eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
          inArray(issueThreadInteractions.status, ANSWERED_INTERACTION_STATUSES),
          isNotNull(issueThreadInteractions.resolvedByUserId),
          gte(issueThreadInteractions.resolvedAt, message.createdAt),
        )).limit(1),
        tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId),
          inArray(heartbeatRuns.status, LIVE_RUN_STATUSES),
        )),
      ]);
      if (laterMessage || (boundary && boundary.createdAt >= message.createdAt)) {
        throw refuse("not_last_message", "Only the last message can be undone");
      }
      if (published || message.metadata?.sourceChannel) {
        throw refuse("message_not_undoable", "This message was also sent to a chat channel, so it can't be undone here");
      }
      if (answered) {
        throw refuse("answered_since", "You've answered a question since this message, so it can't be undone");
      }
      if (liveRuns.length > 0) {
        throw refuse("undo_run_active", "Stop the agent before undoing this message", { runIds: liveRuns.map((run) => run.id) });
      }

      const joinedRunId = await runJoinedByMessage(tx, message);
      const answeredMessage = and(
        eq(heartbeatRuns.issueId, issueId),
        or(gte(heartbeatRuns.createdAt, message.createdAt), joinedRunId ? eq(heartbeatRuns.id, joinedRunId) : undefined),
      );
      const [replies, runs, openInteractions, returned] = await Promise.all([
        // Only replies from the runs that answered this message. A note another
        // task or the system left in the meantime is not part of the turn.
        tx.select({ id: issueComments.id }).from(issueComments)
          .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, issueComments.createdByRunId))
          .where(and(
            eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt),
            gte(issueComments.createdAt, message.createdAt), ne(issueComments.id, commentId),
            or(eq(issueComments.origin, "fast_response"), answeredMessage),
          )),
        tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), answeredMessage)),
        tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
          .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issueThreadInteractions.sourceRunId))
          .where(and(
            eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
            eq(issueThreadInteractions.status, "pending"), gte(issueThreadInteractions.createdAt, message.createdAt),
            answeredMessage,
          )),
        // A bound attachment cannot be sent again, so give them back.
        tx.update(issueAttachments).set({ issueCommentId: null, updatedAt: new Date() }).where(and(
          eq(issueAttachments.companyId, companyId), eq(issueAttachments.issueId, issueId),
          eq(issueAttachments.issueCommentId, commentId),
        )).returning({ id: issueAttachments.id }),
      ]);
      const undoneAt = new Date();
      const undoneReplyIds = replies.map((reply) => reply.id);
      await deps.tombstone(tx, commentId, { at: undoneAt, runId: joinedRunId });
      for (const id of undoneReplyIds) await deps.tombstone(tx, id, { at: undoneAt, runId: null });
      const withdrawnInteractionIds = openInteractions.length
        ? await deps.withdrawInteractions(tx, openInteractions.map((interaction) => interaction.id))
        : [];
      const undone = {
        commentId, body: message.body, attachmentIds: returned.map((attachment) => attachment.id), undoneAt,
        undoneReplyIds, undoneRunIds: runs.map((run) => run.id), withdrawnInteractionIds, alreadyUndone: false,
      };
      await deps.recordUndo(tx, undone);
      return undone;
    }),
  };
}
