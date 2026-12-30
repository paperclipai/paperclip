import express from "express";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../../../middleware/error-handler.js";
import { telegramToolRoutes } from "../../../routes/telegram-tools.js";
import { chatProviderConversationUrl } from "../../chat-provider-links.js";
import * as connectorRuntimeModule from "../../connector-runtime.js";
import * as instanceSettingsModule from "../../instance-settings.js";
import { telegramGuidanceResponse } from "./commands.js";
import { TELEGRAM_COMMANDS } from "./maintenance.js";
import { telegramMessageMentionedBot } from "./messages.js";
import { syncTelegramBotAvatar, trySyncTelegramBotAvatar } from "./profile-avatar.js";
import { telegramTestMessageService } from "./test-message.js";

describe("Telegram UX polish helpers", () => {
  it("registers /stop in TELEGRAM_COMMANDS and mentions it in guidance copy", () => {
    expect(TELEGRAM_COMMANDS).toHaveLength(6);
    expect(TELEGRAM_COMMANDS.map((c) => c.command)).toEqual([
      "connect",
      "task",
      "status",
      "stop",
      "new",
      "close",
    ]);
    expect(telegramGuidanceResponse("start", "ada_bot", "Ada")).toContain("/stop");
    expect(telegramGuidanceResponse("unknown", "ada_bot", "Ada")).toContain("/stop");
  });

  it("recognizes @<botUsername> group mentions case-insensitively while ignoring other bots", () => {
    const endpoint = { botUsername: "Ada_Paperclip_Bot", botExternalId: "999" };

    // Entity mention matching this bot (case-insensitive)
    expect(
      telegramMessageMentionedBot(endpoint, "subscribed_message", {
        text: "Hey @ada_paperclip_bot please review this",
        raw: {
          text: "Hey @ada_paperclip_bot please review this",
          entities: [{ type: "mention", offset: 4, length: 18 }],
        },
      }),
    ).toBe(true);

    // Entity mention for a different bot only -> false
    expect(
      telegramMessageMentionedBot(endpoint, "subscribed_message", {
        text: "Hey @other_bot please review this",
        raw: {
          text: "Hey @other_bot please review this",
          entities: [{ type: "mention", offset: 4, length: 10 }],
        },
      }),
    ).toBe(false);

    // Group command addressed to this bot that also mentions another user -> null (defers to adapter, not rejected)
    expect(
      telegramMessageMentionedBot(endpoint, "mention", {
        text: "/task@Ada_Paperclip_Bot review @other_user",
        raw: {
          text: "/task@Ada_Paperclip_Bot review @other_user",
          entities: [
            { type: "bot_command", offset: 0, length: 23 },
            { type: "mention", offset: 31, length: 11 },
          ],
        },
      }),
    ).toBeNull();

    // Plain text mention fallback
    expect(
      telegramMessageMentionedBot(endpoint, "subscribed_message", {
        text: "@ADA_PAPERCLIP_BOT status?",
      }),
    ).toBe(true);

    // Direct reply to this bot -> null (defers to adapter, not rejected)
    expect(
      telegramMessageMentionedBot(endpoint, "subscribed_message", {
        text: "Sounds good",
        raw: {
          reply_to_message: {
            from: { id: 999, is_bot: true, username: "Ada_Paperclip_Bot" },
          },
        },
      }),
    ).toBeNull();

    // Unaddressed group chatter -> null (defers to adapter, which keeps it unaddressed)
    expect(
      telegramMessageMentionedBot(endpoint, "subscribed_message", {
        text: "Just chatting in the group",
      }),
    ).toBeNull();

    // Direct messages defer to direct_message trigger
    expect(
      telegramMessageMentionedBot(endpoint, "direct_message", {
        text: "Hi there",
      }),
    ).toBeNull();
  });

  it("derives Telegram deep links for DMs, public supergroups, and private supergroups/forums", () => {
    // DM
    expect(
      chatProviderConversationUrl({
        provider: "telegram",
        botUsername: "@ada_bot",
        threadId: "telegram:12345",
        providerMessageId: "77",
        raw: { chat: { type: "private" } },
      }),
    ).toBe("https://t.me/ada_bot");

    // Public supergroup with topic + message
    expect(
      chatProviderConversationUrl({
        provider: "telegram",
        botUsername: "ada_bot",
        threadId: "telegram:-1001234567890:42",
        providerMessageId: "99",
        raw: { chat: { type: "supergroup", username: "paperclip_eng" }, message_id: 99 },
      }),
    ).toBe("https://t.me/paperclip_eng/42/99");

    // Public supergroup with topic only (no messageId)
    expect(
      chatProviderConversationUrl({
        provider: "telegram",
        botUsername: "ada_bot",
        threadId: "telegram:-1001234567890:42",
        providerMessageId: "",
        raw: { chat: { type: "supergroup", username: "paperclip_eng" } },
      }),
    ).toBe("https://t.me/paperclip_eng/42");

    // Private supergroup forum with topic + message
    expect(
      chatProviderConversationUrl({
        provider: "telegram",
        botUsername: "ada_bot",
        threadId: "telegram:-1009876543210:15",
        providerMessageId: "301",
      }),
    ).toBe("https://t.me/c/9876543210/15/301");

    // Private supergroup forum with topic only (fallback when providerUrl not stored)
    expect(
      chatProviderConversationUrl({
        provider: "telegram",
        botUsername: "ada_bot",
        threadId: "telegram:-1009876543210:15",
        providerMessageId: "",
      }),
    ).toBe("https://t.me/c/9876543210/15");
  });

  it("uploads 512x512 PNG via setMyProfilePhoto and handles failures gracefully in best-effort mode", async () => {
    const updatedSetups: unknown[] = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => Promise.resolve([{ appearance: null }]),
        }),
      }),
      transaction: async (fn: (tx: unknown) => Promise<void>) => {
        const tx = {
          select: () => ({
            from: () => ({
              where: () => ({
                for: () => ({
                  then: (cb: (rows: Array<{ setup: Record<string, unknown> }>) => unknown) =>
                    Promise.resolve(cb([{ setup: { step: "test" } }])),
                }),
              }),
            }),
          }),
          update: () => ({
            set: (vals: { setup: Record<string, unknown> }) => {
              updatedSetups.push(vals.setup);
              return { where: () => Promise.resolve() };
            },
          }),
        };
        await fn(tx);
      },
    } as never;

    const lease = { assertOwned: vi.fn().mockResolvedValue(undefined) } as never;
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const renderAvatar = vi.fn().mockResolvedValue(fakePng);

    let capturedUrl = "";
    const capturedForms: FormData[] = [];
    const okFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      if (init?.body instanceof FormData) {
        capturedForms.push(init.body);
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await syncTelegramBotAvatar({
      db: fakeDb,
      endpoint: { id: "ep-1", companyId: "co-1", assignedAgentId: "ag-1" },
      botToken: "123:secret-token",
      fetchImpl: okFetch,
      timeoutMs: 5000,
      credentialLease: lease,
      renderAvatar,
    });

    expect(capturedUrl).toBe("https://api.telegram.org/bot123%3Asecret-token/setMyProfilePhoto");
    expect(capturedForms[0]?.get("photo")).toBe(JSON.stringify({ type: "static", photo: "attach://avatar" }));
    expect(capturedForms[0]?.get("avatar")).toBeInstanceOf(Blob);
    expect(renderAvatar).toHaveBeenCalledWith(
      expect.objectContaining({ size: 512, background: "paperclip-dark" }),
    );
    expect(result.avatarSyncedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(updatedSetups[0]).toMatchObject({ avatarSyncedAt: result.avatarSyncedAt });

    // Best-effort wrapper never throws on provider failure
    const failFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error_code: 429 }), { status: 429 }),
    );
    const fallback = await trySyncTelegramBotAvatar({
      db: fakeDb,
      endpoint: { id: "ep-1", companyId: "co-1", assignedAgentId: "ag-1" },
      botToken: "123:secret-token",
      fetchImpl: failFetch,
      timeoutMs: 5000,
      credentialLease: lease,
      renderAvatar,
    });
    expect(fallback).toBeNull();
  });

  it("checks isChatProviderEnabled('telegram') in telegramTestMessageService when enableTelegramBot is true and enableChatConnectors is false", async () => {
    const getExperimental = vi.fn().mockResolvedValue({
      enableChatConnectors: false,
      enableTelegramBot: true,
    });
    const spy = vi
      .spyOn(instanceSettingsModule, "instanceSettingsService")
      .mockReturnValue({ getExperimental } as never);

    try {
      const withLock = vi.fn(async (_endpointId: string, fn: (lease: unknown) => Promise<unknown>) =>
        fn({ assertOwned: vi.fn().mockResolvedValue(undefined) }),
      );
      // Returning an empty select after entering withLock proves the experimental gate passed
      // (and throws 404 Not Found rather than 403 Forbidden).
      const fakeDb = {
        select: () => ({
          from: () => ({
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => Promise.resolve([]),
              }),
            }),
          }),
        }),
      } as never;

      const sendTestMessage = telegramTestMessageService(fakeDb, {
        fetchImpl: vi.fn() as never,
        timeoutMs: 5000,
        withLock: withLock as never,
        runtimeBotToken: vi.fn().mockResolvedValue("123:secret"),
      });

      await expect(
        sendTestMessage(
          "11111111-1111-4111-8111-111111111111",
          { userId: "user-1" },
          { requestId: "22222222-2222-4222-8222-222222222222" },
        ),
      ).rejects.toThrow("Active Telegram connection not found");
      expect(withLock).toHaveBeenCalledTimes(1);

      getExperimental.mockResolvedValueOnce({
        enableChatConnectors: false,
        enableTelegramBot: false,
      });
      await expect(
        sendTestMessage(
          "11111111-1111-4111-8111-111111111111",
          { userId: "user-1" },
          { requestId: "33333333-3333-4333-8333-333333333333" },
        ),
      ).rejects.toThrow("Telegram bot connector is disabled");
    } finally {
      spy.mockRestore();
    }
  });

  it("gates telegramToolRoutes on isChatProviderEnabled('telegram') instead of enableChatConnectors", async () => {
    const getExperimental = vi.fn().mockResolvedValue({
      enableChatConnectors: false,
      enableTelegramBot: false,
    });
    const settingsSpy = vi
      .spyOn(instanceSettingsModule, "instanceSettingsService")
      .mockReturnValue({ getExperimental } as never);
    const execSpy = vi
      .spyOn(connectorRuntimeModule, "executeConnectorTool")
      .mockResolvedValue({ chats: [], nextCursor: null } as never);

    const companyId = "11111111-1111-4111-8111-111111111111";
    const issueId = "22222222-2222-4222-8222-222222222222";
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        companyId,
        agentId: "33333333-3333-4333-8333-333333333333",
        runId: "44444444-4444-4444-8444-444444444444",
        source: "agent_key",
      };
      next();
    });
    app.use("/api", telegramToolRoutes({} as never));
    app.use(errorHandler);

    const server = app.listen(0);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/api/companies/${companyId}/telegram/tasks/${issueId}/tools`;

    try {
      const blockedRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "telegram_chats", arguments: {} }),
      });
      expect(blockedRes.status).toBe(403);
      expect(await blockedRes.json()).toMatchObject({
        error: "Telegram bot connector is disabled",
      });
      expect(execSpy).not.toHaveBeenCalled();

      getExperimental.mockResolvedValueOnce({
        enableChatConnectors: false,
        enableTelegramBot: true,
      });
      const allowedRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "telegram_chats", arguments: {} }),
      });
      expect(allowedRes.status).toBe(200);
      expect(execSpy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      execSpy.mockRestore();
      settingsSpy.mockRestore();
    }
  });
});
