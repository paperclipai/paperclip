import { and, desc, eq, getTableName, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { approvals, chatCompletionDeliveries, chatTaskHandoffs, decisions, issueApprovals, issueComments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { isUuidLike, normalizeIssueIdentifier, type AttentionItem, type ConversationTaskHandoff, type ConversationTaskHandoffPage, type DecisionHistoryPage, type DecisionHistoryQuery } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { attentionService } from "./attention.js";
import { PENDING_INTERACTION_STATUSES } from "./attention-source-lanes.js";
import { decisionHistoryService, pageDecisionHistory } from "./decision-history.js";
import { badRequest, notFound } from "../errors.js";
import { z } from "zod";

const handoffCursorIdSchema = z.uuid();
const PENDING_QUESTION_FAST_PATH_LIMIT = 500;
const OUTER_ISSUE_ID = sql`${sql.identifier(getTableName(issues))}.${sql.identifier(issues.id.name)}`;
const _assertSinglePendingInteractionStatus: readonly ["pending"] = PENDING_INTERACTION_STATUSES;
void _assertSinglePendingInteractionStatus;

/** Read the same canonical decisions as Needs You, without copying content into
 * comments or scheduling an agent turn. Stable source IDs are timeline identity.
 * Both the source chat's current audience and every task's current access are
 * checked on every read, including history pagination after a chat reset. */
export function conversationDecisionReceiptsService(db: Db) {
  const conversationAccessContextColumns = {
    id: issues.id,
    companyId: issues.companyId,
    identifier: issues.identifier,
    projectId: issues.projectId,
    parentId: issues.parentId,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    status: issues.status,
    originKind: issues.originKind,
    originId: issues.originId,
    responsibleUserId: issues.responsibleUserId,
    executionWorkspaceId: issues.executionWorkspaceId,
    conversationAgentId: issues.conversationAgentId,
    conversationUserId: issues.conversationUserId,
    conversationSessionGeneration: issues.conversationSessionGeneration,
    conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
    createdAt: issues.createdAt,
  };
  type AuthorizedConversation = Pick<
    typeof issues.$inferSelect,
    "id" | "companyId" | "conversationAgentId" | "conversationUserId" | "conversationSessionGeneration" | "conversationBoundaryCommentId" | "createdAt"
  >;
  function matchedConversation(
    companyId: string,
    conversationId: string,
    userId: string,
    conversation?: AuthorizedConversation,
  ): AuthorizedConversation | null {
    if (
      conversation &&
      conversation.id === conversationId &&
      conversation.companyId === companyId &&
      conversation.conversationAgentId &&
      conversation.conversationUserId === userId
    ) {
      return conversation;
    }
    return null;
  }
  async function loadBoundaryComment(companyId: string, conversationId: string, boundaryCommentId: string | null) {
    if (!boundaryCommentId) return [];
    return db.select({ createdAt: issueComments.createdAt }).from(issueComments).where(and(
      eq(issueComments.id, boundaryCommentId),
      eq(issueComments.companyId, companyId),
      eq(issueComments.issueId, conversationId),
    ));
  }
  async function source(
    companyId: string,
    conversationId: string,
    options: { actor: AuthorizationActor; userId: string; conversation?: AuthorizedConversation; readable?: SQL },
  ): Promise<AuthorizedConversation> {
    const preauthorized = matchedConversation(companyId, conversationId, options.userId, options.conversation);
    if (preauthorized) return preauthorized;
    const readable = options.readable ?? await issueReadSqlCondition(db, options.actor);
    const [conversation] = await db.select(conversationAccessContextColumns).from(issues).where(and(eq(issues.id, conversationId), eq(issues.companyId, companyId),
      isNotNull(issues.conversationAgentId), eq(issues.conversationUserId, options.userId), readable));
    if (!conversation) throw notFound("Conversation not found");
    return conversation;
  }
  function hasResolvedReceiptCondition(companyId: string): SQL {
    return sql`(
      exists (
        select 1 from ${issueThreadInteractions}
        where ${issueThreadInteractions.companyId} = ${companyId}
          and ${issueThreadInteractions.issueId} = ${OUTER_ISSUE_ID}
          and ${issueThreadInteractions.resolvedAt} is not null
          and ${issueThreadInteractions.status} <> 'pending'
      )
      or exists (
        select 1 from ${decisions}
        where ${decisions.companyId} = ${companyId}
          and ${decisions.originIssueId} = ${OUTER_ISSUE_ID}
          and ${decisions.status} <> 'open'
      )
      or exists (
        select 1 from ${issueApprovals}
        inner join ${approvals} on ${approvals.id} = ${issueApprovals.approvalId}
        where ${issueApprovals.companyId} = ${companyId}
          and ${issueApprovals.issueId} = ${OUTER_ISSUE_ID}
          and ${approvals.companyId} = ${companyId}
          and ${approvals.status} <> 'pending'
      )
    )`;
  }
  async function taskScopes(companyId: string, conversation: AuthorizedConversation, options: {
    actor: AuthorizationActor;
    userId: string;
    extraIssueCondition?: SQL;
    includeDirect?: boolean;
    readable?: SQL;
    verifyLiveConversation?: boolean;
  }) {
    const readable = options.readable ?? await issueReadSqlCondition(db, options.actor);
    const includeDirect = options.includeDirect ?? true;
    const handoffBase = db
      .select({ id: issues.id, isHandoff: sql<boolean>`true`.as("is_handoff") })
      .from(chatTaskHandoffs)
      .innerJoin(issues, and(eq(issues.id, chatTaskHandoffs.taskId), eq(issues.companyId, companyId)));

    const handoffQuery = options.verifyLiveConversation
      ? (() => {
          const conversationIssue = alias(issues, "conversation_issue");
          return handoffBase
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
            ));
        })()
      : handoffBase.where(and(
          eq(chatTaskHandoffs.companyId, companyId),
          eq(chatTaskHandoffs.conversationId, conversation.id),
          eq(chatTaskHandoffs.agentId, conversation.conversationAgentId!),
          eq(chatTaskHandoffs.sessionGeneration, conversation.conversationSessionGeneration),
          readable,
          options.extraIssueCondition,
        ));

    // Combine handoff and direct branches into one UNION ALL query so each arm
    // drives from its own index (chat_task_handoffs_source_idx and
    // issues_company_assignee_status_idx / issues_company_human_creator_idx)
    // in a single database round-trip without OR-defeating index selection.
    const rows = includeDirect
      ? await handoffQuery.unionAll(
          db
            .select({ id: issues.id, isHandoff: sql<boolean>`false`.as("is_handoff") })
            .from(issues)
            .where(and(
              eq(issues.companyId, companyId),
              isNull(issues.conversationAgentId),
              eq(issues.createdByUserId, options.userId),
              eq(issues.assigneeAgentId, conversation.conversationAgentId!),
              readable,
              // An older or different chat handoff must not re-enter through the
              // direct-task branch and bypass its original session/audience scope.
              sql`not exists (select 1 from ${chatTaskHandoffs} where ${chatTaskHandoffs.taskId} = ${issues.id})`,
              options.extraIssueCondition,
            )),
        )
      : await handoffQuery;

    const handoffIds: string[] = [];
    const directIds: string[] = [];
    for (const row of rows) {
      if (row.isHandoff) handoffIds.push(row.id);
      else directIds.push(row.id);
    }
    return { handoffIds, directIds };
  }
  return {
    /** Narrow conversation lookup for read-access + ownership checks without TOASTed description, displayStatus, or labels. */
    async getConversationAccessContext(raw: string) {
      const id = raw.trim();
      const identifier = normalizeIssueIdentifier(id);
      if (identifier) {
        return retryIdempotentDatabaseOperation(() =>
          db.select(conversationAccessContextColumns).from(issues).where(eq(issues.identifier, identifier)).limit(1)
            .then((rows) => rows[0] ?? null),
        );
      }
      if (!isUuidLike(id)) return null;
      return retryIdempotentDatabaseOperation(() =>
        db.select(conversationAccessContextColumns).from(issues).where(eq(issues.id, id)).limit(1)
          .then((rows) => rows[0] ?? null),
      );
    },
    async listPendingQuestions(companyId: string, conversationId: string, options: {
      actor: AuthorizationActor; userId: string; conversation?: AuthorizedConversation; precomputedReadCondition?: SQL<boolean>;
    }): Promise<AttentionItem[]> {
      const preauthorized = matchedConversation(companyId, conversationId, options.userId, options.conversation);
      // Drive from the partial index issue_thread_interactions_company_pending_created_idx
      // (company_id, created_at) WHERE status = 'pending' using a literal status predicate
      // so even generic plans select the index instead of scanning historical issues.
      // Cap the fast-path fetch so large company-wide backlogs stay bounded in memory
      // and parameter size, falling back to an in-SQL EXISTS check above the cap.
      const loadPendingQuestionIssueIds = async () =>
        db
          .select({ issueId: issueThreadInteractions.issueId })
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.companyId, companyId),
            sql`${issueThreadInteractions.status} = 'pending'`,
            eq(issueThreadInteractions.kind, "ask_user_questions"),
          ))
          .limit(PENDING_QUESTION_FAST_PATH_LIMIT + 1);

      let readable: SQL<boolean>;
      let conversation: AuthorizedConversation;
      let pendingRows: Array<{ issueId: string }>;

      if (preauthorized) {
        conversation = preauthorized;
        [readable, pendingRows] = await Promise.all([
          options.precomputedReadCondition ? Promise.resolve(options.precomputedReadCondition) : issueReadSqlCondition(db, options.actor),
          loadPendingQuestionIssueIds(),
        ]);
      } else {
        readable = options.precomputedReadCondition ?? await issueReadSqlCondition(db, options.actor);
        // Start pending-question ID lookup concurrently with conversation access
        // verification; await source() first so unauthorized or missing
        // conversations always fail closed with 404 before any rows are used.
        const sourcePromise = source(companyId, conversationId, { ...options, readable });
        const pendingRowsPromise = loadPendingQuestionIssueIds();
        pendingRowsPromise.catch(() => {});
        conversation = await sourcePromise;
        pendingRows = await pendingRowsPromise;
      }

      const overflowedFastPath = pendingRows.length > PENDING_QUESTION_FAST_PATH_LIMIT;
      // The conversation already renders its own forms in the transcript.
      // Direct-task questions remain current obligations across chat resets.
      const pendingQuestionIssueIds = overflowedFastPath
        ? []
        : [...new Set(pendingRows.map((row) => row.issueId).filter((id) => id !== conversationId))];
      if (!overflowedFastPath && pendingQuestionIssueIds.length === 0) return [];

      const extraIssueCondition = overflowedFastPath
        ? sql`exists (select 1 from ${issueThreadInteractions} where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${OUTER_ISSUE_ID} and ${issueThreadInteractions.status} = 'pending' and ${issueThreadInteractions.kind} = ${"ask_user_questions"})`
        : inUuidArray(issues.id, pendingQuestionIssueIds);

      const { handoffIds, directIds } = await taskScopes(companyId, conversation, {
        ...options,
        readable,
        extraIssueCondition,
        verifyLiveConversation: Boolean(preauthorized),
      });
      const taskIds = new Set([...handoffIds, ...directIds].filter((id) => id !== conversationId));
      if (taskIds.size === 0) return [];

      return attentionService(db).taskQuestions(companyId, [...taskIds], {
        actor: options.actor,
        userId: options.userId,
        precomputedReadCondition: readable,
      });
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
      const preauthorized = matchedConversation(companyId, conversationId, options.userId, options.conversation);
      const boundaryPromise = preauthorized?.conversationBoundaryCommentId
        ? loadBoundaryComment(companyId, conversationId, preauthorized.conversationBoundaryCommentId)
        : null;
      boundaryPromise?.catch(() => {});
      const readable = await issueReadSqlCondition(db, options.actor);
      const conversation = preauthorized ?? await source(companyId, conversationId, { ...options, readable });
      const canHaveDirectHistory =
        Boolean(conversation.conversationBoundaryCommentId) || conversation.conversationSessionGeneration === 0;
      const [{ handoffIds, directIds }, [boundary]] = await Promise.all([
        taskScopes(companyId, conversation, {
          ...options,
          readable,
          includeDirect: canHaveDirectHistory,
          extraIssueCondition: hasResolvedReceiptCondition(companyId),
          verifyLiveConversation: Boolean(preauthorized),
        }),
        boundaryPromise ?? loadBoundaryComment(companyId, conversationId, conversation.conversationBoundaryCommentId),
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
