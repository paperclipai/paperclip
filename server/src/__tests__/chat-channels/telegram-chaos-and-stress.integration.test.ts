import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  authUsers,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatExternalPrincipals,
  chatPublications,
  companyMemberships,
  heartbeatRuns,
  issueComments,
  issues,
  chatSdkState,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  enqueueIssueInteractionChatPublications,
  telegramChatSdkCallbackData,
} from "../../services/chat-interaction-publications.js";
import { inboundWakePublicationKey } from "../../services/chat-inbound-wakeup-publications.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { callbackDedupeKey } from "../../services/chat-channels/telegram/callback-dedupe.js";
import { cardStateStorageKey } from "../../services/chat-channels/telegram/card-state.js";
import { createChatChannelHarness } from "./harness.js";
import {
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  fakeTelegramFetch,
  makeMessage,
  makeThread,
  type TestDb,
} from "./providers.js";

describeEmbeddedPostgres("chat channels: telegram chaos and stress", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  const {
    seedCompany,
    createService,
    deliverMessage,
    qualifySetupRoundTrip,
  } = h;

  async function seedActiveTelegramDm(options?: { polling?: boolean }) {
    const fixture = await seedCompany();
    const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const baseFetch = fakeTelegramFetch();
    const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      let body: Record<string, unknown> | null = null;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      calls.push({ url, body });
      if (url.endsWith("/getUpdates")) {
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/deleteWebhook")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(input);
    }) as typeof globalThis.fetch;

    const { runtime, service, wakeup } = createService(
      new FakeChatSdkRuntime(),
      wrappedFetch,
      options?.polling
        ? { publicBaseUrl: "http://localhost:3100", webhookPublicBaseUrl: null }
        : undefined,
    );
    const endpoint = await service.create(
      fixture.companyId,
      {
        provider: "telegram",
        assignedAgentId: fixture.assignedAgentId,
        name: "Chaos Telegram Bot",
      },
      "owner-user",
    );
    await service.configure(
      endpoint.id,
      {
        action: "configure",
        credentials: { botToken: "987654321:chaos-bot-token-0001" },
      },
      "owner-user",
    );

    const chatId = "88001122";
    const callbacks = runtime.configurations.get(endpoint.id)!.callbacks;
    const providerRuntime = runtime.get(endpoint.id)!;
    for (let i = 100; i < 200; i += 1) {
      providerRuntime.postResultIds.push(`${chatId}:${i}`);
    }
    const thread = makeThread({
      id: `telegram:${chatId}`,
      channelId: chatId,
      isDM: true,
      name: "Chaos DM",
    });
    let nextThreadPostMessageId = 300;
    thread.post.mockImplementation((async (msg: unknown) => {
      providerRuntime.posts.push({
        threadId: thread.thread.id,
        text: typeof msg === "string" ? msg : JSON.stringify(msg),
      });
      return {
        id: `${chatId}:${nextThreadPostMessageId++}`,
        threadId: thread.thread.id,
      };
    }) as never);

    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: thread.thread,
      message: makeMessage({
        id: `${chatId}:10`,
        text: "Bootstrap chaos conversation",
        userId: chatId,
        raw: {
          message_id: 10,
          chat: { id: Number(chatId), type: "private" },
          from: { id: Number(chatId), is_bot: false, username: "chaos_user" },
          text: "Bootstrap chaos conversation",
        },
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, chatId);
    await service.test(endpoint.id);
    const linkedUserId = `tg-chaos-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: linkedUserId,
      name: "Telegram Chaos User",
      email: `${linkedUserId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: linkedUserId,
      status: "active",
      membershipRole: "operator",
    });
    const [principal] = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, fixture.companyId),
          eq(chatExternalPrincipals.provider, "telegram"),
          eq(chatExternalPrincipals.externalId, chatId),
        ),
      );
    const linkIntent = await service.createLinkIntent(endpoint.id, principal!.id, 1_800);
    const linkToken = new URL(linkIntent.confirmationUrl).searchParams.get("token")!;
    await service.confirmIdentityLink(linkToken, linkedUserId);
    const [conversation] = await service.listConversations(endpoint.id);
    return {
      fixture,
      endpoint,
      conversation: conversation!,
      thread,
      callbacks,
      providerRuntime,
      service,
      wakeup,
      calls,
      chatId,
    };
  }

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

    // Placeholder is edited cleanly with handoff message (not overwritten without file)
    expect(
      ctx.providerRuntime.edits.some((edit) =>
        edit.text.includes("needs a separate attachment"),
      ),
    ).toBe(true);
    // And paperclip-response.md is uploaded in a separate post() call!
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

    // 1. Submit with 0 options selected -> must actually post a visible alert to the thread!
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

    // 2. Retried callback_query.id on toggle must NOT un-toggle the option!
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
    await ctx.callbacks.onAction!(retryCallbackEvent); // exact same callback_query.id retry
    expect(ctx.providerRuntime.edits).toHaveLength(1);

    // Submit now succeeds with US East still selected (not un-toggled by retry!)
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

    // 3. Q01 text question: edited_message must be ignored, while `/etc/hosts` reply is preserved untruncated!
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

    // Edited message replying to Q01 must NOT resolve it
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

    // Slash command reply `/etc/hosts` via onSlashCommand must NOT truncate to `/etc`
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

  async function seedRegionsCard(
    ctx: Awaited<ReturnType<typeof seedActiveTelegramDm>>,
  ) {
    const interactions = issueThreadInteractionService(db);
    const question = await interactions.create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        title: "Select regions",
        summary: "Pick deployment regions",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "regions",
                prompt: "Deployment regions",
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
    await enqueueIssueInteractionChatPublications(db, question);
    await ctx.service.processPendingPublications();
    const [pub] = await db
      .select()
      .from(chatPublications)
      .where(
        eq(
          chatPublications.idempotencyKey,
          `interaction:${question.id}:${ctx.endpoint.id}`,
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
    // Pick the US East toggle by its rendered option, not by row order.
    const usOption = (
      pub!.payload as {
        card?: { selection?: { options: Array<{ actionId: string; label: string }> } };
      }
    ).card?.selection?.options.find((option) => option.label.includes("US East"));
    expect(usOption).toBeDefined();
    const toggleUs = actions.find(
      (a) =>
        a.kind === "telegram_card_control" &&
        a.payload.control === "toggle" &&
        a.payload.optionToken === usOption!.actionId,
    );
    expect(pub).toBeDefined();
    expect(submitAction).toBeDefined();
    expect(toggleUs).toBeDefined();

    const callbackEvent = (actionId: string, callbackId: string) => ({
      endpointId: ctx.endpoint.id,
      provider: "telegram" as const,
      event: {
        actionId,
        threadId: ctx.thread.thread.id,
        messageId: pub!.providerMessageId!,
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
          id: callbackId,
          data: telegramChatSdkCallbackData(actionId),
        },
      } as never,
    });
    const cardRow = async () => {
      const [row] = await db
        .select()
        .from(chatSdkState)
        .where(
          and(
            eq(chatSdkState.endpointId, ctx.endpoint.id),
            eq(chatSdkState.stateKey, cardStateStorageKey(pub!.id)),
          ),
        );
      return row;
    };
    const savedSelection = async () =>
      ((await cardRow())?.value as { selectedActionIds?: string[] } | undefined)
        ?.selectedActionIds ?? [];
    const expireCallbackLease = (callbackId: string) =>
      db
        .update(chatSdkState)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(
          and(
            eq(chatSdkState.endpointId, ctx.endpoint.id),
            eq(chatSdkState.stateKey, callbackDedupeKey(callbackId)),
          ),
        );
    const submit = async (callbackId: string) => {
      await ctx.callbacks.onAction!(
        callbackEvent(submitAction!.providerActionId, callbackId),
      );
      const [row] = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, question.id));
      return row!;
    };
    return {
      pub: pub!,
      toggleUs: toggleUs!,
      usToken: toggleUs!.payload.optionToken as string,
      tap: (callbackId: string) =>
        callbackEvent(toggleUs!.providerActionId, callbackId),
      cardVersion: async () => (await cardRow())?.version ?? 0,
      savedSelection,
      expireCallbackLease,
      submit,
    };
  }

  /**
   * Runs a first delivery whose Telegram edit is held, expires its dedupe
   * lease, and starts the redelivery of the same callback_query.id. The
   * redelivery's edit queues behind the held edit, so the held edit is
   * released once the redelivery has written the card state.
   */
  async function overlapRedelivery(
    ctx: Awaited<ReturnType<typeof seedActiveTelegramDm>>,
    card: Awaited<ReturnType<typeof seedRegionsCard>>,
    callbackId: string,
    outcome: { firstEdit: "ok" | "fail"; redeliveryEdit: "ok" | "fail" },
  ) {
    let releaseFirstEdit!: () => void;
    let firstEditStarted!: () => void;
    const firstEditGate = new Promise<void>((resolve) => {
      releaseFirstEdit = resolve;
    });
    const firstEditStartedPromise = new Promise<void>((resolve) => {
      firstEditStarted = resolve;
    });
    let editHookCalls = 0;
    ctx.providerRuntime.editHook = async () => {
      editHookCalls += 1;
      if (editHookCalls === 1) {
        firstEditStarted();
        await firstEditGate;
        if (outcome.firstEdit === "fail") {
          throw new Error("Telegram editMessageText timed out");
        }
        return;
      }
      if (outcome.redeliveryEdit === "fail") {
        throw new Error("Telegram editMessageText timed out");
      }
    };
    try {
      const tap = card.tap(callbackId);
      const firstDelivery = ctx.callbacks.onAction!(tap);
      await firstEditStartedPromise;
      const versionAfterFirstSave = await card.cardVersion();
      expect(versionAfterFirstSave).toBeGreaterThan(0);

      await card.expireCallbackLease(callbackId);
      const redelivery = ctx.callbacks.onAction!(tap);
      for (
        let i = 0;
        i < 200 && (await card.cardVersion()) <= versionAfterFirstSave;
        i += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      releaseFirstEdit();
      await Promise.all([firstDelivery, redelivery]);
    } finally {
      ctx.providerRuntime.editHook = undefined;
    }
  }

  it("changes a checkbox once when Telegram redelivers a tap after the dedupe lease expires during a slow edit", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-slow-toggle-1", {
      firstEdit: "ok",
      redeliveryEdit: "ok",
    });

    expect(await card.savedSelection()).toEqual([card.usToken]);
    const lastEdit = ctx.providerRuntime.edits.at(-1)?.text ?? "";
    expect(lastEdit).toContain("☑ US East");
    expect(lastEdit).not.toContain("☑ EU West");

    // A later redelivery after completion stays deduplicated.
    await ctx.callbacks.onAction!(card.tap("cb-slow-toggle-1"));

    const answered = await card.submit("cb-slow-toggle-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
    expect(JSON.stringify(answered.result)).not.toContain('"eu"');
  });

  it("keeps a rendered choice when a redelivered tap's card edit fails, so Submit still applies it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);

    // The first delivery saves and renders the choice.
    ctx.providerRuntime.edits.length = 0;
    await ctx.callbacks.onAction!(card.tap("cb-rendered-then-fail-1"));
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
    expect(await card.savedSelection()).toEqual([card.usToken]);

    // Telegram redelivers the tap after the dedupe record expired, and this
    // time the card edit fails.
    await card.expireCallbackLease("cb-rendered-then-fail-1");
    ctx.providerRuntime.posts.length = 0;
    ctx.providerRuntime.editError = new Error("Telegram editMessageText timed out");
    try {
      await ctx.callbacks.onAction!(card.tap("cb-rendered-then-fail-1"));
    } finally {
      ctx.providerRuntime.editError = null;
    }
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Could not update the card in Telegram"),
      ),
    ).toBe(true);

    // The visible choice stays saved, and separate Submit applies it.
    expect(await card.savedSelection()).toEqual([card.usToken]);
    const answered = await card.submit("cb-rendered-then-fail-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
  });

  it("does not make a choice submittable when both overlapping deliveries fail to render it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-both-fail-1", {
      firstEdit: "fail",
      redeliveryEdit: "fail",
    });

    // Neither render showed the choice, so it is not saved.
    expect(ctx.providerRuntime.edits).toHaveLength(0);
    expect(await card.savedSelection()).toEqual([]);
    ctx.providerRuntime.posts.length = 0;
    const pending = await card.submit("cb-both-fail-submit-1");
    expect(pending.status).toBe("pending");
    expect(
      ctx.providerRuntime.posts.some((m) =>
        m.text.includes("Choose at least one option"),
      ),
    ).toBe(true);

    // The tap was released, so a later retry of the same callback applies it once.
    await ctx.callbacks.onAction!(card.tap("cb-both-fail-1"));
    expect(await card.savedSelection()).toEqual([card.usToken]);
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
  });

  it("keeps the choice when the first render fails but the overlapping redelivery renders it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await seedRegionsCard(ctx);
    ctx.providerRuntime.edits.length = 0;

    await overlapRedelivery(ctx, card, "cb-first-fail-1", {
      firstEdit: "fail",
      redeliveryEdit: "ok",
    });

    // The redelivery rendered the choice; the failed first delivery cannot
    // roll back what is now visible.
    expect(ctx.providerRuntime.edits.at(-1)?.text ?? "").toContain("☑ US East");
    expect(await card.savedSelection()).toEqual([card.usToken]);
    const answered = await card.submit("cb-first-fail-submit-1");
    expect(answered.status).toBe("answered");
    expect(JSON.stringify(answered.result)).toContain('"us"');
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

    // Telegram 400 Bad Request: message is not modified -> idempotent published without duplicate post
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

    // Supergroup migration with a completed conversation + pre-existing destination row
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

  it("handles rapid concurrent message bursts and duplicate deliveries without losing or duplicating work", async () => {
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
});
