/**
 * Minimal Zulip REST and real-time event queue client using native `fetch`.
 * Zero external runtime dependencies so both Paperclip upstream and stripped-TS
 * container overlays run it directly.
 */

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function normalizeZulipSiteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Zulip site URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Zulip site URL must be a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Zulip site URL must use http or https");
  }
  // Zulip sends the bot API key via HTTP Basic Auth on every request. Require
  // https outside loopback unless PAPERCLIP_ZULIP_ALLOW_HTTP=1 is explicitly
  // set for private container or test networks.
  if (
    parsed.protocol === "http:" &&
    !isLoopbackHostname(parsed.hostname) &&
    process.env.PAPERCLIP_ZULIP_ALLOW_HTTP !== "1"
  ) {
    throw new Error(
      "Zulip site URL must use https (http is allowed only for localhost or when PAPERCLIP_ZULIP_ALLOW_HTTP=1)",
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Zulip site URL must not include embedded credentials");
  }
  parsed.hash = "";
  parsed.search = "";
  const cleanedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanedPath}`;
}

export class ZulipApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = "ZulipApiError";
    this.status = status;
    this.code = options?.code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export interface ZulipBotProfile {
  userId: number;
  email: string;
  fullName: string;
  isBot: boolean;
  avatarUrl: string | null;
}

export interface ZulipSubscription {
  streamId: number;
  name: string;
  description: string;
  isPrivate: boolean;
}

export interface ZulipRegisteredQueue {
  queueId: string;
  lastEventId: number;
}

export interface ZulipDisplayRecipientUser {
  id: number;
  email?: string;
  full_name?: string;
  is_mirror_dummy?: boolean;
}

export interface ZulipRawMessage {
  id: number;
  type: "stream" | "private";
  sender_id: number;
  sender_email: string;
  sender_full_name: string;
  sender_realm_str?: string;
  timestamp: number;
  content: string;
  subject?: string;
  stream_id?: number;
  display_recipient: string | ZulipDisplayRecipientUser[];
  is_me_message?: boolean;
}

export interface ZulipRawEvent {
  id: number;
  type: string;
  message?: ZulipRawMessage;
  flags?: string[];
}

export type ZulipMessageTarget =
  | { kind: "stream"; streamId: number; topic: string }
  | { kind: "direct"; userIds: number[] };

export interface ZulipClientOptions {
  siteUrl: string;
  botEmail: string;
  apiKey: string;
  fetchImpl?: typeof globalThis.fetch;
}

interface ZulipApiEnvelope {
  result?: string;
  msg?: string;
  code?: string;
  [key: string]: unknown;
}

export class ZulipClient {
  readonly siteUrl: string;
  readonly botEmail: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly authHeader: string;

  constructor(options: ZulipClientOptions) {
    this.siteUrl = normalizeZulipSiteUrl(options.siteUrl);
    const email = options.botEmail.trim();
    const key = options.apiKey.trim();
    if (!email) throw new Error("Zulip bot email is required");
    if (!key) throw new Error("Zulip API key is required");
    this.botEmail = email;
    this.apiKey = key;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.authHeader = `Basic ${Buffer.from(`${this.botEmail}:${this.apiKey}`).toString("base64")}`;
  }

  private async request<T extends ZulipApiEnvelope>(
    path: string,
    init: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      form?: Record<string, string>;
      query?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const url = new URL(`${this.siteUrl}${path}`);
    if (init.query) {
      for (const [key, value] of Object.entries(init.query)) {
        url.searchParams.set(key, value);
      }
    }
    const headers: Record<string, string> = {
      authorization: this.authHeader,
      accept: "application/json",
    };
    let body: string | undefined;
    if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(init.form)) {
        params.set(key, value);
      }
      body = params.toString();
    }
    const timeoutSignal = AbortSignal.timeout(init.timeoutMs ?? 20_000);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchImpl(url, {
      method: init.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    });

    const retryAfterRaw = response.headers.get("retry-after");
    const retryAfterParsed = retryAfterRaw ? Number(retryAfterRaw) : NaN;
    const retryAfterSeconds =
      Number.isFinite(retryAfterParsed) && retryAfterParsed > 0
        ? retryAfterParsed
        : undefined;

    let payload: ZulipApiEnvelope;
    try {
      payload = (await response.json()) as ZulipApiEnvelope;
    } catch {
      throw new ZulipApiError(
        `Zulip returned an unreadable response (${response.status})`,
        response.status,
        { retryAfterSeconds },
      );
    }

    if (!response.ok || payload.result === "error") {
      const msg =
        typeof payload.msg === "string" && payload.msg.trim()
          ? payload.msg.trim()
          : `Zulip API failed (${response.status})`;
      const code =
        typeof payload.code === "string" && payload.code.trim()
          ? payload.code.trim()
          : undefined;
      throw new ZulipApiError(msg, response.status, {
        code,
        retryAfterSeconds,
      });
    }

    return payload as T;
  }

  async verify(timeoutMs = 10_000): Promise<ZulipBotProfile> {
    const data = await this.request<{
      result: string;
      user_id?: unknown;
      email?: unknown;
      full_name?: unknown;
      is_bot?: unknown;
      avatar_url?: unknown;
    }>("/api/v1/users/me", {
      method: "GET",
      timeoutMs,
    });
    if (
      typeof data.user_id !== "number" ||
      !Number.isSafeInteger(data.user_id) ||
      typeof data.email !== "string"
    ) {
      throw new ZulipApiError(
        "Zulip /users/me response did not return a valid bot profile",
        502,
      );
    }
    return {
      userId: data.user_id,
      email: data.email,
      fullName:
        typeof data.full_name === "string" && data.full_name.trim()
          ? data.full_name.trim()
          : data.email,
      isBot: data.is_bot === true,
      avatarUrl:
        typeof data.avatar_url === "string" && data.avatar_url.trim()
          ? data.avatar_url.trim()
          : null,
    };
  }

  async listSubscriptions(timeoutMs = 15_000): Promise<ZulipSubscription[]> {
    const data = await this.request<{
      result: string;
      subscriptions?: Array<{
        stream_id?: unknown;
        name?: unknown;
        description?: unknown;
        invite_only?: unknown;
        is_archived?: unknown;
      }>;
    }>("/api/v1/users/me/subscriptions", {
      method: "GET",
      timeoutMs,
    });
    const list = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    const results: ZulipSubscription[] = [];
    for (const sub of list) {
      if (
        typeof sub.stream_id !== "number" ||
        !Number.isSafeInteger(sub.stream_id) ||
        typeof sub.name !== "string" ||
        sub.is_archived === true
      ) {
        continue;
      }
      results.push({
        streamId: sub.stream_id,
        name: sub.name,
        description:
          typeof sub.description === "string" ? sub.description.trim() : "",
        isPrivate: sub.invite_only === true,
      });
    }
    return results;
  }

  async registerQueue(signal?: AbortSignal): Promise<ZulipRegisteredQueue> {
    const data = await this.request<{
      result: string;
      queue_id?: unknown;
      last_event_id?: unknown;
    }>("/api/v1/register", {
      method: "POST",
      form: {
        event_types: JSON.stringify(["message"]),
        apply_markdown: "false",
        all_public_streams: "false",
      },
      timeoutMs: 25_000,
      signal,
    });
    if (
      typeof data.queue_id !== "string" ||
      !data.queue_id ||
      typeof data.last_event_id !== "number" ||
      !Number.isSafeInteger(data.last_event_id)
    ) {
      throw new ZulipApiError(
        "Zulip /register did not return a valid event queue",
        502,
      );
    }
    return {
      queueId: data.queue_id,
      lastEventId: data.last_event_id,
    };
  }

  async getEvents(
    queueId: string,
    lastEventId: number,
    signal?: AbortSignal,
    // Zulip long-poll /api/v1/events emits heartbeats every ~60s and closes
    // idle queues around ~90s; 95s avoids premature reconnect churn while still
    // bounding hung TCP connections.
    timeoutMs = 95_000,
  ): Promise<ZulipRawEvent[]> {
    const data = await this.request<{
      result: string;
      events?: unknown;
    }>("/api/v1/events", {
      method: "GET",
      query: {
        queue_id: queueId,
        last_event_id: String(lastEventId),
      },
      timeoutMs,
      signal,
    });
    if (!Array.isArray(data.events)) return [];
    const events: ZulipRawEvent[] = [];
    for (const candidate of data.events) {
      if (
        candidate &&
        typeof candidate === "object" &&
        typeof (candidate as { id?: unknown }).id === "number" &&
        typeof (candidate as { type?: unknown }).type === "string"
      ) {
        events.push(candidate as ZulipRawEvent);
      }
    }
    return events;
  }

  async sendMessage(
    target: ZulipMessageTarget,
    content: string,
    timeoutMs = 20_000,
  ): Promise<{ id: string }> {
    const form: Record<string, string> =
      target.kind === "stream"
        ? {
            type: "stream",
            to: String(target.streamId),
            topic: target.topic,
            content,
          }
        : {
            type: "direct",
            to: JSON.stringify(target.userIds),
            content,
          };
    const data = await this.request<{
      result: string;
      id?: unknown;
    }>("/api/v1/messages", {
      method: "POST",
      form,
      timeoutMs,
    });
    if (
      typeof data.id !== "number" &&
      typeof data.id !== "string"
    ) {
      throw new ZulipApiError(
        "Zulip /messages response did not include a message id",
        502,
      );
    }
    return { id: String(data.id) };
  }

  async editMessage(
    messageId: number,
    content: string,
    timeoutMs = 20_000,
  ): Promise<void> {
    await this.request(`/api/v1/messages/${messageId}`, {
      method: "PATCH",
      form: { content },
      timeoutMs,
    });
  }

  async addReaction(
    messageId: number,
    emojiName: string,
    timeoutMs = 10_000,
  ): Promise<void> {
    await this.request(`/api/v1/messages/${messageId}/reactions`, {
      method: "POST",
      form: { emoji_name: emojiName },
      timeoutMs,
    });
  }

  async removeReaction(
    messageId: number,
    emojiName: string,
    timeoutMs = 10_000,
  ): Promise<void> {
    await this.request(`/api/v1/messages/${messageId}/reactions`, {
      method: "DELETE",
      form: { emoji_name: emojiName },
      timeoutMs,
    });
  }
}
