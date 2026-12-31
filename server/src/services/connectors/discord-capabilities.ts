import {
  chatEndpointResources,
  chatEndpoints,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  DISCORD_OPTIONAL_PERMISSIONS,
  DISCORD_REQUIRED_PERMISSIONS,
  DISCORD_TOOLS,
  type DiscordPermissionName,
  type DiscordToolCapabilities,
} from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { notFound } from "../../errors.js";
import { secretService } from "../secrets.js";
import {
  computeDiscordChannelPermissions,
  DISCORD_PERMISSION_BITS,
} from "./discord-access.js";
import { createDiscordClient } from "./discord-client.js";

const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19);

const PERMISSION_DETAILS: Record<
  DiscordPermissionName,
  { bit: bigint; detail: string }
> = {
  VIEW_CHANNEL: {
    bit: DISCORD_PERMISSION_BITS.VIEW_CHANNEL,
    detail: "Required to discover and inspect channels and threads.",
  },
  READ_MESSAGE_HISTORY: {
    bit: DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY,
    detail: "Required for discord_history, discord_thread, discord_message, and discord_search.",
  },
  SEND_MESSAGES: {
    bit: DISCORD_PERMISSION_BITS.SEND_MESSAGES,
    detail: "Required to post messages in allowed guild channels.",
  },
  SEND_MESSAGES_IN_THREADS: {
    bit: DISCORD_PERMISSION_BITS.SEND_MESSAGES_IN_THREADS,
    detail: "Required to post replies inside public and private threads.",
  },
  CREATE_PUBLIC_THREADS: {
    bit: DISCORD_PERMISSION_BITS.CREATE_PUBLIC_THREADS,
    detail: "Required to create task threads from channel mentions.",
  },
  ADD_REACTIONS: {
    bit: DISCORD_PERMISSION_BITS.ADD_REACTIONS,
    detail: "Required for discord_add_reaction and receipt reactions.",
  },
  EMBED_LINKS: {
    bit: DISCORD_PERMISSION_BITS.EMBED_LINKS,
    detail: "Required for rich link previews and structured embeds.",
  },
  ATTACH_FILES: {
    bit: DISCORD_PERMISSION_BITS.ATTACH_FILES,
    detail: "Required for discord_upload_file task attachment uploads.",
  },
  MANAGE_MESSAGES: {
    bit: DISCORD_PERMISSION_BITS.MANAGE_MESSAGES,
    detail: "Optional permission required for discord_pin_message and approval-gated discord_unpin_message.",
  },
};

export async function discordCapabilities(
  db: Db,
  companyId: string,
  endpointId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscordToolCapabilities> {
  const [row] = await db
    .select({ endpoint: chatEndpoints, connection: toolConnections })
    .from(chatEndpoints)
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, companyId),
      ),
    )
    .where(
      and(
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.id, endpointId),
        eq(chatEndpoints.provider, "discord"),
      ),
    );

  if (
    !row ||
    !row.connection.enabled ||
    !["active", "verifying"].includes(row.endpoint.status)
  ) {
    throw notFound("Active Discord connection not found");
  }

  const secrets = secretService(db);
  const botTokenRef = row.connection.credentialSecretRefs.find(
    (r) => r.configPath === "credentials.botToken",
  );
  if (!botTokenRef) {
    throw notFound("Discord bot token credential is unavailable");
  }
  const botToken = await secrets.resolveSecretValue(
    companyId,
    botTokenRef.secretId,
    botTokenRef.versionSelector ?? "latest",
    {
      consumerType: "tool_connection",
      consumerId: row.connection.id,
      configPath: botTokenRef.configPath,
      actorType: "system",
      actorId: null,
    },
  );

  const client = createDiscordClient(botToken, fetchImpl);
  const guildId = row.endpoint.providerAccountId;
  const botUserId = row.endpoint.botExternalId;

  const [user, application, guild, roles, botMember, channels, resources] =
    await Promise.all([
      client.getCurrentUser().catch(() => null),
      client.getCurrentApplication().catch(() => null),
      guildId ? client.getGuild(guildId).catch(() => null) : Promise.resolve(null),
      guildId
        ? client.listGuildRoles(guildId).catch(() => null)
        : Promise.resolve(null),
      guildId && botUserId
        ? client.getGuildMember(guildId, botUserId).catch(() => null)
        : Promise.resolve(null),
      guildId
        ? client.listGuildChannels(guildId).catch(() => null)
        : Promise.resolve(null),
      db
        .select()
        .from(chatEndpointResources)
        .where(
          and(
            eq(chatEndpointResources.companyId, companyId),
            eq(chatEndpointResources.endpointId, endpointId),
            eq(chatEndpointResources.availability, "available"),
          ),
        )
        .limit(10),
    ]);

  const botTokenAvailable = Boolean(user?.bot && user.id);
  const guildVerified = Boolean(guild && guild.id === guildId && botMember);
  const messageContentIntentEnabled = Boolean(
    application && ((application.flags ?? 0) & MESSAGE_CONTENT_FLAGS) !== 0,
  );

  // Pick a representative allowed channel (or first text channel) to inspect effective bot permissions.
  const enabledResourceIds = new Set(
    resources.filter((r) => r.enabled).map((r) => r.providerResourceId),
  );
  const sampleChannel =
    channels?.find((ch) => enabledResourceIds.has(ch.id)) ??
    channels?.find((ch) => ch.type === 0) ??
    null;

  const effectivePerms =
    guild && roles && botMember && sampleChannel && botUserId
      ? computeDiscordChannelPermissions({
          guild,
          roles,
          member: { roles: botMember.roles, userId: botUserId },
          channel: sampleChannel,
        })
      : null;

  const allPermissionNames: DiscordPermissionName[] = [
    ...DISCORD_REQUIRED_PERMISSIONS,
    ...DISCORD_OPTIONAL_PERMISSIONS,
  ];
  const requiredSet = new Set<DiscordPermissionName>(DISCORD_REQUIRED_PERMISSIONS);

  const permissions: DiscordToolCapabilities["permissions"] =
    allPermissionNames.map((name) => {
      const meta = PERMISSION_DETAILS[name];
      const status: "granted" | "missing" | "unverified" =
        effectivePerms === null
          ? "unverified"
          : (effectivePerms & meta.bit) === meta.bit
            ? "granted"
            : "missing";
      return {
        permission: name,
        required: requiredSet.has(name),
        status,
        detail: meta.detail,
      };
    });

  const missingPermissions = permissions
    .filter((entry) => entry.required && entry.status === "missing")
    .map((entry) => entry.permission);

  const grantedSet = new Set(
    permissions
      .filter((entry) => entry.status === "granted")
      .map((entry) => entry.permission),
  );
  const missingSet = new Set(
    permissions
      .filter((entry) => entry.status === "missing")
      .map((entry) => entry.permission),
  );

  return {
    botTokenAvailable,
    guildVerified,
    messageContentIntentEnabled,
    checkedChannel: sampleChannel
      ? {
          id: sampleChannel.id,
          name: sampleChannel.name
            ? `#${sampleChannel.name}`
            : sampleChannel.id,
        }
      : null,
    permissions,
    missingPermissions,
    limitations: [
      "Reads verify both the bot's and the linked requester's live Discord server role and channel permission overwrites on every call.",
      "Private threads (type 12) additionally verify live requester thread membership before returning any content.",
      "Inline file reading (discord_file) fetches UTF-8 text up to 256 KiB only from cdn.discordapp.com / media.discordapp.net without sending the bot token.",
      "Reading a 1:1 DM, private thread, or restricted channel taints the run so writes and automatic replies cannot leave to public channels.",
    ],
    tools: DISCORD_TOOLS.map((tool) => {
      let available: boolean | null = null;
      if (tool.transport === "durable_receipt") {
        available = true;
      } else if (!botTokenAvailable || !guildVerified) {
        available = false;
      } else if (tool.permissions.length === 0) {
        available = true;
      } else if (tool.permissions.some((p) => missingSet.has(p))) {
        available = false;
      } else if (tool.permissions.every((p) => grantedSet.has(p))) {
        available = true;
      }
      return {
        name: tool.name,
        description: tool.description,
        risk: tool.risk,
        available,
      };
    }),
  };
}
