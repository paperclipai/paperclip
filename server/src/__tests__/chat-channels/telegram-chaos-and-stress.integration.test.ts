import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatPublications,
  heartbeatRuns,
  issueComments,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  enqueueIssueInteractionChatPublications,
  telegramChatSdkCallbackData,
} from "../../services/chat-interaction-publications.js";
import { inboundWakePublicationKey } from "../../services/chat-inbound-wakeup-publications.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { createChatChannelHarness } from "./harness.js";
import {
  describeEmbeddedPostgres,
  makeMessage,
  type TestDb,
} from "./providers.js";
import { createTelegramChaosHarness } from "./telegram-chaos-harness.js";

describeEmbeddedPostgres("chat channels: telegram chaos and stress", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  const { deliverMessage } = h;
  const { seedActiveTelegramDm } = createTelegramChaosHarness(h);

  it("never drops paperclip-response.md when replacing an inbound-wake queued placeholder", async () => {
    const ctx = await seedActiveTelegramDm();
    const runId = randomUUID();
    const wakeId = randomUUID();

    const [userComment] = await db
      .insert(issueComments)
      .values({
        companyId: ctx.fixture.companyId,
        issueId: ctx.conversation.issueId,
        authorUserId: "owner-user",
        body: "Generate a huge structured Markdown report",
      })
      .returning();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId: ctx.fixture.companyId,
      agentId: ctx.fixture.assignedAgentId,
      source: "on_demand",
      status: "completed",
      runId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: ctx.fixture.companyId,
      agentId: ctx.fixture.assignedAgentId,
      status: "succeeded",
      wakeupRequestId: wakeId,
      contextSnapshot: {
        issueId: ctx.conversation.issueId,
        wakeCommentId: userComment!.id,
      },
    });
    await db.insert(chatPublications).values({
      companyId: ctx.fixture.companyId,
      endpointId: ctx.endpoint.id,
      conversationId: ctx.conversation.id,
      issueId: ctx.conversation.issueId,
      commentId: userComment!.id,
      idempotencyKey: inboundWakePublicationKey(
        wakeId,
        "queued",
        ctx.endpoint.id,
        ctx.conversation.id,
      ),
      payload: {
        text: "Queued for Maya…",
        progressState: "queued",
      },
      state: "published",
      providerMessageId: `${ctx.chatId}:700`,
      publishedAt: new Date(),
    });

    const longMarkdown = [
      "Here is the full structured report:",
      "",
      "```ts",
      ...Array.from(
        { length: 180 },
        (_, i) => `export const line_${i} = "chaos-test-value-${i}";`,
      ),
      "```",
    ].join("\n");
    const [comment] = await db
      .insert(issueComments)
      .values({
        companyId: ctx.fixture.companyId,
        issueId: ctx.conversation.issueId,
        authorAgentId: ctx.fixture.assignedAgentId,
        createdByRunId: runId,
        body: longMarkdown,
      })
      .returning();

    await db.insert(chatPublications).values({
      companyId: ctx.fixture.companyId,
      endpointId: ctx.endpoint.id,
      conversationId: ctx.conversation.id,
      issueId: ctx.conversation.issueId,
      commentId: comment!.id,
      idempotencyKey: `comment:${comment!.id}:${ctx.endpoint.id}`,
      payload: {
        text: longMarkdown,
      },
      state: "pending",
    });

    ctx.providerRuntime.edits.length = 0;
    ctx.providerRuntime.posts.length = 0;
    await ctx.service.processPendingPublications();
    await ctx.service.processPendingPublications();

    expect(
      ctx.providerRuntime.edits.some((edit) =>
        edit.text.includes("needs a separate attachment"),
      ),
    ).toBe(true);
    const attachmentPost = ctx.providerRuntime.posts.find((post) =>
      (post.attachments as Array<{ name?: string }> | undefined)?.some(
        (att) => att.name === "paperclip-response.md",
      ),
    );
    expect(attachmentPost).toBeDefined();
  });

  it("delivers visible Telegram alerts on invalid Q04 submit, deduplicates retried toggles, and preserves /etc/hosts replies while ignoring edited_message", async () => {
    const ctx = await seedActiveTelegramDm();
    const interactions = issueThreadInteractionService(db);

    const q04 = await interactions.create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        title: "Select targets",
        summary: "Pick at least one deployment target",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "targets",
                prompt: "Deployment targets",
                answerMode: "multi_select",
                required: true,
                options: [
                  { id: "us", label: "US East" },
                  { id: "eu", label: "EU West" },
                ],
              },
            ],
          },
        },
        continuationPolicy: "wake_assignee",
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await enqueueIssueInteractionChatPublications(db, q04);
    await ctx.service.processPendingPublications();

    const [q04Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        eq(
          chatPublications.idempotencyKey,
          `interaction:${q04.id}:${ctx.endpoint.id}`,
        ),
      );

    const actions = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.status, "issued"),
        ),
      );
    const submitAction = actions.find((a) => a.kind === "question_answer");
    const toggleUs = actions.find(
      (a) =>
        a.kind === "telegram_card_control" &&
        a.payload.control === "toggle",
    );
    expect(submitAction).toBeDefined();
    expect(toggleUs).toBeDefined();

    ctx.providerRuntime.posts.length = 0;
    await ctx.callbacks.onAction!({
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      event: {
        actionId: submitAction!.providerActionId,
        threadId: ctx.thread.thread.id,
        messageId: q04Pub!.providerMessageId!,
        thread: ctx.thread.thread,
        user: {
          userId: ctx.chatId,
          userName: "chaos_user",
          fullName: "Chaos User",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          id: "cb-empty-submit-1",
          data: telegramChatSdkCallbackData(submitAction!.providerActionId),
        },
      } as never,
    });
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Choose at least one option"),
      ),
    ).toBe(true);

    const retryCallbackEvent = {
      endpointId: ctx.endpoint.id,
      provider: "telegram" as const,
      event: {
        actionId: toggleUs!.providerActionId,
        threadId: ctx.thread.thread.id,
        messageId: q04Pub!.providerMessageId!,
        thread: ctx.thread.thread,
        user: {
          userId: ctx.chatId,
          userName: "chaos_user",
          fullName: "Chaos User",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          id: "cb-retry-toggle-dup-1",
          data: telegramChatSdkCallbackData(toggleUs!.providerActionId),
        },
      } as never,
    };
    ctx.providerRuntime.edits.length = 0;
    await ctx.callbacks.onAction!(retryCallbackEvent);
    await ctx.callbacks.onAction!(retryCallbackEvent);
    expect(ctx.providerRuntime.edits).toHaveLength(1);

    await ctx.callbacks.onAction!({
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      event: {
        actionId: submitAction!.providerActionId,
        threadId: ctx.thread.thread.id,
        messageId: q04Pub!.providerMessageId!,
        thread: ctx.thread.thread,
        user: {
          userId: ctx.chatId,
          userName: "chaos_user",
          fullName: "Chaos User",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          id: "cb-submit-after-retry-1",
          data: telegramChatSdkCallbackData(submitAction!.providerActionId),
        },
      } as never,
    });
    const [resolvedQ04] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q04.id));
    expect(resolvedQ04?.status).toBe("answered");

    const q01 = await interactions.create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        title: "Config path",
        summary: "Which file path should we check?",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "path",
                prompt: "Enter file path",
                answerMode: "text",
                required: true,
              },
            ],
          },
        },
        continuationPolicy: "wake_assignee",
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await enqueueIssueInteractionChatPublications(db, q01);
    await ctx.service.processPendingPublications();
    const [q01Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        eq(
          chatPublications.idempotencyKey,
          `interaction:${q01.id}:${ctx.endpoint.id}`,
        ),
      );
    const q01MsgNum = Number(q01Pub!.providerMessageId!.split(":").at(-1));

    await deliverMessage({
      callbacks: ctx.callbacks,
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      thread: ctx.thread.thread,
      message: makeMessage({
        id: `${ctx.chatId}:601`,
        text: "edited-should-ignore",
        userId: ctx.chatId,
        raw: {
          message_id: 601,
          edit_date: Math.floor(Date.now() / 1000),
          chat: { id: Number(ctx.chatId), type: "private" },
          from: { id: Number(ctx.chatId), is_bot: false },
          reply_to_message: { message_id: q01MsgNum },
          text: "edited-should-ignore",
        },
      }),
      trigger: "direct_message",
    });
    const [stillPending] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q01.id));
    expect(stillPending?.status).toBe("pending");

    await ctx.callbacks.onSlashCommand!({
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      event: {
        channel: { id: ctx.thread.thread.id, isDM: true } as never,
        command: "/etc",
        text: "/hosts",
        user: {
          userId: ctx.chatId,
          userName: "chaos_user",
          fullName: "Chaos User",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          message_id: 602,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(ctx.chatId), type: "private" },
          from: { id: Number(ctx.chatId), is_bot: false },
          reply_to_message: { message_id: q01MsgNum },
          text: "/etc/hosts",
          entities: [{ offset: 0, length: 4, type: "bot_command" }],
        },
        adapter: {} as never,
        openModal: async () => undefined,
      },
    });
    const [answeredQ01] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q01.id));
    expect(answeredQ01?.status).toBe("answered");
    expect(
      (answeredQ01?.result as { answers?: Array<{ otherText?: string }> })
        ?.answers?.[0]?.otherText,
    ).toBe("/etc/hosts");
  });

  it("falls back to post() on Telegram 400 message-to-edit-not-found and treats message-is-not-modified as published", async () => {
    const ctx = await seedActiveTelegramDm();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: ctx.fixture.companyId,
      agentId: ctx.fixture.assignedAgentId,
      status: "succeeded",
    });
    await db.insert(chatPublications).values({
      companyId: ctx.fixture.companyId,
      endpointId: ctx.endpoint.id,
      conversationId: ctx.conversation.id,
      issueId: ctx.conversation.issueId,
      idempotencyKey: `run:${runId}:working:${ctx.endpoint.id}`,
      payload: { text: "Working…", progressState: "working" },
      state: "published",
      providerMessageId: `${ctx.chatId}:888`,
      publishedAt: new Date(),
    });
    const [comment] = await db
      .insert(issueComments)
      .values({
        companyId: ctx.fixture.companyId,
        issueId: ctx.conversation.issueId,
        authorAgentId: ctx.fixture.assignedAgentId,
        createdByRunId: runId,
        body: "Recovered answer after deleted progress message",
      })
      .returning();
    const [pub1] = await db
      .insert(chatPublications)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        conversationId: ctx.conversation.id,
        issueId: ctx.conversation.issueId,
        commentId: comment!.id,
        idempotencyKey: `comment:${comment!.id}:${ctx.endpoint.id}`,
        payload: {
          text: "Recovered answer after deleted progress message",
        },
        state: "pending",
      })
      .returning();

    ctx.providerRuntime.editError = Object.assign(
      new Error("Bad Request: message to edit not found"),
      { name: "ValidationError", adapter: "telegram" },
    );
    ctx.providerRuntime.posts.length = 0;
    await ctx.service.processPendingPublications();
    ctx.providerRuntime.editError = null;

    const [afterPub1] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.id, pub1!.id));
    expect(afterPub1?.state).toBe("published");
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Recovered answer after deleted progress message"),
      ),
    ).toBe(true);

    const runId2 = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId2,
      companyId: ctx.fixture.companyId,
      agentId: ctx.fixture.assignedAgentId,
      status: "succeeded",
    });
    await db.insert(chatPublications).values({
      companyId: ctx.fixture.companyId,
      endpointId: ctx.endpoint.id,
      conversationId: ctx.conversation.id,
      issueId: ctx.conversation.issueId,
      idempotencyKey: `run:${runId2}:working:${ctx.endpoint.id}`,
      payload: { text: "Same text", progressState: "working" },
      state: "published",
      providerMessageId: `${ctx.chatId}:889`,
      publishedAt: new Date(),
    });
    const [comment2] = await db
      .insert(issueComments)
      .values({
        companyId: ctx.fixture.companyId,
        issueId: ctx.conversation.issueId,
        authorAgentId: ctx.fixture.assignedAgentId,
        createdByRunId: runId2,
        body: "Same text",
      })
      .returning();
    const [pub2] = await db
      .insert(chatPublications)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        conversationId: ctx.conversation.id,
        issueId: ctx.conversation.issueId,
        commentId: comment2!.id,
        idempotencyKey: `comment:${comment2!.id}:${ctx.endpoint.id}`,
        payload: { text: "Same text" },
        state: "pending",
      })
      .returning();
    ctx.providerRuntime.editError = Object.assign(
      new Error("Bad Request: message is not modified"),
      { name: "ValidationError", adapter: "telegram" },
    );
    const postsBefore = ctx.providerRuntime.posts.length;
    await ctx.service.processPendingPublications();
    ctx.providerRuntime.editError = null;
    const [afterPub2] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.id, pub2!.id));
    expect(afterPub2?.state).toBe("published");
    expect(afterPub2?.providerMessageId).toBe(`${ctx.chatId}:889`);
    expect(ctx.providerRuntime.posts.length).toBe(postsBefore);
  });

  it("drops pending updates on long-polling resume and preserves completed conversations across supergroup migration", async () => {
    const ctx = await seedActiveTelegramDm({ polling: true });

    await ctx.service.configure(
      ctx.endpoint.id,
      { action: "pause" },
      "owner-user",
    );
    ctx.calls.length = 0;
    await ctx.service.configure(
      ctx.endpoint.id,
      { action: "resume" },
      "owner-user",
    );
    const dropCall = ctx.calls.find(
      (c) =>
        c.url.endsWith("/deleteWebhook") &&
        c.body?.drop_pending_updates === true,
    );
    expect(dropCall).toBeDefined();

    const [oldGroup] = await db
      .insert(chatEndpointResources)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        type: "chat",
        providerResourceId: "-444000",
        label: "Legacy Basic Group",
        availability: "available",
        enabled: true,
      })
      .returning();
    const [destGroup] = await db
      .insert(chatEndpointResources)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        type: "chat",
        providerResourceId: "-100444000",
        label: "Migrated Supergroup",
        availability: "available",
        enabled: true,
      })
      .returning();
    const [closedIssue] = await db
      .insert(issues)
      .values({
        companyId: ctx.fixture.companyId,
        title: "Closed group task",
        status: "done",
      })
      .returning();
    const [openIssue] = await db
      .insert(issues)
      .values({
        companyId: ctx.fixture.companyId,
        title: "Open group task",
        status: "todo",
      })
      .returning();
    const [destIssue] = await db
      .insert(issues)
      .values({
        companyId: ctx.fixture.companyId,
        title: "Pre-existing supergroup task",
        status: "todo",
      })
      .returning();

    await db.insert(chatConversations).values({
      companyId: ctx.fixture.companyId,
      endpointId: ctx.endpoint.id,
      resourceId: destGroup!.id,
      issueId: destIssue!.id,
      externalConversationId: "telegram:-100444000",
      externalThreadId: "telegram:-100444000",
      externalLabel: "Migrated Supergroup",
      isDirectMessage: false,
      sessionGeneration: 1,
      state: "active",
    });
    const [completedConv] = await db
      .insert(chatConversations)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        resourceId: oldGroup!.id,
        issueId: closedIssue!.id,
        externalConversationId: "telegram:-444000",
        externalThreadId: "telegram:-444000",
        externalLabel: "Legacy Basic Group",
        isDirectMessage: false,
        sessionGeneration: 1,
        state: "completed",
      })
      .returning();
    const [activeConv] = await db
      .insert(chatConversations)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        resourceId: oldGroup!.id,
        issueId: openIssue!.id,
        externalConversationId: "telegram:-444000",
        externalThreadId: "telegram:-444000",
        externalLabel: "Legacy Basic Group",
        isDirectMessage: false,
        sessionGeneration: 2,
        state: "active",
      })
      .returning();

    const migrationReq = new Request(
      `https://paperclip.local/api/chat-webhooks/${ctx.endpoint.publicId}/telegram`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "fake-secret",
        },
        body: JSON.stringify({
          update_id: 9090,
          message: {
            message_id: 99,
            date: Math.floor(Date.now() / 1000),
            chat: { id: -444000, type: "group", title: "Legacy Basic Group" },
            migrate_to_chat_id: -100444000,
          },
        }),
      },
    );
    const migrationRes = await ctx.service.handleWebhook(
      ctx.endpoint.publicId,
      "telegram",
      migrationReq,
    );
    expect(migrationRes.ok).toBe(true);

    const [migratedCompleted] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, completedConv!.id));
    const [migratedActive] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, activeConv!.id));

    expect(migratedCompleted?.externalThreadId).toBe("telegram:-100444000");
    expect(migratedCompleted?.state).toBe("completed");
    expect(migratedActive?.externalThreadId).toBe("telegram:-100444000");
    expect(migratedActive?.state).toBe("active");
    expect(migratedActive!.sessionGeneration).toBeGreaterThan(
      migratedCompleted!.sessionGeneration,
    );
    expect(migratedCompleted!.sessionGeneration).toBeGreaterThan(1);
  });

  it("handles rapid concurrent message bursts and duplicate deliveries without losing or duplicating work", { timeout: 60_000 }, async () => {
    const ctx = await seedActiveTelegramDm();

    const messageIds = Array.from({ length: 12 }, (_, idx) => 200 + idx);
    const allDeliveries = [...messageIds, 200, 205, 208, 211];
    await Promise.all(
      allDeliveries.map((msgId) =>
        deliverMessage({
          callbacks: ctx.callbacks,
          endpointId: ctx.endpoint.id,
          provider: "telegram",
          thread: ctx.thread.thread,
          message: makeMessage({
            id: `${ctx.chatId}:${msgId}`,
            text: `Burst message #${msgId}`,
            userId: ctx.chatId,
            raw: {
              message_id: msgId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: Number(ctx.chatId), type: "private" },
              from: { id: Number(ctx.chatId), is_bot: false },
              text: `Burst message #${msgId}`,
            },
          }),
          trigger: "direct_message",
        }),
      ),
    );
    await ctx.service.processPendingDeliveries();

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, ctx.conversation.issueId));
    const burstComments = comments.filter((c) => c.body.includes("Burst message #"));
    expect(burstComments).toHaveLength(12);
    for (const msgId of messageIds) {
      expect(
        burstComments.some((c) => c.body.includes(`Burst message #${msgId}`)),
      ).toBe(true);
    }

    const deliveries = await db
      .select()
      .from(chatDeliveries)
      .where(eq(chatDeliveries.endpointId, ctx.endpoint.id));
    expect(
      deliveries.filter((d) => d.state === "failed" || d.state === "retry"),
    ).toHaveLength(0);
  });

  it("defaults Telegram allowUnlinkedPeople to false, exposes botTokenConfigured, falls back to long_polling on non-standard publicBaseUrl, and lets another admin reconnect an active bot", async () => {
    const fixture = await h.seedCompany();
    const providerFetch = async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { id: 888901, is_bot: true, username: "hardened_bot", first_name: "Hardened" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { service } = h.createService(
      new (await import("./providers.js")).FakeChatSdkRuntime(),
      providerFetch as unknown as typeof globalThis.fetch,
      {
        publicBaseUrl: "https://selfhosted.ts.net:3100",
        webhookPublicBaseUrl: null,
      },
    );

    const created = await service.create(
      fixture.companyId,
      { provider: "telegram", assignedAgentId: fixture.assignedAgentId },
      "owner-user",
    );
    expect(created.allowUnlinkedPeople).toBe(false);
    expect(created.setup.botTokenConfigured).toBe(false);
    expect(created.setup.webhookUrl).toBeNull();

    const configured = await service.configure(
      created.id,
      { action: "configure", credentials: { botToken: "888901:AAHardenedToken1234567890abcdefgh" } },
      "owner-user",
    );
    expect(configured.setup.botTokenConfigured).toBe(true);
    expect(configured.setup.telegramTransport).toBe("long_polling");

    const { chatEndpoints } = await import("@paperclipai/db");
    await db
      .update(chatEndpoints)
      .set({ activatedAt: new Date() })
      .where(eq(chatEndpoints.id, created.id));

    const finishedBySecondAdmin = await service.test(created.id, {
      optionalSlackTestForUser: "second-admin-user",
    });
    expect(finishedBySecondAdmin.status).toBe("active");
    await service.shutdown();
  });

  it("handles 403 addressee mismatch, Q05 Other reply scoping, stale reply consumption, and option descriptions on Telegram without returning 503", async () => {
    const ctx = await seedActiveTelegramDm();
    const interactions = issueThreadInteractionService(db as never);
    const [issue] = await db
      .select({ id: issues.id, companyId: issues.companyId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, ctx.conversation.issueId));

    const q05 = await interactions.create(
      issue!,
      {
        kind: "ask_user_questions",
        title: "Choose environment",
        continuationPolicy: "wake_assignee",
        addresseeUserId: "owner-user",
        payload: {
          version: 1,
          title: "Choose environment",
          questions: [
            {
              id: "env",
              prompt: "Which environment should deploy?",
              selectionMode: "single",
              allowOther: true,
              required: true,
              options: [
                { id: "staging", label: "Staging", description: "Pre-release QA cluster" },
                { id: "prod", label: "Production", description: "Customer-facing fleet" },
              ],
            },
          ],
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "env",
                prompt: "Which environment should deploy?",
                required: true,
                answerMode: "single_select",
                options: [
                  { id: "staging", label: "Staging", description: "Pre-release QA cluster" },
                  { id: "prod", label: "Production", description: "Customer-facing fleet" },
                ],
                customAnswer: { enabled: true, label: "Other…" },
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );

    await enqueueIssueInteractionChatPublications(db as never, q05);
    await ctx.service.processPendingPublications();

    const [pub] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.conversationId, ctx.conversation.id));
    const q05Pubs = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.issueId, ctx.conversation.issueId));
    const promptPub = q05Pubs.find((p) => p.payload.interactionId === q05.id);
    expect(promptPub?.payload.card?.body ?? promptPub?.payload.text ?? "").toContain(
      "Pre-release QA cluster",
    );
    expect(pub).toBeTruthy();

    const actions = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.conversationId, ctx.conversation.id));
    const stagingAction = actions.find(
      (a) =>
        a.kind === "question_answer" &&
        a.payload.interactionId === q05.id &&
        a.payload.optionId === "staging",
    );
    expect(stagingAction).toBeTruthy();

    await expect(
      ctx.callbacks.onAction?.({
        endpointId: ctx.endpoint.id,
        provider: "telegram",
        event: {
          actionId: stagingAction!.providerActionId,
          value: telegramChatSdkCallbackData(stagingAction!.providerActionId),
          threadId: ctx.thread.thread.id,
          messageId: promptPub!.providerMessageId!,
          user: { userId: ctx.chatId, userName: "qa", fullName: "QA User", isBot: false, isMe: false },
          thread: ctx.thread.thread,
          raw: { id: "cb-403", message: { message_id: Number(promptPub!.providerMessageId!.split(":")[1]), chat: { id: Number(ctx.chatId), type: "private" } } },
        },
      } as never),
    ).resolves.toBeUndefined();

    const [stillPending] = await db
      .select({ status: issueThreadInteractions.status })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q05.id));
    expect(stillPending?.status).toBe("pending");

    const promptMsgNum = Number(promptPub!.providerMessageId!.split(":")[1]);
    await deliverMessage({
      callbacks: ctx.callbacks,
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      thread: ctx.thread.thread,
      message: makeMessage({
        id: `${ctx.chatId}:501`,
        text: "Clarification question before I pick an option",
        userId: ctx.chatId,
        raw: {
          message_id: 501,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(ctx.chatId), type: "private" },
          from: { id: Number(ctx.chatId), is_bot: false },
          reply_to_message: { message_id: promptMsgNum, chat: { id: Number(ctx.chatId), type: "private" } },
          text: "Clarification question before I pick an option",
        },
      }),
      trigger: "direct_message",
    });
    await ctx.service.processPendingDeliveries();

    const [stillPendingAfterDirectReply] = await db
      .select({ status: issueThreadInteractions.status })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q05.id));
    expect(stillPendingAfterDirectReply?.status).toBe("pending");

    await interactions.answerQuestions(
      issue!,
      q05.id,
      { answers: [{ questionId: "env", optionIds: ["staging"] }] },
      { userId: "owner-user" },
    );

    const q01 = await interactions.create(
      issue!,
      {
        kind: "ask_user_questions",
        title: "Release note",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          title: "Release note",
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              { id: "note", prompt: "Enter the release summary", required: true, answerMode: "text" },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await enqueueIssueInteractionChatPublications(db as never, q01);
    await ctx.service.processPendingPublications();
    const q01Pubs = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.issueId, ctx.conversation.issueId));
    const q01Prompt = q01Pubs.find((p) => p.payload.interactionId === q01.id);
    const q01MsgNum = Number(q01Prompt!.providerMessageId!.split(":")[1]);
    await interactions.answerQuestions(
      issue!,
      q01.id,
      { answers: [{ questionId: "note", optionIds: [], otherText: "Already answered in UI" }] },
      { userId: "owner-user" },
    );

    const commentsBeforeStale = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, ctx.conversation.issueId));
    await deliverMessage({
      callbacks: ctx.callbacks,
      endpointId: ctx.endpoint.id,
      provider: "telegram",
      thread: ctx.thread.thread,
      message: makeMessage({
        id: `${ctx.chatId}:502`,
        text: "Late stale reply to resolved text card",
        userId: ctx.chatId,
        raw: {
          message_id: 502,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(ctx.chatId), type: "private" },
          from: { id: Number(ctx.chatId), is_bot: false },
          reply_to_message: { message_id: q01MsgNum, chat: { id: Number(ctx.chatId), type: "private" } },
          text: "Late stale reply to resolved text card",
        },
      }),
      trigger: "direct_message",
    });
    await ctx.service.processPendingDeliveries();

    const commentsAfterStale = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, ctx.conversation.issueId));
    expect(commentsAfterStale).toHaveLength(commentsBeforeStale.length);
  });
});
