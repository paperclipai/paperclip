import { afterEach, describe, expect, it, vi } from "vitest";
import { Chat, type Lock, type QueueEntry, type StateAdapter } from "chat";
import {
  ZulipApiError,
  ZulipClient,
  normalizeZulipSiteUrl,
  type ZulipRawMessage,
} from "./client.js";

function createTestStateAdapter(): StateAdapter {
  const values = new Map<string, unknown>();
  const subs = new Set<string>();
  const lists = new Map<string, unknown[]>();
  const queues = new Map<string, QueueEntry[]>();
  const locks = new Map<string, Lock>();
  return {
    connect: async () => undefined,
    disconnect: async () => undefined,
    get: async <T = unknown>(key: string) => (values.get(key) as T | undefined) ?? null,
    set: async <T = unknown>(key: string, value: T) => { values.set(key, value); },
    setIfNotExists: async (key: string, value: unknown) => {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    delete: async (key: string) => { values.delete(key); },
    subscribe: async (threadId: string) => { subs.add(threadId); },
    unsubscribe: async (threadId: string) => { subs.delete(threadId); },
    isSubscribed: async (threadId: string) => subs.has(threadId),
    acquireLock: async (threadId: string, ttlMs: number) => {
      if (locks.has(threadId)) return null;
      const lock: Lock = { threadId, token: "t", expiresAt: Date.now() + ttlMs };
      locks.set(threadId, lock);
      return lock;
    },
    extendLock: async (lock: Lock, ttlMs: number) => {
      lock.expiresAt = Date.now() + ttlMs;
      return true;
    },
    releaseLock: async (lock: Lock) => { locks.delete(lock.threadId); },
    forceReleaseLock: async (threadId: string) => { locks.delete(threadId); },
    appendToList: async (key: string, value: unknown) => {
      const arr = lists.get(key) ?? [];
      arr.push(value);
      lists.set(key, arr);
    },
    getList: async <T = unknown>(key: string) => (lists.get(key) as T[] | undefined) ?? [],
    enqueue: async (threadId: string, entry: QueueEntry) => {
      const arr = queues.get(threadId) ?? [];
      arr.push(entry);
      queues.set(threadId, arr);
      return arr.length;
    },
    dequeue: async (threadId: string) => (queues.get(threadId) ?? []).shift() ?? null,
    queueDepth: async (threadId: string) => (queues.get(threadId) ?? []).length,
  };
}
import {
  ZulipChatAdapter,
  encodeZulipThreadId,
  parseZulipThreadId,
  splitZulipText,
  zulipConversationUrl,
} from "./adapter.js";
import { ZulipReceiver } from "./receiver.js";
import { verifyZulipCredentials, prepareZulipInventory } from "./credentials.js";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("normalizeZulipSiteUrl", () => {
  it("normalizes trailing slashes and preserves subpath", () => {
    expect(normalizeZulipSiteUrl("https://chat.example.com/")).toBe("https://chat.example.com");
    expect(normalizeZulipSiteUrl("http://127.0.0.1:9991/zulip/")).toBe("http://127.0.0.1:9991/zulip");
  });

  it("rejects embedded credentials, non-http schemes, and non-loopback cleartext http unless opted in", () => {
    expect(() => normalizeZulipSiteUrl("https://user:pass@chat.example.com")).toThrow();
    expect(() => normalizeZulipSiteUrl("ftp://chat.example.com")).toThrow();
    expect(() => normalizeZulipSiteUrl("   ")).toThrow();
    expect(() => normalizeZulipSiteUrl("http://zulip.example.com")).toThrow();
    expect(normalizeZulipSiteUrl("http://localhost:9991/")).toBe("http://localhost:9991");

    const prevAllowHttp = process.env.PAPERCLIP_ZULIP_ALLOW_HTTP;
    process.env.PAPERCLIP_ZULIP_ALLOW_HTTP = "1";
    try {
      expect(normalizeZulipSiteUrl("http://zulip.example.com/")).toBe("http://zulip.example.com");
    } finally {
      if (prevAllowHttp === undefined) {
        delete process.env.PAPERCLIP_ZULIP_ALLOW_HTTP;
      } else {
        process.env.PAPERCLIP_ZULIP_ALLOW_HTTP = prevAllowHttp;
      }
    }
  });
});

describe("Zulip thread identities and URLs", () => {
  it("round-trips stream topics with unicode and punctuation", () => {
    const id = encodeZulipThreadId({
      kind: "stream",
      streamId: 17,
      topic: "deploy: prod / café 🚀",
    });
    expect(id.startsWith("zulip:stream:17:")).toBe(true);
    expect(parseZulipThreadId(id)).toEqual({
      kind: "stream",
      streamId: 17,
      topic: "deploy: prod / café 🚀",
    });
    expect(zulipConversationUrl("https://zulip.example.com/", id, "901")).toBe(
      "https://zulip.example.com/#narrow/channel/17/topic/deploy.3A.20prod.20.2F.20caf.C3.A9.20.F0.9F.9A.80/near/901",
    );
  });

  it("escapes literal periods in topic hash URLs", () => {
    const id = encodeZulipThreadId({
      kind: "stream",
      streamId: 17,
      topic: "v1.2.release",
    });
    expect(zulipConversationUrl("https://zulip.example.com", id, "901")).toBe(
      "https://zulip.example.com/#narrow/channel/17/topic/v1.2E2.2Erelease/near/901",
    );
  });

  it("sorts DM participant IDs canonically and builds DM URLs", () => {
    const id = encodeZulipThreadId({ kind: "direct", userIds: [42, 7, 42] });
    expect(id).toBe("zulip:dm:7,42");
    expect(parseZulipThreadId(id)).toEqual({ kind: "direct", userIds: [7, 42] });
    expect(zulipConversationUrl("https://zulip.example.com", id, "55")).toBe(
      "https://zulip.example.com/#narrow/dm/7,42-dm/near/55",
    );
  });

  it("rejects malformed thread IDs", () => {
    expect(() => parseZulipThreadId("slack:C123:1")).toThrow();
    expect(() => parseZulipThreadId("zulip:stream:0:abc")).toThrow();
    expect(() => parseZulipThreadId("zulip:dm:")).toThrow();
  });

  it("splits long outbound text cleanly on paragraph boundaries", () => {
    const p1 = "A".repeat(80);
    const p2 = "B".repeat(80);
    const chunks = splitZulipText(`${p1}\n\n${p2}`, 100);
    expect(chunks).toEqual([p1, p2]);
  });
});

describe("ZulipClient", () => {
  it("verifies bot credentials and lists subscriptions", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(init?.headers).toMatchObject({
        authorization: `Basic ${Buffer.from("bot@zulip.local:secret-key").toString("base64")}`,
      });
      if (url.endsWith("/api/v1/users/me")) {
        return jsonResponse({
          result: "success",
          user_id: 9,
          email: "bot@zulip.local",
          full_name: "Lead Bot",
          is_bot: true,
        });
      }
      if (url.endsWith("/api/v1/users/me/subscriptions")) {
        return jsonResponse({
          result: "success",
          subscriptions: [
            { stream_id: 3, name: "general", description: "Main", invite_only: false },
            { stream_id: 4, name: "archived", is_archived: true },
          ],
        });
      }
      return jsonResponse({ result: "error", msg: "unexpected" }, 404);
    });

    const identity = await verifyZulipCredentials(
      { siteUrl: "https://zulip.local/", botEmail: "bot@zulip.local", apiKey: "secret-key" },
      fetchMock as typeof fetch,
      5_000,
    );
    expect(identity).toEqual({
      providerAccountId: "https://zulip.local",
      providerAccountLabel: "zulip.local",
      botExternalId: "9",
      botUsername: "bot@zulip.local",
      botLabel: "Lead Bot",
    });

    const inv = await prepareZulipInventory(
      { siteUrl: "https://zulip.local", botEmail: "bot@zulip.local", apiKey: "secret-key" },
      fetchMock as typeof fetch,
    );
    expect(inv.inventory?.resources).toHaveLength(1);
    expect(inv.inventory?.resources[0]).toMatchObject({
      providerResourceId: "3",
      type: "channel",
      label: "#general",
      providerUrl: "https://zulip.local/#narrow/channel/3",
    });
  });

  it("sends stream and direct messages and surfaces BAD_EVENT_QUEUE_ID", async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
      if (url.includes("/api/v1/messages")) {
        return jsonResponse({ result: "success", id: 777 });
      }
      return jsonResponse({ result: "error", msg: "Bad event queue id", code: "BAD_EVENT_QUEUE_ID" }, 400);
    });

    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
      fetchImpl: fetchMock as typeof fetch,
    });

    const sent = await client.sendMessage({ kind: "stream", streamId: 12, topic: "status" }, "Hello!");
    expect(sent).toEqual({ id: "777" });
    expect(requests[0]?.body).toContain("type=stream");
    expect(requests[0]?.body).toContain("to=12");
    expect(requests[0]?.body).toContain("topic=status");

    await client.sendMessage({ kind: "direct", userIds: [5] }, "Hi DM");
    expect(requests[1]?.body).toContain("type=direct");
    expect(requests[1]?.body).toContain("to=%5B5%5D");

    await expect(client.getEvents("stale-q", 0)).rejects.toMatchObject({
      name: "ZulipApiError",
      code: "BAD_EVENT_QUEUE_ID",
      status: 400,
    } satisfies Partial<ZulipApiError>);
  });
});

describe("ZulipChatAdapter and ZulipReceiver", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses mentions and dispatches inbound stream and DM messages through Chat SDK", async () => {
    const sentMessages: Array<{ url: string; body: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sentMessages.push({ url: String(input), body: String(init?.body ?? "") });
      return jsonResponse({ result: "success", id: 888 });
    });
    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
      fetchImpl: fetchMock as typeof fetch,
    });
    const adapter = new ZulipChatAdapter({
      userName: "bot@zulip.local",
      botUserId: "9",
      botFullName: "Lead Bot",
      client,
    });

    const received: Array<{ trigger: string; threadId: string; isMention?: boolean; text: string }> = [];
    const chat = new Chat({
      adapters: { zulip: adapter },
      state: createTestStateAdapter(),
      userName: "bot@zulip.local",
      concurrency: "concurrent",
    });
    chat.onDirectMessage((thread, msg) => {
      received.push({ trigger: "dm", threadId: thread.id, isMention: msg.isMention, text: msg.text });
    });
    chat.onNewMention((thread, msg) => {
      received.push({ trigger: "mention", threadId: thread.id, isMention: msg.isMention, text: msg.text });
    });
    chat.onNewMessage(/[\s\S]*/, (thread, msg) => {
      received.push({ trigger: "unaddressed", threadId: thread.id, isMention: msg.isMention, text: msg.text });
    });
    await chat.initialize();

    const streamMention: ZulipRawMessage = {
      id: 101,
      type: "stream",
      sender_id: 21,
      sender_email: "stefan@example.com",
      sender_full_name: "Stefan",
      timestamp: 1_760_000_000,
      content: "@**Lead Bot** please check PR #1",
      stream_id: 5,
      subject: "ops",
      display_recipient: "engineering",
    };
    await adapter.dispatchMessage(streamMention, []);

    const dmMessage: ZulipRawMessage = {
      id: 102,
      type: "private",
      sender_id: 21,
      sender_email: "stefan@example.com",
      sender_full_name: "Stefan",
      timestamp: 1_760_000_005,
      content: "ping",
      display_recipient: [
        { id: 9, email: "bot@zulip.local", full_name: "Lead Bot" },
        { id: 21, email: "stefan@example.com", full_name: "Stefan" },
      ],
    };
    await adapter.dispatchMessage(dmMessage, []);

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      trigger: "mention",
      threadId: encodeZulipThreadId({ kind: "stream", streamId: 5, topic: "ops" }),
      isMention: true,
    });
    expect(received[1]).toMatchObject({
      trigger: "dm",
      threadId: "zulip:dm:21",
    });

    const postResult = await adapter.postMessage(received[0]!.threadId, { markdown: "All green" });
    expect(postResult.id).toBe("888");
    expect(sentMessages[0]?.body).toContain("content=All+green");
  });

  it("recovers from BAD_EVENT_QUEUE_ID, skips self messages, and fires fatal error on 401", async () => {
    let registerCalls = 0;
    let pollCalls = 0;
    const delivered: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/register")) {
        registerCalls += 1;
        return jsonResponse({ result: "success", queue_id: `q-${registerCalls}`, last_event_id: 10 });
      }
      if (url.includes("/api/v1/events")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return jsonResponse({ result: "error", msg: "Expired queue", code: "BAD_EVENT_QUEUE_ID" }, 400);
        }
        if (pollCalls === 2) {
          return jsonResponse({
            result: "success",
            events: [
              {
                id: 11,
                type: "message",
                flags: [],
                message: {
                  id: 500,
                  type: "stream",
                  sender_id: 9,
                  sender_email: "bot@zulip.local",
                  sender_full_name: "Lead Bot",
                  timestamp: 1_760_000_000,
                  content: "echo",
                  stream_id: 5,
                  subject: "t",
                  display_recipient: "eng",
                },
              },
              {
                id: 12,
                type: "message",
                flags: ["mentioned"],
                message: {
                  id: 501,
                  type: "stream",
                  sender_id: 21,
                  sender_email: "human@zulip.local",
                  sender_full_name: "Human",
                  timestamp: 1_760_000_001,
                  content: "hello",
                  stream_id: 5,
                  subject: "t",
                  display_recipient: "eng",
                },
              },
            ],
          });
        }
        return jsonResponse({ result: "error", msg: "Invalid API key" }, 401);
      }
      return jsonResponse({ result: "error", msg: "not found" }, 404);
    });

    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
      fetchImpl: fetchMock as typeof fetch,
    });
    const fatalErrors: Array<{ status: number; message: string }> = [];
    const receiver = new ZulipReceiver({
      client,
      endpointId: "ep-1",
      botUserId: "9",
      assertOwned: async () => true,
      onMessage: async (msg) => {
        delivered.push(msg.id);
      },
      onFatalError: (status, message) => {
        fatalErrors.push({ status, message });
      },
    });

    receiver.start();
    await vi.waitFor(() => expect(fatalErrors).toHaveLength(1));
    await receiver.stop();

    expect(registerCalls).toBe(2);
    expect(delivered).toEqual([501]);
    expect(fatalErrors[0]).toEqual({ status: 401, message: "Invalid API key" });
  });

  it("ignores silent or mid-word mentions and detects peer bot senders", () => {
    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
    });
    const adapter = new ZulipChatAdapter({
      userName: "bot@zulip.local",
      botUserId: "9",
      botFullName: "Lead Bot",
      client,
    });

    const baseMsg: ZulipRawMessage = {
      id: 201,
      type: "stream",
      sender_id: 21,
      sender_email: "alice@zulip.local",
      sender_full_name: "Alice",
      timestamp: 1_760_000_000,
      content: "",
      stream_id: 5,
      subject: "ops",
      display_recipient: "eng",
    };

    expect(adapter.parseMessageWithFlags({ ...baseMsg, content: "@**Lead Bot** check" }, []).isMention).toBe(true);
    expect(adapter.parseMessageWithFlags({ ...baseMsg, content: "@**Lead Bot|9** check" }, []).isMention).toBe(true);
    expect(adapter.parseMessageWithFlags({ ...baseMsg, content: "@_**Lead Bot** silent" }, []).isMention).toBe(false);
    expect(adapter.parseMessageWithFlags({ ...baseMsg, content: "foo@**Lead Bot** glued" }, []).isMention).toBe(false);
    expect(adapter.parseMessageWithFlags({ ...baseMsg, content: "Lead Bot plain" }, []).isMention).toBe(false);

    expect(adapter.parseMessage(baseMsg).author.isBot).toBe(false);
    expect(
      adapter.parseMessage({ ...baseMsg, sender_email: "helper-bot@zulip.local" }).author.isBot,
    ).toBe(true);
  });

  it("advances cursor past poison events and backs off on repeated BAD_EVENT_QUEUE_ID", async () => {
    let badQueuePolls = 0;
    let pollStep = 0;
    const processed: number[] = [];
    const fatalErrors: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/register")) {
        return jsonResponse({ result: "success", queue_id: "q-poison", last_event_id: 1 });
      }
      if (url.includes("/api/v1/events")) {
        pollStep += 1;
        if (pollStep <= 2) {
          badQueuePolls += 1;
          return jsonResponse({ result: "error", msg: "Expired queue", code: "BAD_EVENT_QUEUE_ID" }, 400);
        }
        if (pollStep === 3) {
          return jsonResponse({
            result: "success",
            events: [
              {
                id: 2,
                type: "message",
                flags: ["mentioned"],
                message: {
                  id: 700,
                  type: "stream",
                  sender_id: 21,
                  sender_email: "human@zulip.local",
                  sender_full_name: "Human",
                  timestamp: 1_760_000_001,
                  content: "poison",
                  stream_id: 5,
                  subject: "t",
                  display_recipient: "eng",
                },
              },
            ],
          });
        }
        if (pollStep === 4) {
          expect(url).toContain("last_event_id=2");
          return jsonResponse({
            result: "success",
            events: [
              {
                id: 3,
                type: "message",
                flags: ["mentioned"],
                message: {
                  id: 701,
                  type: "stream",
                  sender_id: 21,
                  sender_email: "human@zulip.local",
                  sender_full_name: "Human",
                  timestamp: 1_760_000_002,
                  content: "healthy",
                  stream_id: 5,
                  subject: "t",
                  display_recipient: "eng",
                },
              },
            ],
          });
        }
        return jsonResponse({ result: "error", msg: "done" }, 401);
      }
      return jsonResponse({ result: "error", msg: "not found" }, 404);
    });

    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
      fetchImpl: fetchMock as typeof fetch,
    });
    const receiver = new ZulipReceiver({
      client,
      endpointId: "ep-poison",
      botUserId: "9",
      assertOwned: async () => true,
      onMessage: async (msg) => {
        if (msg.id === 700) {
          throw new Error("Simulated poison dispatch error");
        }
        processed.push(msg.id);
      },
      onFatalError: (status) => {
        fatalErrors.push(status);
      },
    });

    const backoffSpy = vi
      .spyOn(receiver as unknown as { waitBackoff: (ms: number) => Promise<void> }, "waitBackoff")
      .mockResolvedValue(undefined);

    receiver.start();
    await vi.waitFor(() => expect(fatalErrors).toHaveLength(1));
    await receiver.stop();

    expect(badQueuePolls).toBe(2);
    expect(backoffSpy).toHaveBeenCalledTimes(1);
    expect(processed).toEqual([701]);
  });

  it("treats only single-recipient direct threads as 1:1 DMs and chunks long editMessage payloads", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
      if (init?.method === "PATCH") {
        return jsonResponse({ result: "success" });
      }
      return jsonResponse({ result: "success", id: 999 });
    });

    const client = new ZulipClient({
      siteUrl: "https://zulip.local",
      botEmail: "bot@zulip.local",
      apiKey: "secret",
      fetchImpl: fetchMock as typeof fetch,
    });
    const adapter = new ZulipChatAdapter({
      userName: "bot@zulip.local",
      botUserId: "9",
      botFullName: "Lead Bot",
      client,
    });

    expect(adapter.isDM("zulip:dm:42")).toBe(true);
    expect(adapter.isDM("zulip:dm:42,43")).toBe(false);
    expect(adapter.isDM("zulip:stream:5:b3Bz")).toBe(false);
    expect((await adapter.fetchThread("zulip:dm:42")).isDM).toBe(true);
    expect((await adapter.fetchThread("zulip:dm:42,43")).isDM).toBe(false);
    expect((await adapter.fetchChannelInfo("zulip:dm:42")).isDM).toBe(true);
    expect((await adapter.fetchChannelInfo("zulip:dm:42,43")).isDM).toBe(false);

    const longBody = `${"A".repeat(6_000)}\n\n${"B".repeat(6_000)}`;
    const editRes = await adapter.editMessage("zulip:stream:5:b3Bz", "123", {
      markdown: longBody,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.url).toContain("/api/v1/messages/123");
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.url).toContain("/api/v1/messages");
    expect(editRes.id).toBe("999");
  });
});
