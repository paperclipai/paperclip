import { notifyChatPublicationWork, notifyChatActionWork } from "./chat-work-notifications.js";
import { and, asc, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  assets,
  issueAttachments,
  authUsers,
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  companyMemberships,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { isChatProviderEnabled, isUuidLike } from "@paperclipai/shared";
import { projectSafeChatPublication } from "./chat-publication-projection.js";
import { logActivity } from "./activity-log.js";
import { instanceSettingsService } from "./instance-settings.js";
import { slackBoardAuthor } from "./slack-board-authority.js";
import { teamsBoardAuthor } from "./chat-channels/microsoft-teams/board-authority.js";
import { telegramBoardAuthor } from "./chat-channels/telegram/board-authority.js";
import { discordBoardAuthor } from "./chat-channels/discord/board-authority.js";
import { nonDirectDestinationAllowed } from "./chat-channels/inbound/surfaces.js";
import { preparedStatement } from "./prepared-statements.js";
import { forbidden } from "../errors.js";

type Executor = Pick<Db, "select" | "insert">;

const slackBoardReplyBindingsSingleCommentStatement = preparedStatement<
  ReturnType<ReturnType<Db["select"]>["from"]> extends never ? never : any,
  Executor
>((db) =>
  db
    .select({
      companyId: chatActions.companyId,
      endpointId: chatActions.endpointId,
      conversationId: chatConversations.id,
      endpoint: chatEndpoints,
      principalId: sql<string>`${chatActions.payload}->>'principalId'`,
    })
    .from(chatActions)
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.companyId, sql.placeholder("companyId")),
        eq(issueComments.issueId, sql.placeholder("issueId")),
        sql`${issueComments.id}::text = ${chatActions.payload}->>'commentId'`,
      ),
    )
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.id, chatActions.conversationId),
        eq(chatConversations.companyId, sql.placeholder("companyId")),
        eq(chatConversations.issueId, sql.placeholder("issueId")),
      ),
    )
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatActions.endpointId),
        eq(chatEndpoints.companyId, sql.placeholder("companyId")),
        eq(chatEndpoints.provider, "slack"),
        eq(chatEndpoints.assignedAgentId, sql.placeholder("agentId")),
      ),
    )
    .innerJoin(
      companyMemberships,
      and(
        eq(companyMemberships.companyId, sql.placeholder("companyId")),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, sql.placeholder("userId")),
        eq(companyMemberships.status, "active"),
      ),
    )
    .where(
      and(
        eq(chatActions.companyId, sql.placeholder("companyId")),
        eq(chatActions.kind, "slack_board_message"),
        eq(
          sql<string>`${chatActions.payload}->>'commentId'`,
          sql.placeholder("commentId"),
        ),
        eq(
          sql<string>`${chatActions.payload}->>'userId'`,
          sql.placeholder("userId"),
        ),
        eq(
          sql<string>`${chatActions.payload}->>'agentId'`,
          sql.placeholder("agentId"),
        ),
        eq(issueComments.authorType, "user"),
        eq(issueComments.authorUserId, sql.placeholder("userId")),
        isNull(issueComments.deletedAt),
        eq(issueComments.id, sql.placeholder("commentId")),
        inArray(chatEndpoints.status, ["active", "verifying"]),
        inArray(chatConversations.state, ["active", "waiting", "completed"]),
      ),
    )
    .prepare("chat_slack_board_reply_bindings_single"),
);

/** Called only for an authenticated Board comment, in its insert transaction.
 * Provider ingress and agent-authored comments never enter this path. */
export async function mirrorSlackBoardComment(
  db: Executor,
  comment: {
    id: string;
    companyId: string;
    issueId: string;
    body: string;
    authorType?: string | null;
    authorUserId?: string | null;
    deletedAt?: unknown;
  },
  options: {
    publicationKey?: string;
    wakeAgent?: boolean;
    endpointId?: string;
    conversationId?: string;
    attachmentIds?: readonly string[];
    stageTeamsBoardFileIntent?: (
      tx: any,
      publication: typeof chatPublications.$inferSelect,
      userId: string,
      conversation: typeof chatConversations.$inferSelect,
    ) => Promise<void>;
  } = {},
) {
  if (
    comment.authorType !== "user" ||
    !comment.authorUserId ||
    comment.deletedAt
  )
    return;
  const allowedProviders: Array<"slack" | "microsoft-teams" | "telegram" | "discord"> = [
    "slack",
    "microsoft-teams",
    "telegram",
    "discord",
  ];
  if (!options.wakeAgent) {
    const experimental = await instanceSettingsService(db as Db).getExperimental();
    allowedProviders.length = 0;
    if (isChatProviderEnabled("slack", experimental)) {
      allowedProviders.push("slack");
    }
    if (isChatProviderEnabled("microsoft-teams", experimental)) {
      allowedProviders.push("microsoft-teams");
    }
    if (isChatProviderEnabled("telegram", experimental)) {
      allowedProviders.push("telegram");
    }
    if (isChatProviderEnabled("discord", experimental)) {
      allowedProviders.push("discord");
    }
    if (!allowedProviders.length) return;
  }
  const bindings = await db
    .select({ conversation: chatConversations, endpoint: chatEndpoints })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, comment.companyId),
      ),
    )
    .innerJoin(
      issues,
      and(
        eq(issues.id, chatConversations.issueId),
        eq(issues.companyId, comment.companyId),
        eq(issues.assigneeAgentId, chatEndpoints.assignedAgentId),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, comment.companyId),
        eq(chatConversations.issueId, comment.issueId),
        inArray(chatEndpoints.provider, allowedProviders),
        notInArray(chatEndpoints.status, ["archived", "revoked", "draft"]),
        ...(!options.wakeAgent
          ? [eq(chatEndpoints.publicationMode, "automatic")]
          : []),
        ...(options.endpointId
          ? [eq(chatEndpoints.id, options.endpointId)]
          : []),
        ...(options.conversationId
          ? [eq(chatConversations.id, options.conversationId)]
          : []),
        inArray(chatConversations.state, ["active", "waiting", "completed"]),
      ),
    );
  if (!bindings.length) return;
  const [user] = await db
    .select({ name: authUsers.name })
    .from(authUsers)
    .where(eq(authUsers.id, comment.authorUserId));
  const author = (user?.name ?? comment.authorUserId)
    .replace(/[\r\n*_`<>\[\]()\\]/g, " ")
    .trim()
    .slice(0, 160);
  for (const { conversation, endpoint } of bindings) {
    const isTeams = endpoint.provider === "microsoft-teams";
    const isTelegram = endpoint.provider === "telegram";
    const isDiscord = endpoint.provider === "discord";
    // mirrorSlackBoardComment runs inside issueService.addComment after issues
    // is already locked FOR UPDATE. Use non-locking MVCC snapshot reads here
    // and perform locked FOR SHARE revalidation at wakeup/transport boundaries.
    const principal = isTeams
      ? await teamsBoardAuthor(db, endpoint, comment.authorUserId)
      : isTelegram
        ? await telegramBoardAuthor(db, endpoint, comment.authorUserId)
        : isDiscord
          ? await discordBoardAuthor(db, endpoint, comment.authorUserId)
        : await slackBoardAuthor(db, endpoint, comment.authorUserId);
    if (!principal) {
      throw forbidden(
        isTeams
          ? "Link your Microsoft Teams account to this connection before sending a message to its Microsoft Teams conversation"
          : isTelegram
            ? "Link your Telegram account to this connection before sending a message to its Telegram conversation"
            : isDiscord
              ? "Link your Discord account to this connection before sending a message to its Discord thread"
            : "Link your Slack account to this connection before sending a message to its Slack thread",
      );
    }
    const actionKind = isTeams
      ? "teams_board_message"
      : isTelegram
        ? "telegram_board_message"
        : isDiscord
          ? "discord_board_message"
        : "slack_board_message";
    if (options.wakeAgent) await notifyChatActionWork(db, actionKind);
    const [receipt] = await db
      .insert(chatActions)
      .values({
        companyId: comment.companyId,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        kind: actionKind,
        providerActionId: `board-comment:${comment.id}`,
        status: options.wakeAgent ? "received" : "processed",
        payload: {
          issueId: comment.issueId,
          commentId: comment.id,
          userId: comment.authorUserId,
          principalId: principal.id,
          agentId: endpoint.assignedAgentId,
        },
      })
      .onConflictDoNothing()
      .returning();
    if (!receipt) continue;
    const publicationCreatedAt = new Date();
    await notifyChatPublicationWork(db);
    const [publication] = await db
      .insert(chatPublications)
      .values({
        companyId: comment.companyId,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        issueId: comment.issueId,
        commentId: comment.id,
        idempotencyKey:
          options.publicationKey ??
          `board-comment:${comment.id}:${endpoint.id}`,
        payload: projectSafeChatPublication({
          classification: "external",
          source: "explicit_board_send",
          text: `**${author} (via Paperclip)**\n\n${comment.body}`,
        }),
        state: "pending",
        createdAt: publicationCreatedAt,
        updatedAt: publicationCreatedAt,
      })
      .onConflictDoNothing()
      .returning();
    if (!publication) {
      throw new Error(
        isTeams
          ? "Microsoft Teams User publication identity already exists"
          : isTelegram
            ? "Telegram User publication identity already exists"
            : isDiscord
              ? "Discord User publication identity already exists"
            : "Slack User publication identity already exists",
      );
    }
    const files = await db
      .select({ id: issueAttachments.id, name: assets.originalFilename })
      .from(issueAttachments)
      .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
      .where(
        and(
          eq(issueAttachments.companyId, comment.companyId),
          eq(issueAttachments.issueId, comment.issueId),
          eq(issueAttachments.issueCommentId, comment.id),
        ),
      )
      .orderBy(asc(issueAttachments.createdAt), asc(issueAttachments.id));
    const byId = new Map(files.map((file) => [file.id, file]));
    const orderedFiles = options.attachmentIds
      ? options.attachmentIds.flatMap((id) =>
          byId.has(id) ? [byId.get(id)!] : [],
        )
      : files;
    for (const [index, file] of orderedFiles.entries()) {
      const attachmentCreatedAt = new Date(
        publicationCreatedAt.getTime() + index + 1,
      );
      await notifyChatPublicationWork(db);
      const [attachmentPublication] = await db
        .insert(chatPublications)
        .values({
          companyId: comment.companyId,
          endpointId: endpoint.id,
          conversationId: conversation.id,
          issueId: comment.issueId,
          commentId: comment.id,
          idempotencyKey: `${options.publicationKey ?? `board-comment:${comment.id}:${endpoint.id}`}:attachment:${file.id}`,
          payload: projectSafeChatPublication({
            classification: "external",
            source: "explicit_board_send",
            text: `Shared ${file.name ?? "a file"}.`,
            attachmentIds: [file.id],
          }),
          state: "pending",
          createdAt: attachmentCreatedAt,
          updatedAt: attachmentCreatedAt,
        })
        .onConflictDoNothing()
        .returning();
      if (isTeams && attachmentPublication && options.stageTeamsBoardFileIntent) {
        await options.stageTeamsBoardFileIntent(
          db,
          attachmentPublication,
          comment.authorUserId,
          conversation,
        );
      }
    }
    await logActivity(db as Db, {
      companyId: comment.companyId,
      actorType: "user",
      actorId: comment.authorUserId,
      action: "chat.publication_requested",
      entityType: "chat_publication",
      entityId: publication.id,
      issueId: comment.issueId,
      details: {
        endpointId: endpoint.id,
        conversationId: conversation.id,
        commentId: comment.id,
        source: options.wakeAgent ? "explicit_board_send" : "paperclip_comment",
      },
    });
  }
}

/** A durable mirror receipt, not task text or a context field, proves the return path. */
export async function slackBoardReplyBindings(
  db: Executor,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    commentIds: string[];
    userId: string | null;
  },
) {
  if (!input.commentIds.length || !input.userId) return [];
  const slackBindings: Array<{
    companyId: string;
    endpointId: string;
    conversationId: string;
    endpoint: typeof chatEndpoints.$inferSelect;
    principalId: string;
  }> =
    input.commentIds.length === 1
      ? await slackBoardReplyBindingsSingleCommentStatement(db).execute({
          companyId: input.companyId,
          issueId: input.issueId,
          agentId: input.agentId,
          userId: input.userId,
          commentId: input.commentIds[0]!,
        })
      : await db
          .select({
            companyId: chatActions.companyId,
            endpointId: chatActions.endpointId,
            conversationId: chatConversations.id,
            endpoint: chatEndpoints,
            principalId: sql<string>`${chatActions.payload}->>'principalId'`,
          })
          .from(chatActions)
          .innerJoin(
            issueComments,
            and(
              eq(issueComments.companyId, input.companyId),
              eq(issueComments.issueId, input.issueId),
              sql`${issueComments.id}::text = ${chatActions.payload}->>'commentId'`,
            ),
          )
          .innerJoin(
            chatConversations,
            and(
              eq(chatConversations.id, chatActions.conversationId),
              eq(chatConversations.companyId, input.companyId),
              eq(chatConversations.issueId, input.issueId),
            ),
          )
          .innerJoin(
            chatEndpoints,
            and(
              eq(chatEndpoints.id, chatActions.endpointId),
              eq(chatEndpoints.companyId, input.companyId),
              eq(chatEndpoints.provider, "slack"),
              eq(chatEndpoints.assignedAgentId, input.agentId),
            ),
          )
          .innerJoin(
            companyMemberships,
            and(
              eq(companyMemberships.companyId, input.companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, input.userId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .where(
            and(
              eq(chatActions.companyId, input.companyId),
              eq(chatActions.kind, "slack_board_message"),
              inArray(
                sql<string>`${chatActions.payload}->>'commentId'`,
                input.commentIds,
              ),
              eq(sql<string>`${chatActions.payload}->>'userId'`, input.userId),
              eq(
                sql<string>`${chatActions.payload}->>'agentId'`,
                input.agentId,
              ),
              eq(issueComments.authorType, "user"),
              eq(issueComments.authorUserId, input.userId),
              isNull(issueComments.deletedAt),
              inArray(issueComments.id, input.commentIds),
              inArray(chatEndpoints.status, ["active", "verifying"]),
              inArray(chatConversations.state, [
                "active",
                "waiting",
                "completed",
              ]),
            ),
          );
  const authorized: Array<{
    companyId: string;
    endpointId: string;
    conversationId: string;
  }> = [];
  for (const { endpoint, principalId, ...binding } of slackBindings) {
    const principal = await slackBoardAuthor(db, endpoint, input.userId);
    if (principal && principal.id === principalId) authorized.push(binding);
  }

  // Probe Teams, Telegram, and Discord Board receipts in a single set-based non-locking
  // query through chat_actions_provider_action_uq (endpoint_id, provider_action_id),
  // keeping issue_comments.id index-sargable and avoiding FOR SHARE under addComment.
  const validCommentIds = input.commentIds.filter((id) => isUuidLike(id));
  if (!validCommentIds.length) return authorized;
  const boardProviderActionIds = validCommentIds.map(
    (commentId) => `board-comment:${commentId}`,
  );
  const directProviderBindings = await db
    .select({
      companyId: chatActions.companyId,
      endpointId: chatActions.endpointId,
      conversationId: chatConversations.id,
      isDirectMessage: chatConversations.isDirectMessage,
      endpoint: chatEndpoints,
      resource: chatEndpointResources,
      receiptPrincipalId: sql<string>`${chatActions.payload}->>'principalId'`,
      linkedPrincipalId: chatExternalPrincipals.id,
    })
    .from(chatEndpoints)
    .innerJoin(
      chatActions,
      and(
        eq(chatActions.endpointId, chatEndpoints.id),
        inArray(chatActions.providerActionId, boardProviderActionIds),
      ),
    )
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.companyId, input.companyId),
        eq(issueComments.issueId, input.issueId),
        eq(
          issueComments.id,
          sql`case when (${chatActions.payload}->>'commentId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${chatActions.payload}->>'commentId')::uuid end`,
        ),
      ),
    )
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.id, chatActions.conversationId),
        eq(chatConversations.companyId, input.companyId),
        eq(chatConversations.issueId, input.issueId),
      ),
    )
    .leftJoin(
      chatEndpointResources,
      and(
        eq(chatEndpointResources.companyId, input.companyId),
        eq(chatEndpointResources.endpointId, chatEndpoints.id),
        eq(chatEndpointResources.id, chatConversations.resourceId),
      ),
    )
    .innerJoin(
      companyMemberships,
      and(
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, input.userId),
        eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      ),
    )
    .innerJoin(
      chatIdentityLinks,
      and(
        eq(chatIdentityLinks.companyId, input.companyId),
        eq(chatIdentityLinks.endpointId, chatEndpoints.id),
        eq(chatIdentityLinks.paperclipUserId, input.userId),
        eq(chatIdentityLinks.status, "linked"),
        isNull(chatIdentityLinks.revokedAt),
      ),
    )
    .innerJoin(
      chatExternalPrincipals,
      and(
        eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        eq(chatExternalPrincipals.companyId, input.companyId),
        eq(chatExternalPrincipals.provider, chatEndpoints.provider),
        eq(chatExternalPrincipals.providerAccountId, chatEndpoints.providerAccountId),
        eq(chatExternalPrincipals.isBot, false),
      ),
    )
    .where(
      and(
        eq(chatEndpoints.companyId, input.companyId),
        inArray(chatEndpoints.provider, ["microsoft-teams", "telegram", "discord"]),
        eq(chatEndpoints.assignedAgentId, input.agentId),
        inArray(chatEndpoints.status, ["active", "verifying"]),
        eq(chatActions.companyId, input.companyId),
        or(
          and(
            eq(chatEndpoints.provider, "microsoft-teams"),
            eq(chatActions.kind, "teams_board_message"),
          ),
          and(
            eq(chatEndpoints.provider, "telegram"),
            eq(chatActions.kind, "telegram_board_message"),
          ),
          and(
            eq(chatEndpoints.provider, "discord"),
            eq(chatActions.kind, "discord_board_message"),
          ),
        ),
        ne(chatActions.status, "cancelled"),
        inArray(
          sql<string>`${chatActions.payload}->>'commentId'`,
          validCommentIds,
        ),
        eq(sql<string>`${chatActions.payload}->>'userId'`, input.userId),
        eq(sql<string>`${chatActions.payload}->>'agentId'`, input.agentId),
        eq(issueComments.authorType, "user"),
        eq(issueComments.authorUserId, input.userId),
        isNull(issueComments.deletedAt),
        inArray(issueComments.id, validCommentIds),
        inArray(chatConversations.state, ["active", "waiting", "completed"]),
      ),
    );
  const linkedPrincipalsByEndpoint = new Map<string, Set<string>>();
  for (const row of directProviderBindings) {
    let principals = linkedPrincipalsByEndpoint.get(row.endpointId);
    if (!principals) {
      principals = new Set<string>();
      linkedPrincipalsByEndpoint.set(row.endpointId, principals);
    }
    principals.add(row.linkedPrincipalId);
  }
  const seenDirectProviderBindings = new Set<string>();
  for (const candidate of directProviderBindings) {
    if (linkedPrincipalsByEndpoint.get(candidate.endpointId)?.size !== 1) {
      continue;
    }
    if (candidate.linkedPrincipalId !== candidate.receiptPrincipalId) {
      continue;
    }
    const reachAllowed = candidate.isDirectMessage
      ? candidate.endpoint.allowDirectMessages
      : nonDirectDestinationAllowed(candidate.endpoint, candidate.resource);
    if (!reachAllowed) {
      continue;
    }
    const dedupKey = `${candidate.endpointId}:${candidate.conversationId}`;
    if (seenDirectProviderBindings.has(dedupKey)) continue;
    seenDirectProviderBindings.add(dedupKey);
    authorized.push({
      companyId: candidate.companyId,
      endpointId: candidate.endpointId,
      conversationId: candidate.conversationId,
    });
  }
  return authorized;
}

export const mirrorExternalBoardComment = mirrorSlackBoardComment;
export const externalBoardReplyBindings = slackBoardReplyBindings;
