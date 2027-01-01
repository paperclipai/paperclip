import { and, asc, desc, eq, getTableName, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { loadTaskGroups, personRequestKindCondition, taskAskedPersonCondition, taskAsksPersonCondition } from "./task-groups.js";
import { approvals, chatCompletionDeliveries, chatTaskFollows, chatTaskHandoffs, decisions, heartbeatRuns, issueApprovals, issueComments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { isUuidLike, normalizeIssueIdentifier, type AttentionItem, type ConversationTaskHandoff, type ConversationTaskHandoffPage, type DecisionHistoryPage, type DecisionHistoryQuery } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { attentionService } from "./attention.js";
import { PENDING_INTERACTION_STATUSES } from "./attention-source-lanes.js";
import { decisionHistoryService } from "./decision-history.js";
import { badRequest, notFound } from "../errors.js";
import { z } from "zod";

const handoffCursorIdSchema = z.uuid();
const PENDING_QUESTION_FAST_PATH_LIMIT = 500;
const OUTER_ISSUE_ID = sql`${sql.identifier(getTableName(issues))}.${sql.identifier(issues.id.name)}`;
const _assertSinglePendingInteractionStatus: readonly ["pending"] = PENDING_INTERACTION_STATUSES;
void _assertSinglePendingInteractionStatus;

async function loadMessagesFromChat(db: Db, input: { companyId: string; conversationId: string; agentId: string; taskIds: string[] }) {
  const byTask = new Map<string, { commentId: string; runId: string }[]>();
  if (!input.taskIds.length) return byTask;
  const rows = await db.select({ taskId: issueComments.issueId, commentId: issueComments.id, runId: heartbeatRuns.id }).from(issueComments)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issueComments.createdByRunId))
    .where(and(eq(issueComments.companyId, input.companyId), inUuidArray(issueComments.issueId, input.taskIds),
      eq(issueComments.authorAgentId, input.agentId), isNull(issueComments.deletedAt),
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
      or(eq(heartbeatRuns.nativeIssueId, input.conversationId),
        sql`case when ${heartbeatRuns.nativeIssueId} is null then ${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.conversationId} else false end`)))
    .orderBy(asc(issueComments.createdAt), asc(issueComments.id));
  for (const { taskId, ...message } of rows) byTask.set(taskId, [...byTask.get(taskId) ?? [], message]);
  return byTask;
}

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
    conversationProjectId: issues.conversationProjectId,
    conversationSessionGeneration: issues.conversationSessionGeneration,
    conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
    createdAt: issues.createdAt,
  };
  type AuthorizedConversation = Pick<
    typeof issues.$inferSelect,
    "id" | "companyId" | "conversationAgentId" | "conversationUserId" | "conversationProjectId" | "conversationSessionGeneration" | "conversationBoundaryCommentId" | "createdAt"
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
  function hasResolvedInteractionCondition(companyId: string): SQL<boolean> {
    return sql<boolean>`exists (
      select 1 from ${issueThreadInteractions}
      where ${issueThreadInteractions.companyId} = ${companyId}
        and ${issueThreadInteractions.issueId} = ${OUTER_ISSUE_ID}
        and ${issueThreadInteractions.resolvedAt} is not null
        and ${issueThreadInteractions.status} <> 'pending'
    )`;
  }
  function hasResolvedDecisionCondition(companyId: string): SQL<boolean> {
    return sql<boolean>`exists (
      select 1 from ${decisions}
      where ${decisions.companyId} = ${companyId}
        and ${decisions.originIssueId} = ${OUTER_ISSUE_ID}
        and ${decisions.status} <> 'open'
    )`;
  }
  function hasResolvedApprovalCondition(companyId: string): SQL<boolean> {
    const issueApprovalsTable = sql.identifier(getTableName(issueApprovals));
    const approvalsTable = sql.identifier(getTableName(approvals));
    return sql<boolean>`exists (
      select 1 from ${issueApprovals}
      inner join ${approvals} on ${approvalsTable}.${sql.identifier(approvals.id.name)} = ${issueApprovalsTable}.${sql.identifier(issueApprovals.approvalId.name)}
      where ${issueApprovalsTable}.${sql.identifier(issueApprovals.companyId.name)} = ${companyId}
        and ${issueApprovalsTable}.${sql.identifier(issueApprovals.issueId.name)} = ${OUTER_ISSUE_ID}
        and ${approvalsTable}.${sql.identifier(approvals.companyId.name)} = ${companyId}
        and ${approvalsTable}.${sql.identifier(approvals.status.name)} <> 'pending'
    )`;
  }
  function hasResolvedReceiptCondition(companyId: string): SQL {
    return sql`(${hasResolvedInteractionCondition(companyId)} or ${hasResolvedDecisionCondition(companyId)} or ${hasResolvedApprovalCondition(companyId)})`;
  }
  async function taskScopes(companyId: string, conversation: AuthorizedConversation, options: {
    actor: AuthorizationActor;
    userId: string;
    extraIssueCondition?: SQL;
    includeDirect?: boolean;
    includeReceiptKindFlags?: boolean;
    readable?: SQL;
    verifyLiveConversation?: boolean;
  }) {
    const readable = options.readable ?? await issueReadSqlCondition(db, options.actor);
    const includeDirect = options.includeDirect ?? true;
    const selectFields = (isHandoff: boolean) => ({
      id: issues.id,
      isHandoff: (isHandoff ? sql<boolean>`true` : sql<boolean>`false`).as("is_handoff"),
      ...(options.includeReceiptKindFlags
        ? {
            hasInteraction: hasResolvedInteractionCondition(companyId).as("has_interaction"),
            hasDecision: hasResolvedDecisionCondition(companyId).as("has_decision"),
            hasApproval: hasResolvedApprovalCondition(companyId).as("has_approval"),
          }
        : {}),
    });
    const linkArm = (links: typeof chatTaskHandoffs | typeof chatTaskFollows, taskLink: typeof issues.id | typeof issues.parentId, extraCondition?: SQL) => {
      const base = db
        .select(selectFields(true))
        .from(links)
        .innerJoin(issues, and(eq(taskLink, links.taskId), eq(issues.companyId, companyId)));
      if (!options.verifyLiveConversation) {
        return base.where(and(
          eq(links.companyId, companyId),
          eq(links.conversationId, conversation.id),
          eq(links.agentId, conversation.conversationAgentId!),
          readable,
          extraCondition,
          options.extraIssueCondition,
        ));
      }
      const conversationIssue = alias(issues, "conversation_issue");
      return base
        .innerJoin(conversationIssue, and(
          eq(conversationIssue.id, links.conversationId),
          eq(conversationIssue.companyId, links.companyId),
        ))
        .where(and(
          eq(links.companyId, companyId),
          eq(links.conversationId, conversation.id),
          eq(links.agentId, conversationIssue.conversationAgentId),
          eq(conversationIssue.conversationUserId, options.userId),
          readable,
          extraCondition,
          options.extraIssueCondition,
        ));
    };
    const withoutOwnLink = sql`not exists (select 1 from chat_task_handoffs own_handoff where own_handoff.task_id = ${issues.id})`;
    const handoffQuery = linkArm(chatTaskHandoffs, issues.id)
      .unionAll(linkArm(chatTaskHandoffs, issues.parentId, withoutOwnLink))
      .unionAll(linkArm(chatTaskFollows, issues.id))
      .unionAll(linkArm(chatTaskFollows, issues.parentId, withoutOwnLink));

    // Combine handoff, handed-off subtask and direct branches into one UNION ALL query so each arm
    // drives from its own index (chat_task_handoffs_source_idx and
    // issues_company_assignee_status_idx / issues_company_human_creator_idx)
    // in a single database round-trip without OR-defeating index selection.
    const rows: Array<{
      id: string;
      isHandoff: boolean;
      hasInteraction?: boolean;
      hasDecision?: boolean;
      hasApproval?: boolean;
    }> = includeDirect
      ? await handoffQuery.unionAll(
          db
            .select(selectFields(false))
            .from(issues)
            .where(and(
              eq(issues.companyId, companyId),
              isNull(issues.conversationAgentId),
              eq(issues.createdByUserId, options.userId),
              eq(issues.assigneeAgentId, conversation.conversationAgentId!),
              readable,
              conversation.conversationProjectId ? eq(issues.projectId, conversation.conversationProjectId) : undefined,
              // An older or different chat handoff must not re-enter through the
              // direct-task branch and bypass its original session/audience scope.
              sql`not exists (select 1 from ${chatTaskHandoffs} where ${chatTaskHandoffs.taskId} = ${issues.id}
                and (${chatTaskHandoffs.origin} = 'created' or ${chatTaskHandoffs.conversationId} = ${conversation.id}))`,
              sql`not exists (select 1 from ${chatTaskFollows} where ${chatTaskFollows.taskId} = ${issues.id}
                and (${chatTaskFollows.origin} = 'created' or ${chatTaskFollows.conversationId} = ${conversation.id}))`,
              options.extraIssueCondition,
            )),
        )
      : await handoffQuery;

    const handoffRows: typeof rows = [];
    const directRows: typeof rows = [];
    for (const row of rows) {
      if (row.isHandoff) handoffRows.push(row);
      else directRows.push(row);
    }
    return {
      handoffIds: handoffRows.map((row) => row.id),
      directIds: directRows.map((row) => row.id),
      handoffRows,
      directRows,
    };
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
            personRequestKindCondition(),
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
        ? sql`exists (select 1 from ${issueThreadInteractions} where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${OUTER_ISSUE_ID} and ${issueThreadInteractions.status} = 'pending' and ${personRequestKindCondition()})`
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
      const linkFields = { taskId: chatTaskHandoffs.taskId, createdAt: chatTaskHandoffs.createdAt, sourceCommentId: chatTaskHandoffs.sourceCommentId, origin: chatTaskHandoffs.origin };
      const scopes = await taskScopes(companyId, conversation, { ...options, readable,
        extraIssueCondition: taskAskedPersonCondition(companyId, options.userId, conversation.createdAt) });
      const askedIds = [...new Set([...scopes.handoffIds, ...scopes.directIds])].filter(id => id !== conversationId);
      const chatLinks = db.select(linkFields).from(chatTaskHandoffs)
        .where(and(eq(chatTaskHandoffs.companyId, companyId), eq(chatTaskHandoffs.conversationId, conversationId),
          eq(chatTaskHandoffs.agentId, conversation.conversationAgentId!)))
        .unionAll(db.select({ taskId: chatTaskFollows.taskId, createdAt: chatTaskFollows.createdAt, sourceCommentId: chatTaskFollows.sourceCommentId,
          origin: chatTaskFollows.origin }).from(chatTaskFollows)
          .where(and(eq(chatTaskFollows.companyId, companyId), eq(chatTaskFollows.conversationId, conversationId),
            eq(chatTaskFollows.agentId, conversation.conversationAgentId!))));
      const links = (askedIds.length ? chatLinks.unionAll(db.select({
        taskId: issues.id,
        createdAt: sql<Date>`coalesce((select max(${issueThreadInteractions.createdAt}) from ${issueThreadInteractions}
          where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${OUTER_ISSUE_ID}
            and ${personRequestKindCondition()}), ${issues.createdAt})`.mapWith(issues.createdAt).as("created_at"),
        sourceCommentId: sql<string | null>`null::uuid`.as("source_comment_id"),
        origin: sql<"created" | "followed">`'asked'`.as("origin"),
      }).from(issues).where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, askedIds),
        sql`not exists (select 1 from ${chatTaskHandoffs} where ${chatTaskHandoffs.taskId} = ${issues.id} and ${chatTaskHandoffs.conversationId} = ${conversationId})`,
        sql`not exists (select 1 from ${chatTaskFollows} where ${chatTaskFollows.taskId} = ${issues.id} and ${chatTaskFollows.conversationId} = ${conversationId})`))) : chatLinks).as("links");
      const readRows = (condition: SQL | undefined, count: number) => db.select({ issueId: issues.id, identifier: issues.identifier, title: issues.title,
        status: issues.status, assigneeAgentId: issues.assigneeAgentId, createdAt: links.createdAt, updatedAt: issues.updatedAt, sourceCommentId: links.sourceCommentId, origin: links.origin, sourceRunId: issues.originRunId,
        createdAtCursor: sql<string>`${links.createdAt}::text`,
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
        reportCommentIds: sql<string[]>`(select coalesce(jsonb_agg(distinct ${chatCompletionDeliveries.responseCommentId}), '[]'::jsonb)
          from ${chatCompletionDeliveries} where ${chatCompletionDeliveries.companyId} = ${companyId}
          and ${chatCompletionDeliveries.taskId} = ${issues.id} and ${chatCompletionDeliveries.status} = 'delivered'
          and ${chatCompletionDeliveries.responseCommentId} is not null)`,
        checkInCommentIds: sql<string[]>`(select coalesce(jsonb_agg(distinct ${chatCompletionDeliveries.responseCommentId}), '[]'::jsonb)
          from ${chatCompletionDeliveries} where ${chatCompletionDeliveries.companyId} = ${companyId}
          and ${chatCompletionDeliveries.taskId} = ${issues.id} and ${chatCompletionDeliveries.status} = 'delivered'
          and ${chatCompletionDeliveries.outcome} = 'still_running' and ${chatCompletionDeliveries.responseCommentId} is not null)`,
        reportingRunId: sql<string | null>`(select ${chatCompletionDeliveries.targetRunId} from ${chatCompletionDeliveries}
          where ${chatCompletionDeliveries.companyId} = ${companyId} and ${chatCompletionDeliveries.taskId} = ${issues.id}
          and ${chatCompletionDeliveries.status} = 'queued'
          order by ${chatCompletionDeliveries.statusVersion} desc limit 1)`,
      }).from(links).innerJoin(issues, and(eq(issues.id, links.taskId), eq(issues.companyId, companyId)))
        .where(and(readable, condition))
        .orderBy(desc(links.createdAt), desc(issues.id)).limit(count);
      const rows = await readRows(cursor
        ? sql`(${links.createdAt}, ${issues.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined, limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      // A task that waits for an answer is on the first page, however long ago the chat started it.
      if (!cursor && rows.length > limit) {
        const listed = new Set(page.map(row => row.issueId));
        const asking = await readRows(taskAsksPersonCondition(companyId, options.userId), PENDING_QUESTION_FAST_PATH_LIMIT);
        page.push(...asking.filter(row => !listed.has(row.issueId)));
      }
      const taskIds = page.map(row => row.issueId);
      const [groups, sentMessages] = await Promise.all([
        loadTaskGroups(db, { companyId, taskIds, viewerUserId: options.userId, readable }),
        loadMessagesFromChat(db, { companyId, conversationId, agentId: conversation.conversationAgentId!, taskIds }),
      ]);
      return {
        items: page.map(({ createdAtCursor: _cursor, ...row }) => ({ ...row,
          group: groups.get(row.issueId)?.group, groupReason: groups.get(row.issueId)?.reason, sentMessages: sentMessages.get(row.issueId) ?? [], id: `chat_handoff:${row.issueId}`, status: row.status as ConversationTaskHandoff["status"], createdAt: row.createdAt.toISOString(), updatedAt: (row.updatedAt ?? row.createdAt).toISOString() })),
        nextCursor: rows.length > limit && last
          ? Buffer.from(JSON.stringify({ at: last.createdAtCursor, id: last.issueId })).toString("base64url") : null,
      };
    },
    async list(companyId: string, conversationId: string, options: {
      actor: AuthorizationActor;
      userId: string;
      conversation?: AuthorizedConversation;
      precomputedReadCondition?: SQL<boolean>;
    } & Pick<DecisionHistoryQuery, "cursor" | "limit">): Promise<DecisionHistoryPage> {
      const preauthorized = matchedConversation(companyId, conversationId, options.userId, options.conversation);
      const boundaryPromise = preauthorized?.conversationBoundaryCommentId
        ? loadBoundaryComment(companyId, conversationId, preauthorized.conversationBoundaryCommentId)
        : null;
      boundaryPromise?.catch(() => {});
      const readable = options.precomputedReadCondition ?? await issueReadSqlCondition(db, options.actor);
      const conversation = preauthorized ?? await source(companyId, conversationId, { ...options, readable });
      const canHaveDirectHistory =
        Boolean(conversation.conversationBoundaryCommentId) || conversation.conversationSessionGeneration === 0;
      const [{ handoffIds, directIds, handoffRows, directRows }, [boundary]] = await Promise.all([
        taskScopes(companyId, conversation, {
          ...options,
          readable,
          includeDirect: canHaveDirectHistory,
          includeReceiptKindFlags: true,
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
      if (handoffIds.length === 0 && effectiveDirectIds.length === 0) {
        return { items: [], nextCursor: null };
      }
      const effectiveRows = directSince ? [...handoffRows, ...directRows] : handoffRows;
      const includeSourceKinds = {
        interactions: effectiveRows.some((row) => row.hasInteraction !== false),
        decisions: effectiveRows.some((row) => row.hasDecision !== false),
        approvals: effectiveRows.some((row) => row.hasApproval !== false),
      };
      // Only IDs cross this boundary; the history owner applies task privacy and
      // decision audience checks before selecting a title, answer or artifact.
      const issueScopes = [
        ...(handoffIds.length > 0 ? [{ issueIds: handoffIds }] : []),
        ...(effectiveDirectIds.length > 0 ? [{ issueIds: effectiveDirectIds, since: directSince!.toISOString() }] : []),
      ];
      return decisionHistoryService(db).list(companyId, {
        ...options,
        issueScopes,
        includeSourceKinds,
        precomputedReadCondition: readable,
        sort: "newest",
      });
    },
  };
}
