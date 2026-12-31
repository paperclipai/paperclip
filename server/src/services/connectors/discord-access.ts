import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  type Db,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { HttpError, forbidden } from "../../errors.js";
import type { DiscordTaskAuthority } from "./discord-authority.js";
import type {
  DiscordChannelRecord,
  DiscordClient,
  DiscordGuildRecord,
  DiscordMemberRecord,
  DiscordRoleRecord,
} from "./discord-client.js";

export const DISCORD_PERMISSION_BITS = {
  ADMINISTRATOR: 1n << 3n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
} as const;

export const DISCORD_CHANNEL_TYPES = {
  GUILD_TEXT: 0,
  DM: 1,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_FORUM: 15,
} as const;

const THREAD_CHANNEL_TYPES = new Set<number>([
  DISCORD_CHANNEL_TYPES.ANNOUNCEMENT_THREAD,
  DISCORD_CHANNEL_TYPES.PUBLIC_THREAD,
  DISCORD_CHANNEL_TYPES.PRIVATE_THREAD,
]);

const READABLE_GUILD_CHANNEL_TYPES = new Set<number>([
  DISCORD_CHANNEL_TYPES.GUILD_TEXT,
  DISCORD_CHANNEL_TYPES.GUILD_ANNOUNCEMENT,
  DISCORD_CHANNEL_TYPES.GUILD_FORUM,
  DISCORD_CHANNEL_TYPES.ANNOUNCEMENT_THREAD,
  DISCORD_CHANNEL_TYPES.PUBLIC_THREAD,
  DISCORD_CHANNEL_TYPES.PRIVATE_THREAD,
]);

export type DiscordSurfaceType =
  | "guild_channel"
  | "public_thread"
  | "private_thread"
  | "dm";

export interface AuthorizedDiscordChannel {
  id: string;
  name: string;
  topic: string | null;
  type: number;
  surface: DiscordSurfaceType;
  guildId: string | null;
  parentId: string | null;
  isPrivateSource: boolean;
  responsesEnabled: boolean;
  botPermissions: bigint;
  requesterPermissions: bigint;
  channel: DiscordChannelRecord;
}

type DiscordBoundaryDb =
  | Db
  | Parameters<Parameters<Db["transaction"]>[0]>[0];

function parseBigIntPermission(value: string | undefined | null): bigint {
  if (!value) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

export function isDiscordThreadType(type: number): boolean {
  return THREAD_CHANNEL_TYPES.has(type);
}

/**
 * Extracts the canonical Discord channel or thread snowflake ID from a
 * `chat_conversations` row (`discord:<guildId>:<channelId>:<threadId>`,
 * `discord:@me:<dmChannelId>`, or a raw snowflake).
 */
export function discordChannelIdFromConversation(
  conversation:
    | Pick<
        typeof chatConversations.$inferSelect,
        "externalConversationId" | "externalThreadId"
      >
    | null
    | undefined,
): string | null {
  if (!conversation) return null;
  return extractDiscordChannelId(
    conversation.externalThreadId,
    conversation.externalConversationId,
  );
}

export function extractDiscordChannelId(
  externalThreadId?: string | null,
  externalConversationId?: string | null,
): string | null {
  const candidates = [externalThreadId, externalConversationId];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (/^\d{17,20}$/.test(trimmed)) return trimmed;
    if (trimmed.startsWith("discord:@me:")) {
      const parts = trimmed.split(":");
      const dmId = parts[2];
      if (dmId && /^\d{17,20}$/.test(dmId)) return dmId;
    }
    if (trimmed.startsWith("discord:")) {
      const parts = trimmed.split(":");
      // discord:<guildId>:<channelId>:<threadId>[:<msgId>]
      if (parts.length >= 4 && /^\d{17,20}$/.test(parts[3]!)) {
        return parts[3]!;
      }
      if (parts.length >= 3 && /^\d{17,20}$/.test(parts[2]!)) {
        return parts[2]!;
      }
    }
  }
  return null;
}

/**
 * Computes Discord effective channel permissions for a guild member following
 * Discord's documented permission hierarchy:
 *   1. Guild owner -> all permissions
 *   2. Base permissions = @everyone role | member roles
 *   3. ADMINISTRATOR bit -> all permissions
 *   4. @everyone channel overwrite (deny, then allow)
 *   5. Union of member's role channel overwrites (deny, then allow)
 *   6. Member-specific channel overwrite (deny, then allow)
 */
export function computeDiscordChannelPermissions(input: {
  guild: Pick<DiscordGuildRecord, "id" | "owner_id">;
  roles: readonly DiscordRoleRecord[];
  member: Pick<DiscordMemberRecord, "roles"> & { userId: string };
  channel: Pick<DiscordChannelRecord, "permission_overwrites">;
}): bigint {
  if (input.guild.owner_id && input.guild.owner_id === input.member.userId) {
    return ~0n;
  }

  const memberRoleIds = new Set(input.member.roles ?? []);
  let permissions = 0n;
  for (const role of input.roles) {
    if (role.id === input.guild.id || memberRoleIds.has(role.id)) {
      permissions |= parseBigIntPermission(role.permissions);
    }
  }

  if ((permissions & DISCORD_PERMISSION_BITS.ADMINISTRATOR) !== 0n) {
    return ~0n;
  }

  const overwrites = input.channel.permission_overwrites ?? [];
  const everyoneOverwrite = overwrites.find(
    (ow) => ow.type === 0 && ow.id === input.guild.id,
  );
  if (everyoneOverwrite) {
    permissions &= ~parseBigIntPermission(everyoneOverwrite.deny);
    permissions |= parseBigIntPermission(everyoneOverwrite.allow);
  }

  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const overwrite of overwrites) {
    if (overwrite.type !== 0 || !memberRoleIds.has(overwrite.id)) continue;
    roleDeny |= parseBigIntPermission(overwrite.deny);
    roleAllow |= parseBigIntPermission(overwrite.allow);
  }
  permissions &= ~roleDeny;
  permissions |= roleAllow;

  const memberOverwrite = overwrites.find(
    (ow) => ow.type === 1 && ow.id === input.member.userId,
  );
  if (memberOverwrite) {
    permissions &= ~parseBigIntPermission(memberOverwrite.deny);
    permissions |= parseBigIntPermission(memberOverwrite.allow);
  }

  return permissions;
}

/**
 * Returns true if `@everyone` cannot view the channel (i.e. restricted guild channel).
 */
export function isRestrictedDiscordGuildChannel(input: {
  guildId: string;
  roles: readonly DiscordRoleRecord[];
  channel: Pick<DiscordChannelRecord, "permission_overwrites">;
}): boolean {
  const everyoneRole = input.roles.find((role) => role.id === input.guildId);
  let perms = parseBigIntPermission(everyoneRole?.permissions);
  if ((perms & DISCORD_PERMISSION_BITS.ADMINISTRATOR) !== 0n) {
    return false;
  }
  const everyoneOverwrite = (input.channel.permission_overwrites ?? []).find(
    (ow) => ow.type === 0 && ow.id === input.guildId,
  );
  if (everyoneOverwrite) {
    perms &= ~parseBigIntPermission(everyoneOverwrite.deny);
    perms |= parseBigIntPermission(everyoneOverwrite.allow);
  }
  return (perms & DISCORD_PERMISSION_BITS.VIEW_CHANNEL) === 0n;
}

export interface GuildPermissionContext {
  guild: DiscordGuildRecord;
  roles: DiscordRoleRecord[];
  botMember: DiscordMemberRecord;
  requesterMember: DiscordMemberRecord;
}

export async function loadDiscordGuildPermissionContext(
  authority: Pick<DiscordTaskAuthority, "guildId" | "botUserId" | "discordUserId">,
  client: DiscordClient,
): Promise<GuildPermissionContext> {
  const [guild, roles, botMember, requesterMember] = await Promise.all([
    client.getGuild(authority.guildId).catch((error) => {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        throw forbidden("Discord bot is no longer a member of this server", {
          code: "discord_bot_not_in_guild",
        });
      }
      throw error;
    }),
    client.listGuildRoles(authority.guildId).catch((error) => {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        throw forbidden("Discord bot cannot inspect server roles", {
          code: "discord_bot_not_in_guild",
        });
      }
      throw error;
    }),
    client.getGuildMember(authority.guildId, authority.botUserId).catch((error) => {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        throw forbidden("Discord bot is not a member of this server", {
          code: "discord_bot_not_in_guild",
        });
      }
      throw error;
    }),
    client.getGuildMember(authority.guildId, authority.discordUserId).catch((error) => {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        throw forbidden("The linked Discord requester is no longer a member of this server", {
          code: "discord_requester_not_in_guild",
        });
      }
      throw error;
    }),
  ]);

  if (guild.id !== authority.guildId) {
    throw forbidden("Discord server identity mismatch", {
      code: "discord_guild_mismatch",
    });
  }

  return { guild, roles, botMember, requesterMember };
}

export async function authorizeDiscordChannel(
  db: Db,
  authority: Pick<
    DiscordTaskAuthority,
    | "endpoint"
    | "guildId"
    | "botUserId"
    | "discordUserId"
    | "issueId"
    | "principalId"
    | "conversation"
  >,
  client: DiscordClient,
  channelId: string,
  options?: {
    requireReadHistory?: boolean;
    guildContext?: GuildPermissionContext;
    enabledResourceIds?: ReadonlySet<string>;
  },
): Promise<AuthorizedDiscordChannel> {
  const requireReadHistory = options?.requireReadHistory ?? true;
  let channel: DiscordChannelRecord;
  try {
    channel = await client.getChannel(channelId);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
      throw forbidden("Discord channel is not accessible to this bot", {
        code: "discord_channel_not_accessible",
      });
    }
    throw error;
  }

  // 1:1 DM channel
  if (channel.type === DISCORD_CHANNEL_TYPES.DM) {
    const recipients = channel.recipients ?? [];
    const humanRecipients = recipients.filter(
      (r) => r.id !== authority.botUserId && !r.bot,
    );
    if (
      humanRecipients.length !== 1 ||
      humanRecipients[0]!.id !== authority.discordUserId
    ) {
      throw forbidden(
        "Other users' Discord direct messages are never accessible",
        { code: "discord_other_user_dm_forbidden" },
      );
    }
    return {
      id: channel.id,
      name:
        humanRecipients[0]!.global_name ??
        humanRecipients[0]!.username ??
        "Direct Message",
      topic: null,
      type: channel.type,
      surface: "dm",
      guildId: null,
      parentId: null,
      isPrivateSource: true,
      responsesEnabled: authority.endpoint.allowDirectMessages,
      botPermissions: ~0n,
      requesterPermissions: ~0n,
      channel,
    };
  }

  // Must belong to this endpoint's guild
  if (!channel.guild_id || channel.guild_id !== authority.guildId) {
    throw forbidden("Discord channel does not belong to this server", {
      code: "discord_guild_mismatch",
    });
  }

  if (!READABLE_GUILD_CHANNEL_TYPES.has(channel.type)) {
    throw forbidden("Discord channel type is not supported for agent tools", {
      code: "discord_channel_not_accessible",
    });
  }

  const guildContext =
    options?.guildContext ??
    (await loadDiscordGuildPermissionContext(authority, client));

  const isThread = isDiscordThreadType(channel.type);
  const isPrivateThread = channel.type === DISCORD_CHANNEL_TYPES.PRIVATE_THREAD;

  let permissionChannel: DiscordChannelRecord = channel;
  if (isThread) {
    if (!channel.parent_id) {
      throw forbidden("Discord thread is missing its parent channel", {
        code: "discord_channel_not_accessible",
      });
    }
    try {
      permissionChannel = await client.getChannel(channel.parent_id);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        throw forbidden("Discord thread parent channel is not accessible", {
          code: "discord_channel_not_accessible",
        });
      }
      throw error;
    }
    if (permissionChannel.guild_id !== authority.guildId) {
      throw forbidden("Discord thread parent channel does not belong to this server", {
        code: "discord_guild_mismatch",
      });
    }
  }

  const botPermissions = computeDiscordChannelPermissions({
    guild: guildContext.guild,
    roles: guildContext.roles,
    member: {
      roles: guildContext.botMember.roles,
      userId: authority.botUserId,
    },
    channel: permissionChannel,
  });

  const requesterPermissions = computeDiscordChannelPermissions({
    guild: guildContext.guild,
    roles: guildContext.roles,
    member: {
      roles: guildContext.requesterMember.roles,
      userId: authority.discordUserId,
    },
    channel: permissionChannel,
  });

  const requiredBits = requireReadHistory
    ? DISCORD_PERMISSION_BITS.VIEW_CHANNEL |
      DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY
    : DISCORD_PERMISSION_BITS.VIEW_CHANNEL;

  if ((botPermissions & requiredBits) !== requiredBits) {
    throw forbidden(
      "Discord bot lacks View Channel or Read Message History permission in this channel",
      { code: "discord_bot_missing_permissions" },
    );
  }
  if ((requesterPermissions & requiredBits) !== requiredBits) {
    throw forbidden(
      "The linked Discord requester lacks permission to view or read this channel",
      { code: "discord_requester_missing_permissions" },
    );
  }

  // Private threads (type === 12) require verified requester thread membership!
  if (isPrivateThread) {
    await client
      .getThreadMember(channel.id, authority.discordUserId)
      .catch((error) => {
        if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
          throw forbidden(
            "The linked Discord requester is not a member of this private thread",
            { code: "discord_requester_not_in_private_thread" },
          );
        }
        throw error;
      });
  }

  const parentRestricted = isRestrictedDiscordGuildChannel({
    guildId: authority.guildId,
    roles: guildContext.roles,
    channel: permissionChannel,
  });
  const isPrivateSource = isPrivateThread || parentRestricted;

  // Allowed Channels controls responses and writes, not reads.
  const resourceChannelId = isThread ? permissionChannel.id : channel.id;
  let responsesEnabled: boolean;
  if (options?.enabledResourceIds) {
    responsesEnabled = options.enabledResourceIds.has(resourceChannelId);
  } else {
    const [resource] = await db
      .select({
        enabled: chatEndpointResources.enabled,
        availability: chatEndpointResources.availability,
      })
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, authority.endpoint.companyId),
          eq(chatEndpointResources.endpointId, authority.endpoint.id),
          eq(chatEndpointResources.providerResourceId, resourceChannelId),
        ),
      )
      .limit(1);

    responsesEnabled = Boolean(
      resource && resource.enabled && resource.availability === "available",
    );
  }

  return {
    id: channel.id,
    name: channel.name ? `#${channel.name}` : channel.id,
    topic: channel.topic ?? null,
    type: channel.type,
    surface: isPrivateThread
      ? "private_thread"
      : isThread
        ? "public_thread"
        : "guild_channel",
    guildId: authority.guildId,
    parentId: isThread ? permissionChannel.id : null,
    isPrivateSource,
    responsesEnabled,
    botPermissions,
    requesterPermissions,
    channel,
  };
}

/**
 * Records durable `discord_private_source` taint markers BEFORE returning
 * content or metadata from 1:1 DMs, private threads (`type === 12`), or
 * restricted guild channels where `@everyone` lacks `VIEW_CHANNEL`.
 */
export async function recordDiscordPrivateSourceBoundaries(
  db: DiscordBoundaryDb,
  authority: Pick<
    DiscordTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "discordUserId"
  >,
  sources: ReadonlyArray<
    Pick<AuthorizedDiscordChannel, "id" | "isPrivateSource" | "surface">
  >,
): Promise<void> {
  const uniquePrivate = new Map<
    string,
    Pick<AuthorizedDiscordChannel, "id" | "isPrivateSource" | "surface">
  >();
  for (const source of sources) {
    if (source.isPrivateSource && !uniquePrivate.has(source.id)) {
      uniquePrivate.set(source.id, source);
    }
  }
  if (uniquePrivate.size === 0) return;

  const rows = [...uniquePrivate.values()].map((source) => ({
    companyId: authority.endpoint.companyId,
    endpointId: authority.endpoint.id,
    conversationId: authority.conversation?.id ?? null,
    principalId: authority.principalId,
    kind: "discord_private_source",
    providerActionId: `discord-private:${authority.issueId}:${source.id}:${authority.discordUserId}`,
    status: "processed",
    payload: {
      issueId: authority.issueId,
      channelId: source.id,
      surface: source.surface,
      requesterId: authority.discordUserId,
    },
    result: null,
  }));

  await db
    .insert(chatActions)
    .values(rows)
    .onConflictDoNothing({
      target: [chatActions.endpointId, chatActions.providerActionId],
    });
}

export async function recordDiscordPrivateSourceBoundary(
  db: DiscordBoundaryDb,
  authority: Pick<
    DiscordTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "discordUserId"
  >,
  source: Pick<AuthorizedDiscordChannel, "id" | "isPrivateSource" | "surface">,
): Promise<void> {
  await recordDiscordPrivateSourceBoundaries(db, authority, [source]);
}

/**
 * Records a durable `discord_private_source` taint marker when the task itself
 * originated in a private Discord surface (1:1 DM, private thread, or
 * restricted guild channel), so private-start tasks cannot exfiltrate to public
 * channels even without calling a Discord read tool first.
 */
export async function recordDiscordOriginBoundary(
  db: Db,
  authority: Pick<
    DiscordTaskAuthority,
    | "endpoint"
    | "guildId"
    | "botUserId"
    | "discordUserId"
    | "issueId"
    | "principalId"
    | "conversation"
  >,
  client: DiscordClient,
): Promise<void> {
  if (!authority.conversation) return;
  const originChannelId = discordChannelIdFromConversation(authority.conversation);
  if (!originChannelId) return;

  if (authority.conversation.isDirectMessage) {
    await recordDiscordPrivateSourceBoundary(db, authority, {
      id: originChannelId,
      isPrivateSource: true,
      surface: "dm",
    });
    return;
  }

  const originChannel = await authorizeDiscordChannel(
    db,
    authority,
    client,
    originChannelId,
    { requireReadHistory: false },
  );
  await recordDiscordPrivateSourceBoundary(db, authority, originChannel);
}

export interface DiscordPrivateSourceRecord {
  endpointId: string;
  channelId: string;
}

/**
 * Lists all recorded `discord_private_source` taint markers for a task across
 * ALL Discord endpoints in the company so a second bot connection cannot bypass
 * another endpoint's private-source taint.
 */
export async function listDiscordPrivateSources(
  db: DiscordBoundaryDb,
  companyId: string,
  issueId: string,
): Promise<DiscordPrivateSourceRecord[]> {
  const rows = await db
    .select({
      endpointId: chatActions.endpointId,
      channelId: sql<string>`${chatActions.payload}->>'channelId'`,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.kind, "discord_private_source"),
        eq(chatActions.status, "processed"),
        sql`${chatActions.payload}->>'issueId' = ${issueId}`,
      ),
    );
  const seen = new Set<string>();
  const result: DiscordPrivateSourceRecord[] = [];
  for (const row of rows) {
    if (!row.channelId) continue;
    const key = `${row.endpointId}:${row.channelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ endpointId: row.endpointId, channelId: row.channelId });
  }
  return result;
}

export async function listDiscordPrivateSourceChannels(
  db: DiscordBoundaryDb,
  companyId: string,
  endpointId: string,
  issueId: string,
): Promise<string[]> {
  const sources = await listDiscordPrivateSources(db, companyId, issueId);
  return [
    ...new Set(
      sources
        .filter((source) => source.endpointId === endpointId)
        .map((source) => source.channelId),
    ),
  ];
}

/**
 * Enforces the `discord_private_source` taint boundary for automatic
 * `chat_publications` in `publications/authorization.ts`.
 *
 * A tainted task may only publish on the same Discord endpoint to:
 * - the exact single private source channel/thread, OR
 * - the requester's 1:1 DM (`isDirectMessage === true`).
 * Publishing to any public guild channel, a different private channel, or any
 * destination on a different Discord endpoint fails closed.
 */
export async function discordPublicationAllowed(
  db: DiscordBoundaryDb,
  companyId: string,
  endpointId: string,
  issueId: string | null | undefined,
  externalDestinationId: string | null | undefined,
  isDirectMessage: boolean,
): Promise<boolean> {
  if (!issueId) return true;
  const privateSources = await listDiscordPrivateSources(db, companyId, issueId);
  if (privateSources.length === 0) return true;
  if (privateSources.some((source) => source.endpointId !== endpointId)) {
    return false;
  }
  if (isDirectMessage) return true;
  const targetChannelId = extractDiscordChannelId(externalDestinationId);
  if (!targetChannelId) return false;
  return (
    privateSources.length === 1 &&
    privateSources[0]!.channelId === targetChannelId
  );
}

/**
 * Authorizes an explicit `discord_*` write against:
 * 1. Live channel/thread/DM permissions
 * 2. Allowed Channels (`responsesEnabled`) or `allowDirectMessages`
 * 3. `discord_private_source` taint boundary (fail closed against public channel exfiltration)
 */
export async function authorizeDiscordWrite(
  db: Db,
  authority: DiscordTaskAuthority,
  client: DiscordClient,
  channelId: string,
  requiredBotBits: bigint = 0n,
): Promise<AuthorizedDiscordChannel> {
  const authorized = await authorizeDiscordChannel(db, authority, client, channelId, {
    requireReadHistory: false,
  });

  if (authorized.surface === "dm") {
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden(
        "Direct messages are disabled for this Discord connection in Paperclip",
        { code: "discord_dm_disabled" },
      );
    }
  } else {
    if (!authorized.responsesEnabled) {
      throw forbidden(
        "This Discord channel is not enabled in Allowed Channels for bot writes",
        { code: "discord_channel_responses_disabled" },
      );
    }
    if (
      requiredBotBits !== 0n &&
      (authorized.botPermissions & requiredBotBits) !== requiredBotBits
    ) {
      throw forbidden(
        "Discord bot lacks the required permission for this write in this channel",
        { code: "discord_bot_missing_permissions" },
      );
    }
  }

  // Enforce discord_private_source taint boundary across all Discord endpoints
  const privateSources = await listDiscordPrivateSources(
    db,
    authority.endpoint.companyId,
    authority.issueId,
  );
  if (privateSources.length > 0) {
    if (
      privateSources.some(
        (source) => source.endpointId !== authority.endpoint.id,
      )
    ) {
      throw forbidden(
        "Private Discord content from another Discord connection cannot be written through a different Discord connection.",
        { code: "discord_private_research_boundary" },
      );
    }
    if (authorized.surface !== "dm") {
      const matchesSinglePrivateSource =
        privateSources.length === 1 &&
        privateSources[0]!.channelId === authorized.id;
      if (!matchesSinglePrivateSource) {
        throw forbidden(
          "Private Discord content cannot be posted to a public or different channel. Reply in the same private channel/thread or use discord_open_dm to send to the requester's 1:1 DM.",
          { code: "discord_private_research_boundary" },
        );
      }
    }
  }

  return authorized;
}
