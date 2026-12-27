import { and, eq, sql } from "drizzle-orm";
import { chatActions, chatEndpointResources, type Db } from "@paperclipai/db";
import { HttpError, forbidden, unprocessable } from "../../errors.js";
import type { SlackTaskAuthority } from "./slack-authority.js";
import {
  nextCursor,
  object,
  type slackClient,
  type SlackObject,
} from "./slack-client.js";

type Api = ReturnType<typeof slackClient>;
export async function authorizeSlackChannel(
  authority: Pick<SlackTaskAuthority, "endpoint" | "slackUserId">,
  api: Api,
  channelId: string,
) {
  let channel: SlackObject;
  try {
    channel = object(
      (await api("conversations.info", { channel: channelId })).channel,
    );
  } catch (error) {
    // Membership can disappear between listing and inspection. Slack also
    // hides inaccessible conversations with channel_not_found. Treat only
    // these definite access failures as denials; outages must still surface.
    if (
      error instanceof HttpError &&
      error.status === 422 &&
      ["slack_channel_not_found", "slack_not_in_channel"].includes(
        String(object(error.details).code),
      )
    ) {
      const slackCode = String(object(error.details).code);
      throw forbidden("This Slack channel is no longer accessible to the bot", {
        code:
          slackCode === "slack_not_in_channel"
            ? "slack_bot_not_in_channel"
            : "slack_channel_not_accessible",
      });
    }
    throw error;
  }
  if (
    channel.id !== channelId ||
    (channel.is_member !== true && channel.is_im !== true)
  )
    throw forbidden("Invite this bot to the channel before reading it", {
      code: "slack_bot_not_in_channel",
    });
  const user = object(
    (await api("users.info", { user: authority.slackUserId })).user,
  );
  if (
    user.id !== authority.slackUserId ||
    user.deleted === true ||
    user.is_bot === true ||
    user.team_id !== authority.endpoint.providerAccountId
  )
    throw forbidden(
      "The linked Slack user is no longer an active workspace member",
      { code: "slack_user_inactive" },
    );
  if (channel.is_im === true) {
    if (channel.user !== authority.slackUserId)
      throw forbidden("Other people's bot DMs are not accessible", {
        code: "slack_other_user_dm_forbidden",
      });
    return channel;
  }
  // Public channels follow workspace rules. Guests and Slack Connect users need
  // explicit channel membership, as do all private conversations.
  if (
    channel.is_private === true ||
    channel.is_mpim === true ||
    channel.is_ext_shared === true ||
    user.is_restricted === true ||
    user.is_ultra_restricted === true
  ) {
    let cursor = "";
    let found = false;
    const seen = new Set<string>();
    do {
      const page = await api("conversations.members", {
        channel: channelId,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (
        Array.isArray(page.members) &&
        page.members.includes(authority.slackUserId)
      ) {
        found = true;
        break;
      }
      cursor = nextCursor(page);
      if (cursor && seen.has(cursor))
        throw unprocessable("Slack returned incomplete membership information");
      seen.add(cursor);
      if (seen.size >= 100 && cursor)
        throw forbidden(
          "Channel membership could not be verified within the lookup limit",
          { code: "slack_membership_lookup_limit" },
        );
    } while (cursor);
    if (!found)
      throw forbidden(
        "The linked user must belong to this private or restricted channel",
        { code: "slack_user_not_in_channel" },
      );
  }
  return channel;
}

export async function authorizeSlackWrite(
  db: Db,
  authority: SlackTaskAuthority,
  api: Api,
  channelId: string,
) {
  const channel = await authorizeSlackChannel(authority, api, channelId);
  if (channel.is_archived === true)
    throw forbidden("This Slack channel is archived", {
      code: "slack_channel_archived",
    });
  if (channel.is_im === true) {
    if (!authority.endpoint.allowDirectMessages)
      throw forbidden("Direct messages are disabled", {
        code: "slack_dm_disabled",
      });
  } else {
    const [resource] = await db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, authority.endpoint.companyId),
          eq(chatEndpointResources.endpointId, authority.endpoint.id),
          eq(chatEndpointResources.providerResourceId, channelId),
          eq(chatEndpointResources.availability, "available"),
          eq(chatEndpointResources.enabled, true),
        ),
      );
    if (!resource) {
      if (channel.is_ext_shared === true) {
        throw forbidden(
          "Externally shared (Slack Connect) channels are not enabled for bot writes.",
          { code: "slack_external_channel_not_allowed" },
        );
      }
      throw forbidden(
        "Responses are disabled in this channel. Enable it in connection Settings first.",
        { code: "slack_channel_responses_disabled" },
      );
    }
  }
  if (
    !(await slackPublicationAllowed(
      db,
      authority.endpoint.companyId,
      authority.endpoint.id,
      authority.issueId,
      channelId,
      channel.is_im === true ? authority.slackUserId : null,
    ))
  )
    throw forbidden(
      "Private research may only be delivered in its source channel or a DM with the requester",
      { code: "slack_private_research_boundary" },
    );
  return channel;
}

type SlackBoundaryDb =
  | Db
  | Parameters<Parameters<Db["transaction"]>[0]>[0];

export function assertSlackReadBoundaryAllowed(
  authority: Pick<SlackTaskAuthority, "conversation">,
  channel: SlackObject,
): boolean {
  if (
    channel.is_private !== true &&
    channel.is_im !== true &&
    channel.is_mpim !== true
  )
    return false;
  if (
    authority.conversation &&
    !authority.conversation.isDirectMessage &&
    channel.id !==
      authority.conversation.externalConversationId.replace(/^slack:/, "")
  )
    throw forbidden(
      "Ask for cross-channel private research in a DM with the bot",
    );
  return true;
}

function slackReadBoundaryRow(
  authority: Pick<
    SlackTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "slackUserId"
  >,
  channel: SlackObject,
) {
  return {
    companyId: authority.endpoint.companyId,
    endpointId: authority.endpoint.id,
    conversationId: authority.conversation?.id ?? null,
    principalId: authority.principalId,
    kind: "slack_private_source" as const,
    status: "processed" as const,
    providerActionId: `slack-private:${authority.issueId}:${channel.id}:${authority.slackUserId}`,
    payload: {
      issueId: authority.issueId,
      channelId: channel.id,
      requesterId: authority.slackUserId,
      allowedDmChannel: authority.conversation?.isDirectMessage
        ? authority.conversation.externalConversationId.replace(/^slack:/, "")
        : null,
    },
  };
}

/** Persist only source identity, never retrieved message text. Commit before returning private data. */
export async function recordSlackReadBoundaries(
  db: SlackBoundaryDb,
  authority: Pick<
    SlackTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "slackUserId"
  >,
  channels: readonly SlackObject[],
) {
  const rows: ReturnType<typeof slackReadBoundaryRow>[] = [];
  const seen = new Set<string>();
  for (const channel of channels) {
    if (!assertSlackReadBoundaryAllowed(authority, channel)) continue;
    const id = String(channel.id);
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push(slackReadBoundaryRow(authority, channel));
  }
  if (rows.length === 0) return;
  if (rows.length === 1) {
    await db.insert(chatActions).values(rows[0]!).onConflictDoNothing();
    return;
  }
  await db.insert(chatActions).values(rows).onConflictDoNothing();
}

/** Persist only source identity, never retrieved message text. Commit before returning private data. */
export async function recordSlackReadBoundary(
  db: SlackBoundaryDb,
  authority: Pick<
    SlackTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "slackUserId"
  >,
  channel: SlackObject,
) {
  await recordSlackReadBoundaries(db, authority, [channel]);
}

export const SLACK_CHANNEL_LIST_CONCURRENCY = 8;

function isForbiddenSlackError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 403,
  );
}

export async function listAuthorizedSlackChannels(
  db: SlackBoundaryDb,
  authority: Pick<
    SlackTaskAuthority,
    "endpoint" | "issueId" | "conversation" | "principalId" | "slackUserId"
  >,
  api: Api,
  rawChannels: readonly SlackObject[],
  concurrency = SLACK_CHANNEL_LIST_CONCURRENCY,
): Promise<SlackObject[]> {
  const candidates = rawChannels.filter(
    (channel) => channel.is_member === true || channel.is_im === true,
  );
  if (candidates.length === 0) return [];

  const originChannelId =
    authority.conversation && !authority.conversation.isDirectMessage
      ? authority.conversation.externalConversationId.replace(/^slack:/, "")
      : null;

  const authorizedByIndex = new Array<SlackObject | null>(
    candidates.length,
  ).fill(null);
  let nextIndex = 0;
  let fatalError: { index: number; error: unknown } | null = null;
  const recordFatalError = (index: number, error: unknown) => {
    if (!fatalError || index < fatalError.index) {
      fatalError = { index, error };
    }
  };
  const hasFatalError = () => fatalError !== null;

  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), candidates.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!hasFatalError()) {
      const index = nextIndex++;
      if (index >= candidates.length) break;
      const channel = candidates[index]!;
      try {
        const authorized = await authorizeSlackChannel(
          authority,
          api,
          String(channel.id),
        );
        if (
          (authorized.is_private === true ||
            authorized.is_mpim === true ||
            authorized.is_im === true) &&
          originChannelId !== null &&
          authorized.id !== originChannelId
        ) {
          continue;
        }
        authorizedByIndex[index] = authorized;
      } catch (error) {
        // Access denials omit inaccessible channels; provider outages/rate limits
        // must remain visible rather than masquerading as an empty directory.
        if (isForbiddenSlackError(error)) continue;
        recordFatalError(index, error);
        break;
      }
    }
  });

  await Promise.all(workers);
  if (fatalError) throw (fatalError as { index: number; error: unknown }).error;

  const authorizedChannels = authorizedByIndex.filter(
    (channel): channel is SlackObject => channel !== null,
  );
  await recordSlackReadBoundaries(db, authority, authorizedChannels);
  return authorizedChannels.map((authorized) => ({
    id: authorized.id,
    name: authorized.name,
    private: authorized.is_private,
    direct: authorized.is_im,
  }));
}
export async function slackPublicationAllowed(
  db: Pick<Db, "select">,
  companyId: string,
  endpointId: string,
  issueId: string,
  channelId: string,
  directRecipient: string | null,
) {
  channelId = channelId.replace(/^slack:/, "");
  const sources = await db
    .select({ payload: chatActions.payload })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.endpointId, endpointId),
        eq(chatActions.kind, "slack_private_source"),
        sql`${chatActions.payload}->>'issueId' = ${issueId}`,
      ),
    );
  return sources.every(
    ({ payload }) =>
      payload.channelId === channelId ||
      payload.allowedDmChannel === channelId ||
      (directRecipient !== null && directRecipient === payload.requesterId),
  );
}

/** Initial messages in a private channel are already model context, even before
 * the first history call. Their publication boundary must cover tool writes. */
export async function recordSlackOriginBoundary(
  db: Db,
  authority: SlackTaskAuthority,
  api: Api,
) {
  if (!authority.conversation || authority.conversation.isDirectMessage) return;
  const origin = await authorizeSlackChannel(
    authority,
    api,
    authority.conversation.externalConversationId.replace(/^slack:/, ""),
  );
  await recordSlackReadBoundary(db, authority, origin);
}
