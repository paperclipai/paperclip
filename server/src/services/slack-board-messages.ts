import { notifyChatPublicationWork, notifyChatActionWork } from "./chat-work-notifications.js";
import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import {
  assets,
  issueAttachments,
  authUsers,
  chatActions,
  chatConversations,
  chatEndpoints,
  chatPublications,
  companyMemberships,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { projectSafeChatPublication } from "./chat-publication-projection.js";
import { logActivity } from "./activity-log.js";
import { instanceSettingsService } from "./instance-settings.js";
import { slackBoardAuthor } from "./slack-board-authority.js";
import {
  teamsBoardAuthor,
  teamsDestinationReachAllowed,
} from "./chat-channels/microsoft-teams/board-authority.js";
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
  const allowedProviders: Array<"slack" | "microsoft-teams"> = ["slack", "microsoft-teams"];
  if (!options.wakeAgent) {
    const experimental = (await instanceSettingsService(
      db as Db,
    ).getExperimental()) as unknown as Record<string, unknown> & {
      enableChatConnectors: boolean;
    };
    allowedProviders.length = 0;
    if (experimental.enableChatConnectors || experimental.enableSlackbot === true) {
      allowedProviders.push("slack");
    }
    if (
      Boolean(
        experimental.enableMicrosoftTeamsBot ?? experimental.enableChatConnectors,
      )
    ) {
      allowedProviders.push("microsoft-teams");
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
    let activeEndpoint = endpoint;
    if (isTeams) {
      const [locked] = await db
        .select()
        .from(chatEndpoints)
        .where(
          and(
            eq(chatEndpoints.id, endpoint.id),
            eq(chatEndpoints.companyId, comment.companyId),
          ),
        )
        .for("share")
        .limit(1);
      if (
        !locked ||
        ["archived", "revoked", "draft"].includes(locked.status) ||
        locked.assignedAgentId !== endpoint.assignedAgentId
      ) {
        continue;
      }
      activeEndpoint = locked;
    }
    const principal = isTeams
      ? await teamsBoardAuthor(db, activeEndpoint, comment.authorUserId)
      : await slackBoardAuthor(db, activeEndpoint, comment.authorUserId);
    if (!principal) {
      throw forbidden(
        isTeams
          ? "Link your Microsoft Teams account to this connection before sending a message to its Microsoft Teams conversation"
          : "Link your Slack account to this connection before sending a message to its Slack thread",
      );
    }
    const actionKind = isTeams ? "teams_board_message" : "slack_board_message";
    if (options.wakeAgent) await notifyChatActionWork(db, actionKind);
    const [receipt] = await db
      .insert(chatActions)
      .values({
        companyId: comment.companyId,
        endpointId: activeEndpoint.id,
        conversationId: conversation.id,
        kind: actionKind,
        providerActionId: `board-comment:${comment.id}`,
        status: options.wakeAgent ? "received" : "processed",
        payload: {
          issueId: comment.issueId,
          commentId: comment.id,
          userId: comment.authorUserId,
          principalId: principal.id,
          agentId: activeEndpoint.assignedAgentId,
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
        endpointId: activeEndpoint.id,
        conversationId: conversation.id,
        issueId: comment.issueId,
        commentId: comment.id,
        idempotencyKey:
          options.publicationKey ??
          `board-comment:${comment.id}:${activeEndpoint.id}`,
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
          endpointId: activeEndpoint.id,
          conversationId: conversation.id,
          issueId: comment.issueId,
          commentId: comment.id,
          idempotencyKey: `${options.publicationKey ?? `board-comment:${comment.id}:${activeEndpoint.id}`}:attachment:${file.id}`,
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
        endpointId: activeEndpoint.id,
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

  // Probe Teams Board receipts through chat_actions_provider_action_uq
  // (endpoint_id, provider_action_id) so reply lookup never scans chat_actions.
  const teamsProviderActionIds = input.commentIds.map(
    (commentId) => `board-comment:${commentId}`,
  );
  const teamsBindings = await db
    .select({
      companyId: chatActions.companyId,
      endpointId: chatActions.endpointId,
      conversationId: chatConversations.id,
      isDirectMessage: chatConversations.isDirectMessage,
      resourceId: chatConversations.resourceId,
      principalId: sql<string>`${chatActions.payload}->>'principalId'`,
    })
    .from(chatEndpoints)
    .innerJoin(
      chatActions,
      and(
        eq(chatActions.endpointId, chatEndpoints.id),
        inArray(chatActions.providerActionId, teamsProviderActionIds),
      ),
    )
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
    .where(
      and(
        eq(chatEndpoints.companyId, input.companyId),
        eq(chatEndpoints.provider, "microsoft-teams"),
        eq(chatEndpoints.assignedAgentId, input.agentId),
        inArray(chatEndpoints.status, ["active", "verifying"]),
        eq(chatActions.companyId, input.companyId),
        eq(chatActions.kind, "teams_board_message"),
        ne(chatActions.status, "cancelled"),
        eq(sql<string>`${chatActions.payload}->>'userId'`, input.userId),
        eq(sql<string>`${chatActions.payload}->>'agentId'`, input.agentId),
        eq(issueComments.authorType, "user"),
        eq(issueComments.authorUserId, input.userId),
        isNull(issueComments.deletedAt),
        inArray(issueComments.id, input.commentIds),
        inArray(chatConversations.state, ["active", "waiting", "completed"]),
      ),
    );
  for (const candidate of teamsBindings) {
    const [lockedEndpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(
        and(
          eq(chatEndpoints.id, candidate.endpointId),
          eq(chatEndpoints.companyId, input.companyId),
        ),
      )
      .for("share")
      .limit(1);
    if (
      !lockedEndpoint ||
      lockedEndpoint.provider !== "microsoft-teams" ||
      lockedEndpoint.assignedAgentId !== input.agentId ||
      !["active", "verifying"].includes(lockedEndpoint.status)
    ) {
      continue;
    }
    if (
      !(await teamsDestinationReachAllowed(db, lockedEndpoint, {
        isDirectMessage: candidate.isDirectMessage,
        resourceId: candidate.resourceId,
      }))
    ) {
      continue;
    }
    const principal = await teamsBoardAuthor(db, lockedEndpoint, input.userId);
    if (principal && principal.id === candidate.principalId) {
      authorized.push({
        companyId: candidate.companyId,
        endpointId: candidate.endpointId,
        conversationId: candidate.conversationId,
      });
    }
  }
  return authorized;
}

export const mirrorExternalBoardComment = mirrorSlackBoardComment;
export const externalBoardReplyBindings = slackBoardReplyBindings;
