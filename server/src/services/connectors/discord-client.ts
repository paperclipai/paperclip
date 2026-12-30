import { HttpError, forbidden, unprocessable } from "../../errors.js";

export const DISCORD_API_BASE_URL = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_TEXT_FILE_BYTES = 256 * 1024;

export const ALLOWED_DISCORD_CDN_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export type DiscordObject = Record<string, unknown>;

export function discordObject(value: unknown): DiscordObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as DiscordObject)
    : {};
}

export function discordObjects(value: unknown): DiscordObject[] {
  return Array.isArray(value) ? value.map(discordObject) : [];
}

export interface DiscordUserRecord {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
  avatar?: string | null;
}

export interface DiscordGuildRecord {
  id: string;
  name?: string;
  owner_id?: string;
}

export interface DiscordRoleRecord {
  id: string;
  name?: string;
  permissions: string;
}

export interface DiscordMemberRecord {
  user?: DiscordUserRecord;
  nick?: string | null;
  roles: string[];
  joined_at?: string;
}

export interface DiscordOverwriteRecord {
  id: string;
  type: number; // 0 = role, 1 = member
  allow: string;
  deny: string;
}

export interface DiscordChannelRecord {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  topic?: string | null;
  parent_id?: string | null;
  position?: number;
  permission_overwrites?: DiscordOverwriteRecord[];
  recipients?: DiscordUserRecord[];
  thread_metadata?: {
    archived?: boolean;
    locked?: boolean;
    archive_timestamp?: string;
  };
  member?: {
    id?: string;
    user_id?: string;
  };
}

export interface DiscordAttachmentRecord {
  id: string;
  filename: string;
  size: number;
  url: string;
  proxy_url?: string;
  content_type?: string | null;
}

export interface DiscordReactionRecord {
  count: number;
  me: boolean;
  emoji: {
    id?: string | null;
    name?: string | null;
  };
}

export interface DiscordMessageRecord {
  id: string;
  channel_id: string;
  author?: DiscordUserRecord;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  pinned?: boolean;
  attachments?: DiscordAttachmentRecord[];
  reactions?: DiscordReactionRecord[];
  message_reference?: {
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
  };
}

export interface DiscordThreadMemberRecord {
  id?: string;
  user_id?: string;
  join_timestamp?: string;
  flags?: number;
}

export interface DiscordApplicationRecord {
  id: string;
  name?: string;
  flags?: number;
}

export function isAllowedDiscordCdnUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return ALLOWED_DISCORD_CDN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseDiscordRetryAfterMs(
  response: Response,
  body: DiscordObject,
): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number.parseFloat(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(300_000, Math.ceil(seconds * 1_000));
    }
    const asDate = Date.parse(header);
    if (Number.isFinite(asDate)) {
      return Math.min(300_000, Math.max(0, asDate - Date.now()));
    }
  }
  const bodyRetryAfter = body.retry_after;
  if (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter)) {
    return Math.min(300_000, Math.max(0, Math.ceil(bodyRetryAfter * 1_000)));
  }
  return 1_000;
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  tooLargeCode: string,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw unprocessable("Discord response exceeded the maximum allowed size", {
        code: tooLargeCode,
      });
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw unprocessable("Discord response exceeded the maximum allowed size", {
        code: tooLargeCode,
      });
    }
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw unprocessable("Discord response exceeded the maximum allowed size", {
        code: tooLargeCode,
      });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function mapDiscordHttpError(
  status: number,
  body: DiscordObject,
  response: Response,
  operation: string,
): HttpError {
  const discordCode = typeof body.code === "number" ? body.code : null;
  if (status === 429) {
    const retryAfterMs = parseDiscordRetryAfterMs(response, body);
    const retryAt = new Date(Date.now() + retryAfterMs).toISOString();
    return new HttpError(
      429,
      `Discord rate limited ${operation}. Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
      {
        code: "discord_rate_limited",
        retryable: true,
        retryAfterMs,
        retryAt,
        ...(discordCode !== null ? { discordCode } : {}),
      },
    );
  }
  if (status === 401) {
    return forbidden("Discord bot credentials were rejected", {
      code: "discord_credentials_rejected",
      ...(discordCode !== null ? { discordCode } : {}),
    });
  }
  if (status === 403) {
    return forbidden(`Discord denied permission for ${operation}`, {
      code: "discord_bot_missing_permissions",
      ...(discordCode !== null ? { discordCode } : {}),
    });
  }
  if (status === 404) {
    return new HttpError(404, `Discord resource not found for ${operation}`, {
      code: "discord_channel_not_accessible",
      ...(discordCode !== null ? { discordCode } : {}),
    });
  }
  if (status === 400) {
    return unprocessable(`Discord rejected ${operation}`, {
      code: "discord_operation_rejected",
      ...(discordCode !== null ? { discordCode } : {}),
    });
  }
  return new HttpError(
    status >= 500 ? 503 : 502,
    `Discord ${operation} failed with HTTP ${status}`,
    {
      code:
        status >= 500 ? "discord_service_unavailable" : "discord_http_error",
      ...(discordCode !== null ? { discordCode } : {}),
    },
  );
}

export interface DiscordClient {
  getCurrentUser(): Promise<DiscordUserRecord>;
  getCurrentApplication(): Promise<DiscordApplicationRecord>;
  getGuild(guildId: string): Promise<DiscordGuildRecord>;
  listGuildRoles(guildId: string): Promise<DiscordRoleRecord[]>;
  listGuildChannels(guildId: string): Promise<DiscordChannelRecord[]>;
  listGuildActiveThreads(guildId: string): Promise<{
    threads: DiscordChannelRecord[];
    members: DiscordThreadMemberRecord[];
  }>;
  getGuildMember(guildId: string, userId: string): Promise<DiscordMemberRecord>;
  listGuildMembers(
    guildId: string,
    opts?: { limit?: number; after?: string },
  ): Promise<DiscordMemberRecord[]>;
  getChannel(channelId: string): Promise<DiscordChannelRecord>;
  getThreadMember(
    threadId: string,
    userId: string,
  ): Promise<DiscordThreadMemberRecord>;
  listThreadMembers(
    threadId: string,
    opts?: { limit?: number; after?: string },
  ): Promise<DiscordThreadMemberRecord[]>;
  listArchivedThreads(
    channelId: string,
    kind: "public" | "private",
    opts?: { before?: string; limit?: number },
  ): Promise<{
    threads: DiscordChannelRecord[];
    members: DiscordThreadMemberRecord[];
    has_more?: boolean;
  }>;
  listMessages(
    channelId: string,
    opts?: { before?: string; after?: string; around?: string; limit?: number },
  ): Promise<DiscordMessageRecord[]>;
  getMessage(
    channelId: string,
    messageId: string,
  ): Promise<DiscordMessageRecord>;
  createDm(recipientUserId: string): Promise<DiscordChannelRecord>;
  postMessage(
    channelId: string,
    input: { content: string; replyToMessageId?: string },
  ): Promise<DiscordMessageRecord>;
  editMessage(
    channelId: string,
    messageId: string,
    input: { content: string },
  ): Promise<DiscordMessageRecord>;
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  uploadFile(
    channelId: string,
    input: {
      filename: string;
      contentType: string;
      bytes: Buffer;
      content?: string;
      replyToMessageId?: string;
    },
  ): Promise<DiscordMessageRecord>;
  addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void>;
  removeOwnReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void>;
  pinMessage(channelId: string, messageId: string): Promise<void>;
  unpinMessage(channelId: string, messageId: string): Promise<void>;
  fetchCdnText(url: string): Promise<{ text: string; byteLength: number }>;
}

export function createDiscordClient(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): DiscordClient {
  async function requestJson<T>(
    method: string,
    path: string,
    operation: string,
    init?: {
      body?: unknown;
      formData?: FormData;
      allowEmpty?: boolean;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bot ${botToken}`,
      "user-agent": "PaperclipDiscordTools/1.0",
    };
    let body: BodyInit | undefined;
    if (init?.formData) {
      body = init.formData;
    } else if (init?.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }

    let response: Response;
    try {
      response = await fetchImpl(`${DISCORD_API_BASE_URL}${path}`, {
        method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const isTimeout =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      throw new HttpError(
        503,
        isTimeout
          ? `Discord ${operation} timed out`
          : `Discord ${operation} failed due to a transport error`,
        {
          code: isTimeout
            ? "discord_request_timeout"
            : "discord_transport_uncertain",
        },
      );
    }

    if (response.status === 204) {
      if (init?.allowEmpty) return undefined as T;
      return {} as T;
    }

    const rawBytes = await readBoundedBytes(
      response,
      MAX_JSON_RESPONSE_BYTES,
      "discord_response_too_large",
    );
    const rawText = new TextDecoder().decode(rawBytes);
    let parsed: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        if (!response.ok) {
          throw mapDiscordHttpError(response.status, {}, response, operation);
        }
        throw new HttpError(
          502,
          `Discord returned unreadable JSON for ${operation}`,
          { code: "discord_invalid_response" },
        );
      }
    }

    if (!response.ok) {
      throw mapDiscordHttpError(
        response.status,
        discordObject(parsed),
        response,
        operation,
      );
    }
    return parsed as T;
  }

  return {
    getCurrentUser: () =>
      requestJson<DiscordUserRecord>("GET", "/users/@me", "bot identity lookup"),

    getCurrentApplication: () =>
      requestJson<DiscordApplicationRecord>(
        "GET",
        "/oauth2/applications/@me",
        "application lookup",
      ),

    getGuild: (guildId) =>
      requestJson<DiscordGuildRecord>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}`,
        "guild lookup",
      ),

    listGuildRoles: (guildId) =>
      requestJson<DiscordRoleRecord[]>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}/roles`,
        "guild roles lookup",
      ),

    listGuildChannels: (guildId) =>
      requestJson<DiscordChannelRecord[]>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}/channels`,
        "guild channels lookup",
      ),

    listGuildActiveThreads: (guildId) =>
      requestJson<{
        threads: DiscordChannelRecord[];
        members: DiscordThreadMemberRecord[];
      }>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}/threads/active`,
        "active threads lookup",
      ),

    getGuildMember: (guildId, userId) =>
      requestJson<DiscordMemberRecord>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
        "guild member lookup",
      ),

    listGuildMembers: (guildId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.limit) qs.set("limit", String(opts.limit));
      if (opts?.after) qs.set("after", opts.after);
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return requestJson<DiscordMemberRecord[]>(
        "GET",
        `/guilds/${encodeURIComponent(guildId)}/members${suffix}`,
        "guild members list",
      );
    },

    getChannel: (channelId) =>
      requestJson<DiscordChannelRecord>(
        "GET",
        `/channels/${encodeURIComponent(channelId)}`,
        "channel lookup",
      ),

    getThreadMember: (threadId, userId) =>
      requestJson<DiscordThreadMemberRecord>(
        "GET",
        `/channels/${encodeURIComponent(threadId)}/thread-members/${encodeURIComponent(userId)}`,
        "thread member lookup",
      ),

    listThreadMembers: (threadId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.limit) qs.set("limit", String(opts.limit));
      if (opts?.after) qs.set("after", opts.after);
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return requestJson<DiscordThreadMemberRecord[]>(
        "GET",
        `/channels/${encodeURIComponent(threadId)}/thread-members${suffix}`,
        "thread members list",
      );
    },

    listArchivedThreads: (channelId, kind, opts) => {
      const qs = new URLSearchParams();
      if (opts?.before) qs.set("before", opts.before);
      if (opts?.limit) qs.set("limit", String(opts.limit));
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return requestJson<{
        threads: DiscordChannelRecord[];
        members: DiscordThreadMemberRecord[];
        has_more?: boolean;
      }>(
        "GET",
        `/channels/${encodeURIComponent(channelId)}/threads/archived/${kind}${suffix}`,
        `archived ${kind} threads lookup`,
      );
    },

    listMessages: (channelId, opts) => {
      const qs = new URLSearchParams();
      if (opts?.before) qs.set("before", opts.before);
      if (opts?.after) qs.set("after", opts.after);
      if (opts?.around) qs.set("around", opts.around);
      if (opts?.limit) qs.set("limit", String(opts.limit));
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return requestJson<DiscordMessageRecord[]>(
        "GET",
        `/channels/${encodeURIComponent(channelId)}/messages${suffix}`,
        "channel messages lookup",
      );
    },

    getMessage: (channelId, messageId) =>
      requestJson<DiscordMessageRecord>(
        "GET",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
        "message lookup",
      ),

    createDm: (recipientUserId) =>
      requestJson<DiscordChannelRecord>(
        "POST",
        "/users/@me/channels",
        "DM creation",
        { body: { recipient_id: recipientUserId } },
      ),

    postMessage: (channelId, input) =>
      requestJson<DiscordMessageRecord>(
        "POST",
        `/channels/${encodeURIComponent(channelId)}/messages`,
        "message send",
        {
          body: {
            content: input.content,
            ...(input.replyToMessageId
              ? {
                  message_reference: {
                    message_id: input.replyToMessageId,
                    fail_if_not_exists: false,
                  },
                }
              : {}),
          },
        },
      ),

    editMessage: (channelId, messageId, input) =>
      requestJson<DiscordMessageRecord>(
        "PATCH",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
        "message edit",
        { body: { content: input.content } },
      ),

    deleteMessage: (channelId, messageId) =>
      requestJson<void>(
        "DELETE",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
        "message delete",
        { allowEmpty: true },
      ),

    uploadFile: (channelId, input) => {
      const formData = new FormData();
      const payloadJson: Record<string, unknown> = {
        ...(input.content ? { content: input.content } : {}),
        ...(input.replyToMessageId
          ? {
              message_reference: {
                message_id: input.replyToMessageId,
                fail_if_not_exists: false,
              },
            }
          : {}),
        attachments: [{ id: 0, filename: input.filename }],
      };
      formData.append("payload_json", JSON.stringify(payloadJson));
      const blob = new Blob([new Uint8Array(input.bytes)], {
        type: input.contentType || "application/octet-stream",
      });
      formData.append("files[0]", blob, input.filename);
      return requestJson<DiscordMessageRecord>(
        "POST",
        `/channels/${encodeURIComponent(channelId)}/messages`,
        "file upload",
        { formData },
      );
    },

    addReaction: (channelId, messageId, emoji) =>
      requestJson<void>(
        "PUT",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
        "reaction add",
        { allowEmpty: true },
      ),

    removeOwnReaction: (channelId, messageId, emoji) =>
      requestJson<void>(
        "DELETE",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
        "reaction remove",
        { allowEmpty: true },
      ),

    pinMessage: (channelId, messageId) =>
      requestJson<void>(
        "PUT",
        `/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`,
        "message pin",
        { allowEmpty: true },
      ),

    unpinMessage: (channelId, messageId) =>
      requestJson<void>(
        "DELETE",
        `/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`,
        "message unpin",
        { allowEmpty: true },
      ),

    // Strictly fetches only from verified Discord CDN hosts without ever sending the bot token.
    fetchCdnText: async (url: string) => {
      if (!isAllowedDiscordCdnUrl(url)) {
        throw forbidden("Attachment URL is not on a verified Discord CDN host", {
          code: "discord_cdn_host_forbidden",
        });
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, "Failed to fetch Discord CDN attachment", {
          code: "discord_cdn_fetch_failed",
        });
      }
      if (!response.ok) {
        throw new HttpError(
          502,
          `Discord CDN attachment fetch failed with HTTP ${response.status}`,
          { code: "discord_cdn_fetch_failed" },
        );
      }
      const bytes = await readBoundedBytes(
        response,
        MAX_INLINE_TEXT_FILE_BYTES,
        "discord_attachment_too_large",
      );
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { text, byteLength: bytes.byteLength };
    },
  };
}
