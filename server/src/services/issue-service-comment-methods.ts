import type { Db } from "@paperclipai/db";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { instancePublicOrigin, mayContainInventedHostLink, relativizeInventedHostLinks } from "./agent-invented-host-links.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { insertIssueComment } from "./issue-comment-writes.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";
import { measureRunTransaction } from "./execution-transaction-timing.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { canActorReadIssuePrivacy } from "./authorization.js";
import { notifyChatPublicationWork } from "./chat-work-notifications.js";
import { existingChatCompletionReply, acknowledgeChatCompletionReply } from "./chat-completion-delivery.js";
import { mirrorSlackBoardComment } from "./slack-board-messages.js";
import { agentRunWritesRevoked } from "../agent-run-cancellation.js";
import { resumeSlackConversation } from "./slack-conversation-state.js";
import { emitChatStartedIfFirstOwnerTurn } from "./product-telemetry.js";
import { resolveActorSourceTrustForIssue } from "./source-trust.js";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { chatEndpoints, chatPublications, chatVoiceSessions, authUsers, assets, companies, heartbeatRuns, issueAttachments, issueComments, issues } from "@paperclipai/db";
import type { IssueComment, IssueCommentAuthorType, IssueCommentMetadata, IssueCommentPresentation, SchemaBlock } from "@paperclipai/shared";
import { issueCommentAuthorTypeSchema, issueCommentMetadataSchema, issueCommentPresentationSchema, isUuidLike } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { parseObject } from "../adapters/utils.js";
import { hasChatRunOwnedProviderInteraction } from "./chat-interaction-arbitration.js";
import { authorizeNativeChatReviewPresentation, retryNativeChatReviewPresentation } from "./native-runtime/native-chat-review-presentation.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON, isExternalChatPresentationContext } from "./heartbeat-run-summary.js";
import { redactIssueComment } from "./issue-comment-enrichment.js";
import type { enrichIssueCommentsWithDb } from "./issue-comment-enrichment.js";
import { conversationCommentLimit, recentReplyWindow, taskCommentLimit } from "./recent-comment-window.js";
import { logActivity } from "./activity-log.js";
import { projectSafeChatPublication } from "./chat-publication-projection.js";
import type { instanceSettingsService } from "./instance-settings.js";

export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type ChatPublicationBinding = {
  companyId: string;
  conversationId: string;
  endpointId: string;
};

type Ctx = {
  CANONICAL_UUID_PATTERN: any;
  DELETED_ISSUE_COMMENT_BODY: any;
  MAX_CHAT_PRESENTATION_ATTACHMENTS: any;
  MAX_ISSUE_COMMENT_PAGE_LIMIT: any;
  assertIssueCommentAuthorTypeAllowed: (...args: any[]) => any;
  db: Db;
  enrichIssueComments: (...args: any[]) => any;
  instanceSettings: ReturnType<typeof instanceSettingsService>;
  isExplicitExternalAgentComment: (...args: any[]) => any;
  listSelectedChatPresentationAttachments: (...args: any[]) => Promise<any>;
  lockIssueForCommentMutation: (...args: any[]) => Promise<any>;
  options: any;
  readStringFromRecord: (...args: any[]) => any;
  resolveChatOriginPublicationBindings: (...args: any[]) => Promise<any>;
  resolveCommentCreatedByRun: (...args: any[]) => Promise<any>;
  resolveCommentResponsibleUserId: (...args: any[]) => Promise<any>;
  withAgentCommentAuthorizationMetadata: (...args: any[]) => any;
} & Record<string, any>;

export function createIssueCommentServiceMethods(ctx: Ctx) {
  const { CANONICAL_UUID_PATTERN, DELETED_ISSUE_COMMENT_BODY, MAX_CHAT_PRESENTATION_ATTACHMENTS, MAX_ISSUE_COMMENT_PAGE_LIMIT, assertIssueCommentAuthorTypeAllowed, db, enrichIssueComments, instanceSettings, isExplicitExternalAgentComment, listSelectedChatPresentationAttachments, lockIssueForCommentMutation, options, readStringFromRecord, resolveChatOriginPublicationBindings, resolveCommentCreatedByRun, resolveCommentResponsibleUserId, withAgentCommentAuthorizationMetadata } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    listComments: async (
      issueId: string,
      opts?: {
        afterCommentId?: string | null;
        order?: "asc" | "desc";
        limit?: number | null;
        humanOnly?: boolean;
        companyId?: string;
      },
    ): Promise<Awaited<ReturnType<typeof enrichIssueCommentsWithDb>>> => {
      const order = opts?.order === "asc" ? "asc" : "desc";
      const afterCommentId = opts?.afterCommentId?.trim() || null;
      const limit =
        opts?.limit && opts.limit > 0
          ? Math.min(Math.floor(opts.limit), MAX_ISSUE_COMMENT_PAGE_LIMIT)
          : null;

      if (afterCommentId && !isUuidLike(afterCommentId)) return [];

      const conditions = [eq(issueComments.issueId, issueId)];
      if (opts?.companyId) conditions.push(eq(issueComments.companyId, opts.companyId));
      if (opts?.humanOnly) conditions.push(or(
        eq(issueComments.authorType, "user"),
        and(isNull(issueComments.authorType), isNotNull(issueComments.authorUserId)),
      )!);

      const selection = {
        comment: issueComments,
        authorUserExists: sql<boolean>`${authUsers.id} is not null`,
      };

      let rows: Array<{
        comment: typeof issueComments.$inferSelect;
        authorUserExists: boolean;
      }>;

      if (afterCommentId) {
        const anchorCte = db.$with("comment_anchor").as(
          db
            .select({
              anchorId: issueComments.id,
              anchorCreatedAt: issueComments.createdAt,
            })
            .from(issueComments)
            .where(
              and(
                eq(issueComments.id, afterCommentId),
                eq(issueComments.issueId, issueId),
                ...(opts?.companyId ? [eq(issueComments.companyId, opts.companyId)] : []),
              ),
            ),
        );
        const joinCondition = order === "asc"
          ? or(
              gt(issueComments.createdAt, anchorCte.anchorCreatedAt),
              and(
                eq(issueComments.createdAt, anchorCte.anchorCreatedAt),
                gt(issueComments.id, anchorCte.anchorId),
              ),
            )!
          : or(
              lt(issueComments.createdAt, anchorCte.anchorCreatedAt),
              and(
                eq(issueComments.createdAt, anchorCte.anchorCreatedAt),
                lt(issueComments.id, anchorCte.anchorId),
              ),
            )!;
        const query = db
          .with(anchorCte)
          .select(selection)
          .from(issueComments)
          .innerJoin(anchorCte, joinCondition)
          .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
          .where(and(...conditions))
          .orderBy(
            order === "asc"
              ? asc(issueComments.createdAt)
              : desc(issueComments.createdAt),
            order === "asc" ? asc(issueComments.id) : desc(issueComments.id),
          );
        rows = limit ? await query.limit(limit) : await query;
      } else {
        const query = db
          .select(selection)
          .from(issueComments)
          .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
          .where(and(...conditions))
          .orderBy(
            order === "asc"
              ? asc(issueComments.createdAt)
              : desc(issueComments.createdAt),
            order === "asc" ? asc(issueComments.id) : desc(issueComments.id),
          );
        rows = limit ? await query.limit(limit) : await query;
      }

      if (rows.length === 0) return [];
      const knownGenuineUserIds = new Set<string>();
      const comments = rows.map((row) => {
        if (row.authorUserExists && row.comment.authorUserId) {
          knownGenuineUserIds.add(row.comment.authorUserId);
        }
        return row.comment;
      });
      return enrichIssueComments(comments, { knownGenuineUserIds });
    },

    /**
     * Fetch the bounded recent-comment window for `/recent-comments` and
     * `/chat-bootstrap`, running comment enrichment and redaction once on the
     * deduplicated set instead of repeating them for each slice.
     */
    listRecentCommentWindow: async (issue: {
      id: string;
      companyId: string;
      description?: string | null;
      conversationAgentId?: string | null;
    }) => {
      const baseCondition = and(
        eq(issueComments.issueId, issue.id),
        eq(issueComments.companyId, issue.companyId),
      );
      if (issue.conversationAgentId) {
        const recent = await db
          .select()
          .from(issueComments)
          .where(baseCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(conversationCommentLimit);
        const comments = await enrichIssueComments(recentReplyWindow(recent, true));
        return {
          conversation: true as const,
          comments,
          latestCommentId: comments[0]?.id ?? null,
          oldestCommentId: comments.at(-1)?.id ?? null,
          hasMore: recent.length > comments.length,
        };
      }

      const humanCondition = and(
        baseCondition,
        or(
          eq(issueComments.authorType, "user"),
          and(isNull(issueComments.authorType), isNotNull(issueComments.authorUserId)),
        )!,
      );
      const [recent, human, firstInstruction] = await Promise.all([
        db
          .select()
          .from(issueComments)
          .where(baseCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(taskCommentLimit),
        db
          .select()
          .from(issueComments)
          .where(humanCondition)
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(1),
        issue.description?.trim()
          ? Promise.resolve([] as Array<typeof issueComments.$inferSelect>)
          : db
              .select()
              .from(issueComments)
              .where(humanCondition)
              .orderBy(asc(issueComments.createdAt), asc(issueComments.id))
              .limit(1),
      ]);
      const dedupedRaw = [
        ...new Map(
          [...firstInstruction, ...human, ...recentReplyWindow(recent, false)].map((comment) => [comment.id, comment]),
        ).values(),
      ];
      const comments = await enrichIssueComments(dedupedRaw);
      const included = new Set(comments.map((comment: any) => comment.id));
      return {
        conversation: false as const,
        comments,
        latestCommentId: recent[0]?.id ?? null,
        hasMore: recent.some((comment) => !included.has(comment.id)),
      };
    },

    getCommentCursor: async (issueId: string) => {
      const [latest, countRow] = await Promise.all([
        db
          .select({
            latestCommentId: issueComments.id,
            latestCommentAt: issueComments.createdAt,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db
          .select({
            totalComments: sql<number>`count(*)::int`,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId))
          .then((rows) => rows[0] ?? null),
      ]);

      return {
        totalComments: Number(countRow?.totalComments ?? 0),
        latestCommentId: latest?.latestCommentId ?? null,
        latestCommentAt: latest?.latestCommentAt ?? null,
      };
    },

    getComment: async (commentId: string) => {
      if (!CANONICAL_UUID_PATTERN.test(commentId)) return null;
      const comment = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.id, commentId))
        .then((rows) => rows[0] ?? null);
      if (!comment) return null;
      const [enriched] = await enrichIssueComments([comment]);
      return enriched ?? null;
    },

    removeComment: async (commentId: string, actorAgentId?: string | null) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        if (!(await lockIssueForCommentMutation(tx, commentId))) return null;
        const [source] = await tx.select({ companyId: issueComments.companyId, issueId: issueComments.issueId })
          .from(issueComments).where(eq(issueComments.id, commentId));
        if (!source) return null;
        await assertAgentInteraction(tx as unknown as Db, { ...source, actorAgentId, operation: "comment", lock: true });
        await notifyExternalConversationSettlement(tx, source);
        const [comment] = await tx
          .delete(issueComments)
          .where(eq(issueComments.id, commentId))
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: new Date() })
          .where(eq(issues.id, comment.issueId));

        return redactIssueComment(comment, currentUserRedactionOptions.enabled);
      });
    },

    tombstoneComment: async (
      commentId: string,
      actor: {
        actorType: "agent" | "user";
        agentId?: string | null;
        userId?: string | null;
        runId?: string | null;
      },
      options?: {
        afterTombstone?: (comment: IssueComment, tx: any) => Promise<void>;
      },
    ) => {
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };

      return db.transaction(async (tx) => {
        if (!(await lockIssueForCommentMutation(tx, commentId))) return null;
        const [source] = await tx.select({ companyId: issueComments.companyId, issueId: issueComments.issueId })
          .from(issueComments).where(and(eq(issueComments.id, commentId), isNull(issueComments.deletedAt)))
          .for("update");
        if (!source) return null;
        await assertAgentInteraction(tx as unknown as Db, {
          ...source, actorAgentId: actor.actorType === "agent" ? actor.agentId : null, operation: "comment", lock: true,
        });
        await notifyExternalConversationSettlement(tx, source);
        await notifyChatInboundWakeNotices(tx, source);
        const now = new Date();
        const [comment] = await tx
          .update(issueComments)
          .set({
            body: DELETED_ISSUE_COMMENT_BODY,
            presentation: null,
            metadata: null,
            kvLabels: {},
            schemaBlocks: [],
            deletedAt: now,
            deletedByType: actor.actorType,
            deletedByAgentId:
              actor.actorType === "agent" ? (actor.agentId ?? null) : null,
            deletedByUserId:
              actor.actorType === "user" ? (actor.userId ?? null) : null,
            deletedByRunId: actor.runId ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueComments.id, commentId),
              isNull(issueComments.deletedAt),
            ),
          )
          .returning();

        if (!comment) return null;

        await tx
          .update(issues)
          .set({ updatedAt: now })
          .where(eq(issues.id, comment.issueId));

        const redacted = redactIssueComment(
          comment,
          currentUserRedactionOptions.enabled,
        );
        await options?.afterTombstone?.(redacted, tx);

        return redacted;
      });
    },

    addComment: async function addComment(
      issueId: string,
      body: string,
      actor: {
        agentId?: string;
        userId?: string;
        runId?: string | null;
        onBehalfOfUserId?: string | null;
      },
      options?: {
        authorType?: IssueCommentAuthorType | null;
        presentation?: IssueCommentPresentation | null;
        metadata?: IssueCommentMetadata | null;
        attachmentIds?: string[];
        kvLabels?: Record<string, string>;
        schemaBlocks?: SchemaBlock[];
        authorizationReason?: string | null;
        /** Server-only final assistant response, never a tool/progress comment. */
        completionReply?: boolean;
        sourceTrust?: typeof issueComments.$inferInsert.sourceTrust;
        createdAt?: Date | string | null;
        clientRequestId?: string;
        proactiveChatMessage?: { sourceTaskId: string; userId: string };
        /** Server-only: authenticated Paperclip messages also belong in the Slack thread. */
        mirrorToSlack?: boolean;
        /** Optional check invoked inside the comment transaction right after locking the issue row FOR UPDATE. */
        beforeLockedWrite?: (tx: Db) => Promise<void>;
      },
      dbOrTx: any = db,
    ): Promise<IssueComment> {
      const pluginOrigin = currentPluginInteractionOrigin();
      if (pluginOrigin) {
        actor = { ...actor, agentId: pluginOrigin.agentId, runId: pluginOrigin.runId ?? undefined, userId: undefined };
      }
      const lockPeerChatPrivacyTree = async (txOrDb: any) => {
        if (!actor.agentId) return;
        const [target] = await txOrDb
          .select({ companyId: issues.companyId, conversationAgentId: issues.conversationAgentId })
          .from(issues)
          .where(eq(issues.id, issueId));
        if (target?.conversationAgentId && target.conversationAgentId !== actor.agentId) {
          await txOrDb.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${target.companyId}`}, 0))`);
        }
      };
      if (dbOrTx === db) {
        const append = () =>
          measureRunTransaction(db, "response", async (tx) => {
            // Acquire the company privacy-tree lock before locking any issue row
            // so peer-chat source privacy checks stay in the same lock order as
            // issue/project privacy mutations and sendAgentChatMessage.
            await lockPeerChatPrivacyTree(tx);
            // Serialize run-authored comments on the issue so a provider retry
            // cannot publish the same visible result twice. This needs no schema
            // change: the issue row is the transaction fence, and the recursive
            // call below performs the lookup and insert while holding it.
            await measureRunPhase("response.row_lock", () => tx
              .select({ id: issues.id })
              .from(issues)
              .where(eq(issues.id, issueId))
              .for("update"));
            return addComment(issueId, body, actor, options, tx);
          });
        return options?.authorizationReason ===
          CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
          ? retryNativeChatReviewPresentation(append)
          : actor.agentId && actor.runId && !actor.userId
            ? retryTransientLockContention(append)
            : append();
      }
      // For caller-owned transactions that have not locked the issue row yet,
      // acquire the privacy-tree lock before issueQuery.for("update") so all
      // peer-chat writes preserve the global lock order.
      await lockPeerChatPrivacyTree(dbOrTx);
      // The query below locks human comments on caller-owned transactions too,
      // sharing the fence with both question creation and Slack settlement.
      const issueQuery = dbOrTx
        .select({
          companyId: issues.companyId,
          projectId: issues.projectId,
          executionPolicy: issues.executionPolicy,
          conversationAgentId: issues.conversationAgentId,
        })
        .from(issues)
        .where(eq(issues.id, issueId));
      // Caller-owned transactions (including chat, review, and locked low-trust comments) must
      // serialize against concurrent mutations before inserting the comment.
      const issue = await (
        actor.userId || options?.beforeLockedWrite || (actor.runId && dbOrTx !== db)
          ? issueQuery.for("update")
          : issueQuery
      )
        .then((rows: Array<{
          companyId: string;
          projectId: string | null;
          executionPolicy: unknown;
          conversationAgentId: string | null;
        }>) => rows[0] ?? null);

      if (!issue) throw notFound("Issue not found");
      if (options?.beforeLockedWrite) {
        await options.beforeLockedWrite(dbOrTx as unknown as Db);
      }

      await assertAgentInteraction(dbOrTx, {
        companyId: issue.companyId, actorAgentId: actor.agentId, operation: "comment",
        issueId, texts: [body], lock: true,
      });
      const currentUserRedactionOptions = {
        // Keep every read on the caller's transaction connection. Re-entering
        // the outer pool here can deadlock when concurrent transactions fill
        // the pool while waiting on the same issue or delivery row.
        enabled: (await instanceSettings.getGeneral({ db: dbOrTx }))
          .censorUsernameInLogs,
      };
      // An agent's link on a made-up host (https://paperclip.local/...) does
      // not open; its board or API route does. The run-presentation check above
      // still compares the text the agent wrote.
      const linkedBody = actor.agentId && mayContainInventedHostLink(body)
        ? relativizeInventedHostLinks(body, {
          companyPrefix: await dbOrTx.select({ issuePrefix: companies.issuePrefix }).from(companies)
            .where(eq(companies.id, issue.companyId)).then((rows: Array<{ issuePrefix: string }>) => rows[0]?.issuePrefix ?? null),
          ownOrigin: instancePublicOrigin(),
        })
        : body;
      const redactedBody = redactCurrentUserText(linkedBody, currentUserRedactionOptions);
      if (actor.userId && options?.clientRequestId) {
        const [existing] = await dbOrTx.select().from(issueComments).where(and(eq(issueComments.issueId, issueId),
          eq(issueComments.authorUserId, actor.userId), eq(issueComments.clientRequestId, options.clientRequestId)));
        if (existing) {
          if (existing.body !== redactedBody) throw conflict("Message request ID was already used for different content");
          return existing;
        }
      }
      if (options?.metadata?.chatMessage && !options.proactiveChatMessage) {
        throw forbidden("Chat message provenance is server-owned");
      }
      const peerChatMessage = Boolean(issue.conversationAgentId && actor.agentId && issue.conversationAgentId !== actor.agentId);
      if (issue.conversationAgentId && actor.agentId && !actor.runId) {
        throw forbidden("Agent chat messages require an authenticated run");
      }
      if (issue.conversationAgentId && actor.runId) {
        const [run] = await dbOrTx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, actor.runId));
        const [current] = await dbOrTx.select().from(issues).where(eq(issues.id, issueId));
        if (agentRunWritesRevoked(run)) {
          throw conflict(peerChatMessage
            ? "This run was cancelled; it cannot post in another agent's chat"
            : "This conversation turn was cancelled; it cannot post a reply");
        }
        const runTaskId = run?.nativeIssueId ?? run?.issueId ?? run?.contextSnapshot?.issueId ?? run?.contextSnapshot?.taskId;
        if (peerChatMessage) {
          if (options?.proactiveChatMessage) throw forbidden("Invalid background chat message authority");
          if (run?.status !== "running" || run.agentId !== actor.agentId || run.companyId !== issue.companyId) {
            throw forbidden("An agent can post in another agent's chat only from its own running run");
          }
          if (!run.responsibleUserId || run.responsibleUserId !== current.conversationUserId
            || (actor.onBehalfOfUserId !== undefined && actor.onBehalfOfUserId !== current.conversationUserId)) {
            throw forbidden("An agent can post in another agent's chat only while it acts for the person who owns that chat");
          }
          await dbOrTx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${issue.companyId}`}, 0))`);
          const [source] = typeof runTaskId === "string" && isUuidLike(runTaskId)
            ? await dbOrTx.select().from(issues).where(and(eq(issues.id, runTaskId), eq(issues.companyId, issue.companyId)))
            : [];
          if (!source) throw forbidden("An agent can post in another agent's chat only from a task-bound run");
          if (!(await canActorReadIssuePrivacy(dbOrTx, { type: "none" }, source))) {
            throw forbidden("Restricted task content cannot be sent to a company-visible chat");
          }
        } else if (options?.proactiveChatMessage) {
          if (run?.status !== "running" || run.agentId !== actor.agentId || run.companyId !== issue.companyId
            || runTaskId !== options.proactiveChatMessage.sourceTaskId || runTaskId === issueId
            || current.conversationUserId !== options.proactiveChatMessage.userId
            || run.responsibleUserId !== current.conversationUserId) {
            throw forbidden("Invalid background chat message authority");
          }
        } else if (runTaskId !== issueId || run?.contextSnapshot?.conversationSessionGeneration !== current.conversationSessionGeneration) {
          throw conflict("Conversation session changed; this reply belongs to an earlier session");
        }
      }
      if (options?.completionReply && actor.agentId && actor.runId) {
        const delivered = await existingChatCompletionReply(dbOrTx, actor.runId, issueId);
        if (delivered) return redactIssueComment(delivered, currentUserRedactionOptions.enabled);
      }
      const authorType = issueCommentAuthorTypeSchema.parse(
        options?.authorType ??
          (actor.agentId ? "agent" : actor.userId ? "user" : "system"),
      );
      assertIssueCommentAuthorTypeAllowed(actor, authorType);
      const presentation = issueCommentPresentationSchema
        .nullable()
        .parse(options?.presentation ?? null);
      const createdAt = options?.createdAt ? new Date(options.createdAt) : null;
      const validCreatedAt =
        createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null;
      // Use one statement timestamp for both columns when the caller did not
      // supply a valid historical timestamp. This keeps the comment's
      // recency fields equal even when the surrounding transaction started
      // earlier, while preserving imported timestamps and the normal default
      // updatedAt behavior for those historical rows.
      const currentInsertTimestamp = validCreatedAt
        ? null
        : sql`statement_timestamp()`;
      // Invalid/stale run ids must not 500 the insert — null out unknowns.
      const createdByRun = await resolveCommentCreatedByRun(
        dbOrTx,
        issue.companyId,
        actor.runId,
      );
      const createdByRunId = createdByRun?.id ?? null;
      if (
        createdByRunId &&
        options?.authorizationReason === CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
      ) {
        const [presentationRun] = await dbOrTx
          .select({ resultJson: heartbeatRuns.resultJson })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, createdByRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
            ),
          )
          .limit(1);
        if (
          presentationRun?.resultJson?.finalizationReasonCode ===
            "governed_response_waiting" &&
          (parseObject(presentationRun.resultJson.nativeResult).summary !== body ||
            !(await authorizeNativeChatReviewPresentation(
              dbOrTx,
              {
                companyId: issue.companyId,
                issueId,
                runId: createdByRunId,
                resultJson: presentationRun.resultJson,
              },
              "nonblocking",
            )))
        ) {
          throw conflict(
            "This chat response is no longer authorized for external presentation",
            { code: "chat_review_response_presentation_denied" },
          );
        }
      }
      if (actor.runId && !createdByRunId) {
        logger.warn(
          { issueId, companyId: issue.companyId, runId: actor.runId },
          "dropping invalid createdByRunId for issue comment insert",
        );
      }
      const attachmentIds = [...new Set(options?.attachmentIds ?? [])];
      if (actor.agentId && attachmentIds.length > 0) {
        if (!createdByRunId) {
          throw unprocessable(
            "Agent comment attachments require the current registered run",
          );
        }
        // Routes commonly supply an existing transaction for attachment
        // comments, so the outer addComment wrapper is not always responsible
        // for serialization. Lock both stable parents here before selecting or
        // binding files. Concurrent helper calls for the same run then observe
        // one another's committed selection count instead of both admitting a
        // twenty-first attachment.
        const [lockedIssue] = await dbOrTx
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.id, issueId),
              eq(issues.companyId, issue.companyId),
            ),
          )
          .for("update");
        if (!lockedIssue) throw notFound("Issue not found");
        const [lockedRun] = await dbOrTx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, createdByRunId),
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, actor.agentId),
            ),
          )
          .for("update");
        if (!lockedRun) {
          throw unprocessable(
            "Agent comment attachments require the current registered run",
          );
        }
      }
      const onBehalfOfUserId = actor.agentId
        ? await resolveCommentResponsibleUserId(
            dbOrTx,
            issue.companyId,
            createdByRunId,
            actor.onBehalfOfUserId,
          )
        : null;
      const metadata = issueCommentMetadataSchema
        .nullable()
        .parse(
          actor.agentId
            ? withAgentCommentAuthorizationMetadata(
                options?.metadata ?? null,
                options?.authorizationReason,
              )
            : (options?.metadata ?? null),
        );
      let comment: typeof issueComments.$inferSelect | null = null;
      if (createdByRunId && !options?.proactiveChatMessage && !(actor.userId && options?.clientRequestId)) {
        const existing = await dbOrTx
          .select()
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, issue.companyId),
              eq(issueComments.issueId, issueId),
              eq(issueComments.createdByRunId, createdByRunId),
              eq(issueComments.authorType, authorType),
              actor.agentId
                ? eq(issueComments.authorAgentId, actor.agentId)
                : isNull(issueComments.authorAgentId),
              eq(issueComments.body, redactedBody),
              isNull(issueComments.deletedAt),
            ),
          )
          .orderBy(issueComments.createdAt, issueComments.id)
          .limit(1)
          .then(
            (rows: Array<typeof issueComments.$inferSelect>) => rows[0] ?? null,
          );
        if (existing) {
          // Heartbeat's presentation resolver can intentionally select the
          // exact same prose that the agent already wrote while handling an
          // external-chat continuation. The first write is kept internal so
          // lifecycle/tool chatter cannot escape; the later, narrowly
          // authorized presentation must upgrade that one durable comment
          // instead of returning early and letting the generic completion
          // milestone win the provider reply slot.
          const shouldUpgradeExternalAuthorization =
            authorType === "agent" &&
            metadata?.authorizationReason ===
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON &&
            existing.metadata?.authorizationReason !==
              CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON;
          const shouldBindAttachments =
            (options?.attachmentIds?.length ?? 0) > 0;
          const shouldUpgradeAttachmentAuthorization =
            shouldBindAttachments &&
            isExplicitExternalAgentComment(metadata) &&
            !isExplicitExternalAgentComment(existing.metadata);
          if (
            !shouldUpgradeExternalAuthorization &&
            !shouldUpgradeAttachmentAuthorization &&
            !shouldBindAttachments
          ) {
            if (options?.completionReply && actor.agentId && createdByRunId) await acknowledgeChatCompletionReply(dbOrTx, createdByRunId, existing.id);
            return redactIssueComment(
              existing,
              currentUserRedactionOptions.enabled,
            );
          }
          comment =
            shouldUpgradeExternalAuthorization ||
            shouldUpgradeAttachmentAuthorization
              ? await dbOrTx
                  .update(issueComments)
                  .set({
                    // Preserve any structured provenance the provisional comment
                    // carried; the presentation pass only elevates its narrowly
                    // resolved external-publication authorization.
                    metadata: {
                      ...(existing.metadata ?? {}),
                      ...(metadata ?? {}),
                    },
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(issueComments.id, existing.id),
                      eq(issueComments.companyId, issue.companyId),
                    ),
                  )
                  .returning()
                  .then(
                    (rows: Array<typeof issueComments.$inferSelect>) =>
                      rows[0] ?? null,
                  )
              : existing;
        }
      }
      const insertedNewComment = !comment;
      if (!comment) {
        const resolvedSourceTrust =
          options?.sourceTrust !== undefined
            ? options.sourceTrust
            : actor.agentId
              ? await resolveActorSourceTrustForIssue({
                  db: dbOrTx,
                  issue: {
                    id: issueId,
                    companyId: issue.companyId,
                    projectId: issue.projectId,
                    executionPolicy: issue.executionPolicy,
                  },
                  actor: {
                    actorType: "agent",
                    actorId: actor.agentId,
                    agentId: actor.agentId,
                    runId: createdByRunId,
                  },
                })
              : null;
        [comment] = await measureRunPhase("response.write", () => insertIssueComment(dbOrTx, {
          companyId: issue.companyId,
          issueId,
          authorAgentId: actor.agentId ?? null,
          authorUserId: actor.userId ?? null,
          onBehalfOfUserId,
          authorType,
          createdByRunId,
          body: redactedBody,
          clientRequestId: options?.clientRequestId ?? null,
          presentation,
          metadata,
          ...(options?.kvLabels !== undefined ? { kvLabels: options.kvLabels } : {}),
          ...(options?.schemaBlocks !== undefined ? { schemaBlocks: options.schemaBlocks } : {}),
          sourceTrust: resolvedSourceTrust ?? null,
          createdAt: validCreatedAt ?? currentInsertTimestamp!,
          ...(currentInsertTimestamp
            ? { updatedAt: currentInsertTimestamp }
            : {}),
        }));
      }
      if (!comment) throw new Error("Failed to create issue comment");
      if (insertedNewComment && authorType === "user" && issue.conversationAgentId) {
        await emitChatStartedIfFirstOwnerTurn(dbOrTx, { issueId, actor, commentIds: [comment.id] });
      }
      if (options?.completionReply && actor.agentId && createdByRunId) await acknowledgeChatCompletionReply(dbOrTx, createdByRunId, comment.id);

      const boundAttachments: Array<{
        id: string;
        commentId: string;
        originalFilename: string | null;
      }> = [];
      if (attachmentIds.length > 0) {
        const attachmentRows = await dbOrTx
          .select({
            id: issueAttachments.id,
            issueCommentId: issueAttachments.issueCommentId,
            originatingRunId: issueAttachments.originatingRunId,
            createdByAgentId: assets.createdByAgentId,
            originalFilename: assets.originalFilename,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(
            and(
              eq(issueAttachments.companyId, issue.companyId),
              eq(issueAttachments.issueId, issueId),
              inArray(issueAttachments.id, attachmentIds),
            ),
          )
          .for("update");
        type CommentAttachmentRow = {
          id: string;
          issueCommentId: string | null;
          originatingRunId: string | null;
          createdByAgentId: string | null;
          originalFilename: string | null;
        };
        const attachmentById = new Map<string, CommentAttachmentRow>(
          attachmentRows.map(
            (
              attachment: CommentAttachmentRow,
            ): [string, CommentAttachmentRow] => [attachment.id, attachment],
          ),
        );
        if (attachmentById.size !== attachmentIds.length) {
          throw unprocessable(
            "Comment attachments must belong to the same task and company",
          );
        }
        if (
          attachmentRows.some(
            (attachment: { issueCommentId: string | null }) =>
              attachment.issueCommentId !== null &&
              attachment.issueCommentId !== comment.id,
          )
        ) {
          throw conflict(
            "Comment attachments are already bound to another comment",
            {
              code: "issue_comment_attachments_already_bound",
              companyId: issue.companyId,
              issueId,
              attachmentIds: attachmentRows
                .filter(
                  (attachment: CommentAttachmentRow) =>
                    attachment.issueCommentId !== null &&
                    attachment.issueCommentId !== comment.id,
                )
                .map((attachment: CommentAttachmentRow) => attachment.id),
            },
          );
        }
        if (actor.agentId && createdByRunId) {
          if (
            attachmentRows.some(
              (attachment: CommentAttachmentRow) =>
                attachment.createdByAgentId !== actor.agentId ||
                attachment.originatingRunId !== createdByRunId,
            )
          ) {
            throw unprocessable(
              "Agent comment attachments must originate from the same agent and current run",
              { code: "issue_attachment_run_origin_mismatch" },
            );
          }
          const chatBindings = await resolveChatOriginPublicationBindings(
            dbOrTx,
            issue.companyId,
            issueId,
            createdByRunId,
          );
          if (chatBindings.length > 0) {
            const alreadySelected =
              await listSelectedChatPresentationAttachments(dbOrTx, {
                companyId: issue.companyId,
                issueId,
                agentId: actor.agentId,
                runId: createdByRunId,
              });
            const selectedIds = new Set(
              alreadySelected.map((attachment: any) => attachment.id),
            );
            for (const attachmentId of attachmentIds) {
              selectedIds.add(attachmentId);
            }
            if (selectedIds.size > MAX_CHAT_PRESENTATION_ATTACHMENTS) {
              throw unprocessable(
                `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
                {
                  code: "chat_attachment_selection_limit_exceeded",
                  limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
                  selectedCount: selectedIds.size,
                },
              );
            }
          }
        }
        const unboundAttachmentIds = attachmentRows.flatMap(
          (attachment: CommentAttachmentRow) =>
            attachment.issueCommentId === null ? [attachment.id] : [],
        );
        const attached = unboundAttachmentIds.length
          ? await dbOrTx
              .update(issueAttachments)
              .set({ issueCommentId: comment.id, updatedAt: new Date() })
              .where(
                and(
                  eq(issueAttachments.companyId, issue.companyId),
                  eq(issueAttachments.issueId, issueId),
                  inArray(issueAttachments.id, unboundAttachmentIds),
                  isNull(issueAttachments.issueCommentId),
                ),
              )
              .returning({ id: issueAttachments.id })
          : [];
        if (attached.length !== unboundAttachmentIds.length) {
          throw conflict(
            "Comment attachments changed before they could be bound",
          );
        }
        for (const attachmentId of attachmentIds) {
          const attachment = attachmentById.get(attachmentId)!;
          boundAttachments.push({
            id: attachment.id,
            commentId: comment.id,
            originalFilename: attachment.originalFilename,
          });
        }
      }

      // A chat-origin run binds only the files it explicitly selects to an
      // ordinary agent comment while it is still running. That comment stays
      // internal until heartbeat chooses the final provider presentation. At
      // that point, carry those already-authorized same-agent/same-run files
      // forward without inferring any unbound artifact from the run.
      if (
        authorType === "agent" &&
        actor.agentId &&
        createdByRunId &&
        metadata?.authorizationReason ===
          CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
      ) {
        const priorRows = await listSelectedChatPresentationAttachments(
          dbOrTx,
          {
            companyId: issue.companyId,
            issueId,
            agentId: actor.agentId,
            runId: createdByRunId,
          },
        );
        const selectedIds = new Set(
          boundAttachments.map((attachment) => attachment.id),
        );
        for (const attachment of priorRows) {
          if (
            selectedIds.has(attachment.id) ||
            !isExplicitExternalAgentComment(attachment.commentMetadata)
          ) {
            continue;
          }
          selectedIds.add(attachment.id);
          boundAttachments.push({
            id: attachment.id,
            commentId: attachment.commentId,
            originalFilename: attachment.originalFilename,
          });
        }
        if (boundAttachments.length > MAX_CHAT_PRESENTATION_ATTACHMENTS) {
          throw unprocessable(
            `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
            {
              code: "chat_attachment_selection_limit_exceeded",
              limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
              selectedCount: boundAttachments.length,
            },
          );
        }
      }

      if (issue.conversationAgentId && actor.userId) {
        await dbOrTx.update(issues).set({ conversationState: "active" }).where(eq(issues.id, issueId));
      }
      if (options?.mirrorToSlack && actor.userId && authorType === "user") {
        await mirrorSlackBoardComment(dbOrTx, comment, { attachmentIds: options.attachmentIds });
      }
      if (authorType === "user" || actor.userId) {
        await resumeSlackConversation(dbOrTx, issue.companyId, issueId);
      }
      // Update issue's updatedAt so comment activity is reflected in recency sorting
      await dbOrTx
        .update(issues)
        .set({ updatedAt: new Date() })
        .where(eq(issues.id, issueId));

      // Only an explicitly authored comment from the run causally woken by an
      // inbound chat message is automatically publishable. Presentation,
      // recovery, automation, and ordinary internal agent comments stay in
      // Paperclip even while a bound conversation is active.
      if (authorType === "agent" && isExplicitExternalAgentComment(metadata)) {
        // An external-chat run may perform ordinary Paperclip lifecycle or
        // bookkeeping writes before its adapter result is finalized. Those
        // writes remain internal: only heartbeat's selected final presentation
        // may consume this provider response slot. Explicit board "Send to
        // channel" publications use the separate publication path.
        const chatFinalOwnsProviderReply =
          createdByRun !== null &&
          isExternalChatPresentationContext(
            createdByRun.contextSnapshot,
            readStringFromRecord(createdByRun.contextSnapshot, "source") === "tool_action_review" &&
              (await resolveChatOriginPublicationBindings(
                dbOrTx, issue.companyId, issueId, createdByRunId,
              )).length > 0,
          ) &&
          metadata?.authorizationReason !==
            CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON;
        const interactionOwnsProviderReply = createdByRunId
          ? await hasChatRunOwnedProviderInteraction(dbOrTx, {
              companyId: issue.companyId,
              issueId,
              runId: createdByRunId,
            })
          : false;
        let bindings: ChatPublicationBinding[] = [];
        if (!interactionOwnsProviderReply) {
          if (!chatFinalOwnsProviderReply) {
            bindings = await resolveChatOriginPublicationBindings(
              dbOrTx,
              issue.companyId,
              issueId,
              createdByRunId,
            );
          } else if (
            metadata?.authorizationReason === "paperclip_runner_protocol" &&
            !metadata.attachmentPreparation
          ) {
            // During an active live Speko voice call, agents are instructed to
            // call report_progress every 10-20 seconds so the caller hears
            // spoken progress instead of dead air. Allow those mid-run updates
            // to publish ONLY to bindings backed by an active live Speko voice
            // session; file-preparation comments (metadata.attachmentPreparation),
            // non-Speko chat bindings, and ended calls keep
            // chatFinalOwnsProviderReply enforced.
            const candidateBindings = await resolveChatOriginPublicationBindings(
              dbOrTx,
              issue.companyId,
              issueId,
              createdByRunId,
            );
            if (candidateBindings.length > 0) {
              const activeVoiceSessions: Array<{
                endpointId: string;
                conversationId: string;
              }> = await dbOrTx
                .select({
                  endpointId: chatVoiceSessions.endpointId,
                  conversationId: chatVoiceSessions.conversationId,
                })
                .from(chatVoiceSessions)
                .innerJoin(
                  chatEndpoints,
                  and(
                    eq(chatEndpoints.id, chatVoiceSessions.endpointId),
                    eq(chatEndpoints.companyId, chatVoiceSessions.companyId),
                  ),
                )
                .where(
                  and(
                    eq(chatVoiceSessions.companyId, issue.companyId),
                    eq(chatVoiceSessions.issueId, issueId),
                    eq(chatEndpoints.provider, "speko"),
                    inArray(
                      chatVoiceSessions.endpointId,
                      candidateBindings.map((b: any) => b.endpointId),
                    ),
                    inArray(
                      chatVoiceSessions.conversationId,
                      candidateBindings.map((b: any) => b.conversationId),
                    ),
                    inArray(chatVoiceSessions.state, ["connecting", "active"]),
                    isNull(chatVoiceSessions.endedAt),
                    gt(chatVoiceSessions.expiresAt, new Date()),
                  ),
                );
              const liveVoiceKeys = new Set(
                activeVoiceSessions.map((s) => `${s.endpointId}:${s.conversationId}`),
              );
              bindings = candidateBindings.filter((b: any) =>
                liveVoiceKeys.has(`${b.endpointId}:${b.conversationId}`),
              );
            }
          }
        }
        const publicationCreatedAt = new Date();
        for (const binding of bindings) {
          await measureRunPhase("response.publish", () => dbOrTx.transaction(async (tx: DbTransaction) => {
            await notifyChatPublicationWork(tx);
            return tx
              .insert(chatPublications)
              .values({
                companyId: binding.companyId,
                endpointId: binding.endpointId,
                conversationId: binding.conversationId,
                issueId,
                commentId: comment.id,
                idempotencyKey: `comment:${comment.id}:${binding.endpointId}`,
                payload: projectSafeChatPublication({
                  classification: "external",
                  source: "agent_comment",
                  text: redactedBody,
                }),
                state: "pending",
                createdAt: publicationCreatedAt,
                updatedAt: publicationCreatedAt,
              })
              .onConflictDoNothing();
          }));
          for (const [index, attachment] of boundAttachments.entries()) {
            const attachmentCreatedAt = new Date(
              publicationCreatedAt.getTime() + index + 1,
            );
            await measureRunPhase("response.publish", () => dbOrTx.transaction(async (tx: DbTransaction) => {
              await notifyChatPublicationWork(tx);
              return tx
                .insert(chatPublications)
                .values({
                  companyId: binding.companyId,
                  endpointId: binding.endpointId,
                  conversationId: binding.conversationId,
                  issueId,
                  commentId: attachment.commentId,
                  idempotencyKey: `attachment:${attachment.id}:${binding.endpointId}`,
                  payload: projectSafeChatPublication({
                    classification: "external",
                    source: "agent_comment",
                    text: `Shared ${attachment.originalFilename ?? "a file"}.`,
                    attachmentIds: [attachment.id],
                  }),
                  state: "pending",
                  createdAt: attachmentCreatedAt,
                  updatedAt: attachmentCreatedAt,
                })
                .onConflictDoNothing();
            }));
          }
        }
      }

      if (
        authorType === "user" &&
        actor.userId &&
        actor.userId !== "board-concierge" &&
        !createdByRunId
      ) {
        const { issueThreadInteractionService } =
          await import("./issue-thread-interactions.js");
        const expiredInteractions = await issueThreadInteractionService(
          dbOrTx,
        ).expireRequestConfirmationsSupersededByComment(
          { id: issueId, companyId: issue.companyId },
          comment,
          { agentId: actor.agentId, userId: actor.userId },
        );
        for (const interaction of expiredInteractions) {
          await logActivity(dbOrTx, {
            companyId: issue.companyId,
            actorType: "user",
            actorId: actor.userId,
            agentId: actor.agentId ?? null,
            runId: createdByRunId,
            action: "issue.thread_interaction_expired",
            entityType: "issue",
            entityId: issueId,
            details: {
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              interactionStatus: interaction.status,
              source: "issue.comment.service",
              result: interaction.result ?? null,
            },
          });
        }
      }

      return redactIssueComment(comment, currentUserRedactionOptions.enabled);
    },
  };
}
