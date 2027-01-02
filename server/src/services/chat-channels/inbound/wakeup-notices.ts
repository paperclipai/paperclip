import type { DbOrTransaction } from "../runtime-types.js";
import { notifyChatPublicationWork } from "../../chat-work-notifications.js";
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias, union } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, chatActions, chatConversations, chatDeliveries, chatEndpoints, chatMessageLinks, chatPublications, issueComments, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { NativeChatReviewPresentationContentionError } from "../../native-runtime/native-chat-review-presentation.js";
import { isExternalChatWaitAuthorizationContention } from "../../native-runtime/chat-attachment-reuse.js";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import { inboundWakePublicationKey, inboundWakePublicationText, parseInboundWakePublicationKey, resolveInboundWakeReceipt } from "../../chat-inbound-wakeup-publications.js";
import { inboundWakeScope, type createInboundWakeAuthority } from "./wakeup-authorization.js";
import { SILENT_CHAT_WAKE_SETTLEMENT_KEY } from "../../durable-chat-wakeup.js";
import type { createChatFailedRunRetry } from "../failed-run-retry.js";
type NoticeOptions = {
  authorizeInboundWakeup: ReturnType<typeof createInboundWakeAuthority>["authorizeInboundWakeup"];
  enqueueFailedChatRetryPublications: ReturnType<typeof createChatFailedRunRetry>["enqueueFailedChatRetryPublications"];
  authorizeRetainedChatSourcePublication: (tx: DbOrTransaction, publication: typeof chatPublications.$inferSelect) => Promise<boolean>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  isShuttingDown: () => boolean;
};
export type InboundWakeNoticeScope = { companyId: string; issueId?: string };
export type InboundWakeNoticeCursor = { createdAt: string; id: string };
type NoticeCandidate = { action: typeof chatActions.$inferSelect; cursorCreatedAt: string };

export function createInboundWakeNotices(db: Db, options: NoticeOptions) {
  const { authorizeInboundWakeup, enqueueFailedChatRetryPublications, authorizeRetainedChatSourcePublication, isExternalActionAuthorizationChange } = options;
  let inboundWakeNoticeCursor: InboundWakeNoticeCursor | null = null;
  async function currentInboundWakeNotice(
    tx: DbOrTransaction,
    action: typeof chatActions.$inferSelect,
    terminal: boolean,
  ) {
    const identityLock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`chat-identity:${action.companyId}:${action.principalId}`}, 0)) as locked`,
    );
    if (!identityLock[0]?.locked)
      throw new NativeChatReviewPresentationContentionError();
    const authorized = await authorizeInboundWakeup(tx, action, {
      nonblocking: true,
      terminal,
    });
    // The policy locks above serialize destination/identity changes. Re-read
    // both receipts under NOWAIT locks: cancellation can update them without
    // taking the policy locks, and must win if it committed first.
    const [delivery] = await tx
      .select()
      .from(chatDeliveries)
      .where(eq(chatDeliveries.id, action.deliveryId!))
      .for("update", { noWait: true });
    const [currentAction] = await tx
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, action.id))
      .for("update", { noWait: true });
    if (
      !currentAction ||
      inboundWakeScope(currentAction) !== inboundWakeScope(action) ||
      !["processed", "failed"].includes(currentAction.status) ||
      !delivery ||
      delivery.state !== "processed" ||
      delivery.companyId !== action.companyId ||
      delivery.endpointId !== action.endpointId ||
      delivery.conversationId !== action.conversationId ||
      delivery.principalId !== action.principalId
    )
      return null;
    const [comment] = await tx
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.id, String(action.payload.commentId)),
          eq(issueComments.companyId, action.companyId),
          eq(issueComments.issueId, authorized.issue.id),
        ),
      )
      .for("share", { noWait: true });
    if (
      !comment ||
      (comment.deletedAt && !terminal) ||
      comment.authorUserId !==
      (action.payload.requestedByActorType === "user"
        ? action.payload.requestedByActorId
        : null)
    )
      return null;
    const [receipt] = await tx
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, action.id))
      .for("update", { noWait: true });
    const ownerId =
      receipt?.payload?.coalescedIntoWakeupRequestId ?? receipt?.id;
    if (typeof ownerId !== "string" || !isUuidLike(ownerId)) return null;
    const owner =
      ownerId === receipt?.id
        ? receipt
        : await tx
          .select()
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.id, ownerId))
          .for("update", { noWait: true })
          .then((rows) => rows[0]);
    const resolved = resolveInboundWakeReceipt(
      currentAction,
      receipt ?? null,
      owner ?? null,
      terminal && comment.deletedAt !== null,
    );
    return resolved ? { ...resolved, ...authorized } : null;
  }

  async function inboundQueueNoticeStillVisible(
    tx: DbOrTransaction,
    publication: typeof chatPublications.$inferSelect,
  ) {
    if (publication.state !== "published" || !publication.providerMessageId)
      return false;
    const [link] = await tx
      .select({ id: chatMessageLinks.id })
      .from(chatMessageLinks)
      .where(
        and(
          eq(chatMessageLinks.companyId, publication.companyId),
          eq(chatMessageLinks.endpointId, publication.endpointId),
          eq(chatMessageLinks.conversationId, publication.conversationId),
          eq(chatMessageLinks.publicationId, publication.id),
          eq(chatMessageLinks.providerMessageId, publication.providerMessageId),
          eq(chatMessageLinks.direction, "outbound"),
          isNull(chatMessageLinks.commentId),
        ),
      )
      .for("update", { noWait: true });
    return Boolean(link);
  }

  function noticeCandidateSeedCte(cursor: InboundWakeNoticeCursor | null, scope?: InboundWakeNoticeScope) {
    const deferredOwner = alias(agentWakeupRequests, "chat_notice_deferred_owner");
    const coalescedReceipt = alias(agentWakeupRequests, "chat_notice_coalesced_receipt");
    const cursorFilter = cursor
      ? sql`(${chatActions.createdAt}, ${chatActions.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
      : undefined;
    // Narrow global/company notice sweeps from the two tiny live candidate sets
    // (active deferred_issue_execution owners, and published :queued: notices
    // that still have a visible outbound link) before joining historical
    // chat_actions / agent_wakeup_requests rows and lateral subqueries.
    const uncoalescedDeferred = db
      .select({ id: chatActions.id })
      .from(deferredOwner)
      .innerJoin(chatActions, eq(chatActions.id, deferredOwner.id))
      .where(
        and(
          sql`${deferredOwner.status} = 'deferred_issue_execution'`,
          isNull(deferredOwner.runId),
          scope ? eq(deferredOwner.companyId, scope.companyId) : undefined,
          eq(chatActions.companyId, deferredOwner.companyId),
          sql`${chatActions.kind} = 'inbound_wakeup'`,
          sql`${chatActions.status} in ('processed', 'failed')`,
          cursorFilter,
        ),
      );
    const coalescedDeferred = db
      .select({ id: chatActions.id })
      .from(deferredOwner)
      .innerJoin(
        chatActions,
        and(
          eq(chatActions.companyId, deferredOwner.companyId),
          sql`${chatActions.payload}->>'issueId' = ${deferredOwner.payload}->>'issueId'`,
          sql`${chatActions.kind} = 'inbound_wakeup'`,
          sql`${chatActions.status} in ('processed', 'failed')`,
        ),
      )
      .innerJoin(
        coalescedReceipt,
        and(
          eq(coalescedReceipt.id, chatActions.id),
          sql`${coalescedReceipt.payload}->>'coalescedIntoWakeupRequestId' = ${deferredOwner.id}::text`,
        ),
      )
      .where(
        and(
          sql`${deferredOwner.status} = 'deferred_issue_execution'`,
          isNull(deferredOwner.runId),
          sql`${deferredOwner.payload}->>'issueId' is not null`,
          scope ? eq(deferredOwner.companyId, scope.companyId) : undefined,
          cursorFilter,
        ),
      );
    const visibleQueuedReceipt = alias(agentWakeupRequests, "chat_notice_visible_receipt");
    const visibleQueuedOwner = alias(agentWakeupRequests, "chat_notice_visible_owner");
    const visibleCoalescedOwnerId = sql`${visibleQueuedReceipt.payload}->>'coalescedIntoWakeupRequestId'`;
    const visiblePayloadUuid = (value: SQL) =>
      sql<string>`(case when ${value} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${value})::uuid end)`;
    const visibleQueuedNotices = db
      .select({ id: chatActions.id })
      .from(chatPublications)
      .innerJoin(
        chatMessageLinks,
        and(
          eq(chatMessageLinks.publicationId, chatPublications.id),
          eq(chatMessageLinks.companyId, chatPublications.companyId),
          eq(chatMessageLinks.endpointId, chatPublications.endpointId),
          eq(chatMessageLinks.conversationId, chatPublications.conversationId),
          eq(chatMessageLinks.providerMessageId, chatPublications.providerMessageId),
          sql`${chatMessageLinks.direction} = 'outbound'`,
          isNull(chatMessageLinks.commentId),
        ),
      )
      .innerJoin(
        chatActions,
        and(
          eq(chatActions.companyId, chatPublications.companyId),
          sql`${chatActions.payload}->>'issueId' = ${chatPublications.issueId}::text`,
          sql`${chatActions.kind} = 'inbound_wakeup'`,
          sql`${chatActions.status} in ('processed', 'failed')`,
          eq(chatActions.endpointId, chatPublications.endpointId),
          eq(chatActions.conversationId, chatPublications.conversationId),
          sql`${chatActions.payload}->>'commentId' = ${chatPublications.commentId}::text`,
        ),
      )
      .innerJoin(visibleQueuedReceipt, eq(visibleQueuedReceipt.id, chatActions.id))
      .innerJoin(
        visibleQueuedOwner,
        sql`${visibleQueuedOwner.id} = case when ${visibleCoalescedOwnerId} is null then ${visibleQueuedReceipt.id} else ${visiblePayloadUuid(visibleCoalescedOwnerId)} end`,
      )
      .where(
        and(
          sql`${chatPublications.state} = 'published'`,
          sql`${chatPublications.commentId} is not null`,
          sql`${chatPublications.idempotencyKey} like 'wake:%:queued:%'`,
          scope ? eq(chatPublications.companyId, scope.companyId) : undefined,
          cursorFilter,
          // Match only unretired terminal states for the current comment state:
          // soft-deleted comments require ':removed:' even if a ':not_started:' row
          // was already queued; non-deleted declined wakes require ':not_started:'.
          sql`((exists (select 1 from ${issueComments} removed_comment
              where removed_comment.company_id = ${chatPublications.companyId}
                and removed_comment.issue_id = ${chatPublications.issueId}
                and removed_comment.id = ${chatPublications.commentId}
                and removed_comment.deleted_at is not null)
              and not exists (select 1 from ${chatPublications} retired
                where retired.company_id = ${chatPublications.companyId}
                  and retired.idempotency_key = replace(${chatPublications.idempotencyKey}, ':queued:', ':removed:')))
            or (${visibleQueuedOwner.runId} is null
              and (${visibleQueuedOwner.status} in ('cancelled', 'failed', 'skipped')
                or ${visibleQueuedReceipt.status} in ('cancelled', 'failed', 'skipped'))
              and not exists (select 1 from ${chatPublications} retired
                where retired.company_id = ${chatPublications.companyId}
                  and retired.idempotency_key = replace(${chatPublications.idempotencyKey}, ':queued:', ':not_started:'))))`,
        ),
      );
    return db.$with("notice_candidate_ids").as(
      union(uncoalescedDeferred, coalescedDeferred, visibleQueuedNotices).offset(0),
    );
  }

  function noticeCandidateQuery(
    cursor: InboundWakeNoticeCursor | null,
    scope?: InboundWakeNoticeScope,
    seedCte?: ReturnType<typeof noticeCandidateSeedCte>,
    attachWith = false,
  ) {
    const owner = alias(agentWakeupRequests, "chat_notice_owner");
    // Keep UUID columns indexable. Match only canonical lowercase UUID text,
    // preserving the old comparison while malformed payloads match nothing.
    const payloadUuid = (value: SQL) =>
      sql<string>`(case when ${value} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${value})::uuid end)`;
    const payloadIssueId = payloadUuid(sql`${chatActions.payload}->>'issueId'`);
    const payloadAgentId = payloadUuid(sql`${chatActions.payload}->>'agentId'`);
    const payloadCommentId = payloadUuid(sql`${chatActions.payload}->>'commentId'`);
    const coalescedOwnerId = sql`${agentWakeupRequests.payload}->>'coalescedIntoWakeupRequestId'`;
    const removedCommentState = db
      .select({ ok: sql<boolean>`true`.as("notice_source_removed") })
      .from(issueComments)
      .where(
        and(
          sql`${issueComments.companyId} = "chat_actions"."company_id"`,
          sql`${issueComments.issueId} = ${payloadIssueId}`,
          sql`${issueComments.id} = ${payloadCommentId}`,
          sql`${issueComments.deletedAt} is not null`,
        ),
      )
      .limit(1)
      .as("chat_notice_removed_comment");
    const visibleQueueState = db
      .select({ ok: sql<boolean>`true`.as("notice_has_visible_queue") })
      .from(chatPublications)
      .innerJoin(
        chatMessageLinks,
        and(
          eq(chatMessageLinks.publicationId, chatPublications.id),
          eq(chatMessageLinks.companyId, chatPublications.companyId),
          eq(chatMessageLinks.endpointId, chatPublications.endpointId),
          eq(chatMessageLinks.conversationId, chatPublications.conversationId),
          eq(chatMessageLinks.providerMessageId, chatPublications.providerMessageId),
          eq(chatMessageLinks.direction, "outbound"),
          isNull(chatMessageLinks.commentId),
        ),
      )
      .where(
        and(
          sql`${chatPublications.companyId} = "chat_actions"."company_id"`,
          sql`${chatPublications.commentId} = ${payloadCommentId}`,
          eq(chatPublications.state, "published"),
          sql`${chatPublications.idempotencyKey} = 'wake:' || "chat_notice_owner"."id"::text || ':queued:' || "chat_actions"."endpoint_id"::text || ':' || "chat_actions"."conversation_id"::text`,
        ),
      )
      .limit(1)
      .as("chat_notice_visible_queue");
    const noticeSourceRemoved = sql<boolean>`coalesce(${removedCommentState.ok}, false)`;
    const noticeHasVisibleQueue = sql<boolean>`coalesce(${visibleQueueState.ok}, false)`;
    // A bounded keyset sweep, not an in-memory work queue. Advancing even past
    // revoked candidates prevents an inaccessible old message starving others.
    const baseSelect = (seedCte && attachWith ? db.with(seedCte) : db).select({
      action: chatActions,
      cursorCreatedAt: sql<string>`${chatActions.createdAt}::text`,
      issueId: payloadIssueId.as("notice_issue_id"),
    });
    const seededFrom = seedCte
      ? baseSelect.from(seedCte).innerJoin(chatActions, eq(chatActions.id, seedCte.id))
      : baseSelect.from(chatActions);
    return seededFrom
      .innerJoin(
        agentWakeupRequests,
        eq(agentWakeupRequests.id, chatActions.id),
      )
      .innerJoin(
        owner,
        sql`${owner.id} = case when ${coalescedOwnerId} is null then ${agentWakeupRequests.id} else ${payloadUuid(coalescedOwnerId)} end`,
      )
      .innerJoin(
        issues,
        and(
          eq(issues.companyId, chatActions.companyId),
          eq(issues.id, payloadIssueId),
        ),
      )
      .innerJoin(
        chatEndpoints,
        and(
          eq(chatEndpoints.companyId, chatActions.companyId),
          eq(chatEndpoints.id, chatActions.endpointId),
        ),
      )
      .innerJoin(
        chatConversations,
        and(
          eq(chatConversations.companyId, chatActions.companyId),
          eq(chatConversations.id, chatActions.conversationId),
        ),
      )
      .innerJoin(
        chatDeliveries,
        and(
          eq(chatDeliveries.companyId, chatActions.companyId),
          eq(chatDeliveries.id, chatActions.deliveryId),
        ),
      )
      .leftJoinLateral(removedCommentState, sql`true`)
      .leftJoinLateral(visibleQueueState, sql`true`)
      .where(
        and(
          eq(chatActions.kind, "inbound_wakeup"),
          sql`${chatActions.payload}->>'version' = '1'`,
          sql`${chatActions.principalId} is not null`,
          sql`${payloadIssueId} is not null`,
          sql`${payloadAgentId} is not null`,
          scope ? eq(chatActions.companyId, scope.companyId) : undefined,
          scope?.issueId
            ? and(
                eq(payloadIssueId, scope.issueId),
                sql`${chatActions.payload}->>'issueId' = ${scope.issueId}`,
              )
            : undefined,
          inArray(chatActions.status, ["processed", "failed"]),
          eq(issues.assigneeAgentId, payloadAgentId),
          sql`(${noticeHasVisibleQueue} or ${issues.status} not in ('backlog', 'done', 'cancelled'))`,
          eq(chatEndpoints.assignedAgentId, payloadAgentId),
          inArray(chatEndpoints.status, ["verifying", "active"]),
          eq(chatConversations.endpointId, chatActions.endpointId),
          eq(chatConversations.issueId, issues.id),
          sql`${chatConversations.sessionGeneration}::text = ${chatActions.payload}->>'sessionGeneration'`,
          inArray(chatConversations.state, ["active", "waiting"]),
          eq(chatDeliveries.state, "processed"),
          eq(owner.companyId, chatActions.companyId),
          sql`${owner.payload}->>${SILENT_CHAT_WAKE_SETTLEMENT_KEY} is distinct from 'true'`,
          sql`${agentWakeupRequests.payload}->>${SILENT_CHAT_WAKE_SETTLEMENT_KEY} is distinct from 'true'`,
          or(
            and(
              isNull(owner.runId),
              inArray(owner.status, [
                "deferred_issue_execution",
                "cancelled",
                "failed",
                "skipped",
              ]),
            ),
            and(noticeSourceRemoved, noticeHasVisibleQueue),
          ),
          sql`(( ${owner.status} = 'deferred_issue_execution'
          and ${agentWakeupRequests.status} not in ('cancelled','failed','skipped') and not (${noticeSourceRemoved}))
          or ${noticeHasVisibleQueue})`,
          cursor
            ? sql`(${chatActions.createdAt}, ${chatActions.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
          sql`not exists (select 1 from chat_publications notice
          where notice.company_id = ${chatActions.companyId}
            and notice.idempotency_key = 'wake:' || ${owner.id}::text || ':' ||
              (case when ${noticeSourceRemoved} then 'removed' when ${owner.status} = 'deferred_issue_execution'
                and ${agentWakeupRequests.status} not in ('cancelled','failed','skipped')
                then 'queued' else 'not_started' end) || ':' ||
              ${chatActions.endpointId}::text || ':' || ${chatActions.conversationId}::text)`,
        ),
      );
  }

  async function noticeCandidates(limit: number, cursor: InboundWakeNoticeCursor | null, scope?: InboundWakeNoticeScope): Promise<NoticeCandidate[]> {
    const bounded = Math.max(1, Math.min(limit, 200));
    const seedCte = scope?.issueId ? undefined : noticeCandidateSeedCte(cursor, scope);
    return noticeCandidateQuery(cursor, scope, seedCte, Boolean(seedCte))
      .orderBy(asc(chatActions.createdAt), asc(chatActions.id))
      .limit(bounded);
  }

  function continuation(candidates: NoticeCandidate[], limit: number): InboundWakeNoticeCursor | null {
    const last = candidates.at(-1);
    return candidates.length === limit && last
      ? { createdAt: last.cursorCreatedAt, id: last.action.id }
      : null;
  }

  async function projectNotices(candidates: NoticeCandidate[], signal?: AbortSignal) {
    let inserted = 0;
    let contended = false;
    for (const { action } of candidates) {
      signal?.throwIfAborted();
      if (options.isShuttingDown()) throw new Error("Inbound wake notice reconciliation stopped");
      try {
        inserted += await db.transaction(async (tx) => {
          const [receipt] = await tx
            .select()
            .from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, action.id));
          const ownerId =
            receipt?.payload?.coalescedIntoWakeupRequestId ?? receipt?.id;
          if (
            typeof ownerId !== "string" ||
            !isUuidLike(ownerId) ||
            !action.conversationId
          )
            return 0;
          const queuedKey = inboundWakePublicationKey(
            ownerId,
            "queued",
            action.endpointId,
            action.conversationId,
          );
          const [prior] = await tx
            .select()
            .from(chatPublications)
            .where(
              and(
                eq(chatPublications.companyId, action.companyId),
                eq(chatPublications.idempotencyKey, queuedKey),
              ),
            );
          // Only the exact original notice may be retired; never post a failure
          // notice for input which never received a provider queue acknowledgement.
          if (
            prior &&
            (prior.state !== "published" ||
              prior.commentId !== action.payload.commentId)
          )
            return 0;
          const context = await currentInboundWakeNotice(
            tx,
            action,
            Boolean(prior),
          );
          if (
            !context ||
            context.ownerId !== ownerId ||
            context.state === "promoted" ||
            (context.state !== "queued" && !prior) ||
            (context.state === "queued" && prior)
          )
            return 0;
          if (prior && !(await inboundQueueNoticeStillVisible(tx, prior)))
            return 0;
          await notifyChatPublicationWork(tx);
          const rows = await tx
            .insert(chatPublications)
            .values({
              companyId: action.companyId,
              endpointId: action.endpointId,
              conversationId: action.conversationId,
              issueId: context.issue.id,
              commentId: String(action.payload.commentId),
              idempotencyKey: inboundWakePublicationKey(
                ownerId,
                context.state,
                action.endpointId,
                action.conversationId,
              ),
              payload: projectSafeChatPublication({
                classification: "external",
                source: "safe_milestone",
                text: inboundWakePublicationText(context.state),
                progressState: context.state === "queued" ? "queued" : "failed",
              }),
            })
            .onConflictDoNothing()
            .returning({ id: chatPublications.id });
          return rows.length;
        });
      } catch (error) {
        if (isExternalChatWaitAuthorizationContention(error)
          || error instanceof NativeChatReviewPresentationContentionError) contended = true;
        else if (!isExternalActionAuthorizationChange(error)) throw error;
      }
    }
    return { inserted, contended };
  }

  /** The explicit/manual API keeps its bounded cursor and combined retry-notice
   * behavior. Background owners reconcile the two duties independently. */
  async function enqueueInboundWakeupPublications(limit = 50): Promise<number> {
    if (options.isShuttingDown()) return 0;
    const retryInserted = await enqueueFailedChatRetryPublications(limit);
    const pageSize = Math.max(1, Math.min(limit, 200));
    const candidates = await noticeCandidates(pageSize, inboundWakeNoticeCursor);
    inboundWakeNoticeCursor = continuation(candidates, pageSize);
    return retryInserted + (await projectNotices(candidates)).inserted;
  }

  async function loadInboundWakeNoticeScopes(scope?: InboundWakeNoticeScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (scope?.issueId) return [{ companyId: scope.companyId, issueId: scope.issueId }];
    const seedCte = noticeCandidateSeedCte(null, scope);
    const candidates = noticeCandidateQuery(null, scope, seedCte).as("inbound_notice_candidates");
    return db.with(seedCte)
      .selectDistinct({ companyId: candidates.action.companyId, issueId: candidates.issueId })
      .from(candidates);
  }

  async function reconcileInboundWakeNotices(input: {
    scope: InboundWakeNoticeScope; limit?: number; cursor?: InboundWakeNoticeCursor | null; signal?: AbortSignal;
  }) {
    // Bound authorization work, not successful publications: denied history is
    // still a candidate check. The worker retains this precise cursor between
    // passes and resets it when a committed change invalidates the scope.
    input.signal?.throwIfAborted();
    const limit = Math.max(1, Math.min(input.limit ?? 100, 200));
    const candidates = await noticeCandidates(limit, input.cursor ?? null, input.scope);
    const result = await projectNotices(candidates, input.signal);
    return { ...result, nextCursor: continuation(candidates, limit) };
  }

  async function authorizeInboundWakePublication(
    tx: DbOrTransaction,
    publication: typeof chatPublications.$inferSelect,
  ) {
    const key = parseInboundWakePublicationKey(publication.idempotencyKey);
    if (key) {
      const [retry] = await tx
        .select({ kind: chatActions.kind })
        .from(chatActions)
        .where(
          and(
            eq(chatActions.id, key.wakeId),
            eq(chatActions.companyId, publication.companyId),
          ),
        );
      if (retry?.kind === "failed_run_retry")
        return authorizeRetainedChatSourcePublication(tx, publication);
    }
    if (
      !key ||
      key.endpointId !== publication.endpointId ||
      key.conversationId !== publication.conversationId ||
      !publication.commentId
    )
      return false;
    const actions = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, publication.companyId),
          eq(chatActions.endpointId, publication.endpointId),
          eq(chatActions.conversationId, publication.conversationId),
          eq(chatActions.kind, "inbound_wakeup"),
          sql`${chatActions.payload}->>'issueId' = ${publication.issueId}`,
          sql`${chatActions.payload}->>'commentId' = ${publication.commentId}`,
        ),
      )
      .limit(2);
    if (actions.length !== 1) return false;
    if (key.state !== "queued") {
      const [prior] = await tx
        .select()
        .from(chatPublications)
        .where(
          and(
            eq(chatPublications.companyId, publication.companyId),
            eq(chatPublications.commentId, publication.commentId),
            eq(chatPublications.state, "published"),
            eq(
              chatPublications.idempotencyKey,
              inboundWakePublicationKey(
                key.wakeId,
                "queued",
                key.endpointId,
                key.conversationId,
              ),
            ),
          ),
        );
      if (!prior || !(await inboundQueueNoticeStillVisible(tx, prior)))
        return false;
    }
    try {
      const context = await currentInboundWakeNotice(
        tx,
        actions[0]!,
        key.state !== "queued",
      );
      return context?.ownerId === key.wakeId && context.state === key.state;
    } catch (error) {
      if (isExternalActionAuthorizationChange(error)) return false;
      if (isExternalChatWaitAuthorizationContention(error))
        throw new NativeChatReviewPresentationContentionError();
      throw error;
    }
  }
  return { enqueueInboundWakeupPublications, loadInboundWakeNoticeScopes, reconcileInboundWakeNotices, authorizeInboundWakePublication };
}
