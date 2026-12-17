import { and, desc, eq, getTableName, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { chatCompletionDeliveries, chatTaskHandoffs, issueComments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { AttentionItem, ConversationTaskHandoff, ConversationTaskHandoffPage, DecisionHistoryPage, DecisionHistoryQuery } from "@paperclipai/shared";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { attentionService } from "./attention.js";
import { PENDING_INTERACTION_STATUSES } from "./attention-source-lanes.js";
import { decisionHistoryService, pageDecisionHistory } from "./decision-history.js";
import { badRequest, notFound } from "../errors.js";
import { z } from "zod";

const handoffCursorIdSchema = z.uuid();

/** Read the same canonical decisions as Needs You, without copying content into
 * comments or scheduling an agent turn. Stable source IDs are timeline identity.
 * Both the source chat's current audience and every task's current access are
 * checked on every read, including history pagination after a chat reset. */
export function conversationDecisionReceiptsService(db: Db) {
  type AuthorizedConversation = Pick<
    typeof issues.$inferSelect,
    "id" | "companyId" | "conversationAgentId" | "conversationUserId" | "conversationSessionGeneration" | "conversationBoundaryCommentId" | "createdAt"
  >;
  async function source(
    companyId: string,
    conversationId: string,
    options: { actor: AuthorizationActor; userId: string; conversation?: AuthorizedConversation; readable?: SQL },
  ): Promise<AuthorizedConversation> {
    if (
      options.conversation &&
      options.conversation.id === conversationId &&
      options.conversation.companyId === companyId &&
      options.conversation.conversationAgentId &&
      options.conversation.conversationUserId === options.userId
    ) {
      return options.conversation;
    }
    const readable = options.readable ?? await issueReadSqlCondition(db, options.actor);
    const [conversation] = await db.select().from(issues).where(and(eq(issues.id, conversationId), eq(issues.companyId, companyId),
      isNotNull(issues.conversationAgentId), eq(issues.conversationUserId, options.userId), readable));
    if (!conversation) throw notFound("Conversation not found");
    return conversation;
  }
  async function taskScopes(companyId: string, conversation: AuthorizedConversation, options: {
    actor: AuthorizationActor; userId: string; extraIssueCondition?: SQL; includeDirect?: boolean; readable?: SQL;
  }) {
    const readable = options.readable ?? await issueReadSqlCondition(db, options.actor);
    const includeDirect = options.includeDirect ?? true;
    const conversationIssue = alias(issues, "conversation_issue");
    const [handoffTasks, directTasks] = await Promise.all([
      db.select({ id: issues.id })
        .from(chatTaskHandoffs)
        .innerJoin(issues, and(eq(issues.id, chatTaskHandoffs.taskId), eq(issues.companyId, companyId)))
        .innerJoin(conversationIssue, and(
          eq(conversationIssue.id, chatTaskHandoffs.conversationId),
          eq(conversationIssue.companyId, chatTaskHandoffs.companyId),
        ))
        .where(and(
          eq(chatTaskHandoffs.companyId, companyId),
          eq(chatTaskHandoffs.conversationId, conversation.id),
          eq(chatTaskHandoffs.agentId, conversationIssue.conversationAgentId),
          eq(chatTaskHandoffs.sessionGeneration, conversationIssue.conversationSessionGeneration),
          eq(conversationIssue.conversationUserId, options.userId),
          readable,
          options.extraIssueCondition,
        )),
      includeDirect
        ? db.select({ id: issues.id }).from(issues).where(and(
            eq(issues.companyId, companyId), isNull(issues.conversationAgentId),
            eq(issues.createdByUserId, options.userId), eq(issues.assigneeAgentId, conversation.conversationAgentId!), readable,
            // An older or different chat handoff must not re-enter through the
            // direct-task branch and bypass its original session/audience scope.
            sql`not exists (select 1 from ${chatTaskHandoffs} where ${chatTaskHandoffs.taskId} = ${issues.id})`,
            options.extraIssueCondition,
          ))
        : Promise.resolve([]),
    ]);
    return {
      handoffIds: [...new Set(handoffTasks.map(task => task.id))],
      directIds: directTasks.map(task => task.id),
    };
  }
  return {
    async listPendingQuestions(companyId: string, conversationId: string, options: {
      actor: AuthorizationActor; userId: string; conversation?: AuthorizedConversation;
    }): Promise<AttentionItem[]> {
      const readable = await issueReadSqlCondition(db, options.actor);
      const conversation = await source(companyId, conversationId, { ...options, readable });
      // Filter candidate tasks in SQL to those with at least one pending
      // ask_user_questions interaction so historical tasks without open
      // questions are never fetched or hydrated. Qualify the outer issues.id
      // column explicitly so Drizzle's single-table directTasks query cannot
      // resolve it against issue_thread_interactions.id.
      const outerIssueId = sql`${sql.identifier(getTableName(issues))}.${sql.identifier(issues.id.name)}`;
      const hasPendingQuestion = sql`exists (select 1 from ${issueThreadInteractions} where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${outerIssueId} and ${inArray(issueThreadInteractions.status, [...PENDING_INTERACTION_STATUSES])} and ${issueThreadInteractions.kind} = ${"ask_user_questions"})`;
      const { handoffIds, directIds } = await taskScopes(companyId, conversation, {
        ...options,
        readable,
        extraIssueCondition: hasPendingQuestion,
      });
      // The conversation already renders its own forms in the transcript.
      // Direct-task questions remain current obligations across chat resets.
      const taskIds = new Set([...handoffIds, ...directIds].filter(id => id !== conversationId));
      if (taskIds.size === 0) return [];

      return attentionService(db).taskQuestions(companyId, [...taskIds], options);
    },
    async listCreatedTasks(companyId: string, conversationId: string, options: {
      actor: AuthorizationActor; userId: string; cursor?: string; limit?: number; conversation?: AuthorizedConversation;
    }): Promise<ConversationTaskHandoffPage> {
      const readable = await issueReadSqlCondition(db, options.actor);
      const conversation = await source(companyId, conversationId, { ...options, readable });
      const limit = Math.max(1, Math.min(options.limit ?? 40, 100));
      let cursor: { at: string; id: string } | null = null;
      if (options.cursor) {
        try {
          const value = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
          if (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))
            || !handoffCursorIdSchema.safeParse(value.id).success) throw new Error();
          cursor = value;
        } catch { throw badRequest("Invalid chat handoff cursor"); }
      }
      const rows = await db.select({ issueId: issues.id, identifier: issues.identifier, title: issues.title,
        status: issues.status, createdAt: chatTaskHandoffs.createdAt, sourceRunId: issues.originRunId,
        createdAtCursor: sql<string>`${chatTaskHandoffs.createdAt}::text`,
        suggestionInteractionId: sql<string | null>`(select ${issueThreadInteractions.id} from ${issueThreadInteractions}
          where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${conversationId}
          and ${issueThreadInteractions.kind} = 'suggest_tasks' and ${issueThreadInteractions.status} = 'accepted'
          and ${issueThreadInteractions.result}->'createdTasks' @> jsonb_build_array(jsonb_build_object('issueId', ${issues.id}::text))
          order by ${issueThreadInteractions.resolvedAt} desc limit 1)`,
        // The latest completion of this task, and only once it was delivered.
        completionReportCommentId: sql<string | null>`(select case when ${chatCompletionDeliveries.status} = 'delivered'
          then ${chatCompletionDeliveries.responseCommentId} end from ${chatCompletionDeliveries}
          where ${chatCompletionDeliveries.companyId} = ${companyId} and ${chatCompletionDeliveries.taskId} = ${issues.id}
          order by ${chatCompletionDeliveries.statusVersion} desc limit 1)`,
      }).from(chatTaskHandoffs).innerJoin(issues, and(eq(issues.id, chatTaskHandoffs.taskId), eq(issues.companyId, companyId)))
        .where(and(eq(chatTaskHandoffs.companyId, companyId), eq(chatTaskHandoffs.conversationId, conversationId),
          eq(chatTaskHandoffs.agentId, conversation.conversationAgentId!),
          eq(chatTaskHandoffs.sessionGeneration, conversation.conversationSessionGeneration), readable,
          cursor ? sql`(${chatTaskHandoffs.createdAt}, ${issues.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined))
        .orderBy(desc(chatTaskHandoffs.createdAt), desc(issues.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(({ createdAtCursor: _cursor, ...row }) => ({ ...row, id: `chat_handoff:${row.issueId}`, status: row.status as ConversationTaskHandoff["status"], createdAt: row.createdAt.toISOString() })),
        nextCursor: rows.length > limit && last
          ? Buffer.from(JSON.stringify({ at: last.createdAtCursor, id: last.issueId })).toString("base64url") : null,
      };
    },
    async list(companyId: string, conversationId: string, options: {
      actor: AuthorizationActor;
      userId: string;
      conversation?: AuthorizedConversation;
    } & Pick<DecisionHistoryQuery, "cursor" | "limit">): Promise<DecisionHistoryPage> {
      const readable = await issueReadSqlCondition(db, options.actor);
      const conversation = await source(companyId, conversationId, { ...options, readable });
      const canHaveDirectHistory =
        Boolean(conversation.conversationBoundaryCommentId) || conversation.conversationSessionGeneration === 0;
      const [{ handoffIds, directIds }, [boundary]] = await Promise.all([
        taskScopes(companyId, conversation, { ...options, readable, includeDirect: canHaveDirectHistory }),
        conversation.conversationBoundaryCommentId
          ? db.select({ createdAt: issueComments.createdAt }).from(issueComments).where(and(
              eq(issueComments.id, conversation.conversationBoundaryCommentId), eq(issueComments.companyId, companyId),
              eq(issueComments.issueId, conversationId),
            ))
          : Promise.resolve([]),
      ]);
      // /new resets the standing chat's receipt timeline, but does not reset an
      // ordinary task. Missing reset provenance fails closed for direct history.
      const directSince = boundary?.createdAt
        ?? (conversation.conversationSessionGeneration === 0 ? conversation.createdAt : null);
      const effectiveDirectIds = directSince ? directIds : [];
      const emptyPage: DecisionHistoryPage = { items: [], nextCursor: null };
      if (handoffIds.length === 0 && effectiveDirectIds.length === 0) {
        return emptyPage;
      }
      // Only IDs cross this boundary; the history owner applies task privacy and
      // decision audience checks before selecting a title, answer or artifact.
      const history = decisionHistoryService(db);
      const [handoffs, direct] = await Promise.all([
        handoffIds.length > 0
          ? history.list(companyId, { ...options, issueIds: handoffIds, sort: "newest" })
          : Promise.resolve(emptyPage),
        effectiveDirectIds.length > 0
          ? history.list(companyId, { ...options, issueIds: effectiveDirectIds, since: directSince!.toISOString(), sort: "newest" })
          : Promise.resolve(emptyPage),
      ]);
      const page = pageDecisionHistory([...handoffs.items, ...direct.items], Math.max(1, Math.min(options.limit ?? 40, 100)), "newest");
      // Both sources use the same stable cursor ordering. If only one fills the
      // page, retain its overflow cursor instead of losing the next page.
      return { ...page, nextCursor: page.nextCursor ?? handoffs.nextCursor ?? direct.nextCursor };
    },
  };
}
