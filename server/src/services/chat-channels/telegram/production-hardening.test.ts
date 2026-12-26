import { describe, expect, it, vi } from "vitest";
import { createTelegramAdapter } from "@chat-adapter/telegram";
import type { SafeChatPublicationPayload } from "@paperclipai/shared";
import { redactSensitiveText } from "../../../redaction.js";
import { githubCommentMentionsOnlyInCode } from "../../chat-github-events.js";
import { createInboundEnvelope } from "../inbound/envelope.js";
import { definiteAttachmentProviderRejection } from "../publications/policy.js";
import { hardenTelegramAdapter } from "./adapter-hardening.js";
import { isTelegramTransientMediaDownloadError } from "./attachment-failure.js";
import {
  cardRenderedStorageKey,
  createTelegramCardState,
} from "./card-state.js";
import {
  isTelegramUnwrappedTaskMessage,
  telegramGuidanceResponse,
  telegramInboundControls,
} from "./commands.js";
import { telegramPublicationCard } from "./interaction-cards.js";
import {
  isTelegramServiceMessageRaw,
  telegramIgnoresInboundMessage,
  telegramLifecycleEventFromPayload,
  telegramMessageMatchesThread,
} from "./messages.js";
import {
  isSupportedTelegramWebhookBaseUrl,
  resolveTelegramTransportMode,
} from "./setup.js";
import type {
  ChatSdkStatePersistence,
  ChatSdkStateRecord,
} from "../../chat-sdk-state.js";

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function createMemoryPersistence(): ChatSdkStatePersistence {
  const store = new Map<string, ChatSdkStateRecord>();
  const keyOf = (companyId: string, endpointId: string, key: string) =>
    `${companyId}:${endpointId}:${key}`;
  return {
    async read(scope, key) {
      return store.get(keyOf(scope.companyId, scope.endpointId, key)) ?? null;
    },
    async compareAndSet(input) {
      const fullKey = keyOf(input.companyId, input.endpointId, input.key);
      const current = store.get(fullKey) ?? null;
      if (input.expectedVersion === null) {
        if (current !== null) return false;
      } else if (!current || current.version !== input.expectedVersion) {
        return false;
      }
      store.set(fullKey, {
        value: input.value,
        expiresAt: input.expiresAt,
        version: (current?.version ?? 0) + 1,
      });
      return true;
    },
    async deleteIfVersion(input) {
      const fullKey = keyOf(input.companyId, input.endpointId, input.key);
      const current = store.get(fullKey) ?? null;
      if (!current || current.version !== input.expectedVersion) return false;
      store.delete(fullKey);
      return true;
    },
  };
}

describe("Telegram production hardening regressions (unit)", () => {
  it("redacts Telegram bot API URLs and standalone bot tokens globally", () => {
    const token = "987654321:AAH_secretTokenValue1234567890abcd-";
    const apiUrl = `https://api.telegram.org/bot${token}/sendMessage`;
    const redactedUrl = redactSensitiveText(`failed calling ${apiUrl}`);
    expect(redactedUrl).not.toContain(token);
    expect(redactedUrl).not.toContain("AAH_secretTokenValue");

    const redactedStandalone = redactSensitiveText(`token=${token} leaked`);
    expect(redactedStandalone).not.toContain(token);
    expect(redactedStandalone).not.toContain("AAH_secretTokenValue");
  });

  it("deep-sanitizes lone UTF-16 surrogates in reply_markup, rich_message, and FormData JSON fields", async () => {
    const sentPayloads: Array<{ method: string; body: unknown }> = [];
    const fakeAdapter: Record<string, unknown> = {
      name: "telegram",
      async telegramFetch(method: string, body?: unknown) {
        sentPayloads.push({ method, body });
        return { message_id: 1 };
      },
    };
    hardenTelegramAdapter(fakeAdapter as never);

    const broken = `hello \uD83D world \uDC00 end`;
    await (fakeAdapter.telegramFetch as (m: string, b?: unknown) => Promise<unknown>)(
      "sendMessage",
      {
        chat_id: 1,
        text: broken,
        reply_markup: {
          inline_keyboard: [[{ text: `btn \uD83D ok`, callback_data: "a" }]],
        },
        rich_message: { text: `rich \uDC00 text` },
      },
    );
    const jsonPayload = sentPayloads[0]!.body as {
      text: string;
      reply_markup: { inline_keyboard: Array<Array<{ text: string }>> };
      rich_message: { text: string };
    };
    expect(isWellFormedUtf16(jsonPayload.text)).toBe(true);
    expect(jsonPayload.text).toBe("hello  world  end");
    expect(jsonPayload.reply_markup.inline_keyboard[0]![0]!.text).toBe("btn  ok");
    expect(jsonPayload.rich_message.text).toBe("rich  text");

    const form = new FormData();
    form.set("caption", `cap \uD83D`);
    form.set(
      "media",
      JSON.stringify([{ type: "photo", caption: `med \uDC00 text` }]),
    );
    form.set(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [[{ text: `btn \uD83D ok`, callback_data: "a" }]],
      }),
    );
    await (fakeAdapter.telegramFetch as (m: string, b?: unknown) => Promise<unknown>)(
      "sendMediaGroup",
      form,
    );
    const sentForm = sentPayloads[1]!.body as FormData;
    expect(isWellFormedUtf16(String(sentForm.get("caption")))).toBe(true);
    const parsedMedia = JSON.parse(String(sentForm.get("media"))) as Array<{
      caption: string;
    }>;
    expect(parsedMedia[0]!.caption).toBe("med  text");
    expect(isWellFormedUtf16(parsedMedia[0]!.caption)).toBe(true);
    const parsedMarkup = JSON.parse(String(sentForm.get("reply_markup"))) as {
      inline_keyboard: Array<Array<{ text: string }>>;
    };
    expect(parsedMarkup.inline_keyboard[0]![0]!.text).toBe("btn  ok");
    expect(isWellFormedUtf16(parsedMarkup.inline_keyboard[0]![0]!.text)).toBe(true);
  });

  it("preserves HTTP providerStatus on Telegram ValidationError so attachment failure fallback triggers", () => {
    const fakeAdapter: Record<string, unknown> = {
      name: "telegram",
      throwTelegramApiError() {
        throw Object.assign(new Error("Bad Request: file is too big"), {
          name: "ValidationError",
          adapter: "telegram",
        });
      },
    };
    hardenTelegramAdapter(fakeAdapter as never);

    let thrown: unknown = null;
    try {
      (fakeAdapter.throwTelegramApiError as (...args: unknown[]) => never)(
        "sendDocument",
        400,
        { description: "Bad Request: file is too big" },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      name: "ValidationError",
      adapter: "telegram",
      providerStatus: 400,
      details: { providerStatus: 400 },
    });
    expect(definiteAttachmentProviderRejection(thrown)).toBe(true);
    expect(
      definiteAttachmentProviderRejection(
        Object.assign(new Error("Too Many Requests"), {
          name: "ValidationError",
          adapter: "telegram",
          providerStatus: 429,
        }),
      ),
    ).toBe(false);
    expect(
      definiteAttachmentProviderRejection(
        Object.assign(new Error("Internal"), {
          name: "ValidationError",
          adapter: "telegram",
          providerStatus: 502,
        }),
      ),
    ).toBe(false);
  });

  it("returns 400 on null webhook JSON, canonicalizes inbound General topic id 1, caps messageCache, and dedupes retried media groups", async () => {
    const receivedUpdates: unknown[] = [];
    const mediaGroupFlushes: string[] = [];
    const stateMap = new Map<string, unknown>();
    const messageCache = new Map<string, Array<{ threadId: string; id: string }>>();
    const fakeAdapter: Record<string, unknown> = {
      name: "telegram",
      messageCache,
      chat: {
        getState() {
          return {
            async get(k: string) {
              return stateMap.get(k) ?? null;
            },
            async set(k: string, v: unknown) {
              stateMap.set(k, v);
            },
          };
        },
      },
      async handleWebhook(req: Request) {
        expect(req).toBeInstanceOf(Request);
        expect(req.constructor).toBe(Request);
        const parsed = (await req.json()) as { message?: unknown };
        void parsed.message;
        (fakeAdapter.processUpdate as (u: unknown) => void)(parsed);
        return new Response("ok", { status: 200 });
      },
      processUpdate(update: unknown) {
        receivedUpdates.push(update);
      },
      async processIncomingMediaGroup(
        telegramMessage: { media_group_id?: string },
        threadId: string,
      ) {
        const key = `${threadId}:${telegramMessage.media_group_id}`;
        mediaGroupFlushes.push(key);
        if (mediaGroupFlushes.length === 1) {
          throw new Error("transient failure before flush completes");
        }
      },
      cacheMessage(msg: { threadId: string; id: string }) {
        const list = messageCache.get(msg.threadId) ?? [];
        list.push(msg);
        messageCache.set(msg.threadId, list);
      },
    };
    hardenTelegramAdapter(fakeAdapter as never);

    const nullReq = new Request("https://paperclip.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    const nullRes = await (fakeAdapter.handleWebhook as (r: Request) => Promise<Response>)(nullReq);
    expect(nullRes.status).toBe(400);
    expect(receivedUpdates).toHaveLength(0);

    const arrayReq = new Request("https://paperclip.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1,2]",
    });
    const arrayRes = await (fakeAdapter.handleWebhook as (r: Request) => Promise<Response>)(arrayReq);
    expect(arrayRes.status).toBe(400);
    expect(receivedUpdates).toHaveLength(0);

    const rewrapAdapter: Record<string, unknown> = {
      name: "telegram",
      async handleWebhook(req: Request) {
        expect(req).toBeInstanceOf(Request);
        expect(req.constructor).toBe(Request);
        const rewrapped = new Request(req);
        expect(await rewrapped.text()).toBe("{}");
        return new Response("ok", { status: 200 });
      },
    };
    hardenTelegramAdapter(rewrapAdapter as never);
    const rewrapReq = new Request("https://paperclip.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const rewrapRes = await (rewrapAdapter.handleWebhook as (r: Request) => Promise<Response>)(rewrapReq);
    expect(rewrapRes.status).toBe(200);
    expect(Object.getOwnPropertyDescriptor(rewrapReq, "json")).toBeUndefined();

    const buggyAdapter: Record<string, unknown> = {
      name: "telegram",
      async handleWebhook(req: Request) {
        const parsed = (await req.json()) as { nested: { value: string } };
        void parsed.nested.value;
        return new Response("ok", { status: 200 });
      },
    };
    hardenTelegramAdapter(buggyAdapter as never);
    await expect(
      (buggyAdapter.handleWebhook as (r: Request) => Promise<Response>)(
        new Request("https://paperclip.test/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ update_id: 99 }),
        }),
      ),
    ).rejects.toThrow(TypeError);

    expect(() =>
      hardenTelegramAdapter({ name: "telegram" } as never, { requireHooks: true }),
    ).toThrow(/Telegram adapter hardening contract is unavailable/);

    const realAdapter = hardenTelegramAdapter(
      createTelegramAdapter({
        botToken: "123456:AAH_testTokenValue1234567890abcdef",
        secretToken: "expected-secret",
        userName: "testbot",
      }),
      { requireHooks: true },
    );
    const unauthNull = await realAdapter.handleWebhook(
      new Request("https://paperclip.test/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      }),
    );
    expect(unauthNull.status).toBe(401);
    const authNull = await realAdapter.handleWebhook(
      new Request("https://paperclip.test/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "expected-secret",
        },
        body: "null",
      }),
    );
    expect(authNull.status).toBe(400);

    const generalReq = new Request("https://paperclip.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 10,
          message_thread_id: 1,
          chat: { id: -100555, type: "supergroup", is_forum: true },
          text: "hello general",
        },
      }),
    });
    const generalRes = await (fakeAdapter.handleWebhook as (r: Request) => Promise<Response>)(generalReq);
    expect(generalRes.status).toBe(200);
    expect(
      (receivedUpdates[0] as { message: Record<string, unknown> }).message.message_thread_id,
    ).toBeUndefined();

    for (let i = 0; i < 80; i++) {
      for (let j = 0; j < 25; j++) {
        (fakeAdapter.cacheMessage as (m: { threadId: string; id: string }) => void)({
          threadId: `telegram:${i}`,
          id: `${i}:${j}`,
        });
      }
    }
    expect(messageCache.size).toBeLessThanOrEqual(64);
    for (const msgs of messageCache.values()) {
      expect(msgs.length).toBeLessThanOrEqual(20);
    }

    await expect(
      (
        fakeAdapter.processIncomingMediaGroup as (
          m: { media_group_id: string },
          t: string,
        ) => Promise<void>
      )({ media_group_id: "mg-1" }, "telegram:1"),
    ).rejects.toThrow("transient failure");
    await (
      fakeAdapter.processIncomingMediaGroup as (
        m: { media_group_id: string },
        t: string,
      ) => Promise<void>
    )({ media_group_id: "mg-1" }, "telegram:1");
    await (
      fakeAdapter.processIncomingMediaGroup as (
        m: { media_group_id: string },
        t: string,
      ) => Promise<void>
    )({ media_group_id: "mg-1" }, "telegram:1");
    expect(mediaGroupFlushes).toEqual(["telegram:1:mg-1", "telegram:1:mg-1"]);
  });

  it("filters ephemeral edits, service messages, cross-chat edit targets, and handles album /task@bot unwrap + null agent name", () => {
    expect(
      telegramLifecycleEventFromPayload({
        update_id: 10,
        edited_message: {
          message_id: 0,
          edit_date: 1_780_000_000,
          chat: { id: -1001, type: "supergroup" },
          from: { id: 42 },
          text: "ephemeral",
        },
      }),
    ).toBeNull();

    const generalEdit = telegramLifecycleEventFromPayload({
      update_id: 11,
      edited_message: {
        message_id: 55,
        message_thread_id: 1,
        edit_date: 1_780_000_000,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42 },
        text: "edited in general",
      },
    });
    expect(generalEdit?.threadId).toBe("telegram:-1001");

    expect(
      isTelegramServiceMessageRaw({
        message_id: 20,
        chat: { id: 42, type: "private" },
        pinned_message: { message_id: 19 },
      }),
    ).toBe(true);
    expect(
      telegramIgnoresInboundMessage({
        id: "42:20",
        raw: { message_id: 20, pinned_message: { message_id: 19 } },
      }),
    ).toBe(true);

    expect(telegramMessageMatchesThread("telegram:-100999", "-444:12")).toBe(false);
    expect(telegramMessageMatchesThread("telegram:-100999:5", "-100999:12")).toBe(true);

    expect(
      isTelegramUnwrappedTaskMessage({
        text: "build it",
        raw: { telegramUnwrappedTaskCommand: true },
        botUsername: "mybot",
      }),
    ).toBe(true);
    expect(
      isTelegramUnwrappedTaskMessage({
        text: "/task@mybot check these photos",
        raw: { media_group_id: "alb-1" },
        botUsername: "@mybot",
      }),
    ).toBe(true);
    expect(
      isTelegramUnwrappedTaskMessage({
        text: "/task@mybot",
        raw: { media_group_id: "alb-bare" },
        hasAttachments: true,
        botUsername: "@mybot",
      }),
    ).toBe(true);
    expect(
      isTelegramUnwrappedTaskMessage({
        text: "/task@otherbot check these photos",
        raw: { media_group_id: "alb-1" },
        hasAttachments: true,
        botUsername: "@mybot",
      }),
    ).toBe(false);

    expect(telegramGuidanceResponse("start", "mybot", null)).not.toContain("null");
    expect(telegramGuidanceResponse("start", "mybot", null)).toContain("this agent");
  });

  it("persists telegramUnwrappedTaskCommand in inbound envelopes using endpoint.botUsername for /task@bot and albums", async () => {
    const { prepareInboundEnvelope } = createInboundEnvelope({} as never, {
      runtimeFor: async () =>
        ({
          provider: "telegram",
          attachmentRecoveryDescriptor: () => null,
        }) as never,
      sanitizeFilename: (name) => name ?? null,
      githubManualMessages: new WeakMap(),
      githubAutomaticMessages: new WeakMap(),
      githubIssueMessages: new WeakMap(),
      githubCommentMentionsOnlyInCode,
    });
    const endpoint = {
      id: "ep-1",
      companyId: "co-1",
      provider: "telegram",
      botUsername: "mybot",
      providerAccountId: "123456",
    } as never;
    const thread = {
      id: "telegram:-100555",
      channelId: "telegram:-100555",
      isDM: false,
      channel: { name: "Group" },
    } as never;
    const baseMessage = {
      id: "-100555:10",
      threadId: "telegram:-100555",
      author: { userId: "42", userName: "alice", fullName: "Alice" },
      metadata: { dateSent: new Date("2026-12-24T00:00:00Z") },
      isMention: true,
      attachments: [],
    };

    const unwrappedClose = await prepareInboundEnvelope({
      endpoint,
      thread,
      message: {
        ...baseMessage,
        text: "/close",
        raw: { message_id: 10, text: "/task@mybot /close" },
      } as never,
      trigger: "mention",
      receiptReactionSupported: false,
      recoveredProviderUrl: null,
      admittedDeliveryId: null,
      suppressSetupDestinationActivation: false,
      slackSlashControl: false,
    });
    expect(
      (unwrappedClose.normalized.message as { telegramUnwrappedTaskCommand?: boolean })
        .telegramUnwrappedTaskCommand,
    ).toBe(true);
    expect(
      telegramInboundControls("/close", "linear_group", {
        botUsername: "mybot",
        raw: { telegramUnwrappedTaskCommand: true },
      }),
    ).toMatchObject({ controlCommand: null, guidanceCommand: null });

    const bareAlbum = await prepareInboundEnvelope({
      endpoint,
      thread,
      message: {
        ...baseMessage,
        id: "-100555:11",
        text: "/task@mybot",
        raw: { message_id: 11, media_group_id: "mg-bare" },
        attachments: [{ name: "a.jpg", mimeType: "image/jpeg", size: 12 }],
      } as never,
      trigger: "mention",
      receiptReactionSupported: false,
      recoveredProviderUrl: null,
      admittedDeliveryId: null,
      suppressSetupDestinationActivation: false,
      slackSlashControl: false,
    });
    expect(
      (bareAlbum.normalized.message as { telegramUnwrappedTaskCommand?: boolean })
        .telegramUnwrappedTaskCommand,
    ).toBe(true);

    const otherBotAlbum = await prepareInboundEnvelope({
      endpoint,
      thread,
      message: {
        ...baseMessage,
        id: "-100555:12",
        text: "/task@otherbot check these",
        raw: { message_id: 12, media_group_id: "mg-other" },
        attachments: [{ name: "b.jpg", mimeType: "image/jpeg", size: 12 }],
      } as never,
      trigger: "mention",
      receiptReactionSupported: false,
      recoveredProviderUrl: null,
      admittedDeliveryId: null,
      suppressSetupDestinationActivation: false,
      slackSlashControl: false,
    });
    expect(
      (otherBotAlbum.normalized.message as { telegramUnwrappedTaskCommand?: boolean })
        .telegramUnwrappedTaskCommand,
    ).toBeUndefined();
  });

  it("classifies transient Telegram media download errors without retrying plain permanent errors", () => {
    expect(
      isTelegramTransientMediaDownloadError(new Error("injected Telegram download failure")),
    ).toBe(false);
    expect(
      isTelegramTransientMediaDownloadError(
        Object.assign(new Error("Bad Request"), { status: 400 }),
      ),
    ).toBe(false);
    expect(
      isTelegramTransientMediaDownloadError(
        Object.assign(new Error("Too Many Requests"), { status: 429 }),
      ),
    ).toBe(true);
    expect(
      isTelegramTransientMediaDownloadError(
        Object.assign(new Error("Bad Gateway"), { providerStatus: 502 }),
      ),
    ).toBe(true);
    expect(
      isTelegramTransientMediaDownloadError(
        Object.assign(new Error("Timed out"), { name: "TimeoutError" }),
      ),
    ).toBe(true);
    expect(
      isTelegramTransientMediaDownloadError(
        Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }),
      ),
    ).toBe(true);
  });

  it("falls back to long_polling for non-standard PAPERCLIP_PUBLIC_URL when webhook URL is not explicitly set", () => {
    expect(
      resolveTelegramTransportMode(
        "https://box.ts.net:3100",
        isSupportedTelegramWebhookBaseUrl,
        false,
      ),
    ).toBe("long_polling");
    expect(
      resolveTelegramTransportMode(
        "https://box.ts.net:3100",
        isSupportedTelegramWebhookBaseUrl,
        true,
      ),
    ).toBe("unsupported_webhook_url");
    expect(
      resolveTelegramTransportMode(
        "https://box.ts.net:8443",
        isSupportedTelegramWebhookBaseUrl,
        false,
      ),
    ).toBe("webhook");
  });

  it("aborts syncCardMessage edit when interaction is no longer pending and truncates emoji button labels by code point", async () => {
    const persistence = createMemoryPersistence();
    const cardState = createTelegramCardState(persistence);
    const editMessage = vi.fn(async () => undefined);
    const payload: SafeChatPublicationPayload = {
      text: "Pick",
      interactionId: "int-1",
      card: {
        schema: "paperclip.chat.card.v1",
        kind: "question",
        title: "Pick",
        actions: [],
        selection: {
          actionId: "submit-1",
          label: "Pick",
          multiple: true,
          options: [
            {
              actionId: "opt-1",
              label: `${"a".repeat(77)}🚀tail`,
            },
          ],
        },
      },
    };

    const rendered = telegramPublicationCard(payload);
    const actionsChild = rendered?.children.find(
      (child) => child && typeof child === "object" && "type" in child && child.type === "actions",
    ) as { children: Array<{ label: string }> } | undefined;
    const label = actionsChild?.children[0]?.label ?? "";
    expect(isWellFormedUtf16(label)).toBe(true);
    expect(label).toContain("🚀");

    await cardState.syncCardMessage({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "pub-settled",
      payload,
      runtimeThread: { id: "telegram:1", adapter: { editMessage } } as never,
      messageId: "1:5",
      initialState: { page: 0, selectedActionIds: ["opt-1"] },
      initialVersion: 1,
      isInteractionStillPending: async () => false,
    });
    expect(editMessage).not.toHaveBeenCalled();

    await cardState.syncCardMessage({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "pub-pending",
      payload,
      runtimeThread: { id: "telegram:1", adapter: { editMessage } } as never,
      messageId: "1:6",
      initialState: { page: 0, selectedActionIds: ["opt-1"] },
      initialVersion: 1,
      isInteractionStillPending: async () => true,
    });
    expect(editMessage).toHaveBeenCalledTimes(1);
    const persistedRendered = await persistence.read(
      { companyId: "c1", endpointId: "e1" },
      cardRenderedStorageKey("pub-pending"),
    );
    expect(persistedRendered).not.toBeNull();
  });
});
