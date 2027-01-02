import type { ChatProvider } from "@paperclipai/shared";

type ProviderLinkInput = {
  provider: ChatProvider;
  providerAccountId?: string | null;
  botUsername?: string | null;
  threadId: string;
  providerMessageId: string;
  raw?: unknown;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function nestedString(
  value: unknown,
  ...path: readonly string[]
): string | null {
  let current: unknown = value;
  for (const key of path) current = object(current)?.[key];
  return typeof current === "string" && current.trim() ? current.trim() : null;
}

function decodeBase64Url(value: string): string | null {
  try {
    return Buffer.from(value, "base64url").toString("utf8");
  } catch {
    return null;
  }
}

function teamsConversationLink(input: ProviderLinkInput): string | null {
  const parts = input.threadId.split(":");
  // Canonical ids keep the mutable Bot Connector serviceUrl out of identity:
  //   teams:<conversation>[:<conversationType>]
  // Keep accepting the pre-canonical route-bearing forms as existing
  // conversation rows and publications may still contain them:
  //   teams:<conversation>:<serviceUrl>[:<conversationType>]
  if (parts[0] !== "teams" || parts.length < 2 || parts.length > 4) return null;
  const encodedConversationId = parts[1];
  if (!encodedConversationId) return null;
  const encoded = decodeBase64Url(encodedConversationId);
  if (!encoded) return null;
  const [chatOrChannelId, encodedRootMessageId] = encoded.split(
    ";messageid=",
    2,
  );
  if (!chatOrChannelId) return null;
  const raw = object(input.raw);
  const canonicalConversationType =
    parts.length === 3 &&
    (parts[2] === "personal" ||
      parts[2] === "groupChat" ||
      parts[2] === "channel")
      ? parts[2]
      : null;
  const conversationType =
    parts[3] ??
    canonicalConversationType ??
    nestedString(raw, "conversation", "conversationType");
  const messageId =
    encodedRootMessageId ||
    nestedString(raw, "replyToId") ||
    nestedString(raw, "id") ||
    input.providerMessageId;
  if (!messageId) return null;

  if (conversationType === "personal" || conversationType === "groupChat") {
    const context = encodeURIComponent(JSON.stringify({ contextType: "chat" }));
    return `https://teams.microsoft.com/l/message/${encodeURIComponent(chatOrChannelId)}/${encodeURIComponent(messageId)}?context=${context}`;
  }

  const tenantId =
    nestedString(raw, "conversation", "tenantId") ||
    nestedString(raw, "channelData", "tenant", "id") ||
    input.providerAccountId?.trim() ||
    null;
  const groupId =
    nestedString(raw, "channelData", "team", "aadGroupId") ||
    nestedString(raw, "channelData", "team", "id");
  const channelId =
    nestedString(raw, "channelData", "channel", "id") || chatOrChannelId;
  if (!tenantId || !groupId || !channelId) return null;
  const params = new URLSearchParams({
    tenantId,
    groupId,
    parentMessageId: messageId,
    createdTime: messageId,
  });
  const teamName = nestedString(raw, "channelData", "team", "name");
  const channelName = nestedString(raw, "channelData", "channel", "name");
  if (teamName) params.set("teamName", teamName);
  if (channelName) params.set("channelName", channelName);
  return `https://teams.microsoft.com/l/message/${encodeURIComponent(channelId)}/${encodeURIComponent(messageId)}?${params.toString()}`;
}

function telegramConversationLink(input: ProviderLinkInput): string | null {
  const parts = input.threadId.split(":");
  if (parts[0] !== "telegram" || parts.length < 2 || parts.length > 3)
    return null;
  const chatId = parts[1];
  const topicId = parts[2];
  const raw = object(input.raw);
  const chat = object(raw?.chat);
  const botUsername = input.botUsername?.replace(/^@/, "").trim();
  const botUrl = botUsername
    ? `https://t.me/${encodeURIComponent(botUsername)}`
    : null;
  // A private chat's username belongs to the human, not the bot. Telegram's
  // /username/message links apply only to groups and channels; DMs must open
  // the configured bot instead, including legacy messages without chat.type.
  if (chat?.type === "private" || /^[1-9]\d*$/.test(chatId ?? "")) {
    return botUrl;
  }
  const username =
    (typeof chat?.username === "string" ? chat.username.trim() : "") || null;
  const messageId =
    typeof raw?.message_id === "number" || typeof raw?.message_id === "string"
      ? String(raw.message_id)
      : input.providerMessageId;
  if (username) {
    if (topicId && messageId) {
      return `https://t.me/${encodeURIComponent(username)}/${encodeURIComponent(topicId)}/${encodeURIComponent(messageId)}`;
    }
    const target = topicId || messageId;
    if (target) {
      return `https://t.me/${encodeURIComponent(username)}/${encodeURIComponent(target)}`;
    }
  }
  const privateSupergroupMatch = /^-100(\d+)$/.exec(chatId ?? "");
  if (privateSupergroupMatch) {
    const channel = privateSupergroupMatch[1]!;
    if (topicId && messageId) {
      return `https://t.me/c/${encodeURIComponent(channel)}/${encodeURIComponent(topicId)}/${encodeURIComponent(messageId)}`;
    }
    const target = topicId || messageId;
    if (target) {
      return `https://t.me/c/${encodeURIComponent(channel)}/${encodeURIComponent(target)}`;
    }
  }
  return botUrl;
}

/** Produces only documented HTTPS provider links from stable, verified IDs. */
export function chatProviderConversationUrl(
  input: ProviderLinkInput,
): string | null {
  if (input.provider === "github") {
    const rawUrl = nestedString(input.raw, "comment", "html_url");
    if (rawUrl) {
      try {
        const url = new URL(rawUrl);
        if (
          url.protocol === "https:" &&
          url.hostname === "github.com" &&
          /^\/[^/]+\/[^/]+\/(issues|pull)\/\d+/.test(url.pathname)
        ) {
          return url.toString();
        }
      } catch {
        // Fall through to a URL derived from the verified native identifiers.
      }
    }
    const issue = /^github:([^/]+)\/([^:]+):issue:(\d+)$/.exec(input.threadId);
    if (issue)
      return `https://github.com/${encodeURIComponent(issue[1])}/${encodeURIComponent(issue[2])}/issues/${encodeURIComponent(issue[3])}#issuecomment-${encodeURIComponent(input.providerMessageId)}`;
    const review = /^github:([^/]+)\/([^:]+):(\d+)(?::rc:(\d+))?$/.exec(
      input.threadId,
    );
    if (review) {
      const anchor = review[4]
        ? `discussion_r${review[4]}`
        : `issuecomment-${input.providerMessageId}`;
      return `https://github.com/${encodeURIComponent(review[1])}/${encodeURIComponent(review[2])}/pull/${encodeURIComponent(review[3])}#${anchor}`;
    }
    return null;
  }
  if (input.provider === "slack" && input.providerAccountId) {
    const match = /^slack:([^:]+):(.*)$/.exec(input.threadId);
    if (!match) return null;
    if (!match[2]) {
      const params = new URLSearchParams({
        channel: match[1],
        team: input.providerAccountId,
      });
      return `https://slack.com/app_redirect?${params.toString()}`;
    }
    return `https://app.slack.com/client/${encodeURIComponent(input.providerAccountId)}/${encodeURIComponent(match[1])}/thread/${encodeURIComponent(`${match[1]}-${match[2].replace(".", "")}`)}`;
  }
  if (input.provider === "discord") {
    const match = /^discord:(\d+):(\d+)(?::(\d+))?$/.exec(input.threadId);
    if (!match) return null;
    const destination = match[3] ?? match[2];
    return `https://discord.com/channels/${encodeURIComponent(match[1])}/${encodeURIComponent(destination)}/${encodeURIComponent(input.providerMessageId)}`;
  }
  if (input.provider === "microsoft-teams") return teamsConversationLink(input);
  if (input.provider === "telegram") return telegramConversationLink(input);
  return null;
}
