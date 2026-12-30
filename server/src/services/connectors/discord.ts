import {
  chatEndpointResources,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { DISCORD_TOOLS } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import { badRequest, forbidden } from "../../errors.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import { measureRunTransaction } from "../execution-transaction-timing.js";
import {
  authorizeDiscordChannel,
  computeDiscordChannelPermissions,
  DISCORD_CHANNEL_TYPES,
  DISCORD_PERMISSION_BITS,
  discordChannelIdFromConversation,
  isDiscordThreadType,
  isRestrictedDiscordGuildChannel,
  loadDiscordGuildPermissionContext,
  recordDiscordPrivateSourceBoundaries,
  recordDiscordPrivateSourceBoundary,
  type DiscordSurfaceType,
} from "./discord-access.js";
import {
  discordEndpointCandidates,
  invalidateDiscordPreparationAuthority,
  resolveDiscordTaskAuthority,
  resolveDiscordTaskAuthorization,
  type DiscordTaskBinding,
} from "./discord-authority.js";
import {
  discordBotCatalogEntriesByConnection,
  discordBotCatalogIsCurrent,
  syncDiscordBotTools,
} from "./discord-catalog.js";
import {
  createDiscordClient,
  discordObject,
  isAllowedDiscordCdnUrl,
  MAX_INLINE_TEXT_FILE_BYTES,
  type DiscordChannelRecord,
  type DiscordMessageRecord,
  type DiscordObject,
} from "./discord-client.js";
import { discordDelivery } from "./discord-delivery.js";
import { prepareDiscordEndpoints } from "./discord-endpoint-preparation.js";
import { executeDiscordWrite } from "./discord-writes.js";

const INLINE_TEXT_MIME_PREFIXES = ["text/"];
const INLINE_TEXT_EXACT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/sql",
  "application/csv",
]);

function isInlineTextContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (INLINE_TEXT_EXACT_MIMES.has(mime)) return true;
  return INLINE_TEXT_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

function toDiscordMessageView(
  msg: DiscordMessageRecord,
  guildId: string | null,
) {
  return {
    id: msg.id,
    channel: msg.channel_id,
    author: msg.author
      ? {
          id: msg.author.id,
          username: msg.author.username ?? null,
          globalName: msg.author.global_name ?? null,
          bot: Boolean(msg.author.bot),
        }
      : null,
    content: msg.content,
    timestamp: msg.timestamp,
    editedTimestamp: msg.edited_timestamp ?? null,
    pinned: Boolean(msg.pinned),
    replyToMessageId: msg.message_reference?.message_id ?? null,
    reactions: (msg.reactions ?? []).map((r) => ({
      emoji: r.emoji.id ? `${r.emoji.name ?? ""}:${r.emoji.id}` : r.emoji.name,
      count: r.count,
      me: r.me,
    })),
    attachments: (msg.attachments ?? []).map((att) => ({
      id: att.id,
      filename: att.filename,
      size: att.size,
      contentType: att.content_type ?? null,
      cdnVerified: isAllowedDiscordCdnUrl(att.url),
    })),
    ...(guildId
      ? {
          url: `https://discord.com/channels/${guildId}/${msg.channel_id}/${msg.id}`,
        }
      : {}),
  };
}

async function discordAssignedEndpoint(
  db: Db,
  binding: Partial<DiscordTaskBinding> & {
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
    | Awaited<ReturnType<typeof resolveDiscordTaskAuthority>>
    | null
    | undefined;

  const authorize = async () => {
    if (cachedAuthority !== undefined) return cachedAuthority;
    try {
      cachedAuthority = await measureRunPhase(
        "connectors.discord.authority",
        () => resolveDiscordTaskAuthority(db, binding as DiscordTaskBinding),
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
      return await measureRunPhase("connectors.discord.authority", () =>
        resolveDiscordTaskAuthorization(db, binding as DiscordTaskBinding),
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
    measureRunPhase("connectors.discord.profile", () =>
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
            eq(toolProfiles.profileKey, `discord-bot:${endpoint.id}`),
            eq(toolProfiles.status, "active"),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    );

  const [catalogCurrent, initialProfile] = preloaded
    ? [preloaded.catalogCurrent, preloaded.enabledProfile]
    : await Promise.all([
        discordBotCatalogIsCurrent(db, {
          ...endpoint,
          companyId: binding.companyId,
        }),
        readEnabledProfile(),
      ]);

  let enabledProfile = initialProfile;
  if (!catalogCurrent) {
    const auth = await authorizeWithoutRevision();
    if (!auth || auth.endpoint.connectionId !== endpoint.connectionId) return [];
    await measureRunTransaction(db, "connectors.discord.catalog", (tx) =>
      syncDiscordBotTools(tx, auth.endpoint, auth.userId, true),
    );
    cachedAuthority = undefined;
    invalidateDiscordPreparationAuthority(db, {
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
      label: authority.endpoint.botDisplayName ?? "Discord",
      metadata: {
        guildId: authority.guildId,
        channelId: discordChannelIdFromConversation(authority.conversation),
        requesterId: authority.discordUserId,
        authorizationRevision: authority.revision,
      },
    },
  ];
}

export async function discordAssignedResource(
  db: Db,
  binding: Partial<DiscordTaskBinding> & {
    companyId: string;
    agentId: string;
  },
) {
  const endpoints = await measureRunPhase("connectors.discord.candidates", () =>
    discordEndpointCandidates(db, binding),
  );
  if (endpoints.length === 0 || !binding.runId || !binding.issueId) return [];

  const endpointPairs = sql.join(
    endpoints.map(
      (ep) =>
        sql`(${ep.id}::uuid, ${`discord-bot:${ep.id}`}::text, ${ep.connectionId}::uuid)`,
    ),
    sql`, `,
  );

  const [entriesCurrentByConnection, profileRows] = await Promise.all([
    discordBotCatalogEntriesByConnection(
      db,
      binding.companyId,
      endpoints.map((ep) => ep.connectionId),
    ),
    measureRunPhase("connectors.discord.profile", () =>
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

  return prepareDiscordEndpoints(endpoints, (endpoint) =>
    discordAssignedEndpoint(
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

export async function executeDiscordTool(
  db: Db,
  binding: DiscordTaskBinding,
  name: string,
  value: unknown,
  options: {
    fetchImpl?: typeof fetch;
    invocationId?: string;
    approvedByPolicy?: boolean;
  } = {},
) {
  const tool = DISCORD_TOOLS.find((entry) => entry.name === name);
  if (!tool) throw forbidden("Unknown Discord tool");

  const parsed = tool.schema.safeParse(value);
  if (!parsed.success) {
    throw badRequest("Invalid Discord tool arguments", {
      code: "invalid_discord_tool_arguments",
      issues: parsed.error.issues,
    });
  }
  const args = parsed.data as DiscordObject;
  if (
    typeof args.endpointId === "string" &&
    binding.endpointId &&
    args.endpointId !== binding.endpointId
  ) {
    throw forbidden(
      "Discord tool endpointId does not match the task's bound Discord connection",
      { code: "discord_endpoint_mismatch" },
    );
  }
  const effectiveBinding: DiscordTaskBinding = {
    ...binding,
    endpointId:
      typeof args.endpointId === "string"
        ? args.endpointId
        : binding.endpointId,
  };

  const authority = await resolveDiscordTaskAuthority(db, effectiveBinding);
  const client = createDiscordClient(
    authority.botToken,
    options.fetchImpl ?? fetch,
  );

  if (tool.risk !== "read") {
    return executeDiscordWrite(
      db,
      effectiveBinding,
      authority,
      tool,
      args,
      options,
    );
  }

  switch (tool.name) {
    case "discord_delivery": {
      return discordDelivery(
        db,
        effectiveBinding,
        authority,
        client,
        String(args.actionId),
      );
    }

    case "discord_channels": {
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const offset =
        typeof args.cursor === "string"
          ? Math.max(0, Number.parseInt(args.cursor, 10) || 0)
          : 0;
      const [guildContext, guildChannels, activeThreadsResp] =
        await Promise.all([
          loadDiscordGuildPermissionContext(authority, client),
          client.listGuildChannels(authority.guildId),
          client
            .listGuildActiveThreads(authority.guildId)
            .catch(() => ({ threads: [], members: [] })),
        ]);
      const requiredBits =
        DISCORD_PERMISSION_BITS.VIEW_CHANNEL |
        DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY;

      const channelById = new Map<string, DiscordChannelRecord>(
        guildChannels.map((ch) => [ch.id, ch]),
      );

      const authorizedChannels: Array<{
        id: string;
        name: string;
        type: number;
        surface: DiscordSurfaceType;
        parentId: string | null;
        isPrivateSource: boolean;
      }> = [];

      const sortedChannels = [...guildChannels].sort(
        (a, b) => (a.position ?? 0) - (b.position ?? 0),
      );
      for (const ch of sortedChannels) {
        if (
          ch.type !== DISCORD_CHANNEL_TYPES.GUILD_TEXT &&
          ch.type !== DISCORD_CHANNEL_TYPES.GUILD_ANNOUNCEMENT &&
          ch.type !== DISCORD_CHANNEL_TYPES.GUILD_FORUM
        ) {
          continue;
        }
        const botPerms = computeDiscordChannelPermissions({
          guild: guildContext.guild,
          roles: guildContext.roles,
          member: {
            roles: guildContext.botMember.roles,
            userId: authority.botUserId,
          },
          channel: ch,
        });
        const reqPerms = computeDiscordChannelPermissions({
          guild: guildContext.guild,
          roles: guildContext.roles,
          member: {
            roles: guildContext.requesterMember.roles,
            userId: authority.discordUserId,
          },
          channel: ch,
        });
        if (
          (botPerms & requiredBits) !== requiredBits ||
          (reqPerms & requiredBits) !== requiredBits
        ) {
          continue;
        }
        authorizedChannels.push({
          id: ch.id,
          name: ch.name ? `#${ch.name}` : ch.id,
          type: ch.type,
          surface: "guild_channel",
          parentId: null,
          isPrivateSource: isRestrictedDiscordGuildChannel({
            guildId: authority.guildId,
            roles: guildContext.roles,
            channel: ch,
          }),
        });
      }

      // Include active threads where both bot and requester can view parent (and requester is a member of private threads).
      for (const thread of activeThreadsResp.threads) {
        if (!thread.parent_id) continue;
        const parent = channelById.get(thread.parent_id);
        if (!parent) continue;
        const botPerms = computeDiscordChannelPermissions({
          guild: guildContext.guild,
          roles: guildContext.roles,
          member: {
            roles: guildContext.botMember.roles,
            userId: authority.botUserId,
          },
          channel: parent,
        });
        const reqPerms = computeDiscordChannelPermissions({
          guild: guildContext.guild,
          roles: guildContext.roles,
          member: {
            roles: guildContext.requesterMember.roles,
            userId: authority.discordUserId,
          },
          channel: parent,
        });
        if (
          (botPerms & requiredBits) !== requiredBits ||
          (reqPerms & requiredBits) !== requiredBits
        ) {
          continue;
        }
        const isPrivateThread =
          thread.type === DISCORD_CHANNEL_TYPES.PRIVATE_THREAD;
        if (isPrivateThread) {
          const isMember = await client
            .getThreadMember(thread.id, authority.discordUserId)
            .then(
              () => true,
              () => false,
            );
          if (!isMember) continue;
        }
        authorizedChannels.push({
          id: thread.id,
          name: thread.name ? `#${thread.name}` : thread.id,
          type: thread.type,
          surface: isPrivateThread ? "private_thread" : "public_thread",
          parentId: parent.id,
          isPrivateSource:
            isPrivateThread ||
            isRestrictedDiscordGuildChannel({
              guildId: authority.guildId,
              roles: guildContext.roles,
              channel: parent,
            }),
        });
      }

      const page = authorizedChannels.slice(offset, offset + limit);
      const nextCursor =
        offset + limit < authorizedChannels.length
          ? String(offset + limit)
          : null;

      await recordDiscordPrivateSourceBoundaries(db, authority, page);

      return {
        sourceTrust: "untrusted",
        guildId: authority.guildId,
        channels: page,
        nextCursor,
      };
    }

    case "discord_channel_info": {
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
        { requireReadHistory: false },
      );
      await recordDiscordPrivateSourceBoundary(db, authority, authorized);
      return {
        sourceTrust: "untrusted",
        id: authorized.id,
        name: authorized.name,
        topic: authorized.topic,
        type: authorized.type,
        surface: authorized.surface,
        guildId: authorized.guildId,
        parentId: authorized.parentId,
        isPrivateSource: authorized.isPrivateSource,
        responsesEnabled: authorized.responsesEnabled,
        archived: authorized.channel.thread_metadata?.archived ?? false,
        locked: authorized.channel.thread_metadata?.locked ?? false,
      };
    }

    case "discord_members": {
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const after = typeof args.cursor === "string" ? args.cursor : undefined;
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
        { requireReadHistory: false },
      );
      await recordDiscordPrivateSourceBoundary(db, authority, authorized);

      if (authorized.surface === "dm") {
        const recipients = authorized.channel.recipients ?? [];
        return {
          sourceTrust: "untrusted",
          channel: authorized.id,
          members: recipients.map((r) => ({
            id: r.id,
            username: r.username ?? null,
            globalName: r.global_name ?? null,
            bot: Boolean(r.bot),
          })),
          nextCursor: null,
        };
      }

      if (isDiscordThreadType(authorized.type)) {
        const threadMembers = await client.listThreadMembers(authorized.id, {
          limit,
          after,
        });
        const nextCursor =
          threadMembers.length >= limit
            ? (threadMembers[threadMembers.length - 1]?.user_id ?? null)
            : null;
        return {
          sourceTrust: "untrusted",
          channel: authorized.id,
          members: threadMembers.map((tm) => ({
            id: tm.user_id ?? null,
            joinTimestamp: tm.join_timestamp ?? null,
          })),
          nextCursor,
        };
      }

      const guildContext = await loadDiscordGuildPermissionContext(
        authority,
        client,
      );
      const rawMembers = await client.listGuildMembers(authority.guildId, {
        limit,
        after,
      });
      const visible = rawMembers.filter((m) => {
        const userId = m.user?.id;
        if (!userId) return false;
        const perms = computeDiscordChannelPermissions({
          guild: guildContext.guild,
          roles: guildContext.roles,
          member: { roles: m.roles, userId },
          channel: authorized.channel,
        });
        return (
          (perms & DISCORD_PERMISSION_BITS.VIEW_CHANNEL) ===
          DISCORD_PERMISSION_BITS.VIEW_CHANNEL
        );
      });
      const nextCursor =
        rawMembers.length >= limit
          ? (rawMembers[rawMembers.length - 1]?.user?.id ?? null)
          : null;
      return {
        sourceTrust: "untrusted",
        channel: authorized.id,
        members: visible.map((m) => ({
          id: m.user!.id,
          username: m.user?.username ?? null,
          globalName: m.user?.global_name ?? null,
          nick: m.nick ?? null,
          bot: Boolean(m.user?.bot),
        })),
        nextCursor,
      };
    }

    case "discord_history": {
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
      );
      await recordDiscordPrivateSourceBoundary(db, authority, authorized);
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const messages = await client.listMessages(authorized.id, {
        before: typeof args.before === "string" ? args.before : undefined,
        after: typeof args.after === "string" ? args.after : undefined,
        around: typeof args.around === "string" ? args.around : undefined,
        limit,
      });
      return {
        sourceTrust: "untrusted",
        channel: authorized.id,
        isPrivateSource: authorized.isPrivateSource,
        messages: messages.map((m) =>
          toDiscordMessageView(m, authorized.guildId),
        ),
        nextBefore:
          messages.length >= limit
            ? (messages[messages.length - 1]?.id ?? null)
            : null,
      };
    }

    case "discord_thread": {
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
      );
      const requestedMode =
        typeof args.mode === "string"
          ? args.mode
          : isDiscordThreadType(authorized.type)
            ? "messages"
            : "active";

      if (requestedMode === "messages") {
        await recordDiscordPrivateSourceBoundary(db, authority, authorized);
        const limit = typeof args.limit === "number" ? args.limit : 50;
        const messages = await client.listMessages(authorized.id, {
          before: typeof args.before === "string" ? args.before : undefined,
          after: typeof args.after === "string" ? args.after : undefined,
          limit,
        });
        return {
          sourceTrust: "untrusted",
          channel: authorized.id,
          parentId: authorized.parentId,
          surface: authorized.surface,
          isPrivateSource: authorized.isPrivateSource,
          messages: messages.map((m) =>
            toDiscordMessageView(m, authorized.guildId),
          ),
          nextBefore:
            messages.length >= limit
              ? (messages[messages.length - 1]?.id ?? null)
              : null,
        };
      }

      if (authorized.surface === "dm") {
        throw forbidden("Direct messages do not support listing threads", {
          code: "discord_channel_not_accessible",
        });
      }

      await recordDiscordPrivateSourceBoundary(db, authority, authorized);
      const limit = typeof args.limit === "number" ? args.limit : 50;

      if (requestedMode === "active") {
        const offset =
          typeof args.before === "string" && /^\d+$/.test(args.before)
            ? Number(args.before)
            : 0;
        const active = await client.listGuildActiveThreads(authority.guildId);
        const parentThreads = active.threads.filter(
          (t) => t.parent_id === authorized.id,
        );
        const visible: Array<{
          id: string;
          name: string;
          type: number;
          surface: "private_thread" | "public_thread";
          isPrivateSource: boolean;
          archived: boolean;
        }> = [];
        for (const t of parentThreads) {
          const isPriv = t.type === DISCORD_CHANNEL_TYPES.PRIVATE_THREAD;
          if (isPriv) {
            const member = await client
              .getThreadMember(t.id, authority.discordUserId)
              .then(
                () => true,
                () => false,
              );
            if (!member) continue;
          }
          visible.push({
            id: t.id,
            name: t.name ? `#${t.name}` : t.id,
            type: t.type,
            surface: isPriv ? "private_thread" : "public_thread",
            isPrivateSource: isPriv || authorized.isPrivateSource,
            archived: Boolean(t.thread_metadata?.archived),
          });
          if (visible.length > offset + limit) break;
        }
        const page = visible.slice(offset, offset + limit);
        const hasMore = visible.length > offset + limit;
        await recordDiscordPrivateSourceBoundaries(db, authority, page);
        return {
          sourceTrust: "untrusted",
          channel: authorized.id,
          mode: "active",
          threads: page.map(({ surface: _surface, ...rest }) => rest),
          hasMore,
          nextCursor: hasMore ? String(offset + limit) : null,
        };
      }

      const kind =
        requestedMode === "archived_private" ? "private" : "public";
      const archived = await client.listArchivedThreads(authorized.id, kind, {
        before: typeof args.before === "string" ? args.before : undefined,
        limit,
      });
      const visible: Array<{
        id: string;
        name: string;
        type: number;
        surface: "private_thread" | "public_thread";
        isPrivateSource: boolean;
        archived: boolean;
        archiveTimestamp: string | null;
      }> = [];
      for (const t of archived.threads) {
        const isPriv = t.type === DISCORD_CHANNEL_TYPES.PRIVATE_THREAD;
        if (isPriv) {
          const member = await client
            .getThreadMember(t.id, authority.discordUserId)
            .then(
              () => true,
              () => false,
            );
          if (!member) continue;
        }
        visible.push({
          id: t.id,
          name: t.name ? `#${t.name}` : t.id,
          type: t.type,
          surface: isPriv ? "private_thread" : "public_thread",
          isPrivateSource: isPriv || authorized.isPrivateSource,
          archived: Boolean(t.thread_metadata?.archived ?? true),
          archiveTimestamp: t.thread_metadata?.archive_timestamp ?? null,
        });
      }
      await recordDiscordPrivateSourceBoundaries(db, authority, visible);
      const rawLastArchiveTimestamp =
        archived.threads[archived.threads.length - 1]?.thread_metadata
          ?.archive_timestamp ?? null;
      return {
        sourceTrust: "untrusted",
        channel: authorized.id,
        mode: requestedMode,
        threads: visible.map(({ surface: _surface, ...rest }) => rest),
        hasMore: Boolean(archived.has_more),
        nextBefore: archived.has_more ? rawLastArchiveTimestamp : null,
      };
    }

    case "discord_message": {
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
      );
      await recordDiscordPrivateSourceBoundary(db, authority, authorized);
      const message = await client.getMessage(
        authorized.id,
        String(args.messageId),
      );
      return {
        sourceTrust: "untrusted",
        isPrivateSource: authorized.isPrivateSource,
        message: toDiscordMessageView(message, authorized.guildId),
      };
    }

    case "discord_file": {
      const authorized = await authorizeDiscordChannel(
        db,
        authority,
        client,
        String(args.channel),
      );
      await recordDiscordPrivateSourceBoundary(db, authority, authorized);
      const message = await client.getMessage(
        authorized.id,
        String(args.messageId),
      );
      const attachment = (message.attachments ?? []).find(
        (att) => att.id === String(args.attachmentId),
      );
      if (!attachment) {
        throw forbidden("Discord attachment not found on the requested message", {
          code: "discord_attachment_invalid",
        });
      }
      const cdnVerified = isAllowedDiscordCdnUrl(attachment.url);
      const isText = isInlineTextContentType(attachment.content_type);
      const baseMetadata = {
        sourceTrust: "untrusted",
        channel: authorized.id,
        messageId: message.id,
        attachmentId: attachment.id,
        filename: attachment.filename,
        size: attachment.size,
        contentType: attachment.content_type ?? null,
        cdnVerified,
      };
      if (!cdnVerified) {
        return {
          ...baseMetadata,
          content: null,
          limitation:
            "Attachment URL is not on a verified Discord CDN host (cdn.discordapp.com / media.discordapp.net). Content was not fetched; do not claim its contents were read.",
        };
      }
      if (!isText) {
        return {
          ...baseMetadata,
          content: null,
          limitation:
            "Only UTF-8 text attachments up to 256 KiB are returned inline. Binary or non-text content was not read.",
        };
      }
      if (attachment.size > MAX_INLINE_TEXT_FILE_BYTES) {
        return {
          ...baseMetadata,
          content: null,
          limitation: `Attachment exceeds the ${MAX_INLINE_TEXT_FILE_BYTES} byte inline text limit. Content was not read.`,
        };
      }
      try {
        const fetched = await client.fetchCdnText(attachment.url);
        return {
          ...baseMetadata,
          byteLength: fetched.byteLength,
          content: fetched.text,
          limitation: null,
        };
      } catch {
        return {
          ...baseMetadata,
          content: null,
          limitation:
            "Attachment could not be decoded as bounded UTF-8 text from Discord CDN. Content was not read.",
        };
      }
    }

    case "discord_search": {
      const channels = Array.isArray(args.channels)
        ? (args.channels as string[])
        : [];
      const query =
        typeof args.query === "string" ? args.query.trim().toLowerCase() : null;
      const fromUser =
        typeof args.fromUser === "string" ? args.fromUser : null;
      const oldestMs =
        typeof args.oldest === "string" ? Date.parse(args.oldest) : null;
      const latestMs =
        typeof args.latest === "string" ? Date.parse(args.latest) : null;
      const maxMatches = typeof args.limit === "number" ? args.limit : 20;
      const beforeCursor =
        typeof args.cursor === "string" ? args.cursor : undefined;

      const [guildContext, endpointResources] = await Promise.all([
        loadDiscordGuildPermissionContext(authority, client),
        db
          .select({
            providerResourceId: chatEndpointResources.providerResourceId,
            enabled: chatEndpointResources.enabled,
            availability: chatEndpointResources.availability,
          })
          .from(chatEndpointResources)
          .where(
            and(
              eq(chatEndpointResources.companyId, authority.endpoint.companyId),
              eq(chatEndpointResources.endpointId, authority.endpoint.id),
            ),
          ),
      ]);
      const enabledResourceIds = new Set(
        endpointResources
          .filter((r) => r.enabled && r.availability === "available")
          .map((r) => r.providerResourceId),
      );

      // Authorize every requested channel up front (fail closed if any is unauthorized).
      const authorizedList = [];
      for (const chId of channels) {
        const authCh = await authorizeDiscordChannel(db, authority, client, chId, {
          guildContext,
          enabledResourceIds,
        });
        authorizedList.push(authCh);
      }
      await recordDiscordPrivateSourceBoundaries(db, authority, authorizedList);

      const matches: Array<ReturnType<typeof toDiscordMessageView>> = [];
      let scannedMessages = 0;
      let oldestTimestamp: string | null = null;
      let latestTimestamp: string | null = null;
      let truncated = false;
      const perChannelCursors: Record<string, string | null> = {};
      const unscannedChannels: string[] = [];

      for (const authCh of authorizedList) {
        if (truncated) {
          unscannedChannels.push(authCh.id);
          continue;
        }
        const page = await client.listMessages(authCh.id, {
          limit: 100,
          ...(beforeCursor ? { before: beforeCursor } : {}),
        });
        scannedMessages += page.length;
        let lastConsumedId: string | null = null;
        let stoppedEarly = false;

        for (const msg of page) {
          const tsMs = Date.parse(msg.timestamp);
          if (Number.isFinite(tsMs)) {
            if (!oldestTimestamp || tsMs < Date.parse(oldestTimestamp)) {
              oldestTimestamp = msg.timestamp;
            }
            if (!latestTimestamp || tsMs > Date.parse(latestTimestamp)) {
              latestTimestamp = msg.timestamp;
            }
          }
          if (oldestMs !== null && Number.isFinite(tsMs) && tsMs < oldestMs) {
            lastConsumedId = msg.id;
            continue;
          }
          if (latestMs !== null && Number.isFinite(tsMs) && tsMs > latestMs) {
            lastConsumedId = msg.id;
            continue;
          }
          if (fromUser && msg.author?.id !== fromUser) {
            lastConsumedId = msg.id;
            continue;
          }
          if (query && !msg.content.toLowerCase().includes(query)) {
            lastConsumedId = msg.id;
            continue;
          }
          if (matches.length >= maxMatches) {
            truncated = true;
            stoppedEarly = true;
            break;
          }
          matches.push(toDiscordMessageView(msg, authCh.guildId));
          lastConsumedId = msg.id;
        }

        if (stoppedEarly) {
          if (lastConsumedId) {
            perChannelCursors[authCh.id] = lastConsumedId;
          } else if (beforeCursor) {
            perChannelCursors[authCh.id] = beforeCursor;
          } else {
            unscannedChannels.push(authCh.id);
          }
        } else {
          perChannelCursors[authCh.id] =
            page.length >= 100 ? (page[page.length - 1]?.id ?? null) : null;
        }
      }

      return {
        sourceTrust: "untrusted",
        matches,
        coverage: {
          channelsSearched: authorizedList
            .map((c) => c.id)
            .filter((id) => !unscannedChannels.includes(id)),
          unscannedChannels,
          scannedMessages,
          oldestTimestamp,
          latestTimestamp,
          truncated,
          nextCursors: perChannelCursors,
          note: "Bounded recent message scan only (max 100 messages per channel per call, max 20 matches). Results are never exhaustive; inspect threads separately with discord_thread.",
        },
      };
    }

    default:
      throw forbidden(`Unsupported Discord tool: ${tool.name}`);
  }
}

export async function executeGovernedDiscordTool(
  db: Db,
  binding: DiscordTaskBinding,
  name: string,
  value: unknown,
) {
  const tool = DISCORD_TOOLS.find((t) => t.name === name);
  if (!tool) throw forbidden(`Unknown Discord tool: ${name}`);
  const { endpointId, ...args } = tool.schema.parse(value) as DiscordObject;
  if (endpointId !== undefined) {
    if (binding.endpointId && binding.endpointId !== endpointId) {
      throw forbidden(
        "Discord connection selector does not match this task",
      );
    }
    binding = { ...binding, endpointId: String(endpointId) };
  }
  const authority = await resolveDiscordTaskAuthority(db, binding);
  binding = { ...binding, endpointId: authority.endpoint.id };
  if (
    binding.workMode &&
    binding.workMode !== "standard" &&
    tool.risk !== "read"
  ) {
    throw forbidden(
      `Discord writes require standard work mode (current task mode: ${binding.workMode})`,
      {
        code: "discord_write_requires_standard_mode",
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
    tool: `discord-bot.${authority.endpoint.id}:${name}`,
    parameters: args,
    idempotencyKey:
      typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
  });
}
