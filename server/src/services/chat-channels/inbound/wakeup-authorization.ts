import { chatWakeAuthorityDenied } from "./wakeup-authorization-error.js";
import { nonDirectDestinationAllowed } from "./surfaces.js";
import { lifecycleRuntimeFence } from "./delivery-ledger.js";
import type { DbTransaction, DbOrTransaction } from "../runtime-types.js";
import { telegramDeliveryHasZeroMessageId } from "../telegram/messages.js";
import { fastResponseTurnQueued } from "../../fast-responses.js";
import { fastResponseRequests } from "@paperclipai/db";
import { canActorReadIssuePrivacy } from "../../authorization.js";
import { resolveCoreTrustPreset } from "../../trust-preset-resolver.js";
import { and, eq, sql } from "drizzle-orm";
import { preparedStatement, preparedStatements, supportsPreparedStatements } from "../../prepared-statements.js";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, agents, channels, chatActions, chatConversations, chatDeliveries, chatEndpointResources, chatEndpoints, chatMessageLinks, issueComments, issues, projects } from "@paperclipai/db";
import { forbidden } from "../../../errors.js";
import { resolveGitHubWakeAuthority, isGitHubAutomaticDelivery } from "../github/wake-authority.js";
import { assertSlackWakeMention } from "../slack/wake-authority.js";
import { assertTeamsWakeMention } from "../microsoft-teams/wake-authority.js";
import { assertDiscordWakeMention } from "../discord/wake-authority.js";
import { githubTaskRetryRuntimeFence, githubTaskRetryDestinationMatches, createGitHubTaskRetryBatchAuthority, type TaskRetryWakeAuthority } from "../github/task-retry-authorization.js";
import type { createChatInboundAuthority } from "./authorization.js";
import type { createChatMessageLifecycle } from "./lifecycle.js";
type WakeAuthorityOptions = {
  runtimeCallbackEndpoint: Parameters<typeof createChatMessageLifecycle>[1]["runtimeCallbackEndpoint"];
  lockCurrentPrincipalAuthorization: ReturnType<typeof createChatInboundAuthority>["lockCurrentPrincipalAuthorization"];
};

const authorizeIssueLockStatements = preparedStatements<"update" | "update_nowait", any, DbOrTransaction>((tx, shape) =>
  tx
    .select()
    .from(issues)
    .where(and(eq(issues.companyId, sql.placeholder("companyId")), eq(issues.id, sql.placeholder("issueId"))))
    .for("update", shape === "update_nowait" ? { noWait: true } : undefined)
    .limit(1)
    .prepare(`chat_inbound_authorize_issue_${shape}`),
);

const authorizeEndpointShareStatement = preparedStatement<any, DbOrTransaction>((tx) =>
  tx
    .select()
    .from(chatEndpoints)
    .where(and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.id, sql.placeholder("endpointId"))))
    .for("share", { noWait: true })
    .limit(1)
    .prepare("chat_inbound_authorize_endpoint_share"),
);

const authorizeDeliveryStatement = preparedStatement<any, DbOrTransaction>((tx) =>
  tx
    .select()
    .from(chatDeliveries)
    .where(and(eq(chatDeliveries.companyId, sql.placeholder("companyId")), eq(chatDeliveries.id, sql.placeholder("deliveryId"))))
    .limit(1)
    .prepare("chat_inbound_authorize_delivery"),
);

const authorizeConversationLockStatement = preparedStatement<any, DbOrTransaction>((tx) =>
  tx
    .select()
    .from(chatConversations)
    .where(and(eq(chatConversations.companyId, sql.placeholder("companyId")), eq(chatConversations.id, sql.placeholder("conversationId"))))
    .for("update")
    .limit(1)
    .prepare("chat_inbound_authorize_conversation_lock"),
);

const authorizeResourceLockStatement = preparedStatement<any, DbOrTransaction>((tx) =>
  tx
    .select()
    .from(chatEndpointResources)
    .where(and(eq(chatEndpointResources.endpointId, sql.placeholder("endpointId")), eq(chatEndpointResources.id, sql.placeholder("resourceId"))))
    .for("update")
    .limit(1)
    .prepare("chat_inbound_authorize_resource_lock"),
);

const authorizeSourceCommentStatement = preparedStatement<any, DbOrTransaction>((tx) =>
  tx
    .select({
      authorUserId: issueComments.authorUserId,
      deletedAt: issueComments.deletedAt,
    })
    .from(chatMessageLinks)
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.id, chatMessageLinks.commentId),
        eq(issueComments.companyId, sql.placeholder("companyId")),
        eq(issueComments.issueId, sql.placeholder("issueId")),
      ),
    )
    .where(
      and(
        eq(chatMessageLinks.companyId, sql.placeholder("companyId")),
        eq(chatMessageLinks.endpointId, sql.placeholder("endpointId")),
        eq(chatMessageLinks.conversationId, sql.placeholder("conversationId")),
        eq(chatMessageLinks.deliveryId, sql.placeholder("deliveryId")),
        eq(chatMessageLinks.commentId, sql.placeholder("commentId")),
        sql`${chatMessageLinks.direction} = 'inbound'`,
      ),
    )
    .limit(1)
    .prepare("chat_inbound_authorize_source_comment"),
);
export function inboundWakeScope(action: typeof chatActions.$inferSelect) {
  return JSON.stringify([
    action.companyId,
    action.endpointId,
    action.conversationId,
    action.deliveryId,
    action.principalId,
    action.kind,
    ...[
      "version",
      "issueId",
      "agentId",
      "commentId",
      "sessionGeneration",
      "requestedByActorType",
      "requestedByActorId",
    ].map((key) => action.payload[key]),
  ]);
}
export function createInboundWakeAuthority(db: Db, options: WakeAuthorityOptions) {
  const { runtimeCallbackEndpoint, lockCurrentPrincipalAuthorization } = options;
  async function authorizeInboundWakeup(
    tx: DbOrTransaction,
    action: typeof chatActions.$inferSelect,
    notice?: { nonblocking: true; terminal: boolean; taskRetry?: TaskRetryWakeAuthority;
      onEndpointContention?: () => never },
  ) {
    const payload = action.payload;
    const deny = chatWakeAuthorityDenied;
    if (
      payload.version !== 1 ||
      typeof payload.issueId !== "string" ||
      typeof payload.agentId !== "string" ||
      typeof payload.commentId !== "string" ||
      !action.conversationId ||
      !action.principalId ||
      !action.deliveryId ||
      !["user", "system"].includes(String(payload.requestedByActorType)) ||
      typeof payload.requestedByActorId !== "string"
    )
      throw deny("source_shape");
    const usePrepared = supportsPreparedStatements(tx);
    const issue: typeof issues.$inferSelect | null = usePrepared
      ? await authorizeIssueLockStatements(tx, notice ? "update_nowait" : "update")
          .execute({ companyId: action.companyId, issueId: payload.issueId })
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null)
      : await tx
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.companyId, action.companyId),
              eq(issues.id, payload.issueId),
            ),
          )
          .for("update", notice ? { noWait: true } : undefined)
          .limit(1)
          .then((rows) => rows[0] ?? null);
    if (
      !issue ||
      issue.assigneeAgentId !== payload.agentId ||
      (!notice?.terminal &&
        ["backlog", "done", "cancelled"].includes(issue.status))
    )
      throw deny("task_assignment");
    // The scheduler already owns the issue lock. Do not wait in the opposite
    // order behind an ingress transaction which owns the endpoint first.
    // FOR SHARE still serializes against endpoint mutations (pause/resume/revoke)
    // without blocking concurrent inbound admissions or wakeups on the same endpoint.
    const endpoint: typeof chatEndpoints.$inferSelect | null = await (usePrepared
      ? authorizeEndpointShareStatement(tx)
          .execute({ companyId: action.companyId, endpointId: action.endpointId })
          .then((rows: Array<typeof chatEndpoints.$inferSelect>) => rows[0] ?? null)
      : tx
          .select()
          .from(chatEndpoints)
          .where(
            and(
              eq(chatEndpoints.companyId, action.companyId),
              eq(chatEndpoints.id, action.endpointId),
            ),
          )
          .for("share", { noWait: true })
          .limit(1)
          .then((rows) => rows[0] ?? null)
    ).catch((error: unknown) => {
      if (notice?.onEndpointContention) {
        let cause: unknown = error;
        for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth += 1) {
          if ("code" in cause && cause.code === "55P03") notice.onEndpointContention();
          cause = "cause" in cause ? cause.cause : undefined;
        }
      }
      throw error;
    });
    if (!endpoint || endpoint.assignedAgentId !== payload.agentId)
      throw deny("delivery_binding");
    const delivery: typeof chatDeliveries.$inferSelect | null = usePrepared
      ? await authorizeDeliveryStatement(tx)
          .execute({ companyId: action.companyId, deliveryId: action.deliveryId })
          .then((rows: Array<typeof chatDeliveries.$inferSelect>) => rows[0] ?? null)
      : await tx
          .select()
          .from(chatDeliveries)
          .where(
            and(
              eq(chatDeliveries.companyId, action.companyId),
              eq(chatDeliveries.id, action.deliveryId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
    const fence = delivery ? lifecycleRuntimeFence(delivery) : null;
    const currentFence = delivery && notice?.taskRetry
      ? await githubTaskRetryRuntimeFence(tx, endpoint, action, delivery, notice.taskRetry) : fence;
    if (
      !delivery ||
      telegramDeliveryHasZeroMessageId(delivery, endpoint.provider) ||
      delivery.endpointId !== endpoint.id ||
      delivery.conversationId !== action.conversationId ||
      delivery.principalId !== action.principalId ||
      !currentFence
    )
      throw deny("delivery_binding");
    if (
      !(await runtimeCallbackEndpoint(
        tx as unknown as DbTransaction,
        endpoint.id,
        currentFence,
        ["verifying", "active"],
        { lockMode: "share", lockedEndpoint: endpoint },
      ))
    )
      throw deny("runtime_fence");
    const conversation: typeof chatConversations.$inferSelect | null = usePrepared
      ? await authorizeConversationLockStatement(tx)
          .execute({ companyId: action.companyId, conversationId: action.conversationId })
          .then((rows: Array<typeof chatConversations.$inferSelect>) => rows[0] ?? null)
      : await tx
          .select()
          .from(chatConversations)
          .where(
            and(
              eq(chatConversations.companyId, action.companyId),
              eq(chatConversations.id, action.conversationId),
            ),
          )
          .for("update")
          .limit(1)
          .then((rows) => rows[0] ?? null);
    if (
      !conversation ||
      conversation.endpointId !== endpoint.id ||
      conversation.issueId !== issue.id ||
      conversation.sessionGeneration !== payload.sessionGeneration ||
      !["active", "waiting"].includes(conversation.state)
    )
      throw deny("conversation_binding");
    const resource: typeof chatEndpointResources.$inferSelect | null = conversation.resourceId
      ? usePrepared
        ? await authorizeResourceLockStatement(tx)
            .execute({ endpointId: endpoint.id, resourceId: conversation.resourceId })
            .then((rows: Array<typeof chatEndpointResources.$inferSelect>) => rows[0] ?? null)
        : await tx
          .select()
          .from(chatEndpointResources)
          .where(
            and(
              eq(chatEndpointResources.endpointId, endpoint.id),
              eq(chatEndpointResources.id, conversation.resourceId),
            ),
          )
          .for("update")
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : null;
    const authorization = await lockCurrentPrincipalAuthorization(
      tx,
      endpoint,
      action.principalId,
    );
    if (notice?.taskRetry && !githubTaskRetryDestinationMatches(delivery, conversation, resource)) throw deny("destination_binding");
    if (endpoint.provider === "github") {
      const automatic = await resolveGitHubWakeAuthority(tx, endpoint, delivery);
      if (automatic.kind === "denied") throw deny("automatic_policy");
      if (automatic.kind === "allowed") authorization.userId = automatic.userId;
    }
    let isSelfContainedChatTask =
      issue.originKind === "chat_channel" &&
      (issue.originId === endpoint.id || Boolean(issue.originId?.startsWith(`${endpoint.id}:`))) &&
      issue.visibility === "private" &&
      issue.privacyParentIssueId === null &&
      resolveCoreTrustPreset({ companyId: issue.companyId, issue }).kind === "low_trust_review";
    if (isSelfContainedChatTask && (issue.projectId || issue.channelId)) {
      const [projectRow, channelRow] = await Promise.all([
        issue.projectId
          ? tx
              .select({ visibility: projects.visibility })
              .from(projects)
              .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, issue.companyId)))
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : Promise.resolve(null),
        issue.channelId
          ? tx
              .select({ visibility: channels.visibility })
              .from(channels)
              .where(and(eq(channels.id, issue.channelId), eq(channels.companyId, issue.companyId)))
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : Promise.resolve(null),
      ]);
      if (projectRow?.visibility === "private" || channelRow?.visibility === "private") {
        isSelfContainedChatTask = false;
      }
    }
    if (!isSelfContainedChatTask && !(await canActorReadIssuePrivacy(tx, authorization.userId
      ? { type: "board", userId: authorization.userId }
      : { type: "none" }, issue))) throw deny("task_privacy");
    const expectedUserId =
      payload.requestedByActorType === "user"
        ? payload.requestedByActorId
        : null;
    if (
      !(conversation.isDirectMessage
        ? endpoint.allowDirectMessages
        : nonDirectDestinationAllowed(endpoint, resource)) ||
      !authorization.allowed ||
      authorization.userId !== expectedUserId ||
      (payload.requestedByActorType === "system" &&
        payload.requestedByActorId !== action.principalId)
    )
      throw deny("principal_access");
    const source: { authorUserId: string | null; deletedAt: Date | null } | null = usePrepared
      ? await authorizeSourceCommentStatement(tx)
          .execute({
            companyId: action.companyId,
            issueId: issue.id,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            deliveryId: delivery.id,
            commentId: payload.commentId,
          })
          .then((rows: Array<{ authorUserId: string | null; deletedAt: Date | null }>) => rows[0] ?? null)
      : await tx
          .select({
            authorUserId: issueComments.authorUserId,
            deletedAt: issueComments.deletedAt,
          })
          .from(chatMessageLinks)
          .innerJoin(
            issueComments,
            and(
              eq(issueComments.id, chatMessageLinks.commentId),
              eq(issueComments.companyId, action.companyId),
              eq(issueComments.issueId, issue.id),
            ),
          )
          .where(
            and(
              eq(chatMessageLinks.companyId, action.companyId),
              eq(chatMessageLinks.endpointId, endpoint.id),
              eq(chatMessageLinks.conversationId, conversation.id),
              eq(chatMessageLinks.deliveryId, delivery.id),
              eq(chatMessageLinks.commentId, payload.commentId),
              eq(chatMessageLinks.direction, "inbound"),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
    if (
      !source ||
      (source.deletedAt && !notice?.terminal) ||
      source.authorUserId !== expectedUserId
    )
      throw deny("source_comment");
    return { issue, delivery, endpoint, conversation, resource,
      ...(notice?.taskRetry && currentFence ? { retryRuntimeFence: currentFence } : {}) };
  }

  const authorizeGitHubTaskRetryBatch = createGitHubTaskRetryBatchAuthority(authorizeInboundWakeup);

  async function authorizeInboundWorkStart(
    tx: DbOrTransaction,
    action: typeof chatActions.$inferSelect,
  ) {
    const current = await authorizeInboundWakeup(tx, action);
    if (current.endpoint.provider === "slack") assertSlackWakeMention(current.endpoint, current.conversation, current.delivery);
    if (current.endpoint.provider === "microsoft-teams") assertTeamsWakeMention(current.endpoint, current.conversation, current.delivery);
    if (current.endpoint.provider === "discord") assertDiscordWakeMention(current.endpoint, current.conversation, current.delivery);
    return current;
  }

  async function authorizeFastResponse(tx: Db, request: typeof fastResponseRequests.$inferSelect) {
    const [action] = await tx.select().from(chatActions).where(and(eq(chatActions.companyId, request.companyId), eq(chatActions.deliveryId, request.deliveryId!), eq(chatActions.kind, "inbound_wakeup")));
    if (!action || action.endpointId !== request.endpointId || action.conversationId !== request.conversationId || action.payload.commentId !== request.sourceCommentId || action.payload.agentId !== request.agentId || action.payload.issueId !== request.issueId) throw forbidden();
    const current = await authorizeInboundWorkStart(tx, action);
    const normalized = current.delivery.normalizedEvent as { message?: { text?: string; attachments?: Array<{ name?: string; mimeType?: string }> }; principal?: { isBot?: boolean } };
    if (normalized.principal?.isBot || isGitHubAutomaticDelivery(current.delivery) || current.delivery.state !== "processed") throw forbidden();
    if ((action.payload.requestedByActorType === "user" ? action.payload.requestedByActorId : null) !== request.responsibleUserId) throw forbidden();
    const [agent] = await tx.select({ name: agents.name }).from(agents).where(and(eq(agents.id, request.agentId!), eq(agents.companyId, request.companyId)));
    const [receipt] = await tx.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, action.id));
    if (receipt && ["skipped", "cancelled", "failed"].includes(receipt.status)) throw forbidden();
    return {
      agentName: agent?.name ?? "Assistant", message: normalized.message?.text ?? "Shared an attachment.", queued: !receipt?.runId || await fastResponseTurnQueued(tx, request),
      attachments: normalized.message?.attachments?.map(a => `${a.name ?? "Attachment"} (${a.mimeType ?? "unknown type"})`)
    };
  }
  return { authorizeInboundWakeup, authorizeGitHubTaskRetryBatch, authorizeInboundWorkStart, authorizeFastResponse };
}
