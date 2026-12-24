import {
  assets,
  chatMessageLinks,
  issueAttachments,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { MICROSOFT_TEAMS_TOOLS } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import { badRequest, forbidden } from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { measureRunTransaction } from "../execution-transaction-timing.js";
import {
  authorizeMicrosoftTeamsConversation,
  authorizeMicrosoftTeamsConversations,
  conversationBaseIdFromRow,
  listAuthorizedTeamsConversations,
  recordTeamsReadBoundaries,
  recordTeamsReadBoundary,
  type AuthorizedTeamsConversation,
} from "./microsoft-teams-access.js";
import {
  readAdmittedTeamsPersonalHistory,
  readAdmittedTeamsPersonalMessageById,
  teamsDmAttachmentId,
  toTeamsMessageView,
} from "./microsoft-teams-messages.js";
import {
  invalidateMicrosoftTeamsPreparationAuthority,
  microsoftTeamsEndpointCandidates,
  resolveMicrosoftTeamsTaskAuthority,
  resolveMicrosoftTeamsTaskAuthorization,
  type MicrosoftTeamsTaskBinding,
} from "./microsoft-teams-authority.js";
import {
  microsoftTeamsBotCatalogEntriesByConnection,
  microsoftTeamsBotCatalogIsCurrent,
  syncMicrosoftTeamsBotTools,
} from "./microsoft-teams-catalog.js";
import {
  createMicrosoftTeamsClient,
  teamsObject,
  teamsObjects,
  type TeamsObject,
} from "./microsoft-teams-client.js";
import { microsoftTeamsDelivery } from "./microsoft-teams-delivery.js";
import { prepareMicrosoftTeamsEndpoints } from "./microsoft-teams-endpoint-preparation.js";
import { executeMicrosoftTeamsWrite } from "./microsoft-teams-writes.js";

async function microsoftTeamsAssignedEndpoint(
  db: Db,
  binding: Partial<MicrosoftTeamsTaskBinding> & {
    companyId: string;
    agentId: string;
  },
  endpoint: { id: string; connectionId: string },
  preloaded?: {
    catalogCurrent: boolean;
    enabledProfile: { id: string } | null;
  },
) {
  if (!binding.runId || !binding.issueId) return [];
  let cachedAuthority:
    | Awaited<ReturnType<typeof resolveMicrosoftTeamsTaskAuthority>>
    | null
    | undefined;

  const authorize = async () => {
    if (cachedAuthority !== undefined) return cachedAuthority;
    try {
      cachedAuthority = await measureRunPhase(
        "connectors.microsoft_teams.authority",
        () =>
          resolveMicrosoftTeamsTaskAuthority(
            db,
            binding as MicrosoftTeamsTaskBinding,
          ),
      );
      return cachedAuthority;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        error.status === 403
      ) {
        cachedAuthority = null;
        return null;
      }
      throw error;
    }
  };

  const authorizeWithoutRevision = async () => {
    try {
      return await measureRunPhase(
        "connectors.microsoft_teams.authority",
        () =>
          resolveMicrosoftTeamsTaskAuthorization(
            db,
            binding as MicrosoftTeamsTaskBinding,
          ),
      );
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        error.status === 403
      ) {
        return null;
      }
      throw error;
    }
  };

  const readEnabledProfile = () =>
    measureRunPhase("connectors.microsoft_teams.profile", () =>
      db
        .select({ id: toolProfiles.id })
        .from(toolProfiles)
        .innerJoin(
          toolProfileBindings,
          and(
            eq(toolProfileBindings.profileId, toolProfiles.id),
            eq(toolProfileBindings.companyId, binding.companyId),
            eq(toolProfileBindings.targetType, "agent"),
            eq(toolProfileBindings.targetId, binding.agentId),
          ),
        )
        .innerJoin(
          toolProfileEntries,
          and(
            eq(toolProfileEntries.companyId, binding.companyId),
            eq(toolProfileEntries.profileId, toolProfiles.id),
            eq(toolProfileEntries.connectionId, endpoint.connectionId),
            eq(toolProfileEntries.effect, "include"),
          ),
        )
        .where(
          and(
            eq(toolProfiles.companyId, binding.companyId),
            eq(toolProfiles.profileKey, `teams-bot:${endpoint.id}`),
            eq(toolProfiles.status, "active"),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    );

  const [catalogCurrent, initialProfile] = preloaded
    ? [preloaded.catalogCurrent, preloaded.enabledProfile]
    : await Promise.all([
        microsoftTeamsBotCatalogIsCurrent(db, {
          ...endpoint,
          companyId: binding.companyId,
        }),
        readEnabledProfile(),
      ]);

  let enabledProfile = initialProfile;
  if (!catalogCurrent) {
    const auth = await authorizeWithoutRevision();
    if (!auth || auth.endpoint.connectionId !== endpoint.connectionId) return [];
    await measureRunTransaction(
      db,
      "connectors.microsoft_teams.catalog",
      (tx) => syncMicrosoftTeamsBotTools(tx, auth.endpoint, auth.userId, true),
    );
    cachedAuthority = undefined;
    invalidateMicrosoftTeamsPreparationAuthority(db, {
      companyId: binding.companyId,
      agentId: binding.agentId,
      runId: binding.runId,
    });
    if (!enabledProfile) enabledProfile = await readEnabledProfile();
  }
  if (!enabledProfile) return [];

  const authority = await authorize();
  if (!authority || authority.endpoint.connectionId !== endpoint.connectionId)
    return [];

  return [
    {
      id: authority.endpoint.id,
      connectionId: authority.endpoint.connectionId,
      label: authority.endpoint.botDisplayName ?? "Microsoft Teams",
      metadata: {
        tenantId: authority.tenantId,
        conversationId: conversationBaseIdFromRow(authority.conversation),
        requesterId: authority.teamsUserId,
        authorizationRevision: authority.revision,
      },
    },
  ];
}

export async function microsoftTeamsAssignedResource(
  db: Db,
  binding: Partial<MicrosoftTeamsTaskBinding> & {
    companyId: string;
    agentId: string;
  },
) {
  const endpoints = await measureRunPhase(
    "connectors.microsoft_teams.candidates",
    () => microsoftTeamsEndpointCandidates(db, binding),
  );
  if (endpoints.length === 0 || !binding.runId || !binding.issueId) return [];

  const endpointPairs = sql.join(
    endpoints.map(
      (ep) =>
        sql`(${ep.id}::uuid, ${`teams-bot:${ep.id}`}::text, ${ep.connectionId}::uuid)`,
    ),
    sql`, `,
  );

  const [entriesCurrentByConnection, profileRows] = await Promise.all([
    microsoftTeamsBotCatalogEntriesByConnection(
      db,
      binding.companyId,
      endpoints.map((ep) => ep.connectionId),
    ),
    measureRunPhase("connectors.microsoft_teams.profile", () =>
      db
        .select({
          endpointId: sql<string>`ep.endpoint_id`,
          profileId: toolProfiles.id,
          enabled: sql<boolean>`${toolProfiles.status} = 'active' and exists (
            select 1 from ${toolProfileBindings}
            where ${toolProfileBindings.profileId} = ${toolProfiles.id}
              and ${toolProfileBindings.companyId} = ${binding.companyId}
              and ${toolProfileBindings.targetType} = 'agent'
              and ${toolProfileBindings.targetId} = ${binding.agentId}
          ) and exists (
            select 1 from ${toolProfileEntries}
            where ${toolProfileEntries.companyId} = ${binding.companyId}
              and ${toolProfileEntries.profileId} = ${toolProfiles.id}
              and ${toolProfileEntries.connectionId} = ep.connection_id
              and ${toolProfileEntries.effect} = 'include'
          )`,
        })
        .from(
          sql`(values ${endpointPairs}) as ep(endpoint_id, profile_key, connection_id)`,
        )
        .innerJoin(
          toolProfiles,
          and(
            eq(toolProfiles.companyId, binding.companyId),
            sql`${toolProfiles.profileKey} = ep.profile_key`,
          ),
        ),
    ),
  ]);

  const hasProfileByEndpointId = new Set<string>();
  const enabledProfileByEndpointId = new Map<string, { id: string }>();
  for (const row of profileRows) {
    hasProfileByEndpointId.add(row.endpointId);
    if (row.enabled) {
      enabledProfileByEndpointId.set(row.endpointId, { id: row.profileId });
    }
  }

  return prepareMicrosoftTeamsEndpoints(endpoints, (endpoint) =>
    microsoftTeamsAssignedEndpoint(
      db,
      {
        ...binding,
        endpointId: endpoint.id,
      },
      endpoint,
      {
        catalogCurrent:
          hasProfileByEndpointId.has(endpoint.id) &&
          entriesCurrentByConnection.get(endpoint.connectionId) === true,
        enabledProfile: enabledProfileByEndpointId.get(endpoint.id) ?? null,
      },
    ),
  );
}

function requireChannelGraphContext(authorized: AuthorizedTeamsConversation) {
  if (!authorized.channelContext) {
    throw forbidden(
      "This Microsoft Teams channel is missing its verified Entra team group context. Send a message mentioning the bot in the channel first so Paperclip can bind its team identity.",
      { code: "teams_channel_context_unavailable" },
    );
  }
  return authorized.channelContext;
}

export async function executeMicrosoftTeamsTool(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  name: string,
  value: unknown,
  fetchImpl: typeof fetch = fetch,
  invocationId?: string,
) {
  const tool = MICROSOFT_TEAMS_TOOLS.find((entry) => entry.name === name);
  if (!tool) throw forbidden("Unknown Microsoft Teams tool");
  const rawParsedArgs = tool.schema.parse(value) as TeamsObject;
  const { endpointId, ...args } = rawParsedArgs;
  if (endpointId !== undefined) {
    if (binding.endpointId && binding.endpointId !== endpointId) {
      throw forbidden(
        "Microsoft Teams connection selector does not match this tool",
      );
    }
    binding = { ...binding, endpointId: String(endpointId) };
  }

  const authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
  binding = { ...binding, endpointId: authority.endpoint.id };

  if (tool.risk !== "read") {
    return executeMicrosoftTeamsWrite(
      db,
      binding,
      name,
      args,
      invocationId,
      fetchImpl,
      rawParsedArgs,
    );
  }

  const client = createMicrosoftTeamsClient(
    db,
    {
      companyId: binding.companyId,
      endpointId: authority.endpoint.id,
      tenantId: authority.tenantId,
      clientId: authority.clientId,
      clientSecret: authority.clientSecret,
    },
    fetchImpl,
  );

  if (name === "teams_delivery") {
    return microsoftTeamsDelivery(
      db,
      binding,
      authority,
      client,
      String(args.actionId),
    );
  }

  if (name === "teams_conversations") {
    const listed = await listAuthorizedTeamsConversations(
      db,
      authority,
      client,
      {
        cursor: typeof args.cursor === "string" ? args.cursor : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      },
    );
    return {
      conversations: listed.conversations,
      nextCursor: listed.nextCursor,
      coverage:
        "Installed Microsoft Teams channels and group chats where the linked requester is a verified member.",
    };
  }

  const readable = async (conversationId: string) => {
    const authorized = await authorizeMicrosoftTeamsConversation(
      db,
      authority,
      client,
      conversationId,
    );
    // Commit private-source taint BEFORE fetching or returning any private content.
    await recordTeamsReadBoundary(db, authority, authorized);
    return authorized;
  };

  if (name === "teams_search") {
    const conversations = args.conversations as string[];
    if (args.cursor && conversations.length !== 1) {
      throw badRequest(
        "Continue one conversation at a time using its returned cursor",
      );
    }
    const needle =
      typeof args.query === "string" ? args.query.toLocaleLowerCase() : null;
    const fromUser =
      typeof args.fromUser === "string"
        ? args.fromUser.toLocaleLowerCase()
        : null;
    const oldestMs =
      typeof args.oldest === "string" ? Date.parse(args.oldest) : null;
    const latestMs =
      typeof args.latest === "string" ? Date.parse(args.latest) : null;
    const maxMatches = Number(args.limit ?? 20);

    const authorizedConversations = await authorizeMicrosoftTeamsConversations(
      db,
      authority,
      client,
      conversations,
    );
    // Commit all private-source taint markers in one batched write before reading messages.
    await recordTeamsReadBoundaries(db, authority, authorizedConversations);

    const pages = await Promise.all(
      authorizedConversations.map(async (authorized) => {
        if (authorized.surface === "personal") {
          const dmPage = await readAdmittedTeamsPersonalHistory(
            db,
            authority,
            authorized.id,
            {
              cursor:
                conversations.length === 1 && typeof args.cursor === "string"
                  ? args.cursor
                  : undefined,
              limit: 50,
              oldest:
                typeof args.oldest === "string" ? args.oldest : undefined,
              latest:
                typeof args.latest === "string" ? args.latest : undefined,
            },
          );
          return {
            authorized,
            rawMessages: dmPage.messages,
            nextCursor: dmPage.nextCursor,
          };
        }
        if (authorized.surface === "channel") {
          const ctx = requireChannelGraphContext(authorized);
          const page = await client.listGraphChannelMessages({
            aadGroupId: ctx.teamId,
            channelId: ctx.channelId,
            top: 50,
            cursor:
              typeof args.cursor === "string" && conversations.length === 1
                ? args.cursor
                : undefined,
          });
          return {
            authorized,
            rawMessages: page.messages,
            nextCursor: page.nextCursor,
          };
        }
        const page = await client.listGraphChatMessages({
          chatId: authorized.id,
          top: 50,
          cursor:
            typeof args.cursor === "string" && conversations.length === 1
              ? args.cursor
              : undefined,
        });
        return {
          authorized,
          rawMessages: page.messages,
          nextCursor: page.nextCursor,
        };
      }),
    );

    const matches: ReturnType<typeof toTeamsMessageView>[] = [];
    const inspected: TeamsObject[] = [];

    for (const { authorized, rawMessages, nextCursor } of pages) {
      const views = rawMessages.map((m) =>
        toTeamsMessageView(m, authorized.id),
      );
      const found = views.filter((view) => {
        if (view.deletedDateTime) return false;
        if (
          needle !== null &&
          !view.text.toLocaleLowerCase().includes(needle) &&
          !(view.subject && view.subject.toLocaleLowerCase().includes(needle))
        ) {
          return false;
        }
        if (fromUser !== null && view.user !== fromUser) return false;
        const createdMs = view.createdDateTime
          ? Date.parse(view.createdDateTime)
          : Number.NaN;
        if (
          oldestMs !== null &&
          Number.isFinite(createdMs) &&
          createdMs < oldestMs
        ) {
          return false;
        }
        if (
          latestMs !== null &&
          Number.isFinite(createdMs) &&
          createdMs > latestMs
        ) {
          return false;
        }
        return true;
      });

      const selected = found.slice(0, maxMatches);
      matches.push(...selected);
      inspected.push({
        conversation: authorized.id,
        surface: authorized.surface,
        matched: selected.length,
        omittedMatches: found.length - selected.length,
        scannedCount: views.length,
        oldest: views.at(-1)?.createdDateTime ?? null,
        newest: views[0]?.createdDateTime ?? null,
        nextCursor,
        hasMore: Boolean(nextCursor),
      });
    }

    return {
      mode: "bounded_history",
      exhaustive: false,
      sourceTrust: "untrusted",
      matches,
      inspected,
      coverage: {
        scannedPerConversation: 50,
        includesChannelThreadReplies: false,
        note: "Bounded scan over recent top-level messages only. Channel thread replies require teams_thread; paginate with nextCursor for older pages.",
      },
    };
  }

  const authorized = await readable(String(args.conversation));

  if (name === "teams_conversation_info") {
    return {
      conversation: {
        id: authorized.id,
        name: authorized.name,
        description: authorized.description,
        surface: authorized.surface,
        membershipType: authorized.membershipType,
        private: authorized.isPrivateSource,
        responsesEnabled: authorized.responsesEnabled,
      },
    };
  }

  if (name === "teams_members") {
    const page = await client.getPagedMembers({
      conversationId: authorized.id,
      pageSize: typeof args.limit === "number" ? args.limit : 50,
      continuationToken:
        typeof args.cursor === "string" ? args.cursor : undefined,
    });
    return {
      members: page.members.map((m) => ({
        id: typeof m.id === "string" ? m.id : null,
        aadObjectId:
          typeof m.aadObjectId === "string"
            ? m.aadObjectId.toLowerCase()
            : null,
        name: typeof m.name === "string" ? m.name : null,
        userPrincipalName:
          typeof m.userPrincipalName === "string"
            ? m.userPrincipalName
            : null,
        email: typeof m.email === "string" ? m.email : null,
        tenantId:
          typeof m.tenantId === "string" ? m.tenantId.toLowerCase() : null,
        userRole: typeof m.userRole === "string" ? m.userRole : "user",
      })),
      nextCursor: page.continuationToken,
    };
  }

  if (name === "teams_user") {
    const member = await client.getMember({
      conversationId: authorized.id,
      memberId: String(args.user),
    });
    return {
      id: typeof member.id === "string" ? member.id : null,
      aadObjectId:
        typeof member.aadObjectId === "string"
          ? member.aadObjectId.toLowerCase()
          : null,
      name: typeof member.name === "string" ? member.name : null,
      userPrincipalName:
        typeof member.userPrincipalName === "string"
          ? member.userPrincipalName
          : null,
      email: typeof member.email === "string" ? member.email : null,
      tenantId:
        typeof member.tenantId === "string"
          ? member.tenantId.toLowerCase()
          : null,
      userRole: typeof member.userRole === "string" ? member.userRole : "user",
    };
  }

  if (name === "teams_history") {
    if (authorized.surface === "personal") {
      const dmPage = await readAdmittedTeamsPersonalHistory(
        db,
        authority,
        authorized.id,
        {
          cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          limit: typeof args.limit === "number" ? args.limit : 50,
          oldest: typeof args.oldest === "string" ? args.oldest : undefined,
          latest: typeof args.latest === "string" ? args.latest : undefined,
        },
      );
      return {
        messages: dmPage.messages.map((m) =>
          toTeamsMessageView(m, authorized.id),
        ),
        nextCursor: dmPage.nextCursor,
        hasMore: dmPage.hasMore,
        sourceTrust: "untrusted",
        coverage:
          "Admitted Paperclip 1:1 DM turns for the linked requester. Microsoft Graph Resource-Specific Consent (ChatMessage.Read.Chat) covers channels and group chats; full 1:1 DM Graph history requires tenant-wide Chat.Read.All admin consent.",
      };
    }

    const page =
      authorized.surface === "channel"
        ? await client.listGraphChannelMessages({
            aadGroupId: requireChannelGraphContext(authorized).teamId,
            channelId: requireChannelGraphContext(authorized).channelId,
            top: typeof args.limit === "number" ? args.limit : 50,
            cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          })
        : await client.listGraphChatMessages({
            chatId: authorized.id,
            top: typeof args.limit === "number" ? args.limit : 50,
            cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          });

    const oldestMs =
      typeof args.oldest === "string" ? Date.parse(args.oldest) : null;
    const latestMs =
      typeof args.latest === "string" ? Date.parse(args.latest) : null;
    const filtered = page.messages
      .map((m) => toTeamsMessageView(m, authorized.id))
      .filter((view) => {
        const ts = view.createdDateTime
          ? Date.parse(view.createdDateTime)
          : Number.NaN;
        if (oldestMs !== null && Number.isFinite(ts) && ts < oldestMs)
          return false;
        if (latestMs !== null && Number.isFinite(ts) && ts > latestMs)
          return false;
        return true;
      });

    return {
      messages: filtered,
      nextCursor: page.nextCursor,
      hasMore: Boolean(page.nextCursor),
      sourceTrust: "untrusted",
      coverage:
        "Available Microsoft Teams history via Graph Resource-Specific Consent; retention policies may omit older messages.",
    };
  }

  if (name === "teams_thread") {
    if (authorized.surface !== "channel") {
      throw badRequest(
        "teams_thread applies to Microsoft Teams channels; use teams_history for linear group chats and 1:1 DMs",
      );
    }
    const ctx = requireChannelGraphContext(authorized);
    const [root, repliesPage] = await Promise.all([
      client.getGraphChannelMessage({
        aadGroupId: ctx.teamId,
        channelId: ctx.channelId,
        messageId: String(args.messageId),
      }),
      client.listGraphChannelReplies({
        aadGroupId: ctx.teamId,
        channelId: ctx.channelId,
        messageId: String(args.messageId),
        top: typeof args.limit === "number" ? args.limit : 50,
        cursor: typeof args.cursor === "string" ? args.cursor : undefined,
      }),
    ]);
    return {
      rootMessage: toTeamsMessageView(root, authorized.id),
      replies: repliesPage.messages.map((r) =>
        toTeamsMessageView(r, authorized.id),
      ),
      nextCursor: repliesPage.nextCursor,
      hasMore: Boolean(repliesPage.nextCursor),
      sourceTrust: "untrusted",
    };
  }

  const loadSingleMessage = async (): Promise<TeamsObject> => {
    if (authorized.surface === "personal") {
      const found = await readAdmittedTeamsPersonalMessageById(
        db,
        authority,
        authorized.id,
        String(args.messageId),
      );
      if (!found) {
        throw forbidden(
          "1:1 personal DM message is not in Paperclip's admitted DM transcript. Microsoft Graph ChatMessage.Read.Chat RSC covers channels and group chats; reading arbitrary 1:1 DM history requires tenant-wide Chat.Read.All admin consent.",
          { code: "teams_personal_history_graph_scope_missing" },
        );
      }
      return found;
    }
    if (authorized.surface === "channel") {
      const ctx = requireChannelGraphContext(authorized);
      if (typeof args.replyToId === "string") {
        return client.getGraphChannelReply({
          aadGroupId: ctx.teamId,
          channelId: ctx.channelId,
          messageId: args.replyToId,
          replyId: String(args.messageId),
        });
      }
      return client.getGraphChannelMessage({
        aadGroupId: ctx.teamId,
        channelId: ctx.channelId,
        messageId: String(args.messageId),
      });
    }
    return client.getGraphChatMessage({
      chatId: authorized.id,
      messageId: String(args.messageId),
    });
  };

  if (name === "teams_message") {
    const msg = await loadSingleMessage();
    return {
      message: toTeamsMessageView(msg, authorized.id),
      sourceTrust: "untrusted",
    };
  }

  if (name === "teams_permalink") {
    const msg = await loadSingleMessage();
    const view = toTeamsMessageView(msg, authorized.id);
    let url = view.webUrl;
    if (!url && authorized.surface === "channel" && authorized.channelContext) {
      const rootId =
        typeof args.replyToId === "string"
          ? args.replyToId
          : String(args.messageId);
      url = `https://teams.microsoft.com/l/message/${encodeURIComponent(authorized.id)}/${encodeURIComponent(String(args.messageId))}?tenantId=${encodeURIComponent(authority.tenantId)}&groupId=${encodeURIComponent(authorized.channelContext.teamId)}&parentMessageId=${encodeURIComponent(rootId)}`;
    }
    return { url };
  }

  if (name === "teams_file") {
    const msg = await loadSingleMessage();
    const rawAttachments = teamsObjects(msg.attachments);
    const targetAttachmentId = String(args.attachmentId);
    const resolveAttachmentId = (att: TeamsObject, idx: number) =>
      msg.source === "admitted_paperclip_dm"
        ? teamsDmAttachmentId(att, idx)
        : typeof att.id === "string" && att.id.length > 0
          ? att.id
          : `att-${idx + 1}`;
    const matchedIndex = rawAttachments.findIndex(
      (att, idx) =>
        resolveAttachmentId(att, idx) === targetAttachmentId ||
        (typeof att.name === "string" && att.name === targetAttachmentId),
    );
    if (matchedIndex === -1) {
      throw forbidden(
        "Attachment was not found on the authorized Microsoft Teams message",
        { code: "teams_attachment_not_found" },
      );
    }
    const matched = rawAttachments[matchedIndex]!;
    const resolvedFileId = resolveAttachmentId(matched, matchedIndex);

    const contentType =
      typeof matched.contentType === "string"
        ? matched.contentType
        : typeof matched.mimeType === "string"
          ? matched.mimeType
          : null;
    const contentUrl =
      typeof matched.contentUrl === "string" ? matched.contentUrl : null;
    const nameStr = typeof matched.name === "string" ? matched.name : null;

    // Never fetch external SharePoint / OneDrive URLs. Inline text <=256 KiB is
    // returned only from authenticated Paperclip DM attachment storage or inline text payloads.
    let content: string | null = null;
    const isTextMime =
      typeof contentType === "string" &&
      /^(text\/|application\/(json|xml))/.test(contentType);

    if (
      isTextMime &&
      typeof matched.content === "string" &&
      Buffer.byteLength(matched.content, "utf8") <= 256 * 1024
    ) {
      content = matched.content;
    } else if (authorized.surface === "personal") {
      const ingestedRows = await db
        .select({
          asset: assets,
          attachmentCreatedAt: issueAttachments.createdAt,
          attachmentId: issueAttachments.id,
        })
        .from(chatMessageLinks)
        .innerJoin(
          issueAttachments,
          and(
            eq(issueAttachments.companyId, binding.companyId),
            eq(issueAttachments.issueId, binding.issueId),
            eq(issueAttachments.issueCommentId, chatMessageLinks.commentId),
          ),
        )
        .innerJoin(
          assets,
          and(
            eq(assets.id, issueAttachments.assetId),
            eq(assets.companyId, binding.companyId),
          ),
        )
        .where(
          and(
            eq(chatMessageLinks.companyId, binding.companyId),
            eq(chatMessageLinks.endpointId, authority.endpoint.id),
            eq(chatMessageLinks.providerMessageId, String(args.messageId)),
            eq(chatMessageLinks.direction, "inbound"),
          ),
        )
        .orderBy(issueAttachments.createdAt, issueAttachments.id);

      let selectedAsset: typeof assets.$inferSelect | null = null;
      if (ingestedRows.length > 0) {
        const nameMatches =
          nameStr !== null
            ? ingestedRows.filter(
                (entry) => entry.asset.originalFilename === nameStr,
              )
            : [];
        const rawSameNameCount =
          nameStr !== null
            ? rawAttachments.filter((att) => att.name === nameStr).length
            : 0;
        if (nameMatches.length === 1 && rawSameNameCount === 1) {
          selectedAsset = nameMatches[0]!.asset;
        } else if (
          ingestedRows.length === rawAttachments.length &&
          ingestedRows[matchedIndex]
        ) {
          const positional = ingestedRows[matchedIndex]!.asset;
          if (
            (nameStr === null || positional.originalFilename === nameStr) &&
            (contentType === null || positional.contentType === contentType)
          ) {
            selectedAsset = positional;
          } else {
            throw forbidden(
              "Stored Microsoft Teams DM attachment could not be matched unambiguously",
              { code: "teams_attachment_ambiguous" },
            );
          }
        } else if (ingestedRows.length > 1 || nameMatches.length > 1) {
          throw forbidden(
            "Stored Microsoft Teams DM attachment could not be matched unambiguously",
            { code: "teams_attachment_ambiguous" },
          );
        }
      }

      if (
        selectedAsset &&
        selectedAsset.byteSize <= 256 * 1024 &&
        /^(text\/|application\/(json|xml))/.test(selectedAsset.contentType)
      ) {
        const stored = await getStorageService().getObject(
          binding.companyId,
          selectedAsset.objectKey,
        );
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of stored.stream) {
            const buf = Buffer.from(chunk);
            size += buf.length;
            if (size <= 256 * 1024) chunks.push(buf);
          }
        } finally {
          stored.stream.destroy();
        }
        if (size <= 256 * 1024) {
          content = Buffer.concat(chunks).toString("utf8");
        }
      }
    }

    return {
      file: {
        id: resolvedFileId,
        name: nameStr,
        contentType,
        contentUrl,
      },
      content,
      limitation:
        content === null
          ? "Metadata only. SharePoint, OneDrive, and non-inline file bytes are not fetched without file-read permissions; do not claim to have read its contents."
          : null,
      sourceTrust: "untrusted",
    };
  }

  throw forbidden("Unsupported Microsoft Teams operation");
}

/** Both native and CLI calls enter the same policy/approval gateway. */
export async function executeGovernedMicrosoftTeamsTool(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  name: string,
  value: unknown,
) {
  const tool = MICROSOFT_TEAMS_TOOLS.find((t) => t.name === name);
  if (!tool) throw forbidden("Unknown Microsoft Teams tool");
  const { endpointId, ...args } = tool.schema.parse(value) as TeamsObject;
  if (endpointId !== undefined) {
    if (binding.endpointId && binding.endpointId !== endpointId) {
      throw forbidden(
        "Microsoft Teams connection selector does not match this task",
      );
    }
    binding = { ...binding, endpointId: String(endpointId) };
  }
  const authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
  binding = { ...binding, endpointId: authority.endpoint.id };
  if (
    binding.workMode &&
    binding.workMode !== "standard" &&
    tool.risk !== "read"
  ) {
    throw forbidden(
      `Microsoft Teams writes require standard work mode (current task mode: ${binding.workMode})`,
      {
        code: "teams_write_requires_standard_mode",
        workMode: binding.workMode,
      },
    );
  }
  const { createToolGatewayService } = await import("../tool-gateway.js");
  const gateway = createToolGatewayService(db);
  const session = await gateway.createSession(binding);
  return gateway.executeTool({
    sessionToken: session.token,
    timeoutMs: 120_000,
    tool: `teams-bot.${authority.endpoint.id}:${name}`,
    parameters: args,
    idempotencyKey:
      typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
  });
}
