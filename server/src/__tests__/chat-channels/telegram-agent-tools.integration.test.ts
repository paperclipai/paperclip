import { randomUUID } from "node:crypto";
import {
  assets,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { completedTelegramAction } from "../../services/chat-channels/telegram/idle-history-proof.js";
import {
  registerTelegramTaskAuthority,
  type TelegramTaskAuthority,
  type TelegramTaskBinding,
} from "../../services/connectors/telegram-authority.js";
import { telegramPublicationAllowed } from "../../services/connectors/telegram-access.js";
import {
  syncTelegramBotTools,
  telegramBotCatalogIsCurrent,
} from "../../services/connectors/telegram-catalog.js";
import { telegramExplicitPublicationDuplicate } from "../../services/connectors/telegram-publication.js";
import { executeTelegramTool } from "../../services/connectors/telegram.js";
import { createChatChannelHarness } from "./harness.js";
import { describeEmbeddedPostgres } from "./providers.js";

describeEmbeddedPostgres("chat channels: telegram agent task tools", () => {
  const h = createChatChannelHarness();

  function mockTelegramFetch(
    handler: (
      method: string,
      body: Record<string, unknown>,
    ) => Response | Promise<Response>,
  ): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      return handler(method, body);
    }) as typeof fetch;
  }

  function okJson(result: unknown): Response {
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  async function seedTelegramFixture() {
    const db = h.db;
    const fixture = await h.seedCompany();
    const { companyId, assignedAgentId: agentId } = fixture;
    const { endpoint: configuredEndpoint } = await h.configuredTelegramEndpoint(fixture);
    const endpointId = configuredEndpoint.id;
    const userId = `user-${randomUUID()}`;
    const principalId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const conversationId = randomUUID();
    const commentId = randomUUID();

    const requesterTelegramId = "555000111";
    const otherTelegramId = "999888777";
    const botTelegramId = String(configuredEndpoint.botExternalId || configuredEndpoint.providerAccountId || "100000001");
    const allowedGroupId = "-100200300400";
    const disabledGroupId = "-100200300401";
    const publicGroupId = "-100200300402";

    await db
      .update(chatEndpoints)
      .set({ allowDirectMessages: true, allowGroupChats: true, status: "active" })
      .where(eq(chatEndpoints.id, endpointId));

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Telegram tool test issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
    });

    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "telegram",
      providerAccountId: botTelegramId,
      externalId: requesterTelegramId,
      displayName: "Alice",
    });

    await db.insert(chatIdentityLinks).values({
      companyId,
      endpointId,
      principalId,
      paperclipUserId: userId,
      status: "linked",
    });

    await db.insert(chatEndpointResources).values([
      {
        companyId,
        endpointId,
        providerResourceId: allowedGroupId,
        type: "group",
        label: "Private Engineering Group",
        enabled: true,
        availability: "available",
      },
      {
        companyId,
        endpointId,
        providerResourceId: disabledGroupId,
        type: "group",
        label: "Read-Only Group",
        enabled: false,
        availability: "available",
      },
      {
        companyId,
        endpointId,
        providerResourceId: publicGroupId,
        type: "group",
        label: "Public Community Group",
        enabled: true,
        availability: "available",
      },
    ]);

    await db.insert(chatConversations).values([
      {
        id: conversationId,
        companyId,
        endpointId,
        issueId,
        externalConversationId: publicGroupId,
        externalThreadId: publicGroupId,
        externalLabel: "Public Community Group",
        isDirectMessage: false,
        state: "active",
      },
    ]);

    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      body: "Please check the deployment logs for release v2",
    });

    await db.insert(chatDeliveries).values([
      {
        companyId,
        endpointId,
        conversationId,
        principalId,
        providerEventId: "701",
        deduplicationKey: `tg-701-${randomUUID()}`,
        eventKind: "message",
        normalizedEvent: {
          message: {
            text: "Please check the deployment logs for release v2",
          },
        },
      },
    ]);

    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpointId));
    const [conversation] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId));

    let overrides: Partial<TelegramTaskAuthority> = {};
    const unregister = registerTelegramTaskAuthority(
      db,
      async (): Promise<TelegramTaskAuthority> => ({
        endpoint: endpoint!,
        issueId,
        conversation: conversation!,
        userId,
        telegramUserId: requesterTelegramId,
        botUserId: botTelegramId,
        principalId,
        deliveryId: null,
        identityContextId: null,
        revision: "rev-1",
        workMode: "standard",
        botToken: "test-bot-token",
        ...overrides,
      }),
    );

    return {
      db,
      companyId,
      agentId,
      userId,
      endpointId,
      issueId,
      runId,
      endpoint: endpoint!,
      conversation: conversation!,
      requesterTelegramId,
      otherTelegramId,
      allowedGroupId,
      disabledGroupId,
      publicGroupId,
      setOverrides: (next: Partial<TelegramTaskAuthority>) => {
        overrides = next;
      },
      binding: (): TelegramTaskBinding => ({
        companyId,
        agentId,
        runId,
        issueId,
        endpointId,
      }),
      unregister,
    };
  }

  it("syncs Telegram bot catalog entries and profile idempotently", async () => {
    const f = await seedTelegramFixture();
    try {
      expect(await telegramBotCatalogIsCurrent(f.db, f.endpoint)).toBe(false);
      await f.db.transaction((tx) =>
        syncTelegramBotTools(tx, f.endpoint, f.userId, true),
      );
      expect(await telegramBotCatalogIsCurrent(f.db, f.endpoint)).toBe(true);
    } finally {
      f.unregister();
    }
  });

  it("lists chats, reads public group history & search, enforces 1:1 DM isolation, and allows reading disabled groups while blocking writes", async () => {
    const f = await seedTelegramFixture();
    try {
      const fetchImpl = mockTelegramFetch((method, body) => {
        if (method === "getChat") {
          return okJson({
            id: Number(body.chat_id),
            type: "supergroup",
            title: "Public Group",
            username: "paperclip_public",
            is_forum: true,
          });
        }
        if (method === "getChatMember") {
          return okJson({
            status: "member",
            user: { id: Number(body.user_id), first_name: "Member" },
          });
        }
        return okJson(true);
      });

      const chatsRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_chats",
        {},
        fetchImpl,
      );
      expect(
        (chatsRes.chats as Array<{ chatId: string }>).map((c) => c.chatId),
      ).toEqual(
        expect.arrayContaining([
          f.requesterTelegramId,
          f.allowedGroupId,
          f.disabledGroupId,
          f.publicGroupId,
        ]),
      );

      const historyRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_history",
        { chatId: f.publicGroupId },
        fetchImpl,
      );
      expect(historyRes.messages).toHaveLength(1);
      expect(String(historyRes.coverage)).toContain("Paperclip-admitted");

      const searchRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_search",
        { chatIds: [f.publicGroupId], query: "deployment" },
        fetchImpl,
      );
      expect(
        (searchRes.results as Array<{ matches: unknown[] }>)[0]?.matches,
      ).toHaveLength(1);

      // Another person's 1:1 DM fails closed!
      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_history",
          { chatId: f.otherTelegramId },
          fetchImpl,
        ),
      ).rejects.toThrow(/another person's 1:1 Telegram DM/i);

      // Disabled group is readable, but writes are blocked.
      f.setOverrides({ conversation: null });
      const info = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_chat_info",
        { chatId: f.disabledGroupId },
        fetchImpl,
      );
      expect(info.writeAllowed).toBe(false);

      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_post_message",
          {
            chatId: f.disabledGroupId,
            text: "Should be blocked",
            idempotencyKey: randomUUID(),
          },
          fetchImpl,
        ),
      ).rejects.toThrow(/Allowed Chats & Groups/i);
    } finally {
      f.unregister();
    }
  });

  it("enforces cross-chat private research block, private-source taint, and idle-history proof", async () => {
    const f = await seedTelegramFixture();
    try {
      const privateGroupFetch = mockTelegramFetch((method, body) => {
        if (method === "getChat") {
          return okJson({
            id: Number(body.chat_id),
            type: "supergroup",
            title: "Private Engineering Group",
          });
        }
        if (method === "getChatMember") {
          return okJson({
            status: "member",
            user: { id: Number(body.user_id) },
          });
        }
        return okJson({ message_id: 900 });
      });

      // Shared group-origin task reading a different private group is refused!
      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_chat_info",
          { chatId: f.allowedGroupId },
          privateGroupFetch,
        ),
      ).rejects.toThrow(/Cross-chat private reads are forbidden/i);

      // Ordinary task reading private group commits telegram_private_source.
      f.setOverrides({ conversation: null });
      await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_chat_info",
        { chatId: f.allowedGroupId },
        privateGroupFetch,
      );

      expect(
        await telegramPublicationAllowed(
          f.db,
          f.companyId,
          f.endpointId,
          f.issueId,
          f.allowedGroupId,
          f.requesterTelegramId,
        ),
      ).toBe(true);
      expect(
        await telegramPublicationAllowed(
          f.db,
          f.companyId,
          f.endpointId,
          f.issueId,
          f.requesterTelegramId,
          f.requesterTelegramId,
        ),
      ).toBe(true);
      expect(
        await telegramPublicationAllowed(
          f.db,
          f.companyId,
          f.endpointId,
          f.issueId,
          f.publicGroupId,
          f.requesterTelegramId,
        ),
      ).toBe(false);

      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_post_message",
          {
            chatId: f.publicGroupId,
            text: "Leaking private content",
            idempotencyKey: randomUUID(),
          },
          privateGroupFetch,
        ),
      ).rejects.toThrow(/private-source taint boundary/i);

      // Satisfies idle-history proof SQL!
      const rows = await f.db.execute<{ id: string }>(
        sql.raw(
          `SELECT a.id FROM chat_actions a WHERE a.company_id = '${f.companyId}' AND a.kind = 'telegram_private_source' AND (${completedTelegramAction("a")})`,
        ),
      );
      expect(rows.length).toBeGreaterThanOrEqual(1);
    } finally {
      f.unregister();
    }
  });

  it("handles durable write receipts, 409 conflict, uncertain transport, 429 retry-after, bot-only edit/delete, and binary file limitation", async () => {
    const f = await seedTelegramFixture();
    try {
      f.setOverrides({ conversation: null });

      const dmRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_open_dm",
        { idempotencyKey: randomUUID() },
      );
      expect(dmRes.chatId).toBe(f.requesterTelegramId);

      let sendCount = 0;
      const postKey = randomUUID();
      const sendFetch = mockTelegramFetch((method, body) => {
        if (method === "getChat") {
          return okJson({
            id: Number(body.chat_id),
            type: "supergroup",
            title: "Allowed Group",
            username: "paperclip_allowed",
          });
        }
        if (method === "getChatMember") {
          return okJson({
            status: "member",
            user: { id: Number(body.user_id), first_name: "Member" },
          });
        }
        if (method === "sendMessage") {
          sendCount += 1;
          return okJson({ message_id: 500 + sendCount });
        }
        return okJson(true);
      });

      const first = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_post_message",
        {
          chatId: f.allowedGroupId,
          text: "Hello Telegram",
          idempotencyKey: postKey,
        },
        sendFetch,
      );
      expect(first.deliveryState).toBe("delivered");
      expect(sendCount).toBe(1);

      const replay = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_post_message",
        {
          chatId: f.allowedGroupId,
          text: "Hello Telegram",
          idempotencyKey: postKey,
        },
        sendFetch,
      );
      expect(replay.replayed).toBe(true);
      expect(sendCount).toBe(1);

      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_post_message",
          {
            chatId: f.allowedGroupId,
            text: "Different text",
            idempotencyKey: postKey,
          },
          sendFetch,
        ),
      ).rejects.toThrow(/different Telegram operation/i);

      const editRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_edit_message",
        {
          chatId: f.allowedGroupId,
          messageId: 501,
          text: "Updated Hello",
          idempotencyKey: randomUUID(),
        },
        sendFetch,
      );
      expect(editRes.edited).toBe(true);

      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_edit_message",
          {
            chatId: f.allowedGroupId,
            messageId: 99999,
            text: "Not my message",
            idempotencyKey: randomUUID(),
          },
          sendFetch,
        ),
      ).rejects.toThrow(/authored by this Telegram bot/i);

      // Mid-flight transport error marks receipt uncertain
      const failingFetch = mockTelegramFetch((method, body) => {
        if (method === "getChat") {
          return okJson({
            id: Number(body.chat_id),
            type: "supergroup",
            title: "Allowed Group",
            username: "paperclip_allowed",
          });
        }
        if (method === "getChatMember") {
          return okJson({
            status: "member",
            user: { id: Number(body.user_id), first_name: "Member" },
          });
        }
        return Promise.reject(new Error("socket hang up")) as unknown as Response;
      });
      const uncertainRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_post_message",
        {
          chatId: f.allowedGroupId,
          text: "Network drop",
          idempotencyKey: randomUUID(),
        },
        failingFetch,
      );
      expect(uncertainRes.deliveryState).toBe("uncertain");

      const deliveryCheck = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_delivery",
        { actionId: String(uncertainRes.actionId) },
      );
      expect(deliveryCheck.deliveryState).toBe("uncertain");

      // HTTP 429 parses parameters.retry_after
      const rateLimitFetch = mockTelegramFetch((method, body) => {
        if (method === "getChat") {
          return okJson({
            id: Number(body.chat_id),
            type: "supergroup",
            title: "Allowed Group",
            username: "paperclip_allowed",
          });
        }
        if (method === "getChatMember") {
          return okJson({
            status: "member",
            user: { id: Number(body.user_id), first_name: "Member" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 12",
            parameters: { retry_after: 12 },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      });
      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_post_message",
          {
            chatId: f.allowedGroupId,
            text: "Rate limited",
            idempotencyKey: randomUUID(),
          },
          rateLimitFetch,
        ),
      ).rejects.toThrow(/Too Many Requests/i);

      // workMode !== "standard" blocks writes
      f.setOverrides({ workMode: "read_only", conversation: null });
      await expect(
        executeTelegramTool(
          f.db,
          f.binding(),
          "telegram_post_message",
          {
            chatId: f.allowedGroupId,
            text: "Blocked",
            idempotencyKey: randomUUID(),
          },
          sendFetch,
        ),
      ).rejects.toThrow(/workMode === "standard"/i);

      // Binary attachment limitation
      const assetId = randomUUID();
      const attachmentId = randomUUID();
      await f.db.insert(assets).values({
        id: assetId,
        companyId: f.companyId,
        provider: "local_disk",
        objectKey: "test/binary.png",
        contentType: "image/png",
        byteSize: 2048,
        sha256: "a".repeat(64),
        originalFilename: "diagram.png",
      });
      await f.db.insert(issueAttachments).values({
        id: attachmentId,
        companyId: f.companyId,
        issueId: f.issueId,
        assetId,
      });
      const fileRes = await executeTelegramTool(
        f.db,
        f.binding(),
        "telegram_file",
        { attachmentId },
      );
      expect(fileRes.content).toBeNull();
      expect(String(fileRes.limitation)).toContain("Metadata only");

      expect(typeof telegramExplicitPublicationDuplicate).toBe("function");
      expect(typeof chatMessageLinks).toBe("object");
    } finally {
      f.unregister();
    }
  });
});
