import { describe, expect, it, vi } from "vitest";
import { TelegramAdapter } from "@chat-adapter/telegram";
import { classifyChatPublicationError } from "../../chat-publication-errors.js";
import {
  splitTelegramPublicationText,
  telegramMarkdownRequiresAttachment,
} from "../../chat-publication-stream.js";
import { parseChatProviderLifecycle } from "../../chat-provider-lifecycle.js";
import {
  createPaperclipChatSdkState,
  type ChatSdkStatePersistence,
  type ChatSdkStateRecord,
} from "../../chat-sdk-state.js";
import {
  normalizeTelegramMediaAttachments,
  rebindTelegramMediaGroupOrigins,
  telegramMediaLocator,
} from "../../chat-telegram-media-intake.js";
import {
  captureTelegramCallbackProvenance,
  readTelegramCallbackProvenance,
  sendTelegramCallbackNotice,
  TELEGRAM_PRIVATE_ACTION_UNAVAILABLE,
} from "../../chat-telegram-ephemeral.js";
import {
  hardenTelegramAdapter,
  stripUnpairedSurrogates,
} from "./adapter-hardening.js";
import { createTelegramCallbackDedupe } from "./callback-dedupe.js";
import { createTelegramCardState } from "./card-state.js";
import { telegramInboundControls, telegramGuidanceCommand } from "./commands.js";
import { telegramPublicationCard } from "./interaction-cards.js";
import { formatTelegramRichMessage } from "./rich-markdown.js";
import {
  createTelegramPolledUpdateHandler,
  TELEGRAM_POLLING_OFFSET_KEY,
  TelegramPollingLoop,
} from "./polling.js";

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

describe("Telegram chaos & stress regressions (unit)", () => {
  it("falls back cleanly from rich_message on editMessageText when Telegram rejects empty text", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ method, body });
        if (method === "editMessageText" && "rich_message" in body && !("text" in body)) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: message text is empty",
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 42,
              date: Math.floor(Date.now() / 1000),
              chat: { id: -100999, type: "supergroup" },
              text: String(body.text ?? ""),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

    try {
      const adapter = hardenTelegramAdapter(
        new TelegramAdapter({ botToken: "123456:test-token" }),
      );
      await adapter.editMessage("telegram:-100999", "-100999:42", {
        markdown: "Updated **progress** answer",
      });
      await adapter.editMessage("telegram:-100999", "-100999:42", {
        markdown: "Second **edit** skips rich_message",
      });

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("editMessageText");
      expect(calls[0]?.body).toHaveProperty("rich_message");
      expect(calls[1]?.method).toBe("editMessageText");
      expect(calls[1]?.body).toHaveProperty("text");
      expect(calls[1]?.body).toHaveProperty("parse_mode", "MarkdownV2");
      expect(calls[2]?.method).toBe("editMessageText");
      expect(calls[2]?.body).not.toHaveProperty("rich_message");
      expect(calls[2]?.body).toHaveProperty("text");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps prices and paragraph gaps in a rich message, sent or edited", async () => {
    const sent: unknown[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          rich_message?: { markdown?: string };
        };
        sent.push(body.rich_message?.markdown);
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 42,
              date: 1,
              chat: { id: 7, type: "private" },
              text: "ok",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

    try {
      const adapter = hardenTelegramAdapter(
        new TelegramAdapter({ botToken: "123456:test-token" }),
      );
      const markdown =
        "The balance is -$7,793.99 today.\n\nAfter the refund it is about -$2,300.";
      const expected =
        "The balance is -\\$7,793.99 today.\n\n<br>After the refund it is about -\\$2,300.";
      await adapter.postMessage("telegram:7", { markdown });
      await adapter.editMessage("telegram:7", "7:42", { markdown });

      expect(sent).toEqual([expected, expected]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ["($5 or $10)", "(\\$5 or \\$10)"],
    ["**$8,029.81** and $3", "**\\$8,029.81** and \\$3"],
    ["$5-$6", "\\$5-\\$6"],
    ["US$ 1,200 or R$ 5", "US\\$ 1,200 or R\\$ 5"],
    ["\\$5 or $10", "\\$5 or \\$10"],
    ["run `echo $1-$2` for $5", "run `echo $1-$2` for \\$5"],
    ["```sh\necho $1-$2\n```", "```sh\necho $1-$2\n```"],
    ["https://example.com/?low=$5&high=$9", "https://example.com/?low=$5&high=$9"],
    ["$x + 1$, $2+2$ and $$a^2$$ for $5", "$x + 1$, $2+2$ and $$a^2$$ for \\$5"],
    ["$$\\text{Cost: \\$5}$$ for $5", "$$\\text{Cost: \\$5}$$ for \\$5"],
    ["One price, $5", "One price, $5"],
  ])("escapes only the prices in %j", (markdown, expected) => {
    expect(formatTelegramRichMessage({ markdown })).toEqual({ markdown: expected });
  });

  it.each([
    ["One.\n\n**Two**\n\nThree.", "One.\n\n<br>**Two**\n\n<br>Three."],
    ["One.\n\n- a\n- b\n\nTwo.", "One.\n\n- a\n- b\n\nTwo."],
    ["- a\n\n  more a\n\n- b", "- a\n\n  more a\n\n- b"],
    ["# Title\n\nOne.\nStill one.", "# Title\n\nOne.\nStill one."],
    ["```\na\n\nb\n```", "```\na\n\nb\n```"],
  ])("adds a line break only between two paragraphs in %j", (markdown, expected) => {
    expect(formatTelegramRichMessage({ markdown })).toEqual({ markdown: expected });
  });

  it("omits message_thread_id: 1 for Telegram General forum topic and preserves migrateToChatId", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ method, body });
        if (method === "sendRichMessage") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 404,
              description: "Not Found",
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (body.chat_id === "-555") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: group chat was upgraded to a supergroup chat",
              parameters: { migrate_to_chat_id: -100555999 },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 77,
              date: Math.floor(Date.now() / 1000),
              chat: { id: -100888, type: "supergroup", is_forum: true },
              text: String(body.text ?? ""),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

    try {
      const adapter = hardenTelegramAdapter(
        new TelegramAdapter({ botToken: "123456:test-token" }),
      );
      await adapter.postMessage("telegram:-100888:1", "Hello General topic");
      const sendCall = calls.find((c) => c.method === "sendMessage");
      expect(sendCall).toBeDefined();
      expect(sendCall?.body).not.toHaveProperty("message_thread_id");

      let caught: unknown = null;
      try {
        await adapter.postMessage("telegram:-555", "Mid-migration message");
      } catch (error) {
        caught = error;
      }
      expect((caught as { migrateToChatId?: string })?.migrateToChatId).toBe(
        "-100555999",
      );
      expect(classifyChatPublicationError(caught, 1).kind).toBe("retry");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("never splits UTF-16 surrogate pairs when truncating long emoji text", async () => {
    let sentText = "";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "sendMessage") sentText = String(body.text ?? "");
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 91,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 123, type: "private" },
              text: sentText,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

    try {
      const adapter = new TelegramAdapter({ botToken: "123456:test-token" });
      const payload = `a${"🚀".repeat(2500)}`;
      await adapter.postMessage("telegram:123", payload);
      expect(sentText.length).toBeLessThanOrEqual(4096);
      let hasLoneSurrogate = false;
      for (let i = 0; i < sentText.length; i += 1) {
        const code = sentText.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = sentText.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) hasLoneSurrogate = true;
          else i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          hasLoneSurrogate = true;
        }
      }
      expect(hasLoneSurrogate).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("accepts Telegram omitting message_thread_id on General topic callback notices", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            message_id: 0,
            ephemeral_message_id: 50,
            chat: { id: -1001234, type: "supergroup" },
            from: { id: 123456, is_bot: true },
            receiver_user: { id: 789 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const scope = { companyId: "c1", endpointId: "e1", botUserId: "123456" };
    const captured = captureTelegramCallbackProvenance(
      scope,
      {
        update_id: 92,
        callback_query: {
          id: "cb-general-1",
          data: "pcq:missing",
          from: { id: 789, is_bot: false },
          message: {
            message_id: 10,
            date: 1_780_000_000,
            message_thread_id: 1,
            chat: { id: -1001234, type: "supergroup" },
            from: { id: 123456, is_bot: true },
          },
        },
      },
      Date.now(),
    )!;
    const receipt = readTelegramCallbackProvenance(captured.proof, {
      ...scope,
      threadId: "telegram:-1001234:1",
      messageId: "-1001234:10",
      userId: "789",
    })!;
    const res = await sendTelegramCallbackNotice(
      {
        receipt,
        text: TELEGRAM_PRIVATE_ACTION_UNAVAILABLE,
        botToken: "123456:valid_token",
      },
      fetchImpl,
    );
    expect(res.id).toBe("telegram-ephemeral:-1001234:789:92:50");
    expect(sentBodies[0]).not.toHaveProperty("message_thread_id");
  });

  it("classifies Telegram 400 edit-not-found errors as resource_unavailable for post fallback", () => {
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("Bad Request: message to edit not found"), {
          name: "ValidationError",
          adapter: "telegram",
        }),
        1,
      ).kind,
    ).toBe("resource_unavailable");
    expect(
      classifyChatPublicationError(
        Object.assign(new Error("Bad Request: message can't be edited"), {
          name: "ValidationError",
          adapter: "telegram",
        }),
        1,
      ).kind,
    ).toBe("resource_unavailable");
  });

  it("handles <=1,600-code-point text that expands past Telegram's 4,096 UTF-16 ceiling", () => {
    const header = "| A | B | C | D |";
    const sep = "| --- | --- | --- | --- |";
    const wideCell = "w".repeat(60);
    const rows = [
      `| ${wideCell} | ${wideCell} | ${wideCell} | ${wideCell} |`,
      ...Array.from({ length: 24 }, () => "| a | b | c | d |"),
    ];
    const wideTable = [header, sep, ...rows].join("\n");
    expect(Array.from(wideTable).length).toBeLessThanOrEqual(1600);
    expect(telegramMarkdownRequiresAttachment(wideTable)).toBe(true);

    const heavyPunctuation = "a.".repeat(1500);
    const parts = splitTelegramPublicationText(heavyPunctuation);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(heavyPunctuation);
  });

  it("lays out 8-option unpaginated cards with <=2 buttons per row and clamps oversized body", () => {
    const actions = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        type: "callback" as const,
        actionId: `pcq:opt${idx}`,
        label: `Option ${idx + 1}`,
      })),
      { type: "callback" as const, actionId: "pcq:other", label: "Other…" },
      { type: "link" as const, label: "Open in Paperclip", url: "https://example.com/task" },
    ];
    const card = telegramPublicationCard({
      text: "Question",
      card: {
        schema: "paperclip.chat.card.v1",
        kind: "question",
        title: "Choose a target",
        body: "X".repeat(6000),
        actions,
      },
    });
    expect(card).not.toBeNull();
    const actionRows = card!.children.filter((child) => child.type === "actions");
    expect(actionRows.length).toBe(10);
    for (const row of actionRows) {
      if (row.type === "actions") {
        expect(row.children.length).toBeLessThanOrEqual(2);
      }
    }
    const textChild = card!.children.find((child) => child.type === "text");
    expect(textChild?.type === "text" && textChild.content.length).toBeLessThanOrEqual(3200);
  });

  const telegramControl = (text: string, botUsername: string | null) =>
    telegramInboundControls(text, "linear_group", { botUsername }).controlCommand;

  it("ignores @otherbot commands and preserves /task bodies starting with slash or carrying media", () => {
    expect(telegramControl("/close@otherbot", "my_bot")).toBeNull();
    expect(telegramControl("/close@my_bot", "my_bot")).toBe("close");
    expect(telegramControl("/Close@My_Bot", "@my_bot")).toBe("close");
    expect(telegramControl("/status", "my_bot")).toBe("status");
    expect(telegramGuidanceCommand("/help@otherbot", "my_bot")).toBeNull();
    expect(telegramGuidanceCommand("/help@my_bot", "my_bot")).toBe("unknown");

    const deployTask = telegramInboundControls("/deploy prod", "linear_group", {
      botUsername: "my_bot",
      raw: { text: "/task@my_bot /deploy prod" },
    });
    expect(deployTask.controlCommand).toBeNull();
    expect(deployTask.guidanceCommand).toBeNull();

    const closeTask = telegramInboundControls("/close", "linear_group", {
      botUsername: "my_bot",
      raw: { text: "/task@my_bot /close" },
    });
    expect(closeTask.controlCommand).toBeNull();

    const captionedMedia = telegramInboundControls("/task", "linear_group", {
      botUsername: "my_bot",
      raw: { caption: "/task@my_bot" },
      hasAttachments: true,
    });
    expect(captionedMedia.guidanceCommand).toBeNull();
  });

  it("falls back to chat.username in Telegram lifecycle parsing when names are absent", () => {
    const effects = parseChatProviderLifecycle({
      provider: "telegram",
      headers: new Headers(),
      botExternalId: "123456",
      payload: {
        update_id: 900,
        my_chat_member: {
          chat: { id: 777, type: "private", username: "qa_tester" },
          new_chat_member: { status: "member", user: { id: 123456, is_bot: true } },
        },
      },
    });
    expect(effects).toHaveLength(1);
    expect(effects[0]?.kind === "resource" && effects[0].label).toBe("qa_tester");
  });

  it("rebinds Telegram media-group attachment origins to the combined message ID", () => {
    const rawItem1 = {
      message_id: 101,
      date: 1_788_700_000,
      media_group_id: "album-42",
      chat: { id: 9001, type: "private" },
      from: { id: 9001, is_bot: false },
      live_photo: {
        file_id: "vid-1",
        file_unique_id: "u-vid-1",
        file_size: 2048,
        duration: 2,
        width: 640,
        height: 480,
        photo: [
          {
            file_id: "img-1",
            file_unique_id: "u-img-1",
            file_size: 1024,
            width: 640,
            height: 480,
          },
        ],
      },
    };
    const attachments = normalizeTelegramMediaAttachments(
      rawItem1,
      [],
      (type, fileId, extra) => ({
        type,
        fetchMetadata: {
          fileId,
          ...(typeof extra.fileUniqueId === "string"
            ? { fileUniqueId: extra.fileUniqueId }
            : {}),
        },
        mimeType:
          typeof extra.mimeType === "string" ? extra.mimeType : undefined,
        size: typeof extra.size === "number" ? extra.size : undefined,
        width: typeof extra.width === "number" ? extra.width : undefined,
        height: typeof extra.height === "number" ? extra.height : undefined,
      }),
    );
    expect(attachments.length).toBeGreaterThan(0);

    rebindTelegramMediaGroupOrigins({
      id: "9001:102",
      threadId: "telegram:9001",
      author: { userId: "9001" },
      raw: { message_id: 102, media_group_id: "album-42" },
      attachments,
    });

    const locator = telegramMediaLocator(attachments[0]!, {
      companyId: "c1",
      endpointId: "e1",
      runtimeGeneration: 1,
      credentialFingerprint: "a".repeat(64),
      threadId: "telegram:9001",
      messageId: "9001:102",
      principalExternalId: "9001",
    });
    expect(locator?.kind).toBe("telegram_media");
    expect(locator?.messageId).toBe("9001:102");
  });

  it("TelegramPollingLoop batches same-album updates concurrently and respects lease loss after onUpdate", async () => {
    const persistence = createMemoryPersistence();
    let inFlight = 0;
    let maxConcurrent = 0;
    let pollNum = 0;
    let loop!: TelegramPollingLoop;

    const fetchImpl = vi.fn(async () => {
      pollNum += 1;
      if (pollNum === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 201, message: { chat: { id: 5 }, media_group_id: "grp1", message_id: 1 } },
              { update_id: 202, message: { chat: { id: 5 }, media_group_id: "grp1", message_id: 2 } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      void loop.stop();
      return new Response(JSON.stringify({ ok: true, result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    loop = new TelegramPollingLoop({
      botToken: "123456:test-token",
      companyId: "c1",
      endpointId: "e1",
      persistence,
      fetchImpl,
      pollTimeoutSeconds: 1,
      assertOwned: async () => true,
      onUpdate: async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        return true;
      },
    });
    loop.start();
    await vi.waitFor(() => expect(pollNum).toBeGreaterThanOrEqual(2));
    await loop.stop();
    expect(maxConcurrent).toBe(2);

    const p2 = createMemoryPersistence();
    let owned = true;
    let seen = 0;
    const loop2 = new TelegramPollingLoop({
      botToken: "123456:test-token",
      companyId: "c2",
      endpointId: "e2",
      persistence: p2,
      pollTimeoutSeconds: 1,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 777, message: { text: "lost lease" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof globalThis.fetch,
      assertOwned: async () => owned,
      onUpdate: async () => {
        seen += 1;
        owned = false;
        return true;
      },
    });
    loop2.start();
    await vi.waitFor(() => expect(seen).toBe(1));
    await loop2.stop();
    const state2 = createPaperclipChatSdkState({
      companyId: "c2",
      endpointId: "e2",
      persistence: p2,
    });
    await state2.connect();
    expect(await state2.get<number>(TELEGRAM_POLLING_OFFSET_KEY)).toBeNull();
  });

  it("distinguishes transient 5xx/429 polled ingress failures from permanent 4xx poison updates", async () => {
    const makeHandler = (status: number) =>
      createTelegramPolledUpdateHandler({
        endpoint: {
          id: "ep-poll-err",
          publicId: "pub-poll-err",
          botExternalId: "999",
        } as never,
        webhookSecret: "secret-poll",
        assertOwned: async () => true,
        getCurrentRuntime: () => ({
          handleWebhook: async () => new Response("err", { status }),
          acceptsProviderScope: () => true,
        }),
        applyProviderLifecycleEffects: async () => undefined,
        recordLifecycleDelivery: async () => undefined,
      });

    await expect(
      makeHandler(503)({ update_id: 901, message: { text: "db blip" } }),
    ).rejects.toThrow(/Transient Telegram polled-update ingress error \(503\)/);
    await expect(
      makeHandler(429)({ update_id: 902, message: { text: "rate limited" } }),
    ).rejects.toThrow(/Transient Telegram polled-update ingress error \(429\)/);
    await expect(
      makeHandler(400)({ update_id: 903, message: { text: "malformed" } }),
    ).resolves.toBe(false);
  });

  it("strips lone UTF-16 surrogates and General forum topic id in hardened Telegram adapter", () => {
    expect(stripUnpairedSurrogates("ok 🚀\uD83D end")).toBe("ok 🚀 end");
    expect(stripUnpairedSurrogates("\uDE00leading")).toBe("leading");
    expect(stripUnpairedSurrogates("clean 🎉 text")).toBe("clean 🎉 text");
  });

  it("fails closed on @otherbot commands when own botUsername is null or empty", () => {
    expect(telegramControl("/close@otherbot", null)).toBeNull();
    expect(telegramControl("/status@otherbot", "")).toBeNull();
    expect(telegramControl("/close", null)).toBe("close");
    expect(telegramControl("/close@mybot", "mybot")).toBe("close");
    expect(telegramGuidanceCommand("/start@otherbot", null)).toBeNull();
    expect(telegramGuidanceCommand("/task@otherbot do x", "")).toBeNull();
    expect(telegramGuidanceCommand("/start", null)).toBe("start");
    expect(telegramGuidanceCommand("/task@mybot do x", "@mybot")).toBe("task");
  });

  it("releases callback dedupe lease on failure so Telegram retries succeed, and blocks retries after completion", async () => {
    const persistence = createMemoryPersistence();
    const dedupe = createTelegramCallbackDedupe(persistence);

    const first = await dedupe.claimCallback({
      companyId: "c1",
      endpointId: "e1",
      callbackId: "cb-retry-1",
      control: "custom_answer",
      publicationId: "pub-1",
    });
    expect(first.claimed).toBe(true);

    const concurrent = await dedupe.claimCallback({
      companyId: "c1",
      endpointId: "e1",
      callbackId: "cb-retry-1",
      control: "custom_answer",
      publicationId: "pub-1",
    });
    expect(concurrent.claimed).toBe(false);

    if (first.claimed) await first.release();

    const retry = await dedupe.claimCallback({
      companyId: "c1",
      endpointId: "e1",
      callbackId: "cb-retry-1",
      control: "custom_answer",
      publicationId: "pub-1",
    });
    expect(retry.claimed).toBe(true);
    if (retry.claimed) await retry.complete();

    const afterComplete = await dedupe.claimCallback({
      companyId: "c1",
      endpointId: "e1",
      callbackId: "cb-retry-1",
      control: "custom_answer",
      publicationId: "pub-1",
    });
    expect(afterComplete.claimed).toBe(false);
  });

  it("serializes and converges overlapping card edits so slow edit A never overwrites newer click C", async () => {
    const persistence = createMemoryPersistence();
    const cardState = createTelegramCardState(persistence);
    const payload = {
      text: "Pick options",
      card: {
        body: "Pick options",
        selection: {
          multiple: true,
          options: [
            { actionId: "tok_a", label: "Alpha" },
            { actionId: "tok_b", label: "Beta" },
            { actionId: "tok_c", label: "Gamma" },
          ],
          submitActionId: "tok_submit",
          submitLabel: "Submit",
        },
        actions: [],
      },
    } as const;

    const rA = await cardState.updateCardStateCas("c1", "e1", "pub-race", () => ({
      page: 0,
      selectedActionIds: ["tok_a"],
    }));

    const renderedCards: unknown[] = [];
    let releaseFirstEdit!: () => void;
    let firstEditStarted!: () => void;
    const firstEditStartedPromise = new Promise<void>((r) => {
      firstEditStarted = r;
    });
    const firstEditGate = new Promise<void>((r) => {
      releaseFirstEdit = r;
    });

    let editCall = 0;
    const runtimeThread = {
      id: "telegram:123",
      adapter: {
        async editMessage(
          _threadId: string,
          _messageId: string,
          body: { card: unknown },
        ) {
          editCall += 1;
          if (editCall === 1) {
            firstEditStarted();
            await firstEditGate;
          }
          renderedCards.push(body.card);
        },
      },
    } as never;

    const syncA = cardState.syncCardMessage({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "pub-race",
      payload: payload as never,
      runtimeThread,
      messageId: "123:55",
      initialState: rA.nextState,
      initialVersion: rA.writtenVersion,
    });
    await firstEditStartedPromise;

    await cardState.updateCardStateCas("c1", "e1", "pub-race", () => ({
      page: 0,
      selectedActionIds: ["tok_a", "tok_b"],
    }));
    const rC = await cardState.updateCardStateCas("c1", "e1", "pub-race", () => ({
      page: 0,
      selectedActionIds: ["tok_a", "tok_b", "tok_c"],
    }));

    const syncC = cardState.syncCardMessage({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "pub-race",
      payload: payload as never,
      runtimeThread,
      messageId: "123:55",
      initialState: rC.nextState,
      initialVersion: rC.writtenVersion,
    });

    releaseFirstEdit();
    await Promise.all([syncA, syncC]);

    const finalRendered = JSON.stringify(renderedCards[renderedCards.length - 1]);
    expect(finalRendered).toContain("☑ Alpha");
    expect(finalRendered).toContain("☑ Beta");
    expect(finalRendered).toContain("☑ Gamma");
  });
  it("applies one Telegram callback to card state once and lets a rolled-back callback apply again", async () => {
    const persistence = createMemoryPersistence();
    const cardState = createTelegramCardState(persistence);
    const toggleA = (state: { page: number; selectedActionIds?: string[] }) => {
      const selected = new Set(state.selectedActionIds ?? []);
      if (selected.has("tok_a")) selected.delete("tok_a");
      else selected.add("tok_a");
      return { ...state, selectedActionIds: [...selected] };
    };
    const apply = (callbackId: string) =>
      cardState.applyCardCallbackCas({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "pub-once",
        callbackId,
        initialState: () => ({ page: 0, selectedActionIds: [] }),
        apply: toggleA,
        revert: toggleA,
      });

    const first = await apply("cb-1");
    expect(first.alreadyApplied).toBe(false);
    expect(first.nextState.selectedActionIds).toEqual(["tok_a"]);

    const redelivery = await apply("cb-1");
    expect(redelivery.alreadyApplied).toBe(true);
    expect(redelivery.nextState.selectedActionIds).toEqual(["tok_a"]);
    expect(redelivery.writtenVersion).toBe(first.writtenVersion);
    expect(redelivery.rollback?.state?.selectedActionIds).toEqual([]);

    expect(
      await cardState.rollbackCardState({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "pub-once",
        previousState: first.rollback!.state,
        writtenVersion: first.writtenVersion,
      }),
    ).toBe(true);

    const retry = await apply("cb-1");
    expect(retry.alreadyApplied).toBe(false);
    expect(retry.nextState.selectedActionIds).toEqual(["tok_a"]);

    const secondTap = await apply("cb-2");
    expect(secondTap.alreadyApplied).toBe(false);
    expect(secondTap.nextState.selectedActionIds).toEqual([]);
    expect(
      (await cardState.loadCardState("c1", "e1", "pub-once")).state
        ?.selectedActionIds,
    ).toEqual([]);
  });
  it("keeps a redelivered toggle that an earlier render showed and reverts one no render showed", async () => {
    const persistence = createMemoryPersistence();
    const cardState = createTelegramCardState(persistence);
    const payload = {
      text: "Pick options",
      card: {
        body: "Pick options",
        selection: {
          multiple: true,
          options: [
            { actionId: "tok_a", label: "Alpha" },
            { actionId: "tok_b", label: "Beta" },
          ],
          submitActionId: "tok_submit",
          submitLabel: "Submit",
        },
        actions: [],
      },
    } as const;
    const toggleA = (state: { page: number; selectedActionIds?: string[] }) => {
      const selected = new Set(state.selectedActionIds ?? []);
      if (selected.has("tok_a")) selected.delete("tok_a");
      else selected.add("tok_a");
      return { ...state, selectedActionIds: [...selected] };
    };
    const apply = (publicationId: string, callbackId: string) =>
      cardState.applyCardCallbackCas({
        companyId: "c1",
        endpointId: "e1",
        publicationId,
        callbackId,
        initialState: () => ({ page: 0, selectedActionIds: [] }),
        apply: toggleA,
        revert: toggleA,
      });
    const rollback = (
      publicationId: string,
      update: Awaited<ReturnType<typeof apply>>,
    ) =>
      cardState.rollbackCardCallback({
        companyId: "c1",
        endpointId: "e1",
        publicationId,
        update,
      });
    const selected = async (publicationId: string) =>
      (await cardState.loadCardState("c1", "e1", publicationId)).state
        ?.selectedActionIds;
    const runtimeThread = {
      id: "telegram:123",
      adapter: { async editMessage() { return undefined; } },
    } as never;

    const shown = await apply("pub-shown", "cb-shown");
    await cardState.syncCardMessage({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "pub-shown",
      payload: payload as never,
      runtimeThread,
      messageId: "123:1",
      initialState: shown.nextState,
      initialVersion: shown.writtenVersion,
    });
    const shownRedelivery = await apply("pub-shown", "cb-shown");
    expect(shownRedelivery.alreadyApplied).toBe(true);
    expect(await rollback("pub-shown", shownRedelivery)).toBe(false);
    expect(await selected("pub-shown")).toEqual(["tok_a"]);

    await apply("pub-unseen", "cb-unseen");
    const unseenRedelivery = await apply("pub-unseen", "cb-unseen");
    expect(unseenRedelivery.alreadyApplied).toBe(true);
    expect(await rollback("pub-unseen", unseenRedelivery)).toBe(true);
    expect(await selected("pub-unseen")).toEqual([]);

    const reapplied = await apply("pub-unseen", "cb-unseen");
    expect(reapplied.alreadyApplied).toBe(false);
    expect(reapplied.appliedEntry).not.toBe(unseenRedelivery.appliedEntry);
    expect(await selected("pub-unseen")).toEqual(["tok_a"]);

    expect(await rollback("pub-unseen", reapplied)).toBe(true);
    expect(await selected("pub-unseen")).toEqual([]);
  });
});
